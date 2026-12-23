import type { QMDStore } from "@unblocklabs/qmd";
/**
 * Secure QMD purge maintenance (inactive/orphan cleanup, FTS optimize, incremental or full VACUUM, verified WAL truncate).
 * A full VACUUM of a 100+ MiB index stalls the event loop for seconds, and even FTS optimize rewrites every FTS segment,
 * so file-backed stores run it here on a worker thread with its own connection; `:memory:` stores (tests) run it inline
 * on the caller's connection.
 */
type MaintenanceStore = Pick<QMDStore, "internal">;
type MaintenanceDb = MaintenanceStore["internal"]["db"];
/**
 * What a settled mutation left behind, weakest first; the strongest outstanding obligation decides the purge:
 * - `appended`: superseded content whose every FTS term survives in the new body (a strict append, or a brand-new
 *   document). Orphan rows are still erased at once; FTS optimize + WAL truncation only compact, so they may coalesce.
 * - `superseded`: an in-place rewrite that may have dropped text (an edit or redaction). Immediate FTS optimize + WAL
 *   truncation, no VACUUM: `secure_delete` already zeroed the freed pages.
 * - `removed`: a withdrawal (deleted file, retraction, policy exclusion) under `secure_delete = ON`. Hard-delete tombstones
 *   and orphans, immediate FTS optimize, `incremental_vacuum`, WAL truncation. No full VACUUM.
 * - `vacuum`: a mutation on a connection WITHOUT `secure_delete = ON` (or debt of unknown provenance): freed pages may
 *   still hold plaintext, which only a full VACUUM erases.
 */
export type QmdPurgeMode = "appended" | "superseded" | "removed" | "vacuum";
/** The strongest obligation among `modes`. An unrecognized mode is still debt: only the full VACUUM certifies it. */
export declare function strongestPurgeMode(modes: readonly string[]): QmdPurgeMode | undefined;
/** Withdrawals (`removed`, `vacuum`) hard-delete tombstones; weaker modes only erase orphan content and vectors. */
export declare const isRemoval: (mode: QmdPurgeMode) => boolean;
/**
 * Maintenance policy for the write-heavy compaction steps (none of them affect what a purge erases):
 * - `supersededOptimizeIntervalMs`: coalesce FTS optimize + WAL truncation for `appended` debt to at most one per
 *   interval (`0` = immediately on every write).
 * - `vacuumMinFreelistRatio` / `vacuumCooldownMs`: a full VACUUM reclaims a freelist at least this share of the file
 *   (`0` = never for bloat alone), at most once per cooldown (`0` = no cooldown), persisted in the index itself.
 * - `incrementalVacuumPages`: free pages a `removed` purge returns to the OS on an `auto_vacuum = INCREMENTAL` index
 *   (`0` = all of them).
 */
export type QmdMaintenancePolicy = {
    supersededOptimizeIntervalMs: number;
    vacuumMinFreelistRatio: number;
    vacuumCooldownMs: number;
    incrementalVacuumPages: number;
};
/**
 * Direct purges (tests, tools, adapters without a configured policy) compact immediately and never VACUUM for bloat
 * alone; `QmdMemoryManager` wires the configured production policy instead.
 */
export declare const IMMEDIATE_MAINTENANCE: Readonly<QmdMaintenancePolicy>;
/**
 * `completed` certifies physical erasure: every orphan row is gone AND (unless only `appended` compaction was deferred)
 * the WAL was fully checkpointed and truncated, so no superseded plaintext survives in `-wal` frames. Anything less keeps
 * the caller's purge debt for a retry.
 */
export type QmdPurgeOutcome = {
    cleaned: number;
    completed: boolean;
    reason?: "wal_checkpoint_busy" | "orphan_vectors_remain" | "inactive_documents_remain";
};
/**
 * Compaction still owed by debt no earlier purge compacted (its strongest mode). A purge compacts when it erases rows
 * itself or when debt owes it; `false` means every outstanding token was already compacted, so a retry (e.g. after a
 * busy WAL checkpoint) only re-verifies and truncates the WAL instead of rewriting the database.
 */
export type QmdCompaction = QmdPurgeMode | false;
/**
 * - `busyTimeoutMs`: bounds the worker connection's SQLite busy wait (its open included: a held write lock, a reader
 *   pinning the WAL) instead of QMD's default, so a bounded caller (shutdown) never leaves a worker blocked for minutes.
 * - `signal`: once aborted, the worker no longer keeps the process alive (`unref`); it still finishes or dies with the
 *   process, and an interrupted purge rolls back, leaving its obligation owed.
 */
export type PurgeRunOptions = {
    busyTimeoutMs?: number;
    signal?: AbortSignal;
};
/** Inactive (retracted) document tombstones: removed-document residue that only the `removed` purge erases. */
export declare function hasInactiveDocuments(db: MaintenanceDb): boolean;
/** Cheap existence probe for leftover purge work (inactive tombstones, unreferenced content, orphan vectors). */
export declare function hasPendingPurgeRows(db: MaintenanceDb): boolean;
/** Whether `db` zeroes freed pages (`secure_delete` = 1). `FAST` (2) and `OFF` leave freelist pages, plaintext included. */
export declare function secureDeleteEnabled(db: MaintenanceDb): boolean;
declare const MAINTENANCE_META: {
    readonly lastVacuumAt: "qmd_last_vacuum_at";
    readonly lastFtsOptimizeAt: "qmd_last_fts_optimize_at";
    /** Present while `appended` debt's FTS optimize is deferred: set at the first deferral, cleared by any optimize. */
    readonly ftsOptimizeOwedSince: "qmd_fts_optimize_owed_since";
    /** `unblock_memory_purge_debt` generation (owned by `qmd-purge-debt.ts`). */
    readonly purgeDebtVersion: "qmd_purge_debt_version";
    /** Set once an unblock-memory build that zeroes freed pages has certified the index (see `qmd-purge-debt.ts`). */
    readonly secureProvenance: "qmd_secure_provenance";
};
type MaintenanceMeta = Partial<Record<keyof typeof MAINTENANCE_META, number>>;
export declare function readMaintenanceMeta(db: MaintenanceDb): MaintenanceMeta;
/** `undefined` deletes the key; a no-op when nothing changes. */
export declare function writeMaintenanceMeta(db: MaintenanceDb, changes: {
    [K in keyof MaintenanceMeta]?: number | undefined;
}, now: number): void;
/** Whether a deferred `appended` FTS optimize is owed and its coalescing interval has elapsed. */
export declare function deferredOptimizeDue(meta: MaintenanceMeta, policy: QmdMaintenancePolicy, now: number): boolean;
/**
 * The FTS fingerprint of an index BEFORE `createStore()` opens it (a legacy FTS repair or CJK rebuild runs inside that
 * open, before any caller can enable `secure_delete`). Read through QMD's own SQLite library: closing a second library
 * copy's descriptor would drop this process's POSIX locks on the file. `undefined`: no file yet (nothing to leak);
 * `null`: unreadable, so the open must be presumed to have rewritten FTS.
 */
export declare function readFtsFingerprint(dbPath: string | undefined): string | null | undefined;
/**
 * Whether opening the index (whose pre-open fingerprint is `before`) may have rewritten FTS pages before `secure_delete`
 * was on: the fingerprint changed, or could not be read. Freed pages from such a rewrite can keep plaintext.
 */
export declare function openRewroteFts(before: string | null | undefined, db: MaintenanceDb): boolean;
/**
 * Hard-delete inactive documents and every orphan, then compact as {@link maintain} describes. `changedDocuments` counts
 * documents the caller already withdrew; `owed` is the compaction outstanding debt still owes.
 */
export declare function cleanupRemovedDocuments(store: MaintenanceStore, changedDocuments?: number, owed?: QmdCompaction, policy?: QmdMaintenancePolicy, now?: number): QmdPurgeOutcome;
/**
 * Run purge maintenance for a store, off the main thread whenever the store is file-backed. Purges of one database are
 * serialized; the promise settles only after the worker committed (or failed), so callers can certify afterwards.
 * Production (compiled `.js`) always uses the worker and propagates its failures. Only a tsx source checkout whose
 * worker cannot even start (an exotic harness without the loader) falls back to the caller's connection.
 */
export declare function purgeQmdStore(store: MaintenanceStore, mode: QmdPurgeMode, changedDocuments?: number, owed?: QmdCompaction, tokens?: readonly string[], policy?: QmdMaintenancePolicy, now?: number, run?: PurgeRunOptions): Promise<QmdPurgeOutcome>;
export {};
