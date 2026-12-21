import { inventoryPeople, type ReviewManifest } from "./people-learning-inventory.js";
import { PeopleStore } from "./people-database.js";
import type { TranscriptSourceDescriptor } from "./transcript-source.js";
export type PeopleInventoryRequest = Omit<Parameters<typeof inventoryPeople>[0], "people" | "exportRoot" | "checkAbort" | "onCreate"> & {
    root: string;
    storePath: string;
    peoplePath: string;
    peopleOptions: ConstructorParameters<typeof PeopleStore>[1];
    legacyPath: string;
    workspaceOwners: string[];
    legacyBacklogMaxBytes?: number;
    control: SharedArrayBuffer;
    transcriptSource?: TranscriptSourceDescriptor;
};
declare function runInventory(request: PeopleInventoryRequest): Promise<{
    manifestFile: string;
    backlog: {
        id: string;
        status: string;
        coverage: unknown;
    }[];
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
}>;
export type PeopleInventoryResult = Awaited<ReturnType<typeof runInventory>>;
export {};
