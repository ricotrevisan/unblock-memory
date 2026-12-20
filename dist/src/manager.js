import { DEFAULTS } from "./defaults.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { basename, dirname, relative, resolve, sep } from "node:path";
import { EXTRACTED_COLLECTION, EXTRACTED_PREFIX, clearExtractedPublication, extractedKeys, extractedRecords, extractedPath, extractedHit, extractedUri, loadQmdEmbedding, prepareExtractedPublication } from "./extraction-index.js";
import { extractedRevisionGenerationKey, readExtractedRevision } from "./extraction-store.js";
import { FLEET_COMMONS_COLLECTION, FLEET_COMMONS_PREFIX, FleetCommonsReader, feedOrigin, fleetCommonsDocument, fleetCommonsHit, fleetCommonsPath, fleetCommonsUri, syncFleetCommons, } from "./fleet-commons.js";
import chokidar from "chokidar";
import picomatch from "picomatch";
import { isScalar, parseDocument } from "yaml";
import { ensureMemoryAnalysisSchema, latestAnalysisCollections, latestAnalysisRunId, markMemoryAnalysisStale, readAnalysisSummary, readSnapshot, inspectCluster, sessionPathAllowed, sessionUriAllowed, readClusters, runAnalysisWorker, } from "./analysis.js";
import { CurationStore, } from "./curation.js";
import { projectionHash, sessionMetadataByPath, syncSessionProjections, PROJECTOR_VERSION, } from "./session-sync.js";
import { SessionSyncState } from "./session-sync-state.js";
import { openMemoryDatabase } from "./memory-database.js";
import { parseSessionMessageSpans, sessionContextSpans, sessionSnippetMessages } from "./session-projector.js";
import { parseSafeVirtualPath, resolveConfiguredSkillPath, sourceMatchesPath, workspaceVirtualPaths } from "./sources.js";
import { auditQualityPage } from "./quality-audit.js";
import { qualityTaskPresence } from "./quality-triage.js";
import { reviewIndexedClaim } from "./evidence-review.js";
import { reviewClusterIngestion } from "./cluster-review.js";
import { abortable } from "./abortable.js";
import { RetrievalTelemetry } from "./retrieval-telemetry.js";
import { discoverLaneCandidates, scanQueryVector, startQueryEmbedding, validateLaneQuery } from "./memory-candidates.js";
import { closeVectorReadWorker } from "./vector-read-worker.js";
import { expandSessionSearchHit, indexPassageLines, renderMemoryPassage } from "./memory-passage.js";
import { indexMeetingPassages } from "./loggie-projection.js";
import { startTiming, timeStage, vectorTrace, vectorParts, unaccounted } from "./retrieval-timing.js";
import { parseDailyFilenameDateMs } from "./recall-ledger.js";
import { memoryPassageId, SESSION_HIT_HASH } from "./memory-search.js";
import { readFtsFingerprint } from "./qmd-purge-worker.js";
import { createWorkerTracker, openWorkerReader, resolveWorkerSpec } from "./worker-threads.js";
import { certifyOpenedStore, ensureMaintenanceTable, flushDeferredMaintenance, mutateOwingPurge, owedPurgeMode, projectionFootprint, projectionPurgeMode, purgeWithDebt, recordPurgeDebt, updateOwingPurge } from "./qmd-purge-debt.js";
import { prepareOodaCollections } from "./qmd-legacy-import.js";
import { readOodaSessionEvents } from "./events-reader.js";
export { expandSessionSearchHit } from "./memory-passage.js";
const WATCH_DEBOUNCE_MS = DEFAULTS.sqlite.watchDebounceMs;
const WATCH_RETRY_MS = DEFAULTS.sqlite.watchRetryMs;
/** Default `watchRetries`: retries of a failed watch-triggered sync (`manager.watchRetries`, bundled `1`; `0` = none). */
const DEFAULT_WATCH_RETRIES = DEFAULTS.manager.watchRetries;
/** Default exact-duplicate review groups per cluster page (`manager.maxDuplicateGroups`, bundled `10`; `0` = unlimited). */
const DEFAULT_MAX_DUPLICATE_GROUPS = DEFAULTS.manager.maxDuplicateGroups;
const DEFAULT_QMD_MAINTENANCE = Object.freeze({ ...DEFAULTS.qmdMaintenance });
const MANAGER_CLOSED_ERROR = "QmdMemoryManager is closed";
const SKILL_EMBED_RETRY_MS = 60_000;
/** Short, bounded retries for a `#sync` purge whose WAL checkpoint a concurrent reader briefly held. */
const WAL_BUSY_PURGE_RETRY_MS = [50, 100];
const walCheckpointBusy = (error) => error instanceof Error && error.message.includes("(wal_checkpoint_busy)");
async function embedNative(store, options) {
    const { generateEmbeddings } = await loadQmdEmbedding();
    return generateEmbeddings(store.internal, options);
}
/** Stable catalog fingerprint: sorted canonical paths with their descriptions (first entry per path wins). */
export function skillCatalogRevision(entries) {
    const byPath = new Map();
    for (const [path, entry] of entries)
        if (!byPath.has(path))
            byPath.set(path, entry.description);
    const hash = createHash("sha256");
    for (const path of [...byPath.keys()].sort())
        hash.update(JSON.stringify([path, byPath.get(path)]));
    return hash.digest("hex").slice(0, 16);
}
/** Dependency/VCS/tool trees never hold watched Markdown worth a recursive walk. */
function isIgnoredWatchDirectory(name) {
    return name === "node_modules" || name.startsWith(".");
}
/** Ignore dependency and dot-directories below a watch root (the root itself may live under a dot-directory). */
export function ignoredWatchPath(roots, path, isDirectory) {
    // The deepest containing root wins, so an explicitly configured dot-directory corpus nested in a broader root is watched.
    const root = roots.filter(candidate => path === candidate || path.startsWith(candidate.endsWith(sep) ? candidate : candidate + sep))
        .reduce((deepest, candidate) => deepest === undefined || candidate.length > deepest.length ? candidate : deepest, undefined);
    if (root === undefined)
        return false;
    const parts = relative(root, path).split(sep).filter(Boolean);
    const last = parts.pop();
    if (parts.some(isIgnoredWatchDirectory))
        return true;
    if (last === undefined)
        return false;
    // Before stats arrive, only the unambiguous heavy trees are pruned; other dot-names wait for `isDirectory`.
    if (last === "node_modules" || last === ".git" || last === ".venv")
        return true;
    return isDirectory === true && isIgnoredWatchDirectory(last);
}
function readSkillSource(source) {
    const entries = [];
    const visitedDirectories = new Set();
    const matchPattern = picomatch(source.pattern, { dot: false });
    // Conservative dot-dir check: preserve traversal for negated patterns or any segment/extglob/class/escape mentioning a leading dot.
    const allowDotDirs = /^!|(?:^|[/{,(|\[\\])\.(?!\.(?:\/|$))/u.test(source.pattern);
    const visit = (directory) => {
        let canonicalDirectory;
        try {
            canonicalDirectory = realpathSync(directory);
        }
        catch {
            return;
        }
        if (visitedDirectories.has(canonicalDirectory))
            return;
        visitedDirectories.add(canonicalDirectory);
        for (const entry of readdirSync(directory, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))) {
            const path = resolve(directory, entry.name);
            let kind = entry.isDirectory()
                ? "directory"
                : entry.isFile()
                    ? "file"
                    : undefined;
            if (entry.isSymbolicLink()) {
                try {
                    const target = statSync(path);
                    kind = target.isDirectory() ? "directory" : target.isFile() ? "file" : undefined;
                }
                catch {
                    continue;
                }
            }
            if (kind === "directory") {
                if (!allowDotDirs && entry.name.startsWith("."))
                    continue;
                visit(path);
                continue;
            }
            const relativePath = relative(source.root, path).split(sep).join("/");
            if (kind !== "file" || basename(path).toLowerCase() !== "skill.md" ||
                !matchPattern(relativePath))
                continue;
            entries.push(readSkillCatalogEntry(path));
        }
    };
    visit(source.root);
    return entries;
}
function parseSkillFrontmatter(body) {
    const source = /^\uFEFF?---[ \t]*\r?\n((?:[^\n]*\n)*?)---[ \t]*(?:\r?\n|$)/u.exec(body)?.[1];
    if (source === undefined)
        return;
    return { source, document: parseDocument(source, { schema: "failsafe" }) };
}
function frontmatterValue(frontmatter, key) {
    if (frontmatter === undefined)
        return;
    const { source, document } = frontmatter;
    const scalar = document.get(key, true);
    // Some existing skills use unquoted punctuation that is invalid YAML.
    if (!isScalar(scalar) && document.errors.length) {
        const raw = new RegExp(`^${key}:[ \\t]*(.+)$`, "mu").exec(source)?.[1]?.trim();
        if (raw)
            return raw;
    }
    if (!isScalar(scalar) || typeof scalar.value !== "string")
        return;
    return scalar.type === "BLOCK_FOLDED" || scalar.type === "BLOCK_LITERAL"
        ? scalar.value
        : scalar.value.trim();
}
export function readSkillCatalogEntry(path) {
    const frontmatter = parseSkillFrontmatter(readFileSync(path, "utf8"));
    return {
        name: frontmatterValue(frontmatter, "name") || basename(dirname(path)),
        description: frontmatterValue(frontmatter, "description") ?? "",
        path,
    };
}
function cosineSimilarity(left, right) {
    if (left.length !== right.length || left.length === 0)
        return 0;
    let dot = 0;
    let leftMagnitude = 0;
    let rightMagnitude = 0;
    for (let index = 0; index < left.length; index += 1) {
        const leftValue = left[index];
        const rightValue = right[index];
        dot += leftValue * rightValue;
        leftMagnitude += leftValue * leftValue;
        rightMagnitude += rightValue * rightValue;
    }
    const denominator = Math.sqrt(leftMagnitude * rightMagnitude);
    return denominator === 0 ? 0 : dot / denominator;
}
function markStaleForAnalysisCollectionChange(db, collections, hasSkills) {
    const current = collections.toSorted();
    const previous = latestAnalysisCollections(db)?.toSorted();
    if (previous
        ? previous.join("\0") !== current.join("\0")
        : hasSkills && latestAnalysisRunId(db) !== undefined) {
        markMemoryAnalysisStale(db);
    }
}
function completedEmbeddingCount(result) {
    if (result.errors > 0) {
        throw new Error(`QMD failed to embed ${result.errors} chunk${result.errors === 1 ? "" : "s"}`);
    }
    return result.chunksEmbedded;
}
/**
 * Every QMD connection unblock-memory mutates zeroes the pages it frees, so deleted or superseded plaintext never
 * survives in the freelist and a withdrawal needs no full VACUUM. A caller that explicitly turns it off afterwards is
 * still detected (`secureDeleteEnabled`) and owes `vacuum` debt for its mutations.
 */
export function enableSecureDelete(store) {
    store.internal.db.exec("PRAGMA secure_delete = ON");
}
/**
 * A brand-new (empty) file-backed index switches to `auto_vacuum = INCREMENTAL`, so `removed` purges can return freed
 * pages to the OS with `incremental_vacuum` instead of a full VACUUM. QMD creates its schema on open, so the switch
 * needs a VACUUM, which on an empty index only rewrites the schema pages. Best effort: a busy index stays as it is (a
 * later full VACUUM converts it). Returns whether the index now runs incremental auto-vacuum.
 */
export function enableIncrementalAutoVacuum(store) {
    const { db, dbPath } = store.internal;
    try {
        if (Number(db.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum) === 2)
            return true;
        if (!dbPath || dbPath === ":memory:" || dbPath.startsWith("file::memory:"))
            return false;
        if (db.prepare("SELECT 1 FROM documents UNION ALL SELECT 1 FROM content LIMIT 1").get() !== undefined)
            return false;
        db.exec("PRAGMA auto_vacuum = INCREMENTAL");
        db.exec("VACUUM");
        return Number(db.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum) === 2;
    }
    catch {
        return false;
    }
}
/**
 * Whether replacing `prior` (QMD's row for this path before an upsert) with `next` removed no FTS term: the old body is a
 * strict prefix ending at a whitespace boundary (so no token was extended), the title is unchanged, and the old row was
 * live. A brand-new path supersedes nothing. Either way every term the superseded body held is still indexed.
 */
function keepsEveryTerm(prior, next) {
    if (!prior)
        return true;
    if (!prior.active || prior.title !== next.title || !next.doc.startsWith(prior.doc))
        return false;
    return prior.doc.length === 0 || next.doc.length === prior.doc.length ||
        /\s/u.test(prior.doc.at(-1)) || /\s/u.test(next.doc[prior.doc.length]);
}
export { cleanupRemovedDocuments } from "./qmd-purge-worker.js";
export { purgeWithDebt, readPurgeDebt, recordPurgeDebt, updateOwingPurge } from "./qmd-purge-debt.js";
async function pruneStaleCollections(store, staleCollections, maintenance) {
    const { db } = store.internal;
    const deleteDocuments = db.prepare("DELETE FROM documents WHERE collection = ?");
    ensureMaintenanceTable(db);
    const removed = db.transaction(() => {
        let count = 0;
        for (const collection of staleCollections)
            count += deleteDocuments.run(collection).changes;
        if (staleCollections.includes(EXTRACTED_COLLECTION))
            clearExtractedPublication(db);
        // Debt commits atomically with the hard delete, so a crash before the purge still retries it.
        if (count > 0)
            recordPurgeDebt(db, owedPurgeMode(db, "removed"));
        return count;
    }).immediate();
    // Pruning nothing withdraws nothing: leftover residue alone owes only the superseded purge (tombstones escalate it).
    await purgeWithDebt(store, removed > 0 ? "removed" : "superseded", removed, removed > 0, maintenance);
    return removed;
}
function staleReadCursor(path) {
    return { status: "stale_cursor", text: "", path, error: "Read cursor no longer matches this source or position. Restart without cursor." };
}
function splitsSurrogatePair(line, offset) {
    const left = line.charCodeAt(offset - 1);
    const right = line.charCodeAt(offset);
    return left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff;
}
export function buildReadResult({ content, path, from: start, lines, cursor }) {
    const { memoryGetDefaultLines, memoryGetMaxChars, memoryGetMaxLines } = DEFAULTS.memoryWhisperer;
    const fileLines = content.split("\n");
    if (fileLines.at(-1) === "")
        fileLines.pop();
    const from = cursor?.line ?? Math.max(1, Math.floor(start ?? 1));
    const sha256Text = (text) => createHash("sha256").update(text).digest("hex");
    const offset = cursor?.offset ?? 0;
    const revision = () => sha256Text(JSON.stringify([path, sha256Text(content)]));
    if (cursor) {
        const firstLine = fileLines[from - 1];
        if (start !== undefined || !Number.isSafeInteger(from) || from < 1 || firstLine === undefined ||
            !Number.isSafeInteger(offset) || offset < 0 || (offset > 0 && offset >= firstLine.length) ||
            splitsSurrogatePair(firstLine, offset) || cursor.revision !== revision()) {
            return staleReadCursor(path);
        }
    }
    const requestedLines = Math.min(memoryGetMaxLines, Math.max(1, Math.floor(lines ?? memoryGetDefaultLines)));
    const selected = fileLines.slice(from - 1, from - 1 + requestedLines);
    const fragments = [];
    let contentChars = 0;
    let nextCursor;
    for (const line of selected) {
        const first = fragments.length === 0;
        const fragment = first ? line.slice(offset) : line;
        const nextLength = contentChars + fragment.length + (first ? 0 : 1);
        if (nextLength > memoryGetMaxChars) {
            if (first) {
                let end = offset + memoryGetMaxChars;
                if (splitsSurrogatePair(line, end))
                    end--;
                fragments.push(line.slice(offset, end));
                contentChars = end - offset;
                nextCursor = { line: from, offset: end, revision: cursor?.revision ?? revision() };
            }
            break;
        }
        fragments.push(fragment);
        contentChars = nextLength;
    }
    const nextLine = from + fragments.length;
    const nextFrom = !nextCursor && nextLine <= fileLines.length ? nextLine : undefined;
    const notice = nextCursor ? "Use nextCursor as cursor to continue." :
        nextFrom !== undefined ? `Use from=${nextFrom} to continue.` : undefined;
    return {
        status: "ok",
        text: fragments.join("\n") + (notice ? `\n\n[More content available. ${notice}]` : ""),
        path,
        from,
        lines: fragments.length,
        ...(notice ? { truncated: true, contentChars } : {}),
        ...(nextCursor ? { nextCursor } : {}),
        ...(nextFrom !== undefined ? { nextFrom } : {}),
    };
}
/** The same validated terms drive the session predicate and its cache identity. */
function sessionFilterTerms(filter) {
    const startedFrom = filter.startedFrom === undefined ? undefined : Date.parse(filter.startedFrom);
    const startedTo = filter.startedTo === undefined ? undefined : Date.parse(filter.startedTo);
    if (startedFrom !== undefined && !Number.isFinite(startedFrom)) {
        throw new Error("memory_search sessionFilter.startedFrom must be an ISO 8601 timestamp");
    }
    if (startedTo !== undefined && !Number.isFinite(startedTo)) {
        throw new Error("memory_search sessionFilter.startedTo must be an ISO 8601 timestamp");
    }
    if (startedFrom !== undefined && startedTo !== undefined && startedFrom > startedTo) {
        throw new Error("memory_search sessionFilter.startedFrom must not be after startedTo");
    }
    return { startedFrom, startedTo, provider: filter.provider?.trim().toLowerCase(), chatType: filter.chatType,
        accountId: filter.accountId?.trim(), conversationId: filter.conversationId?.trim() };
}
function sessionFilterPredicate({ startedFrom, startedTo, provider, chatType, accountId, conversationId }) {
    return (metadata) => (startedFrom === undefined || metadata.startedAt >= startedFrom) &&
        (startedTo === undefined || metadata.startedAt <= startedTo) &&
        (provider === undefined || metadata.provider?.trim().toLowerCase() === provider) &&
        (chatType === undefined || metadata.chatType === chatType) &&
        (accountId === undefined || metadata.accountId?.trim() === accountId) &&
        (conversationId === undefined || metadata.conversationId?.trim() === conversationId);
}
function sameSessionMetadata(left, right) {
    return left.sessionId === right.sessionId && left.provider === right.provider && left.chatType === right.chatType &&
        left.accountId === right.accountId && left.conversationId === right.conversationId && left.startedAt === right.startedAt &&
        left.threadId === right.threadId;
}
function sessionAllowedPaths(metadataByPath, collection, filter, chatTypes) {
    const matches = sessionFilterPredicate(filter);
    const paths = [];
    for (const [path, metadata] of metadataByPath) {
        if (chatTypes.includes(metadata.chatType) && matches(metadata))
            paths.push(path);
    }
    return Object.freeze({ [collection]: Object.freeze(paths) });
}
/** Splits a raw `qmd://<collection>/<relative path>` hit URI; the remainder is kept verbatim. */
function parseQmdUri(file) {
    const match = /^qmd:\/\/([^/]+)\//.exec(file);
    return match ? { collection: match[1], relativePath: file.slice(match[0].length) } : undefined;
}
function renderExtractedHit(hit, record, locator, maxSnippetChars) {
    const fits = record !== undefined && record.text.length <= (maxSnippetChars ?? Infinity);
    if (!fits)
        return;
    const item = extractedHit(record, hit.score);
    if (locator) {
        item.locator = {
            ...locator,
            rawLeafId: memoryPassageId(hit.bestChunk || record.text),
            observedAtMs: Number.isFinite(record.observedAt) ? record.observedAt : undefined,
            observedAtBasis: Number.isFinite(record.observedAt) ? "extracted" : "unknown",
        };
    }
    return item;
}
/** Fleet Commons hits are fleet-wide, sanitized entries: never session-scoped, so a session filter never hides them. */
function renderFleetHit(hit, entry, locator, maxSnippetChars) {
    if (!entry)
        return;
    // A long entry yields its matched passage, bounded to the budget, rather than being dropped.
    const item = fleetCommonsHit(entry, hit.score, maxSnippetChars, hit.bestChunk ? { text: hit.bestChunk, start: hit.chunkPos } : undefined);
    if (locator)
        item.locator = { ...locator, rawLeafId: memoryPassageId(hit.bestChunk || entry.body), observedAtBasis: "unknown" };
    return item;
}
export class QmdMemoryManager {
    #dbPath;
    #vectorDbPath;
    #workspaceDir;
    #curationPath;
    /** Present only when extracted memories are published into search. */
    #publishedExtraction;
    /** Present only when the Fleet Commons feed is projected into search (`fleetCommons.enabled`). */
    #fleetCommons;
    #fleetReader;
    #sources;
    /** Non-skill sources: the QMD-indexed, analyzable corpora. */
    #indexSources;
    #indexCollections;
    #hasSkills;
    #storeFactory;
    #keepModelsWarm;
    #embeddings;
    #legacyImport;
    #legacyRecall;
    #oodaAgentId;
    #analysisExecutable;
    #analysisRunner;
    #sessions;
    #trackRecallLocators;
    #candidatesPerLane;
    #store;
    #unreleasedStore;
    #storePromise;
    #skillStorePromise;
    #skillStoreUsers = new Set();
    #skillBatches = new Set();
    #curation;
    /** Native QMD stores only: verified secure purge with durable debt (see {@link purgeWithDebt}). */
    #cleanupRemovedDocuments;
    #watchRetries;
    #maxDuplicateGroups;
    #maintenance;
    #operationChain;
    #queueHolder;
    #queueTail;
    #clusterWorkers = createWorkerTracker();
    #clusterReaderLease = new AsyncLocalStorage();
    /** Index mutations may not overlap session maintenance, but discovery doesn't wait on that maintenance. */
    #indexWriteChain;
    /** Serializes reclusters with each other only; the worker process itself never holds `#operationChain`. */
    #reclusterInFlight;
    /** Bumped whenever analysis input may have changed, so a recluster that overlapped a sync is marked stale. */
    #analysisInputEpoch = 0;
    #inFlight = new Set();
    #closePromise;
    #watcher;
    #watchMemory = false;
    #watchTimer;
    #watchCollections = new Set();
    #watchError;
    #closed = false;
    #files = 0;
    #dirty = true;
    #sessionMetadata = new Map();
    #sessionPathOverrides = new Map();
    #sessionPathsCache;
    #sessionManifest;
    #sessionManifestRevision;
    #sessionStateDb;
    #sessionState;
    #skillCatalog;
    #skillIndex;
    #skillEmbeddings = new Map();
    #skillRetryAfter = new Map();
    #qualityAuditRunning = false;
    #lifetime = new AbortController();
    #structuralChunksOmitted = 0;
    #lifetimeSignal(callerSignal) {
        return callerSignal ? AbortSignal.any([callerSignal, this.#lifetime.signal]) : this.#lifetime.signal;
    }
    #structuralDiagnosticsAvailable = false;
    #lastSyncPhases;
    #retrievalTelemetry = new RetrievalTelemetry();
    #recordEmbedding(result) {
        if ("structuralChunksOmitted" in result && typeof result.structuralChunksOmitted === "number") {
            this.#structuralDiagnosticsAvailable = true;
            this.#structuralChunksOmitted += result.structuralChunksOmitted;
        }
    }
    async diagnostics() {
        return this.#runFenced(async () => {
            await this.#operationChain;
            const store = await this.#getStore();
            const status = await store.getStatus();
            const manifest = this.#sessions ? this.#getSessionState().readManifest() : undefined;
            return {
                projectorVersion: PROJECTOR_VERSION,
                semanticChunkingVersion: "semanticChunkingVersion" in status ? status.semanticChunkingVersion : null,
                sessionsNeedingProjection: manifest ? Object.values(manifest.sessions).filter(session => session.projectorVersion !== PROJECTOR_VERSION).length : 0,
                needsEmbedding: status.needsEmbedding,
                embeddingReady: this.#embeddings && status.needsEmbedding === 0 && status.hasVectorIndex,
                structuralChunksOmitted: this.#structuralDiagnosticsAvailable ? this.#structuralChunksOmitted : null,
                retrieval: this.#retrievalTelemetry.snapshot(),
                lastSyncPhases: this.#lastSyncPhases && { ...this.#lastSyncPhases },
                scope: "Projection count covers previously indexed sessions; omissions count this manager lifetime; null means dependency has not reported counts.",
            };
        });
    }
    constructor(params) {
        this.#dbPath = params.dbPath;
        this.#curationPath = params.curationPath ?? `${params.dbPath}.curation.sqlite`;
        this.#publishedExtraction = params.extraction?.enabled && params.extraction.publish ? params.extraction : undefined;
        this.#fleetCommons = params.fleetCommons?.enabled ? params.fleetCommons : undefined;
        this.#workspaceDir = params.workspaceDir;
        this.#sources = new Map(params.sources.map((source) => [source.collection, source]));
        this.#indexSources = [...this.#sources.values()].filter((source) => source.kind !== "skills");
        this.#indexCollections = this.#indexSources.map((source) => source.collection);
        this.#hasSkills = [...this.#sources.values()].some((source) => source.kind === "skills");
        this.#storeFactory = params.storeFactory;
        this.#keepModelsWarm = params.keepModelsWarm ?? true;
        this.#embeddings = params.embeddings ?? true;
        this.#legacyImport = params.legacyImport;
        this.#legacyRecall = params.legacyRecall;
        this.#oodaAgentId = params.oodaAgentId;
        this.#analysisExecutable = params.analysisExecutable;
        this.#analysisRunner = params.analysisRunner ?? runAnalysisWorker;
        this.#sessions = params.sessions;
        this.#trackRecallLocators = params.trackRecallLocators ?? false;
        this.#candidatesPerLane = params.candidatesPerLane;
        this.#watchRetries = params.watchRetries ?? DEFAULT_WATCH_RETRIES;
        this.#maxDuplicateGroups = params.maxDuplicateGroups ?? DEFAULT_MAX_DUPLICATE_GROUPS;
        this.#maintenance = { ...DEFAULT_QMD_MAINTENANCE };
        for (const [key, value] of Object.entries(params.maintenance ?? {})) {
            if (value !== undefined)
                this.#maintenance[key] = value;
        }
    }
    async start() {
        this.#assertOpen();
        if (this.#sessions) {
            this.#reloadSessionMetadata();
        }
        this.#assertOpen();
        this.#watchMemory = true;
        this.#startWatcher();
        const starting = this.#watcher;
        await this.sync({ reason: "first-use" });
        this.#assertOpen();
        if (starting?.status !== "starting")
            return;
        await starting.ready;
        this.#assertOpen();
        if (this.#watcher === starting)
            this.#watcher = { status: "ready", watcher: starting.watcher };
    }
    #getSessionState() {
        this.#assertOpen();
        const sessions = this.#sessions;
        if (!sessions)
            throw new Error('memory session sync requires a configured "sessions" corpus');
        if (!this.#sessionState) {
            const db = openMemoryDatabase(sessions.statePath);
            try {
                this.#sessionState = new SessionSyncState(db, sessions.agentId, sessions.legacyStateDir);
            }
            catch (error) {
                db.close();
                throw error;
            }
            this.#sessionStateDb = db;
        }
        return this.#sessionState;
    }
    #reloadSessionMetadata() {
        if (!this.#sessions)
            return;
        const state = this.#getSessionState();
        // Revision first: a concurrent write then only causes one extra reload, never a missed one.
        const revision = state.revision();
        this.#adoptSessionSnapshot(state.readManifest(), () => revision);
    }
    /**
     * The manifest, its path index, and the revision it was read at always change together.
     * `revision` is resolved last: reload passes its pre-read sample, sync samples after its projection.
     */
    #adoptSessionSnapshot(manifest, revision) {
        this.#sessionMetadata = sessionMetadataByPath(manifest);
        this.#sessionPathOverrides = new Map();
        for (const [path, metadata] of this.#sessionMetadata) {
            if (path.split("/")[1] !== metadata.chatType)
                this.#sessionPathOverrides.set(path, metadata.chatType);
        }
        this.#sessionPathsCache = undefined;
        this.#sessionManifest = manifest;
        this.#sessionManifestRevision = revision();
    }
    #refreshSessionMetadata() {
        if (!this.#sessions)
            return false;
        if (this.#getSessionState().revision() === this.#sessionManifestRevision)
            return false;
        this.#reloadSessionMetadata();
        return true;
    }
    #startWatcher() {
        const paths = [...new Set([...this.#sources.values()]
                .filter((source) => source.kind !== "sessions" && source.kind !== "legacy")
                .map((source) => source.watchPath))];
        if (paths.length === 0 || this.#watcher)
            return;
        const watcher = chokidar.watch(paths, {
            ignoreInitial: true,
            persistent: false,
            ignored: (path, stats) => ignoredWatchPath(paths, path, stats?.isDirectory()) ||
                Boolean(stats && !stats.isDirectory() && !path.toLowerCase().endsWith(".md")),
        });
        let settle = () => { };
        const ready = new Promise(resolve => { settle = resolve; });
        this.#watcher = { status: "starting", watcher, ready, settle };
        watcher.once("ready", () => {
            // A cold catalog read can predate watcher readiness.
            this.#invalidateSkills();
            settle();
        });
        watcher.on("error", (error) => {
            this.#watchError = error instanceof Error ? error.message : String(error);
            settle();
        });
        watcher.on("all", (_event, path) => {
            if (this.#closed)
                return;
            const matchingSources = [...this.#sources.values()].filter((source) => source.kind !== "sessions" && source.kind !== "legacy" && sourceMatchesPath(source, path));
            if (matchingSources.some((source) => source.kind === "skills"))
                this.#invalidateSkills();
            if (!this.#watchMemory || !matchingSources.some((source) => source.kind !== "skills"))
                return;
            for (const source of matchingSources)
                if (source.kind !== "skills")
                    this.#watchCollections.add(source.collection);
            this.#dirty = true;
            this.#scheduleWatchSync();
        });
    }
    #invalidateSkills() {
        this.#skillCatalog = undefined;
        this.#skillIndex = undefined;
        this.#skillEmbeddings = new Map();
        this.#skillRetryAfter = new Map();
    }
    #scheduleWatchSync(attempt = 0) {
        if (this.#watchTimer)
            clearTimeout(this.#watchTimer);
        this.#watchTimer = setTimeout(() => {
            this.#watchTimer = undefined;
            if (this.#closed)
                return;
            void this.#sync({ watchOnly: true }).catch(() => {
                if (attempt < this.#watchRetries && !this.#closed && !this.#watchTimer)
                    this.#scheduleWatchSync(attempt + 1);
            });
        }, attempt > 0 ? WATCH_RETRY_MS : WATCH_DEBOUNCE_MS);
    }
    #assertOpen() {
        if (this.#closed)
            throw new Error(MANAGER_CLOSED_ERROR);
    }
    #runFenced(run) {
        if (this.#closed)
            return Promise.reject(new Error(MANAGER_CLOSED_ERROR));
        const promise = Promise.resolve().then(run);
        const tracked = promise.then(() => undefined, () => undefined);
        this.#inFlight.add(tracked);
        void tracked.finally(() => {
            this.#inFlight.delete(tracked);
        });
        return promise;
    }
    async #getStore() {
        this.#assertOpen();
        if (this.#store)
            return this.#store;
        if (!this.#storePromise) {
            const pending = this.#openStore();
            this.#storePromise = pending;
            void pending.finally(() => {
                if (this.#storePromise === pending)
                    this.#storePromise = undefined;
            }).catch(() => undefined);
        }
        const store = await this.#storePromise;
        this.#assertOpen();
        return store;
    }
    async #openStore() {
        this.#assertOpen();
        if (this.#unreleasedStore)
            throw this.#unreleasedStore.error;
        await mkdir(dirname(this.#dbPath), { recursive: true });
        // Once the persistent open starts, new skill searches join it. Drain and dispose the
        // temporary model before native open can warm another one.
        await this.#retireSkillStore();
        this.#assertOpen();
        if (this.#storeFactory)
            return this.#publishStore({ kind: "factory", store: await this.#storeFactory() });
        const { createStore } = await import("@unblocklabs/qmd");
        this.#assertOpen();
        // QMD may rewrite FTS inside `createStore()` (legacy repair / CJK rebuild), before `secure_delete` can be enabled.
        const ftsFingerprint = readFtsFingerprint(this.#dbPath);
        const store = await createStore({
            dbPath: this.#dbPath,
            keepModelsWarm: this.#embeddings && this.#keepModelsWarm,
            ...(!this.#oodaAgentId ? { config: {
                    collections: Object.fromEntries(
                    // Sessions, extracted facts and Fleet Commons are QMD projected collections: written through the store, never globbed.
                    [...this.#indexSources.filter(source => source.kind !== "legacy").map((source) => [
                            source.collection,
                            source.kind === "sessions" ? { projected: true } : { path: source.root, pattern: source.pattern },
                        ]), ...(this.#publishedExtraction
                            ? [[EXTRACTED_COLLECTION, { projected: true, includeByDefault: false }]] : []),
                        ...(this.#fleetCommons ? [[FLEET_COMMONS_COLLECTION, { projected: true, includeByDefault: false }]] : [])]),
                } } : {}),
        });
        return this.#publishStore({ kind: "native", store, ftsFingerprint });
    }
    /**
     * Prepares a freshly opened store and publishes it as `#store`, closing it on any failure (including a close that
     * raced the open). Every store with a QMD connection gets `secure_delete`; only native QMD stores also get incremental
     * auto-vacuum (when brand new) and pruning.
     */
    async #publishStore(opened) {
        const { store } = opened;
        try {
            this.#assertOpen();
            const { internal } = store;
            if (typeof internal?.db?.exec === "function")
                enableSecureDelete({ internal });
            if (opened.kind === "native") {
                // Owes one VACUUM if the open rewrote FTS before secure_delete, or the index predates secure provenance.
                certifyOpenedStore(opened.store.internal.db, opened.ftsFingerprint);
                enableIncrementalAutoVacuum(opened.store);
            }
            if (internal) {
                ensureMemoryAnalysisSchema(internal.db);
                markStaleForAnalysisCollectionChange(internal.db, this.#indexCollections, this.#hasSkills);
            }
            if (opened.kind === "native") {
                if (this.#oodaAgentId) {
                    const projected = [...(this.#publishedExtraction ? [EXTRACTED_COLLECTION] : []),
                        ...(this.#fleetCommons ? [FLEET_COMMONS_COLLECTION] : [])];
                    await prepareOodaCollections(opened.store, this.#dbPath, this.#oodaAgentId, this.#indexSources, projected, this.#legacyImport, this.#lifetime.signal);
                }
                else {
                    await this.#pruneUnconfiguredCollections(opened.store);
                }
                this.#assertOpen();
                const path = opened.store.internal.dbPath;
                if (path && path !== ":memory:" && !path.startsWith("file::memory:") && statSync(path, { throwIfNoEntry: false })?.isFile()) {
                    this.#vectorDbPath = realpathSync(path);
                }
            }
        }
        catch (error) {
            try {
                await store.close();
            }
            catch (closeError) {
                this.#unreleasedStore = { store, error: closeError };
            }
            throw error;
        }
        if (opened.kind === "native") {
            const native = opened.store;
            this.#cleanupRemovedDocuments = async (changedDocuments, mode = "removed", pending) => {
                await purgeWithDebt(native, mode, changedDocuments, pending, this.#maintenance);
            };
        }
        this.#store = store;
        return store;
    }
    /** Drops collections no longer configured, marking analysis stale only when pruned documents fed the latest run. */
    async #pruneUnconfiguredCollections(store) {
        const configuredCollections = new Set(this.#collectionNames());
        const staleCollections = (await store.getStatus()).collections
            .map((collection) => collection.name)
            .filter((collection) => !configuredCollections.has(collection));
        // An empty collection may still have a receipt. Use the deletion transaction when it is actually pruned.
        if (!this.#publishedExtraction && !staleCollections.includes(EXTRACTED_COLLECTION))
            clearExtractedPublication(store.internal.db);
        if (staleCollections.length === 0)
            return;
        const latestRunId = latestAnalysisRunId(store.internal.db);
        let prunedAnalysisInput = false;
        if (latestRunId !== undefined) {
            const appearsInAnalysis = store.internal.db.prepare(`
        SELECT 1
        FROM memory_analysis_memberships membership
        JOIN documents document ON document.hash = membership.hash
        WHERE membership.run_id = ? AND document.collection = ?
        LIMIT 1
      `);
            prunedAnalysisInput = staleCollections.some((collection) => appearsInAnalysis.get(latestRunId, collection));
        }
        const prunedDocuments = await pruneStaleCollections(store, staleCollections, this.#maintenance);
        if (prunedDocuments > 0 && prunedAnalysisInput)
            this.#markAnalysisStale(store.internal.db);
    }
    #collectionNames(corpora) {
        const extracted = this.#publishedExtraction ? [EXTRACTED_COLLECTION] : [];
        const fleet = this.#fleetCommons ? [FLEET_COMMONS_COLLECTION] : [];
        if (corpora === undefined)
            return [...this.#indexCollections, ...extracted, ...fleet];
        if (corpora.length === 0)
            throw new Error("memory_search corpora must not be empty");
        const selected = new Set(corpora);
        if (selected.has("all")) {
            if (selected.size > 1)
                throw new Error('memory_search corpus "all" must be used alone');
            return [...this.#indexCollections, ...extracted, ...fleet];
        }
        const known = new Set(this.#indexSources.map((source) => source.corpus));
        if (extracted.length)
            known.add("extracted");
        if (fleet.length)
            known.add("fleet");
        const unknown = [...selected].find((corpus) => !known.has(corpus));
        if (unknown)
            throw new Error(`memory_search unknown corpus: ${unknown}`);
        return [...this.#indexSources
                .filter((source) => selected.has(source.corpus))
                .map((source) => source.collection), ...(selected.has("extracted") ? extracted : []), ...(selected.has("fleet") ? fleet : [])];
    }
    /**
     * Current QMD generation of every collection behind `corpora` (omitted or `["all"]` = every indexed collection), for
     * caches that must invalidate on any indexed change. Unknown corpora throw. Reads committed state without waiting
     * behind queued indexing, so a snapshot is never newer than what a search issued now could observe.
     * A snapshot covering sessions also records the current `sessions.chatTypes` policy (`<collection>#chatTypes=…` at 0), so
     * removing a chat type invalidates every answer cached under the wider policy (Deep Thought, Whisperer, Overnight).
     */
    getCollectionGenerations(corpora) {
        return this.#runFenced(async () => {
            const collections = this.#collectionNames(corpora);
            const store = await this.#getStore();
            const generations = {};
            for (const collection of collections)
                generations[collection] = await store.getCollectionGeneration(collection);
            return this.#stampGenerationPolicy(collections, generations);
        });
    }
    /** No store creation, watcher, indexing, or model work: only committed counters from an existing DB. */
    async committedCollectionGenerations(corpora) {
        if (this.#closed || !statSync(this.#dbPath, { throwIfNoEntry: false })?.isFile())
            return;
        const db = this.#store?.internal?.db;
        if (db && !(db.inTransaction ?? db.isTransaction)) {
            const current = this.currentCollectionGenerations(corpora);
            if (current)
                return current;
        }
        const { openReadOnlySnapshot } = await import("@unblocklabs/qmd");
        if (this.#closed)
            return;
        const collections = this.#collectionNames(corpora);
        const snapshot = openReadOnlySnapshot(this.#dbPath);
        try {
            return this.#stampGenerationPolicy(collections, Object.fromEntries(collections.map(name => [name, snapshot.getCollectionGeneration(name)])));
        }
        finally {
            snapshot.close();
        }
    }
    /** Synchronous delivery check on an already-started store; never opens an index. */
    currentCollectionGenerations(corpora) {
        const db = this.#store?.internal?.db;
        if (this.#closed || !db)
            return;
        const collections = this.#collectionNames(corpora);
        const rows = Object.fromEntries(db.prepare(`
      SELECT names.value AS name, coalesce(g.generation, 0) AS generation
      FROM json_each(?) names LEFT JOIN collection_generations g ON g.collection = names.value
    `).all(JSON.stringify(collections)).map(row => [row.name, row.generation]));
        return this.#stampGenerationPolicy(collections, rows);
    }
    #stampGenerationPolicy(collections, generations) {
        const sessions = this.#sessions;
        if (sessions && collections.includes(sessions.collection)) {
            generations[`${sessions.collection}#chatTypes=${[...sessions.chatTypes].sort().join(",")}`] = 0;
        }
        if (this.#publishedExtraction && collections.includes(EXTRACTED_COLLECTION)) {
            generations[`${EXTRACTED_COLLECTION}#chatTypes=${[...this.#publishedExtraction.chatTypes].sort().join(",")}`] = 0;
            const revision = readExtractedRevision(this.#curationPath);
            if (revision !== undefined)
                generations[extractedRevisionGenerationKey(revision)] = 0;
        }
        return generations;
    }
    syncExtracted(callerSignal) {
        const signal = this.#lifetimeSignal(callerSignal);
        return this.#serializeIndexWrites(async () => {
            const extraction = this.#publishedExtraction;
            if (!extraction)
                return;
            signal.throwIfAborted();
            const revision = readExtractedRevision(this.#curationPath);
            if (revision === undefined && !this.#store && !statSync(this.#dbPath, { throwIfNoEntry: false }))
                return;
            const enqueue = (run) => this.#enqueue(run, "sync_extracted", signal);
            const store = await enqueue(() => this.#getAnalysisStore());
            const acknowledge = await enqueue(() => prepareExtractedPublication(store, revision === undefined ? undefined : JSON.stringify([revision, [...extraction.chatTypes].sort()]), () => this.#currentExtracted(), signal, this.#embeddings, this.#maintenance));
            if (!acknowledge)
                return;
            if (this.#embeddings) {
                await this.#ensureSemanticChunking(store, signal);
                await this.#embed(store, { collection: EXTRACTED_COLLECTION, chunkStrategy: "semantic", signal });
            }
            await enqueue(async () => {
                acknowledge();
                await this.#refreshIndexStatus(store);
            });
        }, signal);
    }
    /** Fetch and embed outside the foreground queue; serialize projection, embedding and acknowledgement with other writers. */
    syncFleetCommons(callerSignal) {
        return this.#runFenced(async () => {
            const config = this.#fleetCommons;
            if (!config)
                return { status: "disabled" };
            // close() aborts an in-flight feed request instead of waiting out its timeout.
            const signal = this.#lifetimeSignal(callerSignal);
            return syncFleetCommons({
                config, storePath: this.#curationPath, embed: this.#embeddings, signal, maintenance: this.#maintenance,
                commit: apply => this.#serializeIndexWrites(async () => {
                    const enqueue = (run) => this.#enqueue(run, "sync_fleet_commons", signal);
                    const store = await enqueue(() => this.#getStore());
                    // Purge-capable: a withdrawn entry is acknowledged only after its verified purge.
                    if (!("internal" in store))
                        throw new Error("Fleet Commons requires a purge-capable QMD store (internal.db)");
                    const result = await apply(store, enqueue, async () => {
                        await this.#ensureSemanticChunking(store, signal);
                        await this.#embed(store, { collection: FLEET_COMMONS_COLLECTION, chunkStrategy: "semantic", signal });
                    });
                    if (result.status !== "disabled" && result.changed)
                        await enqueue(() => this.#refreshIndexStatus(store));
                    return result;
                }, signal),
            });
        });
    }
    /** Cached Fleet Commons entries still servable now; re-read only after a commit, expiry checked in memory. */
    #currentFleet() {
        const config = this.#fleetCommons;
        if (!config)
            return [];
        this.#fleetReader ??= new FleetCommonsReader(this.#curationPath, feedOrigin(config));
        return this.#fleetReader.current(config.allowExpired);
    }
    #freshFleetHits(hits) {
        if (!hits.some(hit => hit.path.startsWith(FLEET_COMMONS_PREFIX)))
            return [...hits];
        const current = new Set(this.#currentFleet().map(fleetCommonsUri));
        return hits.filter(hit => !hit.path.startsWith(FLEET_COMMONS_PREFIX) || current.has(hit.path));
    }
    /**
     * Delivery-time recheck of already-selected hits (a raw Fleet entry can be retired or expire while a caller judges it):
     * Fleet hits not in the live cache under the running `allowExpired` policy are dropped. A cache that cannot be read
     * fails closed for Fleet hits only.
     */
    activeFleetHits(hits) {
        try {
            return this.#freshFleetHits(hits);
        }
        catch {
            return hits.filter(hit => !hit.path.startsWith(FLEET_COMMONS_PREFIX));
        }
    }
    /** Drop withdrawn revisions or changed session bodies/scopes without starting the store or waiting on maintenance. */
    activeMemoryHits(hits) {
        const current = this.activeFleetHits(hits);
        const projected = current.filter(hit => hit.path.startsWith(EXTRACTED_PREFIX));
        let extracted = new Set();
        if (projected.length && !this.#closed) {
            try {
                extracted = new Set(this.#publishedScope(extractedKeys(this.#curationPath, projected.map(hit => hit.path.slice(EXTRACTED_PREFIX.length)))).map(key => EXTRACTED_PREFIX + extractedPath(key)));
            }
            catch { /* Fail closed for extracted facts only. */ }
        }
        let activeSession = () => false;
        const db = this.#store?.internal?.db;
        if (!this.#closed && db && this.#sessions && current.some(hit => hit.corpus === "sessions")) {
            try {
                this.#refreshSessionMetadata();
                const hasActiveHash = this.#prepareActiveHashCheck(this.#store, { requireDb: true });
                activeSession = hit => {
                    const uri = parseQmdUri(hit.path);
                    return !!uri && uri.collection === this.#sessions.collection && !!hit.session &&
                        this.#isActiveSessionDocument(uri.collection, uri.relativePath, hit[SESSION_HIT_HASH], hasActiveHash, {
                            expected: hit.session,
                        });
                };
            }
            catch { /* Fail closed for session hits only. */ }
        }
        return current.filter(hit => hit.path.startsWith(EXTRACTED_PREFIX) ? extracted.has(hit.path)
            : hit.corpus !== "sessions" || activeSession(hit));
    }
    #currentExtracted(paths, filter) {
        if (!this.#publishedExtraction)
            return [];
        return this.#publishedScope(extractedRecords(this.#curationPath, paths?.filter(path => path.startsWith(EXTRACTED_PREFIX))
            .map(path => path.slice(EXTRACTED_PREFIX.length))), filter);
    }
    #publishedScope(records, filter) {
        const extraction = this.#publishedExtraction;
        if (!extraction)
            return [];
        const published = records.filter(r => extraction.chatTypes.includes(r.metadata.chatType));
        if (!filter)
            return published;
        const matches = sessionFilterPredicate(sessionFilterTerms(filter));
        return published.filter(r => matches(r.metadata));
    }
    /**
     * The current `sessions.chatTypes` policy, enforced at read time: a chat type removed from config stops
     * surfacing immediately, even before a resync physically retracts its already-indexed documents.
     */
    #sessionChatTypeAllowed(relativePath) {
        const policy = this.#clusterSessionPolicy();
        return !!policy && sessionPathAllowed(policy, relativePath);
    }
    #sessionIsCurrent(metadata) {
        const check = this.#sessions?.isCurrent;
        if (!check)
            return true;
        const indexed = this.#sessionManifest?.sessions[metadata.sessionId];
        try {
            return !!indexed && check(indexed);
        }
        catch {
            return false;
        }
    }
    #sessionProjectionMatches(path, metadata, hash) {
        const projection = this.#sessionManifest?.sessions[metadata.sessionId];
        return projection?.documentPath === path && projection.projectionHash === hash &&
            this.#sessionChatTypeAllowed(path) && this.#sessionIsCurrent(metadata);
    }
    #prepareActiveHashCheck(store, options) {
        const db = store?.internal?.db;
        if (!db)
            return () => !options?.requireDb;
        const active = db.prepare("SELECT hash FROM documents WHERE collection = ? AND path = ? AND active = 1");
        return (collection, path, hash) => {
            try {
                return active.get(collection, path)?.hash === hash;
            }
            catch {
                return false;
            }
        };
    }
    #isActiveSessionDocument(collection, relativePath, hash, hasActiveHash, options) {
        if (!hash)
            return false;
        const metadata = this.#sessionMetadata.get(relativePath);
        if (!metadata)
            return false;
        if (options?.expected && !sameSessionMetadata(metadata, options.expected))
            return false;
        if (!this.#sessionProjectionMatches(relativePath, metadata, hash))
            return false;
        if (options?.scope && !options.scope(metadata))
            return false;
        if (options?.matchesSession && !options.matchesSession(metadata))
            return false;
        return hasActiveHash(collection, relativePath, hash);
    }
    #clusterSessionPolicy() {
        const sessions = this.#sessions;
        return sessions && { collection: sessions.collection, chatTypes: sessions.chatTypes, pathOverrides: this.#sessionPathOverrides };
    }
    /** Review sources under the current chat-type policy: a removed chat type's projected paths stop resolving. */
    #reviewSources(corpora) {
        const chatTypes = this.#sessions?.chatTypes ?? [];
        return [...this.#sources.values()].filter(source => corpora.includes(source.corpus)).flatMap(source => source.kind !== "sessions"
            ? [source] : chatTypes.length ? [{ ...source, pattern: `*/@(${chatTypes.join("|")})/**/*.md` }] : []);
    }
    /** One-entry cache for the session slice only. Never retain publication, withdrawal or expiry decisions. */
    #allowedSessionPaths(sessions, filter) {
        const terms = filter && sessionFilterTerms(filter);
        const key = JSON.stringify([sessions.collection, sessions.chatTypes, terms]);
        if (this.#sessionPathsCache?.key === key)
            return this.#sessionPathsCache.allowed;
        const scoped = terms || [...this.#sessionMetadata.values()].some(m => !sessions.chatTypes.includes(m.chatType));
        const allowed = scoped ? sessionAllowedPaths(this.#sessionMetadata, sessions.collection, terms ?? sessionFilterTerms({}), sessions.chatTypes) : undefined;
        this.#sessionPathsCache = { key, allowed };
        return allowed;
    }
    /** Search scope: session-filtered transcripts plus currently published extracted memories and Fleet Commons entries. */
    #allowedPaths(collections, filter, context) {
        const sessions = this.#sessions;
        let allowed;
        if (sessions && collections.includes(sessions.collection)) {
            const scope = sessions.scope?.(context);
            if (scope) {
                const matches = sessionFilterPredicate(sessionFilterTerms(filter ?? {}));
                allowed = { [sessions.collection]: [...this.#sessionMetadata].flatMap(([path, metadata]) => sessions.chatTypes.includes(metadata.chatType) && matches(metadata) && scope(metadata) && this.#sessionIsCurrent(metadata) ? [path] : []) };
            }
            else {
                allowed = this.#allowedSessionPaths(sessions, filter);
            }
        }
        // Narrow read-only lookup: `id`/`revision` plus the metadata the scope needs, not full records.
        const extracted = collections.includes(EXTRACTED_COLLECTION)
            ? { [EXTRACTED_COLLECTION]: this.#publishedExtraction
                    ? this.#publishedScope(extractedKeys(this.#curationPath), filter).map(extractedPath) : [] } : undefined;
        const fleet = collections.includes(FLEET_COMMONS_COLLECTION)
            ? { [FLEET_COMMONS_COLLECTION]: this.#currentFleet().map(fleetCommonsPath) } : undefined;
        return extracted || fleet ? { ...allowed, ...extracted, ...fleet } : allowed;
    }
    /**
     * Applies the file-corpus update, owing its purge durably before the mutation. Returns the removed-document count the
     * caller must purge with {@link #purgeRemoved} once it leaves the operation chain.
     */
    async #updateOwingPurge(store, phases, collections, force) {
        // Sessions and extracted facts are QMD projected collections: `update()` never globs them.
        const analysisStore = store;
        const updateStart = performance.now();
        try {
            const update = await updateOwingPurge(this.#cleanupRemovedDocuments ? analysisStore.internal?.db : undefined, () => store.update({ collections: [...(collections ?? this.#indexCollections)] }));
            const changedDocuments = update.updated + update.removed;
            if ((update.indexed + changedDocuments > 0 || update.needsEmbedding > 0 || force) && analysisStore.internal) {
                this.#markAnalysisStale(analysisStore.internal.db);
            }
            return update.removed;
        }
        catch (error) {
            // QMD may commit earlier collections before a later collection fails.
            if (analysisStore.internal)
                this.#markAnalysisStale(analysisStore.internal.db);
            throw error;
        }
        finally {
            phases.updateMs = performance.now() - updateStart;
        }
    }
    /**
     * Settles the purge an attempted update owes. Runs under the index write lock but outside the operation chain, so
     * foreground searches never queue behind the purge worker. A later collection failing must not leave earlier removed
     * plaintext behind: the debt was owed before the update. The purge itself skips spawning when nothing changed, no
     * debt persists and no tombstone/orphan remains; an incomplete purge throws and keeps the debt for the next sync.
     */
    async #purgeRemoved(removedDocuments, phases) {
        if (!this.#cleanupRemovedDocuments)
            return;
        const purgeStart = performance.now();
        for (let attempt = 0;; attempt++) {
            try {
                // A retry owes no new debt: the busy attempt kept its tokens (marked compacted), so it only re-verifies the WAL.
                await this.#cleanupRemovedDocuments(removedDocuments, "superseded", attempt === 0 ? undefined : false);
                break;
            }
            catch (error) {
                // A concurrent read (cluster fetch, lex lane) outside the operation chain can briefly pin the WAL.
                const waitMs = WAL_BUSY_PURGE_RETRY_MS[attempt];
                if (waitMs === undefined || this.#closed || !walCheckpointBusy(error))
                    throw error;
                await delay(waitMs);
            }
        }
        phases.purgeMs = performance.now() - purgeStart;
    }
    /** Only background writers migrate the shared index, before their collection-scoped embed. */
    async #ensureSemanticChunking(store, signal) {
        if (!this.#embeddings || this.#storeFactory)
            return;
        const configured = store.internal.db.prepare("SELECT value FROM store_config WHERE key = 'embedding_chunk_strategy'").get();
        if (configured?.value !== "semantic")
            await this.#embed(store, { chunkStrategy: "semantic", signal });
    }
    async #embed(store, options) {
        this.#assertOpen();
        const signal = this.#lifetimeSignal(options.signal);
        signal.throwIfAborted();
        const cancellable = { ...options, signal };
        const result = await (this.#storeFactory ? store.embed(cancellable) : embedNative(store, cancellable));
        this.#recordEmbedding(result);
        const count = completedEmbeddingCount(result);
        const internal = store.internal;
        if (count && internal)
            this.#markAnalysisStale(internal.db);
        return count;
    }
    async #refreshIndexStatus(store) {
        const status = await store.getStatus();
        const collections = await store.listCollections();
        this.#files = collections.reduce((total, collection) => total + collection.active_count, 0);
        this.#dirty = (this.#embeddings && status.needsEmbedding > 0) || this.#watchCollections.size > 0;
    }
    sync(params) {
        return this.#sync({ force: params?.force });
    }
    #sync({ force, watchOnly }) {
        return this.#serializeIndexWrites(async () => {
            let watched = [];
            try {
                const phases = { updateMs: 0, purgeMs: 0, embedMs: 0 };
                let attempted = false;
                let removedDocuments = 0;
                let updated;
                try {
                    updated = await this.#enqueue(async () => {
                        watched = [...this.#watchCollections];
                        if (watchOnly && !watched.length)
                            return;
                        this.#watchCollections.clear();
                        this.#dirty = true;
                        const store = await this.#getStore();
                        const selected = watchOnly ? watched : this.#indexSources.filter(source => source.kind !== "sessions").map(source => source.collection);
                        const collections = selected.length || this.#oodaAgentId ? selected : undefined;
                        attempted = true;
                        removedDocuments = await this.#updateOwingPurge(store, phases, collections, force);
                        return { store, collections };
                    }, "sync");
                }
                finally {
                    // Even a failed update may have committed a prefix that owes this purge; sync resolves only once it certifies.
                    if (attempted)
                        await this.#purgeRemoved(removedDocuments, phases);
                }
                if (!updated)
                    return;
                const { store, collections } = updated;
                if (this.#embeddings) {
                    const start = performance.now();
                    await this.#ensureSemanticChunking(store);
                    for (const collection of collections ?? [undefined]) {
                        await this.#embed(store, { collection, force, chunkStrategy: "semantic" });
                    }
                    phases.embedMs = performance.now() - start;
                }
                await this.#enqueue(async () => {
                    await this.#refreshIndexStatus(store);
                    this.#lastSyncPhases = phases;
                }, "sync");
            }
            catch (error) {
                if (!this.#closed)
                    for (const collection of watched)
                        this.#watchCollections.add(collection);
                throw error;
            }
        });
    }
    syncSessions(force = false, onPhase, options = {}) {
        return this.#runFenced(async () => {
            options.signal?.throwIfAborted();
            const sessions = this.#sessions;
            if (!sessions)
                throw new Error('memory session sync requires a configured "sessions" corpus');
            onPhase?.("projecting");
            const state = this.#getSessionState();
            const store = await this.#getStore();
            options.signal?.throwIfAborted();
            const index = this.#sessionIndex(store, sessions.collection, options.signal);
            const synced = await syncSessionProjections({
                databasePath: sessions.databasePath,
                transcriptSource: sessions.transcriptSource,
                agentId: sessions.agentId,
                agentName: sessions.agentName,
                timezone: sessions.timezone,
                chatTypes: sessions.chatTypes,
                includeAutomation: sessions.includeAutomation,
                maxAgeDays: sessions.maxAgeDays,
                syntheticInput: sessions.syntheticInput,
                ...(sessions.transcriptLimits ? { limits: sessions.transcriptLimits } : {}),
                force,
                signal: options.signal,
                ...(options.beforeWrite ? { beforeWrite: options.beforeWrite } : {}),
                ...(options.workers ? { workers: options.workers } : {}),
                state: { manifestSource: state.manifestSource, revision: () => state.revision(), read: () => state.readManifest(), write: manifest => {
                        if (options.persist)
                            options.persist(manifest);
                        else
                            state.writeManifest(manifest);
                        this.#adoptSessionSnapshot(manifest, () => state.revision());
                    } },
                index,
                onIndexing: () => onPhase?.("indexing"),
            });
            return synced.result;
        });
    }
    /** QMD projected-collection adapter: session transcripts go straight into the index, never to disk. */
    #sessionIndex(store, collection, signal) {
        const analysis = store;
        let purged = false;
        let attemptedWrite = false;
        // Documents this batch actually withdrew (retracted or replaced away), as QMD reported them.
        let withdrawn = 0;
        // Whether every document this batch wrote kept all of its prior FTS terms (strict appends, new sessions): its purge
        // then owes only coalescable `appended` compaction. Any rewrite that may have dropped text clears it.
        let appendOnly = true;
        // Content hashes strict appends superseded (their orphans): the only orphans `appended` debt may defer compacting.
        // In memory only: after a crash the next purge cannot explain them and compacts at once.
        const explainedOrphans = new Set();
        // Only a full replace can silently hard-delete residue: its footprint, measured under its write lock.
        let replaceFootprint;
        const purge = async () => {
            if (analysis.internal) {
                await purgeWithDebt(analysis, "superseded", 0, false, { ...this.#maintenance, explainedOrphans });
            }
            explainedOrphans.clear();
            purged = true;
        };
        const priorDocument = (path) => analysis.internal?.db.prepare(`SELECT c.doc AS doc, d.hash AS hash, d.title AS title,
      d.active AS active FROM documents d LEFT JOIN content c ON c.hash = d.hash WHERE d.collection = ? AND d.path = ?`)
            .get(collection, path);
        return {
            path: this.#dbPath,
            commit: apply => this.#enqueue(apply, "session_sync", signal),
            writeBatch: apply => this.#serializeIndexWrites(async () => {
                purged = false;
                attemptedWrite = false;
                const result = await apply().catch(async (error) => {
                    // A partial or aborted mutation may already have committed; settle it before the next writer.
                    if (attemptedWrite && !purged)
                        await purge().catch(() => { });
                    throw error;
                });
                if (purged && result !== undefined)
                    await this.#refreshIndexStatus(store);
                return result;
            }, signal),
            // The batch owes `mode` (a replace or retraction: `removed`) before it mutates, then settles to what it actually did:
            // an upsert-only batch owes the superseded purge, a no-op nothing. A replace can still hard-delete pre-existing
            // residue even if its document counts don't change, which keeps it `removed` (see `projectionPurgeMode`);
            // incremental upserts and retractions report every change, so they skip the full-table footprint scans.
            mutateBatch: async (mode, apply) => {
                attemptedWrite = true;
                withdrawn = 0;
                appendOnly = true;
                replaceFootprint = undefined;
                const db = analysis.internal?.db;
                let changedDocuments;
                let failed = true;
                try {
                    changedDocuments = await mutateOwingPurge(db, mode, apply, count => count !== undefined &&
                        projectionPurgeMode({ written: count - withdrawn, withdrawn, appended: appendOnly }, replaceFootprint));
                    failed = false;
                    return changedDocuments;
                }
                finally {
                    // A thrown batch can have committed a prefix. Invalidate analysis once for either outcome.
                    if ((failed || (changedDocuments ?? 0) > 0) && analysis.internal)
                        this.#markAnalysisStale(analysis.internal.db);
                }
            },
            generation: () => store.getCollectionGeneration(collection),
            upsert: async ({ path, content, createdAt, modifiedAt }) => {
                const prior = priorDocument(path);
                const { changed: written } = await store.upsertDocument(collection, path, content, { createdAt, modifiedAt });
                if (written && appendOnly) {
                    // Compare what QMD actually stored, not the input, so the check stays exact if QMD ever normalizes bodies.
                    const next = priorDocument(path);
                    appendOnly = typeof next?.doc === "string" && (prior === undefined || typeof prior.doc === "string") &&
                        keepsEveryTerm(prior, { doc: next.doc, title: next.title });
                    if (appendOnly && prior && prior.hash !== next.hash)
                        explainedOrphans.add(prior.hash);
                }
                return written;
            },
            retract: async (path) => {
                const { deactivated } = await store.retractDocument(collection, path);
                if (deactivated)
                    withdrawn += 1;
                return deactivated;
            },
            replace: async (documents, signal, expectedGeneration) => {
                // `cleanup: true` may retract (and hard-delete) anything outside `documents`: owe the full purge first.
                const replace = async () => {
                    const result = await store.syncProjectedCollection(collection, documents, { cleanup: true, embed: false, signal });
                    withdrawn += result.retracted;
                    return { changed: result.upserted + result.retracted, generation: result.generation };
                };
                const db = analysis.internal?.db;
                if (!db)
                    return replace();
                // QMD 3.3.1's document-only replace executes synchronously on this connection;
                // its nested transaction is a savepoint under our write lock. No model work here.
                db.exec("BEGIN IMMEDIATE");
                try {
                    const generation = db.prepare("SELECT generation FROM collection_generations WHERE collection = ?")
                        .get(collection)?.generation ?? 0;
                    if (generation !== expectedGeneration) {
                        db.exec("ROLLBACK");
                        return;
                    }
                    const before = projectionFootprint(db);
                    const result = await replace();
                    replaceFootprint = { before, after: projectionFootprint(db) };
                    db.exec("COMMIT");
                    return result;
                }
                catch (error) {
                    try {
                        db.exec("ROLLBACK");
                    }
                    catch { /* SQLite may have rolled back already. */ }
                    throw error;
                }
            },
            activePaths: async () => {
                if (!analysis.internal)
                    throw new Error("memory session reconcile requires QMD's internal store");
                return analysis.internal.getActiveDocumentPaths(collection);
            },
            embed: async (options = {}) => {
                await purge();
                // The purge awaited a worker: re-check the lease fence, cancellation and manager state immediately before
                // mutating the index, so a lost lease, an aborted run or a concurrent close() never embeds.
                options.fence?.();
                options.signal?.throwIfAborted();
                this.#assertOpen();
                if (!this.#embeddings)
                    return 0;
                await this.#ensureSemanticChunking(store, options.signal);
                options.fence?.();
                return this.#embed(store, { collection, chunkStrategy: "semantic", signal: options.signal });
            },
            ready: async () => !this.#embeddings || (await store.getStatus()).needsEmbedding === 0,
        };
    }
    /** Trusted corpus name behind a native QMD collection id (`source-…`); skills and unknown ids are `undefined`. */
    corpusForCollection(collection) {
        if (collection === EXTRACTED_COLLECTION)
            return this.#publishedExtraction ? "extracted" : undefined;
        if (collection === FLEET_COMMONS_COLLECTION)
            return this.#fleetCommons ? "fleet" : undefined;
        const source = this.#sources.get(collection);
        return source && source.kind !== "skills" ? source.corpus : undefined;
    }
    /**
     * Runs the external HDBSCAN worker OUTSIDE `#operationChain`: only the short preflight and the result read are
     * queued, so foreground `memory_search` / Memory Whisperer turns never wait behind a minutes-long child process.
     * Concurrent reclusters still run one at a time (`#reclusterInFlight`), and `close()` waits for a running worker.
     * Input that changed while the worker ran (a sync marked analysis stale) leaves the new run marked stale too.
     */
    recluster(options, callerSignal) {
        if (this.#closed)
            return Promise.reject(new Error(MANAGER_CLOSED_ERROR));
        const signal = this.#lifetimeSignal(callerSignal);
        const run = () => this.#runFenced(async () => {
            // Analysis needs the completed vectors, unlike a foreground search.
            if (this.#indexWriteChain)
                await abortable(this.#indexWriteChain, signal);
            signal.throwIfAborted();
            const prepared = await this.#enqueue(async () => {
                if (!this.#analysisExecutable) {
                    throw new Error("Memory analysis is unavailable: configure analysis.executable with an absolute worker path");
                }
                signal.throwIfAborted();
                const store = await this.#getAnalysisStore();
                const status = await store.getStatus();
                if (status.needsEmbedding > 0) {
                    throw new Error(`Memory analysis requires an up-to-date QMD vector index: ${status.needsEmbedding} chunks need embedding. ` +
                        "Run memory sync and retry memory_recluster after embedding finishes.");
                }
                return {
                    executable: this.#analysisExecutable,
                    previousRunId: latestAnalysisRunId(store.internal.db),
                    epoch: this.#analysisInputEpoch,
                };
            }, "analysis", signal);
            signal.throwIfAborted();
            await this.#analysisRunner({
                executable: prepared.executable,
                dbPath: this.#dbPath,
                collections: this.#indexCollections,
                options,
                signal,
            });
            return this.#enqueue(async () => {
                const db = (await this.#getAnalysisStore()).internal.db;
                const summary = readAnalysisSummary(db);
                if (!summary || summary.runId === prepared.previousRunId || summary.stale) {
                    throw new Error("Memory analysis worker did not produce a new complete analysis run");
                }
                if (this.#analysisInputEpoch === prepared.epoch)
                    return summary;
                // The index moved under the worker: keep the run, but never present it as current.
                markMemoryAnalysisStale(db);
                return readAnalysisSummary(db) ?? summary;
            }, "analysis", signal);
        });
        const result = (this.#reclusterInFlight ?? Promise.resolve()).then(run, run);
        this.#reclusterInFlight = result.then(() => undefined, () => undefined);
        return abortable(result, signal);
    }
    #clusterSummaryInPolicy(holders, sessions, summary) {
        if (!summary.preview)
            return summary;
        const readable = holders.all(summary.preview.hash)
            .some(row => row.collection !== sessions.collection || sessionPathAllowed(sessions, row.path));
        if (!readable) {
            const { preview: _omitted, ...rest } = summary;
            return rest;
        }
        const sourcePaths = summary.preview.sourcePaths.filter(path => sessionUriAllowed(sessions, path));
        return { ...summary, preview: { ...summary.preview, sourcePaths } };
    }
    listClusters(limit, offset) {
        return this.#enqueue(async () => {
            const db = (await this.#getAnalysisStore()).internal.db;
            this.#refreshSessionMetadata();
            const sessions = this.#clusterSessionPolicy();
            return readSnapshot(db, () => {
                const list = readClusters(db, limit, offset);
                if (!sessions)
                    return list;
                const holders = db.prepare("SELECT collection, path FROM documents WHERE hash = ? AND active = 1");
                return {
                    ...list,
                    clusters: list.clusters.map(cluster => this.#clusterSummaryInPolicy(holders, sessions, cluster)),
                    ...(list.noise ? { noise: this.#clusterSummaryInPolicy(holders, sessions, list.noise) } : {}),
                };
            });
        }, "list_clusters");
    }
    reviewClaim(params) {
        return this.#review(params.signal, context => reviewIndexedClaim({ ...params, ...context, sources: this.#reviewSources(params.corpora) }));
    }
    reviewCluster(params) {
        return this.#review(params.signal, context => reviewClusterIngestion({ ...params, ...context, sources: this.#reviewSources(params.corpora) }));
    }
    async #review(callerSignal, run) {
        const signal = this.#lifetimeSignal(callerSignal);
        signal.throwIfAborted();
        const store = await abortable(this.#enqueue(async () => {
            signal.throwIfAborted();
            const store = await this.#getAnalysisStore();
            signal.throwIfAborted();
            return store;
        }, "review"), signal);
        const read = (work) => {
            signal.throwIfAborted();
            return abortable(this.#enqueue(async () => {
                signal.throwIfAborted();
                return work();
            }, "review"), signal);
        };
        // Only the synchronous evidence snapshot and freshness check enter the queue.
        // Closing aborts inference and prevents any late response from touching the DB.
        signal.throwIfAborted();
        return abortable(run({ db: store.internal.db, signal, read }), signal);
    }
    fetchCluster(params) {
        const inline = () => this.#enqueue(async () => {
            const db = (await this.#getAnalysisStore()).internal.db;
            this.#refreshSessionMetadata();
            const sessions = this.#clusterSessionPolicy();
            const request = {
                ...params,
                sessionCollections: this.#indexSources.filter(source => source.kind === "sessions").map(source => source.collection),
                maxDuplicateGroups: this.#maxDuplicateGroups,
                ...(sessions ? { sessions: { ...sessions, chatTypes: [...sessions.chatTypes] } } : {}),
            };
            return this.#applyClusterInspection(params, inspectCluster(db, request, this.#getCuration().annotations()));
        }, "fetch_cluster");
        if (this.#storeFactory || this.#dbPath === ":memory:")
            return inline();
        return this.#runFenced(async () => {
            // Wait for prior index/analysis commits without blocking subsequent live searches in #operationChain.
            await this.#operationChain;
            this.#assertOpen();
            await this.#getAnalysisStore();
            this.#refreshSessionMetadata();
            const request = {
                ...params,
                sessionCollections: this.#indexSources.filter(source => source.kind === "sessions").map(source => source.collection),
                maxDuplicateGroups: this.#maxDuplicateGroups,
            };
            const maxWorkerAttempts = 3;
            let inspected;
            for (let attempt = 0; attempt < maxWorkerAttempts; attempt++) {
                const sessions = this.#clusterSessionPolicy();
                request.sessions = sessions && { ...sessions, chatTypes: [...sessions.chatTypes] };
                const candidate = await this.#readClusterOnWorker(request);
                this.#assertOpen();
                if (!request.sessions) {
                    inspected = candidate;
                    break;
                }
                // A manifest write or policy change during the worker read invalidates both its page and its task proposals.
                this.#refreshSessionMetadata();
                if (request.sessions.pathOverrides === this.#sessionPathOverrides && request.sessions.collection === this.#sessions?.collection &&
                    JSON.stringify(request.sessions.chatTypes) === JSON.stringify(this.#sessions.chatTypes)) {
                    inspected = candidate;
                    break;
                }
            }
            if (!inspected)
                return inline();
            return this.#applyClusterInspection(params, inspected);
        });
    }
    /**
     * Hold one caller-scoped warm `cluster-read-worker` across a multi-cluster pass (e.g. Steward Crystals) instead of
     * spawning and tearing down a fresh worker thread on every `fetchCluster` page. Scoped via `AsyncLocalStorage` and
     * FIFO-serialized so concurrent callers (such as agent cluster tools) never collide on the leased worker.
     */
    async withClusterReader(fn) {
        if (this.#clusterReaderLease.getStore())
            return fn();
        const lease = { queue: Promise.resolve(), closed: false };
        try {
            return await this.#clusterReaderLease.run(lease, fn);
        }
        finally {
            lease.closed = true;
            await lease.queue.catch(() => { });
            const reader = lease.reader;
            lease.reader = undefined;
            if (reader)
                await reader.close();
        }
    }
    #applyClusterInspection(params, inspected) {
        const { detail, duplicates, locations } = inspected;
        const ambiguousTasks = [];
        if (params.sort === "date_asc" || params.sort === "date_desc") {
            for (const member of detail.members ?? []) {
                if (member.eventTime !== null)
                    continue;
                const safe = parseSafeVirtualPath(member.eventTimeSource, this.#sources);
                if (!safe)
                    continue;
                ambiguousTasks.push({
                    type: "ambiguous_event_time",
                    corpus: safe.source.corpus,
                    collection: safe.source.collection,
                    path: safe.relativePath,
                    reason: "cluster chronology has no reliable event time",
                    contentFingerprint: member.contentFingerprint,
                    detail: "Inspect the document and relevant evidence; annotate a date only when one can be supported.",
                });
            }
        }
        const duplicateTasks = [];
        for (const row of duplicates) {
            const source = this.#sources.get(row.collection);
            if (!source || source.kind === "sessions")
                continue;
            duplicateTasks.push({
                type: "exact_duplicate",
                corpus: source.corpus,
                collection: row.collection,
                path: row.path,
                reason: "exact chunk content repeats in this source document",
                contentFingerprint: row.content_fingerprint,
                detail: `${row.occurrence_count} exact duplicate occurrence${row.occurrence_count === 1 ? "" : "s"}. ` +
                    "Review the source and propose cleanup only if repetition is accidental.",
            });
        }
        if (locations.length || ambiguousTasks.length || duplicateTasks.length) {
            const curation = this.#getCuration();
            curation.inTransaction(() => {
                for (const location of locations)
                    curation.updateAnnotationLocation(location);
                for (const task of ambiguousTasks)
                    curation.addTask(task);
                for (const task of duplicateTasks)
                    curation.addTask(task);
            });
        }
        return detail;
    }
    async #readClusterOnWorker(request) {
        // Always snapshot annotations via node:sqlite here; never open unblock-memory.sqlite with better-sqlite3 in the worker.
        const annotations = this.#getCuration().annotations();
        const lease = this.#clusterReaderLease.getStore();
        if (lease && !lease.closed) {
            const run = async () => {
                const active = lease.reader ??= openWorkerReader(resolveWorkerSpec(new URL("./cluster-read-worker.ts", import.meta.url)), { workerData: { dbPath: this.#dbPath }, tracker: this.#clusterWorkers, closeOnFence: true });
                try {
                    return await active.request({ ...request, annotations });
                }
                catch (error) {
                    if (lease.reader === active)
                        lease.reader = undefined;
                    await active.close().catch(() => { });
                    throw error;
                }
            };
            const result = lease.queue.then(run, run);
            lease.queue = result.then(() => undefined, () => undefined);
            return result;
        }
        const reader = openWorkerReader(resolveWorkerSpec(new URL("./cluster-read-worker.ts", import.meta.url)), { workerData: { dbPath: this.#dbPath }, tracker: this.#clusterWorkers, closeOnFence: true });
        try {
            return await reader.request({ ...request, annotations });
        }
        finally {
            await reader.close();
        }
    }
    async listMaintenanceTasks(params = {}) {
        return this.#runFenced(async () => {
            await this.#operationChain;
            const tasks = this.#getCuration().listTasks(params);
            if (!tasks.some(task => task.type === "quality_review"))
                return tasks;
            const store = await this.#getAnalysisStore();
            const fingerprints = new Map();
            return tasks.map(task => ({ ...task, indexPresence: qualityTaskPresence(store.internal.db, task, fingerprints) }));
        });
    }
    async auditQuality(params) {
        if (this.#qualityAuditRunning)
            return { status: "busy" };
        this.#qualityAuditRunning = true;
        try {
            if (this.#operationChain)
                await abortable(this.#operationChain, params.signal);
            params.signal.throwIfAborted();
            const store = await this.#getAnalysisStore();
            params.signal.throwIfAborted();
            if (this.#closed)
                return { status: "unavailable" };
            return await auditQualityPage({
                ...params, db: store.internal.db, curation: this.#getCuration(),
                sources: [...this.#sources.values()].filter(source => source.kind !== "skills" && params.corpora.includes(source.corpus)),
                isActive: () => !this.#closed,
            });
        }
        finally {
            this.#qualityAuditRunning = false;
        }
    }
    recordMaintenanceTaskFailure(params) {
        return this.#getCuration().recordTaskFailure(params);
    }
    updateMaintenanceTask(params) {
        return this.#getCuration().updateTask(params);
    }
    #getCuration() {
        this.#assertOpen();
        this.#curation ??= new CurationStore(this.#curationPath);
        return this.#curation;
    }
    async #getAnalysisStore() {
        const store = await this.#getStore();
        if (!("internal" in store))
            throw new Error("Memory analysis requires the QMD SQLite store");
        return store;
    }
    #markAnalysisStale(db) {
        this.#analysisInputEpoch += 1;
        markMemoryAnalysisStale(db);
    }
    #enqueue(run, opName = "operation", signal, timings) {
        if (this.#closed)
            return Promise.reject(new Error(MANAGER_CLOSED_ERROR));
        if (signal?.aborted)
            return Promise.reject(signal.reason);
        const predecessor = this.#queueHolder ?? this.#queueTail;
        if (timings && predecessor)
            timings.queueHolder = predecessor;
        this.#queueTail = opName;
        const guardedRun = async () => {
            this.#assertOpen();
            signal?.throwIfAborted();
            this.#queueHolder = opName;
            try {
                return await run();
            }
            finally {
                this.#queueHolder = undefined;
            }
        };
        const previous = this.#operationChain ?? Promise.resolve();
        const result = (signal ? abortable(previous, signal) : previous).then(guardedRun);
        // Cancelling admission must not let the next caller overtake the still-running predecessor.
        const settled = Promise.allSettled([previous, result]).then(() => {
            if (this.#operationChain === settled)
                this.#queueTail = undefined;
        });
        this.#operationChain = settled;
        return result;
    }
    #serializeIndexWrites(run, signal) {
        if (signal?.aborted)
            return Promise.reject(signal.reason);
        const previous = this.#indexWriteChain ?? Promise.resolve();
        let started = false;
        const guarded = () => {
            this.#assertOpen();
            signal?.throwIfAborted();
            started = true;
            return run();
        };
        const result = (signal ? abortable(previous, signal) : previous).then(guarded);
        this.#indexWriteChain = result.then(() => undefined, () => (started ? undefined : previous));
        return result;
    }
    async search(query, opts) {
        const started = performance.now();
        const operation = "vector";
        let results;
        try {
            results = this.#freshFleetHits(await this.#search(query, opts));
        }
        catch (error) {
            this.#retrievalTelemetry.record(operation, { elapsedMs: performance.now() - started,
                outcome: opts?.signal?.aborted ? "cancelled" : "failed" });
            throw error;
        }
        this.#retrievalTelemetry.record(operation, { elapsedMs: performance.now() - started,
            outcome: results.length ? "ok" : "empty", results: results.length,
            contextChars: results.reduce((sum, hit) => sum + hit.snippet.length, 0) });
        return results;
    }
    async #search(query, opts) {
        return this.#runFenced(async () => {
            if (opts?.sources && !opts.sources.includes("memory"))
                return [];
            if (this.#sources.size === 0)
                return [];
            const collections = this.#recallCollections(opts?.corpora, opts?.requestContext);
            if (!collections.length)
                return [];
            opts?.signal?.throwIfAborted();
            if (this.#operationChain)
                await abortable(this.#operationChain, opts?.signal);
            const sessions = this.#sessions;
            opts?.signal?.throwIfAborted();
            if (sessions && collections.includes(sessions.collection)) {
                this.#refreshSessionMetadata();
            }
            const store = await this.#getStore();
            opts?.signal?.throwIfAborted();
            const allowedPaths = this.#allowedPaths(collections, opts?.sessionFilter, opts?.requestContext);
            if (!this.#embeddings) {
                const native = store;
                const hits = await discoverLaneCandidates(native, query, collections, "lex", { signal: opts?.signal,
                    allowedPaths, candidatesPerLane: opts?.maxResults ?? 5 });
                return this.#renderSearchHits(hits.map(hit => ({
                    ...hit, chunkPos: hit.bestChunkPos, chunkLen: hit.bestChunk.length, displayPath: hit.file, score: hit.bm25?.score ?? 0,
                })), store, opts);
            }
            const limit = opts?.maxResults ?? 5, minScore = opts?.minScore ?? 0.3;
            const hits = this.#vectorDbPath
                ? (await scanQueryVector(store, this.#vectorDbPath, query, limit, collections, { allowedPaths, signal: opts?.signal })).filter(hit => hit.score >= minScore)
                    .map(({ filepath: file, displayPath, body = "", chunkPos = 0, chunkLen = 0, score, ref, modifiedAt }) => ({ file, displayPath, body, bestChunk: body.slice(chunkPos, chunkPos + chunkLen), chunkPos, chunkLen, score, ref,
                    ...(modifiedAt ? { modifiedAt } : {}) }))
                : await store.vsearch(query, { collection: collections, limit, minScore, allowedPaths, expand: false });
            opts?.signal?.throwIfAborted();
            return this.#renderSearchHits(hits, store, opts);
        });
    }
    /** Shared discovery: exact trained recipe, scoped before either retrieval lane. */
    async searchCandidates(queries, opts) {
        const [result] = await this.#searchCandidateJob([queries], opts, true);
        if (result.status === "rejected")
            throw result.reason;
        return this.#freshFleetHits(result.value);
    }
    /**
     * Multi-topic discovery in ONE serialized job: one queue slot behind background indexing, one metadata refresh
     * and store setup, then each topic's lanes in order. A failed topic settles alone; cancellation fails the job.
     */
    async searchCandidateTopics(topics, opts) {
        return (await this.#searchCandidateJob(topics, opts, false)).map(result => result.status === "fulfilled" ? { status: "fulfilled", value: this.#freshFleetHits(result.value) } : result);
    }
    async #searchCandidateJob(topics, opts, rethrow) {
        const { timings, signal } = opts;
        if (timings) {
            timings.topicsPlanned = topics.length;
            timings.topicsCompleted = 0;
        }
        const endQueueWait = startTiming("queueWaitMs", timings, signal);
        try {
            return await this.#enqueue(async () => {
                endQueueWait();
                opts.signal?.throwIfAborted();
                const collections = this.#recallCollections(opts.corpora, opts.requestContext);
                if (!collections.length) {
                    if (timings)
                        timings.topicsCompleted = topics.length;
                    return topics.map(() => ({ status: "fulfilled", value: [] }));
                }
                const allowedPaths = await timeStage("metadataMs", timings, signal, async () => {
                    if (this.#sessions && collections.includes(this.#sessions.collection)) {
                        const reloaded = this.#refreshSessionMetadata();
                        if (timings && !signal?.aborted)
                            timings.metadataReloads = Number(reloaded);
                    }
                    return this.#allowedPaths(collections, opts.sessionFilter, opts.requestContext);
                });
                const store = await timeStage("storeSetupMs", timings, signal, () => this.#getAnalysisStore());
                const settled = [];
                const documents = new Map();
                for (const [index, queries] of topics.entries()) {
                    opts.signal?.throwIfAborted();
                    if (index > 0 && (opts.judgmentSignal?.aborted ||
                        (opts.turnDeadlineAt !== undefined && performance.now() >= opts.turnDeadlineAt)))
                        break;
                    if (timings)
                        timings.activeTopicIndex = index;
                    try {
                        settled.push({ status: "fulfilled", value: await this.#discoverCandidates(store, queries, collections, allowedPaths, opts, documents) });
                    }
                    catch (reason) {
                        if (rethrow || signal?.aborted)
                            throw reason;
                        settled.push({ status: "rejected", reason });
                    }
                    finally {
                        if (timings && !signal?.aborted) {
                            timings.topicsCompleted = index + 1;
                            delete timings.activeTopicIndex;
                        }
                    }
                    signal?.throwIfAborted();
                }
                return settled;
            }, "search", signal, timings);
        }
        finally {
            endQueueWait();
        }
    }
    #recallCollections(corpora, context) {
        const collections = this.#collectionNames(corpora);
        return !this.#legacyRecall || this.#legacyRecall(context) ? collections :
            collections.filter(name => this.#sources.get(name)?.kind !== "legacy");
    }
    async #discoverCandidates(store, queries, collections, allowedPaths, opts, documents) {
        const { timings, signal } = opts;
        const RRF_K = 60;
        const hits = new Map();
        const laneOptions = { signal, allowedPaths,
            ...(this.#candidatesPerLane !== undefined ? { candidatesPerLane: this.#candidatesPerLane } : {}) };
        const trace = vectorTrace(timings, signal);
        // File-backed worker path: start the vec query embedding (model threads) before the synchronous BM25 scan so the two
        // overlap. Lanes still merge lex-then-vec, so RRF scores and tie-breaking match the sequential order. `vectorMs`
        // spans from the embedding's start, so its stage parts (embedding + worker scan) never exceed it.
        const overlapped = this.#embeddings && this.#vectorDbPath !== undefined;
        let endVector;
        let queryEmbedding;
        if (overlapped) {
            signal?.throwIfAborted();
            // An invalid lex query rejects before the embedding can load or invoke the model.
            validateLaneQuery(queries.lex, "lex");
            endVector = startTiming("vectorMs", timings, signal);
            queryEmbedding = startQueryEmbedding(store, queries.vec, { ...laneOptions, trace });
            // Let the embedding reach the model before BM25 holds this thread.
            await new Promise(resolve => setImmediate(resolve));
        }
        try {
            // Serialize native QMD work. Cancellation prevents further queries/collections.
            for (const lane of ["lex", "vec"]) {
                if (lane === "vec" && !this.#embeddings)
                    continue;
                opts.signal?.throwIfAborted();
                let candidates;
                if (timings)
                    timings.activeLane = lane;
                const discover = () => discoverLaneCandidates(store, queries[lane], collections, lane, { ...laneOptions,
                    ...(lane === "vec" ? { vectorDbPath: this.#vectorDbPath, trace, queryEmbedding } : {}) });
                try {
                    candidates = lane === "vec" && endVector ? await discover().finally(endVector)
                        : await timeStage(lane === "lex" ? "bm25Ms" : "vectorMs", timings, signal, discover);
                }
                finally {
                    if (timings && !signal?.aborted)
                        delete timings.activeLane;
                    if (lane === "vec" && timings?.vectorMs !== undefined) {
                        timings.vectorOtherMs = unaccounted(timings.vectorMs, timings, vectorParts);
                    }
                }
                for (const [index, hit] of candidates.entries()) {
                    const rank = hit.bm25?.rank ?? hit.vector?.rank ?? index + 1;
                    const contribution = 1 / (RRF_K + rank);
                    const { ref } = hit;
                    const key = JSON.stringify(ref
                        ? [hit.file, ref.docHash, ref.chunkPos, ref.chunkLen]
                        : [hit.file, hit.bestChunkPos, hit.bestChunk.trim()]);
                    const existing = hits.get(key);
                    if (existing) {
                        existing.rrfScore += contribution;
                        existing.topRank = Math.min(existing.topRank, rank);
                        if (ref && ref.seq !== null && existing.hit.ref?.seq === null)
                            existing.hit.ref = ref;
                        if (!existing.hit.modifiedAt && hit.modifiedAt)
                            existing.hit.modifiedAt = hit.modifiedAt;
                    }
                    else {
                        hits.set(key, {
                            hit: { file: hit.file, body: hit.body, bestChunk: hit.bestChunk,
                                chunkPos: hit.bestChunkPos, chunkLen: hit.bestChunk.length, displayPath: hit.file, score: 0, ref,
                                ...(hit.modifiedAt ? { modifiedAt: hit.modifiedAt } : {}) },
                            rrfScore: contribution,
                            topRank: rank,
                        });
                    }
                }
            }
        }
        finally {
            // A failed lex lane or abort still freezes the embedding time already spent, then settles the orphaned embedding
            // inside this queue slot so close() never disposes the model under it.
            endVector?.();
            await queryEmbedding?.catch(() => undefined);
        }
        // Passage-level RRF (k=60) with QMD's top-rank bonuses so rank-1 single-lane
        // hits compete cleanly alongside dual-lane matches before any candidate cap.
        const fused = [...hits.values()].map(entry => ({
            ...entry.hit,
            score: entry.rrfScore + (entry.topRank === 1 ? 0.05 : entry.topRank <= 3 ? 0.02 : 0),
        })).sort((a, b) => b.score - a.score);
        opts.signal?.throwIfAborted();
        return timeStage("passageMs", timings, signal, () => this.#renderSearchHits(fused, store, opts, true, documents));
    }
    async #renderSearchHits(hits, store, opts, whisperer = false, documents = new Map()) {
        const tokenizer = this.#embeddings ? store.internal?.llm : undefined;
        const results = [];
        const current = new Map(this.#currentExtracted(hits.map(hit => hit.file), opts?.sessionFilter).map(r => [extractedUri(r), r]));
        const fleet = new Map(hits.some(hit => hit.file.startsWith(FLEET_COMMONS_PREFIX))
            ? this.#currentFleet().map(entry => [fleetCommonsUri(entry), entry]) : []);
        const matchesSession = opts?.sessionFilter && sessionFilterPredicate(sessionFilterTerms(opts.sessionFilter));
        const scope = this.#sessions?.scope?.(opts?.requestContext);
        const sessionPrefix = this.#sessions && `qmd://${this.#sessions.collection}/`;
        const checkSessions = !whisperer && sessionPrefix && hits.some(hit => hit.file.startsWith(sessionPrefix));
        if (checkSessions)
            this.#refreshSessionMetadata();
        for (const hit of hits) {
            opts?.signal?.throwIfAborted();
            // Proactive hints must retain the entire matched chunk, even when expanded
            // turn/message context exceeds their budget. Ordinary search is unchanged.
            // Fleet Commons passages are bounded to the budget by renderFleetHit instead.
            const uri = parseQmdUri(hit.file);
            if (uri?.collection !== FLEET_COMMONS_COLLECTION && hit.bestChunk.length > (opts?.maxSnippetChars ?? Infinity))
                continue;
            const { ref } = hit;
            const locator = this.#trackRecallLocators ? {
                docHash: ref?.docHash,
                qmdSeq: ref?.seq ?? undefined,
                chunkPos: ref?.chunkPos ?? hit.chunkPos,
                chunkLen: ref?.chunkLen ?? hit.chunkLen,
            } : undefined;
            if (uri?.collection === EXTRACTED_COLLECTION) {
                const item = renderExtractedHit(hit, current.get(hit.file), locator, opts?.maxSnippetChars);
                if (item)
                    results.push(item);
                continue;
            }
            if (uri?.collection === FLEET_COMMONS_COLLECTION) {
                const item = renderFleetHit(hit, fleet.get(hit.file), locator, opts?.maxSnippetChars);
                if (item)
                    results.push(item);
                continue;
            }
            const source = uri ? this.#sources.get(uri.collection) : undefined;
            if (!uri || !source?.corpus)
                continue;
            const session = source.kind === "sessions" ? this.#sessionMetadata.get(uri.relativePath) : undefined;
            let document = documents.get(hit.file);
            if (!document || document.body !== hit.body || document.session !== session) {
                const hash = source.kind === "sessions" ? projectionHash(hit.body) : ref?.docHash;
                const projection = session && this.#sessionManifest?.sessions[session.sessionId];
                const messages = source.kind === "sessions"
                    ? (projection?.projectionHash === hash ? projection?.messages : undefined) ?? parseSessionMessageSpans(hit.body) : undefined;
                const loggie = source.kind === "sessions" && (session?.provider?.toLowerCase() ?? uri.relativePath.split("/", 1)[0]) === "loggie";
                document = { body: hit.body, hash, lines: indexPassageLines(hit.body), session, messages,
                    ...(loggie ? { meeting: indexMeetingPassages(hit.body) } : {}) };
                documents.set(hit.file, document);
            }
            if (source.kind === "sessions") {
                const hash = document.hash;
                if (!session || !hash || (ref && ref.docHash !== hash) ||
                    !this.#sessionProjectionMatches(uri.relativePath, session, hash) ||
                    (matchesSession && !matchesSession(session)) || (scope && !scope(session)))
                    continue;
            }
            const item = await this.#renderIndexedHit(hit, source, uri.relativePath, document, locator, {
                tokenizer, maxSnippetChars: opts?.maxSnippetChars, whisperer,
            });
            if (item)
                results.push(item);
        }
        // Expansion above can yield; do not hand off a transcript revoked during token counting.
        if (checkSessions)
            this.#refreshSessionMetadata();
        const hasActiveHash = checkSessions ? this.#prepareActiveHashCheck(store) : undefined;
        const finalPaths = new Set(this.#currentExtracted(results.map(hit => hit.path), opts?.sessionFilter).map(extractedUri));
        return results.filter(hit => {
            if (hit.path.startsWith(EXTRACTED_PREFIX))
                return finalPaths.has(hit.path);
            if (!checkSessions || hit.corpus !== "sessions")
                return true;
            const uri = parseQmdUri(hit.path);
            return !!uri && !!hit.session && this.#isActiveSessionDocument(uri.collection, uri.relativePath, hit[SESSION_HIT_HASH], hasActiveHash, {
                expected: hit.session,
                scope,
                matchesSession,
            });
        });
    }
    async #renderIndexedHit(hit, source, relativePath, document, locator, { tokenizer, maxSnippetChars, whisperer }) {
        const { corpus } = source;
        const { session, messages } = document;
        const contextSpan = messages ? sessionContextSpans(hit.body, hit.chunkPos, messages) : undefined;
        const messageTimestamp = contextSpan?.message.timestamp;
        const messageTimestampMs = contextSpan?.message.timestampMs;
        const selected = whisperer ? await renderMemoryPassage(hit, messages ? document : undefined)
            : corpus === "sessions" && this.#sessions && tokenizer
                ? await expandSessionSearchHit(hit, this.#sessions.maxExpandedTokens, (text) => tokenizer.countTokens(text), maxSnippetChars, document)
                : { text: hit.bestChunk, position: hit.chunkPos };
        if (!selected?.text)
            return;
        const span = document.lines(selected.position, selected.sourceText ?? selected.text);
        const item = {
            path: hit.file,
            ...span,
            score: hit.score,
            vectorScore: hit.score,
            snippet: selected.text,
            ...(messages ? { sessionMessages: sessionSnippetMessages(hit.body, selected, messages, this.#sessions) } : {}),
            source: "memory",
            corpus,
            ...(session ? { session } : {}),
            ...(corpus === "sessions" ? { [SESSION_HIT_HASH]: document.hash ?? projectionHash(document.body) } : {}),
            ...(messageTimestamp ? { messageTimestamp } : {}),
            ...(hit.modifiedAt ? { modifiedAt: hit.modifiedAt } : {}),
            citation: `${hit.displayPath}#L${span.startLine}-L${span.endLine}`,
        };
        if (locator) {
            const isMemoryDateSource = corpus !== "sessions" && (corpus === "memory" || basename(source.root) === "memory" || /(?:^|\/)memory\//u.test(relativePath));
            const fileDateMs = isMemoryDateSource && relativePath ? parseDailyFilenameDateMs(relativePath) : undefined;
            item.locator = {
                ...locator,
                rawLeafId: memoryPassageId(hit.bestChunk),
                observedAtMs: messageTimestampMs ?? fileDateMs,
                observedAtBasis: messageTimestampMs !== undefined
                    ? "session_message"
                    : fileDateMs !== undefined
                        ? "filename_date"
                        : "unknown",
            };
        }
        return item;
    }
    async listSkills() {
        return this.#getSkillCatalog().map((entry) => ({ ...entry }));
    }
    skillAliases(canonicalPath) {
        this.#getSkillCatalog();
        return this.#skillCatalog?.aliases.get(canonicalPath) ?? [];
    }
    #getSkillCatalog() {
        this.#assertOpen();
        if (!this.#hasSkills)
            return [];
        this.#startWatcher();
        if (!this.#skillCatalog) {
            const byName = new Map();
            const aliases = new Map();
            for (const source of this.#sources.values()) {
                if (source.kind !== "skills")
                    continue;
                for (const entry of readSkillSource(source)) {
                    const canonical = resolveConfiguredSkillPath(this.#workspaceDir, entry.path, [source]);
                    if (!canonical)
                        continue;
                    if (canonical !== entry.path) {
                        const paths = aliases.get(canonical);
                        if (paths)
                            paths.push(entry.path);
                        else
                            aliases.set(canonical, [entry.path]);
                    }
                    const key = entry.name.toLowerCase();
                    if (!byName.has(key))
                        byName.set(key, { ...entry, canonicalPath: canonical });
                }
            }
            // Resolved once per catalog build, so per-turn consumers skip realpath/stat/glob work for every skill.
            const entries = [...byName.values()];
            const catalogRevision = skillCatalogRevision(entries.map(entry => [entry.canonicalPath, entry]));
            this.#skillCatalog = { entries: entries.map(entry => ({ ...entry, catalogRevision })), aliases };
        }
        return this.#skillCatalog.entries;
    }
    #searchSkillsLexical(catalog, query, minScore, limit, signal) {
        const words = (text) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
        const queryWords = words(query), terms = new Set(queryWords);
        if (!terms.size)
            return [];
        const phrase = ` ${queryWords.join(" ")} `;
        return catalog.flatMap(skill => {
            signal?.throwIfAborted();
            const name = words(skill.name).join(" ");
            const description = new Set(words(skill.description));
            const shared = [...description].filter(word => terms.has(word)).length;
            const score = name && phrase.includes(` ${name} `) ? 1 : shared
                ? shared / Math.sqrt(description.size * terms.size) : 0;
            return score > 0 && score >= minScore ? [{ ...skill, score }] : [];
        }).sort((left, right) => right.score - left.score).slice(0, limit || Infinity);
    }
    #ensureSkillEmbeddings(llm, formatDocForEmbedding) {
        let skillIndex = this.#skillIndex;
        const indexed = this.#skillEmbeddings, retryAfter = this.#skillRetryAfter;
        const missing = skillIndex ? [] : this.#getSkillCatalog().filter(skill => !indexed.has(skill.name) && (retryAfter.get(skill.name) ?? 0) <= Date.now());
        if (missing.length) {
            const pending = (async () => {
                try {
                    const embeddings = await llm.embedBatch(missing.map(candidate => formatDocForEmbedding(candidate.description, candidate.name, llm.embedModelName)));
                    missing.forEach((candidate, index) => {
                        const embedding = embeddings[index]?.embedding;
                        if (embedding?.length) {
                            indexed.set(candidate.name, { ...candidate, score: 0, embedding });
                            retryAfter.delete(candidate.name);
                        }
                    });
                }
                catch (error) {
                    if (!indexed.size)
                        throw error;
                }
                finally {
                    const retryAt = Date.now() + SKILL_EMBED_RETRY_MS;
                    for (const candidate of missing)
                        if (!indexed.has(candidate.name))
                            retryAfter.set(candidate.name, retryAt);
                }
                return [...indexed.values()];
            })();
            skillIndex = pending.finally(() => {
                if (this.#skillIndex === skillIndex)
                    this.#skillIndex = undefined;
            });
            this.#skillIndex = skillIndex;
            // The query/caller may leave before the shared catalog batch settles.
            const settled = skillIndex.then(() => undefined, () => undefined);
            this.#skillBatches.add(settled);
            void settled.then(() => this.#skillBatches.delete(settled));
        }
        return skillIndex;
    }
    async searchSkills(query, minScore, limit, signal) {
        return abortable(this.#runFenced(async () => {
            signal?.throwIfAborted();
            const catalog = this.#getSkillCatalog();
            if (!catalog.length)
                return [];
            if (!this.#embeddings)
                return this.#searchSkillsLexical(catalog, query, minScore, limit, signal);
            await abortable(this.#operationChain ?? Promise.resolve(), signal);
            signal?.throwIfAborted();
            return this.#withSkillStore(async (store) => {
                if (!store.internal?.llm)
                    throw new Error("Skill Whisperer requires the QMD embedding model");
                const llm = store.internal.llm;
                const { formatDocForEmbedding, formatQueryForEmbedding } = await import("@unblocklabs/qmd");
                this.#assertOpen();
                signal?.throwIfAborted();
                const skillIndex = this.#ensureSkillEmbeddings(llm, formatDocForEmbedding);
                if (!skillIndex && !this.#skillEmbeddings.size)
                    throw new Error("Skill Whisperer embedding unavailable");
                // The caller can detach, but the store must stay in use until its query embedding settles.
                const queryEmbedding = await llm.embed(formatQueryForEmbedding(query, llm.embedModelName), { isQuery: true });
                signal?.throwIfAborted();
                const candidates = skillIndex ? await abortable(skillIndex, signal) : [...this.#skillEmbeddings.values()];
                signal?.throwIfAborted();
                if (!candidates.length || !queryEmbedding?.embedding.length)
                    throw new Error("Skill Whisperer embedding unavailable");
                return candidates
                    .map(({ embedding, ...candidate }) => ({
                    ...candidate,
                    score: cosineSimilarity(queryEmbedding.embedding, embedding),
                }))
                    .filter((candidate) => candidate.score >= minScore)
                    .sort((left, right) => right.score - left.score)
                    .slice(0, limit || Infinity);
            });
        }), signal);
    }
    #withSkillStore(use) {
        if (this.#store || this.#storePromise || this.#storeFactory)
            return this.#getStore().then(use);
        // A skill-only turn needs an embedding model, not a writable memory index or its migrations.
        this.#skillStorePromise ??= import("@unblocklabs/qmd").then(({ createStore }) => {
            this.#assertOpen();
            return createStore({ dbPath: ":memory:", keepModelsWarm: this.#keepModelsWarm });
        }).catch(error => {
            this.#skillStorePromise = undefined;
            throw error;
        });
        const user = this.#skillStorePromise.then(use);
        const settled = user.then(() => undefined, () => undefined);
        this.#skillStoreUsers.add(settled);
        void settled.then(() => this.#skillStoreUsers.delete(settled));
        return user;
    }
    async #retireSkillStore() {
        const pending = this.#skillStorePromise;
        if (!pending)
            return;
        await Promise.all(this.#skillStoreUsers);
        await Promise.all(this.#skillBatches);
        const store = await pending.catch(() => undefined);
        this.#skillStorePromise = undefined;
        await store?.close();
    }
    async #resolveDocidPath(relPath, signal) {
        if (!this.#oodaAgentId || !/^#?[a-f\d]{6,64}$/iu.test(relPath))
            return undefined;
        if (this.#operationChain)
            await abortable(this.#operationChain, signal);
        signal?.throwIfAborted();
        const prefix = relPath.replace(/^#/u, "").toLowerCase();
        const { internal: { db } } = await this.#getAnalysisStore();
        const matches = db.prepare(`SELECT 'qmd://' || collection || '/' || path AS filepath
      FROM documents WHERE active=1 AND hash GLOB ? LIMIT 2`).all(`${prefix}*`);
        if (matches.length > 1)
            throw new Error("Ambiguous QMD docid; use a longer docid or the exact path");
        return matches[0]?.filepath;
    }
    async #readOodaCitation(relPath, params, notFound) {
        const sessions = this.#sessions;
        const transcriptSource = sessions?.transcriptSource;
        if (!sessions || transcriptSource?.kind !== "ooda")
            return undefined;
        const citation = /^([^/\s]+):(\d+)$/u.exec(relPath);
        if (!citation)
            return undefined;
        const sessionId = citation[1], seq = Number(citation[2]);
        if (!Number.isSafeInteger(seq))
            return notFound();
        const scope = sessions.scope?.(params.requestContext);
        const result = await readOodaSessionEvents({
            agentId: sessions.agentId, transcriptSource, sessionId, fromSeq: seq, toSeq: seq,
            allowedChatTypes: sessions.chatTypes, includeAutomation: sessions.includeAutomation,
            callerSessionId: params.requestContext?.sessionId, maxChars: 0, maxEvents: 1,
            signal: this.#lifetimeSignal(params.signal),
            ...(scope ? { windowVisible: ({ session, conversation }) => scope({
                    sessionId, startedAt: session.createdAt, chatType: conversation.chatType, provider: conversation.medium,
                    conversationId: conversation.conversationId, accountId: conversation.accountId ?? undefined,
                    threadId: conversation.threadId ?? undefined,
                }) } : {}),
        });
        const content = result.status === "ok" ? result.events[0]?.text : undefined;
        return content ? buildReadResult({ content, path: relPath, from: params.from, lines: params.lines, cursor: params.cursor }) : notFound();
    }
    async readFile(params) {
        return this.#runFenced(async () => {
            const { from, lines, cursor } = params;
            let relPath = params.relPath;
            const notFound = () => cursor ? staleReadCursor(relPath) :
                { status: "not_found", text: "", path: relPath };
            if (params.docid) {
                const resolved = await this.#resolveDocidPath(relPath, params.signal);
                if (!resolved)
                    return notFound();
                // Resolve to a path, then apply the exact same freshness/corpus policy as an ordinary read.
                relPath = resolved;
            }
            if (relPath.startsWith(EXTRACTED_PREFIX)) {
                const record = this.#currentExtracted([relPath]).find(r => relPath === extractedUri(r));
                return record ? buildReadResult({ content: `${record.text}\nObserved: ${new Date(record.observedAt).toISOString()}\nSource: ${extractedHit(record, 1).citation}`,
                    path: relPath, from, lines, cursor }) : notFound();
            }
            if (relPath.startsWith(FLEET_COMMONS_PREFIX)) {
                const entry = this.#currentFleet().find(candidate => relPath === fleetCommonsUri(candidate));
                return entry ? buildReadResult({ content: fleetCommonsDocument(entry), path: relPath, from, lines, cursor }) : notFound();
            }
            const oodaResult = await this.#readOodaCitation(relPath, params, notFound);
            if (oodaResult)
                return oodaResult;
            const virtual = parseSafeVirtualPath(relPath, this.#sources);
            const candidates = virtual ? [virtual] : this.#oodaAgentId
                ? workspaceVirtualPaths(relPath, this.#workspaceDir, this.#sources) : [];
            for (const safe of candidates) {
                if (safe.source.kind === "skills")
                    return notFound();
                if (safe.source.kind === "legacy" && this.#legacyRecall && !this.#legacyRecall(params.requestContext))
                    return notFound();
                if (this.#operationChain)
                    await abortable(this.#operationChain, params.signal);
                params.signal?.throwIfAborted();
                const store = await this.#getStore();
                const doc = await store.get(safe.normalized, { includeBody: true });
                if ("error" in doc || doc.filepath !== safe.normalized || doc.body === undefined)
                    continue;
                if (safe.source.kind === "sessions") {
                    this.#refreshSessionMetadata();
                    const hasActiveHash = this.#prepareActiveHashCheck(store);
                    const scope = this.#sessions?.scope?.(params.requestContext);
                    const hash = projectionHash(doc.body);
                    if (!this.#isActiveSessionDocument(safe.source.collection, safe.relativePath, hash, hasActiveHash, { scope })) {
                        return notFound();
                    }
                }
                return buildReadResult({ content: doc.body, path: safe.normalized, from, lines, cursor });
            }
            return notFound();
        });
    }
    status() {
        const corpora = new Map();
        for (const source of this.#sources.values()) {
            const sources = corpora.get(source.corpus) ?? [];
            sources.push(source);
            corpora.set(source.corpus, sources);
        }
        return {
            backend: "builtin",
            provider: "unblock-memory",
            files: this.#files,
            dirty: this.#dirty,
            workspaceDir: this.#workspaceDir,
            dbPath: this.#dbPath,
            sources: ["memory"],
            vector: { enabled: this.#embeddings, available: this.#embeddings && !this.#dirty },
            custom: {
                corpora: [...corpora].map(([name, sources]) => sources[0]?.kind === "sessions"
                    ? { name, kind: "sessions", chatTypes: sources[0].chatTypes }
                    : {
                        name,
                        kind: sources[0]?.kind === "skills" ? "skills" : "files",
                        paths: sources.map((source) => source.configuredPath),
                    }),
                ...(this.#watchError ? { watchError: this.#watchError } : {}),
            },
        };
    }
    async probeEmbeddingAvailability() {
        return this.#runFenced(async () => {
            await this.#getStore();
            return { ok: true, checked: true, checkedAtMs: Date.now() };
        });
    }
    async probeVectorAvailability() {
        return this.#runFenced(async () => {
            const status = await (await this.#getStore()).getStatus();
            return status.hasVectorIndex;
        });
    }
    close() {
        this.#closed = true;
        this.#clusterWorkers.fence(MANAGER_CLOSED_ERROR);
        this.#lifetime.abort();
        if (!this.#closePromise) {
            this.#closePromise = this.#close();
        }
        return this.#closePromise;
    }
    /**
     * Runs a deferred `appended` FTS optimize before the store closes. It only compacts (every term it covers is still
     * indexed), so it is best effort and bounded by `shutdownFlushTimeoutMs`: it never fails `close()`, and one still
     * running (or failed) stays durably owed for the next start. Resolves `false` only when it outlived the bound.
     */
    async #flushDeferredMaintenance() {
        const store = this.#store;
        if (typeof store?.internal?.db?.prepare !== "function")
            return true;
        const timeout = this.#maintenance.shutdownFlushTimeoutMs;
        // Past the bound the worker stops holding the process open, and its busy wait never outlasts the bound itself.
        const detach = new AbortController();
        const flush = flushDeferredMaintenance(store, this.#maintenance, timeout ? { busyTimeoutMs: timeout, signal: detach.signal } : {}).then(() => true, () => true);
        if (timeout === 0)
            return flush;
        let timer;
        const bound = new Promise(resolve => { timer = setTimeout(resolve, timeout, false); });
        try {
            const flushed = await Promise.race([flush, bound]);
            if (!flushed)
                detach.abort();
            return flushed;
        }
        finally {
            clearTimeout(timer);
        }
    }
    async #close() {
        const errors = [];
        const cleanup = async (step) => {
            try {
                await step();
            }
            catch (error) {
                errors.push(error);
            }
        };
        if (this.#watchTimer)
            clearTimeout(this.#watchTimer);
        this.#watchTimer = undefined;
        this.#watchCollections.clear();
        const watcher = this.#watcher;
        this.#watcher = { status: "closed" };
        // Chokidar removes its listeners in close(); settle our wait before losing both events.
        if (watcher?.status === "starting")
            watcher.settle();
        if (watcher && watcher.status !== "closed")
            await cleanup(() => watcher.watcher.close());
        await this.#operationChain?.catch(() => undefined);
        await this.#clusterWorkers.drain();
        await cleanup(() => this.#indexWriteChain);
        while (this.#inFlight.size > 0) {
            await Promise.all([...this.#inFlight]);
        }
        await this.#storePromise?.catch(() => undefined);
        await Promise.all(this.#skillBatches);
        await cleanup(() => this.#retireSkillStore());
        const vectorDbPath = this.#vectorDbPath;
        // A flush still running past its bound owns the vector-read FIFO: its fence already closed the reader.
        const flushed = await this.#flushDeferredMaintenance();
        if (vectorDbPath && flushed)
            await cleanup(() => closeVectorReadWorker(vectorDbPath));
        else if (vectorDbPath)
            void closeVectorReadWorker(vectorDbPath).catch(() => undefined);
        await cleanup(() => this.#store?.close());
        this.#store = undefined;
        this.#storePromise = undefined;
        if (this.#unreleasedStore) {
            const unreleased = this.#unreleasedStore;
            try {
                await unreleased.store.close();
                this.#unreleasedStore = undefined;
            }
            catch (retryError) {
                this.#unreleasedStore = { store: unreleased.store, error: retryError };
                errors.push(retryError);
            }
        }
        await cleanup(() => this.#curation?.close());
        this.#curation = undefined;
        await cleanup(() => this.#sessionStateDb?.close());
        this.#sessionStateDb = undefined;
        this.#sessionState = undefined;
        this.#sessionPathsCache = undefined;
        await cleanup(() => this.#fleetReader?.close());
        this.#fleetReader = undefined;
        if (errors.length)
            throw new AggregateError(errors, "Memory manager cleanup failed");
    }
}
