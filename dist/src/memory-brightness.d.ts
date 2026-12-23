import { DatabaseSync } from "node:sqlite";
import { type WorkerTracker } from "./worker-threads.js";
export declare const BRIGHTNESS_RECIPES: readonly ["off", "actr_v1", "outcome_v1", "emotion_v1"];
export type BrightnessRecipe = typeof BRIGHTNESS_RECIPES[number];
export type BrightnessConfig = {
    recipe: BrightnessRecipe;
    weight: number;
    decayRate: number;
    lookbackDays: number;
    maxBoost: number;
    emotionDecayStretch?: number;
    emotionMaxBonus?: number;
};
export declare const DEFAULT_BRIGHTNESS_CONFIG: Required<BrightnessConfig>;
export type BrightnessScore = {
    score: number;
    normalized: number;
    recipe: BrightnessRecipe;
    samples: number;
    emotionSalience?: number;
    /** Net additive contribution to the raw score, including stretched outcome decay. */
    emotionBonus?: number;
};
export declare function brightnessRecipeHash(recipe: BrightnessRecipe): string;
export declare function memorySubjectId(_corpus: string, path: string): string;
/** Missing or unavailable evidence is neutral. Never initialize or migrate a ledger on the search path. */
export declare function computeBrightnessMap(dbOrPath: DatabaseSync | string, options: Pick<BrightnessConfig, "recipe"> & Partial<Pick<BrightnessConfig, "decayRate" | "lookbackDays" | "emotionDecayStretch" | "emotionMaxBonus">> & {
    agentId: string;
    responseCohort?: string;
    subjects: readonly string[];
    nowMs?: number;
    /** Prior intensity grades a person needs before relative intensity counts (`insideOut.baselineMinInteractions`). */
    baselineMinInteractions?: number;
    /** Lock wait when opening by path (hot path: fail fast to neutral). */
    busyTimeoutMs?: number;
}): Map<string, BrightnessScore>;
export type BrightnessOptions = Parameters<typeof computeBrightnessMap>[1];
export type BrightnessRequest = {
    dbPath: string;
    options: BrightnessOptions;
};
type Scores = Map<string, BrightnessScore>;
/** One lazy, serial worker per ledger. Only the thread stays warm; each lookup opens and closes its own read-only DB. */
export declare function createBrightnessWorkerPool(tracker?: WorkerTracker): {
    lookup: (dbPath: string, options: BrightnessOptions, signal?: AbortSignal) => Promise<Scores>;
    start(): void;
    close(): Promise<void>;
};
/** Standalone callers own one lookup. The reply path should keep a pool instead. */
export declare function computeBrightnessMapAsync(dbPath: string, options: BrightnessOptions, runtime?: {
    signal?: AbortSignal;
    tracker?: WorkerTracker;
}): Promise<Scores>;
export {};
