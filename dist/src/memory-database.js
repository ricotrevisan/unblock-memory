var __addDisposableResource = (this && this.__addDisposableResource) || function (env, value, async) {
    if (value !== null && value !== void 0) {
        if (typeof value !== "object" && typeof value !== "function") throw new TypeError("Object expected.");
        var dispose, inner;
        if (async) {
            if (!Symbol.asyncDispose) throw new TypeError("Symbol.asyncDispose is not defined.");
            dispose = value[Symbol.asyncDispose];
        }
        if (dispose === void 0) {
            if (!Symbol.dispose) throw new TypeError("Symbol.dispose is not defined.");
            dispose = value[Symbol.dispose];
            if (async) inner = dispose;
        }
        if (typeof dispose !== "function") throw new TypeError("Object not disposable.");
        if (inner) dispose = function() { try { inner.call(this); } catch (e) { return Promise.reject(e); } };
        env.stack.push({ value: value, dispose: dispose, async: async });
    }
    else if (async) {
        env.stack.push({ async: true });
    }
    return value;
};
var __disposeResources = (this && this.__disposeResources) || (function (SuppressedError) {
    return function (env) {
        function fail(e) {
            env.error = env.hasError ? new SuppressedError(e, env.error, "An error was suppressed during disposal.") : e;
            env.hasError = true;
        }
        var r, s = 0;
        function next() {
            while (r = env.stack.pop()) {
                try {
                    if (!r.async && s === 1) return s = 0, env.stack.push(r), Promise.resolve().then(next);
                    if (r.dispose) {
                        var result = r.dispose.call(r.value);
                        if (r.async) return s |= 2, Promise.resolve(result).then(next, function(e) { fail(e); return next(); });
                    }
                    else s |= 1;
                }
                catch (e) {
                    fail(e);
                }
            }
            if (s === 1) return env.hasError ? Promise.reject(env.error) : Promise.resolve();
            if (env.hasError) throw env.error;
        }
        return next();
    };
})(typeof SuppressedError === "function" ? SuppressedError : function (error, suppressed, message) {
    var e = new Error(message);
    return e.name = "SuppressedError", e.error = error, e.suppressed = suppressed, e;
});
import { DEFAULTS } from "./defaults.js";
import { closeSync, constants, fchmodSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { isSqliteBusy } from "./sqlite-busy.js";
// Loaded by the Inside Out baseline worker (see inside-out-store.ts): keep this module free of `openclaw`.
export const MEMORY_DATABASE = "unblock-memory.sqlite";
/**
 * Default lock wait for hot-path readers/observers (per-turn hooks): fail fast instead of stalling the gateway.
 * `sqlite.hotPathBusyTimeoutMs` in `defaults.json` (or `UNBLOCK_MEMORY_DEFAULTS_FILE`); callers may still pass their own.
 */
export const HOT_PATH_BUSY_TIMEOUT_MS = DEFAULTS.sqlite.hotPathBusyTimeoutMs;
const legacyStores = [
    { file: "curation.sqlite", component: "curation", tables: [
            "temporal_annotations", "maintenance_tasks", "quality_judgments",
        ] },
    { file: "people.sqlite", component: "people", tables: [
            "companies", "people", "person_identities", "person_dossiers", "people_todos",
            "person_whisper_receipts", "person_evidence_receipts", "person_dossier_changes", "person_primer_judgments",
        ] },
    { file: "response-audit.sqlite", component: "responses", tables: [
            "response_lease", "response_results", "response_scans", "response_checkpoints", "response_cursors",
            "response_schedule", "response_stages", "response_stage_links", "response_review_tasks",
            "response_review_evidence", "response_review_decisions", "response_review_versions", "response_annotations",
        ] },
];
function identifier(name) { return `"${name.replaceAll('"', '""')}"`; }
/** Refuses a symlink (or other non-regular entry) so a repointed link cannot open another agent's database. */
export function requireRegularFile(path) {
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (file && !file.isFile())
        throw new Error("Memory database must be a regular file, not a symlink");
}
/** Preview an existing store without migrations or creating SQLite sidecars. */
export function openMemoryPreview(path) {
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (!file)
        return;
    if (!file.isFile())
        throw new Error("Memory database must be a regular file, not a symlink");
    const sidecar = (suffix) => lstatSync(path + suffix, { throwIfNoEntry: false });
    const wal = sidecar("-wal");
    if ((wal && !sidecar("-shm")) || sidecar("-journal"))
        throw new Error("Memory preview requires SQLite recovery");
    const url = pathToFileURL(path);
    url.search = wal ? "readonly_shm=1" : "immutable=1";
    const db = new DatabaseSync(url.href, { readOnly: true });
    try {
        db.exec(`PRAGMA query_only=ON; PRAGMA busy_timeout=${DEFAULTS.sqlite.mainBusyTimeoutMs}`);
        db.prepare("PRAGMA schema_version").get();
        const live = lstatSync(path, { throwIfNoEntry: false });
        if (!live || live.dev !== file.dev || live.ino !== file.ino || (!wal && (live.ctimeMs !== file.ctimeMs || sidecar("-wal")))) {
            throw new Error("Memory database changed during preview open; retry the preview");
        }
        return db;
    }
    catch (error) {
        db.close();
        throw error;
    }
}
function enableWal(db, busyTimeoutMs) {
    // Switching journal modes can return SQLITE_BUSY without invoking busy_timeout.
    const deadline = Date.now() + busyTimeoutMs;
    for (;;) {
        try {
            db.exec("PRAGMA journal_mode=WAL");
            return;
        }
        catch (error) {
            if (!isSqliteBusy(error) || Date.now() >= deadline)
                throw error;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(25, Math.max(0, deadline - Date.now())));
        }
    }
}
/** Separate domain stores share settings, not a monolithic data-access API. */
export function openMemoryDatabase(path, { busyTimeoutMs = DEFAULTS.sqlite.mainBusyTimeoutMs } = {}) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    requireRegularFile(path);
    const descriptor = openSync(path, constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    try {
        fchmodSync(descriptor, 0o600);
    }
    finally {
        closeSync(descriptor);
    }
    const db = new DatabaseSync(path);
    try {
        db.exec(`PRAGMA busy_timeout=${busyTimeoutMs}`);
        enableWal(db, busyTimeoutMs);
        // Keep SQLite's default `synchronous=FULL`: under WAL, NORMAL can roll back the last commits on power loss, and privacy
        // purges and publication receipts must survive it.
        db.exec(`PRAGMA foreign_keys=ON;
      PRAGMA trusted_schema=OFF;
      CREATE TABLE IF NOT EXISTS memory_schema (component TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT;`);
        // Explicit standalone store paths remain useful to tests and offline tools.
        // Only the production filename opts into sibling-file consolidation.
        if (basename(path) === MEMORY_DATABASE)
            consolidate(db, dirname(path));
        return db;
    }
    catch (error) {
        db.close();
        throw error;
    }
}
/** Runs synchronous writes atomically; never pass an async callback. */
export function immediateTransaction(db, fn) {
    db.exec("BEGIN IMMEDIATE");
    try {
        const result = fn();
        db.exec("COMMIT");
        return result;
    }
    catch (error) {
        if (db.isTransaction)
            db.exec("ROLLBACK");
        throw error;
    }
}
/** Joins an active transaction or starts an `IMMEDIATE` write transaction; never pass an async callback. */
export function inTransaction(db, fn) {
    return db.isTransaction ? fn() : immediateTransaction(db, fn);
}
/** Joins an active transaction or starts a deferred read-snapshot transaction; never pass an async callback. */
export function readTransaction(db, fn) {
    if (db.isTransaction)
        return fn();
    db.exec("BEGIN");
    try {
        const result = fn();
        db.exec("COMMIT");
        return result;
    }
    catch (error) {
        if (db.isTransaction)
            db.exec("ROLLBACK");
        throw error;
    }
}
/** Runs `fn` with a temporary per-connection busy timeout, restoring the previous one afterwards. */
export function withBusyTimeout(db, busyTimeoutMs, fn) {
    const previous = Number(db.prepare("PRAGMA busy_timeout").get()?.timeout ?? 0);
    const next = Math.max(0, Math.trunc(busyTimeoutMs));
    if (next === previous)
        return fn();
    db.exec(`PRAGMA busy_timeout=${next}`);
    try {
        return fn();
    }
    finally {
        db.exec(`PRAGMA busy_timeout=${previous}`);
    }
}
function requireIntegrity(db, schema, message) {
    const integrity = db.prepare(`PRAGMA ${schema}.integrity_check`).all();
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== "ok")
        throw new Error(message);
}
/** Copies one attached legacy store into `main` and verifies it; runs inside the consolidation transaction. */
function copyLegacyStore(db, source) {
    const schema = identifier(`legacy_${source.component}`);
    const version = Number(db.prepare(`PRAGMA ${schema}.user_version`).get()?.user_version);
    if (source.component === "people" ? version < 0 || version > 4 : version !== 0) {
        throw new Error(`Unsupported legacy ${source.component} schema version`);
    }
    requireIntegrity(db, schema, `Invalid legacy ${source.component} database`);
    const objects = db.prepare(`SELECT type,name,tbl_name,sql FROM ${schema}.sqlite_schema WHERE name NOT LIKE 'sqlite_%'`).all();
    if (source.component === "people" && version === 0 && objects.length)
        throw new Error("Unversioned legacy people schema");
    for (const object of objects) {
        if ((object.type !== "table" && object.type !== "index") || typeof object.sql !== "string" ||
            !source.tables.some(name => name === object.tbl_name) || /CREATE\s+VIRTUAL\s+TABLE/i.test(object.sql)) {
            throw new Error(`Unsupported legacy ${source.component} schema object`);
        }
    }
    const tables = objects.filter(object => object.type === "table");
    if (source.component === "people" && version > 0) {
        const required = ["companies", "people", "person_identities", "person_dossiers", "people_todos",
            ...(version >= 2 ? ["person_whisper_receipts"] : []),
            ...(version === 2 ? ["person_evidence_receipts"] : []),
            ...(version === 4 ? ["person_dossier_changes"] : [])];
        if (required.some(name => !tables.some(table => table.name === name)))
            throw new Error("Incomplete legacy people schema");
    }
    for (const table of tables)
        db.exec(String(table.sql));
    for (const table of tables) {
        const name = identifier(String(table.name));
        db.exec(`INSERT INTO main.${name} SELECT * FROM ${schema}.${name}`);
        const counts = db.prepare(`SELECT (SELECT count(*) FROM main.${name}) AS actual,
      (SELECT count(*) FROM ${schema}.${name}) AS expected`).get();
        const different = db.prepare(`SELECT * FROM ${schema}.${name} EXCEPT SELECT * FROM main.${name}`).get();
        const extra = db.prepare(`SELECT * FROM main.${name} EXCEPT SELECT * FROM ${schema}.${name}`).get();
        if (counts?.actual !== counts?.expected || different || extra)
            throw new Error(`Legacy ${source.component} copy verification failed`);
    }
    for (const index of objects.filter(object => object.type === "index"))
        db.exec(String(index.sql));
    if (source.component === "people")
        db.prepare("INSERT INTO memory_schema VALUES ('people',?)").run(version);
}
function consolidate(db, directory) {
    const completed = () => {
        const version = db.prepare("SELECT version FROM memory_schema WHERE component='storage'").get()?.version;
        if (version !== undefined && version !== 1)
            throw new Error("Unsupported durable storage version");
        return version === 1;
    };
    if (completed())
        return;
    const sources = legacyStores.filter(source => lstatSync(join(directory, source.file), { throwIfNoEntry: false }));
    const attached = [];
    try {
        for (const source of sources) {
            const path = join(directory, source.file);
            requireRegularFile(path);
            const alias = `legacy_${source.component}`;
            db.prepare(`ATTACH DATABASE ? AS ${identifier(alias)}`).run(path);
            attached.push(alias);
        }
        // Attached legacy writer locks cover the entire snapshot/copy/verification.
        // They cannot stop old binaries writing again later: upgrade with writers stopped.
        db.exec("PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE");
        try {
            if (!completed()) {
                const existing = db.prepare("SELECT name FROM main.sqlite_schema WHERE type='table' AND name!='memory_schema'").get();
                if (existing)
                    throw new Error("Unmarked durable database is not empty; refusing to overwrite it");
                for (const source of sources)
                    copyLegacyStore(db, source);
                if (db.prepare("PRAGMA main.foreign_key_check").get())
                    throw new Error("Migrated memory has broken foreign keys");
                requireIntegrity(db, "main", "Migrated memory integrity check failed");
                db.prepare("INSERT INTO memory_schema VALUES ('storage',1)").run();
            }
            db.exec("COMMIT");
        }
        catch (error) {
            db.exec("ROLLBACK");
            throw error;
        }
        finally {
            db.exec("PRAGMA foreign_keys=ON");
        }
    }
    finally {
        for (const alias of attached.reverse())
            db.exec(`DETACH DATABASE ${identifier(alias)}`);
    }
}
/**
 * Double-checked schema install: `ready()` first runs lock-free (avoiding the write lock on every open),
 * then again inside a write transaction (joining an outer one when already active) before `install()` runs.
 */
export function ensureSchemaUnderWriteLock(db, ready, install) {
    if (ready())
        return;
    inTransaction(db, () => {
        if (ready())
            return;
        install();
    });
}
/** Opens an existing memory database read-only, runs `fn`, and always closes it (returns `fallback` if absent). */
export function withReadOnlyMemoryDb(path, fallback, fn, options) {
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (!file)
        return fallback;
    if (!file.isFile()) {
        if (options?.tolerateOpenError)
            return fallback;
        throw new Error("Memory database must be a regular file, not a symlink");
    }
    let db;
    try {
        db = new DatabaseSync(path, { readOnly: true });
    }
    catch (error) {
        if (options?.tolerateOpenError)
            return fallback;
        throw error;
    }
    try {
        if (options?.queryOnly)
            db.exec("PRAGMA query_only=ON");
        if (options?.busyTimeoutMs !== undefined)
            db.exec(`PRAGMA busy_timeout=${Math.max(0, Math.trunc(options.busyTimeoutMs))}`);
        return fn(db);
    }
    finally {
        db.close();
    }
}
export function tableExists(db, name) {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));
}
export function readTableColumns(db, name) {
    return new Set(tableExists(db, name)
        ? db.prepare("SELECT name FROM pragma_table_info(?)").all(name).map(row => String(row.name))
        : []);
}
/** File existence no longer tells us which feature has initialized its tables. */
export function hasMemoryTable(path, table, legacyPath) {
    const stat = (file) => lstatSync(file, { throwIfNoEntry: false, bigint: true });
    const file = stat(path);
    const missing = () => legacyPath ? hasMemoryTable(legacyPath, table) : false;
    const probe = (db) => {
        if (tableExists(db, table))
            return true;
        // A shared file can exist before the consolidation transaction has committed.
        if (legacyPath && (!tableExists(db, "memory_schema") ||
            db.prepare("SELECT version FROM memory_schema WHERE component='storage'").get()?.version !== 1))
            return undefined;
        return false;
    };
    if (!file) {
        // Probe the old store without opening the shared store's migration/write path.
        return missing();
    }
    if (!file.isFile())
        throw new Error("Memory database must be a regular file, not a symlink");
    const hasJournal = () => stat(`${path}-wal`) || stat(`${path}-journal`);
    const unchanged = () => {
        const current = stat(path);
        return current?.ino === file.ino && current.dev === file.dev && current.ctimeNs === file.ctimeNs && !hasJournal();
    };
    if (!hasJournal()) {
        // A normal read-only open of a quiescent WAL-mode file creates -wal and -shm. Probe the main file
        // without them only while its identity and contents stayed stable and no journal appeared.
        try {
            const env_1 = { stack: [], error: void 0, hasError: false };
            try {
                const db = __addDisposableResource(env_1, new DatabaseSync(`${pathToFileURL(path).href}?immutable=1`, { readOnly: true }), false);
                const present = probe(db);
                if (unchanged())
                    return present ?? missing();
            }
            catch (e_1) {
                env_1.error = e_1;
                env_1.hasError = true;
            }
            finally {
                __disposeResources(env_1);
            }
        }
        catch (error) {
            if (unchanged())
                throw error;
        }
        if (!stat(path))
            return missing();
        requireRegularFile(path);
    }
    let db;
    try {
        db = new DatabaseSync(path, { readOnly: true });
    }
    catch (error) {
        if (!stat(path))
            return missing();
        throw error;
    }
    try {
        return probe(db) ?? missing();
    }
    finally {
        db.close();
    }
}
/** Per-owner hot-path readers. Cache scoped query slices per agent, invalidated by file identity and DB/domain revision. */
export function createMemoryReaders(busyTimeoutMs = HOT_PATH_BUSY_TIMEOUT_MS, options = {}) {
    const open = new Map();
    let stopped = false;
    const close = (agentId) => {
        const reader = open.get(agentId);
        open.delete(agentId);
        reader?.db.close();
    };
    const openReader = (agentId, path) => {
        const stat = lstatSync(path, { throwIfNoEntry: false, bigint: true });
        if (!stat?.isFile()) {
            close(agentId);
            return undefined;
        }
        const identity = `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
        let reader = open.get(agentId);
        if (!reader || reader.path !== path || reader.identity !== identity) {
            close(agentId);
            const db = new DatabaseSync(path, { readOnly: true });
            try {
                db.exec(`PRAGMA query_only=ON; PRAGMA busy_timeout=${Math.max(0, Math.trunc(busyTimeoutMs))}`);
                reader = { path, identity, db, revision: db.prepare("PRAGMA data_version"), cache: new Map() };
                open.set(agentId, reader);
            }
            catch (error) {
                db.close();
                throw error;
            }
        }
        return reader;
    };
    return {
        start() { stopped = false; },
        stop() {
            stopped = true;
            for (const agent of open.keys())
                close(agent);
        },
        read(agentId, path, key, load, use, fallback) {
            if (stopped)
                return fallback;
            try {
                const reader = openReader(agentId, path);
                if (!reader)
                    return fallback;
                const version = reader.revision.get();
                if (reader.version?.data_version !== version?.data_version) {
                    if (options.domainRevision) {
                        const nextRev = options.domainRevision(reader.db);
                        if (nextRev === undefined || reader.domainRev === undefined || nextRev !== reader.domainRev) {
                            reader.cache.clear();
                            reader.domainRev = nextRev;
                        }
                    }
                    else {
                        reader.cache.clear();
                    }
                    reader.version = version;
                }
                const limit = options.maxEntries ?? DEFAULTS.sqlite.readerCacheMaxEntries;
                let data;
                if (reader.cache.has(key)) {
                    data = reader.cache.get(key);
                    if (limit > 0 && reader.cache.size > 1) {
                        reader.cache.delete(key);
                        reader.cache.set(key, data);
                    }
                }
                else {
                    data = load(reader.db);
                    if (limit > 0 && reader.cache.size >= limit) {
                        const oldest = reader.cache.keys().next().value;
                        if (oldest !== undefined)
                            reader.cache.delete(oldest);
                    }
                    reader.cache.set(key, data);
                }
                return use(data, reader.db);
            }
            catch {
                close(agentId);
                return fallback;
            }
        },
        /** Reuse the open read-only connection without invoking or mutating the general cache loader. */
        readDirect(agentId, path, use, fallback) {
            if (stopped)
                return fallback;
            try {
                const reader = openReader(agentId, path);
                if (!reader)
                    return fallback;
                return use(reader.db);
            }
            catch {
                close(agentId);
                return fallback;
            }
        },
    };
}
