import { DatabaseSync } from "node:sqlite";
import { DEFAULTS } from "./defaults.js";
import { setPeriodicTimer } from "./long-timer.js";
import { isSqliteBusy } from "./sqlite-busy.js";
export { isSqliteBusy };
import { ensureSchemaUnderWriteLock, immediateTransaction, openMemoryDatabase, withBusyTimeout } from "./memory-database.js";

// Loaded by plain-Node workers and offline tools: keep this module (and its imports) free of `openclaw`.

/**
 * Fenced background work: one row per `(kind, scope)`, guarded by a single monotonic integer `attempt`.
 *
 * - `claim()` increments `attempt`; every later write by that worker is fenced on `status='running'` plus
 *   `attempt`, never on wall-clock time, so a clock jump cannot abort a healthy worker. A reclaim, an
 *   `interruptOwner()` and a `requeue()` all bump `attempt`, so a released worker can never write again,
 *   even before anyone reclaims the row.
 * - Strikes count leases that expired without that attempt saving progress (`progressed_attempt < attempt`),
 *   so a staged row whose resumed attempts keep crashing still quarantines. Graceful stops
 *   (`interruptOwner`) and transient failures add none. Only `mode='item'` rows quarantine; `mode='run'`
 *   singletons never do.
 * - `commitWithDomain()` runs the caller's domain write and the work completion in ONE `BEGIN IMMEDIATE`
 *   on ONE connection, so a fenced-out worker can never publish.
 */

const SCHEMA = `CREATE TABLE IF NOT EXISTS work_items (
  kind TEXT NOT NULL,
  scope TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('run', 'item')),
  status TEXT NOT NULL CHECK(status IN ('pending', 'running', 'staged', 'completed', 'quarantined')),
  attempt INTEGER NOT NULL DEFAULT 0,
  owner TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  due_at INTEGER NOT NULL DEFAULT 0,
  input_revision TEXT,
  recipe_hash TEXT,
  stage TEXT,
  artifact_json TEXT CHECK(artifact_json IS NULL OR json_valid(artifact_json)),
  usage_json TEXT CHECK(usage_json IS NULL OR json_valid(usage_json)),
  strikes INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  updated_at INTEGER NOT NULL,
  progressed_attempt INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (kind, scope)
) STRICT;
CREATE INDEX IF NOT EXISTS work_items_due ON work_items(kind, status, due_at);`;
/** Additive (schema stays v1): serves `interruptOwner` without scanning every row. */
const RUNNING_OWNER_INDEX = "CREATE INDEX IF NOT EXISTS work_items_running_owner ON work_items(owner) WHERE status='running'";

const SCHEMA_VERSION = 1;
/**
 * Strikes before a `mode='item'` row quarantines (`steward.work.maxStrikes`). `0` disables automatic quarantine:
 * it binds as SQL NULL, so `strikes >= NULL` is never true and the row keeps retrying.
 */
function strikeLimit(maxStrikes = DEFAULTS.steward.work.maxStrikes): number | null {
  if (!Number.isSafeInteger(maxStrikes) || maxStrikes < 0) throw new RangeError("WorkStore maxStrikes must be a non-negative integer");
  return maxStrikes === 0 ? null : maxStrikes;
}
export const HEARTBEAT_BUSY_TIMEOUT_MS = 100;
/** `gateway_stop` must never stall on a held write lock: a busy release lets the lease expire instead. */
const INTERRUPT_BUSY_TIMEOUT_MS = 200;

export type WorkMode = "run" | "item";
export type WorkStatus = "pending" | "running" | "staged" | "completed" | "quarantined";

export type WorkClaim = {
  readonly kind: string;
  readonly scope: string;
  readonly mode: WorkMode;
  readonly attempt: number;
  readonly owner: string;
  /** Saved progress from an earlier attempt (resume here instead of re-running inference). */
  readonly stage: string | null;
  readonly artifactJson: string | null;
  readonly inputRevision: string | null;
  readonly recipeHash: string | null;
};

export type WorkItem = {
  kind: string; scope: string; mode: WorkMode; status: WorkStatus; attempt: number; owner: string | null;
  leaseUntil: number; dueAt: number; inputRevision: string | null; recipeHash: string | null; stage: string | null;
  artifactJson: string | null; usageJson: string | null; strikes: number; lastError: string | null; updatedAt: number;
  /** The last attempt that saved stage progress (0 = never). */
  progressedAttempt: number;
};

export class WorkFenceLostError extends Error {
  readonly kind: string;
  readonly scope: string;
  readonly attempt: number;
  constructor(claim: Pick<WorkClaim, "kind" | "scope" | "attempt">, action: string) {
    super(`Work fence lost for ${claim.kind}/${claim.scope} attempt ${claim.attempt} during ${action}`);
    this.name = "WorkFenceLostError";
    this.kind = claim.kind; this.scope = claim.scope; this.attempt = claim.attempt;
  }
}

function text(value: unknown): string | null { return value === null || value === undefined ? null : String(value); }

function item(row: Record<string, unknown>): WorkItem {
  return {
    kind: String(row.kind), scope: String(row.scope), mode: row.mode as WorkMode, status: row.status as WorkStatus,
    attempt: Number(row.attempt), owner: text(row.owner), leaseUntil: Number(row.lease_until), dueAt: Number(row.due_at),
    inputRevision: text(row.input_revision), recipeHash: text(row.recipe_hash), stage: text(row.stage),
    artifactJson: text(row.artifact_json), usageJson: text(row.usage_json), strikes: Number(row.strikes),
    lastError: text(row.last_error), updatedAt: Number(row.updated_at), progressedAttempt: Number(row.progressed_attempt ?? 0),
  };
}

function requireJson(value: string | null | undefined, field: string): void {
  if (value === null || value === undefined) return;
  try { JSON.parse(value); } catch { throw new Error(`WorkStore ${field} must be valid JSON`); }
}

/**
 * Persisted timestamps must stay JS-safe integers: `node:sqlite` throws `ERR_OUT_OF_RANGE` reading an INTEGER past
 * `Number.MAX_SAFE_INTEGER`, which would brick every later `get()`/`list()` of the row. Huge ("effectively never")
 * values clamp to the safe range; `NaN` is a caller bug and throws.
 */
function safeTimestamp(value: number, field = "timestamp"): number {
  if (typeof value !== "number" || Number.isNaN(value)) throw new RangeError(`WorkStore ${field} must be a number`);
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(-Number.MAX_SAFE_INTEGER, value));
}

/** `at + ms` clamped to the safe integer range (a lease or delay near `MAX_SAFE_INTEGER` means "effectively never"). */
export function safeDeadline(at: number, ms: number, field = "deadline"): number {
  return safeTimestamp(at + ms, field);
}

function requireDuration(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`WorkStore ${field} must be a positive integer`);
}

function ensureWorkSchema(db: DatabaseSync): void {
  const read = () => db.prepare("SELECT version FROM memory_schema WHERE component='work'").get()?.version;
  // Additive columns keep schema v1 so a rollback still opens the store.
  const hasProgress = () => db.prepare("PRAGMA table_info(work_items)").all().some(row => row.name === "progressed_attempt");
  const ready = (version: unknown) => {
    if (version !== undefined && version !== SCHEMA_VERSION) throw new Error("Unsupported work store schema version");
    return version === SCHEMA_VERSION && Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='work_items'").get()) &&
      hasProgress() && Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='work_items_running_owner'").get());
  };
  ensureSchemaUnderWriteLock(db, () => ready(read()), () => {
    db.exec(SCHEMA);
    if (!hasProgress()) db.exec("ALTER TABLE work_items ADD COLUMN progressed_attempt INTEGER NOT NULL DEFAULT 0");
    db.exec(RUNNING_OWNER_INDEX);
    db.prepare("INSERT OR IGNORE INTO memory_schema VALUES ('work',?)").run(SCHEMA_VERSION);
  });
}

export class WorkStore {
  readonly db: DatabaseSync;
  readonly #owned: boolean;

  /**
   * Pass an already-open `DatabaseSync` to commit domain writes and work transitions on the exact same
   * connection (required for `commitWithDomain` atomicity), or a path to open a dedicated connection.
   */
  constructor(database: string | DatabaseSync, options: { busyTimeoutMs?: number } = {}) {
    this.#owned = typeof database === "string";
    this.db = typeof database === "string"
      ? openMemoryDatabase(database, options.busyTimeoutMs === undefined ? {} : { busyTimeoutMs: options.busyTimeoutMs })
      : database;
    try { ensureWorkSchema(this.db); }
    catch (error) { if (this.#owned) this.db.close(); throw error; }
  }

  close(): void { if (this.#owned) this.db.close(); }

  /**
   * Insert a row, or reset it only when its input revision or recipe changed. Resetting supersedes any
   * in-flight attempt: its fenced writes fail because the row is no longer `running`.
   */
  enqueue(options: { kind: string; scope: string; mode: WorkMode; dueAt?: number; inputRevision?: string | null;
    recipeHash?: string | null; now?: number }): boolean {
    const now = safeTimestamp(options.now ?? Date.now(), "now");
    const dueAt = safeTimestamp(options.dueAt ?? 0, "dueAt");
    const revision = options.inputRevision ?? null, recipe = options.recipeHash ?? null;
    return Number(this.db.prepare(`INSERT INTO work_items
        (kind,scope,mode,status,due_at,input_revision,recipe_hash,updated_at) VALUES (?,?,?,'pending',?,?,?,?)
      ON CONFLICT(kind,scope) DO UPDATE SET
        mode=excluded.mode, status='pending', owner=NULL, lease_until=0, due_at=excluded.due_at,
        input_revision=excluded.input_revision, recipe_hash=excluded.recipe_hash,
        stage=NULL, artifact_json=NULL, strikes=0, last_error=NULL, updated_at=excluded.updated_at
      WHERE work_items.input_revision IS NOT excluded.input_revision OR work_items.recipe_hash IS NOT excluded.recipe_hash`)
      .run(options.kind, options.scope, options.mode, dueAt, revision, recipe, now).changes) > 0;
  }

  /**
   * Reclaim expired leases, then claim the earliest due `pending`/`staged` row (or the given `scope`).
   * `ignoreDueAt` lets an explicit operator run start before the schedule; it never steals a live lease.
   * `expectedInputRevision`/`expectedRecipeHash` refuse a row whose inputs advanced since the caller read them.
   */
  claim(options: { kind: string; scope?: string; mode?: WorkMode; owner: string; leaseMs: number; now?: number;
    maxStrikes?: number; ignoreDueAt?: boolean; expectedInputRevision?: string; expectedRecipeHash?: string }):
    (WorkClaim & { readonly strikes: number }) | undefined {
    requireDuration(options.leaseMs, "leaseMs");
    if (!options.owner) throw new Error("WorkStore owner is required");
    const now = safeTimestamp(options.now ?? Date.now(), "now"), maxStrikes = strikeLimit(options.maxStrikes);
    const leaseUntil = safeDeadline(now, options.leaseMs, "leaseUntil");
    const scope = options.scope ?? null, mode = options.mode ?? null;
    return immediateTransaction(this.db, () => {
      // A strike means the expired attempt saved no progress of its own (a resumed crash counts too).
      // Released artifacts stay resumable as 'staged'.
      // A scoped claim addresses one row by primary key instead of `? IS NULL OR scope=?` (which defeats the index).
      const target = scope === null ? "" : " AND scope=?";
      const targetArgs = scope === null ? [] : [scope];
      this.db.prepare(`UPDATE work_items SET
          strikes=strikes + (progressed_attempt < attempt),
          status=CASE WHEN mode='item' AND strikes + (progressed_attempt < attempt) >= ? THEN 'quarantined'
            WHEN artifact_json IS NOT NULL THEN 'staged' ELSE 'pending' END,
          owner=NULL, lease_until=0, last_error='lease expired', updated_at=?
        WHERE kind=?${target} AND status='running' AND lease_until<=?`)
        .run(maxStrikes, now, options.kind, ...targetArgs, now);
      const revision = options.expectedInputRevision ?? null, recipe = options.expectedRecipeHash ?? null;
      const row = this.db.prepare(`SELECT * FROM work_items
        WHERE kind=?${target} AND status IN ('pending','staged') AND (? OR due_at<=?)
          AND (? IS NULL OR mode=?) AND (? IS NULL OR input_revision=?) AND (? IS NULL OR recipe_hash=?)
        ORDER BY due_at, scope LIMIT 1`)
        .get(options.kind, ...targetArgs, Number(options.ignoreDueAt ?? false), now, mode, mode, revision, revision, recipe, recipe);
      if (!row) return undefined;
      const current = item(row);
      const changed = this.db.prepare(`UPDATE work_items SET attempt=attempt+1, owner=?, lease_until=?, status='running',
          updated_at=? WHERE kind=? AND scope=? AND attempt=? AND status IN ('pending','staged')`)
        .run(options.owner, leaseUntil, now, current.kind, current.scope, current.attempt).changes;
      if (!Number(changed)) return undefined;
      return {
        kind: current.kind, scope: current.scope, mode: current.mode, attempt: current.attempt + 1, owner: options.owner,
        strikes: current.strikes, stage: current.stage, artifactJson: current.artifactJson, inputRevision: current.inputRevision, recipeHash: current.recipeHash,
      };
    });
  }

  /** Extend a live lease. Fenced by `attempt` only: a clock jump past `lease_until` never fails a healthy renew. */
  renew(claim: WorkClaim, leaseMs: number, now?: number, options: { busyTimeoutMs?: number } = {}): void {
    requireDuration(leaseMs, "leaseMs");
    const at = safeTimestamp(now ?? Date.now(), "now"), leaseUntil = safeDeadline(at, leaseMs, "leaseUntil");
    const run = () => this.db.prepare(`UPDATE work_items SET lease_until=?, updated_at=?
      WHERE kind=? AND scope=? AND status='running' AND attempt=?`)
      .run(leaseUntil, at, claim.kind, claim.scope, claim.attempt).changes;
    const changed = options.busyTimeoutMs === undefined ? run() : withBusyTimeout(this.db, options.busyTimeoutMs, run);
    if (!Number(changed)) throw new WorkFenceLostError(claim, "renew");
  }

  /** Persist validated progress; a crash after this resumes from the artifact without re-running inference. */
  stageArtifact(claim: WorkClaim, options: { stage: string; artifactJson: string; usageJson?: string | null; now?: number; preserveStrikes?: boolean }): WorkClaim {
    requireJson(options.artifactJson, "artifactJson");
    requireJson(options.usageJson, "usageJson");
    const now = safeTimestamp(options.now ?? Date.now(), "now");
    const preserve = Number(options.preserveStrikes ?? false);
    const changed = this.db.prepare(`UPDATE work_items SET stage=?, artifact_json=?, usage_json=COALESCE(?, usage_json),
        strikes=CASE WHEN ? THEN strikes ELSE 0 END, progressed_attempt=attempt, updated_at=? WHERE kind=? AND scope=? AND status='running' AND attempt=?`)
      .run(options.stage, options.artifactJson, options.usageJson ?? null, preserve, now, claim.kind, claim.scope, claim.attempt).changes;
    if (!Number(changed)) throw new WorkFenceLostError(claim, "stageArtifact");
    return { ...claim, stage: options.stage, artifactJson: options.artifactJson };
  }

  /** Run a fenced domain write without completing the work row (incremental publication by a live attempt). */
  withFence<T>(claim: WorkClaim, domainFn: (db: DatabaseSync) => T): T {
    return immediateTransaction(this.db, () => {
      this.#requireFence(claim, "withFence");
      return domainFn(this.db);
    });
  }

  /**
   * Verify the fence, run the caller's synchronous domain write, and complete (or re-arm) the work row,
   * all inside one `BEGIN IMMEDIATE` on this connection. A lost fence throws before `domainFn` runs.
   */
  commitWithDomain<T>(claim: WorkClaim, options: { nextDueAt?: number; preserveDueAt?: boolean; usageJson?: string | null;
    keepArtifact?: boolean; strikes?: number; now?: number }, domainFn: (db: DatabaseSync) => T): T {
    requireJson(options.usageJson, "usageJson");
    const now = safeTimestamp(options.now ?? Date.now(), "now"), keep = Number(options.keepArtifact ?? false);
    const nextDueAt = options.nextDueAt === undefined ? undefined : safeTimestamp(options.nextDueAt, "nextDueAt");
    const strikes = options.strikes === undefined ? 0 : Math.max(0, Math.floor(options.strikes));
    // `preserveDueAt` re-arms at the row's due time as read inside this transaction (manual runs keep the schedule).
    const preserve = Number(options.preserveDueAt ?? false);
    return immediateTransaction(this.db, () => {
      this.#requireFence(claim, "commit");
      const result = domainFn(this.db);
      const changed = this.db.prepare(`UPDATE work_items SET status=?, due_at=CASE WHEN ? THEN due_at ELSE ? END, owner=NULL,
          lease_until=0, strikes=?, last_error=NULL, usage_json=COALESCE(?, usage_json),
          stage=CASE WHEN ? THEN stage ELSE NULL END, artifact_json=CASE WHEN ? THEN artifact_json ELSE NULL END,
          updated_at=? WHERE kind=? AND scope=? AND attempt=? AND status='running'`)
        .run(nextDueAt !== undefined || preserve ? "pending" : "completed", preserve, nextDueAt ?? 0, strikes, options.usageJson ?? null,
          keep, keep, now, claim.kind, claim.scope, claim.attempt).changes;
      if (!Number(changed)) throw new WorkFenceLostError(claim, "commit");
      return result;
    });
  }

  /**
   * Release a failed attempt. `addStrike: false` (default) is graceful/transient: requeue without adding a strike
   * (preserving any prior strikes so alternating transient/deterministic errors still accumulate toward quarantine).
   * `addStrike: true` marks a deterministic bad item; `mode='item'` rows quarantine at `maxStrikes`.
   */
  fail(claim: WorkClaim, options: { error: string; retryAt?: number; preserveDueAt?: boolean; addStrike?: boolean; maxStrikes?: number;
    usageJson?: string | null; now?: number }): WorkStatus {
    requireJson(options.usageJson, "usageJson");
    const now = safeTimestamp(options.now ?? Date.now(), "now"), strike = Number(options.addStrike ?? false), preserve = Number(options.preserveDueAt ?? false);
    const retryAt = safeTimestamp(options.retryAt ?? now, "retryAt");
    return immediateTransaction(this.db, () => {
      const changed = this.db.prepare(`UPDATE work_items SET
          strikes=CASE WHEN ? THEN strikes+1 ELSE strikes END,
          status=CASE WHEN ? AND mode='item' AND strikes+1 >= ? THEN 'quarantined'
            WHEN artifact_json IS NOT NULL THEN 'staged' ELSE 'pending' END,
          due_at=CASE WHEN ? THEN due_at ELSE ? END, owner=NULL, lease_until=0, last_error=?, usage_json=COALESCE(?, usage_json), updated_at=?
        WHERE kind=? AND scope=? AND attempt=? AND status='running'`)
        .run(strike, strike, strikeLimit(options.maxStrikes), preserve, retryAt, options.error.slice(0, 2000),
          options.usageJson ?? null, now, claim.kind, claim.scope, claim.attempt).changes;
      if (!Number(changed)) throw new WorkFenceLostError(claim, "fail");
      return this.get(claim.kind, claim.scope)!.status;
    });
  }

  /**
   * Synchronous graceful release for `gateway_stop` (no strikes). Rows with a saved artifact become `staged`
   * (resumable), others `pending`. Bumps `attempt`, so the released worker is fenced out at once. Waits at most
   * 200ms for a held write lock, then throws `SQLITE_BUSY` (the lease simply expires instead).
   */
  interruptOwner(owner: string, now?: number): number {
    return withBusyTimeout(this.db, INTERRUPT_BUSY_TIMEOUT_MS, () => Number(this.db.prepare(`UPDATE work_items SET
        status=CASE WHEN artifact_json IS NOT NULL THEN 'staged' ELSE 'pending' END,
        attempt=attempt+1, owner=NULL, lease_until=0, updated_at=? WHERE owner=? AND status='running'`)
      .run(safeTimestamp(now ?? Date.now(), "now"), owner).changes));
  }

  /** Operator re-drive (including quarantined rows). Never steals a live lease. */
  requeue(kind: string, scope: string, dueAt?: number, now?: number): boolean {
    const at = safeTimestamp(now ?? Date.now(), "now"), due = safeTimestamp(dueAt ?? at, "dueAt");
    return Number(this.db.prepare(`UPDATE work_items SET
        status=CASE WHEN artifact_json IS NOT NULL THEN 'staged' ELSE 'pending' END,
        attempt=attempt+1, due_at=?, strikes=0, owner=NULL, lease_until=0, last_error=NULL, updated_at=?
      WHERE kind=? AND scope=? AND NOT (status='running' AND lease_until>?)`)
      .run(due, at, kind, scope, at).changes) > 0;
  }

  get(kind: string, scope: string): WorkItem | undefined {
    const row = this.db.prepare("SELECT * FROM work_items WHERE kind=? AND scope=?").get(kind, scope);
    return row ? item(row) : undefined;
  }

  list(kind?: string): WorkItem[] {
    return this.db.prepare("SELECT * FROM work_items WHERE (? IS NULL OR kind=?) ORDER BY kind, due_at, scope")
      .all(kind ?? null, kind ?? null).map(item);
  }

  /** Indexed range scan over PK `(kind, scope)` for scopes sharing `prefix` (no LIKE wildcard traps). */
  listByScopePrefix(kind: string, prefix: string): WorkItem[] {
    if (!prefix) return this.list(kind);
    const upper = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
    return this.db.prepare("SELECT * FROM work_items WHERE kind=? AND scope >= ? AND scope < ? ORDER BY due_at, scope")
      .all(kind, prefix, upper).map(item);
  }

  #requireFence(claim: WorkClaim, action: string): void {
    const live = this.db.prepare(`SELECT 1 FROM work_items WHERE kind=? AND scope=? AND attempt=? AND status='running'`)
      .get(claim.kind, claim.scope, claim.attempt);
    if (!live) throw new WorkFenceLostError(claim, action);
  }
}

export type WorkHeartbeat = { stop(): void };

/**
 * Renew a claim periodically. Transient `SQLITE_BUSY` is a skipped beat; only `WorkFenceLostError`
 * (the row was reclaimed, interrupted, or reset) calls `onFenceLost`, once, and stops the heartbeat.
 */
export function startWorkHeartbeat(store: WorkStore, claim: WorkClaim, options: { intervalMs: number; leaseMs: number;
  onFenceLost: (error: WorkFenceLostError) => void; onError?: (error: unknown) => void; now?: () => number }): WorkHeartbeat {
  requireDuration(options.intervalMs, "intervalMs");
  requireDuration(options.leaseMs, "leaseMs");
  let stopped = false;
  // Long-period chunking keeps a renewal interval past Node's 32-bit timer ceiling from overflowing to 1 ms.
  const timer = setPeriodicTimer(() => {
    if (stopped) return;
    try { store.renew(claim, options.leaseMs, options.now?.(), { busyTimeoutMs: HEARTBEAT_BUSY_TIMEOUT_MS }); }
    catch (error) {
      if (error instanceof WorkFenceLostError) { stop(); options.onFenceLost(error); return; }
      if (isSqliteBusy(error)) return;
      options.onError?.(error);
    }
  }, options.intervalMs, { unref: true });
  const stop = () => { if (!stopped) { stopped = true; timer.clear(); } };
  return { stop };
}
