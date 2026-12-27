import type {PqH2Genesis} from '@leofcoin/lib/pq-h2-genesis'
import type {PqH2ConsensusSigner} from '@leofcoin/lib/pq-h2-consensus'
import type {PqH2Ledger,PqH2LedgerCommit,PqH2LedgerPreview,PqH2LedgerTip,PqH2LedgerSnapshot} from './pq-h2-ledger.js'
import type {PqH2ValidatorJournal} from './pq-h2-validator-journal.js'
export type PqH2PrivateWire=
 | {kind:'tx'|'prevote'|'precommit';bytes:Uint8Array}
 | {kind:'proposal'|'candidate';body:PqH2LedgerPreview}
 | {kind:'commit';body:PqH2LedgerCommit}
 | {kind:'tip'|'want';index:bigint;id:string}
 | {kind:'candidate-want';index:bigint;round:bigint;id:string}
export type PqH2PrivateTransport={send(account:string,bytes:Uint8Array):Promise<void>}
export declare function encodePqH2PrivateWire(genesis:PqH2Genesis,message:PqH2PrivateWire):Uint8Array
export declare function decodePqH2PrivateWire(genesis:PqH2Genesis,input:Uint8Array):PqH2PrivateWire
export declare class PqH2PrivateConsensus {
 private constructor()
 static create(genesis:PqH2Genesis,signer:PqH2ConsensusSigner,ledger:PqH2Ledger,journal:PqH2ValidatorJournal,transport:PqH2PrivateTransport):Promise<PqH2PrivateConsensus>
 start():void
 receive(from:string,input:Uint8Array):Promise<void>
 submit(bytes:Uint8Array):Promise<string>
 status():Promise<{chainId:string;account:string;tip:PqH2LedgerTip;round:bigint;step:'propose'|'prevote'|'precommit';pending:number;active:boolean;fatal:string|null;received:number;sent:number;rejected:number;failedSends:number;nilPrevotes:number;nilPrecommits:number;roundChanges:number;localCommits:number;syncCommits:number;snapshot:PqH2LedgerSnapshot}>
 close():Promise<void>
}
