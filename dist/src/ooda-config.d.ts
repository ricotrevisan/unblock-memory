import type { ConversationRecord, OodaHostContext, TurnLane } from "@unblocklabs/ooda-sdk";
import { type LegacyImport } from "./qmd-legacy-import.js";
import type { SessionMetadata } from "./session-projector.js";
export declare function resolveOodaPath(value: string, base: string): string;
export declare function oodaConversationAudience(conversation: ConversationRecord): string | undefined;
type ConfigHost = Pick<OodaHostContext, "configPath" | "agentId" | "workspace" | "stateDir" | "timezone" | "pluginConfig"> & {
    transcripts: Pick<OodaHostContext["transcripts"], "agentId" | "dbPath" | "readerModuleUrl" | "getConversation">;
};
export declare function resolveOodaConfig(host: ConfigHost, raw?: Record<string, unknown>): {
    env: {
        host: "ooda";
        agentId: string;
        workspaceDir: string;
        stateDir: string;
        indexPath: string;
        dbPath: string;
        timezone: string;
        transcriptSource: {
            kind: "ooda";
            agentId: string;
            dbPath: string;
            moduleUrl: string;
        };
    };
    config: import("./config.js").UnblockMemoryConfig;
    lanes: TurnLane[];
    intervalMs: number;
    wakeDeadlineMs: number;
    syncRetry: {
        initialMs: number;
        maxMs: number;
    };
    embeddings: boolean;
    legacyImport: LegacyImport | undefined;
    scopeFor: (callerId: string | undefined) => {
        conversation: (target: ConversationRecord) => boolean;
        session: (target: SessionMetadata) => boolean;
    } | undefined;
    unscopedRecall: (type: string) => boolean;
};
export {};
