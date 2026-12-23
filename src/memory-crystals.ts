import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { UnknownWriteOutcome, writeTransaction } from "./sqlite-write-lane.js";
import { canonicalCorpora, derivedObservationTokens } from "./deep-thought-store.js";
import { DEFAULTS } from "./defaults.js";
import { redactSecrets } from "./expectations-store.js";
import {
  createMemoryReaders, ensureSchemaUnderWriteLock, inTransaction, openMemoryDatabase, tableExists, withBusyTimeout, withReadOnlyMemoryDb,
} from "./memory-database.js";

// Loaded by plain-Node workers (Steward crystallizer) and the Memory Whisperer hot path: keep this module free of `openclaw`.

/**
 * Memory Crystals: durable, citation-anchored syntheses of many memory chunks.
 *
 * - `memory_crystals`: one row per crystal. `stm` crystals may go stale (`stale_after_ms`); `ltm` crystals never do.
 *   `audience_key` is fixed by the first write: a later revision can never widen who may see a crystal.
 * - `memory_crystal_members`: the exact evidence chunks (doc hash + chunk span + quote sha256) the current revision
 *   was synthesized from. Replaced wholesale on every revision.
 * - `core_memories`: retroactive anchors. "A memory is core if and only if it changed a durable structure": when a
 *   crystal's title/summary changes, the evidence that was new to that revision is recorded here. Dedup per
 *   `(agent_id, source_kind, target_id, corpus, source_path, doc_hash)` so retries never duplicate.
 *
 * Read helpers never create or migrate a database; they return empty results for a missing file or table.
 */

export const MEMORY_CRYSTALS_COMPONENT = "memory_crystals";
export const MEMORY_CRYSTALS_SCHEMA_VERSION = 1;

/** Shared contract with the Steward. Additive changes are installed on existing v1 databases. */
export const MEMORY_CRYSTALS_SCHEMA = `CREATE TABLE IF NOT EXISTS memory_crystals (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  tier TEXT NOT NULL CHECK(tier IN ('stm', 'ltm')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  audience_key TEXT NOT NULL,
  corpora_json TEXT NOT NULL CHECK(json_valid(corpora_json)),
  status TEXT NOT NULL CHECK(status IN ('active', 'retired')),
  cluster_id TEXT,
  input_digest TEXT NOT NULL,
  recipe_hash TEXT NOT NULL DEFAULT 'default',
  brightness REAL NOT NULL DEFAULT 0.5,
  hit_count INTEGER NOT NULL DEFAULT 0 CHECK(hit_count >= 0),
  created_ms INTEGER NOT NULL,
  verified_ms INTEGER NOT NULL,
  stale_after_ms INTEGER
) STRICT;

CREATE TABLE IF NOT EXISTS memory_crystal_members (
  crystal_id TEXT NOT NULL REFERENCES memory_crystals(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
  corpus TEXT NOT NULL,
  source_path TEXT NOT NULL,
  doc_hash TEXT NOT NULL,
  chunk_pos INTEGER NOT NULL CHECK(chunk_pos >= 0),
  chunk_len INTEGER NOT NULL CHECK(chunk_len > 0),
  quote_sha256 TEXT NOT NULL,
  observed_ms INTEGER,
  cited INTEGER NOT NULL DEFAULT 1 CHECK(cited IN (0, 1)),
  PRIMARY KEY (crystal_id, ordinal)
) STRICT;

CREATE TABLE IF NOT EXISTS memory_crystal_skips (
  agent_id TEXT NOT NULL,
  audience_key TEXT NOT NULL,
  input_digest TEXT NOT NULL,
  recipe_hash TEXT NOT NULL,
  skip_reason TEXT,
  skipped_at_ms INTEGER NOT NULL,
  PRIMARY KEY (agent_id, audience_key, input_digest, recipe_hash)
) STRICT;

CREATE TABLE IF NOT EXISTS core_memories (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK(source_kind IN ('crystal_revision', 'dossier_revision', 'voltaire_shift', 'expectation_surprise')),
  target_id TEXT NOT NULL,
  corpus TEXT NOT NULL,
  source_path TEXT NOT NULL,
  doc_hash TEXT,
  quote_excerpt TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_memory_crystals_agent_status_tier ON memory_crystals(agent_id, status, tier, brightness);
CREATE INDEX IF NOT EXISTS idx_memory_crystals_agent_audience ON memory_crystals(agent_id, status, audience_key);
CREATE INDEX IF NOT EXISTS idx_memory_crystals_agent_digest ON memory_crystals(agent_id, input_digest);
CREATE INDEX IF NOT EXISTS idx_core_memories_agent_time ON core_memories(agent_id, created_ms);
CREATE INDEX IF NOT EXISTS idx_core_memories_agent_source ON core_memories(agent_id, corpus, source_path);

CREATE TABLE IF NOT EXISTS memory_crystals_revision (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  rev INTEGER NOT NULL DEFAULT 0
) STRICT;
INSERT OR IGNORE INTO memory_crystals_revision (id, rev) VALUES (1, 0);
CREATE TRIGGER IF NOT EXISTS trg_memory_crystals_rev_ins AFTER INSERT ON memory_crystals BEGIN
  UPDATE memory_crystals_revision SET rev = rev + 1 WHERE id = 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_memory_crystals_rev_del AFTER DELETE ON memory_crystals BEGIN
  UPDATE memory_crystals_revision SET rev = rev + 1 WHERE id = 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_memory_crystals_rev_upd
AFTER UPDATE OF tier, revision, title, summary, audience_key, corpora_json, status, brightness, verified_ms, stale_after_ms, input_digest, recipe_hash
ON memory_crystals BEGIN
  UPDATE memory_crystals_revision SET rev = rev + 1 WHERE id = 1;
END;`;

const TABLES = ["memory_crystals", "memory_crystal_members", "core_memories"] as const;

export const CRYSTAL_TIERS = ["stm", "ltm"] as const;
export const CRYSTAL_STATUSES = ["active", "retired"] as const;
export const CORE_MEMORY_SOURCE_KINDS = ["crystal_revision", "dossier_revision", "voltaire_shift", "expectation_surprise"] as const;

export type CrystalTier = typeof CRYSTAL_TIERS[number];
export type CrystalStatus = typeof CRYSTAL_STATUSES[number];
export type CoreMemorySourceKind = typeof CORE_MEMORY_SOURCE_KINDS[number];

/** Default `brightness` for a new crystal (schema default). */
export const DEFAULT_CRYSTAL_BRIGHTNESS = 0.5;
/** Default minimum overlap coefficient between the turn and a crystal's `title + summary` tokens. */
export const DEFAULT_CRYSTAL_MATCH_MIN_TOKEN_OVERLAP = 0.35;
/** Default minimum shared meaningful tokens: one shared word is never enough to fire. */
export const DEFAULT_CRYSTAL_MATCH_MIN_SHARED_TOKENS = 2;
/** Default additive rank boost for `ltm` crystals: enough to break ties, too small to beat a clearly better `stm` match. */
export const DEFAULT_CRYSTAL_LTM_RANK_BOOST = 0.01;

/* ───────────────────────────── Types ───────────────────────────── */

export type CrystalMemberInput = {
  corpus: string;
  sourcePath: string;
  docHash: string;
  chunkPos: number;
  chunkLen: number;
  /** Lowercase/uppercase hex sha256 of the exact quoted chunk text (stored lowercase). */
  quoteSha256: string;
  observedMs?: number | null;
  /** Whether the synthesis cited this evidence. Defaults to true for callers supplying only citations. */
  cited?: boolean;
  /**
   * Optional short excerpt of the quoted text. Never persisted on the member row (the contract stores only the hash);
   * used as `core_memories.quote_excerpt` when this member triggers a revision. Redacted before writing.
   */
  quoteExcerpt?: string;
};

export type CrystalMember = {
  ordinal: number;
  corpus: string;
  sourcePath: string;
  docHash: string;
  chunkPos: number;
  chunkLen: number;
  quoteSha256: string;
  observedMs: number | null;
  cited: boolean;
};

export type MemoryCrystal = {
  id: string;
  agentId: string;
  tier: CrystalTier;
  revision: number;
  title: string;
  summary: string;
  audienceKey: string;
  corpora: string[];
  status: CrystalStatus;
  clusterId: string | null;
  inputDigest: string;
  recipeHash: string;
  brightness: number;
  hitCount: number;
  createdMs: number;
  verifiedMs: number;
  staleAfterMs: number | null;
  /** Present on `getCrystal` / `upsertCrystal` results (and matcher results with `includeMembers`). */
  members?: CrystalMember[];
};

/** Evidence the caller asserts triggered a revision (must identify a new, cited member). */
export type CrystalTriggeringEvidence = {
  corpus: string;
  sourcePath: string;
  docHash?: string | null;
  quoteExcerpt?: string;
  /** Per-anchor reason; falls back to the revision reason. */
  reason?: string;
};

export type UpsertCrystalInput = {
  id: string;
  agentId: string;
  /** Tier for a NEW crystal (default `stm`). Ignored on existing crystals: use `promoteCrystalToLtm`. */
  tier?: CrystalTier;
  title: string;
  summary: string;
  /** Audience for a NEW crystal. Locked afterwards: a mismatch rejects the whole write. */
  audienceKey: string;
  /** Corpora the crystal draws on. Every member's corpus is always added (the ACL must cover all evidence). */
  corpora: readonly string[];
  /** At least one member is required. Ordinals follow array order. */
  members: readonly CrystalMemberInput[];
  /** Evidence fingerprint. Matching both this and the recipe is a pure re-verification. */
  inputDigest: string;
  clusterId?: string | null;
  recipeHash?: string;
  /** `[0, 1]`. New crystals default to 0.5; existing crystals keep theirs when omitted. */
  brightness?: number;
  /** `stm` expiry (epoch ms). Ignored (always `NULL`) for `ltm`. Omitted on an update = keep the current value. */
  staleAfterMs?: number | null;
  /** When supplied, restricts new cited anchors to these members and can customize their excerpts and reasons. */
  triggeringMembers?: readonly CrystalTriggeringEvidence[];
  /** Why the crystal changed (stored on each core memory). */
  revisionReason?: string;
  nowMs?: number;
};

export type UpsertCrystalAction = "created" | "verified" | "refreshed" | "revised" | "ignored_retired" | "ignored_audience";

export type UpsertCrystalResult = {
  /**
   * - `created`: new crystal.
   * - `verified`: same evidence and recipe; verification and brightness updated, decay extended only with hits.
   * - `refreshed`: inputs changed but title and summary did not: members replaced, no revision bump or core memory.
   * - `revised`: title or summary changed: revision bumped, members replaced, core memories recorded.
   * - `ignored_retired`: the id names a retired crystal; nothing was written.
   * - `ignored_audience`: the id names a crystal of another audience; nothing was written.
   */
  action: UpsertCrystalAction;
  crystal: MemoryCrystal;
  /** Core-memory anchors newly recorded by this call (retries that dedup are not counted). */
  coreMemoriesAdded: CoreMemory[];
  /** True when the caller passed an `audienceKey` different from the locked one. */
  audienceLocked: boolean;
};

export type CoreMemory = {
  id: string;
  agentId: string;
  sourceKind: CoreMemorySourceKind;
  targetId: string;
  corpus: string;
  sourcePath: string;
  docHash: string | null;
  quoteExcerpt: string;
  reason: string;
  createdMs: number;
};

export type RecordCoreMemoryInput = {
  agentId: string;
  sourceKind: CoreMemorySourceKind;
  targetId: string;
  corpus: string;
  sourcePath: string;
  docHash?: string | null;
  quoteExcerpt: string;
  reason: string;
  nowMs?: number;
};

export type RecordCoreMemoryResult = { recorded: boolean; coreMemory: CoreMemory };

export type ListCrystalsFilter = {
  agentId: string;
  status?: CrystalStatus;
  tier?: CrystalTier;
  audienceKey?: string;
  /** `0` or omitted = unlimited. */
  limit?: number;
};

export type ListCoreMemoriesFilter = {
  agentId: string;
  sourceKind?: CoreMemorySourceKind;
  targetId?: string;
  /** `0` or omitted = unlimited. */
  limit?: number;
};

export type MemoryCrystalsSummary = {
  total: number;
  byTier: Record<CrystalTier, number>;
  byStatus: Record<CrystalStatus, number>;
  /** Active crystals per tier (what the whisperer can actually surface, before ACL/staleness). */
  activeByTier: Record<CrystalTier, number>;
  coreMemoriesCount: number;
  coreMemoriesBySourceKind: Record<CoreMemorySourceKind, number>;
};

export type CrystalMatchQuery = {
  agentId: string;
  /** The current user turn (or any text) to match against crystal `title + summary`. */
  queryText: string;
  /** Exact audience keys the caller may see. Empty = nothing matches. "all" is an explicit open host policy. */
  audienceKeys: readonly string[] | "all";
  /** Every corpus a crystal draws on must be in this set. Empty = nothing matches. */
  allowedCorpora: readonly string[];
  /** Minimum overlap coefficient in `[0, 1]` (default 0.35). */
  minTokenOverlap?: number;
  /** Minimum shared meaningful tokens (default 2; `0` is clamped to 1). */
  minSharedTokens?: number;
  /** Maximum matches returned; `0` or omitted = unlimited. */
  maxResults?: number;
  /** Staleness clock (default `Date.now()`). */
  nowMs?: number;
  /** Additive rank boost for `ltm` (default 0.01). */
  ltmRankBoost?: number;
  /** Attach `members` to each matched crystal (one extra indexed read per match). Default false. */
  includeMembers?: boolean;
};

export type CrystalMatch = {
  crystal: MemoryCrystal;
  /** Final rank score: `matchScore * (0.7 + 0.3 * clamp(brightness)) + (ltm ? ltmRankBoost : 0)`. */
  score: number;
  /** Raw overlap coefficient `|shared| / min(|query tokens|, |crystal tokens|)`. */
  matchScore: number;
  sharedTokens: number;
};

/* ───────────────────────────── Validation & mapping ───────────────────────────── */

function requireText(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw new TypeError(`MemoryCrystals ${field} must be a non-empty string`);
  if (value.includes("\0")) throw new TypeError(`MemoryCrystals ${field} must not contain NUL characters`);
  return value.trim();
}

function requireEnum<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) throw new TypeError(`MemoryCrystals ${field} must be one of ${allowed.join(", ")}`);
  return value as T;
}

function requireRedacted(value: unknown, field: string): string {
  const text = redactSecrets(requireText(value, field)).trim();
  if (!text) throw new TypeError(`MemoryCrystals ${field} must not be blank after redaction`);
  return text;
}

function optionalTime(value: unknown, field: string): number | null {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new RangeError(`MemoryCrystals ${field} must be a non-negative integer`);
  return value as number;
}

function requireBrightness(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) throw new RangeError("MemoryCrystals brightness must be within 0..1");
  return value;
}

function requireLimit(limit: number | undefined, field = "limit"): number {
  const value = limit ?? 0;
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`MemoryCrystals ${field} must be a non-negative integer (0 = unlimited)`);
  return value;
}

function boundedUnit(value: number | undefined, fallback: number, field: string): number {
  const resolved = value ?? fallback;
  if (!Number.isFinite(resolved) || resolved < 0 || resolved > 1) throw new RangeError(`MemoryCrystals ${field} must be between 0 and 1`);
  return resolved;
}

const SHA256_HEX = /^[0-9a-f]{64}$/u;

type NormalizedMember = Omit<CrystalMember, "ordinal"> & { quoteExcerpt?: string };

function normalizeMembers(members: unknown): NormalizedMember[] {
  if (!Array.isArray(members) || !members.length) throw new TypeError("MemoryCrystals members must contain at least one member");
  return members.map((raw: CrystalMemberInput, index) => {
    if (!raw || typeof raw !== "object") throw new TypeError(`MemoryCrystals members[${index}] must be an object`);
    const quoteSha256 = typeof raw.quoteSha256 === "string" ? raw.quoteSha256.trim().toLowerCase() : "";
    if (!SHA256_HEX.test(quoteSha256)) throw new TypeError(`MemoryCrystals members[${index}].quoteSha256 must be a 64-char hex sha256`);
    const chunkPos = raw.chunkPos, chunkLen = raw.chunkLen;
    if (!Number.isSafeInteger(chunkPos) || chunkPos < 0) throw new RangeError(`MemoryCrystals members[${index}].chunkPos must be a non-negative integer`);
    if (!Number.isSafeInteger(chunkLen) || chunkLen <= 0) throw new RangeError(`MemoryCrystals members[${index}].chunkLen must be a positive integer`);
    return {
      corpus: requireText(raw.corpus, `members[${index}].corpus`),
      sourcePath: requireText(raw.sourcePath, `members[${index}].sourcePath`),
      docHash: requireText(raw.docHash, `members[${index}].docHash`),
      chunkPos, chunkLen, quoteSha256, cited: raw.cited !== false,
      observedMs: optionalTime(raw.observedMs, `members[${index}].observedMs`),
      ...(typeof raw.quoteExcerpt === "string" && raw.quoteExcerpt.trim() ? { quoteExcerpt: raw.quoteExcerpt } : {}),
    };
  });
}

function parseCorpora(text: unknown): string[] | undefined {
  if (typeof text !== "string") return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return Array.isArray(value) && value.every(item => typeof item === "string") ? value as string[] : undefined;
  } catch { return undefined; }
}

const nullableText = (value: unknown) => value === null || value === undefined ? null : String(value);
const nullableNumber = (value: unknown) => value === null || value === undefined ? null : Number(value);

function crystal(row: Record<string, unknown>): MemoryCrystal {
  return {
    id: String(row.id), agentId: String(row.agent_id), tier: row.tier as CrystalTier, revision: Number(row.revision),
    title: String(row.title), summary: String(row.summary), audienceKey: String(row.audience_key),
    corpora: parseCorpora(row.corpora_json) ?? [], status: row.status as CrystalStatus, clusterId: nullableText(row.cluster_id),
    inputDigest: String(row.input_digest), recipeHash: String(row.recipe_hash), brightness: Number(row.brightness),
    hitCount: Number(row.hit_count), createdMs: Number(row.created_ms), verifiedMs: Number(row.verified_ms),
    staleAfterMs: nullableNumber(row.stale_after_ms),
  };
}

function member(row: Record<string, unknown>): CrystalMember {
  return {
    ordinal: Number(row.ordinal), corpus: String(row.corpus), sourcePath: String(row.source_path), docHash: String(row.doc_hash),
    chunkPos: Number(row.chunk_pos), chunkLen: Number(row.chunk_len), quoteSha256: String(row.quote_sha256),
    observedMs: nullableNumber(row.observed_ms), cited: row.cited !== 0,
  };
}

function coreMemory(row: Record<string, unknown>): CoreMemory {
  return {
    id: String(row.id), agentId: String(row.agent_id), sourceKind: row.source_kind as CoreMemorySourceKind,
    targetId: String(row.target_id), corpus: String(row.corpus), sourcePath: String(row.source_path), docHash: nullableText(row.doc_hash),
    quoteExcerpt: String(row.quote_excerpt), reason: String(row.reason), createdMs: Number(row.created_ms),
  };
}

const clampUnit = (value: number) => Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;

/* ───────────────────────────── Schema & connections ───────────────────────────── */

function hasTables(db: DatabaseSync, tables: readonly string[] = TABLES): boolean {
  return tables.every(table => tableExists(db, table));
}

/** Create or additively migrate the v1 schema. Idempotent; refuses unknown versions. */
export function ensureMemoryCrystalsSchema(db: DatabaseSync): void {
  db.exec("CREATE TABLE IF NOT EXISTS memory_schema (component TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT");
  const hasCitedColumn = () => db.prepare("SELECT 1 FROM pragma_table_info('memory_crystal_members') WHERE name='cited'").get() !== undefined;
  const ready = () => {
    const version = db.prepare("SELECT version FROM memory_schema WHERE component=?").get(MEMORY_CRYSTALS_COMPONENT)?.version;
    if (version !== undefined && version !== MEMORY_CRYSTALS_SCHEMA_VERSION) throw new Error("Unsupported memory_crystals schema version");
    return version === MEMORY_CRYSTALS_SCHEMA_VERSION && hasTables(db) && tableExists(db, "memory_crystal_skips") &&
      tableExists(db, "memory_crystals_revision") && hasCitedColumn();
  };
  // The lock-free `ready()` fast path avoids taking the write lock on every open.
  ensureSchemaUnderWriteLock(db, ready, () => {
    db.exec(MEMORY_CRYSTALS_SCHEMA);
    if (!hasCitedColumn()) db.exec("ALTER TABLE memory_crystal_members ADD COLUMN cited INTEGER NOT NULL DEFAULT 1 CHECK(cited IN (0, 1))");
    db.prepare("INSERT OR IGNORE INTO memory_schema VALUES (?,?)").run(MEMORY_CRYSTALS_COMPONENT, MEMORY_CRYSTALS_SCHEMA_VERSION);
  });
}

/**
 * Open `path` read-only (never creating or migrating it), run `fn`, and close. A missing/non-regular file or an open
 * failure yields `fallback`; a DB without the tables flows through the read helpers' empty results.
 */
export function withReadOnlyMemoryCrystals<T>(path: string, fallback: T, fn: (db: DatabaseSync) => T): T {
  if (!path) return fallback;
  return withReadOnlyMemoryDb(path, fallback, fn, { tolerateOpenError: true, queryOnly: true });
}

type DbSource = string | DatabaseSync | MemoryCrystalsStore;

function readWith<T>(source: DbSource, fallback: T, fn: (db: DatabaseSync) => T): T {
  if (typeof source === "string") return withReadOnlyMemoryCrystals(source, fallback, fn);
  return fn(source instanceof MemoryCrystalsStore ? source.db : source);
}

/* ───────────────────────────── Core memories ───────────────────────────── */

function coreMemoryId(agentId: string, sourceKind: string, targetId: string, corpus: string, sourcePath: string, docHash: string | null): string {
  const key = JSON.stringify([agentId, sourceKind, targetId, corpus, sourcePath, docHash]);
  return `core_${createHash("sha256").update(key).digest("hex")}`;
}

/**
 * Record a retroactive core-memory anchor. Idempotent per `(agent_id, source_kind, target_id, corpus, source_path,
 * doc_hash)`: a retry returns the existing row with `recorded: false`. Creates the schema on first use.
 */
export function recordCoreMemory(db: DatabaseSync, input: RecordCoreMemoryInput): RecordCoreMemoryResult {
  ensureMemoryCrystalsSchema(db);
  const agentId = requireText(input.agentId, "agentId");
  const sourceKind = requireEnum(input.sourceKind, CORE_MEMORY_SOURCE_KINDS, "sourceKind");
  const targetId = requireText(input.targetId, "targetId");
  const corpus = requireText(input.corpus, "corpus");
  const sourcePath = requireText(input.sourcePath, "sourcePath");
  const docHash = input.docHash === undefined || input.docHash === null ? null : requireText(input.docHash, "docHash");
  const quoteExcerpt = requireRedacted(input.quoteExcerpt, "quoteExcerpt");
  const reason = requireRedacted(input.reason, "reason");
  const now = optionalTime(input.nowMs, "nowMs") ?? Date.now();
  return inTransaction(db, () => {
    const existing = db.prepare(`SELECT * FROM core_memories WHERE agent_id=? AND source_kind=? AND target_id=? AND corpus=?
        AND source_path=? AND doc_hash IS ? ORDER BY created_ms, id LIMIT 1`)
      .get(agentId, sourceKind, targetId, corpus, sourcePath, docHash);
    if (existing) return { recorded: false, coreMemory: coreMemory(existing) };
    const id = coreMemoryId(agentId, sourceKind, targetId, corpus, sourcePath, docHash);
    const inserted = Number(db.prepare(`INSERT OR IGNORE INTO core_memories
        (id, agent_id, source_kind, target_id, corpus, source_path, doc_hash, quote_excerpt, reason, created_ms)
        VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(id, agentId, sourceKind, targetId, corpus, sourcePath, docHash, quoteExcerpt, reason, now).changes) > 0;
    return { recorded: inserted, coreMemory: coreMemory(db.prepare("SELECT * FROM core_memories WHERE id=?").get(id)!) };
  });
}

/** Newest first. Missing table → `[]`. Safe on read-only connections. */
export function listCoreMemories(db: DatabaseSync, filter: ListCoreMemoriesFilter): CoreMemory[] {
  const limit = requireLimit(filter.limit);
  if (!hasTables(db, ["core_memories"])) return [];
  const where = ["agent_id=?"], params: SQLInputValue[] = [filter.agentId];
  if (filter.sourceKind !== undefined) { where.push("source_kind=?"); params.push(requireEnum(filter.sourceKind, CORE_MEMORY_SOURCE_KINDS, "sourceKind")); }
  if (filter.targetId !== undefined) { where.push("target_id=?"); params.push(filter.targetId); }
  return db.prepare(`SELECT * FROM core_memories WHERE ${where.join(" AND ")} ORDER BY created_ms DESC, id LIMIT ?`)
    .all(...params, limit || -1).map(coreMemory);
}

/* ───────────────────────────── Crystals ───────────────────────────── */

function readMembers(db: DatabaseSync, crystalId: string): CrystalMember[] {
  return db.prepare("SELECT * FROM memory_crystal_members WHERE crystal_id=? ORDER BY ordinal").all(crystalId).map(member);
}

function writeMembers(db: DatabaseSync, crystalId: string, members: readonly NormalizedMember[]): void {
  db.prepare("DELETE FROM memory_crystal_members WHERE crystal_id=?").run(crystalId);
  const insert = db.prepare(`INSERT INTO memory_crystal_members
    (crystal_id, ordinal, corpus, source_path, doc_hash, chunk_pos, chunk_len, quote_sha256, observed_ms, cited) VALUES (?,?,?,?,?,?,?,?,?,?)`);
  members.forEach((item, ordinal) => insert.run(crystalId, ordinal, item.corpus, item.sourcePath, item.docHash, item.chunkPos,
    item.chunkLen, item.quoteSha256, item.observedMs, Number(item.cited)));
}

/** Crystal with members, or `undefined` when missing, owned by another agent, or the table is absent. */
export function getCrystal(db: DatabaseSync, id: string, agentId: string): MemoryCrystal | undefined {
  if (!hasTables(db, ["memory_crystals", "memory_crystal_members"])) return undefined;
  const row = db.prepare("SELECT * FROM memory_crystals WHERE id=? AND agent_id=?").get(id, agentId);
  return row ? { ...crystal(row), members: readMembers(db, String(row.id)) } : undefined;
}

/** Brightest first, then most recently verified. Missing table → `[]`. Safe on read-only connections. */
export function listCrystals(db: DatabaseSync, filter: ListCrystalsFilter): MemoryCrystal[] {
  const limit = requireLimit(filter.limit);
  if (!hasTables(db, ["memory_crystals"])) return [];
  const where = ["agent_id=?"], params: SQLInputValue[] = [filter.agentId];
  if (filter.status !== undefined) { where.push("status=?"); params.push(requireEnum(filter.status, CRYSTAL_STATUSES, "status")); }
  if (filter.tier !== undefined) { where.push("tier=?"); params.push(requireEnum(filter.tier, CRYSTAL_TIERS, "tier")); }
  if (filter.audienceKey !== undefined) { where.push("audience_key=?"); params.push(filter.audienceKey); }
  return db.prepare(`SELECT * FROM memory_crystals WHERE ${where.join(" AND ")}
    ORDER BY brightness DESC, verified_ms DESC, id LIMIT ?`).all(...params, limit || -1).map(crystal);
}

export type ReverifyCrystalInput = {
  id: string;
  agentId: string;
  audienceKey: string;
  /** Only a crystal still built from exactly this evidence and recipe is re-verified. */
  inputDigest: string;
  recipeHash: string;
  /** `stm` expiry (epoch ms, `null` = never); always `NULL` for `ltm`. */
  staleAfterMs: number | null;
  /** Omitted keeps the current brightness. */
  brightness?: number;
  nowMs: number;
};

/**
 * Pure re-verification: update verification and brightness when audience, evidence and recipe still match.
 * An unused STM keeps its previous expiry. False when nothing matched.
 */
export function reverifyCrystal(db: DatabaseSync, input: ReverifyCrystalInput): boolean {
  if (!hasTables(db, ["memory_crystals"])) return false;
  const brightness = input.brightness === undefined ? null : requireBrightness(input.brightness);
  return Number(db.prepare(`UPDATE memory_crystals SET verified_ms=MAX(verified_ms,?), brightness=COALESCE(?,brightness),
      stale_after_ms=CASE WHEN tier='ltm' THEN NULL WHEN hit_count>0 THEN ? ELSE stale_after_ms END
    WHERE id=? AND agent_id=? AND audience_key=? AND status='active' AND input_digest=? AND recipe_hash=?`)
    .run(input.nowMs, brightness, optionalTime(input.staleAfterMs, "staleAfterMs"), input.id, input.agentId, input.audienceKey,
      input.inputDigest, input.recipeHash).changes) > 0;
}

/**
 * Create, re-verify, refresh or revise a crystal (see `UpsertCrystalResult.action`). Atomic; joins a caller's open
 * transaction. The audience of an existing crystal is never changed. Creates the schema on first use.
 */
export function upsertCrystal(db: DatabaseSync, input: UpsertCrystalInput): UpsertCrystalResult {
  ensureMemoryCrystalsSchema(db);
  const id = requireText(input.id, "id");
  const agentId = requireText(input.agentId, "agentId");
  const title = requireRedacted(input.title, "title");
  const summary = requireRedacted(input.summary, "summary");
  const audienceKey = requireText(input.audienceKey, "audienceKey");
  const inputDigest = requireText(input.inputDigest, "inputDigest");
  const members = normalizeMembers(input.members);
  if (!Array.isArray(input.corpora)) throw new TypeError("MemoryCrystals corpora must be an array");
  const requested = canonicalCorpora(input.corpora);
  if (!requested.length) throw new TypeError("MemoryCrystals corpora must contain at least one corpus");
  const corpora = canonicalCorpora([...requested, ...members.map(item => item.corpus)]);
  const tier = requireEnum(input.tier ?? "stm", CRYSTAL_TIERS, "tier");
  const recipeHash = input.recipeHash === undefined ? "default" : requireText(input.recipeHash, "recipeHash");
  const clusterId = input.clusterId === undefined || input.clusterId === null ? null : requireText(input.clusterId, "clusterId");
  const brightness = input.brightness === undefined ? undefined : requireBrightness(input.brightness);
  const staleAfterMs = optionalTime(input.staleAfterMs, "staleAfterMs");
  const now = optionalTime(input.nowMs, "nowMs") ?? Date.now();
  const revisionReason = input.revisionReason === undefined ? undefined : requireRedacted(input.revisionReason, "revisionReason");

  return inTransaction(db, () => {
    const existingRow = db.prepare("SELECT * FROM memory_crystals WHERE id=?").get(id);
    if (!existingRow) {
      db.prepare(`INSERT INTO memory_crystals (id, agent_id, tier, revision, title, summary, audience_key, corpora_json, status,
          cluster_id, input_digest, recipe_hash, brightness, hit_count, created_ms, verified_ms, stale_after_ms)
          VALUES (?,?,?,1,?,?,?,?,'active',?,?,?,?,0,?,?,?)`)
        .run(id, agentId, tier, title, summary, audienceKey, JSON.stringify(corpora), clusterId, inputDigest, recipeHash,
          brightness ?? DEFAULT_CRYSTAL_BRIGHTNESS, now, now, tier === "ltm" ? null : staleAfterMs);
      writeMembers(db, id, members);
      return { action: "created", crystal: getCrystal(db, id, agentId)!, coreMemoriesAdded: [], audienceLocked: false };
    }
    const existing = crystal(existingRow);
    if (existing.agentId !== agentId) throw new Error(`MemoryCrystals crystal ${id} belongs to another agent`);
    const audienceLocked = existing.audienceKey !== audienceKey;
    if (existing.status !== "active") {
      return { action: "ignored_retired", crystal: getCrystal(db, id, agentId)!, coreMemoriesAdded: [], audienceLocked };
    }
    if (audienceLocked) {
      return { action: "ignored_audience", crystal: getCrystal(db, id, agentId)!, coreMemoriesAdded: [], audienceLocked };
    }
    const nextBrightness = brightness ?? existing.brightness;

    if (existing.inputDigest === inputDigest && existing.recipeHash === recipeHash) {
      reverifyCrystal(db, { id, agentId, audienceKey, inputDigest, recipeHash,
        staleAfterMs: input.staleAfterMs === undefined ? existing.staleAfterMs : staleAfterMs,
        brightness: nextBrightness, nowMs: now });
      return { action: "verified", crystal: getCrystal(db, id, agentId)!, coreMemoriesAdded: [], audienceLocked };
    }

    const contentChanged = existing.title !== title || existing.summary !== summary;
    const previousQuotes = new Set(readMembers(db, id).map(item => item.quoteSha256));
    const newEvidence = existing.inputDigest !== inputDigest && members.some(item => !previousQuotes.has(item.quoteSha256));
    const nextStale = existing.tier === "ltm" ? null
      : input.staleAfterMs !== undefined && (newEvidence || existing.hitCount > 0) ? staleAfterMs : existing.staleAfterMs;
    db.prepare(`UPDATE memory_crystals SET revision=revision + ?, title=?, summary=?, corpora_json=?, cluster_id=?, input_digest=?,
        recipe_hash=?, brightness=?, verified_ms=MAX(verified_ms, ?), stale_after_ms=? WHERE id=?`)
      .run(contentChanged ? 1 : 0, title, summary, JSON.stringify(corpora), clusterId ?? existing.clusterId, inputDigest, recipeHash,
        nextBrightness, now, nextStale, id);
    writeMembers(db, id, members);
    if (!contentChanged) return { action: "refreshed", crystal: getCrystal(db, id, agentId)!, coreMemoriesAdded: [], audienceLocked };

    const revision = existing.revision + 1;
    const reason = revisionReason ?? `Crystal "${title}" revised to r${revision}: its title or summary changed`;
    const coreMemoriesAdded: CoreMemory[] = [];
    for (const item of members) {
      if (!item.cited || previousQuotes.has(item.quoteSha256)) continue;
      const anchor = input.triggeringMembers?.find(candidate => candidate.corpus === item.corpus &&
        candidate.sourcePath === item.sourcePath && (!candidate.docHash || candidate.docHash === item.docHash));
      if (input.triggeringMembers && !anchor) continue;
      const recorded = recordCoreMemory(db, {
        agentId, sourceKind: "crystal_revision", targetId: id, corpus: item.corpus, sourcePath: item.sourcePath, docHash: item.docHash,
        quoteExcerpt: anchor?.quoteExcerpt?.trim() || item.quoteExcerpt || `[quote sha256:${item.quoteSha256} @${item.chunkPos}+${item.chunkLen}]`,
        reason: anchor?.reason?.trim() || reason, nowMs: now,
      });
      if (recorded.recorded) coreMemoriesAdded.push(recorded.coreMemory);
    }
    return { action: "revised", crystal: getCrystal(db, id, agentId)!, coreMemoriesAdded, audienceLocked };
  });
}

/** Promote an active `stm` crystal to `ltm` (clears `stale_after_ms`). False when missing, retired, or already `ltm`. */
export function promoteCrystalToLtm(db: DatabaseSync, id: string, agentId: string, nowMs = Date.now()): boolean {
  if (!hasTables(db, ["memory_crystals"])) return false;
  return Number(db.prepare(`UPDATE memory_crystals SET tier='ltm', stale_after_ms=NULL, verified_ms=MAX(verified_ms, ?)
    WHERE id=? AND agent_id=? AND status='active' AND tier='stm'`).run(nowMs, id, agentId).changes) > 0;
}

/**
 * Retire an active crystal (it stops matching; members and core memories are kept for provenance). False when missing
 * or already retired. `nowMs` is accepted for API symmetry; the schema has no retirement timestamp column.
 */
export function retireCrystal(db: DatabaseSync, id: string, agentId: string, _nowMs = Date.now()): boolean {
  if (!hasTables(db, ["memory_crystals"])) return false;
  return Number(db.prepare("UPDATE memory_crystals SET status='retired' WHERE id=? AND agent_id=? AND status='active'")
    .run(id, agentId).changes) > 0;
}

/** Retire active crystals and remove their revision anchors atomically. Omitted ids means all for this agent; [] means none. */
export function retireCrystalsAndCleanCoreMemories(db: DatabaseSync, agentId: string, ids?: readonly string[]): number {
  requireText(agentId, "agentId");
  if (!hasTables(db, ["memory_crystals"]) || ids?.length === 0) return 0;
  const filter = ids === undefined ? "" : " AND id IN (SELECT value FROM json_each(?))";
  const params = ids === undefined ? [agentId] : [agentId, JSON.stringify(ids)];
  const where = `agent_id=? AND status='active'${filter}`;
  return inTransaction(db, () => {
    if (tableExists(db, "core_memories")) {
      db.prepare(`DELETE FROM core_memories WHERE agent_id=? AND source_kind='crystal_revision'
        AND target_id IN (SELECT id FROM memory_crystals WHERE ${where})`).run(agentId, ...params);
    }
    return Number(db.prepare(`UPDATE memory_crystals SET status='retired' WHERE ${where}`).run(...params).changes);
  });
}

/** Set a crystal's brightness (`[0, 1]`). False when missing. `nowMs` is accepted for API symmetry. */
export function updateCrystalBrightness(db: DatabaseSync, id: string, agentId: string, brightness: number, _nowMs = Date.now()): boolean {
  const value = requireBrightness(brightness);
  if (!hasTables(db, ["memory_crystals"])) return false;
  return Number(db.prepare("UPDATE memory_crystals SET brightness=? WHERE id=? AND agent_id=?").run(value, id, agentId).changes) > 0;
}

/**
 * Count surfaced hits (call from a writable connection after a whisper actually used the crystal). Best-effort and
 * near-stall-free: the write waits at most `sqlite.hotPathBusyTimeoutMs` (default 250 ms; `0` = fail at once), so a
 * briefly busy ledger still records the promotion evidence while a stuck one throws `SQLITE_BUSY` instead of blocking
 * the Gateway event loop. A borrowed connection's own busy timeout is restored afterwards.
 */
export function recordCrystalHits(db: DatabaseSync, ids: readonly string[], agentId: string): number {
  if (!ids.length) return 0;
  return withBusyTimeout(db, DEFAULTS.sqlite.hotPathBusyTimeoutMs, () => {
    if (!hasTables(db, ["memory_crystals"])) return 0;
    return inTransaction(db, () => applyCrystalHits(db, new Map([[agentId, new Map(ids.map(id => [id, 1]))]])));
  });
}

type CrystalHitCounts = ReadonlyMap<string, ReadonlyMap<string, number>>;

function applyCrystalHits(db: DatabaseSync, counts: CrystalHitCounts): number {
  const bump = db.prepare("UPDATE memory_crystals SET hit_count=hit_count+? WHERE id=? AND agent_id=?");
  let changed = 0;
  for (const [agent, hits] of counts) for (const [id, count] of hits) changed += count * Number(bump.run(count, id, agent).changes);
  return changed;
}

function openExisting(path: string): DatabaseSync | undefined {
  if (!path || !statSync(path, { throwIfNoEntry: false })?.isFile()) return;
  // mode=rw (not rwc) also prevents creation if the file disappears between stat and open.
  try { return new DatabaseSync(pathToFileURL(path).href + "?mode=rw"); }
  catch (error) { if (statSync(path, { throwIfNoEntry: false })) throw error; }
}

/** Crystal-only accounting must never initialize the shared ledger or migrate its schema. */
export function writeCrystalHitCounts(path: string, counts: CrystalHitCounts): number {
  const db = openExisting(path);
  if (!db) return 0;
  try {
    if (!hasTables(db, ["memory_crystals"])) return 0;
    return writeTransaction(db, () => applyCrystalHits(db, counts));
  } finally {
    try { db.close(); }
    catch (error) { throw new UnknownWriteOutcome("Crystal connection close failed", { cause: error }); }
  }
}

/**
 * Hot-path hit counter for the Memory Whisperer: opens an EXISTING database file (never creating or migrating it),
 * bumps `hit_count` for `ids`, and closes. Returns 0 for a missing file/table; a busy or locked ledger throws, so the
 * caller decides whether a lost count matters (the whisperer treats it as best-effort).
 */
export function recordCrystalHitsAtPath(path: string, ids: readonly string[], agentId: string): number {
  if (!ids.length) return 0;
  const db = openExisting(path);
  if (!db) return 0;
  try {
    return recordCrystalHits(db, ids, agentId);
  } finally { db.close(); }
}

function emptySummary(): MemoryCrystalsSummary {
  const zeros = <T extends string>(keys: readonly T[]) => Object.fromEntries(keys.map(key => [key, 0])) as Record<T, number>;
  return {
    total: 0, byTier: zeros(CRYSTAL_TIERS), byStatus: zeros(CRYSTAL_STATUSES), activeByTier: zeros(CRYSTAL_TIERS),
    coreMemoriesCount: 0, coreMemoriesBySourceKind: zeros(CORE_MEMORY_SOURCE_KINDS),
  };
}

/** Read-only counts by tier and status plus core-memory counts. A path is opened read-only; missing DB/table → zeros. */
export function summarizeCrystals(source: DbSource, agentId: string): MemoryCrystalsSummary {
  return readWith(source, emptySummary(), db => {
    const summary = emptySummary();
    if (hasTables(db, ["memory_crystals"])) {
      for (const row of db.prepare("SELECT tier, status, COUNT(*) AS n FROM memory_crystals WHERE agent_id=? GROUP BY tier, status").all(agentId)) {
        const n = Number(row.n), tier = row.tier as CrystalTier, status = row.status as CrystalStatus;
        summary.total += n;
        if (tier in summary.byTier) summary.byTier[tier] += n;
        if (status in summary.byStatus) summary.byStatus[status] += n;
        if (status === "active" && tier in summary.activeByTier) summary.activeByTier[tier] += n;
      }
    }
    if (hasTables(db, ["core_memories"])) {
      for (const row of db.prepare("SELECT source_kind, COUNT(*) AS n FROM core_memories WHERE agent_id=? GROUP BY source_kind").all(agentId)) {
        const n = Number(row.n), kind = row.source_kind as CoreMemorySourceKind;
        summary.coreMemoriesCount += n;
        if (kind in summary.coreMemoriesBySourceKind) summary.coreMemoriesBySourceKind[kind] += n;
      }
    }
    return summary;
  });
}

/* ───────────────────────────── Read-only matcher (Memory Whisperer hot path) ───────────────────────────── */

type ResolvedMatchQuery = {
  agentId: string; queryTokens: Set<string>; audiences: string[] | "all"; allowed: Set<string>; minOverlap: number; minShared: number;
  maxResults: number; ltmBoost: number; now: number; includeMembers: boolean;
};

/** Validates tuning params (throws on caller bugs); `undefined` when the ACL/query can never match anything. */
function resolveMatchQuery(query: CrystalMatchQuery): ResolvedMatchQuery | undefined {
  const minOverlap = boundedUnit(query.minTokenOverlap, DEFAULT_CRYSTAL_MATCH_MIN_TOKEN_OVERLAP, "minTokenOverlap");
  const minShared = Math.max(1, requireLimit(query.minSharedTokens ?? DEFAULT_CRYSTAL_MATCH_MIN_SHARED_TOKENS, "minSharedTokens"));
  const maxResults = requireLimit(query.maxResults, "maxResults");
  const ltmBoost = query.ltmRankBoost ?? DEFAULT_CRYSTAL_LTM_RANK_BOOST;
  if (!Number.isFinite(ltmBoost) || ltmBoost < 0) throw new RangeError("MemoryCrystals ltmRankBoost must be a non-negative number");
  const now = query.nowMs ?? Date.now();
  if (typeof query.agentId !== "string" || !query.agentId.trim()) return undefined;
  const audiences = query.audienceKeys === "all" ? "all" as const :
    [...new Set((query.audienceKeys ?? []).filter(key => typeof key === "string" && key.trim()))];
  const allowed = new Set(canonicalCorpora(query.allowedCorpora ?? []));
  if (!audiences.length || !allowed.size || typeof query.queryText !== "string") return undefined;
  const queryTokens = derivedObservationTokens(query.queryText);
  if (!queryTokens.size) return undefined;
  return { agentId: query.agentId, queryTokens, audiences, allowed, minOverlap, minShared, maxResults, ltmBoost, now,
    includeMembers: query.includeMembers === true };
}

function readCrystalCandidates(db: DatabaseSync, { agentId, audiences }: ResolvedMatchQuery) {
  if (!hasTables(db, ["memory_crystals"])) return [];
  return db.prepare(`SELECT * FROM memory_crystals WHERE agent_id=? AND status='active'
      ${audiences === "all" ? "" : `AND audience_key IN (${audiences.map(() => "?").join(",")})`}`)
    .all(agentId, ...(audiences === "all" ? [] : audiences))
    .map(row => {
      const value = crystal(row);
      return { value, tokens: derivedObservationTokens(`${value.title} ${value.summary}`) };
    });
}

function matchIn(db: DatabaseSync, resolved: ResolvedMatchQuery, candidates = readCrystalCandidates(db, resolved)): CrystalMatch[] {
  const { queryTokens, audiences, allowed, minOverlap, minShared, maxResults, ltmBoost, now } = resolved;
  const matches: CrystalMatch[] = [];
  for (const { value: found, tokens: stored } of candidates) {
    // Defense in depth on top of the SQL filter: exact agent, allowed audience, live, every corpus allowed.
    if (found.agentId !== resolved.agentId || found.status !== "active" ||
        (audiences !== "all" && !audiences.includes(found.audienceKey))) continue;
    if (found.staleAfterMs !== null && found.staleAfterMs <= now) continue;
    // `crystal()` already decoded `corpora_json` (malformed JSON decodes to `[]`, which never matches).
    if (!found.corpora.length || !found.corpora.every(corpus => allowed.has(corpus))) continue;
    if (!stored.size) continue;
    let shared = 0;
    for (const token of queryTokens) if (stored.has(token)) shared += 1;
    if (shared < minShared) continue;
    const matchScore = shared / Math.min(queryTokens.size, stored.size);
    if (matchScore < minOverlap) continue;
    const score = matchScore * (0.7 + 0.3 * clampUnit(found.brightness)) + (found.tier === "ltm" ? ltmBoost : 0);
    matches.push({ crystal: { ...found, corpora: [...found.corpora] }, score, matchScore, sharedTokens: shared });
  }
  matches.sort((a, b) => b.score - a.score
    || Number(b.crystal.tier === "ltm") - Number(a.crystal.tier === "ltm")
    || b.crystal.brightness - a.crystal.brightness
    || b.crystal.verifiedMs - a.crystal.verifiedMs
    || (a.crystal.id < b.crystal.id ? -1 : a.crystal.id > b.crystal.id ? 1 : 0));
  const limitedMatches = maxResults > 0 ? matches.slice(0, maxResults) : matches;
  if (resolved.includeMembers && hasTables(db, ["memory_crystal_members"])) {
    for (const match of limitedMatches) match.crystal.members = readMembers(db, match.crystal.id);
  }
  return limitedMatches;
}

function readCrystalsRevision(db: DatabaseSync): number | undefined {
  if (!tableExists(db, "memory_crystals_revision")) return undefined;
  const row = db.prepare("SELECT rev FROM memory_crystals_revision WHERE id=1").get();
  return row === undefined ? undefined : Number(row.rev);
}

/**
 * Owned by one Memory Whisperer registration, not by the module or store.
 * Note: `memory_crystals_revision` intentionally excludes `hit_count` and `cluster_id` updates so per-turn hit
 * recording never thrashes the lookup cache; callers needing live `hitCount` should read the table directly.
 */
export function createCrystalLookup() {
  const readers = createMemoryReaders<ReturnType<typeof readCrystalCandidates>>(undefined, {
    domainRevision: readCrystalsRevision,
  });
  return {
    start: readers.start, stop: readers.stop,
    find(path: string, query: CrystalMatchQuery): CrystalMatch[] {
      const resolved = resolveMatchQuery(query);
      if (!resolved) return [];
      return readers.read(query.agentId, path, resolved.audiences === "all" ? "all" : JSON.stringify([...resolved.audiences].sort()),
        db => readCrystalCandidates(db, resolved), (rows, db) => matchIn(db, resolved, rows), []);
    },
  };
}

function crystalDeliveryKey(value: MemoryCrystal): string {
  return JSON.stringify([value.tier, value.revision, value.audienceKey, value.corpora, value.title, value.summary,
    value.inputDigest, value.recipeHash]);
}

/** A refresh can keep the visible revision. Bind the approval to the exact scope, render and evidence instead. */
export function crystalDeliveryVersions(path: string, agentId: string, matches: readonly CrystalMatch[]): Map<string, string> {
  const versions = new Map<string, string>();
  if (!matches.length) return versions;
  try {
    return withReadOnlyMemoryCrystals(path, versions, db => {
      // One read snapshot ties each current row to its member locators, even during an external WAL refresh.
      db.exec("BEGIN");
      const active = db.prepare(`SELECT * FROM memory_crystals WHERE agent_id=? AND id=?
        AND status='active' AND (stale_after_ms IS NULL OR stale_after_ms>?)`);
      const now = Date.now();
      for (const { crystal: approved } of matches) {
        const row = active.get(agentId, approved.id, now);
        const key = crystalDeliveryKey(approved);
        if (!row || crystalDeliveryKey(crystal(row)) !== key) continue;
        const members = readMembers(db, approved.id);
        if (!members.length || members.some(member => !approved.corpora.includes(member.corpus))) continue;
        versions.set(approved.id, createHash("sha256").update(JSON.stringify([key, members])).digest("hex"));
      }
      return versions;
    });
  } catch { return new Map(); }
}

/**
 * Deterministic, zero-LLM crystal lookup for the Memory Whisperer. Never writes; a path is opened read-only and a
 * missing database/table returns `[]` without creating anything.
 *
 * Strict ACL: only `active` crystals of exactly `agentId`, whose `audience_key` is in `audienceKeys`, whose every corpus
 * is in `allowedCorpora`, and that are not past `stale_after_ms`. Matching: meaningful tokens (stop words dropped,
 * simple plurals folded) of the query vs `title + summary`; keeps rows with `>= minSharedTokens` shared tokens and an
 * overlap coefficient `|shared| / min(|query|, |crystal|) >= minTokenOverlap`. Ranked by
 * `matchScore * (0.7 + 0.3 * clamp(brightness, 0, 1))` plus a small `ltm` boost, then `ltm` before `stm`.
 */
export function findMatchingCrystalsReadOnly(source: DbSource, query: CrystalMatchQuery): CrystalMatch[] {
  const resolved = resolveMatchQuery(query);
  if (!resolved) return [];
  // A path is a hot-path probe: an unreadable/locked/corrupt file fails closed to `[]` instead of breaking the turn.
  if (typeof source === "string") {
    try { return readWith(source, [], db => matchIn(db, resolved)); } catch { return []; }
  }
  return readWith(source, [], db => matchIn(db, resolved));
}

/* ───────────────────────────── Store ───────────────────────────── */

export class MemoryCrystalsStore {
  readonly db: DatabaseSync;
  readonly #owned: boolean;

  /** Pass a path to own a connection, or an open `DatabaseSync` to share one (e.g. inside a fenced Steward commit). */
  constructor(database: string | DatabaseSync, options: { busyTimeoutMs?: number } = {}) {
    this.#owned = typeof database === "string";
    this.db = typeof database === "string"
      ? openMemoryDatabase(database, options.busyTimeoutMs === undefined ? {} : { busyTimeoutMs: options.busyTimeoutMs })
      : database;
    try { ensureMemoryCrystalsSchema(this.db); }
    catch (error) { if (this.#owned) this.db.close(); throw error; }
  }

  close(): void { if (this.#owned && this.db.isOpen) this.db.close(); }

  upsertCrystal(input: UpsertCrystalInput): UpsertCrystalResult { return upsertCrystal(this.db, input); }
  promoteCrystalToLtm(id: string, agentId: string, nowMs?: number): boolean { return promoteCrystalToLtm(this.db, id, agentId, nowMs); }
  retireCrystal(id: string, agentId: string, nowMs?: number): boolean { return retireCrystal(this.db, id, agentId, nowMs); }
  updateCrystalBrightness(id: string, agentId: string, brightness: number, nowMs?: number): boolean {
    return updateCrystalBrightness(this.db, id, agentId, brightness, nowMs);
  }
  recordCrystalHits(ids: readonly string[], agentId: string): number { return recordCrystalHits(this.db, ids, agentId); }
  listCrystals(filter: ListCrystalsFilter): MemoryCrystal[] { return listCrystals(this.db, filter); }
  getCrystal(id: string, agentId: string): MemoryCrystal | undefined { return getCrystal(this.db, id, agentId); }
  recordCoreMemory(input: RecordCoreMemoryInput): RecordCoreMemoryResult { return recordCoreMemory(this.db, input); }
  listCoreMemories(filter: ListCoreMemoriesFilter): CoreMemory[] { return listCoreMemories(this.db, filter); }
  summarize(agentId: string): MemoryCrystalsSummary { return summarizeCrystals(this.db, agentId); }
  findMatchingCrystals(query: CrystalMatchQuery): CrystalMatch[] { return findMatchingCrystalsReadOnly(this.db, query); }

  // Read-only helpers for consumers that must not create or migrate anything (missing DB/table tolerant).
  static findMatchingCrystalsReadOnly(source: DbSource, query: CrystalMatchQuery): CrystalMatch[] { return findMatchingCrystalsReadOnly(source, query); }
  static summarizeCrystals(source: DbSource, agentId: string): MemoryCrystalsSummary { return summarizeCrystals(source, agentId); }
  static list(db: DatabaseSync, filter: ListCrystalsFilter): MemoryCrystal[] { return listCrystals(db, filter); }
  static get(db: DatabaseSync, id: string, agentId: string): MemoryCrystal | undefined { return getCrystal(db, id, agentId); }
  static listCoreMemories(db: DatabaseSync, filter: ListCoreMemoriesFilter): CoreMemory[] { return listCoreMemories(db, filter); }
  static readOnly<T>(path: string, fallback: T, fn: (db: DatabaseSync) => T): T { return withReadOnlyMemoryCrystals(path, fallback, fn); }
}
