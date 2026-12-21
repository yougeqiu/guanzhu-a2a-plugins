import {defaults,optionKeys,validateOptions,policy} from './policy.mjs';
import { host } from './host.mjs';
import { createServer } from 'node:http';
import { fork } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { readFile, rename, writeFile, stat, readdir, realpath, unlink } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { isAbsolute, dirname, join } from 'node:path';
import { deviceStatus, requestStop, home, settingsPath, runtimeNode } from './local.mjs';
import { adapter, selection } from './executor.mjs';
import { loadBridge, device } from './bridge.mjs';
import { callTool, startReceiver } from './mcp.mjs';
import { contact, liveSettings, runKey, launchKey } from './control.mjs';
import { setTimeout as wait } from 'node:timers/promises';

const fields = [...optionKeys,'deviceName','deviceDescription','gatewayUrl','cwd','sandbox','profile','profiles','remoteProfiles','automaticUpdates','agentPreset','toolPresets'];
const message = text => { throw new Error(text); };
const view = c => Object.fromEntries(fields.map(k => [k,c[k]]));
const here = fileURLToPath(import.meta.url);
async function load(path) {
  const raw = await readFile(path, 'utf8');
  const config = JSON.parse(raw.replace(/^\uFEFF/,''));
  const revision = createHash('sha256').update(raw).digest('hex');
  return { config, revision };
}
export async function validate(input, sdk) {
  const c = view(input);
  validateOptions(c);
  if(c.automaticUpdates!==undefined && typeof c.automaticUpdates!=='boolean') message('自动更新设置无效');
  for (const [key,limit] of [['deviceName',200],['gatewayUrl',500],['cwd',4096]]) {
    if (typeof c[key] !== 'string' || !c[key].trim() || c[key].length > limit) message('请填写有效的设备名、平台地址和项目目录');
    c[key] = c[key].trim();
  }
  if (c.deviceDescription !== undefined && (typeof c.deviceDescription !== 'string' || c.deviceDescription.length > 1000))
    message('设备描述最多 1000 字');
  try { c.gatewayUrl = sdk.normalizePlatformOrigin(c.gatewayUrl); }
  catch { message('请填写 HTTPS 平台地址，不含路径、账号或查询参数'); }
  if (!isAbsolute(c.cwd) || !(await stat(c.cwd).catch(() => null))?.isDirectory()) message('找不到项目目录，请选择已存在的绝对路径');
  c.cwd = await realpath(c.cwd);
  if (!c.profiles || Array.isArray(c.profiles) || typeof c.profiles !== 'object' || !Array.isArray(c.remoteProfiles))
    message('模型预设格式不正确');
  for (const [name,p] of Object.entries(c.profiles)) {
    if (!name.trim() || name.length > 80 || ['__proto__','constructor','prototype'].includes(name)
        || !p || typeof p !== 'object' || Array.isArray(p)) message('请检查预设名称及内容');
    selection(c,name);
  }
  selection(c);
  for (const name of c.remoteProfiles) selection(c,name);
  return c;
}
export async function update(path, draft, revision, sdk) {
  const changes = await validate(draft, sdk);
  const lock = path + '.editing';
  const tmp = path + '.' + randomUUID();
  await writeFile(lock, '', {flag:'wx'}).catch(() => message('另一处正在保存，请稍后重试'));
  try {
    const saved = await load(path);
    if (saved.revision !== revision) message('配置已在别处修改。请重新加载后再保存。');
    await writeFile(tmp, JSON.stringify({...saved.config,...changes}, null, 2) + '\n', {flag:'wx', mode:0o600});
    await rename(tmp, path);
    return load(path);
  } finally {
    await unlink(tmp).catch(()=>{});
    await unlink(lock);
  }
}

async function directories(path) {
  if (!path) {
    const drives = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map(x=>x+':\\');
    const existing = await Promise.all(drives.map(async d => (await stat(d).catch(()=>null))?.isDirectory() ? d : null));
    return { path:'', parent:'', folders:existing.filter(Boolean) };
  }
  if (!/^[a-z]:[\\/]/i.test(path)) message('请指定本机盘符和目录');
  const dir = await realpath(path);
  const folders = (await readdir(dir,{withFileTypes:true})).filter(f => f.isDirectory() && !f.name.startsWith('.'))
    .map(f=>join(dir,f.name)).sort((a,b)=>a.localeCompare(b,'zh-CN',{numeric:true}));
  return { path:dir, parent:dirname(dir) === dir ? '' : dirname(dir), folders };
}

// The SDK has checked the OAuth destination. Keep the handoff in this panel only.
export function authorizationLink(open) {
  let pending, timer;
  function clear() { clearTimeout(timer); pending=undefined; }
  function receive(event) {
    clear();
    const url=URL.parse(event.url);
    if (!url || url.username || url.password || !Number.isFinite(event.expiresAt)
        || event.expiresAt<=Date.now() || !(url.protocol==='https:' ||
        (url.protocol==='http:' && ['127.0.0.1','localhost','[::1]'].includes(url.hostname)))) return;
    pending={url:url.href,expiresAt:event.expiresAt};
    timer=setTimeout(clear,Math.min(event.expiresAt-Date.now(),600000));
    timer.unref();
    // The user can still continue from the panel if the system browser fails.
    void open(url.href).catch(()=>{});
  }
  function decorate(status) {
    if (!pending || status.phase!=='authorizing' || status.pendingExpiresAt!==pending.expiresAt
        || Date.now()>=pending.expiresAt) return status;
    return {...status,authorizationUrl:pending.url};
  }
  return {receive,decorate,clear};
}

async function action(name, input, path, sdk, auth) {
  const { config, revision } = await load(path);
  const panelStatus=async()=>{
    const status=auth.decorate(await deviceStatus());
    if(path===settingsPath && ['connected','authorizing','reconnecting'].includes(status.phase)) {
      status.live=await liveSettings(config);
      Object.assign(status,status.live?.runtime);
    }
    return status;
  };
  if (name === 'load') {
    const pkg = JSON.parse(await readFile(new URL(host.manifest,import.meta.url),'utf8'));
    const projects=path===settingsPath ? await host.projects().catch(()=>[]) : [];
    return { projects, sessions:host.id==='antigravity'&&path===settingsPath?await (await import('./sync.mjs')).recent():[],defaults:{...defaults,taskApproval:policy(config)}, config:view(config), revision, plugin:pkg.version, bridge:sdk.version, status:await panelStatus() };
  }
  if (name === 'status') return panelStatus();
  if (name === 'folders') return directories(input.path);
  if (name === 'plugins') return host.plugins(config);
  if (name === 'models') return callTool('list_models');
  if (name === 'latest') {
    const r = await fetch('https://registry.npmjs.org/@guanzhu.me%2fdsh-a2a/latest',{signal:AbortSignal.timeout(9000)});
    if (!r.ok) message('无法访问 npm 版本信息');
    return { version:(await r.json()).version };
  }
  if (input.revision !== revision) message('配置已在别处修改，请重新加载。');
  if (name === 'save') {
    const next = await update(path,input.config,revision,sdk);
    const result={config:view(next.config), revision:next.revision, notices:[]};
    if(path===settingsPath && next.config.gatewayUrl===config.gatewayUrl) {
      const send=async (op,values,ok)=>{
        try {
          if(!input.generation) message('当前未连接新版设备，需重新启动接单');
          await contact(op,{gatewayUrl:config.gatewayUrl,...values},input.generation);
          result.notices.push(ok);
        } catch(e) {result.partial=true;result.notices.push(e.message);}
      };
      if(next.config.deviceName!==config.deviceName)
        await send('name',{name:next.config.deviceName},'管竹已接受设备名称注册');
      if(!!config.automaticUpdates!==!!next.config.automaticUpdates)
        await send('automatic',{enabled:next.config.automaticUpdates},'自动更新设置已应用');
      if(input.generation && config.sandbox===next.config.sandbox && launchKey(config)===launchKey(next.config) && runKey(config)!==runKey(next.config)) {
        try {
          const runtime=await callTool('check_model');
          await send('apply',{runtime,key:runKey(next.config)},'预检通过，下一次接单采用新设置，已有会话保留模型');
        } catch {
          result.partial=true;result.notices.push('模型或工作区预检失败，正在运行的配置尚未改变');
        }
      }
    }
    return result;
  }
  if (path !== settingsPath) message('测试环境已隔离');
  if(['releasecheck','releaseinstall','answer','name','description','release','check','install'].includes(name)){
    if(!input.generation) message('请刷新设备连接状态');
    return contact(name,{...input,name:config.deviceName,gatewayUrl:config.gatewayUrl},input.generation);
  }
  if(input.generation && ['reauthorize','revoke','stop'].includes(name)){
    const status=await deviceStatus();
    if(name!=='stop'||status.phase==='authorizing'){
      const result=await contact(name==='stop'?'cancel':name,{gatewayUrl:config.gatewayUrl},input.generation);
      if(result.url) auth.receive(result);else auth.clear();
      return {revoked:result.revoked};
    }
  }
  if(name==='restart'){
    await callTool('check_model');
    await requestStop();
    for(let i=0;i<30;i++) {
      await wait(500);
      if((await deviceStatus()).phase==='stopped') return startReceiver('serve');
    }
    message('尚未确认旧进程退出，请刷新状态后启动');
  }
  if (name === 'verify') return callTool('check_model',{profile:config.profile});
  if (name === 'stop') { await requestStop(); auth.clear(); return {requested:true}; }
  if (['connect','serve','reauthorize','revoke'].includes(name)) {
    const status = await deviceStatus();
    if (!['not_started','stale','stopped','authorization_required','error'].includes(status.phase)
        || status.activeTasks || status.recovery) message('请先等待任务结束并停止接单');
    if (name !== 'revoke') return startReceiver(name,[],auth.receive);
    const prepared = await sdk.createPlatformBridgeConfig(device(config,home),()=>{});
    try {
      const link = sdk.createBridge(adapter(config,sdk.HarnessDrainUnconfirmedError),prepared.config);
      await link.revokeAuthorization();
      return {revoked:true};
    } finally { await prepared.release(); }
  }
  message('不支持此操作');
}

export async function createPanel(path = settingsPath, openAuthorization) {
  const initial=(await load(path)).config;
  const sdk = await loadBridge(initial.bridgeRoot);
  const auth=authorizationLink(openAuthorization ?? sdk.openAuthorizationUrl);
  const key = randomUUID();
  const assets = new Map([['/', ['panel.html','text/html']], ['/panel.css',['panel.css','text/css']], ['/panel.js',['panel.js','text/javascript']]]);
  let origin, last = Date.now();
  const server = createServer(async (req, res) => {
    const send = (code, obj) => {res.writeHead(code,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(obj));};
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Content-Security-Policy',"default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; object-src 'none'");
    try {
      if ('http://'+req.headers.host !== origin) return send(403,{});
      if (req.method === 'GET' && assets.has(req.url)) {
        const [file,mime] = assets.get(req.url);
        const body = await readFile(new URL(file,import.meta.url));
        res.writeHead(200,{'Content-Type':mime+'; charset=utf-8'}); res.end(body); return;
      }
      if (req.method !== 'POST' || req.headers.origin !== origin || req.headers['x-panel'] !== key
          || !/^\/api\/[a-z]+$/.test(req.url)) return send(403,{});
      let body='';
      req.setEncoding('utf8');
      for await (const part of req) {
        body+=part;
        if (body.length > 131072) return send(413,{error:'配置内容过长'});
      }
      last = Date.now();
      send(200,await action(req.url.slice(5), JSON.parse(body),path,sdk,auth));
    } catch(e) {
      const error = e.cmd || e.code || e instanceof SyntaxError ? '操作失败，请检查目录、模型配置和接单进程。' : e.message;
      send(400,{error});
    }
  });
  await new Promise((ok,fail)=>server.once('error',fail).listen(0,'127.0.0.1',ok));
  origin='http://127.0.0.1:'+server.address().port;
  const idle=setInterval(()=>{if (Date.now()-last>(initial.panelIdleMs??900000)) server.close();},30000);
  server.once('close',()=>{ clearInterval(idle); auth.clear(); });
  return {server,origin,key,open:()=>sdk.openAuthorizationUrl(origin+'/#'+key)};
}

export async function openPanel() {
  const child = fork(here, ['--open'], {execPath:runtimeNode, execArgv:[], windowsHide:true, detached:true, silent:true});
  child.stdout.resume(); child.stderr.resume();
  await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('设置页启动超时')),12000);
    child.once('message',m=>{clearTimeout(timer);m.ok ? resolve() : reject(new Error('无法打开设置页，请检查本机配置和浏览器'));});
    child.once('error',reject);
    child.once('exit',()=>{ clearTimeout(timer);reject(new Error('设置页已退出')); });
  }).finally(()=>{
    child.stdin.end(); child.stdout.destroy(); child.stderr.destroy();
    if (child.connected) child.disconnect();
    child.unref();
  });
}
if (process.argv[1]===here && process.argv[2]==='--open') {
  try { const p=await createPanel(); await p.open(); process.send?.({ok:true}); }
  catch { process.send?.({ok:false},()=>process.exit(1)); }
}
