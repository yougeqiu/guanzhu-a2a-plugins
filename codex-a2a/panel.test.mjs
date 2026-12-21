import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPanel, authorizationLink } from './panel.mjs';

test('a blocked browser launch still offers the same request in its original panel',async()=>{
  let calls=0;
  const handoff=authorizationLink(async()=>{calls++;throw Error('blocked')});
  const expiresAt=Date.now()+30000;
  const url='https://example.test/authorize';
  const status={phase:'authorizing',pendingExpiresAt:expiresAt};
  handoff.receive({url,expiresAt});
  assert.equal(handoff.decorate(status).authorizationUrl,url);
  assert.equal(handoff.decorate(status).authorizationUrl,url);
  assert.equal(calls,1);
  assert.equal(handoff.decorate({...status,phase:'connected'}).authorizationUrl,undefined);
  assert.equal(handoff.decorate({...status,pendingExpiresAt:expiresAt+1}).authorizationUrl,undefined);
  assert.equal(status.authorizationUrl,undefined);
  handoff.clear();
  assert.equal(handoff.decorate(status).authorizationUrl,undefined);
});
import { bridgeRoot } from './local.mjs';

async function fixture(t) {
  const cwd = await mkdtemp(join(tmpdir(),'codex-a2a-ui-'));
  const path = join(cwd,'settings.json');
  const cfg = {deviceName:'Test', gatewayUrl:'https://example.test', profile:'normal',
    profiles:{normal:{}}, remoteProfiles:[], cwd, sandbox:'read-only',
    bridgeRoot:process.env.CODEX_A2A_BRIDGE_ROOT||bridgeRoot, internal:'preserved'};
  await writeFile(path,JSON.stringify(cfg));
  const {server,origin,key} = await createPanel(path);
  t.after(async()=>{ server.close(); await unlink(path); await rmdir(cwd); });
  const post = (route,body={},headers={})=>fetch(origin+'/api/'+route,{
    method:'POST', headers:{Origin:origin,'X-Panel':key,...headers}, body:JSON.stringify(body),
  });
  return {path,post,origin};
}

test('panel restricts access to same origin and the launching tab',async t=>{
  const {post,origin}=await fixture(t);
  assert.equal(new URL(origin).hostname,'127.0.0.1');
  assert.equal((await post('load',{}, {'X-Panel':''})).status,403);
  assert.equal((await post('load',{}, {Origin:'https://example.test'})).status,403);
  assert.equal((await fetch(origin+'/settings.json')).status,403);
  const {config}=await (await post('load')).json();
  assert.equal(config.bridgeRoot,undefined);
  assert.equal(config.internal,undefined);
});

test('save preserves private fields, rejects unsafe edits and stale writers',async t=>{
  const {post,path}=await fixture(t);
  const {config,revision}=await (await post('load')).json();
  for (const change of [{gatewayUrl:'http://example.test/'},{sandbox:'not-a-sandbox'},
    {cwd:'relative'}, {remoteProfiles:['unknown']},{profiles:{normal:{config:{mcp_servers:'bad'}}}}]) {
    assert.equal((await post('save',{revision,config:{...config,...change}})).status,400);
  }
  config.deviceDescription='设备测试';
  config.profiles.deep={model:'test-model',effort:'high'};
  config.profile='deep';
  config.remoteProfiles=['deep'];
  config.executable='untrusted';
  assert.equal((await post('save',{revision,config})).status,400);
  delete config.executable;
  const result=await post('save',{revision,config});
  assert.equal(result.status,200);
  assert.equal((await post('save',{revision,config})).status,400);
  const current=JSON.parse(await readFile(path,'utf8'));
  assert.equal(current.executable,undefined);
  assert.equal(current.internal,'preserved');
  assert.equal(current.deviceDescription,'设备测试');
  assert.equal(current.profile,'deep');
  assert.deepEqual(current.remoteProfiles,['deep']);
});
