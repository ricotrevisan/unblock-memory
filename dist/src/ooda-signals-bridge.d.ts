import type { MatchableSignal, OodaHostContext, OodaSignals, SignalInput, SignalMatch } from "@unblocklabs/ooda-sdk";
import { type Expectation, type ExpectationChatType } from "./expectations-store.js";
import { type HostDecisionCredential } from "./decision-client.js";
import { type ExpectationDecide, type ExpectationDecisionModel, type ResolvedExpectation } from "./steward-expectations.js";
/**
 * OODA Signal Bus bridge (consumer + surprise producer). Tails `host.signals` from a durable cursor, matches open
 * expectations' trigger specs with the SDK's zero-token `matchSignal()`, d1.2-verifies the matches, and emits every
 * model resolution back onto the bus as `expectation.resolved`. Absent `host.signals` (OpenClaw, older OODA): no bridge.
 */
export declare const SIGNALS_CONSUMER = "unblock-memory:expectations";
export type SignalDecisionState = {
    newSignals: Record<string, unknown>[];
    openExpectations: Record<string, unknown>;
};
/** The SDK predicate's subset used here (exact any-of fields, keywords, self-caused exclusion), for SDKs before minor 8. */
export declare function fallbackMatchSignal(match: SignalMatch, signal: MatchableSignal): boolean;
/** Keywords define an expectation's topic; without them its channels or people do. Each clause is any-of. */
export declare function triggerMatches(item: Pick<Expectation, "triggerSpec" | "subjectPersonId">): SignalMatch[];
/** `expectation.resolved` for a kept/right (`resolved`) or broken/wrong (`broken`) outcome; expiries and dismissals emit nothing. */
export declare function expectationResolvedSignal({ item, status, surprise }: ResolvedExpectation): SignalInput | undefined;
export type ExpectationSignalsOptions = {
    signals: OodaSignals | undefined;
    agentId: string;
    dbPath: string;
    logger: Pick<OodaHostContext["logger"], "warn">;
    /** d1.2 verification of matched signals; without it the bridge only emits resolutions and never tails the bus. */
    verify?: {
        decisionModel: ExpectationDecisionModel;
        minConfidence: number;
        timeoutMs: number;
        batchSize: number;
        allowedChatTypes?: readonly ExpectationChatType[];
        decide?: ExpectationDecide<SignalDecisionState>;
        /** The host's provider key, consulted only after explicit `decisionModel` config and the ambient Codex key. */
        hostCredential?: HostDecisionCredential;
    };
    maxSignalVerifyAttempts?: number;
    now?: () => number;
};
export declare function createExpectationSignals(options: ExpectationSignalsOptions): {
    emitResolved: (resolved: readonly ResolvedExpectation[]) => void;
    start(): void;
    stop(): Promise<void>;
} | undefined;
