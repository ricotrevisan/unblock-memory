import { DatabaseSync } from "node:sqlite";
import type { ExtractionMessage, MemoryProposal, ProposalDrops } from "./extraction-model.js";
import type { SessionMetadata } from "./session-projector.js";
export type ExtractionSession = SessionMetadata & {
    chatType: Exclude<SessionMetadata["chatType"], "internal">;
    sessionKey: string;
    changedAt?: number;
    sourceRevision?: string;
};
type Checkpoint = {
    cursor: string | null;
    context: ExtractionMessage[];
    since: number;
    completeRevision: string | null;
    policyFingerprint: string | null;
};
export type ExtractedRecord = {
    id: string;
    revision: number;
    text: string;
    sessionId: string;
    observedAt: number;
    evidence: MemoryProposal["evidence"];
    metadata: ExtractionSession;
    judgment: unknown;
};
/** Proposals that reached validation and were not stored, by the first gate that stopped them. */
export type ValidationRejections = {
    invalidEvidence: number;
    stateTooLarge: number;
    supportBelowThreshold: number;
    retentionBelowThreshold: number;
    /** Both scores cleared their thresholds but the model's support choice was not `supported`. */
    notSupported: number;
    /** Accepted by the validator, then a cited message was missing from the chunk. */
    evidenceUnavailable: number;
};
/** `[supported, useful, gate]` of one judged rejection: `s` support, `r` retention, `n` not supported. */
export type RejectedScore = [supported: number, useful: number, gate: "s" | "r" | "n"];
/** Thresholds at which the report says how many threshold rejections would have passed validation. */
export declare const FUNNEL_WHAT_IF_THRESHOLDS: readonly [0.8, 0.7, 0.6, 0.5];
export type FunnelWhatIfCounts = Record<`${(typeof FUNNEL_WHAT_IF_THRESHOLDS)[number]}`, number>;
export declare const emptyWouldPassAt: () => FunnelWhatIfCounts;
/** What one committed chunk did at each stage. Counts and scores only: no transcript, quote or proposal text. */
export type ExtractionFunnel = {
    newMessages: number;
    drops: ProposalDrops;
    proposed: number;
    rejections: ValidationRejections;
    rejectedScores: RejectedScore[];
    /** Exact hypothetical validation passes computed from unrounded scores and support choice before serialization. */
    wouldPassAt?: FunnelWhatIfCounts;
    accepted: number;
};
export declare class ExtractionLeaseLostError extends Error {
    constructor();
}
export declare function extractionPolicyFingerprint(params: {
    version: string;
    historyMessages: number;
    minSupport: number;
    minRetention: number;
    /** Deprecated for immutable observations, but still hashed: the v0.15.x fingerprint shape must not change. */
    minReplacement: number;
    extractorModel?: string;
    validatorModel?: string;
}): string;
export declare function buildCompleteRevision(sourceRevision: string, policyFingerprint: string): string;
type ExtractionReportCursor = {
    observedAt: number;
    id: string;
} | {
    sessionId: string;
};
export type ExtractedKey = Pick<ExtractedRecord, "id" | "revision" | "metadata">;
/**
 * Search hot path: one read-only connection, no DDL and no writable open. A store the worker never initialized
 * (missing file or table) reads as empty. `readExtractedKeys` returns only the allowlist columns (`id`, `revision`, metadata).
 */
export declare function readExtractedRecords(path: string, options?: {
    paths?: readonly string[];
    busyTimeoutMs?: number;
}): ExtractedRecord[];
export declare function readExtractedKeys(path: string, options?: {
    paths?: readonly string[];
    busyTimeoutMs?: number;
}): ExtractedKey[];
/** Constant-size identity of the active publication input, changed atomically with the facts. */
export declare function readExtractedRevision(source: string | DatabaseSync): string | undefined;
/** A synthetic generation key preserves the full revision without changing the snapshot/storage format. */
export declare const extractedRevisionGenerationKey: (revision: string) => string;
export declare function parseExtractionReportCursor(cursor: string): ExtractionReportCursor;
export declare function extractionReport(db: DatabaseSync, limit?: number, cursor?: string): {
    funnel: {
        rejectedScores?: {
            judged: number;
            supported: {
                min: number;
                median: number;
                max: number;
            };
            useful: {
                min: number;
                median: number;
                max: number;
            };
            wouldPassAt: FunnelWhatIfCounts;
        } | undefined;
        since: string;
        until: string;
        retentionDays: number;
        chunks: number;
        sessions: number;
        newMessages: number;
        returned: number;
        dropped: {
            nullAnswer: number;
            blank: number;
            lowConfidence: number;
            unmappedQuote: number;
            evidenceLimits: number;
            noNewEvidence: number;
            duplicate: number;
            overCap: number;
        };
        proposed: number;
        rejected: ValidationRejections;
        accepted: number;
        written: number;
    };
    memories: ExtractedRecord[];
    sessions: Record<string, import("node:sqlite").SQLOutputValue>[];
} | {
    funnel?: undefined;
    memories: ExtractedRecord[];
    sessions: Record<string, import("node:sqlite").SQLOutputValue>[];
} | {
    status: string;
};
export declare class ExtractionStore {
    readonly db: DatabaseSync;
    constructor(path: string);
    close(): void;
    liveSince(): number;
    claim(scheduled: boolean, intervalMs: number): string | undefined;
    renew(owner: string, options?: {
        busyTimeoutMs?: number;
    }): void;
    release(owner: string): void;
    readCheckpoint(sessionId: string): (Checkpoint & {
        error: string | null;
    }) | undefined;
    /** Active facts survive replay, so their source proofs must survive rewinding the scan. */
    fencesToVerify(sessionId: string, scan: boolean, since?: number, policyFingerprint?: string): {
        retained: string[];
        beforeRead: string[];
    } | null;
    /**
     * Read-only twin of `checkpoint()` for an already-complete session: true only when `checkpoint()` would
     * neither write (no metadata change, no backfill/replay/adopt-policy) nor return a different completion,
     * and this owner still holds the lease. Anything else falls through to the write path.
     */
    isUnchangedSession(session: ExtractionSession, owner: string, expectedCompleteRevision: string, policyFingerprint: string, since?: number): boolean;
    checkpoint(session: ExtractionSession, owner: string, since?: number, policyFingerprint?: string): Checkpoint;
    records(sessionId?: string, paths?: readonly string[]): ExtractedRecord[];
    reset(sessionId: string, cursor: string | null, owner: string, policyFingerprint?: string): void;
    private assertCheckpointFenced;
    completeEmpty(params: {
        sessionId: string;
        expected: string | null;
        owner: string;
        completeRevision?: string;
        policyFingerprint?: string;
    }): void;
    commit(params: {
        session: ExtractionSession;
        expected: string | null;
        cursor: string;
        context: ExtractionMessage[];
        accepted: {
            proposal: MemoryProposal;
            observedAt: number;
            judgment: unknown;
        }[];
        owner: string;
        version: string;
        replayedFences?: readonly string[];
        completeRevision?: string;
        policyFingerprint?: string;
        /** Stage counts for this chunk, stored with the checkpoint so a failed or retried chunk is never counted twice. */
        funnel?: ExtractionFunnel;
    }): number;
    markVerified(sessionId: string, owner: string): void;
    error(sessionId: string, code: string, owner: string): void;
    report(): {
        funnel?: {
            rejectedScores?: {
                judged: number;
                supported: {
                    min: number;
                    median: number;
                    max: number;
                };
                useful: {
                    min: number;
                    median: number;
                    max: number;
                };
                wouldPassAt: FunnelWhatIfCounts;
            } | undefined;
            since: string;
            until: string;
            retentionDays: number;
            chunks: number;
            sessions: number;
            newMessages: number;
            returned: number;
            dropped: {
                nullAnswer: number;
                blank: number;
                lowConfidence: number;
                unmappedQuote: number;
                evidenceLimits: number;
                noNewEvidence: number;
                duplicate: number;
                overCap: number;
            };
            proposed: number;
            rejected: ValidationRejections;
            accepted: number;
            written: number;
        } | undefined;
        memories: ExtractedRecord[];
        sessions: Record<string, import("node:sqlite").SQLOutputValue>[];
    };
}
export {};
