import { createHash } from "node:crypto";
import type { ChatType } from "./config.js";
import { projectLoggieMessage } from "./loggie-projection.js";
import { applyProposal, nextMarkdownFence, parseAttachments, parseInternalMessage } from "./session-noise.js";
import { decodeTranscriptEvent } from "./agent-transcript.js";
import { detachString, nonBlank, record } from "./guards.js";
import { classifySyntheticInput, isSyntheticEvidence, type SyntheticInputFilterConfig } from "./synthetic-input.js";

export type SessionMetadata = {
  sessionId: string;
  provider?: string;
  chatType: ChatType;
  accountId?: string;
  conversationId?: string;
  threadId?: string;
  startedAt: number;
};

export type SessionProjectionInput = SessionMetadata & {
  label?: string;
  agentName: string;
  timezone: string;
  events: readonly { eventJson: string; createdAt: number }[];
  syntheticInput?: SyntheticInputFilterConfig;
  /** Optional counters for this projection pass; never contains source text. */
  diagnostics?: { internalMessagesCleaned: number; attachmentsCleaned: number; attachmentBudgetSkipped: number };
};

type ProjectedMessage = {
  role: "user" | "assistant";
  speaker: string;
  text: string;
  timestamp: number;
  meeting?: ReturnType<typeof projectLoggieMessage>;
};

export type SessionSnippetMessage = {
  type?: "user" | "assistant";
  name?: string;
  timestamp?: string;
  body: string;
  partial?: true;
};

/** Character offsets in the exact indexed projection; end excludes message separators. */
export type SessionMessageSpan = {
  type: "user" | "assistant";
  name: string;
  timestamp: string;
  timestampMs?: number;
  start: number;
  bodyStart: number;
  end: number;
};

export type SessionContextSpans = {
  message: { start: number; end: number; timestamp: string; timestampMs?: number };
  turn: { start: number; end: number };
};

const MESSAGE_HEADING =
  /^## (User|Assistant) — (.+) — (\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \S.*)$/u;

function timestamp(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function textContent(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  if (!Array.isArray(value)) return undefined;
  const text = value.flatMap((item) => {
    const block = record(item);
    if (block?.type === "text" && typeof block.text !== "string") {
      throw new Error("invalid transcript text block");
    }
    return block?.type === "text" && typeof block.text === "string" ? [block.text] : [];
  }).join("\n").trim();
  return text || undefined;
}

export function projectMessage(row: SessionProjectionInput["events"][number], input: SessionProjectionInput): ProjectedMessage | undefined {
  const event = decodeTranscriptEvent(row);
  if (event?.type !== "message") return undefined;
  return projectDecodedMessage(event.message, row, input, event);
}

export function projectDecodedMessage(value: unknown, source: { createdAt: number },
  input: Omit<SessionProjectionInput, "events" | "timezone">, event?: Record<string, unknown>): ProjectedMessage | undefined {
  const message = record(value);
  if (!message) throw new Error("invalid transcript message event");
  const role = message.role;
  if (role !== "user" && role !== "assistant") return undefined;
  if (role === "assistant" && message.channel === "analysis") return undefined;
  if (typeof message.content !== "string" && !Array.isArray(message.content)) {
    throw new Error("invalid transcript message content");
  }
  // Never fall back from an explicit display override (string, array, [], "", or null) to raw content.
  const hasDisplayOverride = role === "assistant" && Object.hasOwn(message, "openclawDisplayContent");
  const visibleContent = hasDisplayOverride ? message.openclawDisplayContent : message.content;
  let text = textContent(visibleContent);
  if (!text) return undefined;
  const metadata = record(message.__openclaw);
  const speaker = role === "assistant"
    ? input.agentName
    : nonBlank(metadata?.senderName) ??
      nonBlank(metadata?.senderUsername) ??
      nonBlank(metadata?.senderId) ??
      nonBlank(message.senderName) ??
      nonBlank(message.senderLabel) ??
      nonBlank(message.senderId) ??
      "User";
  if (role === "user" && speaker !== "User") {
    text = text.replace(/^From:[^\n]*\n/u, "").trim();
  }
  const loggie = input.provider?.toLowerCase() === "loggie";
  const provenance = record(message.provenance);
  const trusted = role === "user" && !loggie && provenance?.kind === "inter_session" &&
    (provenance.sourceTool === "subagent_announce" || provenance.sourceTool === "agent_harness_task");
  // An authenticated child result that passes the exact completion grammar is useful, searchable work; it bypasses the
  // inter-session carrier skip and is projected through the safe parser below. Placeholder wakes never parse.
  const report = trusted ? parseInternalMessage(text, true) : undefined;
  if (!report?.edits.length) {
    const classified = classifySyntheticInput({ text, role,
      inputProvenance: message.inputProvenance ?? message.provenance ?? event?.inputProvenance,
      display: message.display ?? event?.display,
    }, input.syntheticInput);
    if (isSyntheticEvidence(classified)) return undefined;
    if (classified.family === "internal_context" && input.diagnostics) input.diagnostics.internalMessagesCleaned++;
    text = classified.text;
  }
  if (!text || (role === "user" && text.startsWith("<relevant-memories>"))) return undefined;
  if (role === "user" && !loggie) {
    const internal = report?.edits.length ? report : parseInternalMessage(text, trusted);
    const proposal = internal.edits.length ? internal : parseAttachments(text);
    if (input.diagnostics) {
      if (internal.edits.length) input.diagnostics.internalMessagesCleaned++;
      input.diagnostics.attachmentsCleaned += proposal.edits.filter(edit => edit.reason === "attachment-envelope-prefix").length;
      if (proposal.budgetSkipped) input.diagnostics.attachmentBudgetSkipped++;
    }
    text = applyProposal(text, proposal);
  }
  const meeting = role === "user" && input.provider?.toLowerCase() === "loggie"
    ? projectLoggieMessage(text, input.accountId) : undefined;
  return {
    role,
    speaker: speaker.replace(/[\r\n]+/gu, " "),
    text: meeting?.text ?? text,
    meeting,
    timestamp: timestamp(event?.timestamp) ?? source.createdAt ?? timestamp(message.timestamp) ?? input.startedAt,
  };
}

function timestampFormatter(timezone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
  });
}

function formatTimestamp(value: number, formatter: Intl.DateTimeFormat): string {
  const parts = formatter.formatToParts(value);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((entry) => entry.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")} ` +
    `${part("hour")}:${part("minute")}:${part("second")} ${part("timeZoneName")}`.trim();
}

export function projectSession(input: SessionProjectionInput): string | undefined {
  return projectSessionDocument(input)?.content;
}

type SessionDocumentProjection = { content: string; messages: SessionMessageSpan[] };

type RetainedMessage = Omit<ProjectedMessage, "meeting"> & { meeting?: Omit<NonNullable<ProjectedMessage["meeting"]>, "text"> };

/**
 * Incremental projector: `add` decodes and projects one raw transcript row at a time and keeps only the compact
 * projected message, so a caller streaming rows (`AgentTranscriptReader.forEachActiveEvent`) never holds the raw
 * transcript. Retained text is detached (no V8 SlicedString pinning the decoded row) and Loggie retry copies are
 * deduplicated before retention: a hidden duplicate is never stored and a superseded copy is released immediately.
 */
export function createSessionProjector(input: Omit<SessionProjectionInput, "events">): {
  add(event: SessionProjectionInput["events"][number]): void;
  addMessageEvent(event: Record<string, unknown>, createdAt: number): void;
  finish(): SessionDocumentProjection | undefined;
} {
  const messages: (RetainedMessage | undefined)[] = [];
  /**
   * The one retained copy of each distinct meeting revision (meeting key + source sequence + content hash), whatever its
   * age. The sequence keeps a genuine revert (`1:A → 2:B → 3:A`) apart from a retry of `1:A`.
   */
  const copies = new Map<string, number>();
  /** The newest complete, sequenced revision per meeting, for supersession labels only. */
  const newest = new Map<string, RetainedMessage>();
  const projectionInput = { ...input, events: [] } satisfies SessionProjectionInput;
  return {
    add(event) {
      const decoded = decodeTranscriptEvent(event);
      if (decoded?.type === "message") this.addMessageEvent(decoded, event.createdAt);
    },
    addMessageEvent(event, createdAt) {
      const projected = projectDecodedMessage(event.message, { createdAt }, projectionInput, event);
      if (!projected) return;
      const meeting = projected.meeting && { key: projected.meeting.key, hash: projected.meeting.hash,
        sequence: projected.meeting.sequence, complete: projected.meeting.complete };
      // Detach before any comparison so a lone surrogate (normalized by detaching) never defeats dedup.
      const message: RetainedMessage = { role: projected.role, speaker: detachString(projected.speaker),
        text: detachString(projected.text), timestamp: projected.timestamp, ...(meeting ? { meeting } : {}) };
      // Retry copies disappear only in the derived index. Source history is untouched.
      if (!meeting?.key) { messages.push(message); return; }
      const revision = JSON.stringify([meeting.key, meeting.sequence ?? null, meeting.hash ?? null]);
      const index = copies.get(revision);
      if (index !== undefined) {
        const copy = messages[index]!;
        // A retry of ANY retained revision is dropped before insertion; only a complete delivery (or a different
        // truncation) replaces an incomplete copy, so each revision is retained at most once.
        if (copy.meeting!.complete || (!meeting.complete && copy.text === message.text)) return;
        messages[index] = undefined;
      }
      copies.set(revision, messages.push(message) - 1);
      if (!meeting.complete || meeting.sequence === undefined) return;
      // Keep historical revisions alongside their assistant follow-ups, but label
      // supersession explicitly rather than silently presenting both as current.
      const current = newest.get(meeting.key);
      const sequence = current?.meeting?.sequence;
      if (sequence === undefined || meeting.sequence > sequence) {
        if (current && sequence !== undefined) {
          current.text = `Transcript revision ${sequence} (superseded by revision ${meeting.sequence}).\n\n${current.text}`;
        }
        newest.set(meeting.key, message);
      } else if (meeting.sequence < sequence) {
        message.text = `Transcript revision ${meeting.sequence} (superseded by revision ${sequence}).\n\n${message.text}`;
      }
    },
    finish() {
      let content = "# Transcript\n\n";
      const spans: SessionMessageSpan[] = [];
      const formatter = timestampFormatter(input.timezone);
      for (const message of messages) {
        if (!message) continue;
        if (spans.length) content += "\n\n";
        const start = content.length;
        const timestamp = formatTimestamp(message.timestamp, formatter);
        content += `## ${message.role === "user" ? "User" : "Assistant"} — ${message.speaker} — ${timestamp}\n\n`;
        const bodyStart = content.length;
        content += message.text;
        spans.push({ type: message.role, name: message.speaker, timestamp, timestampMs: message.timestamp, start, bodyStart, end: content.length });
      }
      return spans.length ? { content: `${content}\n`, messages: spans } : undefined;
    },
  };
}

export function projectSessionDocument(input: SessionProjectionInput): SessionDocumentProjection | undefined {
  const projector = createSessionProjector(input);
  for (const event of input.events) projector.add(event);
  return projector.finish();
}

/** Legacy fallback only. New projections retain exact boundaries before rendering Markdown. */
export function parseSessionMessageSpans(content: string): SessionMessageSpan[] {
  const messages: SessionMessageSpan[] = [];
  let fence: string | undefined;
  for (const line of content.matchAll(/[^\n]*(?:\n|$)/gu)) {
    const text = line[0].replace(/\n$/u, "");
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(text);
    if (fence || delimiter) {
      fence = nextMarkdownFence(fence, delimiter);
      continue;
    }
    const match = MESSAGE_HEADING.exec(text);
    // Only the projector's complete heading + blank-line form is recognized.
    if (!match || !content.startsWith("\n\n", line.index + text.length)) continue;
    const previous = messages.at(-1);
    if (previous) previous.end = content.startsWith("\n\n", line.index - 2) ? line.index - 2 : line.index;
    messages.push({ type: match[1] === "User" ? "user" : "assistant", name: match[2]!, timestamp: match[3]!,
      start: line.index, bodyStart: line.index + text.length + 2,
      end: content.endsWith("\n") ? content.length - 1 : content.length });
  }
  return messages;
}

export function sessionContextSpans(
  content: string,
  position: number,
  markers = parseSessionMessageSpans(content),
): SessionContextSpans | undefined {
  const containing = markers.findLastIndex((marker) => marker.start <= position);
  if (containing < 0) return undefined;

  const message = {
    start: markers[containing]!.start,
    end: markers[containing + 1]?.start ?? content.length,
    timestamp: markers[containing]!.timestamp,
    ...(markers[containing]!.timestampMs !== undefined ? { timestampMs: markers[containing]!.timestampMs } : {}),
  };
  let turnStart = containing;
  while (turnStart > 0 && markers[turnStart]!.type !== "user") turnStart -= 1;
  if (markers[turnStart]!.type !== "user") turnStart = containing;
  const nextUser = markers.findIndex(
    (marker, index) => index > turnStart && marker.type === "user",
  );
  return {
    message,
    turn: {
      start: markers[turnStart]!.start,
      end: nextUser < 0 ? content.length : markers[nextUser]!.start,
    },
  };
}

export function sessionSnippetMessages(
  content: string,
  selected: { text: string; position: number; sourceText?: string },
  spans: readonly SessionMessageSpan[],
  identity?: { agentId: string; agentName: string },
): SessionSnippetMessage[] {
  const sourceText = selected.sourceText ?? selected.text;
  const end = selected.position + sourceText.length;
  // Added meeting speaker/revision context is evidence too; retain it in the first body.
  const prefix = selected.text.endsWith(sourceText) ? selected.text.slice(0, selected.text.length - sourceText.length) : "";
  const messages: SessionSnippetMessage[] = [];
  let cursor = selected.position;
  const keepUnattributed = (from: number, to: number) => {
    const body = content.slice(from, to);
    if (body.trim() && !(from === 0 && body === "# Transcript\n\n")) messages.push({ body, partial: true });
  };
  for (const span of spans) {
    if (span.start >= end || span.end <= selected.position) continue;
    if (span.start > cursor) keepUnattributed(cursor, span.start);
    const from = Math.max(span.bodyStart, selected.position);
    const to = Math.min(span.end, end);
    messages.push({ type: span.type,
      name: span.type === "assistant" && span.name === identity?.agentId ? identity.agentName : span.name,
      timestamp: span.timestamp, body: content.slice(from, Math.max(from, to)),
      ...(from > span.bodyStart || to < span.end ? { partial: true as const } : {}),
    });
    cursor = Math.min(span.end, end);
  }
  if (cursor < end) keepUnattributed(cursor, end);
  if (!messages.length) return [{ body: selected.text, partial: true }];
  messages[0]!.body = prefix + messages[0]!.body;
  return messages;
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

/**
 * Reserved namespace for every hashed path component (private, truncated or lossily normalized ids). Literal
 * components only ever use `[a-zA-Z0-9._-]`, so `~` can never appear in one: a literal `h~...` id is itself lossy and
 * lands in the hash namespace (the spec's `h~~` escape, made unnecessary by construction). Hashing covers the FULL
 * original value, so a hashed component never equals any literal nor another value's hashed component.
 */
const HASHED_COMPONENT = "h~";

function hashedComponent(prefix: string, value: string): string {
  return `${HASHED_COMPONENT}${prefix.slice(0, 63) || "id"}-${hash(value)}`;
}

function pathComponent(value: string | undefined, fallback: string, privateId = false): string {
  const normalized = value?.trim();
  if (!normalized) return fallback;
  if (privateId || normalized.includes("@") || /^\+?\d{6,}$/u.test(normalized)) {
    return hashedComponent("id", value!);
  }
  const safe = normalized.replace(/[^a-zA-Z0-9._-]+/gu, "-").replace(/^-+|-+$/gu, "");
  // Literal only when lossless (no trimming, replacement, or truncation): otherwise `a b`/`a-b` or ids sharing an
  // 80-char prefix would map onto one document key.
  if (safe === value && safe.length <= 80 && safe !== "." && safe !== "..") return safe;
  return hashedComponent(safe === "." || safe === ".." ? "id" : safe, value!);
}

/** `hashSessionId` forces the reserved-namespace session component (the collision alternative for a literal id). */
export function sessionDocumentPath(metadata: SessionMetadata, hashSessionId = false): string {
  const provider = pathComponent(metadata.provider?.toLowerCase(), "unknown");
  const privateConversation = provider === "imessage";
  const account = pathComponent(metadata.accountId, "default", privateConversation);
  const conversation = pathComponent(metadata.conversationId, `session-${hash(metadata.sessionId)}`, privateConversation);
  const started = new Date(metadata.startedAt).toISOString().replaceAll(":", "-").replace(/\.\d{3}Z$/u, "Z");
  const sessionId = hashSessionId ? hashedComponent("session", metadata.sessionId)
    : pathComponent(metadata.sessionId, hashedComponent("session", metadata.sessionId));
  return `${provider}/${metadata.chatType}/${account}/${conversation}/${started}--${sessionId}.md`;
}

export function resolveTimezone(configured?: string): string {
  if (configured) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: configured }).format();
      return configured;
    } catch {
      // OpenClaw normally validates this; use the host timezone for stale config.
    }
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}
