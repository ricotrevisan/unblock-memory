import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { WakeContext } from "@unblocklabs/ooda-sdk";
import { type WhispererName, type WhispererTriggersConfig } from "./config.js";
import type { WhispererTurnOutcome } from "./fallback-search.js";
declare const apiTypes: OpenClawPluginApi;
type PromptHook = Parameters<typeof apiTypes.on<"before_prompt_build">>[1];
export type WhispererSurface = "user" | keyof WhispererTriggersConfig;
type PromptCredential = () => Promise<string | undefined>;
type PromptContext = Parameters<PromptHook>[1] & {
    ooda?: Pick<WakeContext, "principal" | "conversationId">;
    abortSignal?: AbortSignal;
};
export type WhispererPrompt = (event: Parameters<PromptHook>[0], context: PromptContext, surface?: WhispererSurface, credential?: PromptCredential) => ReturnType<PromptHook>;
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
    finalize?: () => {
        appendContext: string;
        telemetry?: WhispererTurnOutcome;
    } | undefined;
    /** Invoked if the aggregate prompt cap drops this contribution before `finalize()`. */
    onDrop?: () => void;
};
/** Direct calls lack a dispatcher surface, so only the host's user trigger admits them. */
export declare function hasWhispererTrigger(trigger: Parameters<PromptHook>[1]["trigger"], surface?: WhispererSurface): boolean;
/** Attaches a non-enumerable `finalize` (and optional `onDrop`) hook onto a whisperer contribution. */
export declare function withFinalize<T extends Partial<WhispererContribution>>(result: T, finalize: NonNullable<WhispererContribution["finalize"]>, onDrop?: NonNullable<WhispererContribution["onDrop"]>): T;
/** Wraps a replayed contribution's `finalize` so a late host abort suppresses delivery. */
export declare function guardReplayFinalize<T extends {
    finalize?: WhispererContribution["finalize"];
}>(result: T, hostSignal?: AbortSignal): T;
/** Resolves normalized chat type from host context, falling back to the session key. */
export declare function whispererChatType(context: {
    chatType?: unknown;
    sessionKey?: unknown;
}): string | undefined;
/** Normalize only host-supplied identifiers, never claims in the prompt. */
export declare function trustedWhispererOrigin(context: Record<string, unknown>): {
    provider: string | undefined;
    accountId: string | undefined;
    senderId: string | undefined;
    channelId: string | undefined;
    threadId: string | undefined;
};
export declare function whispererSurface(context: Pick<Parameters<PromptHook>[1], "sessionKey" | "trigger">): WhispererSurface | undefined;
/**
 * Observes every whisperer-surface prompt delivery once all admitted whisperers have settled and finalized, before the
 * combined prompt is returned, with the `telemetry` of exactly the contributions this prompt delivers (by whisperer;
 * absent for a whisperer that did not consider the turn). Synchronous and best-effort: a throw is logged, never surfaced.
 */
export type WhispererTurnObserver = (event: Parameters<PromptHook>[0], context: Parameters<PromptHook>[1], surface: WhispererSurface, delivered: Partial<Record<WhispererName, WhispererTurnOutcome>>) => void;
/**
 * Pins one whisperer-surface prompt build for its whole lifetime: called before any whisperer runs, and the returned
 * release runs once the build finished (delivered, observed or failed). Best-effort: a throw is logged, never surfaced.
 */
export type WhispererTurnPin = (context: Parameters<PromptHook>[1]) => () => void;
/** One host contribution keeps every whisperer after the user in a stable order; safety stays closest to the reply. */
export declare function registerWhispererPrompt(api: OpenClawPluginApi, whisperers: Partial<Record<WhispererName, WhispererPrompt>>, triggers: WhispererTriggersConfig, observeTurn?: WhispererTurnObserver, pinTurn?: WhispererTurnPin, credentialForBuild?: () => PromptCredential, maxInjectedChars?: number): void;
export declare function createWhispererPrompt(logger: Pick<OpenClawPluginApi["logger"], "warn">, whisperers: Partial<Record<WhispererName, WhispererPrompt>>, triggers: WhispererTriggersConfig, observeTurn?: WhispererTurnObserver, pinTurn?: WhispererTurnPin, credentialForBuild?: () => PromptCredential, maxInjectedChars?: number): (surface: WhispererSurface, event: Parameters<PromptHook>[0], context: PromptContext, deadline?: AbortSignal) => Promise<{
    appendContext: string;
    delivered: {
        name: "people" | "myTurn" | "expectations" | "memory" | "skill" | "safety";
        chars: number;
    }[];
} | undefined>;
export {};
