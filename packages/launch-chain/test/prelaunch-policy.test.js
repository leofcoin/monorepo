import assert from 'node:assert/strict'
import test from 'node:test'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import launch from '../exports/index.js'

const run = promisify(execFile)
const blocked = /mainnet is not launched/i

test('all public launcher modes reject the prelaunch mainnet or unqualified alias before endpoint probes', async () => {
  // Empty endpoint lists prove that no real URL/socket is needed for this regression.
  for (const network of ['leofcoin:mainnet','leofcoin:MAINNET','mainnet','leofcoin'])
    await assert.rejects(launch({network,mode:'remote',http:[],ws:[]}), blocked)
  await assert.rejects(launch({network:'leofcoin:peach',networkVersion:'mainnet',mode:'remote',http:[],ws:[]}),blocked)
})

test('CLI rejects a prelaunch mainnet option before reading even a nonexistent password file', async t => {
  const dir=await mkdtemp(join(tmpdir(),'lfc-cli-prelaunch-'));t.after(()=>rm(dir,{recursive:true,force:true}))
  const cli=fileURLToPath(new URL('../exports/cli.js',import.meta.url))
  for(const network of ['leofcoin:mainnet','mainnet','leofcoin'])
    await assert.rejects(run(process.execPath,[cli,'node','--network',network,'--password-file',join(dir,'not-a-real-password')]),error=>{
      assert.match(error.stderr,blocked);assert.doesNotMatch(error.stderr,/ENOENT/);return true
    })
})
