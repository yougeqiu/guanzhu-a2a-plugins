import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect, standaloneEnv } from './rpc.mjs';

export const desktopUrl = 'ws://127.0.0.1:8798';
const script = fileURLToPath(new URL('./desktop.ps1', import.meta.url));

export async function desktopAction(action, config, expected) {
  const ps = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const args = ['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',script,'-Action',action,'-Port',String(config.desktopPort??8798)];
  if (expected) args.push('-ExpectedServer',String(expected.server),'-ExpectedDesktop',String(expected.desktop));
  const env = standaloneEnv(process.env, action === 'prepare' ? config.xbotCliPath : undefined);
  // The new Desktop and server outlive the old Desktop's session and IPC pipes.
  for (const name of ['CODEX_APP_SERVER_WS_URL','CODEX_APP_TOOLS_PIPE_PATH','CODEX_THREAD_ID',
    'CODEX_SESSION_ID','CODEX_TOOL_CALL_ID','CODEX_MCP_PARENT_BINDING','CODEX_MCP_PARENT_PID',
    'CODEX_A2A_PANEL_IPC','CODEX_INTERNAL_ORIGINATOR_OVERRIDE','ELECTRON_RUN_AS_NODE']) delete env[name];
  try {
    const {stdout} = await promisify(execFile)(ps, args, {
      windowsHide:true, timeout:action === 'attach' ? (config.attachMs??95000) : (config.prepareMs??40000), env,
    });
    return JSON.parse(stdout);
  } catch (e) {
    if (e.stderr?.includes('port-conflict')) throw Error('8798 已由其他服务占用，未向该端口发送任务');
    if (e.stderr?.includes('desktop-busy')) throw Error('Codex 窗口无法正常关闭，请先处理桌面提示');
    throw Error('Codex 桌面端未能确认连接本机 8798，已停止派发');
  }
}

// Share only the transition. Each job needs its own RPC subscription and cancellation.
export function desktopGate(config, action = desktopAction, open = connect) {
  const target = {...config, websocket:config.desktopPort?'ws://127.0.0.1:'+config.desktopPort:desktopUrl};
  let pending, retryAt = 0;
  async function prepare(signal) {
    const state = await action('prepare', config);
    signal.throwIfAborted();
    if (!state.server) throw Error('Codex 共享服务未就绪');
    if (state.attached) return;
    if (Date.now() < retryAt) throw Error('Codex 刚刚尝试重启，请稍后重试');
    // Verify the app-server protocol before closing any window.
    const probe = await open(target);
    try {
      signal.throwIfAborted();
      retryAt = Date.now() + (config.retryDesktopMs??120000);
      const next = await action('attach', config, state);
      if (!next.attached || next.server !== state.server) throw Error('桌面未接入指定的 Codex 服务');
      retryAt = 0;
    } finally { probe.close(); }
  }
  return async signal => {
    signal.throwIfAborted();
    pending ??= prepare(signal).finally(() => { pending = undefined; });
    await pending;
    signal.throwIfAborted();
    return open(target);
  };
}
