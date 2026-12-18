import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { type StewardRuntimeOptions } from "./steward-runtime.js";
export declare function registerStewardRuntime(api: OpenClawPluginApi, options: StewardRuntimeOptions): {
    owner: string;
    tick: () => Promise<void>;
    stop: () => Promise<void>;
    runNow(agentId: string, signal: AbortSignal, kind?: string, dryRun?: boolean): Promise<unknown>;
    lastResults: () => Map<string, import("./steward-people-shadow.js").PeopleShadowPassResult>;
    lastCaptainsLogResults: () => Map<string, import("./steward-captains-log.js").CaptainsLogPassResult>;
    lastOutcomeLedgerResults: () => Map<string, import("./outcome-ledger.js").OutcomeLedgerPassResult>;
    lastExpectationsResults: () => Map<string, import("./steward-expectations.js").ExpectationsPassResult>;
    lastCrystalsResults: () => Map<string, import("./steward-crystals.js").CrystalsPassResult>;
    lastOvernightResults: () => Map<string, import("./steward-overnight.js").OvernightThinkingPassResult>;
    lastSkillsResults: () => Map<string, import("./steward-skills.js").StewardSkillsPassResult>;
    lastMaintenanceResults: () => Map<string, import("./steward-maintenance.js").StewardMaintenancePassResult>;
    enabled: boolean;
};
