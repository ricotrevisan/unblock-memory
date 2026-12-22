import { DEFAULTS } from "./defaults.js";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { AgentTranscriptReader } from "./agent-transcript.js";
import { responseEpisodeLimits, responseLimitOverrides, responseLookbackStart, type ResponseAuditConfig } from "./response-config.js";
import { messageText } from "./whisperer-context.js";
import { isExactControlToken } from "./synthetic-input.js";
import { responseUserText } from "./response-text.js";
import { jsonHash } from "./json-hash.js";
import { detachString, record } from "./guards.js";
import { readTableColumns, readTransaction } from "./memory-database.js";
import { createWorkerTracker, openWorkerReader, resolveWorkerSpec, type WorkerTracker } from "./worker-threads.js";
import { oodaTranscriptEvent, visibleOodaEvent, type OodaBranch, type OodaTranscriptSource } from "./ooda-transcript-reader.js";
import type { TranscriptSourceDescriptor } from "./transcript-source.js";

// Loaded by `response-episodes-worker` under plain Node: keep this module's import graph free of `openclaw`.

export const RESPONSE_EXTRACTOR_VERSION = 9;
const DISCOVERY_PAGE_SIZE = 101;
type Row = { seq: number; eventJson: string; createdAt: number };
export type ResponseSession = { sessionId: string; accountId: string; chatType: string; conversationId: string; provider?: string };
type Text = { seq: number; role: "user" | "assistant"; text: string };
export type ResponseEpisode = {
  id: string;
  inputHash: string;
  requiresDirectoryConfirmation?: true;
  session: ResponseSession;
  senderId: string;
  thread: string;
  timestamp: number;
  model: string;
  before: Text[];
  request: Text[];
  answer: Text[];
  feedback: Text[];
  followup: { status: "pending" | "complete" | "partial" | "unavailable" | "oversized"; messages: Text[] };
  memorySearchCalls: number;
  contextLimited: boolean;
};
type ResponseCoverage = { completedResponses: number; eligible: number; noFeedback: number;
  pendingFeedback: number; oversized: number; filteredEvents: number };

function isApprovedSender(senderIds: readonly string[], senderId: string): boolean {
  return senderId.trim().length > 0 && (senderIds.includes("*") || senderIds.includes(senderId));
}

function explicitHuman(meta: Record<string, unknown> | undefined) {
  return record(meta?.senderIdentity)?.senderKind === "human" || meta?.senderIsOwner === true;
}

function isHumanSender(meta: Record<string, unknown> | undefined, session: ResponseSession, confirmedHumans?: ReadonlySet<string>): boolean {
  const identity = record(meta?.senderIdentity);
  if (identity?.senderKind === "bot" || identity?.type === "agent") return false;
  if (explicitHuman(meta)) return true;
  const transport = record(meta?.transport), provider = session.provider ?? "slack", account = session.accountId;
  return !!confirmedHumans && !!account && typeof meta?.senderId === "string" && transport?.channel === provider &&
    (transport.accountId == null || transport.accountId === account) &&
    (identity?.accountId == null || identity.accountId === account) &&
    confirmedHumans.has(JSON.stringify([provider, account, meta.senderId]));
}

type ResponseEvent =
  | { kind: "ignore" }
  /** Transcript discontinuity: the in-flight request, response, and history cannot carry across it. */
  | { kind: "boundary" }
  /** A counted filtered event; `partialFollowup` first closes the follow-up with preceding clean evidence. */
  | { kind: "filtered"; partialFollowup: boolean }
  | { kind: "user"; directory: boolean; senderId: string; thread: string; text: string; contextLimited: boolean }
  | { kind: "assistant"; memorySearchCalls: number; reply?: { text: string; model: string; final: boolean } };

const IGNORE: ResponseEvent = { kind: "ignore" };
const BOUNDARY: ResponseEvent = { kind: "boundary" };
const FILTERED: ResponseEvent = { kind: "filtered", partialFollowup: false };

/** Classifies one transcript row without touching episode state. */
function decodeResponseRow(row: Row) {
  try { return record(JSON.parse(row.eventJson)); } catch { return null; }
}

function classifyEvent(e: ReturnType<typeof decodeResponseRow>, session: ResponseSession, config: ResponseAuditConfig,
  confirmedHumans?: ReadonlySet<string>): ResponseEvent {
  if (e === null) return FILTERED;
  if (e?.type !== "message") {
    // Compaction/context rewrites cannot silently join unrelated transcript segments.
    return e?.type === "compaction" || e?.type === "reset" ? BOUNDARY : IGNORE;
  }
  const m = record(e.message), meta = record(m?.__openclaw);
  if (!m) return BOUNDARY;
  if (m.role === "toolResult") return IGNORE; // Tool bodies/thinking are never sent.
  if (m.role === "user") {
    const transport = record(meta?.transport);
    const senderId = meta?.senderId;
    if (m.provenance !== undefined || !isHumanSender(meta, session, confirmedHumans) ||
        typeof senderId !== "string" || !isApprovedSender(config.senderIds, senderId) ||
        transport?.channel !== (session.provider ?? "slack") || transport?.conversationRef !== session.conversationId) {
      return FILTERED;
    }
    const raw = typeof meta?.upstreamUserText === "string" ? meta.upstreamUserText : messageText(m)?.text;
    const visible = raw ? responseUserText(raw, senderId) : undefined;
    if (!visible) return FILTERED;
    const thread = typeof transport.threadId === "string" ? transport.threadId : "";
    return { kind: "user", directory: !explicitHuman(meta), senderId, thread, text: detachString(visible.text), contextLimited: visible.contextLimited };
  }
  if (m.role !== "assistant") return FILTERED;
  if (m.provenance !== undefined || meta?.turnTainted === true) return FILTERED;
  if (m.provider === "openclaw" && (m.model === "delivery-mirror" || m.model === "gateway-injected")) {
    // Preserve only preceding clean assistant evidence, never the synthetic notice.
    // This is not a completed response and cannot enter the original quality grade.
    return { kind: "filtered", partialFollowup: true };
  }
  if (m.stopReason === "error" || m.stopReason === "aborted") return BOUNDARY;
  const memorySearchCalls = Array.isArray(m.content) ? m.content.filter(p => {
    const block = record(p);
    return block?.type === "toolCall" && (block.name === "memory_search" || block.name === "memory_get");
  }).length : 0;
  const text = messageText(m)?.text;
  if (!text || isExactControlToken(text) || m.channel === "analysis") return { kind: "assistant", memorySearchCalls };
  return { kind: "assistant", memorySearchCalls, reply: {
    text: detachString(text),
    model: typeof m.model === "string" ? m.model : "unknown",
    final: meta?.runTerminal === true || (m.stopReason === "stop" && m.channel !== "commentary"),
  } };
}

/** Never deduce human identity from text or the user role alone. */
export function responseEpisodes(session: ResponseSession, rows: readonly Row[], config: ResponseAuditConfig, confirmedHumans?: ReadonlySet<string>) {
  const extractor = responseEpisodeExtractor(session, config, confirmedHumans);
  for (const row of rows) extractor.add(row);
  return extractor.finish();
}

/** {@link responseEpisodes} one row at a time, so a transcript streams through without ever being resident. */
function responseEpisodeExtractor(session: ResponseSession, config: ResponseAuditConfig, confirmedHumans?: ReadonlySet<string>) {
  const { maxEpisodeChars, maxFollowupChars, maxFollowupMessages, maxFeedbackMessages } = responseEpisodeLimits(config);
  const coverage: ResponseCoverage = { completedResponses: 0, eligible: 0, noFeedback: 0,
    pendingFeedback: 0, oversized: 0, filteredEvents: 0 };
  const episodes: ResponseEpisode[] = [];
  const directoryEvidence = new WeakSet<Text>();
  let history: Text[] = [], historyDropped = false;
  let followupTarget: ResponseEpisode | undefined;
  const closeFollowup = (safe: boolean, partial = false) => {
    if (!followupTarget) return;
    if (!safe || !current?.answer.length || (!partial && !current.final)) followupTarget.followup = { status: "unavailable", messages: [] };
    else if ((maxFollowupMessages > 0 && current.answer.length > maxFollowupMessages) ||
        (maxFollowupChars > 0 && JSON.stringify(current.answer).length > maxFollowupChars)) {
      followupTarget.followup = { status: "oversized", messages: [] };
    } else followupTarget.followup = { status: partial ? "partial" : "complete", messages: [...current.answer] };
    followupTarget = undefined;
  };
  let current: { request: Text[]; before: Text[]; answer: Text[]; feedback: Text[];
    senderId: string; thread: string; final: boolean; timestamp: number; model: string;
    memorySearchCalls: number; contextLimited: boolean } | undefined;
  let pending: { text: Text; senderId: string; thread: string }[] = [];
  const finish = (closed: boolean) => {
    if (!current?.final) { current = undefined; return; }
    coverage.completedResponses++;
    if (!current.feedback.length) coverage.noFeedback++;
    else if (!closed) coverage.pendingFeedback++;
    else if ((maxFeedbackMessages > 0 && current.feedback.length > maxFeedbackMessages) ||
        (maxEpisodeChars > 0 && JSON.stringify(current).length > maxEpisodeChars)) coverage.oversized++;
    else {
      const { final: _final, ...content } = current;
      const id = jsonHash([session.sessionId, current.answer.at(-1)!.seq]);
      const episode: ResponseEpisode = { id, inputHash: "", session, ...content, followup: { status: "pending", messages: [] } };
      episodes.push(episode);
      followupTarget = episode;
      coverage.eligible++;
    }
    current = undefined;
  };
  const boundary = () => { closeFollowup(false); finish(false); history = []; historyDropped = false; pending = []; };
  const filterOut = () => { coverage.filteredEvents++; boundary(); };
  const remember = (text: Text) => {
    history.push(text);
    if (history.length > config.historyMessages) { history.shift(); historyDropped = true; }
  };
  const onUser = (row: Row, event: Extract<ResponseEvent, { kind: "user" }>) => {
    const { senderId, thread } = event;
    if ((current && (current.senderId !== senderId || current.thread !== thread)) ||
        pending.some(p => p.senderId !== senderId || p.thread !== thread)) boundary();
    closeFollowup(true);
    if (event.contextLimited) historyDropped = true;
    const text: Text = { seq: row.seq, role: "user", text: event.text };
    if (event.directory) directoryEvidence.add(text);
    if (current) {
      if (!current.final) boundary();
      else current.feedback.push(text);
    }
    pending.push({ text, senderId, thread });
  };
  const onAssistant = (row: Row, event: Extract<ResponseEvent, { kind: "assistant" }>) => {
    if (pending.length) {
      const request = pending.map(p => p.text), identity = pending[0]!;
      finish(true);
      current = { request, before: [...history], answer: [], feedback: [], senderId: identity.senderId,
        thread: identity.thread, final: false, timestamp: row.createdAt, model: "unknown",
        memorySearchCalls: 0, contextLimited: historyDropped };
      pending = [];
      request.forEach(remember);
    }
    if (!current) return;
    current.memorySearchCalls += event.memorySearchCalls;
    const { reply } = event;
    if (!reply) return;
    const item: Text = { seq: row.seq, role: "assistant", text: reply.text };
    current.answer.push(item);
    remember(item);
    current.model = reply.model;
    current.timestamp = row.createdAt;
    current.final ||= reply.final;
  };
  const add = (row: Row, decoded = decodeResponseRow(row)) => {
    const event = classifyEvent(decoded, session, config, confirmedHumans);
    switch (event.kind) {
      case "ignore": break;
      case "boundary": boundary(); break;
      case "filtered":
        if (event.partialFollowup) closeFollowup(true, true);
        filterOut();
        break;
      case "user": onUser(row, event); break;
      case "assistant": onAssistant(row, event); break;
    }
  };
  return {
    add,
    finish() {
      if (current?.final) closeFollowup(true);
      finish(false); // No next assistant turn: the feedback block may still grow.
      for (const episode of episodes) {
        const { inputHash: _hash, session: s, ...content } = episode;
        episode.inputHash = jsonHash([RESPONSE_EXTRACTOR_VERSION, s.sessionId, s.accountId, s.chatType, s.conversationId, content]);
        // Admission provenance travels through the worker but is never part of the graded input.
        if ([episode.before, episode.request, episode.feedback].some(block => block.some(text => directoryEvidence.has(text)))) {
          episode.requiresDirectoryConfirmation = true;
        }
      }
      return { episodes, coverage };
    },
  };
}

/** Whether one row is an approved human sender's message inside the lookback (discovery's admission probe). */
function approvedSenderEvent(event: ReturnType<typeof decodeResponseRow>, session: ResponseSession, config: ResponseAuditConfig,
  confirmedHumans?: ReadonlySet<string>): boolean {
  const message = record(event?.message), meta = record(message?.__openclaw), sender = meta?.senderId;
  return event?.type === "message" && message?.role === "user" && isHumanSender(meta, session, confirmedHumans) &&
    typeof sender === "string" && isApprovedSender(config.senderIds, sender);
}

/**
 * Incremental `jsonHash([...head, rows, ...tail])`: byte-identical to hashing the collected array (`JSON.stringify` of an
 * array is its elements' own serializations joined by commas), so checkpoint revisions survive the streaming read.
 */
function streamingRowsHash(head: readonly unknown[], tail: readonly unknown[]) {
  const hash = createHash("sha256");
  const prefix = JSON.stringify(head);
  hash.update(head.length ? `${prefix.slice(0, -1)},[` : "[[");
  let rows = 0;
  return {
    add(row: Row) { hash.update(`${rows++ ? "," : ""}${JSON.stringify(row)}`); },
    digest() { return hash.update(`]${tail.map(value => `,${JSON.stringify(value)}`).join("")}]`).digest("hex"); },
  };
}

/** Bounded, read-only active transcript snapshot; cold history is deferred, inactive branches excluded. */
export class ResponseTranscriptReader {
  readonly #db: DatabaseSync;
  readonly #transcripts: AgentTranscriptReader;
  readonly #owner;
  readonly #coldActivity;
  #last?: { key: string; version: unknown; revision: string };
  readonly #humanRevisions = new Map<string, string>();
  constructor(path: string, readonly agentId: string, private readonly confirmedHumans?: ReadonlySet<string>) {
    this.#db = new DatabaseSync(path, { readOnly: true });
    try {
      this.#db.exec(`PRAGMA query_only=ON; PRAGMA busy_timeout=${DEFAULTS.sqlite.readerBusyTimeoutMs}`);
      this.#transcripts = new AgentTranscriptReader(this.#db, agentId, "Unsupported response-audit transcript schema or agent");
      this.#owner = this.#db.prepare("SELECT role,agent_id FROM schema_meta WHERE meta_key='primary'");
      const windows = readTableColumns(this.#db, "session_windows");
      const archives = readTableColumns(this.#db, "session_transcript_cold_archives");
      const activity = ["transcript_updated_at", "ended_at", "updated_at"].filter(column => windows.has(column));
      const latest = activity.length ? `(SELECT max(t) FROM (${activity.map(column => `SELECT w.${column} t`).join(" UNION ALL ")}))` : "NULL";
      this.#coldActivity = `coalesce(${latest},${windows.has("created_at") ? "w.created_at" : "NULL"},
        ${archives.has("archived_at") ? "(SELECT archived_at FROM session_transcript_cold_archives WHERE session_id=w.session_id)" : "NULL"},?)`;
    } catch (error) { this.#db.close(); throw error; }
  }
  // The directory snapshot is fixed for this reader. Hash each account once, preserving legacy revisions for empty scopes.
  // Account-local syncs must rediscover newly confirmed is_bot = 0 senders in previously skipped sessions.
  #humanRevision(accountId: string) {
    if (!this.confirmedHumans?.size || !accountId) return "";
    let revision = this.#humanRevisions.get(accountId);
    if (revision === undefined) {
      const prefix = JSON.stringify(["slack", accountId]).slice(0, -1) + ",";
      const keys = [...this.confirmedHumans].filter(key => key.startsWith(prefix)).sort();
      revision = keys.length ? jsonHash(keys) : "";
      this.#humanRevisions.set(accountId, revision);
    }
    return revision;
  }
  #checkOwner() {
    // Check inside the snapshot, including when a cached revision would otherwise skip the read.
    const owner = this.#owner.get();
    if (owner?.role !== "agent" || owner.agent_id !== this.agentId) throw new Error("Unsupported response-audit transcript schema or agent");
  }
  candidates(config: ResponseAuditConfig, since: number, after: string) {
    return readTransaction(this.#db, () => {
      this.#checkOwner();
      const page = this.#db.prepare(`SELECT w.session_id sessionId, COALESCE(w.account_id,c.account_id,'') accountId,
      w.chat_type chatType, w.primary_conversation_id conversationId
      FROM session_windows w JOIN conversations c ON c.conversation_id=w.primary_conversation_id
      WHERE COALESCE(w.channel,c.channel)='slack' AND w.chat_type IN (${config.chatTypes.map(() => "?").join(",")})
      AND w.session_id>?
      AND (EXISTS (SELECT 1 FROM transcript_events e JOIN session_transcript_active_events a
        ON a.session_id=e.session_id AND a.event_seq=e.seq WHERE e.session_id=w.session_id AND e.created_at >= ?)
        OR (NOT (${this.#transcripts.currentProjectionSql("w.session_id")})
          AND EXISTS (SELECT 1 FROM transcript_events e WHERE e.session_id=w.session_id AND e.created_at>=?))
        OR (${this.#transcripts.coldSql("w.session_id")} AND ${this.#coldActivity}>=?))
      ORDER BY w.session_id LIMIT ${DISCOVERY_PAGE_SIZE}`).all(...config.chatTypes, after, since, since, since, since) as ResponseSession[];
      return { page, next: page.length === DISCOVERY_PAGE_SIZE ? page.at(-1)!.sessionId : undefined };
    });
  }
  async sessions(config: ResponseAuditConfig, now: number, after = "", signal?: AbortSignal) {
    // Standalone discovery; an audit uses candidates() and reads+admits each session in one decode pass.
    const since = responseLookbackStart(config.lookbackDays, now);
    const sessionLimit = config.maxSessionsPerPass || Infinity;
    const sessions: ResponseSession[] = [];
    const oversizedSessionIds = new Set<string>();
    const { maxSessionEvents, maxSessionBytes } = responseEpisodeLimits(config);
    const limits = { maxEvents: maxSessionEvents || Infinity, maxBytes: maxSessionBytes || Infinity };
    this.#db.exec("BEGIN");
    try {
      for (;;) {
        signal?.throwIfAborted();
        const { page, next } = this.candidates(config, since, after);
        for (const session of page) {
          // Streams the whole budgeted transcript (an over-budget tail still disqualifies), parsing only until approved.
          let approved = false;
          const snapshot = this.#transcripts.forEachActiveEvent(session.sessionId, row => {
            approved ||= row.createdAt >= since && approvedSenderEvent(decodeResponseRow(row), session, config, this.confirmedHumans);
          }, limits);
          // Saved unavailable sessions are reconciled separately by the caller.
          if (snapshot.kind === "oversized") oversizedSessionIds.add(session.sessionId);
          if (snapshot.kind !== "ready") continue;
          if (approved) sessions.push(session);
          if (sessions.length > sessionLimit) return { sessions, oversizedSessionIds };
        }
        if (next === undefined) break;
        after = next;
        await setImmediate();
      }
      return { sessions, oversizedSessionIds };
    } finally { this.#db.exec("COMMIT"); }
  }
  /** null = confirmed absent/ineligible; undefined = unavailable/over budget, never evidence of deletion. */
  read(input: ResponseSession | string, config: ResponseAuditConfig): (ReturnType<typeof responseEpisodes> & { revision: string }) | null | undefined;
  read(input: ResponseSession | string, config: ResponseAuditConfig, previousRevision: string | undefined):
    (ReturnType<typeof responseEpisodes> & { revision: string }) | { unchanged: true; revision: string } | null | undefined;
  read(input: ResponseSession | string, config: ResponseAuditConfig, previousRevision?: string) {
    return this.#read(input, config, previousRevision).value;
  }
  admit(session: ResponseSession | string, config: ResponseAuditConfig, since?: number, previousRevision?: string) {
    return this.#read(session, config, previousRevision, since);
  }
  #read(input: ResponseSession | string, config: ResponseAuditConfig, previousRevision?: string, admitSince?: number): {
    value: (ReturnType<typeof responseEpisodes> & { revision: string }) | { unchanged: true; revision: string } | null | undefined;
    unavailable?: "oversized" | "unreadable" | "cold" | "stale";
  } {
    const sessionId = typeof input === "string" ? input : input.sessionId;
    return readTransaction(this.#db, () => {
      this.#checkOwner();
      const window = this.#db.prepare(`SELECT w.chat_type chatType,COALESCE(w.channel,c.channel) provider,
        COALESCE(w.account_id,c.account_id,'') accountId,w.primary_conversation_id conversationId
        FROM session_windows w JOIN conversations c ON c.conversation_id=w.primary_conversation_id WHERE w.session_id=?`).get(sessionId);
      if (!window || window.provider !== "slack" || !config.chatTypes.some(type => type === window.chatType)) return { value: null };
      if (typeof input !== "string" && (window.accountId !== input.accountId ||
          window.conversationId !== input.conversationId || window.chatType !== input.chatType)) {
        return admitSince === undefined ? { value: null } : { value: undefined, unavailable: "stale" };
      }
      const session: ResponseSession = { sessionId, accountId: String(window.accountId),
        conversationId: String(window.conversationId), chatType: String(window.chatType) };
      const humanRevision = this.#humanRevision(session.accountId);
      const key = JSON.stringify([sessionId, config, humanRevision]);
      const version = this.#db.prepare("PRAGMA data_version").get()?.data_version;
      if (typeof input === "string" && admitSince === undefined && previousRevision !== undefined &&
          this.#last?.key === key && this.#last.version === version && this.#last.revision === previousRevision) {
        return { value: { unchanged: true, revision: previousRevision } };
      }
      const limits = responseEpisodeLimits(config);
      const budget = { maxEvents: limits.maxSessionEvents || Infinity, maxBytes: limits.maxSessionBytes || Infinity };
      // Exact active content catches in-place edits and branch changes even when writer
      // watermarks are absent. Raw text is never retained in the checkpoint database.
      const overrides = responseLimitOverrides(limits);
      const revisionHash = () => streamingRowsHash([RESPONSE_EXTRACTOR_VERSION, "agent-exclusion-v1", session, config.historyMessages,
        [...config.senderIds].sort(), ...(humanRevision ? [humanRevision] : [])], Object.keys(overrides).length ? [overrides] : []);
      let revision: string | undefined;
      if (admitSince === undefined && previousRevision !== undefined) {
        // Phase 1 for a checkpointed tracked session: hash raw rows only. Unchanged (the common case) never decodes.
        const hash = revisionHash();
        const snapshot = this.#transcripts.forEachActiveEvent(session.sessionId, row => hash.add(row), budget);
        if (snapshot.kind !== "ready") return { value: undefined, unavailable: snapshot.kind };
        revision = hash.digest();
        this.#last = { key, version, revision };
        if (revision === previousRevision) return { value: { unchanged: true as const, revision } };
      }
      // One streaming decode pass, in the same read snapshot: rows are hashed (unless phase 1 already did) and
      // extracted as they decode, never collected.
      const hash = revision === undefined ? revisionHash() : undefined;
      const extractor = responseEpisodeExtractor(session, config, this.confirmedHumans);
      let approved = admitSince === undefined;
      const snapshot = this.#transcripts.forEachActiveEvent(session.sessionId, row => {
        const decoded = decodeResponseRow(row);
        approved ||= row.createdAt >= admitSince! && approvedSenderEvent(decoded, session, config, this.confirmedHumans);
        hash?.add(row);
        extractor.add(row, decoded);
      }, budget);
      if (snapshot.kind !== "ready") return { value: undefined, unavailable: snapshot.kind };
      if (!approved) return { value: null };
      revision ??= hash!.digest();
      this.#last = { key, version, revision };
      if (revision === previousRevision) return { value: { unchanged: true as const, revision } };
      return { value: { ...extractor.finish(), revision } };
    });
  }
  close() { this.#db.close(); }
}

type ResponseSessions = Awaited<ReturnType<ResponseTranscriptReader["sessions"]>>;
type ResponseRead = ReturnType<ResponseTranscriptReader["read"]>;
type CandidatePage = ReturnType<ResponseTranscriptReader["candidates"]>;
type ResponseAdmission = ReturnType<ResponseTranscriptReader["admit"]>;
export type ResponseTranscriptRequest =
  | { op: "sessions"; config: ResponseAuditConfig; now: number; after: string }
  | { op: "candidates"; config: ResponseAuditConfig; since: number; after: string }
  | { op: "admit"; input: ResponseSession | string; config: ResponseAuditConfig; since?: number; previousRevision?: string }
  | { op: "read"; input: ResponseSession | string; config: ResponseAuditConfig; previousRevision?: string };
export type ResponseTranscriptWorkerData = TranscriptSourceDescriptor & { confirmedHumans?: readonly string[] };
type Reader = ReturnType<typeof openWorkerReader<ResponseTranscriptRequest, ResponseSessions | ResponseRead | CandidatePage | ResponseAdmission>>;

export class OodaResponseTranscriptReader {
  constructor(private readonly source: OodaTranscriptSource) {}

  #session(branch: OodaBranch, config: ResponseAuditConfig): ResponseSession | undefined {
    const { conversation, session } = branch;
    if (!config.chatTypes.includes(conversation.chatType)) return;
    return { sessionId: session.sessionId, accountId: conversation.accountId ?? "", chatType: conversation.chatType,
      conversationId: conversation.conversationId, provider: conversation.medium };
  }

  candidates(config: ResponseAuditConfig, since: number, after: string): CandidatePage {
    const page: ResponseSession[] = [];
    for (const session of this.source.listSessions().sort((a, b) => a.sessionId < b.sessionId ? -1 : 1)) {
      if (session.sessionId <= after || session.updatedAt < since) continue;
      const branch = this.source.branchMetadata(session.sessionId);
      const input = branch && this.#session(branch, config);
      if (input) page.push(input);
      if (page.length === DISCOVERY_PAGE_SIZE) return { page, next: input!.sessionId };
    }
    return { page, next: undefined };
  }

  async sessions(config: ResponseAuditConfig, now: number, after: string): Promise<ResponseSessions> {
    const sessions: ResponseSession[] = [], oversizedSessionIds = new Set<string>();
    const since = responseLookbackStart(config.lookbackDays, now);
    for (;;) {
      const { page, next } = this.candidates(config, since, after);
      for (const session of page) {
        const result = await this.admit(session, config, since);
        if (result.value) sessions.push(session);
        if (result.unavailable === "oversized") oversizedSessionIds.add(session.sessionId);
        if (config.maxSessionsPerPass && sessions.length > config.maxSessionsPerPass) return { sessions, oversizedSessionIds };
      }
      if (!next) return { sessions, oversizedSessionIds };
      after = next;
    }
  }

  async admit(input: ResponseSession | string, config: ResponseAuditConfig, since?: number, previousRevision?: string): Promise<ResponseAdmission> {
    const branch = this.source.branchMetadata(typeof input === "string" ? input : input.sessionId);
    const session = branch && this.#session(branch, config);
    if (!session || !branch) return { value: null };
    if (typeof input !== "string" && JSON.stringify(input) !== JSON.stringify(session)) return { value: undefined, unavailable: "stale" };
    if (branch.session.status === "archived") return { value: undefined, unavailable: "cold" };
    const limits = responseEpisodeLimits(config);
    // Scheduling-only knobs stay out of the revision so tuning them never invalidates checkpoints.
    const revision = jsonHash(["ooda", RESPONSE_EXTRACTOR_VERSION, session, branch.rewriteGeneration, branch.maxSeq,
      { ...config, episodeConcurrency: undefined }]);
    if (since === undefined && revision === previousRevision) return { value: { unchanged: true, revision } };
    let approved = since === undefined;
    const extractor = responseEpisodeExtractor(session, config);
    const status = await this.source.scanBranch(branch, event => {
      if (!visibleOodaEvent(event) && event.kind !== "compaction") return;
      const decoded = oodaTranscriptEvent(event, branch.conversation);
      approved ||= event.occurredAt >= since! && approvedSenderEvent(decoded, session, config);
      extractor.add({ seq: event.seq, createdAt: event.occurredAt, eventJson: "" }, decoded);
    }, { maxEvents: limits.maxSessionEvents, maxBytes: limits.maxSessionBytes });
    if (status !== "ready") return { value: undefined, unavailable: status };
    if (!approved) return { value: null };
    return { value: revision === previousRevision ? { unchanged: true, revision } : { ...extractor.finish(), revision } };
  }
}

/** Tracker for audits run outside a runtime (CLI, tests); each runtime drains its own. */
const defaultResponseTranscriptWorkers = createWorkerTracker();

/**
 * Response Audit's transcript access off the gateway event loop: candidate discovery and each session read run on a
 * `worker_threads` worker with its own read-only SQLite connection. A scoped audit reuses it through discovery,
 * extraction and freshness checks. Standalone calls own just one request.
 */
export class ResponseTranscriptSource {
  readonly #signal?: AbortSignal;
  readonly #workers: WorkerTracker;
  readonly #reuse: boolean;
  readonly #source: ResponseTranscriptWorkerData;
  #reader?: Reader;
  #queue: Promise<unknown> = Promise.resolve();
  constructor(databasePath: string, agentId: string, options: { signal?: AbortSignal; workers?: WorkerTracker; reuse?: boolean;
    transcriptSource?: TranscriptSourceDescriptor; confirmedHumans?: ReadonlySet<string> } = {}) {
    this.#signal = options.signal;
    this.#workers = options.workers ?? defaultResponseTranscriptWorkers;
    this.#reuse = options.reuse ?? false;
    const source = options.transcriptSource ?? { kind: "openclaw", dbPath: databasePath, agentId };
    // OODA already projects every user as explicitly human or bot.
    this.#source = source.kind === "openclaw" && options.confirmedHumans?.size
      ? { ...source, confirmedHumans: [...options.confirmedHumans] } : source;
  }
  sessions(config: ResponseAuditConfig, now: number, after = ""): Promise<ResponseSessions> {
    return this.#run({ op: "sessions", config, now, after }) as Promise<ResponseSessions>;
  }
  candidates(config: ResponseAuditConfig, since: number, after: string): Promise<CandidatePage> {
    return this.#run({ op: "candidates", config, since, after }) as Promise<CandidatePage>;
  }
  admit(input: ResponseSession | string, config: ResponseAuditConfig, since?: number, previousRevision?: string): Promise<ResponseAdmission> {
    return this.#run({ op: "admit", config, input, since, previousRevision }) as Promise<ResponseAdmission>;
  }
  /** null = confirmed absent/ineligible; undefined = unavailable/over budget, never evidence of deletion. */
  read(input: ResponseSession | string, config: ResponseAuditConfig, previousRevision?: string): Promise<ResponseRead> {
    return this.#run({ op: "read", input, config, ...(previousRevision !== undefined ? { previousRevision } : {}) }) as
      Promise<ResponseRead>;
  }
  #run(request: ResponseTranscriptRequest): Promise<unknown> {
    if (!this.#reuse) return this.#request(request);
    // A reused worker serves one request at a time: concurrent episodes queue their freshness reads.
    const result = this.#queue.then(() => this.#request(request));
    this.#queue = result.catch(() => {});
    return result;
  }
  async #request(request: ResponseTranscriptRequest) {
    this.#signal?.throwIfAborted();
    this.#workers.admit();
    const reader: Reader = this.#reader ?? openWorkerReader(resolveWorkerSpec(new URL("./response-episodes-worker.ts", import.meta.url)),
      { workerData: this.#source, signal: this.#signal, tracker: this.#workers, closeOnFence: this.#reuse });
    if (this.#reuse) this.#reader = reader;
    try { return await reader.request(request); }
    finally { if (!this.#reuse) void reader.close(); }
  }
  async close() { await this.#reader?.close(); }
}
