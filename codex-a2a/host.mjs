import {execFileSync} from 'node:child_process';
import {join,isAbsolute} from 'node:path';
import {homedir} from 'node:os';
import {readFile} from 'node:fs/promises';
import {connect} from './rpc.mjs';

export const host={
  name:'Codex',id:'codex',profile:'codex-desktop-v1',folder:'CodexA2A',cli:'./codex-a2a.mjs',
  manifest:'./.codex-plugin/plugin.json',server:'guanzhu_a2a',version:'0.4.0',
  params:['profile','model','provider','effort','tier','summary','personality'],
  listHelp:'从本机 Codex 读取可用模型、服务档位与推理强度。',
  async projects(){
    const dir=process.env.CODEX_HOME||join(homedir(),'.codex');
    const state=JSON.parse(await readFile(join(dir,'.codex-global-state.json'),'utf8'));
    return state['electron-saved-workspace-roots'].filter(p=>typeof p==='string'&&isAbsolute(p));
  },
  async plugins(config){
    const rpc=await connect({...config,websocket:undefined,executable:config.executable||process.env.CODEX_A2A_EXE||desktopExe()});
    try {
      const r=await rpc.call('plugin/list',{marketplaceKinds:['local'],cwds:[config.cwd],forceRefetch:false});
      return [...new Set(r.marketplaces.flatMap(m=>m.plugins.filter(p=>p.installed&&p.enabled).map(p=>p.id)))];
    } finally {rpc.close()}
  }
};

export function desktopExe() {
  const ps = join(process.env.SystemRoot || 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const lookup = [
    "$p = Get-Process -Name codex -ErrorAction SilentlyContinue | Where-Object { $_.Path -like '*\\OpenAI.Codex_*\\app\\resources\\codex.exe' } | Select-Object -First 1 -ExpandProperty Path",
    "if (!$p) { $a = Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1; if ($a) { $p = Join-Path $a.InstallLocation 'app\\resources\\codex.exe' } }",
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8; Write-Output $p',
  ].join('; ');
  return execFileSync(ps, ['-NoProfile', '-NonInteractive', '-Command', lookup],
    { encoding: 'utf8', timeout: 10000, windowsHide: true }).trim();
}
