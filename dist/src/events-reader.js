var __addDisposableResource = (this && this.__addDisposableResource) || function (env, value, async) {
    if (value !== null && value !== void 0) {
        if (typeof value !== "object" && typeof value !== "function") throw new TypeError("Object expected.");
        var dispose, inner;
        if (async) {
            if (!Symbol.asyncDispose) throw new TypeError("Symbol.asyncDispose is not defined.");
            dispose = value[Symbol.asyncDispose];
        }
        if (dispose === void 0) {
            if (!Symbol.dispose) throw new TypeError("Symbol.dispose is not defined.");
            dispose = value[Symbol.dispose];
            if (async) inner = dispose;
        }
        if (typeof dispose !== "function") throw new TypeError("Object not disposable.");
        if (inner) dispose = function() { try { inner.call(this); } catch (e) { return Promise.reject(e); } };
        env.stack.push({ value: value, dispose: dispose, async: async });
    }
    else if (async) {
        env.stack.push({ async: true });
    }
    return value;
};
var __disposeResources = (this && this.__disposeResources) || (function (SuppressedError) {
    return function (env) {
        function fail(e) {
            env.error = env.hasError ? new SuppressedError(e, env.error, "An error was suppressed during disposal.") : e;
            env.hasError = true;
        }
        var r, s = 0;
        function next() {
            while (r = env.stack.pop()) {
                try {
                    if (!r.async && s === 1) return s = 0, env.stack.push(r), Promise.resolve().then(next);
                    if (r.dispose) {
                        var result = r.dispose.call(r.value);
                        if (r.async) return s |= 2, Promise.resolve(result).then(next, function(e) { fail(e); return next(); });
                    }
                    else s |= 1;
                }
                catch (e) {
                    fail(e);
                }
            }
            if (s === 1) return env.hasError ? Promise.reject(env.error) : Promise.resolve();
            if (env.hasError) throw env.error;
        }
        return next();
    };
})(typeof SuppressedError === "function" ? SuppressedError : function (error, suppressed, message) {
    var e = new Error(message);
    return e.name = "SuppressedError", e.error = error, e.suppressed = suppressed, e;
});
import { DatabaseSync } from "node:sqlite";
import { AgentTranscriptReader, assertAgentTranscriptIdentity, decodeStoredTranscriptRow, decodeTranscriptEvent, hostSessionCatalog, inspectTranscriptColumns, } from "./agent-transcript.js";
import { setImmediate as nextTurn } from "node:timers/promises";
import { DEFAULTS } from "./defaults.js";
import { redactSecrets, redactStructured } from "./expectations-store.js";
import { detachString, nonBlank, record } from "./guards.js";
import { chatTypeFromSessionKey, isStandaloneAutomationSession } from "./session-chat-type.js";
import { OodaTranscriptSource, oodaMessageEvent, visibleOodaEvent } from "./ooda-transcript-reader.js";
const defaults = DEFAULTS.eventsTools;
const MAX = Number.MAX_SAFE_INTEGER;
const limitSql = (limit) => limit || -1;
const isIncognitoSessionKey = (key) => /^agent:[^:]+:(?:dashboard|subagent|internal-session-effects):incognito-[^:]+$/iu.test(key?.trim() ?? "");
const headerNames = "(?:(?:proxy-)?authorization|(?:set-)?cookie|api-key|x-(?:[-\\w!#$%&'*+.^\\x60|~]+-)?(?:key|token|secret))";
const sensitiveHeader = new RegExp("^" + headerNames + "$", "iu");
const headerLine = new RegExp("(?<![\\p{L}\\p{N}\\p{M}_-])(" + headerNames + "[\\t ]*:[\\t ]*)[^\\r\\n]*(?:\\r?\\n[\\t ]+[^\\r\\n]*)*", "giu");
const jsonHeader = new RegExp('("' + headerNames + '"\\s*:\\s*)"(?:[^"\\\\]|\\\\[\\s\\S])*"', "giu");
const redactHeaderText = (text) => redactSecrets(text.replace(/[\u0000-\u0008\u000e-\u001f\u007f]/gu, "")
    .replace(jsonHeader, '$1"[redacted]"').replace(headerLine, "$1[redacted]"));
function redactText(text) {
    if (/^\s*[[{]/u.test(text)) {
        let parsed;
        try {
            parsed = JSON.parse(text);
        }
        catch {
            return redactHeaderText(text);
        }
        const redacted = redactJson(parsed);
        // Preserve whitespace only if no tokens changed (including duplicate keys discarded by JSON.parse).
        const compact = text.replace(/"(?:[^"\\]|\\[\s\S])*"|[ \t\r\n]+/gu, token => token[0] === '"' ? token : "");
        return redacted === compact ? text : redacted;
    }
    return redactHeaderText(text);
}
const nullableText = (value) => typeof value === "string" ? redactText(value) : null;
const chatType = (value) => value === "direct" || value === "group" || value === "channel" ? value : null;
function effectiveType(type, kind, key) {
    const hints = [chatType(type), chatType(kind), chatTypeFromSessionKey(typeof key === "string" ? key : undefined)];
    return hints.includes("direct") ? "direct" : hints.find(hint => hint != null) ?? null;
}
const trimmed = (value) => typeof value === "string" ? value.trim() || undefined : undefined;
/** Opens the read snapshot and installs the host-owned SQL functions; returns why the schema is unusable, if it is. */
function beginSnapshot(input, db) {
    db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=" + DEFAULTS.sqlite.readerBusyTimeoutMs + "; BEGIN");
    const version = db.prepare("PRAGMA user_version").get()?.user_version;
    if (typeof version !== "number" || version < 17)
        return { status: "unavailable", reason: "schema_unsupported" };
    assertAgentTranscriptIdentity(db, input.databaseAgentId ?? input.agentId, version);
    db.function("event_chat_type", { deterministic: true }, effectiveType);
    db.function("event_interactive", { deterministic: true }, (key, hook, createdVia, heartbeatBase, spawnedBy) => {
        const sessionKey = typeof key === "string" ? key : "";
        return Number(hook === null && !isStandaloneAutomationSession(sessionKey, createdVia, heartbeatBase, spawnedBy)
            && !/^agent:[^:]+:(?:(?:hooks?|acp|acp-bridge|node):|node-)/iu.test(sessionKey));
    });
    db.function("event_incognito", { deterministic: true }, key => Number(isIncognitoSessionKey(typeof key === "string" ? key : undefined)));
    db.function("event_contains", { deterministic: true }, (value, needle) => Number(typeof value === "string" && typeof needle === "string" && redactText(value).toLowerCase().includes(needle.toLowerCase())));
    db.function("event_visible", { deterministic: true }, (key, requester) => Number(typeof key === "string" && (input.sessionVisible?.({ key, requesterKey: trimmed(requester) }) ?? true)));
}
function snapshot(input, read) {
    try {
        const env_1 = { stack: [], error: void 0, hasError: false };
        try {
            const db = __addDisposableResource(env_1, new DatabaseSync(input.databasePath, { readOnly: true }), false);
            const unavailable = beginSnapshot(input, db);
            if (unavailable)
                return unavailable;
            const result = read(db, inspectTranscriptColumns(db));
            db.exec("COMMIT");
            return result;
        }
        catch (e_1) {
            env_1.error = e_1;
            env_1.hasError = true;
        }
        finally {
            __disposeResources(env_1);
        }
    }
    catch {
        // Closing rolls back an unfinished snapshot. Never echo SQL, host paths or user queries into a tool result.
        return { status: "unavailable", reason: "transcript_database_unavailable" };
    }
}
/** `snapshot` for readers that yield mid-scan: one connection and snapshot across awaits; cancellation propagates. */
async function asyncSnapshot(input, signal, read) {
    signal?.throwIfAborted();
    try {
        const env_2 = { stack: [], error: void 0, hasError: false };
        try {
            const db = __addDisposableResource(env_2, new DatabaseSync(input.databasePath, { readOnly: true }), false);
            const unavailable = beginSnapshot(input, db);
            if (unavailable)
                return unavailable;
            const result = await read(db, inspectTranscriptColumns(db));
            db.exec("COMMIT");
            return result;
        }
        catch (e_2) {
            env_2.error = e_2;
            env_2.hasError = true;
        }
        finally {
            __disposeResources(env_2);
        }
    }
    catch {
        // Report the caller's abort reason, never the underlying error (which may echo SQL, paths or queries).
        signal?.throwIfAborted();
        return { status: "unavailable", reason: "transcript_database_unavailable" };
    }
}
/** Every lookup uses this same host-owned authorization predicate, before joining or decoding payloads. */
function authorizedWindows(input, columns, driveFrom) {
    const fields = columns("session_windows");
    const col = (name) => fields.has(name) ? "w." + name : "NULL";
    const type = "event_chat_type(w.chat_type," + (columns("conversations").has("kind") ? "c.kind" : "NULL") + ",w.session_key)";
    const channel = hostSessionCatalog.provider;
    const allowed = input.allowedChatTypes.map(() => "?").join(",");
    const agentScope = "agent:" + input.agentId + ":*";
    const callerId = trimmed(input.callerSessionId) ?? null;
    const callerKey = trimmed(input.callerSessionKey) ?? null;
    const nodes = columns("session_nodes");
    const node = (name) => nodes.has("session_key") && nodes.has(name) ? "n." + name : "NULL";
    const ownStore = (input.databaseAgentId ?? input.agentId) === input.agentId;
    const scope = "(w.session_key GLOB ?" + (ownStore ? " OR w.session_key='global' AND caller.key='global'" : "") + ")";
    const sameConversation = "(w.session_id=caller.id OR w.session_key=caller.key"
        + " OR w.primary_conversation_id=caller.conversation)";
    const exactCaller = "(w.session_id=caller.id OR (caller.id IS NULL AND w.session_key=caller.key))";
    const params = [callerId, agentScope, callerKey, callerKey, callerId, callerKey, agentScope, ...input.allowedChatTypes];
    const where = [scope, "(w.session_key<>'global' OR " + exactCaller + ")",
        "(" + sameConversation + (allowed ? " OR " + type + " IN (" + allowed + ")" : "") + ")",
        "(CASE WHEN event_incognito(w.session_key)" + (fields.has("incognito") ? " OR w.incognito=1" : "")
            + " THEN " + exactCaller + " ELSE event_visible(w.session_key,caller.key) END)"];
    if (!input.includeAutomation) {
        const entry = node("entry_json");
        const spawnedBy = "COALESCE(NULLIF(TRIM(" + col("spawned_by") + "),''),NULLIF(TRIM(" + node("spawned_by") + "),''))";
        where.push("(" + exactCaller + " OR event_interactive(w.session_key," + col("hook_external_content_source")
            + "," + node("created_via") + ",CASE WHEN json_valid(" + entry + ") THEN "
            + "json_extract(" + entry + ",'$.heartbeatIsolatedBaseSessionKey') END," + spawnedBy + "))");
    }
    for (const [expression, value] of [["w.session_id", input.sessionId], [type, input.chatType], [channel, input.channel]]) {
        if (value !== undefined) {
            where.push(expression + "=?");
            params.push(value);
        }
    }
    const from = driveFrom
        ? "FROM " + driveFrom + " LEFT JOIN conversations c ON c.conversation_id=w.primary_conversation_id"
        : hostSessionCatalog.from;
    const sql = "WITH requester AS (SELECT session_key,primary_conversation_id FROM session_windows "
        + "WHERE session_id=? AND (session_key GLOB ?" + (ownStore ? " OR session_key='global'" : "")
        + ") AND (? IS NULL OR session_key=?)) "
        + "SELECT w.session_id sessionId,w.session_key sessionKey," + col("display_name") + " displayName,"
        + channel + " channel," + type + " chatType,COALESCE(w.started_at,w.created_at) startedAt,"
        + "COALESCE(" + col("transcript_updated_at") + "," + col("updated_at") + ",w.started_at,w.created_at) updatedAt "
        + from + (nodes.has("session_key") ? " LEFT JOIN session_nodes n ON n.session_key=w.session_key" : "")
        + " CROSS JOIN (SELECT ? id,COALESCE(?,(SELECT session_key FROM requester)) key,"
        + "NULLIF(trim((SELECT primary_conversation_id FROM requester)),'') conversation) caller"
        + " WHERE " + where.join(" AND ");
    return { sql, params };
}
function dateBounds(filters) {
    const parse = (value) => {
        const date = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/u;
        const timestamp = Date.parse(value);
        const day = Date.parse(value.slice(0, 10));
        if (!date.test(value) || !Number.isFinite(timestamp) ||
            !Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== value.slice(0, 10)) {
            throw new Error("since and until must be ISO 8601 dates or timestamps with a time zone");
        }
        return timestamp;
    };
    const since = filters.since === undefined ? undefined : parse(filters.since);
    const until = filters.until === undefined ? undefined : parse(filters.until) + (filters.until.length === 10 ? 86_399_999 : 0);
    if (since !== undefined && until !== undefined && since > until)
        throw new Error("since must not come after until");
    return { since, until };
}
function dates(filters, column, params) {
    const { since, until } = dateBounds(filters);
    let sql = "";
    if (since !== undefined) {
        sql += " AND " + column + ">=?";
        params.push(since);
    }
    if (until !== undefined) {
        sql += " AND " + column + "<=?";
        params.push(until);
    }
    return sql;
}
export function listEventSessions(input) {
    const values = [];
    let where = " WHERE 1" + dates(input, "updatedAt", values);
    if (input.nameContains !== undefined) {
        where += " AND (event_contains(displayName,?) OR event_contains(sessionKey,?))";
        values.push(input.nameContains, input.nameContains);
    }
    const offset = input.offset ?? 0;
    return snapshot(input, (db, columns) => {
        const { sql, params } = authorizedWindows(input, columns);
        const transcripts = new AgentTranscriptReader(db, input.databaseAgentId ?? input.agentId, undefined, columns);
        const from = " FROM (" + sql + ") w" + where;
        const total = Number(db.prepare("SELECT COUNT(*) n" + from).get(...params, ...values)?.n);
        const rows = db.prepare("SELECT w.*,(SELECT COUNT(*) FROM session_transcript_active_events a "
            + "WHERE a.session_id=w.sessionId) activeEventCount," + transcripts.coldSql("w.sessionId") + " isCold"
            + from + " ORDER BY updatedAt DESC,sessionId DESC LIMIT ? OFFSET ?")
            .all(...params, ...values, limitSql(input.limit ?? defaults.defaultSessionsLimit), offset);
        const sessions = rows.map(row => ({
            sessionId: String(row.sessionId), sessionKey: nullableText(row.sessionKey),
            displayName: nullableText(row.displayName), channel: nullableText(row.channel), chatType: chatType(row.chatType),
            startedAt: Number(row.startedAt), updatedAt: Number(row.updatedAt),
            activeEventCount: Number(row.activeEventCount), isCold: row.isCold === 1,
        }));
        return { status: "ok", sessions, total, hasMore: offset + sessions.length < total };
    });
}
function matchSyntaxError(error) {
    return error instanceof Error && /^(?:fts5:|no such column: |unterminated string|malformed MATCH expression|unknown special query:|expected integer)/iu.test(error.message);
}
/** Clip only after redaction; never split a surrogate pair. */
function clip(text, limit) {
    if (text.length <= limit)
        return text;
    const last = text.charCodeAt(limit - 1);
    return detachString(text.slice(0, limit - Number(last >= 0xd800 && last <= 0xdbff)));
}
const MARK_OPEN = "\u0001\u001f";
const MARK_CLOSE = "\u001f\u0002";
function regexMatch(regex, text) {
    regex.lastIndex = 0;
    const first = regex.exec(text);
    if (!first)
        return;
    let count = 1;
    while (regex.exec(text))
        count++;
    return { position: first.index, length: first[0].length, count };
}
function literalMatcher(query, prefix = false, ftsPrefilter) {
    const literal = new RegExp((prefix ? "(?<![\\p{L}\\p{N}\\p{Co}])" : "")
        + query.replace(/[.*+?^$(){}|[\]\\]/gu, "\\$&"), "giu");
    const match = (text) => regexMatch(literal, text);
    return {
        mode: "literal_fallback",
        ...(ftsPrefilter ? { ftsPrefilter } : {}),
        match, matchAll: texts => texts.map(match),
    };
}
/**
 * Use SQLite's exact phrase/Boolean/prefix semantics against each redacted visible document. FTS5 `MATCH` and
 * `highlight()` are evaluated per document, so a batch of documents (one rowid each) matches exactly as one at a time.
 */
function transcriptMatcher(scratch, query) {
    const quoted = /^"((?:[^"]|"")*)"$/u.exec(query)?.[1]?.replaceAll('""', '"');
    const hasToken = /[\p{L}\p{N}\p{Co}]/u;
    if (!hasToken.test(quoted ?? query))
        return literalMatcher(quoted || query);
    // Underscores split tokens in FTS5. Punctuated prefixes are literal up to the star.
    if (/^[^\s"():*]+\*?$/u.test(query) && /[^\p{L}\p{N}\p{Co}*]/u.test(query)) {
        const prefix = query.endsWith("*");
        const body = query.replace(/\*$/u, "");
        const ftsPrefilter = '"' + body.replaceAll('"', '""') + '"' + (prefix ? "*" : "");
        return literalMatcher(body, prefix, ftsPrefilter);
    }
    scratch.exec("CREATE VIRTUAL TABLE visible USING fts5(text, tokenize='unicode61 remove_diacritics 2'); BEGIN");
    const clear = scratch.prepare("DELETE FROM visible");
    const put = scratch.prepare("INSERT INTO visible(rowid,text) VALUES (?,?)");
    const get = scratch.prepare("SELECT rowid id,highlight(visible,0,?,?) marked FROM visible WHERE visible MATCH ?");
    const simpleAscii = /^([A-Za-z0-9]+)(\*)?$/u.exec(query);
    const fastAscii = simpleAscii
        ? new RegExp("(?<![\\p{L}\\p{N}\\p{Co}])" + simpleAscii[1] + (simpleAscii[2] ? "" : "(?![\\p{L}\\p{N}\\p{Co}])"), "giu")
        : undefined;
    const highlighted = (marked) => {
        if (typeof marked !== "string")
            return;
        const position = marked.indexOf(MARK_OPEN);
        if (position < 0)
            return;
        let count = 1;
        for (let i = position; (i = marked.indexOf(MARK_OPEN, i + MARK_OPEN.length)) !== -1;)
            count++;
        return { position, length: marked.indexOf(MARK_CLOSE, position) - position - MARK_OPEN.length, count };
    };
    // Rowid `i + 1` is `texts[i]`; the table is cleared per batch so earlier documents never match again.
    const ftsMatchAll = (texts) => {
        const matches = new Array(texts.length).fill(undefined);
        if (!texts.length)
            return matches;
        clear.run();
        texts.forEach((text, index) => put.run(index + 1, text));
        for (const row of get.iterate(MARK_OPEN, MARK_CLOSE, query))
            matches[Number(row.id) - 1] = highlighted(row.marked);
        return matches;
    };
    // Parse even when the authorized corpus is empty.
    try {
        ftsMatchAll(["syntax check"]);
    }
    catch (error) {
        if (!matchSyntaxError(error))
            throw error;
        return literalMatcher(quoted || query);
    }
    const fast = (text) => fastAscii !== undefined && !/[^\x00-\x7f]/u.test(text);
    const matchAll = (texts) => {
        const slow = texts.flatMap((text, index) => fast(text) ? [] : [index]);
        const ftsMatches = ftsMatchAll(slow.map(index => texts[index]));
        const matches = texts.map(text => fast(text) ? regexMatch(fastAscii, text) : undefined);
        slow.forEach((index, position) => { matches[index] = ftsMatches[position]; });
        return matches;
    };
    return { mode: "fts5", query, match: text => matchAll([text])[0], matchAll };
}
function matchScore(match, text) {
    return match.count / Math.log2(2 + text.length);
}
function scoreAndPageCandidates(candidates, options, tieBreak) {
    candidates.sort((a, b) => (options.sort === "newest" || options.sort === "oldest" ? 0 : b.score - a.score)
        || (options.sort === "oldest" ? a.timestamp - b.timestamp : b.timestamp - a.timestamp)
        || tieBreak(a, b)
        || b.seq - a.seq);
    const offset = options.offset ?? 0;
    const limit = options.limit ?? defaults.defaultSearchLimit;
    const page = candidates.slice(offset, limit ? offset + limit : undefined);
    return { page, totalMatched: candidates.length, hasMore: offset + page.length < candidates.length };
}
function validateReadSelector(input, options) {
    const bySeq = input.fromSeq !== undefined || input.toSeq !== undefined;
    const byPosition = input.fromPosition !== undefined || input.toPosition !== undefined;
    const around = input.aroundMessageId !== undefined;
    if (Number(bySeq) + Number(byPosition) + Number(around) > 1) {
        throw new Error("Use one of a sequence range, active-position range, or aroundMessageId");
    }
    const invalidRange = (from, to) => options?.checkSingleBound
        ? (from ?? 0) > (to ?? MAX)
        : from !== undefined && to !== undefined && from > to;
    if (invalidRange(input.fromSeq, input.toSeq))
        throw new Error("fromSeq must not come after toSeq");
    if (options?.checkSingleBound) {
        if (invalidRange(input.fromPosition, input.toPosition))
            throw new Error("fromPosition must not come after toPosition");
        if (input.radius !== undefined && !around)
            throw new Error("radius requires aroundMessageId");
    }
    else {
        if (input.radius !== undefined && !around)
            throw new Error("radius requires aroundMessageId");
        if (invalidRange(input.fromPosition, input.toPosition))
            throw new Error("fromPosition must not come after toPosition");
    }
    return { bySeq, byPosition, around, latest: !bySeq && !byPosition && !around };
}
function createCharBudget(maxChars) {
    let remaining = (maxChars ?? defaults.defaultReadMaxChars) || Infinity;
    let truncated = false;
    let eventClipped = false;
    const spend = (text) => {
        if (text.length > remaining)
            truncated = eventClipped = true;
        const bounded = clip(text, remaining);
        remaining -= bounded.length;
        return bounded;
    };
    return {
        get exhausted() { return remaining === 0; },
        get truncated() { return truncated; },
        get eventClipped() { return eventClipped; },
        markTruncated() { truncated = true; },
        resetEvent() { eventClipped = false; },
        spend,
    };
}
function extendBounds(bounds, fromKey, toKey, value) {
    bounds[fromKey] = Math.min(bounds[fromKey] ?? value, value);
    bounds[toKey] = Math.max(bounds[toKey] ?? value, value);
}
function matchExcerpt(text, maxChars, { position, length }) {
    if (!maxChars || text.length <= maxChars)
        return text;
    const lead = Math.max(0, Math.floor((maxChars - length) / 2));
    const start = Math.max(0, Math.min(position - lead, text.length - maxChars));
    const first = text.charCodeAt(start);
    const end = start + maxChars;
    const last = text.charCodeAt(end - 1);
    return detachString(text.slice(start + Number(first >= 0xdc00 && first <= 0xdfff), end - Number(last >= 0xd800 && last <= 0xdbff)));
}
function messageContent(message) {
    if (typeof message.content === "string")
        return message.content;
    if (typeof message.text === "string")
        return message.text;
    if (!Array.isArray(message.content))
        return;
    const parts = message.content.flatMap(value => {
        const block = record(value);
        return block && (block.type === "text" || block.type === "input_text" || block.type === "output_text")
            && typeof block.text === "string" ? [block.text] : [];
    });
    return parts.length ? parts.join("\n") : undefined;
}
/** Preserve whitespace; never fall back from a display override to the raw draft. */
function visibleText(event) {
    const message = event.type === "message" ? record(event.message) : undefined;
    if (!message || (message.role !== "user" && message.role !== "assistant") ||
        (message.role === "assistant" && message.channel === "analysis"))
        return;
    const display = message.role === "assistant" && Object.hasOwn(message, "openclawDisplayContent");
    const content = display ? messageContent({ content: message.openclawDisplayContent }) : messageContent(message);
    const text = content === undefined ? undefined : redactText(content);
    return { role: message.role, text, message };
}
function timestamp(value) {
    if (typeof value !== "number" && (typeof value !== "string" || !value.trim()))
        return;
    const numeric = Number(value);
    const parsed = typeof value === "string" && !Number.isFinite(numeric) ? Date.parse(value) : numeric;
    return Number.isFinite(parsed) ? parsed : undefined;
}
function eventTimestamp(event, createdAt) {
    return timestamp(event.timestamp) ?? timestamp(record(event.message)?.timestamp)
        ?? timestamp(createdAt) ?? 0;
}
function decodeCandidate(row) {
    const decoded = decodeStoredTranscriptRow(row);
    if (decoded.kind !== "ready")
        return;
    try {
        return decodeTranscriptEvent(decoded);
    }
    catch {
        return undefined;
    }
}
export function searchEventTranscripts(input, options) {
    const query = input.query.trim();
    if (!query)
        throw new Error("query must not be blank");
    const { since, until } = dateBounds(input);
    const maxChars = input.maxExcerptChars ?? defaults.defaultSnippetMaxChars;
    const yieldEvery = options?.yieldEveryRows ?? defaults.yieldEveryRows;
    const batchRows = options?.matchBatchRows ?? defaults.matchBatchRows;
    const { signal } = input;
    return asyncSnapshot(input, signal, async (db, columns) => {
        const env_3 = { stack: [], error: void 0, hasError: false };
        try {
            const index = "session_transcript_fts";
            if (!columns(index).has("text")) {
                return { status: "unavailable", reason: "session_transcript_fts_unavailable" };
            }
            const transcripts = new AgentTranscriptReader(db, input.databaseAgentId ?? input.agentId, undefined, columns);
            const eventColumns = columns("transcript_events");
            const payload = "e.event_json eventJson," + (eventColumns.has("event_zstd")
                ? "e.event_zstd compressed,e.event_utf8_bytes rawBytes" : "NULL compressed,NULL rawBytes");
            const hasRoleColumn = eventColumns.has("message_role");
            const roleFilter = hasRoleColumn ? (input.role ? " AND e.message_role=?" : " AND e.message_role IN ('user','assistant')") : "";
            const roleParams = hasRoleColumn && input.role ? [input.role] : [];
            const skipStart = performance.now();
            const hasCold = transcripts.hasColdArchives();
            const hasPendingContext = transcripts.hasPendingContext();
            const coldExpr = hasCold ? transcripts.coldSql("w.sessionId") : "0";
            const readyExpr = transcripts.currentProjectionSql("w.sessionId", { checkContext: hasPendingContext });
            const exceptions = authorizedWindows(input, columns, "(" + transcripts.exceptionalSessionIdsSql(hasPendingContext)
                + ") x CROSS JOIN session_windows w ON w.session_id=x.session_id");
            const skipped = db.prepare("SELECT COUNT(*) total, COUNT(*) FILTER (WHERE " + coldExpr + ") cold FROM ("
                + exceptions.sql + ") w").get(...exceptions.params);
            const matchStart = performance.now();
            const skipCountMs = matchStart - skipStart;
            const scratch = __addDisposableResource(env_3, new DatabaseSync(":memory:"), false);
            const matcher = transcriptMatcher(scratch, query);
            const activeJoin = " CROSS JOIN session_transcript_active_events a ON a.session_id=w.sessionId";
            const payloadJoin = " CROSS JOIN transcript_events e ON e.session_id=a.session_id AND e.seq=a.event_seq";
            // Redaction can reverse an exclusion. Ignore quoted NOTs, which are ordinary search terms.
            const ftsCandidateQuery = matcher.mode === "fts5"
                ? (!/(?<![\p{L}\p{N}\p{Co}_])NOT(?![\p{L}\p{N}\p{Co}_])/u.test(matcher.query.replace(/"(?:[^"]|"")*"/gu, " "))
                    ? matcher.query : undefined)
                : matcher.ftsPrefilter;
            let mainSql;
            let bindings;
            let hasProjectedId = false;
            if (ftsCandidateQuery !== undefined) {
                hasProjectedId = true;
                const map = columns("session_transcript_fts_rows");
                const mapped = map.has("id") && map.has("message_id");
                const source = mapped ? "m" : "f";
                const ftsJoin = mapped ? " CROSS JOIN session_transcript_fts_rows m ON m.id=f.rowid"
                    : map.has("fts_rowid") ? " CROSS JOIN session_transcript_fts_rows m ON m.fts_rowid=f.rowid AND m.session_id=f.session_id" : "";
                const { sql: matchedWindowsSql, params: matchedWindowsParams } = authorizedWindows(input, columns, "matched_sessions ms CROSS JOIN session_windows w ON w.session_id=ms.session_id");
                const identities = columns("transcript_event_identities");
                let tail;
                let identityCheck = "";
                if (identities.has("event_id") && identities.has("seq")) {
                    tail = " CROSS JOIN transcript_event_identities i ON i.session_id=p.session_id AND i.event_id=p.message_id"
                        + activeJoin + " AND a.event_seq=i.seq" + payloadJoin;
                }
                else {
                    tail = activeJoin + payloadJoin;
                    const nav = eventColumns.has("navigation_json") ? "CASE WHEN json_valid(e.navigation_json) "
                        + "THEN json_extract(e.navigation_json,'$.navigation.id') END," : "";
                    identityCheck = " AND p.message_id=COALESCE(" + nav
                        + "CASE WHEN json_valid(e.event_json) THEN trim(json_extract(e.event_json,'$.id')) END)";
                }
                mainSql = "WITH raw_matches AS MATERIALIZED (SELECT DISTINCT " + source + ".session_id," + source
                    + ".message_id FROM " + index + " f" + ftsJoin + " WHERE " + index + " MATCH ?),"
                    + "matched_sessions AS MATERIALIZED (SELECT DISTINCT session_id FROM raw_matches),"
                    + "ready_windows AS MATERIALIZED (SELECT w.* FROM (" + matchedWindowsSql + ") w "
                    + "WHERE NOT (" + coldExpr + ") AND (" + readyExpr + ")) "
                    + "SELECT w.sessionId,w.channel,w.chatType,w.displayName,a.event_seq seq," + payload
                    + ",e.created_at createdAt,p.message_id projectedId "
                    + "FROM raw_matches p CROSS JOIN ready_windows w ON w.sessionId=p.session_id"
                    + tail + " WHERE a.message_position IS NOT NULL" + roleFilter + identityCheck;
                bindings = [ftsCandidateQuery, ...matchedWindowsParams, ...roleParams];
            }
            else {
                const { sql: allWindowsSql, params: allWindowsParams } = authorizedWindows(input, columns);
                mainSql = "WITH ready_windows AS MATERIALIZED (SELECT w.* FROM (" + allWindowsSql + ") w "
                    + "WHERE NOT (" + coldExpr + ") AND (" + readyExpr + ")) "
                    + "SELECT w.sessionId,w.channel,w.chatType,w.displayName,a.event_seq seq," + payload
                    + ",e.created_at createdAt,NULL projectedId "
                    + "FROM ready_windows w" + activeJoin + payloadJoin
                    + " WHERE a.message_position IS NOT NULL" + roleFilter;
                bindings = [...allWindowsParams, ...roleParams];
            }
            const rows = db.prepare(mainSql);
            const candidates = [];
            let pending = [];
            let authorizedRawCount = 0, decodeVerifyMs = 0;
            // Matching is batched; scan order (and so candidate order) is unchanged.
            const flush = () => {
                if (!pending.length)
                    return;
                const decodeStart = options?.diagnostics ? performance.now() : 0;
                const matches = matcher.matchAll(pending.map(entry => entry.text));
                pending.forEach(({ time, ...entry }, index) => {
                    const match = matches[index];
                    if (!match)
                        return;
                    candidates.push({ ...entry, timestamp: time, score: matchScore(match, entry.text), match });
                });
                pending = [];
                if (options?.diagnostics)
                    decodeVerifyMs += performance.now() - decodeStart;
            };
            for (const row of rows.iterate(...bindings)) {
                // Cooperative yield: the same connection, snapshot and SQL functions stay open across the await.
                if (yieldEvery > 0 && authorizedRawCount > 0 && authorizedRawCount % yieldEvery === 0) {
                    signal?.throwIfAborted();
                    await nextTurn(undefined, { signal });
                }
                const decodeStart = options?.diagnostics ? performance.now() : 0;
                authorizedRawCount++;
                try {
                    const event = decodeCandidate(row);
                    if (!event)
                        continue;
                    const visible = visibleText(event);
                    const messageId = trimmed(event.id);
                    if (!visible?.text || !messageId || (input.role !== undefined && visible.role !== input.role))
                        continue;
                    if (hasProjectedId && row.projectedId !== messageId)
                        continue;
                    const time = eventTimestamp(event, row.createdAt);
                    if ((since !== undefined && time < since) || (until !== undefined && time > until))
                        continue;
                    pending.push({ sessionId: String(row.sessionId), seq: Number(row.seq), channel: row.channel, chatType: row.chatType,
                        displayName: row.displayName, messageId, role: visible.role, text: visible.text, time });
                }
                finally {
                    if (options?.diagnostics)
                        decodeVerifyMs += performance.now() - decodeStart;
                }
                if (batchRows > 0 && pending.length >= batchRows)
                    flush();
            }
            flush();
            signal?.throwIfAborted();
            // Raw candidates can contain redacted text. Only a trusted reader caller may opt in, never tool input.
            const diagnostics = options?.diagnostics ? {
                planKind: ftsCandidateQuery !== undefined ? "fts_prefilter" : "active_scan",
                skipCountMs, matchMs: performance.now() - matchStart - decodeVerifyMs, decodeVerifyMs,
                authorizedRawCount, visibleCount: candidates.length,
            } : undefined;
            const { page, totalMatched, hasMore } = scoreAndPageCandidates(candidates, input, (a, b) => (a.sessionId < b.sessionId ? 1 : a.sessionId > b.sessionId ? -1 : 0)
                || (a.messageId < b.messageId ? 1 : a.messageId > b.messageId ? -1 : 0));
            const hits = page.map(({ seq, messageId, text, match, channel, chatType: type, displayName, ...hit }) => ({
                ...hit, messageId: nullableText(messageId), snippet: matchExcerpt(text, maxChars, match),
                channel: nullableText(channel), chatType: chatType(type), displayName: nullableText(displayName),
            }));
            return { status: "ok", hits, totalMatched, hasMore, queryMode: matcher.mode,
                skipped: { cold: Number(skipped.cold), stale: Number(skipped.total) - Number(skipped.cold) },
                ...(diagnostics ? { diagnostics } : {}) };
        }
        catch (e_3) {
            env_3.error = e_3;
            env_3.hasError = true;
        }
        finally {
            __disposeResources(env_3);
        }
    });
}
function redactToolHeaders(value) {
    if (typeof value === "string")
        return redactHeaderText(value);
    if (Array.isArray(value)) {
        if (value.length === 2 && typeof value[0] === "string" && sensitiveHeader.test(value[0].trim())) {
            return [value[0], "[redacted]"];
        }
        return value.map(redactToolHeaders);
    }
    const object = record(value);
    if (!object)
        return value;
    const namedHeader = typeof object.name === "string" && sensitiveHeader.test(object.name.trim());
    return Object.fromEntries(Object.entries(object).map(([key, item]) => [
        key, sensitiveHeader.test(key.trim()) || (namedHeader && key === "value") ? "[redacted]" : redactToolHeaders(item),
    ]));
}
function redactJson(value) {
    return JSON.stringify(redactStructured(redactToolHeaders(value)), (_key, entry) => {
        const object = record(entry);
        return object ? Object.fromEntries(Object.entries(object).map(([key, item]) => [redactText(key), item])) : entry;
    });
}
function eventPayload(event, includeTools, spend) {
    const visible = visibleText(event);
    if (visible) {
        const { message, text, role } = visible;
        const toolCalls = [];
        if (includeTools && message.role === "assistant" && Array.isArray(message.content)) {
            for (const value of message.content) {
                const block = record(value);
                if (block?.type === "toolCall" && typeof block.name === "string") {
                    toolCalls.push({ toolName: block.name, args: block.arguments, toolCallId: block.id });
                }
            }
        }
        if (!text && !toolCalls.length)
            return;
        return {
            role, ...(text ? { text: spend(text) } : {}),
            ...(toolCalls.length ? { toolCalls: toolCalls.flatMap(call => {
                    const toolName = spend(redactText(call.toolName));
                    if (!toolName)
                        return [];
                    const args = call.args === undefined ? undefined : spend(redactJson(call.args));
                    return [{ toolName, ...(args === undefined ? {} : { args }),
                            ...(event.kind === "tool_call" && typeof call.toolCallId === "string" ? { toolCallId: redactText(call.toolCallId) } : {}) }];
                }) } : {}),
        };
    }
    const message = event.type === "message" ? record(event.message) : undefined;
    if (includeTools && message?.role === "toolResult") {
        const toolName = typeof message.toolName === "string" ? spend(redactText(message.toolName)) : undefined;
        const text = messageContent(message);
        return { role: "toolResult", toolName, ...(text ? { text: spend(redactText(text)) } : {}),
            ...(event.kind === "tool_result" && typeof message.toolCallId === "string" ? { toolCallId: redactText(message.toolCallId) } : {}) };
    }
}
/** The identity index avoids reading payloads just to locate an anchor, even for compressed rows. */
function anchorSequence(transcripts, columns, sessionId, id) {
    const { db } = transcripts;
    if (columns("transcript_event_identities").has("event_id")) {
        const row = db.prepare("SELECT a.event_seq seq FROM transcript_event_identities i JOIN session_transcript_active_events a "
            + "ON a.session_id=i.session_id AND a.event_seq=i.seq WHERE i.session_id=? AND i.event_id=? "
            + "AND a.message_position IS NOT NULL").get(sessionId, id);
        if (row)
            return { kind: "ready", seq: Number(row.seq) };
    }
    // Older host schemas without the identity index can locate a hot anchor from navigation or plain JSON.
    const payload = columns("transcript_events");
    const nav = payload.has("navigation_json") ? "e.navigation_json" : "NULL";
    const row = db.prepare("SELECT a.event_seq seq FROM session_transcript_active_events a JOIN transcript_events e "
        + "ON e.session_id=a.session_id AND e.seq=a.event_seq WHERE a.session_id=? AND a.message_position IS NOT NULL "
        + "AND (CASE WHEN json_valid(" + nav + ") THEN json_extract(" + nav + ",'$.navigation.id') END=? "
        + "OR CASE WHEN json_valid(e.event_json) THEN trim(json_extract(e.event_json,'$.id')) END=?) LIMIT 1").get(sessionId, id, id);
    if (row || !payload.has("event_zstd")) {
        return { kind: "ready", seq: row ? Number(row.seq) : undefined };
    }
    // Legacy compressed payloads may have no stored identity/navigation. Resolve only active message rows.
    let seq;
    for (const candidate of db.prepare("SELECT e.seq,e.event_zstd compressed,e.event_utf8_bytes rawBytes "
        + "FROM session_transcript_active_events a CROSS JOIN transcript_events e ON e.session_id=a.session_id AND e.seq=a.event_seq "
        + "WHERE a.session_id=? AND a.message_position IS NOT NULL AND e.event_json IS NULL "
        + "AND (CASE WHEN json_valid(" + nav + ") THEN json_extract(" + nav + ",'$.navigation.id') END) IS NULL").iterate(sessionId)) {
        const decoded = decodeStoredTranscriptRow(candidate);
        if (decoded.kind !== "ready")
            return { kind: decoded.kind };
        if (trimmed(decodeTranscriptEvent(decoded)?.id) === id) {
            seq = Number(candidate.seq);
            break;
        }
    }
    return { kind: "ready", seq };
}
export function readSessionEvents(input) {
    const { bySeq, byPosition, latest: latestMode } = validateReadSelector(input);
    return snapshot(input, (db, columns) => {
        const { sql, params } = authorizedWindows(input, columns);
        if (!db.prepare("SELECT 1 FROM (" + sql + ")").get(...params))
            return { status: "not_found" };
        const transcripts = new AgentTranscriptReader(db, input.databaseAgentId ?? input.agentId, undefined, columns);
        const { sessionId } = input;
        const limits = { maxBytes: 0, maxEvents: 0 };
        const active = " FROM session_transcript_active_events WHERE session_id=?";
        // Check cold/stale even if the anchor or requested range would otherwise be empty.
        const state = transcripts.forEachWindowEvent(sessionId, () => { }, { ...limits, maxActivePosition: -1 });
        if (state.kind !== "ready")
            return { status: state.kind };
        const totalActiveEvents = Number(db.prepare("SELECT COUNT(*) n" + active).get(sessionId)?.n);
        if (input.aroundMessageId !== undefined) {
            let anchor;
            try {
                anchor = anchorSequence(transcripts, columns, sessionId, input.aroundMessageId);
            }
            catch {
                return { status: "unreadable" };
            }
            if (anchor.kind !== "ready")
                return { status: anchor.kind };
            if (anchor.seq === undefined)
                return { status: "anchor_not_found" };
            const position = db.prepare("SELECT active_position,message_position" + active + " AND event_seq=?").get(sessionId, anchor.seq);
            if (typeof position?.message_position !== "number" || typeof position.active_position !== "number") {
                return { status: "stale" };
            }
            limits.anchorPosition = position.active_position;
            const radius = input.radius ?? defaults.defaultReadRadius;
            if (radius) {
                const start = db.prepare("SELECT active_position" + active + " AND message_position>=? ORDER BY message_position LIMIT 1")
                    .get(sessionId, Math.max(0, position.message_position - radius));
                const end = db.prepare("SELECT active_position" + active + " AND message_position<=? ORDER BY message_position DESC LIMIT 1")
                    .get(sessionId, Math.min(MAX, position.message_position + radius));
                limits.minActivePosition = Number(start?.active_position);
                limits.maxActivePosition = Number(end?.active_position);
            }
            else {
                limits.minActivePosition = limits.maxActivePosition = position.active_position;
            }
        }
        else if (bySeq) {
            limits.minSeq = input.fromSeq ?? 0;
            limits.maxSeq = input.toSeq;
        }
        else if (byPosition) {
            limits.minActivePosition = input.fromPosition;
            limits.maxActivePosition = input.toPosition;
            limits.newestFirst = input.fromPosition === undefined;
        }
        else {
            limits.newestFirst = true;
            limits.messagesOnly = input.includeTools !== true;
        }
        const maxEvents = input.maxEvents ?? defaults.defaultReadMaxEvents;
        const visibleBudget = latestMode && limits.messagesOnly;
        const countFrom = visibleBudget && columns("transcript_events").has("message_role")
            ? " FROM session_transcript_active_events a CROSS JOIN transcript_events e "
                + "ON e.session_id=a.session_id AND e.seq=a.event_seq WHERE a.session_id=? AND e.message_role IN ('user','assistant')"
            : active;
        const selected = Number(db.prepare("SELECT COUNT(*) n" + countFrom + " AND event_seq BETWEEN ? AND ? "
            + "AND active_position BETWEEN ? AND ?" + (limits.messagesOnly ? " AND message_position IS NOT NULL" : ""))
            .get(sessionId, limits.minSeq ?? 0, limits.maxSeq ?? MAX, limits.minActivePosition ?? 0, limits.maxActivePosition ?? MAX)?.n);
        limits.takeActiveEvents = visibleBudget ? 0 : maxEvents;
        const events = [];
        const latest = latestMode ? input.limit ?? defaults.defaultReadEvents : 0;
        const budget = createCharBudget(input.maxChars);
        const range = { fromSeq: null, toSeq: null };
        const activeRange = { fromPosition: null, toPosition: null };
        let visited = 0, invalid = false;
        const read = transcripts.forEachWindowEvent(sessionId, row => {
            let event;
            try {
                event = decodeTranscriptEvent(row);
            }
            catch {
                invalid = true;
                return false;
            }
            if (!event) {
                invalid = true;
                return false;
            }
            extendBounds(range, "fromSeq", "toSeq", row.seq);
            extendBounds(activeRange, "fromPosition", "toPosition", row.activePosition);
            visited++;
            budget.resetEvent();
            const payload = eventPayload(event, input.includeTools === true, budget.spend);
            if (payload)
                events.push({
                    seq: row.seq, activePosition: row.activePosition, messageId: nullableText(nonBlank(event.id)),
                    timestamp: eventTimestamp(event, row.createdAt), ...payload, ...(budget.eventClipped ? { truncated: true } : {}),
                });
            if (latest && events.length >= latest)
                return false;
            if (budget.exhausted) {
                if (visited < selected)
                    budget.markTruncated();
                return false;
            }
            if (visibleBudget && maxEvents && events.length >= maxEvents)
                return false;
        }, limits);
        if (invalid)
            return { status: "unreadable" };
        if (read.kind !== "ready")
            return { status: read.kind };
        if (visited < selected && (!latest || events.length < latest))
            budget.markTruncated();
        events.sort((a, b) => a.activePosition - b.activePosition);
        return { status: "ok", events, truncated: budget.truncated, range, activeRange, totalActiveEvents };
    });
}
async function withOodaEvents(input, run) {
    const env_4 = { stack: [], error: void 0, hasError: false };
    try {
        input.signal?.throwIfAborted();
        let source;
        try {
            source = await OodaTranscriptSource.open(input.transcriptSource);
        }
        catch {
            return { status: "unavailable", reason: "transcript_database_unavailable" };
        }
        const reader = __addDisposableResource(env_4, source, false);
        input.signal?.throwIfAborted();
        return await run(reader);
    }
    catch (e_4) {
        env_4.error = e_4;
        env_4.hasError = true;
    }
    finally {
        __disposeResources(env_4);
    }
}
function oodaWindowAllowed(input, branch) {
    const { session, conversation } = branch;
    return input.allowedChatTypes.includes(conversation.chatType) &&
        (!input.channel || input.channel.toLowerCase() === conversation.medium.toLowerCase()) &&
        (!input.chatType || input.chatType === conversation.chatType) &&
        (input.includeAutomation !== false || input.callerSessionId === session.sessionId ||
            (session.lane !== "cron" && session.lane !== "heartbeat" && session.lane !== "subagent")) &&
        (!input.conversationVisible || input.conversationVisible(conversation)) &&
        (!input.windowVisible || input.windowVisible(branch));
}
/** Durable sequences start at 1 and are contiguous until the host rewrites the branch. */
function oodaActiveCount({ rewriteGeneration, maxSeq }) {
    return rewriteGeneration === "0" || maxSeq === 0 ? maxSeq : null;
}
function oodaSessionView(branch) {
    const { session, conversation, rewriteGeneration, maxSeq } = branch;
    return {
        sessionId: session.sessionId, sessionKey: nullableText(session.sessionKey),
        displayName: nullableText(session.title ?? conversation.label), channel: nullableText(conversation.medium),
        chatType: conversation.chatType, accountId: nullableText(conversation.accountId), threadId: nullableText(conversation.threadId),
        conversationId: conversation.conversationId, startedAt: session.createdAt, updatedAt: session.updatedAt,
        activeEventCount: oodaActiveCount(branch), isCold: session.status === "archived", rewriteGeneration, maxSeq,
    };
}
const inDates = (time, { since, until }) => (since === undefined || time >= since) && (until === undefined || time <= until);
export function listOodaEventSessions(input) {
    const dates = dateBounds(input);
    const name = input.nameContains?.toLowerCase();
    return withOodaEvents(input, async (source) => {
        const rows = [];
        for (const session of source.listSessions()) {
            await nextTurn(undefined, { signal: input.signal });
            if (!inDates(session.updatedAt, dates))
                continue;
            const branch = source.branchMetadata(session.sessionId);
            if (!branch || !oodaWindowAllowed(input, branch) || !inDates(branch.session.updatedAt, dates))
                continue;
            const view = oodaSessionView(branch);
            if (!name || [view.displayName, view.sessionKey].some(field => field?.toLowerCase().includes(name)))
                rows.push(view);
        }
        rows.sort((a, b) => b.updatedAt - a.updatedAt || b.sessionId.localeCompare(a.sessionId));
        const offset = input.offset ?? 0, limit = input.limit ?? defaults.defaultSessionsLimit;
        const sessions = rows.slice(offset, limit ? offset + limit : undefined);
        return { status: "ok", sessions, total: rows.length, hasMore: offset + sessions.length < rows.length };
    });
}
export function searchOodaEventTranscripts(input, options) {
    const dates = dateBounds(input), query = input.query.trim();
    if (!query)
        throw new Error("query must not be blank");
    const maxExcerptChars = input.maxExcerptChars ?? defaults.defaultSnippetMaxChars;
    const batchRows = options?.matchBatchRows ?? defaults.matchBatchRows;
    return withOodaEvents(input, async (source) => {
        const env_5 = { stack: [], error: void 0, hasError: false };
        try {
            const scratch = __addDisposableResource(env_5, new DatabaseSync(":memory:"), false);
            const matcher = transcriptMatcher(scratch, query);
            const candidates = [];
            const ids = input.sessionId ? [input.sessionId] : source.listSessions().map(row => row.sessionId);
            let cold = 0, stale = 0;
            for (const id of ids) {
                await nextTurn(undefined, { signal: input.signal });
                const branch = source.branchMetadata(id);
                if (!branch || !oodaWindowAllowed(input, branch))
                    continue;
                if (branch.session.status === "archived") {
                    cold++;
                    continue;
                }
                const view = oodaSessionView(branch);
                const checkpoint = candidates.length;
                let pending = [];
                const flush = () => {
                    if (!pending.length)
                        return;
                    const matches = matcher.matchAll(pending.map(entry => entry.text));
                    pending.forEach(({ text, ...meta }, index) => {
                        const match = matches[index];
                        if (!match)
                            return;
                        candidates.push({
                            ...meta, score: matchScore(match, text), snippet: matchExcerpt(text, maxExcerptChars, match),
                        });
                    });
                    pending = [];
                };
                const result = await source.scanVisible(branch, event => {
                    if (!visibleOodaEvent(event) || (event.kind !== "user" && event.kind !== "assistant") ||
                        (input.role && input.role !== event.role) || !inDates(event.occurredAt, dates))
                        return;
                    const visible = visibleText(oodaMessageEvent(event));
                    if (!visible?.text)
                        return;
                    pending.push({
                        sessionId: id, messageId: nullableText(event.eventId), seq: event.seq, role: visible.role,
                        timestamp: event.occurredAt, observedAt: event.observedAt, channel: view.channel, chatType: view.chatType,
                        threadId: view.threadId, rewriteGeneration: view.rewriteGeneration, senderId: nullableText(event.senderId),
                        displayName: view.displayName, text: visible.text,
                    });
                    if (batchRows > 0 && pending.length >= batchRows)
                        flush();
                }, { signal: input.signal });
                if (result !== "ready") {
                    candidates.length = checkpoint;
                    stale++;
                }
                else
                    flush();
            }
            // Relevance and occurredAt aren't monotonic in durable sequence order; exact counts and top results need every page.
            const { page: hits, totalMatched, hasMore } = scoreAndPageCandidates(candidates, input, (a, b) => b.sessionId.localeCompare(a.sessionId));
            return { status: "ok", hits, totalMatched, hasMore, queryMode: matcher.mode, skipped: { cold, stale } };
        }
        catch (e_5) {
            env_5.error = e_5;
            env_5.hasError = true;
        }
        finally {
            __disposeResources(env_5);
        }
    });
}
class StaleOodaBranch extends Error {
}
/** The public reader lacks an upper bound or backwards cursor. In reverse, use bounded sequence intervals. */
async function* oodaBranchEvents(source, branch, input) {
    const from = Math.max(1, input.from ?? 1), to = Math.min(input.to ?? MAX, branch.maxSeq);
    const pageSize = Math.min(input.pageSize ?? Infinity, DEFAULTS.transcripts.oodaPageEvents);
    let next = input.reverse ? to : from;
    while (next >= from && next <= to) {
        input.signal?.throwIfAborted();
        const start = input.reverse ? Math.max(from, next - pageSize + 1) : next;
        const end = input.reverse ? next : to;
        const page = source.reader.readBranch(branch.session.sessionId, { fromSeq: start, limit: Math.min(pageSize, end - start + 1) });
        if (page?.rewriteGeneration !== branch.rewriteGeneration || page.session.status === "archived" || page.maxSeq < branch.maxSeq) {
            throw new StaleOodaBranch();
        }
        const events = page.events.filter(event => event.seq <= end);
        if (input.reverse)
            events.reverse();
        for (const event of events) {
            input.signal?.throwIfAborted();
            yield event;
        }
        const last = events.at(-1);
        if (!input.reverse && (!last || last.seq === to))
            break;
        next = input.reverse ? start - 1 : last.seq + 1;
        if (next >= from && next <= to)
            await nextTurn(undefined, { signal: input.signal });
    }
}
export function readOodaSessionEvents(input) {
    const { byPosition, around, latest } = validateReadSelector(input, { checkSingleBound: true });
    return withOodaEvents(input, async (source) => {
        const branch = source.branchMetadata(input.sessionId);
        if (!branch || !oodaWindowAllowed(input, branch))
            return { status: "not_found" };
        if (branch.session.status === "archived")
            return { status: "cold" };
        let start = input.fromPosition ?? 0, end = input.toPosition ?? MAX;
        const budget = createCharBudget(input.maxChars);
        let visited = 0;
        const maxEvents = (input.maxEvents ?? defaults.defaultReadMaxEvents) || Infinity;
        const limit = latest ? (input.limit ?? defaults.defaultReadEvents) || Infinity : Infinity;
        const visibleBudget = latest && input.includeTools !== true;
        const reverse = latest || (byPosition && input.fromPosition === undefined);
        const linearCount = oodaActiveCount(branch);
        let totalActiveEvents = linearCount;
        const events = [];
        const range = { fromSeq: null, toSeq: null };
        const activeRange = { fromPosition: null, toPosition: null };
        try {
            const scan = (bounds = {}) => oodaBranchEvents(source, branch, { ...bounds, signal: input.signal });
            if (around) {
                let position = 0, anchor;
                for await (const event of scan()) {
                    if (event.eventId === input.aroundMessageId && visibleOodaEvent(event)) {
                        anchor = position;
                        break;
                    }
                    position++;
                }
                if (anchor === undefined)
                    return { status: source.isCurrent(branch) ? "anchor_not_found" : "stale" };
                start = Math.max(0, anchor - (input.radius ?? defaults.defaultReadRadius));
                end = Math.min(MAX, anchor + (input.radius ?? defaults.defaultReadRadius));
            }
            // Only explicit positional navigation needs dense ordinals on a rewritten branch. Sequence/latest reads
            // must not walk the old prefix just to calculate them or the full count, which the SDK doesn't expose.
            const needsOrdinal = linearCount === null && (around || byPosition);
            const from = linearCount !== null ? Math.max(input.fromSeq ?? 1, start + 1) : input.fromSeq;
            let to = Math.min(input.toSeq ?? MAX, linearCount === null || end === MAX ? MAX : end + 1);
            let index = 0;
            if (reverse && needsOrdinal) {
                // Locate the requested end position, not the end of the entire branch.
                to = 0;
                for await (const event of scan()) {
                    to = event.seq;
                    if (event.seq === branch.maxSeq) {
                        totalActiveEvents = index + 1;
                        break;
                    }
                    if (index >= end)
                        break;
                    index++;
                }
            }
            for await (const event of scan({ from, to, reverse, pageSize: Math.min(maxEvents, limit) })) {
                const position = linearCount !== null ? event.seq - 1 : needsOrdinal ? index : null;
                index += reverse ? -1 : 1;
                if (position !== null) {
                    if (event.seq === branch.maxSeq)
                        totalActiveEvents = position + 1;
                    if ((!reverse && position > end) || (reverse && position < start))
                        break;
                    if (position < start || position > end)
                        continue;
                }
                if (budget.exhausted || (visibleBudget ? events.length : visited) >= maxEvents) {
                    budget.markTruncated();
                    break;
                }
                visited++;
                extendBounds(range, "fromSeq", "toSeq", event.seq);
                if (position !== null)
                    extendBounds(activeRange, "fromPosition", "toPosition", position);
                if (!visibleOodaEvent(event) || !["user", "assistant", "tool_call", "tool_result"].includes(event.kind))
                    continue;
                budget.resetEvent();
                const value = eventPayload(oodaMessageEvent(event), input.includeTools === true, budget.spend);
                if (value)
                    events.push({ ...value, ...(budget.eventClipped ? { truncated: true } : {}),
                        seq: event.seq, activePosition: position, messageId: nullableText(event.eventId), timestamp: event.occurredAt,
                        observedAt: event.observedAt, senderId: nullableText(event.senderId), kind: event.kind });
                if (events.length >= limit)
                    break;
            }
            input.signal?.throwIfAborted();
            if (!source.isCurrent(branch))
                return { status: "stale" };
        }
        catch (error) {
            if (error instanceof StaleOodaBranch)
                return { status: "stale" };
            throw error;
        }
        events.sort((a, b) => a.seq - b.seq);
        return { status: "ok", events, range, activeRange, truncated: budget.truncated, totalActiveEvents,
            chatType: branch.conversation.chatType, channel: branch.conversation.medium, threadId: branch.conversation.threadId,
            rewriteGeneration: branch.rewriteGeneration };
    });
}
