import type { ChatType } from "./config.js";
import { type OodaBranch } from "./ooda-transcript-reader.js";
import type { OodaTranscriptSourceDescriptor } from "./transcript-source.js";
type Access = {
    databasePath: string;
    agentId: string;
    databaseAgentId?: string;
    allowedChatTypes: readonly ChatType[];
    callerSessionId?: string;
    callerSessionKey?: string;
    sessionVisible?: (row: {
        key: string;
        requesterKey?: string;
    }) => boolean;
    includeAutomation?: boolean;
};
type OodaAccess = Omit<Access, "databasePath" | "sessionVisible"> & {
    transcriptSource: OodaTranscriptSourceDescriptor;
    signal?: AbortSignal;
    conversationVisible?: (conversation: OodaBranch["conversation"]) => boolean;
    windowVisible?: (window: OodaBranch) => boolean;
};
export type EventAccess = Access | OodaAccess;
type Filters = {
    channel?: string;
    chatType?: ChatType;
    since?: string;
    until?: string;
};
type Page = {
    limit?: number;
    offset?: number;
};
type Role = "user" | "assistant";
type Unavailable = {
    status: "unavailable";
    reason: string;
};
export declare function listEventSessions(input: Access & Filters & Page & {
    nameContains?: string;
}): Unavailable | {
    status: "ok";
    sessions: {
        sessionId: string;
        sessionKey: string | null;
        displayName: string | null;
        channel: string | null;
        chatType: ChatType | null;
        startedAt: number;
        updatedAt: number;
        activeEventCount: number;
        isCold: boolean;
    }[];
    total: number;
    hasMore: boolean;
};
export declare function searchEventTranscripts(input: Access & Filters & Page & {
    sessionId?: string;
    query: string;
    role?: Role;
    sort?: "relevance" | "newest" | "oldest";
    maxExcerptChars?: number;
    signal?: AbortSignal;
}, options?: {
    diagnostics?: boolean;
    /** Check `signal` and yield to the event loop every N scanned rows (`eventsTools.yieldEveryRows`; `0` = never). */
    yieldEveryRows?: number;
    /** Candidate texts matched per scratch FTS5 query (`eventsTools.matchBatchRows`; `0` = all at the end of the scan). */
    matchBatchRows?: number;
}): Promise<Unavailable | {
    status: "unavailable";
    reason: string;
} | {
    diagnostics?: {
        planKind: "fts_prefilter" | "active_scan";
        skipCountMs: number;
        matchMs: number;
        decodeVerifyMs: number;
        authorizedRawCount: number;
        visibleCount: number;
    } | undefined;
    status: "ok";
    hits: {
        messageId: string | null;
        snippet: string;
        channel: string | null;
        chatType: ChatType | null;
        displayName: string | null;
        role: Role;
        sessionId: string;
        timestamp: number;
        score: number;
    }[];
    totalMatched: number;
    hasMore: boolean;
    queryMode: "fts5" | "literal_fallback";
    skipped: {
        cold: number;
        stale: number;
    };
    reason?: undefined;
}>;
type ReadEvent = {
    seq: number;
    activePosition: number;
    messageId: string | null;
    timestamp: number;
    role: Role | "toolResult";
    text?: string;
    toolName?: string;
    toolCallId?: string;
    toolCalls?: {
        toolName: string;
        args?: string;
        toolCallId?: string;
    }[];
    truncated?: true;
};
export declare function readSessionEvents(input: Access & {
    sessionId: string;
    fromSeq?: number;
    toSeq?: number;
    aroundMessageId?: string;
    radius?: number;
    fromPosition?: number;
    toPosition?: number;
    limit?: number;
    includeTools?: boolean;
    maxChars?: number;
    maxEvents?: number;
}): Unavailable | {
    status: "not_found";
    events?: undefined;
    truncated?: undefined;
    range?: undefined;
    activeRange?: undefined;
    totalActiveEvents?: undefined;
} | {
    status: "cold" | "oversized" | "unreadable" | "stale";
    events?: undefined;
    truncated?: undefined;
    range?: undefined;
    activeRange?: undefined;
    totalActiveEvents?: undefined;
} | {
    status: "anchor_not_found";
    events?: undefined;
    truncated?: undefined;
    range?: undefined;
    activeRange?: undefined;
    totalActiveEvents?: undefined;
} | {
    status: "ok";
    events: ReadEvent[];
    truncated: boolean;
    range: {
        fromSeq: number | null;
        toSeq: number | null;
    };
    activeRange: {
        fromPosition: number | null;
        toPosition: number | null;
    };
    totalActiveEvents: number;
};
type OodaSearch = OodaAccess & Omit<Parameters<typeof searchEventTranscripts>[0], keyof Access>;
type OodaRead = OodaAccess & Pick<Parameters<typeof readSessionEvents>[0], "sessionId" | "fromSeq" | "toSeq" | "aroundMessageId" | "radius" | "fromPosition" | "toPosition" | "limit" | "includeTools" | "maxChars" | "maxEvents">;
export declare function listOodaEventSessions(input: OodaAccess & Filters & Page & {
    nameContains?: string;
}): Promise<Unavailable | {
    status: "ok";
    sessions: {
        sessionId: string;
        sessionKey: string | null;
        displayName: string | null;
        channel: string | null;
        chatType: import("@unblocklabs/ooda-sdk").ChatType;
        accountId: string | null;
        threadId: string | null;
        conversationId: string;
        startedAt: number;
        updatedAt: number;
        activeEventCount: number | null;
        isCold: boolean;
        rewriteGeneration: string;
        maxSeq: number;
    }[];
    total: number;
    hasMore: boolean;
}>;
export declare function searchOodaEventTranscripts(input: OodaSearch, options?: {
    /** Candidate texts matched per scratch FTS5 query (`eventsTools.matchBatchRows`; `0` = all at the end of each session). */
    matchBatchRows?: number;
}): Promise<Unavailable | {
    status: "ok";
    hits: (Omit<{
        sessionId: string;
        messageId: string | null;
        seq: number;
        role: Role;
        timestamp: number;
        observedAt: number;
        channel: string | null;
        chatType: ChatType;
        threadId: string | null;
        rewriteGeneration: string;
        senderId: string | null;
        displayName: string | null;
        text: string;
    }, "text"> & {
        score: number;
        snippet: string;
    })[];
    totalMatched: number;
    hasMore: boolean;
    queryMode: "fts5" | "literal_fallback";
    skipped: {
        cold: number;
        stale: number;
    };
}>;
export declare function readOodaSessionEvents(input: OodaRead): Promise<Unavailable | {
    status: "not_found";
    events?: undefined;
    range?: undefined;
    activeRange?: undefined;
    truncated?: undefined;
    totalActiveEvents?: undefined;
    chatType?: undefined;
    channel?: undefined;
    threadId?: undefined;
    rewriteGeneration?: undefined;
} | {
    status: "cold";
    events?: undefined;
    range?: undefined;
    activeRange?: undefined;
    truncated?: undefined;
    totalActiveEvents?: undefined;
    chatType?: undefined;
    channel?: undefined;
    threadId?: undefined;
    rewriteGeneration?: undefined;
} | {
    status: "stale" | "anchor_not_found";
    events?: undefined;
    range?: undefined;
    activeRange?: undefined;
    truncated?: undefined;
    totalActiveEvents?: undefined;
    chatType?: undefined;
    channel?: undefined;
    threadId?: undefined;
    rewriteGeneration?: undefined;
} | {
    status: "ok";
    events: {
        seq: number;
        activePosition: number | null;
        messageId: string | null;
        timestamp: number;
        observedAt: number;
        senderId: string | null;
        kind: import("@unblocklabs/ooda-sdk").CanonicalEventKind;
        truncated?: boolean | undefined;
        text?: string | undefined;
        role: Role | "toolResult";
        toolCallId?: string | undefined;
        toolName?: string | undefined;
        toolCalls?: {
            toolName: string;
            args?: string;
            toolCallId?: string;
        }[] | undefined;
    }[];
    range: {
        fromSeq: number | null;
        toSeq: number | null;
    };
    activeRange: {
        fromPosition: number | null;
        toPosition: number | null;
    };
    truncated: boolean;
    totalActiveEvents: number | null;
    chatType: import("@unblocklabs/ooda-sdk").ChatType;
    channel: string;
    threadId: string | null;
    rewriteGeneration: string;
}>;
export {};
