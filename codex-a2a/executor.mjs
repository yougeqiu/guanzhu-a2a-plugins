import { setTimeout as delay } from 'node:timers/promises';
import { resolve, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { connect, probeCommand } from './rpc.mjs';
import { approvals,requestModel,object } from './policy.mjs';
import { desktopGate } from './desktop.mjs';

const settings = ['model', 'modelProvider', 'serviceTier', 'effort', 'summary', 'personality'];
const tuning = new Set(['model_context_window', 'model_auto_compact_token_limit',
  'model_verbosity', 'model_supports_reasoning_summaries', 'model_reasoning_summary',
  'model_reasoning_effort', 'model_max_output_tokens']);

export function toolSelection(config) {
  const presets=config.toolPresets??{default:[]}, selected=config.agentPreset??'default';
  if(!presets || typeof presets!=='object' || Array.isArray(presets) || !Object.hasOwn(presets,selected))
    throw Error('所选工具预设不存在');
  for(const [key,ids] of Object.entries(presets)){
    if(!key.trim()||key.length>80||['__proto__','prototype','constructor'].includes(key)||!Array.isArray(ids)||
        ids.some(id=>typeof id!=='string'||!id.trim()||id.length>300)) throw Error('工具预设无效');
  }
  return [...new Set(presets[selected])].sort();
}

export function selection(config, name = config.profile, override) {
  if (typeof name !== 'string' || !Object.hasOwn(config.profiles, name)) throw new Error('未知的模型配置');
  const p={...config.profiles[name],...override};
  if(override?.config){
    if(!object(override.config)||Object.keys(override.config).some(k=>!tuning.has(k)&&!k.startsWith('model_')))
      throw Error('远端配置仅支持模型参数');
    p.config={...config.profiles[name].config,...override.config};
  }
  for (const [k, v] of Object.entries(p)) {
    if (k==='native'){
      if(!object(v)||Object.entries(v).some(([phase,args])=>!['start','turn','resume'].includes(phase)||!object(args)))
        throw Error('原生参数请使用 start、resume、turn 对象');
      for(const args of Object.values(v))for(const field of ['threadId','input','cwd','sandbox','sandboxPolicy','permissions','approvalPolicy','path','history','ephemeral'])
        if(Object.hasOwn(args,field))throw Error('请通过设备设置管理会话和权限 '+field);
    } else if (k === 'config') {
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('模型参数应为对象');
      if ('mcp_servers' in v&&!object(v.mcp_servers))throw Error('mcp_servers 必须是对象');
      if (Object.keys(v).some(k=>['sandbox_mode','approval_policy','sandbox_workspace_write'].includes(k)))
        throw Error('请使用设备权限设置');
    } else if (!settings.includes(k) || typeof v !== 'string' || !v.trim()) {
      throw new Error('模型配置字段无效 ' + k);
    }
  }
  if (!['read-only', 'workspace-write','workspace-network','danger-full-access'].includes(config.sandbox)) throw new Error('工作区权限配置无效');
  const { model, modelProvider, serviceTier, summary, personality } = p;
  const effort = p.effort ?? p.config?.model_reasoning_effort;
  const start = {
    cwd: resolve(config.cwd), model, modelProvider, serviceTier, personality,
    allowProviderModelFallback: config.autoFallback??false, sandbox: config.sandbox==='workspace-network'?'workspace-write':config.sandbox, approvalPolicy: config.approvalPolicy??'never',
    config: { ...p.config, ...(config.sandbox==='workspace-network'?{sandbox_workspace_write:{network_access:true}}:{}), ...(effort ? { model_reasoning_effort: effort } : {}) },
  };
  const disabledPluginIds=toolSelection(config);
  const native=p.native??{};
  return { start:{...start,...native.start,config:{...start.config,...native.start?.config}}, native,
    turn: { model, serviceTier, effort, summary, personality,...native.turn, ...(disabledPluginIds.length?{disabledPluginIds}:{}) } };
}

export function decodeMessage(message, config) {
  if (message?.role !== 'ROLE_USER' || !Array.isArray(message.parts)
    || message.parts.some(p => typeof p?.text !== 'string' || ['data','raw','uri'].some(k => k in p)))
    throw new Error('仅支持 A2A 用户文本消息');
  const text = message.parts.map(p => p.text).join('\n');
  if (!text.trim()) throw new Error('任务正文为空');
  const meta = message.metadata?.codex;
  const override=requestModel(meta,config,[...settings,'config']);
  return { text, explicit:meta!==undefined, ...selection(config, meta?.profile,override) };
}

export function checkThread(start, response) {
  const expected = {'read-only':'readOnly','workspace-write':'workspaceWrite','danger-full-access':'dangerFullAccess'}[start.sandbox];
  if (!expected || response.sandbox?.type !== expected
    || (expected==='dangerFullAccess' ? response.approvalPolicy!==start.approvalPolicy
       : response.sandbox.networkAccess !== (start.config.sandbox_workspace_write?.network_access===true))
    || resolve(response.cwd) !== start.cwd) throw new Error('Codex 返回的工作区或权限不符，已停止');
  for (const key of ['model', 'modelProvider', 'serviceTier']) {
    if (start[key] && response[key] !== start[key] && !(start.allowProviderModelFallback&&key!=='serviceTier')) throw new Error('Codex 未采用指定的 ' + key);
  }
  if (start.config.model_reasoning_effort && response.reasoningEffort !== start.config.model_reasoning_effort)
    throw new Error('Codex 未采用指定的推理强度');
  if (!response.thread?.id) throw new Error('Codex 未返回会话 ID');
}

async function readFinal(rpc, threadId, turnId) {
  for (let i = 0; i < 4; i++) {
    if (i) await delay(150 * i);
    const { thread } = await rpc.call('thread/read', { threadId, includeTurns: true });
    const turn = thread?.id === threadId && thread.turns?.find(t => t.id === turnId);
    if (turn?.status !== 'completed') continue;
    const replies = turn.items.filter(x => x.type === 'agentMessage' && x.text?.trim());
    const last = replies.findLast(x => x.phase === 'final_answer') ?? replies.at(-1);
    if (last && (!last.phase || last.phase === 'final_answer')) return last.text;
  }
  throw new Error('没有读到本轮已完成的最终答复');
}

async function lookup(rpc,method,predicate) {
  let cursor;
  do {
    const page=await rpc.call(method,{cursor,limit:100});
    const match=page.data.find(predicate);
    if(match)return match;
    cursor=page.nextCursor;
  }while(cursor);
}

// Only attach a project if its sole directory is already the assigned workspace.
export async function destination(rpc,cwd) {
  const name='管竹派单';
  const section=await lookup(rpc,'threadSection/list',s=>s.name===name)
    ?? (await rpc.call('threadSection/create',{name})).section;
  const project=await lookup(rpc,'project/list',p=>p.roots?.length===1 &&
    resolve(p.roots[0].path).toLowerCase()===resolve(cwd).toLowerCase());
  return {sectionId:section.id,projectId:project?.id};
}

export async function putInSidebar(rpc,threadId,sectionId,name) {
  await rpc.call('thread/section/move',{threadId,sectionId});
  await rpc.call('thread/name/set',{threadId,name});
}

// Subscribe before starting. A short turn may complete before turn/start returns.
export async function execute(rpc, job, ctx, DrainError, interruptMs = 15000) {
  const { signal, reportProgress } = ctx;
  signal.throwIfAborted();
  if(job.threadId)Object.assign(job.start,job.native?.resume);
  const response = job.threadId
    ? await rpc.call('thread/resume',{...job.start,threadId:job.threadId,excludeTurns:true})
    : await rpc.call('thread/start', job.start);
  checkThread(job.start, response);
  if(job.start.allowProviderModelFallback&&job.turn.model===job.start.model)job.turn.model=response.model;
  const threadId = response.thread.id;
  if (job.threadId && job.threadId!==threadId) throw new Error('恢复的 Codex 会话不符');
  if(response.thread.status?.type==='active') throw Error('此 Codex 会话正在运行，请稍后重试');
  if(job.desktop&&job.desktop.probe!==false)await probeCommand(rpc,job.start.cwd,response.sandbox,job.start,job.desktop.probeMs);
  rpc.bindThread?.(threadId,signal);
  if (!job.threadId && job.bind) await job.bind(threadId,response);
  job.onThread?.(threadId);
  const progress = { kind: 'progress', executor: 'codex', local_session_id: threadId,
    model: response.model, provider: response.modelProvider, selection_source:job.threadId?'restored':job.start.model?'config':'default' };
  await reportProgress?.({ ...progress, stage: 'model_selection' });
  signal.throwIfAborted();
  const early = new Map();
  let turnId, timer, disconnected = false, interrupting = false;
  const done = Promise.withResolvers();
  function completed(event) {
    if (event?.threadId !== threadId || !event.turn?.id) return;
    if (!turnId) early.set(event.turn.id, event.turn);
    else if (turnId === event.turn.id) done.resolve(event.turn);
  }
  function disconnectedHandler() { disconnected = true; done.resolve(null); }
  function interrupt() {
    if (!turnId || interrupting) return;
    interrupting = true;
    timer = setTimeout(() => done.resolve(null), interruptMs);
    void rpc.call('turn/interrupt', { threadId, turnId }, interruptMs).catch(() => {});
  }
  const tools=new Map(),pendingItems=[];
  let reports=Promise.resolve();
  const itemEvent=(finished,event)=>{
    if(event?.threadId!==threadId||!event.item?.id||!event.turnId)return;
    if(!turnId){pendingItems.push([finished,event]);return}
    const {item}=event;
    if(event.turnId!==turnId||!['commandExecution','fileChange','mcpToolCall','dynamicToolCall','webSearch','imageView','imageGeneration','collabAgentToolCall'].includes(item.type))return;
    const started=tools.get(item.id);
    if(finished)tools.delete(item.id);else tools.set(item.id,Date.now());
    const entry={...progress,stage:finished?'tool_finished':'tool_started',local_turn_id:turnId,tool_name:item.tool||item.type,
      ...(finished&&started?{duration_ms:Date.now()-started}:{}),...(item.status==='failed'?{kind:'error',error_code:'tool_failed'}:{})};
    reports=reports.then(()=>reportProgress?.(entry)).catch(()=>{});
  };
  const begin=e=>itemEvent(false,e),end=e=>itemEvent(true,e);
  rpc.events.on('item/started',begin);
  rpc.events.on('item/completed',end);
  rpc.events.on('turn/completed', completed);
  rpc.events.on('disconnect', disconnectedHandler);
  signal.addEventListener('abort', interrupt, { once: true });
  try {
    let result;
    try {
      result = await rpc.call('turn/start', { ...job.turn, threadId, input: [{ type: 'text', text: job.text }] });
    } catch (err) {
      if (disconnected || !err.message.includes('RPC ')) throw new DrainError('未确认 Codex 是否已经接收任务');
      throw err;
    }
    turnId = result.turn?.id;
    if (!turnId) throw new DrainError('未收到 Codex 轮次 ID');
    if (early.has(turnId)) done.resolve(early.get(turnId));
    if (signal.aborted) interrupt();
    // New threads may only have durable metadata after the first turn starts.
    // A presentation failure must never cause duplicate delivery.
    if(job.desktop?.sectionId) {
      try {await putInSidebar(rpc,threadId,job.desktop.sectionId,job.desktop.name)}
      catch {job.sidebarPending=true}
    }
    try { await reportProgress?.({ ...progress, stage: 'running', local_turn_id: turnId }); }
    catch { /* The accepted turn still needs to drain. */ }
    for(const args of pendingItems)itemEvent(...args);
    const final = await done.promise;
    await reports;
    if(final)try{
      await reportProgress?.({...progress,stage:'turn_finished',local_turn_id:turnId,
        ...(final.status==='failed'?{kind:'error',error_code:'turn_failed'}:{})});
    } catch {}
    if (!final || !['completed', 'interrupted', 'failed'].includes(final.status))
      throw new DrainError('未确认 Codex 停止，请检查对应会话');
    signal.throwIfAborted();
    if (final.status !== 'completed') throw new Error('Codex 轮次未完成 ' + final.status);
    const text = await readFinal(rpc, threadId, turnId);
    if(job.sidebarPending) {
      await putInSidebar(rpc,threadId,job.desktop.sectionId,job.desktop.name)
        .catch(()=>console.warn('Codex 会话已保存，但未能完成侧边栏归组',threadId));
    }
    signal.throwIfAborted();
    return { text, threadId, turnId };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', interrupt);
    rpc.events.off('item/started',begin);
    rpc.events.off('item/completed',end);
    rpc.events.off('turn/completed', completed);
    rpc.events.off('disconnect', disconnectedHandler);
  }
}

// Only a previous local thread/start can supply a resume ID.
async function bindContext(directory, ctx, job, config) {
  if(!ctx.sessionScope || !ctx.contextId) throw new Error('无法定位授权上下文');
  const id=createHash('sha256').update(JSON.stringify([ctx.sessionScope,ctx.contextId])).digest('hex');
  const path=join(directory,id+'.json');
  await mkdir(directory,{recursive:true,mode:0o700});
  const {cwd}=job.start;
  const sandbox=config.sandbox;
  const tools=JSON.stringify([config.agentPreset??'default',toolSelection(config)]);
  try {
    const old=JSON.parse(await readFile(path,'utf8'));
    if(old.version!==1||(config.resumePolicy!=='current'&&(old.cwd!==cwd||old.sandbox!==sandbox||old.tools!==tools))||!old.model||
       typeof old.threadId!=='string'||!old.threadId)
      throw new Error('目录、权限、工具或会话记录已变化，请在管竹新建对话。');
    if(config.resumePolicy==='current'||job.explicit){job.threadId=old.threadId;return}
    const restored=selection({...config,profiles:{original:old.model}},'original');
    Object.assign(job,restored,{threadId:old.threadId});
  } catch(e) {
    if(e.code!=='ENOENT') throw e;
    job.bind=async(threadId,response)=>{
      const tmp=path+'.'+randomUUID();
      const model={...Object.fromEntries(settings.map(k=>[k,job.turn[k]])),native:job.native,config:job.start.config,model:response.model,modelProvider:response.modelProvider};
      model.config={...model.config};
      delete model.config.sandbox_workspace_write;
      delete model.disabledPluginIds;
      if(response.reasoningEffort)model.effort=response.reasoningEffort;
      try{
        await writeFile(tmp,JSON.stringify({version:1,cwd,sandbox,tools,threadId,model}),{flag:'wx',mode:0o600});
        await rename(tmp,path);
      } finally {await unlink(tmp).catch(()=>{})}
    };
  }
}
export function adapter(config, DrainError, open = connect, directory,inbox=approvals(config)) {
  const pending=new Map(),active=new Set();
  const desktop = config.autoDesktop ? desktopGate(config) : null;
  return {
    sessionBusy:id=>active.has(id),
    ui:inbox,
    agents:{async run(_skill,message,ctx){
      const job=decodeMessage(message,config);
      ctx.signal.throwIfAborted();
      await ctx.reportProgress?.({kind:'progress',stage:'waiting_context'});
      const key=JSON.stringify([ctx.sessionScope,ctx.contextId]);
      const task=(pending.get(key)??Promise.resolve()).catch(()=>{}).then(async()=>{
        ctx.signal.throwIfAborted();
        if(directory)await bindContext(directory,ctx,job,config);
        const rpc=desktop ? await desktop(ctx.signal) : await open(config);
        rpc.setInbox?.(inbox);
        let id;
        job.onThread=t=>{id=t;active.add(t)};
        try {
          if(open===connect){
            job.desktop={probe:config.probeEnabled,probeMs:config.probeMs};
            if(!job.threadId&&config.sidebar!==false){
              const dest=await destination(rpc,job.start.cwd);
              if(dest.projectId)job.start.projectId=dest.projectId;
              job.desktop={...job.desktop,sectionId:dest.sectionId,name:'管竹 · '+config.deviceName+' · '+new Date().toLocaleString('zh-CN',{hour12:false})};
            }
          }
          const {text}=await execute(rpc,job,ctx,DrainError,config.interruptMs);
          return {text};
        } finally {if(id)active.delete(id);rpc.close()}
      });
      pending.set(key,task);
      try{return await task}finally{if(pending.get(key)===task)pending.delete(key)}
    }},
  };
}
