import {releases,lifecycle} from './integration.mjs';
import {approvals,policy} from './policy.mjs';
import { host } from './host.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { adapter } from './executor.mjs';
import { controls, listen } from './control.mjs';
import { installedRoot, updatesFor } from './updates.mjs';

export async function loadBridge(root) {
  root=await installedRoot(root);
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  if (pkg.name !== '@guanzhu.me/dsh-a2a') throw new Error('通信组件名称不匹配');
  const load = file => import(pathToFileURL(join(root, 'dist', file + '.js')).href);
  const modules = await Promise.all(['platform','plugin','oauth-callback','browser','task-runner','plugin-update','automatic-updates'].map(load));
  const sdk=Object.assign({version:pkg.version}, ...modules);
  for(const key of ['createPlatformBridgeConfig','startOAuthCallbackServer','createBridge','createPluginUpdater','createAutomaticUpdates','HarnessDrainUnconfirmedError'])
    if(typeof sdk[key]!=='function') throw new Error('通信组件接口不兼容');
  for(const key of ['start','status','connect','saveDescription','updateIdentity','confirmStopped','pauseForUpdate','stop'])
    if(typeof sdk.A2ABridge?.prototype[key]!=='function') throw new Error('通信组件缺少设备接口');
  return sdk;
}

export function device(config, stateDir) {
  return {
    authMode: 'platform', executionMode: 'a2a-message', profile: host.profile,
    deviceName: config.deviceName, deviceDescription: '',
    gatewayUrl: config.gatewayUrl, storageDirectory: join(stateDir, 'device'),
    clientId: config.clientId ?? 'dsh-a2a',
    redirectUri: 'http://127.0.0.1:'+(config.callbackPort??43127)+'/oauth/callback', pollIntervalMs:config.pollIntervalMs??3000,
    capabilities: ['workspace-write','workspace-network','auto','danger-full-access'].includes(config.sandbox)
      ? ['workspace.read', 'workspace.write'] : ['workspace.read'],
  };
}

export async function serve(config, stateDir, authorize, sdk, signal, observe = async () => {}, handoff) {
  let bridge, callback, closing, interval, finish, updates;
  let renewal,release;
  const watch=lifecycle(config,()=>observe.shutdown?.());
  const applied={};
  const inbox=approvals(config,reason=>{
    const id=/^Allow remote Agent task (.*)\?$/.exec(reason)?.[1];
    return bridge?.runner?.active?.get(id)?.signal??signal;
  },async()=>{if(observe.instance)await (await import('./panel.mjs')).openPanel()});
  async function renew() {
    renewal={};
    try {await bridge.reauthorize();return renewal}
    finally {renewal=undefined}
  }
  async function open(url) {
    if(renewal){renewal.url=url;renewal.expiresAt=bridge.status().pendingExpiresAt;return}
    // Only the originating panel receives the temporary URL, never the status file.
    if (handoff && await handoff(url, bridge.status().pendingExpiresAt)) return;
    await sdk.openAuthorizationUrl(url);
  }
  let prepared;
  while (!prepared) {
    try {
      prepared=await sdk.createPlatformBridgeConfig(device(config,stateDir),open,undefined,globalThis.fetch,signal);
    } catch(e) {
      if (!sdk.PlatformMetadataTransportError || !(e instanceof sdk.PlatformMetadataTransportError) || signal.aborted) throw e;
      await observe({phase:'reconnecting'});
      if(signal.aborted) {await observe({phase:'stopped'});return}
      await delay(3000);
      if(signal.aborted){await observe({phase:'stopped'});return}
    }
  }
  const closeCallback = () => {
    if (callback) closing = callback.close();
    callback = undefined;
  };
  try {
    prepared.config.oauth.prepareAuthorization = async () => {
      await closing;
      callback = await sdk.startOAuthCallbackServer(prepared.config.oauth.redirectUri,
        (code, state) => bridge.completeAuthorization(code, state),
        state => bridge.cancelAuthorization(state), { openDesktop: false });
    };
    // Closing a callback server from inside that same request must not block its response.
    prepared.config.oauth.authorizationCompleted = async () => { closeCallback(); };
    bridge = sdk.createBridge(adapter(config, sdk.HarnessDrainUnconfirmedError, undefined,
      prepared.directory && join(prepared.directory,host.id+'-contexts'),inbox), prepared.config);
    if (authorize === 'reauthorize') await bridge.reauthorize();
    else if (authorize) await bridge.connect();
    else await bridge.start();
    let last;
    async function report() {
      const s = bridge.status();
      const snapshot = { phase: (updates?.paused()||release?.busy())?'updating':s.phase, authorized:s.authorized, notice:s.notice, pendingExpiresAt:s.pendingExpiresAt,
        activeTasks:s.activeTasks, lastContactAt:s.lastContactAt, recovery:s.recoveryTasks?.length };
      const line=JSON.stringify(snapshot);
      if(line!==last)console.log(new Date().toISOString(),line);
      last=line;
      await observe({...snapshot,...applied,taskApproval:policy(config),pendingApprovals:inbox.list().length,staleMs:config.staleMs,...(finish?{control:true}:{})});
      updates?.notify();
      if(finish&&!signal.aborted&&!updates?.paused()&&!release.busy()&&snapshot.phase==='connected'){
        void watch(snapshot).catch(()=>{});
        void release.tick();
      }
      return snapshot.phase;
    }
    if (observe.instance) {
      updates=updatesFor(sdk,config,bridge,signal);
      release=releases(config,bridge,()=>observe.shutdown?.());
      const handle=controls(bridge,config,updates,renew,applied,inbox,release);
      finish=await listen(observe.instance,async(action,data)=>{
        try{return await handle(action,data)}
        finally{if(action!=='read')await report()}
      });
      updates.start();
    }
    const phase = await report();
    if (phase === 'authorization_required') throw new Error('此设备需要首次授权，请用 connect 启动');
    if (phase === 'authorizing') console.log('请在本机浏览器完成此设备的管竹授权。');
    await new Promise((resolve, reject) => {
      if (signal.aborted) return resolve();
      signal.addEventListener('abort', resolve, { once: true });
      interval = setInterval(() => {
        report().then(current => {
          if (current === 'authorization_required' || current === 'error') resolve();
        }, reject);
      }, config.heartbeatMs??5000);
    });
    if (!signal.aborted) throw new Error('连接停止，请检查上方授权或注册状态');
  } finally {
    inbox.close();
    finish?.();
    updates?.stop();
    clearInterval(interval);
    closeCallback();
    try {
      const phase = bridge?.status().phase;
      if (phase==='authorizing' && bridge.status().canCancelAuthorization) await bridge.cancelPendingAuthorization().catch(()=>{});
      await bridge?.stop();
      await closing;
      if (phase !== 'authorization_required' && phase !== 'error') await observe({ phase: 'stopped' });
    }
    finally { await prepared.release();release?.restart(); }
  }
}
