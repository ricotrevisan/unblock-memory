import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { isRecord, nonBlank } from "./guards.js";
import { ensureSchemaUnderWriteLock, inTransaction, openMemoryDatabase, tableExists, withReadOnlyMemoryDb } from "./memory-database.js";

// Loaded by plain-Node workers, offline tools and the Expectations Whisperer: keep this module free of `openclaw`.

/**
 * The 6th primitive: memory of the FUTURE. One row per open commitment, prediction, blocker, decision outcome
 * hypothesis or todo, keyed by `(agent_id, dedup_key)` so every producer upserts idempotently.
 *
 * - Identity columns (`kind`, `source_kind`, `audience_key`, `chat_type`) are fixed by the first write: a later
 *   upsert can never move an expectation into a wider audience.
 * - A resolved status (`kept`/`broken`/`right`/`wrong`/`expired`/`dismissed`) survives re-upserts unless the
 *   caller passes `reopen: true`.
 * - Read helpers take a raw `DatabaseSync`, never create the table, and return empty results when it is absent, so
 *   read-only consumers (whisperers, diagnostics) can share them.
 */

export const EXPECTATIONS_COMPONENT = "expectations";
export const EXPECTATIONS_SCHEMA_VERSION = 1;
const TABLE = "expectations";

export const EXPECTATION_KINDS = ["commitment", "prediction", "blocker", "decision_outcome", "todo"] as const;
export const EXPECTATION_SOURCE_KINDS = ["captains_log", "people_todo", "session_steward", "manual"] as const;
export const EXPECTATION_CHAT_TYPES = ["channel", "group", "direct", "workspace"] as const;
export const EXPECTATION_STATUSES = ["open", "kept", "broken", "right", "wrong", "expired", "dismissed"] as const;
export const RESOLVED_EXPECTATION_STATUSES = ["kept", "broken", "right", "wrong", "expired", "dismissed"] as const;

export type ExpectationKind = typeof EXPECTATION_KINDS[number];
export type ExpectationSourceKind = typeof EXPECTATION_SOURCE_KINDS[number];
export type ExpectationChatType = typeof EXPECTATION_CHAT_TYPES[number];
export type ExpectationStatus = typeof EXPECTATION_STATUSES[number];
export type ResolvedExpectationStatus = typeof RESOLVED_EXPECTATION_STATUSES[number];

/**
 * Workspace-wide audience. Reserved for explicitly workspace-approved sources (active people todos, operator items);
 * a channel or group conversation is NEVER pooled into it.
 */
export const WORKSPACE_AUDIENCE = "workspace";

const audiencePart = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined;

/**
 * Strict per-person DM audience `direct:<provider>:<accountId>:<senderId>` (provider lowercased). Fails closed: any
 * missing part yields `undefined`, so an unknown sender or provider never collapses into a shared key.
 */
export function directAudienceKey(provider: unknown, accountId: unknown, senderId: unknown): string | undefined {
  const parts = [audiencePart(provider)?.toLowerCase(), audiencePart(accountId), audiencePart(senderId)];
  return parts.every(Boolean) ? `direct:${parts.join(":")}` : undefined;
}

/**
 * One shared conversation's audience: `channel:<provider>:<accountId>:<nativeChannelId>` or
 * `group:<provider>:<accountId>:<nativeChannelId>` (provider and channel id lowercased, thread suffixes dropped: hook
 * contexts carry a lowercased conversation id). Fails closed with `undefined` when any part is missing.
 */
export function conversationAudienceKey(chatType: "channel" | "group", provider: unknown, accountId: unknown,
  nativeChannelId: unknown): string | undefined {
  const channel = audiencePart(audiencePart(nativeChannelId)?.split(/:(?:thread|topic):/iu, 1)[0])?.toLowerCase();
  const parts = [audiencePart(provider)?.toLowerCase(), audiencePart(accountId), channel];
  return parts.every(Boolean) ? `${chatType}:${parts.join(":")}` : undefined;
}

/** Brightness looks up resolved expectations by their explicit `evidence.sourcePath` link. Additive on existing stores. */
const RESOLVED_SOURCE_INDEX = "idx_expectations_agent_resolved_source";

export const EXPECTATIONS_SCHEMA = `CREATE TABLE IF NOT EXISTS expectations (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  dedup_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('commitment', 'prediction', 'blocker', 'decision_outcome', 'todo')),
  source_kind TEXT NOT NULL CHECK(source_kind IN ('captains_log', 'people_todo', 'session_steward', 'manual')),
  source_ref TEXT NOT NULL,
  audience_key TEXT NOT NULL,
  chat_type TEXT NOT NULL CHECK(chat_type IN ('channel', 'group', 'direct', 'workspace')),
  subject_person_id TEXT,
  subject_label TEXT,
  channel TEXT,
  summary TEXT NOT NULL,
  expected_state TEXT NOT NULL,
  due_at_ms INTEGER,
  trigger_spec_json TEXT NOT NULL CHECK(json_valid(trigger_spec_json)),
  evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json)),
  status TEXT NOT NULL CHECK(status IN ('open', 'kept', 'broken', 'right', 'wrong', 'expired', 'dismissed')),
  surprise_score REAL CHECK(surprise_score IS NULL OR (surprise_score >= 0.0 AND surprise_score <= 1.0)),
  resolution_note TEXT,
  resolution_evidence_json TEXT CHECK(resolution_evidence_json IS NULL OR json_valid(resolution_evidence_json)),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  last_evidence_at_ms INTEGER,
  resolved_at_ms INTEGER,
  revision INTEGER NOT NULL DEFAULT 0,
  UNIQUE(agent_id, dedup_key)
) STRICT;
CREATE INDEX IF NOT EXISTS idx_expectations_agent_status_due ON expectations(agent_id, status, due_at_ms);
CREATE INDEX IF NOT EXISTS idx_expectations_agent_audience ON expectations(agent_id, status, audience_key);
CREATE INDEX IF NOT EXISTS idx_expectations_agent_channel ON expectations(agent_id, status, channel);
CREATE INDEX IF NOT EXISTS idx_expectations_agent_person ON expectations(agent_id, status, subject_person_id);
CREATE INDEX IF NOT EXISTS ${RESOLVED_SOURCE_INDEX} ON expectations(agent_id, json_extract(evidence_json, '$.sourcePath'))
  WHERE status != 'open';`;

export type ExpectationTriggerSpec = {
  channels?: string[]; personIds?: string[]; senderIds?: string[]; keywords?: string[]; dueLeadMs?: number;
};

export type Expectation = {
  id: string; agentId: string; dedupKey: string; kind: ExpectationKind; sourceKind: ExpectationSourceKind; sourceRef: string;
  audienceKey: string; chatType: ExpectationChatType; subjectPersonId: string | null; subjectLabel: string | null;
  channel: string | null; summary: string; expectedState: string; dueAtMs: number | null; triggerSpec: ExpectationTriggerSpec;
  evidence: unknown; status: ExpectationStatus; surpriseScore: number | null; resolutionNote: string | null;
  resolutionEvidence: unknown; createdAtMs: number; updatedAtMs: number; lastEvidenceAtMs: number | null; resolvedAtMs: number | null;
  revision: number;
};

export type ExpectationInput = {
  agentId: string; dedupKey: string; kind: ExpectationKind; sourceKind: ExpectationSourceKind; sourceRef: string;
  audienceKey: string; chatType: ExpectationChatType; summary: string; expectedState: string;
  subjectPersonId?: string | null; subjectLabel?: string | null; channel?: string | null; dueAtMs?: number | null;
  triggerSpec?: ExpectationTriggerSpec; evidence?: unknown;
  /** Explicitly reopen a resolved row (clears its resolution). Without it a resolved status is preserved. */
  reopen?: boolean;
  /** Timestamp of new transcript evidence, not the time the model processed it. */
  occurrenceAtMs?: number;
  nowMs?: number;
};

export type ExpectationUpsertResult = { action: "inserted" | "updated" | "reopened" | "unchanged"; expectation: Expectation };

export type ResolveExpectationInput = {
  id: string; agentId: string; status: ResolvedExpectationStatus; surpriseScore?: number | null; resolutionNote?: string | null;
  resolutionEvidence?: unknown; resolvedAtMs?: number;
  /** Required for asynchronous model verdicts; deterministic writers may already hold the write lock. */
  expectedRevision?: number;
};

export type ExpectationFilter = {
  agentId: string;
  status?: ExpectationStatus | readonly ExpectationStatus[];
  kind?: ExpectationKind | readonly ExpectationKind[];
  sourceKind?: ExpectationSourceKind | readonly ExpectationSourceKind[];
  channel?: string;
  personId?: string;
  /** Restrict to these audiences (an empty array matches nothing). Omit for every audience. */
  audienceKeys?: readonly string[];
  dueBeforeMs?: number;
  /** `0` or omitted = unlimited. */
  limit?: number;
};

export type ExpectationsSummary = {
  total: number;
  byStatus: Record<ExpectationStatus, number>;
  byKind: Record<ExpectationKind, number>;
  /** Open expectations whose `due_at_ms` is before `nowMs`. */
  overdue: number;
  /** Mean surprise over resolved rows that carry a score, or `null` when none do. */
  averageSurprise: number | null;
  resolvedWithSurprise: number;
};

// Shared by the steward runner, Captain's Log, Overnight and Crystals. Linear in the input: the credential
// key is matched from its keyword (the identifier text before it is kept verbatim, exactly as an unbounded `[\w-]*` prefix
// did), its identifier tail is bounded and atomic (`(?=(…))\2`), and the URL scheme is bounded, so a long hyphen- or
// dot-joined run can never trigger an O(n²) rescan from every word boundary.
const CREDENTIAL_HEADER = /(?:api[_ -]?key|token|credential|password|passwd|secret)[\w-]{0,64}["'`]?[ \t]*[:=][ \t]*/giu;
const VALUE_STOP = /[\s,;]/u;
const CONTAINER_DELIM = /[\s,;"'`\]})]/u;

/** Forward-only single-pass scanner for credential values (quoted, nested `[...]`/`{...}`, or bare scalar) in O(N). */
function scanCredentialValueEnd(text: string, start: number): number {
  const len = text.length;
  if (start >= len) return start;
  const first = text[start]!;
  if (first === "\r" || first === "\n") return start;
  if (first === "\"" || first === "'" || first === "`") {
    let i = start + 1;
    while (i < len) {
      const ch = text[i]!;
      if (ch === "\r" || ch === "\n") return i;
      if (ch === "\\" && i + 1 < len) { i += 2; continue; }
      if (ch === first) return i + 1;
      i += 1;
    }
    return i;
  }
  if (first === "[" || first === "{") {
    let i = start;
    const stack: string[] = [];
    let quote: string | undefined;
    while (i < len) {
      const ch = text[i]!;
      if (quote) {
        if (ch === "\r" || ch === "\n") { quote = undefined; i += 1; continue; }
        if (ch === "\\" && i + 1 < len) { i += 2; continue; }
        if (ch === quote) quote = undefined;
      } else if (ch === "\"" || ch === "'") {
        quote = ch;
      } else if (ch === "[" || ch === "{") {
        stack.push(ch === "[" ? "]" : "}");
      } else if (stack.length > 0 && ch === stack[stack.length - 1]) {
        stack.pop();
        if (stack.length === 0) {
          i += 1;
          // If the bracketed prefix is followed immediately by scalar text (e.g. `password=[prefix]suffix`), keep scanning.
          if (i < len && !CONTAINER_DELIM.test(text[i]!)) {
            while (i < len && !VALUE_STOP.test(text[i]!)) i += 1;
          }
          return i;
        }
      }
      i += 1;
    }
    return i;
  }
  let i = start;
  while (i < len && !VALUE_STOP.test(text[i]!)) i += 1;
  return i;
}

function redactCredentialAssignments(text: string): string {
  CREDENTIAL_HEADER.lastIndex = 0;
  let out = "";
  let cursor = 0;
  for (;;) {
    CREDENTIAL_HEADER.lastIndex = cursor;
    const match = CREDENTIAL_HEADER.exec(text);
    if (!match) break;
    const valueStart = match.index + match[0].length;
    const valueEnd = scanCredentialValueEnd(text, valueStart);
    if (valueEnd === valueStart) {
      out += text.slice(cursor, valueStart);
      cursor = valueStart;
      continue;
    }
    out += text.slice(cursor, valueStart) + "[redacted]";
    cursor = valueEnd;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

// Forward-only credential value scanner: strictly O(N) on arbitrary/unterminated input, handles nested JSON arrays/objects
// and embedded quotes without regex backtracking, and keeps bare scalars greedy up to whitespace/`,`/`;`.
export function redactSecrets(text: string): string {
  const step1 = text.replace(/https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+/giu, "[redacted]")
    .replace(/-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)/gu, "[redacted]")
    .replace(/\b(?:Bearer|Authorization\s*:\s*Basic)\s+[^\s"',;\]}]+|\b(?:sk-|xox[baprs]-|gh[pousr]_|github_pat_)[A-Za-z0-9_-]+|\b(?:AKIA|ASIA)[A-Z0-9]{16}/giu, "[redacted]");
  // Unlimited excerpts can contain long runs of identifiers. Both scans require literal delimiters.
  const assigned = /[:=]/u.test(step1) ? redactCredentialAssignments(step1) : step1;
  if (!assigned.includes("@")) return assigned;
  return assigned.replace(/(\b[a-z][\w+.-]{0,32}:\/\/)[^\s/@:]+:[^\s/@]+@/giu, "$1[redacted]@");
}

const SECRET_KEY = /api[_ -]?key|token|credential|password|passwd|secret/iu;

function redactAllLeaves(value: unknown, extraSecret?: string): unknown {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return "[redacted]";
  if (Array.isArray(value)) return value.map(item => redactAllLeaves(item, extraSecret));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    extraSecret ? key.replaceAll(extraSecret, "[redacted]") : key,
    redactAllLeaves(item, extraSecret),
  ]));
}

/**
 * Redacts a JSON-shaped value without corrupting its structure: every string leaf goes through `redactSecrets` (after
 * literally blanking `extraSecret`), and every scalar/nested value under a credential-named key is blanked outright.
 */
export function redactStructured(value: unknown, extraSecret?: string): unknown {
  const text = (s: string) => redactSecrets(extraSecret ? s.replaceAll(extraSecret, "[redacted]") : s);
  if (typeof value === "string") return text(value);
  if (Array.isArray(value)) return value.map(item => redactStructured(item, extraSecret));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    extraSecret ? key.replaceAll(extraSecret, "[redacted]") : key,
    SECRET_KEY.test(key) ? redactAllLeaves(item, extraSecret) : redactStructured(item, extraSecret),
  ]));
}

const oneLine = (text: string) => redactSecrets(text).replace(/\s+/gu, " ").trim();

function requireText(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw new TypeError(`Expectation ${field} must be a non-empty string`);
  return value.trim();
}

function requireEnum<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) throw new TypeError(`Expectation ${field} must be one of ${allowed.join(", ")}`);
  return value as T;
}

function optionalTime(value: unknown, field: string): number | null {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new RangeError(`Expectation ${field} must be a non-negative integer`);
  return value as number;
}

function optionalText(value: unknown): string | null {
  const text = nonBlank(value);
  return text === undefined ? null : oneLine(text) || null;
}

function requireSurprise(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) throw new RangeError("Expectation surpriseScore must be within 0..1");
  return value;
}

function requireLimit(limit: number | undefined): number {
  const value = limit ?? 0;
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError("limit must be a non-negative integer");
  return value;
}

const uniqueStrings = (value: unknown): string[] => Array.isArray(value)
  ? [...new Set(value.flatMap(item => { const text = typeof item === "string" ? oneLine(item) : ""; return text ? [text] : []; }))]
  : [];

/** Normalize a caller- or model-provided trigger spec, keeping only well-formed fields. */
export function normalizeTriggerSpec(value: unknown): ExpectationTriggerSpec {
  if (!isRecord(value)) return {};
  const spec: ExpectationTriggerSpec = {};
  for (const key of ["channels", "personIds", "senderIds", "keywords"] as const) {
    const list = uniqueStrings(value[key]);
    if (list.length) spec[key] = list;
  }
  const lead = value.dueLeadMs;
  if (typeof lead === "number" && Number.isSafeInteger(lead) && lead >= 0) spec.dueLeadMs = lead;
  return spec;
}

function jsonText(value: unknown, field: string): string {
  const text = JSON.stringify(value ?? {});
  if (text === undefined) throw new TypeError(`Expectation ${field} must be JSON-serializable`);
  return text;
}

function parseJson(text: unknown, fallback: unknown): unknown {
  if (typeof text !== "string") return fallback;
  try { return JSON.parse(text) as unknown; } catch { return fallback; }
}

const nullableText = (value: unknown) => value === null || value === undefined ? null : String(value);
const nullableNumber = (value: unknown) => value === null || value === undefined ? null : Number(value);

function expectation(row: Record<string, unknown>): Expectation {
  return {
    id: String(row.id), agentId: String(row.agent_id), dedupKey: String(row.dedup_key), kind: row.kind as ExpectationKind,
    sourceKind: row.source_kind as ExpectationSourceKind, sourceRef: String(row.source_ref), audienceKey: String(row.audience_key),
    chatType: row.chat_type as ExpectationChatType, subjectPersonId: nullableText(row.subject_person_id),
    subjectLabel: nullableText(row.subject_label), channel: nullableText(row.channel), summary: String(row.summary),
    expectedState: String(row.expected_state), dueAtMs: nullableNumber(row.due_at_ms),
    triggerSpec: normalizeTriggerSpec(parseJson(row.trigger_spec_json, {})), evidence: parseJson(row.evidence_json, {}),
    status: row.status as ExpectationStatus, surpriseScore: nullableNumber(row.surprise_score),
    resolutionNote: nullableText(row.resolution_note), resolutionEvidence: parseJson(row.resolution_evidence_json, null),
    createdAtMs: Number(row.created_at_ms), updatedAtMs: Number(row.updated_at_ms),
    lastEvidenceAtMs: nullableNumber(row.last_evidence_at_ms), resolvedAtMs: nullableNumber(row.resolved_at_ms),
    revision: Number(row.revision ?? 0),
  };
}

/** Create or migrate Expectations in place; read-only consumers can still decode v1 rows. */
export function ensureExpectationsSchema(db: DatabaseSync): void {
  db.exec("CREATE TABLE IF NOT EXISTS memory_schema (component TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT");
  const ready = () => {
    const version = db.prepare("SELECT version FROM memory_schema WHERE component=?").get(EXPECTATIONS_COMPONENT)?.version;
    if (version !== undefined && version !== EXPECTATIONS_SCHEMA_VERSION) throw new Error("Unsupported expectations schema version");
    return version === EXPECTATIONS_SCHEMA_VERSION && columnExists(db, TABLE, "revision") &&
      columnExists(db, TABLE, "last_evidence_at_ms") &&
      tableExists(db, "expectations_revision") &&
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?").get(RESOLVED_SOURCE_INDEX) !== undefined;
  };
  ensureSchemaUnderWriteLock(db, ready, () => {
    db.exec(EXPECTATIONS_SCHEMA);
    db.exec(`CREATE TABLE IF NOT EXISTS expectations_revision (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      rev INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    INSERT OR IGNORE INTO expectations_revision (id, rev) VALUES (1, 0);
    CREATE TRIGGER IF NOT EXISTS trg_expectations_rev_ins AFTER INSERT ON expectations BEGIN
      UPDATE expectations_revision SET rev = rev + 1 WHERE id = 1;
    END;
    CREATE TRIGGER IF NOT EXISTS trg_expectations_rev_del AFTER DELETE ON expectations BEGIN
      UPDATE expectations_revision SET rev = rev + 1 WHERE id = 1;
    END;
    CREATE TRIGGER IF NOT EXISTS trg_expectations_rev_upd AFTER UPDATE ON expectations BEGIN
      UPDATE expectations_revision SET rev = rev + 1 WHERE id = 1;
    END;`);
    if (!columnExists(db, TABLE, "revision")) db.exec("ALTER TABLE expectations ADD COLUMN revision INTEGER NOT NULL DEFAULT 0");
    if (!columnExists(db, TABLE, "last_evidence_at_ms")) db.exec("ALTER TABLE expectations ADD COLUMN last_evidence_at_ms INTEGER");
    db.prepare("INSERT INTO memory_schema VALUES (?,?) ON CONFLICT(component) DO UPDATE SET version=excluded.version")
      .run(EXPECTATIONS_COMPONENT, EXPECTATIONS_SCHEMA_VERSION);
  });
}

function hasTable(db: DatabaseSync): boolean {
  try { return tableExists(db, TABLE); } catch { return false; }
}

/** Upsert by `(agent_id, dedup_key)`, creating the table on first use. */
export function upsertExpectation(db: DatabaseSync, input: ExpectationInput): ExpectationUpsertResult {
  ensureExpectationsSchema(db);
  const agentId = requireText(input.agentId, "agentId"), dedupKey = requireText(input.dedupKey, "dedupKey");
  const kind = requireEnum(input.kind, EXPECTATION_KINDS, "kind");
  const sourceKind = requireEnum(input.sourceKind, EXPECTATION_SOURCE_KINDS, "sourceKind");
  const chatType = requireEnum(input.chatType, EXPECTATION_CHAT_TYPES, "chatType");
  const audienceKey = requireText(input.audienceKey, "audienceKey");
  if (chatType === "direct" ? !audienceKey.startsWith("direct:") : audienceKey.startsWith("direct:")) {
    throw new TypeError("Expectation direct chatType and direct: audienceKey must go together");
  }
  // The shared workspace audience is only ever a workspace row: a channel/group conversation is never broadcast.
  if ((chatType === "workspace") !== (audienceKey === WORKSPACE_AUDIENCE)) {
    throw new TypeError("Expectation workspace chatType and the workspace audienceKey must go together");
  }
  const sourceRef = requireText(input.sourceRef, "sourceRef");
  const summary = oneLine(requireText(input.summary, "summary")), expectedState = oneLine(requireText(input.expectedState, "expectedState"));
  if (!summary || !expectedState) throw new TypeError("Expectation summary and expectedState must not be blank after redaction");
  const dueAtMs = optionalTime(input.dueAtMs, "dueAtMs");
  const now = optionalTime(input.nowMs, "nowMs") ?? Date.now();
  const occurrence = optionalTime(input.occurrenceAtMs, "occurrenceAtMs");
  const triggerJson = jsonText(normalizeTriggerSpec(input.triggerSpec ?? {}), "triggerSpec");
  const evidenceJson = jsonText(input.evidence ?? {}, "evidence");
  const personId = optionalText(input.subjectPersonId), label = optionalText(input.subjectLabel), channel = optionalText(input.channel);
  return inTransaction(db, () => {
    const existing = db.prepare("SELECT * FROM expectations WHERE agent_id=? AND dedup_key=?").get(agentId, dedupKey);
    if (!existing) {
      const id = randomUUID();
      db.prepare(`INSERT INTO expectations (id, agent_id, dedup_key, kind, source_kind, source_ref, audience_key, chat_type,
          subject_person_id, subject_label, channel, summary, expected_state, due_at_ms, trigger_spec_json, evidence_json, status,
          created_at_ms, updated_at_ms, last_evidence_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'open',?,?,?)`)
        .run(id, agentId, dedupKey, kind, sourceKind, sourceRef, audienceKey, chatType, personId, label, channel, summary, expectedState,
          dueAtMs, triggerJson, evidenceJson, occurrence ?? now, now, occurrence ?? now);
      return { action: "inserted", expectation: expectation(db.prepare("SELECT * FROM expectations WHERE id=?").get(id)!) };
    }
    const recurring = occurrence !== null && sourceKind === "session_steward" && existing.source_kind === sourceKind &&
      existing.audience_key === audienceKey && existing.status !== "dismissed" &&
      typeof existing.resolved_at_ms === "number" && occurrence > existing.resolved_at_ms;
    const reopen = existing.status !== "open" && (input.reopen === true || recurring);
    let evidence = evidenceJson;
    if (!reopen && sourceKind === "session_steward" && existing.source_kind === sourceKind && evidence !== existing.evidence_json) {
      const before = parseJson(existing.evidence_json, null), after = parseJson(evidence, null);
      if (isRecord(before) && isRecord(after)) {
        const { extractedAtMs: _beforeAt, ...previous } = before;
        const { extractedAtMs: _afterAt, ...current } = after;
        // The extraction clock is bookkeeping, not new evidence for an already-running sweep.
        if (JSON.stringify(previous) === JSON.stringify(current)) evidence = String(existing.evidence_json);
      }
    }
    const openedAt = !reopen ? null : input.reopen === true
      ? Math.max(now, Number(existing.created_at_ms) + 1, Number(existing.resolved_at_ms ?? 0)) : occurrence;
    const priorEvidenceAt = Number(existing.last_evidence_at_ms ?? existing.created_at_ms);
    const nextEvidenceAt = reopen ? (occurrence ?? openedAt ?? now)
      : occurrence !== null && occurrence > priorEvidenceAt ? occurrence
      : evidence !== existing.evidence_json && now > priorEvidenceAt ? now : null;
    const params: SQLInputValue[] = [sourceRef, personId, label, channel, summary, expectedState, dueAtMs, triggerJson, evidence];
    const changed = Number(db.prepare(`UPDATE expectations SET source_ref=?, subject_person_id=?, subject_label=?, channel=?, summary=?,
        expected_state=?, due_at_ms=?, trigger_spec_json=?, evidence_json=?, updated_at_ms=?, revision=revision+1,
        created_at_ms=COALESCE(?, created_at_ms),
        last_evidence_at_ms=COALESCE(?, last_evidence_at_ms),
        status=CASE WHEN ? THEN 'open' ELSE status END,
        surprise_score=CASE WHEN ? THEN NULL ELSE surprise_score END,
        resolution_note=CASE WHEN ? THEN NULL ELSE resolution_note END,
        resolution_evidence_json=CASE WHEN ? THEN NULL ELSE resolution_evidence_json END,
        resolved_at_ms=CASE WHEN ? THEN NULL ELSE resolved_at_ms END
      WHERE id=? AND (? OR (? IS NOT NULL AND last_evidence_at_ms IS NOT ?) OR source_ref IS NOT ? OR subject_person_id IS NOT ?
        OR subject_label IS NOT ? OR channel IS NOT ? OR summary IS NOT ? OR expected_state IS NOT ? OR due_at_ms IS NOT ?
        OR trigger_spec_json IS NOT ? OR evidence_json IS NOT ?)`)
      .run(...params, now, openedAt, nextEvidenceAt,
        ...Array<number>(5).fill(Number(reopen)), String(existing.id), Number(reopen), nextEvidenceAt, nextEvidenceAt, ...params).changes) > 0;
    const row = expectation(db.prepare("SELECT * FROM expectations WHERE id=?").get(String(existing.id))!);
    return { action: reopen ? "reopened" : changed ? "updated" : "unchanged", expectation: row };
  });
}

/** Refresh `last_evidence_at_ms` when fresh transcript evidence confirms an open item is still active (never regresses). */
export function touchExpectationEvidence(db: DatabaseSync, input: {
  id: string; agentId: string; evidenceAtMs?: number; nowMs?: number; expectedRevision?: number;
}): boolean {
  if (!hasTable(db)) return false;
  ensureExpectationsSchema(db);
  const now = optionalTime(input.nowMs, "nowMs") ?? Date.now();
  const evidenceAt = optionalTime(input.evidenceAtMs, "evidenceAtMs") ?? now;
  return Number(db.prepare(`UPDATE expectations SET last_evidence_at_ms=MAX(COALESCE(last_evidence_at_ms, created_at_ms), ?),
      updated_at_ms=?, revision=revision+1 WHERE id=? AND agent_id=? AND status='open'
      AND (? IS NULL OR revision=?) AND (last_evidence_at_ms IS NULL OR last_evidence_at_ms < ?)`)
    .run(evidenceAt, now, input.id, input.agentId, input.expectedRevision ?? null, input.expectedRevision ?? null, evidenceAt).changes) > 0;
}

/** Resolve an `open` expectation once. Returns false when it is missing, belongs to another agent, or is already resolved. */
export function resolveExpectation(db: DatabaseSync, input: ResolveExpectationInput): boolean {
  if (!hasTable(db)) return false;
  ensureExpectationsSchema(db);
  const status = requireEnum(input.status, RESOLVED_EXPECTATION_STATUSES, "status");
  const surprise = requireSurprise(input.surpriseScore);
  const resolvedAt = optionalTime(input.resolvedAtMs, "resolvedAtMs") ?? Date.now();
  const note = optionalText(input.resolutionNote);
  const evidence = input.resolutionEvidence === undefined || input.resolutionEvidence === null ? null : jsonText(input.resolutionEvidence, "resolutionEvidence");
  return Number(db.prepare(`UPDATE expectations SET status=?, surprise_score=?, resolution_note=?, resolution_evidence_json=?,
      resolved_at_ms=?, updated_at_ms=?, revision=revision+1 WHERE id=? AND agent_id=? AND status='open'
      AND (? IS NULL OR revision=?)`)
    .run(status, surprise, note, evidence, resolvedAt, resolvedAt, input.id, input.agentId,
      input.expectedRevision ?? null, input.expectedRevision ?? null).changes) > 0;
}

const asList = <T>(value: T | readonly T[] | undefined): readonly T[] | undefined =>
  value === undefined ? undefined : Array.isArray(value) ? value as readonly T[] : [value as T];

/** Due-first (undated last), then oldest first. Missing table → `[]`. Safe on read-only connections. */
export function listExpectations(db: DatabaseSync, filter: ExpectationFilter): Expectation[] {
  const limit = requireLimit(filter.limit);
  if (!hasTable(db)) return [];
  const where = ["agent_id=?"], params: SQLInputValue[] = [filter.agentId];
  const inList = (column: string, values: readonly string[] | undefined) => {
    if (values === undefined) return;
    if (!values.length) { where.push("0"); return; }
    where.push(`${column} IN (${values.map(() => "?").join(",")})`);
    params.push(...values);
  };
  inList("status", asList(filter.status));
  inList("kind", asList(filter.kind));
  inList("source_kind", asList(filter.sourceKind));
  inList("audience_key", filter.audienceKeys);
  if (filter.channel !== undefined) { where.push("channel=?"); params.push(filter.channel); }
  if (filter.personId !== undefined) { where.push("subject_person_id=?"); params.push(filter.personId); }
  if (filter.dueBeforeMs !== undefined) { where.push("due_at_ms IS NOT NULL AND due_at_ms<=?"); params.push(filter.dueBeforeMs); }
  return db.prepare(`SELECT * FROM expectations WHERE ${where.join(" AND ")}
    ORDER BY due_at_ms IS NULL, due_at_ms, created_at_ms, id LIMIT ?`).all(...params, limit || -1).map(expectation);
}

export function getExpectation(db: DatabaseSync, id: string, agentId: string): Expectation | undefined {
  if (!hasTable(db)) return undefined;
  const row = db.prepare("SELECT * FROM expectations WHERE id=? AND agent_id=?").get(id, agentId);
  return row ? expectation(row) : undefined;
}

function emptySummary(): ExpectationsSummary {
  return {
    total: 0, overdue: 0, averageSurprise: null, resolvedWithSurprise: 0,
    byStatus: Object.fromEntries(EXPECTATION_STATUSES.map(status => [status, 0])) as Record<ExpectationStatus, number>,
    byKind: Object.fromEntries(EXPECTATION_KINDS.map(kind => [kind, 0])) as Record<ExpectationKind, number>,
  };
}

/** Counts by status and kind, overdue open items, and mean surprise on resolved items. Missing table → zeros. */
export function summarizeExpectations(source: DatabaseSync | ExpectationsStore, agentId: string, nowMs = Date.now()): ExpectationsSummary {
  const db = source instanceof ExpectationsStore ? source.db : source;
  const summary = emptySummary();
  if (!hasTable(db)) return summary;
  for (const row of db.prepare("SELECT status, kind, COUNT(*) AS n FROM expectations WHERE agent_id=? GROUP BY status, kind").all(agentId)) {
    const n = Number(row.n);
    summary.total += n;
    const status = row.status as ExpectationStatus, kind = row.kind as ExpectationKind;
    if (status in summary.byStatus) summary.byStatus[status] += n;
    if (kind in summary.byKind) summary.byKind[kind] += n;
  }
  const stats = db.prepare(`SELECT
      (SELECT COUNT(*) FROM expectations WHERE agent_id=? AND status='open' AND due_at_ms IS NOT NULL AND due_at_ms<?) AS overdue,
      (SELECT AVG(surprise_score) FROM expectations WHERE agent_id=? AND status!='open' AND surprise_score IS NOT NULL) AS average,
      (SELECT COUNT(*) FROM expectations WHERE agent_id=? AND status!='open' AND surprise_score IS NOT NULL) AS scored`)
    .get(agentId, nowMs, agentId, agentId);
  summary.overdue = Number(stats?.overdue ?? 0);
  summary.resolvedWithSurprise = Number(stats?.scored ?? 0);
  summary.averageSurprise = stats?.average === null || stats?.average === undefined ? null : Number(stats.average);
  return summary;
}

/**
 * Open `path` read-only (never creating it), run `fn`, and close. A missing file yields `fallback`; a DB without
 * the table flows through the helpers' empty results.
 */
export function withReadOnlyExpectations<T>(path: string, fallback: T, fn: (db: DatabaseSync) => T): T {
  return withReadOnlyMemoryDb(path, fallback, fn, { queryOnly: true });
}

export class ExpectationsStore {
  readonly db: DatabaseSync;
  readonly #owned: boolean;

  /** Pass a path to own a connection, or an open `DatabaseSync` to share one (required for fenced atomic commits). */
  constructor(database: string | DatabaseSync, options: { busyTimeoutMs?: number } = {}) {
    this.#owned = typeof database === "string";
    this.db = typeof database === "string"
      ? openMemoryDatabase(database, options.busyTimeoutMs === undefined ? {} : { busyTimeoutMs: options.busyTimeoutMs })
      : database;
    try { ensureExpectationsSchema(this.db); }
    catch (error) { if (this.#owned) this.db.close(); throw error; }
  }

  close(): void { if (this.#owned) this.db.close(); }

  upsertExpectation(input: ExpectationInput): ExpectationUpsertResult { return upsertExpectation(this.db, input); }
  resolveExpectation(input: ResolveExpectationInput): boolean { return resolveExpectation(this.db, input); }
  listExpectations(filter: ExpectationFilter): Expectation[] { return listExpectations(this.db, filter); }
  getExpectation(id: string, agentId: string): Expectation | undefined { return getExpectation(this.db, id, agentId); }
  summarize(agentId: string, nowMs?: number): ExpectationsSummary { return summarizeExpectations(this.db, agentId, nowMs); }
  syncDeterministic(agentId: string, nowMs?: number, options?: DeterministicSyncOptions): DeterministicSyncResult {
    return syncDeterministicExpectations(this.db, agentId, nowMs, options);
  }

  // Read-only helpers for consumers that must not create tables (missing table / read-only DB tolerant).
  static list(db: DatabaseSync, filter: ExpectationFilter): Expectation[] { return listExpectations(db, filter); }
  static get(db: DatabaseSync, id: string, agentId: string): Expectation | undefined { return getExpectation(db, id, agentId); }
  static summarize(db: DatabaseSync, agentId: string, nowMs?: number): ExpectationsSummary { return summarizeExpectations(db, agentId, nowMs); }
  static readOnly<T>(path: string, fallback: T, fn: (db: DatabaseSync) => T): T { return withReadOnlyExpectations(path, fallback, fn); }
}

// ---------------------------------------------------------------------------------------------------------------
// Deterministic, zero-model-cost ingestion from people todos and source-agnostic TTL expiry.
// ---------------------------------------------------------------------------------------------------------------

export type DeterministicSyncOptions = {
  /** Auto-expire open non-manual blockers without fresh evidence within this many minutes (default `4320` = 72h; `0` = never). */
  blockerAutoExpireMinutes?: number;
  /** Auto-expire open undated non-blocker expectations without fresh evidence within this many minutes (default `20160` = 14d; `0` = never). */
  undatedExpireMinutes?: number;
  /** Auto-expire open overdue expectations once dueAt and last evidence are both older than this many minutes (default `10080` = 7d; `0` = never). */
  overdueGraceMinutes?: number;
};

export const DEFAULT_BLOCKER_AUTO_EXPIRE_MINUTES = 4320;
export const DEFAULT_UNDATED_EXPIRE_MINUTES = 20160;
export const DEFAULT_OVERDUE_GRACE_MINUTES = 10080;

export type DeterministicSyncResult = {
  expired: { blockers: number; overdue: number; undated: number; legacyCaptainsLog: number };
  peopleTodos: { upserted: number; resolved: number; reopened: number; suppressed: number; skipped: boolean };
  /** Open pre-0.20 rows retired because their audience cannot be proven (pooled group/channel, provider-less DM). */
  retired: number;
};

/** `resolutionEvidence.source` of an OODA Signal Bus d1.2 resolution. */
export const SIGNAL_DECISION_SOURCE = "signal_decision";
const PEOPLE_TODO_PREFIX = "people_todo:";
const PEOPLE_TODO_RESOLVED = "people_todo_resolved";
const PEOPLE_TODO_SUPPRESSED = "people_todo_suppressed";

/**
 * Administrative People-store todos (directory hygiene, merge/soft-delete review): never user-facing expectations.
 * Production kinds: `soft_delete_review`, `needs_enrichment`, `incomplete_slack_identity`.
 */
const ADMIN_TODO_KIND = /soft[_ -]?delete|review|enrich|incomplete[_ -]?\w*identity|merge|duplicate/iu;
export function isAdministrativePeopleTodo(kind: string): boolean {
  return ADMIN_TODO_KIND.test(kind);
}

function columnExists(db: DatabaseSync, table: string, column: string): boolean {
  return db.prepare(`SELECT 1 FROM pragma_table_info(?) WHERE name=?`).get(table, column) !== undefined;
}

function evidenceSource(text: unknown): unknown {
  const evidence = parseJson(text, null);
  return isRecord(evidence) ? evidence.source : undefined;
}

function personInjectable(db: DatabaseSync, hasPeople: boolean, personId: string): boolean {
  if (!hasPeople) return false; // Fail closed: an unverifiable person is never surfaced.
  const row = db.prepare("SELECT status, injection_enabled FROM people WHERE id=?").get(personId);
  return row?.status === "active" && Number(row.injection_enabled) === 1;
}

function todoFields(kind: string, contextJson: unknown) {
  const context = parseJson(contextJson, {});
  const ctx = isRecord(context) ? context : {};
  const text = (...keys: string[]) => { for (const key of keys) { const value = optionalText(ctx[key]); if (value) return value; } return null; };
  const personId = text("personId", "person_id");
  const label = text("personName", "displayName", "name", "label", "subjectLabel");
  const readableKind = oneLine(kind.replace(/[_-]+/gu, " ")) || "people todo";
  const summary = text("summary", "title", "description") ??
    `People todo: ${readableKind}${label ? ` (${label})` : personId ? ` (person ${personId})` : ""}`;
  const expectedState = text("expectedState", "expected_state") ?? `The "${readableKind}" people todo is resolved`;
  const senderIds = [...new Set(["senderId", "externalId"].flatMap(key => { const value = text(key); return value ? [value] : []; }))];
  return { personId, label, summary, expectedState, senderIds };
}

/**
 * Source-agnostic deterministic TTL expiry for open non-manual, non-`people_todo` expectations, plus cleanup of legacy
 * open `captains_log_entries` blockers. Auto-expiry leaves `surprise_score = NULL` (never fabricates a broken score).
 */
export function expireStaleExpectations(db: DatabaseSync, agentId: string, nowMs: number,
  ttl: ReturnType<typeof expectationTtl>, result: DeterministicSyncResult, pendingThrough?: ReadonlyMap<string, number>): void {
  const eligible = pendingThrough?.size
    ? "AND NOT EXISTS (SELECT 1 FROM json_each(?) WHERE key=audience_key AND value>=created_at_ms)" : "";
  const pending = pendingThrough?.size ? [JSON.stringify(Object.fromEntries(pendingThrough))] : [];
  const ref = "COALESCE(last_evidence_at_ms, updated_at_ms, created_at_ms)";
  if (ttl.blockerMinutes > 0) {
    const cutoff = nowMs - ttl.blockerMinutes * 60_000;
    result.expired.blockers = Number(db.prepare(`UPDATE expectations SET status='expired', surprise_score=NULL,
        resolution_note=?, resolution_evidence_json=?, resolved_at_ms=?, updated_at_ms=?, revision=revision+1
      WHERE agent_id=? AND status='open' AND kind='blocker' AND source_kind NOT IN ('manual', 'people_todo')
        AND (due_at_ms IS NULL OR due_at_ms <= ?) AND ${ref} <= ? ${eligible}`)
      .run(`Auto-expired: blocker without fresh evidence for ${ttl.blockerMinutes} minutes`,
        JSON.stringify({ source: "ttl_auto_expired", rule: "blocker", ttlMinutes: ttl.blockerMinutes }),
        nowMs, nowMs, agentId, nowMs, cutoff, ...pending).changes);
  }
  if (ttl.overdueMinutes > 0) {
    const cutoff = nowMs - ttl.overdueMinutes * 60_000;
    result.expired.overdue = Number(db.prepare(`UPDATE expectations SET status='expired', surprise_score=NULL,
        resolution_note=?, resolution_evidence_json=?, resolved_at_ms=?, updated_at_ms=?, revision=revision+1
      WHERE agent_id=? AND status='open' AND source_kind NOT IN ('manual', 'people_todo')
        AND due_at_ms IS NOT NULL AND due_at_ms <= ? AND ${ref} <= ? ${eligible}`)
      .run(`Auto-expired: overdue with no fresh evidence for ${ttl.overdueMinutes} minutes`,
        JSON.stringify({ source: "ttl_auto_expired", rule: "overdue", ttlMinutes: ttl.overdueMinutes }),
        nowMs, nowMs, agentId, cutoff, cutoff, ...pending).changes);
  }
  if (ttl.undatedMinutes > 0) {
    const cutoff = nowMs - ttl.undatedMinutes * 60_000;
    result.expired.undated = Number(db.prepare(`UPDATE expectations SET status='expired', surprise_score=NULL,
        resolution_note=?, resolution_evidence_json=?, resolved_at_ms=?, updated_at_ms=?, revision=revision+1
      WHERE agent_id=? AND status='open' AND kind!='blocker' AND source_kind NOT IN ('manual', 'people_todo')
        AND due_at_ms IS NULL AND ${ref} <= ? ${eligible}`)
      .run(`Auto-expired: undated expectation without fresh evidence for ${ttl.undatedMinutes} minutes`,
        JSON.stringify({ source: "ttl_auto_expired", rule: "undated", ttlMinutes: ttl.undatedMinutes }),
        nowMs, nowMs, agentId, cutoff, ...pending).changes);
  }
  if (ttl.blockerMinutes > 0 && tableExists(db, "captains_log_entries")) {
    const cutoff = nowMs - ttl.blockerMinutes * 60_000;
    result.expired.legacyCaptainsLog = Number(db.prepare(`UPDATE captains_log_entries SET resolved_at_ms=?, resolution_note=?
      WHERE agent_id=? AND blocked=1 AND resolved_at_ms IS NULL AND captured_at_ms <= ?`)
      .run(nowMs, `Auto-expired: Captain's Log blocker older than ${ttl.blockerMinutes} minutes`, agentId, cutoff).changes);
  }
}

function syncPeopleTodos(db: DatabaseSync, agentId: string, nowMs: number, result: DeterministicSyncResult): void {
  result.peopleTodos.skipped = false;
  const hasPeople = tableExists(db, "people");
  const injectableCache = new Map<string, boolean>();
  const isInjectable = (personId: string): boolean => {
    const cached = injectableCache.get(personId);
    if (cached !== undefined) return cached;
    const value = personInjectable(db, hasPeople, personId);
    injectableCache.set(personId, value);
    return value;
  };
  for (const row of db.prepare(`SELECT t.id, t.kind, t.context_json, t.first_seen_at, t.last_seen_at, t.occurrence_count,
        e.id AS expectation_id, e.status AS expectation_status, e.resolution_evidence_json AS resolution_evidence
      FROM people_todos t LEFT JOIN expectations e ON e.agent_id=? AND e.dedup_key = '${PEOPLE_TODO_PREFIX}' || t.id
      WHERE t.status='open' ORDER BY t.first_seen_at, t.id`).all(agentId)) {
    const kind = String(row.kind);
    const fields = todoFields(kind, row.context_json);
    // Admin hygiene todos and todos about a soft-deleted / injection-disabled person never become expectations.
    const reason = isAdministrativePeopleTodo(kind) ? "administrative"
      : fields.personId && !isInjectable(fields.personId) ? "person_not_injectable" : undefined;
    if (reason) {
      if (row.expectation_status === "open" && resolveExpectation(db, {
        id: String(row.expectation_id), agentId, status: "dismissed", resolutionNote: `People todo suppressed (${reason})`,
        resolutionEvidence: { source: PEOPLE_TODO_SUPPRESSED, todoId: String(row.id), reason }, resolvedAtMs: nowMs,
      })) result.peopleTodos.suppressed++;
      continue;
    }
    // A todo that reopened at its source (or became injectable again) after our deterministic resolution is live
    // again; a Steward or operator resolution is preserved.
    const source = evidenceSource(row.resolution_evidence);
    const priorAuto = row.expectation_status !== null && row.expectation_status !== "open" &&
      (source === PEOPLE_TODO_RESOLVED || source === PEOPLE_TODO_SUPPRESSED);
    const upsert = upsertExpectation(db, {
      agentId, dedupKey: PEOPLE_TODO_PREFIX + String(row.id), kind: "todo", sourceKind: "people_todo", sourceRef: String(row.id),
      audienceKey: WORKSPACE_AUDIENCE, chatType: "workspace", subjectPersonId: fields.personId, subjectLabel: fields.label,
      summary: fields.summary, expectedState: fields.expectedState,
      triggerSpec: { ...(fields.personId ? { personIds: [fields.personId] } : {}), ...(fields.senderIds.length ? { senderIds: fields.senderIds } : {}) },
      evidence: { source: "people_todo", todoId: String(row.id), todoKind: kind, firstSeenAt: String(row.first_seen_at) },
      reopen: priorAuto, nowMs,
    });
    if (upsert.action === "reopened") result.peopleTodos.reopened++;
    else if (upsert.action !== "unchanged") result.peopleTodos.upserted++;
  }
  for (const row of db.prepare(`SELECT e.id AS id, t.id AS todo_id, t.resolved_at AS resolved_at, t.resolution_note AS note
      FROM expectations e CROSS JOIN people_todos t ON t.id = substr(e.dedup_key, ${PEOPLE_TODO_PREFIX.length + 1})
      WHERE e.agent_id=? AND e.status='open' AND e.source_kind='people_todo' AND e.dedup_key GLOB '${PEOPLE_TODO_PREFIX}*' AND t.status='resolved'`).all(agentId)) {
    const parsed = typeof row.resolved_at === "string" ? Date.parse(row.resolved_at) : Number.NaN;
    if (resolveExpectation(db, {
      id: String(row.id), agentId, status: "kept", surpriseScore: 0,
      resolutionNote: nullableText(row.note) ?? "People todo resolved",
      resolutionEvidence: { source: PEOPLE_TODO_RESOLVED, todoId: String(row.todo_id) },
      resolvedAtMs: Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : nowMs,
    })) result.peopleTodos.resolved++;
  }
}

/**
 * Mirror open, user-facing people todos into `expectations`, retire pre-0.20 rows whose audience cannot be proven, and
 * auto-expire stale expectations across all non-manual sources (plus legacy open Captain's Log blockers). Runs in one
 * transaction (or the caller's, e.g. a `WorkStore` fence).
 */
function emptyDeterministicResult(): DeterministicSyncResult {
  return {
    expired: { blockers: 0, overdue: 0, undated: 0, legacyCaptainsLog: 0 },
    peopleTodos: { upserted: 0, resolved: 0, reopened: 0, suppressed: 0, skipped: true },
    retired: 0,
  };
}

export function expectationTtl(options: DeterministicSyncOptions) {
  const blockerMinutes = options.blockerAutoExpireMinutes ?? DEFAULT_BLOCKER_AUTO_EXPIRE_MINUTES;
  const undatedMinutes = options.undatedExpireMinutes ?? DEFAULT_UNDATED_EXPIRE_MINUTES;
  const overdueMinutes = options.overdueGraceMinutes ?? DEFAULT_OVERDUE_GRACE_MINUTES;
  for (const [name, value] of [["blockerAutoExpireMinutes", blockerMinutes], ["undatedExpireMinutes", undatedMinutes],
    ["overdueGraceMinutes", overdueMinutes]] as const) {
    if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${name} must be a non-negative integer`);
  }
  return { blockerMinutes, undatedMinutes, overdueMinutes };
}

export function syncDeterministicExpectations(db: DatabaseSync, agentId: string, nowMs = Date.now(),
  options: DeterministicSyncOptions = {}): DeterministicSyncResult {
  requireText(agentId, "agentId");
  const ttl = expectationTtl(options);
  const result = emptyDeterministicResult();
  ensureExpectationsSchema(db);
  return inTransaction(db, () => {
    // 0.19 pooled channel/group sessions into `workspace` and keyed DMs without a provider: fail closed.
    result.retired = Number(db.prepare(`UPDATE expectations SET status='dismissed', resolution_note=?, resolution_evidence_json=?,
        resolved_at_ms=?, updated_at_ms=?, revision=revision+1
      WHERE agent_id=? AND status='open' AND source_kind IN ('session_steward', 'captains_log') AND (
        (audience_key='workspace' AND (chat_type!='workspace' OR source_kind='captains_log'))
        OR TRIM(audience_key) = ''
        OR (chat_type IN ('channel', 'group', 'direct') AND audience_key NOT GLOB chat_type || ':?*:?*:?*'))`)
      .run("Retired: audience could not be proven for this conversation", JSON.stringify({ source: "audience_retired" }),
        nowMs, nowMs, agentId).changes);
    expireStaleExpectations(db, agentId, nowMs, ttl, result);
    if (tableExists(db, "people_todos")) syncPeopleTodos(db, agentId, nowMs, result);
    return result;
  });
}
