"""Create reproducible self-contained Windows installer ZIPs (npm is required at install time)."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
TEMPLATES = ROOT / 'scripts/a2a_distribution'
COMMON = 'bridge.mjs control.mjs host.mjs integration.mjs local.mjs mcp.mjs panel.css panel.html panel.js panel.mjs policy.mjs updates.mjs executor.mjs'.split()
EXTRA = {
    'codex': '.codex-plugin/plugin.json .mcp.json desktop.mjs desktop.ps1 rpc.mjs codex-a2a.mjs skills/guanzhu-a2a/SKILL.md'.split(),
    'antigravity': 'antigravity-a2a.mjs plugin.json mcp_config.json desktop-mcp.mjs sync.mjs assets/logo.svg skills/guanzhu-antigravity/SKILL.md'.split()
}
MARKET = 'guanzhu-local'


def digest(data):
    return hashlib.sha256(data).hexdigest()


def encode(obj):
    return (json.dumps(obj, ensure_ascii=False, indent=2) + '\n').encode()


def checked_replace(text, old, new):
    if text.count(old) != 1:
        raise ValueError('Recheck portable build rule for '+old[:36])
    return text.replace(old, new)


def portable(file, source):
    return source.read_text(encoding='utf-8-sig').encode()


def cmd(mode):
    data = [
        '@echo off', 'setlocal', 'chcp 65001 >nul', 'pushd "%~dp0" || exit /b 1',
        'where.exe node.exe >nul 2>nul || (echo 请先安装 Node.js 24 并将它加入 PATH。 & pause & exit /b 1)',
        'node.exe "%~dp0setup.mjs" '+mode, 'set "code=%ERRORLEVEL%"', 'popd',
        'if not "%code%"=="0" (pause & exit /b %code%)',
    ]
    if mode != 'settings':
        data.append('pause')
    return ('\r\n'.join(data)+'\r\n').encode()


def make(target, source):
    prefix = target+'-a2a/'
    codex = target == 'codex'
    files = {prefix+f:portable(f,source/f) for f in COMMON+EXTRA[target]}
    manifest = json.loads(files[prefix+('.codex-plugin/' if codex else '')+'plugin.json'])
    ver = manifest['version']
    if not re.fullmatch(r'\d+\.\d+\.\d+',ver):
        raise ValueError('Invalid plugin version')
    files['release.json'] = encode(dict(target=target,version=ver,format=1))
    files['setup.mjs'] = (TEMPLATES/'setup.mjs').read_text(encoding='utf-8').encode()
    if codex:
        market = json.loads((ROOT/'.agents/plugins/marketplace.json').read_text(encoding='utf-8'))
        items = [x for x in market['plugins'] if x['name']==manifest['name']]
        if len(items)!=1 or items[0]['source']['path']!='./codex-a2a':
            raise ValueError('Review marketplace descriptor')
        files['.agents/plugins/marketplace.json'] = encode(dict(name=MARKET,interface={'displayName':'管竹插件 · 本机'},plugins=items))
    else:
        script = (ROOT/'scripts/install_antigravity_a2a.mjs').read_text(encoding='utf-8')
        script = checked_replace(script,"import {buildPlugin} from './build_antigravity_a2a.mjs';\n",'')
        script = checked_replace(script,"      temp=await mkdtemp(join(tmpdir(),'guanzhu-build-'));\n      source=join(temp,id);\n      await buildPlugin(source);","      source=fileURLToPath(new URL('../antigravity-a2a',import.meta.url));")
        files['scripts/install_antigravity_a2a.mjs']=script.encode()
    lock=json.loads((TEMPLATES/'package-lock.json').read_text(encoding='utf-8-sig'))
    if set(lock['packages'])!={'','node_modules/@guanzhu.me/dsh-a2a','node_modules/zod'}:
        raise ValueError('Review npm runtime dependency set')
    files['runtime/package-lock.json']=encode(lock)
    files['runtime/package.json']=encode({'private':True,**lock['packages']['']})
    for mode in ('install','settings','check'):
        files[mode.title()+'.cmd']=cmd(mode)
    title = 'Codex' if codex else 'Antigravity'
    info = (TEMPLATES/'guide.txt').read_text(encoding='utf-8')
    extra = (TEMPLATES/(target+'.txt')).read_text(encoding='utf-8')
    info = info.replace('@TITLE@',title).replace('@VERSION@',ver).replace('@NOTES@',extra.strip())
    files['README.txt'] = info.replace('\n','\r\n').encode('utf-8-sig')
    files['checksums.json'] = encode({'files':{k:digest(v) for k,v in sorted(files.items())}})
    for name,data in files.items():
        if re.search(rb'(?i)([c-z]:[\\/]users[\\/]|-----BEGIN .*PRIVATE KEY|npm_[a-z0-9]{36,})',data):
            raise ValueError('Machine-specific content in '+name)
    return 'Guanzhu-A2A-'+title+'-'+ver+'-Windows',files


def archive(path, files):
    with zipfile.ZipFile(path,'w') as z:
        for name,data in sorted(files.items()):
            entry=zipfile.ZipInfo(name)
            entry.create_system=0
            entry.external_attr=32
            z.writestr(entry,data,compress_type=zipfile.ZIP_DEFLATED,compresslevel=9)
    with zipfile.ZipFile(path) as z:
        if z.testzip() or set(z.namelist())!=set(files):
            raise ValueError('Bad archive '+str(path))


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('--node',default='node')
    parser.add_argument('--out',type=Path,default=ROOT/'work/releases/a2a')
    args=parser.parse_args()
    out=args.out.resolve()
    out.mkdir(parents=True,exist_ok=True)
    sums=[]
    with tempfile.TemporaryDirectory() as tmp:
        stage=Path(tmp)/'antigravity-a2a'
        stage.mkdir()
        subprocess.run([args.node,'--input-type=module','-e',
                        "import {buildPlugin} from './scripts/build_antigravity_a2a.mjs';await buildPlugin(process.argv[1])",
                        str(stage)],cwd=ROOT,check=True)
        for target,source in [('codex',ROOT/'codex-a2a'),('antigravity',stage)]:
            slug,files=make(target,source)
            path=out/(slug+'.zip')
            archive(path,{slug+'/'+k:v for k,v in files.items()})
            sums.append(digest(path.read_bytes())+'  '+path.name)
            print(path,len(files),'files',path.stat().st_size,'bytes')
    (out/'SHA256SUMS.txt').write_text('\n'.join(sums)+'\n',encoding='ascii',newline='\n')


if __name__=='__main__':
    main()
