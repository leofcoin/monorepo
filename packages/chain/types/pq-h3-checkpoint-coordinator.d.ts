import type {PqH3Genesis} from '@leofcoin/lib/pq-h3-genesis';
import type {PqH3Ledger} from './pq-h3-ledger.js';
import type {PqH3ValidatorJournal} from './pq-h3-validator-journal.js';
export type H3CheckpointTransport = {accounts:()=>readonly string[];send:(account:string,bytes:Uint8Array)=>Promise<void>};
export declare class H3CheckpointCoordinator {
 static create(g:PqH3Genesis,ledger:PqH3Ledger,journal:PqH3ValidatorJournal,transport:H3CheckpointTransport,syntheticRootHeight?:bigint):Promise<H3CheckpointCoordinator|undefined>;
 finalized():Promise<void>;
 gossip():Promise<void>;
 receive(from:string,input:Uint8Array):Promise<void>;
 close():void;
}
