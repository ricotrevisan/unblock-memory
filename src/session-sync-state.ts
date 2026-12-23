import { lstatSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DEFAULTS } from "./defaults.js";
import { isRecord } from "./guards.js";
import { ensureSchemaUnderWriteLock, tableExists } from "./memory-database.js";
import type { SessionMetadata, SessionMessageSpan } from "./session-projector.js";
import type { SessionSyncResult } from "./session-sync.js";

// Session sync bookkeeping lives in `unblock-memory.sqlite`, next to the WorkStore row that fences it.
// Keep this module free of `openclaw`: offline tools and tests open it directly.

const REVISION_INDEX = "idx_session_sync_state_revision";
const SCHEMA = `CREATE TABLE IF NOT EXISTS session_sync_state (
  agent_id TEXT PRIMARY KEY,
  manifest_json TEXT CHECK(manifest_json IS NULL OR json_valid(manifest_json)),
  receipt_json TEXT CHECK(receipt_json IS NULL OR json_valid(receipt_json)),
  revision INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS ${REVISION_INDEX}
  ON session_sync_state (agent_id, revision);
CREATE TABLE IF NOT EXISTS session_sync_receipts (
  agent_id TEXT PRIMARY KEY,
  receipt_json TEXT CHECK(receipt_json IS NULL OR json_valid(receipt_json)),
  updated_at INTEGER NOT NULL
) STRICT;`;
const SCHEMA_VERSION = 1;
const MANIFEST_VERSION = 1;
const SESSION_SYNC_INTERRUPTED = "session sync interrupted by Gateway restart";

/** Retired sidecars from the Markdown-transport era (<= 0.17): read once on upgrade, never written again. */
const LEGACY_MANIFEST_FILE = "sessions-manifest.json";
const LEGACY_STATUS_FILE = "session-sync-status.json";
const LEGACY_ARTIFACTS = [
  LEGACY_MANIFEST_FILE, LEGACY_STATUS_FILE, "session-sync.lock", "session-sync.lock.sqlite",
  "session-sync.lock.sqlite-wal", "session-sync.lock.sqlite-shm", "session-sync.lock.sqlite-journal",
] as const;
const LEGACY_PROJECTION_DIR = "sessions";

export type IndexedSession = SessionMetadata & {
  sourceGeneration: string;
  maxSeq: number;
  activeEventCount: number;
  sizeBytes: number;
  projectionHash: string;
  documentPath: string;
  projectorVersion: number;
  projectionKey?: string;
  sourceFingerprint?: string;
  messages?: SessionMessageSpan[];
};

export type ManifestSource = { databasePath: string; agentId: string; legacyDir?: string };

export type SessionManifest = {
  version: number;
  lastSuccessfulSyncAt?: number;
  lastIndexedAt?: number;
  projectionKey?: string;
  indexSignature?: string;
  /** QMD projected-collection generation this manifest exactly describes (absent: reconcile on next sync). */
  generation?: number;
  ignoredSessions?: Record<string, string>;
  failedSessions?: Record<string, string>;
  /** Host-archived windows by archive fingerprint: never failures, re-read once their archive changes or is restored. */
  coldSessions?: Record<string, string>;
  /**
   * Document paths QMD may hold for cold or failed windows with no `sessions` entry (QMD accepted a projection but the
   * manifest write was interrupted): reserved for their owner and retracted when it is deleted or restored empty.
   */
  preservedSessionPaths?: Record<string, string>;
  sessions: Record<string, IndexedSession>;
};

export type SessionSyncReceipt =
  | { status: "running"; phase: "queued" | "projecting" | "indexing"; startedAt: string; attempt: number }
  | ({ status: "completed"; startedAt: string; completedAt: string } & SessionSyncResult)
  | { status: "failed"; startedAt: string; completedAt: string; error: string };

function emptySessionManifest(): SessionManifest {
  return { version: MANIFEST_VERSION, sessions: {} };
}

function sanitizeStringMap(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const valid = Object.fromEntries(
    Object.entries(value).filter(([id, entry]) => id.length > 0 && typeof entry === "string"),
  ) as Record<string, string>;
  return Object.keys(valid).length ? valid : undefined;
}

function parseSessionManifest(value: unknown, label: string): SessionManifest {
  if (!isRecord(value) || value.version !== MANIFEST_VERSION || !isRecord(value.sessions)) {
    throw new Error(`unsupported unblock-memory session manifest: ${label}`);
  }
  const parsed = { ...value } as SessionManifest;
  if (value.failedSessions !== undefined) {
    const valid = sanitizeStringMap(value.failedSessions);
    if (valid) parsed.failedSessions = valid;
    else delete parsed.failedSessions;
  }
  if (value.preservedSessionPaths !== undefined) {
    const valid = sanitizeStringMap(value.preservedSessionPaths);
    if (valid) parsed.preservedSessionPaths = valid;
    else delete parsed.preservedSessionPaths;
  }
  if (parsed.generation !== undefined && !Number.isSafeInteger(parsed.generation)) delete parsed.generation;
  return parsed;
}

function storedManifestJson(db: DatabaseSync, agentId: string): unknown {
  return db.prepare("SELECT manifest_json FROM session_sync_state WHERE agent_id=?").get(agentId)?.manifest_json;
}

/** The retired Markdown-era manifest sidecar, when one exists. */
function readLegacyManifest(legacyDir: string | undefined): SessionManifest | undefined {
  if (!legacyDir) return undefined;
  const legacyPath = join(legacyDir, LEGACY_MANIFEST_FILE);
  const legacy = readLegacyJson(legacyPath);
  return legacy === undefined ? undefined : parseSessionManifest(legacy, legacyPath);
}

function readLegacyJson(path: string): unknown {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile()) return undefined;
  try { return JSON.parse(readFileSync(path, "utf8")); }
  catch { throw new Error(`invalid unblock-memory session manifest: ${path}`); }
}

function legacyReceipt(value: unknown): SessionSyncReceipt | undefined {
  if (!isRecord(value) || typeof value.startedAt !== "string" || !value.startedAt) return undefined;
  if (value.status === "running") {
    return { status: "failed", startedAt: value.startedAt, completedAt: new Date().toISOString(), error: SESSION_SYNC_INTERRUPTED };
  }
  if ((value.status !== "completed" && value.status !== "failed") || typeof value.completedAt !== "string") return undefined;
  const { pid: _pid, ...receipt } = value;
  return receipt as SessionSyncReceipt;
}

function ensureSchema(db: DatabaseSync): void {
  const ready = () => {
    const version = db.prepare("SELECT version FROM memory_schema WHERE component='session_sync'").get()?.version;
    if (version !== undefined && version !== SCHEMA_VERSION) throw new Error("Unsupported session sync state schema version");
    return version === SCHEMA_VERSION &&
      tableExists(db, "session_sync_state") &&
      tableExists(db, "session_sync_receipts") &&
      Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name=?").get(REVISION_INDEX));
  };
  ensureSchemaUnderWriteLock(db, ready, () => {
    db.exec(SCHEMA);
    // One-time migration of legacy co-located receipts into the sibling table so receipt updates never rewrite multi-MB manifests.
    db.exec(`INSERT OR IGNORE INTO session_sync_receipts (agent_id, receipt_json, updated_at)
      SELECT agent_id, receipt_json, updated_at FROM session_sync_state WHERE receipt_json IS NOT NULL`);
    db.exec("UPDATE session_sync_state SET receipt_json = NULL WHERE receipt_json IS NOT NULL");
    db.prepare("INSERT OR IGNORE INTO memory_schema VALUES ('session_sync',?)").run(SCHEMA_VERSION);
  });
}

/**
 * Per-agent session manifest and sync receipt on a caller-owned `unblock-memory.sqlite` connection.
 * Writes are single statements, so callers may wrap them in a WorkStore fence (`withFence`/`commitWithDomain`).
 */
export class SessionSyncState {
  readonly manifestSource?: ManifestSource;
  readonly #db: DatabaseSync;
  readonly #agentId: string;
  readonly #legacyDir?: string;

  constructor(db: DatabaseSync, agentId: string, legacyDir?: string) {
    ensureSchema(db);
    this.#db = db;
    this.#agentId = agentId;
    this.#legacyDir = legacyDir;
    const databasePath = db.location();
    if (databasePath && lstatSync(databasePath, { throwIfNoEntry: false })?.isFile()) {
      this.manifestSource = { databasePath, agentId, legacyDir };
    }
  }

  /** Bumps on every manifest write; 0 before the first manifest exists. */
  revision(): number {
    // Index-only lookup: `revision` sits after multi-MB `manifest_json` in the table row, so a PK table fetch
    // would walk thousands of SQLite overflow pages on every turn. Receipt-only rows keep `revision = 0`.
    const row = this.#db.prepare(
      `SELECT revision FROM session_sync_state INDEXED BY ${REVISION_INDEX} WHERE agent_id=?`,
    ).get(this.#agentId);
    return row === undefined ? 0 : Number(row.revision);
  }

  readManifest(): SessionManifest {
    const stored = storedManifestJson(this.#db, this.#agentId);
    if (typeof stored === "string") return parseSessionManifest(JSON.parse(stored), "unblock-memory.sqlite");
    const manifest = readLegacyManifest(this.#legacyDir);
    if (manifest === undefined) return emptySessionManifest();
    // One-time upgrade import: never overwrite a manifest a sync committed meanwhile.
    delete manifest.generation;
    this.#db.prepare(`INSERT INTO session_sync_state (agent_id, manifest_json, revision, updated_at) VALUES (?,?,1,?)
      ON CONFLICT(agent_id) DO UPDATE SET manifest_json=excluded.manifest_json, revision=revision+1, updated_at=excluded.updated_at
      WHERE session_sync_state.manifest_json IS NULL`).run(this.#agentId, JSON.stringify(manifest), Date.now());
    return this.readManifest();
  }

  writeManifest(manifest: SessionManifest): void {
    this.#db.prepare(`INSERT INTO session_sync_state (agent_id, manifest_json, revision, updated_at) VALUES (?,?,1,?)
      ON CONFLICT(agent_id) DO UPDATE SET manifest_json=excluded.manifest_json, revision=revision+1, updated_at=excluded.updated_at`)
      .run(this.#agentId, JSON.stringify(manifest), Date.now());
  }

  readReceipt(): SessionSyncReceipt | undefined {
    const stored = this.#db.prepare("SELECT receipt_json FROM session_sync_receipts WHERE agent_id=?").get(this.#agentId)?.receipt_json
      ?? this.#db.prepare("SELECT receipt_json FROM session_sync_state WHERE agent_id=?").get(this.#agentId)?.receipt_json;
    if (typeof stored === "string") return JSON.parse(stored) as SessionSyncReceipt;
    if (!this.#legacyDir) return undefined;
    try { return legacyReceipt(readLegacyJson(join(this.#legacyDir, LEGACY_STATUS_FILE))); }
    catch { return undefined; }
  }

  writeReceipt(receipt: SessionSyncReceipt): void {
    this.#db.prepare(`INSERT INTO session_sync_receipts (agent_id, receipt_json, updated_at) VALUES (?,?,?)
      ON CONFLICT(agent_id) DO UPDATE SET receipt_json=excluded.receipt_json, updated_at=excluded.updated_at`)
      .run(this.#agentId, JSON.stringify(receipt), Date.now());
  }

  /** Replace a dead attempt's running receipt, unless a newer receipt already superseded it. */
  interruptReceipt(attempt: number, completedAt: string): SessionSyncReceipt | undefined {
    const current = this.readReceipt();
    if (current?.status !== "running" || current.attempt !== attempt) return current;
    const failed: SessionSyncReceipt = { status: "failed", startedAt: current.startedAt, completedAt, error: SESSION_SYNC_INTERRUPTED };
    this.#db.prepare(`UPDATE session_sync_receipts SET receipt_json=?, updated_at=?
      WHERE agent_id=? AND json_extract(receipt_json,'$.status')='running' AND json_extract(receipt_json,'$.attempt')=?`)
      .run(JSON.stringify(failed), Date.now(), this.#agentId, attempt);
    return this.readReceipt();
  }
}

/** Read-only manifest snapshot for offline tools (never creates tables in a live database). */
export function readSessionManifestSnapshot(databasePath: string, agentId: string, legacyDir?: string): SessionManifest {
  if (lstatSync(databasePath, { throwIfNoEntry: false })) {
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try {
      db.exec(`PRAGMA busy_timeout=${DEFAULTS.sqlite.mainBusyTimeoutMs}`);
      const stored = tableExists(db, "session_sync_state") ? storedManifestJson(db, agentId) : undefined;
      if (typeof stored === "string") return parseSessionManifest(JSON.parse(stored), databasePath);
    } finally { db.close(); }
  }
  return readLegacyManifest(legacyDir) ?? emptySessionManifest();
}

/**
 * The legacy sidecars may retire once the SQLite manifest certifies a QMD collection generation and every window
 * that still fails (unreadable) or is host-archived (cold) has no usable legacy disk projection left to lose.
 */
export function legacySessionArtifactsRetirable(stateDir: string, read: () => SessionManifest): boolean {
  if (![...LEGACY_ARTIFACTS, LEGACY_PROJECTION_DIR].some(name => lstatSync(join(stateDir, name), { throwIfNoEntry: false }))) return false;
  const manifest = read();
  if (manifest.generation === undefined) return false;
  return [...Object.keys(manifest.failedSessions ?? {}), ...Object.keys(manifest.coldSessions ?? {})].every(sessionId => {
    const documentPath = manifest.sessions[sessionId]?.documentPath ?? manifest.preservedSessionPaths?.[sessionId];
    return !documentPath ||
      !lstatSync(join(stateDir, LEGACY_PROJECTION_DIR, ...documentPath.split("/")), { throwIfNoEntry: false })?.isFile();
  });
}

/**
 * Best-effort removal of retired sidecars once SQLite owns the manifest: the legacy JSON files, the
 * SQLite/PID lock files, and the private `sessions/**\/*.md` projections (plaintext transcripts).
 */
export function removeLegacySessionSyncArtifacts(stateDir: string): string[] {
  const removed: string[] = [];
  for (const name of [...LEGACY_ARTIFACTS, LEGACY_PROJECTION_DIR]) {
    const path = join(stateDir, name);
    if (!lstatSync(path, { throwIfNoEntry: false })) continue;
    try { rmSync(path, { recursive: name === LEGACY_PROJECTION_DIR, force: true }); removed.push(name); }
    catch { /* A later successful sync retries. */ }
  }
  return removed;
}
