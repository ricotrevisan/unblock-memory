import { createHash, randomUUID } from "node:crypto";
import { immediateTransaction, inTransaction, openMemoryDatabase } from "./memory-database.js";
const TEMPORAL_BASES = ["path", "frontmatter", "session", "agent_verified"];
const MAINTENANCE_TASK_TYPES = ["ambiguous_event_time", "exact_duplicate", "quality_review"];
const MAINTENANCE_STATUSES = ["pending", "resolved", "deferred", "irrelevant"];
function annotation(row) {
    return {
        corpus: row.corpus,
        collection: row.collection,
        path: row.path,
        contentFingerprint: row.content_fingerprint,
        eventTime: row.event_time,
        basis: row.basis,
        evidence: row.evidence,
        qmdHash: row.qmd_hash,
        qmdSeq: row.qmd_seq,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    };
}
function task(row) {
    return {
        id: row.id,
        type: row.type,
        corpus: row.corpus,
        collection: row.collection,
        path: row.path,
        reason: row.reason,
        contentFingerprint: row.content_fingerprint,
        detail: row.detail,
        resolutionNote: row.resolution_note,
        failedAttempts: row.failed_attempts,
        status: row.status,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    };
}
export function chunkFingerprint(text) {
    return createHash("sha256").update(text).digest("hex");
}
export class CurationStore {
    #db;
    constructor(path) {
        this.#db = openMemoryDatabase(path);
        try {
            immediateTransaction(this.#db, () => {
                const version = this.#db.prepare("SELECT version FROM memory_schema WHERE component='curation'").get()?.version;
                if (version !== undefined && version !== 1)
                    throw new Error("Unsupported curation schema version");
                this.#db.exec(`
          CREATE TABLE IF NOT EXISTS temporal_annotations (
            corpus TEXT NOT NULL,
            collection TEXT NOT NULL,
            path TEXT NOT NULL,
            content_fingerprint TEXT NOT NULL DEFAULT '',
            event_time TEXT NOT NULL,
            basis TEXT NOT NULL CHECK (basis IN ('path', 'frontmatter', 'session', 'agent_verified')),
            evidence TEXT NOT NULL,
            qmd_hash TEXT,
            qmd_seq INTEGER,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (corpus, collection, path, content_fingerprint)
          );

        `);
                this.#ensureMaintenanceSchema();
                this.#db.exec(`CREATE TABLE IF NOT EXISTS quality_judgments (
          cache_key TEXT PRIMARY KEY,
          noise REAL NOT NULL CHECK (noise BETWEEN 0 AND 1),
          evidence REAL NOT NULL CHECK (evidence BETWEEN 0 AND 1)
        )`);
                this.#db.exec("INSERT OR IGNORE INTO memory_schema VALUES ('curation',1)");
            });
        }
        catch (error) {
            this.#db.close();
            throw error;
        }
    }
    #ensureMaintenanceSchema() {
        this.#db.exec(`
      CREATE TABLE IF NOT EXISTS maintenance_tasks (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL CHECK (type IN ('ambiguous_event_time', 'exact_duplicate', 'quality_review')),
        corpus TEXT NOT NULL,
        collection TEXT NOT NULL,
        path TEXT NOT NULL,
        reason TEXT NOT NULL,
        content_fingerprint TEXT NOT NULL,
        detail TEXT,
        resolution_note TEXT,
        status TEXT NOT NULL CHECK (status IN ('pending', 'resolved', 'deferred', 'irrelevant')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (type, corpus, collection, path, reason, content_fingerprint)
      );
    `);
        const schema = this.#db.prepare("SELECT sql FROM sqlite_master WHERE name = 'maintenance_tasks'")
            .get();
        if (!schema.sql.includes("'quality_review'")) {
            this.#db.exec(schema.sql.replace("maintenance_tasks", "maintenance_tasks_quality")
                .replace("'exact_duplicate'", "'exact_duplicate', 'quality_review'"));
            this.#db.exec(`INSERT INTO maintenance_tasks_quality SELECT * FROM maintenance_tasks;
        DROP TABLE maintenance_tasks;
        ALTER TABLE maintenance_tasks_quality RENAME TO maintenance_tasks;`);
        }
        const columns = new Set(this.#db.prepare("PRAGMA table_info(maintenance_tasks)").all().map(row => row.name));
        if (!columns.has("failed_attempts")) {
            this.#db.exec("ALTER TABLE maintenance_tasks ADD COLUMN failed_attempts INTEGER NOT NULL DEFAULT 0");
        }
        if (!columns.has("failure_input_revision")) {
            this.#db.exec("ALTER TABLE maintenance_tasks ADD COLUMN failure_input_revision TEXT");
        }
        this.#db.exec(`
      CREATE INDEX IF NOT EXISTS maintenance_tasks_status_created
        ON maintenance_tasks(status, created_at);
    `);
    }
    close() {
        this.#db.close();
    }
    qualityJudgment(key) {
        return this.#db.prepare("SELECT noise, evidence FROM quality_judgments WHERE cache_key = ?")
            .get(key);
    }
    cacheQualityJudgment(key, judgment) {
        this.#db.prepare("INSERT OR REPLACE INTO quality_judgments(cache_key, noise, evidence) VALUES (?, ?, ?)")
            .run(key, judgment.noise, judgment.evidence);
    }
    inTransaction(fn) {
        return inTransaction(this.#db, fn);
    }
    annotations() {
        return this.#db.prepare(`
      SELECT * FROM temporal_annotations
      ORDER BY collection, path, content_fingerprint
    `).all().map((row) => annotation(row));
    }
    addTask(candidate) {
        const now = new Date().toISOString();
        const row = this.#db.prepare(`
      INSERT INTO maintenance_tasks
        (id, type, corpus, collection, path, reason, content_fingerprint, detail, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
      ON CONFLICT(type, corpus, collection, path, reason, content_fingerprint) DO UPDATE SET
        detail = CASE
          WHEN maintenance_tasks.status = 'pending' THEN excluded.detail
          ELSE maintenance_tasks.detail
        END,
        updated_at = CASE
          WHEN maintenance_tasks.status = 'pending' THEN excluded.updated_at
          ELSE maintenance_tasks.updated_at
        END
      RETURNING *
    `).get(randomUUID(), candidate.type, candidate.corpus, candidate.collection, candidate.path, candidate.reason, candidate.contentFingerprint ?? "", candidate.detail ?? null, now, now);
        return task(row);
    }
    /** Priority-ordered page: `limit` defaults to 5 (`0` = all), `offset` skips that many tasks. */
    listTasks(params = {}) {
        const status = params.status ?? "pending";
        const requested = Math.floor(params.limit ?? 5);
        // SQLite's `LIMIT -1` is unlimited.
        const limit = Number.isFinite(requested) && requested > 0 ? requested : -1;
        const offset = Math.max(0, Math.floor(params.offset ?? 0)) || 0;
        return this.#db.prepare(`
      SELECT * FROM maintenance_tasks
      WHERE status = ?
      ORDER BY CASE WHEN type = 'quality_review' AND json_valid(detail) THEN
        CASE WHEN json_extract(detail, '$.evidence') >= 0.8 AND
          (json_extract(detail, '$.noise') >= 0.8 OR reason = 'possible_double_encoded_message') THEN 0 ELSE 1 END
        ELSE 1 END, failed_attempts ASC, created_at, id
      LIMIT ? OFFSET ?
    `).all(status, limit, offset).map((row) => task(row));
    }
    recordTaskFailure(params) {
        return immediateTransaction(this.#db, () => {
            const row = this.#db.prepare(`
        SELECT failed_attempts, failure_input_revision FROM maintenance_tasks WHERE id = ? AND status = 'pending'
      `).get(params.id);
            if (!row)
                return undefined;
            const failedAttempts = row.failure_input_revision === params.inputRevision ? Number(row.failed_attempts) + 1 : 1;
            const deferred = params.maxAttempts > 0 && failedAttempts >= params.maxAttempts;
            const note = deferred ? `auto-deferred after ${failedAttempts} deterministic model failures: ${params.note}` : null;
            this.#db.prepare(`
        UPDATE maintenance_tasks
        SET failed_attempts = ?, failure_input_revision = ?, status = ?,
            resolution_note = COALESCE(?, resolution_note), updated_at = ?
        WHERE id = ? AND status = 'pending'
      `).run(failedAttempts, params.inputRevision, deferred ? "deferred" : "pending", note, new Date().toISOString(), params.id);
            return { failedAttempts, deferred };
        });
    }
    updateTask(params) {
        return immediateTransaction(this.#db, () => {
            const row = this.#db.prepare("SELECT * FROM maintenance_tasks WHERE id = ?")
                .get(params.id);
            if (!row || (params.onlyIfPending && row.status !== "pending"))
                return undefined;
            const now = new Date().toISOString();
            if (row.type === "quality_review" && params.status === "resolved" && !params.note?.trim()) {
                throw new Error("resolving a quality review requires a note describing source/index verification");
            }
            if (row.type === "ambiguous_event_time" && params.status === "resolved" && !params.annotation) {
                throw new Error("resolving an ambiguous event-time task requires a date annotation");
            }
            if (params.annotation)
                this.#writeTaskAnnotation(row, params.status, params.annotation, now);
            const updated = this.#db.prepare(`
        UPDATE maintenance_tasks
        SET status = ?, resolution_note = ?, updated_at = ?
        WHERE id = ?
        RETURNING *
      `).get(params.status, params.note ?? null, now, params.id);
            return task(updated);
        });
    }
    /** Validates and upserts a task's date annotation, resetting its QMD locator; runs inside `updateTask`'s transaction. */
    #writeTaskAnnotation(row, status, annotation, now) {
        if (row.type !== "ambiguous_event_time") {
            throw new Error("date annotations can only resolve ambiguous event-time tasks");
        }
        if (status !== "resolved") {
            throw new Error("date annotations require resolved status");
        }
        if (!Number.isFinite(Date.parse(annotation.eventTime))) {
            throw new Error("date annotation eventTime must be an ISO 8601 timestamp");
        }
        const fingerprint = annotation.scope === "document" ? "" : row.content_fingerprint;
        if (annotation.scope === "chunk" && !fingerprint) {
            throw new Error("chunk annotation requires a content fingerprint");
        }
        this.#db.prepare(`
      INSERT INTO temporal_annotations
        (corpus, collection, path, content_fingerprint, event_time, basis, evidence,
         qmd_hash, qmd_seq, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)
      ON CONFLICT(corpus, collection, path, content_fingerprint) DO UPDATE SET
        event_time = excluded.event_time,
        basis = excluded.basis,
        evidence = excluded.evidence,
        qmd_hash = NULL,
        qmd_seq = NULL,
        updated_at = excluded.updated_at
    `).run(row.corpus, row.collection, row.path, fingerprint, annotation.eventTime, annotation.basis, annotation.evidence, now, now);
    }
    updateAnnotationLocation(params) {
        this.#db.prepare(`
      UPDATE temporal_annotations
      SET qmd_hash = ?, qmd_seq = ?
      WHERE corpus = ? AND collection = ? AND path = ? AND content_fingerprint = ?
    `).run(params.qmdHash, params.qmdSeq, params.annotation.corpus, params.annotation.collection, params.annotation.path, params.annotation.contentFingerprint);
    }
}
