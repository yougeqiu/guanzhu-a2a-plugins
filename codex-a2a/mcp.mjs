import { realpathSync,existsSync } from 'node:fs';
import { host } from './host.mjs';
import { createInterface } from 'node:readline';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { deviceStatus, requestStop, settingsPath, runtimeNode } from './local.mjs';

const cli = fileURLToPath(new URL(host.cli, import.meta.url));
const params = Object.fromEntries(host.params
  .map(key => [key, { type: 'string', minLength: 1, maxLength: 256 }]));
const tool = (name, description, properties = {}, readOnlyHint = true) => ({
  name, description, inputSchema: { type: 'object', properties, additionalProperties: false },
  annotations: { readOnlyHint, destructiveHint: false, openWorldHint: name === 'start_receiver' },
});
export const tools = [
  tool('open_settings', '在用户的默认浏览器打开管竹 A2A 本机设置页，可编辑连接、工作区和模型预设。不会启动接单或授权。', {}, false),
  tool('device_status', '查看本机管竹接单进程心跳、授权、模型和任务数。不会打开授权或启动接单。'),
  tool('list_models', host.listHelp),
  tool('check_model', '用临时空会话检查本机模型配置，不发送任务。', params),
  tool('start_receiver', '仅在用户明确要求上线接单时启动管竹设备。authorize=true 允许首次打开浏览器授权。', {
    ...params, authorize: { type: 'boolean' },
  }, false),
  tool('stop_receiver', '仅在用户要求时通知空闲的管竹接单进程停止，保留授权。', {}, false),
];

async function invoke(command, flags = []) {
  const local=JSON.parse((await readFile(settingsPath,'utf8')).replace(/^\uFEFF/,''));
  const { stdout } = await promisify(execFile)(runtimeNode, [cli, command, ...flags],
    { timeout: local.preflightMs??host.preflightTimeout??45000, windowsHide: true,env:{...process.env,A2A_PREFLIGHT:'1'}, maxBuffer: 2 ** 20 });
  return JSON.parse(command === 'doctor' ? stdout.split('\n')[0] : stdout);
}

export async function callTool(name, args = {}) {
  if(host.worker && process.env[host.worker]==='1')throw Error('远端任务不能管理本机设备');
  const spec = tools.find(t => t.name === name);
  if (!spec || !args || typeof args !== 'object' || Array.isArray(args)) throw new Error('无效工具');
  const flags = [];
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(spec.inputSchema.properties, key)
        || typeof value !== spec.inputSchema.properties[key].type) throw new Error('参数不支持');
    if (key === 'authorize') continue;
    if (!value.trim() || value.length > 256 || /[\r\n\0]/.test(value)) throw new Error('参数值无效');
    flags.push('--' + key + '=' + value);
  }
  if (name === 'open_settings') {
    await (await import('./panel.mjs')).openPanel();
    return { opened: true };
  }
  if (name === 'device_status') {
    const c = JSON.parse((await readFile(settingsPath, 'utf8')).replace(/^\uFEFF/, ''));
    return { ...await deviceStatus(),...(host.id==='antigravity'?{sessions:await (await import('./sync.mjs')).recent()}:{}), profiles: Object.keys(c.profiles), defaultProfile: c.profile };
  }
  if (name === 'list_models') return invoke('models');
  if (name === 'check_model') return invoke('doctor', flags);
  if (name === 'stop_receiver') {
    await requestStop();
    return { stopRequested: true, verifyAfterSeconds: 6 };
  }
  return startReceiver(args.authorize ? 'connect' : 'serve', flags);
}

export async function startReceiver(command, flags = [], onLink) {
  const old = await deviceStatus();
  if (!['stale','stopped','not_started','error','authorization_required'].includes(old.phase))
    return { alreadyRunning: true, ...old };
  const verified = await invoke('doctor', flags);
  const start = Date.now();
  const panel = onLink && ['connect','reauthorize'].includes(command);
  const child = spawn(runtimeNode, [cli, command, ...flags], {
    detached: true, windowsHide: true,
    stdio: panel ? ['ignore','ignore','ignore','ipc'] : 'ignore',
    env: panel ? {...process.env, [host.ipc??'CODEX_A2A_PANEL_IPC']:'1'} : process.env,
  });
  let reason;
  if (panel) {
    child.on('message', event => {
      if (event.type === 'authorization') onLink(event);
      if (event.type === 'startupError') reason = event.reason;
    });
    child.channel.unref();
  }
  let failed = false;
  child.on('error', () => { failed = true; });
  child.unref();
  const cfg=JSON.parse((await readFile(settingsPath,'utf8')).replace(/^\uFEFF/,''));
  for (let i = 0; i < (cfg.startWaitMs/500||(host.startChecks??48)); i++) {
    await delay(500);
    const s = await deviceStatus();
    if (reason) throw new Error(reason);
    if (s.updatedAt >= start) return { verified, ...s };
    if (failed || child.exitCode !== null) throw new Error('启动失败，请检查网关和设备锁');
  }
  return { verified, phase: 'startup_unconfirmed' };
}

async function dispatch(msg) {
  if (msg.method === 'initialize') return {
    protocolVersion: ['2024-11-05','2025-03-26','2025-06-18','2025-11-25'].includes(msg.params?.protocolVersion)
      ? msg.params.protocolVersion : '2025-06-18',
    capabilities: { tools: {} }, serverInfo: { name:host.server,version:host.version },
  };
  if (msg.method === 'ping') return {};
  if (msg.method === 'tools/list') return { tools };
  if (msg.method === 'tools/call') {
    try {
      const value = await callTool(msg.params.name, msg.params.arguments);
      return { content: [{ type: 'text', text: JSON.stringify(value) }] };
    } catch (e) {
      const reason = e.cmd || e.code || e instanceof SyntaxError
        ? '请检查本机 settings.json、'+host.name+' 程序和模型参数，运行 doctor 查看原因。' : e.message;
      return { isError: true, content: [{ type: 'text', text: reason }] };
    }
  }
}
// On Windows, .gemini can be a junction. Node resolves module URLs, but not argv[1].
if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  createInterface({ input: process.stdin }).on('line', async raw => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (msg?.id === undefined) return;
    if(msg.method==='initialize')void import('./integration.mjs').then(m=>m.onHostStart(startReceiver)).catch(()=>{});
    const result = await dispatch(msg);
    const response = result === undefined
      ? { error: { code: -32601, message: 'Method not found' } } : { result };
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...response }));
  });
}
