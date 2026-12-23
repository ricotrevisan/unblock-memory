import { lstatSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as nextTurn } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { DEFAULTS } from "./defaults.js";
import { record } from "./guards.js";
import { openMemoryPreview } from "./memory-database.js";
const pages = DEFAULTS.transcripts;
// Core 0.0.4 exposes no time-filtered full-event cursor. Walk only the captured
// branch's metadata here, using the same parent/sequence rule as Core. Never
// sort payloads or assume occurred_at increases with sequence (late ingress).
const activeMetadata = `WITH RECURSIVE branch(event_id, parent_event_id, seq, occurred_at) AS (
  SELECT event_id, parent_event_id, seq, occurred_at FROM events WHERE session_id=? AND event_id=?
  UNION ALL
  SELECT e.event_id, e.parent_event_id, e.seq, e.occurred_at
  FROM branch b JOIN events e ON e.event_id=b.parent_event_id
  WHERE e.seq < b.seq AND e.seq > ?
)`;
const EVENT_ROW_SQL = `SELECT event_id, session_id, seq, parent_event_id, run_id, kind, role, sender_id,
  sender_name, trust_tier, visibility_json, payload_json, occurred_at, observed_at, idempotency_key FROM events WHERE event_id=?`;
function decodeOodaEventRow(row) {
    return {
        eventId: String(row.event_id), sessionId: String(row.session_id), seq: Number(row.seq),
        parentEventId: row.parent_event_id == null ? null : String(row.parent_event_id),
        runId: row.run_id == null ? null : String(row.run_id), kind: row.kind,
        role: row.role, senderId: row.sender_id == null ? null : String(row.sender_id),
        senderName: row.sender_name == null ? null : String(row.sender_name), trustTier: row.trust_tier,
        visibility: JSON.parse(String(row.visibility_json)), payload: JSON.parse(String(row.payload_json)),
        occurredAt: Number(row.occurred_at), observedAt: Number(row.observed_at),
        idempotencyKey: row.idempotency_key == null ? null : String(row.idempotency_key),
    };
}
export class OodaTranscriptSource {
    reader;
    dbPath;
    #preview;
    constructor(reader, dbPath) {
        this.reader = reader;
        this.dbPath = dbPath;
    }
    static async open({ moduleUrl, dbPath }) {
        const module = await import(moduleUrl);
        return new OodaTranscriptSource(module.openOodaTranscriptReader({ dbPath }), dbPath);
    }
    /**
     * Run one synchronous read-only snapshot against the OODA SQLite DB. Reuses a `readonly_shm=1` (WAL) handle
     * across calls (never caching an `immutable=1` handle), and ALWAYS rolls back its read transaction in `finally`
     * so OODA WAL checkpointing is never pinned. Returns `{ ok: false }` when the preview DB cannot be safely opened,
     * distinguishing "unreadable/missing" from a callback returning `undefined` ("no activity").
     */
    #withPreviewSnapshot(fn, signal) {
        const file = lstatSync(this.dbPath, { throwIfNoEntry: false, bigint: true });
        if (!file?.isFile())
            return { ok: false };
        const wal = lstatSync(`${this.dbPath}-wal`, { throwIfNoEntry: false });
        const shm = lstatSync(`${this.dbPath}-shm`, { throwIfNoEntry: false });
        const journal = lstatSync(`${this.dbPath}-journal`, { throwIfNoEntry: false });
        const identity = `${file.dev}:${file.ino}`;
        const reusableWal = Boolean(wal && shm && !journal);
        let db;
        let owned = false;
        if (reusableWal) {
            if (this.#preview && this.#preview.identity !== identity) {
                try {
                    this.#preview.db.close();
                }
                catch { }
                this.#preview = undefined;
            }
            if (!this.#preview) {
                const url = pathToFileURL(this.dbPath);
                url.search = "readonly_shm=1";
                let opened;
                try {
                    opened = new DatabaseSync(url.href, { readOnly: true });
                }
                catch {
                    return { ok: false };
                }
                try {
                    opened.exec(`PRAGMA query_only=ON; PRAGMA busy_timeout=${DEFAULTS.sqlite.mainBusyTimeoutMs}`);
                    opened.prepare("PRAGMA schema_version").get();
                    this.#preview = { db: opened, identity };
                }
                catch {
                    try {
                        opened.close();
                    }
                    catch { }
                    return { ok: false };
                }
            }
            db = this.#preview.db;
        }
        else {
            if (this.#preview) {
                try {
                    this.#preview.db.close();
                }
                catch { }
                this.#preview = undefined;
            }
            try {
                db = openMemoryPreview(this.dbPath);
            }
            catch {
                return { ok: false };
            }
            if (!db)
                return { ok: false };
            owned = true;
        }
        try {
            db.exec("BEGIN");
            try {
                return { ok: true, value: fn(db) };
            }
            finally {
                try {
                    db.exec("ROLLBACK");
                }
                catch { }
            }
        }
        catch (error) {
            if (error instanceof VisitCallbackError)
                throw error.cause;
            if (!owned && this.#preview?.db === db) {
                try {
                    db.close();
                }
                catch { }
                this.#preview = undefined;
            }
            if (signal?.aborted)
                throw error;
            return { ok: false };
        }
        finally {
            if (owned) {
                try {
                    db.close();
                }
                catch { }
            }
        }
    }
    listSessions() { return this.reader.listSessions({ limit: 0 }); }
    /**
     * Session-level prefilter: returns every session_id that has at least one event with `occurred_at` in `[from, through)`.
     * Strict superset of active-branch sessions in that window; returns `null` if preview DB is unavailable.
     */
    activeWindowSessionIds(from, through) {
        const snap = this.#withPreviewSnapshot(db => {
            const rows = db.prepare("SELECT DISTINCT session_id FROM events WHERE occurred_at >= ? AND occurred_at < ?")
                .all(from, through);
            return new Set(rows.map(row => String(row.session_id)));
        });
        return snap.ok ? snap.value : null;
    }
    branchMetadata(sessionId) {
        // Public readBranch is the only worker API that includes the conversation.
        return this.reader.readBranch(sessionId, { fromSeq: Number.MAX_SAFE_INTEGER, limit: 1 });
    }
    isCurrent(branch, allowArchived = false) {
        const live = this.reader.getSessionMeta(branch.session.sessionId);
        return !!live && (allowArchived ? live.archived === (branch.session.status === "archived") : !live.archived) &&
            live.rewriteGeneration === branch.rewriteGeneration && live.maxSeq >= branch.maxSeq;
    }
    /** Full active prefix, including tool calls and compactions omitted from readVisibleDelta. */
    scanBranch(branch, visit, { maxBytes = 0, maxEvents = 0, signal, afterSeq = 0, allowArchived = false } = {}) {
        const floorSeq = Math.max(0, afterSeq);
        if (floorSeq >= branch.maxSeq)
            return this.isCurrent(branch, allowArchived) ? "ready" : "stale";
        let emitted = false;
        const fastSnap = branch.session.activeLeafEventId
            ? this.#withPreviewSnapshot(db => {
                const live = db.prepare("SELECT status, rewrite_generation FROM sessions WHERE session_id=?")
                    .get(branch.session.sessionId);
                if (!live || (!allowArchived && live.status === "archived") || String(live.rewrite_generation) !== branch.rewriteGeneration) {
                    return "stale";
                }
                const payload = db.prepare(EVENT_ROW_SQL);
                const entries = db.prepare(`${activeMetadata}
          SELECT b.event_id, b.seq FROM branch b WHERE b.seq <= ? ORDER BY b.seq`)
                    .iterate(branch.session.sessionId, branch.session.activeLeafEventId, floorSeq, branch.maxSeq);
                let count = 0, bytes = 0, lastSeq = floorSeq;
                for (const entry of entries) {
                    signal?.throwIfAborted();
                    const seq = Number(entry.seq);
                    if (seq <= lastSeq || typeof entry.event_id !== "string")
                        return "unreadable";
                    lastSeq = seq;
                    const row = payload.get(entry.event_id);
                    if (!row)
                        return "unreadable";
                    const event = decodeOodaEventRow(row);
                    if ((maxEvents && ++count > maxEvents) || (maxBytes && (bytes += Buffer.byteLength(JSON.stringify(event))) > maxBytes))
                        return "oversized";
                    emitted = true;
                    if (callVisit(visit, event) === false)
                        break;
                }
                return "ready";
            }, signal)
            : { ok: false };
        if (fastSnap.ok) {
            if (fastSnap.value !== "ready")
                return fastSnap.value;
            return this.isCurrent(branch, allowArchived) ? "ready" : "stale";
        }
        if (emitted)
            return "unreadable";
        let seq = floorSeq, count = 0, bytes = 0;
        scan: while (seq < branch.maxSeq) {
            signal?.throwIfAborted();
            const remaining = maxEvents ? Math.min(Number.MAX_SAFE_INTEGER, maxEvents - count + 1) : 0;
            const page = this.reader.readBranch(branch.session.sessionId, {
                fromSeq: seq + 1, limit: Math.min(remaining || Infinity, pages.oodaPageEvents),
            });
            if (!page || (!allowArchived && page.session.status === "archived") || page.rewriteGeneration !== branch.rewriteGeneration)
                return "stale";
            if (!page.events.length)
                return "unreadable";
            for (const event of page.events) {
                if (event.seq > branch.maxSeq)
                    break;
                if (event.seq <= seq)
                    return "unreadable";
                seq = event.seq;
                if ((maxEvents && ++count > maxEvents) || (maxBytes && (bytes += Buffer.byteLength(JSON.stringify(event))) > maxBytes))
                    return "oversized";
                if (visit(event) === false)
                    break scan;
            }
            if (page.events.at(-1).seq >= branch.maxSeq)
                break;
        }
        return this.isCurrent(branch, allowArchived) ? "ready" : "stale";
    }
    /** Exact owed activity without reading any payload, including archived branches. Returns `null` if preview DB is unavailable. */
    windowActivity(branch, afterSeq, from, through) {
        const snap = this.#withPreviewSnapshot(db => {
            const row = db.prepare(`${activeMetadata}
        SELECT MAX(seq) latestSeq, MIN(occurred_at) earliestAt, MAX(occurred_at) latestAt
        FROM branch WHERE seq > ? AND occurred_at BETWEEN ? AND ?`)
                .get(branch.session.sessionId, branch.session.activeLeafEventId, afterSeq, afterSeq, from, through);
            if (typeof row?.latestSeq === "number")
                return {
                    latestSeq: row.latestSeq, earliestAt: Number(row.earliestAt), latestAt: Number(row.latestAt),
                };
            return undefined;
        });
        return snap.ok ? snap.value : null;
    }
    /** One active metadata traversal; hydrate one matching event at a time (including an oversized single event). */
    scanWindow(branch, visit, { from, through, maxSeq = branch.maxSeq, keepUserContext = false, maxBytes = 0, maxEvents = 0, signal }) {
        const snap = this.#withPreviewSnapshot(db => {
            const payload = db.prepare(EVENT_ROW_SQL);
            const entries = db.prepare(`${activeMetadata}
        SELECT b.event_id FROM branch b WHERE b.seq <= ? AND (b.occurred_at BETWEEN ? AND ?
          ${keepUserContext ? "OR EXISTS (SELECT 1 FROM events e WHERE e.event_id=b.event_id AND e.role='user')" : ""}) ORDER BY b.seq`)
                .iterate(branch.session.sessionId, branch.session.activeLeafEventId, 0, maxSeq, from, through);
            let count = 0, bytes = 0;
            for (const { event_id } of entries) {
                signal?.throwIfAborted();
                if (maxEvents && count++ >= maxEvents)
                    return "oversized";
                if (typeof event_id !== "string")
                    return "unreadable";
                const row = payload.get(event_id);
                if (!row)
                    return "unreadable";
                const event = decodeOodaEventRow(row);
                if (maxBytes && (bytes += Buffer.byteLength(JSON.stringify(event))) > maxBytes)
                    return "oversized";
                if (callVisit(visit, event) === false)
                    break;
            }
            return "ready";
        }, signal);
        if (!snap.ok)
            return "unreadable";
        if (snap.value !== "ready")
            return snap.value;
        return this.isCurrent(branch) ? "ready" : "stale";
    }
    /** Stream only visible messages within the captured prefix. A forward append does not invalidate that prefix. */
    async scanVisible(branch, visit, { maxBytes = 0, maxEvents = 0, signal } = {}) {
        const sessionId = branch.session.sessionId;
        if (branch.maxSeq <= 0)
            return this.isCurrent(branch) ? "ready" : "stale";
        if (branch.session.activeLeafEventId) {
            const idsSnap = this.#withPreviewSnapshot(db => {
                const live = db.prepare("SELECT status, rewrite_generation FROM sessions WHERE session_id=?")
                    .get(sessionId);
                if (!live || live.status === "archived" || String(live.rewrite_generation) !== branch.rewriteGeneration) {
                    return { status: "stale" };
                }
                const rows = db.prepare(`${activeMetadata}
          SELECT b.event_id FROM branch b JOIN events e ON e.event_id=b.event_id
          WHERE b.seq <= ? AND e.kind IN ('user', 'assistant')
            AND coalesce(json_extract(e.visibility_json, '$.isHidden'), 0) = 0
            AND coalesce(json_extract(e.visibility_json, '$.isSynthetic'), 0) = 0
            AND coalesce(json_extract(e.visibility_json, '$.deliveryMirror'), 0) = 0
          ORDER BY b.seq`)
                    .all(sessionId, branch.session.activeLeafEventId, 0, branch.maxSeq);
                return { status: "ok", ids: rows.map(row => String(row.event_id)) };
            });
            if (idsSnap.ok) {
                if (idsSnap.value.status === "stale")
                    return "stale";
                let events = 0, bytes = 0;
                const chunkSize = Math.max(1, pages.oodaPageEvents);
                for (let offset = 0; offset < idsSnap.value.ids.length; offset += chunkSize) {
                    signal?.throwIfAborted();
                    const slice = idsSnap.value.ids.slice(offset, offset + chunkSize);
                    const chunkSnap = this.#withPreviewSnapshot(db => {
                        const payload = db.prepare(EVENT_ROW_SQL);
                        for (const id of slice) {
                            signal?.throwIfAborted();
                            const row = payload.get(id);
                            if (!row)
                                return "missing";
                            const event = decodeOodaEventRow(row);
                            if ((maxEvents && events >= maxEvents) || (maxBytes && (bytes += Buffer.byteLength(JSON.stringify(event))) > maxBytes)) {
                                return "oversized";
                            }
                            events++;
                            callVisit(visit, event);
                        }
                        return "ok";
                    }, signal);
                    if (!chunkSnap.ok)
                        return "unreadable";
                    if (chunkSnap.value === "missing")
                        return this.isCurrent(branch) ? "unreadable" : "stale";
                    if (chunkSnap.value !== "ok")
                        return chunkSnap.value;
                    if (offset + chunkSize < idsSnap.value.ids.length)
                        await nextTurn(undefined, { signal });
                }
                return this.isCurrent(branch) ? "ready" : "stale";
            }
        }
        let cursor = null;
        let events = 0, bytes = 0;
        while (branch.maxSeq > 0) {
            signal?.throwIfAborted();
            const remaining = maxBytes ? maxBytes - bytes : Infinity;
            const maxPageBytes = Math.min(pages.oodaPageBytes, remaining || 1);
            const page = this.reader.readVisibleDelta({ sessionId, cursor, skipOversized: true, maxBytes: maxPageBytes,
                maxMessages: maxEvents ? Math.min(pages.oodaPageEvents, maxEvents - events + 1) : pages.oodaPageEvents });
            if (page.status === "unavailable")
                return "unreadable";
            if (page.status !== "ok" || page.rewriteGeneration !== branch.rewriteGeneration)
                return "stale";
            let batch = page.events;
            if (page.truncated) {
                const seq = page.truncatedSeq;
                if (seq === undefined)
                    return "unreadable";
                if (seq > branch.maxSeq)
                    break;
                if (remaining <= maxPageBytes || (maxEvents && events >= maxEvents))
                    return "oversized";
                // A page budget is not a per-event limit. The SDK explicitly supports retrieving a skipped event by sequence.
                const single = this.reader.readBranch(sessionId, { fromSeq: seq, limit: 1 });
                if (single?.rewriteGeneration !== branch.rewriteGeneration || single.session.status === "archived")
                    return "stale";
                const event = single.events[0];
                if (event?.seq !== seq || event.eventId !== page.truncatedEventId)
                    return "stale";
                batch = [...batch, event];
            }
            for (const event of batch) {
                signal?.throwIfAborted();
                if (event.seq > branch.maxSeq)
                    break;
                if ((maxEvents && events >= maxEvents) || (maxBytes && (bytes += Buffer.byteLength(JSON.stringify(event))) > maxBytes)) {
                    return "oversized";
                }
                events++;
                visit(event);
            }
            if (!page.hasMore || batch.some(event => event.seq >= branch.maxSeq))
                break;
            if (!page.cursor || page.cursor === cursor)
                return "unreadable";
            cursor = page.cursor;
            await nextTurn(undefined, { signal });
        }
        return this.isCurrent(branch) ? "ready" : "stale";
    }
    [Symbol.dispose]() {
        if (this.#preview) {
            try {
                this.#preview.db.close();
            }
            catch { }
            this.#preview = undefined;
        }
        this.reader.close();
    }
}
class VisitCallbackError {
    cause;
    constructor(cause) {
        this.cause = cause;
    }
}
function callVisit(visit, event) {
    try {
        return visit(event);
    }
    catch (error) {
        throw new VisitCallbackError(error);
    }
}
export function visibleOodaEvent(event) {
    const visibility = event.visibility;
    return !visibility.isHidden && !visibility.isSynthetic && !visibility.deliveryMirror;
}
/** Normalize Pi and text-only runner messages; never let payload role/identity override the canonical envelope. */
export function oodaMessage(event) {
    const { payload, kind, role, senderId, senderName, occurredAt, visibility } = event;
    const pi = record(payload.message);
    let content = pi?.content ?? payload.text ?? "";
    let base = pi;
    if (typeof payload.displayText === "string") {
        content = [{ type: "text", text: payload.displayText }];
        if (pi && Object.hasOwn(pi, "openclawDisplayContent")) {
            const { openclawDisplayContent: _ignored, ...rest } = pi;
            base = rest;
        }
    }
    else if (kind === "assistant" && !Object.hasOwn(pi ?? {}, "openclawDisplayContent") && typeof visibility.display === "string") {
        content = [{ type: "text", text: visibility.display }];
    }
    if (typeof content !== "string" && !Array.isArray(content))
        content = "";
    if (kind === "assistant" && Array.isArray(content)) {
        content = content.filter(block => record(block)?.type !== "toolCall");
    }
    if (kind === "tool_call") {
        content = [{ type: "toolCall", id: payload.toolCallId, name: payload.toolName ?? visibility.sourceTool, arguments: payload.args }];
    }
    const chatRole = kind === "tool_result" ? "toolResult" : kind === "tool_call" ? "assistant" : role;
    return {
        ...base, content, role: chatRole, timestamp: occurredAt, senderId, senderName,
        ...(kind === "tool_result" ? { toolName: payload.toolName ?? visibility.sourceTool ?? pi?.toolName,
            toolCallId: payload.toolCallId ?? pi?.toolCallId } : {}),
        ...(visibility.provenanceKind ? { provenance: { kind: visibility.provenanceKind, sourceTool: visibility.sourceTool } } : {}),
        __openclaw: role === "user" && visibility.isBot === false && senderId
            ? { senderId, senderName, senderIdentity: { id: senderId, senderKind: "human" } } : undefined,
    };
}
function oodaEventEnvelope(event) {
    return {
        type: "message", id: event.eventId, seq: event.seq, timestamp: event.occurredAt, observedAt: event.observedAt,
        runId: event.runId, kind: event.kind,
    };
}
export function oodaMessageEvent(event) {
    return { ...oodaEventEnvelope(event), message: oodaMessage(event) };
}
/** Supply transport fields from the durable conversation, not from model-authored content. */
export function oodaTranscriptEvent(event, conversation) {
    const message = oodaMessage(event);
    const pi = record(event.payload.message);
    const { medium, conversationId, threadId } = conversation;
    const human = message.__openclaw;
    return { ...oodaEventEnvelope(event), type: event.kind === "compaction" ? "compaction" : "message",
        timestamp: new Date(event.occurredAt).toISOString(), message: {
            ...message, senderId: message.senderId ?? undefined,
            channel: typeof pi?.channel === "string" ? pi.channel : undefined,
            model: typeof pi?.model === "string" ? pi.model
                : typeof event.payload.model === "string" ? event.payload.model : undefined,
            ...(event.kind === "assistant" && !pi ? {
                stopReason: event.payload.aborted === true ? "aborted" : "stop",
            } : {}),
            __openclaw: {
                ...human,
                ...(event.kind === "user" && !human ? { senderIdentity: { senderKind: "bot" } } : {}),
                transport: { channel: medium, conversationRef: conversationId, threadId: threadId ?? undefined },
                ...(typeof event.visibility.taint === "string" && event.visibility.taint.trim().length > 0 ? { turnTainted: true } : {}),
                ...(event.kind === "assistant" && event.payload.final === true ? { runTerminal: true } : {}),
            },
        } };
}
