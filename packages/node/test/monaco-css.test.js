import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,writeFile,readFile,rm,realpath} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {monacoCss} from '../scripts/monaco-css.js'
test('direct Monaco CSS plugin rewrites local fonts and preserves style injection without an optimizer',async t=>{
 const dir=await realpath(await mkdtemp(join(tmpdir(),'monaco-css-test-'))),editor=join(dir,'editor'),fonts=join(dir,'fonts')
 await mkdir(editor);t.after(()=>rm(dir,{recursive:true,force:true}))
 const path=join(editor,'sample.css'),font=join(editor,'fixture.ttf'),css='@font-face { font-family: Fixture; src: url(./fixture.ttf); }\n.editor { color: red; }'
 await writeFile(path,css);await writeFile(font,Buffer.of(1,2,3))
 const plugin=monacoCss({editorRoot:editor,fontDir:fonts}),result=await plugin.transform(css,path)
 assert.equal(result.moduleSideEffects,true);assert.match(result.code,/\.\/fonts\/fixture.ttf/);assert.match(result.code,/color: red/);assert.deepEqual(await readFile(join(fonts,'fixture.ttf')),Buffer.of(1,2,3))
 const previous=Object.getOwnPropertyDescriptor(globalThis,'document');let style
 Object.defineProperty(globalThis,'document',{configurable:true,value:{head:{append:x=>{style=x}},createElement:()=>({})}})
 try{const b=await import('data:text/javascript;base64,'+Buffer.from(result.code).toString('base64'));assert.equal(style.textContent,b.default)}
 finally{if(previous)Object.defineProperty(globalThis,'document',previous);else delete globalThis.document}
 const outside=join(dir,'outside.css');await writeFile(outside,'body{}');await assert.rejects(plugin.transform('body{}',outside),/non-Monaco/)
})
