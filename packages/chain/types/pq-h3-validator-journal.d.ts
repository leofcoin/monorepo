import type {H3CheckpointAnchor,H3CheckpointDescriptor,H3CheckpointSignature,h3CheckpointChunks} from '@leofcoin/lib/pq-h3-checkpoint';
import { type H3ProofSigner } from '@leofcoin/lib/pq-h3-consensus';
import { PqH3Ledger, type PqH3LedgerBody, type PqH3LedgerPreview,type PreparedH3Checkpoint } from './pq-h3-ledger.js';
export type PqH3JournalPhase = 'proposal' | 'prevote' | 'precommit';
export type PqH3PhaseEvidence = {
    kind: 'prevote' | 'precommit';
    bytes: Uint8Array;
};
export type PqH3JournalState = {
    height: bigint;
    parent: string;
    round: bigint;
    validator: string;
    locked: Uint8Array | null;
    valid: Uint8Array | null;
};
/** A validator must own one journal root per chain/account. An independent
 * cloned key/root remains an operational risk. Never exposes raw signing. */
export declare class PqH3ValidatorJournal {
    #private;
    private constructor();
    static create(root: string, genesisBytes: Uint8Array, chainId: string, validator: string, signer: H3ProofSigner, ledger: PqH3Ledger): Promise<PqH3ValidatorJournal>;
    static open(root: string, genesisBytes: Uint8Array, chainId: string, validator: string, signer: H3ProofSigner, ledger: PqH3Ledger): Promise<PqH3ValidatorJournal>;
    state(): Promise<PqH3JournalState>;
    /** Recover an unfinished local coordinate without guessing its value. */
    decision(kind: PqH3JournalPhase, round: bigint): Promise<{
        parent: string;
        kind: PqH3JournalPhase;
        hasWire: boolean;
        index: bigint;
        round: bigint;
        blockId: string;
    } | undefined>;
    outgoing(kind: PqH3JournalPhase, round: bigint): Promise<Uint8Array<ArrayBuffer> | undefined>;
    /** Exact archived body for a current-height local valid value or
     * interrupted proposal. Never substitutes missing transaction bytes. */
    candidateBody(id: string, round: bigint): Promise<PqH3LedgerBody>;
    candidate(id: string, round: bigint): Promise<PqH3LedgerPreview>;
    /** f+1 independently verified higher-round phase messages, never a lone
     * proposal or unauthenticated round number. */
    catchUp(round: bigint, evidence: readonly PqH3PhaseEvidence[]): Promise<bigint>;
    /** Local driver calls only after its precommit timeout, armed by quorum. */
    advanceAfterPrecommit(evidence: readonly PqH3PhaseEvidence[]): Promise<bigint>;
    rememberValid(input: PqH3LedgerPreview, proofBytes: Uint8Array): Promise<PqH3JournalState>;
    /** Propose local new block or the exact recovered valid value. Signature
     * stays local until actual execution preview and synced wire succeed. */
    propose(input: PqH3LedgerBody): Promise<Uint8Array<ArrayBuffer>>;
    prevote(input: PqH3LedgerPreview): Promise<Uint8Array<ArrayBuffer>>;
    precommit(input: PqH3LedgerPreview, proofBytes: Uint8Array): Promise<Uint8Array<ArrayBuffer>>;
    /** Local driver invokes after its propose timeout. No lock is removed. */
    prevoteNil(): Promise<Uint8Array<ArrayBuffer>>;
    /** Local driver invokes after its quorum-armed prevote timeout. */
    precommitNil(evidence: readonly PqH3PhaseEvidence[]): Promise<Uint8Array<ArrayBuffer>>;
    signCheckpoint(anchor:H3CheckpointAnchor,prepared?:PreparedH3Checkpoint):Promise<{descriptor:H3CheckpointDescriptor;signature:H3CheckpointSignature;chunks:ReturnType<typeof h3CheckpointChunks>}>;
    compactFinalized(height:bigint):Promise<{floor:{height:bigint;blockId:string;rosterDigest:string|null};deleted:number;syncBatches:number}>;
    reclaimFinalizedDisk():Promise<void>;
    close(): Promise<void>;
}
