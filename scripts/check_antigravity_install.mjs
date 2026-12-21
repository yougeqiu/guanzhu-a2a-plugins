import test from 'node:test';
import assert from 'node:assert/strict';
import {cp,mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {buildPlugin} from './build_antigravity_a2a.mjs';
import {install} from './install_antigravity_a2a.mjs';
import {checkDesktop,verifyStates} from '../antigravity-a2a/desktop-mcp.mjs';

const names=['open_settings','device_status','list_models','check_model','start_receiver','stop_receiver'];
const state=(version='1.0.0')=>({
  spec:{serverName:'guanzhu-agy_gz_agy'},status:'MCP_SERVER_STATUS_READY',
  serverInfo:{name:'gz_agy',version},tools:names.map(name=>({name})),toolErrors:names.map(()=>'')
});

test('checks service, version and exact tool set including empty per-tool error strings',()=>{
  const verify=(...states)=>verifyStates(states,'1.0.0');
  assert.equal(verify(state()).tools.length,6);
  assert.throws(()=>verify(),/唯一/);
  assert.throws(()=>verify(state(),state()),/唯一/);
  assert.throws(()=>verify(state('0.9.0')),/版本/);
  assert.throws(()=>verify({...state(),error:'connection closed: calling "initialize": EOF'}),/EOF/);
  assert.throws(()=>verify({...state(),status:'MCP_SERVER_STATUS_ERROR'}),/未就绪/);
  assert.throws(()=>verify({...state(),toolErrors:['','bad']}),/加载错误/);
  const invalid=state();
  invalid.tools[0]=invalid.tools[1];
  assert.throws(()=>verify(invalid),/open_settings/);
  assert.throws(()=>verify({...state(),tools:[]}),/清单/);
});

test('refresh once, allow delayed readiness and never accept a timeout or a failed refresh',async()=>{
  const calls=[];
  const client=async name=>{
    calls.push(name);
    return {states:calls.length<3?[]:[state()]};
  };
  await checkDesktop(client,'1.0.0',{timeout:1500,interval:5});
  assert.deepEqual(calls,['RefreshMcpServers','GetMcpServerStates','GetMcpServerStates']);
  await assert.rejects(checkDesktop(async()=>({states:[state('old')]}),'1.0.0',{timeout:1}),/版本/);
  await assert.rejects(checkDesktop(async()=>{throw Error('HTTP 403')},'1.0.0'),/403/);
});

async function fixture(t){
  const base=await mkdtemp(join(tmpdir(),'agy-install-test-'));
  t.after(()=>rm(base,{recursive:true,force:true}));
  const dir=join(base,'installed'),source=join(base,'package'),calls=[];
  const name='guanzhu-agy';
  await mkdir(source);
  const publish=async version=>{
    await writeFile(join(source,'plugin.json'),JSON.stringify({name,version}));
    await writeFile(join(source,'mcp.mjs'),'v'+version);
  };
  await publish('1.0.0');
  const version=async()=>JSON.parse(await readFile(join(dir,'plugin.json'))).version;
  let enabled=false;
  const cli=async (command,path)=>{
    calls.push(command);
    if(command==='list')return JSON.stringify(enabled?[{name,path:dir,version:await version(),enabled}]:[]);
    if(command==='install')await cp(path,dir,{recursive:true});
    if(command==='enable')enabled=true;
  };
  const desktop=async()=>async method=>{
    calls.push(method);
    return {states:[state(await version())]};
  };
  return {dir,source,cli,desktop,publish,version,calls};
}

test('fresh install, in-place upgrade, idempotent reinstall, check-only and refresh-only',async t=>{
  const f=await fixture(t);
  assert.equal((await install(f)).changed,2);
  assert.deepEqual(f.calls.slice(-6),['install','enable','validate','list','RefreshMcpServers','GetMcpServerStates']);
  await f.publish('1.1.0');
  assert.equal((await install(f)).version,'1.1.0');
  assert.equal(await readFile(join(f.dir,'mcp.mjs'),'utf8'),'v1.1.0');
  assert.equal((await install(f)).changed,0);
  f.calls.length=0;
  await install({...f,source:null,refresh:false});
  assert.deepEqual(f.calls,['list','validate','list','GetMcpServerStates']);
  await install({...f,source:null});
  assert.deepEqual(f.calls.slice(-2),['RefreshMcpServers','GetMcpServerStates']);
});

test('rolls back invalid local files and reports desktop failure separately without false success',async t=>{
  const f=await fixture(t);
  await install(f);
  await f.publish('2.0.0');
  await assert.rejects(install({...f,cli:async (cmd,path,...rest)=>{
    if(cmd==='validate'&&path===f.dir)throw Error('invalid package');
    return f.cli(cmd,path,...rest);
  }}),/invalid package/);
  assert.equal(await f.version(),'1.0.0');
  assert.equal(await readFile(join(f.dir,'mcp.mjs'),'utf8'),'v1.0.0');
  await assert.rejects(install({...f,desktop:async()=>{throw Error('desktop offline')}}),/桌面端验收未通过/);
  assert.equal(await f.version(),'2.0.0');
  await assert.rejects(install({...f,cli:async()=>JSON.stringify([{name:'guanzhu-agy',enabled:false}])}),/停用/);
});

test('packaged updater checks the new desktop version before committing files and rolls back on stale MCP',async t=>{
  const base=await mkdtemp(join(tmpdir(),'agy-release-test-'));
  t.after(()=>rm(base,{recursive:true,force:true}));
  const dir=join(base,'installed'),source=join(base,'build');
  await buildPlugin(dir);
  const moduleAt=name=>import(pathToFileURL(join(dir,name)));
  const {inventory,replaceFiles}=await moduleAt('integration.mjs');
  const {checkDesktop:verify}=await moduleAt('desktop-mcp.mjs');
  const old=await inventory(dir);
  await cp(dir,source,{recursive:true});
  const manifest=join(source,'plugin.json');
  const next={...JSON.parse(await readFile(manifest)),version:'9.8.7'};
  await writeFile(manifest,JSON.stringify(next));
  const build=await inventory(source);
  let loaded=old.version;
  const handshake=async version=>{
    assert.equal((await inventory(dir)).version,next.version);
    await verify(async()=>({states:[state(loaded)]}),version,{timeout:100});
  };
  await assert.rejects(replaceFiles(build,dir,handshake),/版本/);
  assert.deepEqual(await inventory(dir),old);
  loaded=next.version;
  await replaceFiles(build,dir,handshake);
  assert.equal((await inventory(dir)).digest,build.digest);
});
