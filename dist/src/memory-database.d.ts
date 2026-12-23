import { DatabaseSync } from "node:sqlite";
export declare const MEMORY_DATABASE = "unblock-memory.sqlite";
/**
 * Default lock wait for hot-path readers/observers (per-turn hooks): fail fast instead of stalling the gateway.
 * `sqlite.hotPathBusyTimeoutMs` in `defaults.json` (or `UNBLOCK_MEMORY_DEFAULTS_FILE`); callers may still pass their own.
 */
export declare const HOT_PATH_BUSY_TIMEOUT_MS: number;
/** Refuses a symlink (or other non-regular entry) so a repointed link cannot open another agent's database. */
export declare function requireRegularFile(path: string): void;
/** Preview an existing store without migrations or creating SQLite sidecars. */
export declare function openMemoryPreview(path: string): DatabaseSync | undefined;
/** Separate domain stores share settings, not a monolithic data-access API. */
export declare function openMemoryDatabase(path: string, { busyTimeoutMs }?: {
    busyTimeoutMs?: number | undefined;
}): DatabaseSync;
/** Runs synchronous writes atomically; never pass an async callback. */
export declare function immediateTransaction<T>(db: DatabaseSync, fn: () => T): T;
/** Joins an active transaction or starts an `IMMEDIATE` write transaction; never pass an async callback. */
export declare function inTransaction<T>(db: DatabaseSync, fn: () => T): T;
/** Joins an active transaction or starts a deferred read-snapshot transaction; never pass an async callback. */
export declare function readTransaction<T>(db: DatabaseSync, fn: () => T): T;
/** Runs `fn` with a temporary per-connection busy timeout, restoring the previous one afterwards. */
export declare function withBusyTimeout<T>(db: DatabaseSync, busyTimeoutMs: number, fn: () => T): T;
/**
 * Double-checked schema install: `ready()` first runs lock-free (avoiding the write lock on every open),
 * then again inside a write transaction (joining an outer one when already active) before `install()` runs.
 */
export declare function ensureSchemaUnderWriteLock(db: DatabaseSync, ready: () => boolean, install: () => void): void;
/** Opens an existing memory database read-only, runs `fn`, and always closes it (returns `fallback` if absent). */
export declare function withReadOnlyMemoryDb<T>(path: string, fallback: T, fn: (db: DatabaseSync) => T, options?: {
    busyTimeoutMs?: number;
    tolerateOpenError?: boolean;
    queryOnly?: boolean;
}): T;
export declare function tableExists(db: DatabaseSync, name: string): boolean;
export declare function readTableColumns(db: DatabaseSync, name: string): ReadonlySet<string>;
/** File existence no longer tells us which feature has initialized its tables. */
export declare function hasMemoryTable(path: string, table: string, legacyPath?: string): boolean;
/** Per-owner hot-path readers. Cache scoped query slices per agent, invalidated by file identity and DB/domain revision. */
export declare function createMemoryReaders<Cache>(busyTimeoutMs?: number, options?: {
    maxEntries?: number;
    domainRevision?: (db: DatabaseSync) => number | string | undefined;
}): {
    start(): void;
    stop(): void;
    read<T>(agentId: string, path: string, key: string, load: (db: DatabaseSync) => Cache, use: (data: Cache, db: DatabaseSync) => T, fallback: T): T;
    /** Reuse the open read-only connection without invoking or mutating the general cache loader. */
    readDirect<T>(agentId: string, path: string, use: (db: DatabaseSync) => T, fallback: T): T;
};
