import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {createHash,randomUUID} from 'node:crypto';
import {mkdir,readFile,writeFile,rename,unlink} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {approvals,object,requestModel} from './policy.mjs';
import {mirror} from './sync.mjs';
import {executable} from './host.mjs';

function requireThat(ok,message){if(!ok)throw new Error(message)}
const modes=new Map([['read-only','plan'],['workspace-write','accept-edits'],['auto','auto'],['danger-full-access','turbo']]);
const validId=id=>typeof id==='string'&&/^[a-zA-Z0-9][\w-]{0,159}$/.test(id);
const owned=new Set(['--conversation','-r','--resume','-c','--continue','--input-format','--output-format','--print','-p','--prompt','--prompt-interactive','-i','--hub','--hub-port','--mode','--sandbox','--dangerously-skip-permissions','--disable-slash-commands','--model','--agent','--effort']);
function cliArgs(native={}){
  requireThat(object(native),'请提供原生选项对象');
  const args=[];
  for(const [key,value] of Object.entries(native)){
    const flag=key.startsWith('-')?key:'--'+key;
    requireThat(/^--[a-z][a-z0-9-]*$/.test(flag)&&!owned.has(flag),'该参数由会话或设备设置管理 '+key);
    for(const part of Array.isArray(value)?value:[value]){
      if(part===false)continue;
      requireThat(part!==null&&part!==undefined,'参数不能为空 '+key);
      const v=object(part)?JSON.stringify(part):String(part);
      requireThat(!v.includes('\0'),'参数不能包含空字符');
      if(part===true)args.push(flag);
      else args.push(flag+'='+v);
    }
  }
  return args;
}
export function selection(c,name=c.profile,override){
  requireThat(modes.has(c.sandbox),'未知执行模式');
  requireThat(typeof name==='string'&&Object.hasOwn(c.profiles,name),'预设不存在');
  const p=override?{...c.profiles[name],...override}:c.profiles[name];
  requireThat(p&&typeof p==='object'&&!Array.isArray(p),'预设格式错误');
  for(const [k,v] of Object.entries(p)){
    if(k==='native'){cliArgs(v);continue}
    requireThat(['model','agent','effort'].includes(k)&&typeof v==='string'&&v.trim()&&
      !/^[-\s]|[\r\n\0]/.test(v),'不支持的 Antigravity 参数');
    if(k==='effort')requireThat(['none','low','medium','high','xhigh','max'].includes(v),'推理强度无效');
  }
  return {...p};
}
function decode(c,m){
  requireThat(m?.role==='ROLE_USER'&&Array.isArray(m.parts)&&m.parts.every(p=>typeof p?.text==='string'&&
    !['data','raw','uri'].some(k=>k in p)),'仅支持 A2A 用户文本消息');
  const text=m.parts.map(p=>p.text).join('\n');
  requireThat(text.trim(),'任务正文为空');
  const meta=m.metadata?.antigravity;
  const override=requestModel(meta,c,['model','agent','effort']);
  return {text,explicit:meta!==undefined,model:selection(c,meta?.profile,override)};
}

// Wait for init before handing the prompt to agy. Never put task text in argv.
export async function runCli(c,model,{id,text,bind,signal,reportProgress},DrainError=Error,launch=spawn){
  signal?.throwIfAborted();
  if(id)requireThat(validId(id),'本地会话 ID 无效');
  const mode=modes.get(c.sandbox);
  requireThat(mode,'未知执行模式');
  const full=mode==='turbo';
  const args=['--input-format','stream-json','--output-format','stream-json',
    ...(c.slashCommands===false?['--disable-slash-commands']:[]),...cliArgs(model.native),...(full?['--dangerously-skip-permissions']:['--sandbox','--mode',mode])];
  for(const key of ['model','effort','agent'])if(model[key])args.push('--'+key,model[key]);
  if(id)args.push('--conversation',id);
  const child=launch(executable(c),args,{cwd:c.cwd,windowsHide:true,stdio:['pipe','pipe','pipe'],
    env:{...process.env,GUANZHU_AGY_WORKER:'1'}});
  const closed=new Promise(resolve=>{
    child.once('error',()=>resolve(-1));
    child.once('close',code=>resolve(code));
  });
  child.stderr.resume();
  child.stdin.on('error',()=>{});
  let init,session,result,sent=false,expired=false;
  const stop=()=>{if(child.exitCode===null)child.kill()};
  const timer=setTimeout(()=>{expired=true;stop()},c.initTimeoutMs??35000);
  signal?.addEventListener('abort',stop,{once:true});
  const turn=randomUUID();
  async function progress(stage,extra={}){
    await reportProgress?.({kind:'progress',executor:'antigravity',stage,local_session_id:session,
      local_turn_id:turn,model:init.model,selection_source:id?'restored':model.model?'config':'default',...extra});
  }
  try{
    for await(const line of createInterface({input:child.stdout,crlfDelay:Infinity})){
      if(!line.trim())continue;
      let event;
      try{event=JSON.parse(line)}catch{throw Error('agy 输出格式异常')}
      if(event.event==='init'){
        requireThat(!init&&event.init&&validId(event.conversation_id),'agy 未返回有效会话');
        init=event.init;session=event.conversation_id;
        requireThat(!id||session===id,'恢复的 agy 会话不符');
        requireThat(init.cwd&&resolve(init.cwd).toLowerCase()===resolve(c.cwd).toLowerCase(),'agy 工作目录不符');
        requireThat(!model.model||init.model===model.model,'agy 未采用所选模型');
        requireThat(full?init.permission_mode==='always-proceed':!['always-proceed','bypassPermissions','yolo'].includes(init.permission_mode),'agy 实际审批策略与执行模式不符');
        clearTimeout(timer);
        if(text===undefined){child.stdin.end();continue}
        signal?.throwIfAborted();
        await bind?.(session,init.model);
        await progress('model_selection');
        signal?.throwIfAborted();
        sent=true;
        child.stdin.end(JSON.stringify({event:'user',message:{content:text}})+'\n');
        await progress('running');
      }else if(event.event==='step_update'&&sent){
        const step=event.step_update,tool=step?.tool_info;
        if(tool?.name&&(!step.conversation_id||step.conversation_id===session))
          await progress(['DONE','ERROR','FAILED'].includes(step.state)?'tool_finished':'tool_started',
            {tool_name:tool.name,...(tool.error?{kind:'error',error_code:'tool_failed'}:{})});
      }else if(event.event==='result'){
        requireThat(sent&&!result&&event.result?.conversation_id===session,'返回的会话结果与请求不符');
        result=event.result;
      }
    }
    const code=await closed;
    if(sent&&!result)throw new DrainError('agy 未确认本轮已结束，请核对本机会话和工具');
    signal?.throwIfAborted();
    requireThat(!expired&&init&&code===0,'agy 启动或执行失败，请核对登录、权限和预设');
    if(!sent)return {model:init.model||'跟随 agy 默认模型',effort:model.effort,profile:c.profile,sandbox:mode,provider:'Antigravity',approval:init.permission_mode};
    requireThat(result.status==='SUCCESS'&&typeof result.response==='string'&&result.response.trim(),'agy 未返回本轮成功的文本结果');
    await progress('turn_finished');
    return {text:result.response};
  }catch(e){
    if(sent&&!result)throw new DrainError('请在 Antigravity 中核实任务与工具停止后再释放');
    throw e;
  }finally{
    clearTimeout(timer);signal?.removeEventListener('abort',stop);stop();await closed;
  }
}

export function adapter(config,DrainError,launch=spawn,directory,inbox=approvals(config)){
  const active=new Set();
  return {sessionBusy:id=>active.has(id),ui:inbox,agents:{async run(_,message,ctx){
    const c=structuredClone(config);
    const job=decode(c,message);
    requireThat(directory&&ctx.sessionScope&&ctx.contextId,'缺少本机授权范围或上下文');
    ctx.signal.throwIfAborted();
    await ctx.reportProgress?.({kind:'progress',stage:'waiting_context'});
    const key=createHash('sha256').update(JSON.stringify([ctx.sessionScope,ctx.contextId])).digest('hex');
    const file=join(directory,key+'.json');
    await mkdir(directory,{recursive:true,mode:0o700});
    const old=await readFile(file,'utf8').then(JSON.parse,e=>{if(e.code!=='ENOENT')throw e});
    if(old!==undefined){
      requireThat(old?.version===1&&validId(old.id)&&(c.resumePolicy==='current'||(old.cwd===c.cwd&&old.sandbox===c.sandbox&&
        old.model?.agent===job.model.agent)),'会话、目录、权限或 Agent 已变化，请新建管竹对话');
      if(c.resumePolicy!=='current'&&!job.explicit)job.model=selection({...c,profiles:{saved:old.model}},'saved');
    }
    let current;
    try{
      const result=await runCli(c,job.model,{...ctx,id:old?.id,text:job.text,bind:async(id,actual)=>{
        current=id;active.add(id);
        if(old)return;
        const tmp=file+'.'+randomUUID();
        try{
          await writeFile(tmp,JSON.stringify({version:1,id,cwd:c.cwd,sandbox:c.sandbox,
            model:{...job.model,model:actual}}),{mode:0o600,flag:'wx'});
          await rename(tmp,file);
        }finally{await unlink(tmp).catch(()=>{})}
      }},DrainError,launch);
      if(c.desktopSync!==false&&current&&launch===spawn){
        const sync=await mirror(current).catch(()=>({state:'error'}));
        try{await ctx.reportProgress?.({kind:'progress',stage:'desktop_sync_'+sync.state,local_session_id:current})}catch{}
      }
      return result;
    }finally{if(current)active.delete(current)}
  }}};
}
