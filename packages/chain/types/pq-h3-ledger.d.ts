import type { H3Membership,H3MembershipRoster } from '@leofcoin/lib/pq-h3-validator-admission';
import { type PqH3Genesis } from '@leofcoin/lib/pq-h3-genesis';
import { PQ_H3_PROFILE } from '@leofcoin/lib/pq-h3-profile';
export type PqH3LedgerBody = {
    block: Uint8Array;
    round: bigint;
    transactions: Uint8Array[];
};
export type PqH3LedgerCommit = PqH3LedgerBody & {
    certificate: Uint8Array;
};
export type PqH3LedgerPreview = PqH3LedgerBody & {
    proposal: Uint8Array;
};
export type PqH3LedgerTip = {
    index: bigint;
    id: string;
};
export type PqH3LedgerResult = PqH3LedgerTip & {
    transactions: number;
};
export type PqH3LedgerPreviewResult = PqH3LedgerResult & {
    round: bigint;
    parent: string;
    preview: true;
};
export type PqH3LedgerSnapshot = {
    profile: typeof PQ_H3_PROFILE;
    chainId: string;
    tip: string;
    nonces: [string, number][];
    committed: string[];
    membership?: H3Membership;
    snapshot: {
        lastBlock: {
            index: number | bigint;
            hash: string;
            previousHash: string;
        };
        states: Record<string, unknown>;
        info: Record<string, bigint>;
    };
};
export declare const MAX_H3_RECORD_BYTES: number;
/** Structural portable encoding only; finality requires independent execution. */
export declare function encodeH3LedgerRecord(genesis: PqH3Genesis, request: PqH3LedgerCommit): Uint8Array;
export declare function decodeH3LedgerRecord(genesis: PqH3Genesis, index: bigint, raw: Uint8Array): {
    tip: PqH3LedgerTip;
    input: PqH3LedgerCommit;
};
/** Exclusive native LevelDB lock and synced non-overwriting block/receipt
 * records; the actual worker is disposable and rebuilt from the exact prefix.
 * Independent anchor protects against known-prefix rollback; a malicious
 * deletion of all tail evidence cannot be detected without an outside pin. */
export declare class PqH3Ledger {
    #private;
    private constructor();
    static create(root: string, genesisBytes: Uint8Array, expectedChainId: string): Promise<PqH3Ledger>;
    static open(root: string, genesisBytes: Uint8Array, expectedChainId: string, minimumTip?: PqH3LedgerTip): Promise<PqH3Ledger>;
    get chainId(): string;
    snapshot(): Promise<PqH3LedgerSnapshot>;
    proofContextAt(height: bigint): Promise<PqH3Genesis|H3MembershipRoster>;
    tip(): Promise<PqH3LedgerTip>;
    /** Returns fresh exact canonical committed bytes for a bounded sync path. */
    record(index: bigint): Promise<PqH3LedgerCommit>;
    preview(input: PqH3LedgerPreview): Promise<PqH3LedgerPreviewResult>;
    /** Trusted local validator integration, not peer-facing callbacks. Hold
     * the ledger queue through the action, so a commit cannot race signing. */
    static withCurrentTip<T>(ledger: PqH3Ledger, action: (tip: Readonly<PqH3LedgerTip>, context: PqH3Genesis|H3MembershipRoster) => Promise<T>): Promise<T>;
    static withVerifiedPreview<T>(ledger: PqH3Ledger, input: PqH3LedgerPreview, action: (preview: Readonly<PqH3LedgerPreviewResult>, tip: Readonly<PqH3LedgerTip>, context: PqH3Genesis|H3MembershipRoster) => Promise<T>): Promise<T>;
    commit(input: PqH3LedgerCommit): Promise<PqH3LedgerResult>;
    close(): Promise<void>;
}
