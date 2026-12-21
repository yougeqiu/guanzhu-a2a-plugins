// Run from the checkout. Tests use temporary device directories and mock deliveries.
import {execFileSync} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname,join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
import {buildPlugin} from './build_antigravity_a2a.mjs';
const repo=dirname(dirname(fileURLToPath(import.meta.url)));
const agy=join(repo,'work','agy-plugin');
await buildPlugin(agy);
const env={...process.env,
  CODEX_A2A_BRIDGE_ROOT:process.env.CODEX_A2A_BRIDGE_ROOT||join(repo,'node_modules','@guanzhu.me','dsh-a2a'),
  A2A_TEST_PLAYWRIGHT:process.env.A2A_TEST_PLAYWRIGHT||'playwright-core'};
const result=execFileSync(process.execPath,['--test','--test-reporter=spec','codex-a2a/*.test.mjs',
  'scripts/check_codex_a2a.mjs','scripts/check_antigravity_a2a.mjs','scripts/check_antigravity_install.mjs'],
  {env,cwd:repo,windowsHide:true,encoding:'utf8'});
console.log(result);
assert.match(result,/skipped 0\b/);
assert.match(result,/cancel after submission/);
assert.match(result,/approval has explicit auto/);
assert.match(result,/desktop mirror uses SQLite/);
if(process.argv.includes('--installed')){
  for(const source of [join(repo,'codex-a2a'),agy]){
    const mod=(dir,name)=>import(pathToFileURL(join(dir,name+'.mjs')).href);
    const {host}=await mod(source,'host'),isCodex=host.id==='codex';
    const installed=isCodex?join(process.env.CODEX_HOME||join(homedir(),'.codex'),'plugins','cache','guanzhu-local','guanzhu-a2a',host.version)
      :join(homedir(),'.gemini','config','plugins','guanzhu-agy');
    const {inventory}=await mod(source,'integration');
    const expected=join(process.env.LOCALAPPDATA,'GuanzhuA2A',host.id,'versions',host.version,host.id+'-a2a');
    const a=await inventory(installed),b=await inventory(expected);
    assert.equal(a.digest,b.digest,host.name+' 安装文件不匹配');
    const {settingsPath,deviceStatus}=await mod(installed,'local');
    const {liveSettings}=await mod(installed,'control');
    const c=JSON.parse((await readFile(settingsPath,'utf8')).replace(/^\uFEFF/,''));
    const live=await liveSettings(c),status=await deviceStatus();
    assert.equal(status.phase,'connected');assert.equal(status.authorized,true);
    assert.ok(Date.now()-status.lastContactAt<90000,'平台联系已过期');
    assert.equal(live?.version,host.version);assert.equal(live.restart,false);
    assert.equal(live.sandbox,c.sandbox);assert.equal(live.accepted,c.deviceName);
    assert.equal(live.taskApproval,c.taskApproval);assert.equal(live.dynamicModel,c.dynamicModel);
    if(process.argv.includes('--auto')) {
      assert.equal(live.taskApproval,'auto');assert.equal(live.dynamicModel,true);
      assert.equal(status.sandbox,isCodex?'dangerFullAccess':'turbo');
      assert.equal(status.approval,isCodex?'never':'always-proceed');
    }
    if(!isCodex){
      const {desktopClient,checkDesktop}=await mod(installed,'desktop-mcp');
      await checkDesktop(await desktopClient(),host.version,{refresh:false});
    }
    console.log(host.name,host.version,a.files.length,'文件一致',status.phase,status.sandbox,live.taskApproval);
  }
}
