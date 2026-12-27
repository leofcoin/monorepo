import type {PqH2Ledger,PqH2LedgerBody,PqH2LedgerPreview} from './pq-h2-ledger.js'
import type {PqH2ConsensusSigner} from '@leofcoin/lib/pq-h2-consensus'
export type PqH2JournalPhase='proposal'|'prevote'|'precommit'
export type PqH2PhaseEvidence={kind:'prevote'|'precommit';bytes:Uint8Array}
export type PqH2JournalState={height:bigint;parent:string;round:bigint;validator:string;locked:Uint8Array|null;valid:Uint8Array|null}
export declare class PqH2ValidatorJournal {
 private constructor()
 static create(root:string,genesisBytes:Uint8Array,chainId:string,validator:string,signer:PqH2ConsensusSigner,ledger:PqH2Ledger):Promise<PqH2ValidatorJournal>
 static open(root:string,genesisBytes:Uint8Array,chainId:string,validator:string,signer:PqH2ConsensusSigner,ledger:PqH2Ledger):Promise<PqH2ValidatorJournal>
 state():Promise<PqH2JournalState>
 candidateBody(id:string,round:bigint):Promise<PqH2LedgerBody>
 candidate(id:string,round:bigint):Promise<PqH2LedgerPreview>
 decision(kind:PqH2JournalPhase,round:bigint):Promise<{index:bigint;round:bigint;blockId:string;parent:string;kind:PqH2JournalPhase;hasWire:boolean}|undefined>
 outgoing(kind:PqH2JournalPhase,round:bigint):Promise<Uint8Array|undefined>
 catchUp(round:bigint,evidence:readonly PqH2PhaseEvidence[]):Promise<bigint>
 advanceAfterPrecommit(evidence:readonly PqH2PhaseEvidence[]):Promise<bigint>
 rememberValid(input:PqH2LedgerPreview,proofBytes:Uint8Array):Promise<PqH2JournalState>
 propose(input:PqH2LedgerBody):Promise<Uint8Array>
 prevote(input:PqH2LedgerPreview):Promise<Uint8Array>
 precommit(input:PqH2LedgerPreview,proofBytes:Uint8Array):Promise<Uint8Array>
 prevoteNil():Promise<Uint8Array>
 precommitNil(evidence:readonly PqH2PhaseEvidence[]):Promise<Uint8Array>
 close():Promise<void>
}
