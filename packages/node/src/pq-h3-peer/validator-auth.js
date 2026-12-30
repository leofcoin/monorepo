/** Wallet possession proof bound to this exact authenticated Swarm peer pair
 * and verifier-generated nonce. This is routing authentication, never stake,
 * committee membership or voting permission. */
import {ml_dsa87} from '@noble/post-quantum/ml-dsa.js'
import {hexToBytes} from '@noble/hashes/utils.js'
import {pqH3Address,pqH3BoundPublicKey} from '@leofcoin/lib/pq-h3-address'
import {assertPqH3Id} from '@leofcoin/lib/pq-h3-profile'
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
