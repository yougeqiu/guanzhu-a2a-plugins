#!/usr/bin/env node
import { desktopExe } from './host.mjs';
import { homedir, hostname } from 'node:os';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve, isAbsolute } from 'node:path';
import { parseArgs } from 'node:util';
import { connect, catalog, probeCommand } from './rpc.mjs';
import { selection, execute, checkThread } from './executor.mjs';
import { loadBridge, serve } from './bridge.mjs';
import { home, settingsPath, monitor, deviceStatus, requestStop, bridgeRoot } from './local.mjs';

const defaults = {
  deviceName: 'Codex Desktop (' + hostname() + ')', gatewayUrl: 'https://agent.guanzhu.me',
  bridgeRoot, cwd: join(home, 'workspace'), sandbox: 'read-only',
  websocket: '', profile: 'default', remoteProfiles: [],
  profiles: { default: {} },
};

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true, options: Object.fromEntries(
      ['profile','model','provider','effort','tier','summary','personality','file','settings']
        .map(k => [k, { type: 'string' }])),
  });
  const [command] = positionals;
  if (positionals.length !== 1 || !['init','models','doctor','run','connect','serve','status','stop','reauthorize','settings'].includes(command)) {
    console.log('codex-a2a init | settings | models | doctor | run --file task.txt | connect | reauthorize | serve | status | stop');
    console.log('--settings PATH --profile NAME --model ID --provider ID --effort LEVEL --tier ID --summary MODE --personality NAME');
    console.log('配置文件', settingsPath);
    if (command && command !== 'help') process.exitCode = 1;
    return;
  }
  const path = resolve(values.settings ?? settingsPath);
  if (command === 'settings') return (await import('./panel.mjs')).openPanel();
  if (command === 'status') return console.log(JSON.stringify(await deviceStatus()));
  if (command === 'stop') {
    await requestStop();
    return console.log('已请求停止。请在 5 秒后核对 status。');
  }
  if (command === 'init') {
    await mkdir(defaults.cwd, { recursive: true });
    await writeFile(path, JSON.stringify(defaults, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log('已新建本机配置', path);
    return;
  }
  const config = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
  // Management commands and startup checks must never restart the user's window.
  config.configuredSocket=config.websocket;
  config.autoDesktop = config.websocket === 'desktop-auto';
  if (config.autoDesktop) config.websocket = '';
  config.configuredExecutable=config.executable??'';
  config.executable ||= process.env.CODEX_A2A_EXE;
  if (config.websocket === 'desktop') {
    const state = join(homedir(), '.codex-desktop', 'state.json');
    const saved = await readFile(state, 'utf8').catch(() => '');
    config.websocket = process.env.CODEX_APP_SERVER_WS_URL ||
      (saved && JSON.parse(saved.replace(/^\uFEFF/, '')).websocketUrl) || 'ws://127.0.0.1:'+(config.desktopPort??8798);
  }
  if (!config.autoDesktop) config.websocket ||= process.env.CODEX_APP_SERVER_WS_URL;
  if (!config.websocket && !config.executable) config.executable = desktopExe();
  if (!config.websocket && (!config.executable || !isAbsolute(config.executable)))
    throw new Error('请使用 codex-a2a.ps1 或设置本机 executable 绝对路径');
  if (command === 'models') {
    const rpc = await connect(config);
    try { console.log(JSON.stringify(await catalog(rpc), null, 2)); } finally { rpc.close(); }
    return;
  }
  if (!isAbsolute(config.cwd)) throw new Error('cwd 必须是已存在的绝对路径');
  config.cwd = await realpath(config.cwd);
  config.profile = values.profile ?? config.profile;
  selection(config);
  for (const name of config.remoteProfiles ?? []) selection(config, name);
  const override = { model: values.model, modelProvider: values.provider, effort: values.effort,
    serviceTier: values.tier, summary: values.summary, personality: values.personality };
  for (const [key, value] of Object.entries(override)) {
    if (value !== undefined) config.profiles[config.profile][key] = value;
  }
  const options = selection(config);
  const stop = new AbortController();
  for (const sig of ['SIGINT','SIGTERM']) process.once(sig, () => stop.abort());
  const rpc = await connect(config);
  let runtime;
  try {
    if (command === 'run') {
      if (!values.file) throw new Error('需要 --file 指定 UTF-8 任务正文');
      const text = await readFile(values.file, 'utf8');
      if (!text.trim()) throw new Error('任务正文为空');
      const result = await execute(rpc, { ...options, text }, {
        signal: stop.signal, reportProgress: async p => console.error(JSON.stringify(p)),
      }, Error);
      console.log(JSON.stringify(result));
      return;
    }
    const response = await rpc.call('thread/start', { ...options.start, ephemeral: true });
    checkThread(options.start, response);
    const commandReady=config.probeEnabled!==false && await probeCommand(rpc,options.start.cwd,response.sandbox,options.start,config.probeMs);
    runtime = { commandReady,transport: config.autoDesktop ? 'desktop-auto' : config.websocket ? 'shared-ws' : 'stdio',
      profile: config.profile, model: response.model, provider: response.modelProvider,
      effort: response.reasoningEffort, tier: response.serviceTier, sandbox: response.sandbox.type, approval:response.approvalPolicy,
      networkAccess:response.sandbox.type==='dangerFullAccess'||response.sandbox.networkAccess===true };
    console.log(JSON.stringify(runtime));
  } finally { rpc.close(); }
  const sdk = await loadBridge(config.bridgeRoot);
  if (!config.gatewayUrl || !config.deviceName?.trim()) throw new Error('缺少管竹地址或设备名');
  sdk.normalizePlatformOrigin(config.gatewayUrl);
  if (command === 'doctor') {
    console.log('Codex 参数和 A2A '+sdk.version+' 本地模块通过检查。未连接管竹，未派单。');
    return;
  }
  stop.signal.throwIfAborted();
  const handoff = process.send && process.env.CODEX_A2A_PANEL_IPC === '1'
    ? (url, expiresAt) => new Promise(resolve => {
        if (!process.connected) return resolve(false);
        process.send({ type: 'authorization', url, expiresAt }, err => resolve(!err));
      }) : undefined;
  await serve(config, home, command === 'reauthorize' ? command : command === 'connect',
    sdk, stop.signal, monitor(runtime, stop), handoff);
}

main().catch(e => {
  if (e.name === 'AbortError') return;
  if (process.connected && process.env.CODEX_A2A_PANEL_IPC === '1') {
    const http = /authorization request failed \((\d{3})\)/i.exec(e.message)?.[1];
    const reason = e.code === 'EADDRINUSE' ? '回调端口 43127 已被占用，请先完成或取消另一项授权。'
      : http ? '平台拒绝授权申请（HTTP ' + http + '），请核对平台地址和设备信息。'
      : /fetch failed|metadata/i.test(e.message) ? '无法访问平台授权服务，请检查地址与网络。'
      : /lock|another.*process/i.test(e.message) ? '另一进程已占用该设备，请先刷新状态。'
      : '接单程序启动失败，请检查平台、工作区和模型配置。';
    process.send({type:'startupError', reason}, () => {});
  }
  if (e.code === 'EEXIST') console.error('已有配置，未覆盖。', settingsPath);
  else if (e instanceof SyntaxError) console.error('配置 JSON 格式错误');
  else console.error(e.message.replace(/https?:\/\/[^\s]+/g, '[URL]'));
  process.exitCode = 1;
});
