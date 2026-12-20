import { DEFAULTS } from "./defaults.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import type { DatabaseSync } from "node:sqlite";
import { basename, dirname, relative, resolve, sep } from "node:path";
import { EXTRACTED_COLLECTION, EXTRACTED_PREFIX, clearExtractedPublication, extractedKeys, extractedRecords, extractedPath, extractedHit, extractedUri, loadQmdEmbedding, prepareExtractedPublication } from "./extraction-index.js";
import { extractedRevisionGenerationKey, readExtractedRevision } from "./extraction-store.js";
import type { ExtractionConfig } from "./extraction-config.js";
import {
  FLEET_COMMONS_COLLECTION, FLEET_COMMONS_PREFIX, FleetCommonsReader, feedOrigin, fleetCommonsDocument, fleetCommonsHit,
  fleetCommonsPath, fleetCommonsUri, syncFleetCommons, type FleetCommonsConfig, type FleetCommonsEntry,
  type FleetCommonsSyncResult,
} from "./fleet-commons.js";
import type { AllowedDocumentPaths, QMDStore, VectorSearchResult } from "@unblocklabs/qmd";
import chokidar, { type FSWatcher } from "chokidar";
import picomatch from "picomatch";
import { isScalar, parseDocument } from "yaml";
import {
  ensureMemoryAnalysisSchema,
  latestAnalysisCollections,
  latestAnalysisRunId,
  markMemoryAnalysisStale,
  readAnalysisSummary,
  readSnapshot,
  inspectCluster,
  sessionPathAllowed,
  sessionUriAllowed,
  type ClusterRead,
  type ClusterSessionPolicy,
  readClusters,
  runAnalysisWorker,
  type AnalysisRunner,
  type MemoryAnalysisSummary,
  type MemoryClusterDetail,
  type MemoryClusterList,
  type MemoryClusterSort,
  type MemoryReclusterOptions,
} from "./analysis.js";
import type {
  CorpusMemorySearchResult,
  CorpusSearchOptions,
  MemoryEmbeddingProbeResult,
  MemoryProviderStatus,
  MemoryReadCursor,
  MemoryReadResult,
  MemoryRequestContext,
  MemorySearchManagerContract,
  MemorySearchResult,
  MemorySyncParams,
  SessionSearchFilter,
} from "./contracts.js";
import type { ChatType } from "./config.js";
import {
  CurationStore,
  type MaintenanceStatus,
  type MaintenanceTask,
  type TemporalBasis,
} from "./curation.js";
import {
  projectionHash,
  sessionMetadataByPath,
  syncSessionProjections,
  PROJECTOR_VERSION,
  type SessionIndex,
  type SessionSyncResult,
  type SessionSyncWorkerTracker,
} from "./session-sync.js";
import { SessionSyncState, type IndexedSession, type SessionManifest } from "./session-sync-state.js";
import { openMemoryDatabase } from "./memory-database.js";
import { parseSessionMessageSpans, sessionContextSpans, sessionSnippetMessages,
  type SessionMetadata } from "./session-projector.js";
import { parseSafeVirtualPath, resolveConfiguredSkillPath, sourceMatchesPath, workspaceVirtualPaths, type ResolvedSource } from "./sources.js";
import { auditQualityPage, type QualityCursor } from "./quality-audit.js";
import { qualityTaskPresence } from "./quality-triage.js";
import { reviewIndexedClaim } from "./evidence-review.js";
import { reviewClusterIngestion } from "./cluster-review.js";
import { abortable } from "./abortable.js";
import { RetrievalTelemetry } from "./retrieval-telemetry.js";
import { discoverLaneCandidates, scanQueryVector, startQueryEmbedding, validateLaneQuery, type LaneCandidateOptions } from "./memory-candidates.js";
import { closeVectorReadWorker } from "./vector-read-worker.js";
import { expandSessionSearchHit, indexPassageLines, renderMemoryPassage } from "./memory-passage.js";
import { indexMeetingPassages } from "./loggie-projection.js";
import type { QueryPair } from "./query-contract.js";
import { startTiming, timeStage, vectorTrace, vectorParts, unaccounted, type RetrievalTimings } from "./retrieval-timing.js";
import { parseDailyFilenameDateMs, type RecallHitLocator } from "./recall-ledger.js";
import { memoryPassageId, SESSION_HIT_HASH, type SessionHashHit } from "./memory-search.js";
import { readFtsFingerprint, type QmdMaintenancePolicy, type QmdPurgeMode } from "./qmd-purge-worker.js";
import type { ClusterReadRequest } from "./cluster-read-worker.js";
import { createWorkerTracker, openWorkerReader, resolveWorkerSpec } from "./worker-threads.js";
import { certifyOpenedStore, ensureMaintenanceTable, flushDeferredMaintenance, mutateOwingPurge, owedPurgeMode, projectionFootprint,
  projectionPurgeMode, purgeWithDebt, recordPurgeDebt, updateOwingPurge, type MaintenanceStore,
  type ProjectionFootprint } from "./qmd-purge-debt.js";
import { prepareOodaCollections, type LegacyImport } from "./qmd-legacy-import.js";
import type { TranscriptSourceDescriptor } from "./transcript-source.js";
import { readOodaSessionEvents } from "./events-reader.js";
export { expandSessionSearchHit } from "./memory-passage.js";

const WATCH_DEBOUNCE_MS = DEFAULTS.sqlite.watchDebounceMs;
const WATCH_RETRY_MS = DEFAULTS.sqlite.watchRetryMs;
/** Default `watchRetries`: retries of a failed watch-triggered sync (`manager.watchRetries`, bundled `1`; `0` = none). */
const DEFAULT_WATCH_RETRIES = DEFAULTS.manager.watchRetries;
/** Default exact-duplicate review groups per cluster page (`manager.maxDuplicateGroups`, bundled `10`; `0` = unlimited). */
const DEFAULT_MAX_DUPLICATE_GROUPS = DEFAULTS.manager.maxDuplicateGroups;
/**
 * QMD purge maintenance policy (`qmdMaintenance.*`, bundled from `defaults.json`): coalesced FTS optimize for strict
 * appends, freelist-driven VACUUM cooldown, incremental-vacuum batch and the bounded shutdown flush.
 */
export type QmdMaintenanceConfig = QmdMaintenancePolicy & {
  /** How long `close()` waits for a deferred FTS optimize before leaving it to the next start (`0` = until done). */
  shutdownFlushTimeoutMs: number;
};
const DEFAULT_QMD_MAINTENANCE: Readonly<QmdMaintenanceConfig> = Object.freeze({ ...DEFAULTS.qmdMaintenance });
const MANAGER_CLOSED_ERROR = "QmdMemoryManager is closed";
const SKILL_EMBED_RETRY_MS = 60_000;
/** Short, bounded retries for a `#sync` purge whose WAL checkpoint a concurrent reader briefly held. */
const WAL_BUSY_PURGE_RETRY_MS = [50, 100] as const;
const walCheckpointBusy = (error: unknown) => error instanceof Error && error.message.includes("(wal_checkpoint_busy)");

type MemoryReadParams = {
  relPath: string;
  docid?: boolean;
  from?: number;
  lines?: number;
  cursor?: MemoryReadCursor;
  requestContext?: MemoryRequestContext;
  signal?: AbortSignal;
};

type CancellableEmbedOptions = NonNullable<Parameters<QMDStore["embed"]>[0]> & { signal?: AbortSignal };

export type ManagerStore = Pick<
  QMDStore,
  | "update"
  | "getStatus"
  | "listCollections"
  | "vsearch"
  | "get"
  | "close"
  | "upsertDocument"
  | "retractDocument"
  | "syncProjectedCollection"
  | "getCollectionGeneration"
> & Partial<Pick<QMDStore, "addCollection">> & {
  embed(options?: CancellableEmbedOptions): ReturnType<QMDStore["embed"]>;
};

async function embedNative(store: Pick<QMDStore, "internal">, options: CancellableEmbedOptions) {
  const { generateEmbeddings } = await loadQmdEmbedding();
  return generateEmbeddings(store.internal, options);
}

export type ManagerSessionConfig = {
  agentId: string;
  agentName: string;
  chatTypes: readonly ChatType[];
  maxExpandedTokens: number;
  includeAutomation?: boolean;
  maxAgeDays?: number;
  collection: string;
  databasePath: string;
  transcriptSource?: TranscriptSourceDescriptor;
  isCurrent?: (session: IndexedSession) => boolean;
  scope?: (context: MemoryRequestContext | undefined) => ((session: SessionMetadata) => boolean) | undefined;
  /** `unblock-memory.sqlite`: holds the session manifest (QMD holds the projected documents). */
  statePath: string;
  /** Pre-0.18 state directory whose `sessions-manifest.json` is imported once on upgrade. */
  legacyStateDir?: string;
  timezone: string;
  syntheticInput?: import("./synthetic-input.js").SyntheticInputFilterConfig;
  /** Per-session transcript read limits (`0`/omitted = unlimited); over-limit windows fail as `oversized`. */
  transcriptLimits?: import("./agent-transcript.js").TranscriptReadLimits;
};

export type SkillCatalogEntry = {
  name: string;
  description: string;
  path: string;
  /** Cached-catalog only: the realpath the catalog already validated against its skill source. */
  canonicalPath?: string;
  /** Cached-catalog only: hash of the whole catalog's canonical paths and descriptions. */
  catalogRevision?: string;
};

/** Stable catalog fingerprint: sorted canonical paths with their descriptions (first entry per path wins). */
export function skillCatalogRevision(entries: Iterable<readonly [string, Pick<SkillCatalogEntry, "description">]>): string {
  const byPath = new Map<string, string>();
  for (const [path, entry] of entries) if (!byPath.has(path)) byPath.set(path, entry.description);
  const hash = createHash("sha256");
  for (const path of [...byPath.keys()].sort()) hash.update(JSON.stringify([path, byPath.get(path)!]));
  return hash.digest("hex").slice(0, 16);
}

export type SkillSearchCandidate = SkillCatalogEntry & { score: number };

type AnalysisStore = ManagerStore & Pick<QMDStore, "internal">;
type SyncPhases = { updateMs: number; purgeMs: number; embedMs: number };
type Watcher =
  | { status: "starting"; watcher: FSWatcher; ready: Promise<void>; settle: () => void }
  | { status: "ready"; watcher: FSWatcher }
  | { status: "closed" };
type PassageHit = Pick<VectorSearchResult, "file" | "body" | "bestChunk" | "chunkPos" | "chunkLen" | "displayPath" | "score" | "ref"> & {
  modifiedAt?: string;
};
type PassageDocument = {
  body: string;
  hash?: string;
  lines: ReturnType<typeof indexPassageLines>;
  session?: SessionMetadata;
  messages?: ReturnType<typeof parseSessionMessageSpans>;
  meeting?: ReturnType<typeof indexMeetingPassages>;
};

type SkillIndexEntry = SkillSearchCandidate & {
  embedding: number[];
};

/** Dependency/VCS/tool trees never hold watched Markdown worth a recursive walk. */
function isIgnoredWatchDirectory(name: string): boolean {
  return name === "node_modules" || name.startsWith(".");
}

/** Ignore dependency and dot-directories below a watch root (the root itself may live under a dot-directory). */
export function ignoredWatchPath(roots: readonly string[], path: string, isDirectory: boolean | undefined): boolean {
  // The deepest containing root wins, so an explicitly configured dot-directory corpus nested in a broader root is watched.
  const root = roots.filter(candidate => path === candidate || path.startsWith(candidate.endsWith(sep) ? candidate : candidate + sep))
    .reduce<string | undefined>((deepest, candidate) => deepest === undefined || candidate.length > deepest.length ? candidate : deepest, undefined);
  if (root === undefined) return false;
  const parts = relative(root, path).split(sep).filter(Boolean);
  const last = parts.pop();
  if (parts.some(isIgnoredWatchDirectory)) return true;
  if (last === undefined) return false;
  // Before stats arrive, only the unambiguous heavy trees are pruned; other dot-names wait for `isDirectory`.
  if (last === "node_modules" || last === ".git" || last === ".venv") return true;
  return isDirectory === true && isIgnoredWatchDirectory(last);
}

function readSkillSource(source: ResolvedSource): SkillCatalogEntry[] {
  const entries: SkillCatalogEntry[] = [];
  const visitedDirectories = new Set<string>();
  const matchPattern = picomatch(source.pattern, { dot: false });
  // Conservative dot-dir check: preserve traversal for negated patterns or any segment/extglob/class/escape mentioning a leading dot.
  const allowDotDirs = /^!|(?:^|[/{,(|\[\\])\.(?!\.(?:\/|$))/u.test(source.pattern);
  const visit = (directory: string) => {
    let canonicalDirectory: string;
    try {
      canonicalDirectory = realpathSync(directory);
    } catch {
      return;
    }
    if (visitedDirectories.has(canonicalDirectory)) return;
    visitedDirectories.add(canonicalDirectory);
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
      left.name.localeCompare(right.name))) {
      const path = resolve(directory, entry.name);
      let kind: "directory" | "file" | undefined = entry.isDirectory()
        ? "directory"
        : entry.isFile()
          ? "file"
          : undefined;
      if (entry.isSymbolicLink()) {
        try {
          const target = statSync(path);
          kind = target.isDirectory() ? "directory" : target.isFile() ? "file" : undefined;
        } catch {
          continue;
        }
      }
      if (kind === "directory") {
        if (!allowDotDirs && entry.name.startsWith(".")) continue;
        visit(path);
        continue;
      }
      const relativePath = relative(source.root, path).split(sep).join("/");
      if (kind !== "file" || basename(path).toLowerCase() !== "skill.md" ||
        !matchPattern(relativePath)) continue;
      entries.push(readSkillCatalogEntry(path));
    }
  };
  visit(source.root);
  return entries;
}

type SkillFrontmatter = { source: string; document: ReturnType<typeof parseDocument> };

function parseSkillFrontmatter(body: string): SkillFrontmatter | undefined {
  const source = /^\uFEFF?---[ \t]*\r?\n((?:[^\n]*\n)*?)---[ \t]*(?:\r?\n|$)/u.exec(body)?.[1];
  if (source === undefined) return;
  return { source, document: parseDocument(source, { schema: "failsafe" }) };
}

function frontmatterValue(
  frontmatter: SkillFrontmatter | undefined,
  key: "name" | "description",
): string | undefined {
  if (frontmatter === undefined) return;
  const { source, document } = frontmatter;
  const scalar = document.get(key, true);
  // Some existing skills use unquoted punctuation that is invalid YAML.
  if (!isScalar(scalar) && document.errors.length) {
    const raw = new RegExp(`^${key}:[ \\t]*(.+)$`, "mu").exec(source)?.[1]?.trim();
    if (raw) return raw;
  }
  if (!isScalar(scalar) || typeof scalar.value !== "string") return;
  return scalar.type === "BLOCK_FOLDED" || scalar.type === "BLOCK_LITERAL"
    ? scalar.value
    : scalar.value.trim();
}

export function readSkillCatalogEntry(path: string): SkillCatalogEntry {
  const frontmatter = parseSkillFrontmatter(readFileSync(path, "utf8"));
  return {
    name: frontmatterValue(frontmatter, "name") || basename(dirname(path)),
    description: frontmatterValue(frontmatter, "description") ?? "",
    path,
  };
}

function cosineSimilarity(left: readonly number[], right: readonly number[]): number {
  if (left.length !== right.length || left.length === 0) return 0;
  let dot = 0;
  let leftMagnitude = 0;
  let rightMagnitude = 0;
  for (let index = 0; index < left.length; index += 1) {
    const leftValue = left[index]!;
    const rightValue = right[index]!;
    dot += leftValue * rightValue;
    leftMagnitude += leftValue * leftValue;
    rightMagnitude += rightValue * rightValue;
  }
  const denominator = Math.sqrt(leftMagnitude * rightMagnitude);
  return denominator === 0 ? 0 : dot / denominator;
}

function markStaleForAnalysisCollectionChange(
  db: AnalysisStore["internal"]["db"],
  collections: readonly string[],
  hasSkills: boolean,
): void {
  const current = collections.toSorted();
  const previous = latestAnalysisCollections(db)?.toSorted();
  if (
    previous
      ? previous.join("\0") !== current.join("\0")
      : hasSkills && latestAnalysisRunId(db) !== undefined
  ) {
    markMemoryAnalysisStale(db);
  }
}

function completedEmbeddingCount(
  result: Awaited<ReturnType<ManagerStore["embed"]>>,
): number {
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
export function enableSecureDelete(store: Pick<QMDStore, "internal">): void {
  store.internal.db.exec("PRAGMA secure_delete = ON");
}

/**
 * A brand-new (empty) file-backed index switches to `auto_vacuum = INCREMENTAL`, so `removed` purges can return freed
 * pages to the OS with `incremental_vacuum` instead of a full VACUUM. QMD creates its schema on open, so the switch
 * needs a VACUUM, which on an empty index only rewrites the schema pages. Best effort: a busy index stays as it is (a
 * later full VACUUM converts it). Returns whether the index now runs incremental auto-vacuum.
 */
export function enableIncrementalAutoVacuum(store: Pick<QMDStore, "internal">): boolean {
  const { db, dbPath } = store.internal;
  try {
    if (Number((db.prepare("PRAGMA auto_vacuum").get() as { auto_vacuum?: unknown } | undefined)?.auto_vacuum) === 2) return true;
    if (!dbPath || dbPath === ":memory:" || dbPath.startsWith("file::memory:")) return false;
    if (db.prepare("SELECT 1 FROM documents UNION ALL SELECT 1 FROM content LIMIT 1").get() !== undefined) return false;
    db.exec("PRAGMA auto_vacuum = INCREMENTAL");
    db.exec("VACUUM");
    return Number((db.prepare("PRAGMA auto_vacuum").get() as { auto_vacuum?: unknown } | undefined)?.auto_vacuum) === 2;
  } catch {
    return false;
  }
}

/**
 * Whether replacing `prior` (QMD's row for this path before an upsert) with `next` removed no FTS term: the old body is a
 * strict prefix ending at a whitespace boundary (so no token was extended), the title is unchanged, and the old row was
 * live. A brand-new path supersedes nothing. Either way every term the superseded body held is still indexed.
 */
function keepsEveryTerm(prior: { doc: string; title: string; active: number } | undefined, next: { doc: string; title?: string }) {
  if (!prior) return true;
  if (!prior.active || prior.title !== next.title || !next.doc.startsWith(prior.doc)) return false;
  return prior.doc.length === 0 || next.doc.length === prior.doc.length ||
    /\s/u.test(prior.doc.at(-1)!) || /\s/u.test(next.doc[prior.doc.length]!);
}

export { cleanupRemovedDocuments } from "./qmd-purge-worker.js";

export { purgeWithDebt, readPurgeDebt, recordPurgeDebt, updateOwingPurge } from "./qmd-purge-debt.js";

async function pruneStaleCollections(
  store: QMDStore,
  staleCollections: readonly string[],
  maintenance: QmdMaintenancePolicy,
): Promise<number> {
  const { db } = store.internal;
  const deleteDocuments = db.prepare(
    "DELETE FROM documents WHERE collection = ?",
  );
  ensureMaintenanceTable(db);
  const removed = db.transaction(() => {
    let count = 0;
    for (const collection of staleCollections) count += deleteDocuments.run(collection).changes;
    if (staleCollections.includes(EXTRACTED_COLLECTION)) clearExtractedPublication(db);
    // Debt commits atomically with the hard delete, so a crash before the purge still retries it.
    if (count > 0) recordPurgeDebt(db, owedPurgeMode(db, "removed"));
    return count;
  }).immediate();
  // Pruning nothing withdraws nothing: leftover residue alone owes only the superseded purge (tombstones escalate it).
  await purgeWithDebt(store, removed > 0 ? "removed" : "superseded", removed, removed > 0, maintenance);
  return removed;
}

function staleReadCursor(path: string): MemoryReadResult {
  return { status: "stale_cursor", text: "", path, error: "Read cursor no longer matches this source or position. Restart without cursor." };
}

function splitsSurrogatePair(line: string, offset: number): boolean {
  const left = line.charCodeAt(offset - 1);
  const right = line.charCodeAt(offset);
  return left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff;
}

export function buildReadResult({ content, path, from: start, lines, cursor }: {
  content: string;
  path: string;
  from?: number;
  lines?: number;
  cursor?: MemoryReadCursor;
}): MemoryReadResult {
  const { memoryGetDefaultLines, memoryGetMaxChars, memoryGetMaxLines } = DEFAULTS.memoryWhisperer;
  const fileLines = content.split("\n");
  if (fileLines.at(-1) === "") fileLines.pop();
  const from = cursor?.line ?? Math.max(1, Math.floor(start ?? 1));
  const sha256Text = (text: string) => createHash("sha256").update(text).digest("hex");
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

  const fragments: string[] = [];
  let contentChars = 0;
  let nextCursor: MemoryReadCursor | undefined;
  for (const line of selected) {
    const first = fragments.length === 0;
    const fragment = first ? line.slice(offset) : line;
    const nextLength = contentChars + fragment.length + (first ? 0 : 1);
    if (nextLength > memoryGetMaxChars) {
      if (first) {
        let end = offset + memoryGetMaxChars;
        if (splitsSurrogatePair(line, end)) end--;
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
function sessionFilterTerms(filter: SessionSearchFilter) {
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

function sessionFilterPredicate({ startedFrom, startedTo, provider, chatType, accountId, conversationId }:
  ReturnType<typeof sessionFilterTerms>): (metadata: SessionMetadata) => boolean {
  return (metadata) =>
    (startedFrom === undefined || metadata.startedAt >= startedFrom) &&
    (startedTo === undefined || metadata.startedAt <= startedTo) &&
    (provider === undefined || metadata.provider?.trim().toLowerCase() === provider) &&
    (chatType === undefined || metadata.chatType === chatType) &&
    (accountId === undefined || metadata.accountId?.trim() === accountId) &&
    (conversationId === undefined || metadata.conversationId?.trim() === conversationId);
}

function sameSessionMetadata(left: SessionMetadata, right: SessionMetadata): boolean {
  return left.sessionId === right.sessionId && left.provider === right.provider && left.chatType === right.chatType &&
    left.accountId === right.accountId && left.conversationId === right.conversationId && left.startedAt === right.startedAt &&
    left.threadId === right.threadId;
}

function sessionAllowedPaths(
  metadataByPath: ReadonlyMap<string, SessionMetadata>,
  collection: string,
  filter: ReturnType<typeof sessionFilterTerms>,
  chatTypes: readonly ChatType[],
): AllowedDocumentPaths {
  const matches = sessionFilterPredicate(filter);
  const paths: string[] = [];
  for (const [path, metadata] of metadataByPath) {
    if (chatTypes.includes(metadata.chatType) && matches(metadata)) paths.push(path);
  }
  return Object.freeze({ [collection]: Object.freeze(paths) });
}

type RecallLocatorBase = Pick<RecallHitLocator, "docHash" | "qmdSeq" | "chunkPos" | "chunkLen">;

/** Splits a raw `qmd://<collection>/<relative path>` hit URI; the remainder is kept verbatim. */
function parseQmdUri(file: string): { collection: string; relativePath: string } | undefined {
  const match = /^qmd:\/\/([^/]+)\//.exec(file);
  return match ? { collection: match[1]!, relativePath: file.slice(match[0].length) } : undefined;
}

function renderExtractedHit(
  hit: PassageHit,
  record: ReturnType<typeof extractedRecords>[number] | undefined,
  locator: RecallLocatorBase | undefined,
  maxSnippetChars: number | undefined,
): CorpusMemorySearchResult | undefined {
  const fits = record !== undefined && record.text.length <= (maxSnippetChars ?? Infinity);
  if (!fits) return;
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
function renderFleetHit(
  hit: PassageHit,
  entry: FleetCommonsEntry | undefined,
  locator: RecallLocatorBase | undefined,
  maxSnippetChars: number | undefined,
): CorpusMemorySearchResult | undefined {
  if (!entry) return;
  // A long entry yields its matched passage, bounded to the budget, rather than being dropped.
  const item = fleetCommonsHit(entry, hit.score, maxSnippetChars,
    hit.bestChunk ? { text: hit.bestChunk, start: hit.chunkPos } : undefined);
  if (locator) item.locator = { ...locator, rawLeafId: memoryPassageId(hit.bestChunk || entry.body), observedAtBasis: "unknown" };
  return item;
}

export class QmdMemoryManager implements MemorySearchManagerContract {
  readonly #dbPath: string;
  #vectorDbPath?: string;
  readonly #workspaceDir: string;
  readonly #curationPath: string;
  /** Present only when extracted memories are published into search. */
  readonly #publishedExtraction?: ExtractionConfig;
  /** Present only when the Fleet Commons feed is projected into search (`fleetCommons.enabled`). */
  readonly #fleetCommons?: FleetCommonsConfig;
  #fleetReader?: FleetCommonsReader;
  readonly #sources: ReadonlyMap<string, ResolvedSource>;
  /** Non-skill sources: the QMD-indexed, analyzable corpora. */
  readonly #indexSources: readonly ResolvedSource[];
  readonly #indexCollections: readonly string[];
  readonly #hasSkills: boolean;
  readonly #storeFactory?: () => Promise<ManagerStore>;
  readonly #keepModelsWarm: boolean;
  readonly #embeddings: boolean;
  readonly #legacyImport?: LegacyImport;
  readonly #legacyRecall?: (context: MemoryRequestContext | undefined) => boolean;
  readonly #oodaAgentId?: string;
  readonly #analysisExecutable?: string;
  readonly #analysisRunner: AnalysisRunner;
  readonly #sessions?: ManagerSessionConfig;
  readonly #trackRecallLocators: boolean;
  readonly #candidatesPerLane?: number;
  #store?: ManagerStore;
  #unreleasedStore?: { store: ManagerStore; error: unknown };
  #storePromise?: Promise<ManagerStore>;
  #skillStorePromise?: Promise<ManagerStore>;
  readonly #skillStoreUsers = new Set<Promise<unknown>>();
  readonly #skillBatches = new Set<Promise<unknown>>();
  #curation?: CurationStore;
  /** Native QMD stores only: verified secure purge with durable debt (see {@link purgeWithDebt}). */
  #cleanupRemovedDocuments?: (changedDocuments: number, mode?: QmdPurgeMode, pending?: boolean) => Promise<void>;
  readonly #watchRetries: number;
  readonly #maxDuplicateGroups: number;
  readonly #maintenance: QmdMaintenanceConfig;
  #operationChain?: Promise<void>;
  #queueHolder?: string;
  #queueTail?: string;
  readonly #clusterWorkers = createWorkerTracker();
  readonly #clusterReaderLease = new AsyncLocalStorage<{
    reader?: ReturnType<typeof openWorkerReader<ClusterReadRequest, ReturnType<typeof inspectCluster>>>;
    queue: Promise<unknown>;
    closed: boolean;
  }>();
  /** Index mutations may not overlap session maintenance, but discovery doesn't wait on that maintenance. */
  #indexWriteChain?: Promise<void>;
  /** Serializes reclusters with each other only; the worker process itself never holds `#operationChain`. */
  #reclusterInFlight?: Promise<void>;
  /** Bumped whenever analysis input may have changed, so a recluster that overlapped a sync is marked stale. */
  #analysisInputEpoch = 0;
  readonly #inFlight = new Set<Promise<void>>();
  #closePromise?: Promise<void>;
  #watcher?: Watcher;
  #watchMemory = false;
  #watchTimer?: NodeJS.Timeout;
  readonly #watchCollections = new Set<string>();
  #watchError?: string;
  #closed = false;
  #files = 0;
  #dirty = true;
  #sessionMetadata = new Map<string, SessionMetadata>();
  #sessionPathOverrides = new Map<string, ChatType>();
  #sessionPathsCache?: { key: string; allowed?: AllowedDocumentPaths };
  #sessionManifest?: SessionManifest;
  #sessionManifestRevision?: number;
  #sessionStateDb?: DatabaseSync;
  #sessionState?: SessionSyncState;
  #skillCatalog?: { entries: SkillCatalogEntry[]; aliases: Map<string, string[]> };
  #skillIndex?: Promise<SkillIndexEntry[]>;
  #skillEmbeddings = new Map<string, SkillIndexEntry>();
  #skillRetryAfter = new Map<string, number>();
  #qualityAuditRunning = false;
  #lifetime = new AbortController();
  #structuralChunksOmitted = 0;

  #lifetimeSignal(callerSignal?: AbortSignal): AbortSignal {
    return callerSignal ? AbortSignal.any([callerSignal, this.#lifetime.signal]) : this.#lifetime.signal;
  }
  #structuralDiagnosticsAvailable = false;
  #lastSyncPhases?: SyncPhases;
  readonly #retrievalTelemetry = new RetrievalTelemetry();

  #recordEmbedding(result: Awaited<ReturnType<ManagerStore["embed"]>>): void {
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

  constructor(params: {
    dbPath: string;
    curationPath?: string;
    extraction?: ExtractionConfig;
    fleetCommons?: FleetCommonsConfig;
    workspaceDir: string;
    sources: readonly ResolvedSource[];
    storeFactory?: () => Promise<ManagerStore>;
    keepModelsWarm?: boolean;
    embeddings?: boolean;
    legacyImport?: LegacyImport;
    legacyRecall?: (context: MemoryRequestContext | undefined) => boolean;
    oodaAgentId?: string;
    analysisExecutable?: string;
    analysisRunner?: AnalysisRunner;
    sessions?: ManagerSessionConfig;
    trackRecallLocators?: boolean;
    /** `retrieval.candidatesPerLane`: passages per lane before fusion (default 10; `0` = backend maximum). */
    candidatesPerLane?: number;
    /** Retries of a failed watch-triggered sync before waiting for the next change (default 1; `0` = none). */
    watchRetries?: number;
    /** Exact-duplicate groups turned into review tasks per cluster page (default 10; `0` = unlimited). */
    maxDuplicateGroups?: number;
    /** QMD purge maintenance policy (`qmdMaintenance`); unset fields take {@link DEFAULT_QMD_MAINTENANCE}. */
    maintenance?: Partial<QmdMaintenanceConfig>;
  }) {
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
    for (const [key, value] of Object.entries(params.maintenance ?? {}) as [keyof QmdMaintenanceConfig, number | undefined][]) {
      if (value !== undefined) this.#maintenance[key] = value;
    }
  }

  async start(): Promise<void> {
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
    if (starting?.status !== "starting") return;
    await starting.ready;
    this.#assertOpen();
    if (this.#watcher === starting) this.#watcher = { status: "ready", watcher: starting.watcher };
  }

  #getSessionState(): SessionSyncState {
    this.#assertOpen();
    const sessions = this.#sessions;
    if (!sessions) throw new Error('memory session sync requires a configured "sessions" corpus');
    if (!this.#sessionState) {
      const db = openMemoryDatabase(sessions.statePath);
      try { this.#sessionState = new SessionSyncState(db, sessions.agentId, sessions.legacyStateDir); }
      catch (error) { db.close(); throw error; }
      this.#sessionStateDb = db;
    }
    return this.#sessionState;
  }

  #reloadSessionMetadata(): void {
    if (!this.#sessions) return;
    const state = this.#getSessionState();
    // Revision first: a concurrent write then only causes one extra reload, never a missed one.
    const revision = state.revision();
    this.#adoptSessionSnapshot(state.readManifest(), () => revision);
  }

  /**
   * The manifest, its path index, and the revision it was read at always change together.
   * `revision` is resolved last: reload passes its pre-read sample, sync samples after its projection.
   */
  #adoptSessionSnapshot(manifest: SessionManifest, revision: () => number): void {
    this.#sessionMetadata = sessionMetadataByPath(manifest);
    this.#sessionPathOverrides = new Map();
    for (const [path, metadata] of this.#sessionMetadata) {
      if (path.split("/")[1] !== metadata.chatType) this.#sessionPathOverrides.set(path, metadata.chatType);
    }
    this.#sessionPathsCache = undefined;
    this.#sessionManifest = manifest;
    this.#sessionManifestRevision = revision();
  }

  #refreshSessionMetadata(): boolean {
    if (!this.#sessions) return false;
    if (this.#getSessionState().revision() === this.#sessionManifestRevision) return false;
    this.#reloadSessionMetadata();
    return true;
  }

  #startWatcher(): void {
    const paths = [...new Set([...this.#sources.values()]
      .filter((source) => source.kind !== "sessions" && source.kind !== "legacy")
      .map((source) => source.watchPath))];
    if (paths.length === 0 || this.#watcher) return;
    const watcher = chokidar.watch(paths, {
      ignoreInitial: true,
      persistent: false,
      ignored: (path, stats) => ignoredWatchPath(paths, path, stats?.isDirectory()) ||
        Boolean(stats && !stats.isDirectory() && !path.toLowerCase().endsWith(".md")),
    });
    let settle = () => {};
    const ready = new Promise<void>(resolve => { settle = resolve; });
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
      if (this.#closed) return;
      const matchingSources = [...this.#sources.values()].filter((source) =>
        source.kind !== "sessions" && source.kind !== "legacy" && sourceMatchesPath(source, path));
      if (matchingSources.some((source) => source.kind === "skills")) this.#invalidateSkills();
      if (!this.#watchMemory || !matchingSources.some((source) => source.kind !== "skills")) return;
      for (const source of matchingSources) if (source.kind !== "skills") this.#watchCollections.add(source.collection);
      this.#dirty = true;
      this.#scheduleWatchSync();
    });
  }

  #invalidateSkills(): void {
    this.#skillCatalog = undefined;
    this.#skillIndex = undefined;
    this.#skillEmbeddings = new Map();
    this.#skillRetryAfter = new Map();
  }

  #scheduleWatchSync(attempt = 0): void {
    if (this.#watchTimer) clearTimeout(this.#watchTimer);
    this.#watchTimer = setTimeout(() => {
      this.#watchTimer = undefined;
      if (this.#closed) return;
      void this.#sync({ watchOnly: true }).catch(() => {
        if (attempt < this.#watchRetries && !this.#closed && !this.#watchTimer) this.#scheduleWatchSync(attempt + 1);
      });
    }, attempt > 0 ? WATCH_RETRY_MS : WATCH_DEBOUNCE_MS);
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error(MANAGER_CLOSED_ERROR);
  }

  #runFenced<T>(run: () => Promise<T>): Promise<T> {
    if (this.#closed) return Promise.reject(new Error(MANAGER_CLOSED_ERROR));
    const promise = Promise.resolve().then(run);
    const tracked = promise.then(() => undefined, () => undefined);
    this.#inFlight.add(tracked);
    void tracked.finally(() => {
      this.#inFlight.delete(tracked);
    });
    return promise;
  }

  async #getStore(): Promise<ManagerStore> {
    this.#assertOpen();
    if (this.#store) return this.#store;
    if (!this.#storePromise) {
      const pending = this.#openStore();
      this.#storePromise = pending;
      void pending.finally(() => {
        if (this.#storePromise === pending) this.#storePromise = undefined;
      }).catch(() => undefined);
    }
    const store = await this.#storePromise;
    this.#assertOpen();
    return store;
  }

  async #openStore(): Promise<ManagerStore> {
    this.#assertOpen();
    if (this.#unreleasedStore) throw this.#unreleasedStore.error;
    await mkdir(dirname(this.#dbPath), { recursive: true });
    // Once the persistent open starts, new skill searches join it. Drain and dispose the
    // temporary model before native open can warm another one.
    await this.#retireSkillStore();
    this.#assertOpen();
    if (this.#storeFactory) return this.#publishStore({ kind: "factory", store: await this.#storeFactory() });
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
          ...(this.#fleetCommons ? [[FLEET_COMMONS_COLLECTION, { projected: true, includeByDefault: false }]] : [])],
        ),
      } } : {}),
    });
    return this.#publishStore({ kind: "native", store, ftsFingerprint });
  }

  /**
   * Prepares a freshly opened store and publishes it as `#store`, closing it on any failure (including a close that
   * raced the open). Every store with a QMD connection gets `secure_delete`; only native QMD stores also get incremental
   * auto-vacuum (when brand new) and pruning.
   */
  async #publishStore(
    opened: { kind: "factory"; store: ManagerStore } |
      { kind: "native"; store: QMDStore; ftsFingerprint: string | null | undefined },
  ): Promise<ManagerStore> {
    const { store } = opened;
    try {
      this.#assertOpen();
      const { internal } = store as Partial<AnalysisStore>;
      if (typeof internal?.db?.exec === "function") enableSecureDelete({ internal } as Pick<QMDStore, "internal">);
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
          await prepareOodaCollections(opened.store, this.#dbPath, this.#oodaAgentId,
            this.#indexSources, projected, this.#legacyImport, this.#lifetime.signal);
        } else {
          await this.#pruneUnconfiguredCollections(opened.store);
        }
        this.#assertOpen();
        const path = opened.store.internal.dbPath;
        if (path && path !== ":memory:" && !path.startsWith("file::memory:") && statSync(path, { throwIfNoEntry: false })?.isFile()) {
          this.#vectorDbPath = realpathSync(path);
        }
      }
    } catch (error) {
      try {
        await store.close();
      } catch (closeError) {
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
  async #pruneUnconfiguredCollections(store: QMDStore): Promise<void> {
    const configuredCollections = new Set(this.#collectionNames());
    const staleCollections = (await store.getStatus()).collections
      .map((collection) => collection.name)
      .filter((collection) => !configuredCollections.has(collection));
    // An empty collection may still have a receipt. Use the deletion transaction when it is actually pruned.
    if (!this.#publishedExtraction && !staleCollections.includes(EXTRACTED_COLLECTION)) clearExtractedPublication(store.internal.db);
    if (staleCollections.length === 0) return;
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
    if (prunedDocuments > 0 && prunedAnalysisInput) this.#markAnalysisStale(store.internal.db);
  }

  #collectionNames(corpora?: readonly string[]): string[] {
    const extracted = this.#publishedExtraction ? [EXTRACTED_COLLECTION] : [];
    const fleet = this.#fleetCommons ? [FLEET_COMMONS_COLLECTION] : [];
    if (corpora === undefined) return [...this.#indexCollections, ...extracted, ...fleet];
    if (corpora.length === 0) throw new Error("memory_search corpora must not be empty");
    const selected = new Set(corpora);
    if (selected.has("all")) {
      if (selected.size > 1) throw new Error('memory_search corpus "all" must be used alone');
      return [...this.#indexCollections, ...extracted, ...fleet];
    }
    const known = new Set(this.#indexSources.map((source) => source.corpus));
    if (extracted.length) known.add("extracted");
    if (fleet.length) known.add("fleet");
    const unknown = [...selected].find((corpus) => !known.has(corpus));
    if (unknown) throw new Error(`memory_search unknown corpus: ${unknown}`);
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
  getCollectionGenerations(corpora?: readonly string[]): Promise<Record<string, number>> {
    return this.#runFenced(async () => {
      const collections = this.#collectionNames(corpora);
      const store = await this.#getStore();
      const generations: Record<string, number> = {};
      for (const collection of collections) generations[collection] = await store.getCollectionGeneration(collection);
      return this.#stampGenerationPolicy(collections, generations);
    });
  }

  /** No store creation, watcher, indexing, or model work: only committed counters from an existing DB. */
  async committedCollectionGenerations(corpora: readonly string[]): Promise<Record<string, number> | undefined> {
    if (this.#closed || !statSync(this.#dbPath, { throwIfNoEntry: false })?.isFile()) return;
    const db = (this.#store as Partial<AnalysisStore> | undefined)?.internal?.db as ({ inTransaction?: boolean; isTransaction?: boolean } | undefined);
    if (db && !(db.inTransaction ?? db.isTransaction)) {
      const current = this.currentCollectionGenerations(corpora);
      if (current) return current;
    }
    const { openReadOnlySnapshot } = await import("@unblocklabs/qmd");
    if (this.#closed) return;
    const collections = this.#collectionNames(corpora);
    const snapshot = openReadOnlySnapshot(this.#dbPath);
    try {
      return this.#stampGenerationPolicy(collections,
        Object.fromEntries(collections.map(name => [name, snapshot.getCollectionGeneration(name)])));
    } finally { snapshot.close(); }
  }

  /** Synchronous delivery check on an already-started store; never opens an index. */
  currentCollectionGenerations(corpora: readonly string[]): Record<string, number> | undefined {
    const db = (this.#store as Partial<AnalysisStore> | undefined)?.internal?.db;
    if (this.#closed || !db) return;
    const collections = this.#collectionNames(corpora);
    const rows = Object.fromEntries(db.prepare(`
      SELECT names.value AS name, coalesce(g.generation, 0) AS generation
      FROM json_each(?) names LEFT JOIN collection_generations g ON g.collection = names.value
    `).all<{ name: string; generation: number }>(JSON.stringify(collections)).map(row => [row.name, row.generation]));
    return this.#stampGenerationPolicy(collections, rows);
  }

  #stampGenerationPolicy(collections: readonly string[], generations: Record<string, number>) {
    const sessions = this.#sessions;
    if (sessions && collections.includes(sessions.collection)) {
      generations[`${sessions.collection}#chatTypes=${[...sessions.chatTypes].sort().join(",")}`] = 0;
    }
    if (this.#publishedExtraction && collections.includes(EXTRACTED_COLLECTION)) {
      generations[`${EXTRACTED_COLLECTION}#chatTypes=${[...this.#publishedExtraction.chatTypes].sort().join(",")}`] = 0;
      const revision = readExtractedRevision(this.#curationPath);
      if (revision !== undefined) generations[extractedRevisionGenerationKey(revision)] = 0;
    }
    return generations;
  }

  syncExtracted(callerSignal?: AbortSignal): Promise<void> {
    const signal = this.#lifetimeSignal(callerSignal);
    return this.#serializeIndexWrites(async () => {
      const extraction = this.#publishedExtraction;
      if (!extraction) return;
      signal.throwIfAborted();
      const revision = readExtractedRevision(this.#curationPath);
      if (revision === undefined && !this.#store && !statSync(this.#dbPath, { throwIfNoEntry: false })) return;
      const enqueue = <T>(run: () => Promise<T>) => this.#enqueue(run, "sync_extracted", signal);
      const store = await enqueue(() => this.#getAnalysisStore());
      const acknowledge = await enqueue(() => prepareExtractedPublication(store,
        revision === undefined ? undefined : JSON.stringify([revision, [...extraction.chatTypes].sort()]),
        () => this.#currentExtracted(), signal, this.#embeddings, this.#maintenance));
      if (!acknowledge) return;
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
  syncFleetCommons(callerSignal?: AbortSignal): Promise<FleetCommonsSyncResult> {
    return this.#runFenced(async () => {
      const config = this.#fleetCommons;
      if (!config) return { status: "disabled" } as const;
      // close() aborts an in-flight feed request instead of waiting out its timeout.
      const signal = this.#lifetimeSignal(callerSignal);
      return syncFleetCommons({
        config, storePath: this.#curationPath, embed: this.#embeddings, signal, maintenance: this.#maintenance,
        commit: apply => this.#serializeIndexWrites(async () => {
          const enqueue = <T>(run: () => Promise<T>) => this.#enqueue(run, "sync_fleet_commons", signal);
          const store = await enqueue(() => this.#getStore());
          // Purge-capable: a withdrawn entry is acknowledged only after its verified purge.
          if (!("internal" in store)) throw new Error("Fleet Commons requires a purge-capable QMD store (internal.db)");
          const result = await apply(store as AnalysisStore, enqueue, async () => {
            await this.#ensureSemanticChunking(store, signal);
            await this.#embed(store, { collection: FLEET_COMMONS_COLLECTION, chunkStrategy: "semantic", signal });
          });
          if (result.status !== "disabled" && result.changed) await enqueue(() => this.#refreshIndexStatus(store));
          return result;
        }, signal),
      });
    });
  }

  /** Cached Fleet Commons entries still servable now; re-read only after a commit, expiry checked in memory. */
  #currentFleet(): FleetCommonsEntry[] {
    const config = this.#fleetCommons;
    if (!config) return [];
    this.#fleetReader ??= new FleetCommonsReader(this.#curationPath, feedOrigin(config));
    return this.#fleetReader.current(config.allowExpired);
  }

  #freshFleetHits<T extends Pick<CorpusMemorySearchResult, "path">>(hits: readonly T[]): T[] {
    if (!hits.some(hit => hit.path.startsWith(FLEET_COMMONS_PREFIX))) return [...hits];
    const current = new Set(this.#currentFleet().map(fleetCommonsUri));
    return hits.filter(hit => !hit.path.startsWith(FLEET_COMMONS_PREFIX) || current.has(hit.path));
  }

  /**
   * Delivery-time recheck of already-selected hits (a raw Fleet entry can be retired or expire while a caller judges it):
   * Fleet hits not in the live cache under the running `allowExpired` policy are dropped. A cache that cannot be read
   * fails closed for Fleet hits only.
   */
  activeFleetHits<T extends Pick<CorpusMemorySearchResult, "path">>(hits: readonly T[]): T[] {
    try { return this.#freshFleetHits(hits); }
    catch { return hits.filter(hit => !hit.path.startsWith(FLEET_COMMONS_PREFIX)); }
  }

  /** Drop withdrawn revisions or changed session bodies/scopes without starting the store or waiting on maintenance. */
  activeMemoryHits(hits: readonly SessionHashHit[]): SessionHashHit[] {
    const current = this.activeFleetHits(hits);
    const projected = current.filter(hit => hit.path.startsWith(EXTRACTED_PREFIX));
    let extracted = new Set<string>();
    if (projected.length && !this.#closed) {
      try {
        extracted = new Set(this.#publishedScope(extractedKeys(this.#curationPath,
          projected.map(hit => hit.path.slice(EXTRACTED_PREFIX.length)))).map(key => EXTRACTED_PREFIX + extractedPath(key)));
      } catch { /* Fail closed for extracted facts only. */ }
    }
    let activeSession: (hit: SessionHashHit) => boolean = () => false;
    const db = (this.#store as Partial<AnalysisStore> | undefined)?.internal?.db;
    if (!this.#closed && db && this.#sessions && current.some(hit => hit.corpus === "sessions")) {
      try {
        this.#refreshSessionMetadata();
        const hasActiveHash = this.#prepareActiveHashCheck(this.#store, { requireDb: true });
        activeSession = hit => {
          const uri = parseQmdUri(hit.path);
          return !!uri && uri.collection === this.#sessions!.collection && !!hit.session &&
            this.#isActiveSessionDocument(uri.collection, uri.relativePath, hit[SESSION_HIT_HASH], hasActiveHash, {
              expected: hit.session,
            });
        };
      } catch { /* Fail closed for session hits only. */ }
    }
    return current.filter(hit => hit.path.startsWith(EXTRACTED_PREFIX) ? extracted.has(hit.path)
      : hit.corpus !== "sessions" || activeSession(hit));
  }

  #currentExtracted(paths?: readonly string[], filter?: SessionSearchFilter) {
    if (!this.#publishedExtraction) return [];
    return this.#publishedScope(extractedRecords(this.#curationPath, paths?.filter(path => path.startsWith(EXTRACTED_PREFIX))
      .map(path => path.slice(EXTRACTED_PREFIX.length))), filter);
  }

  #publishedScope<T extends { metadata: SessionMetadata }>(records: T[], filter?: SessionSearchFilter): T[] {
    const extraction = this.#publishedExtraction;
    if (!extraction) return [];
    const published = records.filter(r => extraction.chatTypes.includes(r.metadata.chatType));
    if (!filter) return published;
    const matches = sessionFilterPredicate(sessionFilterTerms(filter));
    return published.filter(r => matches(r.metadata));
  }

  /**
   * The current `sessions.chatTypes` policy, enforced at read time: a chat type removed from config stops
   * surfacing immediately, even before a resync physically retracts its already-indexed documents.
   */
  #sessionChatTypeAllowed(relativePath: string): boolean {
    const policy = this.#clusterSessionPolicy();
    return !!policy && sessionPathAllowed(policy, relativePath);
  }

  #sessionIsCurrent(metadata: SessionMetadata): boolean {
    const check = this.#sessions?.isCurrent;
    if (!check) return true;
    const indexed = this.#sessionManifest?.sessions[metadata.sessionId];
    try { return !!indexed && check(indexed); }
    catch { return false; }
  }

  #sessionProjectionMatches(path: string, metadata: SessionMetadata, hash: string): boolean {
    const projection = this.#sessionManifest?.sessions[metadata.sessionId];
    return projection?.documentPath === path && projection.projectionHash === hash &&
      this.#sessionChatTypeAllowed(path) && this.#sessionIsCurrent(metadata);
  }

  #prepareActiveHashCheck(
    store: ManagerStore | undefined,
    options?: { requireDb?: boolean },
  ): (collection: string, path: string, hash: string) => boolean {
    const db = (store as Partial<AnalysisStore> | undefined)?.internal?.db;
    if (!db) return () => !options?.requireDb;
    const active = db.prepare("SELECT hash FROM documents WHERE collection = ? AND path = ? AND active = 1");
    return (collection, path, hash) => {
      try { return active.get<{ hash: string }>(collection, path)?.hash === hash; }
      catch { return false; }
    };
  }

  #isActiveSessionDocument(
    collection: string,
    relativePath: string,
    hash: string | undefined,
    hasActiveHash: (collection: string, path: string, hash: string) => boolean,
    options?: {
      expected?: SessionMetadata;
      scope?: (metadata: SessionMetadata) => boolean;
      matchesSession?: (metadata: SessionMetadata) => boolean;
    },
  ): boolean {
    if (!hash) return false;
    const metadata = this.#sessionMetadata.get(relativePath);
    if (!metadata) return false;
    if (options?.expected && !sameSessionMetadata(metadata, options.expected)) return false;
    if (!this.#sessionProjectionMatches(relativePath, metadata, hash)) return false;
    if (options?.scope && !options.scope(metadata)) return false;
    if (options?.matchesSession && !options.matchesSession(metadata)) return false;
    return hasActiveHash(collection, relativePath, hash);
  }

  #clusterSessionPolicy(): ClusterSessionPolicy | undefined {
    const sessions = this.#sessions;
    return sessions && { collection: sessions.collection, chatTypes: sessions.chatTypes, pathOverrides: this.#sessionPathOverrides };
  }

  /** Review sources under the current chat-type policy: a removed chat type's projected paths stop resolving. */
  #reviewSources(corpora: readonly string[]): ResolvedSource[] {
    const chatTypes = this.#sessions?.chatTypes ?? [];
    return [...this.#sources.values()].filter(source => corpora.includes(source.corpus)).flatMap(source => source.kind !== "sessions"
      ? [source] : chatTypes.length ? [{ ...source, pattern: `*/@(${chatTypes.join("|")})/**/*.md` }] : []);
  }

  /** One-entry cache for the session slice only. Never retain publication, withdrawal or expiry decisions. */
  #allowedSessionPaths(sessions: ManagerSessionConfig, filter?: SessionSearchFilter) {
    const terms = filter && sessionFilterTerms(filter);
    const key = JSON.stringify([sessions.collection, sessions.chatTypes, terms]);
    if (this.#sessionPathsCache?.key === key) return this.#sessionPathsCache.allowed;
    const scoped = terms || [...this.#sessionMetadata.values()].some(m => !sessions.chatTypes.includes(m.chatType));
    const allowed = scoped ? sessionAllowedPaths(this.#sessionMetadata, sessions.collection,
      terms ?? sessionFilterTerms({}), sessions.chatTypes) : undefined;
    this.#sessionPathsCache = { key, allowed };
    return allowed;
  }

  /** Search scope: session-filtered transcripts plus currently published extracted memories and Fleet Commons entries. */
  #allowedPaths(collections: readonly string[], filter?: SessionSearchFilter, context?: MemoryRequestContext): AllowedDocumentPaths | undefined {
    const sessions = this.#sessions;
    let allowed: AllowedDocumentPaths | undefined;
    if (sessions && collections.includes(sessions.collection)) {
      const scope = sessions.scope?.(context);
      if (scope) {
        const matches = sessionFilterPredicate(sessionFilterTerms(filter ?? {}));
        allowed = { [sessions.collection]: [...this.#sessionMetadata].flatMap(([path, metadata]) =>
          sessions.chatTypes.includes(metadata.chatType) && matches(metadata) && scope(metadata) && this.#sessionIsCurrent(metadata) ? [path] : []) };
      } else {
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
  async #updateOwingPurge(store: ManagerStore, phases: SyncPhases, collections?: readonly string[], force?: boolean) {
    // Sessions and extracted facts are QMD projected collections: `update()` never globs them.
    const analysisStore = store as Partial<AnalysisStore>;
    const updateStart = performance.now();
    try {
      const update = await updateOwingPurge(this.#cleanupRemovedDocuments ? analysisStore.internal?.db : undefined,
        () => store.update({ collections: [...(collections ?? this.#indexCollections)] }));
      const changedDocuments = update.updated + update.removed;
      if ((update.indexed + changedDocuments > 0 || update.needsEmbedding > 0 || force) && analysisStore.internal) {
        this.#markAnalysisStale(analysisStore.internal.db);
      }
      return update.removed;
    } catch (error) {
      // QMD may commit earlier collections before a later collection fails.
      if (analysisStore.internal) this.#markAnalysisStale(analysisStore.internal.db);
      throw error;
    } finally {
      phases.updateMs = performance.now() - updateStart;
    }
  }

  /**
   * Settles the purge an attempted update owes. Runs under the index write lock but outside the operation chain, so
   * foreground searches never queue behind the purge worker. A later collection failing must not leave earlier removed
   * plaintext behind: the debt was owed before the update. The purge itself skips spawning when nothing changed, no
   * debt persists and no tombstone/orphan remains; an incomplete purge throws and keeps the debt for the next sync.
   */
  async #purgeRemoved(removedDocuments: number, phases: SyncPhases) {
    if (!this.#cleanupRemovedDocuments) return;
    const purgeStart = performance.now();
    for (let attempt = 0; ; attempt++) {
      try {
        // A retry owes no new debt: the busy attempt kept its tokens (marked compacted), so it only re-verifies the WAL.
        await this.#cleanupRemovedDocuments(removedDocuments, "superseded", attempt === 0 ? undefined : false);
        break;
      } catch (error) {
        // A concurrent read (cluster fetch, lex lane) outside the operation chain can briefly pin the WAL.
        const waitMs = WAL_BUSY_PURGE_RETRY_MS[attempt];
        if (waitMs === undefined || this.#closed || !walCheckpointBusy(error)) throw error;
        await delay(waitMs);
      }
    }
    phases.purgeMs = performance.now() - purgeStart;
  }

  /** Only background writers migrate the shared index, before their collection-scoped embed. */
  async #ensureSemanticChunking(store: ManagerStore, signal?: AbortSignal) {
    if (!this.#embeddings || this.#storeFactory) return;
    const configured = (store as AnalysisStore).internal.db.prepare(
      "SELECT value FROM store_config WHERE key = 'embedding_chunk_strategy'",
    ).get<{ value: string }>();
    if (configured?.value !== "semantic") await this.#embed(store, { chunkStrategy: "semantic", signal });
  }

  async #embed(store: ManagerStore, options: CancellableEmbedOptions) {
    this.#assertOpen();
    const signal = this.#lifetimeSignal(options.signal);
    signal.throwIfAborted();
    const cancellable = { ...options, signal };
    const result = await (this.#storeFactory ? store.embed(cancellable) : embedNative(store as AnalysisStore, cancellable));
    this.#recordEmbedding(result);
    const count = completedEmbeddingCount(result);
    const internal = (store as Partial<AnalysisStore>).internal;
    if (count && internal) this.#markAnalysisStale(internal.db);
    return count;
  }

  async #refreshIndexStatus(store: ManagerStore): Promise<void> {
    const status = await store.getStatus();
    const collections = await store.listCollections();
    this.#files = collections.reduce((total, collection) => total + collection.active_count, 0);
    this.#dirty = (this.#embeddings && status.needsEmbedding > 0) || this.#watchCollections.size > 0;
  }

  sync(params?: MemorySyncParams): Promise<void> {
    return this.#sync({ force: params?.force });
  }

  #sync({ force, watchOnly }: { force?: boolean; watchOnly?: boolean }): Promise<void> {
    return this.#serializeIndexWrites(async () => {
      let watched: string[] = [];
      try {
        const phases: SyncPhases = { updateMs: 0, purgeMs: 0, embedMs: 0 };
        let attempted = false;
        let removedDocuments = 0;
        let updated: { store: ManagerStore; collections: string[] | undefined } | undefined;
        try {
          updated = await this.#enqueue(async () => {
            watched = [...this.#watchCollections];
            if (watchOnly && !watched.length) return;
            this.#watchCollections.clear();
            this.#dirty = true;
            const store = await this.#getStore();
            const selected = watchOnly ? watched : this.#indexSources.filter(source => source.kind !== "sessions").map(source => source.collection);
            const collections = selected.length || this.#oodaAgentId ? selected : undefined;
            attempted = true;
            removedDocuments = await this.#updateOwingPurge(store, phases, collections, force);
            return { store, collections };
          }, "sync");
        } finally {
          // Even a failed update may have committed a prefix that owes this purge; sync resolves only once it certifies.
          if (attempted) await this.#purgeRemoved(removedDocuments, phases);
        }
        if (!updated) return;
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
      } catch (error) {
        if (!this.#closed) for (const collection of watched) this.#watchCollections.add(collection);
        throw error;
      }
    });
  }

  syncSessions(
    force = false,
    onPhase?: (phase: "projecting" | "indexing") => void,
    options: { persist?: (manifest: SessionManifest) => void; signal?: AbortSignal; beforeWrite?: () => void;
      workers?: SessionSyncWorkerTracker } = {},
  ): Promise<SessionSyncResult> {
    return this.#runFenced(async () => {
      options.signal?.throwIfAborted();
      const sessions = this.#sessions;
      if (!sessions) throw new Error('memory session sync requires a configured "sessions" corpus');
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
          if (options.persist) options.persist(manifest); else state.writeManifest(manifest);
          this.#adoptSessionSnapshot(manifest, () => state.revision());
        } },
        index,
        onIndexing: () => onPhase?.("indexing"),
      });
      return synced.result;
    });
  }

  /** QMD projected-collection adapter: session transcripts go straight into the index, never to disk. */
  #sessionIndex(store: ManagerStore, collection: string, signal?: AbortSignal): SessionIndex {
    const analysis = store as Partial<AnalysisStore>;
    let purged = false;
    let attemptedWrite = false;
    // Documents this batch actually withdrew (retracted or replaced away), as QMD reported them.
    let withdrawn = 0;
    // Whether every document this batch wrote kept all of its prior FTS terms (strict appends, new sessions): its purge
    // then owes only coalescable `appended` compaction. Any rewrite that may have dropped text clears it.
    let appendOnly = true;
    // Content hashes strict appends superseded (their orphans): the only orphans `appended` debt may defer compacting.
    // In memory only: after a crash the next purge cannot explain them and compacts at once.
    const explainedOrphans = new Set<string>();
    // Only a full replace can silently hard-delete residue: its footprint, measured under its write lock.
    let replaceFootprint: { before: ProjectionFootprint; after: ProjectionFootprint } | undefined;
    const purge = async () => {
      if (analysis.internal) {
        await purgeWithDebt(analysis as MaintenanceStore, "superseded", 0, false, { ...this.#maintenance, explainedOrphans });
      }
      explainedOrphans.clear();
      purged = true;
    };
    const priorDocument = (path: string) => analysis.internal?.db.prepare(`SELECT c.doc AS doc, d.hash AS hash, d.title AS title,
      d.active AS active FROM documents d LEFT JOIN content c ON c.hash = d.hash WHERE d.collection = ? AND d.path = ?`)
      .get(collection, path) as { doc: unknown; hash: string; title: string; active: number } | undefined;
    return {
      path: this.#dbPath,
      commit: apply => this.#enqueue(apply, "session_sync", signal),
      writeBatch: apply => this.#serializeIndexWrites(async () => {
        purged = false;
        attemptedWrite = false;
        const result = await apply().catch(async error => {
          // A partial or aborted mutation may already have committed; settle it before the next writer.
          if (attemptedWrite && !purged) await purge().catch(() => { /* The original error wins. */ });
          throw error;
        });
        if (purged && result !== undefined) await this.#refreshIndexStatus(store);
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
        let changedDocuments: number | undefined;
        let failed = true;
        try {
          changedDocuments = await mutateOwingPurge(db, mode, apply, count => count !== undefined &&
            projectionPurgeMode({ written: count - withdrawn, withdrawn, appended: appendOnly }, replaceFootprint));
          failed = false;
          return changedDocuments;
        } finally {
          // A thrown batch can have committed a prefix. Invalidate analysis once for either outcome.
          if ((failed || (changedDocuments ?? 0) > 0) && analysis.internal) this.#markAnalysisStale(analysis.internal.db);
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
            keepsEveryTerm(prior as { doc: string; title: string; active: number } | undefined, { doc: next.doc, title: next.title });
          if (appendOnly && prior && prior.hash !== next!.hash) explainedOrphans.add(prior.hash);
        }
        return written;
      },
      retract: async (path) => {
        const { deactivated } = await store.retractDocument(collection, path);
        if (deactivated) withdrawn += 1;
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
        if (!db) return replace();
        // QMD 3.3.1's document-only replace executes synchronously on this connection;
        // its nested transaction is a savepoint under our write lock. No model work here.
        db.exec("BEGIN IMMEDIATE");
        try {
          const generation = db.prepare("SELECT generation FROM collection_generations WHERE collection = ?")
            .get<{ generation: number }>(collection)?.generation ?? 0;
          if (generation !== expectedGeneration) {
            db.exec("ROLLBACK");
            return;
          }
          const before = projectionFootprint(db);
          const result = await replace();
          replaceFootprint = { before, after: projectionFootprint(db) };
          db.exec("COMMIT");
          return result;
        } catch (error) {
          try { db.exec("ROLLBACK"); } catch { /* SQLite may have rolled back already. */ }
          throw error;
        }
      },
      activePaths: async () => {
        if (!analysis.internal) throw new Error("memory session reconcile requires QMD's internal store");
        return analysis.internal.getActiveDocumentPaths(collection);
      },
      embed: async (options = {}) => {
        await purge();
        // The purge awaited a worker: re-check the lease fence, cancellation and manager state immediately before
        // mutating the index, so a lost lease, an aborted run or a concurrent close() never embeds.
        options.fence?.();
        options.signal?.throwIfAborted();
        this.#assertOpen();
        if (!this.#embeddings) return 0;
        await this.#ensureSemanticChunking(store, options.signal);
        options.fence?.();
        return this.#embed(store, { collection, chunkStrategy: "semantic", signal: options.signal });
      },
      ready: async () => !this.#embeddings || (await store.getStatus()).needsEmbedding === 0,
    };
  }

  /** Trusted corpus name behind a native QMD collection id (`source-…`); skills and unknown ids are `undefined`. */
  corpusForCollection(collection: string): string | undefined {
    if (collection === EXTRACTED_COLLECTION) return this.#publishedExtraction ? "extracted" : undefined;
    if (collection === FLEET_COMMONS_COLLECTION) return this.#fleetCommons ? "fleet" : undefined;
    const source = this.#sources.get(collection);
    return source && source.kind !== "skills" ? source.corpus : undefined;
  }

  /**
   * Runs the external HDBSCAN worker OUTSIDE `#operationChain`: only the short preflight and the result read are
   * queued, so foreground `memory_search` / Memory Whisperer turns never wait behind a minutes-long child process.
   * Concurrent reclusters still run one at a time (`#reclusterInFlight`), and `close()` waits for a running worker.
   * Input that changed while the worker ran (a sync marked analysis stale) leaves the new run marked stale too.
   */
  recluster(options?: MemoryReclusterOptions, callerSignal?: AbortSignal): Promise<MemoryAnalysisSummary> {
    if (this.#closed) return Promise.reject(new Error(MANAGER_CLOSED_ERROR));
    const signal = this.#lifetimeSignal(callerSignal);
    const run = () => this.#runFenced(async () => {
      // Analysis needs the completed vectors, unlike a foreground search.
      if (this.#indexWriteChain) await abortable(this.#indexWriteChain, signal);
      signal.throwIfAborted();
      const prepared = await this.#enqueue(async () => {
        if (!this.#analysisExecutable) {
          throw new Error("Memory analysis is unavailable: configure analysis.executable with an absolute worker path");
        }
        signal.throwIfAborted();
        const store = await this.#getAnalysisStore();
        const status = await store.getStatus();
        if (status.needsEmbedding > 0) {
          throw new Error(
            `Memory analysis requires an up-to-date QMD vector index: ${status.needsEmbedding} chunks need embedding. ` +
            "Run memory sync and retry memory_recluster after embedding finishes.",
          );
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
        if (this.#analysisInputEpoch === prepared.epoch) return summary;
        // The index moved under the worker: keep the run, but never present it as current.
        markMemoryAnalysisStale(db);
        return readAnalysisSummary(db) ?? summary;
      }, "analysis", signal);
    });
    const result = (this.#reclusterInFlight ?? Promise.resolve()).then(run, run);
    this.#reclusterInFlight = result.then(() => undefined, () => undefined);
    return abortable(result, signal);
  }

  #clusterSummaryInPolicy(
    holders: ReturnType<AnalysisStore["internal"]["db"]["prepare"]>,
    sessions: ClusterSessionPolicy,
    summary: MemoryClusterList["clusters"][number],
  ): MemoryClusterList["clusters"][number] {
    if (!summary.preview) return summary;
    const readable = holders.all<{ collection: string; path: string }>(summary.preview.hash)
      .some(row => row.collection !== sessions.collection || sessionPathAllowed(sessions, row.path));
    if (!readable) {
      const { preview: _omitted, ...rest } = summary;
      return rest;
    }
    const sourcePaths = summary.preview.sourcePaths.filter(path => sessionUriAllowed(sessions, path));
    return { ...summary, preview: { ...summary.preview, sourcePaths } };
  }

  listClusters(limit?: number, offset?: number): Promise<MemoryClusterList> {
    return this.#enqueue(async () => {
      const db = (await this.#getAnalysisStore()).internal.db;
      this.#refreshSessionMetadata();
      const sessions = this.#clusterSessionPolicy();
      return readSnapshot(db, () => {
        const list = readClusters(db, limit, offset);
        if (!sessions) return list;
        const holders = db.prepare("SELECT collection, path FROM documents WHERE hash = ? AND active = 1");
        return {
          ...list,
          clusters: list.clusters.map(cluster => this.#clusterSummaryInPolicy(holders, sessions, cluster)),
          ...(list.noise ? { noise: this.#clusterSummaryInPolicy(holders, sessions, list.noise) } : {}),
        };
      });
    }, "list_clusters");
  }

  reviewClaim(params: Omit<Parameters<typeof reviewIndexedClaim>[0], "db" | "sources" | "read"> & { corpora: readonly string[] }) {
    return this.#review(params.signal, context => reviewIndexedClaim({ ...params, ...context, sources: this.#reviewSources(params.corpora) }));
  }

  reviewCluster(params: Omit<Parameters<typeof reviewClusterIngestion>[0], "db" | "sources" | "read"> & { corpora: readonly string[] }) {
    return this.#review(params.signal, context => reviewClusterIngestion({ ...params, ...context, sources: this.#reviewSources(params.corpora) }));
  }

  async #review<T>(callerSignal: AbortSignal, run: (context: Pick<Parameters<typeof reviewIndexedClaim>[0], "db" | "signal" | "read">) => Promise<T>): Promise<T> {
    const signal = this.#lifetimeSignal(callerSignal);
    signal.throwIfAborted();
    const store = await abortable(this.#enqueue(async () => {
      signal.throwIfAborted();
      const store = await this.#getAnalysisStore();
      signal.throwIfAborted();
      return store;
    }, "review"), signal);
    const read = <R>(work: () => R) => {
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

  fetchCluster(params: {
    clusterId: string;
    topK?: number;
    offset?: number;
    sort?: MemoryClusterSort;
  }): Promise<MemoryClusterDetail> {
    const inline = () => this.#enqueue(async () => {
      const db = (await this.#getAnalysisStore()).internal.db;
      this.#refreshSessionMetadata();
      const sessions = this.#clusterSessionPolicy();
      const request: ClusterRead = {
        ...params,
        sessionCollections: this.#indexSources.filter(source => source.kind === "sessions").map(source => source.collection),
        maxDuplicateGroups: this.#maxDuplicateGroups,
        ...(sessions ? { sessions: { ...sessions, chatTypes: [...sessions.chatTypes] } } : {}),
      };
      return this.#applyClusterInspection(params, inspectCluster(db, request, this.#getCuration().annotations()));
    }, "fetch_cluster");

    if (this.#storeFactory || this.#dbPath === ":memory:") return inline();

    return this.#runFenced(async () => {
      // Wait for prior index/analysis commits without blocking subsequent live searches in #operationChain.
      await this.#operationChain;
      this.#assertOpen();
      await this.#getAnalysisStore();
      this.#refreshSessionMetadata();
      const request: ClusterRead = {
        ...params,
        sessionCollections: this.#indexSources.filter(source => source.kind === "sessions").map(source => source.collection),
        maxDuplicateGroups: this.#maxDuplicateGroups,
      };
      const maxWorkerAttempts = 3;
      let inspected: ReturnType<typeof inspectCluster> | undefined;
      for (let attempt = 0; attempt < maxWorkerAttempts; attempt++) {
        const sessions = this.#clusterSessionPolicy();
        request.sessions = sessions && { ...sessions, chatTypes: [...sessions.chatTypes] };
        const candidate = await this.#readClusterOnWorker(request);
        this.#assertOpen();
        if (!request.sessions) { inspected = candidate; break; }
        // A manifest write or policy change during the worker read invalidates both its page and its task proposals.
        this.#refreshSessionMetadata();
        if (request.sessions.pathOverrides === this.#sessionPathOverrides && request.sessions.collection === this.#sessions?.collection &&
          JSON.stringify(request.sessions.chatTypes) === JSON.stringify(this.#sessions.chatTypes)) {
          inspected = candidate;
          break;
        }
      }
      if (!inspected) return inline();
      return this.#applyClusterInspection(params, inspected);
    });
  }

  /**
   * Hold one caller-scoped warm `cluster-read-worker` across a multi-cluster pass (e.g. Steward Crystals) instead of
   * spawning and tearing down a fresh worker thread on every `fetchCluster` page. Scoped via `AsyncLocalStorage` and
   * FIFO-serialized so concurrent callers (such as agent cluster tools) never collide on the leased worker.
   */
  async withClusterReader<T>(fn: () => Promise<T>): Promise<T> {
    if (this.#clusterReaderLease.getStore()) return fn();
    const lease: {
      reader?: ReturnType<typeof openWorkerReader<ClusterReadRequest, ReturnType<typeof inspectCluster>>>;
      queue: Promise<unknown>;
      closed: boolean;
    } = { queue: Promise.resolve(), closed: false };
    try {
      return await this.#clusterReaderLease.run(lease, fn);
    } finally {
      lease.closed = true;
      await lease.queue.catch(() => {});
      const reader = lease.reader;
      lease.reader = undefined;
      if (reader) await reader.close();
    }
  }

  #applyClusterInspection(
    params: { sort?: MemoryClusterSort },
    inspected: ReturnType<typeof inspectCluster>,
  ): MemoryClusterDetail {
    const { detail, duplicates, locations } = inspected;
    const ambiguousTasks: Parameters<CurationStore["addTask"]>[0][] = [];
    if (params.sort === "date_asc" || params.sort === "date_desc") {
      for (const member of detail.members ?? []) {
        if (member.eventTime !== null) continue;
        const safe = parseSafeVirtualPath(member.eventTimeSource, this.#sources);
        if (!safe) continue;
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
    const duplicateTasks: Parameters<CurationStore["addTask"]>[0][] = [];
    for (const row of duplicates) {
      const source = this.#sources.get(row.collection);
      if (!source || source.kind === "sessions") continue;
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
        for (const location of locations) curation.updateAnnotationLocation(location);
        for (const task of ambiguousTasks) curation.addTask(task);
        for (const task of duplicateTasks) curation.addTask(task);
      });
    }
    return detail;
  }

  async #readClusterOnWorker(request: ClusterRead) {
    // Always snapshot annotations via node:sqlite here; never open unblock-memory.sqlite with better-sqlite3 in the worker.
    const annotations = this.#getCuration().annotations();
    const lease = this.#clusterReaderLease.getStore();
    if (lease && !lease.closed) {
      const run = async () => {
        const active = lease.reader ??= openWorkerReader<ClusterReadRequest, ReturnType<typeof inspectCluster>>(
          resolveWorkerSpec(new URL("./cluster-read-worker.ts", import.meta.url)),
          { workerData: { dbPath: this.#dbPath }, tracker: this.#clusterWorkers, closeOnFence: true });
        try {
          return await active.request({ ...request, annotations });
        } catch (error) {
          if (lease.reader === active) lease.reader = undefined;
          await active.close().catch(() => {});
          throw error;
        }
      };
      const result = lease.queue.then(run, run);
      lease.queue = result.then(() => undefined, () => undefined);
      return result;
    }
    const reader = openWorkerReader<ClusterReadRequest, ReturnType<typeof inspectCluster>>(
      resolveWorkerSpec(new URL("./cluster-read-worker.ts", import.meta.url)),
      { workerData: { dbPath: this.#dbPath }, tracker: this.#clusterWorkers, closeOnFence: true });
    try { return await reader.request({ ...request, annotations }); }
    finally { await reader.close(); }
  }

  async listMaintenanceTasks(params: { status?: MaintenanceStatus; limit?: number; offset?: number } = {}): Promise<(MaintenanceTask & {
    indexPresence?: ReturnType<typeof qualityTaskPresence>;
  })[]> {
    return this.#runFenced(async () => {
      await this.#operationChain;
      const tasks = this.#getCuration().listTasks(params);
      if (!tasks.some(task => task.type === "quality_review")) return tasks;
      const store = await this.#getAnalysisStore();
      const fingerprints = new Map<string, Set<string>>();
      return tasks.map(task => ({ ...task, indexPresence: qualityTaskPresence(store.internal.db, task, fingerprints) }));
    });
  }

  async auditQuality(params: {
    corpora: readonly string[]; apiKey: string; endpoint?: string; model?: string; timeoutMs: number; minNoise: number;
    limit?: number; after?: QualityCursor; signal: AbortSignal;
  }) {
    if (this.#qualityAuditRunning) return { status: "busy" as const };
    this.#qualityAuditRunning = true;
    try {
      if (this.#operationChain) await abortable(this.#operationChain, params.signal);
      params.signal.throwIfAborted();
      const store = await this.#getAnalysisStore();
      params.signal.throwIfAborted();
      if (this.#closed) return { status: "unavailable" as const };
      return await auditQualityPage({
        ...params, db: store.internal.db, curation: this.#getCuration(),
        sources: [...this.#sources.values()].filter(source =>
          source.kind !== "skills" && params.corpora.includes(source.corpus)),
        isActive: () => !this.#closed,
      });
    } finally {
      this.#qualityAuditRunning = false;
    }
  }

  recordMaintenanceTaskFailure(params: Parameters<CurationStore["recordTaskFailure"]>[0]) {
    return this.#getCuration().recordTaskFailure(params);
  }

  updateMaintenanceTask(params: {
    id: string;
    status: Exclude<MaintenanceStatus, "pending">;
    note?: string;
    annotation?: {
      scope: "chunk" | "document";
      eventTime: string;
      basis: TemporalBasis;
      evidence: string;
    };
  }) {
    return this.#getCuration().updateTask(params);
  }

  #getCuration(): CurationStore {
    this.#assertOpen();
    this.#curation ??= new CurationStore(this.#curationPath);
    return this.#curation;
  }

  async #getAnalysisStore(): Promise<AnalysisStore> {
    const store = await this.#getStore();
    if (!("internal" in store)) throw new Error("Memory analysis requires the QMD SQLite store");
    return store as AnalysisStore;
  }

  #markAnalysisStale(db: AnalysisStore["internal"]["db"]): void {
    this.#analysisInputEpoch += 1;
    markMemoryAnalysisStale(db);
  }

  #enqueue<T>(run: () => Promise<T>, opName = "operation", signal?: AbortSignal, timings?: RetrievalTimings): Promise<T> {
    if (this.#closed) return Promise.reject(new Error(MANAGER_CLOSED_ERROR));
    if (signal?.aborted) return Promise.reject(signal.reason);
    const predecessor = this.#queueHolder ?? this.#queueTail;
    if (timings && predecessor) timings.queueHolder = predecessor;
    this.#queueTail = opName;
    const guardedRun = async () => {
      this.#assertOpen();
      signal?.throwIfAborted();
      this.#queueHolder = opName;
      try { return await run(); } finally { this.#queueHolder = undefined; }
    };
    const previous = this.#operationChain ?? Promise.resolve();
    const result = (signal ? abortable(previous, signal) : previous).then(guardedRun);
    // Cancelling admission must not let the next caller overtake the still-running predecessor.
    const settled = Promise.allSettled([previous, result]).then(() => {
      if (this.#operationChain === settled) this.#queueTail = undefined;
    });
    this.#operationChain = settled;
    return result;
  }

  #serializeIndexWrites<T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const previous = this.#indexWriteChain ?? Promise.resolve();
    let started = false;
    const guarded = () => {
      this.#assertOpen();
      signal?.throwIfAborted();
      started = true;
      return run();
    };
    const result = (signal ? abortable(previous, signal) : previous).then(guarded);
    this.#indexWriteChain = result.then(
      () => undefined,
      () => (started ? undefined : previous),
    );
    return result;
  }

  async search(
    query: string,
    opts?: CorpusSearchOptions,
  ): Promise<CorpusMemorySearchResult[]> {
    const started = performance.now();
    const operation = "vector";
    let results: CorpusMemorySearchResult[];
    try {
      results = this.#freshFleetHits(await this.#search(query, opts));
    } catch (error) {
      this.#retrievalTelemetry.record(operation, { elapsedMs: performance.now() - started,
        outcome: opts?.signal?.aborted ? "cancelled" : "failed" });
      throw error;
    }
    this.#retrievalTelemetry.record(operation, { elapsedMs: performance.now() - started,
      outcome: results.length ? "ok" : "empty", results: results.length,
      contextChars: results.reduce((sum, hit) => sum + hit.snippet.length, 0) });
    return results;
  }

  async #search(query: string, opts?: CorpusSearchOptions): Promise<CorpusMemorySearchResult[]> {
    return this.#runFenced(async () => {
      if (opts?.sources && !opts.sources.includes("memory")) return [];
      if (this.#sources.size === 0) return [];
      const collections = this.#recallCollections(opts?.corpora, opts?.requestContext);
      if (!collections.length) return [];
      opts?.signal?.throwIfAborted();
      if (this.#operationChain) await abortable(this.#operationChain, opts?.signal);
      const sessions = this.#sessions;
      opts?.signal?.throwIfAborted();
      if (sessions && collections.includes(sessions.collection)) {
        this.#refreshSessionMetadata();
      }
      const store = await this.#getStore();
      opts?.signal?.throwIfAborted();
      const allowedPaths = this.#allowedPaths(collections, opts?.sessionFilter, opts?.requestContext);
      if (!this.#embeddings) {
        const native = store as QMDStore;
        const hits = await discoverLaneCandidates(native, query, collections, "lex", { signal: opts?.signal,
          allowedPaths, candidatesPerLane: opts?.maxResults ?? 5 });
        return this.#renderSearchHits(hits.map(hit => ({
          ...hit, chunkPos: hit.bestChunkPos, chunkLen: hit.bestChunk.length, displayPath: hit.file, score: hit.bm25?.score ?? 0,
        })), store, opts);
      }
      const limit = opts?.maxResults ?? 5, minScore = opts?.minScore ?? 0.3;
      const hits = this.#vectorDbPath
        ? (await scanQueryVector(store as QMDStore, this.#vectorDbPath, query, limit, collections,
          { allowedPaths, signal: opts?.signal })).filter(hit => hit.score >= minScore)
          .map(({ filepath: file, displayPath, body = "", chunkPos = 0, chunkLen = 0, score, ref, modifiedAt }) =>
            ({ file, displayPath, body, bestChunk: body.slice(chunkPos, chunkPos + chunkLen), chunkPos, chunkLen, score, ref,
              ...(modifiedAt ? { modifiedAt } : {}) }))
        : await store.vsearch(query, { collection: collections, limit, minScore, allowedPaths, expand: false });
      opts?.signal?.throwIfAborted();
      return this.#renderSearchHits(hits, store, opts);
    });
  }

  /** Shared discovery: exact trained recipe, scoped before either retrieval lane. */
  async searchCandidates(queries: QueryPair, opts: CorpusSearchOptions): Promise<CorpusMemorySearchResult[]> {
    const [result] = await this.#searchCandidateJob([queries], opts, true);
    if (result!.status === "rejected") throw result!.reason;
    return this.#freshFleetHits(result!.value);
  }

  /**
   * Multi-topic discovery in ONE serialized job: one queue slot behind background indexing, one metadata refresh
   * and store setup, then each topic's lanes in order. A failed topic settles alone; cancellation fails the job.
   */
  async searchCandidateTopics(topics: readonly QueryPair[], opts: CorpusSearchOptions):
    Promise<PromiseSettledResult<CorpusMemorySearchResult[]>[]> {
    return (await this.#searchCandidateJob(topics, opts, false)).map(result =>
      result.status === "fulfilled" ? { status: "fulfilled", value: this.#freshFleetHits(result.value) } : result);
  }

  async #searchCandidateJob(topics: readonly QueryPair[], opts: import("./memory-search.js").CandidateSearchOptions, rethrow: boolean):
    Promise<PromiseSettledResult<CorpusMemorySearchResult[]>[]> {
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
          if (timings) timings.topicsCompleted = topics.length;
          return topics.map(() => ({ status: "fulfilled" as const, value: [] }));
        }
        const allowedPaths = await timeStage("metadataMs", timings, signal, async () => {
          if (this.#sessions && collections.includes(this.#sessions.collection)) {
            const reloaded = this.#refreshSessionMetadata();
            if (timings && !signal?.aborted) timings.metadataReloads = Number(reloaded);
          }
          return this.#allowedPaths(collections, opts.sessionFilter, opts.requestContext);
        });
        const store = await timeStage("storeSetupMs", timings, signal, () => this.#getAnalysisStore()) as QMDStore;
        const settled: PromiseSettledResult<CorpusMemorySearchResult[]>[] = [];
        const documents = new Map<string, PassageDocument>();
        for (const [index, queries] of topics.entries()) {
          opts.signal?.throwIfAborted();
          if (index > 0 && (opts.judgmentSignal?.aborted ||
            (opts.turnDeadlineAt !== undefined && performance.now() >= opts.turnDeadlineAt))) break;
          if (timings) timings.activeTopicIndex = index;
          try {
            settled.push({ status: "fulfilled", value: await this.#discoverCandidates(store, queries, collections, allowedPaths, opts, documents) });
          } catch (reason) {
            if (rethrow || signal?.aborted) throw reason;
            settled.push({ status: "rejected", reason });
          } finally {
            if (timings && !signal?.aborted) {
              timings.topicsCompleted = index + 1;
              delete timings.activeTopicIndex;
            }
          }
          signal?.throwIfAborted();
        }
        return settled;
      }, "search", signal, timings);
    } finally { endQueueWait(); }
  }

  #recallCollections(corpora: readonly string[] | undefined, context: MemoryRequestContext | undefined) {
    const collections = this.#collectionNames(corpora);
    return !this.#legacyRecall || this.#legacyRecall(context) ? collections :
      collections.filter(name => this.#sources.get(name)?.kind !== "legacy");
  }

  async #discoverCandidates(store: QMDStore, queries: QueryPair, collections: string[],
    allowedPaths: AllowedDocumentPaths | undefined, opts: CorpusSearchOptions,
    documents: Map<string, PassageDocument>): Promise<CorpusMemorySearchResult[]> {
    const { timings, signal } = opts;
    const RRF_K = 60;
    const hits = new Map<string, { hit: PassageHit; rrfScore: number; topRank: number }>();
    const laneOptions = { signal, allowedPaths,
      ...(this.#candidatesPerLane !== undefined ? { candidatesPerLane: this.#candidatesPerLane } : {}) };
    const trace = vectorTrace(timings, signal);
    // File-backed worker path: start the vec query embedding (model threads) before the synchronous BM25 scan so the two
    // overlap. Lanes still merge lex-then-vec, so RRF scores and tie-breaking match the sequential order. `vectorMs`
    // spans from the embedding's start, so its stage parts (embedding + worker scan) never exceed it.
    const overlapped = this.#embeddings && this.#vectorDbPath !== undefined;
    let endVector: (() => void) | undefined;
    let queryEmbedding: LaneCandidateOptions["queryEmbedding"];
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
      for (const lane of ["lex", "vec"] as const) {
        if (lane === "vec" && !this.#embeddings) continue;
        opts.signal?.throwIfAborted();
        let candidates;
        if (timings) timings.activeLane = lane;
        const discover = () => discoverLaneCandidates(store, queries[lane], collections, lane, { ...laneOptions,
          ...(lane === "vec" ? { vectorDbPath: this.#vectorDbPath, trace, queryEmbedding } : {}) });
        try {
          candidates = lane === "vec" && endVector ? await discover().finally(endVector)
            : await timeStage(lane === "lex" ? "bm25Ms" : "vectorMs", timings, signal, discover);
        } finally {
          if (timings && !signal?.aborted) delete timings.activeLane;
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
            if (ref && ref.seq !== null && existing.hit.ref?.seq === null) existing.hit.ref = ref;
            if (!existing.hit.modifiedAt && hit.modifiedAt) existing.hit.modifiedAt = hit.modifiedAt;
          } else {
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
    } finally {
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

  async #renderSearchHits(
    hits: readonly PassageHit[],
    store: ManagerStore, opts?: Pick<CorpusSearchOptions, "maxSnippetChars" | "signal" | "sessionFilter" | "requestContext">, whisperer = false,
    documents = new Map<string, PassageDocument>(),
  ): Promise<CorpusMemorySearchResult[]> {
    const tokenizer = this.#embeddings ? (store as Partial<AnalysisStore>).internal?.llm : undefined;
    const results: SessionHashHit[] = [];
    const current = new Map(this.#currentExtracted(hits.map(hit => hit.file), opts?.sessionFilter).map(r => [extractedUri(r), r]));
    const fleet = new Map(hits.some(hit => hit.file.startsWith(FLEET_COMMONS_PREFIX))
      ? this.#currentFleet().map(entry => [fleetCommonsUri(entry), entry]) : []);
    const matchesSession = opts?.sessionFilter && sessionFilterPredicate(sessionFilterTerms(opts.sessionFilter));
    const scope = this.#sessions?.scope?.(opts?.requestContext);
    const sessionPrefix = this.#sessions && `qmd://${this.#sessions.collection}/`;
    const checkSessions = !whisperer && sessionPrefix && hits.some(hit => hit.file.startsWith(sessionPrefix));
    if (checkSessions) this.#refreshSessionMetadata();
    for (const hit of hits) {
      opts?.signal?.throwIfAborted();
      // Proactive hints must retain the entire matched chunk, even when expanded
      // turn/message context exceeds their budget. Ordinary search is unchanged.
      // Fleet Commons passages are bounded to the budget by renderFleetHit instead.
      const uri = parseQmdUri(hit.file);
      if (uri?.collection !== FLEET_COMMONS_COLLECTION && hit.bestChunk.length > (opts?.maxSnippetChars ?? Infinity)) continue;
      const { ref } = hit;
      const locator: RecallLocatorBase | undefined = this.#trackRecallLocators ? {
        docHash: ref?.docHash,
        qmdSeq: ref?.seq ?? undefined,
        chunkPos: ref?.chunkPos ?? hit.chunkPos,
        chunkLen: ref?.chunkLen ?? hit.chunkLen,
      } : undefined;
      if (uri?.collection === EXTRACTED_COLLECTION) {
        const item = renderExtractedHit(hit, current.get(hit.file), locator, opts?.maxSnippetChars);
        if (item) results.push(item);
        continue;
      }
      if (uri?.collection === FLEET_COMMONS_COLLECTION) {
        const item = renderFleetHit(hit, fleet.get(hit.file), locator, opts?.maxSnippetChars);
        if (item) results.push(item);
        continue;
      }
      const source = uri ? this.#sources.get(uri.collection) : undefined;
      if (!uri || !source?.corpus) continue;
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
            (matchesSession && !matchesSession(session)) || (scope && !scope(session))) continue;
      }
      const item = await this.#renderIndexedHit(hit, source, uri.relativePath, document, locator, {
        tokenizer, maxSnippetChars: opts?.maxSnippetChars, whisperer,
      });
      if (item) results.push(item);
    }
    // Expansion above can yield; do not hand off a transcript revoked during token counting.
    if (checkSessions) this.#refreshSessionMetadata();
    const hasActiveHash = checkSessions ? this.#prepareActiveHashCheck(store) : undefined;
    const finalPaths = new Set(this.#currentExtracted(results.map(hit => hit.path), opts?.sessionFilter).map(extractedUri));
    return results.filter(hit => {
      if (hit.path.startsWith(EXTRACTED_PREFIX)) return finalPaths.has(hit.path);
      if (!checkSessions || hit.corpus !== "sessions") return true;
      const uri = parseQmdUri(hit.path);
      return !!uri && !!hit.session && this.#isActiveSessionDocument(
        uri.collection, uri.relativePath, hit[SESSION_HIT_HASH], hasActiveHash!, {
          expected: hit.session,
          scope,
          matchesSession,
        },
      );
    });
  }

  async #renderIndexedHit(
    hit: PassageHit,
    source: ResolvedSource,
    relativePath: string,
    document: PassageDocument,
    locator: RecallLocatorBase | undefined,
    { tokenizer, maxSnippetChars, whisperer }: {
      tokenizer: AnalysisStore["internal"]["llm"] | undefined;
      maxSnippetChars?: number;
      whisperer: boolean;
    },
  ): Promise<CorpusMemorySearchResult | undefined> {
    const { corpus } = source;
    const { session, messages } = document;
    const contextSpan = messages ? sessionContextSpans(hit.body, hit.chunkPos, messages) : undefined;
    const messageTimestamp = contextSpan?.message.timestamp;
    const messageTimestampMs = contextSpan?.message.timestampMs;
    const selected = whisperer ? await renderMemoryPassage(hit, messages ? document : undefined)
      : corpus === "sessions" && this.#sessions && tokenizer
      ? await expandSessionSearchHit(
          hit,
          this.#sessions.maxExpandedTokens,
          (text) => tokenizer.countTokens(text),
          maxSnippetChars,
          document,
        )
      : { text: hit.bestChunk, position: hit.chunkPos };
    if (!selected?.text) return;
    const span = document.lines(selected.position, selected.sourceText ?? selected.text);
    const item: SessionHashHit = {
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
      const isMemoryDateSource = corpus !== "sessions" && (
        corpus === "memory" || basename(source.root) === "memory" || /(?:^|\/)memory\//u.test(relativePath)
      );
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

  async listSkills(): Promise<SkillCatalogEntry[]> {
    return this.#getSkillCatalog().map((entry) => ({ ...entry }));
  }

  skillAliases(canonicalPath: string): readonly string[] {
    this.#getSkillCatalog();
    return this.#skillCatalog?.aliases.get(canonicalPath) ?? [];
  }

  #getSkillCatalog(): readonly SkillCatalogEntry[] {
    this.#assertOpen();
    if (!this.#hasSkills) return [];
    this.#startWatcher();
    if (!this.#skillCatalog) {
      const byName = new Map<string, SkillCatalogEntry & { canonicalPath: string }>();
      const aliases = new Map<string, string[]>();
      for (const source of this.#sources.values()) {
        if (source.kind !== "skills") continue;
        for (const entry of readSkillSource(source)) {
          const canonical = resolveConfiguredSkillPath(this.#workspaceDir, entry.path, [source]);
          if (!canonical) continue;
          if (canonical !== entry.path) {
            const paths = aliases.get(canonical);
            if (paths) paths.push(entry.path);
            else aliases.set(canonical, [entry.path]);
          }
          const key = entry.name.toLowerCase();
          if (!byName.has(key)) byName.set(key, { ...entry, canonicalPath: canonical });
        }
      }
      // Resolved once per catalog build, so per-turn consumers skip realpath/stat/glob work for every skill.
      const entries = [...byName.values()];
      const catalogRevision = skillCatalogRevision(entries.map(entry => [entry.canonicalPath, entry] as const));
      this.#skillCatalog = { entries: entries.map(entry => ({ ...entry, catalogRevision })), aliases };
    }
    return this.#skillCatalog.entries;
  }

  #searchSkillsLexical(
    catalog: readonly SkillCatalogEntry[],
    query: string,
    minScore: number,
    limit: number,
    signal?: AbortSignal,
  ): SkillSearchCandidate[] {
    const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    const queryWords = words(query), terms = new Set(queryWords);
    if (!terms.size) return [];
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

  #ensureSkillEmbeddings(
    llm: NonNullable<AnalysisStore["internal"]["llm"]>,
    formatDocForEmbedding: (doc: string, title?: string, model?: string) => string,
  ): Promise<SkillIndexEntry[]> | undefined {
    let skillIndex = this.#skillIndex;
    const indexed = this.#skillEmbeddings, retryAfter = this.#skillRetryAfter;
    const missing = skillIndex ? [] : this.#getSkillCatalog().filter(skill =>
      !indexed.has(skill.name) && (retryAfter.get(skill.name) ?? 0) <= Date.now());
    if (missing.length) {
      const pending = (async () => {
        try {
          const embeddings = await llm.embedBatch(
            missing.map(candidate => formatDocForEmbedding(candidate.description, candidate.name, llm.embedModelName)),
          );
          missing.forEach((candidate, index) => {
            const embedding = embeddings[index]?.embedding;
            if (embedding?.length) {
              indexed.set(candidate.name, { ...candidate, score: 0, embedding });
              retryAfter.delete(candidate.name);
            }
          });
        } catch (error) {
          if (!indexed.size) throw error;
        } finally {
          const retryAt = Date.now() + SKILL_EMBED_RETRY_MS;
          for (const candidate of missing) if (!indexed.has(candidate.name)) retryAfter.set(candidate.name, retryAt);
        }
        return [...indexed.values()];
      })();
      skillIndex = pending.finally(() => {
        if (this.#skillIndex === skillIndex) this.#skillIndex = undefined;
      });
      this.#skillIndex = skillIndex;
      // The query/caller may leave before the shared catalog batch settles.
      const settled = skillIndex.then(() => undefined, () => undefined);
      this.#skillBatches.add(settled);
      void settled.then(() => this.#skillBatches.delete(settled));
    }
    return skillIndex;
  }

  async searchSkills(query: string, minScore: number, limit: number, signal?: AbortSignal): Promise<SkillSearchCandidate[]> {
    return abortable(this.#runFenced(async () => {
      signal?.throwIfAborted();
      const catalog = this.#getSkillCatalog();
      if (!catalog.length) return [];
      if (!this.#embeddings) return this.#searchSkillsLexical(catalog, query, minScore, limit, signal);
      await abortable(this.#operationChain ?? Promise.resolve(), signal);
      signal?.throwIfAborted();
      return this.#withSkillStore(async (store: Partial<AnalysisStore>) => {
        if (!store.internal?.llm) throw new Error("Skill Whisperer requires the QMD embedding model");
        const llm = store.internal.llm;
        const { formatDocForEmbedding, formatQueryForEmbedding } = await import("@unblocklabs/qmd");
        this.#assertOpen();
        signal?.throwIfAborted();
        const skillIndex = this.#ensureSkillEmbeddings(llm, formatDocForEmbedding);
        if (!skillIndex && !this.#skillEmbeddings.size) throw new Error("Skill Whisperer embedding unavailable");
        // The caller can detach, but the store must stay in use until its query embedding settles.
        const queryEmbedding = await llm.embed(formatQueryForEmbedding(query, llm.embedModelName), { isQuery: true });
        signal?.throwIfAborted();
        const candidates = skillIndex ? await abortable(skillIndex, signal) : [...this.#skillEmbeddings.values()];
        signal?.throwIfAborted();
        if (!candidates.length || !queryEmbedding?.embedding.length) throw new Error("Skill Whisperer embedding unavailable");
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

  #withSkillStore<T>(use: (store: ManagerStore) => Promise<T>): Promise<T> {
    if (this.#store || this.#storePromise || this.#storeFactory) return this.#getStore().then(use);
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

  async #retireSkillStore(): Promise<void> {
    const pending = this.#skillStorePromise;
    if (!pending) return;
    await Promise.all(this.#skillStoreUsers);
    await Promise.all(this.#skillBatches);
    const store = await pending.catch(() => undefined);
    this.#skillStorePromise = undefined;
    await store?.close();
  }

  async #resolveDocidPath(relPath: string, signal?: AbortSignal): Promise<string | undefined> {
    if (!this.#oodaAgentId || !/^#?[a-f\d]{6,64}$/iu.test(relPath)) return undefined;
    if (this.#operationChain) await abortable(this.#operationChain, signal);
    signal?.throwIfAborted();
    const prefix = relPath.replace(/^#/u, "").toLowerCase();
    const { internal: { db } } = await this.#getAnalysisStore();
    const matches = db.prepare(`SELECT 'qmd://' || collection || '/' || path AS filepath
      FROM documents WHERE active=1 AND hash GLOB ? LIMIT 2`).all<{ filepath: string }>(`${prefix}*`);
    if (matches.length > 1) throw new Error("Ambiguous QMD docid; use a longer docid or the exact path");
    return matches[0]?.filepath;
  }

  async #readOodaCitation(
    relPath: string,
    params: MemoryReadParams,
    notFound: () => MemoryReadResult,
  ): Promise<MemoryReadResult | undefined> {
    const sessions = this.#sessions;
    const transcriptSource = sessions?.transcriptSource;
    if (!sessions || transcriptSource?.kind !== "ooda") return undefined;
    const citation = /^([^/\s]+):(\d+)$/u.exec(relPath);
    if (!citation) return undefined;
    const sessionId = citation[1]!, seq = Number(citation[2]);
    if (!Number.isSafeInteger(seq)) return notFound();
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

  // OpenClaw's line-only read contract cannot return a stale cursor.
  readFile(params: MemoryReadParams & { cursor?: undefined }): Promise<Exclude<MemoryReadResult, { status: "stale_cursor" }>>;
  readFile(params: MemoryReadParams): Promise<MemoryReadResult>;
  async readFile(params: MemoryReadParams): Promise<MemoryReadResult> {
    return this.#runFenced(async () => {
      const { from, lines, cursor } = params;
      let relPath = params.relPath;
      const notFound = (): MemoryReadResult => cursor ? staleReadCursor(relPath) :
        { status: "not_found", text: "", path: relPath };
      if (params.docid) {
        const resolved = await this.#resolveDocidPath(relPath, params.signal);
        if (!resolved) return notFound();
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
      if (oodaResult) return oodaResult;
      const virtual = parseSafeVirtualPath(relPath, this.#sources);
      const candidates = virtual ? [virtual] : this.#oodaAgentId
        ? workspaceVirtualPaths(relPath, this.#workspaceDir, this.#sources) : [];
      for (const safe of candidates) {
        if (safe.source.kind === "skills") return notFound();
        if (safe.source.kind === "legacy" && this.#legacyRecall && !this.#legacyRecall(params.requestContext)) return notFound();
        if (this.#operationChain) await abortable(this.#operationChain, params.signal);
        params.signal?.throwIfAborted();
        const store = await this.#getStore();
        const doc = await store.get(safe.normalized, { includeBody: true });
        if ("error" in doc || doc.filepath !== safe.normalized || doc.body === undefined) continue;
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

  status(): MemoryProviderStatus {
    const corpora = new Map<string, ResolvedSource[]>();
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

  async probeEmbeddingAvailability(): Promise<MemoryEmbeddingProbeResult> {
    return this.#runFenced(async () => {
      await this.#getStore();
      return { ok: true, checked: true, checkedAtMs: Date.now() };
    });
  }

  async probeVectorAvailability(): Promise<boolean> {
    return this.#runFenced(async () => {
      const status = await (await this.#getStore()).getStatus();
      return status.hasVectorIndex;
    });
  }

  close(): Promise<void> {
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
  async #flushDeferredMaintenance(): Promise<boolean> {
    const store = this.#store as Partial<MaintenanceStore> | undefined;
    if (typeof store?.internal?.db?.prepare !== "function") return true;
    const timeout = this.#maintenance.shutdownFlushTimeoutMs;
    // Past the bound the worker stops holding the process open, and its busy wait never outlasts the bound itself.
    const detach = new AbortController();
    const flush = flushDeferredMaintenance(store as MaintenanceStore, this.#maintenance,
      timeout ? { busyTimeoutMs: timeout, signal: detach.signal } : {}).then(() => true, () => true);
    if (timeout === 0) return flush;
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<boolean>(resolve => { timer = setTimeout(resolve, timeout, false); });
    try {
      const flushed = await Promise.race([flush, bound]);
      if (!flushed) detach.abort();
      return flushed;
    } finally { clearTimeout(timer); }
  }

  async #close(): Promise<void> {
    const errors: unknown[] = [];
    const cleanup = async (step: () => unknown) => {
      try { await step(); } catch (error) { errors.push(error); }
    };
    if (this.#watchTimer) clearTimeout(this.#watchTimer);
    this.#watchTimer = undefined;
    this.#watchCollections.clear();
    const watcher = this.#watcher;
    this.#watcher = { status: "closed" };
    // Chokidar removes its listeners in close(); settle our wait before losing both events.
    if (watcher?.status === "starting") watcher.settle();
    if (watcher && watcher.status !== "closed") await cleanup(() => watcher.watcher.close());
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
    if (vectorDbPath && flushed) await cleanup(() => closeVectorReadWorker(vectorDbPath));
    else if (vectorDbPath) void closeVectorReadWorker(vectorDbPath).catch(() => undefined);
    await cleanup(() => this.#store?.close());
    this.#store = undefined;
    this.#storePromise = undefined;
    if (this.#unreleasedStore) {
      const unreleased = this.#unreleasedStore;
      try {
        await unreleased.store.close();
        this.#unreleasedStore = undefined;
      } catch (retryError) {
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
    if (errors.length) throw new AggregateError(errors, "Memory manager cleanup failed");
  }
}
