import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {pathToFileURL} from 'node:url'
import {join} from 'node:path'
import {encodeValue,decodeValue,encodeWire} from '@leofcoin/binary'
import {createPqH3Genesis,encodePqH3Genesis,validatePqH3Genesis,H3_GATEWAY_ACCESS_POLICY} from '../exports/pq-h3-genesis.js'
import {publicChainId,publicGenesisBase64} from '../exports/pq-h3-public-profile.js'
import {verifyH3Transaction,verifiedH3TransactionBytes} from '../exports/pq-h3-transactions.js'
import * as G from '../exports/pq-h3-gateway-access.js'
import {PQ_H3_HEIGHT_LIMIT} from '../exports/pq-h3-profile.js'
import {encodePqH3AddressDigest} from '../exports/pq-h3-address.js'
const wallet=process.env.LEOFCOIN_H3_WALLET_CANDIDATE??process.env.LEOFCOIN_PQ_H3_WALLET_PACKAGE_DIR
const a='pq-peer1:'+'ab'.repeat(64),b='pq-peer1:'+'cd'.repeat(64),challenge=Buffer.alloc(64,27)
test('public genesis remains byte-for-byte unchanged and activates exactly at reviewed epoch height 5300',()=>{
 const raw=Buffer.from(publicGenesisBase64,'base64'),g=validatePqH3Genesis(raw,publicChainId)
 assert.deepEqual(Buffer.from(encodePqH3Genesis(g)),raw)
 assert.equal(g.gatewayPolicy,undefined);assert.equal(G.h3GatewayActivationHeight(g),5300n);assert.equal(5300%g.validatorPolicy.epochBlocks,0);assert.equal(G.h3GatewayEnabledAt(g,5299n),false);assert.equal(G.h3GatewayEnabledAt(g,5300n),true);assert.equal(G.h3GatewayEnabledAt(g,5301n),true);assert.deepEqual(G.advanceH3GatewayRegistry(g,G.initializeH3GatewayRegistry(g),5300n).registrations,[]);assert.throws(()=>G.advanceH3GatewayRegistry(g,G.initializeH3GatewayRegistry(g),5299n),/not active/)
})
test('exact public activation rejects a genuine signed gateway operation before height 5300 and accepts it at the boundary',{skip:!wallet},async t=>{
 const {PqH3Wallet}=await import(pathToFileURL(join(wallet,'exports/pq-h3-wallet.js')).href),w=PqH3Wallet.fromSeed(createHash('sha512').update('synthetic-only-public-gateway-boundary').digest(),0);t.after(()=>w.destroy());w.bindChainId(publicChainId)
 const g=validatePqH3Genesis(Buffer.from(publicGenesisBase64,'base64'),publicChainId),transaction=await G.signH3GatewayAccess(g,G.encodeH3UnsignedGatewayAccess({from:w.selectedAccount,kind:'register',client:null,expiresAt:5400n,nonce:1,timestamp:2}),w),state=G.initializeH3GatewayRegistry(g)
 assert.equal(verifyH3Transaction(g,G.verifiedH3GatewayAccessBytes(transaction)).id,transaction.id);assert.throws(()=>G.applyH3GatewayAccess(g,state,transaction,5299n),/not active/);const active=G.applyH3GatewayAccess(g,state,transaction,5300n);assert(G.isH3GatewayRegistered(g,active,w.selectedAccount,5300n));assert(!G.isH3GatewayRegistered(g,active,w.selectedAccount,5400n))
})
test('gateway wallet registry is signed, private, bounded, expiring, and revocable after activation',{skip:!wallet},async t=>{
 const {PqH3Wallet}=await import(pathToFileURL(join(wallet,'exports/pq-h3-wallet.js')).href)
 const ws=Array.from({length:6},(_,i)=>PqH3Wallet.fromSeed(createHash('sha512').update('synthetic-gateway-test-'+i).digest(),i));t.after(()=>ws.forEach(w=>w.destroy()))
 const ms=ws.slice(0,4).sort((a,b)=>a.selectedAccount<b.selectedAccount?-1:1)
 const input={creator:ms[0].selectedAccount,target:'1000',initial:'1000',allocations:ms.map(w=>({address:w.selectedAccount,amount:'250'})),committee:ms.map(w=>w.publicKey),dexFactory:false}
 const old=createPqH3Genesis(input),newer=createPqH3Genesis({...input,gatewayPolicy:H3_GATEWAY_ACCESS_POLICY}),g=validatePqH3Genesis(encodePqH3Genesis(newer),newer.chainId)
 assert.notEqual(old.chainId,g.chainId);assert.throws(()=>validatePqH3Genesis(encodePqH3Genesis(newer),old.chainId));assert.equal(G.h3GatewayEnabledAt(g,1n),false);assert.equal(G.h3GatewayEnabledAt(g,2n),true)
 ws.forEach(w=>w.bindChainId(g.chainId));const owner=ws[4],client=ws[5],other=ms[1]
 const sign=(w,kind,client,expiresAt,nonce)=>G.signH3GatewayAccess(g,G.encodeH3UnsignedGatewayAccess({from:w.selectedAccount,kind,client,expiresAt,nonce,timestamp:2}),w)
 const register=await sign(owner,'register',null,10n,1),grant=await sign(owner,'grant',client.selectedAccount,8n,2),revoke=await sign(owner,'revoke',client.selectedAccount,null,3)
 const wire=G.verifiedH3GatewayAccessBytes(register);assert.equal(verifyH3Transaction(g,wire).id,register.id);assert.deepEqual(verifiedH3TransactionBytes(register),wire)
 const pinnedOld=validatePqH3Genesis(encodePqH3Genesis(old),old.chainId);assert.throws(()=>verifyH3Transaction(pinnedOld,wire));assert.throws(()=>G.applyH3GatewayAccess(g,G.initializeH3GatewayRegistry(g),register,1n))
 const sig=decodeValue(wire);sig[3][0]^=1;assert.throws(()=>verifyH3Transaction(g,encodeValue(sig)),/signature/)
 let state=G.applyH3GatewayAccess(g,G.initializeH3GatewayRegistry(g),register,2n);assert(G.isH3GatewayRegistered(g,state,owner.selectedAccount,2n));assert(!G.isH3GatewayAllowed(g,state,owner.selectedAccount,client.selectedAccount,2n))
 const rogue=await sign(other,'grant',client.selectedAccount,8n,1);assert.throws(()=>G.applyH3GatewayAccess(g,state,rogue,3n),/registration/)
 state=G.applyH3GatewayAccess(g,state,grant,3n);assert(G.isH3GatewayAllowed(g,state,owner.selectedAccount,client.selectedAccount,3n));assert(!G.isH3GatewayAllowed(g,state,owner.selectedAccount,other.selectedAccount,3n));assert(!G.isH3GatewayAllowed(g,state,owner.selectedAccount,client.selectedAccount,8n));assert(!G.isH3GatewayRegistered(g,state,owner.selectedAccount,10n))
 assert(!JSON.stringify(state,(_,v)=>typeof v==='bigint'?String(v):v).includes('pq-peer1:'));assert.throws(()=>G.applyH3GatewayAccess(g,state,{...grant},4n),/Verified/)
 const renewed=await sign(owner,'register',null,6n,4);assert.throws(()=>G.applyH3GatewayAccess(g,state,renewed,4n),/shorten/)
 state=G.applyH3GatewayAccess(g,state,revoke,4n);assert(!G.isH3GatewayAllowed(g,state,owner.selectedAccount,client.selectedAccount,4n));assert.throws(()=>G.applyH3GatewayAccess(g,state,revoke,5n),/No active/)
 const proof=Buffer.concat([client.publicKey,client.authorizeGatewayPeer('client',owner.selectedAccount,a,b,challenge)])
 assert.equal(G.verifyH3GatewayPeerProof(g.chainId,'client',owner.selectedAccount,a,b,challenge,proof),client.selectedAccount)
 assert.throws(()=>G.verifyH3GatewayPeerProof(g.chainId,'client',owner.selectedAccount,b,a,challenge,proof));assert.throws(()=>G.verifyH3GatewayPeerProof(g.chainId,'client',owner.selectedAccount,a,b,Buffer.alloc(64,0),proof));assert.throws(()=>G.verifyH3GatewayPeerProof(pinnedOld.chainId,'client',owner.selectedAccount,a,b,challenge,proof));assert.throws(()=>G.verifyH3GatewayPeerProof(g.chainId,'owner',owner.selectedAccount,a,b,challenge,proof))
 const ownerProof=Buffer.concat([owner.publicKey,owner.authorizeGatewayPeer('owner',owner.selectedAccount,b,a,challenge)]);assert.equal(G.verifyH3GatewayPeerProof(g.chainId,'owner',owner.selectedAccount,b,a,challenge,ownerProof),owner.selectedAccount)
})

test('free registration and grants exceed 32; only certified lease and block budgets bound live records',{skip:!wallet},async t=>{
 const {PqH3Wallet}=await import(pathToFileURL(join(wallet,'exports/pq-h3-wallet.js')).href)
 const ws=Array.from({length:70},(_,i)=>PqH3Wallet.fromSeed(createHash('sha512').update('synthetic-gateway-capacity-'+i).digest(),i));t.after(()=>ws.forEach(w=>w.destroy()))
 const committee=ws.slice(0,4).sort((a,b)=>a.selectedAccount<b.selectedAccount?-1:1)
 const built=createPqH3Genesis({creator:committee[0].selectedAccount,target:'1000',initial:'1000',allocations:committee.map(w=>({address:w.selectedAccount,amount:'250'})),committee:committee.map(w=>w.publicKey),dexFactory:false,gatewayPolicy:H3_GATEWAY_ACCESS_POLICY}),g=validatePqH3Genesis(encodePqH3Genesis(built),built.chainId);ws.forEach(w=>w.bindChainId(g.chainId))
 const sign=(w,kind,client,expiresAt,nonce)=>G.signH3GatewayAccess(g,G.encodeH3UnsignedGatewayAccess({from:w.selectedAccount,kind,client,expiresAt,nonce,timestamp:2}),w)
 let state=G.initializeH3GatewayRegistry(g)
 for(let i=0;i<40;i++)state=G.applyH3GatewayAccess(g,state,await sign(ws[i],'register',null,20n,1),2n+BigInt(Math.floor(i/8)))
 let discoveryState=state;for(let i=0;i<40;i++)discoveryState=G.applyH3GatewayAccess(g,discoveryState,await sign(ws[i],'grant',ws[69].selectedAccount,20n,2),7n+BigInt(Math.floor(i/8)))
 const allOwners=ws.slice(0,40).map(w=>w.selectedAccount).sort();assert.deepEqual(G.h3GatewayAuthorizedOwners(g,discoveryState,ws[69].selectedAccount,11n,32),{total:40,owners:allOwners.slice(0,32)});assert.deepEqual(G.h3GatewayAuthorizedOwners(g,discoveryState,ws[68].selectedAccount,11n),{total:0,owners:[]});assert.deepEqual(G.h3GatewayAuthorizedOwners(g,discoveryState,ws[69].selectedAccount,20n),{total:0,owners:[]});discoveryState=G.applyH3GatewayAccess(g,discoveryState,await sign(ws[0],'revoke',ws[69].selectedAccount,null,3),12n);assert.deepEqual(G.h3GatewayAuthorizedOwners(g,discoveryState,ws[69].selectedAccount,12n),{total:39,owners:allOwners.filter(a=>a!==ws[0].selectedAccount)})
 assert.equal(state.registrations.length,40);assert(G.isH3GatewayRegistered(g,state,ws[39].selectedAccount,6n));assert.equal(G.advanceH3GatewayRegistry(g,state,7n),state)
 const owner=ws[40],extra=await sign(owner,'register',null,40n,1);state=G.applyH3GatewayAccess(g,state,extra,8n);assert.equal(state.registrations.length,41)
 state=G.advanceH3GatewayRegistry(g,state,20n);assert.equal(state.registrations.length,1)
 const clients=ws.filter(w=>w!==owner)
 for(let i=0;i<40;i++)state=G.applyH3GatewayAccess(g,state,await sign(owner,'grant',clients[i].selectedAccount,35n,i+2),20n+BigInt(Math.floor(i/8)))
 assert.equal(state.registrations[0].grants.length,40);assert(G.isH3GatewayAllowed(g,state,owner.selectedAccount,clients[39].selectedAccount,24n))
 const extraGrant=await sign(owner,'grant',clients[40].selectedAccount,39n,42);state=G.applyH3GatewayAccess(g,state,extraGrant,25n);assert.equal(state.registrations[0].grants.length,41)
 assert.deepEqual(G.h3GatewayRegistryDigest(g,state),G.h3GatewayRegistryDigest(g,structuredClone(state)))
 state=G.advanceH3GatewayRegistry(g,state,35n);assert.equal(state.registrations[0].grants.length,1)
 assert.throws(()=>G.applyH3GatewayAccess(g,state,{...extraGrant},35n),/Verified/)
 const tooLong=await sign(owner,'register',null,35n+G.H3_GATEWAY_MAX_DURATION+1n,43);assert.throws(()=>G.applyH3GatewayAccess(g,state,tooLong,35n),/expiry/)
})

test('max natural live gateway records fit compact commitment and representative existing worker IPC budget',{skip:!wallet,timeout:60000},async t=>{
 const {PqH3Wallet}=await import(pathToFileURL(join(wallet,'exports/pq-h3-wallet.js')).href),ws=Array.from({length:4},(_,i)=>PqH3Wallet.fromSeed(createHash('sha512').update('synthetic-gateway-budget-'+i).digest(),i));t.after(()=>ws.forEach(w=>w.destroy()))
 const committee=ws.sort((a,b)=>a.selectedAccount<b.selectedAccount?-1:1),built=createPqH3Genesis({creator:committee[0].selectedAccount,target:'1000',initial:'1000',allocations:committee.map(w=>({address:w.selectedAccount,amount:'250'})),committee:committee.map(w=>w.publicKey),dexFactory:false,gatewayPolicy:H3_GATEWAY_ACCESS_POLICY}),g=validatePqH3Genesis(encodePqH3Genesis(built),built.chainId)
 const start=performance.now(),height=PQ_H3_HEIGHT_LIMIT-G.H3_GATEWAY_MAX_DURATION-1n,N=G.H3_GATEWAY_MAX_ACTIVE_RECORDS;assert.equal(N,32768)
 const registrations=Array.from({length:N},(_,i)=>{const digest=Buffer.alloc(48,17);digest.writeUInt32BE(i);return {owner:encodePqH3AddressDigest(digest),expiresAt:height+1n+BigInt(Math.floor(i/8)),grants:[]}}).sort((a,b)=>a.owner<b.owner?-1:1)
 let state=G.advanceH3GatewayRegistry(g,{chainId:g.chainId,registrations},height),canonicalMs=performance.now()-start
 const compact=G.encodeH3GatewayRegistry(g,state),digest=G.h3GatewayRegistryDigest(g,state),encodedMs=performance.now()-start-canonicalMs;assert.equal(digest.length,64);assert(compact.length<G.H3_GATEWAY_REGISTRY_MAX_BYTES)
 const lookupStart=performance.now();for(let i=0;i<N;i++)assert(G.isH3GatewayRegistered(g,state,registrations[i].owner,height));const lookupMs=performance.now()-lookupStart
 assert.equal(G.advanceH3GatewayRegistry(g,state,height),state);assert.deepEqual(G.h3GatewayRegistryDigest(g,state),digest)
 const prior=3500,nonces=registrations.map(r=>[r.owner,1]);for(let i=0;i<prior;i++){const bytes=Buffer.alloc(48,18);bytes.writeUInt32BE(i);nonces.push([encodePqH3AddressDigest(bytes),1])}
 const committed=Array.from({length:N+prior},(_,i)=>'lfc-pq-research-h3:transaction:'+i.toString(16).padStart(128,'0'))
 const ipc=encodeWire('worker',{profile:'h3',chainId:g.chainId,tip:'synthetic',snapshot:{lastBlock:{index:height,timestamp:Date.now()},states:{},info:{}},nonces,committed,gatewayAccessDigest:digest});assert(ipc.length<16*1024*1024)
 const mixed={chainId:g.chainId,registrations:[...registrations]};mixed.registrations[0]={...mixed.registrations[0],grants:[{client:registrations[1].owner,expiresAt:height+1n}]};assert.throws(()=>G.advanceH3GatewayRegistry(g,mixed,height),/Invalid gateway owner registration|budget/)
 const pruneStart=performance.now(),pruned=G.advanceH3GatewayRegistry(g,state,height+1n);assert.equal(pruned.registrations.length,N-8);assert.notDeepEqual(G.h3GatewayRegistryDigest(g,pruned),digest);const pruneAndHashMs=performance.now()-pruneStart
 assert.equal(G.advanceH3GatewayRegistry(g,state,height+G.H3_GATEWAY_MAX_DURATION).registrations.length,0)
 const oneOwner=G.advanceH3GatewayRegistry(g,{chainId:g.chainId,registrations:[{owner:registrations[0].owner,expiresAt:height+G.H3_GATEWAY_MAX_DURATION,grants:registrations.slice(1).map(r=>({client:r.owner,expiresAt:r.expiresAt}))}]},height);assert.equal(oneOwner.registrations[0].grants.length,N-1);assert(G.isH3GatewayAllowed(g,oneOwner,registrations[0].owner,registrations.at(-1).owner,height));assert(G.encodeH3GatewayRegistry(g,oneOwner).length<G.H3_GATEWAY_REGISTRY_MAX_BYTES);assert.notDeepEqual(G.h3GatewayRegistryDigest(g,oneOwner),digest)
 console.log(JSON.stringify({syntheticLiveRecords:N,compactBytes:compact.length,workerIpcBytes:ipc.length,representativePriorAccounts:prior,canonicalMs:Math.round(canonicalMs),encodedMs:Math.round(encodedMs),allLookupsMs:Math.round(lookupMs),pruneAndHashMs:Math.round(pruneAndHashMs)}))
})
