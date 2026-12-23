import { DEFAULTS } from "./defaults.js";
import { redactSecrets } from "./expectations-store.js";
import { isProviderWideFailure, type StewardErrorCode, type StewardUsage } from "./steward-runner.js";
import { startWorkHeartbeat, WorkFenceLostError, type WorkClaim, type WorkHeartbeat, type WorkStore } from "./work-store.js";

// Loaded by plain-Node workers and offline tools (`memory-steward overnight`): keep this module free of `openclaw`.

export const RETIRED_WORK_KINDS = ["outcome_ledger"] as const;
export const retiredWork = (kind?: string) => RETIRED_WORK_KINDS.some(name => name === kind)
  ? { status: "retired" as const, kind } : undefined;

export type StewardClaim = NonNullable<ReturnType<WorkStore["claim"]>>;

/** Own the lease only. The pass decides what to publish, how to release failures and what to report. */
export async function withStewardRun<T>(options: {
  workStore: WorkStore; agentId: string; owner: string; signal?: AbortSignal; ignoreDueAt?: boolean;
  leaseMs?: number; heartbeatMs?: number; now?: () => number;
}, pass: {
  kind: string; startedAt: number; recipeHash?: string;
  onSkip(status: "already_running" | "not_due", nextDueAt?: number, claimedBy?: string): T;
  onError(claim: StewardClaim | undefined, status: "failed" | "aborted", reason: string, signal: AbortSignal): T;
}, run: (claim: StewardClaim, signal: AbortSignal, stopHeartbeat: () => void) => Promise<T>): Promise<T> {
  const { workStore, owner, leaseMs = DEFAULTS.steward.leaseMs, ignoreDueAt, now = Date.now } = options;
  const { kind, startedAt, recipeHash } = pass;
  const key = { kind, scope: options.agentId, mode: "run" } as const;
  const fence = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, fence.signal]) : fence.signal;
  let claim: StewardClaim | undefined, heartbeat: WorkHeartbeat | undefined;
  try {
    signal.throwIfAborted();
    workStore.enqueue({ ...key, recipeHash, now: startedAt });
    claim = workStore.claim({ ...key, owner, leaseMs, now: startedAt, ignoreDueAt, expectedRecipeHash: recipeHash });
    if (!claim) {
      const item = workStore.get(kind, key.scope);
      return pass.onSkip(item?.status === "running" ? "already_running" : "not_due", item?.dueAt, item?.owner ?? undefined);
    }
    const abort = (error: unknown) => fence.abort(error);
    heartbeat = startWorkHeartbeat(workStore, claim, {
      intervalMs: options.heartbeatMs ?? Math.max(1, Math.floor(leaseMs / 3)), leaseMs, now, onFenceLost: abort, onError: abort,
    });
    // Some passes have post-commit work. Once released, cleanup must never fail that old attempt.
    return await run(claim, signal, () => { heartbeat?.stop(); claim = undefined; });
  } catch (error) {
    const lost = error instanceof WorkFenceLostError || fence.signal.reason instanceof WorkFenceLostError;
    if (options.signal?.aborted) return pass.onError(lost ? undefined : claim, "aborted", "aborted", signal);
    // Never release a successor's lease, even when a worker wrapped the original heartbeat error.
    return pass.onError(lost ? undefined : claim, "failed", lost ? "fence_lost"
      : redactSecrets(error instanceof Error ? error.message : String(error)), signal);
  } finally { heartbeat?.stop(); }
}

/**
 * Releases a failed or aborted scheduled attempt and returns when it retries, or `undefined` when its fence was already
 * lost (nothing left to release; other errors throw). Aborts, and failures without `retryMs`, retry at `targetDueAt`;
 * other failures retry `retryMs` from now. Given `priorStrikes`, a strikeable failure adds a strike and backs off
 * exponentially from it instead.
 */
export function releaseScheduledAttempt(workStore: WorkStore, claim: WorkClaim, options: {
  status: "failed" | "aborted"; reason: string; targetDueAt: number; retryMs?: number; maxRetryMs?: number; priorStrikes?: number;
  strikeableFailure?: boolean; usage: StewardUsage | undefined; now: () => number;
}): number | undefined {
  const { status, reason, retryMs, maxRetryMs, priorStrikes, usage, now } = options;
  const addStrike = status === "failed" && priorStrikes !== undefined &&
    (options.strikeableFailure ?? isStrikeableScheduledFailure(reason));
  const retryAt = status === "aborted" || retryMs === undefined ? options.targetDueAt
    : addStrike ? scheduledRetryDueAt(now(), retryMs, priorStrikes, maxRetryMs) : now() + retryMs;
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

type StewardFailureKind =
  | "aborted"
  | "auth"
  | "provider_wide"
  | "ambiguous_provider"
  | "invalid_output"
  | "item_limit";

const STEWARD_FAILURE_KIND = {
  aborted: "aborted",
  missing_credentials: "auth",
  auth_denied: "auth",
  lifecycle_reload: "provider_wide",
  transient_provider: "provider_wide",
  gateway_timeout: "provider_wide",
  timeout: "ambiguous_provider",
  provider_error: "ambiguous_provider",
  invalid_output: "invalid_output",
  context_overflow: "item_limit",
  budget_exhausted: "item_limit",
} as const satisfies Record<StewardErrorCode, StewardFailureKind>;

const FORMAT_PROVIDER_DETAIL_CODES = {
  aborted: false,
  missing_credentials: false,
  auth_denied: false,
  lifecycle_reload: false,
  transient_provider: true,
  gateway_timeout: true,
  timeout: true,
  provider_error: true,
  invalid_output: false,
  context_overflow: false,
  budget_exhausted: false,
} as const satisfies Record<StewardErrorCode, boolean>;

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
export function classifyStewardFailure(code: StewardErrorCode, error?: string): StewardFailureClassification {
  const baseKind: StewardFailureKind = Object.hasOwn(STEWARD_FAILURE_KIND, code)
    ? STEWARD_FAILURE_KIND[code]
    : "ambiguous_provider";
  const promotedProviderWide = baseKind === "ambiguous_provider" && isProviderWideFailure(code, error);
  const kind: StewardFailureKind = promotedProviderWide ? "provider_wide" : baseKind;
  return {
    code,
    kind,
    stopImmediately: kind === "aborted" || kind === "auth",
    providerWide: kind === "provider_wide",
    countsForBreaker: kind === "provider_wide" || kind === "ambiguous_provider",
    itemScoped: kind === "invalid_output" || kind === "item_limit",
    strikeable: Object.hasOwn(STRIKEABLE_ERROR_CODES, code) ? STRIKEABLE_ERROR_CODES[code] : true,
    formatProviderDetail: Object.hasOwn(FORMAT_PROVIDER_DETAIL_CODES, code) ? FORMAT_PROVIDER_DETAIL_CODES[code] : true,
    includeCodeInDetail: code !== "provider_error",
  };
}

/** Validate direct callers before claiming work. People Shadow defaults to an unlimited wall clock. */
export function resolveStewardPassLimits(options: { maxConsecutiveFailures?: number; maxPassMinutes?: number },
  defaultMinutes = DEFAULTS.steward.maxPassMinutes) {
  const { maxConsecutiveFailures = DEFAULTS.steward.provider.maxConsecutiveFailures, maxPassMinutes = defaultMinutes } = options;
  for (const [name, limit] of Object.entries({ maxConsecutiveFailures, maxPassMinutes })) {
    if (!Number.isFinite(limit) || limit < 0) throw new RangeError(`${name} must be finite and non-negative`);
  }
  return { maxConsecutiveFailures, maxPassMs: maxPassMinutes * 60_000 };
}

/**
 * Before the first successful response, spare a whole batch of malformed replies once. A repeat of the
 * same batch confirms item faults. Short batches and isolated faults flush without a systemic trip.
 */
export function createSystemicInvalidGuard<T>(limit: number, priorSignature: string | undefined,
  key: (item: T) => string, persist: (item: T) => void) {
  const pending: T[] = [];
  let signature = priorSignature;
  let succeeded = false;
  function flush() {
    for (const item of pending) persist(item);
    pending.length = 0;
  }
  return {
    get signature() { return signature; },
    /** True stops further model calls this pass, including on the confirming trip. */
    recordInvalid(item: T): boolean {
      if (succeeded) { persist(item); return false; }
      pending.push(item);
      if (limit === 0 || pending.length < limit) return false;
      const batch = pending.map(key).sort().join("|");
      if (batch === priorSignature) {
        flush();
        signature = undefined;
      } else {
        pending.length = 0;
        signature = batch;
      }
      return true;
    },
    recordSuccess() {
      succeeded = true;
      signature = undefined;
      flush();
    },
    flush,
  };
}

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
export function createStewardBreaker(maxConsecutiveFailures: number): StewardBreaker {
  const limit = Math.max(0, maxConsecutiveFailures);
  let failures = 0;
  return {
    get count() { return failures; },
    get tripped() { return limit > 0 && failures >= limit; },
    recordSuccess() { failures = 0; },
    recordFailure() {
      failures += 1;
      return limit > 0 && failures >= limit;
    },
  };
}

/**
 * Whether a scheduled `mode='run'` failure should increment consecutive strikes for exponential backoff.
 * Provider timeouts (including Cloudflare 524 / 504 / 408), context overflows, malformed output, budget exhaustion
 * and persistent provider errors back off; graceful aborts, missing credentials, auth denials, short-lived transient
 * provider blips and local filesystem guards stay at 0 strikes.
 */
function isStrikeableScheduledFailure(reason: string): boolean {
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
