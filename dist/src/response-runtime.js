import { DEFAULTS } from "./defaults.js";
import { hasMemoryTable, MEMORY_DATABASE } from "./memory-database.js";
import { dirname, join } from "node:path";
import { resolveAgentWorkspaceDir } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import { listAgentIds } from "openclaw/plugin-sdk/agent-runtime";
import { normalizeAgentIdStrict } from "openclaw/plugin-sdk/routing";
import { resolveSources } from "./sources.js";
import { auditResponses, responseCohort } from "./response-audit.js";
import { responseLookbackStart } from "./response-config.js";
import { ResponseAuditStore } from "./response-store.js";
import { dateOption } from "./date-option.js";
import { agentStateDir, agentTranscriptDatabase } from "./agent-paths.js";
import { afterStartupJitter } from "./startup-jitter.js";
/** Default `memory-responses tasks` page (`--limit 0` = every task). */
const DEFAULT_TASK_PAGE = 1000;
const hasResponseAudit = (path) => hasMemoryTable(path, "response_results", join(dirname(path), "response-audit.sqlite"));
const nonNegativeOption = (value, flag) => {
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n < 0)
        throw new Error(`${flag} must be a non-negative integer`);
    return n;
};
/** `workers`: the owning runtime's transcript worker tracker, once it exists (scheduled audits only). */
export function registerResponseAudit(api, config, workers) {
    const options = (cfg, id) => {
        const normalized = normalizeAgentIdStrict(id);
        if (!normalized.ok || !listAgentIds(cfg).includes(normalized.value))
            throw new Error("Unknown response-audit agent");
        const agentId = normalized.value;
        const state = agentStateDir(agentId);
        return { agentId, config, databasePath: agentTranscriptDatabase(cfg, agentId),
            storePath: join(state, MEMORY_DATABASE), indexPath: join(state, "index.sqlite"),
            peoplePath: join(state, MEMORY_DATABASE),
            sources: resolveSources(resolveAgentWorkspaceDir(cfg, agentId), config.corpora.filter(c => c.kind === "files")
                .filter(c => config.responseAudit.memoryCorpora.includes(c.name))) };
    };
    api.registerCli(({ program, config: cfg }) => {
        const cohort = () => responseCohort(config.responseAudit, config.decisionModel.model, config.decisionModel.endpoint);
        const root = program.command("memory-responses").description("Operator-only response quality audits and evidence-linked trend reports");
        root.command("audit").option("--agent <id>", "Agent id", "main").option("--dry-run", "Preview bounded coverage without inference or audit writes")
            .action(async (opts) => {
            const result = await auditResponses({ ...options(cfg, opts.agent), dryRun: opts.dryRun });
            console.log(JSON.stringify(result, null, 2));
            if (result.status === "unavailable")
                process.exitCode = 1;
        });
        root.command("report").option("--agent <id>", "Agent id", "main").option("--episode <id>", "Include one episode's judgments and source event references")
            .option("--since <date>", "Inclusive UTC date YYYY-MM-DD").option("--until <date>", "Exclusive UTC date YYYY-MM-DD")
            .option("--bucket <period>", "day or week", "week").option("--sender <id>", "Human sender ID; requires --account")
            .option("--account <scope>", "Provider account scope; requires --sender").option("--person <id>", "Linked people-store person ID")
            .option("--task-type <type>", "Task classification").option("--model <id>", "Agent model")
            .option("--max-rows <n>", "Newest episodes aggregated (0 = unlimited)", "0")
            .action((opts) => {
            if (opts.bucket !== "day" && opts.bucket !== "week")
                throw new Error("Bucket must be day or week");
            const maxRows = nonNegativeOption(opts.maxRows, "--max-rows");
            if (!config.responseAudit.enabled) {
                console.log(JSON.stringify({ status: "disabled" }));
                return;
            }
            const { storePath } = options(cfg, opts.agent);
            if (!hasResponseAudit(storePath)) {
                console.log(JSON.stringify({ status: "not_run" }));
                return;
            }
            const store = new ResponseAuditStore(storePath);
            try {
                console.log(JSON.stringify(store.report(cohort(), dateOption(opts.since, responseLookbackStart(config.responseAudit.lookbackDays, Date.now())), opts.episode, { until: dateOption(opts.until, Number.MAX_SAFE_INTEGER), bucket: opts.bucket, senderId: opts.sender,
                    accountScope: opts.account, personId: opts.person, taskType: opts.taskType, agentModel: opts.model, maxRows }), null, 2));
            }
            finally {
                store.close();
            }
        });
        const withStore = (agent, fn) => {
            if (!config.responseAudit.enabled)
                throw new Error("Response audit is disabled");
            const { storePath } = options(cfg, agent);
            if (!hasResponseAudit(storePath))
                throw new Error("Response audit has not run");
            const store = new ResponseAuditStore(storePath);
            try {
                console.log(JSON.stringify(fn(store, cohort()), null, 2));
            }
            finally {
                store.close();
            }
        };
        root.command("tasks").description("Operator-only response reviews; never automatically writes memories or preferences")
            .option("--agent <id>", "Agent id", "main").option("--id <id>", "One task with evidence")
            .option("--limit <n>", "Maximum tasks (0 = all)", String(DEFAULT_TASK_PAGE)).option("--offset <n>", "Skip this many newest tasks", "0")
            .action((opts) => {
            const limit = nonNegativeOption(opts.limit, "--limit"), offset = nonNegativeOption(opts.offset, "--offset");
            return withStore(opts.agent, (store, cohort) => {
                // Page natively in SQL; one look-ahead row reports whether more tasks follow.
                const tasks = store.reviews.list(cohort, opts.id, { limit: limit && Math.min(Number.MAX_SAFE_INTEGER, limit + 1), offset });
                return { tasks: limit ? tasks.slice(0, limit) : tasks, capped: limit > 0 && tasks.length > limit };
            });
        });
        root.command("review").requiredOption("--id <id>", "Task ID").requiredOption("--status <status>", "pending, resolved, dismissed or deferred")
            .requiredOption("--reviewer <kind>", "human or agent: provenance, not an authorization grant")
            .requiredOption("--note <text>", "Evidence-based decision; no automatic whisperer write")
            .requiredOption("--evidence-hash <hash>", "Evidence hash returned by memory-responses tasks")
            .option("--agent <id>", "Agent id", "main")
            .action((opts) => withStore(opts.agent, (store, cohort) => {
            store.reviews.decide(cohort, opts.id, opts.status, opts.reviewer, opts.note, undefined, { expectedEvidenceHash: opts.evidenceHash });
            return store.reviews.list(cohort, opts.id);
        }));
        root.command("annotate").option("--agent <id>", "Agent id", "main").requiredOption("--date <date>", "UTC date YYYY-MM-DD")
            .requiredOption("--kind <kind>", "model, prompt, deployment or other").requiredOption("--note <text>", "Known change; correlation is not causation")
            .action((opts) => withStore(opts.agent, store => ({ id: store.reviews.annotate(dateOption(opts.date, NaN), opts.kind, opts.note) })));
        root.command("retry-failed").description("Reset failed stage retries without discarding successful judgments; next audit performs the work")
            .option("--agent <id>", "Agent id", "main")
            .action((opts) => withStore(opts.agent, (store, cohort) => store.retryFailed(cohort)));
    }, { descriptors: [{ name: "memory-responses", description: "Audit human-agent exchanges and report quality signals", hasSubcommands: true }] });
    if (api.registrationMode === "cli-metadata" || !config.responseAudit.enabled || !config.decisionModel.enabled || !config.responseAudit.intervalMinutes)
        return;
    let timer, running, lifetime = new AbortController();
    let cancelStart = () => { };
    const tick = () => {
        if (running || lifetime.signal.aborted)
            return;
        const signal = lifetime.signal;
        running = (async () => {
            for (const id of listAgentIds(api.config)) {
                if (signal.aborted)
                    break;
                try {
                    const params = options(api.config, id);
                    const store = new ResponseAuditStore(params.storePath);
                    let due;
                    try {
                        due = store.claimScheduled(Date.now(), config.responseAudit.intervalMinutes * 60_000);
                    }
                    finally {
                        store.close();
                    }
                    if (!due)
                        continue;
                    const result = await auditResponses({ ...params, signal, workers: workers?.() });
                    if (result.status === "unavailable")
                        api.logger.warn("unblock-memory response audit unavailable; inspect operator report");
                }
                catch {
                    api.logger.warn("unblock-memory response audit unavailable");
                }
            }
        })().catch(() => { api.logger.warn("unblock-memory response audit unavailable"); }).finally(() => { running = undefined; });
    };
    api.on("gateway_start", () => {
        cancelStart();
        if (timer)
            clearInterval(timer);
        lifetime.abort();
        lifetime = new AbortController();
        // Staggered against the other schedulers so a gateway boot doesn't stampede SQLite.
        cancelStart = afterStartupJitter("responseAudit", () => {
            // A minute poll honors durable due times without relying on process uptime.
            timer = setInterval(tick, DEFAULTS.responseAudit.pollIntervalMs);
            timer.unref();
            tick(); // New schedules wait one interval; overdue schedules get one bounded attempt.
        });
    });
    api.on("gateway_stop", async () => {
        cancelStart();
        if (timer)
            clearInterval(timer);
        timer = undefined;
        lifetime.abort();
        await running;
    });
}
