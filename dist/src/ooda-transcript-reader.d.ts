import type { ActiveBranchSnapshot, CanonicalEvent, PublicOodaTranscriptReader } from "@unblocklabs/ooda-sdk";
import type { OodaTranscriptSourceDescriptor } from "./transcript-source.js";
export type OodaBranch = Omit<ActiveBranchSnapshot, "events">;
export declare class OodaTranscriptSource {
    #private;
    readonly reader: PublicOodaTranscriptReader;
    private readonly dbPath;
    private constructor();
    static open({ moduleUrl, dbPath }: OodaTranscriptSourceDescriptor): Promise<OodaTranscriptSource>;
    listSessions(): import("@unblocklabs/ooda-sdk").SessionRecord[];
    /**
     * Session-level prefilter: returns every session_id that has at least one event with `occurred_at` in `[from, through)`.
     * Strict superset of active-branch sessions in that window; returns `null` if preview DB is unavailable.
     */
    activeWindowSessionIds(from: number, through: number): Set<string> | null;
    branchMetadata(sessionId: string): OodaBranch | null;
    isCurrent(branch: OodaBranch, allowArchived?: boolean): boolean;
    /** Full active prefix, including tool calls and compactions omitted from readVisibleDelta. */
    scanBranch(branch: OodaBranch, visit: (event: CanonicalEvent) => void | false, { maxBytes, maxEvents, signal, afterSeq, allowArchived }?: {
        maxBytes?: number;
        maxEvents?: number;
        signal?: AbortSignal;
        afterSeq?: number;
        allowArchived?: boolean;
    }): "oversized" | "unreadable" | "stale" | "ready";
    /** Exact owed activity without reading any payload, including archived branches. Returns `null` if preview DB is unavailable. */
    windowActivity(branch: OodaBranch, afterSeq: number, from: number, through: number): {
        latestSeq: number;
        earliestAt: number;
        latestAt: number;
    } | null | undefined;
    /** One active metadata traversal; hydrate one matching event at a time (including an oversized single event). */
    scanWindow(branch: OodaBranch, visit: (event: CanonicalEvent) => void | false, { from, through, maxSeq, keepUserContext, maxBytes, maxEvents, signal }: {
        from: number;
        through: number;
        maxSeq?: number;
        keepUserContext?: boolean;
        maxBytes?: number;
        maxEvents?: number;
        signal?: AbortSignal;
    }): "oversized" | "unreadable" | "stale" | "ready";
    /** Stream only visible messages within the captured prefix. A forward append does not invalidate that prefix. */
    scanVisible(branch: OodaBranch, visit: (event: CanonicalEvent) => void, { maxBytes, maxEvents, signal }?: {
        maxBytes?: number;
        maxEvents?: number;
        signal?: AbortSignal;
    }): Promise<"oversized" | "unreadable" | "stale" | "ready">;
    [Symbol.dispose](): void;
}
export declare function visibleOodaEvent(event: CanonicalEvent): boolean;
/** Normalize Pi and text-only runner messages; never let payload role/identity override the canonical envelope. */
export declare function oodaMessage(event: CanonicalEvent): {
    __openclaw: {
        senderId: string;
        senderName: string | null;
        senderIdentity: {
            id: string;
            senderKind: string;
        };
    } | undefined;
    provenance?: {
        kind: string;
        sourceTool: string | null | undefined;
    } | undefined;
    toolName?: unknown;
    toolCallId?: unknown;
    content: unknown;
    role: string;
    timestamp: number;
    senderId: string | null;
    senderName: string | null;
};
export declare function oodaMessageEvent(event: CanonicalEvent): {
    message: {
        __openclaw: {
            senderId: string;
            senderName: string | null;
            senderIdentity: {
                id: string;
                senderKind: string;
            };
        } | undefined;
        provenance?: {
            kind: string;
            sourceTool: string | null | undefined;
        } | undefined;
        toolName?: unknown;
        toolCallId?: unknown;
        content: unknown;
        role: string;
        timestamp: number;
        senderId: string | null;
        senderName: string | null;
    };
    type: string;
    id: string;
    seq: number;
    timestamp: number;
    observedAt: number;
    runId: string | null;
    kind: import("@unblocklabs/ooda-sdk").CanonicalEventKind;
};
/** Supply transport fields from the durable conversation, not from model-authored content. */
export declare function oodaTranscriptEvent(event: CanonicalEvent, conversation: OodaBranch["conversation"]): {
    type: string;
    timestamp: string;
    message: {
        __openclaw: {
            runTerminal?: boolean | undefined;
            turnTainted?: boolean | undefined;
            transport: {
                channel: string;
                conversationRef: string;
                threadId: string | undefined;
            };
            senderIdentity?: {
                id: string;
                senderKind: string;
            } | {
                senderKind: string;
            } | undefined;
            senderId?: string | undefined;
            senderName?: string | null | undefined;
        };
        stopReason?: string | undefined;
        senderId: string | undefined;
        channel: string | undefined;
        model: string | undefined;
        provenance?: {
            kind: string;
            sourceTool: string | null | undefined;
        } | undefined;
        toolName?: unknown;
        toolCallId?: unknown;
        content: unknown;
        role: string;
        timestamp: number;
        senderName: string | null;
    };
    id: string;
    seq: number;
    observedAt: number;
    runId: string | null;
    kind: import("@unblocklabs/ooda-sdk").CanonicalEventKind;
};
