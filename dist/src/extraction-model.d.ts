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
/** Why items the model returned never became proposals. Counts only: a dropped item's text is not kept anywhere. */
export type ProposalDrops = {
    /** Items in the model's answer, before any filtering. */
    returned: number;
    /** Items present in an answer suppressed by `p_null === 1`. */
    nullAnswer: number;
    blank: number;
    lowConfidence: number;
    /** No quote could be located in the transcript for the item. */
    unmappedQuote: number;
    /** More quotes than `maxEvidencePerProposal`, a quote over `maxQuoteChars`, or a lone surrogate. */
    evidenceLimits: number;
    /** Every quote came from context; none from a message new to this chunk. */
    noNewEvidence: number;
    duplicate: number;
    /** Left unexamined once `maxProposals` was reached. */
    overCap: number;
};
export declare const emptyProposalDrops: () => ProposalDrops;
export declare function extractWithDecisionModel(params: ProposeParams, budgetedTokens?: number, drops?: ProposalDrops): Promise<MemoryProposal[]>;
type ValidationThresholds = Pick<ExtractionConfig, "minSupport" | "minRetention">;
type ValidationJudgment = {
    accepted: false;
    reason: "invalid_evidence" | "state_too_large";
} | {
    accepted: boolean;
    reason: "judged";
    supportChoice?: "supported" | "contradicted" | "unsupported";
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
