import { existsSync } from "node:fs";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { DEFAULTS } from "./defaults.js";
import { redactSecrets } from "./expectations-store.js";
import { ensureSchemaUnderWriteLock, openMemoryDatabase, readTableColumns, tableExists } from "./memory-database.js";
import { writeCrystalHitCounts } from "./memory-crystals.js";
import { isSqliteBusy } from "./sqlite-busy.js";
import { runSqliteWrite, SqliteWriteFailure, writeFailure, writeTransaction, type WriteReply } from "./sqlite-write-lane.js";
import type { SyntheticInputFamily } from "./synthetic-input.js";

// Loaded by the background writer worker with plain Node resolution:
// this module and its imports must stay free of `openclaw`.

/**
 * Stays 1: skill event tables, token columns, and recipe stamps are purely additive, so a rollback to v0.16.0
 * (which rejects any other version) still opens the ledger. Opens self-heal missing additive objects.
 */
export const RECALL_LEDGER_SCHEMA_VERSION = 1;

export type RecallLedgerConfig = {
  enabled: boolean;
  retentionDays: number;
  maxQueueSize?: number;
  shutdownTimeoutMs?: number;
  /** Local-only `fallback_search_events.query_preview` length after secret redaction; `0` = unlimited. */
  fallbackPreviewMaxChars?: number;
  /** How long a turn's whisperer context stays joinable to later memory tool calls; `0` = never expires. */
  turnContextTtlMs?: number;
  /** Turn contexts kept in memory (oldest evicted first); `0` = unlimited. */
  maxTurnContexts?: number;
  /** SQLite BUSY/LOCKED retries before dropping a write; `0` = unlimited (still cancelled on shutdown). */
  maxBusyRetries?: number;
};

/** Who started a turn: a person, a scheduled/heartbeat automation, or a parent agent. */
export const TURN_SOURCES = ["interactive", "cron", "subagent"] as const;
export type TurnSource = typeof TURN_SOURCES[number];
/** Memory Whisperer's part in a turn: it emitted context, considered the turn and emitted nothing, or never ran. */
export const WHISPERER_STATES = ["injected", "skipped", "not_run"] as const;
export type WhispererState = typeof WHISPERER_STATES[number];
/** Manual memory tools counted as a fallback when proactive recall did not already answer. */
export const FALLBACK_TOOLS = ["memory_search", "memory_get"] as const;
export type FallbackTool = typeof FALLBACK_TOOLS[number];

type RecallSource = "whisperer" | "tool" | "drift_rerun";
type RecallRankingMode = "decision" | "retrieval";
type RecallFallbackReason = "key_unavailable" | "all_judgments_failed";
export type RecallQueryOutcome =
  | "emitted"
  | "rejected"
  | "empty"
  | "tool_ok"
  | "degraded"
  | "partial"
  | "missing_key"
  | "unavailable"
  | "timed_out"
  | "cancelled"
  | "skipped"
  | "failed";

export type RecallHitDisposition =
  | "emitted"
  | "returned"
  | "rank_limit"
  | "below_threshold"
  | "judge_failed"
  | "unjudged_cap"
  | "unjudged_deadline"
  | "cooldown"
  | "redundant"
  | "payload_limit";

type ObservedAtBasis = "extracted" | "session_message" | "filename_date" | "unknown";

export type RecallHitLocator = {
  rawLeafId: string;
  docHash?: string;
  qmdSeq?: number;
  chunkPos?: number;
  chunkLen?: number;
  observedAtMs?: number;
  observedAtBasis: ObservedAtBasis;
};

export type RecallBrightnessTrace = {
  /** Baseline score order among candidates eligible for ranking, before brightness or finalist selection. */
  preBrightnessRank?: number;
  brightnessScore?: number;
  brightnessBoost?: number;
  emotionSalience?: number;
  emotionBonus?: number;
};

export type RecallHitRecord = RecallBrightnessTrace & {
  rawLeafId: string;
  passageId: string;
  docHash?: string;
  qmdSeq?: number;
  chunkPos?: number;
  chunkLen?: number;
  corpus: string;
  sourcePath: string;
  startLine: number;
  endLine: number;
  targetSessionId?: string;
  extractedId?: string;
  extractedRevision?: number;
  observedAtMs?: number;
  observedAtBasis: ObservedAtBasis;
  retrievalRank: number;
  retrievalScore?: number;
  usefulnessScore?: number;
  disposition: RecallHitDisposition;
  finalRank?: number;
};

export type RecallQueryRecord = {
  eventKey: string;
  createdAtMs: number;
  agentId: string;
  source: RecallSource;
  sessionId?: string;
  sessionKey?: string;
  runId?: string;
  provider?: string;
  accountId?: string;
  senderId?: string;
  channelId?: string;
  threadId?: string;
  chatType?: string;
  inputFamily?: SyntheticInputFamily;
  lexQuery?: string;
  vecQuery?: string;
  queryFallback: boolean;
  corpora: readonly string[];
  sessionFilterJson?: string;
  rankingMode: RecallRankingMode;
  fallbackReason?: RecallFallbackReason;
  decisionModel?: string;
  minUsefulness?: number;
  outcome: RecallQueryOutcome;
  parentQueryId?: number;
  inputTokens?: number;
  outputTokens?: number;
  recipeHash?: string;
  hits: readonly RecallHitRecord[];
};

type RecallReadRecord = {
  eventKey: string;
  readAtMs: number;
  agentId: string;
  sessionId?: string;
  runId?: string;
  sourcePath: string;
  startLine?: number;
  lineCount?: number;
  status: "ok" | "not_found" | "unavailable";
};

type SkillEventContext = {
  createdAtMs: number;
  agentId: string;
  sessionId?: string;
  sessionKey?: string;
  runId?: string;
};

export type SkillRoutingRecord = SkillEventContext & {
  eventKey: string;
  recipeHash?: string;
  surface?: string;
  catalogRevision?: string;
  mode: "direct" | "search" | "fallback";
  candidateCount: number;
  emitted: readonly string[];
  fresh?: readonly string[];
  scores: readonly { path: string; name: string; score: number }[];
  inputTokens?: number;
  outputTokens?: number;
  elapsedMs?: number;
  outcome: string;
  /**
   * The exact request the router judged (secret-redacted and bounded by the whisperer), so the offline description
   * optimizer replays what routing really saw. Absent on historical rows.
   */
  requestText?: string;
  /** Host chat type of the routed turn (`direct` / `group` / `channel` / ...), for replay privacy filtering. */
  chatType?: string;
  /** Host-supplied sender identity of the routed turn, so person erasure reaches this row directly. */
  provider?: string;
  accountId?: string;
  senderId?: string;
};

type SkillOpenRecord = SkillEventContext & {
  skillPath: string;
  toolName: "read" | "skills_read";
  wasWhispered: boolean;
  wasPinned: boolean;
};

type TurnScope = {
  eventKey: string;
  createdAtMs: number;
  agentId: string;
  sessionKey?: string;
  sessionId?: string;
  runId?: string;
  turnSource: TurnSource;
  whispererState: WhispererState;
  recipeHash?: string;
  /**
   * Host-supplied sender of the turn / tool call (provider and account lowercased, sender verbatim), so person erasure
   * reaches these rows directly. Local-only: never exported to telemetry.
   */
  provider?: string;
  accountId?: string;
  senderId?: string;
};

/** One agent turn (prompt build), the denominator of fallback searches per 100 turns. */
export type RecallTurnRecord = TurnScope & {
  /** Sources Memory Whisperer emitted on this turn. Local-only: never exported to telemetry. */
  injectedPaths?: readonly string[];
};

/** One manual `memory_search` / `memory_get` call joined to its turn's whisperer context. */
export type FallbackSearchEventRecord = TurnScope & {
  tool: FallbackTool;
  /** Matched telemetry context only; never used as sender or run attribution. */
  turnEventKey?: string;
  /** Secret-redacted, length-bounded query (search) or path (get). Local-only: never exported to telemetry. */
  queryPreview?: string;
  resultCount: number;
  /** What the whisperer injected on the joined turn, for local miss analysis. */
  whispererPaths?: readonly string[];
  /** What the tool returned. */
  resultPaths?: readonly string[];
};

export type RecallLedgerEvent =
  | { kind: "query"; record: RecallQueryRecord }
  | { kind: "read"; record: RecallReadRecord }
  | { kind: "skill_routing"; record: SkillRoutingRecord }
  | { kind: "skill_open"; record: SkillOpenRecord }
  | { kind: "turn"; record: RecallTurnRecord }
  | { kind: "fallback_search"; record: FallbackSearchEventRecord };

export type RecallPersonIdentity = {
  provider: string;
  senderId: string;
  accountId?: string;
};

/** Parses YYYY-MM-DD.md filenames (both `2026-11-20.md` under a rooted `memory/` source and `memory/2026-11-20.md`). */
export function parseDailyFilenameDateMs(path: string): number | undefined {
  const match = /(?:^|\/)(\d{4})-(\d{2})-(\d{2})\.md$/u.exec(path);
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const ms = Date.UTC(year, month - 1, day);
  const check = new Date(ms);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    return undefined;
  }
  return ms;
}

const RECIPE_HASH_TYPE = "TEXT NOT NULL DEFAULT 'default'";
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS recall_queries (
  id                  INTEGER PRIMARY KEY,
  event_key           TEXT NOT NULL UNIQUE,
  created_at_ms       INTEGER NOT NULL,
  agent_id            TEXT NOT NULL,
  source              TEXT NOT NULL CHECK (source IN ('whisperer', 'tool', 'drift_rerun')),
  session_id          TEXT,
  session_key         TEXT,
  run_id              TEXT,
  provider            TEXT,
  account_id          TEXT,
  sender_id           TEXT,
  channel_id          TEXT,
  thread_id           TEXT,
  chat_type           TEXT,
  lex_query           TEXT,
  vec_query           TEXT,
  query_fallback      INTEGER NOT NULL DEFAULT 0 CHECK (query_fallback IN (0, 1)),
  corpora_json        TEXT NOT NULL,
  session_filter_json TEXT,
  ranking_mode        TEXT NOT NULL CHECK (ranking_mode IN ('decision', 'retrieval')),
  fallback_reason     TEXT CHECK (fallback_reason IS NULL OR fallback_reason IN ('key_unavailable', 'all_judgments_failed')),
  decision_model      TEXT,
  min_usefulness      REAL,
  outcome             TEXT NOT NULL CHECK (outcome IN (
    'emitted', 'rejected', 'empty', 'tool_ok', 'degraded', 'partial',
    'missing_key', 'unavailable', 'timed_out', 'cancelled', 'skipped', 'failed'
  )),
  parent_query_id     INTEGER REFERENCES recall_queries(id) ON DELETE SET NULL,
  recipe_hash         ${RECIPE_HASH_TYPE}
) STRICT;

CREATE TABLE IF NOT EXISTS recall_hits (
  id                  INTEGER PRIMARY KEY,
  query_id            INTEGER NOT NULL REFERENCES recall_queries(id) ON DELETE CASCADE,
  hit_at_ms           INTEGER NOT NULL,
  raw_leaf_id         TEXT NOT NULL,
  passage_id          TEXT NOT NULL,
  doc_hash            TEXT,
  qmd_seq             INTEGER,
  chunk_pos           INTEGER,
  chunk_len           INTEGER,
  corpus              TEXT NOT NULL,
  source_path         TEXT NOT NULL,
  start_line          INTEGER NOT NULL,
  end_line            INTEGER NOT NULL,
  target_session_id   TEXT,
  extracted_id        TEXT,
  extracted_revision  INTEGER,
  observed_at_ms      INTEGER,
  observed_at_basis   TEXT NOT NULL DEFAULT 'unknown' CHECK (
    observed_at_basis IN ('extracted', 'session_message', 'filename_date', 'unknown')
  ),
  retrieval_rank      INTEGER NOT NULL CHECK (retrieval_rank >= 1),
  retrieval_score     REAL,
  usefulness_score    REAL CHECK (usefulness_score IS NULL OR (usefulness_score >= 0.0 AND usefulness_score <= 1.0)),
  disposition         TEXT NOT NULL CHECK (disposition IN (
    'emitted', 'returned', 'rank_limit', 'below_threshold', 'judge_failed',
    'unjudged_cap', 'unjudged_deadline', 'cooldown', 'redundant', 'payload_limit'
  )),
  final_rank          INTEGER CHECK (final_rank IS NULL OR final_rank >= 1),
  pre_brightness_rank INTEGER,
  brightness_score    REAL,
  brightness_boost    REAL,
  emotion_salience    REAL,
  emotion_bonus       REAL,
  UNIQUE (query_id, retrieval_rank)
) STRICT;

CREATE TABLE IF NOT EXISTS recall_reads (
  id                  INTEGER PRIMARY KEY,
  event_key           TEXT NOT NULL UNIQUE,
  read_at_ms          INTEGER NOT NULL,
  agent_id            TEXT NOT NULL,
  session_id          TEXT,
  run_id              TEXT,
  source_path         TEXT NOT NULL,
  start_line          INTEGER,
  line_count          INTEGER,
  status              TEXT NOT NULL CHECK (status IN ('ok', 'not_found', 'unavailable'))
) STRICT;

CREATE INDEX IF NOT EXISTS idx_recall_queries_time ON recall_queries (created_at_ms);
CREATE INDEX IF NOT EXISTS idx_recall_queries_agent_time ON recall_queries (agent_id, created_at_ms);
CREATE INDEX IF NOT EXISTS idx_recall_queries_origin ON recall_queries (agent_id, provider, account_id, sender_id, created_at_ms);
CREATE INDEX IF NOT EXISTS idx_recall_queries_parent ON recall_queries (parent_query_id) WHERE parent_query_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS recall_queries_agent_run ON recall_queries (agent_id, run_id, created_at_ms);
CREATE INDEX IF NOT EXISTS idx_recall_hits_leaf_time ON recall_hits (raw_leaf_id, hit_at_ms);
CREATE INDEX IF NOT EXISTS idx_recall_hits_doc_time ON recall_hits (doc_hash, hit_at_ms) WHERE doc_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_recall_hits_session_time ON recall_hits (target_session_id, hit_at_ms) WHERE target_session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_recall_hits_disp_time ON recall_hits (disposition, hit_at_ms);
CREATE INDEX IF NOT EXISTS idx_recall_reads_agent_run ON recall_reads(agent_id,run_id);
CREATE INDEX IF NOT EXISTS idx_recall_reads_time ON recall_reads (read_at_ms);
CREATE INDEX IF NOT EXISTS idx_recall_reads_path_time ON recall_reads (source_path, read_at_ms);
CREATE INDEX IF NOT EXISTS idx_recall_hits_path_time ON recall_hits (source_path, hit_at_ms);

CREATE TABLE IF NOT EXISTS skill_routing_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_key TEXT NOT NULL UNIQUE,
  created_at_ms INTEGER NOT NULL,
  agent_id TEXT NOT NULL,
  session_id TEXT,
  session_key TEXT,
  run_id TEXT,
  surface TEXT,
  catalog_revision TEXT,
  mode TEXT NOT NULL CHECK(mode IN ('direct','search','fallback')),
  candidate_count INTEGER NOT NULL,
  fresh_json TEXT CHECK(fresh_json IS NULL OR json_valid(fresh_json)),
  emitted_json TEXT NOT NULL CHECK(json_valid(emitted_json)),
  scores_json TEXT NOT NULL CHECK(json_valid(scores_json)),
  input_tokens INTEGER,
  output_tokens INTEGER,
  elapsed_ms REAL,
  outcome TEXT NOT NULL,
  recipe_hash ${RECIPE_HASH_TYPE},
  request_text TEXT,
  chat_type TEXT,
  provider TEXT,
  account_id TEXT,
  sender_id TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS idx_skill_routing_agent_time ON skill_routing_events (agent_id, created_at_ms);
CREATE INDEX IF NOT EXISTS idx_skill_routing_time ON skill_routing_events (created_at_ms);
CREATE INDEX IF NOT EXISTS idx_skill_routing_agent_run ON skill_routing_events (agent_id, run_id);

CREATE TABLE IF NOT EXISTS skill_open_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at_ms INTEGER NOT NULL,
  agent_id TEXT NOT NULL,
  session_id TEXT,
  session_key TEXT,
  run_id TEXT,
  skill_path TEXT NOT NULL,
  tool_name TEXT NOT NULL CHECK(tool_name IN ('read','skills_read')),
  was_whispered INTEGER NOT NULL CHECK(was_whispered IN (0,1)),
  was_pinned INTEGER NOT NULL CHECK(was_pinned IN (0,1))
) STRICT;
CREATE INDEX IF NOT EXISTS idx_skill_open_agent_time ON skill_open_events (agent_id, created_at_ms);
CREATE INDEX IF NOT EXISTS idx_skill_open_time ON skill_open_events (created_at_ms);
CREATE INDEX IF NOT EXISTS idx_skill_open_agent_run ON skill_open_events (agent_id, run_id);

CREATE TABLE IF NOT EXISTS recall_turns (
  event_key           TEXT PRIMARY KEY,
  created_at_ms       INTEGER NOT NULL,
  agent_id            TEXT NOT NULL,
  session_key         TEXT,
  session_id          TEXT,
  run_id              TEXT,
  turn_source         TEXT NOT NULL CHECK (turn_source IN ('interactive', 'cron', 'subagent')),
  whisperer_state     TEXT NOT NULL CHECK (whisperer_state IN ('injected', 'skipped', 'not_run')),
  recipe_hash         TEXT,
  injected_paths_json TEXT CHECK (injected_paths_json IS NULL OR json_valid(injected_paths_json)),
  provider            TEXT,
  account_id          TEXT,
  sender_id           TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS idx_recall_turns_agent_time ON recall_turns (agent_id, created_at_ms);
CREATE INDEX IF NOT EXISTS idx_recall_turns_time ON recall_turns (created_at_ms);
CREATE INDEX IF NOT EXISTS idx_recall_turns_agent_run ON recall_turns (agent_id, run_id);

CREATE TABLE IF NOT EXISTS fallback_search_events (
  event_key            TEXT PRIMARY KEY,
  turn_event_key       TEXT,
  created_at_ms        INTEGER NOT NULL,
  agent_id             TEXT NOT NULL,
  session_key          TEXT,
  session_id           TEXT,
  run_id               TEXT,
  tool                 TEXT NOT NULL CHECK (tool IN ('memory_search', 'memory_get')),
  turn_source          TEXT NOT NULL CHECK (turn_source IN ('interactive', 'cron', 'subagent')),
  whisperer_state      TEXT NOT NULL CHECK (whisperer_state IN ('injected', 'skipped', 'not_run')),
  recipe_hash          TEXT,
  query_preview        TEXT,
  result_count         INTEGER NOT NULL CHECK (result_count >= 0),
  whisperer_paths_json TEXT CHECK (whisperer_paths_json IS NULL OR json_valid(whisperer_paths_json)),
  result_paths_json    TEXT CHECK (result_paths_json IS NULL OR json_valid(result_paths_json)),
  provider             TEXT,
  account_id           TEXT,
  sender_id            TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS idx_recall_queries_agent_session ON recall_queries (agent_id, session_id, created_at_ms);
CREATE INDEX IF NOT EXISTS idx_recall_turns_agent_session ON recall_turns (agent_id, session_id, created_at_ms);
CREATE INDEX IF NOT EXISTS idx_skill_open_events_agent_session ON skill_open_events (agent_id, session_id, created_at_ms);
CREATE INDEX IF NOT EXISTS idx_skill_routing_events_agent_session ON skill_routing_events (agent_id, session_id, created_at_ms);
CREATE INDEX IF NOT EXISTS idx_recall_reads_agent_session ON recall_reads (agent_id, session_id, read_at_ms);
CREATE INDEX IF NOT EXISTS idx_fallback_search_agent_time ON fallback_search_events (agent_id, created_at_ms);
CREATE INDEX IF NOT EXISTS idx_fallback_search_time ON fallback_search_events (created_at_ms);
CREATE INDEX IF NOT EXISTS idx_fallback_search_agent_run ON fallback_search_events (agent_id, run_id);
`;

const ADDITIVE_TABLES = ["recall_queries", "recall_hits", "recall_reads", "skill_routing_events", "skill_open_events",
  "recall_turns", "fallback_search_events"];
const ADDITIVE_COLUMNS = {
  recall_queries: { input_tokens: "INTEGER", output_tokens: "INTEGER", recipe_hash: RECIPE_HASH_TYPE, input_family: "TEXT" },
  recall_hits: { pre_brightness_rank: "INTEGER", brightness_score: "REAL", brightness_boost: "REAL",
    emotion_salience: "REAL", emotion_bonus: "REAL" },
  skill_routing_events: { fresh_json: "TEXT CHECK(fresh_json IS NULL OR json_valid(fresh_json))", recipe_hash: RECIPE_HASH_TYPE, request_text: "TEXT", chat_type: "TEXT", provider: "TEXT", account_id: "TEXT",
    sender_id: "TEXT" },
  // Sender attribution for person erasure; ledgers created by the first turn-telemetry build gain them on next open.
  recall_turns: { provider: "TEXT", account_id: "TEXT", sender_id: "TEXT" },
  fallback_search_events: { provider: "TEXT", account_id: "TEXT", sender_id: "TEXT", turn_event_key: "TEXT" },
};
/** Indexes added after v1 shipped: an existing v1 database gains them on its next open (all `IF NOT EXISTS`). */
// Brightness reads hits by `source_path`; retention deletes skill events by `created_at_ms` across agents.
// Turn and fallback-search tables (and their indexes) are additive too: an older v1 ledger gains them on its next open.
const ADDITIVE_INDEXES = ["idx_recall_reads_agent_run", "idx_recall_reads_agent_session",
  "idx_skill_routing_events_agent_session",
  "idx_skill_open_events_agent_session",
  "idx_recall_turns_agent_session",
  "idx_recall_queries_agent_session",
  "recall_queries_agent_run", "idx_recall_hits_path_time", "idx_skill_routing_time", "idx_skill_open_time",
  "idx_recall_turns_agent_time", "idx_recall_turns_time", "idx_fallback_search_agent_time", "idx_fallback_search_time",
  "idx_fallback_search_turn", "idx_skill_routing_agent_run", "idx_skill_open_agent_run",
  "idx_recall_turns_agent_run", "idx_fallback_search_agent_run"];
/** Pre-release Phase B builds stamped 2 for the same additive layout; heal those back to 1 for rollback safety. */
const PRE_RELEASE_VERSION = 2;

function ensureRecallLedgerSchema(db: DatabaseSync): void {
  const version = db.prepare("SELECT version FROM memory_schema WHERE component = 'recall_ledger'");
  const pendingColumns = () => Object.entries(ADDITIVE_COLUMNS).flatMap(([table, definitions]) => {
    const columns = readTableColumns(db, table);
    return Object.entries(definitions).flatMap(([name, type]) =>
      columns.has(name) ? [] : [`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`]);
  });
  const indexExists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?");
  const unlinkExists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='unlink_fallback_turn'");
  const supportsJudgmentDeadline = () => String(db.prepare("SELECT sql FROM sqlite_schema WHERE name='recall_hits'").get()?.sql)
    .includes("'unjudged_deadline'");
  const complete = () => ADDITIVE_TABLES.every(table => tableExists(db, table)) &&
    pendingColumns().length === 0 && ADDITIVE_INDEXES.every(name => indexExists.get(name) !== undefined) &&
    unlinkExists.get() !== undefined && supportsJudgmentDeadline();
  const ready = () => {
    const current = version.get()?.version;
    if (current !== undefined && current !== RECALL_LEDGER_SCHEMA_VERSION && current !== PRE_RELEASE_VERSION) {
      throw new Error(`Unsupported recall_ledger schema version: ${String(current)}`);
    }
    return current === RECALL_LEDGER_SCHEMA_VERSION && complete();
  };
  ensureSchemaUnderWriteLock(db, ready, () => {
    db.exec(SCHEMA_SQL);
    for (const alter of pendingColumns()) db.exec(alter);
    if (!supportsJudgmentDeadline()) {
      // SQLite cannot alter a CHECK constraint. Copy by name: old additive columns may be in a different order.
      const columns = [...readTableColumns(db, "recall_hits")].map(name => `"${name.replaceAll('"', '""')}"`).join(", ");
      db.exec("ALTER TABLE recall_hits RENAME TO recall_hits_before_deadline");
      db.exec(SCHEMA_SQL);
      db.exec(`INSERT INTO recall_hits (${columns}) SELECT ${columns} FROM recall_hits_before_deadline;
        DROP TABLE recall_hits_before_deadline;`);
      db.exec(SCHEMA_SQL); // Recreate its indexes after the old names are released.
    }
    // Turn and tool events can be missing or arrive out of order, so don't enforce a foreign key.
    // Erase the link (which can encode the run ID), not the surviving fallback event or its attribution.
    db.exec(`CREATE INDEX IF NOT EXISTS idx_fallback_search_turn ON fallback_search_events (turn_event_key)
        WHERE turn_event_key IS NOT NULL;
      CREATE TRIGGER IF NOT EXISTS unlink_fallback_turn AFTER DELETE ON recall_turns BEGIN
        UPDATE fallback_search_events SET turn_event_key = NULL WHERE turn_event_key = OLD.event_key;
      END;`);
    db.prepare(`INSERT INTO memory_schema (component, version) VALUES ('recall_ledger', ?)
      ON CONFLICT(component) DO UPDATE SET version = excluded.version`).run(RECALL_LEDGER_SCHEMA_VERSION);
  });
}

export function openRecallLedger(path: string, busyTimeoutMs?: number): DatabaseSync {
  const db = openMemoryDatabase(path, { busyTimeoutMs });
  try {
    ensureRecallLedgerSchema(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function finiteOrNull(value: number | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function truncIntOrNull(value: number | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const truncated = Math.trunc(value);
  return Number.isSafeInteger(truncated) ? truncated : null;
}

function positiveIntOrNull(value: number | undefined): number | null {
  const truncated = truncIntOrNull(value);
  return truncated !== null && truncated >= 1 ? truncated : null;
}

function requiredInt(value: number, fallback: number): number {
  const truncated = truncIntOrNull(value);
  return truncated !== null ? truncated : fallback;
}

function clampUnitOrNull(value: number | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function pathsJson(paths: readonly string[] | undefined): string | null {
  return paths?.length ? JSON.stringify(paths) : null;
}

/** Sender keys are normalized like erasure keys: provider and account lowercased, sender verbatim. */
function normalizeSender(r: { provider?: string; accountId?: string; senderId?: string }): readonly [string | null, string | null, string | null] {
  return [
    r.provider?.trim() ? r.provider.trim().toLowerCase() : null,
    r.accountId?.trim() ? r.accountId.trim().toLowerCase() : null,
    r.senderId?.trim() ? r.senderId.trim() : null,
  ];
}

function writeQuery(insertQuery: StatementSync, insertHit: StatementSync, r: RecallQueryRecord, fallbackNow: number): number {
  const createdAtMs = requiredInt(r.createdAtMs, fallbackNow);
  const result = insertQuery.run({
    eventKey: r.eventKey,
    createdAtMs,
    agentId: r.agentId,
    source: r.source,
    sessionId: r.sessionId ?? null,
    sessionKey: r.sessionKey ?? null,
    runId: r.runId ?? null,
    provider: r.provider ?? null,
    accountId: r.accountId ?? null,
    senderId: r.senderId ?? null,
    channelId: r.channelId ?? null,
    threadId: r.threadId ?? null,
    chatType: r.chatType ?? null,
    lexQuery: r.lexQuery ?? null,
    vecQuery: r.vecQuery ?? null,
    queryFallback: r.queryFallback ? 1 : 0,
    corporaJson: JSON.stringify(r.corpora),
    sessionFilterJson: r.sessionFilterJson ?? null,
    rankingMode: r.rankingMode,
    fallbackReason: r.fallbackReason ?? null,
    decisionModel: r.decisionModel ?? null,
    minUsefulness: finiteOrNull(r.minUsefulness),
    outcome: r.outcome,
    parentQueryId: positiveIntOrNull(r.parentQueryId),
    inputTokens: truncIntOrNull(r.inputTokens),
    outputTokens: truncIntOrNull(r.outputTokens),
    recipeHash: r.recipeHash?.trim() || "default",
    inputFamily: r.inputFamily ?? null,
  });
  if (Number(result.changes) <= 0) return 0;
  const queryId = Number(result.lastInsertRowid);
  for (const hit of r.hits) {
    const observedAtMs = truncIntOrNull(hit.observedAtMs);
    const observedAtBasis: ObservedAtBasis = observedAtMs === null ? "unknown" : hit.observedAtBasis;
    insertHit.run({
      queryId,
      createdAtMs,
      rawLeafId: hit.rawLeafId,
      passageId: hit.passageId,
      docHash: hit.docHash ?? null,
      qmdSeq: truncIntOrNull(hit.qmdSeq),
      chunkPos: truncIntOrNull(hit.chunkPos),
      chunkLen: truncIntOrNull(hit.chunkLen),
      corpus: hit.corpus,
      sourcePath: hit.sourcePath,
      startLine: requiredInt(hit.startLine, 1),
      endLine: requiredInt(hit.endLine, 1),
      targetSessionId: hit.targetSessionId ?? null,
      extractedId: hit.extractedId ?? null,
      extractedRevision: truncIntOrNull(hit.extractedRevision),
      observedAtMs,
      observedAtBasis,
      retrievalRank: Math.max(1, requiredInt(hit.retrievalRank, 1)),
      retrievalScore: finiteOrNull(hit.retrievalScore),
      usefulnessScore: clampUnitOrNull(hit.usefulnessScore),
      preBrightnessRank: positiveIntOrNull(hit.preBrightnessRank),
      brightnessScore: finiteOrNull(hit.brightnessScore),
      brightnessBoost: finiteOrNull(hit.brightnessBoost),
      emotionSalience: finiteOrNull(hit.emotionSalience),
      emotionBonus: finiteOrNull(hit.emotionBonus),
      disposition: hit.disposition,
      finalRank: positiveIntOrNull(hit.finalRank),
    });
  }
  return 1;
}

function writeRecallBatchIntoDb(
  db: DatabaseSync,
  events: readonly RecallLedgerEvent[],
  options: { retentionDays?: number; nowMs?: number; prune?: boolean } = {},
): { written: number; pruned: number } {
  const insertQuery = db.prepare(`
    INSERT INTO recall_queries (
      event_key, created_at_ms, agent_id, source,
      session_id, session_key, run_id,
      provider, account_id, sender_id, channel_id, thread_id, chat_type,
      lex_query, vec_query, query_fallback,
      corpora_json, session_filter_json, ranking_mode, fallback_reason, decision_model, min_usefulness,
      outcome, parent_query_id, input_tokens, output_tokens, recipe_hash, input_family
    ) VALUES (
      :eventKey, :createdAtMs, :agentId, :source,
      :sessionId, :sessionKey, :runId,
      :provider, :accountId, :senderId, :channelId, :threadId, :chatType,
      :lexQuery, :vecQuery, :queryFallback,
      :corporaJson, :sessionFilterJson, :rankingMode, :fallbackReason, :decisionModel, :minUsefulness,
      :outcome, :parentQueryId, :inputTokens, :outputTokens, :recipeHash, :inputFamily
    )
    ON CONFLICT(event_key) DO NOTHING
  `);
  const insertHit = db.prepare(`
    INSERT INTO recall_hits (
      query_id, hit_at_ms,
      raw_leaf_id, passage_id, doc_hash, qmd_seq, chunk_pos, chunk_len,
      corpus, source_path, start_line, end_line,
      target_session_id, extracted_id, extracted_revision,
      observed_at_ms, observed_at_basis,
      retrieval_rank, retrieval_score, usefulness_score, disposition, final_rank,
      pre_brightness_rank, brightness_score, brightness_boost, emotion_salience, emotion_bonus
    ) VALUES (
      :queryId, :createdAtMs,
      :rawLeafId, :passageId, :docHash, :qmdSeq, :chunkPos, :chunkLen,
      :corpus, :sourcePath, :startLine, :endLine,
      :targetSessionId, :extractedId, :extractedRevision,
      :observedAtMs, :observedAtBasis,
      :retrievalRank, :retrievalScore, :usefulnessScore, :disposition, :finalRank,
      :preBrightnessRank, :brightnessScore, :brightnessBoost, :emotionSalience, :emotionBonus
    )
  `);
  const insertRead = db.prepare(`
    INSERT INTO recall_reads (
      event_key, read_at_ms, agent_id, session_id, run_id,
      source_path, start_line, line_count, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(event_key) DO NOTHING
  `);

  const insertRouting = db.prepare(`INSERT INTO skill_routing_events (
    event_key, created_at_ms, agent_id, session_id, session_key, run_id, surface, catalog_revision,
    mode, candidate_count, emitted_json, fresh_json, scores_json, input_tokens, output_tokens, elapsed_ms, outcome, recipe_hash,
    request_text, chat_type, provider, account_id, sender_id
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(event_key) DO NOTHING`);
  const insertOpen = db.prepare(`INSERT INTO skill_open_events (
    created_at_ms, agent_id, session_id, session_key, run_id, skill_path, tool_name, was_whispered, was_pinned
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insertTurn = db.prepare(`INSERT INTO recall_turns (
    event_key, created_at_ms, agent_id, session_key, session_id, run_id, provider, account_id, sender_id, turn_source,
    whisperer_state, recipe_hash, injected_paths_json
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(event_key) DO NOTHING`);
  const insertFallback = db.prepare(`INSERT INTO fallback_search_events (
    event_key, created_at_ms, agent_id, session_key, session_id, run_id, provider, account_id, sender_id, tool, turn_source,
    whisperer_state, recipe_hash, query_preview, result_count, whisperer_paths_json, result_paths_json, turn_event_key
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(event_key) DO NOTHING`);
  const scope = (r: TurnScope) => [r.eventKey, requiredInt(r.createdAtMs, fallbackNow), r.agentId, r.sessionKey ?? null,
    r.sessionId ?? null, r.runId ?? null, ...normalizeSender(r)] as const;

  let written = 0;
  let pruned = 0;
  const fallbackNow = Math.trunc(options.nowMs ?? Date.now());
  writeTransaction(db, () => {
    for (const event of events) {
      switch (event.kind) {
        case "query":
          written += writeQuery(insertQuery, insertHit, event.record, fallbackNow);
          break;
        case "read": {
          const r = event.record;
          const result = insertRead.run(
            r.eventKey,
            requiredInt(r.readAtMs, fallbackNow),
            r.agentId,
            r.sessionId ?? null,
            r.runId ?? null,
            r.sourcePath,
            truncIntOrNull(r.startLine),
            truncIntOrNull(r.lineCount),
            r.status,
          );
          if (Number(result.changes) > 0) written++;
          break;
        }
        case "skill_routing": {
          const r = event.record;
          written += Number(insertRouting.run(
            r.eventKey, r.createdAtMs, r.agentId, r.sessionId ?? null, r.sessionKey ?? null, r.runId ?? null,
            r.surface ?? null, r.catalogRevision ?? null, r.mode, r.candidateCount, JSON.stringify(r.emitted), r.fresh ? JSON.stringify(r.fresh) : null,
            JSON.stringify(r.scores), truncIntOrNull(r.inputTokens), truncIntOrNull(r.outputTokens), finiteOrNull(r.elapsedMs), r.outcome,
            r.recipeHash?.trim() || "default", r.requestText?.trim() ? r.requestText : null,
            r.chatType?.trim() ? r.chatType.trim().toLowerCase() : null,
            ...normalizeSender(r),
          ).changes);
          break;
        }
        case "turn": {
          const r = event.record;
          written += Number(insertTurn.run(...scope(r), r.turnSource, r.whispererState, r.recipeHash?.trim() || "default",
            pathsJson(r.injectedPaths)).changes);
          break;
        }
        case "fallback_search": {
          const r = event.record;
          // Producers redact and bound the preview; redact again so a direct batch can never persist a raw credential.
          const preview = r.queryPreview?.trim() ? redactSecrets(r.queryPreview) : null;
          written += Number(insertFallback.run(...scope(r), r.tool, r.turnSource, r.whispererState, r.recipeHash?.trim() || "default",
            preview, Math.max(0, requiredInt(r.resultCount, 0)), pathsJson(r.whispererPaths), pathsJson(r.resultPaths),
            r.turnEventKey ?? null).changes);
          break;
        }
        case "skill_open":
        default: {
          const r = event.record;
          written += Number(insertOpen.run(r.createdAtMs, r.agentId, r.sessionId ?? null, r.sessionKey ?? null, r.runId ?? null,
            r.skillPath, r.toolName, Number(r.wasWhispered), Number(r.wasPinned)).changes);
          break;
        }
      }
    }
    if (options.prune && options.retentionDays && options.retentionDays > 0) {
      const cutoff = Math.trunc((options.nowMs ?? Date.now()) - options.retentionDays * 86_400_000);
      pruned += Number(db.prepare("DELETE FROM recall_queries WHERE created_at_ms < ?").run(cutoff).changes);
      pruned += Number(db.prepare("DELETE FROM recall_reads WHERE read_at_ms < ?").run(cutoff).changes);
      pruned += Number(db.prepare("DELETE FROM skill_routing_events WHERE created_at_ms < ?").run(cutoff).changes);
      pruned += Number(db.prepare("DELETE FROM skill_open_events WHERE created_at_ms < ?").run(cutoff).changes);
      pruned += Number(db.prepare("DELETE FROM recall_turns WHERE created_at_ms < ?").run(cutoff).changes);
      pruned += Number(db.prepare("DELETE FROM fallback_search_events WHERE created_at_ms < ?").run(cutoff).changes);
    }
  });
  return { written, pruned };
}

/** Direct synchronous batch committer (also used in tests and standalone scripts). */
export function writeRecallBatch(
  path: string,
  events: readonly RecallLedgerEvent[],
  options: { retentionDays?: number; nowMs?: number; prune?: boolean } = {},
): { written: number; pruned: number } {
  if (!events.length && !options.prune) return { written: 0, pruned: 0 };
  const db = openRecallLedger(path);
  try {
    return writeRecallBatchIntoDb(db, events, options);
  } finally {
    db.close();
  }
}

type ByWhispererState<T> = Record<WhispererState, T>;
type SearchCounts = Record<TurnSource, Record<FallbackTool, ByWhispererState<number>>>;

/** Turn and manual memory-tool counts for one population (all recipes, or one recipe). */
export type FallbackSearchCounts = {
  turnsBySource: Record<TurnSource, number>;
  turnsBySourceAndState: Record<TurnSource, ByWhispererState<number>>;
  /** Manual memory tool calls by the joined turn's source, the tool, and Memory Whisperer's state on that turn. */
  searches: SearchCounts;
  /** `memory_search` calls per 100 turns of each source; `null` when that source recorded no turns. */
  fallbackPer100TurnsBySource: Record<TurnSource, number | null>;
  /** The same rate within each state; `null` when that source and state recorded no turns. */
  fallbackPer100TurnsBySourceAndState: Record<TurnSource, ByWhispererState<number | null>>;
};

export type FallbackSearchSummary = FallbackSearchCounts & { byRecipe: Record<string, FallbackSearchCounts> };

const bySource = <T>(value: (source: TurnSource) => T) =>
  Object.fromEntries(TURN_SOURCES.map(source => [source, value(source)])) as Record<TurnSource, T>;
const byState = <T>(value: (state: WhispererState) => T) =>
  Object.fromEntries(WHISPERER_STATES.map(state => [state, value(state)])) as ByWhispererState<T>;

function emptyFallbackCounts(): FallbackSearchCounts {
  return {
    turnsBySource: bySource(() => 0),
    turnsBySourceAndState: bySource(() => byState(() => 0)),
    searches: bySource(() => Object.fromEntries(FALLBACK_TOOLS.map(tool => [tool, byState(() => 0)])) as SearchCounts[TurnSource]),
    fallbackPer100TurnsBySource: bySource(() => null),
    fallbackPer100TurnsBySourceAndState: bySource(() => byState(() => null)),
  };
}

function computeFallbackRates(counts: FallbackSearchCounts): void {
  counts.fallbackPer100TurnsBySource = bySource(source => {
    const turns = counts.turnsBySource[source];
    if (!turns) return null;
    const searches = WHISPERER_STATES.reduce((sum, state) => sum + counts.searches[source].memory_search[state], 0);
    return searches * 100 / turns;
  });
  counts.fallbackPer100TurnsBySourceAndState = bySource(source => byState(state => {
    const turns = counts.turnsBySourceAndState[source][state];
    return turns ? counts.searches[source].memory_search[state] * 100 / turns : null;
  }));
}

const isMember = <T extends string>(values: readonly T[], value: unknown): value is T =>
  typeof value === "string" && (values as readonly string[]).includes(value);

/**
 * Read-only fallback-search rollup for one agent over `[sinceMs, untilMs)`. Never creates tables: a ledger that predates
 * `recall_turns` / `fallback_search_events` (or has no ledger at all) reads as zeros. `normalizeRecipe` maps a stored
 * recipe label to the reported key (fleet telemetry hashes arbitrary operator labels); default: the stored label.
 */
export function summarizeFallbackSearchMetrics(db: DatabaseSync, options: {
  agentId: string; sinceMs: number; untilMs: number; normalizeRecipe?: (recipeHash: string) => string;
}): FallbackSearchSummary {
  const { agentId, sinceMs, untilMs, normalizeRecipe = (recipe: string) => recipe } = options;
  const total = emptyFallbackCounts();
  const byRecipe: Record<string, FallbackSearchCounts> = {};
  const recipeCounts = (raw: unknown) => {
    const key = normalizeRecipe(typeof raw === "string" && raw.trim() ? raw.trim() : "default");
    return byRecipe[key] ??= emptyFallbackCounts();
  };
  if (tableExists(db, "recall_turns")) {
    for (const row of db.prepare(`SELECT recipe_hash, turn_source, whisperer_state, count(*) AS n FROM recall_turns
      WHERE agent_id = ? AND created_at_ms >= ? AND created_at_ms < ?
      GROUP BY recipe_hash, turn_source, whisperer_state`).all(agentId, sinceMs, untilMs)) {
      if (!isMember(TURN_SOURCES, row.turn_source) || !isMember(WHISPERER_STATES, row.whisperer_state)) continue;
      const n = Number(row.n);
      const recipe = recipeCounts(row.recipe_hash);
      total.turnsBySource[row.turn_source] += n;
      recipe.turnsBySource[row.turn_source] += n;
      total.turnsBySourceAndState[row.turn_source][row.whisperer_state] += n;
      recipe.turnsBySourceAndState[row.turn_source][row.whisperer_state] += n;
    }
  }
  if (tableExists(db, "fallback_search_events")) {
    for (const row of db.prepare(`SELECT recipe_hash, turn_source, tool, whisperer_state, count(*) AS n FROM fallback_search_events
      WHERE agent_id = ? AND created_at_ms >= ? AND created_at_ms < ?
      GROUP BY recipe_hash, turn_source, tool, whisperer_state`).all(agentId, sinceMs, untilMs)) {
      if (!isMember(TURN_SOURCES, row.turn_source) || !isMember(FALLBACK_TOOLS, row.tool) ||
          !isMember(WHISPERER_STATES, row.whisperer_state)) continue;
      const n = Number(row.n);
      total.searches[row.turn_source][row.tool][row.whisperer_state] += n;
      recipeCounts(row.recipe_hash).searches[row.turn_source][row.tool][row.whisperer_state] += n;
    }
  }
  computeFallbackRates(total);
  for (const counts of Object.values(byRecipe)) computeFallbackRates(counts);
  return { ...total, byRecipe };
}

export type RecallPurgeResult = { queries: number; skillEvents: number; turns: number; fallbackSearches: number };

const emptyPurge = (): RecallPurgeResult => ({ queries: 0, skillEvents: 0, turns: 0, fallbackSearches: 0 });

function recallPersonKeys(identity: RecallPersonIdentity) {
  const [provider, accountId, senderId] = normalizeSender(identity);
  if (!provider || !senderId) throw new Error("provider and senderId are required");
  return { provider, senderId, accountId: accountId ?? undefined };
}

type PurgeTable = "skill_routing_events" | "skill_open_events" | "recall_turns" | "fallback_search_events";

function purgeRecallPersonInDb(
  db: DatabaseSync, { provider, senderId, accountId }: ReturnType<typeof recallPersonKeys>,
): RecallPurgeResult {
  const hasQueries = tableExists(db, "recall_queries"), hasRouting = tableExists(db, "skill_routing_events");
  const hasTurns = tableExists(db, "recall_turns"), hasFallback = tableExists(db, "fallback_search_events");
  if (!hasQueries && !hasRouting && !hasTurns && !hasFallback) return emptyPurge();
  const result = emptyPurge();
  writeTransaction(db, () => {
    const match = "provider=:provider AND sender_id=:sender" + (accountId ? " AND account_id=:account" : "");
    const identity = { provider, sender: senderId, ...accountId ? { account: accountId } : {} };
    // Older ledgers (opened read-write by this purge, never healed) may lack the sender columns on a table.
    const hasIdentity = (table: PurgeTable) => ["provider", "account_id", "sender_id"].every(column =>
      db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column) !== undefined);
    // Routing, turn and fallback-search rows recorded with the sender are erased directly, even when no recall query
    // exists for the session (e.g. Skill Whisperer on, Memory Whisperer off; or a `memory_get`-only run). Attributed rows
    // are matched by identity ONLY: a shared session (e.g. `agent:main:main`) or session id never reaches another
    // sender's rows.
    const routingIdentity = hasRouting && hasIdentity("skill_routing_events");
    const turnIdentity = hasTurns && hasIdentity("recall_turns");
    const fallbackIdentity = hasFallback && hasIdentity("fallback_search_events");
    const counter: Record<PurgeTable, "skillEvents" | "turns" | "fallbackSearches"> = {
      skill_routing_events: "skillEvents", skill_open_events: "skillEvents", recall_turns: "turns", fallback_search_events: "fallbackSearches",
    };
    const identityOf: Record<PurgeTable, boolean> = {
      skill_routing_events: routingIdentity, skill_open_events: false, recall_turns: turnIdentity, fallback_search_events: fallbackIdentity,
    };
    // Capture exactly the rows each purge predicate deletes, including legacy run- and session-linked rows.
    const outcomes = tableExists(db, "memory_outcomes");
    const evidence = new Map<string, Set<string>>();
    const prepareErase = (table: PurgeTable | "recall_queries", where: string) => {
      const capture = outcomes && (table === "recall_queries" || table === "skill_routing_events" || table === "recall_turns");
      const sql = `DELETE FROM ${table} WHERE ${where}`;
      const statement = db.prepare(capture ? sql + " RETURNING agent_id, event_key, rowid AS source_id" : sql);
      return (params: Record<string, string | number>) => {
        if (!capture) return Number(statement.run(params).changes);
        const rows = statement.all(params);
        for (const row of rows) {
          const agent = String(row.agent_id), key = String(row.event_key);
          const ids = evidence.get(agent) ?? new Set<string>();
          evidence.set(agent, ids);
          if (table === "recall_queries") {
            ids.add("query:" + key);
            ids.add("query:" + row.source_id);
          } else if (table === "skill_routing_events") {
            ids.add("route:" + key);
            ids.add("skill_route:" + key);
            ids.add("skill_route:" + row.source_id);
          } else {
            ids.add(key);
          }
        }
        return rows.length;
      };
    };
    const attributed = (["skill_routing_events", "recall_turns", "fallback_search_events"] as const).filter(table => identityOf[table]);
    type Scope = { agent_id: string; session_id: string | null; session_key: string | null; run_id: string | null };
    const scopes = [
      ...hasQueries ? db.prepare(`SELECT DISTINCT agent_id, session_id, session_key, run_id FROM recall_queries WHERE ${match}`).all(identity) : [],
      ...attributed.flatMap(table =>
        db.prepare(`SELECT DISTINCT agent_id, session_id, session_key, run_id FROM ${table} WHERE ${match}`).all(identity)),
    ] as Scope[];
    // A `memory_search` fallback row shares its tool call's event key with that call's recall query, so it is erased with
    // the query even when it predates sender attribution.
    if (hasFallback && hasQueries) {
      result.fallbackSearches += Number(db.prepare(`DELETE FROM fallback_search_events
        WHERE event_key IN (SELECT event_key FROM recall_queries WHERE ${match})`).run(identity).changes);
    }
    for (const table of attributed) {
      result[counter[table]] += prepareErase(table, match)(identity);
    }
    // The person's runs, per agent: run-bound unattributed rows are linked to a person strictly through identity-matched
    // runs (never via another sender's shared session or unattributed foreign runs).
    const runs = new Map<string, Set<string>>();
    const addRun = (agent: string, run: unknown) => {
      if (typeof run === "string" && run) (runs.get(agent) ?? runs.set(agent, new Set()).get(agent)!).add(run);
    };
    for (const scope of scopes) addRun(scope.agent_id, scope.run_id);
    const hasOpen = tableExists(db, "skill_open_events");
    const runBound = [
      ...hasRouting ? ["skill_routing_events" as const] : [], ...hasOpen ? ["skill_open_events" as const] : [],
      ...hasTurns ? ["recall_turns" as const] : [], ...hasFallback ? ["fallback_search_events" as const] : [],
    ];
    // Pass 1 (by own run): on the person's own identity-matched runs, erase every row whose NON-NULL attribution columns
    // are all consistent with the person: sender-less legacy rows `(NULL, NULL, NULL)`, and partially attributed rows such
    // as a `memory_get` recorded as `(NULL, NULL, sender)` when the host omitted `messageChannel`, or an account-less row
    // for this `(provider, sender)`. A row carrying a different provider, account or sender is never touched. This runs
    // before checking whether any foreign run remains in the session. Open events carry no sender.
    const consistent = "(provider IS NULL OR provider = :provider) AND (sender_id IS NULL OR sender_id = :sender)" +
      (accountId ? " AND (account_id IS NULL OR account_id = :account)" : "");
    for (const table of runBound) {
      const owned = identityOf[table] ? consistent : "1 = 1";
      const removeByRun = prepareErase(table, `agent_id = :agent AND run_id = :run AND ${owned}`);
      for (const [agent, agentRuns] of runs) {
        for (const run of agentRuns) {
          const runParams: Record<string, string> = identityOf[table]
            ? { agent, run, ...identity }
            : { agent, run };
          result[counter[table]] += removeByRun(runParams);
        }
      }
    }
    // The person's own identity-matched queries are erased now (their scopes and linked fallback rows were captured above),
    // so every recall query still left in the session below belongs to someone not proven to be this person.
    if (hasQueries) result.queries = prepareErase("recall_queries", match)(identity);
    // Deduplicate Pass-2 scopes by `(agent_id, session_id, session_key)` — Pass 1 already captured every `run_id`.
    const pass2Scopes = new Map<string, { agent_id: string; session_id: string | null; session_key: string | null }>();
    for (const scope of scopes) {
      const session = scope.session_id ?? null, sessionKey = scope.session_key ?? null;
      if (session === null && sessionKey === null) continue;
      pass2Scopes.set(JSON.stringify([scope.agent_id, session, sessionKey]), { agent_id: scope.agent_id, session_id: session, session_key: sessionKey });
    }
    // Foreign evidence: ANY non-null attribution column conflicting with the person (another provider, account or
    // sender), even with `sender_id IS NULL` (e.g. `('discord', NULL, NULL)` or `('slack', 'other-acct', NULL)`). The
    // exact negation of Pass 1's consistent-attribution predicate, so no row is ever both erasable and foreign.
    const other = `NOT (${consistent})`;
    const prepareBySession = (sqlForColumn: (column: "session_id" | "session_key") => string) => ({
      bySession: db.prepare(sqlForColumn("session_id")),
      bySessionKey: db.prepare(sqlForColumn("session_key")),
    });
    const otherSenders = [
      ...hasQueries ? [prepareBySession(col => `SELECT 1 FROM recall_queries WHERE agent_id = :agent AND ${col} = :val AND ${other} LIMIT 1`)] : [],
      ...attributed.map(table => prepareBySession(col => `SELECT 1 FROM ${table} WHERE agent_id = :agent AND ${col} = :val AND ${other} LIMIT 1`)),
    ];
    // Any remaining run-bound row survived Pass 1 only because it conflicts with the person or sits on a run that is not
    // identity-matched to them, so it may belong to another sender in a shared session (e.g. `agent:main:main`): never
    // treat that session as solo.
    const foreignRuns = runBound.map(table => prepareBySession(col =>
      `SELECT 1 FROM ${table} WHERE agent_id = :agent AND ${col} = :val AND run_id IS NOT NULL LIMIT 1`));
    // Recall queries are not run-bound-erased in Pass 1, so ANY query left in the session (e.g. run B's `(slack, NULL, UA)`
    // when purging `(slack, acct-a, UA)`: consistent, yet not identity-matched to the person) marks it shared, unless it
    // sits on one of the person's own identity-matched runs.
    const remainingQueries = hasQueries
      ? prepareBySession(col => `SELECT DISTINCT run_id FROM recall_queries WHERE agent_id = :agent AND ${col} = :val`)
      : undefined;
    // Memoized strictly AFTER Pass 1 and `DELETE recall_queries` above: Pass 2 only deletes consistent run-less rows,
    // which can never change `otherSenders`, `foreignRuns`, or `remainingQueries`.
    const sharedMemo = new Map<string, boolean>();
    const isSharedForColumn = (agent: string, kind: "bySession" | "bySessionKey", val: string): boolean => {
      const key = `${kind}\0${agent}\0${val}`;
      const cached = sharedMemo.get(key);
      if (cached !== undefined) return cached;
      const base = { agent, val };
      const shared = otherSenders.some(stmts => stmts[kind].get({ ...base, ...identity }))
        || foreignRuns.some(stmts => stmts[kind].get(base))
        || (remainingQueries?.[kind].all(base) as { run_id: string | null }[] | undefined ?? [])
          .some(({ run_id }) => !run_id || !runs.get(agent)?.has(run_id));
      sharedMemo.set(key, shared);
      return shared;
    };
    const isSharedWithOther = (agent: string, session: string | null, sessionKey: string | null) =>
      (session !== null && isSharedForColumn(agent, "bySession", session))
      || (sessionKey !== null && isSharedForColumn(agent, "bySessionKey", sessionKey));
    // Pass 2 (run-less rows only): erase a run-less row in the person's unshared session only when ALL of its non-null
    // attribution columns are consistent with the person (the same predicate as Pass 1), so a run-less row carrying a
    // conflicting provider, account or sender is never erased. Check BOTH the triggering scope and each candidate row's
    // own `(session_id, session_key)` for foreign evidence before deleting it. Never adopt foreign `run_id`s.
    const deleteRunlessIfUnshared = (table: PurgeTable) => {
      const select = prepareBySession(col => `SELECT rowid AS id, session_id, session_key FROM ${table} WHERE agent_id = :agent AND
        ${identityOf[table] ? consistent : "1 = 1"} AND run_id IS NULL AND ${col} = :val`);
      const remove = prepareErase(table, "rowid = :id");
      const seen = new Set<number>();
      for (const scope of pass2Scopes.values()) {
        if (isSharedWithOther(scope.agent_id, scope.session_id, scope.session_key)) continue;
        const candidates: { id: number; session_id: string | null; session_key: string | null }[] = [];
        if (scope.session_id !== null) {
          candidates.push(...select.bySession.all({ agent: scope.agent_id, val: scope.session_id, ...identityOf[table] ? identity : {} }) as typeof candidates);
        }
        if (scope.session_key !== null) {
          candidates.push(...select.bySessionKey.all({ agent: scope.agent_id, val: scope.session_key, ...identityOf[table] ? identity : {} }) as typeof candidates);
        }
        for (const row of candidates) {
          if (seen.has(row.id)) continue;
          seen.add(row.id);
          if (isSharedWithOther(scope.agent_id, row.session_id ?? null, row.session_key ?? null)) continue;
          result[counter[table]] += remove({ id: row.id });
        }
      }
    };
    if (pass2Scopes.size) for (const table of runBound) deleteRunlessIfUnshared(table);
    // A receipt can predate recall_turns or belong to a query-only run. Remove matching whisper receipts so the next
    // Outcome Ledger sweep cannot recreate erased `receipt:<run>` outcomes from surviving source rows.
    const allRuns = new Set<string>();
    for (const [agent, agentRuns] of runs) {
      const ids = outcomes ? (evidence.get(agent) ?? new Set<string>()) : undefined;
      for (const run of agentRuns) {
        allRuns.add(run);
        ids?.add("receipt:" + run);
      }
      if (ids) evidence.set(agent, ids);
    }
    if (allRuns.size && tableExists(db, "person_whisper_receipts")) {
      db.prepare("DELETE FROM person_whisper_receipts WHERE run_id IN (SELECT value FROM json_each(?))")
        .run(JSON.stringify([...allRuns]));
    }
    // Numeric legacy ids can coincide with another sender's event key. A surviving source owns that key.
    const keepQuery = hasQueries ? `AND NOT EXISTS (SELECT 1 FROM recall_queries q WHERE q.agent_id=memory_outcomes.agent_id
      AND q.event_key=substr(evidence_turn_id,7) AND evidence_turn_id LIKE 'query:%')` : "";
    for (const [agent, ids] of evidence) {
      db.prepare(`DELETE FROM memory_outcomes WHERE agent_id=? AND evidence_turn_id IN (SELECT value FROM json_each(?)) ${keepQuery}`)
        .run(agent, JSON.stringify([...ids]));
    }
  });
  return result;
}

/**
 * Operator erasure for one person's recall history (queries, hits, linked skill events, turns and fallback searches);
 * never creates tables.
 */
export function purgeRecallPerson(path: string, identity: RecallPersonIdentity, busyTimeoutMs?: number): RecallPurgeResult {
  // Validate the required keys even if there is no database.
  const keys = recallPersonKeys(identity);
  if (!existsSync(path)) return emptyPurge();
  const db = openMemoryDatabase(path, { busyTimeoutMs });
  try {
    return purgeRecallPersonInDb(db, keys);
  } finally {
    db.close();
  }
}

type WorkerRequestPayload =
  | { kind: "batch"; path: string; events: readonly RecallLedgerEvent[]; options: { retentionDays: number; nowMs: number; prune: boolean } }
  | { kind: "crystal_hits"; path: string; counts: Map<string, Map<string, number>> }
  | { kind: "purge"; path: string; identity: RecallPersonIdentity }
  | { kind: "shutdown" };

type WorkerRequest = WorkerRequestPayload & { id: number };

type WorkerResponse = { id: number } & WriteReply<{ written: number } | RecallPurgeResult | null>;

/**
 * Persistent worker handler exported by name so the single background worker thread
 * reuses open SQLite connections across batches without spinning up a V8 isolate per event.
 * @public loaded by name from the persistent worker thread
 */
export function createRecallWorkerHandler(): {
  handle: (request: WorkerRequest) => WorkerResponse;
  closeAll: () => void;
} {
  const openDbs = new Map<string, DatabaseSync>();
  const getDb = (path: string): DatabaseSync => {
    let db = openDbs.get(path);
    if (!db) {
      // Back off in the per-path queue, not on the worker shared by other paths.
      db = openRecallLedger(path, 0);
      openDbs.set(path, db);
    }
    return db;
  };
  const closeAll = () => {
    for (const db of openDbs.values()) {
      try { db.close(); } catch { /* best-effort on worker shutdown */ }
    }
    openDbs.clear();
  };
  const handle = (request: WorkerRequest): WorkerResponse => {
    if (request.kind === "shutdown") {
      closeAll();
      return { id: request.id, ok: true, result: null };
    }
    try {
      if (request.kind === "crystal_hits") {
        const written = writeCrystalHitCounts(request.path, request.counts);
        return { id: request.id, ok: true, result: { written } };
      }
      if (request.kind === "batch") {
        const db = getDb(request.path);
        const result = writeRecallBatchIntoDb(db, request.events, request.options);
        return { id: request.id, ok: true, result };
      }
      const existing = openDbs.get(request.path);
      if (existing) {
        return { id: request.id, ok: true, result: purgeRecallPersonInDb(existing, recallPersonKeys(request.identity)) };
      }
      return { id: request.id, ok: true, result: purgeRecallPerson(request.path, request.identity, 0) };
    } catch (error) {
      const failure = writeFailure(request.kind, error);
      // Drop potentially broken handle so the next batch reopens cleanly.
      const broken = openDbs.get(request.path);
      if (request.kind !== "crystal_hits" && (failure.unknownOutcome || !isSqliteBusy(failure)) && broken) {
        openDbs.delete(request.path);
        try { broken.close(); } catch { /* ignore */ }
      }
      return { id: request.id, ok: false, failure };
    }
  };
  return { handle, closeAll };
}

type PendingTask =
  | { kind: "batch"; dbPath: string; events: RecallLedgerEvent[] }
  | { kind: "crystal_hits"; dbPath: string; counts: Map<string, Map<string, number>>; size: number }
  | { kind: "purge"; dbPath: string; identity: RecallPersonIdentity; resolve: (value: RecallPurgeResult) => void; reject: (error: unknown) => void };

type WorkerHandle = {
  worker: Worker;
  pending: Map<number, { resolve: (value: WorkerResponse) => void; reject: (error: unknown) => void }>;
  terminated: boolean;
};

type CrystalHitDrop = {
  operation: "crystal_hits"; dbPath: string; count: number;
  reason: "overflow" | SqliteWriteFailure["reason"];
  errcode?: number; primaryErrcode?: number; message?: string;
};

/**
 * Per-path SQLite write lane backed by a single lazy persistent Worker thread.
 * `enqueue` is strictly O(1) and synchronous with zero SQLite I/O on the Gateway thread.
 */
export class RecallLedgerWriter {
  #queues = new Map<string, PendingTask[]>();
  #queuedEvents = 0;
  #inFlightEvents = 0;
  #lastPrunedAt = new Map<string, number>();
  #handle?: WorkerHandle;
  #nextRpcId = 1;
  #draining = new Map<string, Promise<void>>();
  #closePromise?: Promise<void>;
  #retentionDays: number;
  #maxQueueSize: number;
  #maxBusyRetries: number;
  #pruneIntervalMs: number;
  #shutdownTimeoutMs: number;
  #onError?: (error: unknown) => void;
  #onDrop?: () => void;
  #onCrystalDrop?: (drop: CrystalHitDrop) => void;
  #enqueued = 0;
  #written = 0;
  #dropped = 0;
  #errors = 0;
  #closed = false;
  #aborted = false;
  readonly #retryAbort = new AbortController();

  constructor(options: Pick<RecallLedgerConfig, "maxQueueSize" | "shutdownTimeoutMs"> & {
    retentionDays?: number;
    pruneIntervalMs?: number;
    maxBusyRetries?: number;
    onCrystalDrop?: (drop: CrystalHitDrop) => void;
    onError?: (error: unknown) => void;
    onDrop?: () => void;
  } = {}) {
    this.#retentionDays = options.retentionDays ?? DEFAULTS.recallLedger.defaultRetentionDays;
    const maxQueueSize = options.maxQueueSize ?? DEFAULTS.recallLedger.maxQueueSize;
    this.#maxQueueSize = maxQueueSize === 0 ? Infinity : Math.max(1, maxQueueSize);
    this.#maxBusyRetries = options.maxBusyRetries ?? DEFAULTS.recallLedger.maxBusyRetries;
    if (!Number.isSafeInteger(this.#maxBusyRetries) || this.#maxBusyRetries < 0) throw new RangeError("Invalid maxBusyRetries");
    this.#pruneIntervalMs = Math.max(1, options.pruneIntervalMs ?? DEFAULTS.recallLedger.pruneIntervalMs);
    const shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULTS.recallLedger.shutdownTimeoutMs;
    this.#shutdownTimeoutMs = shutdownTimeoutMs === 0 ? 0 : Math.max(100, shutdownTimeoutMs);
    this.#onError = options.onError;
    this.#onDrop = options.onDrop;
    this.#onCrystalDrop = options.onCrystalDrop;
  }

  incrementCrystalHits(dbPath: string, agentId: string, ids: readonly string[]): void {
    const unique = new Set(ids); // A crystal counts once per finalized delivery.
    if (!unique.size) return;
    if (this.#closed || this.#queuedEvents + this.#inFlightEvents + unique.size > this.#maxQueueSize) {
      this.#dropCrystalHits(dbPath, unique.size, this.#closed ? "shutdown" : "overflow");
      return;
    }
    const queue = this.#queueFor(dbPath);
    let task = queue.at(-1);
    if (task?.kind !== "crystal_hits") {
      task = { kind: "crystal_hits", dbPath, counts: new Map(), size: 0 };
      queue.push(task);
    }
    let hits = task.counts.get(agentId);
    if (!hits) task.counts.set(agentId, hits = new Map());
    for (const id of unique) hits.set(id, (hits.get(id) ?? 0) + 1);
    task.size += unique.size;
    this.#queuedEvents += unique.size;
    this.#enqueued += unique.size;
    this.#scheduleDrain(dbPath);
  }

  #dropCrystalHits(dbPath: string, count: number, reason: CrystalHitDrop["reason"], error?: unknown) {
    this.#dropped += count;
    const failure = error instanceof SqliteWriteFailure ? error.failure : writeFailure("crystal_hits", error);
    this.#onCrystalDrop?.({ operation: "crystal_hits", dbPath, count, reason,
      errcode: failure.errcode, primaryErrcode: failure.primaryErrcode, ...(error ? { message: failure.message } : {}) });
  }

  enqueue(dbPath: string, event: RecallLedgerEvent): boolean {
    if (this.#closed || this.#aborted || this.#queuedEvents + this.#inFlightEvents >= this.#maxQueueSize) {
      this.#dropped++;
      this.#onDrop?.();
      return false;
    }
    const queue = this.#queueFor(dbPath);
    const tail = queue.at(-1);
    if (tail?.kind === "batch") {
      tail.events.push(event);
    } else {
      queue.push({ kind: "batch", dbPath, events: [event] });
    }
    this.#queuedEvents++;
    this.#enqueued++;
    this.#scheduleDrain(dbPath);
    return true;
  }

  /** One turn (prompt build); non-blocking, written by the background worker. */
  recordTurn(dbPath: string, record: RecallTurnRecord): void {
    this.enqueue(dbPath, { kind: "turn", record });
  }

  /** One manual `memory_search` / `memory_get` call; non-blocking, written by the background worker. */
  recordFallbackSearch(dbPath: string, record: FallbackSearchEventRecord): void {
    this.enqueue(dbPath, { kind: "fallback_search", record });
  }

  /** Orders person erasure behind any previously accepted writes so queued events cannot resurrect deleted rows. */
  async purgePerson(dbPath: string, identity: RecallPersonIdentity): Promise<RecallPurgeResult> {
    if (this.#closed) {
      if (this.#closePromise) await this.#closePromise;
      return purgeRecallPerson(dbPath, identity);
    }
    return new Promise((resolve, reject) => {
      this.#queueFor(dbPath).push({ kind: "purge", dbPath, identity, resolve, reject });
      this.#scheduleDrain(dbPath);
    });
  }

  #ensureWorker(): WorkerHandle {
    if (this.#aborted) throw new Error("Recall ledger writer shutdown timed out");
    if (this.#handle && !this.#handle.terminated) return this.#handle;
    const worker = new Worker(
      `
      const { parentPort, workerData } = require("node:worker_threads");
      if (workerData.module.endsWith(".ts")) require("node:module").createRequire(workerData.module)("tsx/esm/api").register();
      const ready = import(workerData.module).then(({ createRecallWorkerHandler }) => createRecallWorkerHandler());
      let chain = Promise.resolve();
      parentPort.on("message", (request) => {
        chain = chain.then(async () => {
          const handler = await ready;
          const response = handler.handle(request);
          parentPort.postMessage(response);
          if (request.kind === "shutdown") parentPort.close();
        }).catch((error) => {
          parentPort.postMessage({ id: request.id, ok: false, failure: { operation: request.kind,
            message: error instanceof Error ? error.message : String(error), unknownOutcome: true } });
          if (request.kind === "shutdown") parentPort.close();
        });
      });
      `,
      {
        eval: true,
        execArgv: [],
        workerData: { module: import.meta.url },
      },
    );
    const handle: WorkerHandle = { worker, pending: new Map(), terminated: false };
    worker.on("message", (response: WorkerResponse) => {
      const pending = handle.pending.get(response.id);
      if (!pending) return;
      handle.pending.delete(response.id);
      if (handle.pending.size === 0) worker.unref();
      pending.resolve(response);
    });
    worker.on("error", error => this.#retireWorker(handle, error));
    worker.on("exit", (code) => {
      this.#retireWorker(handle, handle.pending.size > 0 ? new Error(`Recall ledger worker exited unexpectedly (code ${code})`) : undefined);
    });
    worker.unref();
    this.#handle = handle;
    return handle;
  }

  #retireWorker(handle: WorkerHandle, error?: unknown): void {
    if (handle.terminated) return;
    handle.terminated = true;
    if (this.#handle === handle) this.#handle = undefined;
    for (const pending of handle.pending.values()) pending.reject(error);
    handle.pending.clear();
  }

  #rpc(request: WorkerRequestPayload): Promise<WorkerResponse> {
    const handle = this.#ensureWorker();
    const id = this.#nextRpcId++;
    handle.worker.ref();
    return new Promise((resolve, reject) => {
      handle.pending.set(id, { resolve, reject });
      try {
        handle.worker.postMessage({ ...request, id });
      } catch (error) {
        handle.pending.delete(id);
        if (handle.pending.size === 0) handle.worker.unref();
        reject(error);
      }
    });
  }

  #discardPendingQueue(reason: Error): void {
    for (const queue of this.#queues.values()) for (const task of queue) {
      if (task.kind === "batch") {
        this.#dropped += task.events.length;
        for (let i = 0; i < task.events.length; i++) this.#onDrop?.();
      } else if (task.kind === "crystal_hits") {
        this.#dropCrystalHits(task.dbPath, task.size, "shutdown");
      } else {
        task.reject(reason);
      }
    }
    this.#queues.clear();
    this.#queuedEvents = 0;
  }

  #queueFor(path: string) {
    let queue = this.#queues.get(path);
    if (!queue) this.#queues.set(path, queue = []);
    return queue;
  }

  #scheduleDrain(path: string): void {
    if (this.#draining.has(path) || this.#aborted) return;
    const queue = this.#queues.get(path)!;
    // Coalesce synchronous bursts on the same tick before shipping a batch to the worker.
    this.#draining.set(path, Promise.resolve().then(() => this.#drainLoop(queue)).finally(() => {
      this.#draining.delete(path);
      if (queue.length && !this.#aborted) this.#scheduleDrain(path);
      else this.#queues.delete(path);
    }));
  }

  async #rpcWithBusyRetry(request: WorkerRequestPayload) {
    return runSqliteWrite(() => this.#rpc(request), this.#maxBusyRetries, this.#retryAbort.signal);
  }

  async #drainLoop(queue: PendingTask[]): Promise<void> {
    while (queue.length > 0 && !this.#aborted) {
      const task = queue.shift()!;
      if (task.kind !== "purge") {
        const size = task.kind === "batch" ? task.events.length : task.size;
        this.#queuedEvents -= size;
        this.#inFlightEvents += size;
        try {
          const nowMs = Date.now();
          const prune = task.kind === "batch" && nowMs - (this.#lastPrunedAt.get(task.dbPath) ?? 0) >= this.#pruneIntervalMs;
          const result = await this.#rpcWithBusyRetry(task.kind === "batch" ? {
            kind: "batch", path: task.dbPath, events: task.events, options: { retentionDays: this.#retentionDays, nowMs, prune },
          } : { kind: "crystal_hits", path: task.dbPath, counts: task.counts });
          if (result && "written" in result) {
            this.#written += result.written;
          }
          if (prune) this.#lastPrunedAt.set(task.dbPath, nowMs);
        } catch (error) {
          this.#errors++;
          if (task.kind === "crystal_hits") {
            this.#dropCrystalHits(task.dbPath, size, error instanceof SqliteWriteFailure ? error.reason : "unknown_outcome", error);
          } else {
            this.#dropped += size;
            this.#onError?.(error);
          }
        } finally {
          this.#inFlightEvents -= size;
        }
      } else {
        try {
          const response = await this.#rpcWithBusyRetry({
            kind: "purge",
            path: task.dbPath,
            identity: task.identity,
          });
          task.resolve((response as RecallPurgeResult | null) ?? emptyPurge());
        } catch (error) {
          this.#errors++;
          this.#onError?.(error);
          task.reject(error);
        }
      }
    }
  }

  async flush(): Promise<void> {
    while (!this.#aborted && this.#draining.size) await Promise.all(this.#draining.values());
  }

  /** Timeout 0 drains all accepted work before shutting down the worker. */
  close(timeoutMs = this.#shutdownTimeoutMs): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#closed = true;
    const runClose = async () => {
      const shutdown = async () => {
        await this.flush();
        const handle = this.#handle;
        if (handle && !handle.terminated) {
          try {
            await this.#rpc({ kind: "shutdown" });
          } catch {
            // Worker may already be exiting.
          }
          if (!handle.terminated) {
            await handle.worker.terminate().catch(() => undefined);
            this.#retireWorker(handle);
          }
        }
      };
      if (timeoutMs === 0) return shutdown();
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          shutdown(),
          new Promise<void>((resolve) => {
            timer = setTimeout(() => {
              this.#aborted = true;
              const timeoutError = new Error(`Recall ledger shutdown timed out after ${timeoutMs}ms`);
              this.#retryAbort.abort(timeoutError);
              this.#discardPendingQueue(timeoutError);
              const handle = this.#handle;
              if (handle && !handle.terminated) {
                this.#retireWorker(handle, timeoutError);
                void handle.worker.terminate().catch(() => undefined).finally(() => resolve());
              } else {
                resolve();
              }
            }, timeoutMs);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };
    this.#closePromise = runClose();
    return this.#closePromise;
  }

  stats() {
    return {
      enqueued: this.#enqueued,
      written: this.#written,
      dropped: this.#dropped,
      errors: this.#errors,
    };
  }
}
