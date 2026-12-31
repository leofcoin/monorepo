import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import * as actual from '../exports/utils.js'
import * as oracle from 'ethers/utils'

test('numeric utils avoid unrelated transport dependencies and include MIT attribution', async () => {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(manifest.dependencies.ethers, undefined)
  assert(manifest.files.includes('./LICENSE-ethers'))
  assert.match(await readFile(new URL('../LICENSE-ethers', import.meta.url), 'utf8'), /Copyright \(c\) 2016-2025 Richard Moore/)
})
const result=(fn,args)=>{try{return {value:fn(...args)}}catch(e){return {code:e.code,shortMessage:e.shortMessage,argument:e.argument,fault:e.fault,operation:e.operation}}}
const compare=(name,args)=>assert.deepEqual(result(actual[name],args),result(oracle[name],args),`${name} ${args.map(x=>typeof x==='bigint'?x+'n':String(x)).join(',')}`)
test('ethers6.18 differential numeric conversion and error boundaries',()=>{
 const limit=1n<<511n
 const values=[0,1,-1,0n,1n,-1n,Number.MAX_SAFE_INTEGER,-Number.MAX_SAFE_INTEGER,Number.MAX_SAFE_INTEGER+1,1.5,NaN,Infinity,-Infinity,'','0','-0','0001','+1','-+1','--1','-','- ','  ','0xFF','-0xFF','0b11',' 12 ','1.2','1e3','1_000',null,undefined,true,{},[],new Uint8Array(),new Uint8Array([0,255,1]),limit-1n,-limit,limit,-limit-1n]
 for(const value of values){compare('getBigInt',[value]);compare('toBigInt',[value]);compare('getBigInt',[value,'amount'])}
 const units=[undefined,null,0,1,3,6,9,18,80,81,-1,-2,0n,18n,80n,81n,1.5,Infinity,-Number.MAX_SAFE_INTEGER,-Number.MAX_SAFE_INTEGER-1,Number.MAX_SAFE_INTEGER+1,BigInt(Number.MAX_SAFE_INTEGER)+1n,'wei','kwei','mwei','gwei','szabo','finney','ether','18','ETHER','',true,{},[]]
 const strings=['0','-0','1','-1','1.','-1.','0.0','-0.0','.1','-.1','0001.0200','1.000000000000000001','1.0000000000000000001','+1','1e3','1,2','1_2',' 1 ','1\n','1\r','1\r\n','1\u2028','1\u2029','1..2','.', '-.','-','','-0x1',limit.toString(),(-limit).toString(),(limit-1n).toString(),(-limit-1n).toString(),1,1n,null,undefined,true,{},[]]
 for(const unit of units){for(const value of values)compare('formatUnits',[value,unit]);for(const value of strings)compare('parseUnits',[value,unit])}
 // Deterministic broad differential corpus: exact signed 256-bit amounts,
 // all decimal precisions plus trailing-zero and excess-precision inputs.
 let state=0x123456789abcdefn;const mask=(1n<<256n)-1n
 for(let i=0;i<600;i++){state=(state*6364136223846793005n+1442695040888963407n)&mask;const value=i%2?-state:state,decimals=i%81;compare('formatUnits',[value,decimals]);const rendered=oracle.formatUnits(value,decimals);compare('parseUnits',[rendered,decimals]);assert.equal(actual.parseUnits(actual.formatUnits(value,decimals),decimals),value);compare('parseUnits',[rendered+(decimals?'0':'.0'),decimals]);compare('parseUnits',[rendered+(decimals?'1':'.1'),decimals])}
})

test('decimal parser rejects adversarial long malformed input without regex backtracking',()=>{
 const start=performance.now();assert.throws(()=>actual.parseUnits('0'.repeat(200000)+'x'),e=>e.code==='INVALID_ARGUMENT'&&e.shortMessage==='invalid FixedNumber string value');assert(performance.now()-start<1000)
})
