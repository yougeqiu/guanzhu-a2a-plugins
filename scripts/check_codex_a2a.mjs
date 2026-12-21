// Run this file in its own node --test process. No user's profile, platform or model is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,mkdir,writeFile,rm,cp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {EventEmitter} from 'node:events';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';

const original=process.env.CODEX_A2A_BRIDGE_ROOT??join(process.env.LOCALAPPDATA,'CodexA2A','runtime','node_modules','@guanzhu.me','dsh-a2a');
const dir=await mkdtemp(join(tmpdir(),'codex-a2a-regression-'));
process.env.LOCALAPPDATA=dir;
process.env.npm_config_offline='true';
delete process.env.CODEX_APP_SERVER_WS_URL;
const {home,settingsPath,monitor,bridgeRoot,runtimeNode,deviceStatus}=await import('../codex-a2a/local.mjs');
assert.equal(home,join(dir,'CodexA2A'));
await mkdir(home);
test.after(()=>rm(dir,{recursive:true,force:true,maxRetries:3}));
const {loadBridge,serve}=await import('../codex-a2a/bridge.mjs');
const {controls,listen,liveSettings}=await import('../codex-a2a/control.mjs');
const {adapter}=await import('../codex-a2a/executor.mjs');
const {updatesFor,installedRoot}=await import('../codex-a2a/updates.mjs');
const {createPanel}=await import('../codex-a2a/panel.mjs');
const sdk=await loadBridge(original);
const gatewayUrl='https://gateway.invalid';
const base={deviceName:'fixture',gatewayUrl,profile:'default',profiles:{default:{model:'fixture'}},
  remoteProfiles:[],sandbox:'read-only',cwd:dir,bridgeRoot:original};
const auth=()=>({clientId:'fixture',tokenStore:{get:async()=>({sessionScope:'fixture',accessToken:'test',expiresAt:Date.now()+3600000})}});
async function until(f,ms=8000) {
  const end=Date.now()+ms;
  do{if(await f())return;await wait(40)}while(Date.now()<end);
  assert.fail('Timed out waiting for simulated state');
}

test('panel reauthorization, cancellation, grant replacement, revoke, and discovery retry',async t=>{
  const config=structuredClone(base);
  await writeFile(settingsPath,JSON.stringify(config));
  const stop=new AbortController(),observe=monitor({},stop);
  let credential={accessToken:'fixture',sessionScope:'scope',expiresAt:Date.now()+3600000};
  let revoke=0,authorize=0,opened=0,complete,attempts=0,consent,closed=0;
  const tokenStore={get:async()=>credential,set:async c=>{credential=c},clear:async()=>{credential=null}};
  const fake=async(input,init)=>{
    const {pathname,origin}=new URL(input);
    assert.equal(origin,gatewayUrl);
    if(pathname.endsWith('/register'))return Response.json({deviceId:'dev'});
    if(pathname.endsWith('/requests')){
      consent=JSON.parse(init.body);authorize++;
      return Response.json({authorization_url:gatewayUrl+'/consent',expires_in:300});
    }
    if(pathname==='/token')return Response.json({access_token:'replacement',expires_in:3600});
    if(pathname==='/revoke'){revoke++;return new Response(null,{status:204})}
    if(pathname.endsWith('/next'))return new Response(null,{status:204});
    throw Error('unexpected fixture route');
  };
  const services={...sdk,
    async createPlatformBridgeConfig(_,open){
      if(++attempts===1)throw new sdk.PlatformMetadataTransportError('fixture');
      const device={id:'dev',name:'fixture',capabilities:[]};
      return {release:async()=>{},config:{gatewayUrl,transport:'pull',device,fetch:fake,pollIntervalMs:200,
        oauth:{clientId:'fixture',tokenStore,device,scopes:[],redirectUri:'http://127.0.0.1:1/oauth/callback',
          authorizationEndpoint:gatewayUrl+'/consent',authorizationRequestEndpoint:gatewayUrl+'/requests',
          revocationEndpoint:gatewayUrl+'/revoke',tokenEndpoint:gatewayUrl+'/token',openAuthorizationUrl:open}}};
    },
    async startOAuthCallbackServer(_,fn){complete=fn;return {close:async()=>{closed++}}},
    async openAuthorizationUrl(){assert.fail('unexpected native browser handoff')}
  };
  const serverRun=serve(config,home,false,services,stop.signal,observe).catch(e=>e);
  t.after(async()=>{stop.abort();await serverRun});
  await until(async()=>(await deviceStatus()).phase==='connected');
  assert.equal(attempts,2);
  const panel=await createPanel(settingsPath,async()=>{opened++});
  t.after(()=>panel.server.close());
  const {origin,key}=panel;
  let revision,generation;
  async function post(action){
    const res=await fetch(origin+'/api/'+action,{method:'POST',headers:{origin,'X-Panel':key},body:JSON.stringify({revision,generation})});
    const v=await res.json();assert.equal(res.status,200,v.error);return v;
  }
  const page=await post('load');revision=page.revision;generation=page.status.live.generation;
  await post('reauthorize');
  assert.equal((await post('status')).authorizationUrl,gatewayUrl+'/consent');
  await post('stop');
  assert.equal((await post('status')).phase,'connected');
  assert.equal(credential.sessionScope,'scope');
  await post('reauthorize');await complete('fixture',consent.state);
  assert.notEqual(credential.sessionScope,'scope');
  assert.equal(credential.accessToken,'replacement');
  assert.equal(opened,2);assert.equal(authorize,2);assert.equal(closed,2);
  assert.ok((await post('revoke')).revoked);
  assert.equal(credential,null);assert.equal(revoke,1);
  assert.equal((await deviceStatus()).phase,'authorization_required');
});

test('pull relay through actual SDK and journal to two fake Codex turns, cold resume, final receipts',async()=>{
  const calls=[],reports=[],models=[],journal=join(dir,'journal'),bindings=join(dir,'mappings');
  const open=async()=>{
    const events=new EventEmitter();
    return {events,close(){},async call(method,p){
      calls.push(method);
      if(['thread/start','thread/resume'].includes(method))models.push(p.model);
      if(['thread/start','thread/resume'].includes(method))
        return {...p,thread:{id:'local'},sandbox:{type:'readOnly',networkAccess:false}};
      if(method==='turn/start'){
        const id=p.input[0].text;
        events.emit('turn/completed',{threadId:'local',turn:{id,status:'completed'}});
        return {turn:{id}};
      }
      if(method==='thread/read')return {thread:{id:'local',turns:['one','two'].map(id=>({id,status:'completed',
        items:[{type:'agentMessage',phase:'final_answer',text:'result-'+id}]}))}};
      throw Error('unknown method');
    }};
  };
  for(const id of ['one','two']){
    const task={id,contextId:'same',state:'TASK_STATE_SUBMITTED',metadata:{executionMode:'a2a-message',approvalRequired:true}};
    let delivered=false;
    const fetch=async(url,init)=>{
      const path=url.pathname;
      if(path.endsWith('/register'))return Response.json({deviceId:'dev',taskEventsVersion:1,executionLeaseVersion:1});
      if(path.endsWith('/active'))return Response.json({tasks:[]});
      if(path.endsWith('/next')){
        if(delivered)return new Response(null,{status:204});
        delivered=true;
        return Response.json({task,deliveryId:id,message:{messageId:id,role:'ROLE_USER',metadata:{codex:{model:'custom-'+id}},parts:[{text:id}]}});
      }
      if(path==='/a2a')return Response.json({result:{...task,state:'TASK_STATE_WORKING'}});
      if(path==='/a2a/tasks/'+id+'/events'){
        reports.push({id,...JSON.parse(init.body)});return new Response(null,{status:204});
      }
      throw Error('unexpected fixture route');
    };
    const bridge=sdk.createBridge(adapter({...base,taskApproval:'auto',dynamicModel:true},sdk.HarnessDrainUnconfirmedError,open,bindings),
      {gatewayUrl,transport:'pull',device:{id:'dev',name:'fixture',capabilities:[]},executionMode:'a2a-message',
        taskStorageDirectory:journal,pollIntervalMs:100,fetch,oauth:auth()});
    try{
      await bridge.start();
      await until(()=>reports.some(r=>r.id===id&&r.state==='TASK_STATE_COMPLETED'));
    }finally{await bridge.stop()}
  }
  assert.deepEqual(models,['custom-one','custom-two']);
  assert.equal(calls.filter(x=>x==='thread/start').length,1);
  assert.equal(calls.filter(x=>x==='thread/resume').length,1);
  const results=reports.filter(x=>x.artifacts);
  assert.deepEqual(results.map(r=>r.artifacts[0].parts[0].text),['result-one','result-two']);
  assert.ok(results.every(r=>r.execution.phase==='drained'&&r.diagnostics.local_session_id==='local'));
  assert.deepEqual(results.map(r=>r.diagnostics.local_turn_id),['one','two']);
});

test('offline npm upgrade checks idle slot, integrity, installed module, persisted restart receipt and daily automatic schedule',async()=>{
  const npm=join(dirname(runtimeNode),'node_modules','npm','bin','npm-cli.js');
  const pkg=join(dir,'package'),name='@guanzhu.me/dsh-a2a',version=sdk.version;
  await mkdir(bridgeRoot,{recursive:true});
  await writeFile(join(bridgeRoot,'package.json'),JSON.stringify({name,version:'0.3.3'}));
  await mkdir(pkg);
  await cp(join(original,'dist'),join(pkg,'dist'),{recursive:true});
  await writeFile(join(pkg,'package.json'),JSON.stringify({name,version,dsh:{bundle:{patch:'cordis.patch.yml'}}}));
  const npmResult=execFileSync(runtimeNode,[npm,'pack','--offline','--ignore-scripts','--json'],{cwd:pkg,windowsHide:true,encoding:'utf8'});
  const packed=JSON.parse(npmResult)[0],archive=await readFile(join(pkg,packed.filename));
  const integrity='sha512-'+createHash('sha512').update(archive).digest('base64');
  const dist={tarball:'https://registry.npmjs.org/'+name+'/-/dsh-a2a-'+version+'.tgz',integrity};
  let damaged=true,idle=false,pause=0,resume=0,reads=0;
  const fetch=async url=>{
    if(url===dist.tarball)return new Response(damaged?archive.subarray(1):archive);
    reads++;return Response.json({versions:{[version]:{dist}}});
  };
  const simulated={...sdk,version:'0.3.3',createPluginUpdater:opts=>sdk.createPluginUpdater({...opts,fetch})};
  const bridge={status:()=>({phase:'connected'}),canPauseForUpdate:()=>idle,
    pauseForUpdate:async()=>{pause++},start:async()=>{resume++}};
  const conf={...base,bridgeRoot};
  const signal=new AbortController().signal;
  const manual=updatesFor(simulated,conf,bridge,signal);
  const u=manual.updater;
  manual.start();
  assert.equal(reads,0);
  assert.equal((await u.check()).phase,'available');
  assert.equal((await u.install(version)).error,'busy');
  assert.equal(pause,0);
  idle=true;
  assert.equal((await u.install('1.0.0')).error,'update_changed');
  assert.equal((await u.install(version)).error,'integrity');
  assert.equal(await installedRoot(bridgeRoot),bridgeRoot);
  assert.equal(pause,1);assert.equal(resume,1);
  manual.stop();damaged=false;idle=false;
  const auto=updatesFor(simulated,{...conf,automaticUpdates:true},bridge,signal);
  try{
    auto.start();await auto.tick();
    assert.equal(auto.updater.status().automatic.notice?.kind,'available');
    const next=auto.updater.status().automatic.nextCheckAt;
    assert.ok(Math.abs(next-Date.now()-86400000)<60000);
    const checks=reads;
    idle=true;await auto.tick();
    const result=auto.updater.status();
    assert.equal(result.phase,'restart_required',JSON.stringify(result));
    assert.equal(result.automatic.notice.kind,'restart_required');
    assert.equal(pause,2);assert.equal(resume,2);
    await auto.tick();assert.equal(reads,checks);
    const installed=await installedRoot(bridgeRoot);
    assert.ok(installed.startsWith(join(home,'releases')));
    const newSdk=await loadBridge(bridgeRoot);
    assert.equal(newSdk.version,version);
    assert.equal(updatesFor(newSdk,conf,bridge,signal).updater.status().phase,'updated');
  } finally {auto.stop()}
});

test('unconfirmed Codex disconnect holds machine, rejects stale lease, releases on owner confirmation only',async()=>{
  const reports=[];
  const open=async()=>{
    const events=new EventEmitter();
    return {events,close(){},async call(method,p){
      if(method==='thread/start')return {...p,thread:{id:'held'},sandbox:{type:'readOnly',networkAccess:false}};
      if(method==='turn/start'){events.emit('disconnect');return {turn:{id:'lost'}}}
      throw Error('unexpected RPC');
    }};
  };
  const harness=adapter(base,sdk.HarnessDrainUnconfirmedError,open);
  const task={id:'lost',contextId:'ctx',state:'TASK_STATE_WORKING',metadata:{executionLease:{deliveryId:'d',phase:'running'}}};
  const runner=new sdk.TaskRunner(harness,[],{},async(id,event)=>reports.push(event),()=>{},
    (m,ctx)=>harness.agents.run('',m,ctx),async()=>'scope',
    {storageDirectory:join(dir,'recovery'),getTask:async()=>task});
  await runner.initialize(1,1);
  await runner.handle({type:'task',envelope:{task,executionMode:'a2a-message',deliveryId:'d',
    message:{role:'ROLE_USER',parts:[{text:'fixture'}]}}});
  await until(()=>runner.recoveryTasks().some(t=>t.canRelease));
  assert.equal(runner.hasCapacity(),false);
  assert.ok(!reports.some(e=>e.state==='TASK_STATE_COMPLETED'));
  task.metadata.executionLease.deliveryId='other';
  await assert.rejects(runner.confirmStopped('lost','d'));
  task.metadata.executionLease.deliveryId='d';
  await runner.confirmStopped('lost','d');
  assert.equal(runner.recoveryTasks().length,0);
  assert.ok(reports.some(e=>e.diagnostics?.stage==='owner_confirmed_stopped'&&e.execution.phase==='drained'));
  await runner.stop();
});

test('panel and CLI use isolated stdio model preflight; failed edits, origin and sandbox changes stay pending',async t=>{
  const conf={...structuredClone(base),executable:runtimeNode,websocket:'desktop-auto'};
  await writeFile(settingsPath,JSON.stringify(conf));
  await stageStdio(t);
  const observe=monitor({},new AbortController());
  const bridge={refreshDescription(){},status:()=>({phase:'connected',authorized:true,deviceId:'demo',gatewayUrl})};
  const close=await listen(observe.instance,controls(bridge,conf));
  t.after(close);
  await observe({control:true,phase:'connected',authorized:true});
  const {server,origin,key}=await createPanel();
  t.after(()=>server.close());
  let revision,generation,config;
  async function post(action,extra={}){
    const r=await fetch(origin+'/api/'+action,{method:'POST',headers:{origin,'X-Panel':key},
      body:JSON.stringify({revision,generation,config,...extra})});
    const response=await r.json();
    if(response.revision){revision=response.revision;config=response.config}
    return response;
  }
  const page=await post('load');
  generation=page.status.live.generation;
  assert.deepEqual(await post('plugins'),['demo']);
  assert.equal((await post('models'))[0].model,'fixture');
  assert.equal((await post('verify')).model,'fixture');
  config.profiles.default={model:'good',modelProvider:'test',effort:'high'};
  config.toolPresets={named:['demo']};config.agentPreset='named';
  assert.ok(!(await post('save')).partial);
  assert.equal(JSON.parse(await readFile(settingsPath,'utf8')).websocket,'desktop-auto');
  assert.equal(conf.profiles.default.model,'good');
  assert.equal((await post('status')).model,'good');
  assert.equal((await liveSettings(conf)).agentPreset,'named');
  config.profiles.default.model='bad';
  assert.ok((await post('save')).partial);
  assert.equal(conf.profiles.default.model,'good');
  assert.equal((await post('status')).live.restart,true);
  config.profiles.default.model='good';config.sandbox='workspace-write';
  await post('save');
  assert.equal((await post('status')).live.restart,true);
  assert.equal(conf.sandbox,'read-only');
  config.gatewayUrl='https://another.invalid';await post('save');
  assert.equal((await post('status')).live.differentGateway,true);
  assert.ok((await post('name')).error);
  assert.equal(conf.gatewayUrl,gatewayUrl);
});

test('explicit deny policy rejects requests needing approval and unadvertised capabilities without creating threads',async()=>{
  const harness=adapter({...base,taskApproval:'deny'},Error,async()=>{throw Error('no Codex run expected')});
  const results=[];
  const runner=new sdk.TaskRunner(harness,['workspace.read'],{},async(id,r)=>{if(r.state)results.push([id,r.state])},()=>{},
    (msg,ctx)=>harness.agents.run('',msg,ctx),async()=>'scope',{storageDirectory:join(dir,'approval'),getTask:async()=>({state:'TASK_STATE_WORKING'})});
  await runner.initialize(1,1);
  for(const [id,policy] of [['approval',{approvalRequired:true}],['write',{requestedCapabilities:['workspace.write']}]])
    await runner.handle({type:'task',envelope:{task:{id,contextId:id,state:'TASK_STATE_SUBMITTED'},deliveryId:id,executionMode:'a2a-message',
      message:{role:'ROLE_USER',parts:[{text:'fixture'}]},...policy}});
  await until(()=>results.some(([id,state])=>id==='write'&&state==='TASK_STATE_REJECTED'));
  assert.ok(results.some(([id,state])=>id==='approval'&&state==='TASK_STATE_CANCELED'));
  await runner.stop();
});
async function stageStdio(t){
  const cwd=process.cwd();
  // Launching node with "app-server --stdio" loads this fixture in the temporary cwd.
  await writeFile(join(dir,'app-server'),[
    "const rl=require('node:readline').createInterface({input:process.stdin});",
    "rl.on('line',s=>{ const {id,method,params:p}=JSON.parse(s);if(id===undefined)return;",
    "let result={};",
    "if(method==='thread/start'){if(!p.ephemeral)process.exit(2);result={...p,model:p.model==='bad'?'fallback':p.model,",
    "thread:{id:'check'},modelProvider:'test',reasoningEffort:p.config.model_reasoning_effort,",
    "sandbox:{type:p.sandbox==='read-only'?'readOnly':'workspaceWrite',networkAccess:false}}}",
    "if(method==='command/exec')result={exitCode:0,stdout:'A2A_READY'};",
    "if(method==='model/list')result={data:[{model:'fixture',isDefault:true}],nextCursor:null};",
    "if(method==='plugin/list')result={marketplaces:[{plugins:[{id:'demo',enabled:true,installed:true},{id:'skip',enabled:false}]}]};",
    "console.log(JSON.stringify({id,result}))});"
  ].join('\n'));
  process.chdir(dir);t.after(()=>process.chdir(cwd));
}

test('headless settings page: identity, conflict handling, confirmation, editing, resize and updates',
  {skip:!process.env.A2A_TEST_PLAYWRIGHT},async t=>{
  const {chromium}=await import(process.env.A2A_TEST_PLAYWRIGHT);
  const conf={...structuredClone(base),executable:runtimeNode,deviceDescription:'old'};
  await writeFile(settingsPath,JSON.stringify(conf));
  await stageStdio(t);
  const observe=monitor({},new AbortController());
  let posted=[],conflict=true,shared={description:'cloud',descriptionRevision:2},calls=0;
  const bridge={refreshDescription(){},status:()=>({phase:'connected',authorized:true,deviceId:'demo',gatewayUrl,
    sharedDescription:shared,canReauthorize:true,canRevokeAuthorization:true,lastConnectedAt:Date.now(),
    recoveryTasks:[{taskId:'t',deliveryId:'d',canRelease:true}]}),
    updateIdentity:async x=>posted.push(x.name),
    saveDescription:async x=>{shared={description:conflict?'other':x.description,descriptionRevision:shared.descriptionRevision+1};conflict=false},
    confirmStopped:async()=>{calls++}};
  const updates={refresh(){},updater:{status:()=>({phase:'available',latestVersion:'0.5.0',canInstall:true}),
    install:async()=>{calls++},check:async()=>({phase:'available'})}};
  const {approvals}=await import('../codex-a2a/policy.mjs');
  const inbox=approvals({taskApproval:'ask'});
  const waiting=inbox.confirm('fixture task');
  const close=await listen(observe.instance,controls(bridge,conf,updates,null,{},inbox));
  t.after(close);
  await observe({control:true,phase:'connected',authorized:true,lastContactAt:Date.now()});
  const {server,origin,key}=await createPanel();
  t.after(()=>server.close());
  const browser=await chromium.launch({headless:true,executablePath:process.env.A2A_TEST_CHROME||'C:/Program Files/Google/Chrome/Application/chrome.exe'});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  const run=s=>page.evaluate(s);
  const input=(id,text)=>page.evaluate(([id,text])=>{const el=document.getElementById(id);el.value=text;el.dispatchEvent(new Event('input'))},[id,text]);
  const saved=()=>page.waitForFunction(()=>!dirty&&!busy,null,{timeout:8000});
  await page.goto(origin+'/#'+key);
  await page.waitForFunction(()=>document.querySelector('#deviceName').value==='fixture',null,{timeout:5000});
  assert.equal(await run('location.hash.length'),0);
  assert.equal(await run("$('waiting').hidden"),false);
  await run("$('pendingList').querySelector('.primary').onclick()");
  assert.equal(await waiting,true);
  assert.equal(await run("$('waiting').hidden"),true);
  assert.equal(await run("$('shared').value"),'cloud');
  await input('deviceName','changed');await saved();assert.deepEqual(posted,['changed']);
  await input('shared','mine');await run("$('publish').onclick()");
  assert.equal(await run("$('shared').value"),'mine');
  assert.ok(await run("$('descState').textContent.includes('other')"));
  await page.reload();await page.waitForFunction(()=>document.querySelector('#shared').value==='mine',null,{timeout:4000});
  await run("$('publish').onclick()");assert.equal(shared.description,'mine');
  await input('shared','draft');await run("$('discard').onclick()");assert.equal(await run("$('shared').value"),'mine');
  await input('shared','');await run("$('publish').onclick()");assert.equal(shared.description,'');
  await run("$('choose').onclick()");assert.ok(await run("$('picker').open"));
  await run("$('closePicker').onclick();document.querySelector('[data-tab=model]').onclick()");
  await page.waitForFunction(()=>models.length>0&&available.length>0,null,{timeout:6000});
  await input('modelId','next');await input('effort','high');await saved();
  assert.equal(conf.profiles.default.model,'next');
  await run("$('verify').onclick()");assert.ok(await run("$('verified').textContent.includes('next')"));
  await input('modelId','edited');await run("$('undo').onclick()");assert.equal(await run("$('modelId').value"),'next');
  await run("$('plugins').querySelector('input').click()");await saved();
  assert.deepEqual(conf.toolPresets.default,['demo']);
  await run("$('automatic').click()");await saved();assert.ok(conf.automaticUpdates);
  await run("$('tasks').querySelector('button').onclick()");await run("$('cancelAction').onclick()");
  await run("$('install').onclick()");await run("$('cancelAction').onclick()");assert.equal(calls,0);
  await run("$('tasks').querySelector('button').onclick()");await run("$('proceed').onclick()");assert.equal(calls,1);
  await run("$('install').onclick()");await run("$('proceed').onclick()");assert.equal(calls,2);
  for(const width of [1280,390]){
    await page.setViewportSize({width,height:850});
    for(const tab of ['device','model','about']){
      const size=await page.evaluate(tab=>{document.querySelector('[data-tab='+tab+']').onclick();return document.documentElement.scrollWidth},tab);
      assert.equal(size,width,tab);
    }
  }
  await input('cfg-taskApproval','auto');await input('cfg-rpcTimeoutMs','48200');
  await input('native',JSON.stringify({turn:{outputSchema:{type:'object'}}}));
  await input('sandbox','danger-full-access');await saved();
  const after=JSON.parse(await readFile(settingsPath,'utf8'));
  assert.equal(after.taskApproval,'auto');assert.equal(after.rpcTimeoutMs,48200);
  assert.equal(after.profiles.default.native.turn.outputSchema.type,'object');
  assert.equal(JSON.parse(await readFile(settingsPath,'utf8')).sandbox,'danger-full-access');
  assert.equal(await run("$('restart').hidden"),false);
  assert.match(await run("$('running').textContent"),/只读/);
  assert.deepEqual(errors,[]);
});
