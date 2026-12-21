"""Smoke-test release archives on Windows with isolated home directories."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import zipfile

BASE=Path(__file__).resolve().parents[1]/'work/releases/a2a'


def run(cmd, env, cwd, ok=True):
    completed=subprocess.run(cmd,cwd=cwd,env=env,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,encoding='utf8',errors='replace',timeout=210)
    if ok and completed.returncode:
        raise RuntimeError(completed.stdout[-900:])
    return completed


def check(folder, filename, checksum):
    path=BASE/filename
    assert path.parent.resolve()==BASE.resolve()
    assert hashlib.sha256(path.read_bytes()).hexdigest()==checksum
    with zipfile.ZipFile(path) as archive:
        assert not archive.testzip()
        archive.extractall(folder)
    dest=folder/path.stem
    package=json.loads((dest/'release.json').read_text(encoding='utf8'))
    target=package['target']
    env=dict(os.environ)
    for key in list(env):
        if key.startswith(('CODEX_', 'GUANZHU_', 'AGY_','GEMINI_')):
            del env[key]
    home=folder/'home'
    for name,root in {'HOME':home,'USERPROFILE':home,'LOCALAPPDATA':home/'local','APPDATA':home/'roaming','CODEX_HOME':home/'codex','npm_config_cache':folder/'cache'}.items():
        root.mkdir(parents=True,exist_ok=True)
        env[name]=str(root)
    env['A2A_PREFLIGHT']='1'
    cmd=['node','setup.mjs']
    run(cmd+['check'],env,dest)
    agy=target=='antigravity'
    if agy:
        # Do not run installation if this CLI still resolves the live profile.
        entries=json.loads(run(['agy.exe','plugin','list','--json'],env,dest).stdout)
        assert not entries,'Test CLI did not select an empty profile'
    host='Antigravity' if agy else 'Codex'
    settings=home/'local'/(host+'A2A')/'settings.json'
    marker=home/'local'/'GuanzhuA2A'/target/'current.json'
    for attempt in range(2):
        p=run(cmd+['install'],env,dest,ok=False)
        if agy:
            # No desktop daemon in the test profile. The CLI must still install
            # and the missing desktop receipt must not be reported as READY.
            assert p.returncode and '桌面端验收未通过' in p.stdout,p.stdout
        else:
            assert not p.returncode,p.stdout
        assert json.loads(marker.read_text(encoding='utf8'))['version']==package['version']
        cfg=json.loads(settings.read_text(encoding='utf8'))
        if attempt:
            assert cfg['deviceName']=='reinstall-fixture'
        else:
            assert cfg['sandbox']=='read-only' and Path(cfg['pluginSource']).is_relative_to(home)
            cfg['deviceName']='reinstall-fixture'
            settings.write_text(json.dumps(cfg),encoding='utf8')
    plugin=home/'.gemini/config/plugins/guanzhu-agy' if agy else home/'codex/plugins/cache/guanzhu-local/guanzhu-a2a'/package['version']
    payload=json.dumps({'jsonrpc':'2.0','id':1,'method':'tools/list'})+'\n'
    answer=subprocess.run(['node','mcp.mjs'],input=payload,env=env,cwd=plugin,encoding='utf8',capture_output=True,check=True,timeout=20)
    assert len(json.loads(answer.stdout)['result']['tools'])==6
    with (dest/(target+'-a2a')/'panel.html').open('ab') as f:
        f.write(b'changed')
    assert run(cmd+['check'],env,dest,ok=False).returncode
    print(host,package['version'],'installation, reinstall, MCP tools and tamper checks passed')


if __name__=='__main__':
    if os.name!='nt' or not shutil.which('node.exe'):
        raise SystemExit('Windows and Node.js 24 are required')
    lines=(BASE/'SHA256SUMS.txt').read_text(encoding='ascii').splitlines()
    assert len(lines)==2
    with tempfile.TemporaryDirectory(prefix='管竹 QA ') as root:
        for line in lines:
            digest,name=line.split('  ')
            check(Path(root),name,digest)
