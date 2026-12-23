import { DecisionError, matchesDecisionModel, type DecisionResult, type ExtractionResult, type FieldMap, type QuestionMap } from "@unblocklabs/decisions";
import { Type } from "typebox";
import type { UnblockMemoryConfig } from "./config.js";
export { matchesDecisionModel, DecisionError as DecisionRequestError, };
export declare const NOUL_SCHEMA: Type.TObject<{
    type: Type.TLiteral<"noul">;
    noul: Type.TNumber;
}>;
export declare const NOUL_ANSWERS_SCHEMA: Type.TObject<{
    answers: Type.TRecord<"^.*$", Type.TObject<{
        type: Type.TLiteral<"noul">;
        noul: Type.TNumber;
    }>>;
}>;
type DecisionRequestOptions = {
    apiKey: string;
    endpoint?: string;
    model?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
};
export declare const DEFAULT_DECISION_MODEL: string;
export declare function decisionModelScope(model?: string, endpoint?: string): string;
/** The only origin that may use the ambient `CODEX_LB_API_KEY`. */
export declare const CODEX_ORIGIN: string;
/** A conservative estimate of serialized size, not a model-specific tokenizer. Non-ASCII is budgeted separately. */
export declare function estimateDecisionTokens(value: unknown): number;
/** A decision-model deadline: the request's own timeout, or the caller's timed-out signal. */
export declare function isDecisionTimeout(error: unknown, signal: AbortSignal): boolean;
/** Validates a raw `{ type: "noul", noul: 0..1 }` answer from `decideRaw()`. */
export declare function readNoulScore(answer: unknown): number | undefined;
/** Distinguishes SDK answer-schema validation errors from invalid JSON transport replies. */
export declare function isInvalidDecisionSchemaError(error: unknown): boolean;
/** Safe, low-cardinality error fields (never raw bodies or credentials) for whisperer telemetry. */
export declare function decisionErrorFields(error: unknown): {
    code?: string;
    status?: number;
};
/**
 * A host-owned provider key lookup for the validated decision endpoint (e.g. OODA `resolveProviderCredential`).
 * Returns `undefined` when the host has no unambiguous match. The key is never logged.
 */
export type HostDecisionCredential = (endpoint: string) => string | undefined;
/**
 * Resolution order: explicit inline `apiKey`, explicit `apiKeyFile` (a missing file never selects another key), the
 * ambient `CODEX_LB_API_KEY` for the Codex origin only, then the host's provider key for the endpoint origin.
 */
export declare function resolveDecisionCredential(config: Pick<UnblockMemoryConfig["decisionModel"], "enabled" | "apiKey" | "apiKeyFile"> & {
    endpoint?: string;
}, hostCredential?: HostDecisionCredential): Promise<string | undefined>;
export type EffectiveExtractionModel = {
    endpoint?: string;
    model: string;
    timeoutMs: number;
};
/**
 * Effective extraction endpoint, model, and whisperer-stage timeout derived from `decisionModel` + optional
 * `extractionModel` overrides. Always computed at the callsite so hand-spread configs stay consistent.
 */
export declare function effectiveExtraction(decisionModel: Pick<UnblockMemoryConfig["decisionModel"], "endpoint" | "model" | "timeoutMs">, extractionModel?: UnblockMemoryConfig["extractionModel"]): EffectiveExtractionModel;
/** True when extraction reuses `decisionModel`'s exact credential (no explicit key override and same origin). */
export declare function sharesDecisionCredential(decisionModel: Pick<UnblockMemoryConfig["decisionModel"], "endpoint">, extractionModel?: UnblockMemoryConfig["extractionModel"]): boolean;
/**
 * Resolve extraction-model credentials with strict origin isolation:
 * 1. Explicit `extractionModel.apiKey` / `apiKeyFile` (fail-closed; never falls back to decision or host).
 * 2. Exact same origin as `decisionModel.endpoint` → reuses `resolveDecisionCredential(decisionModel, hostCredential)`.
 * 3. Distinct origin → resolves for the extraction origin alone (ambient `CODEX_LB_API_KEY` on Codex, else host key).
 */
export declare function resolveExtractionCredential(decisionModel: Pick<UnblockMemoryConfig["decisionModel"], "enabled" | "endpoint" | "apiKey" | "apiKeyFile">, extractionModel?: UnblockMemoryConfig["extractionModel"], hostCredential?: HostDecisionCredential): Promise<string | undefined>;
/** A shared, already-bound credential lookup (e.g. explicit config, then ambient env, then the host's provider key). */
export type DecisionCredentialSource = () => Promise<string | undefined>;
/** One build's consumers share credential I/O, but their abort signals and later builds stay independent. */
export declare function promptDecisionCredential(config: Parameters<typeof resolveDecisionCredential>[0], hostCredential?: HostDecisionCredential): () => Promise<string | undefined>;
/** Stop inference before the delivery deadline so completed answers can be ranked and rendered. */
export declare function decisionStageDeadline(signal: AbortSignal, budgetMs: number, renderReserveMs?: number, started?: number): {
    signal: AbortSignal;
    clear: () => void;
    hardAt: number | undefined;
    softAt: number | undefined;
    remainingSoftMs: () => number;
    admits: (floorMs: number) => boolean;
};
export type TurnBudget = ReturnType<typeof decisionStageDeadline>;
/** Typed extraction call backed directly by @unblocklabs/decisions. */
export declare function extractWithModel<const F extends FieldMap>(params: Omit<DecisionRequestOptions, "endpoint"> & {
    endpoint?: string | null;
}, state: string, fields: F, options?: {
    validateModel?: boolean;
}): Promise<ExtractionResult<F>>;
/** Typed decision call backed directly by @unblocklabs/decisions. */
export declare function decideWithModel<const Q extends QuestionMap>(params: DecisionRequestOptions, state: unknown, questions: Q, options?: {
    validateModel?: boolean;
    allowExtraAnswerKeys?: boolean;
}): Promise<DecisionResult<Q>>;
/**
 * Low-level raw JSON decision request backed by @unblocklabs/decisions `decideRaw()`,
 * for callers that intentionally tolerate partial multi-question responses (e.g. Safety Whisperer).
 */
export declare function requestDecision(params: DecisionRequestOptions, state: unknown, questions: unknown): Promise<unknown>;
