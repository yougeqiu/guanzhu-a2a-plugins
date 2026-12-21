import test from 'node:test';
import assert from 'node:assert/strict';
import {approvals,policy,validateOptions} from './policy.mjs';
import {controls} from './control.mjs';
import {lifecycle,releases,newer,inventory} from './integration.mjs';
import {mkdtemp,writeFile,rm,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {selection} from './executor.mjs';

test('approval has explicit auto/deny, ask is not rejection and a stale reply cannot replay',async()=>{
  assert.equal(policy({approveRemoteTasks:true}),'auto');
  assert.equal(await approvals({taskApproval:'auto'}).confirm('task'),true);
  assert.equal(await approvals({taskApproval:'deny'}).confirm('task'),false);
  const controller=new AbortController(),inbox=approvals({},()=>controller.signal);
  const state={authorized:true,phase:'connected',gatewayUrl:'fixture'};
  const action=controls({status:()=>state,refreshDescription(){}},{},null,null,{},inbox);
  for(const allow of [true,false]){
    const decision=inbox.confirm('task');
    await wait(5);
    const {pending}=await action('read');
    assert.equal(pending.length,1);
    const reply={id:pending[0].id,allow,gatewayUrl:'fixture'};
    await assert.rejects(action('answer',{...reply,gatewayUrl:'elsewhere'}));
    await action('answer',reply);
    assert.equal(await decision,allow);
    await assert.rejects(action('answer',reply));
  }
  const question=inbox.ask('question',controller.signal,[{id:'q'}]);
  inbox.answer({id:inbox.list()[0].id,allow:true,answers:{q:'yes'}});
  assert.deepEqual((await question).answers.q.answers,['yes']);
  const blocked=inbox.confirm('pending');
  controller.abort();await assert.rejects(blocked,{name:'AbortError'});
  assert.equal(inbox.list().length,0);
});
test('native Codex start, resume, turn and nested config remain separate',()=>{
  const p={native:{start:{useSearchMcp:true},resume:{excludeTurns:true},turn:{outputSchema:{type:'object'}}},
    config:{model_verbosity:'low',features:{example:true}}};
  const job=selection({cwd:process.cwd(),sandbox:'danger-full-access',profile:'x',profiles:{x:p}});
  assert.ok(job.start.useSearchMcp);
  assert.ok(job.start.config.features.example);
  assert.deepEqual(job.turn.outputSchema,{type:'object'});
  assert.throws(()=>validateOptions({staleMs:1}));
  assert.throws(()=>validateOptions({taskApproval:'bad'}));
});
test('host lifecycle waits for grace period, restart and outstanding recovery',async()=>{
  let open=false,stopped=0;
  const check=lifecycle({followHost:true,hostGraceMs:100},()=>stopped++,async()=>open);
  const state={phase:'connected'};
  await check(state,0);await check(state,90);open=true;await check(state,200);
  open=false;await check(state,210);await check({...state,activeTasks:1},400);
  await check({...state,recovery:1},410);assert.equal(stopped,0);
  await check(state,430);assert.equal(stopped,1);
});
test('local plugin updates require newer version, unchanged package and idle receiver',async t=>{
  assert.ok(newer('1.10.0','1.9.9'));assert.ok(!newer('0.4.0','0.4.0'));
  const dir=await mkdtemp(join(tmpdir(),'a2a-release-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  await mkdir(join(dir,'.codex-plugin'));
  await writeFile(join(dir,'.codex-plugin','plugin.json'),JSON.stringify({name:'guanzhu-a2a',version:'9.0.0'}));
  let idle=false,paused=false,stopped=false;
  const r=releases({pluginAutoUpdate:true,pluginSource:dir},{status:()=>({}),canPauseForUpdate:()=>idle,
    pauseForUpdate:async()=>{paused=true},start:async()=>{paused=false}},()=>{stopped=true},async build=>{
      assert.equal(build.digest,(await inventory(dir)).digest);return 'fixture';
    });
  await r.tick(1);assert.equal(paused,false);
  idle=true;
  await writeFile(join(dir,'new.mjs'),'changed');
  await assert.rejects(r.action('releaseinstall','9.0.0'),/重新核对/);
  assert.equal(paused,false);await r.tick(30002);
  assert.equal(paused,true);await wait(330);assert.equal(stopped,true);
});
