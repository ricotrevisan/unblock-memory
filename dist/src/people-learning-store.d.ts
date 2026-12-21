import type { DatabaseSync } from "node:sqlite";
import { Type, type Static } from "typebox";
import type { ReviewManifest } from "./people-learning-inventory.js";
export declare function peopleSourceRevision(db: DatabaseSync): string;
export declare class PeopleSourceConflict extends Error {
}
export declare function retryPeopleSource<T>(attempt: () => T): T;
export declare const LEARNING_RECEIPT_SCHEMA: Type.TObject<{
    manifestRevision: Type.TOptional<Type.TString>;
    peopleReviews: Type.TArray<Type.TObject<{
        reason: Type.TString;
        sourceRefs: Type.TArray<Type.TString>;
        reviewedAt: Type.TString;
        personId: Type.TString;
        status: Type.TEnum<["reviewed", "no_interactions", "unresolved"]>;
        sessionIds: Type.TArray<Type.TString>;
    }>>;
    assertionReviews: Type.TArray<Type.TObject<{
        reason: Type.TString;
        sourceRefs: Type.TArray<Type.TString>;
        reviewedAt: Type.TString;
        assertionId: Type.TString;
        disposition: Type.TEnum<["revalidated", "corrected", "retired", "unresolved"]>;
        correctionsCheckedAt: Type.TOptional<Type.TString>;
    }>>;
    sourceGapReviews: Type.TArray<Type.TObject<{
        reason: Type.TString;
        sourceRefs: Type.TArray<Type.TString>;
        reviewedAt: Type.TString;
        sourceGapId: Type.TString;
        status: Type.TEnum<["resolved", "unresolved"]>;
    }>>;
    analysis: Type.TObject<{
        status: Type.TEnum<["complete", "not_approved", "unresolved"]>;
        reason: Type.TString;
    }>;
    changes: Type.TArray<Type.TObject<{
        personId: Type.TString;
        changeId: Type.TString;
    }>>;
    executionFollowups: Type.TArray<Type.TString>;
}>;
export type LearningReceipt = Static<typeof LEARNING_RECEIPT_SCHEMA>;
export type RecordAnalysisOptions = {
    expectedManifestRevision?: string;
    startedAt?: number;
    recordedAt?: number;
    generation?: number;
    sequence?: number;
    instanceId?: string;
};
type CoverageResult = ReturnType<typeof verifyLearningCoverage>;
type CheckpointResult = {
    receiptId: string;
    manifestRevision: string;
    backlog: ReturnType<PeopleLearningStore["backlog"]>;
} & CoverageResult;
export declare function manifestRevision(manifest: ReviewManifest): string;
export declare function verifyLearningCoverage(manifest: ReviewManifest, receipt: LearningReceipt, now?: number): {
    status: "complete" | "partial" | "invalid";
    expectedPeople: number;
    expectedSessions: number;
    expectedAssertions: number;
    missing: string[];
    errors: string[];
    unresolved: string[];
};
export declare class PeopleLearningStore {
    #private;
    readonly agentId: string;
    constructor(path: string, agentId: string);
    close(): void;
    sourceRevision(): string;
    hasInventory(revision: string): boolean;
    artifactIsReferenced(path: string): boolean;
    recordAnalysis(id: string, status: "complete" | "unresolved", result: unknown, basis: string, options?: RecordAnalysisOptions): {
        recorded: boolean;
        reason?: "manifest_changed" | "superseded";
    };
    analysis(id: string): Record<string, import("node:sqlite").SQLOutputValue> | undefined;
    begin(manifest: ReviewManifest, beforeCommit?: (manifest: ReviewManifest) => void, validateSource?: () => void, onCommit?: () => void): {
        manifest: ReviewManifest;
        manifestRevision: string;
        receipt: {
            manifestRevision?: string | undefined;
            analysis: {
                status: "complete" | "unresolved" | "not_approved";
                reason: string;
            };
            changes: {
                personId: string;
                changeId: string;
            }[];
            peopleReviews: {
                status: "reviewed" | "no_interactions" | "unresolved";
                personId: string;
                reason: string;
                reviewedAt: string;
                sessionIds: string[];
                sourceRefs: string[];
            }[];
            assertionReviews: {
                correctionsCheckedAt?: string | undefined;
                reason: string;
                disposition: "retired" | "unresolved" | "revalidated" | "corrected";
                reviewedAt: string;
                sourceRefs: string[];
                assertionId: string;
            }[];
            sourceGapReviews: {
                status: "resolved" | "unresolved";
                reason: string;
                reviewedAt: string;
                sourceRefs: string[];
                sourceGapId: string;
            }[];
            executionFollowups: string[];
        } | undefined;
        status: string;
        coverage: unknown;
    };
    planMissedWindows(manifest: ReviewManifest, checkAbort?: () => void): void;
    get(id: string): {
        manifest: ReviewManifest;
        manifestRevision: string;
        receipt: {
            manifestRevision?: string | undefined;
            analysis: {
                status: "complete" | "unresolved" | "not_approved";
                reason: string;
            };
            changes: {
                personId: string;
                changeId: string;
            }[];
            peopleReviews: {
                status: "reviewed" | "no_interactions" | "unresolved";
                personId: string;
                reason: string;
                reviewedAt: string;
                sessionIds: string[];
                sourceRefs: string[];
            }[];
            assertionReviews: {
                correctionsCheckedAt?: string | undefined;
                reason: string;
                disposition: "retired" | "unresolved" | "revalidated" | "corrected";
                reviewedAt: string;
                sourceRefs: string[];
                assertionId: string;
            }[];
            sourceGapReviews: {
                status: "resolved" | "unresolved";
                reason: string;
                reviewedAt: string;
                sourceRefs: string[];
                sourceGapId: string;
            }[];
            executionFollowups: string[];
        } | undefined;
        status: string;
        coverage: unknown;
    } | undefined;
    backlog(): {
        id: string;
        status: string;
        coverage: unknown;
    }[];
    checkpoint(id: string, input: unknown, now?: number, checkSaves?: (receipt: LearningReceipt, manifest: ReviewManifest) => string[], finalize?: (receiptId: string, db: DatabaseSync, manifest: ReviewManifest) => void, expectedManifestRevision?: string, options?: {
        collectAssertions?: (manifest: ReviewManifest) => ReviewManifest["assertions"];
        beforeManifestCommit?: (manifest: ReviewManifest) => void;
        shouldFinalize?: (manifest: ReviewManifest) => boolean;
    }): CheckpointResult;
}
export {};
