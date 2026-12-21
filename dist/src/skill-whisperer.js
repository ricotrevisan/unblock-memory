import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { HOST_PROMPT_HOOK_TIMEOUT_MS } from "./config.js";
import { DEFAULTS } from "./defaults.js";
import { readSkillCatalogEntry, skillCatalogRevision } from "./manager.js";
import { scoreSkillCatalog } from "./decision-ranking.js";
import { decisionErrorFields, decisionStageDeadline, isDecisionTimeout, resolveDecisionCredential, DecisionRequestError } from "./decision-client.js";
import { buildSkillWhispererQuery, MAX_SKILL_QUERY_CHARS, recentSkillMessages } from "./whisperer-context.js";
import { SkillSessionStore } from "./skill-session-store.js";
import { abortable } from "./abortable.js";
import { redactSecrets } from "./expectations-store.js";
import { isRecord, nonBlank, record } from "./guards.js";
import { stripInjectedUserScaffolding } from "./response-text.js";
import { classifySyntheticInput } from "./synthetic-input.js";
import { matchesEndedSession } from "./whisperer-admission.js";
import { guardReplayFinalize, hasWhispererTrigger, trustedWhispererOrigin, whispererChatType, whispererSurface, withFinalize, } from "./whisperer-prompt.js";
const settings = DEFAULTS.skillWhisperer;
// Tracker sizes; `0` = unlimited.
const MAX_SESSIONS = settings.maxTrackedSessions || Number.POSITIVE_INFINITY;
const MAX_SEEN_RUNS = settings.maxRunsPerSession || Number.POSITIVE_INFINITY;
const MAX_ENDED_SESSIONS = settings.maxEndedSessions || Number.POSITIVE_INFINITY;
const MAX_ACTIVE_SKILLS = settings.maxActiveSkillsPerSession || Number.POSITIVE_INFINITY;
const DAY_MS = 86_400_000;
const RETENTION_MS = (settings.sessionRetentionDays || Infinity) * DAY_MS;
const RETENTION_TOUCH_MS = Math.min(60 * 60 * 1000, RETENTION_MS / 2);
export const SKILL_WHISPERER_TIMEOUT_MS = settings.timeoutMs;
/**
 * Secret-redacted trailing `max` characters of `text`. The WHOLE text is redacted (`redactSecrets` is linear-time) before
 * the bound is applied, so a slice can never cut a secret (or its `password=` key) away from the text that identifies it.
 * Only an operator-set `skillWhisperer.maxRedactionChars` (default `0` = unlimited) omits a larger input, fail-closed.
 */
function redactedTail(text, max) {
    const limit = settings.maxRedactionChars;
    if (max <= 0 || (limit > 0 && text.length > limit))
        return "";
    return redactSecrets(text).slice(-max);
}
function safeIdentifier(value) {
    return typeof value === "string" && /^[\w.-]{1,64}$/u.test(value) ? value : undefined;
}
function routingErrorSummary(error) {
    const { code: directCode, status: directStatus } = decisionErrorFields(error);
    if (error instanceof DecisionRequestError)
        return directStatus === undefined ? directCode ?? "unknown error" : `${directCode} (HTTP ${directStatus})`;
    // Log structured error class and machine-readable cause code only; raw exception messages can echo model output or prompt text.
    const fields = record(error);
    const name = error instanceof Error ? safeIdentifier(error.name) : undefined;
    const code = directCode ?? decisionErrorFields(fields?.cause).code;
    const status = directStatus ?? (typeof fields?.status === "number" ? fields.status : typeof fields?.statusCode === "number" ? fields.statusCode : undefined);
    const parts = [name, code && `code=${code}`, status !== undefined && `HTTP ${status}`].filter(Boolean);
    return parts.length ? parts.join(" ") : "unknown error";
}
/** What the live skill router sees: the redacted current request plus as much redacted visible history as fits. */
function decisionConversation(prompt, messages, senderId) {
    const cleanedPrompt = stripInjectedUserScaffolding(prompt, senderId);
    const currentRequest = redactedTail(cleanedPrompt.trim(), MAX_SKILL_QUERY_CHARS);
    let remaining = MAX_SKILL_QUERY_CHARS - currentRequest.length;
    const history = [];
    // The host (e.g. OODA) can include the current user message at the tail of `messages`; do not send it twice.
    let last = messages.length - 1;
    if (last >= 0 && messages[last].role === "user" && stripInjectedUserScaffolding(messages[last].text, senderId).trim() === cleanedPrompt.trim()) {
        last--;
    }
    for (let i = last; i >= 0 && remaining > 0; i--) {
        const message = messages[i];
        const raw = message.role === "user" ? stripInjectedUserScaffolding(message.text, senderId) : message.text;
        const content = redactedTail(raw, remaining);
        history.unshift({ role: message.role, content });
        remaining -= content.length;
    }
    return { currentRequest, history };
}
/**
 * The request the router judges, as recorded for offline replay: exactly the redacted, bounded `currentRequest` the scorer
 * receives (see {@link decisionConversation}). Blank = not recorded.
 */
function routedRequestText(prompt, senderId) {
    const text = redactedTail(stripInjectedUserScaffolding(prompt, senderId).trim(), MAX_SKILL_QUERY_CHARS).trim();
    return text || undefined;
}
function readPath(params) {
    for (const value of [params.path, params.file_path, params.filePath]) {
        if (typeof value === "string" && basename(value).toLowerCase() === "skill.md")
            return value;
    }
}
function readSkillName(params) {
    const value = params.name;
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
function sessionScope(context) {
    return context.sessionId || context.sessionKey;
}
function sessionKey(agentId, scope, ephemeral = false) {
    return JSON.stringify([agentId, scope, ephemeral]);
}
function isEphemeral(surface) {
    return surface === "cron" || surface === "heartbeat";
}
function escapeXml(text) {
    return text.replace(/[^\u{9}\u{A}\u{D}\u{20}-\u{D7FF}\u{E000}-\u{FFFD}\u{10000}-\u{10FFFF}]/gu, "")
        .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
function attribute(text) {
    return escapeXml(text).replaceAll('"', "&quot;");
}
function descriptionWithin(text, escapedBudget) {
    let end = 0;
    let escapedChars = 0;
    for (const char of text) {
        escapedChars += escapeXml(char).length;
        if (end + char.length > settings.maxDescriptionChars || escapedChars > escapedBudget)
            break;
        end += char.length;
    }
    if (end === text.length)
        return escapeXml(text);
    if (escapedBudget < 1)
        return "";
    if (end === settings.maxDescriptionChars || escapedChars > escapedBudget) {
        // Leave room for the ellipsis without cutting a Unicode character or an XML entity.
        end -= [...text.slice(0, end)].at(-1)?.length ?? 0;
    }
    let prefix = text.slice(0, end).trimEnd();
    const wordBoundary = prefix.lastIndexOf(" ");
    if (wordBoundary > prefix.length * 0.85 && text[end] !== " ")
        prefix = prefix.slice(0, wordBoundary);
    return `${escapeXml(prefix)}…`;
}
function inActivationOrder(entries) {
    return entries.toSorted((a, b) => a.addedAtMs - b.addedAtMs ||
        (a.canonicalPath < b.canonicalPath ? -1 : a.canonicalPath > b.canonicalPath ? 1 : 0));
}
// Separate admissions append even when the clock repeats a millisecond or moves backward.
function nextAddedAt(entries, now) {
    for (const entry of entries)
        now = Math.max(now, entry.addedAtMs + 1);
    return now;
}
function mergeCompactedSkills(inherited, successor) {
    const merged = new Map();
    for (const entry of inherited)
        if (!merged.has(entry.canonicalPath))
            merged.set(entry.canonicalPath, entry);
    let addedAtMs = nextAddedAt(merged.values(), Date.now());
    for (const entry of inActivationOrder([...successor])) {
        if (!merged.has(entry.canonicalPath))
            merged.set(entry.canonicalPath, { ...entry, addedAtMs: addedAtMs++ });
    }
    return [...merged.values()].slice(0, MAX_ACTIVE_SKILLS);
}
function renderSkills(entries, maxChars, emitted) {
    const header = "<skills>\nRelevant skills for this conversation (load SKILL.md via skills_read or read before following a skill's instructions):\n";
    const footer = "</skills>";
    let block = header;
    for (const entry of inActivationOrder(entries)) {
        const open = `- <skill name="${attribute(entry.name)}" path="${attribute(entry.canonicalPath)}">`;
        const close = "</skill>\n";
        const remaining = maxChars - block.length - open.length - close.length - footer.length;
        if (remaining < 0)
            break;
        const description = entry.description.replace(/\s+/gu, " ").trim();
        const text = descriptionWithin(description, block === header ? remaining : Infinity);
        if (text.length > remaining)
            break;
        block += open + text + close;
        emitted?.push(entry.canonicalPath);
    }
    return block === header ? undefined : block + footer;
}
/** Fingerprint the effective routing settings; the legacy cooldown no longer affects routing.
 * @public For callers assigning experiment recipes.
 */
export function skillRecipeHash(config) {
    const { enabled, historyMessages, minScore } = config;
    return createHash("sha256").update(JSON.stringify(["skill_whisperer", enabled, historyMessages, minScore])).digest("hex");
}
export function registerSkillWhisperer(api, runtime, config, decisionModel, diagnostics, recallLedger, syntheticInput) {
    if (!config.enabled)
        return;
    const recipeHash = nonBlank(recallLedger?.recipeHash) ?? "default";
    // Resolved `skillWhisperer` limits; `0` is unlimited (and `timeoutMs: 0` inherits the host prompt-hook deadline).
    const unlimited = (value, fallback) => (value ?? fallback) || Number.POSITIVE_INFINITY;
    const limits = {
        maxCandidates: unlimited(config.maxCandidates, settings.maxCandidates),
        maxDirectCatalogSkills: unlimited(config.maxDirectCatalogSkills, settings.maxDirectCatalogSkills),
        maxMatchesPerTurn: unlimited(config.maxMatchesPerTurn, settings.maxMatchesPerTurn),
        maxInjectedChars: unlimited(config.maxInjectedChars, settings.maxInjectedChars),
        timeoutMs: config.timeoutMs ?? SKILL_WHISPERER_TIMEOUT_MS,
    };
    const hooks = api.config?.plugins?.entries?.["unblock-memory"]?.hooks;
    const hostDeadlineMs = Math.min(hooks?.timeouts?.before_prompt_build || hooks?.timeoutMs || HOST_PROMPT_HOOK_TIMEOUT_MS, 2_147_483_647);
    const sessions = new Map();
    const ended = new Map();
    const stores = new Map();
    const persistedUse = new WeakMap();
    let stopped = false;
    const paramsFor = (agentId) => ({ cfg: api.config, agentId });
    const recordSkillEvent = (event) => {
        if (!recallLedger)
            return;
        try {
            recallLedger.writer.enqueue(recallLedger.dbPathForAgent(event.record.agentId), event);
        }
        catch {
            api.logger.warn("unblock-memory could not enqueue skill telemetry");
        }
    };
    const storeFor = (agentId, existingOnly = false) => {
        const path = runtime.memoryDatabasePath?.(agentId);
        if (!path)
            return;
        let entry = stores.get(path);
        if (!entry) {
            if (existingOnly && !existsSync(path))
                return;
            entry = { store: new SkillSessionStore(path), prunedAt: -Infinity };
            stores.set(path, entry);
        }
        const now = Date.now();
        if (Number.isFinite(RETENTION_MS) && now - entry.prunedAt >= DAY_MS) {
            entry.store.pruneExpired(now - RETENTION_MS - RETENTION_TOUCH_MS);
            entry.prunedAt = now;
        }
        return entry.store;
    };
    const stateFor = (key, agentId, scope, identity) => {
        let state = sessions.get(key);
        if (state)
            sessions.delete(key);
        else {
            if (sessions.size >= MAX_SESSIONS) {
                const oldest = sessions.keys().next().value;
                sessions.get(oldest)?.lifetime.abort();
                sessions.delete(oldest);
            }
            state = { agentId, scope, turn: 0, seenRuns: ended.get(key) ?? new Set(), lifetime: new AbortController() };
            ended.delete(key);
        }
        state.sessionId ??= identity.sessionId;
        state.sessionKey ??= identity.sessionKey;
        sessions.set(key, state);
        return state;
    };
    const hydrate = (state, store) => {
        if (!state.skills) {
            const entries = store?.list(state.scope) ?? [];
            state.skills = new Map(entries.map(entry => [entry.canonicalPath, entry]));
            for (const entry of entries)
                state.turn = Math.max(state.turn, entry.addedTurn);
        }
        return state.skills;
    };
    const catalogFor = (params, entries) => {
        const catalog = new Map();
        for (const entry of entries) {
            // Cached catalog entries already carry their validated realpath: no per-skill realpath/stat/glob per turn.
            const path = entry.canonicalPath ?? runtime.resolveSkillPath(params, entry.path);
            if (path && !catalog.has(path))
                catalog.set(path, entry);
        }
        return catalog;
    };
    const activeSkills = (state, params, catalog) => {
        const cutoff = Date.now() - RETENTION_MS;
        return [...state.skills?.values() ?? []].flatMap(entry => {
            const live = catalog?.get(entry.canonicalPath);
            // A catalog's lexical path may be a configured symlink to the canonical file.
            const canonical = live?.canonicalPath ?? runtime.resolveSkillPath(params, live?.path ?? entry.canonicalPath);
            // A hydrated timestamp can lag the last actual use by one interval. In-memory touches know the exact time.
            const grace = persistedUse.has(entry) ? 0 : RETENTION_TOUCH_MS;
            if (entry.lastUsedAtMs < cutoff - grace || canonical !== entry.canonicalPath)
                return [];
            return [live ? { ...entry, name: live.name, description: live.description } : entry];
        });
    };
    const prune = (state, entries, store) => {
        if (!state.skills || state.skills.size === entries.length)
            return;
        const valid = new Set(entries.map(entry => entry.canonicalPath));
        store?.pruneMissing(state.scope, valid);
        for (const path of state.skills.keys())
            if (!valid.has(path))
                state.skills.delete(path);
    };
    const save = (state, entries, store) => {
        if (!entries.length)
            return;
        store?.upsert(state.scope, entries);
        for (const entry of entries) {
            persistedUse.set(entry, entry.lastUsedAtMs);
            state.skills?.set(entry.canonicalPath, entry);
        }
    };
    const retireRun = (state) => {
        state.controller?.abort();
        if (state.lastRunId) {
            state.seenRuns.add(state.lastRunId);
            if (state.seenRuns.size > MAX_SEEN_RUNS)
                state.seenRuns.delete(state.seenRuns.values().next().value);
        }
        state.lastRunId = undefined;
        state.result = undefined;
    };
    const beforePrompt = async (event, context, surface, credential) => {
        const { agentId, runId } = context;
        const hostContext = context;
        const hostSignal = hostContext.abortSignal instanceof AbortSignal ? hostContext.abortSignal : undefined;
        const scope = sessionScope(context);
        if (stopped || !hasWhispererTrigger(context.trigger, surface) || !scope || !runId || !agentId)
            return;
        const ephemeral = isEphemeral(surface);
        const key = sessionKey(agentId, scope, ephemeral);
        if (ended.get(key)?.has(runId))
            return;
        const state = stateFor(key, agentId, scope, context);
        if (state.lastRunId === runId) {
            const result = await state.result;
            if (!result || state.lastRunId !== runId || state.lifetime.signal.aborted || hostSignal?.aborted)
                return;
            return guardReplayFinalize(result, hostSignal);
        }
        if (state.seenRuns.has(runId))
            return;
        const { provider, accountId, senderId } = trustedWhispererOrigin(hostContext);
        // Classify before allocating deadline timers so pure empty control prompts never leak active handles,
        // while keeping opted-in subagents (`[Subagent Context]`) and real work envelopes eligible.
        if (typeof event.prompt === "string") {
            const cleaned = stripInjectedUserScaffolding(event.prompt, senderId).trim();
            if (cleaned) {
                const classifiedPrompt = classifySyntheticInput({ text: cleaned, role: "user" }, syntheticInput);
                const pureControl = classifiedPrompt.action === "skip" &&
                    (classifiedPrompt.reason === "exact_alias" || classifiedPrompt.reason === "empty_envelope");
                const unrequestedAutomation = (classifiedPrompt.family === "cron_wrapper" || classifiedPrompt.family === "heartbeat_control") &&
                    surface !== "cron" && surface !== "heartbeat";
                if (pureControl || unrequestedAutomation)
                    return;
            }
        }
        retireRun(state);
        if (ephemeral)
            state.skills = new Map();
        state.lastRunId = runId;
        const controller = new AbortController();
        state.controller = controller;
        // `timeoutMs: 0` inherits the host deadline: its abort signal when passed, else its configured hook timeout.
        const budgetMs = limits.timeoutMs || (hostSignal ? 0 : hostDeadlineMs);
        const routingBudgetMs = budgetMs || hostDeadlineMs;
        const deadlineAt = performance.now() + routingBudgetMs;
        const deadline = new AbortController();
        const timer = budgetMs
            ? setTimeout(() => deadline.abort(new DOMException("Skill deadline", "TimeoutError")), budgetMs)
            : undefined;
        const signal = AbortSignal.any([controller.signal, state.lifetime.signal, deadline.signal, ...(hostSignal ? [hostSignal] : [])]);
        const judgment = decisionStageDeadline(signal, routingBudgetMs);
        // Each Decisions request gets what is left of the run, never more than the SDK's 60 s per-request ceiling.
        const requestTimeoutMs = () => Math.max(1, Math.ceil(Math.min(budgetMs ? deadlineAt - performance.now() : decisionModel.timeoutMs || Infinity, DEFAULTS.decisionModel.unboundedTimeoutMs)));
        const ownsRun = () => !controller.signal.aborted && sessions.get(key) === state && state.lastRunId === runId;
        const params = paramsFor(agentId);
        let catalog;
        let store;
        const diagnose = (outcome) => diagnostics?.record(agentId, "skill", outcome);
        const started = performance.now();
        const emitted = [];
        const chatType = whispererChatType(hostContext);
        // The sender identity lets person erasure reach this row directly (no recall query need exist for the run). A turn
        // without one could never be erased by person, so its request text is recorded only in a KNOWN shared scope
        // (channel/group); a direct or unknown-scope turn (e.g. a custom `session.mainKey` like `agent:main:inbox`) is not.
        const requestText = recallLedger && typeof event.prompt === "string" && ((provider && senderId) || chatType === "channel" || chatType === "group")
            ? routedRequestText(event.prompt, senderId) : undefined;
        const route = recallLedger && {
            agentId, sessionId: context.sessionId, sessionKey: context.sessionKey, runId,
            ...(provider ? { provider } : {}), ...(accountId ? { accountId } : {}), ...(senderId ? { senderId } : {}),
            ...(requestText ? { requestText } : {}), ...(chatType ? { chatType } : {}),
            // A missing run id must never collapse distinct routing events onto one key.
            eventKey: JSON.stringify([agentId, scope, nonBlank(runId) ?? randomUUID()]), createdAtMs: Date.now(),
            recipeHash, surface: surface ?? whispererSurface(context), mode: "fallback",
            candidateCount: 0, scores: [], emitted, fresh: [], outcome: "no_candidates",
        };
        let routeRecorded = false;
        const flushRoute = () => {
            if (!route || routeRecorded)
                return;
            routeRecorded = true;
            route.elapsedMs = performance.now() - started;
            recordSkillEvent({ kind: "skill_routing", record: route });
        };
        let deferCommit = false;
        const emit = (entries, additions = [], renderedOut, commitState) => {
            const rendered = renderedOut ?? [];
            const block = renderedOut ? renderSkills(entries, limits.maxInjectedChars) : renderSkills(entries, limits.maxInjectedChars, rendered);
            if (!block) {
                commitState?.();
                return;
            }
            const outcome = additions.length ? "emitted" : "active_reused";
            const result = { appendContext: block };
            let committed = false;
            const commitDelivery = () => {
                if (committed)
                    return;
                committed = true;
                commitState?.();
                if (route) {
                    emitted.push(...rendered);
                    route.fresh = additions.map(entry => entry.canonicalPath).filter(path => rendered.includes(path));
                }
                state.rendered ??= new Set();
                for (const path of rendered)
                    state.rendered.add(path);
                diagnose(outcome);
                if (route && (route.outcome === "no_candidates" || route.outcome === "rejected"))
                    route.outcome = outcome;
                flushRoute();
            };
            // When invoked via the combined whisperer prompt (`surface` set), defer persistence & telemetry until `finalize()`
            // admits the block, so an aggregate cap drop never leaves phantom pins, touches, or false `wasWhispered` attribution.
            if (!surface) {
                commitDelivery();
            }
            else {
                deferCommit = true;
            }
            return withFinalize(result, () => {
                if (!ownsRun() || state.lifetime.signal.aborted || signal.aborted) {
                    flushRoute();
                    return undefined;
                }
                commitDelivery();
                return result;
            }, () => {
                if (route && !routeRecorded) {
                    if (route.outcome === "no_candidates")
                        route.outcome = "rejected";
                    flushRoute();
                }
            });
        };
        const finish = (entries, additions = []) => {
            const now = Date.now();
            const combined = [...entries, ...additions];
            // Determine which skills actually fit in the rendered block so overflowed pins are not passively refreshed.
            const rendered = [];
            renderSkills(combined, limits.maxInjectedChars, rendered);
            const renderedSet = new Set(rendered);
            const updated = [];
            const touches = [];
            const reused = [];
            for (const entry of entries) {
                const previous = state.skills?.get(entry.canonicalPath) ?? entry;
                const metadataChanged = entry.name !== previous.name || entry.description !== previous.description;
                if (!renderedSet.has(entry.canonicalPath) && !metadataChanged)
                    continue;
                const persisted = persistedUse.get(previous) ?? previous.lastUsedAtMs;
                const next = { ...entry, lastUsedAtMs: now };
                if (metadataChanged)
                    updated.push(next);
                else {
                    const flush = now - persisted >= RETENTION_TOUCH_MS;
                    if (flush)
                        touches.push(entry.canonicalPath);
                    reused.push([next, flush ? now : persisted]);
                }
            }
            const persist = () => {
                store?.touch(state.scope, touches, now);
                save(state, [...updated, ...additions], store);
                for (const [entry, persisted] of reused) {
                    persistedUse.set(entry, persisted);
                    state.skills?.set(entry.canonicalPath, entry);
                }
            };
            return emit(combined, additions, rendered, persist);
        };
        const run = async () => {
            try {
                if (!ephemeral)
                    store = storeFor(agentId);
                const skills = hydrate(state, store);
                state.turn += 1;
                const live = runtime.listSkills && await abortable(runtime.listSkills(params), signal);
                signal.throwIfAborted();
                if (live)
                    catalog = catalogFor(params, live);
                if (route && catalog) {
                    const cached = live?.[0]?.catalogRevision;
                    route.catalogRevision = cached !== undefined && live.every(entry => entry.catalogRevision === cached)
                        ? cached : skillCatalogRevision(catalog);
                }
                const entries = activeSkills(state, params, catalog);
                prune(state, entries, store);
                if (live?.length === 0) {
                    diagnose("no_candidates");
                    return finish(entries);
                }
                if (skills.size >= MAX_ACTIVE_SKILLS)
                    return finish(entries);
                const apiKey = await abortable(credential ? credential() : resolveDecisionCredential(decisionModel), signal);
                signal.throwIfAborted();
                if (!apiKey)
                    diagnose(decisionModel.enabled ? "missing_key" : "decision_disabled");
                const recent = recentSkillMessages(event.messages, config.historyMessages);
                const direct = apiKey && live && live.length <= limits.maxDirectCatalogSkills;
                if (route)
                    route.mode = direct ? "direct" : apiKey ? "search" : "fallback";
                const candidates = direct && catalog
                    ? catalog
                    : catalogFor(params, (await abortable(runtime.searchSkills(params, buildSkillWhispererQuery(event.prompt, recent), apiKey ? -1 : config.minScore, limits.maxCandidates, signal), signal)).filter(candidate => apiKey || candidate.score >= config.minScore));
                signal.throwIfAborted();
                const eligible = [...candidates].filter(([path]) => !skills.has(path));
                const recordScores = (scores) => {
                    if (!route)
                        return;
                    route.scores = scores.slice(0, Math.max(limits.maxDirectCatalogSkills, limits.maxCandidates)).map(({ index, score }) => {
                        const [path, { name }] = eligible[index];
                        return { path, name, score };
                    });
                };
                if (route) {
                    route.candidateCount = eligible.length;
                    if (eligible.length)
                        route.outcome = "rejected";
                    if (!apiKey)
                        recordScores(eligible.flatMap(([, { score }], index) => score === undefined ? [] : [{ index, score }]));
                }
                if (!eligible.length)
                    diagnose("no_candidates");
                if (eligible.length && apiKey)
                    clearTimeout(timer); // The soft deadline now owns the judgment budget.
                const matches = !eligible.length ? [] : apiKey ? await scoreSkillCatalog({
                    apiKey, endpoint: decisionModel.endpoint, model: decisionModel.model, timeoutMs: requestTimeoutMs(),
                    signal: judgment.signal,
                    maxMatches: limits.maxMatchesPerTurn, ...decisionConversation(event.prompt, recent, senderId), candidates: eligible.map(([, candidate]) => candidate),
                    onAllScores: route && recordScores,
                    onUsage: route && (usage => Object.assign(route, usage)),
                    onBatchFailure: (batchIndex, error) => {
                        if (judgment.signal.aborted)
                            return;
                        if (route)
                            route.outcome = "partial";
                        diagnose("judge_candidate_failed");
                        const { code: errorCode = "unexpected", status: httpStatus } = error instanceof DecisionRequestError ? decisionErrorFields(error) : {};
                        api.logger.warn("unblock-memory skill_whisperer " + JSON.stringify({ event: "batch_failed", agentId, runId, batchIndex,
                            errorCode, httpStatus }));
                    },
                }) : eligible.slice(0, limits.maxMatchesPerTurn).map(([, candidate], index) => ({ index, score: candidate.score }));
                if (route && judgment.signal.aborted && route.scores.length < eligible.length) {
                    route.outcome = route.scores.length ? "partial" : "timed_out";
                }
                if (eligible.length && !matches.length)
                    diagnose("rejected");
                signal.throwIfAborted();
                // Reads may pin skills while the provider is in flight. Recheck files, exclusions and capacity before writing.
                const current = activeSkills(state, params, catalog);
                prune(state, current, store);
                const now = Date.now();
                const addedAtMs = nextAddedAt(state.skills?.values() ?? [], now);
                const additions = [];
                for (const { index, score } of matches) {
                    if (skills.size + additions.length >= MAX_ACTIVE_SKILLS)
                        break;
                    const [canonicalPath, candidate] = eligible[index];
                    if (skills.has(canonicalPath) || runtime.resolveSkillPath(params, candidate.path) !== canonicalPath)
                        continue;
                    additions.push({ canonicalPath, name: candidate.name, description: candidate.description,
                        source: "whisperer", score, addedTurn: state.turn, addedAtMs, lastUsedAtMs: now });
                }
                return finish(current, additions);
            }
            catch (error) {
                if (!ownsRun() || hostSignal?.aborted) {
                    if (route)
                        route.outcome = "cancelled";
                    diagnose("cancelled");
                    return;
                }
                const timedOut = isDecisionTimeout(error, judgment.signal);
                const outcome = timedOut ? "timed_out" : "failed";
                if (route)
                    route.outcome = outcome;
                diagnose(outcome);
                if (!timedOut)
                    api.logger.warn(`unblock-memory skill whisperer could not route new skills: ${routingErrorSummary(error)}`);
                let entries;
                try {
                    // A deadline can stop routing, but never retire an existing skill. Cancellation does neither.
                    entries = activeSkills(state, params, catalog);
                    return finish(entries);
                }
                catch (refreshError) {
                    api.logger.warn(`unblock-memory skill whisperer could not refresh active skills: ${routingErrorSummary(refreshError)}`);
                    return entries && emit(entries);
                }
            }
            finally {
                clearTimeout(timer);
                judgment.clear();
                if (!deferCommit)
                    flushRoute();
            }
        };
        state.result = run();
        const result = await state.result;
        return ownsRun() && !state.lifetime.signal.aborted ? result : undefined;
    };
    api.on("after_tool_call", async (event, context) => {
        const { agentId } = context;
        const isRead = event.toolName === "read";
        const isSkillsRead = event.toolName === "skills_read";
        if (stopped || (!isRead && !isSkillsRead) || event.error || !agentId || context.abortSignal?.aborted ||
            (isRecord(event.result) && event.result.isError === true))
            return;
        const scope = sessionScope(context);
        const result = record(event.result);
        const pinnedPath = isSkillsRead && context.ooda === true
            ? nonBlank(record(result?.details)?.skillPath) : undefined;
        const path = isRead ? readPath(event.params) : pinnedPath;
        const skillName = isSkillsRead && !pinnedPath ? readSkillName(event.params) : undefined;
        if (!scope || (!path && (!skillName || !runtime.listSkills)))
            return;
        const runId = context.runId ?? event.runId;
        const ephemeral = sessions.get(sessionKey(agentId, scope, true));
        // Older tool-hook payloads may omit the trigger; a known ephemeral run still must not pin skills.
        const runLocal = isEphemeral(whispererSurface(context)) ||
            !!(ephemeral && (!runId || ephemeral.lastRunId === runId || ephemeral.seenRuns.has(runId)));
        if (runLocal && !recallLedger)
            return;
        const key = sessionKey(agentId, scope, runLocal);
        if (ended.has(key) || (runId && sessions.get(key)?.seenRuns.has(runId)))
            return;
        try {
            const params = paramsFor(agentId);
            let canonicalPath = path ? runtime.resolveSkillPath(params, path) : undefined;
            if (path && !canonicalPath)
                return;
            // Observing an unpinned cron read must not create a session (or evict a live user session).
            const state = runLocal ? ephemeral : stateFor(key, agentId, scope, context);
            if (!state)
                return;
            const store = runLocal ? undefined : storeFor(agentId);
            const skills = hydrate(state, store);
            let catalog;
            if (runtime.listSkills && !pinnedPath) {
                const signal = context.abortSignal
                    ? AbortSignal.any([state.lifetime.signal, context.abortSignal]) : state.lifetime.signal;
                try {
                    catalog = catalogFor(params, await abortable(runtime.listSkills(params), signal));
                }
                catch {
                    if (isSkillsRead)
                        return;
                    /* A valid direct read can use local frontmatter if the catalog is unavailable. */
                }
            }
            let matchedByName;
            if (isSkillsRead && skillName && catalog) {
                const target = skillName.toLowerCase();
                matchedByName = [...catalog.entries()].find(([, entry]) => entry.name.toLowerCase() === target);
                canonicalPath = matchedByName?.[0];
            }
            const verifyPath = path ?? matchedByName?.[1].path;
            if (!canonicalPath || !verifyPath || sessions.get(key) !== state || context.abortSignal?.aborted ||
                (runId && state.seenRuns.has(runId)) || runtime.resolveSkillPath(params, verifyPath) !== canonicalPath)
                return;
            if (!runLocal && (catalog || !runtime.listSkills))
                prune(state, activeSkills(state, params, catalog), store);
            const prior = skills.get(canonicalPath);
            const now = Date.now();
            if (recallLedger)
                recordSkillEvent({ kind: "skill_open", record: {
                        createdAtMs: now, agentId, sessionId: context.sessionId, sessionKey: context.sessionKey, runId,
                        // Whispered means the model was actually shown the skill, not merely that routing admitted it.
                        skillPath: canonicalPath, toolName: isRead ? "read" : "skills_read",
                        wasWhispered: prior?.source === "whisperer" && !!state.rendered?.has(canonicalPath),
                        wasPinned: !!prior,
                    } });
            if (runLocal || (!prior && skills.size >= MAX_ACTIVE_SKILLS))
                return;
            const entry = matchedByName?.[1] ?? catalog?.get(canonicalPath) ?? readSkillCatalogEntry(canonicalPath);
            save(state, [{ canonicalPath, name: entry.name, description: entry.description,
                    source: prior?.source ?? "read", score: prior?.score, addedTurn: prior?.addedTurn ?? state.turn,
                    addedAtMs: prior?.addedAtMs ?? nextAddedAt(state.skills?.values() ?? [], now), lastUsedAtMs: now, openedAtMs: now }], store);
        }
        catch {
            api.logger.warn("unblock-memory skill whisperer could not pin a read skill");
        }
    }, { matcher: ["read", "skills_read"] });
    api.on("session_end", (event, context) => {
        if (stopped)
            return;
        const compacted = event.reason === "compaction";
        const successor = compacted && event.nextSessionId !== event.sessionId ? event.nextSessionId : undefined;
        const id = event.sessionId;
        const fallbackKey = event.sessionKey || context.sessionKey;
        const matches = (state) => state.scope !== successor && matchesEndedSession(state, event, context);
        const agents = context.agentId ? [context.agentId] : new Set([...sessions.values()]
            .filter(matches).map(state => state.agentId));
        for (const agentId of agents) {
            // An unhydrated legacy bucket stored only under a session key still needs teardown.
            const keyOnlyScope = fallbackKey && ![false, true].some(ephemeral => {
                const state = sessions.get(sessionKey(agentId, fallbackKey, ephemeral));
                return state && !matches(state);
            }) ? fallbackKey : undefined;
            const scopes = [...new Set([id, keyOnlyScope, ...[...sessions.values()]
                        .filter(state => state.agentId === agentId && matches(state)).map(state => state.scope)]
                    .filter((scope) => !!scope && scope !== successor))];
            const previous = new Map();
            for (const scope of scopes) {
                for (const ephemeral of [false, true]) {
                    const key = sessionKey(agentId, scope, ephemeral);
                    const state = sessions.get(key);
                    if (state && !matches(state))
                        continue;
                    if (ephemeral && !state)
                        continue;
                    if (state)
                        retireRun(state);
                    if (compacted && !successor)
                        continue;
                    if (state && !ephemeral)
                        previous.set(scope, state);
                    state?.lifetime.abort();
                    sessions.delete(key);
                    const retired = state?.seenRuns ?? ended.get(key) ?? new Set();
                    ended.delete(key);
                    ended.set(key, retired);
                    if (ended.size > MAX_ENDED_SESSIONS)
                        ended.delete(ended.keys().next().value);
                }
            }
            // These lifecycle notifications do not end the conversation.
            if (event.reason === "shutdown" || event.reason === "restart" || (compacted && !successor))
                continue;
            try {
                const store = storeFor(agentId, true);
                if (!successor) {
                    for (const scope of scopes)
                        store?.deleteSession(scope);
                    continue;
                }
                const inherited = inActivationOrder(scopes.flatMap(scope => store?.list(scope) ?? [...previous.get(scope)?.skills?.values() ?? []]));
                if (!inherited.length)
                    continue;
                const next = stateFor(sessionKey(agentId, successor), agentId, successor, { sessionId: successor, sessionKey: fallbackKey });
                const skills = hydrate(next, store);
                const entries = mergeCompactedSkills(inherited, skills.values());
                store?.rebindSession(scopes, successor, entries);
                skills.clear();
                for (const entry of entries) {
                    skills.set(entry.canonicalPath, entry);
                    next.turn = Math.max(next.turn, entry.addedTurn);
                }
            }
            catch {
                api.logger.warn("unblock-memory skill whisperer could not reconcile ended session");
            }
        }
    });
    api.on("gateway_stop", () => {
        stopped = true;
        for (const state of sessions.values())
            state.lifetime.abort();
        sessions.clear();
        ended.clear();
        for (const { store } of stores.values())
            store.close();
        stores.clear();
    });
    return beforePrompt;
}
