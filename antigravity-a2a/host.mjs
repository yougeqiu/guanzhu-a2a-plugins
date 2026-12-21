import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {isAbsolute,join} from 'node:path';
import {existsSync} from 'node:fs';

export const host={
  name:'Antigravity',preflightTimeout:80000,startChecks:160,id:'antigravity',profile:'antigravity-cli-v1',folder:'AntigravityA2A',
  cli:'./antigravity-a2a.mjs',manifest:'./plugin.json',server:'gz_agy',
  version:'0.2.0',worker:'GUANZHU_AGY_WORKER',ipc:'AGY_A2A_PANEL_IPC',params:['profile','model','effort','agent'],
  listHelp:'从本机 agy models 读取 Antigravity 可用模型。',
  projects:async()=>[],
  plugins:async()=>[]
};
export function executable(c) {
  const path=c.executable;
  if(!path||!isAbsolute(path)||!existsSync(path))throw Error('未找到已配置的 agy，请检查可执行文件路径');
  return path;
}
export async function detect(){
  const {stdout}=await promisify(execFile)(join(process.env.SystemRoot,'System32','where.exe'),['agy.exe'],{windowsHide:true});
  return stdout.split(/\r?\n/).find(p=>isAbsolute(p)&&existsSync(p));
}
export async function models(c){
  const {stdout}=await promisify(execFile)(executable(c),['models'],{windowsHide:true,cwd:c.cwd,timeout:c.modelsTimeoutMs??35000});
  const result=stdout.split(/\r?\n/).map(s=>s.trim().split(/\t+/)).filter(([id,label])=>label&&/^[\w./:-]+$/.test(id))
    .map(([model,label])=>({model,label,efforts:['low','medium','high','xhigh','max']}));
  if(!result.length)throw Error('未读取到模型目录，请确认 agy 已登录');
  return result;
}
