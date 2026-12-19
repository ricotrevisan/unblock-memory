import { DatabaseSync } from "node:sqlite";
import { Type } from "typebox";
import { AgentTranscriptReader } from "./agent-transcript.js";
import type { ChatType } from "./config.js";
import { isSqliteBusy } from "./sqlite-busy.js";
export { isSqliteBusy };
import { classifySyntheticInput, type SyntheticInputFilterConfig } from "./synthetic-input.js";
import { type OodaTranscriptSource } from "./ooda-transcript-reader.js";
import type { TranscriptSourceDescriptor } from "./transcript-source.js";
/**
 * Transcript mechanics shared by the Captain's Log and Expectations Steward passes. Audience admission, per-pass filters
 * and malformed-event errors, session caps and message projection stay with each pass.
 */
export type TranscriptRole = "user" | "assistant";
export declare const UNSEEN_SEQUENCE = -1;
type ClassifiedInput = ReturnType<typeof classifySyntheticInput>;
/** Routine status/health acknowledgments skipped by Captain's Log and Expectations. */
export declare const ROUTINE_PING: RegExp;
/** Messages larger than a whole character budget, emitted in slices: resume `seq` at redacted-text `offset`. */
export declare const PARTIAL_MESSAGE_SCHEMA: Type.TRecord<"^.*$", Type.TObject<{
    seq: Type.TInteger;
    offset: Type.TInteger;
    /** 16-hex SHA-256 prefix of the redacted text `offset` applies to (older watermarks omit it). */
    contentHash: Type.TOptional<Type.TString>;
}>>;
/** Parses one JSON transcript event and runs `visibleTranscriptMessage` with a pass-scoped error label. */
export declare function parseTranscriptMessage(eventJson: string, injectedContext: RegExp, syntheticInput: SyntheticInputFilterConfig | undefined, label: string): {
    role: TranscriptRole;
    input: ClassifiedInput;
    eventId?: string;
} | undefined;
/** Opens the capture window no later than the watermark's last capture or missed-source resume point, never below epoch. */
export declare function captureWindowStart(startedAt: number, lookbackMinutes: number, watermark: {
    lastCapturedAtMs: number;
    resumeAtMs?: number;
}): number;
/**
 * One session of the active-window query. `provider` / `accountId` / `senderId` are selected only with `identity`.
 * `earliestAt` is the earliest timestamp among its active events past the cursor in `[from, to]`: the true minimum
 * outstanding time, which a pass that cannot consume the session must not move its capture time past.
 */
export type ActiveSessionWindow = {
    sessionId: string;
    sessionKey: string;
    chatType: ChatType;
    conversationKind: ChatType | null;
    conversationLabel: string | null;
    latestSeq: number;
    latestAt: number;
    earliestAt: number;
    nativeChannelId: unknown;
    provider?: unknown;
    accountId?: unknown;
    senderId?: unknown;
    pooled?: number;
};
/** Each listed session's transcript rewrite generation (`transcript_rewrite_watermarks.generation`, `""` when unset). */
type SessionGenerations = ReadonlyMap<string, string>;
/** A session's owed in-window activity past `seen`: what a pass must still judge (or hold capture time for). */
type OwedActivity = {
    latestSeq: number;
    latestAt: number;
    earliestAt: number;
};
/**
 * The page reader's exact rule for what a session still owes in `[from, to]` past its consumed sequence `seen`, shared
 * with the publication-boundary verifier so both agree:
 *
 * - **Hot, indexed:** active-branch events past `seen` in the window (active membership is an existence probe).
 * - **Stale:** a stale or unbuilt active index (`needs_rebuild`, or `indexed_seq` behind the newest hot row) may not list
 *   new events yet, so every hot event past `seen` in the window counts, without the membership filter.
 * - **Cold:** zero such hot rows is not "nothing new" when the host's cold archiver holds the session (the same marker
 *   `AgentTranscriptReader` reads as `cold`). Its archived events end at `last_seq` and predate both `archived_at` and
 *   the window's own last activity (the newest of `transcript_updated_at`, `ended_at`, `updated_at`; else `created_at`;
 *   else `archived_at`). A batch archiver stamps `archived_at` today on months-old sessions, so only that activity time
 *   proves an archive holds nothing in `[from, to]`. Unless the archive provably holds no unseen sequence in the window,
 *   the session is owed from the window start (its event times are unknown until it is rehydrated). Older marker
 *   schemas without those columns may hold anything.
 *
 * One primary-key range scan of `transcript_events` past `seen` per session: never a quadratic `json_each` join, and no
 * timestamp shortcut (a higher sequence can carry an earlier timestamp, so only the `[from, to]` predicate decides).
 */
export declare function owedActivityProbe(db: DatabaseSync): (sessionId: string, seen: number, from: number, to: number) => OwedActivity | undefined;
/**
 * Opens the live agent database read-only inside one snapshot transaction and lists every session with active-branch
 * events in `[from, to]` newer than its `cursor` sequence, whose chat type is not in `excludeChatTypes` (default
 * `["direct"]`), oldest activity first. Returns `empty` when no chat type remains or the database does not exist.
 *
 * The cursor is a keyed `Map` probed in JS, and each session's activity is one primary-key range scan of
 * `transcript_events` past its cursor sequence (active membership is an existence probe), so thousands of
 * already-consumed sessions cost one empty range probe each, never a quadratic `json_each` join. No timestamp shortcut:
 * a higher sequence can carry an earlier timestamp, so only the `[from, to]` predicate on each event decides.
 *
 * A configured database that does not exist returns `missing` (a pass's `sourceUnavailable` read), never a
 * certified-empty read: callers must not advance capture or sweep marks on it. A cold-archived session whose hot rows were deleted is still listed (its read
 * is `unavailable`) whenever its archive may hold unseen sequences in `[from, to]`, so it holds capture time.
 */
type WindowReader = Pick<AgentTranscriptReader, "forEachActiveEvent">;
type WindowOptions = {
    databasePath: string;
    agentId: string;
    excludeChatTypes?: readonly ChatType[];
    from: number;
    to: number;
    identity?: boolean;
    cursor?: Readonly<Record<string, number>>;
    /** Optional pass-specific key predicate skipped after recording `generations` and before probing `owed()`. */
    skipSessionKey?: (sessionKey: string) => boolean;
};
export declare function readActiveSessionWindows<T>(options: WindowOptions, empty: T, read: (windows: readonly ActiveSessionWindow[], reader: WindowReader, generations: SessionGenerations) => T, missing?: T, ooda?: OodaTranscriptSource): T;
export type SweepSnapshotInput = Pick<StewardExcerptInput, "databasePath" | "transcriptSource" | "excludeChatTypes" | "syntheticInput" | "from" | "to"> & {
    generations: ReadonlyMap<string, string>;
    consumed: Readonly<Record<string, number>>;
    automation: RegExp;
};
type FileIdentity = {
    ino: bigint;
    dev: bigint;
};
export declare function sameSweepFile(path: string, file: FileIdentity): boolean;
/** Pin the observer BEFORE the worker opens its snapshot. data_version is connection-local: never compare across
 * handles or hold a read transaction on the observer (which would hide WAL commits). The caller owns a successful
 * guard until publication; all unsuccessful paths close the observer here. */
export declare function verifySweepSnapshotUnchanged(input: SweepSnapshotInput, signal?: AbortSignal): Promise<{
    changed: Set<string>;
    close: () => void;
    stillCurrent: () => boolean;
} | undefined>;
/** Plain, structured-cloneable inputs of a pass's excerpt read (no runner, store or signal). */
export type StewardExcerptInput = {
    databasePath: string;
    agentId: string;
    excludeChatTypes?: readonly ChatType[];
    syntheticInput?: SyntheticInputFilterConfig;
    transcriptSource?: TranscriptSourceDescriptor;
    from: number;
    to: number;
    cursor: Readonly<Record<string, number>>;
    /** Partially consumed oversized messages: resume each at its redacted-text offset. */
    partial?: Readonly<Record<string, PartialMessage>>;
    /** `0` = unlimited. */
    maxSessions: number;
    maxCharsPerSession: number;
    /** Report rewrite generations (Expectations sweep pages): for these sessions and every session this read consumed. */
    watchGenerations?: readonly string[];
};
export type StewardExcerptPass = "captains-log" | "expectations";
export type TranscriptWorkerJob = {
    pass: StewardExcerptPass;
    input: StewardExcerptInput;
} | {
    pass: "sweep-snapshot";
    input: SweepSnapshotInput;
    file: FileIdentity;
};
/**
 * Resolves once every transcript worker spawned so far, including ones still terminating after an abort, has exited.
 * Shutdown awaits this so "stopped" means no steward thread still holds the agent database open.
 */
export declare function drainTranscriptWorkers(): Promise<void>;
/** Transcript worker threads spawned and not yet exited (diagnostics and tests). */
export declare function activeTranscriptWorkers(): number;
/**
 * Runs a pass's transcript read and excerpt extraction on a `worker_threads` worker with its own read-only SQLite
 * connection, so decompression and window queries never stall the gateway event loop. Abort terminates the worker
 * (tracked until it exits: see {@link drainTranscriptWorkers}). Compiled builds always run off-thread; only a source
 * (`.ts`) checkout whose harness cannot load a worker falls back to `inline`.
 */
export declare function runStewardExcerptRead<T>(pass: StewardExcerptPass, input: StewardExcerptInput, signal: AbortSignal | undefined, inline: () => T): Promise<T>;
/** A `cron` session key is an unattended run whenever the `cron_wrapper` family is filtered. */
export declare function isCronSessionKey(sessionKey: string, syntheticInput?: SyntheticInputFilterConfig): boolean;
/**
 * The host-visible text of one parsed transcript event, classified for synthetic input. Only user and assistant messages:
 * never hidden reasoning, and an explicit empty assistant display (`[]`) shows nothing even when raw content exists.
 * `undefined` for anything else, empty text, or text opening with `injectedContext`.
 */
export declare function visibleTranscriptMessage(parsed: unknown, injectedContext: RegExp, syntheticInput?: SyntheticInputFilterConfig): {
    role: TranscriptRole;
    input: ClassifiedInput;
    eventId?: string;
} | undefined;
/** Compact and detached: never the decoded row (`eventJson`), whose image or tool payloads may dwarf the visible text. */
export type SessionCandidate = {
    role: TranscriptRole;
    text: string;
    seq: number;
    createdAt: number;
    messageId?: string;
};
/**
 * `ready`: the collected candidates; `overflowAt` is the earliest timestamp of an eligible message the character budget
 * left uncollected (its text is never retained). `automated`: a trusted automation turn marks the session as our own.
 * `unavailable`: the transcript could not be read (cold, stale, unreadable, oversized).
 */
export type SessionCandidateRead = {
    kind: "ready";
    candidates: SessionCandidate[];
    overflowAt?: number;
} | {
    kind: "automated";
} | {
    kind: "unavailable";
};
/** Short identity of a message's redacted text, so a resume offset is only reused against the same text. */
export declare function partialContentHash(redacted: string): string;
/**
 * Streams one session's active branch and collects the eligible visible messages (`seq > seenSeq`, in `[from, to]`, not
 * a routine ping), tracking unattended turns from the start. With a character budget, text collection stops once the
 * collected candidates exceed it, but every remaining event is still classified: a later automation marker still
 * disqualifies the session, and the earliest uncollected eligible message is reported as `overflowAt`. (Active
 * branches are root-to-leaf paths, so active order is sequence order — the order the budget consumes.)
 */
export declare function readSessionCandidates(reader: WindowReader, sessionId: string, options: {
    seenSeq: number;
    from: number;
    to: number;
    maxChars: number;
    resume?: PartialMessage;
    classify: (eventJson: string) => ReturnType<typeof visibleTranscriptMessage>;
    automation: RegExp;
    routinePing: RegExp;
    /** Also record each candidate's Inside Out message id (computed now, while its row is in hand). */
    messageIds?: boolean;
}): SessionCandidateRead;
/**
 * The earliest timestamp a read still owes after consuming through `maxSeq`: unconsumed candidates and any budget
 * overflow. Timestamps are not sequence-ordered, so this is a true minimum, never the next sequence's time.
 */
export declare function outstandingAt(read: {
    candidates: readonly SessionCandidate[];
    overflowAt?: number;
}, maxSeq: number): number | undefined;
/**
 * The earliest in-window message still owed by the `windows` a session cap left unread (`Infinity` when every one of
 * them would be skipped anyway). Each window's `earliestAt` is exact, so capture time holds no further back than needed.
 */
export declare function earliestOwed(windows: readonly ActiveSessionWindow[], skipped: (window: ActiveSessionWindow) => boolean): number;
/**
 * A message only partly consumed under a character budget: `offset` redacted characters were already emitted.
 * `contentHash` identifies the redacted text the offset applies to; a rewritten message restarts at `0`.
 */
export type PartialMessage = {
    seq: number;
    offset: number;
    contentHash?: string;
};
/**
 * Consumes a sequence prefix of `candidates` (sorted in place by `seq`) under a per-session character budget (`0` =
 * unlimited), so the watermark never skips a message the budget excluded. Each text is redacted, then clipped to the
 * remaining budget (never below one whole code point). `maxSeq` is the last fully consumed sequence (else `seenSeq`).
 * A message larger than a whole budget is emitted in budget-sized slices across passes: `partial` names it, its resume
 * offset and its content hash, and `maxSeq` stays below it until its last slice is emitted. `resume` continues such a
 * slice when its text is unchanged. `drained` is false whenever any candidate (or any part of one) was not consumed.
 */
export declare function budgetSequencePrefix<T extends {
    text: string;
    seq: number;
}>(candidates: T[], maxChars: number, seenSeq: number, resume?: PartialMessage): {
    emitted: T[];
    maxSeq: number;
    partial?: PartialMessage;
    drained: boolean;
};
/** A redacted, human-readable channel label (`#name` when present); never for DMs or opaque native ids. */
export declare function humanChannelLabel(chatType: ChatType, rawLabel: string | null | undefined): string | undefined;
