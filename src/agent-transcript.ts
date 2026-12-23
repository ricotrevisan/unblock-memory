import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { zstdDecompressSync } from "node:zlib";
import { DEFAULTS } from "./defaults.js";
import { record } from "./guards.js";

export const hostSessionCatalog = {
  from: `FROM session_windows w LEFT JOIN conversations c ON c.conversation_id=w.primary_conversation_id`,
  provider: "COALESCE(w.channel,c.channel)",
  accountId: "COALESCE(w.account_id,c.account_id)",
};

export function decodeTranscriptEvent(row: { eventJson: string }): Record<string, unknown> | undefined {
  let event: unknown;
  try { event = JSON.parse(row.eventJson); }
  catch { throw new Error("invalid transcript event JSON"); }
  return record(event);
}

/** Share column inspection only within one snapshot, not across host migrations. */
export function inspectTranscriptColumns(db: DatabaseSync) {
  const tables = new Map<string, ReadonlySet<SQLOutputValue>>();
  return (table: string) => {
    let columns = tables.get(table);
    if (!columns) {
      columns = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name));
      tables.set(table, columns);
    }
    return columns;
  };
}

/** Identity fence, not a payload-format allowlist. Required capabilities are checked below. */
export function agentTranscriptSchemaVersion(db: DatabaseSync, errorMessage?: string): number {
  const version = db.prepare("PRAGMA user_version").get()?.user_version;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 17) {
    throw new Error(errorMessage ?? "unsupported OpenClaw agent database schema: expected 17 or newer, " +
      `found ${String(version ?? "unknown")}`);
  }
  return version;
}

export function assertAgentTranscriptIdentity(db: DatabaseSync, agentId: string, version: number, errorMessage?: string): void {
  const fail = (message: string): never => { throw new Error(errorMessage ?? message); };
  const meta = db.prepare("SELECT role, schema_version AS schemaVersion, agent_id AS agentId " +
    "FROM schema_meta WHERE meta_key = 'primary' LIMIT 1").get();
  if (meta?.role !== "agent" || meta.schemaVersion !== version) {
    fail("unsupported OpenClaw agent database primary schema metadata");
  }
  if (meta?.agentId !== agentId) {
    fail(`OpenClaw agent database belongs to ${String(meta?.agentId)}, not ${agentId}`);
  }
}

const ACTIVE_EVENTS_FROM = `FROM session_transcript_active_events a
  CROSS JOIN transcript_events e ON e.session_id=a.session_id AND e.seq=a.event_seq`;

const indexedThroughLatestSql = (sessionId: string) => `s.needs_rebuild=0 AND s.indexed_seq=COALESCE(
  (SELECT MAX(e.seq) FROM transcript_events e WHERE e.session_id=${sessionId}),-1)`;
const emptyProjectionSql = (sessionId: string) => `NOT EXISTS (SELECT 1 FROM transcript_events e WHERE e.session_id=${sessionId})
  AND NOT EXISTS (SELECT 1 FROM session_transcript_active_events a WHERE a.session_id=${sessionId})`;

type AgentTranscriptRow = { seq: number; eventJson: string; createdAt: number };
type TranscriptWindowRow = AgentTranscriptRow & { activePosition: number };
/**
 * `stale`: the host index has not caught up with the hot rows (or the schema migrated under a long-lived reader);
 * `unreadable`: the stored payload fails integrity checks; `oversized`: a caller-configured limit was exceeded.
 */
type TranscriptUnavailable = { kind: "cold" } | { kind: "oversized" } | { kind: "unreadable" } | { kind: "stale" };
type TranscriptSnapshot = { kind: "ready"; rows: AgentTranscriptRow[] } | TranscriptUnavailable;
/** `0` or `Infinity` = unlimited; omitted = `DEFAULTS.transcripts.*` (bundled `0` = unlimited). `maxSeq` omitted = all. */
export type TranscriptReadLimits = {
  maxEvents?: number; maxBytes?: number; minSeq?: number; maxSeq?: number;
  /** Per-event bound on stored compressed and declared decoded bytes. */
  maxCompressedEventBytes?: number;
  /** Internal Steward-only role pushdown when `maxEvents`/`maxBytes` are unlimited and `message_role` is present. */
  stewardSeenSeq?: number;
};
export type TranscriptWindowLimits = TranscriptReadLimits & {
  /** Zero-based host active positions, independent of durable event sequence. */
  minActivePosition?: number; maxActivePosition?: number;
  /** Restrict payload reads to active user/assistant messages where roles are projected. */
  messagesOnly?: boolean;
  /** Take an ordered prefix, unlike maxEvents which rejects an oversized window. */
  takeActiveEvents?: number;
  newestFirst?: boolean;
  /** Visit the anchor first, then alternate outward in branch order. */
  anchorPosition?: number;
};
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const bound = (limit: number | undefined) => limit && limit > 0 ? limit : Infinity;

export function decodeStoredTranscriptRow(row: {
  eventJson?: SQLOutputValue; compressed?: SQLOutputValue; rawBytes?: SQLOutputValue;
}, maxEventBytes = bound(DEFAULTS.transcripts.maxCompressedEventBytes)) {
  if (typeof row.eventJson === "string") return { kind: "ready" as const, eventJson: row.eventJson };
  const { compressed, rawBytes } = row;
  if (!(compressed instanceof Uint8Array) || !compressed.byteLength ||
    typeof rawBytes !== "number" || !Number.isSafeInteger(rawBytes) || rawBytes <= 0) {
    return { kind: "unreadable" as const };
  }
  if (compressed.byteLength > maxEventBytes || rawBytes > maxEventBytes) return { kind: "oversized" as const };
  try {
    const decoded = zstdDecompressSync(compressed, { maxOutputLength: rawBytes });
    if (decoded.byteLength === rawBytes) return { kind: "ready" as const, eventJson: utf8.decode(decoded) };
  } catch { /* Invalid frame or UTF-8. */ }
  return { kind: "unreadable" as const };
}

/**
 * One read-only storage boundary for full-fidelity active transcripts. The public
 * SDK's full reader may restore cold archives; its read-only catalog truncates and
 * redacts content. Neither currently provides the contract these consumers need.
 * Keep payload SQL here until the SDK offers a bounded, full-fidelity read-only API.
 */
export class AgentTranscriptReader {
  readonly #schemaVersion: number;
  readonly #compressed: boolean;
  readonly #cold: boolean;
  readonly #coldColumns: ReadonlySet<SQLOutputValue>;
  readonly #utf8Storage: boolean;
  readonly #indexed: boolean;
  readonly #classified: boolean;
  readonly #messageRole: boolean;
  constructor(readonly db: DatabaseSync, agentId: string, errorMessage?: string, columns = inspectTranscriptColumns(db)) {
    const version = agentTranscriptSchemaVersion(db, errorMessage);
    this.#schemaVersion = version;
    this.#utf8Storage = db.prepare("PRAGMA encoding").get()?.encoding === "UTF-8";
    assertAgentTranscriptIdentity(db, agentId, version, errorMessage);
    const payload = columns("transcript_events");
    if (["session_id", "seq", "event_json", "created_at"].some(name => !payload.has(name))) {
      throw new Error("Unsupported transcript capabilities: transcript_events");
    }
    const active = columns("session_transcript_active_events");
    if (["session_id", "active_position", "event_seq"].some(name => !active.has(name))) {
      throw new Error("Unsupported transcript capabilities: session_transcript_active_events");
    }
    this.#compressed = payload.has("event_zstd") && payload.has("event_utf8_bytes");
    this.#messageRole = payload.has("message_role");
    if ((version >= 23 || payload.has("event_zstd") || payload.has("event_utf8_bytes")) && !this.#compressed) {
      throw new Error("Unsupported transcript compression capabilities");
    }
    this.#coldColumns = columns("session_transcript_cold_archives");
    this.#cold = this.#coldColumns.has("session_id");
    if (version >= 20 && !this.#cold) throw new Error("Unsupported transcript cold-storage capabilities");
    const index = columns("session_transcript_index_state");
    this.#indexed = ["session_id", "indexed_seq", "needs_rebuild"].every(name => index.has(name));
    if ((version >= 25 || index.size > 0) && !this.#indexed) throw new Error("Unsupported transcript index capabilities");
    this.#classified = active.has("context_eligible");
  }

  /** Include storage availability in incremental fingerprints, not just hot row counts. */
  coldSql(sessionIdExpression: string): string {
    return this.#cold ? `EXISTS (SELECT 1 FROM session_transcript_cold_archives cold WHERE cold.session_id=${sessionIdExpression})` : "0";
  }

  hasColdArchives(): boolean {
    return this.#cold && Boolean(this.db.prepare("SELECT 1 FROM session_transcript_cold_archives LIMIT 1").get());
  }

  hasPendingContext(): boolean {
    return this.#classified && Boolean(this.db.prepare("SELECT 1 FROM session_transcript_active_events WHERE context_eligible IS NULL LIMIT 1").get());
  }

  /** Use the same projection fence for search candidates and individual reads. */
  currentProjectionSql(sessionId: string, options?: { checkContext?: boolean }): string {
    const indexed = this.#indexed ? `COALESCE((SELECT ${indexedThroughLatestSql(sessionId)}
      FROM session_transcript_index_state s WHERE s.session_id=${sessionId}), ${emptyProjectionSql(sessionId)})` : "1";
    return this.#classified && options?.checkContext !== false
      ? `(${indexed}) AND NOT EXISTS (SELECT 1 FROM session_transcript_active_events a WHERE a.session_id=${sessionId} AND a.context_eligible IS NULL)`
      : indexed;
  }

  /** Distinct windows that need a skip decision, before invoking host visibility. */
  exceptionalSessionIdsSql(checkContext: boolean): string {
    const causes: string[] = [];
    if (this.#cold) causes.push("SELECT session_id FROM session_transcript_cold_archives");
    if (this.#indexed) {
      causes.push(`SELECT s.session_id FROM session_transcript_index_state s
        WHERE NOT COALESCE(${indexedThroughLatestSql("s.session_id")}, ${emptyProjectionSql("s.session_id")})`);
      // Probe hot rows only for windows without state; don't scan entire transcript histories.
      causes.push(`SELECT w.session_id FROM session_windows w WHERE NOT EXISTS
        (SELECT 1 FROM session_transcript_index_state s WHERE s.session_id=w.session_id)
        AND NOT (${emptyProjectionSql("w.session_id")})`);
    }
    if (this.#classified && checkContext) {
      causes.push("SELECT session_id FROM session_transcript_active_events WHERE context_eligible IS NULL");
    }
    return causes.length ? `SELECT DISTINCT session_id FROM (${causes.join(" UNION ALL ")})` : "SELECT NULL session_id WHERE 0";
  }

  /**
   * `0` while hot, else the archive's identity `cold:<generation>:<last_seq>` (absent columns read as empty), so an
   * incremental fingerprint stays stable while a session stays archived and changes when it is re-archived or restored.
   */
  coldMarkerSql(sessionIdExpression: string): string {
    if (!this.#cold) return "0";
    const column = (name: string) => this.#coldColumns.has(name) ? `COALESCE(cold.${name},'')` : "''";
    return `COALESCE((SELECT 'cold:'||${column("generation")}||':'||${column("last_seq")}
      FROM session_transcript_cold_archives cold WHERE cold.session_id=${sessionIdExpression}),0)`;
  }

  /**
   * Collects every decoded row: only for callers that bound it with explicit `limits` or need the whole array.
   * Unbounded consumers (session sync, Inside Out, Steward) stream through {@link forEachActiveEvent} instead.
   * Caller owns a transaction so metadata, cold marker, bounds and rows share one snapshot.
   */
  read(sessionId: string, limits: TranscriptReadLimits = {}): TranscriptSnapshot {
    const rows: AgentTranscriptRow[] = [];
    const result = this.forEachActiveEvent(sessionId, row => { rows.push(row); }, limits);
    return result.kind === "ready" ? { kind: "ready", rows } : result;
  }

  /**
   * Streams active events in branch order, decoding one at a time, so huge transcripts never need to be resident.
   * `visit` returning `false` stops early (still `ready`). An `oversized`/`unreadable` result after some visits means
   * the visited prefix was not the whole transcript. Caller owns the snapshot transaction.
   */
  forEachActiveEvent(sessionId: string, visit: (row: AgentTranscriptRow) => boolean | void, limits: TranscriptReadLimits = {}):
    { kind: "ready" } | TranscriptUnavailable {
    const { maxEvents, maxBytes, minSeq, maxSeq, maxCompressedEventBytes, stewardSeenSeq } = limits;
    // Whole-transcript consumers hash this row shape to identify unchanged content.
    return this.forEachWindowEvent(sessionId, ({ seq, eventJson, createdAt }) => visit({ seq, eventJson, createdAt }),
      { maxEvents, maxBytes, minSeq, maxSeq, maxCompressedEventBytes, stewardSeenSeq });
  }

  forEachWindowEvent(sessionId: string, visit: (row: TranscriptWindowRow) => boolean | void, limits: TranscriptWindowLimits = {}):
    { kind: "ready" } | TranscriptUnavailable {
    if (!this.db.isTransaction) throw new Error("Transcript read requires a snapshot transaction");
    // Long-lived audit/source readers may outlive a host migration. Reopen before
    // trusting cached capabilities; absence of old hot rows is not deletion proof.
    if (this.db.prepare("PRAGMA user_version").get()?.user_version !== this.#schemaVersion) return { kind: "stale" };
    if (this.#cold && this.db.prepare("SELECT 1 FROM session_transcript_cold_archives WHERE session_id=?").get(sessionId)) {
      return { kind: "cold" };
    }
    if (!this.db.prepare(`SELECT 1 FROM (SELECT ? sessionId) w WHERE ${this.currentProjectionSql("w.sessionId")}`).get(sessionId)) {
      return { kind: "stale" };
    }
    // Omitted limits fall back to operational `transcripts.*` defaults (`0` = unlimited).
    const maxEvents = bound(limits.maxEvents ?? DEFAULTS.transcripts.maxEvents);
    const maxBytes = bound(limits.maxBytes ?? DEFAULTS.transcripts.maxBytes);
    const maxEventBytes = bound(limits.maxCompressedEventBytes ?? DEFAULTS.transcripts.maxCompressedEventBytes);
    const where = `WHERE a.session_id=? AND a.event_seq BETWEEN ? AND ? AND a.active_position BETWEEN ? AND ?
      ${limits.messagesOnly ? "AND a.message_position IS NOT NULL" : ""}`;
    const params = [sessionId, limits.minSeq ?? Number.MIN_SAFE_INTEGER, limits.maxSeq ?? Number.MAX_SAFE_INTEGER,
      limits.minActivePosition ?? 0, limits.maxActivePosition ?? Number.MAX_SAFE_INTEGER] as const;
    const take = limits.takeActiveEvents || -1;
    const order = limits.newestFirst ? "a.active_position DESC" : "a.active_position";
    const anchor = limits.anchorPosition;
    const useStewardFilter = limits.stewardSeenSeq !== undefined && this.#messageRole
      && !Number.isFinite(maxEvents) && !Number.isFinite(maxBytes);
    const roleFilter = limits.messagesOnly && this.#messageRole
      ? " AND e.message_role IN ('user','assistant')"
      : useStewardFilter
        ? " AND (e.message_role IS NULL OR (a.event_seq <= ? AND e.message_role = 'user') OR (a.event_seq > ? AND e.message_role IN ('user','assistant')))"
        : "";
    const roleParams = useStewardFilter ? [limits.stewardSeenSeq!, limits.stewardSeenSeq!] : [];
    const ordered = `${ACTIVE_EVENTS_FROM} ${where}${roleFilter} ORDER BY ${order} LIMIT ?`;
    // Never put JSON or zstd blobs in the anchor's distance sorter.
    const nearest = `SELECT a.event_seq seq,a.active_position activePosition FROM session_transcript_active_events a
      ${where} ORDER BY abs(a.active_position-?),a.active_position LIMIT ?`;
    const bind = anchor === undefined ? [...params, ...roleParams, take] : [...params, anchor, take];
    const payload = `e.event_json eventJson,e.created_at createdAt
      ${this.#compressed ? ",e.event_zstd compressed,e.event_utf8_bytes rawBytes" : ""}`;
    if (Number.isFinite(maxEvents) || Number.isFinite(maxBytes)) {
      // Fail fast before decoding anything. SQLite's BLOB length measures the database encoding, not decoded UTF-8;
      // non-UTF-8 stores still enforce the byte budget during iteration.
      const bytes = !this.#utf8Storage ? "0" : this.#compressed
        ? "COALESCE(length(CAST(e.event_json AS BLOB)),e.event_utf8_bytes,0)" : "length(CAST(e.event_json AS BLOB))";
      const selection = anchor === undefined ? ordered
        : `FROM (${nearest}) a CROSS JOIN transcript_events e ON e.session_id=? AND e.seq=a.seq`;
      const size = this.db.prepare(`SELECT COUNT(*) n,COALESCE(SUM(bytes),0) bytes FROM (
        SELECT ${bytes} bytes ${selection}
      )`).get(...(anchor === undefined ? bind : [...bind, sessionId]))!;
      if (Number(size.n) > maxEvents || Number(size.bytes) > maxBytes) return { kind: "oversized" };
    }
    let totalBytes = 0, events = 0;
    const point = anchor === undefined ? undefined
      : this.db.prepare(`SELECT ${payload} FROM transcript_events e WHERE e.session_id=? AND e.seq=?`);
    const rows = this.db.prepare(anchor === undefined
      ? `SELECT a.event_seq seq,a.active_position activePosition,${payload} ${ordered}`
      : nearest);
    for (const position of rows.iterate(...bind)) {
      const row = point ? point.get(sessionId, position.seq!) : position;
      if (!row) return { kind: "unreadable" };
      const decoded = decodeStoredTranscriptRow(row, maxEventBytes);
      if (decoded.kind !== "ready") return decoded;
      const { eventJson } = decoded;
      totalBytes += Buffer.byteLength(eventJson);
      if (totalBytes > maxBytes || ++events > maxEvents) return { kind: "oversized" };
      if (visit({ seq: Number(position.seq), activePosition: Number(position.activePosition), eventJson, createdAt: Number(row.createdAt) }) === false) break;
    }
    return { kind: "ready" };
  }
}
