import { DEFAULTS } from "./defaults.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { HOT_PATH_BUSY_TIMEOUT_MS, immediateTransaction, openMemoryDatabase, readTableColumns, readTransaction, requireRegularFile, tableExists, withBusyTimeout } from "./memory-database.js";
import type { ExtractionMessage, MemoryProposal, ProposalDrops } from "./extraction-model.js";
import type { SessionMetadata } from "./session-projector.js";
import { jsonHash } from "./json-hash.js";

export type ExtractionSession = SessionMetadata & {
  chatType: Exclude<SessionMetadata["chatType"], "internal">;
  sessionKey: string; changedAt?: number; sourceRevision?: string;
};
type Checkpoint = { cursor: string | null; context: ExtractionMessage[]; since: number; completeRevision: string | null; policyFingerprint: string | null };
export type ExtractedRecord = { id: string; revision: number; text: string; sessionId: string;
  observedAt: number; evidence: MemoryProposal["evidence"]; metadata: ExtractionSession; judgment: unknown };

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
export const FUNNEL_WHAT_IF_THRESHOLDS = [0.8, 0.7, 0.6, 0.5] as const;
export type FunnelWhatIfCounts = Record<`${(typeof FUNNEL_WHAT_IF_THRESHOLDS)[number]}`, number>;
export const emptyWouldPassAt = (): FunnelWhatIfCounts => ({ "0.8": 0, "0.7": 0, "0.6": 0, "0.5": 0 });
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
const FUNNEL_RETENTION_DAYS = 90;
const FUNNEL_RETENTION_MS = FUNNEL_RETENTION_DAYS * 24 * 60 * 60 * 1000;

function addCounts<T extends Record<string, number>>(total: T, part: Partial<Record<keyof T, unknown>> | undefined): void {
  for (const key of Object.keys(total) as (keyof T)[]) {
    const value = part?.[key];
    if (typeof value === "number" && Number.isFinite(value)) total[key] = (total[key] + value) as T[keyof T];
  }
}

function spread(values: readonly number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1
    ? sorted[mid]!
    : Math.round(((sorted[mid - 1]! + sorted[mid]!) / 2) * 1000) / 1000;
  return { min: sorted[0]!, median, max: sorted.at(-1)! };
}

/**
 * Totals of the per-chunk funnel rows within the retention window: where candidate facts stopped between the model's
 * answer and storage. Read-only. Absent on a store that predates the table or has no rows within the retention window.
 */
function extractionFunnelSummary(db: DatabaseSync) {
  if (!tableExists(db, "extraction_funnel")) return undefined;
  const cutoff = Date.now() - FUNNEL_RETENTION_MS;
  const rows = db.prepare("SELECT session_id,processed_at,stats FROM extraction_funnel WHERE processed_at>=? ORDER BY processed_at,id").all(cutoff);
  if (!rows.length) return undefined;
  const totals = { newMessages: 0, proposed: 0, accepted: 0, written: 0 };
  const dropped: ProposalDrops = { returned: 0, nullAnswer: 0, blank: 0, lowConfidence: 0, unmappedQuote: 0,
    evidenceLimits: 0, noNewEvidence: 0, duplicate: 0, overCap: 0 };
  const rejected: ValidationRejections = { invalidEvidence: 0, stateTooLarge: 0, supportBelowThreshold: 0,
    retentionBelowThreshold: 0, notSupported: 0, evidenceUnavailable: 0 };
  const scores: RejectedScore[] = [];
  const wouldPassAt = emptyWouldPassAt();
  const sessions = new Set<string>();
  for (const row of rows) {
    sessions.add(String(row.session_id));
    const stats = JSON.parse(String(row.stats)) as Partial<ExtractionFunnel> & { written?: number };
    addCounts(totals, stats);
    addCounts(dropped, stats.drops);
    addCounts(rejected, stats.rejections);
    const rowScores = Array.isArray(stats.rejectedScores) ? stats.rejectedScores : [];
    scores.push(...rowScores);
    if (stats.wouldPassAt && typeof stats.wouldPassAt === "object") {
      addCounts(wouldPassAt, stats.wouldPassAt);
    } else if (rowScores.length) {
      // Compatibility for pre-existing funnel rows written before unrounded `wouldPassAt` was recorded.
      for (const [supported, useful, gate] of rowScores) {
        if (gate === "n") continue;
        for (const threshold of FUNNEL_WHAT_IF_THRESHOLDS) {
          if (supported >= threshold && useful >= threshold) {
            const key = String(threshold) as keyof FunnelWhatIfCounts;
            wouldPassAt[key]++;
          }
        }
      }
    }
  }
  const { returned, ...droppedByReason } = dropped;
  return {
    since: new Date(Number(rows[0]!.processed_at)).toISOString(),
    until: new Date(Number(rows.at(-1)!.processed_at)).toISOString(),
    retentionDays: FUNNEL_RETENTION_DAYS,
    chunks: rows.length,
    sessions: sessions.size,
    newMessages: totals.newMessages,
    returned,
    dropped: droppedByReason,
    proposed: totals.proposed,
    rejected,
    accepted: totals.accepted,
    written: totals.written,
    ...(scores.length ? { rejectedScores: {
      judged: scores.length,
      supported: spread(scores.map(([supported]) => supported)),
      useful: spread(scores.map(([, useful]) => useful)),
      // Had both thresholds been this value, this many threshold rejections would have passed validation
      // (storage deduplication still skips already-stored occurrences).
      wouldPassAt,
    } } : {}),
  };
}

export class ExtractionLeaseLostError extends Error {
  constructor() {
    super("Extraction lease lost");
    this.name = "ExtractionLeaseLostError";
  }
}

export function extractionPolicyFingerprint(params: {
  version: string;
  historyMessages: number;
  minSupport: number;
  minRetention: number;
  /** Deprecated for immutable observations, but still hashed: the v0.15.x fingerprint shape must not change. */
  minReplacement: number;
  extractorModel?: string;
  validatorModel?: string;
}): string {
  // Byte-for-byte the v0.15.x shape. Any change rewinds every live checkpoint and replays full histories.
  return jsonHash({
    version: params.version,
    historyMessages: params.historyMessages,
    minSupport: params.minSupport,
    minRetention: params.minRetention,
    minReplacement: params.minReplacement,
    extractorModel: params.extractorModel ?? null,
    validatorModel: params.validatorModel ?? null,
  });
}

export function buildCompleteRevision(sourceRevision: string, policyFingerprint: string): string {
  return JSON.stringify({ sourceRevision, policy: policyFingerprint });
}

function parseCompleteRevision(value: string | null): { sourceRevision: string; policy: string | null } | null {
  if (value === null) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (
      parsed && typeof parsed === "object" && !Array.isArray(parsed) &&
      typeof (parsed as Record<string, unknown>).sourceRevision === "string" &&
      typeof (parsed as Record<string, unknown>).policy === "string"
    ) {
      return {
        sourceRevision: (parsed as Record<string, string>).sourceRevision!,
        policy: (parsed as Record<string, string>).policy!,
      };
    }
  } catch { /* Legacy plain-string complete_revision without policy binding. */ }
  return { sourceRevision: value, policy: null };
}

type StoredCheckpoint = Omit<Checkpoint, "context">;

function storedCheckpoint(row: Record<string, unknown>): StoredCheckpoint {
  return {
    cursor: row.cursor as string | null,
    since: Number(row.extract_since),
    completeRevision: row.complete_revision as string | null,
    policyFingerprint: row.policy_fingerprint as string | null,
  };
}

function resumed(stored: StoredCheckpoint, context: unknown, policyFingerprint: string | null): Checkpoint {
  return {
    cursor: stored.cursor,
    context: JSON.parse(String(context)) as ExtractionMessage[],
    since: stored.since,
    completeRevision: stored.completeRevision,
    policyFingerprint,
  };
}

/**
 * What `checkpoint()` does with a stored row, shared with `fencesToVerify()`:
 * - `backfill`: a broader approved `since` rewinds the cursor and widens the window;
 * - `replay`: a policy change (or unversioned legacy progress) rewinds the cursor;
 * - `adopt-policy`: no progress to discard, so only the fingerprint moves;
 * - `resume`: continue from the stored cursor unchanged.
 */
function checkpointTransition(
  stored: StoredCheckpoint,
  since: number | undefined,
  policyFingerprint: string | undefined,
): "backfill" | "replay" | "adopt-policy" | "resume" {
  if (since !== undefined && since < stored.since) return "backfill";
  if (policyFingerprint === undefined) return "resume";
  const completeRevisionPolicyMismatch =
    stored.completeRevision !== null && parseCompleteRevision(stored.completeRevision)?.policy !== policyFingerprint;
  const policyChanged = stored.policyFingerprint !== policyFingerprint || completeRevisionPolicyMismatch;
  if ((stored.cursor !== null || stored.completeRevision !== null) && policyChanged) return "replay";
  return stored.policyFingerprint !== policyFingerprint ? "adopt-policy" : "resume";
}

function normalize(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/gu, " ");
}

function memoryDigest(normalizedText: string, evidence: MemoryProposal["evidence"]): string {
  const citations = evidence.map(({ messageId, quote }) => JSON.stringify([messageId, normalize(quote)])).sort();
  return jsonHash([normalizedText, citations]);
}

function recordKeys(paths: readonly string[] | undefined): string[][] | undefined {
  return paths?.filter(path => /^[a-f0-9-]+\/[1-9]\d*$/.test(path)).map(path => path.split("/"));
}

const hasAnchorSchema = (db: DatabaseSync) => readTableColumns(db, "extraction_sessions").has("source_fences");

type ExtractionReportCursor = { observedAt: number; id: string } | { sessionId: string };
function selectRecords(db: DatabaseSync, sessionId?: string, paths?: readonly string[],
  page?: { limit: number; after?: { observedAt: number; id: string } }): ExtractedRecord[] {
  if (!hasAnchorSchema(db)) return [];
  const keys = recordKeys(paths);
  if (keys && !keys.length) return [];
  const rows = db.prepare(`SELECT m.*,s.metadata FROM extracted_memories m JOIN extraction_sessions s USING(session_id)
    WHERE status='active' ${sessionId === undefined ? "" : "AND session_id=?"}
    ${keys ? `AND (m.id,m.revision) IN (VALUES ${keys.map(() => "(?,?)").join(",")})` : ""}
    ${page?.after ? "AND (m.observed_at,m.id)>(?,?)" : ""}
    ORDER BY m.observed_at,m.id${page ? " LIMIT ?" : ""}`)
    .all(...(sessionId === undefined ? [] : [sessionId]), ...(keys?.flat() ?? []),
      ...(page?.after ? [page.after.observedAt, page.after.id] : []), ...(page ? [page.limit] : []));
  const metadataBySession = new Map<string, ExtractionSession>();
  const parseMetadata = (sid: string, raw: unknown) => {
    let parsed = metadataBySession.get(sid);
    if (parsed === undefined) {
      parsed = JSON.parse(String(raw)) as ExtractionSession;
      metadataBySession.set(sid, parsed);
    }
    return parsed;
  };
  return rows.map(r => {
    const sid = String(r.session_id);
    return { id: String(r.id), revision: Number(r.revision), text: String(r.text), sessionId: sid,
      observedAt: Number(r.observed_at), evidence: JSON.parse(String(r.evidence)), metadata: parseMetadata(sid, r.metadata), judgment: JSON.parse(String(r.judgment)) };
  });
}

export type ExtractedKey = Pick<ExtractedRecord, "id" | "revision" | "metadata">;

/**
 * Search hot path: one read-only connection, no DDL and no writable open. A store the worker never initialized
 * (missing file or table) reads as empty. `readExtractedKeys` returns only the allowlist columns (`id`, `revision`, metadata).
 */
export function readExtractedRecords(path: string, options: { paths?: readonly string[]; busyTimeoutMs?: number } = {}): ExtractedRecord[] {
  return withReadOnly(path, options.busyTimeoutMs, [], db => selectRecords(db, undefined, options.paths));
}

export function readExtractedKeys(path: string, options: { paths?: readonly string[]; busyTimeoutMs?: number } = {}): ExtractedKey[] {
  const keys = recordKeys(options.paths);
  if (keys && !keys.length) return [];
  return withReadOnly(path, options.busyTimeoutMs, [], db => {
    if (!hasAnchorSchema(db)) return [];
    const rows = db.prepare(`SELECT m.id,m.revision,m.session_id,s.metadata
      FROM extracted_memories m JOIN extraction_sessions s USING(session_id) WHERE status='active'
      ${keys ? "AND (m.id,m.revision) IN (SELECT value->>0, CAST(value->>1 AS INTEGER) FROM json_each(?))" : ""}
      ORDER BY observed_at,id`).all(...(keys ? [JSON.stringify(keys)] : []));
    const metadataBySession = new Map<string, ExtractionSession>();
    return rows.map(r => {
      const sid = String(r.session_id);
      let metadata = metadataBySession.get(sid);
      if (metadata === undefined) {
        metadata = JSON.parse(String(r.metadata)) as ExtractionSession;
        metadataBySession.set(sid, metadata);
      }
      return { id: String(r.id), revision: Number(r.revision), metadata };
    });
  });
}

/** Constant-size identity of the active publication input, changed atomically with the facts. */
export function readExtractedRevision(source: string | DatabaseSync): string | undefined {
  const read = (db: DatabaseSync) => {
    if (!tableExists(db, "extraction_fact_set") || !hasAnchorSchema(db)) return;
    const revision = db.prepare("SELECT revision FROM extraction_fact_set WHERE id=1").get()?.revision;
    return typeof revision === "string" ? revision : undefined;
  };
  return typeof source === "string" ? withReadOnly(source, undefined, undefined, read) : read(source);
}

/** A synthetic generation key preserves the full revision without changing the snapshot/storage format. */
export const extractedRevisionGenerationKey = (revision: string) => `unblock-extracted#factSet=${revision}`;

export function parseExtractionReportCursor(cursor: string) {
  let after: ExtractionReportCursor | undefined;
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (value && typeof value === "object") {
      if ("sessionId" in value && typeof value.sessionId === "string") after = { sessionId: value.sessionId };
      else if ("id" in value && typeof value.id === "string" && "observedAt" in value &&
        typeof value.observedAt === "number" && Number.isSafeInteger(value.observedAt)) after = { observedAt: value.observedAt, id: value.id };
    }
  } catch { /* Invalid encoding or JSON. */ }
  if (!after) throw new Error("Invalid extract report continuation cursor");
  return after;
}

export function extractionReport(db: DatabaseSync, limit = 0, cursor?: string) {
  const after = cursor === undefined ? undefined : parseExtractionReportCursor(cursor);
  if (!tableExists(db, "extracted_memories") || !tableExists(db, "extraction_sessions")) return { status: "not_run" };
  const encode = (next: ExtractionReportCursor) => Buffer.from(JSON.stringify(next)).toString("base64url");
  const probe = (size: number) => Math.min(Number.MAX_SAFE_INTEGER, size + 1);
  return readTransaction(db, () => {
    const sessionAfter = after && "sessionId" in after ? after.sessionId : undefined;
    const memories = sessionAfter !== undefined ? [] : selectRecords(db, undefined, undefined,
      { limit: limit ? probe(limit) : -1, after: after && "observedAt" in after ? after : undefined });
    // The funnel is a fixed-size summary: send it once, with the first page.
    const summary = after === undefined ? extractionFunnelSummary(db) : undefined;
    const funnel = summary ? { funnel: summary } : {};
    if (limit && memories.length > limit) {
      memories.pop();
      const { observedAt, id } = memories.at(-1)!;
      return { memories, sessions: [], ...funnel, next: encode({ observedAt, id }) };
    }
    const remaining = limit - memories.length;
    const sessions = db.prepare(`SELECT session_id,updated_at,error,cursor IS NOT NULL AS checkpointed FROM extraction_sessions
      ${sessionAfter !== undefined ? "WHERE session_id>?" : ""} ORDER BY session_id LIMIT ?`)
      .all(...(sessionAfter !== undefined ? [sessionAfter] : []), limit ? probe(remaining) : -1);
    if (!limit || sessions.length <= remaining) return { memories, sessions, ...funnel };
    sessions.pop();
    const session = sessions.at(-1);
    // If memories used the entire page, resume immediately before the first session.
    return { memories, sessions, ...funnel, next: encode({ sessionId: session ? String(session.session_id) : "" }) };
  });
}

function withReadOnly<T>(path: string, busyTimeoutMs: number | undefined, empty: T, read: (db: DatabaseSync) => T): T {
  if (!existsSync(path)) return empty;
  requireRegularFile(path);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec(`PRAGMA query_only=ON; PRAGMA busy_timeout=${Math.max(0, Math.trunc(busyTimeoutMs ?? HOT_PATH_BUSY_TIMEOUT_MS))}`);
    if (!tableExists(db, "extracted_memories") || !tableExists(db, "extraction_sessions")) return empty;
    return read(db);
  } finally { db.close(); }
}

export class ExtractionStore {
  readonly db;
  constructor(path: string) {
    this.db = openMemoryDatabase(path);
    try {
      const version = this.db.prepare("SELECT version FROM memory_schema WHERE component='extraction'").get()?.version;
      if (version !== undefined && version !== 1 && version !== 2) throw new Error("Unsupported extraction schema");
      this.db.exec(`
      CREATE TABLE IF NOT EXISTS extraction_worker (
        id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT, lease_until INTEGER NOT NULL DEFAULT 0,
        next_run INTEGER NOT NULL DEFAULT 0, live_since INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS extraction_sessions (
        session_id TEXT PRIMARY KEY, metadata TEXT NOT NULL CHECK(json_valid(metadata)), cursor TEXT,
        extract_since INTEGER NOT NULL,
        context TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(context)), updated_at INTEGER NOT NULL,
        error TEXT, complete_revision TEXT, policy_fingerprint TEXT,
        source_fences TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(source_fences))
      ) STRICT;
      CREATE TABLE IF NOT EXISTS extracted_memories (
        id TEXT NOT NULL, revision INTEGER NOT NULL, session_id TEXT NOT NULL REFERENCES extraction_sessions(session_id),
        text TEXT NOT NULL, digest TEXT NOT NULL, evidence TEXT NOT NULL CHECK(json_valid(evidence)),
        observed_at INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('active','superseded','withdrawn')),
        judgment TEXT NOT NULL CHECK(json_valid(judgment)), prompt_version TEXT NOT NULL, created_at INTEGER NOT NULL,
        PRIMARY KEY(id,revision)
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS extracted_current ON extracted_memories(id) WHERE status='active';
      CREATE INDEX IF NOT EXISTS extracted_report ON extracted_memories(observed_at,id) WHERE status='active';
      CREATE UNIQUE INDEX IF NOT EXISTS extracted_duplicate ON extracted_memories(session_id,digest) WHERE status='active';
      CREATE TABLE IF NOT EXISTS extraction_fact_set (
        id INTEGER PRIMARY KEY CHECK(id=1), revision TEXT NOT NULL
      ) STRICT;
      INSERT OR IGNORE INTO extraction_fact_set VALUES(1, lower(hex(randomblob(16))));
      CREATE TABLE IF NOT EXISTS extraction_funnel (
        id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, processed_at INTEGER NOT NULL,
        prompt_version TEXT NOT NULL, stats TEXT NOT NULL CHECK(json_valid(stats))
      ) STRICT;
      CREATE INDEX IF NOT EXISTS extraction_funnel_time ON extraction_funnel(processed_at);
      CREATE TRIGGER IF NOT EXISTS extraction_fact_insert AFTER INSERT ON extracted_memories
      WHEN NEW.status='active' BEGIN
        UPDATE extraction_fact_set SET revision=lower(hex(randomblob(16))) WHERE id=1;
      END;
      CREATE TRIGGER IF NOT EXISTS extraction_fact_update AFTER UPDATE ON extracted_memories
      WHEN OLD.status='active' OR NEW.status='active' BEGIN
        UPDATE extraction_fact_set SET revision=lower(hex(randomblob(16))) WHERE id=1;
      END;
      CREATE TRIGGER IF NOT EXISTS extraction_fact_delete AFTER DELETE ON extracted_memories
      WHEN OLD.status='active' BEGIN
        UPDATE extraction_fact_set SET revision=lower(hex(randomblob(16))) WHERE id=1;
      END;
      CREATE TRIGGER IF NOT EXISTS extraction_fact_scope AFTER UPDATE OF metadata ON extraction_sessions
      WHEN json_extract(NEW.metadata,'$.chatType') IS NOT json_extract(OLD.metadata,'$.chatType')
        AND EXISTS (SELECT 1 FROM extracted_memories WHERE session_id=NEW.session_id AND status='active') BEGIN
        UPDATE extraction_fact_set SET revision=lower(hex(randomblob(16))) WHERE id=1;
      END;
      INSERT OR IGNORE INTO memory_schema VALUES('extraction',2);
    `);
      const cols = readTableColumns(this.db, "extraction_sessions");
      if (!cols.has("complete_revision") || !cols.has("policy_fingerprint")) {
        immediateTransaction(this.db, () => {
          const current = readTableColumns(this.db, "extraction_sessions");
          if (!current.has("complete_revision")) {
            this.db.exec("ALTER TABLE extraction_sessions ADD COLUMN complete_revision TEXT");
          }
          if (!current.has("policy_fingerprint")) {
            this.db.exec("ALTER TABLE extraction_sessions ADD COLUMN policy_fingerprint TEXT");
          }
        });
      }
      if (!readTableColumns(this.db, "extraction_sessions").has("source_fences")) immediateTransaction(this.db, () => {
        if (readTableColumns(this.db, "extraction_sessions").has("source_fences")) return;
        // A legacy scan may already have advanced on a different branch than its active facts.
        // Withhold those facts and replay the same approved window instead of certifying them.
        this.db.exec(`ALTER TABLE extraction_sessions ADD COLUMN source_fences TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(source_fences));
          UPDATE extraction_sessions SET cursor=NULL,context='[]',complete_revision=NULL,error=NULL,updated_at=0
            WHERE EXISTS (SELECT 1 FROM extracted_memories WHERE session_id=extraction_sessions.session_id AND status='active');
          UPDATE extracted_memories SET status='withdrawn' WHERE status='active'`);
      });
      if (version === 1) {
        immediateTransaction(this.db, () => {
          const current = this.db.prepare("SELECT version FROM memory_schema WHERE component='extraction'").get()?.version;
          if (current !== 1) return;
          // Projector v11 suppresses analysis-channel and raw pre-override drafts; clear legacy carry-over context only.
          this.db.exec("UPDATE extraction_sessions SET context='[]' WHERE context<>'[]'");
          this.db.prepare("UPDATE memory_schema SET version=2 WHERE component='extraction'").run();
        });
      }
      this.db.prepare("INSERT OR IGNORE INTO extraction_worker(id,live_since) VALUES(1,?)").run(Date.now());
    } catch (error) { this.db.close(); throw error; }
  }
  close() { this.db.close(); }
  liveSince(): number { return Number(this.db.prepare("SELECT live_since FROM extraction_worker WHERE id=1").get()!.live_since); }
  claim(scheduled: boolean, intervalMs: number): string | undefined {
    const owner = randomUUID(), now = Date.now();
    const result = this.db.prepare(`UPDATE extraction_worker SET owner=?,lease_until=?,next_run=?
      WHERE id=1 AND lease_until<? AND (?=0 OR next_run<=?)`).run(owner, now + DEFAULTS.extraction.leaseMs, now + intervalMs, now, Number(scheduled), now);
    return result.changes ? owner : undefined;
  }
  renew(owner: string, options: { busyTimeoutMs?: number } = {}) {
    const now = Date.now();
    const run = () => this.db.prepare("UPDATE extraction_worker SET lease_until=? WHERE id=1 AND owner=? AND lease_until>=?")
      .run(now + DEFAULTS.extraction.leaseMs, owner, now).changes;
    const changes = options.busyTimeoutMs === undefined ? run() : withBusyTimeout(this.db, options.busyTimeoutMs, run);
    if (!changes) throw new ExtractionLeaseLostError();
  }
  release(owner: string) { this.db.prepare("UPDATE extraction_worker SET owner=NULL,lease_until=0 WHERE id=1 AND owner=?").run(owner); }
  readCheckpoint(sessionId: string): (Checkpoint & { error: string | null }) | undefined {
    const row = this.db.prepare("SELECT cursor,context,extract_since,complete_revision,policy_fingerprint,error FROM extraction_sessions WHERE session_id=?").get(sessionId);
    if (!row) return undefined;
    return {
      cursor: row.cursor as string | null,
      context: JSON.parse(String(row.context)) as ExtractionMessage[],
      since: Number(row.extract_since),
      completeRevision: row.complete_revision as string | null,
      policyFingerprint: row.policy_fingerprint as string | null,
      error: row.error as string | null,
    };
  }
  /** Active facts survive replay, so their source proofs must survive rewinding the scan. */
  fencesToVerify(sessionId: string, scan: boolean, since?: number, policyFingerprint?: string) {
    const row = this.db.prepare(`SELECT cursor,extract_since,complete_revision,policy_fingerprint,source_fences,
      EXISTS (SELECT 1 FROM extracted_memories WHERE session_id=? AND status='active') active
      FROM extraction_sessions WHERE session_id=?`).get(sessionId, sessionId);
    if (!row) return { retained: [], beforeRead: [] };
    const retained: string[] = JSON.parse(String(row.source_fences));
    if (row.active && !retained.length) return null;
    if (!scan) return { retained, beforeRead: retained };
    const stored = storedCheckpoint(row);
    const transition = checkpointTransition(stored, since, policyFingerprint);
    if (transition === "backfill" || transition === "replay") {
      return { retained, beforeRead: [...new Set(stored.cursor === null ? retained : [...retained, stored.cursor])] };
    }
    // A normal chunk read will verify the current cursor itself.
    return { retained, beforeRead: retained.filter(fence => fence !== stored.cursor) };
  }
  /**
   * Read-only twin of `checkpoint()` for an already-complete session: true only when `checkpoint()` would
   * neither write (no metadata change, no backfill/replay/adopt-policy) nor return a different completion,
   * and this owner still holds the lease. Anything else falls through to the write path.
   */
  isUnchangedSession(session: ExtractionSession, owner: string, expectedCompleteRevision: string,
    policyFingerprint: string, since?: number): boolean {
    const row = this.db.prepare(`SELECT s.metadata,s.cursor,s.extract_since,s.complete_revision,s.policy_fingerprint,
      w.owner IS ? AND w.lease_until>=? AS leased
      FROM extraction_sessions s, extraction_worker w WHERE s.session_id=? AND w.id=1`)
      .get(owner, Date.now(), session.sessionId);
    if (!row || !row.leased) return false;
    const stored = storedCheckpoint(row);
    return stored.completeRevision === expectedCompleteRevision &&
      stored.policyFingerprint === policyFingerprint &&
      // `checkpoint()` writes metadata whenever the stored text differs.
      row.metadata === JSON.stringify(session) &&
      // Same decision `checkpoint()` makes, so a broader requested backfill is never skipped.
      checkpointTransition(stored, since, policyFingerprint) === "resume";
  }
  checkpoint(session: ExtractionSession, owner: string, since?: number, policyFingerprint?: string): Checkpoint {
    return immediateTransaction(this.db, () => {
      this.renew(owner);
      this.db.prepare(`INSERT INTO extraction_sessions(session_id,metadata,updated_at,extract_since,policy_fingerprint) VALUES(?,?,?,?,?)
        ON CONFLICT(session_id) DO UPDATE SET metadata=excluded.metadata WHERE metadata IS NOT excluded.metadata`)
        .run(session.sessionId, JSON.stringify(session), Date.now(), since ?? this.liveSince(), policyFingerprint ?? null);
      const row = this.db.prepare("SELECT cursor,context,extract_since,complete_revision,policy_fingerprint FROM extraction_sessions WHERE session_id=?").get(session.sessionId)!;
      const stored = storedCheckpoint(row);
      switch (checkpointTransition(stored, since, policyFingerprint)) {
        case "backfill": {
          // A broader approved backfill replays the session; commit deduplicates source occurrences.
          const nextPolicy = policyFingerprint ?? stored.policyFingerprint;
          this.db.prepare("UPDATE extraction_sessions SET cursor=NULL,context='[]',complete_revision=NULL,extract_since=?,policy_fingerprint=? WHERE session_id=?")
            .run(since!, nextPolicy, session.sessionId);
          return { cursor: null, context: [], since: since!, completeRevision: null, policyFingerprint: nextPolicy };
        }
        case "replay":
          // A prompt or retention-policy change (or unversioned legacy cursor) replays the
          // session from the start with existing facts retained so completion covers the full scan.
          this.db.prepare("UPDATE extraction_sessions SET cursor=NULL,context='[]',complete_revision=NULL,policy_fingerprint=? WHERE session_id=?")
            .run(policyFingerprint!, session.sessionId);
          return { cursor: null, context: [], since: stored.since, completeRevision: null, policyFingerprint: policyFingerprint! };
        case "adopt-policy":
          this.db.prepare("UPDATE extraction_sessions SET policy_fingerprint=? WHERE session_id=?")
            .run(policyFingerprint!, session.sessionId);
          return resumed(stored, row.context, policyFingerprint!);
        case "resume":
          return resumed(stored, row.context, stored.policyFingerprint);
      }
    });
  }
  records(sessionId?: string, paths?: readonly string[]): ExtractedRecord[] {
    return selectRecords(this.db, sessionId, paths);
  }
  reset(sessionId: string, cursor: string | null, owner: string, policyFingerprint?: string) {
    immediateTransaction(this.db, () => {
      this.renew(owner);
      this.db.prepare("UPDATE extracted_memories SET status='withdrawn' WHERE session_id=? AND status='active'").run(sessionId);
      this.db.prepare("UPDATE extraction_sessions SET cursor=?,context='[]',complete_revision=NULL,source_fences='[]',policy_fingerprint=?,error=NULL,updated_at=? WHERE session_id=?")
        .run(cursor, policyFingerprint ?? null, Date.now(), sessionId);
    });
  }
  private assertCheckpointFenced(
    current: Record<string, unknown> | undefined,
    expected: string | null,
    policyFingerprint?: string,
    completeRevision?: string,
  ): string | null {
    if (!current || current.cursor !== expected) throw new Error("Extraction checkpoint changed");
    const storedPolicy = current.policy_fingerprint as string | null;
    if (policyFingerprint !== undefined) {
      if (expected !== null ? storedPolicy !== policyFingerprint : storedPolicy !== null && storedPolicy !== policyFingerprint) {
        throw new Error("Extraction checkpoint changed");
      }
    }
    const nextPolicy = policyFingerprint ?? storedPolicy;
    if (completeRevision !== undefined) {
      const parsed = parseCompleteRevision(completeRevision);
      if (parsed && parsed.policy !== null && nextPolicy !== parsed.policy) {
        throw new Error("Extraction checkpoint changed");
      }
    }
    return nextPolicy;
  }
  completeEmpty(params: { sessionId: string; expected: string | null; owner: string; completeRevision?: string; policyFingerprint?: string }) {
    immediateTransaction(this.db, () => {
      this.renew(params.owner);
      const current = this.db.prepare("SELECT cursor,policy_fingerprint FROM extraction_sessions WHERE session_id=?").get(params.sessionId);
      const nextPolicy = this.assertCheckpointFenced(current, params.expected, params.policyFingerprint, params.completeRevision);
      this.db.prepare("UPDATE extraction_sessions SET updated_at=?,complete_revision=?,policy_fingerprint=?,error=NULL WHERE session_id=?")
        .run(Date.now(), params.completeRevision ?? null, nextPolicy, params.sessionId);
    });
  }
  commit(params: { session: ExtractionSession; expected: string | null; cursor: string; context: ExtractionMessage[];
    accepted: { proposal: MemoryProposal; observedAt: number; judgment: unknown }[]; owner: string; version: string;
    replayedFences?: readonly string[]; completeRevision?: string; policyFingerprint?: string;
    /** Stage counts for this chunk, stored with the checkpoint so a failed or retried chunk is never counted twice. */
    funnel?: ExtractionFunnel }) {
    return immediateTransaction(this.db, () => {
      let written = 0;
      this.renew(params.owner);
      const current = this.db.prepare("SELECT cursor,policy_fingerprint,source_fences FROM extraction_sessions WHERE session_id=?").get(params.session.sessionId);
      const nextPolicy = this.assertCheckpointFenced(current, params.expected, params.policyFingerprint, params.completeRevision);
      for (const { proposal, observedAt, judgment } of params.accepted) {
        const normalizedText = normalize(proposal.text).replace(/[.!]+$/, "");
        const digest = memoryDigest(normalizedText, proposal.evidence);
        // Old active rows have text-only digests. An indexed lookup avoids migrating
        // the table or duplicating the original occurrence on the first policy replay.
        const legacy = this.db.prepare("SELECT evidence FROM extracted_memories WHERE session_id=? AND digest=? AND status='active'")
          .get(params.session.sessionId, createHash("sha256").update(normalizedText).digest("hex"));
        if (legacy && memoryDigest(normalizedText, JSON.parse(String(legacy.evidence))) === digest) continue;
        const result = this.db.prepare(`INSERT INTO extracted_memories VALUES(?,1,?,?,?,?,?,'active',?,?,?)
          ON CONFLICT(session_id,digest) WHERE status='active' DO NOTHING`)
          .run(randomUUID(), params.session.sessionId, proposal.text.trim(), digest, JSON.stringify(proposal.evidence), observedAt,
            JSON.stringify(judgment), params.version, Date.now());
        written += Number(result.changes);
      }
      const fences = new Set<string>(JSON.parse(String(current!.source_fences)));
      // Retire only the forward proof or explicitly reverified anchors from a completed replay.
      let advanced = params.expected !== null && fences.delete(params.expected);
      for (const fence of params.replayedFences ?? []) if (fences.delete(fence)) advanced = true;
      if (advanced || written) fences.add(params.cursor);
      this.db.prepare("UPDATE extraction_sessions SET cursor=?,context=?,updated_at=?,complete_revision=?,policy_fingerprint=?,source_fences=?,error=NULL WHERE session_id=?")
        .run(params.cursor, JSON.stringify(params.context), Date.now(), params.completeRevision ?? null, nextPolicy, JSON.stringify([...fences]), params.session.sessionId);
      if (params.funnel) {
        const now = Date.now();
        this.db.prepare("DELETE FROM extraction_funnel WHERE processed_at<?").run(now - FUNNEL_RETENTION_MS);
        this.db.prepare("INSERT INTO extraction_funnel(session_id,processed_at,prompt_version,stats) VALUES(?,?,?,?)")
          .run(params.session.sessionId, now, params.version, JSON.stringify({ ...params.funnel, written }));
      }
      return written;
    });
  }
  markVerified(sessionId: string, owner: string) {
    immediateTransaction(this.db, () => {
      this.renew(owner);
      this.db.prepare("UPDATE extraction_sessions SET updated_at=max(updated_at+1,?) WHERE session_id=?").run(Date.now(), sessionId);
    });
  }
  error(sessionId: string, code: string, owner: string) {
    immediateTransaction(this.db, () => {
      this.renew(owner);
      this.db.prepare("UPDATE extraction_sessions SET error=?,updated_at=max(updated_at+1,?) WHERE session_id=?").run(code, Date.now(), sessionId);
    });
  }
  report() {
    const funnel = extractionFunnelSummary(this.db);
    return { memories: this.records(), sessions: this.db.prepare("SELECT session_id,updated_at,error,cursor IS NOT NULL AS checkpointed FROM extraction_sessions").all(),
      ...(funnel ? { funnel } : {}) };
  }
}
