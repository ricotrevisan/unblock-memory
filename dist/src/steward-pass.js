import { startWorkHeartbeat, WorkFenceLostError } from "./work-store.js";
export function createStewardFence(workStore, options) {
    const fence = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, fence.signal]) : fence.signal;
    let heartbeat;
    return {
        signal,
        startHeartbeat(claim) {
            heartbeat = startWorkHeartbeat(workStore, claim, {
                intervalMs: options.heartbeatMs ?? Math.max(1, Math.floor(options.leaseMs / 3)), leaseMs: options.leaseMs, now: options.now,
                onFenceLost: error => fence.abort(error), onError: error => fence.abort(error),
            });
        },
        stopHeartbeat() { heartbeat?.stop(); },
        lost: error => error instanceof WorkFenceLostError || fence.signal.reason instanceof WorkFenceLostError,
    };
}
/**
 * Enqueues (if absent) and claims a pass's scheduled row. On a miss, says why: another live lease holds the row
 * (`already_running`) or it is not due yet (`not_due`, with when it is due). Arming the heartbeat stays with the pass.
 */
export function claimStewardRun(workStore, key, options) {
    workStore.enqueue({ ...key, dueAt: 0, now: options.now });
    const claim = workStore.claim({ ...key, ...options });
    if (claim)
        return { claim };
    const item = workStore.get(key.kind, key.scope);
    return { status: item?.status === "running" ? "already_running" : "not_due", dueAt: item?.dueAt };
}
/**
 * Releases a failed or aborted scheduled attempt and returns when it retries, or `undefined` when its fence was already
 * lost (nothing left to release; other errors throw). Aborts, and failures without `retryMs`, retry at `targetDueAt`;
 * other failures retry `retryMs` from now. Given `priorStrikes`, a strikeable failure adds a strike and backs off
 * exponentially from it instead.
 */
export function releaseScheduledAttempt(workStore, claim, options) {
    const { status, reason, retryMs, priorStrikes, usage, now } = options;
    const addStrike = status === "failed" && priorStrikes !== undefined &&
        (options.strikeableFailure ?? isStrikeableScheduledFailure(reason));
    const retryAt = status === "aborted" || retryMs === undefined ? options.targetDueAt
        : addStrike ? scheduledRetryDueAt(now(), retryMs, priorStrikes) : now() + retryMs;
    try {
        workStore.fail(claim, { error: reason, retryAt, addStrike, usageJson: usage && JSON.stringify(usage), now: now() });
        return retryAt;
    }
    catch (error) {
        if (error instanceof WorkFenceLostError)
            return undefined;
        throw error;
    }
}
const STRIKEABLE_ERROR_CODES = {
    aborted: false,
    lifecycle_reload: false,
    missing_credentials: false,
    auth_denied: false,
    transient_provider: false,
    timeout: true,
    gateway_timeout: true,
    context_overflow: true,
    invalid_output: true,
    budget_exhausted: true,
    provider_error: true,
};
/**
 * Whether a scheduled `mode='run'` failure should increment consecutive strikes for exponential backoff.
 * Provider timeouts (including Cloudflare 524 / 504 / 408), context overflows, malformed output, budget exhaustion
 * and persistent provider errors back off; graceful aborts, missing credentials, auth denials, short-lived transient
 * provider blips and local filesystem guards stay at 0 strikes.
 */
export function isStrikeableScheduledFailure(reason) {
    if (!reason)
        return false;
    if (Object.hasOwn(STRIKEABLE_ERROR_CODES, reason)) {
        return STRIKEABLE_ERROR_CODES[reason];
    }
    if (reason.startsWith("provider_error(")) {
        return !/,\s*(?:transient_provider|missing_credentials|auth_denied|aborted|lifecycle_reload)\b/u.test(reason);
    }
    return false;
}
/** Exponential retry timestamp for scheduled `mode='run'` stewards: baseDelayMs * 2^strikes, capped at maxBackoffMs (default 6h). */
export function scheduledRetryDueAt(nowMs, baseDelayMs, consecutiveStrikes, maxBackoffMs = 6 * 60 * 60_000) {
    const cap = Math.max(baseDelayMs, maxBackoffMs);
    return nowMs + Math.min(cap, baseDelayMs * 2 ** Math.min(Math.max(0, consecutiveStrikes), 10));
}
/** Sums two completion receipts; a token or cost field appears once either side reported it. */
export function mergeCompletionUsage(total, next) {
    if (!total)
        return { ...next };
    const sum = { requests: total.requests + next.requests };
    for (const key of ["inputTokens", "outputTokens", "cachedInputTokens", "reasoningTokens", "costUsd"]) {
        if (total[key] !== undefined || next[key] !== undefined)
            sum[key] = (total[key] ?? 0) + (next[key] ?? 0);
    }
    return sum;
}
