import type { DatabaseSync } from "node:sqlite";
import { responseOutcome } from "./response-outcome.js";
type Options = {
    agentId: string;
    cohort?: string;
    sinceMs?: number;
    untilMs?: number;
    nowMs?: number;
};
type Clock = {
    at: number;
    run: string;
    session: string;
};
type Episode = Clock & {
    id: string;
    inputHash: string;
    assessedAt: number;
    memoryGap: boolean;
    status: ReturnType<typeof responseOutcome>["status"];
    basis: string[];
    used: boolean;
};
type Skill = Clock & {
    path: string;
    id: string;
    recipe: string;
    fresh: boolean;
    mature: boolean;
    opened: boolean;
    unprompted: boolean;
    incidents: Episode[];
};
export declare function boundEpisodes(db: DatabaseSync, options: Options & {
    shortfallOnly?: boolean;
}): Episode[];
export declare function skillRouteSignals(db: DatabaseSync, options: Options): Skill[];
export declare function memorySignals(db: DatabaseSync, options: Options, subjects: string): {
    path: string;
    at: number;
    value: number;
}[] | undefined;
export declare function summarizeOutcomeSignals(db: DatabaseSync, options: Options & {
    recipeHash?: string;
}): {
    byRecipe: {
        [k: string]: {
            totalOutcomes: number;
            byVerdict: {
                helped: number;
                ignored: number;
                hurt: number;
            };
            bySubjectKind: {
                memory_hit: number;
                skill: number;
                person_whisper: number;
            };
            whisperUsedRate: number | null;
            skillOpenRate: number | null;
            shortfallsPer100Turns: number | null;
            signals: {
                whispers: {
                    proactive: {
                        delivered: number;
                        read: number;
                    };
                    manual: {
                        delivered: number;
                        read: number;
                    };
                };
                skills: {
                    mature: number;
                    opened: number;
                };
                audit: {
                    audited: number;
                    shortfalls: number;
                    bound: number;
                    auditCoverage: number | null;
                };
            };
        };
    };
    totalOutcomes: number;
    byVerdict: {
        helped: number;
        ignored: number;
        hurt: number;
    };
    bySubjectKind: {
        memory_hit: number;
        skill: number;
        person_whisper: number;
    };
    whisperUsedRate: number | null;
    skillOpenRate: number | null;
    shortfallsPer100Turns: number | null;
    signals: {
        whispers: {
            proactive: {
                delivered: number;
                read: number;
            };
            manual: {
                delivered: number;
                read: number;
            };
        };
        skills: {
            mature: number;
            opened: number;
        };
        audit: {
            audited: number;
            shortfalls: number;
            bound: number;
            auditCoverage: number | null;
        };
    };
};
export {};
