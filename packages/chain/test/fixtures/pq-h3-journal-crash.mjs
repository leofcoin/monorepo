/** Synthetic process interruption fixture; no secret key ever enters it. */
import assert from 'node:assert/strict'
import {readFile,realpath,lstat} from 'node:fs/promises'
import {dirname,basename,relative,sep,isAbsolute} from 'node:path'
import {tmpdir} from 'node:os'
import {decodeValue} from '@leofcoin/binary'
import {PqH3Ledger} from '@leofcoin/chain/pq-h3-ledger'
import {PqH3ValidatorJournal} from '@leofcoin/chain/pq-h3-validator-journal'
const [ledgerRoot,journalRoot,path]=process.argv.slice(2)
const base=await realpath(dirname(ledgerRoot)),rel=relative(await realpath(tmpdir()),base)
assert(rel.startsWith('lfc-h3-signing-journal-')&&!rel.includes(sep)&&!isAbsolute(rel))
assert.equal(await realpath(dirname(journalRoot)),base);assert.equal(await realpath(dirname(path)),base)
assert(/^ledger-[0-3]$/.test(basename(ledgerRoot))&&/^journal-[0-3]$/.test(basename(journalRoot)))
assert.equal(basename(path),'synthetic-crash-request.bin')
assert.equal(await realpath(path),path);assert((await lstat(path)).size<=512*1024)
const p=decodeValue(await readFile(path),{maxBytes:512*1024})
const ledger=await PqH3Ledger.open(ledgerRoot,p.artifact,p.chainId,p.anchor)
const signer={network:'leofcoin:pq-research-h3',scheme:'ML-DSA-87:pure:h3-research:v1',chainId:p.chainId,selectedAccount:p.validator,locked:false,
 signPreimage(){process.stdout.write('RESERVED\n');return new Promise(()=>{})}}
const journal=await PqH3ValidatorJournal.open(journalRoot,p.artifact,p.chainId,p.validator,signer,ledger)
setInterval(()=>{},1000)
await journal.prevote(p.preview)
