import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {createH3FreshTipCollector,h3FreshTipChallenge,makeH3PeerProof} from '../src/pq-h3-peer/validator-auth.js'
import {verifiedFreshH3Tip} from '../src/pq-h3-peer/link.js'
import {PqH3Wallet} from '@leofcoin/multi-wallet/pq-h3'
import {H3_QUORUM} from '@leofcoin/lib/pq-h3-consensus'
const chain='lfc-pq-research-h3:chain:'+'a'.repeat(128),otherChain='lfc-pq-research-h3:chain:'+'b'.repeat(128),block='lfc-pq-research-h3:block:'+'c'.repeat(128),otherBlock='lfc-pq-research-h3:block:'+'d'.repeat(128),peer=i=>'pq-peer1:'+i.toString(16).padStart(128,'0'),verifier=peer(99),nonce=i=>new Uint8Array(64).fill(i)
test('fresh tip quorum binds exact chain, height/hash, unique nonce, authenticated endpoints and distinct next-roster wallets',async t=>{
 const ws=Array.from({length:5},(_,i)=>PqH3Wallet.fromSeed(createHash('sha512').update('synthetic-fresh-tip-'+i).digest(),0));ws.forEach(w=>w.bindChainId(chain));t.after(()=>ws.forEach(w=>w.destroy()))
 const roster=ws.slice(0,4).map(w=>w.selectedAccount),height=123n,collector=createH3FreshTipCollector(chain,height,block,verifier,roster)
 const proof=(w,p,n,h=height,id=block,v=verifier)=>makeH3PeerProof(w,chain,p,v,h3FreshTipChallenge(chain,h,id,n))
 assert.equal(H3_QUORUM,3)
 const one=await proof(ws[0],peer(1),nonce(1));assert.equal(collector.accept(peer(1),nonce(1),one),false)
 assert.equal(collector.accept(peer(1),nonce(1),one),false) // repeated response not a new account
 assert.equal(collector.accept(peer(7),nonce(7),await proof(ws[0],peer(7),nonce(7))),false) // same wallet, different authenticated routing identity
 assert.throws(()=>collector.accept(peer(2),nonce(1),one));assert.throws(()=>collector.accept(peer(1),nonce(2),one))
 assert.throws(()=>createH3FreshTipCollector(otherChain,height,block,verifier,roster).accept(peer(1),nonce(1),one))
 assert.throws(()=>createH3FreshTipCollector(chain,height+1n,block,verifier,roster).accept(peer(1),nonce(1),one))
 assert.throws(()=>createH3FreshTipCollector(chain,height,otherBlock,verifier,roster).accept(peer(1),nonce(1),one))
 assert.throws(()=>createH3FreshTipCollector(chain,height,block,peer(98),roster).accept(peer(1),nonce(1),one))
 const nonRoster=await proof(ws[4],peer(5),nonce(5));assert.throws(()=>collector.accept(peer(5),nonce(5),nonRoster),/Non-roster/)
 const stale=await proof(ws[1],peer(2),nonce(2),height-1n);assert.throws(()=>collector.accept(peer(2),nonce(2),stale))
 assert.equal(collector.accept(peer(2),nonce(2),await proof(ws[1],peer(2),nonce(2))),false)
 assert.equal(collector.accept(peer(3),nonce(3),await proof(ws[2],peer(3),nonce(3))),true)
 assert.deepEqual(collector.accounts(),roster.slice(0,3).sort())
 // A copied snapshot or fabricated local proof object never has the brand.
 assert.equal(verifiedFreshH3Tip({chainId:chain,index:height,id:block,startedAt:0,expiresAt:45000},{chainId:chain,tip:{index:height,id:block}}),false)
})
