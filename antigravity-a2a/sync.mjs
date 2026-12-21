import {join} from 'node:path';
import {homedir} from 'node:os';
import {randomUUID,createHash} from 'node:crypto';
import {readFile,writeFile,rename,unlink,stat,mkdir,link,readdir,realpath} from 'node:fs/promises';
import {desktopClient} from './desktop-mcp.mjs';
import {home} from './local.mjs';

const valid=id=>/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id);
const sha=async path=>createHash('sha256').update(await readFile(path)).digest('hex');
const exists=async path=>stat(path).then(()=>true,e=>{if(e.code!=='ENOENT')throw e;return false});
const folder=join(home,'desktop-sync');
const stores=join(homedir(),'.gemini');
export async function recent(directory=folder){
  const names=await readdir(directory).catch(()=>[]);
  const records=await Promise.all(names.filter(x=>x.endsWith('.json')&&valid(x.slice(0,-5))).map(async name=>{
    const {id,state,at}=JSON.parse(await readFile(join(directory,name),'utf8'));
    return {id,state,at};
  }));
  return records.sort((a,b)=>b.at-a.at);
}
// Only committed CLI turns belonging to this device are eligible. Never merge
// or overwrite an unrelated desktop session or an open SQLite journal.
export async function mirror(id,base=stores,directory=folder,connect=desktopClient){
  if(!valid(id))return {state:'unsupported'};
  const source=join(base,'antigravity-cli','conversations',id+'.db');
  const target=join(base,'antigravity','conversations',id+'.db');
  const marker=join(directory,id+'.json'),tmp=target+'.'+randomUUID();
  await mkdir(directory,{recursive:true});
  const old=await readFile(marker,'utf8').then(JSON.parse,e=>{if(e.code!=='ENOENT')throw e;return {}});
  async function record(state,digest=old.digest){
    const staged=marker+'.'+randomUUID();
    await writeFile(staged,JSON.stringify({id,state,at:Date.now(),digest}),{flag:'wx',mode:0o600});
    await rename(staged,marker);
    return {id,state};
  }
  async function changed(){
    for(const ext of ['-wal','-shm','-journal'])if(await exists(target+ext))return true;
    return await exists(target)&&(!old.digest||await sha(target)!==old.digest);
  }
  try{
    if(!await exists(source))return await record('missing');
    if(await changed()||await realpath(source)===await realpath(target).catch(()=>''))return await record('conflict');
    const {DatabaseSync,backup}=await import('node:sqlite');
    const db=new DatabaseSync(source,{readOnly:true});
    try{
      const tables=db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r=>r.name);
      if(!['steps','trajectory_meta','trajectory_metadata_blob'].every(name=>tables.includes(name)))return await record('unsupported');
      await backup(db,tmp);
    }finally{db.close()}
    const digest=await sha(tmp);
    if(await changed())return await record('conflict');
    if(await exists(target)){
      if(!old.digest)return await record('conflict');
      if(digest!==old.digest)await rename(tmp,target);
    }else await link(tmp,target);
    try{
      const call=await connect();
      await call('LoadTrajectory',8000,{cascadeId:id});
      return await record('loaded',digest);
    }catch{return await record('copied',digest)}
  }catch{return await record('error')}
  finally{await unlink(tmp).catch(()=>{})}
}
