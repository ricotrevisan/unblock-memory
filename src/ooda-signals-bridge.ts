import type { MatchableSignal, OodaHostContext, OodaSignals, SignalAudience, SignalInput, SignalMatch, SignalRecord } from "@unblocklabs/ooda-sdk";
import { ExpectationsStore, listExpectations, SIGNAL_DECISION_SOURCE, type Expectation, type ExpectationChatType, type ResolvedExpectationStatus } from "./expectations-store.js";
import { sliceHeadSafe } from "./text-span.js";
import { decisionErrorFields, type HostDecisionCredential } from "./decision-client.js";
import { isRecord } from "./guards.js";
import { defaultExpectationDecide, verifyExpectationsFromSignal, type ExpectationDecide, type ExpectationDecisionModel,
  type ResolvedExpectation } from "./steward-expectations.js";

/**
 * OODA Signal Bus bridge (consumer + surprise producer). Tails `host.signals` from a durable cursor, matches open
 * expectations' trigger specs with the SDK's zero-token `matchSignal()`, d1.2-verifies the matches, and emits every
 * model resolution back onto the bus as `expectation.resolved`. Absent `host.signals` (OpenClaw, older OODA): no bridge.
 */

export const SIGNALS_CONSUMER = "unblock-memory:expectations";
const SOURCE = "unblock-memory";

type Match = (match: SignalMatch, signal: MatchableSignal) => boolean;
export type SignalDecisionState = { newSignals: Record<string, unknown>[]; openExpectations: Record<string, unknown> };

/** The SDK predicate's subset used here (exact any-of fields, keywords, self-caused exclusion), for SDKs before minor 8. */
export function fallbackMatchSignal(match: SignalMatch, signal: MatchableSignal): boolean {
  if (signal.selfCaused === true && match.excludeSelfCaused !== false) return false;
  const anyOf = (want: string | string[] | undefined, got: unknown) => want === undefined || (typeof got === "string" && [want].flat().includes(got));
  if (!anyOf(match.channelId, signal.pointer?.channelId ?? signal.audience?.channelId) || !anyOf(match.actor, signal.actor)) return false;
  const words = (match.keywords ?? []).filter(word => word.trim()).map(word => word.toLowerCase());
  const texts: string[] = [];
  const collect = (value: unknown): void => {
    if (typeof value === "string") texts.push(value.toLowerCase());
    else if (Array.isArray(value)) value.forEach(collect);
    else if (isRecord(value)) Object.values(value).forEach(collect);
  };
  collect([signal.summary, signal.key, signal.payload]);
  return !words.length || words.some(word => texts.some(text => text.includes(word)));
}

async function loadMatchSignal(): Promise<Match> {
  try {
    const sdk: Partial<typeof import("@unblocklabs/ooda-sdk")> = await import("@unblocklabs/ooda-sdk");
    if (typeof sdk.matchSignal === "function" && (sdk.SDK_MINOR_VERSION ?? 0) >= 8) return sdk.matchSignal;
  } catch { /* No SDK runtime next to this plugin. */ }
  return fallbackMatchSignal;
}

/** Keywords define an expectation's topic; without them its channels or people do. Each clause is any-of. */
export function triggerMatches(item: Pick<Expectation, "triggerSpec" | "subjectPersonId">): SignalMatch[] {
  const { channels = [], personIds = [], senderIds = [], keywords = [] } = item.triggerSpec;
  if (keywords.length) return [{ keywords }];
  const actors = [...new Set([...personIds, ...senderIds, ...item.subjectPersonId ? [item.subjectPersonId] : []])];
  return [...channels.length ? [{ channelId: channels }] : [], ...actors.length ? [{ actor: actors }] : []];
}

/** The expectation's own audience, never wider: a channel/group row is that exact channel; anything else is owner-only. */
function expectationAudience(item: Pick<Expectation, "audienceKey" | "chatType" | "triggerSpec">): SignalAudience {
  const [type, medium, accountId, ...rest] = item.audienceKey.split(":");
  const channel = rest.join(":");
  if ((item.chatType !== "channel" && item.chatType !== "group") || type !== item.chatType || !medium || !accountId || !channel) {
    return { scope: "owner" };
  }
  // Audience keys lowercase the native id; the trigger keeps its original case.
  const channelId = item.triggerSpec.channels?.find(id => id.toLowerCase() === channel) ?? channel;
  return { scope: "channel", medium, accountId, channelId };
}

/** Evidence never flows into a wider or unrelated audience: private DM/principal signals never resolve workspace or other people's DMs. */
function mayInform(signal: SignalAudience, item: Pick<Expectation, "audienceKey" | "chatType" | "triggerSpec">): boolean {
  if (signal.scope === "public") return true;
  if (item.chatType === "workspace") return signal.scope === "channel" && !signal.threadId;
  if (item.chatType === "direct") {
    if (signal.scope === "channel" && !signal.threadId) return true;
    const [, medium, accountId, ...rest] = item.audienceKey.split(":");
    const peer = rest.join(":");
    if (!medium || !peer) return false;
    if (signal.scope === "principal") return signal.principalId?.toLowerCase() === peer.toLowerCase();
    return signal.scope === "conversation" && signal.medium?.toLowerCase() === medium &&
      (signal.accountId === undefined || signal.accountId === accountId) &&
      signal.channelId?.toLowerCase() === peer.toLowerCase();
  }
  const target = expectationAudience(item);
  return target.scope === "channel" && signal.scope === "channel" && !signal.threadId &&
    signal.medium?.toLowerCase() === target.medium &&
    signal.channelId?.toLowerCase() === target.channelId?.toLowerCase() &&
    (signal.accountId === undefined || signal.accountId === target.accountId);
}

const OUTCOMES: Partial<Record<ResolvedExpectationStatus, "resolved" | "broken">> = { kept: "resolved", right: "resolved", broken: "broken", wrong: "broken" };

/** `expectation.resolved` for a kept/right (`resolved`) or broken/wrong (`broken`) outcome; expiries and dismissals emit nothing. */
export function expectationResolvedSignal({ item, status, surprise }: ResolvedExpectation): SignalInput | undefined {
  const outcome = OUTCOMES[status];
  if (!outcome) return;
  const score = Math.max(0, Math.min(1, surprise));
  const key = `expectation:${item.id}`;
  const summary = `${outcome === "broken" ? "Broken" : "Resolved"} ${item.kind.replace("_", " ")}: ${item.summary}`;
  return {
    source: SOURCE, kind: "expectation.resolved", key, dedupeKey: `${key}:${outcome}:r${item.revision}`, audience: expectationAudience(item), summary,
    payload: { expectationId: item.id, kind: item.kind, status: outcome, surprise: score, expectedState: item.expectedState, summary },
    gate: outcome === "broken" || score >= 0.5 ? "auto" : "skip",
  };
}

export type ExpectationSignalsOptions = {
  signals: OodaSignals | undefined;
  agentId: string;
  dbPath: string;
  logger: Pick<OodaHostContext["logger"], "warn">;
  /** d1.2 verification of matched signals; without it the bridge only emits resolutions and never tails the bus. */
  verify?: {
    decisionModel: ExpectationDecisionModel; minConfidence: number; timeoutMs: number; batchSize: number;
    allowedChatTypes?: readonly ExpectationChatType[];
    decide?: ExpectationDecide<SignalDecisionState>;
    /** The host's provider key, consulted only after explicit `decisionModel` config and the ambient Codex key. */
    hostCredential?: HostDecisionCredential;
  };
  maxSignalVerifyAttempts?: number;
  now?: () => number;
};

export function createExpectationSignals(options: ExpectationSignalsOptions) {
  const { signals, agentId, verify, now = Date.now } = options;
  if (!signals) return undefined;
  const lifetime = new AbortController();
  const emits = new Set<Promise<unknown>>();
  let match: Match | undefined, store: ExpectationsStore | undefined, unsubscribe: (() => void) | undefined;
  let tail = Promise.resolve(), queued = false;
  // Cumulative acks mean only the head of the queue can be in flight.
  const maxAttempts = options.maxSignalVerifyAttempts ?? 3;
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) throw new RangeError("Invalid maxSignalVerifyAttempts");
  let pending: { seq: number; attempts: number; credPauses: number; storePauses: number; judged: Set<string>; nextRetryAtMs: number; done: boolean } | undefined;
  let timer: NodeJS.Timeout | undefined;
  const warn = (error: unknown) => {
    if (!lifetime.signal.aborted) options.logger.warn("Unblock Memory signal bridge failed", { error: String(error) });
  };

  function emitResolved(resolved: readonly ResolvedExpectation[]) {
    for (const entry of resolved) {
      const input = expectationResolvedSignal(entry);
      if (!input) continue;
      const emit = signals!.emit(input).catch(warn);
      emits.add(emit);
      void emit.finally(() => emits.delete(emit));
    }
  }

  async function handle(signal: SignalRecord) {
    if (pending?.seq !== signal.seq) pending = { seq: signal.seq, attempts: 0, credPauses: 0, storePauses: 0, judged: new Set(), nextRetryAtMs: 0, done: false };
    const retry = pending;
    if (retry.done) return true; // ack failed after verification
    const pause = (ms: number) => {
      retry.nextRetryAtMs = now() + ms;
      const wake = () => {
        if (lifetime.signal.aborted) return;
        const remaining = retry.nextRetryAtMs - now();
        if (remaining > 0) timer = setTimeout(wake, remaining).unref();
        else drain();
      };
      timer = setTimeout(wake, ms).unref();
      return false;
    };
    const pauseCredentials = (meta: Record<string, unknown>) => {
      const count = retry.credPauses++;
      if (count === 0) options.logger.warn("Signal verification paused: credentials unavailable", meta);
      return pause(Math.min(3_600_000, 60_000 * 2 ** Math.min(count, 6)));
    };
    let isMatch: Match, db: ExpectationsStore["db"], open: Expectation[];
    try {
      isMatch = match ??= await loadMatchSignal();
      db = (store ??= new ExpectationsStore(options.dbPath)).db;
      open = listExpectations(db, { agentId, status: "open" });
      retry.storePauses = 0;
    } catch (error) {
      lifetime.signal.throwIfAborted();
      const count = retry.storePauses++;
      if (!count) options.logger.warn("Signal verification paused: expectations unavailable", { seq: signal.seq, error: String(error) });
      return pause(Math.min(60_000, 1000 * 2 ** Math.min(count, 6)));
    }
    try {
      const allowed = verify?.allowedChatTypes ? new Set(verify.allowedChatTypes) : undefined;
      const candidates = open.filter(item => item.createdAtMs < signal.ts &&
        (!allowed || allowed.has(item.chatType)) &&
        mayInform(signal.audience, item) && triggerMatches(item).some(clause => isMatch(clause, signal)));
      if (!candidates.length || !verify) return true;
      const { kind, source, actor, summary, ts } = signal;
      const serialized = JSON.stringify(signal.payload ?? {});
      const payload = serialized.length > 8192 ? sliceHeadSafe(serialized, 8192) + " [truncated]" : signal.payload;
      const newSignals = [{ kind, source, actor, summary, payload, at: new Date(ts).toISOString() }];
      let decide = verify.decide;
      if (!decide) {
        try { decide = await defaultExpectationDecide<SignalDecisionState>(verify.decisionModel, verify.hostCredential); }
        catch { /* Missing or unreadable credential. Retry without charging this signal. */ }
      }
      lifetime.signal.throwIfAborted();
      if (!decide) return pauseCredentials({ seq: signal.seq });
      const result = await verifyExpectationsFromSignal({ db, agentId, candidates, decide, skipExpectationKeys: retry.judged,
        minConfidence: verify.minConfidence, timeoutMs: verify.timeoutMs,
        batchSize: verify.batchSize, nowMs: now(), signal: lifetime.signal, evidenceKey: "newSignals",
        state: openExpectations => ({ newSignals, openExpectations }), label: "Signal Bus",
        evidence: { source: SIGNAL_DECISION_SOURCE, signalId: signal.signalId, seq: signal.seq }, onResolved: emitResolved });
      for (const key of result.judgedKeys) retry.judged.add(key);
      if ("error" in result) {
        const { code, status } = decisionErrorFields(result.error);
        if (code === "missing_credential" || code === "invalid_credential" || status === 401) {
          return pauseCredentials({ seq: signal.seq, code, status });
        }
        throw result.error;
      }
    } catch (error) {
      lifetime.signal.throwIfAborted();
      const { code, status } = decisionErrorFields(error);
      const deterministic = code === "invalid_response" || code === "invalid_config" ||
        (status !== undefined && status >= 400 && status < 500 && ![408, 425, 429].includes(status));
      const attempts = ++retry.attempts;
      const fields = { seq: signal.seq, attempts, code, status };
      if (!deterministic && attempts < maxAttempts) {
        options.logger.warn("Signal verification failed, retrying with backoff", fields);
        return pause(Math.min(60_000, 1000 * 2 ** (attempts - 1)));
      }
      options.logger.warn("Acknowledging failed signal, leaving resolution to the Expectations sweep", { ...fields, deterministic });
    }
    retry.done = true;
    return true;
  }

  /** Catch up from the durable cursor. Coalesced: one queued drain covers every signal committed before it starts. */
  function drain() {
    if (queued || lifetime.signal.aborted || (pending && now() < pending.nextRetryAtMs)) return;
    queued = true;
    tail = tail.then(async () => {
      queued = false;
      if (pending && now() < pending.nextRetryAtMs) return;
      clearTimeout(timer);
      let cursor: string | number = SIGNALS_CONSUMER;
      for (;;) {
        lifetime.signal.throwIfAborted();
        const { signals: batch } = await signals!.since(cursor);
        if (!batch.length) return;
        for (const signal of batch) {
          lifetime.signal.throwIfAborted();
          // Acknowledgements are cumulative. Stop at the first failed verification for the next drain.
          if (signal.source !== SOURCE && !await handle(signal)) return;
          lifetime.signal.throwIfAborted();
          await signals!.ack(SIGNALS_CONSUMER, signal.seq);
          pending = undefined;
          cursor = signal.seq;
        }
      }
    }).catch(warn);
  }

  return {
    emitResolved,
    start() {
      if (!verify || unsubscribe || lifetime.signal.aborted) return;
      unsubscribe = signals.onCommitted(signal => { if (signal.source !== SOURCE) drain(); });
      drain();
    },
    async stop() {
      lifetime.abort();
      clearTimeout(timer);
      unsubscribe?.();
      unsubscribe = undefined;
      await tail;
      await Promise.allSettled(emits);
      store?.close();
      store = undefined;
    },
  };
}
