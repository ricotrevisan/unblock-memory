import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chunkFingerprint } from "./curation.js";
import { DEFAULTS } from "./defaults.js";
const DEFAULT_CLUSTER_LIMIT = 20;
const DEFAULT_MEMBER_LIMIT = 20;
const MAX_ALIASES_PER_MEMBER = 5;
const MAX_TOTAL_ALIASES = 50;
export function ensureMemoryAnalysisSchema(db) {
    db.exec(`
    CREATE TABLE IF NOT EXISTS memory_analysis_runs (
      id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      completed_at TEXT,
      input_digest TEXT NOT NULL,
      model TEXT NOT NULL,
      embedding_fingerprint TEXT NOT NULL,
      dimensions INTEGER NOT NULL,
      params_json TEXT NOT NULL,
      stale_at TEXT
    );

    CREATE TABLE IF NOT EXISTS memory_analysis_clusters (
      run_id TEXT NOT NULL,
      cluster_id INTEGER NOT NULL,
      size INTEGER NOT NULL,
      mean_probability REAL NOT NULL,
      PRIMARY KEY (run_id, cluster_id),
      FOREIGN KEY (run_id) REFERENCES memory_analysis_runs(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS memory_analysis_memberships (
      run_id TEXT NOT NULL,
      hash TEXT NOT NULL,
      seq INTEGER NOT NULL,
      cluster_id INTEGER NOT NULL,
      probability REAL NOT NULL,
      outlier_score REAL NOT NULL,
      x REAL NOT NULL,
      y REAL NOT NULL,
      representative_rank INTEGER,
      PRIMARY KEY (run_id, hash, seq),
      FOREIGN KEY (run_id) REFERENCES memory_analysis_runs(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_memory_analysis_memberships_cluster
      ON memory_analysis_memberships(run_id, cluster_id, representative_rank);

    CREATE INDEX IF NOT EXISTS idx_memory_analysis_memberships_rep_order
      ON memory_analysis_memberships(
        run_id, cluster_id,
        CASE WHEN representative_rank IS NULL THEN 1 ELSE 0 END,
        representative_rank, probability DESC, outlier_score, hash, seq
      );

    CREATE TABLE IF NOT EXISTS memory_analysis_duplicate_occurrences (
      run_id TEXT NOT NULL,
      content_fingerprint TEXT NOT NULL,
      canonical_hash TEXT NOT NULL,
      canonical_seq INTEGER NOT NULL,
      duplicate_hash TEXT NOT NULL,
      duplicate_seq INTEGER NOT NULL,
      PRIMARY KEY (run_id, duplicate_hash, duplicate_seq),
      FOREIGN KEY (run_id) REFERENCES memory_analysis_runs(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_memory_analysis_dup_canonical
      ON memory_analysis_duplicate_occurrences(run_id, canonical_hash, canonical_seq);

    CREATE VIEW IF NOT EXISTS memory_analysis_available_memberships AS
    SELECT
      m.run_id, m.hash, m.seq, m.cluster_id, m.probability, m.outlier_score,
      m.x, m.y, m.representative_rank, cv.pos, cv.chunk_len, c.doc
    FROM memory_analysis_memberships m
    JOIN content_vectors cv ON cv.hash = m.hash AND cv.seq = m.seq
    JOIN content c ON c.hash = m.hash
    WHERE EXISTS (
      SELECT 1
      FROM documents d
      WHERE d.hash = m.hash AND d.active = 1
    );
  `);
    ensureTemporalTable(db);
}
export function ensureTemporalTable(db) {
    db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS memory_temporal_annotations (
      collection TEXT NOT NULL,
      path TEXT NOT NULL,
      qmd_hash TEXT,
      qmd_seq INTEGER,
      event_time TEXT NOT NULL,
      basis TEXT NOT NULL,
      document_wide INTEGER NOT NULL,
      PRIMARY KEY (collection, path, qmd_hash, qmd_seq, document_wide)
    );
  `);
}
export function markMemoryAnalysisStale(db) {
    db.prepare(`
    UPDATE memory_analysis_runs
    SET stale_at = COALESCE(stale_at, CURRENT_TIMESTAMP)
    WHERE id = (
      SELECT id
      FROM memory_analysis_runs
      WHERE completed_at IS NOT NULL
      ORDER BY completed_at DESC, created_at DESC, id DESC
      LIMIT 1
    )
  `).run();
}
export function clusterReference(runId, clusterId) {
    return createHash("sha256").update(`${runId}\0${clusterId}`).digest("hex").slice(0, 10);
}
export function runAnalysisWorker(params) {
    return new Promise((resolve, reject) => {
        params.signal?.throwIfAborted();
        const args = ["--db", params.dbPath, "--collections-json", JSON.stringify(params.collections)];
        if (params.options && Object.keys(params.options).length > 0) {
            args.push("--config-json", JSON.stringify(params.options));
        }
        const child = spawn(params.executable, args, {
            shell: false,
            stdio: ["ignore", "ignore", "pipe"],
        });
        const stderr = [];
        let stderrBytes = 0;
        const maxErrorBytes = 16_384;
        child.stderr.on("data", (chunk) => {
            if (stderrBytes >= maxErrorBytes)
                return;
            const remaining = maxErrorBytes - stderrBytes;
            stderr.push(chunk.subarray(0, remaining));
            stderrBytes += Math.min(chunk.length, remaining);
        });
        let settled = false;
        let aborted = false;
        let abortReason;
        let forceKill;
        const cleanup = () => {
            params.signal?.removeEventListener("abort", onAbort);
            if (forceKill)
                clearTimeout(forceKill);
        };
        const finish = (error, shouldReject = error !== undefined) => {
            if (settled)
                return;
            settled = true;
            cleanup();
            shouldReject ? reject(error) : resolve();
        };
        const onAbort = () => {
            if (aborted)
                return;
            aborted = true;
            abortReason = params.signal?.reason;
            child.kill("SIGTERM");
            forceKill = setTimeout(() => {
                if (!settled)
                    child.kill("SIGKILL");
            }, 250);
            forceKill.unref();
        };
        params.signal?.addEventListener("abort", onAbort, { once: true });
        if (params.signal?.aborted)
            onAbort();
        child.on("error", (error) => finish(aborted ? abortReason : error, true));
        child.on("close", (code, signal) => {
            if (aborted) {
                finish(abortReason, true);
                return;
            }
            if (code === 0) {
                finish();
                return;
            }
            const detail = Buffer.concat(stderr).toString("utf8").trim();
            finish(new Error(`Memory analysis worker ${signal ? `was terminated by ${signal}` : `exited with code ${code ?? "unknown"}`}${detail ? `: ${detail}` : ""}`));
        });
    });
}
function latestRun(db) {
    return db.prepare(`
    SELECT id, created_at, completed_at, input_digest, model, embedding_fingerprint, dimensions, stale_at, params_json
    FROM memory_analysis_runs
    WHERE completed_at IS NOT NULL
    ORDER BY completed_at DESC, created_at DESC, id DESC
    LIMIT 1
  `).get();
}
export function latestAnalysisRunId(db) {
    return latestRun(db)?.id;
}
export function latestAnalysisCollections(db) {
    const row = latestRun(db);
    if (!row)
        return undefined;
    try {
        const collections = JSON.parse(row.params_json).collections;
        return Array.isArray(collections) && collections.every((value) => typeof value === "string")
            ? collections
            : undefined;
    }
    catch {
        return undefined;
    }
}
function analysisSummary(db, run) {
    const { clusters, expectedNonNoise } = db.prepare(`
    SELECT COUNT(*) AS clusters, COALESCE(SUM(size), 0) AS expectedNonNoise
    FROM memory_analysis_clusters WHERE run_id = ?
  `).get(run.id);
    const { members, nonNoise, noise, unassigned } = db.prepare(`
    SELECT COUNT(*) AS members,
      COALESCE(SUM(m.cluster_id <> -1), 0) AS nonNoise,
      COALESCE(SUM(m.cluster_id = -1), 0) AS noise,
      COALESCE(SUM(m.cluster_id <> -1 AND c.cluster_id IS NULL), 0) AS unassigned
    FROM memory_analysis_memberships m
    LEFT JOIN memory_analysis_clusters c
      ON c.run_id = m.run_id AND c.cluster_id = m.cluster_id
    WHERE m.run_id = ?
  `).get(run.id);
    if (nonNoise !== expectedNonNoise || members !== nonNoise + noise || unassigned > 0)
        return undefined;
    return {
        status: "ok",
        runId: run.id,
        createdAt: run.created_at,
        completedAt: run.completed_at,
        inputDigest: run.input_digest,
        model: run.model,
        embeddingFingerprint: run.embedding_fingerprint,
        dimensions: run.dimensions,
        clusters,
        members,
        noise,
        stale: run.stale_at !== null,
        staleSince: run.stale_at,
    };
}
export function readAnalysisSummary(db) {
    const run = latestRun(db);
    return run ? analysisSummary(db, run) : undefined;
}
function latestValidRun(db) {
    const run = latestRun(db);
    return run && analysisSummary(db, run) ? run : undefined;
}
function prepareSourcePaths(db) {
    return db.prepare(`
    SELECT collection, path
    FROM documents
    WHERE hash = ? AND active = 1
    ORDER BY collection, path
    LIMIT ?
  `);
}
function sourcePaths(statement, hash, limit) {
    // SQLite's `LIMIT -1` is unlimited.
    return statement.all(hash, Number.isFinite(limit) ? limit : -1).map((row) => `qmd://${row.collection}/${row.path}`);
}
function prepareSourceCollections(db) {
    return db.prepare(`
    SELECT DISTINCT collection
    FROM documents
    WHERE hash = ? AND active = 1
    ORDER BY collection
  `);
}
function byteSlice(text, maxBytes) {
    const bytes = Buffer.from(text);
    if (bytes.length <= maxBytes)
        return text;
    if (maxBytes <= 3)
        return "";
    return bytes.subarray(0, maxBytes - 3).toString("utf8").replace(/\uFFFD$/u, "") + "…";
}
function representativeOrder(clusterId) {
    return clusterId === -1
        ? "m.outlier_score DESC, m.hash, m.seq"
        : `CASE WHEN m.representative_rank IS NULL THEN 1 ELSE 0 END,
       m.representative_rank,
       m.probability DESC,
       m.outlier_score,
       m.hash,
       m.seq`;
}
/** Alias budgets: `0` = unlimited. Display aliases only; authorization reads `sourceCollections` / `allSourcePaths`. */
function aliasCaps(options) {
    const perMember = options.maxAliasesPerMember ?? MAX_ALIASES_PER_MEMBER;
    const total = options.maxTotalAliases ?? MAX_TOTAL_ALIASES;
    return { perMember: perMember > 0 ? Math.floor(perMember) : Infinity, total: total > 0 ? Math.floor(total) : Infinity };
}
/**
 * Member chronology over `scope` (a CTE named `scope` with membership columns). Shared by the key pass (date sorts
 * order by resolved event time) and the hydration pass, so both resolve identical times.
 */
function memberChronologySql(scope, withDocument) {
    return `
    WITH scope AS (${scope}), chronology AS (
      SELECT
        m.hash,
        m.seq,
        d.collection,
        d.path,
        d.modified_at AS source_modified_at,
        d.collection = ? AS is_session,
        d.path GLOB '*[12][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9].md' AS is_dated_path,
        annotation.event_time AS annotation_time,
        annotation.basis AS annotation_basis
      FROM scope m
      JOIN documents d ON d.hash = m.hash AND d.active = 1
      LEFT JOIN memory_temporal_annotations annotation
        ON annotation.collection = d.collection
       AND annotation.path = d.path
       AND (annotation.document_wide = 1 OR
            (annotation.qmd_hash = m.hash AND annotation.qmd_seq = m.seq))
    ), candidate_times AS (
      SELECT
        hash,
        seq,
        collection,
        path,
        source_modified_at,
        CASE
          WHEN is_session THEN source_modified_at
          WHEN is_dated_path THEN substr(path, length(path) - 12, 10) || 'T00:00:00.000Z'
          ELSE annotation_time
        END AS event_time,
        CASE
          WHEN is_session THEN 'session'
          WHEN is_dated_path THEN 'path'
          ELSE annotation_basis
        END AS event_time_basis,
        CASE
          WHEN is_session THEN 1
          WHEN is_dated_path THEN 2
          WHEN annotation_time IS NOT NULL THEN 3
          ELSE 4
        END AS priority
      FROM chronology
    ), ranked_times AS (
      SELECT *, ROW_NUMBER() OVER (
        PARTITION BY hash, seq
        ORDER BY priority, julianday(COALESCE(event_time, source_modified_at)) DESC, collection, path
      ) AS rank
      FROM candidate_times
    ), member_rows AS (
      SELECT
        m.hash, m.seq, m.probability, m.outlier_score, m.x, m.y,
        m.representative_rank${withDocument ? ", m.pos, m.chunk_len, m.doc" : ""},
        (
          SELECT d.modified_at
          FROM documents d
          WHERE d.hash = m.hash AND d.active = 1
          ORDER BY julianday(d.modified_at) DESC, d.collection, d.path
          LIMIT 1
        ) AS source_modified_at,
        temporal.event_time,
        temporal.event_time_basis,
        temporal.collection AS event_collection,
        temporal.path AS event_path
      FROM scope m
      JOIN ranked_times temporal
        ON temporal.hash = m.hash AND temporal.seq = m.seq AND temporal.rank = 1
    )`;
}
/**
 * Key-first hydration scope: the page's `limit` keys drive the join (`CROSS JOIN` pins `json_each` as the outer loop)
 * and each probes the `(run_id, hash, seq)` primary key, so a 50-row page of a 16k-member cluster never scans the
 * cluster. Same columns and liveness filter as `memory_analysis_available_memberships`.
 */
const HYDRATION_KEYS = `SELECT m.run_id, m.hash, m.seq, m.cluster_id, m.probability, m.outlier_score, m.x, m.y,
  m.representative_rank, cv.pos, cv.chunk_len, c.doc
  FROM json_each(?) AS k
  CROSS JOIN memory_analysis_memberships m
    ON m.run_id = ? AND m.hash = json_extract(k.value, '$[0]') AND m.seq = json_extract(k.value, '$[1]')
  CROSS JOIN content_vectors cv ON cv.hash = m.hash AND cv.seq = m.seq
  CROSS JOIN content c ON c.hash = m.hash
  WHERE m.cluster_id = ? AND EXISTS (SELECT 1 FROM documents d WHERE d.hash = m.hash AND d.active = 1)`;
/** Binds `(keysJson, runId, clusterId, sessionCollection)`. Exported for query-plan regression tests. */
export const MEMBER_HYDRATION_SQL = `${memberChronologySql(HYDRATION_KEYS, true)}
    SELECT * FROM member_rows m`;
const MEMBERSHIP_KEYS = `SELECT m.run_id, m.hash, m.seq, m.cluster_id, m.probability, m.outlier_score, m.x, m.y,
  m.representative_rank FROM memory_analysis_available_memberships m WHERE m.run_id = ? AND m.cluster_id = ?`;
/**
 * Run one page read (count, key selection, hydration, aliases) on a single SQLite read snapshot, so a concurrent
 * recluster/sync commit can never mix orderings or counts across its queries. Joins an outer transaction as-is.
 */
export function readSnapshot(db, read) {
    const handle = db;
    if (handle.inTransaction ?? handle.isTransaction)
        return read();
    db.exec("BEGIN DEFERRED");
    let committed = false;
    try {
        const result = read();
        db.exec("COMMIT");
        committed = true;
        return result;
    }
    finally {
        if (!committed) {
            try {
                db.exec("ROLLBACK");
            }
            catch { /* the original error wins */ }
        }
    }
}
/**
 * One member page. Page keys are chosen first, then only those `limit` rows are hydrated (document text, temporal
 * annotations, aliases): a 50-row page of a 16k-member cluster never sorts or reads 16k documents. Membership sorts
 * (`representative`, `score_*`) page straight off the membership columns; date sorts must resolve every member's
 * event time to order them, but still read no document text before paging.
 */
function members(db, runId, clusterId, limit, offset, sort, options) {
    const score = clusterId === -1 ? "m.outlier_score" : "m.probability";
    const dateOrder = (direction) => `julianday(COALESCE(m.event_time, m.source_modified_at)) ${direction}, m.hash, m.seq`;
    const order = {
        representative: representativeOrder(clusterId),
        score_desc: `${score} DESC, m.hash, m.seq`,
        score_asc: `${score} ASC, m.hash, m.seq`,
        date_desc: dateOrder("DESC"),
        date_asc: dateOrder("ASC"),
    }[sort];
    const sessionCollection = options.sessionCollection ?? "";
    const keys = sort === "date_asc" || sort === "date_desc"
        ? db.prepare(`${memberChronologySql(MEMBERSHIP_KEYS, false)}
        SELECT m.hash, m.seq FROM member_rows m ORDER BY ${order} LIMIT ? OFFSET ?`)
            .all(runId, clusterId, sessionCollection, limit, offset)
        : db.prepare(`SELECT m.hash, m.seq FROM memory_analysis_available_memberships m
        WHERE m.run_id = ? AND m.cluster_id = ? ORDER BY ${order} LIMIT ? OFFSET ?`)
            .all(runId, clusterId, limit, offset);
    if (!keys.length)
        return [];
    const position = new Map(keys.map((key, index) => [`${key.seq}:${key.hash}`, index]));
    const hydrated = db.prepare(MEMBER_HYDRATION_SQL)
        .all(JSON.stringify(keys.map(key => [key.hash, key.seq])), runId, clusterId, sessionCollection);
    const rows = hydrated.toSorted((left, right) => position.get(`${left.seq}:${left.hash}`) - position.get(`${right.seq}:${right.hash}`));
    let collections;
    let paths;
    let remaining = DEFAULTS.analysis.totalExcerptMaxBytes;
    const caps = aliasCaps(options);
    let remainingAliases = caps.total;
    return rows.map((row, index) => {
        const remainingRows = rows.length - index;
        const excerptBudget = Math.min(DEFAULTS.analysis.memberExcerptMaxBytes, Math.floor(remaining / remainingRows));
        const fullText = row.doc.slice(row.pos, row.pos + row.chunk_len);
        const text = byteSlice(fullText, excerptBudget);
        remaining -= Buffer.byteLength(text);
        const aliasBudget = Math.min(caps.perMember, Math.floor(remainingAliases / remainingRows));
        const aliases = aliasBudget > 0 ? sourcePaths(paths ??= prepareSourcePaths(db), row.hash, aliasBudget) : [];
        remainingAliases -= aliases.length;
        return {
            hash: row.hash,
            seq: row.seq,
            probability: row.probability,
            outlierScore: row.outlier_score,
            x: row.x,
            y: row.y,
            representativeRank: row.representative_rank,
            sourceModifiedAt: row.source_modified_at,
            eventTime: row.event_time,
            eventTimeBasis: row.event_time_basis,
            eventTimeSource: `qmd://${row.event_collection}/${row.event_path}`,
            contentFingerprint: chunkFingerprint(fullText),
            text,
            sourcePaths: aliases,
            ...(options.includeAllSourcePaths ? { allSourcePaths: sourcePaths(paths ??= prepareSourcePaths(db), row.hash, Infinity) } : {}),
            ...(sort.startsWith("date_") && row.event_time === null ? chunkLines(row.doc, row.pos, row.chunk_len) : {}),
            chunkPos: row.pos,
            chunkLen: row.chunk_len,
            sourceCollections: (collections ??= prepareSourceCollections(db))
                .all(row.hash).map(source => source.collection),
        };
    });
}
function availableSize(db, runId, clusterId) {
    return db.prepare(`
    SELECT COUNT(*) AS count
    FROM memory_analysis_available_memberships
    WHERE run_id = ? AND cluster_id = ?
  `).get(runId, clusterId)?.count ?? 0;
}
function readMetadata(run) {
    if (!run) {
        return {
            stale: true,
            staleSince: null,
            analyzedAt: null,
            hint: "No memory analysis exists. Call memory_recluster, then memory_list_clusters.",
        };
    }
    if (run.stale_at) {
        return {
            stale: true,
            staleSince: run.stale_at,
            analyzedAt: run.completed_at,
            hint: "Memory changed after this analysis. Call memory_recluster to refresh it.",
        };
    }
    return { stale: false, staleSince: null, analyzedAt: run.completed_at };
}
function normalizePage(requestedLimit, requestedOffset) {
    return {
        limit: requestedLimit === 0 ? -1 : Math.max(1, Math.floor(requestedLimit)),
        offset: Math.max(0, Math.floor(requestedOffset)),
    };
}
function buildPage(offset, returned, total) {
    const nextOffset = offset + returned;
    const hasMore = nextOffset < total;
    return { offset, returned, total, hasMore, ...(hasMore ? { nextOffset } : {}) };
}
function prepareClusterPreviewStatement(db, clusterId) {
    return db.prepare(`
    WITH best AS (
      SELECT m.hash, m.seq, m.probability
      FROM memory_analysis_memberships m
      WHERE m.run_id = ? AND m.cluster_id = ?
        AND EXISTS (SELECT 1 FROM documents d WHERE d.hash = m.hash AND d.active = 1)
        AND EXISTS (SELECT 1 FROM content_vectors cv WHERE cv.hash = m.hash AND cv.seq = m.seq)
        AND EXISTS (SELECT 1 FROM content c WHERE c.hash = m.hash)
      ORDER BY ${representativeOrder(clusterId)}
      LIMIT 1
    )
    SELECT b.hash, b.seq, b.probability, cv.pos, cv.chunk_len, c.doc
    FROM best b
    JOIN content_vectors cv ON cv.hash = b.hash AND cv.seq = b.seq
    JOIN content c ON c.hash = b.hash
  `);
}
function clusterPreview(db, prepared, runId, clusterId, maxBytes, aliasLimit, perMember) {
    const statement = clusterId === -1
        ? (prepared.noisePreview ??= prepareClusterPreviewStatement(db, -1))
        : (prepared.preview ??= prepareClusterPreviewStatement(db, 0));
    const row = statement.get(runId, clusterId);
    if (!row)
        return undefined;
    return {
        hash: row.hash,
        seq: row.seq,
        probability: row.probability,
        text: byteSlice(row.doc.slice(row.pos, row.pos + row.chunk_len), maxBytes),
        sourcePaths: aliasLimit <= 0 ? [] : sourcePaths(prepared.paths ??= prepareSourcePaths(db), row.hash, Math.min(perMember, aliasLimit)),
    };
}
function toSummary(db, run, row, previewBytes = 0, aliasLimit = MAX_TOTAL_ALIASES, perMember = MAX_ALIASES_PER_MEMBER, prepared = {}) {
    const preview = previewBytes > 0
        ? clusterPreview(db, prepared, run.id, row.cluster_id, previewBytes, aliasLimit, perMember)
        : undefined;
    return {
        clusterId: clusterReference(run.id, row.cluster_id),
        size: row.size,
        availableSize: row.available_size,
        meanProbability: row.mean_probability,
        ...(preview ? { preview } : {}),
    };
}
function noiseRow(db, runId) {
    return db.prepare(`
    SELECT
      -1 AS cluster_id,
      COUNT(*) AS size,
      (
        SELECT COUNT(*)
        FROM memory_analysis_available_memberships available
        WHERE available.run_id = ? AND available.cluster_id = -1
      ) AS available_size,
      COALESCE(AVG(m.probability), 0) AS mean_probability
    FROM memory_analysis_memberships m
    WHERE m.run_id = ? AND m.cluster_id = -1
    HAVING COUNT(*) > 0
  `).get(runId, runId);
}
export function readClusters(db, requestedLimit = DEFAULT_CLUSTER_LIMIT, requestedOffset = 0, display = {}) {
    return readSnapshot(db, () => readClustersSnapshot(db, requestedLimit, requestedOffset, display));
}
function readClustersSnapshot(db, requestedLimit, requestedOffset, display) {
    const run = latestValidRun(db);
    if (!run) {
        return { status: "not_analyzed", ...readMetadata(), clusters: [], noise: null };
    }
    const { limit, offset } = normalizePage(requestedLimit, requestedOffset);
    const rows = db.prepare(`
    WITH page AS MATERIALIZED (
      SELECT run_id, cluster_id, size, mean_probability
      FROM memory_analysis_clusters
      WHERE run_id = ?
      ORDER BY size DESC, cluster_id
      LIMIT ? OFFSET ?
    )
    SELECT
      p.cluster_id,
      p.size,
      (
        SELECT COUNT(*)
        FROM memory_analysis_available_memberships available
        WHERE available.run_id = p.run_id AND available.cluster_id = p.cluster_id
      ) AS available_size,
      p.mean_probability
    FROM page p
    ORDER BY p.size DESC, p.cluster_id
  `).all(run.id, limit, offset);
    const total = db.prepare("SELECT COUNT(*) AS total FROM memory_analysis_clusters WHERE run_id = ?").get(run.id)?.total ?? 0;
    let remainingBytes = DEFAULTS.analysis.totalExcerptMaxBytes;
    const caps = aliasCaps(display);
    let remainingAliases = caps.total;
    const previewPrepared = {};
    const clusters = rows.map((row) => {
        const previewBytes = Math.min(DEFAULTS.analysis.clusterPreviewMaxBytes, remainingBytes);
        const summary = toSummary(db, run, row, previewBytes, remainingAliases, caps.perMember, previewPrepared);
        remainingBytes -= Buffer.byteLength(summary.preview?.text ?? "");
        remainingAliases -= summary.preview?.sourcePaths.length ?? 0;
        return summary;
    });
    const noise = noiseRow(db, run.id);
    return {
        status: "ok",
        runId: run.id,
        ...readMetadata(run),
        clusters,
        noise: noise ? toSummary(db, run, noise) : null,
        page: buildPage(offset, rows.length, total),
    };
}
function resolveClusterId(db, runId, reference) {
    const clusterIds = db.prepare(`
    SELECT cluster_id
    FROM memory_analysis_clusters
    WHERE run_id = ?
    UNION ALL
    SELECT -1
    WHERE EXISTS (
      SELECT 1 FROM memory_analysis_memberships WHERE run_id = ? AND cluster_id = -1
    )
  `).all(runId, runId);
    return clusterIds.find((row) => clusterReference(runId, row.cluster_id) === reference)?.cluster_id;
}
export function readCluster(db, clusterReferenceId, requestedLimit = DEFAULT_MEMBER_LIMIT, requestedOffset = 0, sort = "representative", temporal = {}) {
    return readSnapshot(db, () => readClusterSnapshot(db, clusterReferenceId, requestedLimit, requestedOffset, sort, temporal));
}
function readClusterSnapshot(db, clusterReferenceId, requestedLimit, requestedOffset, sort, temporal) {
    const run = latestValidRun(db);
    if (!run) {
        return { status: "not_analyzed", ...readMetadata() };
    }
    const metadata = readMetadata(run);
    const clusterId = resolveClusterId(db, run.id, clusterReferenceId);
    if (clusterId === undefined) {
        return {
            status: "not_found",
            runId: run.id,
            ...metadata,
            hint: "Cluster IDs change after reclustering. Call memory_list_clusters and use a current clusterId.",
        };
    }
    const row = clusterId === -1
        ? noiseRow(db, run.id)
        : db.prepare(`
        SELECT cluster_id, size, mean_probability, 0 AS available_size
        FROM memory_analysis_clusters
        WHERE run_id = ? AND cluster_id = ?
      `).get(run.id, clusterId);
    if (!row) {
        return { status: "not_found", runId: run.id, ...metadata };
    }
    const { limit, offset } = normalizePage(requestedLimit, requestedOffset);
    const total = clusterId === -1 ? row.available_size : availableSize(db, run.id, clusterId);
    const pageMembers = members(db, run.id, clusterId, limit, offset, sort, temporal);
    return {
        status: "ok",
        runId: run.id,
        ...metadata,
        cluster: {
            clusterId: clusterReferenceId,
            size: row.size,
            availableSize: total,
            meanProbability: row.mean_probability,
        },
        members: pageMembers,
        page: buildPage(offset, pageMembers.length, total),
    };
}
export function sessionPathAllowed(sessions, path) {
    const chatType = sessions.pathOverrides.get(path) ?? path.split("/")[1];
    return sessions.chatTypes.includes(chatType ?? "");
}
export function sessionUriAllowed(sessions, uri) {
    const match = /^qmd:\/\/([^/]+)\/(.+)$/u.exec(uri.trim());
    return !match || match[1] !== sessions.collection || sessionPathAllowed(sessions, match[2]);
}
/** Drops cluster members held only by out-of-policy session transcripts, and their out-of-policy aliases. */
function clusterInPolicy(db, detail, sessions) {
    if (!sessions || !detail.members)
        return detail;
    const holders = db.prepare("SELECT collection, path FROM documents WHERE hash = ? AND active = 1");
    const members = detail.members.flatMap(member => {
        const readable = holders.all(member.hash)
            .some(row => row.collection !== sessions.collection || sessionPathAllowed(sessions, row.path));
        if (!readable)
            return [];
        const sourcePaths = member.sourcePaths.filter(path => sessionUriAllowed(sessions, path));
        const eventTimeSource = sessionUriAllowed(sessions, member.eventTimeSource) ? member.eventTimeSource : sourcePaths[0] ?? "";
        return [{ ...member, sourcePaths, eventTimeSource }];
    });
    return { ...detail, members, ...(detail.page ? { page: { ...detail.page, returned: members.length } } : {}) };
}
function loadTemporalAnnotations(db, annotations) {
    db.exec("DELETE FROM memory_temporal_annotations");
    const findChunks = db.prepare(`
    SELECT d.hash, vectors.seq, vectors.pos, vectors.chunk_len, content.doc
    FROM documents d
    JOIN content ON content.hash = d.hash
    JOIN content_vectors vectors ON vectors.hash = d.hash
    WHERE d.collection = ? AND d.path = ? AND d.active = 1
    ORDER BY vectors.seq
  `);
    const insert = db.prepare(`
    INSERT OR REPLACE INTO memory_temporal_annotations
      (collection, path, qmd_hash, qmd_seq, event_time, basis, document_wide)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
    const locations = [];
    const fingerprints = new Map();
    for (const annotation of annotations) {
        if (!annotation.contentFingerprint) {
            insert.run(annotation.collection, annotation.path, null, null, annotation.eventTime, annotation.basis, 1);
            continue;
        }
        const key = JSON.stringify([annotation.collection, annotation.path]);
        let chunks = fingerprints.get(key);
        if (!chunks) {
            chunks = new Map();
            const rows = findChunks.all(annotation.collection, annotation.path);
            for (const row of rows) {
                const fingerprint = chunkFingerprint(row.doc.slice(row.pos, row.pos + row.chunk_len));
                if (!chunks.has(fingerprint))
                    chunks.set(fingerprint, row);
            }
            fingerprints.set(key, chunks);
        }
        const matched = chunks.get(annotation.contentFingerprint);
        if (annotation.qmdHash !== (matched?.hash ?? null) || annotation.qmdSeq !== (matched?.seq ?? null)) {
            locations.push({ annotation, qmdHash: matched?.hash ?? null, qmdSeq: matched?.seq ?? null });
        }
        if (matched) {
            insert.run(annotation.collection, annotation.path, matched.hash, matched.seq, annotation.eventTime, annotation.basis, 0);
        }
    }
    return locations;
}
function chunkLines(doc, pos, length) {
    const startLine = doc.slice(0, pos).split("\n").length;
    return { startLine, endLine: startLine + doc.slice(pos, pos + length).split("\n").length - 1 };
}
function duplicateGroups(db, runId, members, sessionCollections, maxDuplicateGroups) {
    if (members.length === 0)
        return [];
    const pageJson = JSON.stringify(members.map((member) => [member.hash, member.seq]));
    const excludeSessions = sessionCollections.length > 0
        ? `duplicate_document.collection NOT IN (${sessionCollections.map(() => "?").join(", ")})`
        : "1 = 1";
    const groups = db.prepare(`
    WITH page(hash, seq) AS MATERIALIZED (
      SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]')
      FROM json_each(?)
    ),
    matched_ids AS (
      SELECT d.rowid AS rid
      FROM page p
      CROSS JOIN memory_analysis_duplicate_occurrences d
      WHERE d.run_id = ? AND d.canonical_hash = p.hash AND d.canonical_seq = p.seq
      UNION
      SELECT d.rowid AS rid
      FROM page p
      CROSS JOIN memory_analysis_duplicate_occurrences d
      WHERE d.run_id = ? AND d.duplicate_hash = p.hash AND d.duplicate_seq = p.seq
    )
    SELECT
      duplicate_document.collection,
      duplicate_document.path,
      duplicates.content_fingerprint,
      duplicates.duplicate_hash AS hash, MIN(duplicates.duplicate_seq) AS seq,
      COUNT(*) AS occurrence_count
    FROM matched_ids m
    JOIN memory_analysis_duplicate_occurrences duplicates
      ON duplicates.rowid = m.rid
    JOIN documents duplicate_document
      ON duplicate_document.hash = duplicates.duplicate_hash
     AND duplicate_document.active = 1
    WHERE EXISTS (
      SELECT 1 FROM documents canonical_document
      WHERE canonical_document.hash = duplicates.canonical_hash
        AND canonical_document.active = 1
    )
      AND ${excludeSessions}
    GROUP BY duplicate_document.collection, duplicate_document.path,
             duplicates.content_fingerprint
    ORDER BY duplicate_document.collection, duplicate_document.path,
             duplicates.content_fingerprint
    ${maxDuplicateGroups > 0 ? `LIMIT ${Math.floor(maxDuplicateGroups)}` : ""}
  `).all(pageJson, runId, runId, ...sessionCollections);
    // Hydrate only the first repeated chunk of each admitted group, using QMD's UTF-16 offsets.
    const chunk = db.prepare(`SELECT c.doc, v.pos, v.chunk_len FROM content_vectors v
    JOIN content c ON c.hash=v.hash WHERE v.hash=? AND v.seq=?`);
    return groups.map(({ hash, seq, ...group }) => {
        const row = chunk.get(hash, seq);
        return { ...group, ...(row ? chunkLines(row.doc, row.pos, row.chunk_len) : {}) };
    });
}
/** Resolve annotations, uncapped policy holders, page and duplicate groups against one QMD snapshot. */
export function inspectCluster(db, request, annotations) {
    return readSnapshot(db, () => {
        const locations = loadTemporalAnnotations(db, annotations);
        const detail = clusterInPolicy(db, readCluster(db, request.clusterId, request.topK, request.offset, request.sort, { sessionCollection: request.sessions?.collection }), request.sessions);
        const duplicates = detail.runId && detail.members ? duplicateGroups(db, detail.runId, detail.members, request.sessionCollections, request.maxDuplicateGroups) : [];
        return { detail, duplicates, locations };
    });
}
