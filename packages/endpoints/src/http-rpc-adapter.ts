import {createServer,type IncomingMessage,type ServerResponse} from 'node:http'
import {isIP} from 'node:net'
import {STATUS_CODES} from 'node:http'

type Handler=(ctx:any,next:()=>Promise<void>)=>unknown
/** Static RPC routes only. No path-pattern regexp, redirect, generated host URL,
 * forwarded host trust, middleware framework or external routing dependency. */
export class RpcRouter{
 #routes=new Map<string,Map<string,Handler>>()
 #add(method:string,path:string,handler:Handler){
  if(!/^\/[A-Za-z0-9/]*$/.test(path)||typeof handler!=='function')throw Error('Invalid static RPC route')
  const handlers=this.#routes.get(path)??new Map()
  if(handlers.has(method))throw Error('Duplicate RPC route')
  handlers.set(method,handler);this.#routes.set(path,handlers)
 }
 get(path:string,handler:Handler){this.#add('GET',path,handler)}
 post(path:string,handler:Handler){this.#add('POST',path,handler)}
 all(path:string,handler:Handler){this.#add('*',path,handler)}
 routes():Handler{return async(ctx,next)=>{const routes=this.#routes.get(ctx.path),handler=routes?.get(ctx.method)??routes?.get('*');if(handler)await handler(ctx,next);else if(routes){ctx.status=405;ctx.body={error:'Method not allowed'}}else {ctx.status=404;ctx.body={error:'RPC route not found'}}}}
}
function validHost(value:unknown){
 if(typeof value!=='string'||value.length>255||/[^A-Za-z0-9.:[\]-]/.test(value))return false
 let host:string,port:string|undefined
 if(value.startsWith('[')){
  const match=/^\[([^\]]+)\](?::([0-9]{1,5}))?$/.exec(value);if(!match||isIP(match[1])!==6)return false;host=match[1];port=match[2]
 }else{
  const match=/^([^:]+)(?::([0-9]{1,5}))?$/.exec(value);if(!match)return false;host=match[1];port=match[2]
  if(isIP(host)!==4){const labels=host.endsWith('.')?host.slice(0,-1).split('.'):host.split('.');if(labels.some(s=>! /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(s)))return false}
 }
 return !port||Number(port)>0&&Number(port)<=65535
}
function requestTarget(req:IncomingMessage){
 const raw=req.url??''
 if(raw.length>4096||!raw.startsWith('/')||raw.startsWith('//')||raw.includes('\\')||/[\x00-\x20\x7f#]/.test(raw))throw Error('Invalid RPC request target')
 const offset=raw.indexOf('?')
 // Routes are literal registered ASCII paths. Never decode a path into another route.
 return {path:offset<0?raw:raw.slice(0,offset),querystring:offset<0?'':raw.slice(offset+1)}
}
function send(res:ServerResponse,status:number,body:string|Uint8Array|undefined,type='text/plain; charset=utf-8'){
 if(res.headersSent||res.destroyed)return
 res.statusCode=status;if(body!==undefined){res.setHeader('Content-Type',type);res.setHeader('Content-Length',Buffer.byteLength(body));res.end(body)}else res.end()
}
export function createRpcHttpServer(middleware:readonly Handler[],options:{cors?:boolean;loopbackOnly?:boolean}={}){
 const server=createServer({maxHeaderSize:8192,requestTimeout:15000,headersTimeout:10000,keepAliveTimeout:2000},async(req,res)=>{
  // Reject ambiguous authorities even though no URL is derived from these headers.
  const values=req.headersDistinct.host
  if(!values||values.length!==1||!validHost(values[0])){send(res,400,'Invalid request host');return}
  if(options.loopbackOnly&&values[0]!==`127.0.0.1:${req.socket.localPort}`){send(res,403,'Local RPC only');return}
  let target;try{target=requestTarget(req)}catch{send(res,400,'Invalid request target');return}
  if(options.cors!==false)res.setHeader('Access-Control-Allow-Origin','*')
  if(options.cors!==false&&req.method==='OPTIONS'&&req.headers['access-control-request-method']){
   const method=req.headers['access-control-request-method'];if(typeof method!=='string'||!['GET','POST'].includes(method)){send(res,405,'Method not allowed');return}
   res.setHeader('Access-Control-Allow-Methods','GET, POST, OPTIONS');res.setHeader('Access-Control-Allow-Headers','Content-Type');send(res,204,undefined);return
  }
  let status=404,explicit=false,body:any,type:string|undefined
  const ctx={
   ...target,method:req.method??'',req,state:{},
   get(name:string){const value=req.headers[name.toLowerCase()];return typeof value==='string'?value:Array.isArray(value)?value.join(', '):''},
   set(name:string,value:string){res.setHeader(name,value)},
   get status(){return status},set status(v:number){if(!Number.isInteger(v)||v<100||v>599)throw Error('Invalid HTTP status');status=v;explicit=true},
   get message(){return STATUS_CODES[status]??''},
   get body(){return body},set body(v:any){body=v;if(!explicit)status=v==null?204:200},
   get type(){return type},set type(v:string|undefined){type=v}
  }
  let i=-1
  const run=async(index:number):Promise<void>=>{if(index<=i)throw Error('RPC middleware called next twice');i=index;if(index<middleware.length)await middleware[index](ctx,()=>run(index+1))}
  try{
   await run(0)
   if(body===undefined){send(res,status,STATUS_CODES[status]??'RPC error');return}
   if(req.method==='HEAD'||status===204||status===304){send(res,status,undefined);return}
   if(body instanceof Uint8Array)send(res,status,body,type??'application/octet-stream')
   else if(typeof body==='string')send(res,status,body,type??'text/html; charset=utf-8')
   else send(res,status,JSON.stringify(body),type??'application/json; charset=utf-8')
  }catch(error){const status=Number.isInteger((error as any)?.status)&&(error as any).status>=400&&(error as any).status<=499?(error as any).status:500;send(res,status,status===500?'RPC operation failed':STATUS_CODES[status])}
 })
 return server
}
export function createRpcServer(port:number,middleware:readonly Handler[]){return createRpcHttpServer(middleware).listen(port)}
