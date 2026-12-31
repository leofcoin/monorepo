/** Wallet possession proof bound to this exact authenticated Swarm peer pair
 * and verifier-generated nonce. This is routing authentication, never stake,
 * committee membership or voting permission. */
import {ml_dsa87} from '@noble/post-quantum/ml-dsa.js'
import {sha3_512} from '@noble/hashes/sha3.js'
import {hexToBytes} from '@noble/hashes/utils.js'
import {pqH3Address,pqH3BoundPublicKey} from '@leofcoin/lib/pq-h3-address'
import {assertPqH3Id} from '@leofcoin/lib/pq-h3-profile'
import {H3_QUORUM} from '@leofcoin/lib/pq-h3-consensus'
const enc=new TextEncoder()
export const validH3PeerId=x=>typeof x==='string'&&/^pq-peer1:[0-9a-f]{128}$/.test(x)
export const H3_PEER_CHALLENGE_BYTES=64,H3_PEER_PROOF_BYTES=2592+4627
function preimage(chain,prover,verifier,nonce){
 assertPqH3Id(chain,'chain')
 if(!validH3PeerId(prover)||!validH3PeerId(verifier)||prover===verifier||!(nonce instanceof Uint8Array)||nonce.length!==64)throw Error('Invalid H3 validator challenge')
 const frame=new Uint8Array(4+64*4)
 frame.set(enc.encode('LVP1'));frame.set(hexToBytes(chain.slice(-128)),4);frame.set(hexToBytes(prover.slice(-128)),68);frame.set(hexToBytes(verifier.slice(-128)),132);frame.set(nonce,196)
 return frame
}
export function verifyH3PeerProof(chain,prover,verifier,nonce,wire){
 if(!(wire instanceof Uint8Array)||wire.length!==H3_PEER_PROOF_BYTES)throw Error('Invalid bounded validator peer proof')
 const key=wire.slice(0,2592),sig=wire.slice(2592),account=pqH3Address(key)
 if(!ml_dsa87.verify(sig,preimage(chain,prover,verifier,nonce),pqH3BoundPublicKey(account,key),{context:enc.encode('Leofcoin:H3:validator-peer:v1')}))throw Error('Invalid H3 validator peer signature')
 return account
}
export async function makeH3PeerProof(wallet,chain,prover,verifier,nonce){
 preimage(chain,prover,verifier,nonce)
 if(!wallet||wallet.chainId!==chain||wallet.locked||typeof wallet.authorizeValidatorPeer!=='function')throw Error('Explicit unlocked H3 validator wallet required')
 const key=pqH3BoundPublicKey(wallet.selectedAccount,wallet.publicKey),sig=await wallet.authorizeValidatorPeer(prover,verifier,nonce.slice())
 if(!(sig instanceof Uint8Array)||sig.length!==4627)throw Error('Invalid H3 wallet peer signature')
 const out=new Uint8Array(H3_PEER_PROOF_BYTES);out.set(key);out.set(sig,2592)
 if(wallet.chainId!==chain||wallet.locked||verifyH3PeerProof(chain,prover,verifier,nonce,out)!==wallet.selectedAccount)throw Error('Wallet changed while signing')
 return out
}

/** Domain-separated nonce for live tip attestation; outer wallet proof also
 * binds exact authenticated endpoints and chain. No consensus signature use. */
export function h3FreshTipChallenge(chain,height,blockId,nonce){
 assertPqH3Id(chain,'chain');assertPqH3Id(blockId,'block')
 if(typeof height!=='bigint'||height<0n||height>BigInt(Number.MAX_SAFE_INTEGER)||!(nonce instanceof Uint8Array)||nonce.length!==64)throw Error('Invalid H3 fresh-tip challenge')
 const label=enc.encode('Leofcoin:H3:fresh-certified-tip:v1'),input=new Uint8Array(label.length+64+8+64+64);input.set(label);input.set(hexToBytes(chain.slice(-128)),label.length);new DataView(input.buffer).setBigUint64(label.length+64,height);input.set(hexToBytes(blockId.slice(-128)),label.length+72);input.set(nonce,label.length+136);return sha3_512(input)
}

/** Scope fixed for one observer's one attempt. Deduplicate by wallet, never
 * routing identity. Caller binds each reply to current authenticated peer. */
export function createH3FreshTipCollector(chain,height,id,verifier,committee){
 const eligible=new Set(committee),signers=new Set()
 if(eligible.size!==committee.length||eligible.size<H3_QUORUM||!validH3PeerId(verifier))throw Error('Invalid H3 fresh-tip roster')
 return {
  accept(prover,nonce,proof){const account=verifyH3PeerProof(chain,prover,verifier,h3FreshTipChallenge(chain,height,id,nonce),proof);if(!eligible.has(account))throw Error('Non-roster H3 freshness signer');signers.add(account);return signers.size>=H3_QUORUM},
  accounts(){return [...signers].sort()}
 }
}
