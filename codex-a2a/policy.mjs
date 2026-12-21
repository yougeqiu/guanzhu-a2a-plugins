import {randomUUID} from 'node:crypto';
import {isAbsolute} from 'node:path';
import {host} from './host.mjs';

export const defaults={
  clientId:'dsh-a2a',executable:'',...(host.id==='codex'?{xbotCliPath:''}:{}),taskApproval:'ask',dynamicModel:false,followHost:false,hostGraceMs:60000,pluginAutoUpdate:false,pluginSource:'',pluginIntervalMs:86400000,
  resumePolicy:'original',pollIntervalMs:3000,heartbeatMs:5000,staleMs:20000,
  refreshMs:6000,saveDelayMs:600,panelIdleMs:900000,callbackPort:43127,
  preflightMs:host.preflightTimeout??45000,startWaitMs:(host.startChecks??48)*500,
  ...(host.id==='codex'?{websocket:'',desktopPort:8798,wsTimeoutMs:8000,rpcTimeoutMs:30000,
    probeMs:15000,interruptMs:15000,retryDesktopMs:120000,prepareMs:40000,attachMs:95000,
    probeEnabled:true,sidebar:true,autoFallback:false,approvalPolicy:'never'}
    :{slashCommands:true,initTimeoutMs:35000,modelsTimeoutMs:35000,desktopSync:true})
};
export const optionKeys=Object.keys(defaults);
export const policy=c=>c.taskApproval??(c.approveRemoteTasks===true?'auto':c.approveRemoteTasks===false?'deny':'ask');
export function validateOptions(c){
  for(const [k,v] of Object.entries(defaults)){
    if(c[k]===undefined)continue;
    if(typeof c[k]!==typeof v)throw Error('设置类型错误 '+k);
    if(typeof v==='number'&&(!Number.isSafeInteger(c[k])||c[k]<1||c[k]>(k.endsWith('Port')?65535:2147483647)))
      throw Error('数值超出端口或计时器范围 '+k);
  }
  if(!['auto','ask','deny'].includes(policy(c)))throw Error('审批方式无效');
  if(!['current','original'].includes(c.resumePolicy??'original'))throw Error('续接策略无效');
  if((c.staleMs??defaults.staleMs)<=(c.heartbeatMs??defaults.heartbeatMs))throw Error('心跳过期时间必须大于上报间隔');
  if(c.websocket&&!['desktop','desktop-auto'].includes(c.websocket)){
    const u=new URL(c.websocket);
    if(!['ws:','wss:'].includes(u.protocol)||u.username||u.password||u.search||u.hash)throw Error('共享服务地址无效');
  }
  if(c.clientId!==undefined&&!c.clientId.trim())throw Error('请填写 OAuth 客户端标识');
  if(c.pluginSource&&!isAbsolute(c.pluginSource))throw Error('请填写本机插件目录绝对路径');
  for(const k of ['xbotCliPath','executable'])if(c[k]&&(!isAbsolute(c[k])||typeof c[k]!=='string'))throw Error('程序路径须为绝对路径');
}
export const object=v=>!!v&&typeof v==='object'&&!Array.isArray(v);
export function requestModel(meta,c,keys){
  if(meta===undefined)return;
  if(!object(meta)||Object.keys(meta).some(k=>!keys.includes(k)&&k!=='profile'))
    throw Error('派单只能指定模型或预设，不可覆盖本机运行策略');
  if(meta.profile!==undefined&&(typeof meta.profile!=='string'||!c.remoteProfiles?.includes(meta.profile)))
    throw Error('此预设未开放给平台');
  const {profile,...override}=meta;
  if(!Object.keys(override).length)return;
  if(!c.dynamicModel)throw Error('未开启管竹动态指定模型');
  return override;
}

// A local decision is bound to one request and one receiver generation.
export function approvals(c,signalFor=()=>undefined,notify=()=>{}){
  const pending=new Map();
  function ask(reason,signal,questions){
    signal?.throwIfAborted();
    const id=randomUUID();
    return new Promise((resolve,reject)=>{
      function finish(value,error){
        if(!pending.delete(id))return;
        signal?.removeEventListener('abort',abort);
        if(error)reject(error);else resolve(value);
      }
      const abort=()=>finish(null,signal.reason??Error('任务已停止'));
      pending.set(id,{entry:{id,reason,questions,since:Date.now()},finish});
      signal?.addEventListener('abort',abort,{once:true});
      if(pending.size===1)Promise.resolve().then(notify).catch(()=>{});
    });
  }
  return {
    confirm:async reason=>{
      const mode=policy(c);
      if(mode!=='ask')return mode==='auto';
      return ask(reason,signalFor(reason));
    },
    ask,
    list:()=>Array.from(pending.values(),v=>v.entry),
    answer({id,allow,answers}){
      const p=pending.get(id);
      if(!p||typeof allow!=='boolean')throw Error('审批已结束或操作无效');
      if(p.entry.questions&&allow){
        const result=Object.create(null);
        for(const q of p.entry.questions){
          if(!Object.hasOwn(answers??{},q.id)||typeof answers[q.id]!=='string'||!answers[q.id].trim())throw Error('请填写所有答案');
          result[q.id]={answers:[answers[q.id]]};
        }
        p.finish({answers:result});
      }else p.finish(allow);
      return {ok:true};
    },
    close(){for(const p of pending.values())p.finish(null,Error('接单已停止'))}
  };
}
