import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {pathToFileURL} from 'node:url'
import {join} from 'node:path'
import {encodeValue,decodeValue} from '@leofcoin/binary'
import {createPqH3Genesis,encodePqH3Genesis,validatePqH3Genesis,H3_GATEWAY_ACCESS_POLICY} from '../exports/pq-h3-genesis.js'
import {publicChainId,publicGenesisBase64} from '../exports/pq-h3-public-profile.js'
import {verifyH3Transaction,verifiedH3TransactionBytes} from '../exports/pq-h3-transactions.js'
import * as G from '../exports/pq-h3-gateway-access.js'
const wallet=process.env.LEOFCOIN_H3_WALLET_CANDIDATE
const a='pq-peer1:'+'ab'.repeat(64),b='pq-peer1:'+'cd'.repeat(64),challenge=Buffer.alloc(64,27)
test('public genesis remains byte-for-byte unchanged and development activation is disabled',()=>{
 const raw=Buffer.from(publicGenesisBase64,'base64'),g=validatePqH3Genesis(raw,publicChainId)
 assert.deepEqual(Buffer.from(encodePqH3Genesis(g)),raw)
 assert.equal(g.gatewayPolicy,undefined);assert.equal(G.h3GatewayActivationHeight(g),undefined);assert.equal(G.h3GatewayEnabledAt(g,4096n),false);assert.throws(()=>G.initializeH3GatewayRegistry(g))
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

test('free owner and grant capacities are bounded and expired entries are released, not a chain lifetime cap',{skip:!wallet},async t=>{
 const {PqH3Wallet}=await import(pathToFileURL(join(wallet,'exports/pq-h3-wallet.js')).href)
 const ws=Array.from({length:Math.max(G.H3_GATEWAY_MAX_OWNERS,G.H3_GATEWAY_MAX_GRANTS)+5},(_,i)=>PqH3Wallet.fromSeed(createHash('sha512').update('synthetic-gateway-capacity-'+i).digest(),i));t.after(()=>ws.forEach(w=>w.destroy()))
 const committee=ws.slice(0,4).sort((a,b)=>a.selectedAccount<b.selectedAccount?-1:1)
 const built=createPqH3Genesis({creator:committee[0].selectedAccount,target:'1000',initial:'1000',allocations:committee.map(w=>({address:w.selectedAccount,amount:'250'})),committee:committee.map(w=>w.publicKey),dexFactory:false,gatewayPolicy:H3_GATEWAY_ACCESS_POLICY}),g=validatePqH3Genesis(encodePqH3Genesis(built),built.chainId);ws.forEach(w=>w.bindChainId(g.chainId))
 const sign=(w,kind,client,expiresAt,nonce)=>G.signH3GatewayAccess(g,G.encodeH3UnsignedGatewayAccess({from:w.selectedAccount,kind,client,expiresAt,nonce,timestamp:2}),w)
 let state=G.initializeH3GatewayRegistry(g)
 for(const w of ws.slice(0,G.H3_GATEWAY_MAX_OWNERS))state=G.applyH3GatewayAccess(g,state,await sign(w,'register',null,10n,1),2n)
 const extra=await sign(ws[G.H3_GATEWAY_MAX_OWNERS],'register',null,20n,1);assert.throws(()=>G.applyH3GatewayAccess(g,state,extra,3n),/registration capacity/)
 state=G.applyH3GatewayAccess(g,state,extra,10n);assert.equal(state.registrations.length,1)
 const owner=ws[G.H3_GATEWAY_MAX_OWNERS],clients=ws.filter(w=>w!==owner)
 for(let i=0;i<G.H3_GATEWAY_MAX_GRANTS;i++)state=G.applyH3GatewayAccess(g,state,await sign(owner,'grant',clients[i].selectedAccount,15n,i+2),10n)
 const extraGrant=await sign(owner,'grant',clients[G.H3_GATEWAY_MAX_GRANTS].selectedAccount,19n,40);assert.throws(()=>G.applyH3GatewayAccess(g,state,extraGrant,10n),/grant capacity/)
 state=G.applyH3GatewayAccess(g,state,extraGrant,15n);assert.equal(state.registrations[0].grants.length,1)
 assert.throws(()=>G.applyH3GatewayAccess(g,state,{...extraGrant},15n),/Verified/)
 const tooLong=await sign(owner,'register',null,15n+G.H3_GATEWAY_MAX_DURATION+1n,41);assert.throws(()=>G.applyH3GatewayAccess(g,state,tooLong,15n),/expiry/)
})
