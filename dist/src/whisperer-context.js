import { DEFAULTS } from "./defaults.js";
export const MAX_SKILL_QUERY_CHARS = DEFAULTS.skillWhisperer.contextMaxChars;
// Leaves room for the longest decision question under a 32k state-plus-question limit.
/** Only visible user/assistant text; never system, tool, image, thinking, hidden analysis, or replaced drafts. */
export function messageText(message) {
    if (!message || typeof message !== "object" || !("role" in message) ||
        (message.role !== "user" && message.role !== "assistant"))
        return undefined;
    if (message.role === "assistant" && "channel" in message && message.channel === "analysis")
        return undefined;
    const source = message.role === "assistant" && Object.hasOwn(message, "openclawDisplayContent")
        ? message.openclawDisplayContent
        : "content" in message ? message.content : undefined;
    const text = typeof source === "string" ? source.trim() :
        Array.isArray(source) ? source.flatMap((part) => {
            return part && typeof part === "object" && "type" in part && part.type === "text" &&
                "text" in part && typeof part.text === "string" ? [part.text] : [];
        }).join("\n").trim() : "";
    return text ? { role: message.role, text } : undefined;
}
export function recentSkillMessages(messages, limit) {
    const history = [];
    for (let i = messages.length - 1; i >= 0 && history.length < limit; i--) {
        const parsed = messageText(messages[i]);
        if (parsed)
            history.push(parsed);
    }
    return history.reverse();
}
export function buildSkillWhispererQuery(prompt, history) {
    return [...history.map(message => `${message.role}: ${message.text}`), `user: ${prompt.trim()}`]
        .join("\n\n").slice(-MAX_SKILL_QUERY_CHARS);
}
/** Collect whole recent entries from newest to oldest within a token budget, returning oldest first. */
export function takeRecentWithinTokens(items, options) {
    const { maxTokens, estimateTokens, transform } = options;
    const maxItems = options.maxItems ?? Infinity;
    let usedTokens = options.usedTokens;
    const kept = [];
    const start = Math.min(options.endIndex ?? items.length - 1, items.length - 1);
    for (let i = start; i >= 0 && kept.length < maxItems; i--) {
        const item = transform ? transform(items[i]) : items[i];
        if (item === undefined)
            continue;
        const cost = estimateTokens(item) + 1;
        if (usedTokens + cost > maxTokens)
            break;
        kept.push(item);
        usedTokens += cost;
    }
    return { items: kept.reverse(), usedTokens };
}
