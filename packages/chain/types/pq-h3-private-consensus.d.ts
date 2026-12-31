import { type PqH3Genesis } from '@leofcoin/lib/pq-h3-genesis';
import { type H3ProofSigner } from '@leofcoin/lib/pq-h3-consensus';
import { PqH3Ledger, type PqH3LedgerCommit, type PqH3LedgerPreview } from './pq-h3-ledger.js';
import { PqH3ValidatorJournal } from './pq-h3-validator-journal.js';
export type PqH3PrivateWire = {
    kind: 'tx' | 'prevote' | 'precommit' | 'checkpoint';
    bytes: Uint8Array;
} | {
    kind: 'proposal' | 'candidate';
    body: PqH3LedgerPreview;
} | {
    kind: 'commit';
    body: PqH3LedgerCommit;
} | {
    kind: 'tip' | 'want';
    index: bigint;
    id: string;
} | {
    kind: 'candidate-want';
    index: bigint;
    round: bigint;
    id: string;
};
export declare function encodePqH3PrivateWire(genesis: PqH3Genesis, message: PqH3PrivateWire): Uint8Array;
export declare function decodePqH3PrivateWire(genesis: PqH3Genesis, input: Uint8Array): PqH3PrivateWire;
export type PqH3PrivateTransport = {
    send(account: string, bytes: Uint8Array): Promise<void>;
    peerAccounts?: readonly string[];
    authenticatedAccounts?: () => readonly string[];
    checkpoint?:{finalized():Promise<void>;gossip():Promise<void>;receive(from:string,bytes:Uint8Array):Promise<void>};
};
type Phase = 'propose' | 'prevote' | 'precommit';
/** No externally supplied round transition, checkpoint, quorum or private
 * key sharing. Trusted transport adapter is deliberately separate so the
 * fixture can use real pinned native TLS without importing legacy Node. */
export declare class PqH3PrivateConsensus {
    #private;
    private constructor();
    static create(genesis: PqH3Genesis, signer: H3ProofSigner, ledger: PqH3Ledger, journal: PqH3ValidatorJournal, transport: PqH3PrivateTransport): Promise<PqH3PrivateConsensus>;
    submit(bytes: Uint8Array): Promise<string>;
    start(): void;
    receive(from: string, input: Uint8Array): Promise<void>;
    attestCurrentTip<T>(index:bigint,id:string,prove:()=>Promise<T>):Promise<T>;
    status(): Promise<{
        chainId: string;
        account: string;
        tip: import("./pq-h3-ledger.js").PqH3LedgerTip;
        round: bigint;
        step: Phase;
        pending: number;
        active: boolean;
        validatorActive?: boolean;
        fatal: string | null;
        received: number;
        sent: number;
        rejected: number;
        failedSends: number;
        nilPrevotes: number;
        nilPrecommits: number;
        roundChanges: number;
        localCommits: number;
        syncCommits: number;
        snapshot: import("./pq-h3-ledger.js").PqH3LedgerSnapshot;
    }>;
    close(): Promise<void>;
}
export {};
