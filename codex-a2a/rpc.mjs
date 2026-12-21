import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { EventEmitter } from 'node:events';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import { existsSync } from 'node:fs';

// A new stdio server has no Desktop provisioning channel of its own.
export function standaloneEnv(parent=process.env,xbotCliPath) {
  const env={...parent};
  delete env.CODEX_WINDOWS_REGISTERED_CORE;
  // Only for the configured receiver. Avoid the launcher in a user-only directory.
  if(xbotCliPath){
    if(!isAbsolute(xbotCliPath)||basename(xbotCliPath).toLowerCase()!=='xbot-cli.exe'
      ||xbotCliPath.includes(delimiter)||!existsSync(xbotCliPath))throw Error('请检查本机 xbotCliPath');
    const key=Object.keys(env).find(k=>k.toLowerCase()==='path')||'PATH';
    env[key]=dirname(xbotCliPath)+delimiter+(env[key]||'');
  }
  return env;
}

export async function probeCommand(rpc,cwd,sandboxPolicy,start,probeMs=15000) {
  const full=start?.sandbox==='danger-full-access';
  const network=start?.config?.sandbox_workspace_write?.network_access===true;
  if (full ? sandboxPolicy?.type!=='dangerFullAccess'||!start.approvalPolicy
           : !['readOnly','workspaceWrite'].includes(sandboxPolicy?.type)||sandboxPolicy.networkAccess!==network)
    throw Error('命令预检拒绝不匹配的权限');
  const result=await rpc.call('command/exec',{
    command:[join(process.env.SystemRoot||'C:/Windows','System32','cmd.exe'),'/d','/c','echo','A2A_READY'],
    cwd,sandboxPolicy,timeoutMs:probeMs
  },probeMs+5000).catch(()=>{throw Error('Codex 工作区命令服务不可用，未提交模型任务。请检查 Windows 沙箱服务')});
  if(result.exitCode!==0||result.stdout?.trim()!=='A2A_READY')throw Error('Codex 工作区命令预检失败');
  return true;
}

// One connection per call. A shared Desktop server can emit unrelated events.
export async function connect({ executable, websocket, xbotCliPath,wsTimeoutMs=8000,rpcTimeoutMs=30000 }, launch = spawn) {
  let child, socket, send, stopped, counter = 0;
  const events = new EventEmitter();
  const pending = new Map();
  function close(error = new Error('Codex 连接已关闭')) {
    if (stopped) return;
    stopped = error;
    for (const { reject } of pending.values()) reject(error);
    pending.clear();
    events.emit('disconnect', error);
    socket?.close();
    child?.stdin.end();
    if (child && child.exitCode === null) {
      const deadline = setTimeout(() => child.kill(), 2500);
      child.once('exit', () => clearTimeout(deadline));
      deadline.unref();
    }
  }
  let inbox,scope;
  async function interactive(packet){
    const {id,method,params:p}=packet;
    if(!scope||!inbox||p?.threadId!==scope.id||scope.signal.aborted)return;
    const questions=method==='item/tool/requestUserInput'?p.questions:undefined;
    if(!questions&&!['item/commandExecution/requestApproval','item/fileChange/requestApproval','item/permissions/requestApproval'].includes(method))
      return send({id,error:{code:-32601,message:'Unsupported interaction'}});
    const reason=[method,p.reason,p.command,p.grantRoot,p.permissions&&JSON.stringify(p.permissions)].filter(Boolean).join(' · ');
    const decision=await inbox.ask(reason,scope.signal,questions);
    if(stopped)return;
    if(questions)return send(decision?{id,result:decision}:{id,error:{code:-32000,message:'Declined'}});
    const result=p.permissions?{permissions:decision?p.permissions:{},scope:'turn'}:{decision:decision?'accept':'decline'};
    send({id,result});
  }
  function receive(raw) {
    let packet;
    try { packet = JSON.parse(raw); } catch { return; }
    if (packet.method) {
      if (packet.id !== undefined) {
        void interactive(packet).catch(()=>{if(!stopped)send({id:packet.id,error:{code:-32000,message:'Interaction canceled'}})});
      } else events.emit(packet.method, packet.params);
      return;
    }
    const p = pending.get(packet.id);
    if (!p) return;
    if (packet.error) p.reject(new Error(p.method + ' 请求失败，RPC ' + packet.error.code));
    else p.resolve(packet.result);
  }
  function call(method, params = {}, timeout = rpcTimeoutMs) {
    if (stopped) return Promise.reject(stopped);
    const id = ++counter;
    let timer;
    return new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(method + ' 请求超时')), timeout);
      pending.set(id, { resolve, reject, method });
      send({ id, method, params });
    }).finally(() => { clearTimeout(timer); pending.delete(id); });
  }
  try {
    if (websocket) {
      const u = new URL(websocket);
      if (!['ws:','wss:'].includes(u.protocol)||u.username||u.password||u.search||u.hash) throw Error('共享服务地址无效');
      socket = new WebSocket(u);
      send = msg => socket.send(JSON.stringify({ jsonrpc: '2.0', ...msg }));
      socket.onmessage = e => receive(e.data);
      socket.onclose = () => close();
      socket.onerror = () => close(new Error('无法连接共享 Codex Desktop'));
      await once(socket, 'open', { signal: AbortSignal.timeout(wsTimeoutMs) });
    } else {
      child = launch(executable, ['app-server', '--stdio'], { env:{...standaloneEnv(process.env,xbotCliPath),A2A_PREFLIGHT:'1'}, windowsHide: true, stdio: ['pipe','pipe','ignore'] });
      child.on('error', () => close(new Error('无法启动本机 Codex 可执行文件')));
      child.once('exit', () => close());
      child.stdin.on('error', () => close());
      send = msg => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
      createInterface({ input: child.stdout }).on('line', receive);
    }
    const init = await call('initialize', {
      clientInfo: { name: 'codex_a2a_local', version: '0.1.0' }, capabilities: { experimentalApi: true },
    });
    send({ method: 'initialized' });
    return { call, close, events, init,setInbox:v=>{inbox=v},bindThread:(id,signal)=>{scope={id,signal}} };
  } catch (err) { close(); throw err; }
}

export async function catalog(rpc) {
  let cursor;
  const models = [];
  do {
    const result = await rpc.call('model/list', { limit: 100, includeHidden: false, cursor });
    for (const m of result.data) models.push({
      model: m.model, default: m.isDefault, effort: m.defaultReasoningEffort,
      efforts: m.supportedReasoningEfforts?.map(e => e.reasoningEffort),
      tiers: m.serviceTiers?.map(t => t.id) ?? m.additionalSpeedTiers,
    });
    cursor = result.nextCursor;
  } while (cursor);
  return models;
}
