import { host } from './host.mjs';
import { execFile } from 'node:child_process';
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { runtimeNode, home, bridgeRoot } from './local.mjs';

const pkgName='@guanzhu.me/dsh-a2a';
const releases=join(home,'releases');
const pointer=join(releases,'current.json');
const bundlePath=id=>join(releases,id,'node_modules','@guanzhu.me','dsh-a2a');
export async function installedRoot(root) {
  if(root!==bridgeRoot) return root;
  try {
    const {id}=JSON.parse(await readFile(pointer,'utf8'));
    if(!/^[0-9a-f-]{36}$/.test(id)) throw Error('更新记录无效');
    return bundlePath(id);
  } catch(e){ if(e.code==='ENOENT') return root; throw e; }
}

export function updatesFor(sdk,config,bridge,signal) {
  const storageDirectory=join(home,'component');
  let paused=false;
  const manager={
    async listBundles(){
      const active=await installedRoot(config.bridgeRoot);
      const {version}=JSON.parse(await readFile(join(active,'package.json'),'utf8'));
      return [{name:pkgName,version,installed:true,enabled:true,availability:'profile'}];
    },
    async installBundle(artifact,{requestId}) {
      // The SDK verified the release and tarball. Keep the previous runtime until restart.
      try {
        if(!/^[0-9a-f-]{36}$/.test(requestId)) throw Error();
        const prefix=join(releases,requestId);
        await mkdir(prefix,{recursive:true});
        const npm=join(dirname(runtimeNode),'node_modules','npm','bin','npm-cli.js');
        await promisify(execFile)(runtimeNode,[npm,'install','--ignore-scripts','--no-fund','--no-audit',
          '--legacy-peer-deps','--prefix',prefix,'--registry=https://registry.npmjs.org',artifact],
          {cwd:prefix,windowsHide:true,timeout:85000});
        const root=bundlePath(requestId);
        const {name,version}=JSON.parse(await readFile(join(root,'package.json'),'utf8'));
        if(name!==pkgName || version!==base.status().latestVersion) throw Error();
        const {loadBridge}=await import('./bridge.mjs');
        await loadBridge(root);
        const tmp=pointer+'.'+requestId;
        await writeFile(tmp,JSON.stringify({id:requestId}),{flag:'wx'});
        await rename(tmp,pointer);
        return {bundle:name,version,application:'restart-required',restartReason:'host-module'};
      } catch {return {application:'failed',error:{code:'installation-failed'}};}
    },
  };
  const base=sdk.createPluginUpdater({
    storageDirectory,currentVersion:sdk.version,manager:()=>manager,
    canInstall:()=>config.bridgeRoot===bridgeRoot && !signal.aborted && (paused ||
      (bridge.status().phase==='connected' && !bridge.status().recoveryTasks?.length && bridge.canPauseForUpdate())),
    async acquireInstallLock(){
      await bridge.pauseForUpdate();
      paused=true;
      return async()=>{
        try { if(!signal.aborted) await bridge.start(); }
        finally {paused=false;}
      };
    },
  });
  const automatic=sdk.createAutomaticUpdates(base,{storageDirectory,enabled:()=>config.automaticUpdates===true});
  let seen;
  async function remind(notice){
    const log=join(storageDirectory,'last-notice.txt');
    if(await readFile(log,'utf8').catch(()=>'')===notice.id)return;
    const message={available:'发现新版本，等待设备空闲。',restart_required:'新版本已安装，请重启接单进程。',updated:'通信组件已更新。',error:'自动更新未完成，请查看版本与更新。'}[notice.kind];
    if(!message)return;
    const command=[
      'Add-Type -AssemblyName System.Windows.Forms',
      '$n=New-Object System.Windows.Forms.NotifyIcon',
      '$n.Icon=[System.Drawing.SystemIcons]::Information',
      '$n.Visible=$true',
      'try { $n.ShowBalloonTip(6000,"'+host.name+' · 管竹 A2A","'+message+'",[System.Windows.Forms.ToolTipIcon]::Info); Start-Sleep -Seconds 7 } finally { $n.Dispose() }',
    ].join(';');
    const ps=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
    await promisify(execFile)(ps,['-NoProfile','-NonInteractive','-WindowStyle','Hidden','-Command',command],{windowsHide:true,timeout:15000});
    await writeFile(log,notice.id);
  }
  return {...automatic,paused:()=>paused,notify(){
    const auto=automatic.updater.status().automatic;
    if(!auto.enabled||!auto.notice||auto.notice.id===seen||process.platform!=='win32')return;
    seen=auto.notice.id;
    void remind(auto.notice).catch(()=>{});
  }};
}
