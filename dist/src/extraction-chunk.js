import { DEFAULTS } from "./defaults.js";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { EXTRACTION_INPUT_LIMIT, EXTRACTION_INPUT_TARGET, extractionInputTokens, extractionMessageBytes, extractionMessageTokens, extractionOverhead, extractionValidationTranscriptBudget } from "./extraction-model.js";
import { bindExtractionPageReader } from "./extraction-source.js";
import { jsonHash } from "./json-hash.js";
const PREFIX = "unblock-extraction:v1:";
const bookmarkSchema = Type.Object({ before: Type.Union([Type.Null(), Type.String()]), fence: Type.String(),
    index: Type.Integer({ minimum: 0 }), offset: Type.Integer({ minimum: 0 }), id: Type.String(), hash: Type.String() });
function fragment(message, start, end) {
    const sourceMessageId = message.sourceMessageId ?? message.id, offset = (message.textOffset ?? 0) + start;
    return { ...message, sourceMessageId, textOffset: offset,
        id: `extraction-fragment:${JSON.stringify([sourceMessageId, offset, (message.textOffset ?? 0) + end])}`,
        text: message.text.slice(start, end) };
}
// Never split a UTF-16 surrogate pair; quotes remain exact substrings of the source.
function boundary(text, end) {
    return end > 0 && end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1]) && /[\uDC00-\uDFFF]/u.test(text[end]) ? end - 1 : end;
}
function prefixThatFits(message, offset, tokens, bytes) {
    // Each UTF-16 code unit costs at least one JSON byte. Allow one extra
    // for boundary() to round down over a surrogate pair.
    const probeEnd = offset + bytes + 1;
    let low = offset, high = message.text.length;
    while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        // Keep the original search path: BPE counts can dip at a merge boundary.
        if (mid > probeEnd) {
            high = mid - 1;
            continue;
        }
        const part = fragment(message, offset, boundary(message.text, mid));
        if (extractionMessageBytes(part) <= bytes && extractionMessageTokens(part) <= tokens)
            low = mid;
        else
            high = mid - 1;
    }
    const end = boundary(message.text, low);
    if (end <= offset)
        throw new Error("No room for extraction message");
    return end;
}
const cachedMessageBytes = new WeakMap();
const cachedMessageTokens = new WeakMap();
function memoizedMessageBytes(message) {
    let value = cachedMessageBytes.get(message);
    if (value === undefined) {
        value = extractionMessageBytes(message);
        cachedMessageBytes.set(message, value);
    }
    return value;
}
function memoizedMessageTokens(message) {
    let value = cachedMessageTokens.get(message);
    if (value === undefined) {
        value = extractionMessageTokens(message);
        cachedMessageTokens.set(message, value);
    }
    return value;
}
export function extractionHistory(messages, count) {
    if (!count)
        return [];
    const kept = [];
    let remaining = DEFAULTS.extraction.historyTokenBudget;
    // Give history the same share of the validation byte budget as of the input token budget.
    let remainingBytes = Math.floor(extractionValidationTranscriptBudget() * remaining / EXTRACTION_INPUT_LIMIT);
    for (const message of messages.slice(-count).reverse()) {
        const bytes = memoizedMessageBytes(message);
        const tokens = bytes <= remainingBytes ? memoizedMessageTokens(message) : Infinity;
        if (tokens <= remaining) {
            kept.unshift(message);
            remaining -= tokens;
            remainingBytes -= bytes;
            continue;
        }
        if (!kept.length) {
            // Keep the tail of a very large message as overlap, rather than dropping it.
            const probeStart = message.text.length - remainingBytes;
            let low = 0, high = message.text.length;
            while (low < high) {
                const mid = Math.floor((low + high) / 2);
                if (mid < probeStart) {
                    low = mid + 1;
                    continue;
                }
                const part = fragment(message, boundary(message.text, mid), message.text.length);
                if (extractionMessageBytes(part) <= remainingBytes && extractionMessageTokens(part) <= remaining)
                    high = mid;
                else
                    low = mid + 1;
            }
            const start = low < message.text.length && boundary(message.text, low) !== low ? low + 1 : low;
            if (start < message.text.length)
                kept.unshift(fragment(message, start, message.text.length));
        }
        break;
    }
    return kept;
}
/**
 * The host cursor that fences a stored checkpoint cursor: the bookmark's page fence, or the cursor itself.
 * Undefined for a malformed bookmark, which callers must treat as a source reset.
 */
export function checkpointFence(cursor) {
    return cursor.startsWith(PREFIX) ? decodeBookmark(cursor)?.fence : cursor;
}
/** A persisted `PREFIX` bookmark, or undefined when its payload is malformed (a source reset). */
function decodeBookmark(cursor) {
    try {
        const parsed = JSON.parse(cursor.slice(PREFIX.length));
        return Value.Check(bookmarkSchema, parsed) ? parsed : undefined;
    }
    catch {
        return undefined;
    }
}
/** SDK pages are transport only. A chunk always belongs to exactly one session. */
export async function readExtractionChunk(params) {
    const fetchPage = "fetchPage" in params ? params.fetchPage : bindExtractionPageReader(params);
    let resume;
    if (params.cursor?.startsWith(PREFIX)) {
        resume = decodeBookmark(params.cursor);
        if (!resume)
            return { kind: "reset", cursor: null };
        const check = await fetchPage(resume.fence);
        if (check.kind !== "page")
            return check;
    }
    const startingFence = resume?.fence;
    let cursor = resume ? resume.before : params.cursor;
    const messages = [...params.context];
    let tokens = extractionOverhead() + messages.reduce((n, m) => n + memoizedMessageTokens(m), 0);
    let bytes = messages.reduce((n, m) => n + memoizedMessageBytes(m), 0);
    const byteLimit = extractionValidationTranscriptBudget();
    let entryCount = 0;
    const newIds = [];
    for (;;) {
        const before = cursor;
        const page = await fetchPage(before);
        if (page.kind !== "page")
            return page;
        if ((page.entryCount && page.cursor === before) || (!page.entryCount && page.hasMore))
            throw new Error("Transcript reader made no progress");
        if (resume) {
            const target = page.messages[resume.index];
            if (!target ||
                target.id !== resume.id ||
                jsonHash(target) !== resume.hash ||
                resume.offset >= target.text.length ||
                (resume.offset > 0 && boundary(target.text, resume.offset) !== resume.offset)) {
                return { kind: "reset", cursor: null };
            }
        }
        entryCount += page.entryCount;
        const finish = (index, offset = 0) => {
            const next = page.messages[index];
            return { kind: "page", messages, newIds, entryCount, fence: startingFence ?? page.cursor,
                exhausted: !next && !page.hasMore,
                cursor: next ? PREFIX + JSON.stringify({ before, fence: page.cursor, index, offset, id: next.id, hash: jsonHash(next) }) : page.cursor };
        };
        for (let i = resume?.index ?? 0; i < page.messages.length; i++) {
            const message = page.messages[i];
            const offset = i === resume?.index ? resume.offset : 0;
            if (offset >= message.text.length)
                throw new Error("Invalid extraction text offset");
            const candidate = offset ? fragment(message, offset, message.text.length) : message;
            const byteCost = memoizedMessageBytes(candidate);
            const cost = bytes + byteCost <= byteLimit ? memoizedMessageTokens(candidate) : Infinity;
            if (tokens + cost > EXTRACTION_INPUT_LIMIT) {
                if (newIds.length)
                    return finish(i, offset);
                const end = prefixThatFits(message, offset, EXTRACTION_INPUT_TARGET - tokens, byteLimit - bytes);
                const part = fragment(message, offset, end);
                messages.push(part);
                newIds.push(part.id);
                return finish(i, end);
            }
            messages.push(candidate);
            newIds.push(candidate.id);
            tokens += cost;
            bytes += byteCost;
            if (tokens >= EXTRACTION_INPUT_TARGET)
                return finish(i + 1);
        }
        resume = undefined;
        cursor = page.cursor;
        if (!page.hasMore)
            return finish(page.messages.length);
    }
}
export async function prepareExtractionChunk(input, fetchPage) {
    const page = await readExtractionChunk({ cursor: input.cursor, context: extractionHistory(input.context, input.historyMessages), fetchPage });
    if (page.kind !== "page")
        return page;
    const fresh = new Set(page.newIds);
    const newIds = page.messages.filter(m => fresh.has(m.id) && m.timestamp >= input.since).map(m => m.id);
    return { ...page, eligibleIds: newIds, context: extractionHistory(page.messages, input.historyMessages),
        inputTokens: newIds.length ? extractionInputTokens(page.messages, newIds) : 0 };
}
