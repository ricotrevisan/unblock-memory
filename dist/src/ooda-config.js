import { homedir } from "node:os";
import { statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { bundledSkills } from "./skill-proposals-store.js";
import { DEFAULT_CORPORA, HOST_PROMPT_HOOK_TIMEOUT_MS, resolveConfig, WHISPERER_NAMES } from "./config.js";
import { nonBlank, record } from "./guards.js";
import { MEMORY_DATABASE } from "./memory-database.js";
import { legacySources } from "./qmd-legacy-import.js";
import { conversationAudienceKey, directAudienceKey } from "./expectations-store.js";
const lanes = ["user", "cron", "heartbeat", "subagent", "api", "cli"];
const chatTypes = ["channel", "group", "direct", "internal"];
export function resolveOodaPath(value, base) {
    return resolve(base, value === "~" ? homedir() : value.startsWith("~/") ? join(homedir(), value.slice(2)) : value);
}
function parseScope(value) {
    if (value === undefined || value === "all" || value === "audience" || value === "thread")
        return value;
    throw new Error("Invalid Unblock Memory OODA sessionRecall scope");
}
function resolveStorePath(value, base, containsStore) {
    if (!isAbsolute(value) && value !== "~" && !value.startsWith("~/")) {
        const legacy = resolve(process.cwd(), value);
        if (containsStore(legacy))
            return legacy;
    }
    return resolveOodaPath(value, base);
}
function parseLegacy(value, base) {
    if (value === undefined)
        return;
    const legacy = record(value);
    const indexPath = nonBlank(legacy?.indexPath), collections = legacy?.collections ?? [];
    if (!indexPath || !Array.isArray(collections) || !collections.every((entry) => typeof entry === "string" && /^[\w.-]+$/u.test(entry)))
        throw new Error("Invalid Unblock Memory OODA legacyImport");
    return { indexPath: resolveStorePath(indexPath, base, path => !!statSync(path, { throwIfNoEntry: false })?.isFile()),
        collections: [...new Set(collections)] };
}
export function oodaConversationAudience(conversation) {
    const { chatType, medium, accountId, nativeChannelId, nativePeerId } = conversation;
    if (chatType === "direct")
        return directAudienceKey(medium, accountId, nativePeerId);
    if (chatType === "channel" || chatType === "group")
        return conversationAudienceKey(chatType, medium, accountId, nativeChannelId);
}
function withDefaults(value, defaults) {
    if (value === undefined)
        return { ...defaults };
    const object = record(value);
    return object ? { ...defaults, ...object } : value;
}
function buildSessionScope(sessionRecall, getConversation) {
    const recall = record(sessionRecall), defaultScope = parseScope(recall?.scope) ?? "all";
    const overrides = new Map(chatTypes.map(type => [type, parseScope(record(recall?.scopeByChatType)?.[type])]));
    const allowed = recall?.chatTypes;
    if (allowed !== undefined && (!Array.isArray(allowed) || !allowed.every(type => chatTypes.some(valid => valid === type)))) {
        throw new Error("Invalid Unblock Memory OODA sessionRecall chatTypes");
    }
    const allowedSet = Array.isArray(allowed) ? new Set(allowed) : undefined;
    const allowedChatTypes = allowedSet?.size === chatTypes.length ? undefined : allowedSet;
    const chatAllowed = (chatType) => !allowedChatTypes || allowedChatTypes.has(chatType);
    const hasOverrides = [...overrides.values()].some(scope => scope !== undefined && scope !== defaultScope);
    const scopeForType = (type) => (type && overrides.get(type)) || defaultScope;
    const unscoped = (scope) => scope === "all" && !allowedChatTypes;
    // Ledger rows carry chat type but no OODA conversation id. Never pool an unknown type across scoped overrides.
    const unscopedRecall = (type) => {
        const known = chatTypes.find(value => value === type);
        return (known !== undefined || !hasOverrides) && unscoped(scopeForType(known));
    };
    const scopeFor = (callerId) => {
        const conversations = new Map();
        const lookupConversation = (id) => {
            if (conversations.has(id))
                return conversations.get(id);
            const found = getConversation(id);
            conversations.set(id, found);
            return found;
        };
        const caller = callerId && hasOverrides ? lookupConversation(callerId) : undefined;
        const scope = scopeForType(caller ? caller.chatType : undefined);
        if (unscoped(scope))
            return;
        const origin = scope === "audience" && callerId ? caller ?? lookupConversation(callerId) : undefined;
        const key = origin ? oodaConversationAudience(origin) : undefined;
        const sameThread = (id) => callerId !== undefined && id === callerId;
        return {
            conversation: (target) => chatAllowed(target.chatType) &&
                (scope === "all" || sameThread(target.conversationId) || (key !== undefined && key === oodaConversationAudience(target))),
            session: (target) => {
                if (!chatAllowed(target.chatType))
                    return false;
                if (scope === "all" || sameThread(target.conversationId))
                    return true;
                if (key === undefined || !target.conversationId)
                    return false;
                const conversation = lookupConversation(target.conversationId);
                return !!conversation && key === oodaConversationAudience(conversation);
            },
        };
    };
    return { scopeFor, unscopedRecall };
}
function sameFile(left, right) {
    if (resolve(left) === resolve(right))
        return true;
    const a = statSync(left, { throwIfNoEntry: false }), b = statSync(right, { throwIfNoEntry: false });
    return !!a && !!b && a.dev === b.dev && a.ino === b.ino;
}
/**
 * A failed commit-triggered session sync (e.g. a purge that could not certify because a reader held the WAL) retries
 * after `syncRetryMs`, doubling per consecutive failure up to `syncRetryMaxMs`.
 */
const SYNC_RETRY_MS = 250;
const MAX_SYNC_RETRY_MS = 30_000;
export function resolveOodaConfig(host, raw = host.pluginConfig) {
    const { stateDir: configuredState, indexFile, syncIntervalMs, wakeDeadlineMs = HOST_PROMPT_HOOK_TIMEOUT_MS, embeddings, lanes: laneConfig, syncRetryMs = SYNC_RETRY_MS, syncRetryMaxMs = Math.max(MAX_SYNC_RETRY_MS, Number(syncRetryMs)), legacyImport: legacy, sessionRecall, ...full } = raw;
    if (typeof wakeDeadlineMs !== "number" || !Number.isSafeInteger(wakeDeadlineMs) || wakeDeadlineMs < 0) {
        throw new Error("Invalid Unblock Memory OODA wakeDeadlineMs");
    }
    if (typeof syncRetryMs !== "number" || !Number.isSafeInteger(syncRetryMs) || syncRetryMs < 1) {
        throw new Error("Invalid Unblock Memory OODA syncRetryMs");
    }
    if (typeof syncRetryMaxMs !== "number" || !Number.isSafeInteger(syncRetryMaxMs) || syncRetryMaxMs < syncRetryMs) {
        throw new Error("Invalid Unblock Memory OODA syncRetryMaxMs");
    }
    const configuredLanes = laneConfig ?? lanes.slice(0, 3);
    if (!Array.isArray(configuredLanes) || !configuredLanes.every((lane) => lanes.some(valid => valid === lane))) {
        throw new Error("Invalid Unblock Memory OODA lanes");
    }
    const base = dirname(host.configPath || ".");
    const legacyImport = parseLegacy(legacy, base);
    const { scopeFor, unscopedRecall } = buildSessionScope(sessionRecall, id => host.transcripts.getConversation(id));
    const configuredIndex = nonBlank(indexFile) ?? "qmd.sqlite";
    const stateDir = resolveStorePath(nonBlank(configuredState) ?? join(host.stateDir, "unblock-memory"), base, path => [join(path, MEMORY_DATABASE), ...(!isAbsolute(configuredIndex) && !configuredIndex.startsWith("~/") ? [resolve(path, configuredIndex)] : [])]
        .some(file => !!statSync(file, { throwIfNoEntry: false })?.isFile()));
    const indexPath = configuredIndex.startsWith("~/") || isAbsolute(configuredIndex) ? resolveOodaPath(configuredIndex, base) : resolve(stateDir, configuredIndex);
    const env = { host: "ooda", agentId: host.agentId, workspaceDir: host.workspace,
        stateDir, indexPath, dbPath: join(stateDir, MEMORY_DATABASE), timezone: host.timezone,
        transcriptSource: { kind: "ooda", agentId: host.transcripts.agentId, dbPath: host.transcripts.dbPath,
            moduleUrl: host.transcripts.readerModuleUrl },
    };
    if (env.transcriptSource.agentId !== env.agentId)
        throw new Error("OODA transcript source agent mismatch");
    if (sameFile(indexPath, env.dbPath) || sameFile(indexPath, env.transcriptSource.dbPath) || sameFile(env.dbPath, env.transcriptSource.dbPath)) {
        throw new Error("OODA transcript, QMD index, and memory database paths must be distinct");
    }
    if (legacyImport && sameFile(legacyImport.indexPath, indexPath))
        throw new Error("legacyImport.indexPath must differ from the OODA indexFile");
    const defaults = [...DEFAULT_CORPORA, { name: "knowledge", kind: "files", paths: ["knowledge/**/*.md"] },
        { name: "sessions", kind: "sessions", includeAutomation: true, syncIntervalMinutes: 1 },
        { name: "skills", kind: "skills", paths: ["skills", bundledSkills] }];
    const corpora = full.corpora ?? defaults;
    const importedCorpora = legacySources(legacyImport).map(source => source.corpus);
    const memory = record(full.memoryWhisperer);
    const people = record(full.people);
    const triggers = full.whispererTriggers;
    const steward = record(full.steward);
    const session = Array.isArray(corpora) ? corpora.map(record).find(c => c?.kind === "sessions") : undefined;
    const extractionTypes = session ? (Array.isArray(session.chatTypes) ? session.chatTypes : chatTypes).filter(type => type !== "internal") : [];
    const withPaths = (value, keys) => {
        const options = record(value);
        if (!options)
            return value;
        return { ...options, ...Object.fromEntries(keys.flatMap(key => typeof options[key] === "string" && options[key].trim() ? [[key, resolveOodaPath(options[key], base)]] : [])) };
    };
    const config = resolveConfig({
        ...full, corpora,
        analysis: withPaths(full.analysis, ["executable"]),
        decisionModel: withPaths(full.decisionModel, ["apiKeyFile"]),
        extractionModel: withPaths(full.extractionModel, ["apiKeyFile"]),
        fleetCommons: withPaths(full.fleetCommons, ["apiKeyFile", "feedPath"]),
        steward: full.steward === undefined || steward ? {
            enabled: false, ...record(withPaths(steward, ["apiKeyFile"])),
            captainsLog: withDefaults(steward?.captainsLog, { excludeChatTypes: [] }),
            expectations: withDefaults(steward?.expectations, { excludeChatTypes: [], mirrorSelfWork: false }),
        } : full.steward,
        extraction: withDefaults(full.extraction, { chatTypes: extractionTypes }),
        responseAudit: withDefaults(full.responseAudit, { senderIds: ["*"], chatTypes: ["direct", "group", "channel"] }),
        memoryWhisperer: withDefaults(full.memoryWhisperer, {
            enabled: true,
            ...(memory?.enabled !== false && Array.isArray(corpora) ? { corpora: [...corpora.flatMap(value => {
                        const item = record(value);
                        return item && item.kind !== "skills" && typeof item.name === "string" ? [item.name.trim()] : [];
                    }), ...importedCorpora] } : {}),
        }),
        people: full.people === undefined || people ? {
            enabled: true, ...people,
            whisperer: withDefaults(people?.whisperer, { enabled: people?.enabled !== false }),
        } : full.people,
        whispererTriggers: triggers ?? { cron: WHISPERER_NAMES, heartbeat: WHISPERER_NAMES, subagent: [] },
    }, "ooda", importedCorpora);
    const sessionCorpus = config.corpora.find(corpus => corpus.kind === "sessions");
    const intervalMs = typeof syncIntervalMs === "number" && Number.isSafeInteger(syncIntervalMs) && syncIntervalMs >= 0
        ? syncIntervalMs : (sessionCorpus?.syncIntervalMinutes ?? 0) * 60_000;
    return { env, config, lanes: [...new Set(configuredLanes)], intervalMs, wakeDeadlineMs,
        syncRetry: { initialMs: syncRetryMs, maxMs: syncRetryMaxMs }, embeddings: embeddings !== false, legacyImport, scopeFor, unscopedRecall };
}
