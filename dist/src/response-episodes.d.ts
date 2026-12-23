import { type ResponseAuditConfig } from "./response-config.js";
import { type WorkerTracker } from "./worker-threads.js";
import { type OodaTranscriptSource } from "./ooda-transcript-reader.js";
import type { TranscriptSourceDescriptor } from "./transcript-source.js";
export declare const RESPONSE_EXTRACTOR_VERSION = 9;
type Row = {
    seq: number;
    eventJson: string;
    createdAt: number;
};
export type ResponseSession = {
    sessionId: string;
    accountId: string;
    chatType: string;
    conversationId: string;
    provider?: string;
};
type Text = {
    seq: number;
    role: "user" | "assistant";
    text: string;
};
export type ResponseEpisode = {
    id: string;
    inputHash: string;
    requiresDirectoryConfirmation?: true;
    session: ResponseSession;
    senderId: string;
    thread: string;
    timestamp: number;
    model: string;
    before: Text[];
    request: Text[];
    answer: Text[];
    feedback: Text[];
    followup: {
        status: "pending" | "complete" | "partial" | "unavailable" | "oversized";
        messages: Text[];
    };
    memorySearchCalls: number;
    contextLimited: boolean;
};
type ResponseCoverage = {
    completedResponses: number;
    eligible: number;
    noFeedback: number;
    pendingFeedback: number;
    oversized: number;
    filteredEvents: number;
};
/** Never deduce human identity from text or the user role alone. */
export declare function responseEpisodes(session: ResponseSession, rows: readonly Row[], config: ResponseAuditConfig, confirmedHumans?: ReadonlySet<string>): {
    episodes: ResponseEpisode[];
    coverage: ResponseCoverage;
};
/** Bounded, read-only active transcript snapshot; cold history is deferred, inactive branches excluded. */
export declare class ResponseTranscriptReader {
    #private;
    readonly agentId: string;
    private readonly confirmedHumans?;
    constructor(path: string, agentId: string, confirmedHumans?: ReadonlySet<string> | undefined);
    candidates(config: ResponseAuditConfig, since: number, after: string): {
        page: ResponseSession[];
        next: string | undefined;
    };
    sessions(config: ResponseAuditConfig, now: number, after?: string, signal?: AbortSignal): Promise<{
        sessions: ResponseSession[];
        oversizedSessionIds: Set<string>;
    }>;
    /** null = confirmed absent/ineligible; undefined = unavailable/over budget, never evidence of deletion. */
    read(input: ResponseSession | string, config: ResponseAuditConfig): (ReturnType<typeof responseEpisodes> & {
        revision: string;
    }) | null | undefined;
    read(input: ResponseSession | string, config: ResponseAuditConfig, previousRevision: string | undefined): (ReturnType<typeof responseEpisodes> & {
        revision: string;
    }) | {
        unchanged: true;
        revision: string;
    } | null | undefined;
    admit(session: ResponseSession | string, config: ResponseAuditConfig, since?: number, previousRevision?: string): {
        value: (ReturnType<typeof responseEpisodes> & {
            revision: string;
        }) | {
            unchanged: true;
            revision: string;
        } | null | undefined;
        unavailable?: "oversized" | "unreadable" | "cold" | "stale";
    };
    close(): void;
}
type ResponseSessions = Awaited<ReturnType<ResponseTranscriptReader["sessions"]>>;
type ResponseRead = ReturnType<ResponseTranscriptReader["read"]>;
type CandidatePage = ReturnType<ResponseTranscriptReader["candidates"]>;
type ResponseAdmission = ReturnType<ResponseTranscriptReader["admit"]>;
export type ResponseTranscriptRequest = {
    op: "sessions";
    config: ResponseAuditConfig;
    now: number;
    after: string;
} | {
    op: "candidates";
    config: ResponseAuditConfig;
    since: number;
    after: string;
} | {
    op: "admit";
    input: ResponseSession | string;
    config: ResponseAuditConfig;
    since?: number;
    previousRevision?: string;
} | {
    op: "read";
    input: ResponseSession | string;
    config: ResponseAuditConfig;
    previousRevision?: string;
};
export type ResponseTranscriptWorkerData = TranscriptSourceDescriptor & {
    confirmedHumans?: readonly string[];
};
export declare class OodaResponseTranscriptReader {
    #private;
    private readonly source;
    constructor(source: OodaTranscriptSource);
    candidates(config: ResponseAuditConfig, since: number, after: string): CandidatePage;
    sessions(config: ResponseAuditConfig, now: number, after: string): Promise<ResponseSessions>;
    admit(input: ResponseSession | string, config: ResponseAuditConfig, since?: number, previousRevision?: string): Promise<ResponseAdmission>;
}
/**
 * Response Audit's transcript access off the gateway event loop: candidate discovery and each session read run on a
 * `worker_threads` worker with its own read-only SQLite connection. A scoped audit reuses it through discovery,
 * extraction and freshness checks. Standalone calls own just one request.
 */
export declare class ResponseTranscriptSource {
    #private;
    constructor(databasePath: string, agentId: string, options?: {
        signal?: AbortSignal;
        workers?: WorkerTracker;
        reuse?: boolean;
        transcriptSource?: TranscriptSourceDescriptor;
        confirmedHumans?: ReadonlySet<string>;
    });
    sessions(config: ResponseAuditConfig, now: number, after?: string): Promise<ResponseSessions>;
    candidates(config: ResponseAuditConfig, since: number, after: string): Promise<CandidatePage>;
    admit(input: ResponseSession | string, config: ResponseAuditConfig, since?: number, previousRevision?: string): Promise<ResponseAdmission>;
    /** null = confirmed absent/ineligible; undefined = unavailable/over budget, never evidence of deletion. */
    read(input: ResponseSession | string, config: ResponseAuditConfig, previousRevision?: string): Promise<ResponseRead>;
    close(): Promise<void>;
}
export {};
