/** Local Chromium rendering over the already-running gateway proxy. CDP is
 * private child-process pipes only, never a TCP debugging listener. The
 * control server can invoke only this fixed navigation/input surface. */
import {spawn,type ChildProcess} from 'node:child_process'
import {constants} from 'node:fs'
import {access,mkdtemp,realpath,rm,stat} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import type {Readable,Writable} from 'node:stream'

const MAX_PIPE=1536*1024,MAX_JPEG=512*1024,MAX_PENDING=16
export const browserAddress=(input:unknown)=>{
 if(typeof input!=='string'||input.length>2048)throw Error('Use an HTTPS address')
 const url=new URL(input)
 if(url.protocol!=='https:'||url.username||url.password||url.port&&url.port!=='443'||!url.hostname)throw Error('Use an HTTPS address')
 return url.href
}
export const browserSize=(width:unknown,height:unknown)=>{
 if(!Number.isInteger(width)||!Number.isInteger(height)||Number(width)<320||Number(width)>1280||Number(height)<240||Number(height)>900)throw Error('Invalid browser viewport')
 return {width:Number(width),height:Number(height)}
}
const specialKeys:Record<string,[string,number]>={Enter:['Enter',13],Backspace:['Backspace',8],Delete:['Delete',46],Tab:['Tab',9],Escape:['Escape',27],ArrowLeft:['ArrowLeft',37],ArrowUp:['ArrowUp',38],ArrowRight:['ArrowRight',39],ArrowDown:['ArrowDown',40],Home:['Home',36],End:['End',35],PageUp:['PageUp',33],PageDown:['PageDown',34]}
export type BrowserInput={kind:'click';x:number;y:number}|{kind:'scroll';x:number;y:number;deltaX:number;deltaY:number}|{kind:'text';text:string}|{kind:'key';key:string}
function exact(value:unknown,keys:string[]){return Boolean(value&&typeof value==='object'&&Object.getPrototypeOf(value)===Object.prototype&&Object.keys(value).length===keys.length&&keys.every(k=>Object.hasOwn(value,k)))}
export function browserInput(value:unknown,width:number,height:number):BrowserInput{
 const input=value as BrowserInput
 if(input?.kind==='click'||input?.kind==='scroll'){
  const keys=input.kind==='click'?['kind','x','y']:['kind','x','y','deltaX','deltaY']
  if(!exact(input,keys)||!Number.isInteger(input.x)||!Number.isInteger(input.y)||input.x<0||input.x>=width||input.y<0||input.y>=height)throw Error('Invalid browser input')
  if(input.kind==='scroll'&&(!Number.isInteger(input.deltaX)||!Number.isInteger(input.deltaY)||Math.abs(input.deltaX)>1200||Math.abs(input.deltaY)>1200))throw Error('Invalid scroll')
 }else if(input?.kind==='text'){
  if(!exact(input,['kind','text'])||typeof input.text!=='string'||!input.text.length||input.text.length>128||/[\u0000-\u001f\u007f]/.test(input.text))throw Error('Invalid text input')
 }else if(input?.kind==='key'){
  if(!exact(input,['kind','key'])||!Object.hasOwn(specialKeys,input.key))throw Error('Invalid browser key')
 }else throw Error('Unsupported browser input')
 return input
}
async function chromePath(path?:string){
 let found=path
 if(!found){const candidates=process.platform==='darwin'?['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','/Applications/Chromium.app/Contents/MacOS/Chromium']:['/usr/bin/google-chrome','/usr/bin/chromium','/usr/bin/chromium-browser'];for(const candidate of candidates)try{await access(candidate,constants.X_OK);found=candidate;break}catch{}}
 if(!found)throw Error('Installed Chrome/Chromium required')
 const executable=await realpath(resolve(found))
 if(!(await stat(executable)).isFile())throw Error('Installed Chrome/Chromium required')
 await access(executable,constants.X_OK);return executable
}
type Pending={resolve:(value:any)=>void;reject:(error:Error)=>void;timer:ReturnType<typeof setTimeout>}
class PipeCdp{
 #child:ChildProcess;#input:Writable;#output:Readable;#pending=new Map<number,Pending>();#seq=0;#buffer=Buffer.alloc(0);#closed=false;#event?:(event:any)=>void
 constructor(child:ChildProcess){
  this.#child=child;this.#input=child.stdio[3] as Writable;this.#output=child.stdio[4] as Readable
  this.#output.on('data',chunk=>{try{this.#receive(Buffer.from(chunk))}catch{this.close()}})
  this.#input.on('error',()=>this.close());this.#output.on('error',()=>this.close())
  child.on('error',()=>this.close());child.once('exit',()=>this.close())
 }
 onEvent(handler:(event:any)=>void){this.#event=handler}
 #receive(chunk:Buffer){
  if(this.#closed)return
  if(this.#buffer.length+chunk.length>MAX_PIPE)throw Error('Browser response exceeded bound')
  this.#buffer=Buffer.concat([this.#buffer,chunk])
  while(true){
   const end=this.#buffer.indexOf(0);if(end<0)return
   const raw=this.#buffer.subarray(0,end);this.#buffer=this.#buffer.subarray(end+1)
   const message=JSON.parse(raw.toString('utf8'))
   if(Number.isInteger(message.id)){
    const p=this.#pending.get(message.id);if(!p)continue
    this.#pending.delete(message.id);clearTimeout(p.timer)
    if(message.error)p.reject(Error('Browser operation failed'));else p.resolve(message.result??{})
   }else if(typeof message.method==='string')this.#event?.(message)
  }
 }
 call(method:string,params:Record<string,unknown>={},sessionId?:string,timeout=10000):Promise<any>{
  if(this.#closed||this.#pending.size>=MAX_PENDING)return Promise.reject(Error('Browser unavailable'))
  const id=++this.#seq
  return new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>{this.#pending.delete(id);reject(Error('Browser operation timed out'))},timeout)
   this.#pending.set(id,{resolve,reject,timer})
   try{this.#input.write(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})})+'\0')}catch{this.#pending.delete(id);clearTimeout(timer);reject(Error('Browser pipe unavailable'))}
  })
 }
 close(){
  if(this.#closed)return;this.#closed=true
  for(const p of this.#pending.values()){clearTimeout(p.timer);p.reject(Error('Browser closed'))}
  this.#pending.clear();this.#buffer=Buffer.alloc(0)
  this.#input.destroy();this.#output.destroy();if(this.#child.exitCode===null&&this.#child.signalCode===null)this.#child.kill('SIGTERM')
 }
}
export async function openLocalBrowserRenderer({proxyPort,url,width,height,chrome}:{proxyPort:number;url:string;width:number;height:number;chrome?:string}){
 if(!Number.isInteger(proxyPort)||proxyPort<1||proxyPort>65535)throw Error('Local authenticated proxy required')
 const size=browserSize(width,height),address=browserAddress(url),binary=await chromePath(chrome)
 const profile=await realpath(await mkdtemp(join(tmpdir(),'lfc-local-browser-')))
 const child=spawn(binary,[
  '--headless=new','--remote-debugging-pipe','--user-data-dir='+profile,
  '--proxy-server=http://127.0.0.1:'+proxyPort,'--proxy-bypass-list=<-loopback>',
  '--disable-quic','--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  '--no-first-run','--disable-background-networking','--disable-sync','--disable-default-apps','--disable-extensions','--disable-component-update',
  'about:blank'
 ],{stdio:['ignore','ignore','ignore','pipe','pipe']})
 const cdp=new PipeCdp(child)
 let ended=false,sessionId='',targetId='',currentUrl='',closed=false,cleanupTask:Promise<void>|undefined
 const exited=new Promise<void>(resolve=>{child.once('exit',()=>{ended=true;resolve()});child.once('error',()=>{ended=true;resolve()})})
 const cleanup=()=>{if(cleanupTask)return cleanupTask;closed=true;cleanupTask=(async()=>{cdp.close();if(!ended){const timer=setTimeout(()=>child.kill('SIGKILL'),3000);try{await exited}finally{clearTimeout(timer)}}await rm(profile,{recursive:true,force:true})})();return cleanupTask}
 void exited.then(cleanup).catch(()=>{})
 const call=(method:string,params:Record<string,unknown>={})=>cdp.call(method,params,sessionId)
 try{
  await cdp.call('Browser.getVersion')
  // Deny downloads and avoid extra targets; no Node or custom preload.
  await cdp.call('Browser.setDownloadBehavior',{behavior:'deny'})
  // Empty grants reject permission prompts for every origin in the isolated
  // browser context (camera, microphone, geolocation, notifications, clipboard).
  await cdp.call('Browser.grantPermissions',{permissions:[]})
  const targets=await cdp.call('Target.getTargets'),page=targets.targetInfos.find((x:any)=>x.type==='page')
  if(!page?.targetId)throw Error('Local browser target unavailable')
  targetId=page.targetId
  const attached=await cdp.call('Target.attachToTarget',{targetId,flatten:true});sessionId=attached.sessionId
  cdp.onEvent(event=>{
   if(event.method==='Target.targetCreated'&&event.params?.targetInfo?.type==='page'&&event.params.targetInfo.targetId!==targetId)void cdp.call('Target.closeTarget',{targetId:event.params.targetInfo.targetId}).then(result=>{if(result.success!==true)cdp.close()}).catch(()=>cdp.close())
   if(event.sessionId!==sessionId)return
   if(event.method==='Page.frameNavigated'&&!event.params?.frame?.parentId){
    const value=event.params?.frame?.url
    if(typeof value==='string'&&value.startsWith('https://')){try{currentUrl=browserAddress(value)}catch{currentUrl='';void call('Page.stopLoading').catch(()=>{})}}
    else if(value!=='about:blank'){currentUrl='';void call('Page.stopLoading').catch(()=>{});void call('Page.navigate',{url:'about:blank'}).catch(()=>{})}
   }
   if(event.method==='Page.javascriptDialogOpening')void call('Page.handleJavaScriptDialog',{accept:false}).catch(()=>{})
  })
  await cdp.call('Target.setDiscoverTargets',{discover:true})
  await call('Page.enable')
  await call('Page.setInterceptFileChooserDialog',{enabled:true})
  await call('Network.setBlockedURLs',{urls:['http://*','file://*','ftp://*','ws://*','chrome://*','chrome-extension://*','devtools://*']})
  await call('Emulation.setDeviceMetricsOverride',{...size,deviceScaleFactor:1,mobile:false})
  const navigate=async(value:unknown)=>{
   const url=browserAddress(value),result=await cdp.call('Page.navigate',{url},sessionId,25000)
   if(result.errorText)throw Error('Page unavailable through gateway')
   currentUrl=url
  }
  await navigate(address)
  return Object.freeze({width,height,get active(){return !closed&&!ended},get url(){return currentUrl},
   async navigate(value:unknown){await navigate(value)},
   async back(){const {entries,currentIndex}=await call('Page.getNavigationHistory');const entry=entries[currentIndex-1];if(entry){browserAddress(entry.url);await call('Page.navigateToHistoryEntry',{entryId:entry.id})}},
   async forward(){const {entries,currentIndex}=await call('Page.getNavigationHistory');const entry=entries[currentIndex+1];if(entry){browserAddress(entry.url);await call('Page.navigateToHistoryEntry',{entryId:entry.id})}},
   async reload(){browserAddress(currentUrl);await call('Page.reload')},
   async frame(){for(const quality of [62,42,25]){
    const result=await call('Page.captureScreenshot',{format:'jpeg',quality,fromSurface:true,captureBeyondViewport:false})
    if(typeof result.data!=='string')throw Error('Invalid browser frame')
    if(result.data.length>Math.ceil(MAX_JPEG/3)*4)continue
    const bytes=Buffer.from(result.data,'base64')
    if(bytes.length>MAX_JPEG)continue
    if(bytes.length<4||bytes[0]!==0xff||bytes[1]!==0xd8||bytes.at(-2)!==0xff||bytes.at(-1)!==0xd9)throw Error('Invalid browser frame')
    return bytes
   }throw Error('Browser frame exceeded bound')},
   async input(value:unknown){const input=browserInput(value,width,height)
    if(input.kind==='click'){await call('Input.dispatchMouseEvent',{type:'mousePressed',x:input.x,y:input.y,button:'left',clickCount:1});await call('Input.dispatchMouseEvent',{type:'mouseReleased',x:input.x,y:input.y,button:'left',clickCount:1})}
    else if(input.kind==='scroll')await call('Input.dispatchMouseEvent',{type:'mouseWheel',x:input.x,y:input.y,deltaX:input.deltaX,deltaY:input.deltaY})
    else if(input.kind==='text')await call('Input.insertText',{text:input.text})
    else {const [code,n]=specialKeys[input.key];await call('Input.dispatchKeyEvent',{type:'keyDown',key:input.key,code,windowsVirtualKeyCode:n});await call('Input.dispatchKeyEvent',{type:'keyUp',key:input.key,code,windowsVirtualKeyCode:n})}
   },close:cleanup})
 }catch(error){await cleanup();throw error}
}
export type LocalBrowserRenderer=Awaited<ReturnType<typeof openLocalBrowserRenderer>>
