import { type TranscriptReadLimits } from "./agent-transcript.js";
import type { ChatType } from "./config.js";
import { createSessionProjector, type SessionMetadata, type SessionProjectionInput } from "./session-projector.js";
import { type IndexedSession, type ManifestSource, type SessionManifest } from "./session-sync-state.js";
import { createWorkerTracker, type WorkerTracker } from "./worker-threads.js";
import type { TranscriptSourceDescriptor } from "./transcript-source.js";
/** v11: Assistant analysis-channel messages and raw pre-override drafts are suppressed, so v10 documents must reproject on upgrade. */
export declare const PROJECTOR_VERSION = 11;
export type SessionSyncResult = {
    scanned: number;
    unchanged: number;
    updated: number;
    removed: number;
    skipped: number;
    failed: number;
    embedded: number;
    lastSuccessfulSyncAt?: number;
    lastCheckedAt?: number;
    lastIndexedAt?: number;
    skipReason?: "no_changes" | "no_indexable_changes";
    diagnostics?: SessionSyncDiagnostics;
};
/**
 * Why a window could not be read this run (`error` = the read threw). `cold` counts every host-archived window in the
 * snapshot: archival is normal lifecycle, so those windows keep their documents (or stay skipped) without failing.
 */
type TranscriptUnavailableReason = "cold" | "oversized" | "unreadable" | "stale" | "error";
type SessionSyncDiagnostics = NonNullable<SessionProjectionInput["diagnostics"]> & {
    /** Unreadable windows by exact reason (all but `cold` failed); omitted when every window was readable. */
    unavailable?: Partial<Record<TranscriptUnavailableReason, number>>;
};
type WindowRow = {
    sessionId: string;
    chatType: ChatType;
    provider: string | null;
    accountId: string | null;
    conversationId: string | null;
    label: string | null;
    startedAt: number;
    sourceGeneration: string | null;
    maxSeq: number | null;
    activeEventCount: number;
    /** `0` while hot, else the archive identity (see {@link AgentTranscriptReader.coldMarkerSql}). */
    cold: number | string;
    threadId?: string;
};
type Projector = ReturnType<typeof createSessionProjector>;
type Projection = ReturnType<Projector["finish"]>;
type ProjectionDiagnostics = NonNullable<SessionProjectionInput["diagnostics"]>;
/**
 * One snapshot window and what the snapshot learned about its transcript:
 * - `unchanged`: provably identical to the previous manifest entry, so never read;
 * - `needs-read`: changed, but a metadata-only snapshot did not read it;
 * - `ready`: changed and streamed straight through the projector (raw rows are never retained): `events` counts the
 *   rows, `projection` is the compact document (`undefined` = nothing indexable, `"error"` = the projector rejected a
 *   row), and `diagnostics` are this window's counters (merged only when the projection succeeds);
 * - `unavailable`: changed, but cold, stale, unreadable or oversized (`reason`).
 * `documentPath` is the resolved path: the window's previously indexed path when it is still collision-free (so issued
 * `qmd://` citations survive path-scheme upgrades), else the current {@link sessionDocumentPath}.
 */
export type SnapshotWindow = {
    row: WindowRow;
    sourceFingerprint: string;
    documentPath: string;
    transcript: {
        state: "unchanged" | "needs-read";
    } | {
        state: "unavailable";
        reason: TranscriptUnavailableReason;
    } | {
        state: "ready";
        events: number;
        projection: Projection | "error";
        diagnostics: ProjectionDiagnostics;
    };
};
type ProjectionOptions = {
    databasePath: string;
    transcriptSource?: TranscriptSourceDescriptor;
    agentId: string;
    agentName: string;
    timezone: string;
    chatTypes: readonly ChatType[];
    includeAutomation?: boolean;
    maxAgeDays?: number;
    syntheticInput?: SessionProjectionInput["syntheticInput"];
};
/** A projected session document: QMD stores it directly; nothing is written to disk. */
type SessionDocument = {
    path: string;
    content: string;
    createdAt: string;
    modifiedAt: string;
};
/** QMD projected-collection adapter for the sessions collection. */
export type SessionIndex = {
    /** Latest committed collection generation (QMD bumps it on every document change). */
    generation(): Promise<number>;
    upsert(document: SessionDocument): Promise<boolean>;
    retract(path: string): Promise<boolean>;
    /**
     * Reconcile the complete desired set atomically; returns the number of changed documents and the generation it
     * committed (its transactional receipt: cleanup may bump the generation even when no document changed).
     */
    replace(documents: readonly SessionDocument[], signal?: AbortSignal, expectedGeneration?: number): Promise<{
        changed: number;
        generation: number;
    } | undefined>;
    /** Paths of every active document in the collection (for a partial reconcile's explicit stray sweep). */
    activePaths(): Promise<readonly string[]>;
    /**
     * Embed pending chunks; returns the number of chunks embedded. Implementations re-run `fence` (lease probe; throws
     * when lost) and re-check `signal` after any awaited maintenance and immediately before mutating the index.
     */
    embed(options?: {
        signal?: AbortSignal;
        fence?: () => void;
    }): Promise<number>;
    ready(): Promise<boolean>;
    /** Admit only the prepared commit, never the worker snapshot, to the index's write queue. */
    commit?<T>(apply: () => Promise<T>): Promise<T>;
    /** Serialize the prepared batch with other index writers while allowing reads during maintenance. */
    writeBatch?<T>(apply: () => Promise<T>): Promise<T>;
    /** Fence one durable purge obligation around all document mutations in this batch. */
    mutateBatch?(mode: "removed" | "superseded", apply: () => Promise<number | undefined>): Promise<number | undefined>;
    /** Index file whose stat fingerprint certifies the no-store quiet check. */
    path?: string;
};
/** Durable manifest storage (SQLite); `write` may be fenced by the caller's WorkStore claim. */
export type SessionManifestStore = {
    manifestSource?: ManifestSource;
    revision?(): number;
    read(): SessionManifest;
    write(manifest: SessionManifest): void;
};
/** Only stores without a persisted manifest send this slice across the worker boundary. */
type SnapshotManifest = Pick<SessionManifest, "projectionKey" | "ignoredSessions" | "failedSessions" | "coldSessions" | "preservedSessionPaths" | "generation" | "indexSignature" | "lastSuccessfulSyncAt" | "lastIndexedAt"> & {
    sessions: Record<string, Pick<IndexedSession, "documentPath" | "projectionKey" | "sourceFingerprint" | "projectorVersion">>;
};
type SnapshotOptions = {
    databasePath: string;
    transcriptSource?: TranscriptSourceDescriptor;
    agentId: string;
    chatTypes: readonly ChatType[];
    includeAutomation?: boolean;
    maxAgeDays?: number;
    retentionAsOfMs?: number;
    force: boolean;
    currentProjectionKey: string;
    /** Per-session read limits (`0` = unlimited, the default). */
    limits?: TranscriptReadLimits;
    /** Streams changed windows through the projector; omitted = metadata-only (changed windows are `needs-read`). */
    projection?: Pick<ProjectionOptions, "agentName" | "timezone" | "syntheticInput">;
};
type ResolvedSnapshot = SnapshotOptions & {
    previousManifest: SnapshotManifest;
};
type ManifestInput = {
    manifestSource: ManifestSource;
} | {
    previousManifest: SnapshotManifest;
};
export type SnapshotRequest = SnapshotOptions & ManifestInput & ({
    mode: "unchanged-check";
    indexSignature: string;
} | {
    mode?: undefined;
});
/**
 * Hands every snapshot window to `consume` inside one read-only snapshot transaction. Rows stream one at a time into
 * the window's projector and are discarded at once, so even a ~100 MB transcript needs only its compact projection
 * resident. Runs on the `session-sync-worker` thread (see {@link streamSnapshot}).
 */
export declare function readSnapshot(params: ResolvedSnapshot, consume: (window: SnapshotWindow) => boolean | void): void | Promise<void>;
/** One runtime's session-sync worker threads, each tracked from spawn until its thread has actually exited. */
export type SessionSyncWorkerTracker = WorkerTracker;
export declare const createSessionSyncWorkerTracker: typeof createWorkerTracker;
/** Tracker for direct callers outside a runtime (each runtime owns its own). */
export declare const defaultSessionSyncWorkers: {
    admit(): void;
    fence(reason: string): void;
    unfence(): void;
    track(exited: Promise<void>, cancel?: (reason: Error) => void): void;
    readonly size: number;
    drain(): Promise<void>;
};
/** `session-sync-worker` `workerData`: the pass, plus a 4-byte ack slot the parent advances per consumed window. */
export type SnapshotWorkerData = {
    request: SnapshotRequest;
    control: SharedArrayBuffer;
};
export declare function runWorkerSnapshot(request: SnapshotRequest, consume: (window: SnapshotWindow) => boolean | void): Promise<{
    scanned: number;
    lastSuccessfulSyncAt: number;
    lastIndexedAt: number | undefined;
} | null | undefined>;
/**
 * Quiet check without opening QMD: proves nothing changed since the last certified sync. Requires a manifest
 * produced by the projected-collection pipeline (a legacy import always reconciles first).
 */
export declare function unchangedSessionSync(params: ProjectionOptions & {
    state: Omit<SessionManifestStore, "write">;
    signal?: AbortSignal;
    workers?: SessionSyncWorkerTracker;
}, indexPath: string): Promise<SessionSyncResult | undefined>;
export declare function projectionHash(content: string): string;
export declare function sessionMetadataByPath(manifest: SessionManifest): Map<string, SessionMetadata>;
/**
 * Project changed sessions in memory and write them straight into QMD's projected sessions collection.
 *
 * - Incremental (manifest generation equals QMD's): upsert changed documents, retract removed ones.
 * - Reconcile (force, legacy import, or anyone else changed the collection): re-read every window and, when all
 *   succeed, atomically replace the collection's complete document set (`syncProjectedCollection`). When some windows
 *   fail (unreadable, stale) or are host-archived, keep their existing documents, upsert the rest and retract only true
 *   strays, then certify the generation anyway: failed windows stay in `failedSessions` and are retried incrementally.
 * - Host-archived (cold) windows are normal lifecycle, never failures: a projected one keeps its document, entry and
 *   reserved path (`unchanged`), one never projected is `skipped`; both keep whatever QMD holds at their path and record
 *   their archive identity in `coldSessions` so quiet checks stay quiet until the archive changes or the host restores
 *   the window, which re-reads and re-upserts it (as it does a previously failed one).
 * - A cold or failed window with no entry records the path it preserves in `preservedSessionPaths`, so that path stays
 *   reserved and is retracted once the window is deleted, restored empty, or re-projected elsewhere.
 * The manifest is persisted only after QMD accepted the writes; a crash in between reconciles next time.
 * `beforeWrite` runs before every QMD mutation (a fence probe may abort `signal` there), then `signal` is checked.
 */
type SessionSyncParams = ProjectionOptions & {
    state: SessionManifestStore;
    index: SessionIndex;
    force?: boolean;
    signal?: AbortSignal;
    beforeWrite?: () => void;
    onIndexing?: () => void;
    /** Per-session transcript read limits (`0` = unlimited, the default): over-limit windows fail as `oversized`. */
    limits?: TranscriptReadLimits;
    /** The owning runtime's worker tracker (default: {@link defaultSessionSyncWorkers}). */
    workers?: SessionSyncWorkerTracker;
};
export declare function syncSessionProjections(params: SessionSyncParams): Promise<{
    result: SessionSyncResult;
    manifest: SessionManifest;
}>;
export {};
