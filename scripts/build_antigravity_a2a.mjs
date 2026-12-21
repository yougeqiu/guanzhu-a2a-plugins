import {join} from 'node:path';
import {realpathSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {mkdir,cp} from 'node:fs/promises';
const root=fileURLToPath(new URL('../',import.meta.url));
export async function buildPlugin(out) {
  await mkdir(out,{recursive:true});
  for(const [src,files] of [
    ['codex-a2a',['integration.mjs','policy.mjs','bridge.mjs','control.mjs','local.mjs','updates.mjs','mcp.mjs','panel.mjs','panel.css','panel.js']],
    ['antigravity-a2a',['sync.mjs','desktop-mcp.mjs','plugin.json','mcp_config.json','skills','assets','host.mjs','antigravity-a2a.mjs','executor.mjs','panel.html']]
  ]){
    for(const name of files)await cp(join(root,src,name),join(out,name),{recursive:true});
  }
}
if(process.argv[1] && realpathSync(process.argv[1])===fileURLToPath(import.meta.url)){
  const out=join(root,'work','agy-plugin');
  await buildPlugin(out);
  console.log(out);
}
