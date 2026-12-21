import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { probeCommand } from './rpc.mjs';
import { adapter, checkThread, decodeMessage, execute, selection } from './executor.mjs';
import { loadBridge, device, serve } from './bridge.mjs';
import { bridgeRoot } from './local.mjs';
import { callTool } from './mcp.mjs';

const config = {
  cwd: process.cwd(), sandbox: 'read-only', profile: 'normal', remoteProfiles: ['custom'],
  profiles: { normal: {}, custom: { model: 'local/model-X', modelProvider: 'custom', effort: 'high',
    serviceTier: 'priority', config: { model_context_window: 32000 } } },
};
const message = { role: 'ROLE_USER', messageId: 'm', parts: [{ text: '  hello "你"\n' }, { text: '二' }],
  metadata: { codex: { profile: 'custom' } } };
const job = decodeMessage(message, config);
const context = () => ({ signal: new AbortController().signal });
class Unconfirmed extends Error {}
function fake(mode = 'completed') {
  const events = new EventEmitter();
  const calls = [];
  const event = { threadId: 'thread', turn: { id: 'turn', status: mode } };
  return { events, calls, close() {}, async call(method, params) {
    calls.push({ method, params });
    if (method === 'thread/start') return {
      ...params, model: mode === 'fallback' ? 'other' : params.model, thread: { id: 'thread' },
      sandbox: { type: 'readOnly', networkAccess: false }, reasoningEffort: 'high',
    };
    if (method === 'turn/start') {
      events.emit('turn/completed', { ...event, threadId: 'elsewhere' });
      events.emit('turn/completed', { ...event, turn: { id: 'old', status: 'failed' } });
      if (mode === 'disconnect') events.emit('disconnect');
      else if (!mode.startsWith('cancel')) events.emit('turn/completed', event);
      return { turn: { id: 'turn' } };
    }
    if (method === 'turn/interrupt' && mode === 'cancel')
      events.emit('turn/completed', { ...event, turn: { id: 'turn', status: 'interrupted' } });
    if (method === 'thread/read') return { thread: { id: 'thread', turns: [
      { id: 'old', status: 'completed', items: [{ type: 'agentMessage', text: 'not this' }] },
      { id: 'turn', status: 'completed', items: [
        { type: 'agentMessage', phase: 'commentary', text: 'progress' },
        { type: 'agentMessage', phase: 'final_answer', text: '验收通过' },
      ] },
    ] } };
  } };
}

test('custom provider and model settings reach the correct calls, preserving input', async () => {
  const rpc = fake();
  const result = await execute(rpc, job, context(), Unconfirmed);
  assert.equal(result.text, '验收通过');
  assert.equal(rpc.calls[0].params.modelProvider, 'custom');
  assert.equal(rpc.calls[0].params.config.model_context_window, 32000);
  assert.equal(rpc.calls[1].params.model, 'local/model-X');
  assert.equal(rpc.calls[1].params.effort, 'high');
  assert.equal(rpc.calls[1].params.serviceTier, 'priority');
  assert.equal(rpc.calls[1].params.input[0].text, '  hello "你"\n\n二');
  assert.equal(rpc.calls[2].params.includeTurns, true);
  assert.equal(rpc.events.listenerCount('turn/completed'), 0);
});
test('full access and workspace networking require the matching thread and command policy',async()=>{
  for(const [sandbox,policy] of [
    ['workspace-network',{type:'workspaceWrite',networkAccess:true}],
    ['danger-full-access',{type:'dangerFullAccess'}],
  ]){
    const c={...config,sandbox}, {start}=selection(c);
    const result={cwd:c.cwd,thread:{id:'thread'},approvalPolicy:'never',sandbox:policy};
    assert.equal(start.sandbox,sandbox==='workspace-network'?'workspace-write':sandbox);
    assert.deepEqual(device(c,'root').capabilities,['workspace.read','workspace.write']);
    checkThread(start,result);
    if(sandbox==='danger-full-access')
      assert.throws(()=>checkThread(start,{...result,approvalPolicy:'on-request'}),/权限/);
    const rpc={async call(method,p){
      assert.equal(method,'command/exec');
      assert.deepEqual(p.sandboxPolicy,policy);
      return {exitCode:0,stdout:'A2A_READY'};
    }};
    assert.ok(await probeCommand(rpc,c.cwd,policy,start));
    const wrong={type:'workspaceWrite',networkAccess:false};
    assert.throws(()=>checkThread(start,{...result,sandbox:wrong}),/权限/);
    await assert.rejects(probeCommand(rpc,c.cwd,wrong,start),/权限/);
    assert.throws(()=>checkThread(selection(config).start,result),/权限/);
  }
});
test('remote is restricted to named opt-in profiles and text', () => {
  for (const meta of [{ profile: 'normal' }, { profile: 'toString' }, { cwd: '/tmp' },
    { profile: 'custom', sandbox: 'danger-full-access' }, { model: 'local/model-X' }]) {
    assert.throws(() => decodeMessage({ ...message, metadata: { codex: meta } }, config));
  }
  for (const parts of [[], [{ text: ' ' }], [{ text: 'a', data: {} }], [{ uri: 'file:' }]])
    assert.throws(() => decodeMessage({ ...message, parts }, config));
  assert.deepEqual(selection({ ...config, profiles: { normal: { config: { mcp_servers: {} } } } }).start.config.mcp_servers,{});
  assert.throws(()=>decodeMessage({...message,metadata:{codex:{config:{mcp_servers:{}}}}},{...config,dynamicModel:true}));
  assert.throws(() => selection({ ...config, sandbox: 'unknown' }));
});
test('reject unexpected model before submitting any input', async () => {
  const rpc = fake('fallback');
  await assert.rejects(execute(rpc, job, context(), Unconfirmed), /model/);
  assert.equal(rpc.calls.length, 1);
});
test('failed and disconnected turns do not generate a successful artifact', async () => {
  await assert.rejects(execute(fake('failed'), job, context(), Unconfirmed), /failed/);
  await assert.rejects(execute(fake('disconnect'), job, context(), Unconfirmed), Unconfirmed);
});
test('interrupt exact turn and fence unconfirmed cancellation', async () => {
  for (const mode of ['cancel','cancel-timeout']) {
    const rpc = fake(mode);
    const ctl = new AbortController();
    const run = execute(rpc, job, { signal: ctl.signal, reportProgress(p) {
      if (p.stage === 'running') ctl.abort();
    } }, Unconfirmed, 25);
    await assert.rejects(run, mode === 'cancel' ? { name: 'AbortError' } : Unconfirmed);
    assert.deepEqual(rpc.calls.at(-1), { method: 'turn/interrupt', params: { threadId: 'thread', turnId: 'turn' } });
  }
});
test('isolated device advertises read only', () => {
  const settings = device(config, 'root');
  assert.deepEqual(settings.capabilities, ['workspace.read']);
  assert.equal(settings.storageDirectory, join('root', 'device'));
  assert.equal(settings.executionMode, 'a2a-message');
});
test('MCP rejects unknown keys and never treats strings as authorization flags', async () => {
  await assert.rejects(callTool('start_receiver', { authorize: 'yes' }), /不支持/);
  await assert.rejects(callTool('check_model', { cwd: 'new directory' }), /不支持/);
  await assert.rejects(callTool('start_receiver', { settings: 'other.json' }), /不支持/);
});
test('receiver uses saved grants only and drains on owner stop', async () => {
  const history = [];
  const ctl = new AbortController();
  const sdk = {
    createPlatformBridgeConfig: async () => ({
      config: { oauth: {} }, release: async () => history.push('released'),
    }),
    createBridge: () => ({
      start: async () => history.push('start'), status: () => ({ phase: 'connected', activeTasks: 0 }),
      stop: async () => history.push('drain'),
    }),
  };
  await serve(config, 'test', false, sdk, ctl.signal, async snapshot => {
    history.push(snapshot.phase);
    ctl.abort();
  });
  assert.deepEqual(history, ['start','connected','drain','stopped','released']);
});
test('installed A2A TaskRunner handles lease, deduplication and result without a gateway', async t => {
  const sdk = await loadBridge(process.env.CODEX_A2A_BRIDGE_ROOT ?? bridgeRoot);
  const dir = await mkdtemp(join(tmpdir(), 'codex-link-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const rpc = fake();
  const harness = adapter(config, sdk.HarnessDrainUnconfirmedError, async () => rpc);
  const reports = [];
  const runner = new sdk.TaskRunner(harness, ['workspace.read'], {},
    async (id, event) => reports.push(event), () => {},
    (msg, ctx) => harness.agents.run('', msg, ctx), async () => 'local-test',
    { storageDirectory: dir, getTask: async () => ({ state: 'TASK_STATE_WORKING' }) });
  await runner.initialize(1, 1);
  const task = { id: 't', contextId: 'ctx', state: 'TASK_STATE_SUBMITTED' };
  const event = { type: 'task', envelope: { task, message, deliveryId: 'd', executionMode: 'a2a-message' } };
  await runner.handle(event);
  await runner.handle(event);
  await runner.stop();
  assert.equal(rpc.calls.filter(c => c.method === 'turn/start').length, 1);
  const success = reports.find(r => r.state === 'TASK_STATE_COMPLETED');
  assert.equal(success?.artifacts[0].parts[0].text, '验收通过');
  assert.equal(success.execution.phase, 'drained');
  assert.equal(success.diagnostics.local_turn_id, 'turn');
  assert.ok(!JSON.stringify(reports).includes('hello'));
});
