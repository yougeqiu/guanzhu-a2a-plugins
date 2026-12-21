import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {realpathSync} from 'node:fs';
import {lstat,mkdir,mkdtemp,readFile,readdir,rename,rm,unlink,writeFile} from 'node:fs/promises';
import {homedir,tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs,promisify} from 'node:util';
import {buildPlugin} from './build_antigravity_a2a.mjs';
import {desktopClient,checkDesktop} from '../antigravity-a2a/desktop-mcp.mjs';

const id='guanzhu-agy';
const installed=join(homedir(),'.gemini','config','plugins',id);
const optional=async path=>readFile(path).catch(e=>{if(e.code!=='ENOENT')throw e});
async function agy(...args){
  const {stdout}=await promisify(execFile)('agy.exe',['plugin',...args],{windowsHide:true,timeout:60000});
  return stdout;
}

async function manifest(dir) {
  const m=JSON.parse(await readFile(join(dir,'plugin.json'),'utf8'));
  if(m.name!==id||!m.version)throw Error('插件名称或版本无效');
  return m;
}

async function snapshot(dir) {
  const files=new Map();
  for(const path of await readdir(dir,{recursive:true})){
    const file=join(dir,path);
    const info=await lstat(file);
    if(info.isSymbolicLink())throw Error('插件包中含有链接 '+path);
    if(info.isFile())files.set(path,await readFile(file));
  }
  return files;
}

async function replace(path,bytes) {
  if(bytes===undefined)return unlink(path);
  await mkdir(dirname(path),{recursive:true});
  const tmp=path+'.'+randomUUID();
  await writeFile(tmp,bytes,{flag:'wx'});
  try {await rename(tmp,path)} finally {await rm(tmp,{force:true})}
}

// On Windows the running MCP process can hold the installation directory open.
// Replace changed files atomically, keep unrelated files, publish the manifest last.
export async function syncPackage(files,dir,validate) {
  const existing=await snapshot(dir);
  const changes=[...files.keys()].filter(p=>!existing.has(p)||!files.get(p).equals(existing.get(p)));
  changes.sort((a,b)=>Number(a==='plugin.json')-Number(b==='plugin.json'));
  const written=[];
  try{
    for(const name of changes){
      const path=join(dir,name);
      const previous=await optional(path);
      if(previous===undefined ? existing.has(name) : !existing.has(name)||!previous.equals(existing.get(name)))
        throw Error('安装目录同时被修改，请重试');
      await replace(path,files.get(name));
      written.push(name);
    }
    await validate();
  }catch(error){
    for(const name of written.reverse())await replace(join(dir,name),existing.get(name));
    throw error;
  }
  return changes.length;
}

export async function install({dir=installed,source,refresh=true,timeout,cli=agy,desktop=desktopClient}={}){
  const list=async()=>JSON.parse(await cli('list','--json')).find(p=>p.name===id);
  const current=await list();
  if(current&&!current.enabled)throw Error('管竹插件当前已停用，已保留停用设置。请先明确启用后再安装');
  if(current && realpathSync(current.path)!==realpathSync(dir))throw Error('agy 返回的插件目录与本机目标不一致');
  let expected,files,changed=0;
  const validate=async()=>{
    await cli('validate',dir,'--strict');
    const entry=await list();
    if(!entry?.enabled||realpathSync(entry.path)!==realpathSync(dir)||entry.version!==expected.version||
      (await manifest(dir)).version!==expected.version)throw Error('已安装插件路径、版本或启用状态不符');
    if(files)for(const [name,data] of files){
      if(!(await readFile(join(dir,name))).equals(data))throw Error('安装文件校验失败 '+name);
    }
  };
  if(source){
    expected=await manifest(source);
    await cli('validate',source,'--strict');
    files=await snapshot(source);
    if(current){
      if((await lstat(dir)).isSymbolicLink())throw Error('请核对安装目录的链接目标');
      changed=await syncPackage(files,dir,validate);
    }else{
      await cli('install',source);
      await cli('enable',id);
      await validate();
      changed=files.size;
    }
  }else{
    if(!current)throw Error('未发现已安装的管竹插件');
    expected=await manifest(dir);
    await validate();
  }
  try{
    const result=await checkDesktop(await desktop(),expected.version,{refresh,timeout});
    return {...result,changed};
  }catch(e){
    throw Error('本机文件校验通过，桌面端验收未通过。'+e.message+'。可用 --refresh 重试');
  }
}

async function main(){
  const {values}=parseArgs({options:{package:{type:'string'},check:{type:'boolean'},refresh:{type:'boolean'},
    'timeout-ms':{type:'string',default:'30000'}}});
  const timeout=Number(values['timeout-ms']);
  if([values.package!==undefined,values.check,values.refresh].filter(Boolean).length>1||
    !Number.isSafeInteger(timeout)||timeout<=0||timeout>2147483647||values.package==='')
    throw Error('请选择 --package 目录、--check 或 --refresh 之一。--timeout-ms 应为有效的正整数毫秒数');
  let source,temp;
  try {
    if(values.package)source=resolve(values.package);
    else if(!values.refresh&&!values.check){
      temp=await mkdtemp(join(tmpdir(),'guanzhu-build-'));
      source=join(temp,id);
      await buildPlugin(source);
    }
    const result=await install({source,refresh:!values.check,timeout});
    console.log(source?'管竹插件安装验收通过':'管竹插件桌面验收通过');
    console.log(JSON.stringify(result,null,2));
  }finally{if(temp)await rm(temp,{recursive:true,force:true,maxRetries:3})}
}
if(process.argv[1]&&realpathSync(process.argv[1])===fileURLToPath(import.meta.url)){
  main().catch(e=>{console.error(e.message);process.exitCode=1});
}
