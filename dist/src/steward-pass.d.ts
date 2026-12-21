import { type StewardErrorCode, type StewardUsage } from "./steward-runner.js";
import { type WorkClaim, type WorkMode, type WorkStore } from "./work-store.js";
/**
 * Lease mechanics shared by the fenced Steward passes. Acquisition, publication and each pass's retry/abort precedence
 * stay with the pass.
 */
/**
 * One pass's fence. `signal` aborts on the caller's signal, or once the heartbeat loses (or fails to renew) the lease.
 * One heartbeat at a time: `startHeartbeat` arms it for a (re)acquired claim.
 */
export type StewardFence = {
    readonly signal: AbortSignal;
    startHeartbeat(claim: WorkClaim): void;
    stopHeartbeat(): void;
    /** `error`, or the reason the heartbeat aborted the fence with, is a lost lease. */
    lost(error: unknown): boolean;
};
export declare function createStewardFence(workStore: WorkStore, options: {
    signal?: AbortSignal;
    leaseMs: number;
    heartbeatMs?: number;
    now: () => number;
}): StewardFence;
/**
 * Enqueues (if absent) and claims a pass's scheduled row. On a miss, says why: another live lease holds the row
 * (`already_running`) or it is not due yet (`not_due`, with when it is due). Arming the heartbeat stays with the pass.
 */
export declare function claimStewardRun(workStore: WorkStore, key: {
    kind: string;
    scope: string;
    mode: WorkMode;
}, options: {
    owner: string;
    leaseMs: number;
    now: number;
    ignoreDueAt?: boolean;
}): {
    claim: WorkClaim;
    strikes: number;
} | {
    claim?: undefined;
    status: "already_running" | "not_due";
    dueAt: number | undefined;
};
/**
 * Releases a failed or aborted scheduled attempt and returns when it retries, or `undefined` when its fence was already
 * lost (nothing left to release; other errors throw). Aborts, and failures without `retryMs`, retry at `targetDueAt`;
 * other failures retry `retryMs` from now. Given `priorStrikes`, a strikeable failure adds a strike and backs off
 * exponentially from it instead.
 */
export declare function releaseScheduledAttempt(workStore: WorkStore, claim: WorkClaim, options: {
    status: "failed" | "aborted";
    reason: string;
    targetDueAt: number;
    retryMs?: number;
    maxRetryMs?: number;
    priorStrikes?: number;
    strikeableFailure?: boolean;
    usage: StewardUsage | undefined;
    now: () => number;
}): number | undefined;
type StewardFailureKind = "aborted" | "auth" | "provider_wide" | "ambiguous_provider" | "invalid_output" | "item_limit";
export type StewardFailureClassification = {
    readonly code: StewardErrorCode;
    readonly kind: StewardFailureKind;
    /** True for `aborted` or `auth` faults that must stop the pass immediately without advancing the breaker. */
    readonly stopImmediately: boolean;
    /** True for provider-wide outages (`transient_provider`, `gateway_timeout`, `lifecycle_reload`, or overload details). */
    readonly providerWide: boolean;
    /** True when the failure advances a pass's consecutive-failure circuit breaker (`provider_wide` or `ambiguous_provider`). */
    readonly countsForBreaker: boolean;
    /** True for deterministic item-scoped faults (`invalid_output`, `context_overflow`, `budget_exhausted`). */
    readonly itemScoped: boolean;
    /** True when a scheduled `mode='run'` pass should increment strikes for exponential backoff. */
    readonly strikeable: boolean;
    /** True when provider/backend error detail should be formatted into the failure string. */
    readonly formatProviderDetail: boolean;
    /** True when formatting provider detail should also prefix the specific error code (false for generic `provider_error`). */
    readonly includeCodeInDetail: boolean;
};
/** Single canonical owner for classifying `StewardErrorCode` outcomes across all Steward passes. */
export declare function classifyStewardFailure(code: StewardErrorCode, error?: string): StewardFailureClassification;
/** Validate direct callers before claiming work. People Shadow defaults to an unlimited wall clock. */
export declare function resolveStewardPassLimits(options: {
    maxConsecutiveFailures?: number;
    maxPassMinutes?: number;
}, defaultMinutes?: number): {
    maxConsecutiveFailures: number;
    maxPassMs: number;
};
/**
 * Before the first successful response, spare a whole batch of malformed replies once. A repeat of the
 * same batch confirms item faults. Short batches and isolated faults flush without a systemic trip.
 */
export declare function createSystemicInvalidGuard<T>(limit: number, priorSignature: string | undefined, key: (item: T) => string, persist: (item: T) => void): {
    readonly signature: string | undefined;
    /** True stops further model calls this pass, including on the confirming trip. */
    recordInvalid(item: T): boolean;
    recordSuccess(): void;
    flush: () => void;
};
export type StewardBreaker = {
    /** Number of consecutive counted failures since the last model success. */
    readonly count: number;
    /** True once `count >= maxConsecutiveFailures` (never trips when `maxConsecutiveFailures <= 0`). */
    readonly tripped: boolean;
    /** Reset the streak on a genuine model success only. */
    recordSuccess(): void;
    /** Advance the streak by one failure; returns whether the breaker is now tripped. */
    recordFailure(): boolean;
};
/** Shared consecutive-failure circuit breaker for Steward passes; only genuine successes may reset the streak. */
export declare function createStewardBreaker(maxConsecutiveFailures: number): StewardBreaker;
/** Exponential retry timestamp for scheduled `mode='run'` stewards: baseDelayMs * 2^strikes, capped at maxBackoffMs (default 6h). */
export declare function scheduledRetryDueAt(nowMs: number, baseDelayMs: number, consecutiveStrikes: number, maxBackoffMs?: number): number;
/** Sums two completion receipts; a token or cost field appears once either side reported it. */
export declare function mergeCompletionUsage(total: StewardUsage | undefined, next: StewardUsage): StewardUsage;
export {};
