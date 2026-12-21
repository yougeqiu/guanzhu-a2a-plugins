import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtemp,mkdir,rm,writeFile,readFile} from 'node:fs/promises';
import {EventEmitter} from 'node:events';

const root=process.env.CODEX_A2A_BRIDGE_ROOT??join(process.env.LOCALAPPDATA,'CodexA2A','runtime','node_modules','@guanzhu.me','dsh-a2a');
const temp=await mkdtemp(join(tmpdir(),'a2a-fixture-'));
process.env.LOCALAPPDATA=temp;
test.after(()=>rm(temp,{recursive:true,force:true}));
const {home,settingsPath,monitor}=await import('./local.mjs');
const {createPanel}=await import('./panel.mjs');
const {loadBridge}=await import('./bridge.mjs');
const {controls,listen,contact}=await import('./control.mjs');
const {adapter}=await import('./executor.mjs');
const {updatesFor}=await import('./updates.mjs');
const sdk=await loadBridge(root);
const c={deviceName:'initial',deviceDescription:'private draft',cwd:temp,bridgeRoot:root,gatewayUrl:'https://fixture.example',
  profile:'default',profiles:{default:{model:'first'}},remoteProfiles:[],sandbox:'read-only'};

test('settings HTTP → receiver pipe → upstream gateway, including conflict, empty description and owner fences',async t=>{
  await mkdir(home);
  await writeFile(settingsPath,JSON.stringify(c));
  let remote={description:'platform',descriptionRevision:3};
  const calls=[];
  const bridge=sdk.createBridge({agents:{}},{
    gatewayUrl:c.gatewayUrl,transport:'pull',pollIntervalMs:300,
    oauth:{clientId:'fixture',tokenStore:{get:async()=>({accessToken:'fixture',sessionScope:'scope',expiresAt:Date.now()+3600000})}},
    device:{id:'dev',name:c.deviceName,capabilities:[]},
    fetch:async(url,init)=>{
      const body=init.body&&JSON.parse(init.body);
      calls.push({path:url.pathname,method:init.method,body});
      if(url.pathname==='/a2a/devices/register')return Response.json({deviceId:'dev',descriptionSyncVersion:1,...remote});
      if(url.pathname==='/api/a2a/devices/dev/description'){
        if(init.method==='GET')return Response.json(remote);
        if(body.expected_revision!==remote.descriptionRevision)return Response.json({},{status:409});
        remote={description:body.description,descriptionRevision:remote.descriptionRevision+1};
        return Response.json(remote);
      }
      return new Response(null,{status:204});
    }
  });
  const stop=new AbortController(),observe=monitor({},stop);
  const updater=updatesFor(sdk,c,bridge,stop.signal);
  t.after(async()=>{updater.stop();await bridge.stop()});
  await bridge.start();
  updater.start();
  const close=await listen(observe.instance,controls(bridge,c,updater));
  t.after(close);
  await observe({phase:'connected',control:true});
  const {origin,server,key}=await createPanel();
  t.after(()=>server.close());
  const post=async(name,data={})=>{
    const res=await fetch(origin+'/api/'+name,{method:'POST',headers:{origin,'X-Panel':key},body:JSON.stringify(data)});
    return res.json();
  };
  const page=await post('load');
  assert.equal(page.status.live.shared.description,'platform');
  assert.equal(page.status.live.updates.automatic.enabled,false);
  const {generation,deviceKey}=page.status.live;
  const save=await post('save',{revision:page.revision,generation,config:{...page.config,deviceName:'changed'}});
  assert.equal(save.partial,undefined);
  assert.equal((await post('status')).live.accepted,'changed');
  const names=calls.filter(r=>r.path.endsWith('/register'));
  assert.deepEqual(names.map(r=>r.body.deviceName),['initial','changed']);
  assert.ok(names.every(r=>r.method==='POST'&&r.body.descriptionSyncVersion===1&&!('description' in r.body)));
  const req={generation,deviceKey,revision:save.revision,description:'',expectedRevision:3};
  assert.ok((await post('description',{...req,deviceKey:'stale'})).error);
  remote={description:'someone else',descriptionRevision:4};
  assert.ok((await post('description',req)).error);
  assert.equal((await post('status')).live.shared.description,'someone else');
  assert.equal((await post('description',{...req,expectedRevision:4})).description,'');
  assert.deepEqual(calls.filter(r=>r.method==='PATCH').map(r=>r.body.expected_revision),[3,4]);
  assert.equal(JSON.parse(await readFile(settingsPath,'utf8')).deviceDescription,c.deviceDescription);
  await assert.rejects(contact('name',{gatewayUrl:c.gatewayUrl,name:'bad'},'stale'));
  await assert.rejects(contact('release',{gatewayUrl:c.gatewayUrl,taskId:'foreign'},generation));
  await assert.rejects(contact('name',{gatewayUrl:'https://other.example',name:'bad'},generation));
});

test('continuations retain model and tools, isolate grants, refuse changed sandbox and busy threads',async()=>{
  const history=[],progress=[];
  let busy=false;
  const open=async()=>{
    const events=new EventEmitter();
    return {events,close(){},async call(method,p){
      history.push({method,p});
      if(['thread/start','thread/resume'].includes(method))return {...p,thread:{id:'local',status:{type:busy?'active':'idle'}},
        sandbox:{type:'readOnly',networkAccess:false}};
      if(method==='turn/start'){
        const event={threadId:'local',turnId:'turn',item:{type:'commandExecution',id:'1',command:'sensitive'}};
        events.emit('item/started',event);events.emit('item/completed',event);
        events.emit('turn/completed',{threadId:'local',turn:{id:'turn',status:'completed'}});
        return {turn:{id:'turn'}};
      }
      if(method==='thread/read')return {thread:{id:'local',turns:[{id:'turn',status:'completed',items:[{type:'agentMessage',text:'ok'}]}]}};
    }};
  };
  const config={...structuredClone(c),agentPreset:'minimal',toolPresets:{minimal:['disabled@local']}};
  const h=adapter(config,Error,open,join(temp,'bindings'));
  const run=(sessionScope='grant')=>h.agents.run('',{role:'ROLE_USER',parts:[{text:'demo'}]},
    {contextId:'../untrusted',sessionScope,signal:new AbortController().signal,reportProgress:r=>progress.push(r)});
  await run();
  config.profiles.default.model='second';
  await run();
  assert.equal(history.find(r=>r.method==='thread/resume').p.model,'first');
  assert.deepEqual(history.find(r=>r.method==='turn/start').p.disabledPluginIds,['disabled@local']);
  assert.ok(progress.some(p=>p.stage==='tool_finished'));
  assert.ok(!JSON.stringify(progress).includes('sensitive'));
  await run('new grant');
  assert.equal(history.filter(r=>r.method==='thread/start').length,2);
  busy=true;await assert.rejects(run(),/正在运行/);
  config.sandbox='workspace-write';await assert.rejects(run(),/权限/);
  config.sandbox='read-only';config.toolPresets.minimal=[];await assert.rejects(run(),/工具/);
});

test('recovery confirmation must match a current releasable delivery',async()=>{
  let canRelease=false,called;
  const action=controls({status:()=>({gatewayUrl:c.gatewayUrl,phase:'connected',authorized:true,
    recoveryTasks:[{taskId:'t',deliveryId:'d',canRelease}]}),confirmStopped:async(...ids)=>{called=ids}},c);
  const request={gatewayUrl:c.gatewayUrl,taskId:'t',deliveryId:'d'};
  await assert.rejects(action('release',request));canRelease=true;
  await assert.rejects(action('release',{...request,deliveryId:'e'}));
  await action('release',request);assert.deepEqual(called,['t','d']);
});
