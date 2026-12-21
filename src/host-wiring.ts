import { DEFAULTS } from "./defaults.js";
import type { UnblockMemoryConfig } from "./config.js";
import type { HostDecisionCredential } from "./decision-client.js";
import { emitFleetEvent } from "./fleet-events.js";
import { FallbackSearchTracker } from "./fallback-search.js";
import { nonBlank } from "./guards.js";
import type { SkillCatalogEntry } from "./manager.js";
import { configuredResponseCohort } from "./response-audit.js";
import { brightnessRecipeHash } from "./memory-brightness.js";
import type { MemoryWhispererOptions } from "./memory-whisperer.js";
import type { RecallLedgerSink } from "./memory-tools.js";
import { RecallLedgerWriter } from "./recall-ledger.js";
import { queryUserText } from "./response-text.js";
import { classifySyntheticInput } from "./synthetic-input.js";
import { trustedWhispererOrigin, type WhispererTurnObserver } from "./whisperer-prompt.js";

type FleetEventHost = Parameters<typeof emitFleetEvent>[0];

/**
 * Shared recall-ledger, Brightness recipe, and fallback-search turn telemetry wiring for both OpenClaw and OODA hosts.
 * Keeps `onDrop` queue-full reporting and `brightness.recipe !== "off"` filtering identical across hosts.
 */
export function createRecallTelemetry(options: {
  config: UnblockMemoryConfig;
  host: FleetEventHost;
  dbPathForAgent: (agentId: string) => string;
  /** Fixed agent ID for single-agent hosts (OODA); falls back to `context.agentId ?? ""`. */
  agentId?: string;
  /** Optional host lifetime signal: suppresses write-failure fleet events after shutdown begins. */
  signal?: AbortSignal;
  /** OpenClaw events may carry a `display` flag for synthetic-input classification; OODA wake events do not. */
  includeEventDisplay?: boolean;
}) {
  const { config, host, dbPathForAgent, agentId: fixedAgentId, signal, includeEventDisplay } = options;
  const whisperer = config.memoryWhisperer;
  const trackCrystals = Boolean(whisperer.enabled && config.decisionModel.enabled && whisperer.crystalsEnabled);
  const writer = config.recallLedger.enabled || trackCrystals ? new RecallLedgerWriter({
    ...config.recallLedger,
    onError: error => { if (!signal?.aborted) emitFleetEvent(host, "recall_ledger_write_failed", { error }); },
    onDrop: () => emitFleetEvent(host, "recall_ledger_queue_full", {}),
    onCrystalDrop: drop => emitFleetEvent(host, "crystal_hits_unrecorded", drop),
  }) : undefined;
  const recallLedger: RecallLedgerSink | undefined = config.recallLedger.enabled && writer
    ? { writer, dbPathForAgent } : undefined;
  const brightness = whisperer.brightness && whisperer.brightness.recipe !== "off" ? whisperer.brightness : undefined;
  // memory_search never applies Brightness, so it never carries a label derived from the whisperer's brightness recipe.
  const searchRecipeHash = brightness && whisperer.recipeHash === brightnessRecipeHash(brightness.recipe)
    ? undefined : whisperer.recipeHash;
  const searchLedger = recallLedger && searchRecipeHash ? { ...recallLedger, recipeHash: searchRecipeHash } : recallLedger;
  // Fallback-search telemetry joins each turn's Memory Whisperer outcome to later manual memory tool calls. The recipe is
  // the whisperer's own label (brightness:<recipe> or an operator label) only when Memory Whisperer can run at all.
  const fallbackSearch = recallLedger ? new FallbackSearchTracker({
    writer: recallLedger.writer, dbPathForAgent,
    recipeHash: whisperer.enabled && config.decisionModel.enabled ? whisperer.recipeHash || "default" : "default",
    previewMaxChars: config.recallLedger.fallbackPreviewMaxChars ?? DEFAULTS.recallLedger.defaultFallbackPreviewMaxChars,
    ttlMs: config.recallLedger.turnContextTtlMs ?? DEFAULTS.recallLedger.defaultTurnContextTtlMs,
    maxEntries: config.recallLedger.maxTurnContexts ?? DEFAULTS.recallLedger.defaultMaxTurnContexts,
  }) : undefined;
  // The turn's Memory Whisperer outcome is the one carried by exactly the memory contribution this prompt delivered.
  const observeTurn: WhispererTurnObserver | undefined = fallbackSearch && ((event, context, _surface, delivered) => {
    const raw = event.currentUserMessage ?? event.prompt;
    const input = classifySyntheticInput({
      text: queryUserText(raw) ?? raw,
      inputProvenance: context.inputProvenance,
      ...(includeEventDisplay ? { display: (event as Record<string, unknown>).display } : {}),
    }, config.syntheticInput);
    // Host-supplied sender only (never prompt claims); local-only attribution for person erasure.
    const { provider, accountId, senderId } = trustedWhispererOrigin(context as Record<string, unknown>);
    fallbackSearch.observeTurn({
      agentId: fixedAgentId ?? context.agentId ?? "",
      runId: nonBlank(context.runId),
      sessionKey: nonBlank(context.sessionKey),
      sessionId: nonBlank(context.sessionId),
      trigger: context.trigger,
      inputFamily: input.family,
      provider, accountId, senderId,
      whisperer: delivered.memory,
    });
  });
  return { trackCrystals, writer, recallLedger, brightness, searchLedger, fallbackSearch, observeTurn };
}

/** Build shared `registerMemoryWhisperer` options for OpenClaw and OODA hosts, preserving host-specific audience hooks. */
export function buildMemoryWhispererOptions(options: {
  config: UnblockMemoryConfig;
  dbPathForAgent: (agentId: string) => string;
  getCollectionGenerations: NonNullable<MemoryWhispererOptions["derivedObservations"]>["getCollectionGenerations"];
  telemetry: Pick<ReturnType<typeof createRecallTelemetry>, "trackCrystals" | "writer" | "brightness">;
  derivedAudienceKey?: NonNullable<MemoryWhispererOptions["derivedObservations"]>["audienceKey"];
  crystalAudience?: Pick<NonNullable<MemoryWhispererOptions["crystals"]>, "allAudiences" | "audienceKey">;
  hostCredential?: HostDecisionCredential;
}): MemoryWhispererOptions {
  const { config, dbPathForAgent, getCollectionGenerations, telemetry: { trackCrystals, writer, brightness },
    derivedAudienceKey, crystalAudience, hostCredential } = options;
  const whisperer = config.memoryWhisperer;
  return {
    syntheticInput: config.syntheticInput,
    ...(config.extractionModel ? { extractionModel: config.extractionModel } : {}),
    ...(hostCredential ? { hostCredential } : {}),
    ...(whisperer.derivedObservations ? {
      derivedObservations: {
        dbPathForAgent,
        maxHints: whisperer.derivedMaxHints,
        maxPayloadChars: whisperer.maxInjectedChars,
        minTokenOverlap: whisperer.derivedMinTokenOverlap,
        minSharedTokens: whisperer.derivedMinSharedTokens,
        // Same per-agent index snapshot deep_thought stamps on a synthesis; any advance retires the whisper.
        getCollectionGenerations,
        ...(derivedAudienceKey ? { audienceKey: derivedAudienceKey } : {}),
      },
    } : {}),
    ...(trackCrystals && writer ? {
      // Read-only, zero-model lookup of active crystals; hit counts feed STM→LTM promotion.
      crystals: {
        dbPathForAgent,
        recordHits: (agentId, ids) => writer.incrementCrystalHits(dbPathForAgent(agentId), agentId, ids),
        maxHints: whisperer.crystalMaxHints,
        maxPayloadChars: whisperer.maxInjectedChars,
        minTokenOverlap: whisperer.crystalMinTokenOverlap,
        minSharedTokens: whisperer.crystalMinSharedTokens,
        ltmRankBoost: whisperer.crystalLtmRankBoost,
        ...crystalAudience,
      },
    } : {}),
    ...(brightness ? {
      brightness: {
        ...brightness,
        responseCohort: configuredResponseCohort(config),
        dbPathForAgent,
        baselineMinInteractions: config.insideOut.baselineMinInteractions,
      },
    } : {}),
    ...(whisperer.recipeHash ? { recipeHash: whisperer.recipeHash } : {}),
  };
}

type SkillCatalogRuntime<P> = {
  listSkills(params: P): Promise<SkillCatalogEntry[]>;
  resolveSkillPath(params: P, path: string): string | undefined;
};

/** Canonical skill paths only (what `skill_open_events` records), first entry per canonical file. */
export async function canonicalSkillCatalog<P>(runtime: SkillCatalogRuntime<P>, params: P): Promise<SkillCatalogEntry[]> {
  const canonical = new Map<string, SkillCatalogEntry>();
  for (const entry of await runtime.listSkills(params)) {
    const path = runtime.resolveSkillPath(params, entry.path);
    if (path && !canonical.has(path)) canonical.set(path, { ...entry, path });
  }
  return [...canonical.values()];
}

/** Expand the repo-wide `0 = unlimited` convention for session expansion tokens before handing corpora to the runtime. */
export function normalizeRuntimeCorpora(corpora: UnblockMemoryConfig["corpora"]): UnblockMemoryConfig["corpora"] {
  return corpora.map(corpus => corpus.kind === "sessions" && corpus.maxExpandedTokens === 0
    ? { ...corpus, maxExpandedTokens: Infinity } : corpus);
}

/** Expand `0 = inherit host deadline` and `0 = unlimited hints` consistently across OpenClaw and OODA hosts. */
export function normalizeWhispererBudgets(config: UnblockMemoryConfig, whispererDeadlineMs: number) {
  const whisperer = config.memoryWhisperer;
  return {
    memory: {
      ...whisperer,
      maxHints: whisperer.maxHints || Infinity,
      timeoutMs: whisperer.timeoutMs || whispererDeadlineMs,
      minJudgeBudgetMs: whisperer.timeoutMs === 0 ? 0 : whisperer.minJudgeBudgetMs,
    },
    safetyConfig: config.safetyWhisperer.timeoutMs === 0
      ? { ...config, safetyWhisperer: { ...config.safetyWhisperer, timeoutMs: whispererDeadlineMs } }
      : config,
  };
}
