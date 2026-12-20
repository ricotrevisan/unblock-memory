import type { StewardErrorCode, StewardUsage } from "./steward-runner.js";
import { startWorkHeartbeat, WorkFenceLostError, type WorkClaim, type WorkHeartbeat, type WorkMode, type WorkStore } from "./work-store.js";

// Loaded by plain-Node workers and offline tools (`memory-steward overnight`): keep this module free of `openclaw`.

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

export function createStewardFence(workStore: WorkStore, options: {
  signal?: AbortSignal; leaseMs: number; heartbeatMs?: number; now: () => number;
}): StewardFence {
  const fence = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, fence.signal]) : fence.signal;
  let heartbeat: WorkHeartbeat | undefined;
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
export function claimStewardRun(workStore: WorkStore, key: { kind: string; scope: string; mode: WorkMode }, options: {
  owner: string; leaseMs: number; now: number; ignoreDueAt?: boolean;
}): { claim: WorkClaim } | { claim?: undefined; status: "already_running" | "not_due"; dueAt: number | undefined } {
  workStore.enqueue({ ...key, dueAt: 0, now: options.now });
  const claim = workStore.claim({ ...key, ...options });
  if (claim) return { claim };
  const item = workStore.get(key.kind, key.scope);
  return { status: item?.status === "running" ? "already_running" : "not_due", dueAt: item?.dueAt };
}

/**
 * Releases a failed or aborted scheduled attempt and returns when it retries, or `undefined` when its fence was already
 * lost (nothing left to release; other errors throw). Aborts, and failures without `retryMs`, retry at `targetDueAt`;
 * other failures retry `retryMs` from now. Given `priorStrikes`, a strikeable failure adds a strike and backs off
 * exponentially from it instead.
 */
export function releaseScheduledAttempt(workStore: WorkStore, claim: WorkClaim, options: {
  status: "failed" | "aborted"; reason: string; targetDueAt: number; retryMs?: number; priorStrikes?: number;
  strikeableFailure?: boolean; usage: StewardUsage | undefined; now: () => number;
}): number | undefined {
  const { status, reason, retryMs, priorStrikes, usage, now } = options;
  const addStrike = status === "failed" && priorStrikes !== undefined &&
    (options.strikeableFailure ?? isStrikeableScheduledFailure(reason));
  const retryAt = status === "aborted" || retryMs === undefined ? options.targetDueAt
    : addStrike ? scheduledRetryDueAt(now(), retryMs, priorStrikes) : now() + retryMs;
  try {
    workStore.fail(claim, { error: reason, retryAt, addStrike, usageJson: usage && JSON.stringify(usage), now: now() });
    return retryAt;
  } catch (error) {
    if (error instanceof WorkFenceLostError) return undefined;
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
} as const satisfies Record<StewardErrorCode, boolean>;

/**
 * Whether a scheduled `mode='run'` failure should increment consecutive strikes for exponential backoff.
 * Provider timeouts (including Cloudflare 524 / 504 / 408), context overflows, malformed output, budget exhaustion
 * and persistent provider errors back off; graceful aborts, missing credentials, auth denials, short-lived transient
 * provider blips and local filesystem guards stay at 0 strikes.
 */
export function isStrikeableScheduledFailure(reason: string): boolean {
  if (!reason) return false;
  if (Object.hasOwn(STRIKEABLE_ERROR_CODES, reason)) {
    return STRIKEABLE_ERROR_CODES[reason as StewardErrorCode];
  }
  if (reason.startsWith("provider_error(")) {
    return !/,\s*(?:transient_provider|missing_credentials|auth_denied|aborted|lifecycle_reload)\b/u.test(reason);
  }
  return false;
}

/** Exponential retry timestamp for scheduled `mode='run'` stewards: baseDelayMs * 2^strikes, capped at maxBackoffMs (default 6h). */
export function scheduledRetryDueAt(nowMs: number, baseDelayMs: number, consecutiveStrikes: number, maxBackoffMs = 6 * 60 * 60_000): number {
  const cap = Math.max(baseDelayMs, maxBackoffMs);
  return nowMs + Math.min(cap, baseDelayMs * 2 ** Math.min(Math.max(0, consecutiveStrikes), 10));
}

/** Sums two completion receipts; a token or cost field appears once either side reported it. */
export function mergeCompletionUsage(total: StewardUsage | undefined, next: StewardUsage): StewardUsage {
  if (!total) return { ...next };
  const sum: StewardUsage = { requests: total.requests + next.requests };
  for (const key of ["inputTokens", "outputTokens", "cachedInputTokens", "reasoningTokens", "costUsd"] as const) {
    if (total[key] !== undefined || next[key] !== undefined) sum[key] = (total[key] ?? 0) + (next[key] ?? 0);
  }
  return sum;
}
