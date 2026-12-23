import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { WakeContext } from "@unblocklabs/ooda-sdk";
import { WHISPERER_NAMES as ORDER, type WhispererName, type WhispererTriggersConfig } from "./config.js";
import type { WhispererTurnOutcome } from "./fallback-search.js";
import { nonBlank } from "./guards.js";
import { abortable } from "./abortable.js";
import { chatTypeFromSessionKey } from "./session-chat-type.js";

declare const apiTypes: OpenClawPluginApi;
type PromptHook = Parameters<typeof apiTypes.on<"before_prompt_build">>[1];
export type WhispererSurface = "user" | keyof WhispererTriggersConfig;
type PromptCredential = () => Promise<string | undefined>;
type PromptContext = Parameters<PromptHook>[1] & { ooda?: Pick<WakeContext, "principal" | "conversationId">; abortSignal?: AbortSignal };
export type WhispererPrompt = (event: Parameters<PromptHook>[0], context: PromptContext,
  surface?: WhispererSurface, credential?: PromptCredential) => ReturnType<PromptHook>;

/**
 * One whisperer's contribution. `finalize` is an optional, synchronous re-render invoked once every admitted whisperer has
 * settled, right before the combined prompt is emitted: it returns the contribution as it may be delivered NOW (e.g.
 * without a Fleet Commons hit retired while slower siblings were still finishing), or `undefined` to drop it.
 *
 * `telemetry` is the build's own turn outcome, carried ON the contribution (never reported out-of-band): the combined
 * prompt reads it from exactly the contribution it delivers, after `finalize`, and hands it to the turn observer. So one
 * build's outcome can never be consumed by another build's delivery, nor expire before its own. A contribution that
 * declares `telemetry` but whose `finalize` drops it (returns `undefined` or throws) delivered nothing: `skipped`.
 */
export type WhispererContribution = {
  appendContext: string;
  telemetry?: WhispererTurnOutcome;
  finalize?: () => { appendContext: string; telemetry?: WhispererTurnOutcome } | undefined;
  /** Invoked if the aggregate prompt cap drops this contribution before `finalize()`. */
  onDrop?: () => void;
};

const SKIPPED: WhispererTurnOutcome = { whispererState: "skipped", injectedPaths: [] };

/** Direct calls lack a dispatcher surface, so only the host's user trigger admits them. */
export function hasWhispererTrigger(trigger: Parameters<PromptHook>[1]["trigger"], surface?: WhispererSurface): boolean {
  return Boolean(surface) || trigger === "user";
}

/** Attaches a non-enumerable `finalize` (and optional `onDrop`) hook onto a whisperer contribution. */
export function withFinalize<T extends Partial<WhispererContribution>>(
  result: T,
  finalize: NonNullable<WhispererContribution["finalize"]>,
  onDrop?: NonNullable<WhispererContribution["onDrop"]>,
): T {
  Object.defineProperty(result, "finalize", { value: finalize });
  if (onDrop) Object.defineProperty(result, "onDrop", { value: onDrop });
  return result;
}

/** Wraps a replayed contribution's `finalize` so a late host abort suppresses delivery. */
export function guardReplayFinalize<T extends { finalize?: WhispererContribution["finalize"] }>(
  result: T,
  hostSignal?: AbortSignal,
): T {
  return hostSignal && result.finalize
    ? { ...result, finalize: () => (hostSignal.aborted ? undefined : result.finalize!()) }
    : result;
}

/** Resolves normalized chat type from host context, falling back to the session key. */
export function whispererChatType(context: { chatType?: unknown; sessionKey?: unknown }): string | undefined {
  return nonBlank(context.chatType)?.toLowerCase() ??
    (typeof context.sessionKey === "string" ? chatTypeFromSessionKey(context.sessionKey) : undefined);
}

/** Normalize only host-supplied identifiers, never claims in the prompt. */
export function trustedWhispererOrigin(context: Record<string, unknown>) {
  const provider = nonBlank(context.messageProvider)?.toLowerCase();
  const accountId = nonBlank(context.accountId)?.toLowerCase();
  const senderId = nonBlank(context.senderId);
  const rawChannel = nonBlank(context.chatId) ?? nonBlank(context.channelId);
  const lower = rawChannel?.toLowerCase();
  const thread = lower?.lastIndexOf(":thread:") ?? -1;
  const topic = lower?.lastIndexOf(":topic:") ?? -1;
  const split = Math.max(thread, topic);
  const channel = split > 0 ? rawChannel!.slice(0, split).toLowerCase() : lower;
  const threadId = split > 0 ? nonBlank(rawChannel!.slice(split + (split === thread ? ":thread:".length : ":topic:".length))) : undefined;
  // The host can fall back to the provider name when there is no channel.
  const channelId = channel && channel !== provider ? channel : undefined;
  return { provider, accountId, senderId, channelId, threadId };
}

export function whispererSurface(context: Pick<Parameters<PromptHook>[1], "sessionKey" | "trigger">): WhispererSurface | undefined {
  if (typeof context.sessionKey === "string" && context.sessionKey.includes(":subagent:")) return "subagent";
  const { trigger } = context;
  if (trigger === "cron" || trigger === "heartbeat" || trigger === "user") return trigger;
}

/**
 * Observes every whisperer-surface prompt delivery once all admitted whisperers have settled and finalized, before the
 * combined prompt is returned, with the `telemetry` of exactly the contributions this prompt delivers (by whisperer;
 * absent for a whisperer that did not consider the turn). Synchronous and best-effort: a throw is logged, never surfaced.
 */
export type WhispererTurnObserver = (
  event: Parameters<PromptHook>[0], context: Parameters<PromptHook>[1], surface: WhispererSurface,
  delivered: Partial<Record<WhispererName, WhispererTurnOutcome>>,
) => void;

/**
 * Pins one whisperer-surface prompt build for its whole lifetime: called before any whisperer runs, and the returned
 * release runs once the build finished (delivered, observed or failed). Best-effort: a throw is logged, never surfaced.
 */
export type WhispererTurnPin = (context: Parameters<PromptHook>[1]) => () => void;

/** Safety-preserving priority when an optional aggregate `<unblock_memory>` char cap (`maxInjectedChars > 0`) is set. */
const BUDGET_PRIORITY: readonly WhispererName[] = ["safety", "myTurn", "people", "memory", "expectations", "skill"];

/** One host contribution keeps every whisperer after the user in a stable order; safety stays closest to the reply. */
export function registerWhispererPrompt(
  api: OpenClawPluginApi,
  whisperers: Partial<Record<WhispererName, WhispererPrompt>>,
  triggers: WhispererTriggersConfig,
  observeTurn?: WhispererTurnObserver,
  pinTurn?: WhispererTurnPin,
  credentialForBuild?: () => PromptCredential,
  maxInjectedChars = 0,
): void {
  const build = createWhispererPrompt(api.logger, whisperers, triggers, observeTurn, pinTurn, credentialForBuild, maxInjectedChars);
  if (!Object.values(whisperers).some(Boolean) && !observeTurn) return;
  api.on("before_prompt_build", (event, context) => {
    const surface = whispererSurface(context);
    if (surface) return build(surface, event, context).then(result => result && { appendContext: result.appendContext });
  });
}

export function createWhispererPrompt(
  logger: Pick<OpenClawPluginApi["logger"], "warn">,
  whisperers: Partial<Record<WhispererName, WhispererPrompt>>,
  triggers: WhispererTriggersConfig,
  observeTurn?: WhispererTurnObserver,
  pinTurn?: WhispererTurnPin,
  credentialForBuild?: () => PromptCredential,
  maxInjectedChars = 0,
) {
  const ordered = ORDER.flatMap(name => {
    const handler = whisperers[name];
    return handler ? [{ name, handler }] : [];
  });
  return async (surface: WhispererSurface, event: Parameters<PromptHook>[0], context: PromptContext, deadline?: AbortSignal) => {
    let release: (() => void) | undefined;
    try { release = pinTurn?.(context); }
    catch { logger.warn("unblock-memory turn telemetry failed"); }
    try {
      return await buildPrompt(surface, event, context, deadline);
    } finally {
      try { release?.(); }
      catch { logger.warn("unblock-memory turn telemetry failed"); }
    }
  };

  async function buildPrompt(surface: WhispererSurface, event: Parameters<PromptHook>[0], context: PromptContext, deadline?: AbortSignal) {
    const admitted = surface === "user" ? ordered : ordered.filter(({ name }) => triggers[surface].includes(name));
    const credential = credentialForBuild?.();
    const settled: Array<{ name: WhispererName; result: Partial<WhispererContribution> } | undefined> = Array.from(admitted, () => undefined);
    const pending = Promise.all(admitted.map(async ({ name, handler }, index) => {
      try {
        const result = await handler(event, context, surface, credential);
        if (result && !deadline?.aborted) settled[index] = { name, result };
      } catch {
        // One unavailable whisperer must not discard the others' context. Safety records its own failures first.
        if (!context.abortSignal?.aborted) logger.warn(`unblock-memory ${name} whisperer contribution failed`);
      }
    }));
    const cancelled = context.ooda ? context.abortSignal : undefined;
    const wait = deadline && cancelled ? AbortSignal.any([deadline, cancelled]) : deadline ?? cancelled;
    try { await abortable(pending, wait); }
    catch (error) { if (!wait?.aborted) throw error; }
    // Finalize only contributions that settled within the budget, before cancelling their shared work signal.
    if (context.ooda && context.abortSignal?.aborted) return;
    const delivered: Partial<Record<WhispererName, WhispererTurnOutcome>> = {};
    // When a positive aggregate char budget is configured, admit whole sections in safety-preserving priority order
    // BEFORE calling `finalize()`, so dropped sections never record false delivery or cooldowns. Safety is never dropped.
    const admittedNames = new Set<WhispererName>();
    if (maxInjectedChars > 0) {
      const WRAPPER_OVERHEAD = "<unblock_memory>\n\n</unblock_memory>".length;
      let used = WRAPPER_OVERHEAD;
      let count = 0;
      const byName = new Map(settled.filter((e): e is NonNullable<typeof e> => Boolean(e)).map(e => [e.name, e.result]));
      for (const name of BUDGET_PRIORITY) {
        const res = byName.get(name);
        if (!res) continue;
        const len = res.appendContext?.length ?? 0;
        const delta = len > 0 ? len + (count > 0 ? 1 : 0) : 0;
        if (name === "safety" || len === 0 || used + delta <= maxInjectedChars) {
          admittedNames.add(name);
          used += delta;
          if (len > 0) count++;
        }
      }
    }
    const blocks = settled.flatMap(entry => {
      if (!entry) return [];
      const { name, result } = entry;
      if (maxInjectedChars > 0 && !admittedNames.has(name)) {
        try { result.onDrop?.(); } catch { logger.warn(`unblock-memory ${name} whisperer drop hook failed`); }
        if (result.telemetry) delivered[name] = { whispererState: SKIPPED.whispererState, injectedPaths: [] };
        return [];
      }
      let final: Partial<WhispererContribution> | undefined = result;
      if (result.finalize) {
        try { final = result.finalize(); }
        catch {
          logger.warn(`unblock-memory ${name} whisperer contribution failed`);
          final = undefined;
        }
      }
      const telemetry = final ? final.telemetry : result.telemetry && SKIPPED;
      if (telemetry) delivered[name] = { whispererState: telemetry.whispererState, injectedPaths: [...telemetry.injectedPaths] };
      return final?.appendContext ? [{ name, text: final.appendContext }] : [];
    });
    // After finalization, so whisperer reports describe the finalized (delivered) contributions only.
    if (observeTurn) {
      try { observeTurn(event, context, surface, delivered); }
      catch { logger.warn("unblock-memory turn telemetry failed"); }
    }
    if (blocks.length) return {
      appendContext: `<unblock_memory>\n${blocks.map(block => block.text).join("\n")}\n</unblock_memory>`,
      delivered: blocks.map(({ name, text }) => ({ name, chars: text.length })),
    };
  }
}
