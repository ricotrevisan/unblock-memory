export declare function shiftDate(day: string, days: number): string;
export declare function reviewWindow(now: number, timezone: string, kind: "nightly" | "weekly", day?: string): {
    localDay: string;
    timezone: string;
    since: number;
    until: number;
};
import type { PeopleLearningStore } from "./people-learning-store.js";
/** Nightly is fresh for the latest completed local day; weekly for any of the last seven. */
export declare function freshPeopleReview(ledger: Pick<PeopleLearningStore, "get">, kind: "nightly" | "weekly", timezone: string, now: number): {
    manifest: import("./people-learning-inventory.js").ReviewManifest;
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
