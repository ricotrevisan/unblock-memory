import { join } from "node:path";
import { listAgentIds } from "openclaw/plugin-sdk/agent-runtime";
import { resolveAgentWorkspaceDir } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { agentStateDir, agentTranscriptDatabase } from "./agent-paths.js";
import { MEMORY_DATABASE } from "./memory-database.js";
import { createStewardRuntime, registerStewardCli, type StewardRuntimeOptions } from "./steward-runtime.js";
import { WorkStore } from "./work-store.js";

export function registerStewardRuntime(api: OpenClawPluginApi, options: StewardRuntimeOptions) {
  const config = options.pluginConfig;
  const resolved = {
    ...options,
    dbPathForAgent: options.dbPathForAgent ?? (agentId => join(agentStateDir(agentId), MEMORY_DATABASE)),
    transcriptDbForAgent: options.transcriptDbForAgent ?? agentTranscriptDatabase,
    workspaceDirForAgent: options.workspaceDirForAgent ?? resolveAgentWorkspaceDir,
    listAgents: options.listAgents ?? listAgentIds,
    openWorkStore: options.openWorkStore ?? (dbPath => new WorkStore(dbPath)),
    peopleInventory: config ? (cfg, agentId) => ({ config, async ensure(signal) {
      const { ensurePeopleLearningManifests } = await import("./people-learning-runtime.js");
      return ensurePeopleLearningManifests({ cfg, config, agentId, signal });
    } }) : undefined,
  } satisfies Parameters<typeof createStewardRuntime>[1];
  const runtime = createStewardRuntime(api, resolved);
  registerStewardCli(api, resolved, resolved.dbPathForAgent, resolved.openWorkStore, resolved.transcriptDbForAgent, resolved.workspaceDirForAgent, runtime.runNow);
  return runtime;
}
