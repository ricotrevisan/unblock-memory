import type { OutboundIntentRecord } from "@unblocklabs/ooda-sdk";
type Window = {
    from: number;
    through: number;
};
export type OutcomeTranscriptRequest = Window & ({
    sessionId: string;
} | {
    runId: string;
});
export type OutcomeReply = {
    at: number;
    id: string;
};
export type OutcomeBranchEvidence = {
    generation: string;
    maxSeq: number;
    users: number[];
    replies: Map<string, OutcomeReply[]>;
};
export type OutcomeTranscriptResult = {
    intents: OutboundIntentRecord[];
} | {
    branch?: OutcomeBranchEvidence;
    error?: string;
};
export {};
