// Run after build_antigravity_a2a.mjs. No prompts or credentials go to agy or the platform.
import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {PassThrough} from 'node:stream';
import {mkdtemp,rm,readFile,writeFile,mkdir} from 'node:fs/promises';
const root=process.env.CODEX_A2A_BRIDGE_ROOT??join(process.env.LOCALAPPDATA,'AntigravityA2A','runtime','node_modules','@guanzhu.me','dsh-a2a');
const tmp=await mkdtemp(join(tmpdir(),'agy-fixture-'));
process.env.LOCALAPPDATA=tmp;
const {home,settingsPath,monitor}=await import('../work/agy-plugin/local.mjs');
assert.equal(home,join(tmp,'AntigravityA2A'));
await mkdir(home);
test.after(()=>rm(tmp,{recursive:true,force:true,maxRetries:3}));
const {selection,runCli,adapter}=await import('../work/agy-plugin/executor.mjs');
const {loadBridge,device}=await import('../work/agy-plugin/bridge.mjs');
const {callTool,tools}=await import('../work/agy-plugin/mcp.mjs');
const {controls,listen}=await import('../work/agy-plugin/control.mjs');
const {createPanel}=await import('../work/agy-plugin/panel.mjs');
const sdk=await loadBridge(root);
const c={executable:process.execPath,bridgeRoot:root,deviceName:'fixture',gatewayUrl:'https://fixture.invalid',
  sandbox:'read-only',cwd:tmp,profiles:{default:{},remote:{model:'demo',effort:'high',agent:'research'}},profile:'default',remoteProfiles:['remote']};
const input={role:'ROLE_USER',parts:[{text:'/run\n中文 "test"'}],metadata:{antigravity:{profile:'remote'}}};
const ctx=()=>({signal:new AbortController().signal,contextId:'../../not-an-id',sessionScope:'scope'});
class Unconfirmed extends Error{}
function fixture(mode='success'){
  const history=[];
  const launch=(exe,args,options)=>{
    const p=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),exitCode:null});
    const record={args,options,text:''};history.push(record);
    const finish=code=>{p.exitCode=code;p.stdout.end();p.stderr.end();p.emit('close',code)};
    p.kill=()=>finish(1);
    const send=e=>p.stdout.write(JSON.stringify(e)+'\n');
    const id=args.includes('--conversation')?args[args.indexOf('--conversation')+1]:'session-'+history.length;
    queueMicrotask(()=>send({event:'init',conversation_id:id,init:{cwd:options.cwd,permission_mode:mode==='turbo'?'always-proceed':'request-review',
      model:mode==='mismatch'?'fallback':args.includes('--model')?args[args.indexOf('--model')+1]:undefined}}));
    p.stdin.on('data',s=>{record.text+=s});
    p.stdin.on('end',()=>{
      if(!record.text)return finish(0);
      if(mode==='hang')return;
      send({event:'step_update',step_update:{conversation_id:id,state:'DONE',tool_info:{name:'demo',parameters:'private'}}});
      if(mode!=='disconnect')send({event:'result',result:{conversation_id:mode==='wrong'?'other':id,
        status:mode==='error'?'ERROR':'SUCCESS',response:'final'}});
      finish(0);
    });
    return p;
  };
  return {history,launch};
}

test('separate device identity and native management surface',async()=>{
  assert.equal(device(c,home).profile,'antigravity-cli-v1');
  assert.deepEqual(device(c,home).capabilities,['workspace.read']);
  assert.equal(tools.length,6);
  assert.ok(tools.every(t=>('mcp_guanzhu-agy_gz_agy_'+t.name).length<=64));
  await assert.rejects(callTool('start_receiver',{authorize:'true'}));
  await assert.rejects(callTool('check_model',{provider:'override'}));
  process.env.GUANZHU_AGY_WORKER='1';
  try{await assert.rejects(callTool('start_receiver',{}),/远端/)}finally{delete process.env.GUANZHU_AGY_WORKER}
});
test('default empty preflight and model, effort and mode controls',async()=>{
  const f=fixture();
  const v=await runCli(c,{},ctx(),Unconfirmed,f.launch);
  assert.equal(v.sandbox,'plan');assert.equal(f.history[0].text,'');
  assert.throws(()=>selection({...c,profiles:{default:{effort:'bad'}}}));
  assert.throws(()=>selection({...c,profiles:{default:{flags:'unsafe'}}}));
  await runCli({...c,sandbox:'workspace-write'},c.profiles.remote,ctx(),Unconfirmed,f.launch);
  const args=f.history[1].args;
  for(const flag of ['--sandbox','accept-edits','research','demo','high'])assert.ok(args.includes(flag));
  assert.ok(!args.includes('--dangerously-skip-permissions'));
});
test('auto keeps sandbox, Turbo checks returned approval before passing input',async()=>{
  const auto=fixture(),turbo=fixture('turbo'),full={...c,sandbox:'danger-full-access'};
  const a=await runCli({...c,sandbox:'auto'},{},ctx(),Unconfirmed,auto.launch);
  assert.equal(a.sandbox,'auto');
  assert.deepEqual(auto.history[0].args.slice(-3),['--sandbox','--mode','auto']);
  const v=await runCli(full,selection(full),ctx(),Unconfirmed,turbo.launch);
  assert.equal(v.approval,'always-proceed');
  assert.equal(v.sandbox,'turbo');
  assert.deepEqual(device(full,home).capabilities,['workspace.read','workspace.write']);
  const args=turbo.history[0].args;
  assert.ok(args.includes('--dangerously-skip-permissions'));
  assert.ok(!args.includes('--mode')&&!args.includes('--sandbox'));
  for(const [cfg,f] of [[full,auto],[c,turbo]]){
    await assert.rejects(runCli(cfg,{},{...ctx(),text:'unsent'},Unconfirmed,f.launch),/审批/);
    assert.equal(f.history.at(-1).text,'');
  }
  assert.throws(()=>selection({...c,sandbox:'unknown'}));
});
test('A2A TaskRunner returns only final result once and drains lease',async()=>{
  const f=fixture(),h=adapter({...c,taskApproval:'auto',dynamicModel:true},Unconfirmed,f.launch,join(tmp,'task-maps')),reports=[];
  const runner=new sdk.TaskRunner(h,[],{},async(_,r)=>reports.push(r),()=>{},
    (msg,context)=>h.agents.run('',msg,context),async()=>'test',{storageDirectory:join(tmp,'journal'),getTask:async()=>({state:'TASK_STATE_WORKING'})});
  await runner.initialize(1,1);
  const envelope={task:{id:'t',contextId:'context',state:'TASK_STATE_SUBMITTED'},approvalRequired:true,message:{...input,metadata:{antigravity:{model:'custom-agy',effort:'none'}}},executionMode:'a2a-message',deliveryId:'d'};
  await runner.handle({type:'task',envelope});await runner.handle({type:'task',envelope});await runner.stop();
  assert.equal(f.history.length,1);
  assert.ok(f.history[0].args.includes('custom-agy'));
  const done=reports.find(r=>r.state==='TASK_STATE_COMPLETED');
  assert.equal(done.artifacts[0].parts[0].text,'final');assert.equal(done.execution.phase,'drained');
  assert.ok(!JSON.stringify(reports).includes('private'));
});
test('stdin, progress, scoped cold resume and policy changes',async()=>{
  const f=fixture(),progress=[],path=join(tmp,'maps');
  const run=(changes={},cfg=c)=>adapter(cfg,Unconfirmed,f.launch,path).agents.run('',input,{...ctx(),reportProgress:p=>progress.push(p),...changes});
  await run();await run();await run({sessionScope:'other'});
  assert.equal(JSON.parse(f.history[0].text).message.content,input.parts[0].text);
  assert.ok(!f.history[0].args.includes(input.parts[0].text));
  assert.ok(f.history[1].args.includes('session-1'));assert.ok(!f.history[2].args.includes('--conversation'));
  assert.ok(progress.some(x=>x.stage==='tool_finished'&&x.tool_name==='demo'));
  assert.ok(!JSON.stringify(progress).includes('private'));
  await assert.rejects(run({},{...c,sandbox:'workspace-write'}));
  await assert.rejects(run({},{...c,sandbox:'danger-full-access'}));
  await assert.rejects(run({},{...c,remoteProfiles:[]}));
  await assert.rejects(run({},{...c,profiles:{remote:{agent:'another'}}}));
});
test('reject injected options and unsupported data before spawn',async()=>{
  const f=fixture(),h=adapter(c,Unconfirmed,f.launch,join(tmp,'invalid'));
  for(const msg of [{...input,parts:[{data:{}}]},{...input,metadata:{antigravity:{profile:'remote',cwd:'other'}}},{...input,role:'ROLE_AGENT'}])
    await assert.rejects(h.agents.run('',msg,ctx()));
  assert.equal(f.history.length,0);
});
test('unexpected model, mismatched result, error result and missing receipt fail closed',async()=>{
  for(const mode of ['mismatch','wrong','error','disconnect']){
    const f=fixture(mode);
    await assert.rejects(runCli(c,c.profiles.remote,{...ctx(),text:'fixture'},Unconfirmed,f.launch),
      ['wrong','disconnect'].includes(mode)?Unconfirmed:Error);
    if(mode==='mismatch')assert.equal(f.history[0].text,'');
  }
});
test('cancel after submission fences unconfirmed execution',async()=>{
  const f=fixture('hang'),controller=new AbortController();
  await assert.rejects(runCli(c,{}, {text:'test',signal:controller.signal,reportProgress:p=>{
    if(p.stage==='running')controller.abort();
  }},Unconfirmed,f.launch),Unconfirmed);
});
test('Antigravity panel DOM, automatic name registration, description revision and model presets',
  {skip:!process.env.A2A_TEST_PLAYWRIGHT},async t=>{
    await writeFile(settingsPath,JSON.stringify(c));
    const {chromium}=await import(process.env.A2A_TEST_PLAYWRIGHT);
    const browser=await chromium.launch({headless:true,executablePath:process.env.A2A_TEST_CHROME||'C:/Program Files/Google/Chrome/Application/chrome.exe'});
    t.after(()=>browser.close());
    const page=await browser.newPage(),errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    const m=monitor({},new AbortController());let posted,shared={description:'old',descriptionRevision:1};
    const link={refreshDescription(){},status:()=>({gatewayUrl:c.gatewayUrl,authorized:true,deviceId:'device',phase:'connected',sharedDescription:shared}),
      updateIdentity:async d=>{posted=d.name},saveDescription:async v=>{shared={description:v.description,descriptionRevision:v.expectedRevision+1}}};
    const close=await listen(m.instance,controls(link,structuredClone(c)));
    t.after(close);await m({phase:'connected',authorized:true,control:true,lastContactAt:Date.now()});
    const {origin,server,key}=await createPanel();t.after(()=>server.close());
    await page.route('**/api/models',r=>r.fulfill({json:[{model:'demo'}]}));
    await page.goto(origin+'/#'+key);
    await page.waitForFunction(()=>document.querySelector('#deviceName').value==='fixture',null,{timeout:3500});
    const run=js=>page.evaluate(js);
    await run("$('deviceName').value='new';$('deviceName').dispatchEvent(new Event('input'))");
    await page.waitForFunction(()=>!dirty&&!busy,null,{timeout:4000});assert.equal(posted,'new');
    await run("$('shared').value='description';$('shared').dispatchEvent(new Event('input'));$('publish').onclick()");
    assert.equal(shared.descriptionRevision,2);
    await run("document.querySelector('[data-tab=model]').onclick();$('profile').value='remote';$('profile').onchange()");
    assert.equal(await run("$('agent').value"),'research');await run("$('undo').onclick()");
    for(const width of [390,1280]){
      await page.setViewportSize({width,height:850});
      for(const tab of ['device','model','about']){
        assert.equal(await run("document.querySelector('[data-tab="+tab+"]').onclick();document.documentElement.scrollWidth"),width);
      }
    }
    await run("$('cfg-dynamicModel').click();$('cfg-taskApproval').value='auto';$('cfg-taskApproval').dispatchEvent(new Event('input'))");
    await run("$('sandbox').value='danger-full-access';$('sandbox').dispatchEvent(new Event('input'))");
    await page.waitForFunction(()=>!dirty&&!busy&&!$('restart').hidden,null,{timeout:5000});
    assert.equal(JSON.parse(await readFile(settingsPath,'utf8')).sandbox,'danger-full-access');
    const saved=JSON.parse(await readFile(settingsPath,'utf8'));
    assert.equal(saved.dynamicModel,true);assert.equal(saved.taskApproval,'auto');
    assert.match(await run("$('running').textContent"),/计划模式/);
    assert.deepEqual(errors,[]);
});
test('Antigravity pass-through CLI options, repeatable flags, catalog-independent models and slash toggle',async()=>{
  const profile={model:'external/abc',native:{'add-dir':['D:/a','D:/b'],settings:{foo:1},'no-server':true,'print-timeout':'3m',project:'test'}};
  const conf={...c,profiles:{default:profile},slashCommands:true};
  const f=fixture();
  await runCli(conf,selection(conf),ctx(),Unconfirmed,f.launch);
  const args=f.history[0].args;
  for(const flag of ['--add-dir=D:/a','--add-dir=D:/b','--settings={"foo":1}','--no-server','--print-timeout=3m','--project=test'])assert.ok(args.includes(flag));
  assert.ok(!args.includes('--disable-slash-commands'));
  await runCli({...conf,slashCommands:false},profile,ctx(),Unconfirmed,f.launch);
  assert.ok(f.history[1].args.includes('--disable-slash-commands'));
  assert.throws(()=>selection({...conf,profiles:{default:{native:{conversation:'another'}}}}));
});
test('desktop mirror uses SQLite snapshot, confirms load and preserves a divergent desktop copy',async()=>{
  const {mirror,recent}=await import('../work/agy-plugin/sync.mjs');
  const {DatabaseSync}=await import('node:sqlite');
  const id=crypto.randomUUID(),dest=join(tmp,'antigravity','conversations'),src=join(tmp,'antigravity-cli','conversations');
  const dir=join(tmp,'marks');
  for(const folder of [src,dest])await mkdir(folder,{recursive:true});
  const db=new DatabaseSync(join(src,id+'.db'));
  db.exec('CREATE TABLE steps(v TEXT); CREATE TABLE trajectory_meta(id INTEGER); CREATE TABLE trajectory_metadata_blob(data TEXT);');
  db.close();
  const mock=async()=>async(method,timeout,args)=>{assert.equal(method,'LoadTrajectory');assert.equal(args.cascadeId,id)};
  assert.equal((await mirror(id,tmp,dir,mock)).state,'loaded');
  assert.equal((await mirror(id,tmp,dir,async()=>{throw Error('closed')})).state,'copied');
  const copy=new DatabaseSync(join(dest,id+'.db'));copy.exec("INSERT INTO steps VALUES('desktop')");copy.close();
  assert.equal((await mirror(id,tmp,dir,mock)).state,'conflict');
  assert.equal((await recent(dir))[0].state,'conflict');
  assert.equal((await mirror('../wrong',tmp,dir,mock)).state,'unsupported');
});
