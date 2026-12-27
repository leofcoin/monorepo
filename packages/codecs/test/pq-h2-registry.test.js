import assert from 'node:assert/strict'
import test from 'node:test'
import codecs, {pqH2HashCodecs} from '../exports/codecs.js'
import {utils} from '../exports/index.js'

test('H2 research codec reservations are distinct from every prior registry entry', () => {
  const names = new Set(), numbers = new Set()
  for (const entry of pqH2HashCodecs) {
    assert(!names.has(entry.name)); names.add(entry.name)
    assert(!numbers.has(entry.codec)); numbers.add(entry.codec)
    assert(Object.isFrozen(entry))
    assert.equal(entry.hashAlg,'sha3-512-explicit')
    assert.equal(codecs.filter(e=>e.name===entry.name).length,1)
    assert.equal(codecs.filter(e=>(typeof e.codec==='string'?parseInt(e.codec,16):e.codec)===entry.codec).length,1)
    assert.equal(utils.getCodecName(entry.codec),entry.name)
    assert.equal(utils.getCodec(entry.name),entry.codec)
    assert.equal(utils.getHashAlg(entry.name),'sha3-512-explicit')
  }
  assert.equal(names.size,4)
  for(const name of ['raw-transaction-message','transaction-message','block-message','contract-message'])
    assert.equal(utils.getHashAlg(name),'keccak-256') // historical label intentionally retained
})
test('new reserved identities cannot be remapped or shadowed through codec registration', () => {
  for(const entry of pqH2HashCodecs){
    utils.addCodec(entry) // exact idempotent registration
    assert.throws(()=>utils.addCodec({...entry,name:'another-name'}))
    assert.throws(()=>utils.addCodec({...entry,codec:0x1234}))
    assert.throws(()=>utils.addCodec({...entry,hashAlg:'sha512'}))
    assert.throws(()=>{ utils.codecs[entry.name].codec=1 })
    assert.throws(()=>{ delete utils.codecs[entry.name] })
    assert.equal(utils.getCodecName(entry.codec),entry.name)
  }
  assert.throws(()=>utils.addCodec({name:'pq-h2-research-unassigned-hash',codec:0x1234,hashAlg:'sha3-512-explicit'}))
})
