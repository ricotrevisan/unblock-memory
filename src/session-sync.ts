import { DEFAULTS } from "./defaults.js";
import { setTimeout as wait } from "node:timers/promises";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { posix } from "node:path";
import type { Worker } from "node:worker_threads";
import { AgentTranscriptReader, agentTranscriptSchemaVersion, assertAgentTranscriptIdentity, hostSessionCatalog,
  inspectTranscriptColumns, type TranscriptReadLimits } from "./agent-transcript.js";
import type { ChatType } from "./config.js";
import { isStandaloneAutomationSession } from "./session-chat-type.js";
import {
  createSessionProjector,
  sessionDocumentPath,
  type SessionMetadata,
  type SessionProjectionInput,
} from "./session-projector.js";
import { readSessionManifestSnapshot, type IndexedSession, type ManifestSource, type SessionManifest } from "./session-sync-state.js";
import { createWorkerTracker, resolveWorkerSpec, spawnQuietWorker, type WorkerTracker } from "./worker-threads.js";
import type { OodaTranscriptSourceDescriptor, TranscriptSourceDescriptor } from "./transcript-source.js";
import { OodaTranscriptSource, oodaMessageEvent, visibleOodaEvent, type OodaBranch } from "./ooda-transcript-reader.js";

/** v11: Assistant analysis-channel messages and raw pre-override drafts are suppressed, so v10 documents must reproject on upgrade. */
export const PROJECTOR_VERSION = 11;
// Source lives in src/, published code in dist/src/. Read our own pinned dependency
// metadata, not QMD internals (which may also be substituted by runtime inspectors).
const sourcePackage = new URL("../package.json", import.meta.url);
const packageMetadata = JSON.parse(readFileSync(existsSync(sourcePackage)
  ? sourcePackage : new URL("../../package.json", import.meta.url), "utf8"));
const indexVersion: unknown[] = [packageMetadata.version, packageMetadata.dependencies["@unblocklabs/qmd"]];

const REQUIRED_COLUMNS = {
  schema_meta: ["meta_key", "role", "schema_version", "agent_id", "app_version"],
  session_windows: [
    "session_id", "session_key", "chat_type", "channel", "account_id",
    "primary_conversation_id", "created_at", "started_at", "ended_at",
  ],
  conversations: [
    "conversation_id", "channel", "account_id", "kind", "peer_id",
    "thread_id", "native_channel_id", "native_direct_user_id", "label",
  ],
  transcript_events: ["session_id", "seq", "event_json", "created_at"],
  session_transcript_active_events: ["session_id", "active_position", "event_seq", "message_position"],
  transcript_rewrite_watermarks: ["session_id", "generation"],
} as const;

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

function windowMetadata(window: WindowRow): SessionMetadata {
  return {
    sessionId: window.sessionId,
    provider: window.provider ?? undefined,
    chatType: window.chatType,
    accountId: window.accountId ?? undefined,
    conversationId: window.conversationId ?? undefined,
    ...(window.threadId ? { threadId: window.threadId } : {}),
    startedAt: window.startedAt,
  };
}

type Projector = ReturnType<typeof createSessionProjector>;
type Projection = ReturnType<Projector["finish"]>;
type ProjectionDiagnostics = NonNullable<SessionProjectionInput["diagnostics"]>;
const emptyDiagnostics = (): ProjectionDiagnostics => ({ internalMessagesCleaned: 0, attachmentsCleaned: 0, attachmentBudgetSkipped: 0 });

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
  transcript: { state: "unchanged" | "needs-read" } | { state: "unavailable"; reason: TranscriptUnavailableReason } |
    { state: "ready"; events: number; projection: Projection | "error"; diagnostics: ProjectionDiagnostics };
};

/**
 * Every path the previous manifest issued (or preserved for an unrecorded cold or failed window) stays reserved for
 * its owner, even when that owner is cold, failed or absent from this snapshot, so an issued `qmd://` citation never
 * starts resolving to another session. A window keeps its recorded or preserved path (e.g. from an older path scheme)
 * unless the manifest assigned it to several owners; otherwise it takes its current {@link sessionDocumentPath}, or
 * that path's hashed alternative when another owner reserved it. Current and hashed paths are unique per session id
 * by construction (literal components never contain `~`).
 */
function resolveDocumentPaths(windows: readonly WindowRow[], previous: SnapshotManifest): Map<string, string> {
  const reserved = new Map<string, Set<string>>();
  for (const [sessionId, path] of ownedDocumentPaths(previous)) {
    let owners = reserved.get(path);
    if (!owners) reserved.set(path, owners = new Set());
    owners.add(sessionId);
  }
  const takenByOther = (path: string, sessionId: string) => [...reserved.get(path) ?? []].some(owner => owner !== sessionId);
  return new Map(windows.map(window => {
    const legacy = recordedDocumentPath(previous, window.sessionId);
    if (legacy !== undefined && !takenByOther(legacy, window.sessionId)) return [window.sessionId, legacy];
    const metadata = windowMetadata(window);
    const fresh = sessionDocumentPath(metadata);
    return [window.sessionId, takenByOther(fresh, window.sessionId) ? sessionDocumentPath(metadata, true) : fresh];
  }));
}

/** The path a manifest records for a session: its entry's, else the one preserved while it was unrecorded. */
function recordedDocumentPath(manifest: SnapshotManifest, sessionId: string): string | undefined {
  return manifest.sessions[sessionId]?.documentPath ?? manifest.preservedSessionPaths?.[sessionId];
}

/**
 * A pre-0.23.6 manifest may list a cold or failed window without recording any path for it, although QMD holds its
 * document (QMD accepted the projection, then the manifest write was interrupted): only a reconcile can account for it.
 */
function hasUnownedUnavailableSessions(manifest: SnapshotManifest): boolean {
  return [...Object.keys(manifest.failedSessions ?? {}), ...Object.keys(manifest.coldSessions ?? {})]
    .some(id => recordedDocumentPath(manifest, id) === undefined);
}

/** Every `[sessionId, path]` a manifest owns: entry paths, then preserved paths of sessions without an entry. */
function ownedDocumentPaths(manifest: SnapshotManifest): [string, string][] {
  return [
    ...Object.entries(manifest.sessions).map(([id, session]): [string, string] => [id, session.documentPath]),
    ...Object.entries(manifest.preservedSessionPaths ?? {}).filter(([id]) => !manifest.sessions[id]),
  ];
}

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
type SessionDocument = { path: string; content: string; createdAt: string; modifiedAt: string };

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
  replace(documents: readonly SessionDocument[], signal?: AbortSignal, expectedGeneration?: number):
    Promise<{ changed: number; generation: number } | undefined>;
  /** Paths of every active document in the collection (for a partial reconcile's explicit stray sweep). */
  activePaths(): Promise<readonly string[]>;
  /**
   * Embed pending chunks; returns the number of chunks embedded. Implementations re-run `fence` (lease probe; throws
   * when lost) and re-check `signal` after any awaited maintenance and immediately before mutating the index.
   */
  embed(options?: { signal?: AbortSignal; fence?: () => void }): Promise<number>;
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

function projectionKey(params: ProjectionOptions): string {
  return JSON.stringify([PROJECTOR_VERSION, params.databasePath, params.agentId,
    params.agentName, params.timezone, [...params.chatTypes].sort(), params.syntheticInput ?? null,
    ...retentionPolicy(params), ...(params.transcriptSource?.kind === "ooda" ? ["ooda"] : [])]);
}

function retentionPolicy(params: Pick<ProjectionOptions, "includeAutomation" | "maxAgeDays">) {
  return [params.includeAutomation ?? DEFAULTS.sessionSync.includeAutomation,
    params.maxAgeDays ?? DEFAULTS.sessionSync.maxAgeDays] as const;
}

// Conservative proof: any index/WAL write, replacement or QMD upgrade invalidates it.
// This lets the quiet check skip opening QMD (and loading models) entirely.
function sessionIndexSignature(databasePath: string): string | undefined {
  try {
    const fingerprint = (path: string) => {
      const stat = statSync(path, { bigint: true });
      return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String);
    };
    let wal: string[] | null = null;
    try { wal = fingerprint(`${databasePath}-wal`); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    return JSON.stringify([indexVersion, fingerprint(databasePath), wal]);
  } catch { return undefined; }
}

/** QMD's projected-path rule: nonempty collection-relative slash-separated segments, no traversal. */
function assertDocumentPath(documentPath: string): string {
  if (typeof documentPath !== "string" || documentPath.includes("\0") || documentPath.includes("\\") ||
    /^[a-z]:/iu.test(documentPath) || documentPath.split("/").some(part => !part || part === "." || part === "..")) {
    throw new Error(`invalid unblock-memory session document path: ${documentPath}`);
  }
  return documentPath;
}

function assertSchema(db: DatabaseSync, expectedAgentId: string, columns: ReturnType<typeof inspectTranscriptColumns>): void {
  const version = agentTranscriptSchemaVersion(db);
  for (const [table, required] of Object.entries(REQUIRED_COLUMNS)) {
    const found = columns(table);
    const missing = required.find((column) => !found.has(column));
    if (missing) throw new Error(`unsupported OpenClaw agent database: missing ${table}.${missing}`);
  }
  assertAgentTranscriptIdentity(db, expectedAgentId, version);
}

/** Only stores without a persisted manifest send this slice across the worker boundary. */
type SnapshotManifest =
  Pick<SessionManifest, "projectionKey" | "ignoredSessions" | "failedSessions" | "coldSessions" | "preservedSessionPaths" |
    "generation" | "indexSignature" | "lastSuccessfulSyncAt" | "lastIndexedAt"> & {
  sessions: Record<string, Pick<IndexedSession, "documentPath" | "projectionKey" | "sourceFingerprint" | "projectorVersion">>;
};

function snapshotManifest(manifest: SessionManifest): SnapshotManifest {
  return {
    generation: manifest.generation, indexSignature: manifest.indexSignature,
    lastSuccessfulSyncAt: manifest.lastSuccessfulSyncAt, lastIndexedAt: manifest.lastIndexedAt,
    ...(manifest.projectionKey !== undefined ? { projectionKey: manifest.projectionKey } : {}),
    ...(manifest.ignoredSessions ? { ignoredSessions: manifest.ignoredSessions } : {}),
    ...(manifest.failedSessions ? { failedSessions: manifest.failedSessions } : {}),
    ...(manifest.coldSessions ? { coldSessions: manifest.coldSessions } : {}),
    ...(manifest.preservedSessionPaths ? { preservedSessionPaths: manifest.preservedSessionPaths } : {}),
    sessions: Object.fromEntries(Object.entries(manifest.sessions).map(([id, session]) => [id, {
      documentPath: session.documentPath, projectorVersion: session.projectorVersion,
      ...(session.projectionKey !== undefined ? { projectionKey: session.projectionKey } : {}),
      ...(session.sourceFingerprint !== undefined ? { sourceFingerprint: session.sourceFingerprint } : {}),
    }])),
  };
}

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

type ResolvedSnapshot = SnapshotOptions & { previousManifest: SnapshotManifest };
type ManifestInput = { manifestSource: ManifestSource } | { previousManifest: SnapshotManifest };
export type SnapshotRequest = SnapshotOptions & ManifestInput & ({ mode: "unchanged-check"; indexSignature: string } | { mode?: undefined });
type UnchangedResult = { scanned: number; lastSuccessfulSyncAt: number; lastIndexedAt?: number };

/**
 * Hands every snapshot window to `consume` inside one read-only snapshot transaction. Rows stream one at a time into
 * the window's projector and are discarded at once, so even a ~100 MB transcript needs only its compact projection
 * resident. Runs on the `session-sync-worker` thread (see {@link streamSnapshot}).
 */
export function readSnapshot(params: ResolvedSnapshot, consume: (window: SnapshotWindow) => boolean | void): void | Promise<void> {
  const source = params.transcriptSource;
  if (source && source.agentId !== params.agentId) throw new Error("Transcript source agent mismatch");
  if (source?.kind === "ooda") return readOodaSnapshot(source, params, consume);
  const db = new DatabaseSync(source?.dbPath ?? params.databasePath, { readOnly: true });
  try {
    db.exec(`PRAGMA query_only = ON; PRAGMA busy_timeout = ${DEFAULTS.sqlite.mainBusyTimeoutMs}; BEGIN`);
    const columns = inspectTranscriptColumns(db);
    assertSchema(db, params.agentId, columns);
    const transcripts = new AgentTranscriptReader(db, params.agentId, undefined, columns);
    const [includeAutomation, maxAgeDays] = retentionPolicy(params);
    const nodeColumns = columns("session_nodes"), windowColumns = columns("session_windows");
    const joinNodes = (!includeAutomation || maxAgeDays > 0) && nodeColumns.has("session_key");
    const currentNode = joinNodes && nodeColumns.has("current_session_id") ? "n.current_session_id=w.session_id" : "0";
    // Explicit heartbeat/spawn lineage belongs to the node, not just to its current window.
    // A newer window's cron label or activity clock, on the other hand, does not describe an older window.
    const nodeVia = joinNodes && nodeColumns.has("created_via")
      ? `CASE WHEN ${currentNode} THEN n.created_via END` : "NULL";
    const provenance = (column: string, fallback: string) => {
      const sources = [windowColumns.has(column) ? `NULLIF(TRIM(w.${column}),'')` : "NULL",
        joinNodes && nodeColumns.has(column) ? `NULLIF(TRIM(n.${column}),'')` : "NULL", fallback];
      return `COALESCE(${sources.join(",")})`;
    };
    const createdVia = windowColumns.has("created_via") ? `COALESCE(NULLIF(TRIM(w.created_via),''),${nodeVia})` : nodeVia;
    const spawnedBy = provenance("spawned_by", "NULL");
    const heartbeatBase = provenance("heartbeat_base_session_key", joinNodes && nodeColumns.has("entry_json")
      ? `CASE WHEN json_valid(n.entry_json) THEN json_extract(n.entry_json,'$.heartbeatIsolatedBaseSessionKey') END` : "NULL");
    if (!includeAutomation) db.function("standalone_automation", { deterministic: true },
      (key, via, base, spawn) => Number(isStandaloneAutomationSession(key, via, base, spawn)));
    const headerClocks = ["w.started_at", "w.ended_at",
      ...["updated_at", "transcript_updated_at"].filter(col => windowColumns.has(col)).map(col => `w.${col}`),
      ...["last_activity_at", "last_interaction_at"].filter(col => joinNodes && nodeColumns.has(col))
        .map(col => `CASE WHEN ${currentNode} THEN n.${col} END`)];
    const headerActivity = `MAX(w.created_at,${headerClocks.map(clock => `COALESCE(${clock},w.created_at)`).join(",")})`;
    const activityFilter = `w.created_at IS NOT NULL AND (${headerActivity} >= ? OR EXISTS (SELECT 1 FROM transcript_events e WHERE e.session_id=w.session_id AND e.created_at >= ?))`;
    const placeholders = params.chatTypes.map(() => "?").join(", ");
    const cutoff = maxAgeDays ? (params.retentionAsOfMs ?? Date.now()) - maxAgeDays * 86_400_000 : 0;
    const windows = db.prepare(`
      SELECT
        w.session_id AS sessionId,
        w.chat_type AS chatType,
        ${hostSessionCatalog.provider} AS provider,
        ${hostSessionCatalog.accountId} AS accountId,
        COALESCE(c.native_channel_id, c.native_direct_user_id, c.peer_id, w.primary_conversation_id) AS conversationId,
        c.label AS label,
        COALESCE(w.started_at, w.created_at) AS startedAt,
        rewrite.generation AS sourceGeneration,
        MAX(active.event_seq) AS maxSeq,
        COUNT(active.event_seq) AS activeEventCount,
        ${transcripts.coldMarkerSql("w.session_id")} AS cold
      ${hostSessionCatalog.from}
      ${joinNodes ? `LEFT JOIN session_nodes n ON n.session_key=w.session_key
        AND (SELECT COUNT(*) FROM session_nodes node WHERE node.session_key=w.session_key)=1` : ""}
      LEFT JOIN transcript_rewrite_watermarks AS rewrite
        ON rewrite.session_id = w.session_id
      LEFT JOIN session_transcript_active_events AS active
        ON active.session_id = w.session_id
      WHERE w.chat_type IN (${placeholders})
      AND (c.kind IS NULL OR c.kind=w.chat_type)
      ${windowColumns.has("session_scope") ? "AND (w.session_scope IS NOT 'shared-main' OR w.chat_type='direct')" : ""}
      ${includeAutomation ? "" : `AND NOT standalone_automation(w.session_key,${createdVia},${heartbeatBase},${spawnedBy})`}
      ${maxAgeDays ? `AND ${activityFilter}` : ""}
      GROUP BY w.session_id
      ORDER BY w.created_at, w.session_id
    `).all(...params.chatTypes, ...(maxAgeDays ? [cutoff, cutoff] : [])) as WindowRow[];
    const documentPaths = resolveDocumentPaths(windows, params.previousManifest);
    const { projection: options } = params;
    const read = (window: WindowRow): SnapshotWindow => {
      const documentPath = documentPaths.get(window.sessionId)!;
      const sourceFingerprint = JSON.stringify(window);
      const entry = (transcript: SnapshotWindow["transcript"]): SnapshotWindow =>
        ({ row: window, sourceFingerprint, documentPath, transcript });
      if (snapshotUnchanged(params, window, documentPath, sourceFingerprint)) return entry({ state: "unchanged" });
      if (!options) return entry({ state: "needs-read" });
      if (window.cold) return entry({ state: "unavailable", reason: "cold" });
      // Without a source generation the window fails regardless; count its rows without projecting them.
      const projectable = !!window.sourceGeneration && window.maxSeq !== null;
      const diagnostics = emptyDiagnostics();
      const projector = projectable ? createSessionProjector({
        ...windowMetadata(window),
        label: window.label ?? undefined,
        agentName: options.agentName,
        timezone: options.timezone,
        syntheticInput: options.syntheticInput,
        diagnostics,
      }) : undefined;
      let events = 0, rejected = false;
      try {
        const read = transcripts.forEachActiveEvent(window.sessionId, row => {
          events += 1;
          if (!projector) return;
          try { projector.add(row); }
          catch { rejected = true; return false; }
        }, params.limits);
        if (read.kind !== "ready") return entry({ state: "unavailable", reason: read.kind });
      } catch { return entry({ state: "unavailable", reason: "error" }); }
      // No projector = no source generation: zero rows is ready-empty, any rows fail on the generation check.
      let projection: Projection | "error" = rejected ? "error" : undefined;
      if (!rejected && projector) {
        try { projection = projector.finish(); } catch { projection = "error"; }
      }
      return entry({ state: "ready", events, projection, diagnostics });
    };
    for (const window of windows) {
      if (consume(read(window)) === false) break;
    }
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* transaction may not have started */ }
    throw error;
  } finally {
    db.close();
  }
}

function snapshotUnchanged(params: ResolvedSnapshot, window: WindowRow, documentPath: string, sourceFingerprint: string) {
  const manifest = params.previousManifest;
  const previous = manifest.sessions[window.sessionId];
  const cold = manifest.coldSessions?.[window.sessionId];
  return !params.force && manifest.failedSessions?.[window.sessionId] === undefined &&
    (window.cold ? cold === sourceFingerprint : cold === undefined && (previous
      ? (previous.projectionKey ?? manifest.projectionKey) === params.currentProjectionKey &&
        previous.sourceFingerprint === sourceFingerprint && previous.projectorVersion === PROJECTOR_VERSION &&
        previous.documentPath === documentPath
      : manifest.projectionKey === params.currentProjectionKey && manifest.ignoredSessions?.[window.sessionId] === sourceFingerprint));
}

async function readOodaSnapshot(source: OodaTranscriptSourceDescriptor, params: ResolvedSnapshot, consume: (window: SnapshotWindow) => boolean | void) {
  using transcripts = await OodaTranscriptSource.open(source);
  const [includeAutomation, maxAgeDays] = retentionPolicy(params);
  const cutoff = (params.retentionAsOfMs ?? Date.now()) - maxAgeDays * 86_400_000;
  const branches = new Map<string, OodaBranch>();
  const rows = transcripts.listSessions().flatMap(session => {
    if (!includeAutomation && (session.lane === "cron" || session.lane === "heartbeat" || session.lane === "subagent")) return [];
    const branch = transcripts.branchMetadata(session.sessionId);
    if (!branch || branch.session.status === "archived" ||
        (maxAgeDays && branch.session.updatedAt < cutoff) || !params.chatTypes.includes(branch.conversation.chatType)) return [];
    branches.set(session.sessionId, branch);
    const { conversation, rewriteGeneration, maxSeq } = branch;
    return [{
      sessionId: session.sessionId, chatType: conversation.chatType, provider: conversation.medium,
      accountId: conversation.accountId, conversationId: conversation.conversationId, threadId: conversation.threadId ?? undefined,
      label: conversation.label ?? session.title, startedAt: branch.session.createdAt, sourceGeneration: rewriteGeneration,
      maxSeq, activeEventCount: maxSeq, cold: 0,
    } satisfies WindowRow];
  });
  const paths = resolveDocumentPaths(rows, params.previousManifest);
  const { projection: options, limits } = params;
  const read = async (row: WindowRow): Promise<SnapshotWindow["transcript"]> => {
    if (!options) return { state: "needs-read" };
    const diagnostics = emptyDiagnostics();
    let events = 0;
    try {
      const projector = createSessionProjector({ ...windowMetadata(row), ...options, label: row.label ?? undefined, diagnostics });
      const result = await transcripts.scanVisible(branches.get(row.sessionId)!, event => {
        if ((event.kind === "user" || event.kind === "assistant") && event.role === event.kind && visibleOodaEvent(event)) {
          events++;
          projector.addMessageEvent(oodaMessageEvent(event), event.occurredAt);
        }
      }, { maxEvents: limits?.maxEvents ?? DEFAULTS.transcripts.maxEvents, maxBytes: limits?.maxBytes ?? DEFAULTS.transcripts.maxBytes });
      if (result !== "ready") return { state: "unavailable", reason: result };
      return { state: "ready", events, projection: projector.finish(), diagnostics };
    } catch {
      return { state: "ready", events, projection: "error", diagnostics };
    }
  };
  for (const row of rows) {
    const documentPath = paths.get(row.sessionId)!;
    const sourceFingerprint = JSON.stringify(row);
    const transcript = snapshotUnchanged(params, row, documentPath, sourceFingerprint) ? { state: "unchanged" as const } : await read(row);
    if (consume({ row, documentPath, sourceFingerprint, transcript }) === false) break;
  }
}

/** One runtime's session-sync worker threads, each tracked from spawn until its thread has actually exited. */
export type SessionSyncWorkerTracker = WorkerTracker;
export const createSessionSyncWorkerTracker = createWorkerTracker;

/** Tracker for direct callers outside a runtime (each runtime owns its own). */
export const defaultSessionSyncWorkers = createSessionSyncWorkerTracker();

/** Process-wide cap on live session-sync threads: `sessionSync.maxConcurrentWorkers` (`0` = unlimited). */
const workerSlots = { active: 0, waiting: new Set<() => void>() };

function acquireWorkerSlot(signal: AbortSignal | undefined): Promise<void> {
  const limit = DEFAULTS.sessionSync.maxConcurrentWorkers;
  if (limit === 0 || workerSlots.active < limit) {
    workerSlots.active += 1;
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const grant = () => { signal?.removeEventListener("abort", abort); resolve(); };
    const abort = () => { workerSlots.waiting.delete(grant); reject(signal!.reason); };
    signal?.addEventListener("abort", abort, { once: true });
    workerSlots.waiting.add(grant);
  });
}

/** Frees a slot (only once its worker exited, or was never spawned), handing it to the oldest waiter if any. */
function releaseWorkerSlot(): void {
  const [next] = workerSlots.waiting;
  if (!next) { workerSlots.active -= 1; return; }
  workerSlots.waiting.delete(next);
  next();
}

/** `session-sync-worker` `workerData`: the pass, plus a 4-byte ack slot the parent advances per consumed window. */
export type SnapshotWorkerData = { request: SnapshotRequest; control: SharedArrayBuffer };

type WorkerMessage = { type: "window"; window: SnapshotWindow } | { type: "windows"; windows: SnapshotWindow[] } |
  { type: "done"; count: number } | { type: "unchanged"; result: UnchangedResult | null } |
  { type: "error"; message: string };

function certified(manifest: SnapshotManifest, key: string, signature: string | undefined):
  manifest is SnapshotManifest & { lastSuccessfulSyncAt: number } {
  return !!manifest.lastSuccessfulSyncAt && manifest.generation !== undefined && manifest.projectionKey === key &&
    !!signature && manifest.indexSignature === signature && !Object.keys(manifest.failedSessions ?? {}).length &&
    !hasUnownedUnavailableSessions(manifest);
}

export async function runWorkerSnapshot(request: SnapshotRequest, consume: (window: SnapshotWindow) => boolean | void) {
  const manifest = "previousManifest" in request ? request.previousManifest :
    readSessionManifestSnapshot(request.manifestSource.databasePath, request.manifestSource.agentId, request.manifestSource.legacyDir);
  const snapshot = { ...request, previousManifest: manifest };
  if (request.mode !== "unchanged-check") {
    await readSnapshot(snapshot, consume);
    return;
  }
  if (!certified(manifest, request.currentProjectionKey, request.indexSignature)) return null;
  const ids = new Set<string>();
  let changed = false;
  await readSnapshot(snapshot, window => {
    ids.add(window.row.sessionId);
    if (window.transcript.state !== "unchanged") { changed = true; return false; }
  });
  if (changed || [manifest.sessions, manifest.ignoredSessions, manifest.coldSessions, manifest.preservedSessionPaths]
    .some(entries => entries && Object.keys(entries).some(id => !ids.has(id)))) return null;
  return { scanned: ids.size, lastSuccessfulSyncAt: manifest.lastSuccessfulSyncAt, lastIndexedAt: manifest.lastIndexedAt };
}

/**
 * Runs one {@link readSnapshot} pass (catalog query, `zstd` decompression, Markdown projection) on a single
 * `worker_threads` worker with its own read-only connection, so the gateway event loop never stalls on it. Windows
 * stream back one message each, in snapshot order, and `consume` runs on this thread as each arrives; the worker
 * blocks until each window is acknowledged, so at most one is in flight. Spawning waits for a process-wide worker slot
 * (abortable while queued); `prepare` builds the request only once a slot is held, so a queued pass retains nothing
 * bulky, and returning `undefined` skips the pass. Quiet checks return only their summary. Abort, or a throwing `consume`, wakes and
 * terminates the worker, which `workers` tracks until it exits. Compiled builds always run off-thread; only a source
 * (`.ts`) checkout whose harness cannot load a worker falls back inline.
 */
async function streamSnapshot(prepare: () => SnapshotRequest | undefined, consume: (window: SnapshotWindow) => void,
  signal: AbortSignal | undefined, workers: SessionSyncWorkerTracker): Promise<UnchangedResult | null | undefined> {
  signal?.throwIfAborted();
  await acquireWorkerSlot(signal);
  const shared = new SharedArrayBuffer(4), control = new Int32Array(shared);
  let request: SnapshotRequest | undefined, worker: Worker;
  const spec = resolveWorkerSpec(new URL("./session-sync-worker.ts", import.meta.url));
  try {
    signal?.throwIfAborted();
    workers.admit(); // Checked once the slot is held: a fence raised while this pass queued still stops it.
    request = prepare();
    if (!request) { releaseWorkerSlot(); return; }
    worker = spawnQuietWorker(spec, { workerData: { request, control: shared } satisfies SnapshotWorkerData });
  } catch (error) {
    releaseWorkerSlot();
    throw error;
  }
  const spawnedRequest = request;
  const exited = new Promise<void>(done => worker.once("exit", () => done()));
  workers.track(exited); // Untracked before its slot passes on, so no tracker ever overcounts the cap.
  void exited.then(releaseWorkerSlot);
  const acknowledge = (value: number) => { Atomics.store(control, 0, value); Atomics.notify(control, 0); };
  return new Promise((resolve, reject) => {
    let settled = false, online = false, receivedWindows = 0, acknowledgedMessages = 0;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", abort);
      worker.removeAllListeners("message");
      acknowledge(-1); // Wake a worker blocked on its next acknowledgement so termination takes effect at once.
      settle();
      worker.terminate().catch(() => { /* Already exiting; `exited` still settles on the exit event. */ });
    };
    const abort = () => finish(() => reject(signal!.reason));
    signal?.addEventListener("abort", abort, { once: true });
    worker.once("online", () => { online = true; });
    worker.on("message", (message: WorkerMessage) => {
      if (message.type === "window") {
        try { consume(message.window); } catch (error) { finish(() => reject(error)); return; }
        receivedWindows += 1;
        acknowledge(acknowledgedMessages += 1);
      } else if (message.type === "windows") {
        try {
          for (const window of message.windows) consume(window);
        } catch (error) { finish(() => reject(error)); return; }
        receivedWindows += message.windows.length;
        acknowledge(acknowledgedMessages += 1);
      } else if (message.type === "done") {
        if (message.count === receivedWindows) finish(() => resolve(undefined));
        else finish(() => reject(new Error(`Session sync worker posted ${message.count} windows; ${receivedWindows} arrived`)));
      } else if (message.type === "unchanged") finish(() => resolve(message.result));
      else finish(() => reject(new Error(message.message)));
    });
    worker.once("messageerror", error => finish(() => reject(error)));
    worker.once("error", error => finish(() => {
      if (online || spec.compiled) { reject(error); return; }
      if ("manifestSource" in spawnedRequest || spawnedRequest.transcriptSource?.kind === "ooda") { reject(error); return; }
      resolve(runWorkerSnapshot(spawnedRequest, consume));
    }));
    worker.once("exit", code => finish(() => reject(new Error(`Session sync worker exited with code ${code}`))));
  });
}

/**
 * Quiet check without opening QMD: proves nothing changed since the last certified sync. Requires a manifest
 * produced by the projected-collection pipeline (a legacy import always reconciles first).
 */
export async function unchangedSessionSync(
  params: ProjectionOptions & { state: Omit<SessionManifestStore, "write">; signal?: AbortSignal;
    workers?: SessionSyncWorkerTracker },
  indexPath: string,
): Promise<SessionSyncResult | undefined> {
  const currentProjectionKey = projectionKey(params);
  let signatureBefore: string | undefined, revisionBefore: number | undefined;
  const result = await streamSnapshot(() => {
    const { manifestSource } = params.state;
    revisionBefore = params.state.revision?.();
    signatureBefore = sessionIndexSignature(indexPath);
    let input: ManifestInput;
    if (manifestSource) {
      if (!revisionBefore) return; // Require a persisted SQLite revision; never certify a legacy sidecar.
      input = { manifestSource };
    } else {
      const manifest = params.state.read();
      if (!certified(manifest, currentProjectionKey, signatureBefore)) return;
      input = { previousManifest: snapshotManifest(manifest) };
    }
    if (!signatureBefore) return;
    return {
      databasePath: params.databasePath,
      transcriptSource: params.transcriptSource,
      agentId: params.agentId,
      chatTypes: params.chatTypes,
      includeAutomation: params.includeAutomation,
      maxAgeDays: params.maxAgeDays,
      retentionAsOfMs: Date.now(),
      mode: "unchanged-check",
      indexSignature: signatureBefore,
      ...input,
      currentProjectionKey,
      force: false,
    };
  }, () => { throw new Error("Unexpected window from quiet worker"); }, params.signal, params.workers ?? defaultSessionSyncWorkers);
  if (!result || signatureBefore !== sessionIndexSignature(indexPath) ||
    (revisionBefore !== undefined && params.state.revision?.() !== revisionBefore)) return;
  return { ...result, unchanged: result.scanned, updated: 0, removed: 0, skipped: 0, failed: 0, embedded: 0,
    lastCheckedAt: Date.now(), skipReason: "no_changes" };
}

export function projectionHash(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

export function sessionMetadataByPath(manifest: SessionManifest): Map<string, SessionMetadata> {
  return new Map(Object.values(manifest.sessions).map((session) => [session.documentPath, {
    sessionId: session.sessionId,
    provider: session.provider,
    chatType: session.chatType,
    accountId: session.accountId,
    conversationId: session.conversationId,
    ...(session.threadId ? { threadId: session.threadId } : {}),
    startedAt: session.startedAt,
  }]));
}

type WindowSyncOutcome =
  | { kind: "failed"; session?: IndexedSession }
  /** Host-archived: a projected window keeps its document and entry; one never projected stays skipped. */
  | { kind: "cold"; session?: IndexedSession }
  | { kind: "unchanged"; session?: IndexedSession; ignoredFingerprint?: string; document?: SessionDocument }
  | { kind: "skipped"; ignoredFingerprint: string; retract?: string }
  | { kind: "updated"; session: IndexedSession; document: SessionDocument; retract?: string };

function retainPreviousSession(
  previous: IndexedSession | undefined,
  previousManifestProjectionKey: string | undefined,
): IndexedSession | undefined {
  if (!previous) return undefined;
  if (previous.projectionKey !== undefined || previousManifestProjectionKey === undefined) {
    return previous;
  }
  return { ...previous, projectionKey: previousManifestProjectionKey };
}

function syncWindow(params: {
  window: SnapshotWindow;
  previous?: IndexedSession;
  /** Path whose document QMD may hold for a window with no entry (see `SessionManifest.preservedSessionPaths`). */
  preservedPath?: string;
  force: boolean;
  /** Archived or failed last run: QMD may have lost its document meanwhile, so re-upsert even an identical hash. */
  restored: boolean;
  currentProjectionKey: string;
  previousManifestProjectionKey?: string;
  diagnostics: SessionSyncDiagnostics;
}): WindowSyncOutcome {
  const { row: window, sourceFingerprint, transcript } = params.window;
  const { previous } = params;
  // The document this window may already own in QMD: its entry's, else the one preserved while it was unrecorded.
  const priorPath = previous?.documentPath ?? params.preservedPath;
  const metadata = windowMetadata(window);
  const documentPath = assertDocumentPath(params.window.documentPath);
  const fail = (): WindowSyncOutcome => ({
    kind: "failed",
    session: retainPreviousSession(previous, params.previousManifestProjectionKey),
  });

  if (window.cold) {
    const unavailable = params.diagnostics.unavailable ??= {};
    unavailable.cold = (unavailable.cold ?? 0) + 1;
    return { kind: "cold", session: retainPreviousSession(previous, params.previousManifestProjectionKey) };
  }
  if (transcript.state === "unavailable") {
    const unavailable = params.diagnostics.unavailable ??= {};
    unavailable[transcript.reason] = (unavailable[transcript.reason] ?? 0) + 1;
    return fail();
  }
  if (transcript.state !== "ready") {
    return previous
      ? { kind: "unchanged", session: previous }
      : { kind: "unchanged", ignoredFingerprint: sourceFingerprint };
  }
  if (transcript.events > 0 && (!window.sourceGeneration || window.maxSeq === null)) {
    return fail();
  }
  const { projection } = transcript;
  if (projection === "error") return fail();
  params.diagnostics.internalMessagesCleaned += transcript.diagnostics.internalMessagesCleaned;
  params.diagnostics.attachmentsCleaned += transcript.diagnostics.attachmentsCleaned;
  params.diagnostics.attachmentBudgetSkipped += transcript.diagnostics.attachmentBudgetSkipped;
  if (!projection) {
    return { kind: "skipped", ignoredFingerprint: sourceFingerprint, retract: priorPath };
  }

  const { content, messages } = projection;
  const hash = projectionHash(content);
  const contentChanged = params.force || params.restored || previous?.projectorVersion !== PROJECTOR_VERSION ||
    previous.projectionHash !== hash || previous.documentPath !== documentPath;
  // The file-era transport stamped mtime with the session start; QMD keeps the same chronology.
  const startedAt = new Date(metadata.startedAt).toISOString();
  const document: SessionDocument = { path: documentPath, content, createdAt: startedAt, modifiedAt: startedAt };
  const session: IndexedSession = {
    ...metadata,
    sourceGeneration: window.sourceGeneration!,
    maxSeq: window.maxSeq!,
    activeEventCount: window.activeEventCount,
    sizeBytes: Buffer.byteLength(content),
    projectionHash: hash,
    documentPath,
    projectorVersion: PROJECTOR_VERSION,
    projectionKey: params.currentProjectionKey,
    sourceFingerprint,
    messages,
  };
  const retract = priorPath && priorPath !== documentPath ? priorPath : undefined;
  return contentChanged ? { kind: "updated", session, document, retract } : { kind: "unchanged", session, document };
}

async function certifyIndex(index: SessionIndex): Promise<string | undefined> {
  if (!index.path) return undefined;
  // Capture the signature after indexing, before the readiness check, and require it unchanged after.
  const before = sessionIndexSignature(index.path);
  if (!before || !await index.ready()) return undefined;
  return before === sessionIndexSignature(index.path) ? before : undefined;
}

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

export async function syncSessionProjections(params: SessionSyncParams): Promise<{ result: SessionSyncResult; manifest: SessionManifest }> {
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const synced = await syncSessionSnapshot(params);
    if (synced) return synced;
    if (attempt < maxAttempts) await wait(10 * attempt, undefined, { signal: params.signal });
  }
  throw new Error("Session collection kept changing during projection; retry session sync");
}

type SyncCounts = { unchanged: number; updated: number; removed: number; skipped: number; failed: number };

/** Everything one snapshot pass accumulates: the next manifest's session maps and the QMD batch they imply. */
type SyncPlan = {
  liveIds: Set<string>;
  sessions: Record<string, IndexedSession>;
  ignoredSessions: Record<string, string>;
  failedSessions: Record<string, string>;
  coldSessions: Record<string, string>;
  preservedSessionPaths: Record<string, string>;
  counts: SyncCounts;
  diagnostics: SessionSyncDiagnostics;
  documents: SessionDocument[];
  upserts: SessionDocument[];
  retractions: Set<string>;
  /** A failed or archived window keeps whatever QMD already holds for it, at its previous or current path. */
  preservedPaths: Set<string>;
  /** Cold or failed windows the previous manifest records no path for, with the filenames their document may carry. */
  unrecorded: { sessionId: string; documentPath: string; filenames: Set<string> }[];
};

function createSyncPlan(): SyncPlan {
  return {
    liveIds: new Set(),
    sessions: {},
    ignoredSessions: {},
    failedSessions: {},
    coldSessions: {},
    preservedSessionPaths: {},
    counts: { unchanged: 0, updated: 0, removed: 0, skipped: 0, failed: 0 },
    diagnostics: { internalMessagesCleaned: 0, attachmentsCleaned: 0, attachmentBudgetSkipped: 0 },
    documents: [],
    upserts: [],
    retractions: new Set(),
    preservedPaths: new Set(),
    unrecorded: [],
  };
}

function recordUnrecordedWindow(plan: SyncPlan, entry: SnapshotWindow, previousManifest: SessionManifest): void {
  plan.preservedSessionPaths[entry.row.sessionId] = entry.documentPath;
  if (previousManifest.preservedSessionPaths?.[entry.row.sessionId] !== undefined) return;
  const metadata = windowMetadata(entry.row);
  plan.unrecorded.push({ sessionId: entry.row.sessionId, documentPath: entry.documentPath,
    filenames: new Set([false, true].map(hashed => posix.basename(sessionDocumentPath(metadata, hashed)))) });
}

/** Fold one window's outcome into the plan. Reconciling re-upserts even content-identical documents. */
function addWindowOutcome(plan: SyncPlan, entry: SnapshotWindow, outcome: WindowSyncOutcome,
  previousManifest: SessionManifest, reconcile: boolean): void {
  const { sessionId } = entry.row;
  switch (outcome.kind) {
    case "failed":
      plan.counts.failed += 1;
      plan.failedSessions[sessionId] = entry.sourceFingerprint;
      plan.preservedPaths.add(entry.documentPath);
      if (outcome.session) plan.sessions[sessionId] = outcome.session;
      // Even with no manifest entry (a crash between QMD's write and the manifest's), QMD may hold its document:
      // record that ownership so a later deletion or empty restore retracts it.
      else recordUnrecordedWindow(plan, entry, previousManifest);
      break;
    case "cold":
      plan.coldSessions[sessionId] = entry.sourceFingerprint;
      plan.preservedPaths.add(outcome.session?.documentPath ?? entry.documentPath);
      if (outcome.session) {
        plan.counts.unchanged += 1;
        plan.sessions[sessionId] = outcome.session;
      } else {
        plan.counts.skipped += 1;
        recordUnrecordedWindow(plan, entry, previousManifest);
      }
      break;
    case "unchanged":
      plan.counts.unchanged += 1;
      if (outcome.session) plan.sessions[sessionId] = outcome.session;
      else if (outcome.ignoredFingerprint !== undefined) plan.ignoredSessions[sessionId] = outcome.ignoredFingerprint;
      if (outcome.document) {
        plan.documents.push(outcome.document);
        // Reconciling cannot trust QMD to hold even content-identical documents.
        if (reconcile) plan.upserts.push(outcome.document);
      }
      break;
    case "skipped":
      plan.counts.skipped += 1;
      plan.ignoredSessions[sessionId] = outcome.ignoredFingerprint;
      if (outcome.retract) { plan.retractions.add(outcome.retract); plan.counts.removed += 1; }
      break;
    case "updated":
      plan.counts.updated += 1;
      plan.sessions[sessionId] = outcome.session;
      plan.documents.push(outcome.document);
      plan.upserts.push(outcome.document);
      if (outcome.retract) plan.retractions.add(outcome.retract);
      break;
  }
}

/**
 * Manifest-less crash recovery: QMD may hold an unrecorded window's document at the path it was issued under, which
 * can differ from today's (e.g. its conversation has since gained a native channel id). The filename depends only on
 * the session id and start, so preserve the exact path, else the unique unowned active path with its filename.
 */
function adoptIssuedPaths(plan: SyncPlan, previousManifest: SessionManifest, activePaths: readonly string[]): void {
  const active = new Set(activePaths);
  const owned = new Set([...ownedDocumentPaths(previousManifest).map(([, path]) => path),
    ...Object.values(plan.sessions).map(session => session.documentPath), ...plan.preservedPaths]);
  for (const { sessionId, documentPath, filenames } of plan.unrecorded) {
    if (active.has(documentPath)) continue;
    const issued = activePaths.filter(path => !owned.has(path) && filenames.has(posix.basename(path)));
    if (issued.length !== 1) continue;
    plan.preservedPaths.delete(documentPath);
    plan.preservedPaths.add(issued[0]!);
    owned.add(issued[0]!);
    plan.preservedSessionPaths[sessionId] = issued[0]!;
  }
}

/** One prepared sync pass, ready to commit to QMD and then persist as the next manifest. */
type SyncBatch = {
  params: SessionSyncParams;
  plan: SyncPlan;
  previousManifest: SessionManifest;
  generationBefore: number;
  currentProjectionKey: string;
  reconcile: boolean;
  /** Every snapshot window was read, so the desired set is complete: let QMD sweep anything else. */
  replaceAll: boolean;
  /** `beforeWrite` (fence probe), then the abort check: runs before every QMD or manifest mutation. */
  guardWrite: () => void;
};

const commitTo = <T>(index: SessionIndex, apply: () => Promise<T>) => index.commit ? index.commit(apply) : apply();

/** Write the batch's documents inside the index's commit queue and persist the manifest they produce. */
async function commitSyncDocuments(batch: SyncBatch) {
  const { params, params: { index, signal }, plan, previousManifest, generationBefore, currentProjectionKey,
    reconcile, replaceAll, guardWrite } = batch;
  const { documents, upserts, retractions, counts } = plan;
  guardWrite();
  // The source snapshot predates this slot; do not overwrite a newer committed projection with it.
  let expectedGeneration = await index.generation();
  if (expectedGeneration !== generationBefore) return;
  const writes = replaceAll || upserts.length > 0 || retractions.size > 0;
  if (writes) params.onIndexing?.();
  signal?.throwIfAborted();
  const mutate = async () => {
    let changed = 0;
    if (replaceAll) {
      guardWrite();
      const replaced = await index.replace(documents, signal, generationBefore);
      if (!replaced) return;
      ({ changed, generation: expectedGeneration } = replaced);
    } else {
      for (const document of upserts) {
        guardWrite();
        if (await index.upsert(document)) { changed += 1; expectedGeneration += 1; }
      }
      for (const path of retractions) {
        guardWrite();
        if (await index.retract(path)) { changed += 1; expectedGeneration += 1; }
      }
    }
    return changed;
  };
  const changedDocuments = !writes ? 0 : index.mutateBatch
    ? await index.mutateBatch(replaceAll || retractions.size ? "removed" : "superseded", mutate)
    : await mutate();
  if (changedDocuments === undefined) return;
  const needsIndex = reconcile || changedDocuments > 0 || !previousManifest.indexSignature || !index.path ||
    previousManifest.indexSignature !== sessionIndexSignature(index.path) ||
    previousManifest.projectionKey !== currentProjectionKey;
  const { ignoredSessions, failedSessions, coldSessions, preservedSessionPaths, sessions } = plan;
  const manifest: SessionManifest = {
    version: previousManifest.version,
    lastSuccessfulSyncAt: previousManifest.lastSuccessfulSyncAt,
    lastIndexedAt: previousManifest.lastIndexedAt,
    projectionKey: counts.failed === 0 ? currentProjectionKey : previousManifest.projectionKey,
    generation: expectedGeneration,
    ignoredSessions,
    ...(Object.keys(failedSessions).length ? { failedSessions } : {}),
    ...(Object.keys(coldSessions).length ? { coldSessions } : {}),
    ...(Object.keys(preservedSessionPaths).length ? { preservedSessionPaths } : {}),
    sessions,
  };
  // Publish matching read metadata before yielding the FIFO. Without a signature this is readable, but
  // never a quiet-check receipt: interrupted maintenance must still run on the next sync.
  if (needsIndex) {
    guardWrite();
    params.state.write(manifest);
  }
  return { manifest, needsIndex, writes };
}

/** Commit the documents, embed, then certify and persist the final manifest (all fenced by `guardWrite`). */
async function applySyncBatch(batch: SyncBatch) {
  const { params, params: { index, signal }, plan: { counts, liveIds, diagnostics }, previousManifest, guardWrite } = batch;
  const applied = await commitTo(index, () => commitSyncDocuments(batch));
  if (!applied) return;
  const { manifest: committed, needsIndex, writes } = applied;
  if (needsIndex && !writes) params.onIndexing?.();
  if (needsIndex) guardWrite(); else signal?.throwIfAborted();
  const embedded = needsIndex ? await index.embed({ ...(signal ? { signal } : {}), fence: guardWrite }) : 0;
  signal?.throwIfAborted();
  const checkedAt = Date.now();
  // Never certify an index mutation that happened during a failed run or a readiness check.
  let indexSignature = counts.failed > 0 ? undefined : await certifyIndex(index);
  return commitTo(index, async () => {
    // A generation past our own writes means a foreign mutation landed. Certify neither its generation nor the file.
    const current = await index.generation() === committed.generation;
    if (!current) indexSignature = undefined;
    const lastSuccessfulSyncAt = counts.failed === 0 ? checkedAt : previousManifest.lastSuccessfulSyncAt;
    const lastIndexedAt = needsIndex ? checkedAt : previousManifest.lastIndexedAt;
    const manifest: SessionManifest = {
      ...committed,
      lastSuccessfulSyncAt,
      lastIndexedAt,
      ...(indexSignature !== undefined ? { indexSignature } : {}),
    };
    guardWrite();
    if (current) params.state.write(manifest);
    return {
      result: {
        scanned: liveIds.size,
        ...counts,
        embedded,
        ...(lastSuccessfulSyncAt !== undefined ? { lastSuccessfulSyncAt } : {}),
        lastCheckedAt: checkedAt,
        lastIndexedAt,
        ...(!needsIndex ? { skipReason: "no_indexable_changes" as const } : {}),
        diagnostics,
      },
      manifest,
    };
  });
}

async function syncSessionSnapshot(params: SessionSyncParams) {
  const { index, signal } = params;
  const guardWrite = () => { params.beforeWrite?.(); signal?.throwIfAborted(); };
  signal?.throwIfAborted();
  const currentProjectionKey = projectionKey(params);
  const generationBefore = await index.generation();
  // Read (and validate) the manifest only once a worker slot is held: queued syncs must not each retain one.
  let previousManifest!: SessionManifest, reconcile = false;
  let revisionBefore: number | undefined;
  const plan = createSyncPlan();
  // Each window arrives already projected (off-thread), so decoded transcripts never accumulate across sessions.
  const consume = (entry: SnapshotWindow) => {
    const window = entry.row;
    signal?.throwIfAborted();
    plan.liveIds.add(window.sessionId);
    const outcome = syncWindow({
      window: entry,
      previous: previousManifest.sessions[window.sessionId],
      preservedPath: previousManifest.preservedSessionPaths?.[window.sessionId],
      force: params.force === true,
      restored: previousManifest.coldSessions?.[window.sessionId] !== undefined ||
        previousManifest.failedSessions?.[window.sessionId] !== undefined,
      currentProjectionKey,
      previousManifestProjectionKey: previousManifest.projectionKey,
      diagnostics: plan.diagnostics,
    });
    addWindowOutcome(plan, entry, outcome, previousManifest, reconcile);
  };
  await streamSnapshot(() => {
    const { manifestSource } = params.state;
    revisionBefore = manifestSource ? params.state.revision?.() : undefined;
    previousManifest = params.state.read();
    for (const [, path] of ownedDocumentPaths(previousManifest)) assertDocumentPath(path);
    reconcile = params.force === true || previousManifest.generation !== generationBefore ||
      hasUnownedUnavailableSessions(previousManifest);
    return {
      databasePath: params.databasePath,
      transcriptSource: params.transcriptSource,
      agentId: params.agentId,
      chatTypes: params.chatTypes,
      includeAutomation: params.includeAutomation,
      maxAgeDays: params.maxAgeDays,
      retentionAsOfMs: Date.now(),
      force: reconcile,
      ...(manifestSource && revisionBefore ? { manifestSource } : { previousManifest: snapshotManifest(previousManifest) }),
      currentProjectionKey,
      ...(params.limits ? { limits: params.limits } : {}),
      projection: {
        agentName: params.agentName,
        timezone: params.timezone,
        ...(params.syntheticInput ? { syntheticInput: params.syntheticInput } : {}),
      },
    };
  }, consume, signal, params.workers ?? defaultSessionSyncWorkers);
  signal?.throwIfAborted();
  // The worker and parent must have compared against the same persisted manifest.
  if (revisionBefore && params.state.revision?.() !== revisionBefore) return;

  const { sessions, preservedPaths, retractions, counts } = plan;
  // Unrecorded windows are always preserved, so a reconcile with any is partial and lists QMD's active paths once.
  const activePaths = reconcile && preservedPaths.size > 0 ? await index.activePaths() : [];
  if (plan.unrecorded.length > 0 && activePaths.length > 0) adoptIssuedPaths(plan, previousManifest, activePaths);

  // Deleted windows: retract every path the previous manifest owned for them, recorded or preserved.
  for (const [sessionId, path] of ownedDocumentPaths(previousManifest)) {
    if (sessions[sessionId] || plan.liveIds.has(sessionId)) continue;
    retractions.add(path);
    counts.removed += 1;
  }
  const kept = new Set([...Object.values(sessions).map(session => session.documentPath), ...preservedPaths]);
  for (const path of kept) retractions.delete(path);

  signal?.throwIfAborted();
  const replaceAll = reconcile && preservedPaths.size === 0;
  if (reconcile && !replaceAll) {
    // Partial reconcile: sweep true strays explicitly, never a document a failed or archived window may still need.
    for (const document of plan.documents) kept.add(document.path);
    for (const path of activePaths) if (!kept.has(path)) retractions.add(path);
  }
  const batch: SyncBatch = {
    params, plan, previousManifest, generationBefore, currentProjectionKey, reconcile, replaceAll, guardWrite,
  };
  const apply = () => applySyncBatch(batch);
  return index.writeBatch ? index.writeBatch(apply) : apply();
}
