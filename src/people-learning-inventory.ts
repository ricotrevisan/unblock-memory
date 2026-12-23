import { DEFAULTS } from "./defaults.js";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { AgentTranscriptReader, decodeTranscriptEvent, hostSessionCatalog, inspectTranscriptColumns } from "./agent-transcript.js";
import { detachString, record, nonBlank } from "./guards.js";
import { jsonHash } from "./json-hash.js";
import { isInteractionCategory } from "./people-background.js";
import type { PeopleStore, PersonDossier } from "./people-store.js";
import { messageText } from "./whisperer-context.js";
import { isExactControlToken } from "./synthetic-input.js";
import { responseUserText } from "./response-text.js";
import { reviewWindow } from "./people-learning-time.js";
import { manifestRevision, type PeopleLearningStore } from "./people-learning-store.js";
import { fsyncDirectory, tryPublicationLock, waitForPublicationLock } from "./skill-proposals-store.js";
import { oodaTranscriptEvent, visibleOodaEvent, type OodaTranscriptSource } from "./ooda-transcript-reader.js";

export type ReviewKind = "nightly" | "weekly";
type ReviewGap = { id: string; reason: string; sessionId?: string };
export type ReviewAssertion = {
  id: string;
  personId: string;
  category: string;
  statement: string;
  claim?: PersonDossier["sections"][number]["claims"][number];
};
type ReviewPerson = {
  personId: string;
  name: string;
  status: string;
  injectionEnabled: boolean;
  identities: { provider: string; accountScope: string; externalId: string }[];
  sessionIds: string[];
};
export type ReviewManifest = {
  id: string;
  agentId: string;
  kind: ReviewKind;
  createdAt: string;
  refreshedAt?: string;
  window: ReturnType<typeof reviewWindow>;
  fullValidation: boolean;
  roster: ReviewPerson[];
  assertions: ReviewAssertion[];
  sourceGaps: ReviewGap[];
  sessions: { sessionId: string; file: string; revision: string }[];
  inventoryPending?: boolean;
};

type IdentityEntry = { person: ReviewPerson; confirmedHuman: boolean };
type TranscriptRow = Parameters<Parameters<AgentTranscriptReader["forEachActiveEvent"]>[1]>[0];
type Exchange = { kind: "attributed"; person: ReviewPerson } | { kind: "unattributed" } | { kind: "excluded" };

/**
 * Trimmed, non-empty sentence spans of a blurb: `[start, end)` is the trimmed sentence and `segmentEnd` the end of its
 * segment (trailing whitespace included). This order IS the blurb-assertion order of `dossierAssertions`.
 */
export function blurbSentenceSpans(blurb: string): { start: number; end: number; segmentEnd: number }[] {
  const spans: { start: number; end: number; segmentEnd: number }[] = [];
  for (const part of new Intl.Segmenter("en", { granularity: "sentence" }).segment(blurb)) {
    const trimmed = part.segment.trim();
    if (!trimmed) continue;
    const start = part.index + (part.segment.length - part.segment.trimStart().length);
    spans.push({ start, end: start + trimmed.length, segmentEnd: part.index + part.segment.length });
  }
  return spans;
}

export function dossierAssertions(personId: string, dossier: PersonDossier): ReviewAssertion[] {
  // The blurb is prose, not necessarily one statement. Enumerate sentences as well as section claims.
  const sentences = blurbSentenceSpans(dossier.blurb).map(span => dossier.blurb.slice(span.start, span.end));
  const assertions: Omit<ReviewAssertion, "id">[] = [
    ...sentences.map(statement => ({ personId, category: "blurb", statement })),
    ...dossier.sections.flatMap(section => section.claims.map(claim => ({
      personId, category: section.category, statement: claim.statement, claim,
    }))),
  ];
  const occurrences = new Map<string, number>();
  return assertions.map(assertion => {
    const { reviewedAt: _reviewed, ...claim } = assertion.claim ?? {};
    const fingerprint = jsonHash([personId, assertion.category, assertion.statement, claim]);
    const occurrence = occurrences.get(fingerprint) ?? 0;
    occurrences.set(fingerprint, occurrence + 1);
    return { ...assertion, id: jsonHash([fingerprint, occurrence]) };
  });
}

function existingArtifactMatches(file: string, payload: Buffer, stat = lstatSync(file, { throwIfNoEntry: false })): boolean {
  if (!stat) return false;
  if (!stat.isFile()) throw new Error("Private review artifact must be a regular file, not a symlink");
  return stat.size === payload.length && readFileSync(file).equals(payload);
}

/** Atomically publishes a flushed 0o600 private JSON artifact; never accepts a truncated partial file. */
export function privateJson(root: string, name: string, value: unknown, onCreate?: (file: string) => void): string {
  const created = mkdirSync(root, { recursive: true, mode: 0o700 });
  if (created) fsyncDirectory(dirname(created));
  chmodSync(root, 0o700);
  const file = join(root, name);
  const payload = Buffer.from(JSON.stringify(value, null, 2) + "\n", "utf8");
  const existing = lstatSync(file, { throwIfNoEntry: false });
  if (existingArtifactMatches(file, payload, existing)) {
    chmodSync(file, 0o600);
    return file;
  }
  const temp = join(root, `.${name}.${process.pid}.${randomUUID()}.tmp`);
  const replaceWithTemp = (created: boolean) => {
    renameSync(temp, file);
    if (created) onCreate?.(file);
    fsyncDirectory(root);
    return file;
  };
  let fd: number | undefined;
  try {
    fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    fchmodSync(fd, 0o600);
    let offset = 0;
    while (offset < payload.length) {
      offset += writeSync(fd, payload, offset, payload.length - offset);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    if (!existing) {
      try {
        linkSync(temp, file);
        onCreate?.(file);
        unlinkSync(temp);
        fsyncDirectory(root);
        return file;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code === "EPERM" || code === "ENOTSUP" || code === "EXDEV") return replaceWithTemp(true);
        if (code !== "EEXIST") throw error;
        if (existingArtifactMatches(file, payload)) {
          unlinkSync(temp);
          return file;
        }
      }
    }
    return replaceWithTemp(false);
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
    try { unlinkSync(temp); } catch {}
    throw error;
  }
}

/** Publishes a review manifest's private artifact under its content revision. */
function publishPeopleManifest(root: string, manifest: ReviewManifest, onCreate?: (file: string) => void): string {
  return privateJson(root, `${manifestRevision(manifest)}.manifest.json`, manifest, onCreate);
}

function artifactLockPath(root: string): string {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  return join(root, ".inventory.lock");
}

/** Serialize immutable publication and rollback, not the shared database's writers. */
export function lockPeopleArtifacts(root: string, signal?: AbortSignal) {
  return waitForPublicationLock(artifactLockPath(root), signal);
}

/** Keep the publication lock through rollback, including restored files from older committed inventories. */
export function withPeopleArtifacts<T>(root: string, ledger: PeopleLearningStore, publish: (artifacts: {
  onCreate: (path: string) => void;
  manifest: (manifest: ReviewManifest) => string;
  committed: () => void;
}) => T, { alreadyLocked = false } = {}): T {
  const release = alreadyLocked ? undefined : tryPublicationLock(artifactLockPath(root));
  const created = new Set<string>();
  const onCreate = (path: string) => { created.add(path); };
  let committed = false;
  try {
    return publish({ onCreate, manifest: manifest => publishPeopleManifest(root, manifest, onCreate),
      committed: () => { committed = true; } });
  } finally {
    if (!committed) for (const path of created) {
      try { if (!ledger.artifactIsReferenced(path)) unlinkSync(path); } catch { /* preserve the original failure */ }
    }
    release?.();
  }
}

function loadRosterAndDossiers(people: PeopleStore) {
  const roster: ReviewPerson[] = [];
  const dossiers = new Map<string, PersonDossier>();
  const byIdentity = new Map<string, IdentityEntry>();
  // Page through every record; inactive people remain visible without being reactivated.
  for (let offset = 0;; offset += 100) {
    const page = people.listActivePeople(100, offset, true);
    for (const person of page) {
      const activeIdentities = people.listIdentities(person.id).filter(i => !i.isDeactivated && i.isBot !== true);
      const identities = activeIdentities.map(({ provider, accountScope, externalId }) => ({ provider, accountScope, externalId }));
      const reviewPerson: ReviewPerson = {
        personId: person.id,
        name: person.displayName,
        status: person.status,
        injectionEnabled: person.injectionEnabled,
        identities,
        sessionIds: [],
      };
      roster.push(reviewPerson);
      for (const identity of activeIdentities) {
        byIdentity.set(JSON.stringify([identity.provider, identity.accountScope, identity.externalId]), {
          person: reviewPerson,
          confirmedHuman: identity.isBot === false,
        });
      }
      const dossier = people.getDossier(person.id)?.dossier;
      if (dossier) dossiers.set(person.id, dossier);
    }
    if (page.length < 100) break;
  }
  return { roster, dossiers, byIdentity };
}

/** A deep copy whose strings are flat, so an exported field never pins the decoded transcript row it came from. */
function detached<T>(value: T): T {
  if (typeof value === "string") return detachString(value) as T;
  if (Array.isArray(value)) return value.map(detached) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, detached(item)])) as T;
  }
  return value;
}

/**
 * Streams one session: `visit` hashes, window-checks and classifies each decoded row, retaining only detached compact
 * fields of exportable turns, so raw (possibly multi-MiB) payloads are dropped as soon as their row is visited.
 * Gaps are buffered until the whole snapshot proves readable, matching the collect-then-classify order.
 */
function sessionInventory(
  session: Record<string, unknown>,
  window: ReviewManifest["window"],
  byIdentity: Map<string, IdentityEntry>,
  classify: boolean,
) {
  const sessionId = String(session.sessionId);
  const participants = new Set<string>();
  const messages: unknown[] = [];
  const gaps: string[] = [];
  const gap = (reason: string) => { gaps.push(reason); };
  const keep = (entry: Record<string, unknown>) => { messages.push(detached(entry)); };
  // Preserve the existing JSON-array digest of every active row without ever holding the rows.
  const sourceHash = createHash("sha256").update("[");
  let exchange: Exchange = { kind: "unattributed" }, rows = 0, active = false;
  /** Whether the row being visited falls in the review window. */
  let inWindow = false;
  const markParticipant = (personId: string) => { if (inWindow) participants.add(personId); };

  const handleUserMessage = (row: TranscriptRow, message: Record<string, unknown>, meta: Record<string, unknown> | undefined) => {
    const transport = record(meta?.transport), sender = nonBlank(meta?.senderId);
    const identity = record(meta?.senderIdentity);
    const provider = nonBlank(transport?.channel), account = nonBlank(transport?.accountId) ?? nonBlank(session.accountId);
    if (identity?.senderKind === "bot") { exchange = { kind: "excluded" }; return; }
    const resolved = sender && provider && account ? byIdentity.get(JSON.stringify([provider, account, sender])) : undefined;
    const person = resolved?.person;
    if (!person || (!resolved.confirmedHuman && identity?.senderKind !== "human") || provider !== session.provider || account !== session.accountId ||
        transport?.conversationRef !== session.conversationId || meta?.turnTainted === true) {
      exchange = provider && account && (provider !== session.provider || account !== session.accountId)
        ? { kind: "excluded" } : { kind: "unattributed" };
      if (inWindow) gap(`Unmapped or ambiguous exact identity at event ${row.seq}`);
      keep({ seq: row.seq, role: "boundary", timestamp: row.createdAt });
      return;
    }
    const raw = nonBlank(meta?.upstreamUserText) ?? messageText(message)?.text;
    const nonText = Array.isArray(message.content) ? message.content.map(record)
      .filter(part => part && part.type !== "text").map(part => ({ type: part!.type, mimeType: part!.mimeType })) : [];
    const media = Array.isArray(meta?.media) ? meta.media.map(record).map(part => ({
      path: part?.path, url: part?.url, kind: part?.kind, contentType: part?.contentType, fileName: part?.fileName,
    })) : [];
    if (nonText.length || media.length || (Array.isArray(message.attachments) && message.attachments.length)) {
      gap(`Non-text human content requires original-source review at event ${row.seq}`);
    }
    const extracted = raw ? responseUserText(raw, sender!) : undefined;
    exchange = { kind: "attributed", person };
    markParticipant(person.personId);
    if (!extracted) gap(`Unreadable human request at event ${row.seq}`);
    keep({
      seq: row.seq, timestamp: row.createdAt, role: "user", personId: person.personId,
      provider, accountScope: account, senderId: sender, threadId: transport?.threadId ?? null,
      text: extracted?.text ?? "Unreadable request; inspect the native original", nonText, media,
    });
  };

  const handleAssistantMessage = (row: TranscriptRow, message: Record<string, unknown>, personId: string) => {
    if (message.provider === "openclaw" && ["delivery-mirror", "gateway-injected"].includes(String(message.model))) return;
    const calls = Array.isArray(message.content) ? message.content.map(record).filter(part => part?.type === "toolCall") : [];
    if (calls.length) {
      markParticipant(personId);
      keep({ seq: row.seq, role: "tool_calls", timestamp: row.createdAt, calls });
    }
    if (message.channel === "analysis") return; // Never export hidden reasoning.
    const visibleContent = Object.hasOwn(message, "openclawDisplayContent") ? message.openclawDisplayContent : message.content;
    const text = messageText({ ...message, content: visibleContent })?.text;
    if (message.errorMessage || ["error", "aborted", "cancelled"].includes(String(message.stopReason))) {
      markParticipant(personId);
      keep({
        seq: row.seq, role: "assistant_outcome", timestamp: row.createdAt,
        stopReason: message.stopReason, errorMessage: message.errorMessage,
      });
    }
    const mediaUrls = record(message.openclawDelivery)?.mediaUrls;
    if ((Array.isArray(visibleContent) && visibleContent.map(record).some(part => !["text", "toolCall", "thinking"].includes(String(part?.type)))) ||
        (Array.isArray(mediaUrls) && mediaUrls.length > 0)) {
      gap(`Non-text assistant output requires original-source review at event ${row.seq}`);
      markParticipant(personId);
      keep({
        seq: row.seq, role: "assistant_media", timestamp: row.createdAt,
        mediaUrls: Array.isArray(mediaUrls) ? mediaUrls.filter(url => typeof url === "string") : [],
      });
    }
    if (!text || isExactControlToken(text)) return;
    markParticipant(personId);
    keep({ seq: row.seq, role: "assistant", timestamp: row.createdAt, text });
  };

  const handleToolResult = (row: TranscriptRow, message: Record<string, unknown>, personId: string) => {
    markParticipant(personId);
    const parts = Array.isArray(message.content) ? message.content.map(record) : undefined;
    const text = nonBlank(message.content) ?? (parts
      ? parts.flatMap(part => part?.type === "text" && typeof part.text === "string" ? [part.text] : []).join("\n").trim()
      : undefined);
    if (!text || (parts && parts.some(part => part?.type !== "text"))) {
      gap(`Non-text tool result requires original-source review at event ${row.seq}`);
    }
    keep({
      seq: row.seq, role: "tool_result", timestamp: row.createdAt,
      toolName: message.toolName, toolCallId: message.toolCallId, isError: message.isError,
      text: text || "Non-text tool result; inspect the native original",
    });
  };

  const visit = (row: TranscriptRow) => {
    if (rows++) sourceHash.update(",");
    sourceHash.update(JSON.stringify(row));
    inWindow = row.createdAt >= window.since && row.createdAt < window.until;
    active ||= inWindow;
    if (!classify) return;
    let event: ReturnType<typeof decodeTranscriptEvent>;
    try { event = decodeTranscriptEvent(row); }
    catch { gap(`Invalid event JSON at ${row.seq}`); exchange = { kind: "unattributed" }; return; }
    if (event?.type !== "message") return;
    const message = record(event.message), meta = record(message?.__openclaw);
    if (!message || (message.provenance !== undefined && record(message.provenance)?.kind !== "external_user")) {
      exchange = { kind: "excluded" };
      return;
    }
    if (message.role === "user") { handleUserMessage(row, message, meta); return; }
    if (exchange.kind !== "attributed") {
      // A rejected user identity fences its entire exchange, not just the
      // request. Never export another account's replies or tool results.
      if (inWindow && exchange.kind === "unattributed" && ["assistant", "toolResult", "tool"].includes(String(message.role))) {
        gap(`Unattributed output at event ${row.seq}; relevant activity unknown`);
      }
      return;
    }
    const personId = exchange.person.personId;
    if (meta?.turnTainted === true || meta?.resultContentSource === "network") {
      markParticipant(personId);
      gap(`Untrusted ${String(message.role)} output requires original-source review at event ${row.seq}`);
      if (message.role === "assistant" && ["error", "aborted", "cancelled"].includes(String(message.stopReason))) {
        keep({ seq: row.seq, role: "assistant_outcome", timestamp: row.createdAt, stopReason: message.stopReason, detailsWithheld: true });
      }
    } else if (message.role === "assistant") {
      handleAssistantMessage(row, message, personId);
    } else if (message.role === "toolResult" || message.role === "tool") {
      handleToolResult(row, message, personId);
    }
  };
  return {
    visit,
    /** Whether any active row falls in the review window (the pre-classification activity test). */
    get active() { return active; },
    finish(exportRoot: string, report: (reason: string, sessionId?: string) => void, onCreate?: (file: string) => void) {
      for (const reason of gaps) report(reason, sessionId);
      // Export the complete relevant session, including context and later repair.
      if (!participants.size) return undefined;
      const value = { ...session, window, messages, sourceRevision: sourceHash.update("]").digest("hex") };
      const revision = jsonHash(value);
      const file = privateJson(exportRoot, `${revision}.json`, value, onCreate);
      return { exported: { sessionId, revision, file }, participants };
    },
  };
}

function collectManifestAssertions(
  manifest: ReviewManifest,
  dossiers: Map<string, PersonDossier>,
  people: PeopleStore,
  kind: ReviewKind,
) {
  for (const person of manifest.roster) {
    const dossier = dossiers.get(person.personId);
    if (!dossier) continue;
    const unverified = !people.isDossierVerified(person.personId) || dossier.sections.some(s => isInteractionCategory(s.category) &&
      s.claims.some(c => !c.reviewedAt || !c.scope || c.epistemicType === "inferred" ||
        (c.epistemicType === "agent_assessment" && !c.expiresAt)));
    if (unverified) manifest.fullValidation = true;
    if (kind === "nightly" ? unverified : person.sessionIds.length > 0 || unverified) {
      manifest.assertions.push(...dossierAssertions(person.personId, dossier));
    }
  }
  // A source outage may hide weekly activity. Validate all dossiers conservatively.
  if (kind === "weekly" && manifest.sourceGaps.length) {
    manifest.assertions = [...dossiers].flatMap(([personId, dossier]) => dossierAssertions(personId, dossier));
  }
}

export function inventoryPeople(options: {
  agentId: string; timezone: string; kind: ReviewKind; now?: number; day?: string;
  people: PeopleStore; databasePath: string; exportRoot: string;
  maxSessionEvents?: number; maxSessionBytes?: number;
  checkAbort?: () => void; onCreate?: (file: string) => void;
}, ooda?: OodaTranscriptSource): ReviewManifest {
  const now = options.now ?? Date.now(), { people, agentId, kind } = options;
  const window = reviewWindow(now, options.timezone, kind, options.day);
  const id = `${kind}:${window.localDay}`;
  const { roster, dossiers, byIdentity } = loadRosterAndDossiers(people);
  const manifest: ReviewManifest = {
    id, agentId, kind, createdAt: new Date(now).toISOString(), window,
    fullValidation: kind === "weekly", roster, assertions: [], sourceGaps: [], sessions: [],
  };
  const gap = (reason: string, sessionId?: string) => {
    const value = { reason, ...(sessionId ? { sessionId } : {}) };
    manifest.sourceGaps.push({ ...value, id: jsonHash(value) });
  };
  if (!byIdentity.size) gap("No authoritative local people identities; synchronize the host directory before claiming roster coverage");
  const limits = {
    maxEvents: options.maxSessionEvents === 0 ? Infinity : options.maxSessionEvents,
    maxBytes: options.maxSessionBytes === 0 ? Infinity : options.maxSessionBytes,
  };
  const publish = (sessionId: string, inventory: ReturnType<typeof sessionInventory>) => {
    options.checkAbort?.();
    const result = inventory.finish(options.exportRoot, gap, options.onCreate);
    if (!result) return;
    manifest.sessions.push(result.exported);
    for (const person of manifest.roster) if (result.participants.has(person.personId)) person.sessionIds.push(sessionId);
  };
  if (ooda) {
    // Session-level prefilter only: never omit out-of-window rows inside a matching session (preserves export hashes & attribution).
    const activeSessionIds = ooda.activeWindowSessionIds(window.since, window.until);
    for (const session of ooda.listSessions()) {
      options.checkAbort?.();
      if (session.lane === "cron" || session.lane === "heartbeat" || session.lane === "subagent") continue;
      const { sessionId } = session;
      if (activeSessionIds !== null && !activeSessionIds.has(sessionId)) continue;
      const branch = ooda.branchMetadata(sessionId);
      if (!branch) { gap("Transcript source changed during inventory", sessionId); continue; }
      if (branch.conversation.chatType === "internal") continue;
      const { conversationId, medium: provider, accountId } = branch.conversation;
      const inventory = sessionInventory({ sessionId, conversationId, provider, accountId }, window, byIdentity, true);
      const status = ooda.scanBranch(branch, event => {
        options.checkAbort?.();
        if (visibleOodaEvent(event)) inventory.visit({ seq: event.seq, createdAt: event.occurredAt,
          eventJson: JSON.stringify(oodaTranscriptEvent(event, branch.conversation)) });
      }, limits);
      if (status !== "ready") { gap(`Transcript ${status}; activity unknown`, sessionId); continue; }
      if (inventory.active) publish(sessionId, inventory);
    }
    collectManifestAssertions(manifest, dossiers, people, kind);
    return manifest;
  }
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(options.databasePath, { readOnly: true });
    db.exec(`PRAGMA query_only=ON; PRAGMA busy_timeout=${DEFAULTS.sqlite.peopleInventoryBusyTimeoutMs}; BEGIN`);
    const reader = new AgentTranscriptReader(db, agentId);
    // Only omit a cold archive when it has valid positive archive/transcript timing and every
    // recorded session activity timestamp strictly predates the window. `archived_at` records when
    // the retention sweeper ran (not when messages occurred), so an old session swept inside the
    // window stays excluded while missing, invalid, or contradictory timing still surfaces a gap.
    const columns = inspectTranscriptColumns(db);
    const coldCols = columns("session_transcript_cold_archives");
    const windowCols = columns("session_windows");
    const beforeSince = (expr: string) => `(typeof(${expr})='integer' AND ${expr}>0 AND ${expr}<$since)`;
    const optionalBeforeSince = (col: string) => windowCols.has(col)
      ? ` AND (w.${col} IS NULL OR ${beforeSince(`w.${col}`)})` : "";
    const coldMayOverlap = coldCols.has("session_id") && coldCols.has("archived_at") && windowCols.has("transcript_updated_at")
      ? `EXISTS (SELECT 1 FROM session_transcript_cold_archives cold WHERE cold.session_id=w.session_id
          AND NOT (typeof(cold.archived_at)='integer' AND cold.archived_at>0
            AND ${beforeSince("w.transcript_updated_at")}${optionalBeforeSince("ended_at")}${optionalBeforeSince("updated_at")}))`
      : reader.coldSql("w.session_id");
    // Check raw hot events even for a cold-marked window because an incomplete projection must remain visible.
    const sessions = db.prepare(`SELECT w.session_id sessionId, w.session_key sessionKey,
      w.primary_conversation_id conversationId, COALESCE(${hostSessionCatalog.accountId},'') accountId,
      COALESCE(${hostSessionCatalog.provider},'') provider, w.chat_type chatType
      ${hostSessionCatalog.from}
      WHERE ${coldMayOverlap} OR EXISTS (SELECT 1 FROM transcript_events e
        WHERE e.session_id=w.session_id AND e.created_at>=$since AND e.created_at<$until)
      ORDER BY w.session_id`).all({ $since: window.since, $until: window.until });
    const orphaned = db.prepare(`SELECT DISTINCT e.session_id sessionId FROM transcript_events e
      LEFT JOIN session_windows w ON w.session_id=e.session_id
      WHERE w.session_id IS NULL AND e.created_at>=? AND e.created_at<?`).all(window.since, window.until);
    for (const orphan of orphaned) gap("Transcript events have no session catalog entry", String(orphan.sessionId));
    for (const session of sessions) {
      const sessionId = String(session.sessionId);
      if (typeof session.sessionKey === "string" && /^agent:[^:]+:(?:cron|subagent):/u.test(session.sessionKey)) continue;
      try {
        const supported = ["direct", "group", "channel"].includes(String(session.chatType));
        const inventory = sessionInventory(session, window, byIdentity, supported);
        const snapshot = reader.forEachActiveEvent(sessionId, row => {
          options.checkAbort?.();
          inventory.visit(row);
        }, limits);
        if (snapshot.kind === "oversized") { gap("Transcript oversized; review export exceeds read budget", sessionId); continue; }
        if (snapshot.kind !== "ready") { gap(`Transcript ${snapshot.kind}; activity unknown`, sessionId); continue; }
        if (!inventory.active) continue;
        if (!supported) { gap("Missing or unsupported conversation type; relevance unknown", sessionId); continue; }
        publish(sessionId, inventory);
      } catch {
        options.checkAbort?.();
        gap("Native transcript read or review export failed; session inventory incomplete", sessionId);
      }
    }
  } catch { options.checkAbort?.(); gap("Native transcript source unavailable or unsupported; activity inventory incomplete"); }
  finally { if (db?.isTransaction) db.exec("ROLLBACK"); db?.close(); }
  collectManifestAssertions(manifest, dossiers, people, kind);
  return manifest;
}
