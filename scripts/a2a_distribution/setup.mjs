import {execFileSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {cp,lstat,mkdir,mkdtemp,readFile,realpath,rename,rm,writeFile} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {existsSync} from 'node:fs';

const base=dirname(fileURLToPath(import.meta.url));
const json=async p=>JSON.parse((await readFile(p,'utf8')).replace(/^\uFEFF/,''));
const load=(dir,name)=>import(pathToFileURL(join(dir,name+'.mjs')).href);
const format=v=>JSON.stringify(v,null,2)+'\n';
const run=(file,args,cwd=base)=>execFileSync(file,args,{cwd,encoding:'utf8',windowsHide:true,timeout:180000,stdio:['ignore','pipe','pipe']}).trim();
const hash=async p=>createHash('sha256').update(await readFile(p)).digest('hex');
async function ensurePackage(){
  if(process.platform!=='win32'||Number(process.versions.node.split('.')[0])<24)throw Error('请先安装 Windows 版 Node.js 24 及 npm。');
  if(!process.env.LOCALAPPDATA)throw Error('找不到本机用户数据目录。');
  const {files}=await json(join(base,'checksums.json'));
  for(const [name,digest] of Object.entries(files)){
    if(!/^[\w./-]+$/.test(name)||name.includes('..')||name.startsWith('/')||
      await hash(join(base,name))!==digest)throw Error('文件校验失败，请重新解压 '+name);
  }
  const pkg=await json(join(base,'release.json'));
  if(!['codex','antigravity'].includes(pkg.target)||!/^\d+\.\d+\.\d+$/.test(pkg.version))throw Error('发布信息有误。');
  return pkg;
}
async function runtime(source){
  const {home,bridgeRoot}=await load(source,'local');
  const root=join(home,'runtime');
  const {loadBridge}=await load(source,'bridge');
  await mkdir(home,{recursive:true});
  if(!existsSync(root)){
    const npm=join(dirname(process.execPath),'node_modules','npm','bin','npm-cli.js');
    if(!existsSync(npm))throw Error('请安装带 npm 的标准 Node.js 24。');
    const stage=await mkdtemp(join(home,'runtime-'));
    try{
      for(const f of ['package.json','package-lock.json'])await cp(join(base,'runtime',f),join(stage,f));
      console.log('正在按锁文件安装管竹通信组件。');
      run(process.execPath,[npm,'ci','--ignore-scripts','--legacy-peer-deps','--no-audit','--no-fund'],stage);
      await loadBridge(join(stage,'node_modules','@guanzhu.me','dsh-a2a'));
      await rename(stage,root);
    }finally{await rm(stage,{recursive:true,force:true})}
  }
  try{return (await loadBridge(bridgeRoot)).version}
  catch{throw Error('已有通信组件无法加载，已保留原目录。请检查 '+root)}
}
async function deploy(source,dest){
  const {inventory}=await load(source,'integration');
  const stamp=await inventory(source);
  if(existsSync(dest)){
    if((await lstat(dest)).isSymbolicLink()||(await inventory(dest)).digest!==stamp.digest)
      throw Error('同一版本已有不同内容，已保留现有文件。请核对版本或重新发行。');
    return;
  }
  await mkdir(dirname(dest),{recursive:true});
  const tmp=dest+'.'+randomUUID();
  try{
    for(const name of stamp.files){
      const p=join(tmp,name);await mkdir(dirname(p),{recursive:true});
      await cp(join(source,name),p,{errorOnExist:true,force:false});
    }
    if((await inventory(tmp)).digest!==stamp.digest)throw Error('插件副本校验失败');
    await rename(tmp,dest);
  }finally{await rm(tmp,{recursive:true,force:true})}
}
async function codexInstall(exe,marketDir,version,dir){
  const cli=(...args)=>JSON.parse(run(exe,['plugin',...args,'--json']));
  const market='guanzhu-local',id='guanzhu-a2a@'+market;
  const manifest=join(marketDir,'.agents','plugins','marketplace.json');
  const spec=await json(join(base,'.agents','plugins','marketplace.json'));
  spec.plugins[0].source.path='./versions/'+version+'/codex-a2a';
  const exists=cli('marketplace','list').marketplaces.find(m=>m.name===market);
  if(exists&&await realpath(exists.root)!==await realpath(marketDir))throw Error('已有同名市场指向其他目录，保留原设置。');
  await mkdir(dirname(manifest),{recursive:true});
  const old=existsSync(manifest)?await readFile(manifest):null;
  try{
    await writeFile(manifest,format(spec));
    if(!exists)cli('marketplace','add',marketDir);
    const result=cli('add',id);
    if(result.version!==version)throw Error('Codex 安装版本不匹配。');
    const {inventory}=await load(dir,'integration');
    if((await inventory(result.installedPath)).digest!==(await inventory(dir)).digest)
      throw Error('Codex 缓存与发布包不一致。');
    const entry=cli('list','--marketplace',market).installed.find(p=>p.pluginId===id);
    if(!entry?.enabled||!entry.installed)throw Error('请在 Codex 插件管理中启用管竹 A2A。');
  }catch(e){if(old)await writeFile(manifest,old);throw e}
}
async function main(){
  const {target,version}=await ensurePackage();
  const mode=process.argv[2]??'install';
  if(!['install','check','settings'].includes(mode))throw Error('操作应为 install、check 或 settings');
  const codex=target==='codex',name=target+'-a2a';
  const source=join(base,name),filename=name+'.mjs';
  const folder=join(process.env.LOCALAPPDATA,'GuanzhuA2A',target);
  const current=join(folder,'current.json');
  const dir=join(folder,'versions',version,name);
  const {host}=await load(source,'host');
  if(host.version!==version||host.id!==target)throw Error('插件版本不匹配');
  const {settingsPath,deviceStatus}=await load(source,'local');
  console.log(host.name+' · 管竹 A2A '+version);
  if(mode==='settings'){
    const active=await json(current);
    if(!/^\d+\.\d+\.\d+$/.test(active.version))throw Error('安装记录无效');
    run(process.execPath,[join(folder,'versions',active.version,name,filename),'settings']);
    return;
  }
  const client=await load(source,'host');
  const program=codex?client.desktopExe():await client.detect();
  if(!program)throw Error(codex?'未找到 Codex Desktop。':'请先安装 agy.exe 并加入 PATH。');
  console.log('客户端',run(program,['--version']));
  if(codex)run(program,['plugin','marketplace','add','--help']);
  else run(program,['plugin','validate',source,'--strict']);
  if(mode==='check'){console.log('发布文件和本机客户端检查通过，未执行安装。');return}
  const status=await deviceStatus();
  if(status.activeTasks||status.recovery||!['stopped','not_started','error','authorization_required'].includes(status.phase))
    throw Error('接单器尚未确认停止，请在原设置页等待任务完成并停止接单后再安装。');
  const {newer}=await load(source,'integration');
  if(existsSync(current)&&newer((await json(current)).version,version))throw Error('已安装更高版本，未降级。');
  if(codex){
    const result=JSON.parse(run(program,['plugin','list','--json']));
    if(result.installed.some(p=>p.name==='guanzhu-a2a'&&p.marketplaceName!=='guanzhu-local'))
      throw Error('已有其他市场的管竹插件，请先确认迁移，避免重复安装。');
  }
  console.log('通信组件',await runtime(source));
  await deploy(source,dir);
  const first=!existsSync(settingsPath);
  if(first){
    run(process.execPath,[join(dir,filename),'init']);
    const cfg=await json(settingsPath);
    cfg.pluginSource=dir;
    await writeFile(settingsPath,format(cfg));
  }
  const remember=async()=>{
    const tmp=current+'.'+randomUUID();
    await writeFile(tmp,format({version}),{flag:'wx'});
    await rename(tmp,current);
  };
  if(codex){
    await codexInstall(program,folder,version,dir);
    await remember();
  }
  else{
    const {install}=await load(join(base,'scripts'),'install_antigravity_a2a');
    // Desktop discovery is a separate check after CLI installation and byte verification.
    const {desktopClient}=await load(source,'desktop-mcp');
    await install({source:dir,desktop:async()=>{
      await remember();
      console.log('本机插件文件已安装，可打开 Settings.cmd。正在核对桌面服务。');
      return desktopClient();
    }});
  }
  console.log('插件安装完成。请打开 Settings.cmd 核对配置。首次接单需单独申请授权。');
}
main().catch(e=>{
  const message=e.cmd||e.stderr||e.status!=null?'命令执行失败，请核对客户端、网络与 npm 环境。'+(e.status!=null?' 退出码 '+e.status:''):e.message;
  console.error(message);process.exitCode=1;
});
