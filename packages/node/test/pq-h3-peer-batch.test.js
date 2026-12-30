import test from 'node:test'
import assert from 'node:assert/strict'
import {encodeH3PeerBatch,decodeH3PeerBatch} from '../src/pq-h3-peer/link.js'
import {H3_PEER_RECORD_MAX} from '../src/pq-h3-peer/replica.js'
test('bulk peer frames preserve exact records and reject malformed or oversized lengths before execution',()=>{
 const records=[Uint8Array.of(0,255,42),Uint8Array.of(1,2),Uint8Array.of(3)]
 const frame=encodeH3PeerBatch(records)
 assert.deepEqual(decodeH3PeerBatch(frame,3).map(x=>[...x]),records.map(x=>[...x]))
 assert.throws(()=>decodeH3PeerBatch(frame,2),/count/)
 assert.throws(()=>decodeH3PeerBatch(frame.subarray(0,-1),3),/length/)
 assert.throws(()=>decodeH3PeerBatch(Uint8Array.of(0,0,0,0),3),/length/)
 assert.throws(()=>decodeH3PeerBatch(Uint8Array.of(255,255,255,255),3),/length/)
 assert.throws(()=>decodeH3PeerBatch(new Uint8Array(H3_PEER_RECORD_MAX+1),8),/size/)
 assert.throws(()=>encodeH3PeerBatch([new Uint8Array(H3_PEER_RECORD_MAX)]),/batch/)
 assert.throws(()=>encodeH3PeerBatch(Array(9).fill(Uint8Array.of(1))),/batch/)
 assert.throws(()=>encodeH3PeerBatch([new Uint8Array()]),/record/)
})
