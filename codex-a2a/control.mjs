import {optionKeys,policy} from './policy.mjs';
import { host } from './host.mjs';
import { createServer, createConnection } from 'node:net';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { home,settingsPath } from './local.mjs';
import { selection } from './executor.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const endpoint = nonce => '\\\\.\\pipe\\' + host.id + '-a2a-' + hash(nonce);
const reject = message => { throw new Error(message); };
export const launchKey=c=>hash(JSON.stringify(optionKeys.map(k=>k==='websocket'?c.configuredSocket??c[k]??'':k==='executable'?c.configuredExecutable??c[k]??'':c[k])));
export const runKey = c => hash(JSON.stringify([launchKey(c),c.cwd,c.sandbox,c.profile,c.profiles,c.remoteProfiles,c.agentPreset??"default",c.toolPresets??{default:[]}]));
export function controls(bridge, config, updates, renew, applied={},inbox,release) {
  let accepted = config.deviceName, busy = false;
  return async (action, data={}) => {
    const s = bridge.status();
    if (action === 'read') {
      bridge.refreshDescription();
      return { runtime:applied,release:release?.status(),desktopPort:config.desktopPort,taskApproval:policy(config),dynamicModel:!!config.dynamicModel,pending:inbox?.list()??[],version:host.version, gatewayUrl:s.gatewayUrl, deviceKey:hash(JSON.stringify([s.gatewayUrl,s.deviceId])), agentPreset:config.agentPreset??'default',accepted, sandbox:config.sandbox, cwd:config.cwd, runKey:runKey(config),
        shared:s.sharedDescription, recoveryTasks:s.recoveryTasks, canReauthorize:s.canReauthorize,
        canRevoke:s.canRevokeAuthorization, updates:updates?.updater.status(), lastConnectedAt:s.lastConnectedAt };
    }
    if(release?.busy()&&action!=='answer')reject('插件正在升级');
    if (updates?.paused?.()) reject('通信组件正在更新，请稍后重试');
    if (busy) reject('设备正在处理另一项修改，请稍后重试');
    if (s.gatewayUrl !== data.gatewayUrl) reject('平台地址已更改，请先停止接单并连接新平台');
    busy=true;
    try {
      if(['releasecheck','releaseinstall'].includes(action)&&release)return await release.action(action,data.version);
      if(action==='answer'&&inbox)return inbox.answer(data);
      if (action==='apply') {
        const next=JSON.parse((await readFile(settingsPath,'utf8')).replace(/^\uFEFF/,''));
        if(next.gatewayUrl!==s.gatewayUrl || config.sandbox!==next.sandbox || launchKey(config)!==launchKey(next) || runKey(next)!==data.key)
          reject('配置已变化，请重新载入或重启接单');
        selection(next);
        for(const k of ['cwd','profile','profiles','remoteProfiles','agentPreset','toolPresets']) config[k]=next[k];
        Object.assign(applied,data.runtime);
        return {ok:true};
      }
      if (action==='check') return await updates.updater.check();
      if (action==='install') return await updates.updater.install(data.version);
      if (action==='automatic') {
        config.automaticUpdates=data.enabled===true;
        updates.refresh();
        return {enabled:config.automaticUpdates};
      }
      if (action==='cancel') { await bridge.cancelPendingAuthorization(); return {ok:true}; }
      if (action==='reauthorize') return renew();
      if (action==='revoke') { await bridge.revokeAuthorization(); return {revoked:true}; }
      if (!s.authorized || s.phase!=='connected') reject('设备尚未连接，无法同步到管竹');
      if (action==='name') {
        // Registration does not stop polling or cancel a turn.
        const name=data.name?.trim();
        if (!name || name.length>200) reject('设备名称无效');
        await bridge.updateIdentity({name,description:s.sharedDescription?.description??''});
        config.deviceName=accepted=name;
        return {name};
      }
      if (action==='description') {
        if(data.deviceKey!==hash(JSON.stringify([s.gatewayUrl,s.deviceId]))) reject('设备已更换，请刷新');
        if (!s.sharedDescription) reject('当前平台未提供共享描述接口');
        if (typeof data.description!=='string'||Array.from(data.description).length>1000) reject('描述最多 1000 字');
        if (data.expectedRevision!==s.sharedDescription.descriptionRevision) reject('管竹描述已更改，请先读取最新值');
        await bridge.saveDescription({gatewayUrl:s.gatewayUrl,deviceId:s.deviceId,
          description:data.description, expectedRevision:data.expectedRevision});
        const shared=bridge.status().sharedDescription;
        if (shared?.description!==data.description) reject('管竹描述已更改，未覆盖其他编辑。请读取最新值');
        return shared;
      }
      if (action==='release') {
        if (!s.recoveryTasks?.some(t=>t.canRelease && t.taskId===data.taskId && t.deliveryId===data.deliveryId))
          reject('此任务当前不可释放');
        await bridge.confirmStopped(data.taskId,data.deliveryId);
        return {ok:true};
      }
      reject('不支持的设备操作');
    } finally { busy=false; }
  };
}

// Local owner channel. The pipe name does not reveal the per-process nonce.
function receive(socket, callback) {
  socket.setEncoding('utf8');
  let input='';
  socket.on('data',chunk=>{
    input+=chunk;
    if(input.length>262144) return socket.destroy();
    if(!input.includes('\n')) return;
    socket.pause();
    try { callback(JSON.parse(input)); } catch { socket.destroy(); }
  });
}
export async function listen(nonce, handle) {
  const server=createServer(socket=>{
    socket.on('error',()=>{});
    socket.setTimeout(120000,()=>socket.destroy());
    receive(socket,request=>{
      if(request.nonce!==nonce) return socket.destroy();
      handle(request.action,request.data).then(
        result=>socket.end(JSON.stringify({result})+'\n'),
        e=>socket.end(JSON.stringify({error:/^[\u4e00-\u9fff]/u.test(e.message)?e.message:'管竹未确认操作，请刷新后重试'})+'\n'));
    });
  });
  await new Promise((resolve,reject)=>server.once('error',reject).listen(endpoint(nonce),resolve));
  return ()=>server.close();
}
export async function contact(action,data,expected) {
  const state=JSON.parse(await readFile(join(home,'status.json'),'utf8'));
  if (!state.control || Date.now()-state.updatedAt>(state.staleMs??20000) || state.phase==='stopped')
    reject('请先启动新版接单进程');
  const generation=hash(state.instance);
  if (expected && generation!==expected) reject('设备连接已变化，请刷新页面再操作');
  const result=await new Promise((resolve,reject)=>{
    const socket=createConnection(endpoint(state.instance));
    socket.setTimeout(action==='read'?2500:120000,()=>socket.destroy());
    socket.once('error',()=>reject(new Error('接单进程未响应，请刷新状态')));
    socket.once('close',()=>reject(new Error('未收到设备回执，请刷新状态')));
    socket.once('connect',()=>socket.write(JSON.stringify({nonce:state.instance,action,data})+'\n'));
    receive(socket,msg=>{
      socket.destroy();
      if(msg.error) reject(new Error(msg.error)); else resolve(msg.result);
    });
  });
  return action==='read'?{...result,generation}:result;
}
export async function liveSettings(c) {
  try {
    const {runKey:key, ...live}=await contact('read');
    if(live.gatewayUrl!==c.gatewayUrl) return {differentGateway:true};
    return {...live,restart:key!==runKey(c)};
  } catch { return null; }
}
