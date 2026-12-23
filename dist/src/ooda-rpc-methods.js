import { record } from "./guards.js";
import { dateOption } from "./date-option.js";
import { INSIDE_OUT_EMOTIONS } from "./emotion-baselines.js";
import { EXPECTATION_STATUSES } from "./expectations-store.js";
import { parseExtractionReportCursor } from "./extraction-store.js";
import { CRYSTAL_TIERS } from "./memory-crystals.js";
import { RESPONSE_ANNOTATION_KINDS, RESPONSE_MAX_NOTE } from "./response-reviews.js";
import { SKILL_PROPOSAL_KINDS, SKILL_PROPOSAL_STATUSES } from "./skill-proposals-store.js";
const families = {
    sync: ["run", "status"],
    extract: ["run", "report"],
    steward: ["status", "run", "shadow-report", "captains-log", "outcomes", "blockers", "expectations", "crystals",
        "overnight", "skills", "skill-review", "skill-apply", "skill-revert", "maintenance", "fleet-telemetry", "fleet-brief", "fleet-commons", "requeue"],
    responses: ["audit", "report", "tasks", "review", "annotate", "retry-failed"],
    emotions: ["link-people", "run", "baseline-refresh", "baselines", "drift", "purge", "report", "export"],
    people: ["inventory", "status"],
};
export const oodaRpcMethods = ["diagnostics", ...Object.entries(families).flatMap(([family, names]) => names.map(name => `${family}.${name}`))];
export const OODA_RPC_ENUMS = {
    skillReviewDecision: ["approved", "rejected"],
    fleetTelemetryFormat: ["json", "prometheus"],
    fleetBriefFormat: ["json", "markdown"],
    responseReviewStatus: ["pending", "resolved", "dismissed", "deferred"],
    responseReviewer: ["human", "agent"],
    peopleInventoryKind: ["nightly", "weekly"],
};
const buckets = ["day", "week"];
const session = { session: "text", sessionId: "text" };
const page = { limit: "int", offset: "int" };
const fleet = { agentAlias: "text", node: "text", push: "text", tokenFile: "text", pushTimeoutMs: "int" };
const emotionReport = { person: "text", session: "text", sender: "text", emotion: INSIDE_OUT_EMOTIONS, bucket: buckets,
    since: "date", min: "probability", deviationHistory: "bool" };
const stewardKinds = ["outcome_ledger", "expectations", "people_shadow", "captains_log", "memory_crystals", "overnight_thinking", "steward_skills", "steward_maintenance"];
const rpcArgs = {
    diagnostics: {},
    "sync.run": { force: "bool", wait: "bool" },
    "sync.status": {},
    "extract.run": { ...session, since: "date" },
    "extract.report": { limit: "int", after: "text" },
    "steward.status": { kind: "text" },
    "steward.run": { kind: stewardKinds },
    "steward.shadow-report": { manifest: "text" },
    "steward.captains-log": {},
    "steward.outcomes": { run: "bool", sinceHours: "number", recipeHash: "text" },
    "steward.blockers": { limit: "int" },
    "steward.expectations": { run: "bool", limit: "int", status: EXPECTATION_STATUSES },
    "steward.crystals": { run: "bool", limit: "int", tier: CRYSTAL_TIERS },
    "steward.overnight": { run: "bool", limit: "int" },
    "steward.skills": { run: "bool", limit: "int", status: SKILL_PROPOSAL_STATUSES, kind: SKILL_PROPOSAL_KINDS },
    "steward.skill-review": { id: "required", decision: OODA_RPC_ENUMS.skillReviewDecision, approve: "bool", reject: "bool", by: "text", note: "text" },
    "steward.skill-apply": { id: "required", targetDir: "text", lockWaitMs: "int", lockStaleMs: "int" },
    "steward.skill-revert": { id: "required", by: "text", note: "text", lockWaitMs: "int", lockStaleMs: "int" },
    "steward.maintenance": { run: "bool" },
    "steward.fleet-telemetry": { ...fleet, sinceHours: "number", format: OODA_RPC_ENUMS.fleetTelemetryFormat },
    "steward.fleet-brief": { ...fleet, limit: "int", dueSoonHours: "number", format: OODA_RPC_ENUMS.fleetBriefFormat },
    "steward.fleet-commons": { sync: "bool" },
    "steward.requeue": { kind: "text", scope: "required" },
    "responses.audit": {},
    "responses.report": { since: "date", until: "date", episode: "text", bucket: buckets, sender: "text",
        account: "text", person: "text", taskType: "text", model: "text", maxRows: "int" },
    "responses.tasks": { ...page, id: "text" },
    "responses.review": { id: "required", evidenceHash: "required", note: "required", status: OODA_RPC_ENUMS.responseReviewStatus, reviewer: OODA_RPC_ENUMS.responseReviewer },
    "responses.annotate": { date: "date", kind: RESPONSE_ANNOTATION_KINDS, note: "required" },
    "responses.retry-failed": {},
    "emotions.link-people": {},
    "emotions.run": { ...session, retry: "bool" },
    "emotions.baseline-refresh": {},
    "emotions.baselines": { person: "text", since: "date" },
    "emotions.drift": { person: "text", rubric: "text", cohort: "text", recentWeeks: "int", anchorWeeks: "int", flaggedOnly: "bool" },
    "emotions.purge": { person: "required", grades: "bool" },
    "emotions.report": emotionReport,
    "emotions.export": emotionReport,
    "people.inventory": { kind: OODA_RPC_ENUMS.peopleInventoryKind, day: "day" },
    "people.status": {},
};
const dryRunMethods = new Set(["responses.audit", "emotions.purge", "steward.skill-apply", "steward.captains-log"]);
const common = { agentId: "text", timeoutMs: "int", dryRun: "bool", requestId: "text" };
export const oodaCancelMethod = "request.cancel";
const toCliFlag = (key) => key.replace(/[A-Z]/gu, letter => `-${letter.toLowerCase()}`);
/** CLI flag categories derived from the RPC schema (excluding CLI-only transport flags and internal `agentId`/`requestId`/`timeoutMs`). */
export const oodaCliFlags = (() => {
    const booleans = new Set(["dry-run"]);
    const numbers = new Set();
    const strings = new Set();
    for (const fields of Object.values(rpcArgs)) {
        for (const [key, rule] of Object.entries(fields)) {
            const flag = toCliFlag(key);
            if (rule === "bool")
                booleans.add(flag);
            else if (rule === "int" || rule === "number" || rule === "probability")
                numbers.add(flag);
            else
                strings.add(flag);
        }
    }
    return { booleans: [...booleans], numbers: [...numbers], strings: [...strings] };
})();
const invalid = (message) => { throw Object.assign(new Error(message), { status: 400 }); };
const isRequestId = (value) => typeof value === "string" &&
    /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/iu.test(value);
function verifyAgent(args, agentId) {
    if (agentId !== undefined && args.agentId !== undefined && args.agentId !== agentId) {
        invalid(`OODA agent mismatch: expected ${args.agentId}, daemon serves ${agentId}`);
    }
}
export function oodaCancellationId(input, agentId) {
    const args = record(input) ?? invalid("Expected an RPC parameters object");
    if (!isRequestId(args.requestId) || Object.keys(args).some(key => key !== "requestId" && key !== "agentId")) {
        return invalid("Expected an OODA request ID to cancel");
    }
    verifyAgent(args, agentId);
    return args.requestId;
}
export function validateOodaRpcArgs(method, input, agentId) {
    const args = record(input) ?? invalid("Expected an RPC parameters object");
    const fields = rpcArgs[method];
    for (const key of Object.keys(args)) {
        const rule = Object.hasOwn(fields, key) ? fields[key] : Object.hasOwn(common, key) ? common[key] : undefined;
        const value = args[key];
        const numeric = typeof value === "number" && Number.isFinite(value) && value >= 0;
        const text = typeof value === "string" && !!value.trim();
        if (typeof rule === "object") {
            if (typeof value !== "string" || !rule.includes(value))
                invalid(`${key} must be one of: ${rule.join(", ")}`);
        }
        else
            switch (rule) {
                case "text":
                case "required":
                    if (!text)
                        invalid(`${key} must be a non-blank string`);
                    break;
                case "bool":
                    if (typeof value !== "boolean")
                        invalid(`${key} must be a boolean`);
                    break;
                case "int":
                    if (!numeric || !Number.isSafeInteger(value))
                        invalid(`${key} must be a non-negative integer`);
                    break;
                case "number":
                    if (!numeric)
                        invalid(`${key} must be a non-negative number`);
                    break;
                case "probability":
                    if (!numeric || value > 1)
                        invalid(`${key} must be a probability`);
                    break;
                case "date": {
                    if (numeric && Number.isSafeInteger(value))
                        break;
                    if (typeof value !== "string" || !text)
                        invalid(`${key} must be a date or a non-negative timestamp`);
                    try {
                        dateOption(value, 0);
                    }
                    catch {
                        invalid(`${key} must be a valid date`);
                    }
                    break;
                }
                case "day":
                    if (typeof value !== "string")
                        invalid(`${key} must be YYYY-MM-DD`);
                    try {
                        dateOption(value, 0);
                    }
                    catch {
                        invalid(`${key} must be a valid date`);
                    }
                    break;
                default: invalid(`Unknown argument ${key} for ${method}`);
            }
    }
    for (const key of Object.keys(fields))
        if (fields[key] === "required" && !Object.hasOwn(args, key))
            invalid(`${key} is required`);
    if (method === "responses.review" && (!args.status || !args.reviewer))
        invalid("status and reviewer are required");
    if ((method === "responses.review" || method === "responses.annotate") && typeof args.note === "string" && args.note.length > RESPONSE_MAX_NOTE) {
        invalid(`note must be at most ${RESPONSE_MAX_NOTE} characters`);
    }
    if (method === "responses.annotate") {
        if (args.date === undefined)
            invalid("date is required");
        if (args.kind === undefined)
            invalid("kind is required");
    }
    if (method === "extract.report" && typeof args.after === "string") {
        try {
            parseExtractionReportCursor(args.after);
        }
        catch {
            invalid("Invalid extract report continuation cursor");
        }
    }
    if (method === "steward.skill-review" && Number(args.decision !== undefined) + Number(args.approve === true) + Number(args.reject === true) !== 1) {
        invalid("Specify exactly one decision, --approve or --reject");
    }
    if (args.dryRun === true && !dryRunMethods.has(method) && !(method === "steward.run" && args.kind === "captains_log")) {
        invalid(`${method} does not support dryRun${method === "steward.run" ? " without kind=captains_log" : ""}`);
    }
    if (args.requestId !== undefined && !isRequestId(args.requestId))
        invalid("Invalid OODA request ID");
    verifyAgent(args, agentId);
    return args;
}
