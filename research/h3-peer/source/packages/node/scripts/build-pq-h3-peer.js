import {mkdir,mkdtemp,cp,rm,rename,writeFile,readFile,access,readdir} from 'node:fs/promises'
import {dirname,join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {rollup} from 'rollup'
import nodeResolve from '@rollup/plugin-node-resolve'
import commonjs from '@rollup/plugin-commonjs'
import json from '@rollup/plugin-json'
import polyfill from 'rollup-plugin-polyfill-node'
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..'),dist=join(root,'dist'),src=join(root,'src/pq-h3-peer'),out=join(dist,'pq-h3-peer'),marker='.generated-h3-peer-v1'
await mkdir(dist,{recursive:true})
const stage=await mkdtemp(join(dist,'.h3-peer-'));let previous
try{
 const graph={name:'isolated-h3-peer',generateBundle(_opts,bundle){
  for(const entry of Object.values(bundle))if(entry.type==='chunk')for(const id of Object.keys(entry.modules)){
   if(/@leofcoin\/(?:multi-wallet(?:-legacy)?|generate-account|identity-utils)|@netpeer\/swarm\/exports\/client\.js|\/src\/shell\.ts/.test(id))throw Error('Classical wallet/native client in H3 browser peer: '+id)
  }
 }}
 const bundle=await rollup({input:join(src,'browser-entry.js'),external:['@netpeer/swarm/browser','@netpeer/swarm/browser/pq-session'],plugins:[nodeResolve({browser:true,mainFields:['browser','module','main']}),json(),commonjs(),polyfill(),graph],onwarn(w,handler){if(w.code==='UNRESOLVED_IMPORT')throw Error(w.message);handler(w)}})
 try{await bundle.write({dir:stage,format:'es',entryFileNames:'peer.js',inlineDynamicImports:true,paths:{'@netpeer/swarm/browser':'./swarm/client.js','@netpeer/swarm/browser/pq-session':'./swarm/pq-session-provider.js'}})}finally{await bundle.close()}
 for(const name of ['index.html','peer.css'])await cp(join(src,name),join(stage,name))
 const swarmRoot=dirname(fileURLToPath(import.meta.resolve('@netpeer/swarm/browser')))
 await mkdir(join(stage,'swarm'))
 for(const name of await readdir(swarmRoot))if(name.endsWith('.js'))await cp(join(swarmRoot,name),join(stage,'swarm',name))
 await access(join(stage,'swarm/client.js'));await access(join(stage,'swarm/pq-session-provider.js'))
 const workerRoot=resolve(root,'../workers/exports/browser')
 await mkdir(join(stage,'workers'))
 for(const name of await readdir(workerRoot))if(name.endsWith('.js'))await cp(join(workerRoot,name),join(stage,'workers',name))
 await access(join(stage,'workers/machine-worker.js'))
 await writeFile(join(stage,marker),'v1\n')
 let exists=false;try{await access(out);exists=true}catch(e){if(e.code!=='ENOENT')throw e}
 if(exists){if(await readFile(join(out,marker),'utf8')!=='v1\n')throw Error('Refusing to overwrite unrelated H3 output');previous=stage+'-previous';await rename(out,previous)}
 try{await rename(stage,out)}catch(e){if(previous)await rename(previous,out);throw e}
 if(previous)await rm(previous,{recursive:true,force:true})
 console.log('Isolated H3 P2P browsernode built with dedicated Machine worker.')
}finally{await rm(stage,{recursive:true,force:true})}
