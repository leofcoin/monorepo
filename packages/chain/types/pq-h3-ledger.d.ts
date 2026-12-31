import type {H3CheckpointAnchor,H3CheckpointDescriptor,h3CheckpointChunks,verifyH3CheckpointCacheBundle} from '@leofcoin/lib/pq-h3-checkpoint';
import type {H3CertifiedPayments} from '@leofcoin/lib/pq-h3-payment-registry';
import type {H3GatewayRegistry} from '@leofcoin/lib/pq-h3-gateway-access';
import type {H3PublishedContract} from '@leofcoin/lib/pq-h3-transactions';
import type {VerifiedH3Certificate} from '@leofcoin/lib/pq-h3-consensus';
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
export type PreparedH3Checkpoint=Readonly<{height:bigint;blockId:string;anchorId:string}>;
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
    contracts?: Record<string,H3PublishedContract>;
    gatewayAccess?: H3GatewayRegistry;
    payments?: H3CertifiedPayments;
    snapshot: {
        lastBlock: {
            index: number | bigint;
            hash: string;
            previousHash: string;
            timestamp?: number;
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
    prepareHistoricalCheckpoint(anchor:H3CheckpointAnchor,height:bigint):Promise<PreparedH3Checkpoint>;
    checkpointReplayAnchor(height?: bigint): Promise<H3CheckpointAnchor>;
    checkpointForPeer(): ReturnType<typeof verifyH3CheckpointCacheBundle>|undefined;
    recoveryCheckpointParent(): Promise<VerifiedH3Certificate|undefined>;
    saveCheckpoint(artifact: Uint8Array): Promise<boolean>;
    static withCheckpointSnapshot<T>(ledger:PqH3Ledger,anchor:H3CheckpointAnchor,action:(value:{descriptor:H3CheckpointDescriptor;unsigned:Uint8Array;context:H3MembershipRoster;chunks:ReturnType<typeof h3CheckpointChunks>})=>Promise<T>):Promise<T>;
    static withJournalCompaction<T>(ledger:PqH3Ledger,action:(tip:Readonly<PqH3LedgerTip>,lookup:(height:bigint)=>Promise<{height:bigint;blockId:string;rosterDigest:string|null}>)=>Promise<T>):Promise<T>;
    commit(input: PqH3LedgerCommit): Promise<PqH3LedgerResult>;
    close(): Promise<void>;
}
