import {spawn} from 'node:child_process';
import {hostname} from 'node:os';
import {parseArgs} from 'node:util';
import {readFile,writeFile,mkdir,realpath} from 'node:fs/promises';
import {join,isAbsolute} from 'node:path';
import {host,models,detect} from './host.mjs';
import {home,settingsPath,deviceStatus,requestStop,monitor,bridgeRoot} from './local.mjs';
import {selection,runCli} from './executor.mjs';
import {loadBridge,serve} from './bridge.mjs';

const print=value=>console.log(JSON.stringify(value));
async function main(){
  if(process.argv[2]==='cli'){
    if(process.env.GUANZHU_AGY_WORKER==='1')throw Error('远端任务不能启动本机管理命令');
    const cfg=JSON.parse((await readFile(settingsPath,'utf8')).replace(/^\uFEFF/,''));
    const args=process.argv.slice(3);
    if(args[0]==='--')args.shift();
    await new Promise((ok,fail)=>{
      const cli=spawn(cfg.executable,args,{cwd:cfg.cwd,stdio:'inherit',shell:false});
      cli.once('error',fail);
      cli.once('close',code=>{process.exitCode=code??1;ok()});
    });
    return;
  }
  const {positionals,values}=parseArgs({allowPositionals:true,options:Object.fromEntries(host.params.map(k=>[k,{type:'string'}]))});
  const [cmd]=positionals;
  if(positionals.length!==1||!['init','status','settings','stop','models','doctor','connect','serve','reauthorize'].includes(cmd))
    throw Error('请选择 init、settings、models、doctor、connect、serve、reauthorize、status 或 stop');
  if(process.env.GUANZHU_AGY_WORKER==='1')throw Error('远端任务不能管理本机接单器');
  if(cmd==='status')return print(await deviceStatus());
  if(cmd==='stop'){await requestStop();return print({requested:true})}
  if(cmd==='init'){
    const cwd=join(home,'workspace'), executable=await detect();
    if(!executable)throw Error('请先安装 agy');
    await mkdir(cwd,{recursive:true});
    const defaults={deviceName:'Antigravity ('+hostname()+')',gatewayUrl:'https://agent.guanzhu.me',
      executable,bridgeRoot,cwd,profile:'default',sandbox:'read-only',profiles:{default:{}},remoteProfiles:[],automaticUpdates:false};
    await writeFile(settingsPath,JSON.stringify(defaults,null,2)+'\n',{flag:'wx',mode:0o600});
    return print({created:true});
  }
  if(cmd==='settings')return (await import('./panel.mjs')).openPanel();
  const c=JSON.parse((await readFile(settingsPath,'utf8')).replace(/^\uFEFF/,''));
  if(!isAbsolute(c.cwd))throw Error('工作目录必须为绝对路径');
  c.cwd=await realpath(c.cwd);
  if(cmd==='models')return print(await models(c));
  c.profile=values.profile??c.profile;
  const selected=selection(c);
  for(const key of ['model','agent','effort'])if(values[key]!==undefined)selected[key]=values[key];
  c.profiles[c.profile]=selected;
  for(const name of c.remoteProfiles)selection(c,name);
  const sdk=await loadBridge(c.bridgeRoot);
  c.gatewayUrl=sdk.normalizePlatformOrigin(c.gatewayUrl);
  if(!c.deviceName?.trim())throw Error('请填写设备名称');
  const stop=new AbortController();
  for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>stop.abort());
  const runtime=await runCli(c,selection(c),{signal:stop.signal});
  if(cmd==='doctor')return print(runtime);
  const handoff=process.send&&process.env[host.ipc]==='1'?(url,expiresAt)=>new Promise(resolve=>{
    if(!process.connected)return resolve(false);
    process.send({type:'authorization',url,expiresAt},err=>resolve(!err));
  }):undefined;
  await serve(c,home,cmd==='reauthorize'?cmd:cmd==='connect',sdk,stop.signal,monitor(runtime,stop),handoff);
}
main().catch(e=>{
  const reason=e.code==='EADDRINUSE'?'授权回调端口 43127 已被占用，请先完成另一台设备的授权。':
    e.code==='EEXIST'?'已有配置或设备锁，没有覆盖。':
    /^[\u4e00-\u9fff]|^agy /.test(e.message)?e.message:'操作失败，请检查本机 agy 登录、服务连接和配置。';
  if(process.connected&&process.env[host.ipc]==='1')process.send({type:'startupError',reason},()=>{});
  console.error(reason);process.exitCode=1;
});
