import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { standaloneEnv,probeCommand } from './rpc.mjs';
import { destination,execute,selection } from './executor.mjs';
import { desktopGate } from './desktop.mjs';

test('dispatch rechecks the actual Desktop connection, never restarts an attached Desktop',async()=>{
  const actions=[];
  const gate=desktopGate({websocket:'ws://127.0.0.1:1234'},async action=>{
    actions.push(action);
    return {server:42,desktop:77,attached:true};
  },async config=>config.websocket);
  const {signal}=new AbortController();
  assert.equal(await gate(signal),'ws://127.0.0.1:8798');
  await gate(signal);
  assert.deepEqual(actions,['prepare','prepare']);
});

test('concurrent jobs share a single restart after the server handshake and get separate clients',async()=>{
  const calls=[];
  const gate=desktopGate({},async (action,_,state)=>{
    calls.push(action);
    if(action==='prepare')return {server:42,desktop:77,attached:false};
    assert.equal(state.desktop,77);
    return {server:42,desktop:78,attached:true};
  },async config=>{
    assert.equal(config.websocket,'ws://127.0.0.1:8798');
    calls.push('open');
    return {close(){calls.push('close')}};
  });
  const {signal}=new AbortController();
  const [a,b]=await Promise.all([gate(signal),gate(signal)]);
  assert.notEqual(a,b);
  assert.deepEqual(calls,['prepare','open','attach','close','open','open']);
});

test('port conflicts, failed initialization and cancellation never trigger Desktop shutdown',async()=>{
  for(const reason of ['conflict','init','cancel']){
    const stop=new AbortController(),calls=[];
    const gate=desktopGate({},async action=>{
      calls.push(action);
      if(reason==='conflict')throw Error(reason);
      if(reason==='cancel')stop.abort();
      return {server:2,desktop:1,attached:false};
    },async()=>{throw Error('init')});
    await assert.rejects(gate(stop.signal),reason==='cancel'?{name:'AbortError'}:new RegExp(reason));
    assert.deepEqual(calls,['prepare']);
  }
});

test('missing Desktop starts once and a failed attachment cannot cause a restart loop or stdio fallback',async()=>{
  const {signal}=new AbortController(),calls=[];
  const gate=desktopGate({},async action=>{
    calls.push(action);
    return {server:42,desktop:0,attached:false};
  },async()=>({close(){calls.push('close')}}));
  await assert.rejects(gate(signal),/未接入/);
  await assert.rejects(gate(signal),/稍后重试/);
  assert.deepEqual(calls,['prepare','attach','close','prepare']);
});

test('standalone child drops registered-core marker without changing parent or permission profile',()=>{
  const parent={CODEX_WINDOWS_REGISTERED_CORE:'1',CODEX_PERMISSION_PROFILE:'workspace',Path:'original'};
  const env=standaloneEnv(parent);
  assert.equal(parent.CODEX_WINDOWS_REGISTERED_CORE,'1');
  assert.equal(env.CODEX_WINDOWS_REGISTERED_CORE,undefined);
  assert.equal(env.CODEX_PERMISSION_PROFILE,'workspace');
  assert.throws(()=>standaloneEnv(parent,'untrusted.cmd'));
});

test('new task selects only the exact workspace and adds the persisted thread to the desktop section',async()=>{
  const cwd=process.cwd(), calls=[],events=new EventEmitter();
  const sandbox={type:'workspaceWrite',networkAccess:false,writableRoots:[]};
  const rpc={events,async call(method,p){
    calls.push([method,p]);
    if(method==='threadSection/list')return {data:[{name:'管竹派单',id:'section'}]};
    if(method==='project/list')return {data:[
      {id:'wider',roots:[{path:cwd},{path:'other'}]},{id:'project',roots:[{path:cwd}]}]};
    if(method==='thread/start')return {thread:{id:'th'},cwd,sandbox};
    if(method==='command/exec'){
      assert.deepEqual(p.sandboxPolicy,sandbox);
      assert.equal(p.cwd,cwd);
      return {exitCode:0,stdout:'A2A_READY\r\n'};
    }
    if(method==='turn/start'){
      events.emit('turn/completed',{threadId:'th',turn:{id:'turn',status:'completed'}});
      return {turn:{id:'turn'}};
    }
    if(method==='thread/read')return {thread:{id:'th',turns:[{id:'turn',status:'completed',
      items:[{type:'agentMessage',text:'ok'}]}]}};
    return {};
  }};
  const dest=await destination(rpc,cwd);
  assert.deepEqual(dest,{projectId:'project',sectionId:'section'});
  const job=selection({cwd,sandbox:'workspace-write',profile:'default',profiles:{default:{}}});
  job.start.projectId=dest.projectId;
  job.desktop={...dest,name:'fixture'};job.text='test';
  const result=await execute(rpc,job,{signal:new AbortController().signal},Error);
  assert.equal(result.text,'ok');
  assert.deepEqual(calls.map(c=>c[0]).slice(2),['thread/start','command/exec','turn/start','thread/section/move','thread/name/set','thread/read']);
  assert.deepEqual(calls.find(c=>c[0]==='thread/section/move')[1],{threadId:'th',sectionId:'section'});
});

test('unavailable command runtime prevents turn admission, with no permission escalation',async()=>{
  const calls=[];
  const job=selection({cwd:process.cwd(),sandbox:'read-only',profile:'default',profiles:{default:{}}});
  const rpc={async call(method){
    calls.push(method);
    if(method==='thread/start')return {thread:{id:'th'},cwd:process.cwd(),sandbox:{type:'readOnly',networkAccess:false}};
    throw Error('app runtime provisioning service is unavailable');
  }};
  await assert.rejects(execute(rpc,{...job,desktop:{}},{signal:new AbortController().signal},Error),/命令服务不可用/);
  assert.deepEqual(calls,['thread/start','command/exec']);
  await assert.rejects(probeCommand(rpc,process.cwd(),{type:'dangerFullAccess'}),/权限/);
});
