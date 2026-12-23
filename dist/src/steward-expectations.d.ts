import type { DatabaseSync } from "node:sqlite";
import { Type, type Static } from "typebox";
import { type ChoiceAnswer, type ChoiceQuestion } from "@unblocklabs/decisions";
import type { ChatType, UnblockMemoryConfig } from "./config.js";
import { type HostDecisionCredential } from "./decision-client.js";
import { type DeterministicSyncResult, type Expectation, type ExpectationKind, type ResolvedExpectationStatus } from "./expectations-store.js";
import { type StewardRunner, type StewardUsage } from "./steward-runner.js";
import { type PartialMessage, type StewardExcerptInput, type TranscriptRole } from "./steward-transcript.js";
import { type WorkStore } from "./work-store.js";
import type { SyntheticInputFilterConfig } from "./synthetic-input.js";
/**
 * Steward Expectations pass: a fenced `WorkStore` run (`kind='expectations'`, `scope=agentId`).
 *
 * 1. Always runs deterministic maintenance under the fence before any model call: syncs open user-facing people todos,
 *    and retires pre-0.20 rows whose audience cannot be proven. TTL expiry follows audience judgments.
 * 2. With a `runner` + `databasePath`: reads unseen eligible sessions grouped by strict audience
 *    (`channel|group:<provider>:<accountId>:<nativeChannelId>` or `direct:<provider>:<accountId>:<senderId>`).
 *    One model call per active audience BOTH extracts new expectations AND judges that audience's existing open
 *    expectations against the fresh transcripts (`still_open` refreshes `last_evidence_at_ms`; terminal verdicts resolve).
 * 3. Each successful audience commits its extracted items, grounded judgments, and session cursors atomically.
 *    Consecutive provider-wide failures trip the circuit breaker; `maxPassMinutes` yields cooperatively between calls.
 */
export declare const EXPECTATIONS_KIND = "expectations";
declare const EXPECTATION_EXTRACTION_SCHEMA: Type.TObject<{
    expectations: Type.TArray<Type.TObject<{
        kind: Type.TUnion<[Type.TLiteral<"commitment">, Type.TLiteral<"prediction">, Type.TLiteral<"blocker">, Type.TLiteral<"decision_outcome">]>;
        summary: Type.TString;
        expectedState: Type.TString;
        owner: Type.TOptional<Type.TUnion<[Type.TLiteral<"self">, Type.TLiteral<"other">, Type.TLiteral<"world">]>>;
        dueAt: Type.TOptional<Type.TString>;
        subjectLabel: Type.TOptional<Type.TString>;
        keywords: Type.TOptional<Type.TArray<Type.TString>>;
        sessionRefs: Type.TArray<Type.TString>;
        /** Exact "at" of a cited message stating this occurrence, required to reopen a resolved item. */
        evidenceTimestamp: Type.TOptional<Type.TString>;
    }>>;
    judgments: Type.TOptional<Type.TArray<Type.TObject<{
        ref: Type.TString;
        verdict: Type.TUnion<[Type.TLiteral<"still_open">, Type.TLiteral<"kept">, Type.TLiteral<"broken">, Type.TLiteral<"right">, Type.TLiteral<"wrong">, Type.TLiteral<"expired">, Type.TLiteral<"dismissed">]>;
        surpriseScore: Type.TOptional<Type.TNumber>;
        resolutionNote: Type.TString;
        sessionRefs: Type.TArray<Type.TString>;
        /** Exact ISO "at" of the latest message supporting the verdict. Required for `still_open`. */
        evidenceTimestamp: Type.TOptional<Type.TString>;
    }>>>;
    skipReason: Type.TOptional<Type.TString>;
}>;
export type ExpectationExtraction = Static<typeof EXPECTATION_EXTRACTION_SCHEMA>;
export type ExpectationsPassOptions = {
    agentId: string;
    /** WorkStore on the plugin memory database (`unblock-memory.sqlite`). */
    workStore: WorkStore;
    owner: string;
    /** Optional: without it the pass is deterministic-only (no model cost). */
    runner?: Pick<StewardRunner, "complete">;
    /** The live OpenClaw agent database (`openclaw-agent.sqlite`). Required for session extraction/judgment. */
    databasePath?: string;
    transcriptSource?: StewardExcerptInput["transcriptSource"];
    ignoreDueAt?: boolean;
    timezone?: string;
    intervalMinutes?: number;
    /** Session window per pass; `0` = all history. */
    lookbackMinutes?: number;
    /** Lead window stored in `triggerSpec.dueLeadMs` for due-soon expectation whispers. */
    dueLeadMinutes?: number;
    /** Extraction sessions read per pass (`0` = unlimited). A capped pass resumes the unread rest next time. */
    maxSessionsPerRun?: number;
    /** Auto-expire open non-manual blockers without fresh evidence within this many minutes (default 4320; `0` = never). */
    blockerAutoExpireMinutes?: number;
    /** Auto-expire open undated non-blocker expectations without fresh evidence within this many minutes (default 20160; `0` = never). */
    undatedExpireMinutes?: number;
    /** Auto-expire open overdue expectations after dueAt and last evidence are both older than this many minutes (default 10080; `0` = never). */
    overdueGraceMinutes?: number;
    /** Text character budget per session; `0` = unlimited. */
    maxCharsPerSession?: number;
    /** Per model call; `0` = unlimited. */
    timeoutMs?: number;
    /** Consecutive provider-wide failures before stopping the audience loop early (default 2; `0` = never bail). */
    maxConsecutiveFailures?: number;
    /** Cooperative wall-clock budget in minutes checked between audience calls (`0` = unlimited). */
    maxPassMinutes?: number;
    /** Defaults to `["direct"]`. Opting DMs in keeps each DM in its own strict `direct:<provider>:<accountId>:<senderId>` audience. */
    excludeChatTypes?: readonly ChatType[];
    /** Disable the model-backed extract+judge stage (default on when a runner is present). */
    extract?: boolean;
    signal?: AbortSignal;
    leaseMs?: number;
    heartbeatMs?: number;
    syntheticInput?: SyntheticInputFilterConfig;
    /**
     * Track the agent's own commitments and blockers in expectations (default `true`).
     * Off under OODA, where `objectives` own it; world predictions and other people's commitments stay.
     */
    mirrorSelfWork?: boolean;
    onResolved?: OnExpectationsResolved;
    now?: () => number;
};
type PassOutcome = {
    status: "not_due" | "already_running" | "aborted";
} | {
    status: "deterministic_only" | "empty" | "completed";
} | {
    status: "failed";
    reason: string;
};
export type ExpectationsPassResult = PassOutcome & {
    sessions: number;
    deterministic?: DeterministicSyncResult;
    errors?: string[];
    extracted: number;
    swept: number;
    resolved: number;
    nextDueAt?: number;
    usage?: StewardUsage;
};
type Message = {
    role: TranscriptRole;
    text: string;
    atMs: number;
};
type SessionExcerpt = {
    sessionId: string;
    chatType: ChatType;
    audienceKey: string;
    channel?: string;
    nativeChannelId?: string;
    senderId?: string;
    maxSeq: number;
    messages: Message[];
    /** The last message was only partly emitted; resume it here next pass. */
    partial?: PartialMessage;
};
export type ExpectationExcerptRead = {
    excerpts: SessionExcerpt[];
    /** Latest unread evidence per attributed audience beyond this slice. */
    pendingThrough?: Map<string, number>;
    /** Messages still owed by a character or session budget: the earliest one's time, which capture must not pass. */
    resumeAtMs?: number;
    /** A conversation with owed in-window activity had no resolvable audience: left unconsumed until it resolves. */
    unattributedUnread?: true;
    /** The configured transcript database does not exist: nothing was read. */
    sourceUnavailable?: true;
};
/**
 * Eligible messages, redacted, per session, each in its own strict audience. A session whose audience identity is
 * incomplete (no provider, account, or native channel / sender id) is skipped, never pooled, and left unconsumed
 * (`unattributedUnread`). Pure and structured-cloneable: runs on the steward transcript worker.
 */
export declare function readExpectationExcerpts(input: StewardExcerptInput, ooda?: import("./ooda-transcript-reader.js").OodaTranscriptSource): ExpectationExcerptRead;
/** Scheduled Expectations pass. Only a live WorkStore attempt may write expectations or move the watermark. */
export declare function runExpectationsPass(options: ExpectationsPassOptions): Promise<ExpectationsPassResult>;
declare const VERDICT_CHOICES: {
    readonly still_open: {
        readonly definition: "The evidence does not mention this expectation, leaves it unverified, describes it only as discussed, planned, in progress or pending, or says it remains open or blocked.";
    };
    readonly resolved: {
        readonly definition: "The evidence explicitly states that this obligation, blocker or action was completed, approved, fixed or satisfied (for a prediction or decision outcome: that it came true).";
    };
    readonly broken: {
        readonly definition: "The evidence explicitly shows that this commitment or prediction failed, was cancelled or rejected, or proved false.";
    };
};
type DecisionVerdict = Extract<keyof typeof VERDICT_CHOICES, string>;
type DecisionQuestions = Record<string, ChoiceQuestion<DecisionVerdict>>;
type OpenExpectations = Record<string, {
    kind: ExpectationKind;
    channel?: string;
    summary: string;
    expectedState: string;
}>;
export type ExpectationDecisionModel = Pick<UnblockMemoryConfig["decisionModel"], "enabled" | "endpoint" | "model" | "apiKey" | "apiKeyFile">;
/** Seam for a batched d1.2 verdict call (defaults to `@unblocklabs/decisions` via `decideWithModel`). */
export type ExpectationDecide<S> = (state: S, questions: DecisionQuestions, options: {
    timeoutMs: number;
    signal?: AbortSignal;
}) => Promise<{
    answers: Record<string, ChoiceAnswer<DecisionVerdict> | undefined>;
}>;
/** A committed model resolution (reported after its write), e.g. for the OODA Signal Bus. */
export type ResolvedExpectation = {
    item: Expectation;
    status: ResolvedExpectationStatus;
    surprise: number;
};
export type OnExpectationsResolved = (resolved: readonly ResolvedExpectation[]) => void;
/** `hostCredential` (OODA) is consulted only after explicit config and the ambient Codex key; never for a set `apiKeyFile`. */
export declare function defaultExpectationDecide<S>(model: ExpectationDecisionModel, hostCredential?: HostDecisionCredential): Promise<ExpectationDecide<S> | undefined>;
export type ExpectationVerdictOptions<S> = {
    db: DatabaseSync;
    agentId: string;
    candidates: readonly Expectation[];
    /** The fresh evidence, keyed by its state name (the question asks whether `evidenceKey` resolves each item). */
    evidenceKey: string;
    state(openExpectations: OpenExpectations): S;
    decide: ExpectationDecide<S>;
    minConfidence: number;
    timeoutMs: number;
    batchSize: number;
    nowMs: number;
    /** Resolution note label and `resolutionEvidence` (merged with `{ verdict, probability }`). */
    label: string;
    evidence: Record<string, unknown>;
    signal?: AbortSignal;
    withFence?: (write: () => void) => void;
    onResolved?: OnExpectationsResolved;
};
/**
 * Batched d1.2 `still_open | resolved | broken` over `candidates`, applying only `resolved` / `broken` answers at
 * `>= minConfidence` with calibrated surprise. Preserve completed batches even when a later request fails.
 */
export declare function verifyExpectationsFromSignal<S>(options: ExpectationVerdictOptions<S> & {
    skipExpectationKeys?: ReadonlySet<string>;
}): Promise<{
    judgedKeys: string[];
    error?: undefined;
} | {
    judgedKeys: string[];
    error: unknown;
}>;
export declare function resolveExpectationVerdicts<S>(options: ExpectationVerdictOptions<S> & {
    onJudged?: (item: Expectation) => void;
}): Promise<number>;
export {};
