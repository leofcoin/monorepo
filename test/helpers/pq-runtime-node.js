// Real isolated PQ chain worker. Only link/message faults are injected; no
// synthetic checkpoints, consensus overrides, permissive verification or funds.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { relative, resolve, isAbsolute, dirname, basename } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { inspect } from 'node:util'
import { encodeWire, decodeWire } from '@leofcoin/binary'
import { BlockMessage, ProposalMessage, PrevoteMessage, PrecommitMessage, TransactionMessage } from '@leofcoin/messages'
import { signTransaction } from '@leofcoin/lib'
import { PQ_NETWORK, pqPublicKey, PQ_SIGNATURE_BYTES } from '@leofcoin/lib/pq'
import { validatePqGenesis } from '@leofcoin/lib/pq-genesis'
import { fromBase58 } from '@vandeurenglenn/typed-array-utils'
import Node from '@leofcoin/chain/node'
import Chain from '@leofcoin/chain/chain'
import { fixtureIdentity,fixtureWalletV8Identity } from './pq-fixture-identity.js'
import { PqRoundJournal } from '../../packages/chain/src/consensus/pq-round-lock.ts'
import { readPqOutgoing } from '../../packages/chain/src/consensus/pq-vote-journal.ts'
import { createHash } from 'node:crypto'

const dataRoot = resolve(process.env.LEOFCOIN_BENCH_DATA || '')
const fromTemp = relative(tmpdir(), dataRoot)
if (!process.env.LEOFCOIN_BENCH_DATA || !fromTemp || fromTemp.startsWith('..') || isAbsolute(fromTemp))
  throw new Error('PQ test requires an explicit private temporary root')
globalThis.fetch = async () => { throw new Error('Private PQ fixture forbids all fetches') }
const tlsConfigPath = process.env.LEOFCOIN_PQ_TEST_TLS_CONFIG
const native = Boolean(tlsConfigPath)
let attachment, executedAdmission, admissionHasActivated=false
if (native) {
  const configPath = resolve(tlsConfigPath)
  assert.equal(dirname(configPath), dirname(dataRoot))
  assert.equal(process.env.LEOFCOIN_BENCH_STAR, '')
  const pinned = JSON.parse(await readFile(configPath, 'utf8'))
  assert.deepEqual(Object.keys(pinned).sort(), pinned.leaseRoot?['leaseRoot','routingId','transport']:['routingId','transport'])
  if(pinned.leaseRoot){
    assert.equal(pinned.leaseRoot,resolve(dirname(dataRoot),basename(dataRoot)+'-trusted-leases'))
    assert.match(pinned.routingId,/^pq-peer-[A-Za-z0-9_-]{86}$/)
  }else assert.equal(pinned.routingId, basename(dataRoot))
  assert.equal(pinned.transport.kind, 'pq-tls')
  // The trusted fixture file may select only its pinned transport and ID,
  // not replace the independently validated genesis or temporary root.
  attachment = { routingId:pinned.routingId, transport:pinned.transport, ...(pinned.leaseRoot?{leaseRoot:pinned.leaseRoot}:{}) }
} else {
  const star = new URL(process.env.LEOFCOIN_BENCH_STAR)
  assert.equal(star.protocol, 'ws:'); assert.equal(star.hostname, '127.0.0.1')
  attachment = { stars:[star.href], transport:{kind:'webrtc',kinds:['webrtc'],fallback:{enabled:false,order:['webrtc']},webrtc:{backend:'vandeurenglenn'}} }
  // Swarm's normal defaults include external STUN/TURN. This legacy test uses
  // native WebRTC host ICE only; it is not a PQ channel.
  const wrtc = await import('@vandeurenglenn/wrtc')
  globalThis.RTCPeerConnection = class extends wrtc.RTCPeerConnection { constructor(options){super({...options,iceServers:[]})} }
  globalThis.RTCSessionDescription = wrtc.RTCSessionDescription
  globalThis.RTCIceCandidate = wrtc.RTCIceCandidate
}
const genesisPath = resolve(process.env.LEOFCOIN_PQ_TEST_GENESIS || '')
assert.equal(dirname(genesisPath), dirname(dataRoot))
const genesis = await validatePqGenesis(JSON.parse(await readFile(genesisPath, 'utf8')))
if(attachment.leaseRoot){
  const {PqDiscoveryDirectory}=await import('@netpeer/swarm/pq-discovery')
  const {FilePqDiscoveryStore}=await import('@netpeer/swarm/pq-discovery-store')
  const {CHAIN_APP_ID,PQ_FINALITY_PROTOCOL_VERSION}=await import('../../packages/chain/src/constants.ts')
  const remotes=attachment.transport.pqTls.peers,scope={network:`${CHAIN_APP_ID}:pq`,protocolVersion:PQ_FINALITY_PROTOCOL_VERSION,chainId:genesis.chainId}
  attachment.pqDiscoveryDirectory=new PqDiscoveryDirectory(scope,await FilePqDiscoveryStore.open(attachment.leaseRoot),{
    isTrustedPeer:(_,id)=>(executedAdmission===undefined||executedAdmission.has(id))&&remotes.some(p=>p.peerId===id),
    authorizeEndpoint:(_,id,end)=>{
      const registered=executedAdmission?.get(id)
      return (executedAdmission===undefined||!!registered&&registered.host===end.host&&registered.port===end.port&&registered.servername===end.servername)&&remotes.some(p=>p.peerId===id&&p.host===end.host&&p.port===end.port&&p.servername===end.servername)
    }
  })
  delete attachment.leaseRoot
}
const walletMode=process.env.LEOFCOIN_PQ_TEST_WALLET_V8
if(walletMode!==undefined&&walletMode!=='0'&&walletMode!=='1')throw Error('invalid explicit research wallet mode')
const walletRequired=walletMode==='1'
if(walletRequired&&(!native||process.env.LEOFCOIN_PQ_TEST_BEACON_DISTRIBUTED!=='1'))throw Error('v8 wallet allowed only in explicit private distributed fixture')
const identity = walletRequired?await fixtureWalletV8Identity(process.env.LEOFCOIN_PQ_TEST_NAME,genesis.chainId,process.env.LEOFCOIN_PQ_WALLET_PACKAGE_DIR):fixtureIdentity(process.env.LEOFCOIN_PQ_TEST_NAME)
const publicAccount = name => { const provider = fixtureIdentity(name); try { return provider.selectedAccount } finally { provider.destroy() } }
const recipient = publicAccount('recipient'), sender = publicAccount('validator-0')
const config = { network:PQ_NETWORK, genesis, identity, root:relative(homedir(),dataRoot),
  stars:[], autoStart:false, ...attachment }
const send = value => process.send?.(encodeWire('chain-benchmark', value))
let chain, crashTopic, crashReservation, researchParticipant
const blockedTopics = new Set()
await new Node(config).ready
assert.equal(globalThis.peernet.identity, identity)
assert.equal(globalThis.peernet.namespace.chainId, genesis.chainId)
for (const name of ['chain', 'state', 'accounts', 'wallet', 'account', 'contract', 'block', 'transaction', 'transactionPool']) {
  const store = globalThis[`${name}Store`]
  if (store && resolve(store.db?.root || '') !== dataRoot) throw new Error(`Store escaped fixture root: ${name}`)
}
const peer = globalThis.peernet
// The fixture's own synthetic process stops only after the actual durable
// reservation completes, and before returning control to the signing code.
if(peer.pqVoteJournal){
  const reserve=peer.pqVoteJournal.reserveUnique.bind(peer.pqVoteJournal)
  peer.pqVoteJournal.reserveUnique=async(key,bytes)=>{
    const result=await reserve(key,bytes)
    if(crashReservation&&key.startsWith('pq-vote:')&&!key.endsWith(':wire')){
      const record=JSON.parse(new TextDecoder().decode(bytes))
      if(record[0]==='leofcoin:pq-vote-reservation:v1'&&record[3]==='precommit'&&record[6]!=='nil'){
        crashReservation=false
        process.send(encodeWire('chain-benchmark',{type:'injected-crash',topic:'consensus:precommit',boundary:'reservation'}),()=>process.exit(87))
        await new Promise(()=>{})
      }
    }
    return result
  }
}

const publish = peer.publish.bind(peer), subscribe = peer.subscribe.bind(peer)
const consensusTopics = ['consensus:propose', 'consensus:prevote', 'consensus:precommit']
const noted=new Set()
let heldPrecommit
const isHeld=(topic,bytes)=>{if(topic!=='consensus:precommit'||!heldPrecommit)return false;const v=new PrecommitMessage(bytes).decoded;return Number(v.index)===heldPrecommit.index&&Number(v.round)===heldPrecommit.round}
peer.publish = (topic, ...args) => {
  if (consensusTopics.includes(topic)) {
    const Message = topic === 'consensus:propose' ? ProposalMessage : topic === 'consensus:prevote' ? PrevoteMessage : PrecommitMessage
    const message = topic === 'consensus:propose' ? JSON.parse(new TextDecoder().decode(args[0])) : new Message(args[0]).decoded
    pqPublicKey(message.from)
    assert.equal(fromBase58(message.signature).length, PQ_SIGNATURE_BYTES)
    const digest=createHash('sha512').update(args[0]).digest('hex')
    if(!noted.has(digest)){
      noted.add(digest)
      if (topic === 'consensus:propose') send({ type: 'proposal', index: Number(message.index), round: Number(message.round), hash:message.blockHash, validRound:message.validRound })
      else send({type:'vote-wire',topic,index:Number(message.index),round:Number(message.round),hash:message.blockHash,digest})
    }
  }
  if (blockedTopics.has(topic)||isHeld(topic,args[0])) return
  if (crashTopic === topic) {
    crashTopic = undefined
    process.send(encodeWire('chain-benchmark', { type: 'injected-crash', topic }), () => process.exit(86))
    return
  }
  return publish(topic, ...args)
}
peer.subscribe = (topic, callback, ...rest) => subscribe(topic, (...args) => {
  if (blockedTopics.has(topic)||isHeld(topic,args[0])) return
  return callback(...args)
}, ...rest)
async function status() {
  const tip = chain && await chain.lastBlock
  const connected = Object.values(peer.connections || {}).filter(peer => peer.connected)
  if (native && chain) {
    assert.equal(peer.nativePqTransport, true)
    assert.equal(peer.transportSecurity.postQuantum, true)
    assert.equal(peer.transportSecurity.profile, 'native-pinned-pq-tls-v1')
    assert(connected.every(remote=>remote.transportSecurity?.postQuantum===true&&remote.transportSecurity.profile==='native-pinned-pq-tls-v1'))
  }
  return { account: identity.selectedAccount, pid: process.pid, peerId: peer.peerId, routingId:peer.id, identityProvider:walletRequired?'wallet-v8':'volatile-pq-fixture',
    transportSecurity:peer.transportSecurity,
    chainId: genesis.chainId, tip: tip && { index: Number(tip.index), hash: tip.hash },
    peers: connected.length,
    membership: chain && (await chain.staticCall(genesis.addresses.validators, 'validators')).slice().sort(),
    pending: await globalThis.transactionPoolStore.keys() }
}
async function history() {
  let hash = (await chain.lastBlock).hash
  const blocks = []
  const seen = new Set()
  while (hash !== '0x0') {
    assert(!seen.has(hash), 'Persisted ancestry cycle')
    seen.add(hash)
    const block = new BlockMessage(await globalThis.blockStore.get(hash))
    assert.equal(await block.hash(), hash)
    pqPublicKey(block.decoded.producer)
    assert.equal(fromBase58(block.decoded.producerProof).length, PQ_SIGNATURE_BYTES)
    for (const transactionHash of block.decoded.transactions) {
      const tx = new TransactionMessage(await globalThis.transactionStore.get(transactionHash))
      assert.equal(await tx.hash(), transactionHash)
      pqPublicKey(tx.decoded.from)
      assert.equal(fromBase58(tx.decoded.signature).length, PQ_SIGNATURE_BYTES)
      await chain.validateTransactionSignature(tx)
    }
    blocks.push({ hash, index: Number(block.decoded.index), previousHash: block.decoded.previousHash,
      transactions: block.decoded.transactions })
    hash = block.decoded.previousHash
  }
  const ancestry = blocks.reverse()
  ancestry.forEach((block, index) => assert.equal(block.index, index))
  return ancestry
}
async function audit() {
  const state = await chain.staticCall(genesis.addresses.nativeToken, 'state', [])
  const nonce = await globalThis.accountsStore.has(sender)
    ? BigInt(new TextDecoder().decode(await globalThis.accountsStore.get(sender))) : 0n
  const sum = Object.values(state.balances).reduce((total, value) => total + BigInt(value), 0n)
  return { ...await status(), recipientBalance: BigInt(state.balances[recipient] || 0), nonce,
    totalTransactions: BigInt(await chain.totalTransactions), nativeTransfers: BigInt(await chain.nativeTransfers),
    supply: BigInt(state.totalSupply), balanceSum: sum }
}
let tail = Promise.resolve()
process.on('message', bytes => {
  tail = tail.then(async () => {
    const request = decodeWire('chain-benchmark', bytes)
    try {
      let value
      if (request.action === 'start') {
        chain = new Chain(config)
        assert.equal(await chain.ready, true)
        value = await status()
      } else if (request.action === 'status') value = await status()
      else if (request.action === 'round-lock-status') {
        const tip=await chain.lastBlock,index=String(Number(tip.index)+1),committee=tip.validators.map(v=>v.address).sort()
        const journal=new PqRoundJournal(peer.pqVoteJournal,{chainId:genesis.chainId,validatorsAddress:genesis.addresses.validators,index,committee},identity.selectedAccount)
        const snapshot=await journal.snapshot()
        const stored=snapshot.locked?await readPqOutgoing(peer.pqVoteJournal,{chainId:genesis.chainId,validator:identity.selectedAccount,index:BigInt(index),round:BigInt(snapshot.locked.round),type:'precommit'}):undefined
        value={index,round:snapshot.round,locked:snapshot.locked?{round:snapshot.locked.round,hash:snapshot.locked.blockHash}:null,valid:snapshot.valid?{round:snapshot.valid.round,hash:snapshot.valid.blockHash}:null,reservedHash:stored?.vote?.blockHash??null,wireDigest:stored?.bytes?createHash('sha512').update(stored.bytes).digest('hex'):null}
      }
      else if (request.action === 'participate') value = await chain.participate(identity.selectedAccount)
      else if (request.action === 'prepare') {
        assert.equal(identity.selectedAccount, sender, 'Only the synthetic creator sends fixture transfers')
        value = await signTransaction({ from: sender, to: genesis.addresses.nativeToken, method: 'transfer',
          params: [recipient, 100n], timestamp: Date.now(), nonce: Number(await chain.getNonce(sender)) + 1 }, identity)
      } else if (request.action === 'submit') {
        const transaction = await chain.sendTransaction(request.input)
        transaction.wait?.catch(() => {})
        value = transaction.hash
      } else if (request.action === 'partition') {
        blockedTopics.clear()
        for (const topic of request.input === 'precommit-only' ? ['consensus:precommit'] : request.input
          ? [...consensusTopics, 'add-block'] : []) blockedTopics.add(topic)
        value = true
      } else if (request.action === 'hold-precommits-at') {
        if(request.input===false)heldPrecommit=undefined
        else {assert(Number.isSafeInteger(request.input?.index)&&Number.isSafeInteger(request.input?.round));heldPrecommit={index:request.input.index,round:request.input.round}}
        value=true
      } else if (request.action === 'crash-on-precommit') { if(request.input==='reservation')crashReservation=true;else crashTopic = 'consensus:precommit'; value = true }
      else if(request.action.startsWith('research-participant-')){
        if(!native||process.env.LEOFCOIN_PQ_TEST_BEACON_DISTRIBUTED!=='1'||!chain)throw Error('Explicit private distributed research fixture required')
        if(request.action==='research-participant-configure'){
          if(researchParticipant)throw Error('research participant already configured')
          const {createResearchChainParticipant}=await import('../../packages/chain/test/research/pq-beacon-chain-participant.ts')
          researchParticipant=await createResearchChainParticipant({
            chain,stores:{block:globalThis.blockStore,transaction:globalThis.transactionStore,chain:globalThis.chainStore,state:globalThis.stateStore,contract:globalThis.contractStore},
            genesis,session:request.input.session,roster:request.input.roster,initialSidecars:request.input.initialSidecars,
            identity,peer,root:resolve(dataRoot,'synthetic-research-beacon-participant'),keySource:walletRequired?'wallet-v8':'synthetic-fixture-only'
          });value={rowStorage:researchParticipant.storageProfile,keySource:researchParticipant.keySource}
        }else{
          if(!researchParticipant)throw Error('research participant not configured')
          if(request.action==='research-participant-produce')value=await researchParticipant.produce()
          else if(request.action==='research-participant-probe-early')value=await researchParticipant.probeEarly(request.input)
          else if(request.action==='research-participant-authorize')value=await researchParticipant.authorize(request.input)
          else if(request.action==='research-participant-derive')value=await researchParticipant.derive(request.input)
          else throw Error('unknown research participant command')
        }
      }
      else if(request.action.startsWith('research-admission-')){
        if(!native||!attachment.pqDiscoveryDirectory||process.env.LEOFCOIN_PQ_TEST_ADMISSION!=='1'||!chain)throw Error('Explicit private admission research fixture required')
        const {researchAdmissionContract,researchBindingCommitment,verifyResearchAdmissionBinding,replayResearchAdmission}=await import('../../packages/chain/test/research/pq-admission-executed-source.ts')
        const roster=Array.from({length:4},(_,i)=>publicAccount('validator-'+i)).sort()
        const contract=await researchAdmissionContract(sender,roster),address=await contract.hash()
        if(request.action==='research-admission-connections'){
          value=Object.entries(peer.connections).filter(([,p])=>p.connected).map(([id])=>id).sort()
        }else if(request.action==='research-admission-reconnect'){
          const {routingId}=request.input
          assert(attachment.transport.pqTls.peers.some(p=>p.peerId===routingId))
          peer.client.reconnect(routingId);value=true
        }else if(request.action==='research-admission-replay'||request.action==='research-admission-activate'){
          const activate=request.action==='research-admission-activate'
          let stores={block:globalThis.blockStore,transaction:globalThis.transactionStore,chain:globalThis.chainStore,state:globalThis.stateStore,contract:globalThis.contractStore}
          if(request.input.fault==='missing-body'){
            const target=request.input.target
            stores={...stores,transaction:{get:async hash=>hash===target?undefined:globalThis.transactionStore.get(hash)}}
          }else if(request.input.fault==='missing-proof'){
            const target='pq-finality:'+request.input.target
            stores={...stores,chain:{has:key=>globalThis.chainStore.has(key),get:async key=>key===target?undefined:globalThis.chainStore.get(key)}}
          }else if(request.input.fault!==undefined)throw Error('unknown research read-only fault')
          try{
            value=await replayResearchAdmission(chain,stores,genesis,roster,request.input.sidecars)
            if(activate){
              const tip=await chain.lastBlock
              assert.equal(tip.hash,value.tip.hash)
              // Explicit manual test-only transition from pinned bootstrap to
              // verified finalized policy. No production refresh or discovery.
              if(!admissionHasActivated&&value.active.length!==4)throw Error('research bootstrap requires all four bindings')
              executedAdmission=new Map(value.active.map(v=>[v.route,v.endpoint]));admissionHasActivated=true
            }
          }catch(error){if(activate)executedAdmission=new Map();throw error}
        }else{
          let to,method,params
          if(request.action==='research-admission-approve'||request.action==='research-admission-deploy'){
            assert.equal(identity.selectedAccount,sender)
            if(request.action==='research-admission-approve'){
              const amount=BigInt(await chain.staticCall(genesis.addresses.contractFactory,'tokenAmountToReceive',[]))
              assert(amount>0n);to=genesis.addresses.nativeToken;method='approve';params=[genesis.addresses.contractFactory,amount]
            }else{
              await globalThis.contractStore.put(address,contract.encoded)
              await peer.put(address,contract.encoded,'contract')
              to=genesis.addresses.contractFactory;method='registerContract';params=[address]
            }
          }else if(request.action==='research-admission-register'){
            const {binding}=request.input
            const {CHAIN_APP_ID,PQ_FINALITY_PROTOCOL_VERSION}=await import('../../packages/chain/src/constants.ts')
            await verifyResearchAdmissionBinding({network:CHAIN_APP_ID+':pq',protocolVersion:PQ_FINALITY_PROTOCOL_VERSION,chainId:genesis.chainId},identity.selectedAccount,peer.id,binding,Math.floor(Date.now()/1000))
            to=address;method='registerRoute';params=[peer.id,researchBindingCommitment(binding)]
          }else if(request.action==='research-admission-revoke'){
            to=address;method='revokeRoute';params=[peer.id]
          }else throw Error('unknown research admission command')
          const from=identity.selectedAccount
          const tx=await signTransaction({from,to,method,params,timestamp:Date.now(),nonce:Number(await chain.getNonce(from))+1},identity)
          const pending=await chain.sendTransaction(tx);pending.wait?.catch(()=>{})
          value={address,hash:pending.hash}
        }
      }
      else if (request.action==='research-beacon-approve'||request.action==='research-beacon-deploy'||request.action==='research-beacon-commit'||request.action==='research-beacon-replay') {
        if(!native||process.env.LEOFCOIN_PQ_TEST_BEACON_CANONICAL!=='1'||!chain)throw Error('Explicit private canonical beacon fixture required')
        const {researchCommitmentContract,replayExecutedResearchBeacon}=await import('../../packages/chain/test/research/pq-beacon-executed-source.ts')
        const contract=await researchCommitmentContract(sender),address=await contract.hash()
        if(request.action==='research-beacon-replay'){
          let stores={block:globalThis.blockStore,transaction:globalThis.transactionStore,chain:globalThis.chainStore,state:globalThis.stateStore,contract:globalThis.contractStore}
          // Read-only fault injection at the synthetic observer boundary. No
          // canonical store is altered, and no fault can insert fake data.
          if(request.input.fault==='missing-body'){
            const target=request.input.target
            stores={...stores,transaction:{get:async hash=>hash===target?undefined:globalThis.transactionStore.get(hash)}}
          }else if(request.input.fault==='missing-proof'){
            const target='pq-finality:'+request.input.target
            stores={...stores,chain:{has:key=>globalThis.chainStore.has(key),get:async key=>key===target?undefined:globalThis.chainStore.get(key)}}
          }else if(request.input.fault!==undefined)throw Error('unknown research read-only fault')
          value=await replayExecutedResearchBeacon(chain,stores,genesis,request.input.session,request.input.sidecars)
          if(value.preview)await assert.rejects(chain.machine.execute(address,'state',[],sender,{randomness:value.preview}),/PQ contract randomness requires finalized beacon integration/)
        }else{
          assert.equal(identity.selectedAccount,sender,'Only the synthetic contract owner submits commitment transactions')
          let to,method,params
          if(request.action==='research-beacon-approve'){
            const amount=BigInt(await chain.staticCall(genesis.addresses.contractFactory,'tokenAmountToReceive',[]))
            assert(amount>0n)
            to=genesis.addresses.nativeToken;method='approve';params=[genesis.addresses.contractFactory,amount]
          }else if(request.action==='research-beacon-deploy'){
            await globalThis.contractStore.put(address,contract.encoded)
            await peer.put(address,contract.encoded,'contract')
            to=genesis.addresses.contractFactory;method='registerContract';params=[address]
          }else{
            const {kind,commitment}=request.input
            assert(['select','release'].includes(kind));assert(typeof commitment==='string'&&commitment.length===128&&/^[0-9a-f]+$/.test(commitment))
            to=address;method=kind==='select'?'commitSelection':'commitRelease';params=[commitment]
          }
          const tx=await signTransaction({from:sender,to,method,params,timestamp:Date.now(),nonce:Number(await chain.getNonce(sender))+1},identity)
          const pending=await chain.sendTransaction(tx);pending.wait?.catch(()=>{})
          value={address,hash:pending.hash}
        }
      }
      else if (request.action === 'history') value = await history()
      else if (request.action === 'audit') value = await audit()
      else if (request.action === 'shutdown') {
        researchParticipant?.close()
        chain?.machine?.close()
        if (native) await peer.client?.close()
        identity.destroy()
        send({ id: request.id, value: true }); setImmediate(() => process.exit(0)); return
      } else throw new Error(`Unknown PQ fixture request: ${request.action}`)
      send({ id: request.id, value })
    } catch (error) { send({ id: request.id, error: inspect(error, { depth: 4 }) }) }
  }).catch(error => { send({ type: 'fatal', error: error.stack }); process.exit(1) })
})
for (const event of ['uncaughtException', 'unhandledRejection']) process.on(event, error => {
  send({ type: 'fatal', error: inspect(error, { depth: 4 }) }); process.exit(1)
})
send({ type: 'node-ready', ...await status() })
