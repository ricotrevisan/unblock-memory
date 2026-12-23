import type { QMDStore } from "@unblocklabs/qmd";
import { type PurgeRunOptions, type QmdMaintenancePolicy, type QmdPurgeMode } from "./qmd-purge-worker.js";
export type MaintenanceStore = Pick<QMDStore, "internal">;
type MaintenanceDb = MaintenanceStore["internal"]["db"];
/** Aggregate durable purge debt: one row per mutation `token`; the strongest mode (see `QmdPurgeMode`) dominates. */
type PurgeDebt = {
    mode: QmdPurgeMode;
    tokens: string[];
};
export declare function ensureMaintenanceTable(db: MaintenanceDb): void;
/** Persisted purge debt in the QMD index itself, so it survives crashes, aborts and restarts between mutation and purge. */
export declare function readPurgeDebt(db: MaintenanceDb): PurgeDebt | undefined;
/**
 * The debt a mutation on `db` owes: without `secure_delete = ON` its freed pages (and FTS segments a merge rewrote) may
 * keep plaintext that only a full VACUUM erases, whatever the mutation was.
 */
export declare function owedPurgeMode(db: MaintenanceDb, mode: QmdPurgeMode): QmdPurgeMode;
/**
 * Records settled purge debt (`ready`) as a fresh token row and returns the token: for a mutation that already
 * committed, or one in the same transaction. Concurrent writers never share a row, so no writer can release another's.
 */
export declare function recordPurgeDebt(db: MaintenanceDb, mode: QmdPurgeMode): string;
/**
 * Runs one mutation under its own `pending` debt token, recorded BEFORE the mutation can rewrite or delete indexed
 * plaintext. A concurrent purge never certifies a pending token (it may predate the commit), so a writer that commits
 * after a purge snapshot and then dies still leaves debt. Once the mutation settles the token flips to `ready`; a
 * mutation that changed nothing releases only its own token. A failed mutation may have partially committed: `ready`.
 * A connection without `secure_delete = ON` owes `vacuum` at both points (see {@link owedPurgeMode}).
 */
export declare function mutateOwingPurge<T>(db: MaintenanceDb | undefined, mode: QmdPurgeMode, mutate: () => Promise<T>, changed: (result: T) => boolean | QmdPurgeMode): Promise<T>;
/**
 * File updates owe full erasure until QMD reports whether any paths were removed. A completed in-place edit can
 * safely downgrade to superseded cleanup; crashes and partial failures keep the stronger obligation.
 */
export declare function updateOwingPurge<T extends {
    updated: number;
    removed: number;
}>(db: MaintenanceDb | undefined, update: () => Promise<T>): Promise<T>;
/**
 * The maintenance policy a purge runs under (see `QmdMaintenancePolicy`); omitted fields take the immediate defaults, so
 * a direct caller always gets immediate compaction. `now` is injectable for clock-dependent tests. `explainedOrphans`
 * are content hashes the caller itself superseded by strict appends (see {@link purgeWithDebt}).
 */
export type QmdMaintenanceOptions = Partial<QmdMaintenancePolicy> & {
    now?: number;
    explainedOrphans?: ReadonlySet<string>;
};
/**
 * Certifies a native store right after `createStore()` opened it and `secure_delete` was enabled. A populated index owes
 * one full VACUUM (`vacuum` debt) when that open may have rewritten FTS pages before `secure_delete` was on (QMD's
 * legacy FTS repair or CJK re-normalization: `fingerprintBefore` from `readFtsFingerprint` differs or was unreadable), or
 * when the index predates this build's `secure_delete` provenance (freed pages from older builds or other tools may
 * still hold plaintext). Returns whether it recorded that debt.
 */
export declare function certifyOpenedStore(db: MaintenanceDb, fingerprintBefore: string | null | undefined): boolean;
/**
 * Runs a verified purge and clears durable debt only once the worker certified physical erasure (no tombstone or orphan
 * vector left, WAL fully checkpointed and truncated). `pending` marks debt this caller just created (owed as `vacuum` if
 * its connection lacks `secure_delete`). A clean store (no pending work, no persisted debt, no leftover
 * tombstones/orphans) never spawns the worker, unless a deferred `appended` FTS optimize has come due. A tombstone
 * escalates any purge to a withdrawal: `removed` when debt covers it, otherwise (unknown provenance) `vacuum`, whose
 * verification refuses to certify while one remains. Debt no purge has compacted yet (including an in-flight writer's)
 * owes compaction even when this attempt deletes nothing, since an interrupted earlier purge may have deleted rows
 * without compacting; only `vacuum` debt owes the full VACUUM. Only the settled tokens snapshotted before the purge
 * started are cleared, so debt a concurrent mutation records meanwhile, or an in-flight (`pending`) mutation still owes,
 * stays for the next purge. An incomplete purge throws, keeping the debt, so the sync fails closed instead of certifying
 * an index whose WAL may still hold erased plaintext; the purge marks its settled tokens compacted first, so the retry
 * re-verifies and truncates the WAL without rewriting the whole database again.
 *
 * The purge runs the strongest of the snapshotted debt and the caller's `mode` when that `mode` reports a pending
 * mutation or demands a withdrawal; otherwise `mode` is only the floor for leftovers no debt explains, so `appended`
 * debt keeps its coalesced compaction under a caller's generic `superseded` purge, but only while every orphan content
 * row is one the caller lists in `maintenance.explainedOrphans` (content its own strict appends superseded).
 */
export declare function purgeWithDebt(store: MaintenanceStore, mode: QmdPurgeMode, changedDocuments?: number, pending?: boolean, maintenance?: QmdMaintenanceOptions): Promise<number>;
/**
 * Runs a deferred `appended` FTS optimize + WAL truncation now, whatever its interval (e.g. on a clean shutdown), and
 * nothing else. Resolves `true` when nothing was owed or the flush certified; `false` when it ran but could not truncate
 * the WAL. `run` bounds the worker (see `PurgeRunOptions`).
 */
export declare function flushDeferredMaintenance(store: MaintenanceStore, maintenance?: QmdMaintenanceOptions, run?: PurgeRunOptions): Promise<boolean>;
type ProjectedSyncStore = Pick<QMDStore, "syncProjectedCollection"> & MaintenanceStore;
type ProjectedSyncArgs = Parameters<QMDStore["syncProjectedCollection"]>;
export type ProjectionFootprint = {
    inactive: number;
    documents: number;
    content: number;
};
export declare function projectionFootprint(db: MaintenanceDb): ProjectionFootprint;
/**
 * Settles a projection mutation's conservatively recorded `removed` debt to what it actually did. `removed` for a
 * genuine withdrawal: a reported retraction or, given a full replace's `footprint`, a new tombstone, a hard-deleted
 * document, or a cleanup that may have hard-deleted tombstones a prior sync left (any inactive document before it). An
 * ordinary upsert or in-place rewrite only supersedes content: `appended` when the caller verified every write kept all
 * of its prior FTS terms (strict appends and new documents), otherwise `superseded`. A mutation that changed nothing owes
 * nothing. `mutateOwingPurge` escalates any of these to `vacuum` when the connection lacks `secure_delete`. Incremental
 * upserts and retractions report every change, so they pass no footprint.
 */
export declare function projectionPurgeMode({ written, withdrawn, appended }: {
    written: number;
    withdrawn: number;
    appended?: boolean;
}, footprint?: {
    before: ProjectionFootprint;
    after: ProjectionFootprint;
}): QmdPurgeMode | false;
/**
 * QMD's projected-collection replace owing the `removed` purge BEFORE it can retract or rewrite indexed plaintext, then a
 * verified purge before the caller acknowledges the withdrawal: QMD's own `cleanup` drops the rows but leaves the
 * withdrawn tokens in FTS segment blocks, which only the debt-driven FTS optimize (under `secure_delete`) erases. A crash
 * in between leaves retried `removed` debt. Once the sync returns, its debt settles to what it actually did (see
 * {@link projectionPurgeMode}): an upsert-only sync owes the `superseded` purge (FTS optimize, no VACUUM), a sync on a
 * connection without `secure_delete` owes `vacuum`, and a sync that changed nothing releases its own token (a clean
 * store never spawns the worker). `maintenance` is the caller's policy (immediate by default).
 *
 * "Changed" is not just `upserted + retracted`: `cleanup` also deletes tombstones a prior sync left inactive (and their
 * orphaned content) while reporting neither, so any inactive document before the sync, or any change in the document or
 * content row count across it, keeps the debt and runs the purge. A store without purge capability (`internal.db`) is
 * rejected BEFORE the projection is touched: a withdrawal must never be acknowledged without its verified purge.
 */
export declare function syncProjectedOwingPurge(store: ProjectedSyncStore, collection: ProjectedSyncArgs[0], documents: ProjectedSyncArgs[1], options?: ProjectedSyncArgs[2], maintenance?: QmdMaintenanceOptions): ReturnType<QMDStore["syncProjectedCollection"]>;
export {};
