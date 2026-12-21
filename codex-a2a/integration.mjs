import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {join,dirname,isAbsolute,relative,resolve} from 'node:path';
import {readFile,writeFile,realpath,readdir,mkdir,rename,unlink} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {createHash,randomUUID} from 'node:crypto';
import {host} from './host.mjs';
import {home,runtimeNode,settingsPath,deviceStatus} from './local.mjs';

const exec=promisify(execFile);
const root=dirname(fileURLToPath(import.meta.url));
const id=host.id==='codex'?'guanzhu-a2a':'guanzhu-agy';
const json=async path=>JSON.parse((await readFile(path,'utf8')).replace(/^\uFEFF/,''));
const options={windowsHide:true,timeout:90000};
const tokens=s=>{
  if(!/^\d+\.\d+\.\d+$/.test(s))throw Error('版本号无效');
  return s.split('.').map(Number);
};
export function newer(a,b){
  const target=tokens(a),old=tokens(b);
  for(let i=0;i<3;i++)if(target[i]!==old[i])return target[i]>old[i];
  return false;
}
export async function inventory(dir){
  const source=await realpath(dir),manifest=await json(join(source,host.manifest));
  if(manifest.name!==id)throw Error('插件名称不匹配');
  const entries=await readdir(source,{recursive:true,withFileTypes:true}),files=[];
  for(const f of entries){
    if(f.isSymbolicLink())throw Error('发布包包含链接');
    if(f.isFile())files.push(relative(source,join(f.parentPath,f.name)));
  }
  const hash=createHash('sha256');
  for(const file of files.sort()){
    const data=await readFile(join(source,file));
    hash.update(JSON.stringify([file,data.length])).update(data);
  }
  return {source,files,version:manifest.version,digest:hash.digest('hex')};
}

// Install only the reviewed local tree. An old DLL or open Windows directory
// handle can prevent directory swaps, so replace individual files atomically.
export async function replaceFiles(build,target,verify){
  const dest=await realpath(target);
  if(dest===build.source||(await json(join(dest,host.manifest))).name!==id)throw Error('插件安装目录无效');
  const undo=[];
  try {
    for(const f of build.files){
      const p=join(dest,f),bytes=await readFile(join(build.source,f));
      await mkdir(dirname(p),{recursive:true});
      if(await realpath(dirname(p))!==dirname(p))throw Error('安装目录包含外部链接');
      const old=await readFile(p).catch(e=>{if(e.code!=='ENOENT')throw e});
      if(old?.equals(bytes))continue;
      const tmp=p+'.'+randomUUID();
      try{await writeFile(tmp,bytes,{flag:'wx'});await rename(tmp,p)}
      finally{await unlink(tmp).catch(()=>{})}
      undo.push(()=>old?writeFile(p,old):unlink(p));
    }
    if((await inventory(dest)).digest!==build.digest)throw Error('安装文件与发布目录不一致');
    await verify?.(build.version);
  }catch(e){for(const restore of undo.reverse())await restore();throw e}
  return dest;
}
async function install(build,c){
  const entry=join(build.source,host.cli);
  await exec(runtimeNode,[entry,'doctor'],{...options,timeout:c.preflightMs??options.timeout});
  if((await inventory(build.source)).digest!==build.digest)throw Error('发布目录已变化');
  if(host.id==='codex'){
    const exe=(await import('./host.mjs')).desktopExe();
    const {stdout}=await exec(exe,['plugin','add','guanzhu-a2a@guanzhu-local','--json'],options);
    const installed=JSON.parse(stdout);
    if(installed.version!==build.version||(await inventory(installed.installedPath)).digest!==build.digest)
      throw Error('实际安装版本与本机发布目录不一致');
    return join(installed.installedPath,host.cli);
  }
  await exec(c.executable,['plugin','validate','--strict',build.source],options);
  const {desktopClient,checkDesktop}=await import('./desktop-mcp.mjs');
  const client=await desktopClient();
  let refreshing=false;
  try{
    const dir=await replaceFiles(build,root,async version=>{
      refreshing=true;
      await checkDesktop(client,version);
    });
    return join(dir,host.cli);
  }catch(e){
    if(!refreshing)throw e;
    // replaceFiles has restored the files. Restore the Desktop's loaded MCP as well.
    try{await checkDesktop(client,host.version)}
    catch{throw Error('桌面 MCP 验收失败，旧版恢复未确认。'+e.message)}
    throw Error('桌面 MCP 验收失败，已恢复旧版。'+e.message);
  }
}

export function releases(c,bridge,stop,installer=install){
  let checked,busy=false,receipt={message:'尚未检查插件版本'},next=0,entry;
  async function check(){
    if(!isAbsolute(c.pluginSource??''))throw Error('请先保存本机插件发布目录并重启接单');
    checked=await inventory(c.pluginSource);
    const available=newer(checked.version,host.version);
    receipt={available,version:checked.version,message:available?'可升级至 '+checked.version:'当前已是最新本机版本 '+host.version};
    return receipt;
  }
  async function action(op,version){
    if(busy||entry)throw Error('插件升级正在进行');
    busy=true;
    let paused=false;
    try{
      if(op==='releasecheck')return await check();
      const prior=checked;
      const r=await check();
      if(!r.available||prior?.digest!==checked.digest||version!==r.version)throw Error('请重新核对插件版本');
      if(!bridge.canPauseForUpdate()||bridge.status().recoveryTasks?.length)throw Error('等待设备空闲后再更新');
      await bridge.pauseForUpdate();paused=true;
      entry=await installer(checked,c);
      receipt={message:'安装完成，正在重启接单'};
      setTimeout(stop,300);
      return receipt;
    }catch(e){
      if(paused&&!entry)await bridge.start();
      receipt={message:/^[\u4e00-\u9fff]/.test(e.message)?e.message:'检查或安装插件失败，已保留当前接单版本'};
      throw Error(receipt.message);
    }finally{busy=false}
  }
  return {action,status:()=>receipt,busy:()=>busy||!!entry,
    async tick(now=Date.now()){
      if(!c.pluginAutoUpdate||busy||entry||now<next)return;
      next=now+(c.pluginIntervalMs??86400000);
      try{
        const r=await action('releasecheck');
        if(r.available){
          if(bridge.canPauseForUpdate()&&!bridge.status().recoveryTasks?.length)await action('releaseinstall',r.version);
          else next=now+30000;
        }
      }catch{/* The last receipt is visible in the local panel. */}
    },
    restart(){
      if(!entry)return;
      spawn(runtimeNode,[entry,'serve'],{windowsHide:true,detached:true,stdio:'ignore'}).unref();
    }};
}

const app=host.id==='codex'?'ChatGPT.exe':'Antigravity.exe';
let knownPid=0;
export async function hostOpen(){
  if(knownPid)try{process.kill(knownPid,0);return true}catch{knownPid=0}
  const ps=join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
  const pattern=host.id==='codex'?'*\\OpenAI.Codex_*\\app\\ChatGPT.exe':'*\\antigravity\\Antigravity.exe';
  const cmd="$session=[Diagnostics.Process]::GetCurrentProcess().SessionId; Get-Process -Name '"+app.slice(0,-4)+"' -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $session -and $_.Path -like '"+pattern+"' } | Select-Object -First 1 -ExpandProperty Id; exit 0";
  const {stdout}=await exec(ps,['-NoProfile','-NonInteractive','-Command',cmd],{windowsHide:true,timeout:8000});
  knownPid=Number(stdout.trim());
  return knownPid>0;
}
export function lifecycle(c,stop,opened=hostOpen){
  let missing,busy=false;
  return async(s,now=Date.now())=>{
    if(!c.followHost||busy)return;
    busy=true;
    try{
      if(await opened()){missing=undefined;return}
      missing??=now;
      if(now-missing>=(c.hostGraceMs??60000)&&!s.activeTasks&&!s.recovery&&s.phase==='connected')stop();
    }finally{busy=false}
  };
}
export async function onHostStart(start){
  const c=await json(settingsPath);
  if(!c.followHost||process.env.GUANZHU_AGY_WORKER==='1'||process.env.A2A_PREFLIGHT==='1'||!await hostOpen())return;
  if(['stopped','stale','not_started','error'].includes((await deviceStatus()).phase))await start('serve');
}
