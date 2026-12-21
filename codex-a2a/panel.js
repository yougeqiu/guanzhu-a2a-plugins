'use strict';
const $=id=>document.getElementById(id);
const key=location.hash.slice(1)||sessionStorage.getItem('panel');
history.replaceState(null,'','/');
if (key) sessionStorage.setItem('panel',key);
const fields=['deviceName','gatewayUrl','cwd','sandbox'];
const agy=document.body.dataset.host==='Antigravity';
const label=agy?'Antigravity':'Codex';
const options=agy?{modelId:'model',effort:'effort',agent:'agent'}:{modelId:'model',modelProvider:'modelProvider',effort:'effort',serviceTier:'serviceTier',summary:'summary',personality:'personality'};
const phases={updating:'更新中',configuration_required:'需要配置',not_started:'未启动',starting:'启动中',authorizing:'等待浏览器授权',authorization_required:'需要授权',stopped:'已停止',connected:'已连接',disconnected:'已断开',connecting:'正在连接',reconnecting:'正在重连',error:'连接异常',stale:'接单进程心跳过期',revoking:'正在撤销授权'};
let saved, config, revision, folder, dirty=false, busy=false, live=false, models=[], sdkVersion;
let requested, linkTimer, current, pendingData, autosave, device, descBase, descDirty=false, state, refreshId=0;
const formatTime=t=>t?new Date(t).toLocaleString('zh-CN',{hour12:false}):'暂无记录';
function description(reset=false) {
  const shared=current?.shared, id=current?.deviceKey;
  if (id && (device!==id || reset)) {
    device=id;descDirty=false;
    if(reset)localStorage.removeItem('draft-'+id);
    const draft=JSON.parse(localStorage.getItem('draft-'+id)||'null');
    if(draft){descBase=draft.base;$('shared').value=draft.text;descDirty=true}
  }
  if(!shared){$('shared').value='';device=undefined;descDirty=false;$('shared').disabled=true;$('descState').textContent='连接支持共享描述的设备后可编辑';return}
  if(!descDirty){descBase=shared.descriptionRevision;$('shared').value=shared.description}
  $('shared').disabled=false;
  const conflict=shared.descriptionRevision!==descBase;
  $('descState').textContent=conflict?'平台内容已变化。当前管竹描述为「'+shared.description+'」':descDirty?'描述草稿尚未发布':'已从管竹读取 · 版本 '+descBase;
  $('discard').hidden=!descDirty;
  $('discard').textContent='采用管竹描述';
  $('publish').textContent=conflict?'用我的草稿覆盖新版':'保存描述到管竹';
}
$('shared').oninput=()=>{
  descDirty=true;
  localStorage.setItem('draft-'+device,JSON.stringify({base:descBase,text:$('shared').value}));
  description();controls();
};
let defaults={},shownRequests='';
const labels={
 clientId:'OAuth 客户端标识',taskApproval:'管竹要求确认时',dynamicModel:'允许管竹逐单指定模型和推理参数',
 resumePolicy:'同一对话续接',followHost:'跟随桌面客户端启动和退出',pluginAutoUpdate:'空闲时自动安装本机插件新版本',
 websocket:'共享服务（留空使用独立进程）',desktopPort:'桌面自动连接端口',callbackPort:'授权回调端口',
 executable:'客户端程序绝对路径',xbotCliPath:'组内 xbot-cli.exe 路径',slashCommands:'允许斜杠命令及技能展开',
 desktopSync:'同步会话至桌面插件',probeEnabled:'派单前预检命令执行',sidebar:'新会话归入管竹派单',autoFallback:'允许客户端回退模型',
 approvalPolicy:'Codex 原生命令审批',pollIntervalMs:'管竹拉取间隔',heartbeatMs:'本地心跳间隔',staleMs:'心跳过期',
 refreshMs:'页面刷新间隔',saveDelayMs:'停止编辑后自动保存',panelIdleMs:'页面空闲退出',
 preflightMs:'预检超时',startWaitMs:'等待启动回执',wsTimeoutMs:'共享连接超时',rpcTimeoutMs:'RPC 请求超时',
 probeMs:'命令预检超时',interruptMs:'等待中断确认',retryDesktopMs:'桌面重试间隔',prepareMs:'共享服务启动超时',
 attachMs:'桌面连接超时',initTimeoutMs:'初始化超时',modelsTimeoutMs:'模型目录超时',
 pluginIntervalMs:'插件检查间隔',hostGraceMs:'桌面退出宽限时间',pluginSource:'本机受信插件发布目录'
};
function settings(){
  const special={taskApproval:{auto:'自动执行',ask:'每次在本机确认',deny:'拒绝需要确认的任务'},
    resumePolicy:{current:'采用当前配置与派单参数',original:'保留原配置，变更权限后另开对话'},
    approvalPolicy:{never:'never', 'on-request':'on-request','on-failure':'on-failure',untrusted:'untrusted'}};
  for(const id of ['primaryOptions','advancedOptions','updateOptions'])$(id).replaceChildren();
  for(const [id,value] of Object.entries(defaults)){
    const label=document.createElement('label'),input=document.createElement(special[id]?'select':'input');
    const bool=typeof value==='boolean';
    if(special[id])for(const [v,name] of Object.entries(special[id]))input.add(new Option(name,v));
    else if(bool){input.type='checkbox';label.className='check'}
    else if(typeof value==='number'){input.type='number';input.min=1}
    if(id==='websocket')input.setAttribute('list','sockets');
    if(bool)input.checked=config[id]??value;else input.value=config[id]??value;
    input.id='cfg-'+id;
    const title=(labels[id]??id)+(id.endsWith('Ms')?'（毫秒）':'');
    if(bool)label.append(input,title);else label.append(title,input);
    const box=id.startsWith('plugin')?'updateOptions':['taskApproval','dynamicModel','resumePolicy','followHost','desktopSync','slashCommands'].includes(id)?'primaryOptions':'advancedOptions';
    $(box).append(label);
    input.oninput=()=>{config[id]=bool?input.checked:typeof value==='number'?Number(input.value):input.value.trim();changed()};
  }
}
function requests(items){
  const ids=JSON.stringify(items.map(i=>i.id));
  if(ids===shownRequests)return;
  shownRequests=ids;
  $('waiting').hidden=!items.length;
  $('pendingList').replaceChildren(...items.map(entry=>{
    const el=document.createElement('div'),p=document.createElement('p'),answers=Object.create(null);
    p.textContent=entry.reason+' · '+formatTime(entry.since);el.append(p);
    for(const q of entry.questions??[]){
      const label=document.createElement('label'),input=document.createElement(q.options?.length?'select':'input');
      label.textContent=q.question||q.header||q.id;
      if(q.options?.length){input.add(new Option('请选择',''));for(const option of q.options)input.add(new Option(option.label,option.label))}
      if(q.isSecret)input.type='password';
      input.oninput=()=>{answers[q.id]=input.value};
      label.append(input);el.append(label);
    }
    const buttons=document.createElement('div');buttons.className='actions';
    for(const allow of [true,false]){
      const b=document.createElement('button');b.className=allow?'primary':'danger';
      b.textContent=allow?(entry.questions?'提交回答':'同意执行'):'拒绝';
      b.onclick=async()=>{b.disabled=true;try{await api('answer',{allow,id:entry.id,answers});await refresh()}
        catch(e){note(e.message,true)}finally{b.disabled=false}};
      buttons.append(b);
    }
    el.append(buttons);return el;
  }));
}
function details(s){
  current=s.live;state=s;
  requests(current?.pending??[]);
  $('runningPolicy').textContent=current?.taskApproval?['当前接单策略',({auto:'自动执行',ask:'人工确认',deny:'拒绝审批任务'})[current.taskApproval],current.dynamicModel?'允许逐单指定模型':'使用本机预设','v'+current.version].join(' · '):'';
  const release=current?.release;
  $('releaseStatus').textContent=release?.message??'连接设备后可检查更新';
  $('applyRelease').hidden=!release?.available;
  const connected=current?.generation&&s.phase==='connected';
  $('nameInfo').textContent=connected?'管竹注册名称 · '+current.accepted+(current.accepted!==saved.deviceName?'（本机修改待同步）':''):'上线时将向管竹注册设备名称';
  $('syncName').hidden=!connected||current.accepted===saved.deviceName;
  $('running').textContent=current?.differentGateway?'平台已更换，旧连接仍在运行。请重启接单。':connected?
    [Array.from($('sandbox').options).find(o=>o.value===current.sandbox)?.textContent??current.sandbox,s.approval,current.cwd,...(agy?[]:['工具预设 '+current.agentPreset]),'最近连接 '+formatTime(current.lastConnectedAt)].join(' · '):'';
  if(!agy && live && s.transport==='desktop-auto')$('running').textContent+=' · 派单时自动连接 '+(current?.desktopPort??8798)+'，未连接时启动或重启 Codex 桌面端';
  $('restart').hidden=!live||!(current?.restart||current?.differentGateway||current?.updates?.phase==='restart_required'||(!current&&s.phase==='connected'));
  const tasks=current?.recoveryTasks||[];
  $('recovery').hidden=!tasks.length;
  $('tasks').replaceChildren(...tasks.map(t=>{
    const b=document.createElement('button'),row=document.createElement('p');
    row.textContent=[t.taskId,t.localSessionId].filter(Boolean).join(' · ')+' ';
    b.disabled=!t.canRelease;b.textContent=t.canRelease?'确认已停止':'等待停止确认';
    b.onclick=()=>ask('release','已核实该会话的工具和任务全部停止，确认释放？',t.taskId,{taskId:t.taskId,deliveryId:t.deliveryId});
    row.append(b);return row;
  }));
  description();
  const u=current?.updates;
  const labels={idle:'未检查',checking:'检查中',current:'当前为最新正式版',available:'可更新',downloading:'下载中',installing:'安装中',restart_required:'请重启接单以切换新版',updated:'已更新',outcome_unknown:'请核实安装结果',error:'更新失败'};
  $('install').hidden=!u?.canInstall;
  $('updateNotice').textContent=u&&(u.automatic?.notice||u.phase==='restart_required')?[labels[u.phase],u.latestVersion,u.error].filter(Boolean).join(' · '):'';
  if(u)$('latestResult').textContent=[labels[u.phase],u.latestVersion,u.error,u.checkedAt&&formatTime(u.checkedAt),u.automatic?.nextCheckAt&&'下次检查 '+formatTime(u.automatic.nextCheckAt)].filter(Boolean).join(' · ');
}
function ask(name,question,detail,data={}){
  requested=name;pendingData={...data,generation:current?.generation};
  $('question').textContent=question;$('detail').textContent=detail;
  $('proceed').textContent={connect:'确认并打开管竹',serve:'确认启动',reauthorize:'确认更换账号',revoke:'确认撤销',stop:'确认停止',restart:'确认重启',install:'确认安装',release:'确认释放'}[name];
  document.querySelector('[data-tab=device]').click();
  $('confirmAction').hidden=false;controls();$('confirmAction').scrollIntoView({block:'nearest'});
}
function closeQuestion(){
  requested=undefined;
  $('confirmAction').hidden=true;
}
function note(text='',error=false){$('message').textContent=text;$('message').classList.toggle('error',error)}
async function api(name, data={}) {
  const r=await fetch('/api/'+name,{method:'POST',headers:{'X-Panel':key,'Content-Type':'application/json'},body:JSON.stringify({revision,generation:current?.generation,...data})})
    .catch(()=>{throw Error('本机设置页已关闭，请从 '+label+' 重新打开。')});
  if (r.status===403) throw Error('页面已失效，请从插件重新打开。');
  const result=await r.json();
  if (!r.ok) throw Error(result.error||'请求失败');
  return result;
}
function controls() {
  $('draft').textContent=!saved?'正在加载':dirty?'有未保存的修改':current?.restart||current?.differentGateway?'已保存，重启接单后应用':current?.accepted&&current.accepted!==saved.deviceName?'设备名待同步':live?'接单设置已保存':'已保存，上线时注册';
  for (const id of ['save','undo']) $(id).disabled=!dirty||busy;
  for (const id of ['serve','connect','reauthorize','revoke','verify']) $(id).disabled=busy||dirty||!config;
  const blocked=busy||dirty||!config;
  $('stop').disabled=busy||!live||!!state?.activeTasks||!!state?.recovery||state?.phase==='updating';
  $('restart').disabled=blocked||$('stop').disabled;
  $('syncName').disabled=blocked;
  $('publish').disabled=blocked||state?.phase!=='connected'||!current?.shared||!descDirty;
  $('discard').disabled=busy||!current?.shared;
  $('install').disabled=$('latest').disabled=blocked;
  if(live){$('reauthorize').disabled=blocked||!current?.canReauthorize;$('revoke').disabled=blocked||!current?.canRevoke}
  $('proceed').disabled=busy||!requested||(dirty&&requested!=='stop');
  $('remove').disabled=!config||Object.keys(config.profiles).length<2;
}
function schedule(){
  clearTimeout(autosave);
  autosave=setTimeout(()=>{if(busy)return schedule();if(dirty)$('save').click()},config.saveDelayMs??600);
}
function changed(){dirty=true;schedule();closeQuestion();note();$('verified').textContent='';controls()}
function task(id,fn) {
  $(id).onclick=async()=>{
    if (busy) return;
    busy=true;controls();note();
    try { await fn(); }
    catch(e) { note(e.message,true); }
    finally { busy=false;controls(); }
  };
}
function status(s) {
  live=!['not_started','stopped','authorization_required','stale','error'].includes(s.phase);
  const soon=s.lastContactAt && Date.now()-s.lastContactAt<90000;
  if (requested && (live!==!!state?.liveFlag||current?.generation!==s.live?.generation)) closeQuestion();
  s.liveFlag=live;details(s);
  const online=s.phase==='connected'&&s.authorized&&soon;
  $('phase').textContent=s.phase==='connected'&&!online?'等待平台心跳':phases[s.phase]||s.phase;
  $('dot').classList.toggle('online',Boolean(online));
  $('authorized').textContent=s.phase==='stale'?'待确认':s.authorized===true?'已授权':s.authorized===false?'未授权':'待检查';
  $('active').textContent=String(s.activeTasks||0);
  $('contact').textContent=s.lastContactAt?new Date(s.lastContactAt).toLocaleString('zh-CN',{hour12:false}):'暂无记录';
  const notices={revocation_failed:'未能撤销授权，请重试。',authorization_denied:'本次授权已取消。',authorization_timeout:'申请已过期，请重新发起。',authorization_failed:'平台授权未完成，请检查授权页的提示。',registration_failed:'设备注册失败，请检查平台连接。',authorization_revoked:'已撤销授权。'};
  $('hint').textContent=s.recovery?'有待核对的任务，先检查对应 '+label+' 会话。':
    s.phase==='authorizing'?'请在管竹页面核对设备名称并确认。无需重复申请。':
    notices[s.notice]?notices[s.notice]:
    s.phase==='authorization_required'?'首次连接需要在浏览器确认，授权成功后将开始接单。':
    live?[s.model,s.effort,s.tier].filter(Boolean).join(' · '):'已有授权时可直接启动接单。更换账号前请先停止接单。';
  $('serve').hidden=$('connect').hidden=live;$('manage').hidden=live&&!current?.generation;
  clearTimeout(linkTimer);
  const remaining=s.pendingExpiresAt-Date.now();
  $('authorization').hidden=!(s.phase==='authorizing'&&s.authorizationUrl&&remaining>0);
  if (!$('authorization').hidden) {
    $('continueLink').href=s.authorizationUrl;
    $('deadline').textContent='当前申请有效至 '+new Date(s.pendingExpiresAt).toLocaleTimeString('zh-CN',{hour12:false})+'，重新打开不会重复发起。';
    linkTimer=setTimeout(()=>{$('authorization').hidden=true;$('continueLink').removeAttribute('href');},remaining);
  } else $('continueLink').removeAttribute('href');
  $('stop').hidden=!live;$('stop').textContent=s.phase==='authorizing'?'取消授权申请':'停止接单';
  controls();
}
async function refresh(){const n=++refreshId,s=await api('status');if(n===refreshId)status(s)}
function choices(id, items){$(id).replaceChildren(...items.map(v=>new Option(v,v)))}
function showModel() {
  const p=config.profiles[config.profile];
  choices('profile',Object.keys(config.profiles));
  $('profile').value=config.profile;
  $('remote').checked=config.remoteProfiles.includes(config.profile);
  for (const [id,k] of Object.entries(options)) {
    if ($(id).tagName==='SELECT'&&p[k]&&![...$(id).options].some(o=>o.value===p[k])) $(id).add(new Option(p[k],p[k]));
    $(id).value=p[k]||'';
  }
  $('native').value=p.native?JSON.stringify(p.native,null,2):'';
  if(!agy)$('extra').value=p.config?JSON.stringify(p.config,null,2):'';
  $('verified').textContent='';
  tune();
}
function capture() {
  const p={};
  for(const [id,k] of Object.entries(options)) if ($(id).value.trim()) p[k]=$(id).value.trim();
  if (!agy && $('extra').value.trim()) {
    try {p.config=JSON.parse($('extra').value)} catch {throw Error('高级参数的 JSON 格式有误。')}
  }
  if($('native').value.trim()){
    try{p.native=JSON.parse($('native').value)}catch{throw Error('原生参数的 JSON 格式有误。')}
  }
  config.profiles[config.profile]=p;
  config.remoteProfiles=config.remoteProfiles.filter(x=>x!==config.profile);
  if ($('remote').checked) config.remoteProfiles.push(config.profile);
}
let available=[];
function showTools(){
  choices('tools',Object.keys(config.toolPresets));
  $('tools').value=config.agentPreset;
  $('dropTools').disabled=Object.keys(config.toolPresets).length<2;
  const disabled=config.toolPresets[config.agentPreset];
  $('plugins').replaceChildren(...[...new Set([...available,...disabled])].map(id=>{
    const row=document.createElement('label'),box=document.createElement('input');
    row.className='check';box.type='checkbox';box.checked=!disabled.includes(id);
    box.onchange=()=>{
      const preset=config.agentPreset;
      config.toolPresets[preset]=box.checked?config.toolPresets[preset].filter(x=>x!==id):[...config.toolPresets[preset],id];
      changed();
    };
    row.append(box,id+(available.includes(id)?'':'（未发现）'));return row;
  }));
}
async function listTools(){available=await api('plugins');showTools()}
if(!agy){
task('refreshTools',listTools);
$('tools').onchange=()=>{config.agentPreset=$('tools').value;showTools();changed()};
task('addTools',()=>{
  const name=prompt('工具预设名称')?.trim();
  if(!name)return;
  if(name in config.toolPresets)throw Error('请换一个名称');
  config.toolPresets[name]=[...config.toolPresets[config.agentPreset]];
  config.agentPreset=name;showTools();changed();
});
task('dropTools',()=>{
  if(!confirm('确认删除工具预设？'))return;
  delete config.toolPresets[config.agentPreset];
  config.agentPreset=Object.keys(config.toolPresets)[0];showTools();changed();
});
}
function render() {
  closeQuestion();
  config=structuredClone(saved);if(!agy){config.agentPreset??='default';config.toolPresets??={default:[]};showTools()}
  for(const id of fields) $(id).value=config[id]??'';
  $('automatic').checked=!!config.automaticUpdates;
  $('legacy').hidden=!config.deviceDescription||config.deviceDescription===config.deviceName;
  $('legacy').textContent='旧版仅保存在本机的备注 · '+(config.deviceDescription||'');
  settings();showModel();dirty=false;controls();
}
async function load(){
  if (dirty&&!confirm('放弃未保存的修改并重新读取配置？')) return;
  const r=await api('load');
  if(agy)$('sessions').replaceChildren(...r.sessions.map(s=>{
    const p=document.createElement('p');
    p.textContent=[formatTime(s.at),({loaded:'桌面服务确认加载',copied:'已写入桌面目录，尚未确认加载',conflict:'存在修改或正在使用',missing:'找不到本地记录',error:'同步失败',unsupported:'不兼容'})[s.state],s.id].join(' · ');
    return p;
  }));
  defaults=r.defaults;revision=r.revision;saved=r.config;sdkVersion=r.bridge;
  $('version').textContent='本机插件  v'+r.plugin;
  $('pluginVersion').textContent='管竹 A2A  ·  v'+r.plugin;
  $('sdkVersion').textContent='@guanzhu.me/dsh-a2a  ·  v'+r.bridge;
  choices('projects',r.projects||[]);render();status(r.status);note();
}
function tune(){
  const m=models.find(x=>x.model===$('modelId').value)||(!$('modelId').value&&models.find(x=>x.default));
  if(!agy){choices('efforts',m?.efforts||[]);choices('tiers',m?.tiers||[])}
  $('catalog').textContent='可以直接填写模型 ID。留空时跟随 '+label+'。'+(m?' 当前参考模型为 '+m.model+'。':'');
}
async function list(){
  $('catalog').textContent='正在读取本机模型…';
  models=await api('models');choices('models',models.map(m=>m.model));tune();
}
async function browse(path){
  try {
    folder=await api('folders',{path});
    $('path').textContent=folder.path||'本机磁盘';
    $('folders').replaceChildren(...folder.folders.map(full=>{
      const b=document.createElement('button');b.textContent=full.slice(folder.path.length).replace(/^\\/,'')||full;
      b.onclick=()=>browse(full);return b;
    }));
    $('select').disabled=$('parent').disabled=!folder.path;
    if (!$('picker').open) $('picker').showModal();
  } catch(e) {if(path)return browse('');$('picker').close();note(e.message,true)}
}
for(const b of document.querySelectorAll('[data-tab]')) b.onclick=()=>{
  for(const tab of document.querySelectorAll('[data-tab]')) {
    $(tab.dataset.tab).hidden=b!==tab;
    if (tab===b) tab.setAttribute('aria-current','page'); else tab.removeAttribute('aria-current');
  }
  $('title').textContent=b.textContent;window.scrollTo(0,0);
  if(!agy&&b.dataset.tab==='model'&&!available.length)listTools().catch(e=>note('工具目录暂不可用，保留当前预设。',true));
  if(b.dataset.tab==='model'&&!models.length) list().catch(e=>note(e.message,true));
};
for(const id of [...fields,...Object.keys(options),'remote','native',...(agy?[]:['extra']),'automatic']) $(id).addEventListener('input',changed);
$('modelId').addEventListener('input',tune);
$('profile').onchange=()=>{
  try{capture();config.profile=$('profile').value;showModel();changed()}
  catch(e){$('profile').value=config.profile;note(e.message,true)}
};
task('new',()=>{
  const name=prompt('新预设名称（复制当前配置）')?.trim();
  if (!name) return;
  if (Object.hasOwn(config.profiles,name)||['__proto__','constructor','prototype'].includes(name)) throw Error('请换一个预设名称');
  capture();config.profiles[name]=structuredClone(config.profiles[config.profile]);config.profile=name;showModel();changed();
});
task('remove',()=>{
  if(!confirm('删除预设「'+config.profile+'」？保存后生效。'))return;
  delete config.profiles[config.profile];
  config.remoteProfiles=config.remoteProfiles.filter(x=>x!==config.profile);
  config.profile=Object.keys(config.profiles)[0];showModel();changed();
});
task('reload',load);task('undo',render);task('refresh',refresh);task('list',list);
task('save',async()=>{
  capture();
  for(const id of fields) config[id]=$(id).value.trim();
  config.automaticUpdates=$('automatic').checked;
  const draft=JSON.stringify(config);
  const r=await api('save',{config});
  revision=r.revision;saved=r.config;
  capture();for(const id of fields)config[id]=$(id).value.trim();
  config.automaticUpdates=$('automatic').checked;
  if(JSON.stringify(config)===draft)render();
  await refresh();
  note(r.notices?.join('。')||(current?.restart||current?.differentGateway?'已保存，重启接单后生效。':'已保存。'),r.partial);
});
task('verify',async()=>{
  note('正在验证模型和工作区…');
  const r=await api('verify');
  $('verified').textContent=[r.provider,r.model,r.effort,r.tier,r.sandbox,r.approval,r.networkAccess?'已允许联网':''].filter(Boolean).join(' · ');
  note(agy?'agy 空输入预检通过。':r.commandReady?'模型与工作区命令预检通过。':'仅完成模型预检。');
});
for(const [name,question] of Object.entries({
  restart:'确认停止空闲进程并按已保存的配置重新启动接单？',
  serve:'将使用已保存的授权开始接收管竹任务。继续？',
  connect:'授权完成后将开始接收管竹任务。继续？',
  reauthorize:'将打开管竹页面重新授权，完成后开始接单。继续？',
  revoke:'撤销此平台上当前 '+label+' 设备的授权？以后需要重新申请。',
  stop:'确认停止接单或取消本次授权申请？'
})) task(name,()=>{
  ask(name,question,name==='stop'?'已保存的授权会保留。':saved.deviceName+' · '+saved.gatewayUrl+' · '+saved.profile);
});
task('syncName',async()=>{await api('name');await refresh();note('管竹已接受设备名称注册。')});
task('discard',async()=>{await refresh();description(true)});
task('publish',async()=>{
  const text=$('shared').value.trim();
  try {
    const result=await api('description',{description:text,deviceKey:device,expectedRevision:current.shared.descriptionRevision});
    if($('shared').value.trim()===text) {
      current.shared=result;description(true);
    }
    note('管竹已确认共享描述。');
  } finally {await refresh()}
});
task('install',()=>ask('install','确认暂停接单并安装已核验的通信组件？','版本 '+current.updates.latestVersion,{version:current.updates.latestVersion}));
task('cancelAction',()=>{closeQuestion();note('已取消，未发送请求。')});
task('proceed',async()=>{
  const name=requested;
  if (!name) return;
  closeQuestion();
  note(['connect','reauthorize'].includes(name)?'正在检查模型和回调端口，随后会打开管竹授权页…':'正在处理，请稍候…');
  const r=await api(name,pendingData);
  await refresh();
  note(r.requested?'已请求停止，稍后会自动刷新。':r.revoked?'已撤销本设备授权。':r.phase==='startup_unconfirmed'?'仍在启动，请稍后刷新状态。':'');
});
task('latest',async()=>{
  $('latestResult').textContent='检查中…';
  try{if(current?.generation){await api('check');await refresh();return}const {version}=await api('latest');$('latestResult').textContent=version===sdkVersion?'当前为最新正式版':'npm 最新正式版为 '+version}
  catch(e){$('latestResult').textContent='暂时无法查询';throw e}
});
task('choose',()=>browse($('cwd').value));
$('closePicker').onclick=()=>$('picker').close();
$('parent').onclick=()=>browse(folder.parent);
$('select').onclick=()=>{$('cwd').value=folder.path;$('picker').close();changed()};
window.onbeforeunload=e=>{if(dirty||descDirty){e.preventDefault();e.returnValue=true}};
load().catch(e=>note(e.message,true));
task('checkRelease',async()=>{await api('releasecheck');await refresh()});
task('applyRelease',async()=>{if(confirm('确认安装已检查的插件版本并重启空闲接单进程？')){await api('releaseinstall',{version:current.release.version});note('已请求升级，请重新打开设置页。')}});
function poll(){setTimeout(()=>{if(!document.hidden&&!busy&&config)refresh().catch(e=>note(e.message,true));poll()},saved?.refreshMs??6000)}
poll();
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&config)refresh().catch(e=>note(e.message,true))});
