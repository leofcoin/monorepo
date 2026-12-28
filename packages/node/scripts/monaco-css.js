import postcss from 'postcss'
import postcssUrl from 'postcss-url'
import { copyFileSync,mkdirSync,realpathSync } from 'node:fs'
import { basename,join,relative,isAbsolute,sep } from 'node:path'

/** Monaco's CSS is static build input. No CSS optimizer/HTML parser stack:
 * preserve otherwise unmodified CSS and the existing runtime style injection. */
export function monacoCss({fontDir=join(process.cwd(),'www','fonts'),editorRoot=join(process.cwd(),'..','..','node_modules','monaco-editor')}={}){
 const trustedRoot=realpathSync(editorRoot)
 return {name:'monaco-css-direct',async transform(code,id){
  if(!id.endsWith('.css'))return null
  const cssPath=realpathSync(id),nested=relative(trustedRoot,cssPath)
  if(!nested||nested==='..'||nested.startsWith('..'+sep)||isAbsolute(nested))throw Error('Unexpected non-Monaco CSS input')
  const result=await postcss([postcssUrl({url:asset=>{
   if(!/\.ttf$/.test(asset.url))return asset.url
   const source=realpathSync(asset.absolutePath),within=relative(trustedRoot,source)
   if(!within||within==='..'||within.startsWith('..'+sep)||isAbsolute(within))throw Error('Unexpected Monaco font path')
   const name=basename(source);mkdirSync(fontDir,{recursive:true});copyFileSync(source,join(fontDir,name));return './fonts/'+name
  }})]).process(code,{from:id,map:false})
  return {code:`const css = ${JSON.stringify(result.css)};\nif (typeof document !== 'undefined') { const style = document.createElement('style'); style.textContent = css; document.head.append(style); }\nexport default css;\n`,map:{mappings:''},moduleSideEffects:true}
 }}
}
