import type { DatabaseSync } from "node:sqlite";
import { Type, type Static } from "typebox";
import type { ChatType } from "./config.js";
import { type EmotionalSalienceOptions, type EmotionalSalienceSignal } from "./emotional-salience.js";
import { type ExpectationChatType } from "./expectations-store.js";
import type { StewardRunner, StewardUsage } from "./steward-runner.js";
import { type PartialMessage, type StewardExcerptInput, type TranscriptRole } from "./steward-transcript.js";
import type { WorkStore } from "./work-store.js";
import type { SyntheticInputFilterConfig } from "./synthetic-input.js";
export declare const CAPTAINS_LOG_KIND = "captains_log";
export declare const CAPTAINS_LOG_SCHEMA: Type.TObject<{
    shouldAppend: Type.TBoolean;
    entries: Type.TArray<Type.TObject<{
        topic: Type.TString;
        summary: Type.TString;
        blocked: Type.TOptional<Type.TBoolean>;
        sessionRefs: Type.TOptional<Type.TArray<Type.TString>>;
        /** Opaque message handles (`m1`, …) the entry rests on; only salience-cued messages carry one. */
        messageRefs: Type.TOptional<Type.TArray<Type.TString>>;
    }>>;
    skipReason: Type.TOptional<Type.TString>;
}>;
declare const CAPTURED_ENTRY: Type.TObject<{
    topic: Type.TString;
    summary: Type.TString;
    blocked: Type.TBoolean;
    channels: Type.TArray<Type.TString>;
    sessionRefs: Type.TArray<Type.TString>;
    audienceKey: Type.TOptional<Type.TString>;
    nativeChannels: Type.TOptional<Type.TArray<Type.TString>>;
    salienceScore: Type.TOptional<Type.TNumber>;
    emotionalIntensity: Type.TOptional<Type.TNumber>;
    relativeSalience: Type.TOptional<Type.TNumber>;
    salienceSignals: Type.TOptional<Type.TObject<{
        highSalience: Type.TBoolean;
        /** `message`: cited via `messageRefs`; `session`: the single salient message of the only cited session. */
        grounding: Type.TUnion<[Type.TLiteral<"message">, Type.TLiteral<"session">]>;
        label: Type.TString;
        signals: Type.TArray<Type.TObject<{
            ref: Type.TString;
            sessionId: Type.TString;
            messageId: Type.TString;
            salienceScore: Type.TNumber;
            absoluteIntensity: Type.TUnion<[Type.TNumber, Type.TNull]>;
            relativeIntensityPercentile: Type.TUnion<[Type.TNumber, Type.TNull]>;
            maxEmotionUnusualness: Type.TUnion<[Type.TNumber, Type.TNull]>;
            valence: Type.TUnion<[Type.TNumber, Type.TNull]>;
            dominantEmotion: Type.TUnion<[Type.TString, Type.TNull]>;
            label: Type.TString;
            highSalience: Type.TBoolean;
        }>>;
    }>>;
}>;
type CapturedEntry = Static<typeof CAPTURED_ENTRY>;
declare const ARTIFACT: Type.TObject<{
    pendingAppend: Type.TOptional<Type.TObject<{
        day: Type.TString;
        hash: Type.TString;
        sectionChars: Type.TInteger;
        priorMatches: Type.TInteger;
        capturedAtMs: Type.TInteger;
        sessionMaxSeq: Type.TRecord<"^.*$", Type.TInteger>;
        sessionPartial: Type.TOptional<Type.TRecord<"^.*$", Type.TObject<{
            seq: Type.TInteger;
            offset: Type.TInteger;
            contentHash: Type.TOptional<Type.TString>;
        }>>>;
        /** Capture time held back for messages a budget still owes (older receipts advance to `capturedAtMs`). */
        resumeAtMs: Type.TOptional<Type.TInteger>;
        entries: Type.TOptional<Type.TArray<Type.TObject<{
            topic: Type.TString;
            summary: Type.TString;
            blocked: Type.TBoolean;
            channels: Type.TArray<Type.TString>;
            sessionRefs: Type.TArray<Type.TString>;
            audienceKey: Type.TOptional<Type.TString>;
            nativeChannels: Type.TOptional<Type.TArray<Type.TString>>;
            salienceScore: Type.TOptional<Type.TNumber>;
            emotionalIntensity: Type.TOptional<Type.TNumber>;
            relativeSalience: Type.TOptional<Type.TNumber>;
            salienceSignals: Type.TOptional<Type.TObject<{
                highSalience: Type.TBoolean;
                /** `message`: cited via `messageRefs`; `session`: the single salient message of the only cited session. */
                grounding: Type.TUnion<[Type.TLiteral<"message">, Type.TLiteral<"session">]>;
                label: Type.TString;
                signals: Type.TArray<Type.TObject<{
                    ref: Type.TString;
                    sessionId: Type.TString;
                    messageId: Type.TString;
                    salienceScore: Type.TNumber;
                    absoluteIntensity: Type.TUnion<[Type.TNumber, Type.TNull]>;
                    relativeIntensityPercentile: Type.TUnion<[Type.TNumber, Type.TNull]>;
                    maxEmotionUnusualness: Type.TUnion<[Type.TNumber, Type.TNull]>;
                    valence: Type.TUnion<[Type.TNumber, Type.TNull]>;
                    dominantEmotion: Type.TUnion<[Type.TString, Type.TNull]>;
                    label: Type.TString;
                    highSalience: Type.TBoolean;
                }>>;
            }>>;
        }>>>;
    }>>;
    schemaVersion: Type.TLiteral<1>;
    lastCapturedAtMs: Type.TInteger;
    sessionMaxSeq: Type.TRecord<"^.*$", Type.TInteger>;
    sessionPartial: Type.TOptional<Type.TRecord<"^.*$", Type.TObject<{
        seq: Type.TInteger;
        offset: Type.TInteger;
        contentHash: Type.TOptional<Type.TString>;
    }>>>;
    lastEntryHash: Type.TOptional<Type.TString>;
    /** The earliest window start a source-unavailable pass could not read: the next window opens no later than this. */
    resumeAtMs: Type.TOptional<Type.TInteger>;
}>;
export type CaptainsLogWatermark = Omit<Static<typeof ARTIFACT>, "pendingAppend">;
export type CaptainsLogEntry = Omit<CapturedEntry, "salienceSignals"> & {
    id: string;
    agentId: string;
    day: string;
    capturedAtMs: number;
    sectionHash: string;
    ordinal: number;
    resolvedAtMs: number | null;
    resolutionNote: string | null;
};
/**
 * `[BLOCKED]` entries first, then high-salience entries (strongest first), then newest captures, with entries from each
 * section in rendered order. Zero or omitted limit is unlimited.
 */
export declare function listCaptainsLogEntries(db: DatabaseSync, options: {
    agentId: string;
    day?: string;
    sinceMs?: number;
    blockedOnly?: boolean;
    openOnly?: boolean;
    limit?: number;
    audienceKey?: string;
}): CaptainsLogEntry[];
export type CaptainsLogPassOptions = {
    agentId: string;
    /** The live OpenClaw agent database, not the plugin work database. */
    databasePath: string;
    transcriptSource?: StewardExcerptInput["transcriptSource"];
    ignoreDueAt?: boolean;
    workspaceDir: string;
    runner: Pick<StewardRunner, "complete">;
    owner: string;
    timezone?: string;
    intervalMinutes?: number;
    /** Session window per pass; `0` = all history. */
    lookbackMinutes?: number;
    maxSessionsPerRun?: number;
    /** Text character budget per session; zero is unlimited. */
    maxCharsPerSession?: number;
    /** Character budget for the tail of the daily log sent to Steward; zero is unlimited. */
    maxExistingLogChars?: number;
    timeoutMs?: number;
    excludeChatTypes?: readonly ChatType[];
    /**
     * Audience chat types written to shared `memory/YYYY-MM-DD.md` (default `["workspace", "channel"]`; add `"group"` or
     * `"direct"` to opt in). Entries outside this list still persist in `captains_log_entries` under their `audience_key`.
     */
    dailyLogChatTypes?: readonly ExpectationChatType[];
    /** Consecutive provider-wide failures before stopping the audience loop early (default 2; `0` = never bail). */
    maxConsecutiveFailures?: number;
    /** Cooperative wall-clock budget in minutes checked between audience calls (`0` = unlimited). */
    maxPassMinutes?: number;
    /**
     * Cue emotionally salient human messages (Inside Out grades in the work database) to Steward, persist grounded salience
     * privately in the ledger, and rank salient entries right behind blockers. Missing or late grades never block capture.
     * Default true.
     */
    includeEmotionalSalience?: boolean;
    /** A message is cued once its salience score (0..1) reaches this. Defaults to the salience reader's default. */
    minSalienceScore?: number;
    /** A message is cued once its absolute intensity (0..3) reaches this. Defaults to the salience reader's default. */
    minAbsoluteIntensity?: number;
    /** Person-relative spikes count only from this absolute intensity (0..3) up. Defaults to the salience reader's default. */
    minRelativeIntensity?: number;
    /** Prior intensity grades a person needs before relative intensity counts (`insideOut.baselineMinInteractions`). */
    baselineMinInteractions?: number;
    /** Remaining salience weights and thresholds; the top-level thresholds above take precedence. */
    salience?: EmotionalSalienceOptions;
    signal?: AbortSignal;
    leaseMs?: number;
    heartbeatMs?: number;
    syntheticInput?: SyntheticInputFilterConfig;
    now?: () => number;
} & ({
    workStore: WorkStore;
    dryRun?: boolean;
    previewDb?: never;
} | {
    workStore?: never;
    dryRun: true;
    previewDb: DatabaseSync | undefined;
});
/** A Captain's Log entry as just appended, with its durable ledger id. */
type AppendedCaptainsLogEntry = Omit<CapturedEntry, "salienceSignals"> & {
    id: string;
};
type PassOutcome = {
    status: "empty" | "not_due" | "already_running" | "aborted";
} | {
    status: "no_append";
    skipReason?: string;
} | {
    status: "preview";
    filePath: string;
    markdown: string;
} | {
    status: "appended";
    filePath: string;
    markdown: string;
    /** Fingerprint of the appended section; `entries[].id` are the `captains_log_entries` rows it committed. */
    sectionHash: string;
    capturedAtMs: number;
    entries: AppendedCaptainsLogEntry[];
} | {
    status: "failed";
    reason: string;
};
export type CaptainsLogPassResult = {
    sessions: number;
    nextDueAt?: number;
    usage?: StewardUsage;
    recoveredEntryIds?: string[];
    distillationError?: string;
    errors?: string[];
} & PassOutcome;
type Message = {
    role: TranscriptRole;
    text: string;
};
type SessionExcerpt = {
    sessionId: string;
    chatType: ChatType;
    channel?: string;
    nativeChannelId?: string;
    audienceKey?: string;
    maxSeq: number;
    messages: Message[];
    /** The last message was only partly emitted; resume it here next pass. */
    partial?: PartialMessage;
};
/** An excerpt message with its opaque prompt handle (`m1`, …) and its exact transcript message id. */
type ExcerptMessage = Message & {
    ref: string;
    messageId: string;
    salience?: EmotionalSalienceSignal;
};
type CaptainsLogExcerpt = Omit<SessionExcerpt, "messages"> & {
    messages: ExcerptMessage[];
};
export type CaptainsLogExcerptRead = {
    excerpts: CaptainsLogExcerpt[];
    /** Messages still owed by a character or session budget: the earliest one's time, which capture must not pass. */
    resumeAtMs?: number;
    /** The configured transcript database does not exist: nothing was read, so capture time must not move. */
    sourceUnavailable?: true;
};
/** Pure, structured-cloneable excerpt read: runs on the steward transcript worker (see `runStewardExcerptRead`). */
export declare function readCaptainsLogExcerpts(input: StewardExcerptInput, ooda?: import("./ooda-transcript-reader.js").OodaTranscriptSource): CaptainsLogExcerptRead;
/**
 * Checked append to `<dir>/<day>.md` (e.g. Overnight shift notes): the directory and log are never followed through a
 * symlink (no-follow open + inode recheck), and the write is fsynced. Returns the log path.
 */
export declare function appendDailyLogFile(dir: string, day: string, markdown: string): string;
/** Scheduled pass (or read-only preview). Only a live WorkStore attempt may append or move the watermark. */
export declare function runCaptainsLogPass(options: CaptainsLogPassOptions): Promise<CaptainsLogPassResult>;
export {};
