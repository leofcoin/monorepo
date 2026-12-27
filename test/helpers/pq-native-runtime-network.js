// Real isolated static native mesh: no Star, WRTC, real wallet secrets or fetch.
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { CHAIN_APP_ID,PQ_FINALITY_PROTOCOL_VERSION } from '../../packages/chain/src/constants.ts'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { RuntimeNode } from './runtime-network.js'

export async function createNativePqRuntimeNetwork({timeout=90000,leaseAdmission=false,chainId,admissionAccounts}={}) {
  if(leaseAdmission&&!/^lfc:[0-9a-f]{64}$/.test(chainId??''))throw Error('Lease fixture requires exact genesis chain ID')
  if(admissionAccounts&&(!leaseAdmission||Object.keys(admissionAccounts).sort().join(',')!=='validator-0,validator-1,validator-2,validator-3'))throw Error('Explicit four-wallet private admission fixture required')
  const {PqDiscoveryDirectory,pqDiscoveryIdentity,signPqDiscoveryRecord}=leaseAdmission?await import('@netpeer/swarm/pq-discovery'):{}
  const {FilePqDiscoveryStore}=leaseAdmission?await import('@netpeer/swarm/pq-discovery-store'):{}
  const directory=await mkdtemp(join(tmpdir(),'leofcoin-native-pq-runtime-'))
  const names=['validator-0','validator-1','validator-2','validator-3','cold-observer']
  const nodes=[],reservations=[],peers=new Map(),configs=new Map(),routingKeys=new Map(),leases=new Map(),admission={}
  const scope={network:`${CHAIN_APP_ID}:pq`,protocolVersion:PQ_FINALITY_PROTOCOL_VERSION,chainId}
  async function releasePorts(){await Promise.all(reservations.splice(0).map(server=>new Promise(resolve=>server.close(resolve))))}
  async function close(){
    await releasePorts();await Promise.allSettled(nodes.map(node=>node.close()))
    if(nodes.some(node=>node.child.pid&&node.child.exitCode===null&&node.child.signalCode===null))
      throw new Error(`A fixture process did not stop; retained synthetic files at ${directory}`)
    await rm(directory,{force:true,recursive:true})
  }
  try {
    for(const name of names){
      const routing=leaseAdmission?generateKeyPairSync('ml-dsa-87'):undefined
      const routeId=routing?pqDiscoveryIdentity(routing.publicKey):undefined,peerId=routeId?.peerId??name
      if(routing)routingKeys.set(peerId,routing.privateKey)
      const server=createServer();server.listen(0,'127.0.0.1');await once(server,'listening');reservations.push(server)
      const keyPath=join(directory,`${name}.key.pem`),certificatePath=join(directory,`${name}.cert.pem`)
      execFileSync('openssl',['req','-x509','-newkey','ML-DSA-87','-noenc','-keyout',keyPath,'-out',certificatePath,
        '-days','1','-subj',`/CN=${routeId?.certificateCommonName??peerId}`,'-addext','subjectAltName=DNS:localhost',
        '-addext','basicConstraints=critical,CA:FALSE','-addext','keyUsage=critical,digitalSignature'],{timeout:10000,stdio:'pipe'})
      peers.set(name,{peerId,host:'127.0.0.1',port:server.address().port,servername:'localhost',
        certificate:await readFile(certificatePath,'utf8'),key:await readFile(keyPath,'utf8')})
    }
    if(leaseAdmission){
      const issuedAt=Math.floor(Date.now()/1000)
      const signBinding=admissionAccounts?(await import('../../packages/chain/test/research/pq-admission-executed-source.ts')).signResearchAdmissionBinding:undefined
      for(const [name,remote] of peers){
        const lease=signPqDiscoveryRecord(routingKeys.get(remote.peerId),scope,{
          kind:'lease',sequence:'1',issuedAt,expiresAt:issuedAt+600,endpoint:{host:remote.host,port:remote.port,servername:remote.servername},certificate:remote.certificate})
        leases.set(remote.peerId,lease)
        if(signBinding&&Object.hasOwn(admissionAccounts,name))admission[name]={routingId:remote.peerId,binding:signBinding(scope,admissionAccounts[name],lease,routingKeys.get(remote.peerId))}
      }
    }
    for(const [name,local] of peers){
      const routingId=local.peerId,path=join(directory,`${name}-pinned-tls.json`),config={routingId,transport:{kind:'pq-tls',pqTls:{
        identity:{certificate:local.certificate,key:local.key},listen:{host:local.host,port:local.port},
        peers:[...peers.values()].filter(peer=>peer.peerId!==routingId).map(({key,...publicPeer})=>publicPeer)
      }}}
      if(leaseAdmission){
        const leaseRoot=join(directory,`${name}-trusted-leases`),remotes=config.transport.pqTls.peers
        const policy={isTrustedPeer:(_,id)=>remotes.some(p=>p.peerId===id),authorizeEndpoint:(_,id,end)=>remotes.some(p=>p.peerId===id&&p.host===end.host&&p.port===end.port&&p.servername===end.servername)}
        const directoryStore=new PqDiscoveryDirectory(scope,await FilePqDiscoveryStore.open(leaseRoot),policy)
        for(const remote of remotes)await directoryStore.admit(leases.get(remote.peerId))
        config.leaseRoot=leaseRoot
      }
      await writeFile(path,JSON.stringify(config),{flag:'wx',mode:0o600});configs.set(name,path)
    }
    routingKeys.clear()
    await releasePorts()
    return {directory,nodes,...(admissionAccounts?{admission}:{}),add(name,env={}){
      const path=configs.get(name);if(!path)throw new Error('Unlisted native PQ fixture peer')
      const node=new RuntimeNode(join(directory,name),'',timeout,{workerEntry:'test/helpers/pq-runtime-node.js',
        env:{...env,LEOFCOIN_PQ_TEST_TLS_CONFIG:path}})
      nodes.push(node);return node
    },close}
  }catch(error){await close();throw error}
}
