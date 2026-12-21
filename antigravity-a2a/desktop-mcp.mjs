import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {readFile} from 'node:fs/promises';
import {request} from 'node:http';
import {setTimeout as sleep} from 'node:timers/promises';

const service = 'guanzhu-agy_gz_agy';
const tools = ['check_model','device_status','list_models','open_settings','start_receiver','stop_receiver'];

// Only use the daemon file of the signed-in user's running Desktop, never a CLI hub.
// Keep the private header out of PowerShell command lines, stdout and diagnostics.
export async function desktopClient() {
  const script = String.raw`
    $ErrorActionPreference='Stop'
    $exe=Join-Path $env:LOCALAPPDATA 'Programs\antigravity\resources\bin\language_server.exe'
    $session=[Diagnostics.Process]::GetCurrentProcess().SessionId
    $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $ports=& "$env:SystemRoot\System32\netstat.exe" -ano -p TCP
    if ($LASTEXITCODE) { throw 'netstat' }
    foreach ($p in Get-CimInstance Win32_Process -Filter "Name='language_server.exe' AND SessionId=$session") {
      if ($p.ExecutablePath -ne $exe -or (Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid).Sid -ne $sid) {continue}
      foreach ($row in $ports) {
        if ($row -match '^\s*TCP\s+127\.0\.0\.1:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$' -and [int]$Matches[2] -eq $p.ProcessId) {
          Write-Output "$($p.ProcessId) $($Matches[1])"
        }
      }
    }
  `;
  const ps=join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
  const {stdout}=await promisify(execFile)(ps,['-NoProfile','-NonInteractive','-Command',script],
    {windowsHide:true,timeout:15000}).catch(()=>{throw Error('无法核对本机 Antigravity 桌面进程及监听端口')});
  const hubs=[];
  for (const line of stdout.trim().split(/\r?\n/)) {
    if (!/^\d+ \d+$/.test(line)) continue;
    const [pid,port]=line.split(' ').map(Number);
    const path=join(homedir(),'.gemini','antigravity','daemon','hub_'+port+'.json');
    const hub=await readFile(path,'utf8').then(JSON.parse).catch(()=>null);
    if (hub?.pid===pid && hub.httpPort===port && hub.csrfToken) hubs.push(hub);
  }
  if (hubs.length!==1) throw Error('无法定位唯一的本机 Antigravity 桌面服务。请打开桌面端后重试');
  const hub=hubs[0];
  return (method, timeout, payload={})=>new Promise((resolve,reject)=>{
    const fail=()=>reject(Error('桌面接口请求失败或超时 '+method));
    const req=request({hostname:'127.0.0.1',port:hub.httpPort,method:'POST',agent:false,
      path:'/exa.language_server_pb.LanguageServerService/'+method,
      headers:{'content-type':'application/json','connect-protocol-version':'1','x-codeium-csrf-token':hub.csrfToken},
      signal:AbortSignal.timeout(timeout)},res=>{
      if(res.statusCode!==200){res.resume();reject(Error(method+' HTTP '+res.statusCode));return}
      let data='';
      res.setEncoding('utf8');
      res.on('error',fail);
      res.on('data',chunk=>{data+=chunk});
      res.on('end',()=>{
        try {resolve(JSON.parse(data))}
        catch {reject(Error('桌面接口返回格式异常 '+method))}
      });
    });
    req.on('error',fail);
    req.end(JSON.stringify(payload));
  });
}

export function verifyStates(states,version) {
  if(!Array.isArray(states)) throw Error('桌面端没有返回服务状态列表');
  const matches=states.filter(t=>t.spec?.serverName===service);
  if(matches.length!==1)throw Error('桌面端没有唯一的管竹 MCP 服务，发现 '+matches.length+' 个');
  const t=matches[0];
  if(t.status!=='MCP_SERVER_STATUS_READY'||t.error){
    const detail=/initialize.*EOF/.test(t.error)?'，初始化连接提前关闭 EOF':'';
    throw Error('管竹 MCP 未就绪 '+(t.status||'未知状态')+detail);
  }
  if(t.serverInfo?.name!=='gz_agy'||t.serverInfo?.version!==version)
    throw Error('管竹 MCP 版本未匹配，期望 '+version+'，实际 '+(t.serverInfo?.version||'未知'));
  const names=(t.tools??[]).map(tool=>tool.name).sort();
  if(names.length!==tools.length||tools.some((name,i)=>names[i]!==name))
    throw Error('管竹工具清单不匹配，收到 '+names.length+' 个，缺少 '+(tools.filter(n=>!names.includes(n)).join('、')||'无'));
  if(Object.values(t.toolErrors??{}).some(Boolean))throw Error('管竹 MCP 有工具加载错误');
  return {service,version,status:'READY',tools:names,others:states.filter(x=>x!==t).map(x=>({
    service:x.spec?.serverName,status:x.status,tools:x.tools?.length??0,
    errors:Number(Boolean(x.error))+Object.values(x.toolErrors??{}).filter(Boolean).length
  }))};
}

export async function checkDesktop(client,version,{refresh=true,timeout=30000,interval=600}={}) {
  if(refresh)await client('RefreshMcpServers',timeout);
  const end=Date.now()+timeout;
  for(;;){
    const result=await client('GetMcpServerStates',Math.max(1,end-Date.now()));
    try {return verifyStates(result.states,version)}
    catch (e) {
      if(!refresh||Date.now()+interval>=end)throw e;
      await sleep(interval);
    }
  }
}
