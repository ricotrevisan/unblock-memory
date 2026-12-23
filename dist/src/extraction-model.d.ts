import { type ExtractionConfig, type ExtractionProposalLimits } from "./extraction-config.js";
export declare const EXTRACTION_VERSION: string;
export declare const EXTRACTION_INPUT_TARGET: number;
export declare const EXTRACTION_INPUT_LIMIT: number;
export type ExtractionMessage = {
    id: string;
    speaker: string;
    role: "user" | "assistant";
    text: string;
    timestamp: number;
    sourceMessageId?: string;
    textOffset?: number;
};
export type PriorMemory = {
    id: string;
    text: string;
    observedAt?: number;
};
export type MemoryProposal = {
    text: string;
    replaces: null;
    evidence: {
        messageId: string;
        quote: string;
    }[];
};
export declare function extractionInputTokens(messages: ExtractionMessage[], newIds: readonly string[]): number;
export declare function extractionOverhead(): number;
export declare function extractionMessageTokens(message: ExtractionMessage): number;
export declare function extractionMessageBytes(message: ExtractionMessage): number;
export declare function extractionValidationTranscriptBudget(): number;
type ProposeParams = {
    messages: ExtractionMessage[];
    newIds: string[];
    existing?: PriorMemory[];
    apiKey: string;
    endpoint?: string | null;
    model?: string;
    signal: AbortSignal;
    timeoutMs?: number;
} & ExtractionProposalLimits;
export declare function extractWithDecisionModel(params: ProposeParams, budgetedTokens?: number): Promise<MemoryProposal[]>;
type ValidationThresholds = Pick<ExtractionConfig, "minSupport" | "minRetention">;
type ValidationJudgment = {
    accepted: false;
    reason: "invalid_evidence" | "state_too_large";
} | {
    accepted: boolean;
    reason: "judged";
    scores: {
        supported: number;
        useful: number;
    };
    thresholds: ValidationThresholds;
};
export declare function validateExtractedMemories(params: {
    proposals: readonly MemoryProposal[];
    messages: ExtractionMessage[];
    newIds: string[];
    existing?: PriorMemory[];
    apiKey: string;
    endpoint?: string;
    model?: string;
    signal: AbortSignal;
    thresholds: ValidationThresholds;
    /** Packs judged in parallel; `1` (default) is serial, `0` is unlimited. */
    concurrency?: number;
}): Promise<ValidationJudgment[]>;
export {};
