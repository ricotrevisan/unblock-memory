import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Type } from "typebox";
import { AgentTranscriptReader } from "./agent-transcript.js";
import type { ChatType } from "./config.js";
import { DEFAULTS } from "./defaults.js";
import { redactSecrets } from "./expectations-store.js";
import { detachString, record } from "./guards.js";
import { liveTranscriptMessageId } from "./inside-out-sources.js";
import { readTableColumns } from "./memory-database.js";
import { stripInjectedUserScaffolding } from "./response-text.js";
import { isSqliteBusy } from "./sqlite-busy.js";
export { isSqliteBusy };
import { classifySyntheticInput, isSyntheticEvidence, syntheticFamilyEnabled, type SyntheticInputFilterConfig } from "./synthetic-input.js";
import { resolveWorkerSpec, spawnWorker } from "./worker-threads.js";
import { oodaTranscriptEvent, visibleOodaEvent, type OodaBranch, type OodaTranscriptSource } from "./ooda-transcript-reader.js";
import type { TranscriptSourceDescriptor } from "./transcript-source.js";

/**
 * Transcript mechanics shared by the Captain's Log and Expectations Steward passes. Audience admission, per-pass filters
 * and malformed-event errors, session caps and message projection stay with each pass.
 */

export type TranscriptRole = "user" | "assistant";
export const UNSEEN_SEQUENCE = -1;
type ClassifiedInput = ReturnType<typeof classifySyntheticInput>;

/** Routine status/health acknowledgments skipped by Captain's Log and Expectations. */
export const ROUTINE_PING = /^(?:\/?(?:status|health)(?:\s+(?:check|ping|update))?|ping|pong|ok|no reply|nothing new|no action needed|(?:nothing|no changes|no issues|no updates)(?: to report| found)?|all (?:good|systems (?:operational|healthy))|(?:everything|systems?) (?:is |are )?(?:ok|healthy|operational))[.!?\s]*$/iu;

/** Messages larger than a whole character budget, emitted in slices: resume `seq` at redacted-text `offset`. */
export const PARTIAL_MESSAGE_SCHEMA = Type.Record(Type.String(), Type.Object({
  seq: Type.Integer({ minimum: 0 }), offset: Type.Integer({ minimum: 1 }),
  /** 16-hex SHA-256 prefix of the redacted text `offset` applies to (older watermarks omit it). */
  contentHash: Type.Optional(Type.String({ pattern: "^[a-f0-9]{16}$" })),
}, { additionalProperties: false }));

/** Parses one JSON transcript event and runs `visibleTranscriptMessage` with a pass-scoped error label. */
export function parseTranscriptMessage(
  eventJson: string,
  injectedContext: RegExp,
  syntheticInput: SyntheticInputFilterConfig | undefined,
  label: string,
) {
  let parsed: unknown;
  try { parsed = JSON.parse(eventJson); }
  catch { throw new Error(`Invalid ${label} transcript event JSON`); }
  return visibleTranscriptMessage(parsed, injectedContext, syntheticInput);
}

/** Opens the capture window no later than the watermark's last capture or missed-source resume point, never below epoch. */
export function captureWindowStart(
  startedAt: number,
  lookbackMinutes: number,
  watermark: { lastCapturedAtMs: number; resumeAtMs?: number },
): number {
  const lookbackStart = lookbackMinutes > 0 ? startedAt - lookbackMinutes * 60_000 : 0;
  return Math.max(0, Math.min(
    lookbackStart,
    watermark.lastCapturedAtMs > 0 ? watermark.lastCapturedAtMs : Infinity,
    watermark.resumeAtMs ?? Infinity,
  ));
}

/**
 * One session of the active-window query. `provider` / `accountId` / `senderId` are selected only with `identity`.
 * `earliestAt` is the earliest timestamp among its active events past the cursor in `[from, to]`: the true minimum
 * outstanding time, which a pass that cannot consume the session must not move its capture time past.
 */
export type ActiveSessionWindow = {
  sessionId: string; sessionKey: string; chatType: ChatType; conversationKind: ChatType | null;
  conversationLabel: string | null; latestSeq: number; latestAt: number; earliestAt: number; nativeChannelId: unknown;
  provider?: unknown; accountId?: unknown; senderId?: unknown; pooled?: number;
};

/** Each listed session's transcript rewrite generation (`transcript_rewrite_watermarks.generation`, `""` when unset). */
type SessionGenerations = ReadonlyMap<string, string>;

/** A session's owed in-window activity past `seen`: what a pass must still judge (or hold capture time for). */
type OwedActivity = { latestSeq: number; latestAt: number; earliestAt: number };

/**
 * The page reader's exact rule for what a session still owes in `[from, to]` past its consumed sequence `seen`, shared
 * with the publication-boundary verifier so both agree:
 *
 * - **Hot, indexed:** active-branch events past `seen` in the window (active membership is an existence probe).
 * - **Stale:** a stale or unbuilt active index (`needs_rebuild`, or `indexed_seq` behind the newest hot row) may not list
 *   new events yet, so every hot event past `seen` in the window counts, without the membership filter.
 * - **Cold:** zero such hot rows is not "nothing new" when the host's cold archiver holds the session (the same marker
 *   `AgentTranscriptReader` reads as `cold`). Its archived events end at `last_seq` and predate both `archived_at` and
 *   the window's own last activity (the newest of `transcript_updated_at`, `ended_at`, `updated_at`; else `created_at`;
 *   else `archived_at`). A batch archiver stamps `archived_at` today on months-old sessions, so only that activity time
 *   proves an archive holds nothing in `[from, to]`. Unless the archive provably holds no unseen sequence in the window,
 *   the session is owed from the window start (its event times are unknown until it is rehydrated). Older marker
 *   schemas without those columns may hold anything.
 *
 * One primary-key range scan of `transcript_events` past `seen` per session: never a quadratic `json_each` join, and no
 * timestamp shortcut (a higher sequence can carry an earlier timestamp, so only the `[from, to]` predicate decides).
 */
export function owedActivityProbe(db: DatabaseSync): (sessionId: string, seen: number, from: number, to: number) => OwedActivity | undefined {
  const activitySql = `SELECT MAX(e.seq) AS latestSeq, MAX(e.created_at) AS latestAt, MIN(e.created_at) AS earliestAt
    FROM transcript_events e
    WHERE e.session_id = ? AND e.seq > ? AND e.created_at BETWEEN ? AND ?`;
  const activity = db.prepare(`${activitySql}
      AND EXISTS (SELECT 1 FROM session_transcript_active_events a WHERE a.session_id = e.session_id AND a.event_seq = e.seq)`);
  // O(1) per session: the newest hot sequence (one primary-key seek) against the session's index-state row. A session
  // with hot rows is stale unless its index is built and current; no full-session walk, even with no unread events.
  const unindexed = db.prepare("SELECT 1 FROM pragma_table_info('session_transcript_index_state') WHERE name = 'needs_rebuild'").get()
    ? db.prepare(`SELECT 1 FROM (SELECT seq FROM transcript_events WHERE session_id = ? ORDER BY seq DESC LIMIT 1) m
      WHERE NOT EXISTS (SELECT 1 FROM session_transcript_index_state s
        WHERE s.session_id = ? AND s.needs_rebuild = 0 AND s.indexed_seq = m.seq)`) : undefined;
  const unfiltered = unindexed && db.prepare(activitySql);
  const columns = (table: string) => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name));
  const coldColumns = columns("session_transcript_cold_archives"), windowColumns = columns("session_windows");
  const pick = (has: Set<unknown>, alias: string, column: string) => has.has(column) ? `${alias}.${column}` : "NULL";
  // Window activity: the newest non-null of these, else `created_at`, else the archive time.
  const activityColumns = ["transcript_updated_at", "ended_at", "updated_at"].filter(column => windowColumns.has(column));
  const latestActivity = activityColumns.length
    ? `(SELECT MAX(t) FROM (${activityColumns.map(column => `SELECT w.${column} AS t`).join(" UNION ALL ")}))` : "NULL";
  const cold = coldColumns.has("session_id") ? db.prepare(`SELECT ${pick(coldColumns, "c", "last_seq")} AS lastSeq,
      ${pick(coldColumns, "c", "archived_at")} AS archivedAt,
      COALESCE(${latestActivity}, ${pick(windowColumns, "w", "created_at")}, ${pick(coldColumns, "c", "archived_at")}) AS activityAt
    FROM session_transcript_cold_archives c LEFT JOIN session_windows w ON w.session_id = c.session_id
    WHERE c.session_id = ? LIMIT 1`) : undefined;
  return (sessionId, seen, from, to) => {
    const stale = unindexed?.get(sessionId, sessionId) !== undefined;
    const row = (stale ? unfiltered! : activity).get(sessionId, seen, from, to);
    if (row?.latestSeq !== null && row?.latestSeq !== undefined) {
      return { latestSeq: Number(row.latestSeq), latestAt: Number(row.latestAt), earliestAt: Number(row.earliestAt) };
    }
    const archive = cold?.get(sessionId);
    if (!archive) return undefined;
    const lastSeq = typeof archive.lastSeq === "number" ? archive.lastSeq : undefined;
    const archivedAt = typeof archive.archivedAt === "number" ? archive.archivedAt : undefined;
    const activityAt = typeof archive.activityAt === "number" ? archive.activityAt : undefined;
    if ((lastSeq !== undefined && lastSeq <= seen) || (archivedAt !== undefined && archivedAt < from) ||
      (activityAt !== undefined && activityAt < from)) return undefined;
    return { latestSeq: lastSeq ?? seen + 1, latestAt: Math.min(to, archivedAt ?? to), earliestAt: from };
  };
}

/**
 * Opens the live agent database read-only inside one snapshot transaction and lists every session with active-branch
 * events in `[from, to]` newer than its `cursor` sequence, whose chat type is not in `excludeChatTypes` (default
 * `["direct"]`), oldest activity first. Returns `empty` when no chat type remains or the database does not exist.
 *
 * The cursor is a keyed `Map` probed in JS, and each session's activity is one primary-key range scan of
 * `transcript_events` past its cursor sequence (active membership is an existence probe), so thousands of
 * already-consumed sessions cost one empty range probe each, never a quadratic `json_each` join. No timestamp shortcut:
 * a higher sequence can carry an earlier timestamp, so only the `[from, to]` predicate on each event decides.
 *
 * A configured database that does not exist returns `missing` (a pass's `sourceUnavailable` read), never a
 * certified-empty read: callers must not advance capture or sweep marks on it. A cold-archived session whose hot rows were deleted is still listed (its read
 * is `unavailable`) whenever its archive may hold unseen sequences in `[from, to]`, so it holds capture time.
 */
type WindowReader = Pick<AgentTranscriptReader, "forEachActiveEvent">;
type WindowOptions = {
  databasePath: string; agentId: string; excludeChatTypes?: readonly ChatType[]; from: number; to: number; identity?: boolean;
  cursor?: Readonly<Record<string, number>>;
  /** Optional pass-specific key predicate skipped after recording `generations` and before probing `owed()`. */
  skipSessionKey?: (sessionKey: string) => boolean;
};
export function readActiveSessionWindows<T>(options: WindowOptions, empty: T,
  read: (windows: readonly ActiveSessionWindow[], reader: WindowReader, generations: SessionGenerations) => T,
  missing: T = empty, ooda?: OodaTranscriptSource): T {
  if (ooda) return readOodaWindows(ooda, options, read, missing);
  const excluded = options.excludeChatTypes ?? ["direct"];
  const chatTypes = (["channel", "group", "direct"] as const).filter(type => !excluded.includes(type));
  if (!chatTypes.length) return empty;
  if (!statSync(options.databasePath, { throwIfNoEntry: false })) return missing;
  const db = new DatabaseSync(options.databasePath, { readOnly: true });
  try {
    db.exec(`PRAGMA query_only = ON; PRAGMA busy_timeout = ${DEFAULTS.sqlite.mainBusyTimeoutMs}; BEGIN`);
    const reader = new AgentTranscriptReader(db, options.agentId);
    const placeholders = chatTypes.map(() => "?").join(",");
    const hasScope = options.identity && readTableColumns(db, "session_windows").has("session_scope");
    const links = options.identity && readTableColumns(db, "session_conversations");
    const pooled = [
      ...(hasScope ? ["w.session_scope IS 'shared-main'"] : []),
      ...(links && ["session_id", "conversation_id", "role"].every(col => links.has(col)) ? [
        `EXISTS (SELECT 1 FROM session_conversations sc WHERE sc.session_id=w.session_id
          AND sc.role IN ('primary','participant') AND sc.conversation_id IS NOT w.primary_conversation_id)`,
      ] : []),
    ];
    const identity = options.identity ? `,
        COALESCE(w.channel, c.channel) AS provider,
        COALESCE(w.account_id, c.account_id) AS accountId, COALESCE(c.native_direct_user_id, c.peer_id) AS senderId,
        (${pooled.join(" OR ") || "0"}) AS pooled` : "";
    const rewrites = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'transcript_rewrite_watermarks'").get();
    const sessions = db.prepare(`SELECT w.session_id AS sessionId, w.session_key AS sessionKey, w.chat_type AS chatType,
        c.label AS conversationLabel, c.kind AS conversationKind, c.native_channel_id AS nativeChannelId${identity},
        ${rewrites ? "COALESCE(r.generation, '')" : "''"} AS rewriteGeneration
      FROM session_windows w
      LEFT JOIN conversations c ON c.conversation_id = w.primary_conversation_id
      ${rewrites ? "LEFT JOIN transcript_rewrite_watermarks r ON r.session_id = w.session_id" : ""}
      WHERE w.chat_type IN (${placeholders}) AND (c.kind IS NULL OR c.kind IN (${placeholders}))`)
      .iterate(...chatTypes, ...chatTypes);
    const owed = owedActivityProbe(db);
    const cursor = new Map(Object.entries(options.cursor ?? {}));
    const windows: ActiveSessionWindow[] = [];
    const generations = new Map<string, string>();
    for (const { rewriteGeneration, ...session } of sessions) {
      const sessionId = String(session.sessionId);
      generations.set(sessionId, String(rewriteGeneration));
      if (options.skipSessionKey?.(String(session.sessionKey ?? ""))) continue;
      const cursorSeq = cursor.get(sessionId);
      const seen = typeof cursorSeq === "number" && Number.isFinite(cursorSeq) ? cursorSeq : UNSEEN_SEQUENCE;
      const activity = owed(sessionId, seen, options.from, options.to);
      if (activity) windows.push({ ...session, ...activity } as unknown as ActiveSessionWindow);
    }
    windows.sort((a, b) => a.latestAt - b.latestAt || (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0));
    return read(windows, reader, generations);
  } finally { db.close(); }
}

function readOodaWindows<T>(ooda: OodaTranscriptSource, options: WindowOptions,
  read: (windows: readonly ActiveSessionWindow[], reader: WindowReader, generations: SessionGenerations) => T, missing: T): T {
  const branches = new Map<string, { branch: OodaBranch; latestSeq: number }>(), generations = new Map<string, string>();
  const windows: ActiveSessionWindow[] = [];
  for (const session of ooda.listSessions()) {
    // Canonical lanes are more reliable than host-specific automation session key patterns.
    if (session.lane === "cron" || session.lane === "heartbeat" || session.lane === "subagent") continue;
    const branch = ooda.branchMetadata(session.sessionId);
    if (!branch) return missing;
    const { sessionId, sessionKey } = session;
    const c = branch.conversation, chatType = c.chatType;
    if (chatType === "internal" || (options.excludeChatTypes ?? ["direct"]).includes(chatType)) continue;
    generations.set(sessionId, branch.rewriteGeneration);
    const seen = Object.hasOwn(options.cursor ?? {}, sessionId) ? options.cursor![sessionId]! : UNSEEN_SEQUENCE;
    if (branch.maxSeq <= seen) continue;
    const activity = ooda.windowActivity(branch, seen, options.from, options.to);
    if (activity === null || !ooda.isCurrent(branch, true)) return missing;
    if (!activity) continue;
    branches.set(sessionId, { branch, latestSeq: activity.latestSeq });
    windows.push({ sessionId, sessionKey, chatType, conversationKind: chatType, conversationLabel: c.label,
      provider: c.medium, accountId: c.accountId ?? "default", senderId: c.nativePeerId,
      nativeChannelId: c.nativeChannelId ?? c.conversationId, ...activity });
  }
  windows.sort((a, b) => a.latestAt - b.latestAt || (a.sessionId < b.sessionId ? -1 : 1));
  return read(windows, { forEachActiveEvent: (sessionId, visit, limits) => {
    const entry = branches.get(sessionId);
    if (!entry || entry.branch.session.status === "archived") return { kind: "cold" };
    const { branch, latestSeq } = entry;
    // Prior user activity can open or close an unattended turn. Do not hydrate
    // events beyond the last sequence that can contribute to this capture.
    const kind = ooda.scanWindow(branch, event => {
      if (!visibleOodaEvent(event)) return;
      return visit({ seq: event.seq, createdAt: event.occurredAt,
        eventJson: JSON.stringify(oodaTranscriptEvent(event, branch.conversation)) }) === false ? false : undefined;
    }, { ...limits, from: options.from, through: options.to, maxSeq: latestSeq, keepUserContext: true });
    return { kind };
  } }, generations);
}

export type SweepSnapshotInput = Pick<StewardExcerptInput, "databasePath" | "transcriptSource" | "excludeChatTypes" | "syntheticInput" | "from" | "to"> & {
  generations: ReadonlyMap<string, string>;
  consumed: Readonly<Record<string, number>>;
  automation: RegExp;
};

type FileIdentity = { ino: bigint; dev: bigint };
export function sameSweepFile(path: string, file: FileIdentity): boolean {
  const live = statSync(path, { bigint: true, throwIfNoEntry: false });
  return live?.ino === file.ino && live.dev === file.dev;
}

/** Pin the observer BEFORE the worker opens its snapshot. data_version is connection-local: never compare across
 * handles or hold a read transaction on the observer (which would hide WAL commits). The caller owns a successful
 * guard until publication; all unsuccessful paths close the observer here. */
export async function verifySweepSnapshotUnchanged(input: SweepSnapshotInput, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const file = statSync(input.databasePath, { bigint: true, throwIfNoEntry: false });
  if (!file) return undefined;
  let db: DatabaseSync | undefined;
  let transferred = false;
  try {
    db = new DatabaseSync(input.databasePath, { readOnly: true });
    db.exec("PRAGMA busy_timeout=0");
    const revision = db.prepare("PRAGMA data_version");
    const expected = revision.get()?.data_version;
    if (typeof expected !== "number") return undefined;
    const changed = await runTranscriptWorker<Set<string> | undefined>({ pass: "sweep-snapshot", input,
      file: { ino: file.ino, dev: file.dev } }, signal);
    signal?.throwIfAborted();
    if (!changed) return undefined;
    const observer = db;
    transferred = true;
    let open = true;
    return { changed, close: () => {
      if (!open) return;
      open = false;
      observer.close();
    }, stillCurrent: () => {
      if (!open) return false;
      try {
        return revision.get()?.data_version === expected && sameSweepFile(input.databasePath, file);
      } catch { return false; }
    } };
  } catch (error) {
    signal?.throwIfAborted();
    if (isSqliteBusy(error) || !statSync(input.databasePath, { throwIfNoEntry: false })) return undefined;
    throw error;
  } finally { if (!transferred) db?.close(); }
}

/** Plain, structured-cloneable inputs of a pass's excerpt read (no runner, store or signal). */
export type StewardExcerptInput = {
  databasePath: string; agentId: string; excludeChatTypes?: readonly ChatType[]; syntheticInput?: SyntheticInputFilterConfig;
  transcriptSource?: TranscriptSourceDescriptor;
  from: number; to: number; cursor: Readonly<Record<string, number>>;
  /** Partially consumed oversized messages: resume each at its redacted-text offset. */
  partial?: Readonly<Record<string, PartialMessage>>;
  /** `0` = unlimited. */
  maxSessions: number; maxCharsPerSession: number;
  /** Report rewrite generations (Expectations sweep pages): for these sessions and every session this read consumed. */
  watchGenerations?: readonly string[];
};
export type StewardExcerptPass = "captains-log" | "expectations";
export type TranscriptWorkerJob = { pass: StewardExcerptPass; input: StewardExcerptInput }
  | { pass: "sweep-snapshot"; input: SweepSnapshotInput; file: FileIdentity };

/** Every spawned transcript worker until its thread has actually exited (including ones terminated after abort). */
const liveWorkers = new Set<Promise<void>>();

/**
 * Resolves once every transcript worker spawned so far, including ones still terminating after an abort, has exited.
 * Shutdown awaits this so "stopped" means no steward thread still holds the agent database open.
 */
export async function drainTranscriptWorkers(): Promise<void> {
  while (liveWorkers.size) await Promise.allSettled([...liveWorkers]);
}

/** Transcript worker threads spawned and not yet exited (diagnostics and tests). */
export function activeTranscriptWorkers(): number {
  return liveWorkers.size;
}

/**
 * Runs a pass's transcript read and excerpt extraction on a `worker_threads` worker with its own read-only SQLite
 * connection, so decompression and window queries never stall the gateway event loop. Abort terminates the worker
 * (tracked until it exits: see {@link drainTranscriptWorkers}). Compiled builds always run off-thread; only a source
 * (`.ts`) checkout whose harness cannot load a worker falls back to `inline`.
 */
export function runStewardExcerptRead<T>(pass: StewardExcerptPass, input: StewardExcerptInput, signal: AbortSignal | undefined,
  inline: () => T): Promise<T> {
  return runTranscriptWorker({ pass, input }, signal, input.transcriptSource?.kind === "ooda" ? undefined : inline);
}

function runTranscriptWorker<T>(job: TranscriptWorkerJob, signal?: AbortSignal, inline?: () => T): Promise<T> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    let settled = false, online = false;
    const spec = resolveWorkerSpec(new URL("./steward-transcript-worker.ts", import.meta.url));
    const worker = spawnWorker(spec, { workerData: job });
    const exited = new Promise<void>(done => worker.once("exit", () => done()));
    liveWorkers.add(exited);
    void exited.then(() => liveWorkers.delete(exited));
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", abort);
      settle();
      worker.terminate().catch(() => { /* Already exiting; `exited` still settles on the exit event. */ });
    };
    const abort = () => finish(() => reject(signal!.reason));
    signal?.addEventListener("abort", abort, { once: true });
    worker.once("online", () => { online = true; });
    worker.once("message", (message: { ok: true; value: T } | { ok: false; error: string }) =>
      finish(() => message.ok ? resolve(message.value) : reject(new Error(message.error))));
    worker.once("error", error => finish(() => {
      if (!inline || online || spec.compiled) { reject(error); return; }
      try { resolve(inline()); } catch (inlineError) { reject(inlineError); }
    }));
    worker.once("exit", code => finish(() => reject(new Error(`Steward transcript worker exited with code ${code}`))));
  });
}

/** A `cron` session key is an unattended run whenever the `cron_wrapper` family is filtered. */
export function isCronSessionKey(sessionKey: string, syntheticInput?: SyntheticInputFilterConfig): boolean {
  return syntheticFamilyEnabled("cron_wrapper", syntheticInput) && /(?:^|:)cron(?=:|$)/iu.test(sessionKey);
}

/**
 * The host-visible text of one parsed transcript event, classified for synthetic input. Only user and assistant messages:
 * never hidden reasoning, and an explicit empty assistant display (`[]`) shows nothing even when raw content exists.
 * `undefined` for anything else, empty text, or text opening with `injectedContext`.
 */
export function visibleTranscriptMessage(parsed: unknown, injectedContext: RegExp, syntheticInput?: SyntheticInputFilterConfig):
  { role: TranscriptRole; input: ClassifiedInput; eventId?: string } | undefined {
  const event = record(parsed);
  const message = event?.type === "message" ? record(event.message) : undefined;
  if (message?.role !== "user" && message?.role !== "assistant") return undefined;
  if (message.role === "assistant" && message.channel === "analysis") return undefined;
  const content = message.role === "assistant" && Object.hasOwn(message, "openclawDisplayContent")
    ? message.openclawDisplayContent : message.content;
  const raw = (typeof content === "string" ? content : Array.isArray(content)
    ? content.flatMap(value => {
      const block = record(value);
      return block?.type === "text" && typeof block.text === "string" ? [block.text] : [];
    }).join("\n") : "").trim();
  const text = message.role === "user" ? stripInjectedUserScaffolding(raw) : raw;
  if (!text || injectedContext.test(text)) return undefined;
  const input = classifySyntheticInput({ text, role: message.role,
    inputProvenance: message.inputProvenance ?? message.provenance ?? event?.inputProvenance,
    display: message.display ?? event?.display,
  }, syntheticInput);
  return { role: message.role, input, ...(typeof event?.id === "string" && event.id ? { eventId: event.id } : {}) };
}

/**
 * Per-session unattended-turn tracking, fed every visible message in active order. A cron wrapper or a non-alias
 * heartbeat control opens an unattended turn; the next human (non-synthetic) user message closes it. Returns whether
 * the message belongs to an unattended turn.
 */
function unattendedTurnTracker(): (role: TranscriptRole, input: ClassifiedInput) => boolean {
  let unattended = false;
  return (role, input) => {
    if (role === "user") {
      if (input.family === "cron_wrapper" || (input.family === "heartbeat_control" && input.reason !== "exact_alias")) unattended = true;
      else if (!isSyntheticEvidence(input)) unattended = false;
    }
    return unattended;
  };
}

/** Compact and detached: never the decoded row (`eventJson`), whose image or tool payloads may dwarf the visible text. */
export type SessionCandidate = { role: TranscriptRole; text: string; seq: number; createdAt: number; messageId?: string };

/**
 * `ready`: the collected candidates; `overflowAt` is the earliest timestamp of an eligible message the character budget
 * left uncollected (its text is never retained). `automated`: a trusted automation turn marks the session as our own.
 * `unavailable`: the transcript could not be read (cold, stale, unreadable, oversized).
 */
export type SessionCandidateRead =
  | { kind: "ready"; candidates: SessionCandidate[]; overflowAt?: number }
  | { kind: "automated" } | { kind: "unavailable" };

/** Short identity of a message's redacted text, so a resume offset is only reused against the same text. */
export function partialContentHash(redacted: string): string {
  return createHash("sha256").update(redacted).digest("hex").slice(0, 16);
}

/** The redacted-text offset to resume `seq` at: `0` unless `resume` names it and its text is unchanged (suffix rewrite). */
function resumeOffset(resume: PartialMessage | undefined, seq: number, redacted: string): number {
  if (resume?.seq !== seq || resume.offset > redacted.length) return 0;
  if (resume.contentHash !== undefined && resume.contentHash !== partialContentHash(redacted)) return 0;
  return resume.offset;
}

/**
 * Streams one session's active branch and collects the eligible visible messages (`seq > seenSeq`, in `[from, to]`, not
 * a routine ping), tracking unattended turns from the start. With a character budget, text collection stops once the
 * collected candidates exceed it, but every remaining event is still classified: a later automation marker still
 * disqualifies the session, and the earliest uncollected eligible message is reported as `overflowAt`. (Active
 * branches are root-to-leaf paths, so active order is sequence order — the order the budget consumes.)
 */
export function readSessionCandidates(reader: WindowReader, sessionId: string, options: {
  seenSeq: number; from: number; to: number; maxChars: number; resume?: PartialMessage;
  classify: (eventJson: string) => ReturnType<typeof visibleTranscriptMessage>; automation: RegExp; routinePing: RegExp;
  /** Also record each candidate's Inside Out message id (computed now, while its row is in hand). */
  messageIds?: boolean;
}): SessionCandidateRead {
  const { seenSeq, from, to, maxChars, resume } = options;
  const candidates: SessionCandidate[] = [];
  const unattendedTurn = unattendedTurnTracker();
  let automated = false, capped = false, chars = 0, overflowAt: number | undefined;
  const read = reader.forEachActiveEvent(sessionId, row => {
    const classified = options.classify(row.eventJson);
    if (!classified) return;
    const { role, input, eventId } = classified;
    if (unattendedTurn(role, input) || isSyntheticEvidence(input)) {
      if (role === "user" && options.automation.test(input.text)) { automated = true; return false; }
      return;
    }
    if (row.seq <= seenSeq || row.createdAt < from || row.createdAt > to || options.routinePing.test(input.text)) return;
    if (capped) { overflowAt = Math.min(overflowAt ?? Infinity, row.createdAt); return; }
    candidates.push({ role, text: detachString(input.text), seq: row.seq, createdAt: row.createdAt,
      ...(options.messageIds ? { messageId: detachString(eventId ?? liveTranscriptMessageId(row)) } : {}) });
    if (maxChars > 0) {
      const redacted = redactSecrets(input.text);
      chars += redacted.length - resumeOffset(resume, row.seq, redacted);
      if (chars > maxChars) capped = true;
    }
  }, { stewardSeenSeq: seenSeq });
  if (read.kind !== "ready") return { kind: "unavailable" };
  if (automated) return { kind: "automated" };
  return { kind: "ready", candidates, ...(overflowAt !== undefined ? { overflowAt } : {}) };
}

/**
 * The earliest timestamp a read still owes after consuming through `maxSeq`: unconsumed candidates and any budget
 * overflow. Timestamps are not sequence-ordered, so this is a true minimum, never the next sequence's time.
 */
export function outstandingAt(read: { candidates: readonly SessionCandidate[]; overflowAt?: number }, maxSeq: number): number | undefined {
  let earliest = read.overflowAt ?? Infinity;
  for (const candidate of read.candidates) if (candidate.seq > maxSeq) earliest = Math.min(earliest, candidate.createdAt);
  return Number.isFinite(earliest) ? earliest : undefined;
}

/**
 * The earliest in-window message still owed by the `windows` a session cap left unread (`Infinity` when every one of
 * them would be skipped anyway). Each window's `earliestAt` is exact, so capture time holds no further back than needed.
 */
export function earliestOwed(windows: readonly ActiveSessionWindow[], skipped: (window: ActiveSessionWindow) => boolean): number {
  let earliest = Infinity;
  for (const window of windows) if (!skipped(window)) earliest = Math.min(earliest, window.earliestAt);
  return earliest;
}

/** A positive budget always admits at least one whole code point, so an astral character is never split or dropped. */
function clip(text: string, chars: number): string {
  if (chars <= 0) return "";
  const clipped = text.slice(0, chars).replace(/[\uD800-\uDBFF]$/u, "");
  if (clipped) return clipped;
  return String.fromCodePoint(text.codePointAt(0) ?? 0).slice(0, text.length);
}

/**
 * A message only partly consumed under a character budget: `offset` redacted characters were already emitted.
 * `contentHash` identifies the redacted text the offset applies to; a rewritten message restarts at `0`.
 */
export type PartialMessage = { seq: number; offset: number; contentHash?: string };

/**
 * Consumes a sequence prefix of `candidates` (sorted in place by `seq`) under a per-session character budget (`0` =
 * unlimited), so the watermark never skips a message the budget excluded. Each text is redacted, then clipped to the
 * remaining budget (never below one whole code point). `maxSeq` is the last fully consumed sequence (else `seenSeq`).
 * A message larger than a whole budget is emitted in budget-sized slices across passes: `partial` names it, its resume
 * offset and its content hash, and `maxSeq` stays below it until its last slice is emitted. `resume` continues such a
 * slice when its text is unchanged. `drained` is false whenever any candidate (or any part of one) was not consumed.
 */
export function budgetSequencePrefix<T extends { text: string; seq: number }>(candidates: T[], maxChars: number, seenSeq: number,
  resume?: PartialMessage): { emitted: T[]; maxSeq: number; partial?: PartialMessage; drained: boolean } {
  const emitted: T[] = [];
  let chars = 0, maxSeq = seenSeq;
  const sorted = candidates.sort((a, b) => a.seq - b.seq);
  for (const [index, candidate] of sorted.entries()) {
    const redacted = redactSecrets(candidate.text);
    const offset = resumeOffset(resume, candidate.seq, redacted);
    const safeText = redacted.slice(offset);
    const remaining = maxChars - chars;
    if (maxChars > 0 && emitted.length && safeText.length > remaining) return { emitted, maxSeq, drained: false };
    const text = maxChars > 0 ? clip(safeText, remaining) : safeText;
    if (text) emitted.push({ ...candidate, text });
    chars += Math.max(1, text.length);
    // Never advance past (or call drained) an unemitted suffix: resume this message next pass instead.
    if (text.length < safeText.length) {
      if (!text) return { emitted, maxSeq, drained: false };
      return { emitted, maxSeq, drained: false,
        partial: { seq: candidate.seq, offset: offset + text.length, contentHash: partialContentHash(redacted) } };
    }
    maxSeq = candidate.seq;
    if (maxChars > 0 && chars >= maxChars) return { emitted, maxSeq, drained: index === sorted.length - 1 };
  }
  return { emitted, maxSeq, drained: true };
}

const OPAQUE_CHANNEL_ID = /^(?:[cdg][0-9a-z]{8,}|\d+)$/iu;

/** A redacted, human-readable channel label (`#name` when present); never for DMs or opaque native ids. */
export function humanChannelLabel(chatType: ChatType, rawLabel: string | null | undefined): string | undefined {
  if (chatType === "direct" || typeof rawLabel !== "string") return undefined;
  const cleaned = redactSecrets(rawLabel).replace(/\s+/gu, " ").trim();
  if (!cleaned || cleaned.includes("[redacted]")) return undefined;
  const hashMatch = cleaned.match(/#[a-z0-9][a-z0-9._-]*/iu);
  if (hashMatch) return hashMatch[0];
  const stripped = cleaned.replace(/^[a-z0-9_-]+:(?:g-)?/iu, "").trim();
  if (!stripped || OPAQUE_CHANNEL_ID.test(stripped)) return undefined;
  return stripped;
}
