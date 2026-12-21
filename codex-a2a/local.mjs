import { host } from './host.mjs';
import { randomUUID } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const home = join(process.env.LOCALAPPDATA || homedir(), host.folder);
export const settingsPath = join(home, 'settings.json');
export const bridgeRoot = join(home, 'runtime', 'node_modules', '@guanzhu.me', 'dsh-a2a');
export const runtimeNode = process.execPath;
const statusFile = join(home, 'status.json');
const stopFile = join(home, 'stop.json');

async function json(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
}

export async function deviceStatus() {
  const s = await json(statusFile);
  if (!s) return { phase: 'not_started' };
  const { phase, authorized, notice, lastContactAt, activeTasks, recovery, profile, model, effort, updatedAt } = s;
  const stale = Date.now() - updatedAt > (s.staleMs??20000) && !['stopped','authorization_required','error'].includes(phase);
  return { phase: stale ? 'stale' : phase, authorized, notice, pendingExpiresAt: s.pendingExpiresAt,
    taskApproval:s.taskApproval,pendingApprovals:s.pendingApprovals,tier: s.tier, provider: s.provider, sandbox:s.sandbox, approval:s.approval, networkAccess:s.networkAccess, transport:s.transport, commandReady:s.commandReady,
    lastContactAt, activeTasks, recovery, profile, model, effort, updatedAt };
}

export async function requestStop() {
  const state = await json(statusFile);
  if (!state || ['stopped','authorization_required','error'].includes(state.phase) || Date.now() - state.updatedAt > (state.staleMs??20000))
    throw new Error('没有发现可停止的接单进程');
  if (state.activeTasks || state.recovery || state.phase==='updating') throw new Error('有任务或更新进行中，暂不停止');
  await writeFile(stopFile, JSON.stringify({ instance: state.instance }));
}

export function monitor(runtime, stop) {
  const instance = randomUUID();
  const tmp = statusFile + '.' + instance;
  let pending = Promise.resolve();
  const observe = snapshot => {
    pending = pending.catch(() => {}).then(async () => {
      await writeFile(tmp, JSON.stringify({ ...runtime, ...snapshot, instance, updatedAt: Date.now() }));
      await rename(tmp, statusFile);
      if (snapshot.phase!=='updating' && !snapshot.activeTasks && !snapshot.recovery && (await json(stopFile))?.instance === instance)
        stop.abort();
    });
    return pending;
  };
  observe.instance=instance;
  observe.shutdown=()=>stop.abort();
  return observe;
}
