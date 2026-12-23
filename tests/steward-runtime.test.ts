import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { resolveConfig } from "../src/config.js";
import { DeepThoughtStore } from "../src/deep-thought-store.js";
import { overnightLocalParts } from "../src/steward-overnight.js";
import { syncFleetCommons, type FleetCommonsEntry } from "../src/fleet-commons.js";
import { createFleetOrganismHub } from "../src/fleet-organism-hub.js";
import { MemoryCrystalsStore } from "../src/memory-crystals.js";
import { grade, openedSkill } from "./helpers/outcome-signals.js";
import { PeopleStore } from "../src/people-database.js";
import { openRecallLedger, writeRecallBatch, type RecallLedgerEvent } from "../src/recall-ledger.js";
import { listSkillProposals, sha256, upsertSkillProposal, type SkillProposalInput } from "../src/skill-proposals-store.js";
import { resolveStewardConfig } from "../src/steward-config.js";
import { EXPECTATIONS_KIND } from "../src/steward-expectations.js";
import { createStewardRunner, type StewardCompleteRequest, type StewardCompleteResult, type StewardRunner } from "../src/steward-runner.js";
import { configuredResponseCohort, responseCohort } from "../src/response-audit.js";
import { ResponseAuditStore } from "../src/response-store.js";
import { type StewardMemoryAccess } from "../src/steward-runtime.js";
import { registerStewardRuntime } from "../src/openclaw-steward-runtime.js";
import { WorkStore } from "../src/work-store.js";
import { createAgentDatabase, insertSession } from "./helpers/session-database.js";
import { disableAllStewards } from "./helpers/steward-config.js";
import { purgeCapable } from "./helpers/purge-capable.js";

const HOUR = 3_600_000;

/** Minimal commander stand-in: `--long-flag <value>` options with defaults, one level of subcommands. */
class FakeCommand {
  readonly commands = new Map<string, FakeCommand>();
  readonly defaults: Record<string, unknown> = {};
  handler?: (...args: unknown[]) => unknown;
  command(name: string) { const child = new FakeCommand(); this.commands.set(name, child); return child; }
  description() { return this; }
  option(flags: string, _description?: string, fallback?: unknown) {
    if (fallback !== undefined) this.defaults[optionKey(flags)] = fallback;
    return this;
  }
  requiredOption(flags: string, description?: string, fallback?: unknown) { return this.option(flags, description, fallback); }
  action(handler: (...args: never[]) => unknown) { this.handler = handler as (...args: unknown[]) => unknown; return this; }
}
const optionKey = (flags: string) => flags.split(/[ ,]/u)[0]!.replace(/^--/u, "").replace(/-(\w)/gu, (_, c: string) => c.toUpperCase());
type CliRegistrar = (ctx: { program: FakeCommand; config: unknown }) => void;

type RuntimeOptions = Parameters<typeof registerStewardRuntime>[1];

function harness(t: TestContext, steward: unknown = {}, overrides: (root: string) => Partial<RuntimeOptions> = () => ({})) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "steward-runtime-")));
  const dbPath = join(root, "unblock-memory.sqlite");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const warnings: string[] = [];
  let cli: CliRegistrar | undefined;
  const api = {
    registrationMode: "full",
    config: {},
    logger: { warn: (message: string) => warnings.push(message), info() {}, error() {}, debug() {} },
    on: (event: string, handler: (...args: unknown[]) => unknown) => { handlers.set(event, handler); },
    registerCli: (register: CliRegistrar) => { cli = register; },
  } as unknown as OpenClawPluginApi;
  let runnerRequests = 0;
  const runtimeOptions = {
    config: resolveStewardConfig(steward),
    // No model credential: model-backed passes skip, deterministic work can still run.
    createRunner: () => { runnerRequests += 1; return undefined; },
    dbPathForAgent: () => dbPath,
    listAgents: () => ["main"],
    ...overrides(root),
  } satisfies RuntimeOptions;
  const runtime = registerStewardRuntime(api, runtimeOptions);
  /** `name <positional...> --flag value ...`; commands declared as `"name <arg>"` receive positionals first, like commander. */
  const runText = async (...argv: string[]) => {
    const program = new FakeCommand();
    cli!({ program, config: {} });
    const [name, ...rest] = argv;
    const commands = program.commands.get("memory-steward")!.commands;
    const command = commands.get(name!) ?? [...commands].find(([declared]) => declared.split(" ")[0] === name)![1];
    const positionals: string[] = [];
    while (rest.length && !rest[0]!.startsWith("--")) positionals.push(rest.shift()!);
    const opts: Record<string, unknown> = { ...command.defaults };
    for (let i = 0; i < rest.length; i += 2) opts[optionKey(rest[i]!)] = rest[i + 1];
    const lines: string[] = [];
    const log = console.log;
    console.log = (line: unknown) => { lines.push(String(line)); };
    try { await command.handler!(...positionals, opts); }
    finally { console.log = log; }
    return lines.join("\n");
  };
  const run = async (...argv: string[]) => JSON.parse(await runText(...argv)) as Record<string, unknown>;
  return { root, dbPath, runtime, handlers, warnings, run, runText, runnerRequests: () => runnerRequests,
    restart: async () => { await runtime.stop(); return registerStewardRuntime(api, runtimeOptions); } };
}

function deliveredMemory(at: number, runId: string): RecallLedgerEvent[] {
  return [
    { kind: "query", record: { agentId: "main", eventKey: runId, sessionId: "session", runId, createdAtMs: at, source: "whisperer",
      provider: "slack", accountId: "workspace", senderId: "sender", queryFallback: false, corpora: ["memory"],
      rankingMode: "decision", outcome: "emitted", hits: [{ sourcePath: "qmd://memory/guide.md", corpus: "memory",
        rawLeafId: "guide:5", passageId: "guide:5", startLine: 5, endLine: 7, observedAtBasis: "unknown", retrievalRank: 1,
        disposition: "emitted" }] } },
    { kind: "read", record: { agentId: "main", eventKey: `${runId}/read`, sessionId: "session", runId, readAtMs: at + 10,
      sourcePath: "qmd://memory/guide.md", startLine: 5, lineCount: 2, status: "ok" } },
  ];
}

test("retired ledger never schedules, cleans idle work once, and leaves live leases intact", async t => {
  const h = harness(t, disableAllStewards({ outcomeLedger: { enabled: true } }));
  assert.equal(h.runtime.enabled, false);
  writeRecallBatch(h.dbPath, deliveredMemory(Date.now() - 2 * HOUR, "turn-1"));
  const check = new WorkStore(h.dbPath);
  t.after(() => check.close());
  const kind = "outcome_ledger";
  for (const scope of ["idle","expired","live"]) {
    const now = Date.now() - (scope === "expired" ? HOUR : 0);
    check.enqueue({ kind, scope, mode:"run", now });
    if (scope !== "idle") assert.ok(check.claim({ kind,scope,mode:"run",owner:"old",leaseMs:60_000,now }));
  }
  await h.runtime.tick();
  assert.deepEqual(check.list(kind).map(item => item.scope),["live"]);
  check.enqueue({ kind,scope:"later",mode:"run" });
  await h.runtime.tick();
  assert.ok(check.get(kind,"later"));
  assert.deepEqual(h.warnings, []);
  assert.deepEqual(await h.run("run","--kind",kind),{ status:"retired",kind });
  await assert.rejects(h.run("run","--kind",kind,"--dry-run","true"),/Dry run/);

  const all = await h.run("outcomes", "--agent", "main");
  assert.equal(all.totalOutcomes, 1);
  assert.equal(all.whisperUsedRate, 1);
  assert.deepEqual(Object.keys(all.byRecipe as object), ["default"]);
  const recent = await h.run("outcomes", "--since-hours", "1");
  assert.equal(recent.totalOutcomes, 0, "--since-hours bounds exposure time");
  assert.equal(recent.sinceHours, 1);
  assert.equal((await h.run("outcomes", "--recipe", "other")).totalOutcomes, 0);

  const status = await h.run("status");
  assert.equal(status.outcomeLedger, false);
  assert.deepEqual((status.counts as Record<string, unknown>)[kind], undefined);

  const requeued = await h.run("requeue", "--kind", kind, "--scope", "main");
  assert.equal(requeued.status, "retired");
});

test("blockers lists open [BLOCKED] entries and validates its limit; disabling the ledger skips it", async t => {
  const h = harness(t, { peopleShadow: { enabled: false }, captainsLog: { enabled: false }, outcomeLedger: { enabled: false },
    expectations: { enabled: false }, crystals: { enabled: false }, overnight: { enabled: false },
    skills: { enabled: false }, maintenance: { enabled: false } });
  assert.equal(h.runtime.enabled, false);
  assert.deepEqual(await h.run("blockers", "--agent", "main"), { agentId: "main", count: 0, blockers: [] });
  await assert.rejects(h.run("blockers", "--limit", "-1"), /--limit/u);
  await assert.rejects(h.run("outcomes", "--since-hours", "0"), /--since-hours/u);
  await assert.rejects(h.run("blockers", "--agent", "ghost"), /Unknown steward agent/u);
  await h.runtime.tick();
  assert.equal((await h.run("status")).outcomeLedger, false);
});

test("outcomes and blockers are read-only: a missing database is never created and missing tables read empty", async t => {
  const h = harness(t, { peopleShadow: { enabled: false }, captainsLog: { enabled: false }, outcomeLedger: { enabled: false },
    expectations: { enabled: false } });
  assert.equal(existsSync(h.dbPath), false);
  const outcomes = await h.run("outcomes", "--agent", "main");
  assert.equal(outcomes.totalOutcomes, 0);
  assert.equal(outcomes.whisperUsedRate, null);
  assert.deepEqual(outcomes.byRecipe, {});
  assert.deepEqual(await h.run("blockers", "--agent", "main"), { agentId: "main", count: 0, blockers: [] });
  assert.equal(existsSync(h.dbPath), false, "reporting must not create the database");

  // An existing database without the ledger tables is neither migrated nor an error.
  const raw = new DatabaseSync(h.dbPath);
  raw.exec("CREATE TABLE unrelated (id INTEGER)");
  raw.close();
  assert.equal((await h.run("outcomes")).totalOutcomes, 0);
  assert.equal((await h.run("blockers")).count, 0);
  const check = new DatabaseSync(h.dbPath, { readOnly: true });
  t.after(() => check.close());
  assert.deepEqual(check.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name), ["unrelated"]);
});

function seedBlocker(dbPath: string, id = "cl-1", topic = "Shopify quota", audienceKey = "channel:slack:workspace:native-acme") {
  const store = new WorkStore(dbPath); // opens and marks the plugin memory database
  try {
    store.db.exec(`CREATE TABLE IF NOT EXISTS captains_log_entries (
      id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, day TEXT NOT NULL, captured_at_ms INTEGER NOT NULL, section_hash TEXT NOT NULL,
      ordinal INTEGER NOT NULL, topic TEXT NOT NULL, summary TEXT NOT NULL, blocked INTEGER NOT NULL CHECK(blocked IN (0, 1)),
      resolved_at_ms INTEGER, resolution_note TEXT, channels_json TEXT NOT NULL CHECK(json_valid(channels_json)),
      session_refs_json TEXT NOT NULL CHECK(json_valid(session_refs_json)), audience_key TEXT NOT NULL DEFAULT '') STRICT`);
    store.db.prepare(`INSERT INTO captains_log_entries (id,agent_id,day,captured_at_ms,section_hash,ordinal,topic,summary,blocked,
      channels_json,session_refs_json,audience_key) VALUES (?, 'main', '2026-11-27', ?, ?, 0, ?, 'Acme sync blocked', 1, '["#acme"]', '[]', ?)`)
      .run(id, Date.now() - HOUR, `h-${id}`, topic, audienceKey);
  } finally { store.close(); }
}

test("the default-on Expectations pass runs in tick() without a runner, on its own interval, with a read-only CLI and --run", async t => {
  const h = harness(t, disableAllStewards({ expectations: { enabled: true } }));
  assert.equal(h.runtime.enabled, true, "Expectations alone enables the background loop");
  // Read-only before any work: the CLI never creates the database.
  const empty = await h.run("expectations", "--agent", "main");
  assert.deepEqual(empty.expectations, []);
  assert.equal((empty.summary as { total: number }).total, 0);
  assert.equal(existsSync(h.dbPath), false, "reporting must not create the database");

  // Seed a people todo via WorkStore so the plugin memory database marker and work_items table are initialized.
  {
    const store = new WorkStore(h.dbPath);
    try {
      store.db.exec(`CREATE TABLE IF NOT EXISTS people_todos (
        id TEXT PRIMARY KEY, deduplication_key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, context_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('open', 'resolved', 'overflow')),
        occurrence_count INTEGER NOT NULL DEFAULT 1 CHECK (occurrence_count > 0), first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
        resolved_at TEXT, resolution_note TEXT) STRICT;
        CREATE TABLE IF NOT EXISTS people (id TEXT PRIMARY KEY, status TEXT NOT NULL, injection_enabled INTEGER NOT NULL) STRICT;
        INSERT OR IGNORE INTO people VALUES ('person-1', 'active', 1);
        INSERT INTO people_todos VALUES ('todo-1', 'k-todo-1', 'missing_dossier', '{"personId":"person-1","summary":"Confirm Dana"}', 'open', 1, 'x', 'x', NULL, NULL);`);
    } finally { store.close(); }
  }
  await h.runtime.tick();
  assert.ok(h.runnerRequests() > 0, "the runner was requested once and was unavailable");
  const result = h.runtime.lastExpectationsResults().get("main");
  assert.equal(result?.status, "deterministic_only", JSON.stringify(result));
  assert.equal(result?.deterministic?.peopleTodos.upserted, 1);
  assert.deepEqual(h.warnings, []);
  await h.runtime.tick();
  assert.equal(h.runtime.lastExpectationsResults().get("main")?.status, "not_due", "gated on its own interval");

  const listed = await h.run("expectations", "--agent", "main", "--status", "open");
  assert.equal(listed.status, "open");
  assert.deepEqual((listed.expectations as { kind: string; summary: string }[]).map(({ kind, summary }) => [kind, summary]),
    [["todo", "Confirm Dana"]]);
  assert.deepEqual((await h.run("expectations", "--status", "kept")).expectations, []);
  assert.equal(((await h.run("expectations", "--limit", "1")).expectations as unknown[]).length, 1);
  await assert.rejects(h.run("expectations", "--status", "closed"), /--status/u);
  await assert.rejects(h.run("expectations", "--limit", "-1"), /--limit/u);
  await assert.rejects(h.run("expectations", "--agent", "ghost"), /Unknown steward agent/u);

  const status = await h.run("status");
  assert.equal(status.expectations, true);
  assert.deepEqual((status.counts as Record<string, unknown>).expectations, { pending: 1 });

  // --run triggers one pass now (requeue first: the scheduled item is not due yet).
  assert.equal((await h.run("expectations", "--run", "true")).status, "not_due");
  assert.equal((await h.run("requeue", "--kind", "expectations", "--scope", "main")).status, "requeued");
  {
    using db = new DatabaseSync(h.dbPath);
    db.exec(`INSERT INTO people_todos VALUES ('todo-2', 'k-todo-2', 'missing_dossier', '{"personId":"person-1","summary":"Confirm Lee"}', 'open', 1, 'x', 'x', NULL, NULL);`);
  }
  const ran = await h.run("expectations", "--run", "true");
  assert.equal(ran.status, "deterministic_only", JSON.stringify(ran));
  assert.equal((ran.deterministic as { peopleTodos: { upserted: number } }).peopleTodos.upserted, 1);
});

test("disabling steward.expectations skips the pass; status reports it off", async t => {
  const h = harness(t, { peopleShadow: { enabled: false }, captainsLog: { enabled: false }, expectations: { enabled: false } });
  seedBlocker(h.dbPath);
  await h.runtime.tick();
  assert.equal(h.runtime.lastExpectationsResults().size, 0);
  assert.equal((await h.run("status")).expectations, false);
  assert.deepEqual((await h.run("expectations")).expectations, [], "the read-only view still works with the pass off");
});

test("recipe hashes stamped on recall and skill exposures flow through the background tick into outcomes byRecipe", async t => {
  const h = harness(t, { peopleShadow: { enabled: false }, captainsLog: { enabled: false }, expectations: { enabled: false },
    outcomeLedger: { lateEvidenceRescanMs: 0 } });
  const at = Date.now() - 2 * HOUR;
  const [memory, read] = deliveredMemory(at, "turn-a");
  writeRecallBatch(h.dbPath, [
    { ...memory!, record: { ...(memory!.record as object), recipeHash: "mem-b" } } as RecallLedgerEvent, read!,
    { kind: "skill_routing", record: { agentId: "main", eventKey: "route-1", sessionId: "skill-session", runId: "turn-s", createdAtMs: at,
      recipeHash: "skill-b", mode: "direct", candidateCount: 1, scores: [], fresh: ["/skills/deploy/SKILL.md"], emitted: ["/skills/deploy/SKILL.md"], outcome: "emitted" } },
  ]);
  await h.runtime.tick();
  const outcomes = await h.run("outcomes", "--agent", "main");
  assert.deepEqual(Object.keys(outcomes.byRecipe as object).sort(), ["mem-b", "skill-b"]);
  assert.equal((await h.run("outcomes", "--recipe", "mem-b")).whisperUsedRate, 1);
});

/* ═════════════════════════ Decoupled Captain's Log + Expectations ═════════════════════════ */

test("Captain's Log persists entries with pending flags cleared, never mirrors into expectations, and blockers CLI reads expectations", async t => {
  const h = harness(t, { peopleShadow: { enabled: false }, outcomeLedger: { enabled: false } }, root => {
    const workspaceDir = join(root, "workspace");
    mkdirSync(workspaceDir);
    const agentPath = join(root, "openclaw-agent.sqlite");
    const agent = createAgentDatabase(agentPath);
    try {
      insertSession(agent, { sessionId: "fipl", chatType: "channel" });
      agent.prepare("UPDATE conversations SET label='#fipl-customer-alerts' WHERE conversation_id='conversation-fipl'").run();
      const event = { type: "message", message: { role: "user", content: [{ type: "text", text: "Greg: approved Fred's order." }] } };
      agent.prepare("INSERT INTO transcript_events VALUES ('fipl', 1, ?, ?)").run(JSON.stringify(event), Date.now() - 60_000);
      agent.prepare("INSERT INTO session_transcript_active_events VALUES ('fipl', 0, 1, 0)").run();
    } finally { agent.close(); }
    const config = resolveStewardConfig(undefined);
    const runner = createStewardRunner({ config, resolveApiKey: async () => "test-provider-credential", fetch: async (_url, init) => {
      const request: { input: [{ content: string }] } = JSON.parse(String(init?.body));
      const prompt = JSON.parse(request.input[0].content) as Record<string, unknown>;
      const value = "existingDailyLog" in prompt
        ? { shouldAppend: true, entries: [{ topic: "Acme quota", summary: "Acme sync blocked", blocked: true, sessionRefs: ["s1"] }] }
        : { expectations: [{ kind: "blocker", summary: "Canonical blocker", expectedState: "Unblocked", sessionRefs: ["s1"] }] };
      return Response.json({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(value) }] }] });
    } });
    return {
      createRunner: () => runner,
      pluginConfig: resolveConfig({}),
      transcriptDbForAgent: () => agentPath,
      workspaceDirForAgent: () => workspaceDir,
    };
  });
  assert.equal(EXPECTATIONS_KIND, "expectations");
  await h.runtime.tick();
  assert.deepEqual(h.warnings, []);
  const appended = h.runtime.lastCaptainsLogResults().get("main");
  assert.equal(appended?.status, "appended", JSON.stringify(appended));
  using db = new DatabaseSync(h.dbPath);
  const flags = db.prepare("SELECT follow_up_pending, mirror_pending FROM captains_log_entries WHERE topic='Acme quota'").get();
  assert.deepEqual({ ...flags }, { follow_up_pending: 0, mirror_pending: 0 });
  const blockers = await h.run("blockers");
  assert.deepEqual((blockers.blockers as { summary: string }[]).map(entry => entry.summary), ["Canonical blocker"],
    "blockers CLI reads canonical open blocker expectations, not Captain's Log");
});

test("a slow due pass on one agent does not hold a different agent's pass behind it", async t => {
  let release!: () => void, began!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { began = resolve; });
  const h = harness(t, { ...OTHER_PASSES_OFF, maxActiveBackground: 2,
    expectations: { enabled: true, sweep: false } }, root => {
    const path = (agent: string) => join(root, `${agent}-agent.sqlite`);
    const db = createAgentDatabase(path("main"));
    insertSession(db, { sessionId: "s", chatType: "channel", message: { type: "message", message: { role: "user", content: "Send the board packet." } } });
    db.prepare("UPDATE transcript_events SET created_at=?").run(Date.now() - 1000);
    db.close();
    return {
      listAgents: () => ["main", "other"],
      dbPathForAgent: agent => join(root, `${agent}-memory.sqlite`),
      transcriptDbForAgent: (_cfg, agent) => path(agent),
      createRunner: () => ({
        async complete<T>(): Promise<StewardCompleteResult<T>> {
          began();
          await held;
          return { ok: true, data: { expectations: [] } as T, usage: { requests: 1 }, backend: "responses_api" };
        },
      }),
    };
  });
  const tick = h.runtime.tick();
  try {
    await started;
    for (let i = 0; i < 100 && !h.runtime.lastExpectationsResults().has("other"); i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(h.runtime.lastExpectationsResults().has("other"));
    assert.equal(h.runtime.lastExpectationsResults().get("main"), undefined);
  } finally { release(); await tick; }
});

test("Gateway wakes an agent at its persisted due time between the regular discovery ticks", async t => {
  const start = Date.now(), due = start + 2 * 60_000;
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
  const h = harness(t, { ...OTHER_PASSES_OFF, expectations: { enabled: true, intervalMinutes: 60 }, skills: { enabled: false } },
    root => ({
      startupJitterMaxMs: 0, listAgents: () => ["main", "other"],
      dbPathForAgent: agent => join(root, `${agent}-memory.sqlite`),
    }));
  const other = new WorkStore(join(h.root, "other-memory.sqlite"));
  try { other.enqueue({ kind: EXPECTATIONS_KIND, scope: "other", mode: "run", dueAt: due, now: start }); }
  finally { other.close(); }
  try {
    h.handlers.get("gateway_start")!();
    await h.runtime.tick(); // Wait for the startup sweep before advancing the clock.
    assert.equal(h.runtime.lastExpectationsResults().get("main")?.status, "deterministic_only");
    assert.equal(h.runtime.lastExpectationsResults().get("other")?.status, "not_due");
    t.mock.timers.tick(due - start);
    for (let i = 0; i < 10 && h.runtime.lastExpectationsResults().get("other")?.status !== "deterministic_only"; i++) {
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(h.runtime.lastExpectationsResults().get("other")?.status, "deterministic_only");
  } finally { await h.runtime.stop(); }
});

test("Gateway retries a declined Overnight pass at the start of quiet hours, not its full interval", async t => {
  const start = Date.parse("2026-11-27T12:00:00Z");
  const hour = overnightLocalParts(start + HOUR, Intl.DateTimeFormat().resolvedOptions().timeZone).hour;
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: start });
  const h = harness(t, { ...OTHER_PASSES_OFF, skills: { enabled: false }, overnight: {
    enabled: true, intervalMinutes: 360, quietHoursStartHour: hour, quietHoursEndHour: (hour + 2) % 24,
  } }, () => ({ startupJitterMaxMs: 0, createRunner: () => createStewardRunner({
    config: resolveStewardConfig(undefined), resolveApiKey: async () => undefined,
  }) }));
  try {
    h.handlers.get("gateway_start")!();
    await h.runtime.tick();
    assert.equal(h.runtime.lastOvernightResults().get("main")?.status, "outside_quiet_hours");
    t.mock.timers.tick(HOUR);
    for (let i = 0; i < 10 && h.runtime.lastOvernightResults().get("main")?.status !== "empty"; i++) {
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(h.runtime.lastOvernightResults().get("main")?.status, "empty");
  } finally { await h.runtime.stop(); }
});

test("Gateway discovers a CLI requeue on its next discovery tick even for a long-interval pass", async t => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: start });
  const h = harness(t, { ...OTHER_PASSES_OFF, skills: { enabled: false }, expectations: { enabled: true, intervalMinutes: 360 } },
    () => ({ startupJitterMaxMs: 0 }));
  try {
    h.handlers.get("gateway_start")!();
    await h.runtime.tick();
    using db = new DatabaseSync(h.dbPath, { readOnly: true });
    const dueAt = () => db.prepare("SELECT due_at FROM work_items WHERE kind=? AND scope='main'").get(EXPECTATIONS_KIND)?.due_at;
    assert.equal(dueAt(), start + 6 * HOUR);
    t.mock.timers.tick(1);
    assert.equal((await h.run("requeue", "--kind", EXPECTATIONS_KIND, "--scope", "main")).status, "requeued");
    assert.equal(dueAt(), start + 1);
    t.mock.timers.tick(HOUR - 1);
    for (let i = 0; i < 10 && dueAt() === start + 1; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(dueAt(), start + 7 * HOUR);
  } finally { await h.runtime.stop(); }
});

/* ───────────── Pillar 1: Memory Crystals and Overnight Thinking ───────────── */

/** A QMD manager stand-in with no analysis run yet: the Crystals pass then only decays and promotes. */
function fakeMemory() {
  const calls = { managers: 0, released: [] as string[], reclusters: 0 };
  const memory: StewardMemoryAccess = {
    async getMemorySearchManager() {
      calls.managers += 1;
      return { manager: {
        async listClusters() { return { status: "not_analyzed" as const, clusters: [], noise: null, stale: false, staleSince: null, analyzedAt: null }; },
        async fetchCluster() { return { status: "not_analyzed" as const, stale: false, staleSince: null, analyzedAt: null }; },
        async recluster() { calls.reclusters += 1; throw new Error("unexpected recluster"); },
        async getCollectionGenerations() { return {}; },
        corpusForCollection: () => undefined,
      } };
    },
    async release(agentId) { calls.released.push(agentId); },
  };
  return { memory, calls };
}

function seedCrystal(dbPath: string, id: string, tier: "stm" | "ltm" = "stm") {
  const store = new MemoryCrystalsStore(dbPath);
  try {
    store.upsertCrystal({ id, agentId: "main", tier, audienceKey: "workspace", corpora: ["memory"], inputDigest: `digest-${id}`,
      title: `Crystal ${id}`, summary: "A durable synthesis.", staleAfterMs: tier === "stm" ? Date.now() + HOUR : null,
      members: [{ corpus: "memory", sourcePath: "qmd://memory/a.md", docHash: "doc-a", chunkPos: 0, chunkLen: 10, quoteSha256: "b".repeat(64) }] });
  } finally { store.close(); }
}

test("memory-steward crystals is read-only (never creating a database) and --run triggers one Crystals pass now", async t => {
  const fake = fakeMemory();
  const h = harness(t, disableAllStewards({ crystals: { enabled: true } }), () => ({ memory: () => fake.memory }));
  assert.equal(h.runtime.enabled, true, "the default-on Crystals pass alone enables the background loop");
  const empty = await h.run("crystals", "--agent", "main");
  assert.deepEqual(empty.crystals, []);
  assert.equal((empty.summary as { total: number }).total, 0);
  assert.equal(existsSync(h.dbPath), false, "reporting must not create the database");
  // An existing database without the crystal tables is neither migrated nor an error.
  const raw = new DatabaseSync(h.dbPath);
  raw.exec("CREATE TABLE unrelated (id INTEGER)");
  raw.close();
  assert.deepEqual((await h.run("crystals")).crystals, []);
  const check = new DatabaseSync(h.dbPath, { readOnly: true });
  assert.deepEqual(check.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name), ["unrelated"]);
  check.close();
  rmSync(h.dbPath);
  await assert.rejects(h.run("crystals", "--tier", "mid"), /--tier/u);
  await assert.rejects(h.run("crystals", "--limit", "-1"), /--limit/u);
  await assert.rejects(h.run("crystals", "--agent", "ghost"), /Unknown steward agent/u);

  seedCrystal(h.dbPath, "c-stm");
  seedCrystal(h.dbPath, "c-ltm", "ltm");
  const listed = await h.run("crystals", "--tier", "ltm");
  assert.equal(listed.tier, "ltm");
  assert.deepEqual((listed.crystals as { id: string }[]).map(crystal => crystal.id), ["c-ltm"]);
  assert.deepEqual((listed.summary as { activeByTier: unknown }).activeByTier, { stm: 1, ltm: 1 });
  assert.equal(((await h.run("crystals", "--limit", "1")).crystals as unknown[]).length, 1);

  // --run: no runner and no analysis yet, so a deterministic decay/promotion pass, and the CLI releases the manager.
  const ran = await h.run("crystals", "--run", "true");
  assert.equal(ran.status, "ok", JSON.stringify(ran));
  assert.equal(ran.reclustered, false);
  assert.deepEqual(fake.calls.released, ["main"]);
  assert.equal(fake.calls.reclusters, 0, "recluster is never offered without analysis.executable");
  assert.equal((await h.run("crystals", "--run", "true")).status, "ok", "--run ignores the schedule");

  // The background tick runs it too, isolated and on its own schedule — and never cold-starts a manager when not due.
  const managersBefore = fake.calls.managers;
  await h.runtime.tick();
  assert.equal(h.runtime.lastCrystalsResults().get("main")?.status, "not_due");
  assert.equal(fake.calls.managers, managersBefore, "a not-due tick never opens the agent's memory manager");
  assert.deepEqual(h.warnings, []);
  const status = await h.run("status");
  assert.equal(status.crystals, true);
  assert.equal(status.overnight, false);
});

test("memory-steward crystals --run reports an unavailable memory index; the tick skips Crystals without one", async t => {
  const h = harness(t, disableAllStewards({ crystals: { enabled: true } }));
  const exitCode = process.exitCode;
  t.after(() => { process.exitCode = exitCode; });
  assert.deepEqual(await h.run("crystals", "--run", "true"), { status: "unavailable", reason: "memory index unavailable for this agent" });
  await h.runtime.tick();
  assert.equal(h.runtime.lastCrystalsResults().size, 0);
  assert.equal(existsSync(h.dbPath), false);
});

/** One worthiness-gated Crystals cluster; the runner fails the test if the gate ever lets it through to synthesis. */
function crystalsGateHarness(t: TestContext, options: Pick<RuntimeOptions, "pluginConfig" | "hostCredential">) {
  const at = new Date().toISOString();
  const excerpts = ["Third-party service status", "Provider latency update", `API status api_key=sk-gate-secrets12345 ${"update ".repeat(100)}`];
  const members = excerpts.map((text, index) => {
    const path = `memory/${index}.md`;
    return { text, hash: sha256(text), seq: 0, contentFingerprint: sha256(text), probability: 1, outlierScore: 0,
      x: 0, y: 0, representativeRank: index + 1, sourceModifiedAt: at, eventTime: at, eventTimeBasis: "path" as const,
      eventTimeSource: path, sourcePaths: [path], sourceCollections: ["memory"], chunkPos: 0, chunkLen: text.length };
  });
  // Return an unrelated served model ID (not a dated snapshot) to prove the gate disables strict model matching.
  const fetch = t.mock.method(globalThis, "fetch", async (..._params: Parameters<typeof globalThis.fetch>) =>
    Response.json({ model: "liquid/d1.2-ultra-mini", answers: { worthy: { type: "noul", noul: 0.2 } } }));
  let synthesized = 0;
  const runner: Pick<StewardRunner, "complete"> = {
    async complete() { synthesized++; throw new Error("a gated cluster must not reach synthesis"); },
  };
  const fake = fakeMemory();
  const h = harness(t, { ...OTHER_PASSES_OFF, crystals: { enabled: true }, skills: { enabled: false } }, () => ({
    ...options,
    createRunner: () => runner,
    memory: () => ({
      ...fake.memory,
      async getMemorySearchManager(params) {
        const { manager } = await fake.memory.getMemorySearchManager(params);
        const meta = { status: "ok" as const, runId: "gate-run", stale: false, staleSince: null, analyzedAt: at };
        return { manager: { ...manager!,
          async listClusters() {
            return { ...meta, clusters: [{ clusterId: "status", size: 3, availableSize: 3, meanProbability: 1 }], noise: null };
          },
          async fetchCluster() { return { ...meta, members }; },
        } };
      },
    }),
  }));
  return { h, fetch, synthesized: () => synthesized };
}

test("the Crystals runtime sends one compact d1.2 noul request and reuses its skip on the CLI", async t => {
  const { h, fetch, synthesized } = crystalsGateHarness(t, { pluginConfig: resolveConfig({ decisionModel: { apiKey: "test-crystal-gate-key" } }) });
  await h.runtime.tick();
  assert.partialDeepStrictEqual(h.runtime.lastCrystalsResults().get("main"), { status: "ok", synthesized: 0 });
  assert.partialDeepStrictEqual(await h.run("crystals", "--run", "true"), { status: "ok", synthesized: 0, skippedUnchanged: 1 });
  assert.equal(synthesized(), 0);
  assert.equal(fetch.mock.callCount(), 1);
  const [, init] = fetch.mock.calls[0]!.arguments;
  assert.equal(new Headers(init?.headers).get("authorization"), "Bearer test-crystal-gate-key");
  const request = JSON.parse(String(init?.body));
  assert.equal(request.model, "liquid/d1.2-ultra");
  assert.equal(request.questions.worthy.type, "noul");
  assert.equal(request.state[0].members.length, 3);
  assert.ok(request.state[0].members.every((preview: { text: string }) => preview.text.length <= 320));
  assert.doesNotMatch(JSON.stringify(request.state), /sk-gate-secrets|memory\/\d/u);
});

function postmortemRunner(calls: string[]): Pick<StewardRunner, "complete"> {
  return {
    async complete<T>(request: StewardCompleteRequest<T>): Promise<StewardCompleteResult<T>> {
      calls.push(request.purpose);
      return { ok: true, backend: "responses_api", usage: { requests: 1 },
        data: { rootCause: "stale_memory", diagnosis: "An outdated note was surfaced.", recommendedFix: "Retire memory/old.md.",
          confidence: "high" } as T };
    },
  };
}

test("memory-steward overnight is read-only (never creating a database) and --run ignores the schedule and quiet hours", async t => {
  const calls: string[] = [];
  let runnerAvailable = false;
  const hourNow = new Date().getHours();
  // A quiet window that excludes the current hour: the scheduled pass must wait, an operator --run must not.
  const quiet = { quietHoursStartHour: (hourNow + 2) % 24, quietHoursEndHour: (hourNow + 3) % 24 };
  const pluginConfig = resolveConfig({ responseAudit: { enabled: true, senderIds: ["sender"] } });
  const cohort = configuredResponseCohort(pluginConfig)!;
  const h = harness(t, disableAllStewards({ overnight: { enabled: true, ...quiet } }),
  () => ({ pluginConfig, createRunner: () => runnerAvailable ? postmortemRunner(calls) : undefined }));
  const exitCode = process.exitCode;
  t.after(() => { process.exitCode = exitCode; });
  const empty = await h.run("overnight", "--agent", "main");
  assert.deepEqual(empty, { agentId: "main", summary: { shifts: 0, shiftsByType: {}, postmortems: 0, postmortemsByRootCause: {} },
    shifts: [], postmortems: [] });
  assert.equal(existsSync(h.dbPath), false, "reporting must not create the database");
  await assert.rejects(h.run("overnight", "--limit", "x"), /--limit/u);
  assert.deepEqual(await h.run("overnight", "--run", "true"), { status: "disabled" }, "the pass needs the Steward runner");
  assert.equal(existsSync(h.dbPath), false);

  runnerAvailable = true;
  new ResponseAuditStore(h.dbPath).close();
  using db = new DatabaseSync(h.dbPath);
  grade(db,"o-hurt",Date.now()-HOUR,"session","correction",true,cohort);
  assert.equal(((await h.run("overnight")).summary as { pendingHurtOutcomes?: number }).pendingHurtOutcomes, 1);

  await h.runtime.tick();
  assert.equal(h.runtime.lastOvernightResults().get("main")?.status, "outside_quiet_hours");
  const ran = await h.run("overnight", "--run", "true");
  assert.equal(ran.status, "completed", JSON.stringify(ran));
  assert.deepEqual(ran.postmortems, { candidates: 1, analyzed: 1 });
  assert.deepEqual(calls, ["overnight_postmortem"]);
  // No memory index in this harness: Voltaire and pre-answering have nothing to investigate with.
  assert.equal((ran.voltaire as { investigated: number }).investigated, 0);

  const report = await h.run("overnight", "--limit", "5");
  assert.equal((report.summary as { postmortems: number }).postmortems, 1);
  assert.deepEqual((report.postmortems as { outcomeId: string; rootCause: string }[]).map(({ outcomeId, rootCause }) => [outcomeId, rootCause]),
    [[`episode:${cohort}:o-hurt`, "stale_memory"]]);
  assert.equal((await h.run("overnight", "--run", "true")).status, "empty", "--run ignores the schedule; the hurt turn is diagnosed once");
  assert.equal((await h.run("status")).overnight, true);
  assert.deepEqual(h.warnings, []);
});

test("background ticks open the memory manager only when Crystals or Overnight is actually due (and inside quiet hours)", async t => {
  const calls: string[] = [];
  const fake = fakeMemory();
  const memory: StewardMemoryAccess = { ...fake.memory, deepThought: () => undefined };
  const h = harness(t, disableAllStewards({ crystals: { enabled: true }, overnight: { enabled: true } }), () => ({ memory: () => memory, createRunner: () => postmortemRunner(calls) }));
  await h.runtime.tick();
  assert.equal(h.runtime.lastCrystalsResults().get("main")?.status, "ok");
  assert.equal(h.runtime.lastOvernightResults().get("main")?.status, "empty");
  assert.equal(fake.calls.managers, 2, "first tick: both passes are due, each opens the manager");
  await h.runtime.tick();
  assert.equal(h.runtime.lastCrystalsResults().get("main")?.status, "not_due");
  assert.equal(h.runtime.lastOvernightResults().get("main")?.status, "not_due");
  assert.equal(fake.calls.managers, 2, "a non-due tick never cold-starts the manager");
  assert.deepEqual(h.warnings, []);

  const hourNow = new Date().getHours();
  const quietFake = fakeMemory();
  const quietMemory: StewardMemoryAccess = { ...quietFake.memory, deepThought: () => undefined };
  const quiet = harness(t, disableAllStewards({
    overnight: { enabled: true, quietHoursStartHour: (hourNow + 2) % 24, quietHoursEndHour: (hourNow + 3) % 24 } }),
  () => ({ memory: () => quietMemory, createRunner: () => postmortemRunner(calls) }));
  await quiet.runtime.tick();
  assert.equal(quiet.runtime.lastOvernightResults().get("main")?.status, "outside_quiet_hours");
  assert.equal(quietFake.calls.managers, 0, "outside quiet hours the manager is never started");
});

/* ═════════════════════════ Step 4: self-writing skills + Fleet Organism ═════════════════════════ */

const OTHER_PASSES_OFF = disableAllStewards({ skills: { enabled: true } });
const LIVE_SKILL = "---\nname: deploy\ndescription: Deploy things.\n---\n\n# Deploy\n\n1. Ship it.\n";

/** A workspace with one live `skills/deploy/SKILL.md`, and the plugin config whose `skills` corpus roots it. */
function skillsWorkspace(root: string, extra: Record<string, unknown> = {}) {
  const workspace = join(root, "workspace");
  mkdirSync(join(workspace, "skills", "deploy"), { recursive: true });
  const live = join(workspace, "skills", "deploy", "SKILL.md");
  writeFileSync(live, LIVE_SKILL);
  const pluginConfig = resolveConfig({ corpora: [{ name: "memory", kind: "files", paths: ["MEMORY.md"] },
    { name: "skills", kind: "skills", paths: ["skills"] }], ...extra });
  return { workspace, live, pluginConfig };
}

function seedProposals(dbPath: string, ...inputs: SkillProposalInput[]) {
  const store = new WorkStore(dbPath);
  try { return inputs.map(input => upsertSkillProposal(store.db, input).proposal); } finally { store.close(); }
}

const replayMetrics = (recallGainPp: number) => ({ baselineRecall: 0.4, candidateRecall: 0.4 + recallGainPp / 100, recallGainPp,
  baselineFalseActivation: 0, candidateFalseActivation: 0, falseActivationDeltaPp: 0, criticalRegressions: 0, samplesEvaluated: 12 });
const descriptionUpdate = (live: string): SkillProposalInput => ({ agentId: "main", kind: "description_update", skillName: "deploy",
  skillPath: live, title: "Sharpen routing description for deploy", rationale: "Missed deploy requests", baseSha256: sha256(LIVE_SKILL),
  proposedDescription: "Deploy services safely with rollback checks.",
  proposedContent: LIVE_SKILL.replace("Deploy things.", "\"Deploy services safely with rollback checks.\""), replayMetrics: replayMetrics(12.4) });
const newSkill: SkillProposalInput = { agentId: "main", kind: "new_skill", skillName: "rollback", skillPath: "rollback/SKILL.md",
  title: "New skill: Roll back a release", rationale: "Recurring procedure", proposedDescription: "Roll back a bad release.",
  proposedContent: "---\nname: \"rollback\"\ndescription: \"Roll back a bad release.\"\n---\n\n# Roll back\n\n## Steps\n\n1. Revert.\n" };

test("memory-steward skills / skill-review / skill-apply: read-only listing, operator review, and a confined apply", async t => {
  let ws!: ReturnType<typeof skillsWorkspace>;
  const h = harness(t, { ...OTHER_PASSES_OFF, skills: { enabled: false } }, root => {
    ws = skillsWorkspace(root);
    return { pluginConfig: ws.pluginConfig, workspaceDirForAgent: () => ws.workspace };
  });
  const exitCode = process.exitCode;
  t.after(() => { process.exitCode = exitCode; });
  const empty = await h.run("skills");
  assert.deepEqual(empty.proposals, []);
  assert.equal((empty.summary as { total: number }).total, 0);
  assert.partialDeepStrictEqual(await h.run("skill-review", "skillprop:none", "--approve", "true"), { status: "error", code: "not_found" });
  assert.equal(existsSync(h.dbPath), false, "listing and a not-found review never create the database");
  await assert.rejects(h.run("skills", "--status", "maybe"), /--status must be one of/u);
  await assert.rejects(h.run("skills", "--kind", "rewrite"), /--kind must be one of/u);
  await assert.rejects(h.run("skills", "--limit", "-1"), /--limit/u);
  await assert.rejects(h.run("skills", "--agent", "ghost"), /Unknown steward agent/u);

  const [update, fresh, pitfall] = seedProposals(h.dbPath, descriptionUpdate(ws.live), newSkill, { ...descriptionUpdate(ws.live),
    kind: "pitfall_patch", title: "Add 1 pitfall to deploy", proposedDescription: null, proposedContent: `${LIVE_SKILL}\n## Pitfalls\n\n- Check flags.\n` });
  assert.equal(((await h.run("skills", "--status", "pending")).proposals as unknown[]).length, 3);
  assert.deepEqual(((await h.run("skills", "--kind", "new_skill")).proposals as { id: string }[]).map(p => p.id), [fresh!.id]);
  assert.equal(((await h.run("skills", "--limit", "1")).proposals as unknown[]).length, 1);

  await assert.rejects(h.run("skill-review", update!.id), /exactly one of --approve or --reject/u);
  await assert.rejects(h.run("skill-review", update!.id, "--approve", "true", "--reject", "true"), /exactly one/u);
  assert.partialDeepStrictEqual(await h.run("skill-apply", update!.id), { status: "error", code: "invalid_state" },
    "nothing is applied before an operator approves it");
  assert.equal(readFileSync(ws.live, "utf8"), LIVE_SKILL);
  const approved = await h.run("skill-review", update!.id, "--approve", "true", "--by", "ops", "--note", "lgtm");
  assert.partialDeepStrictEqual(approved, { status: "approved", proposal: { reviewedBy: "ops", reviewNote: "lgtm" } });
  assert.partialDeepStrictEqual(await h.run("skill-review", update!.id, "--reject", "true"), { status: "error", code: "invalid_state" });
  assert.equal((await h.run("skill-review", pitfall!.id, "--reject", "true")).status, "rejected");

  const preview = await h.run("skill-apply", update!.id, "--dry-run", "true");
  assert.equal(preview.status, "preview");
  assert.match(String(preview.diff), /^\+description: "Deploy services safely with rollback checks\."$/mu);
  assert.equal(readFileSync(ws.live, "utf8"), LIVE_SKILL, "a dry run never writes");
  assert.partialDeepStrictEqual(await h.run("skill-apply", update!.id), { status: "applied", targetPath: ws.live });
  assert.match(readFileSync(ws.live, "utf8"), /description: "Deploy services safely with rollback checks\."/u);

  await h.run("skill-review", fresh!.id, "--approve", "true");
  assert.partialDeepStrictEqual(await h.run("skill-apply", fresh!.id, "--target-dir", join(h.root, "elsewhere")),
    { status: "error", code: "path_outside_root" }, "new skills only land inside a configured skills corpus root");
  const landed = join(ws.workspace, "skills", "rollback", "SKILL.md");
  assert.partialDeepStrictEqual(await h.run("skill-apply", fresh!.id), { status: "applied", targetPath: landed });
  assert.equal(readFileSync(landed, "utf8"), newSkill.proposedContent);
  const store = new WorkStore(h.dbPath);
  try {
    assert.deepEqual(listSkillProposals(store.db, { agentId: "main" }).map(p => [p.kind, p.status]).sort(),
      [["description_update", "applied"], ["new_skill", "applied"], ["pitfall_patch", "rejected"]]);
  } finally { store.close(); }
});

test("the Skills pass runs on the background tick (gated by workDue) and via skills --run, with the catalog and decision credentials", async t => {
  const catalogCalls: string[] = [];
  const released: string[] = [];
  let ws!: ReturnType<typeof skillsWorkspace>;
  // No routing history and no crystals: a correct pass makes zero model calls.
  const runner: Pick<StewardRunner, "complete"> = { complete: async () => { throw new Error("unexpected model call"); } };
  const memory: StewardMemoryAccess = {
    async getMemorySearchManager() { return { manager: null }; },
    async skillCatalog({ agentId }) { catalogCalls.push(agentId); return [{ name: "deploy", description: "Deploy things.", path: ws.live }]; },
    async release(agentId) { released.push(agentId); },
  };
  const h = harness(t, OTHER_PASSES_OFF, root => {
    ws = skillsWorkspace(root, { decisionModel: { apiKey: "test-decision-key" } });
    return { pluginConfig: ws.pluginConfig, workspaceDirForAgent: () => ws.workspace, createRunner: () => runner, memory: () => memory };
  });
  assert.equal(h.runtime.enabled, true, "the default-on Skills pass alone enables the background loop");
  assert.equal((await h.run("status")).skills, true);
  await h.runtime.tick();
  const first = h.runtime.lastSkillsResults().get("main");
  assert.partialDeepStrictEqual(first, { status: "ok", modelCalls: 0, proposals: [], errors: [] },
    "decisionModel credentials reach the replay (no replay_unavailable)");
  assert.deepEqual(catalogCalls, ["main"]);
  await h.runtime.tick();
  assert.equal(h.runtime.lastSkillsResults().get("main")?.status, "not_due");
  assert.deepEqual(catalogCalls, ["main"], "a not-due tick never lists the skill catalog");
  assert.ok(Object.hasOwn((await h.run("status")).counts as object, "steward_skills"));
  assert.equal((await h.run("skills", "--run", "true")).status, "ok", "--run ignores the schedule");
  assert.deepEqual(catalogCalls, ["main", "main"]);
  assert.deepEqual(released, ["main"], "the CLI releases the borrowed manager");
  assert.deepEqual(h.warnings, []);
});

test("the Skills pass reports replay_unavailable without decisionModel, and never runs without a skills corpus or runner", async t => {
  const exitCode = process.exitCode;
  t.after(() => { process.exitCode = exitCode; });
  let ws!: ReturnType<typeof skillsWorkspace>;
  const runner: Pick<StewardRunner, "complete"> = { complete: async () => { throw new Error("unexpected model call"); } };
  const memory: StewardMemoryAccess = {
    async getMemorySearchManager() { return { manager: null }; },
    async skillCatalog() { return [{ name: "deploy", description: "Deploy things.", path: ws.live }]; },
  };
  const noDecision = harness(t, OTHER_PASSES_OFF, root => {
    ws = skillsWorkspace(root, { decisionModel: { enabled: false } });
    return { pluginConfig: ws.pluginConfig, workspaceDirForAgent: () => ws.workspace, createRunner: () => runner, memory: () => memory };
  });
  await noDecision.runtime.tick();
  assert.deepEqual(noDecision.runtime.lastSkillsResults().get("main")?.errors, ["description_update:*:replay_unavailable"]);

  const noCorpus = harness(t, OTHER_PASSES_OFF, () => ({ pluginConfig: resolveConfig({}), createRunner: () => runner, memory: () => memory }));
  await noCorpus.runtime.tick();
  assert.equal(noCorpus.runtime.lastSkillsResults().size, 0, "no skills corpus = no root any apply could land in");

  const noRunner = harness(t, OTHER_PASSES_OFF, () => ({ memory: () => memory }));
  assert.deepEqual(await noRunner.run("skills", "--run", "true"), { status: "disabled" });
  assert.equal(existsSync(noRunner.dbPath), false);
});

test("skill-apply confines targets to the configured skills sources and previews through a read-only connection", async t => {
  const exitCode = process.exitCode;
  t.after(() => { process.exitCode = exitCode; });
  let ws!: ReturnType<typeof skillsWorkspace>;
  const opened: string[] = [];
  const h = harness(t, { ...OTHER_PASSES_OFF, skills: { enabled: false } }, root => {
    ws = skillsWorkspace(root);
    return { pluginConfig: ws.pluginConfig, workspaceDirForAgent: () => ws.workspace,
      openWorkStore: (dbPath: string) => { opened.push(dbPath); return new WorkStore(dbPath); } };
  });
  // A SKILL.md in the workspace but outside every skills source, and one reached through a symlink escaping the root.
  const stray = join(ws.workspace, "notes", "SKILL.md");
  mkdirSync(join(ws.workspace, "notes"));
  writeFileSync(stray, LIVE_SKILL);
  const outside = join(h.root, "outside", "evil");
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "SKILL.md"), LIVE_SKILL);
  symlinkSync(outside, join(ws.workspace, "skills", "evil"));
  const [update, strayUpdate, escaped] = seedProposals(h.dbPath, descriptionUpdate(ws.live), { ...descriptionUpdate(stray), skillName: "notes" },
    { ...descriptionUpdate(join(ws.workspace, "skills", "evil", "SKILL.md")), skillName: "evil" });
  for (const proposal of [update!, strayUpdate!, escaped!]) await h.run("skill-review", proposal.id, "--approve", "true");
  for (const proposal of [strayUpdate!, escaped!]) {
    assert.partialDeepStrictEqual(await h.run("skill-apply", proposal.id), { status: "error", code: "path_outside_root" });
  }
  assert.equal(readFileSync(stray, "utf8"), LIVE_SKILL);
  assert.equal(readFileSync(join(outside, "SKILL.md"), "utf8"), LIVE_SKILL);

  opened.length = 0;
  const preview = await h.run("skill-apply", update!.id, "--dry-run", "true");
  assert.equal(preview.status, "preview");
  assert.deepEqual(opened, [], "a dry run never opens the read-write work store");
  assert.equal(readFileSync(ws.live, "utf8"), LIVE_SKILL);
  assert.partialDeepStrictEqual(await h.run("skill-apply", update!.id), { status: "applied", targetPath: ws.live });
  assert.deepEqual(opened, [h.dbPath], "a real apply uses the work store");
});

test("skills --run shares the skills-corpus admission check and skips catalog skills outside the configured sources", async t => {
  const exitCode = process.exitCode;
  t.after(() => { process.exitCode = exitCode; });
  let ws!: ReturnType<typeof skillsWorkspace>;
  const catalogCalls: string[] = [];
  const runner: Pick<StewardRunner, "complete"> = { complete: async () => { throw new Error("unexpected model call"); } };
  const memory: StewardMemoryAccess = {
    async getMemorySearchManager() { return { manager: null }; },
    async skillCatalog({ agentId }) {
      catalogCalls.push(agentId);
      return [{ name: "deploy", description: "Deploy things.", path: ws.live }, { name: "stray", description: "Stray.", path: join(h.root, "stray", "SKILL.md") }];
    },
  };
  const noCorpus = harness(t, OTHER_PASSES_OFF, () => ({ pluginConfig: resolveConfig({}), createRunner: () => runner, memory: () => memory }));
  assert.partialDeepStrictEqual(await noCorpus.run("skills", "--run", "true"), { status: "unavailable" });
  assert.deepEqual(catalogCalls, [], "no skills corpus: --run never lists the catalog or drafts anything");

  const h = harness(t, OTHER_PASSES_OFF, root => {
    ws = skillsWorkspace(root, { decisionModel: { apiKey: "test-decision-key" } });
    return { pluginConfig: ws.pluginConfig, workspaceDirForAgent: () => ws.workspace, createRunner: () => runner, memory: () => memory };
  });
  await h.runtime.tick();
  assert.partialDeepStrictEqual(h.runtime.lastSkillsResults().get("main"), { status: "ok", errors: ["catalog:stray:outside_skill_sources"] },
    "the background tick skips a catalog skill outside every skills source");
  const result = await h.run("skills", "--run", "true");
  assert.partialDeepStrictEqual(result, { status: "ok", modelCalls: 0, errors: ["catalog:stray:outside_skill_sources"] },
    "--run applies the same admission check");
});

test("memory-steward fleet-telemetry / fleet-brief / fleet-commons read real stores read-only; --sync goes through the manager", async t => {
  const exitCode = process.exitCode;
  t.after(() => { process.exitCode = exitCode; });
  const syncs: string[] = [];
  const released: string[] = [];
  const memory: StewardMemoryAccess = {
    async getMemorySearchManager({ agentId }) {
      return { manager: {
        async listClusters() { return { status: "not_analyzed" as const, clusters: [], noise: null, stale: false, staleSince: null, analyzedAt: null }; },
        async fetchCluster() { return { status: "not_analyzed" as const, stale: false, staleSince: null, analyzedAt: null }; },
        async recluster() { throw new Error("unexpected recluster"); },
        async getCollectionGenerations() { return {}; },
        corpusForCollection: () => undefined,
        async syncFleetCommons() { syncs.push(agentId); return { status: "synced" as const, count: 1, changed: true, rejected: [] }; },
      } };
    },
    async release(agentId) { released.push(agentId); },
  };
  let live = "";
  const h = harness(t, { ...OTHER_PASSES_OFF, skills: { enabled: false } }, root => {
    live = join(root, "skills", "deploy", "SKILL.md");
    return { memory: () => memory,
      pluginConfig: resolveConfig({ fleetCommons: { enabled: true, feedPath: join(root, "feed.json") } }) };
  });
  const telemetry = await h.run("fleet-telemetry");
  assert.partialDeepStrictEqual(telemetry, { schemaVersion: 1, nodeId: "local", agentId: "default", skillProposals: { pending: 0, byKind: {} } });
  assert.partialDeepStrictEqual(await h.run("fleet-brief"), { operatorOnly: true, skillProposals: [], blockers: [] });
  assert.deepEqual(await h.run("fleet-commons"), { agentId: "main", enabled: true, summary: { count: 0 }, entries: [] });
  assert.equal(existsSync(h.dbPath), false, "fleet reporting never creates the database");
  await assert.rejects(h.run("fleet-telemetry", "--format", "xml"), /--format must be one of: json, prometheus/u);
  await assert.rejects(h.run("fleet-brief", "--format", "html"), /--format must be one of: json, markdown/u);
  await assert.rejects(h.run("fleet-telemetry", "--node", "/home/alice/node"), /fleet node and agent aliases/u);
  await assert.rejects(h.run("fleet-telemetry", "--since-hours", "-1"), /--since-hours/u);
  await assert.rejects(h.run("fleet-brief", "--due-soon-hours", "soon"), /--due-soon-hours/u);

  // Real Step 4A rows feed both channels; real Step 4B cache rows feed fleet-commons.
  seedProposals(h.dbPath, descriptionUpdate(live), newSkill);
  const entry: FleetCommonsEntry = { id: "deploy-flag", revision: 3, category: "tool_pitfall", severity: "warn", title: "Deploy flag",
    body: "Pass --wait to the deploy tool.", tags: ["deploy"], updatedAt: Date.now() };
  writeFileSync(join(h.root, "feed.json"), JSON.stringify({ entries: [entry] }));
  const store = await purgeCapable({ syncProjectedCollection: async () => ({ upserted: 1, unchanged: 0, retracted: 0, embedded: 0, generation: 1 }) });
  await syncFleetCommons({ config: resolveConfig({ fleetCommons: { enabled: true, feedPath: join(h.root, "feed.json") } }).fleetCommons,
    storePath: h.dbPath, store });

  assert.deepEqual((await h.run("fleet-telemetry", "--node", "charizard")).skillProposals,
    { pending: 2, byKind: { description_update: 1, new_skill: 1 } });
  const scrape = await h.runText("fleet-telemetry", "--node", "charizard", "--format", "prometheus");
  assert.match(scrape, /^unblock_memory_skill_proposals_pending\{node="charizard",agent="default",kind="description_update"\} 1$/mu);
  assert.match(scrape, /^unblock_memory_skill_proposals_pending\{node="charizard",agent="default",kind="new_skill"\} 1$/mu);
  assert.doesNotMatch(scrape, /deploy services|rollback|Sharpen/iu, "telemetry carries counts, never proposal text");
  const brief = await h.run("fleet-brief", "--limit", "1");
  assert.deepEqual(brief.skillProposals, [{ kind: "description_update", skillName: "deploy",
    title: "Sharpen routing description for deploy", recallGainPp: 12.4 }]);
  const markdown = await h.runText("fleet-brief", "--format", "markdown");
  assert.match(markdown, /^## Pending Self-Writing Skill Proposals\n- \*\*local \/ default:\*\* Sharpen routing description for deploy .* 12\.4 pp recall\n- .*Roll back a release/mu);
  assert.match(markdown, /2 pending skill approvals/u);
  const cached = await h.run("fleet-commons") as { summary: { count: number; lastSyncAt?: number; feedDigest?: string }; entries: unknown[] };
  assert.equal(cached.summary.count, 1);
  assert.ok(Number.isSafeInteger(cached.summary.lastSyncAt) && /^[a-f0-9]{64}$/u.test(cached.summary.feedDigest ?? ""));
  assert.deepEqual(cached.entries, [entry]);

  assert.partialDeepStrictEqual(await h.run("fleet-commons", "--sync", "true"), { status: "synced", count: 1 });
  assert.deepEqual([syncs, released], [["main"], ["main"]]);
  const disabled = harness(t, { ...OTHER_PASSES_OFF, skills: { enabled: false } }, () => ({ memory: () => memory, pluginConfig: resolveConfig({}) }));
  assert.deepEqual(await disabled.run("fleet-commons", "--sync", "true"), { status: "disabled" });
  assert.equal((await disabled.run("status")).fleetCommons, false);
  assert.equal((await h.run("status")).fleetCommons, true);
});

test("fleet-telemetry / fleet-brief export --agent-alias (default \"default\"), never the local agent id, and --push with --token-file", async t => {
  const h = harness(t, { ...OTHER_PASSES_OFF, skills: { enabled: false } });
  const ingestFile = join(h.root, "ingest-token");
  writeFileSync(ingestFile, "ingest-secret\n");
  const hub = createFleetOrganismHub({ dbPath: ":memory:", ingestToken: "ingest-secret", operatorToken: "operator-secret" });
  hub.listen(0, "127.0.0.1");
  await once(hub, "listening");
  t.after(() => new Promise<void>(resolve => hub.close(() => resolve())));
  const address = hub.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;

  assert.equal((await h.run("fleet-telemetry")).agentId, "default");
  assert.doesNotMatch(await h.runText("fleet-telemetry", "--format", "prometheus"), /agent="main"/u);
  assert.partialDeepStrictEqual(await h.run("fleet-brief", "--agent-alias", "ops-a"), { agentId: "ops-a", operatorOnly: true });
  await assert.rejects(h.run("fleet-telemetry", "--agent-alias", "/home/alice/agent"), /fleet node and agent aliases/u);
  await assert.rejects(h.run("fleet-telemetry", "--token-file", ingestFile), /--token-file requires --push/u);
  await assert.rejects(h.run("fleet-telemetry", "--push", "http://fleet-hub.example.test/api/v1/telemetry"), /must use https:\/\//u);
  await assert.rejects(h.run("fleet-telemetry", "--push", `${base}/api/v1/telemetry`), /HTTP 401/u, "no --token-file = no bearer");
  await assert.rejects(h.run("fleet-telemetry", "--push", `${base}/api/v1/telemetry`, "--token-file", ingestFile,
    "--push-timeout-ms", "-1"), /--push-timeout-ms/u);

  const pushed = await h.run("fleet-telemetry", "--node", "charizard", "--push", `${base}/api/v1/telemetry`, "--token-file", ingestFile);
  assert.equal(pushed.agentId, "default");
  await h.run("fleet-brief", "--node", "charizard", "--agent-alias", "ops-a", "--push", `${base}/api/v1/brief`, "--token-file", ingestFile);
  const scrape = await (await fetch(`${base}/metrics`)).text();
  assert.match(scrape, /^unblock_memory_crystals_active\{node="charizard",agent="default",tier="stm"\} 0$/mu);
  assert.doesNotMatch(scrape, /agent="main"/u);
  const stored = await (await fetch(`${base}/api/v1/brief`, { headers: { Authorization: "Bearer operator-secret" } })).json() as
    { briefs: Array<{ nodeId: string; agentId: string }> };
  assert.deepEqual(stored.briefs.map(({ nodeId, agentId }) => [nodeId, agentId]), [["charizard", "ops-a"]]);
  assert.equal(existsSync(h.dbPath), false, "pushing never creates the local database");
});

test("a jittered gateway_start defers the first tick, and gateway_stop cancels the pending start", async t => {
  // A controlled clock drives the jittered start (a setTimeout inside a 60s window); setInterval is spied to observe it.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const intervals = t.mock.method(globalThis, "setInterval");
  const steward = { ...OTHER_PASSES_OFF, skills: { enabled: true, intervalMinutes: 5 } };
  const jitter = () => ({ startupJitterMaxMs: 60_000 });

  const stopped = harness(t, steward, jitter);
  stopped.handlers.get("gateway_start")!();
  assert.equal(intervals.mock.callCount(), 0, "no timer or tick until the subsystem's jitter elapses");
  assert.equal(stopped.runnerRequests(), 0);
  await stopped.handlers.get("gateway_stop")!();
  t.mock.timers.tick(60_000);
  assert.equal(intervals.mock.callCount(), 0, "a stopped gateway never starts the scheduler, even after the whole window");
  assert.equal(stopped.runnerRequests(), 0);

  // Control: the same start, not cancelled, does start the scheduler once the same window elapses.
  const control = harness(t, steward, jitter);
  control.handlers.get("gateway_start")!();
  assert.equal(intervals.mock.callCount(), 0, "no timer or tick until the subsystem's jitter elapses");
  assert.equal(control.runnerRequests(), 0);
  t.mock.timers.tick(60_000);
  assert.equal(intervals.mock.callCount(), 1, "the uncancelled start schedules the interval");
  assert.equal(intervals.mock.calls[0]!.arguments[1], 5 * 60_000);
  assert.equal(control.runnerRequests(), 1, "the deferred start runs the first tick immediately");
  assert.equal(stopped.runnerRequests(), 0);
  t.mock.timers.reset(); // Real timers for shutdown's grace/drain path.
  await control.handlers.get("gateway_stop")!();
});

test("a 30-day skills interval never reaches setInterval as-is (32-bit overflow would fire every 1 ms)", async t => {
  const delays: number[] = [];
  t.mock.method(globalThis, "setInterval", ((_handler: () => void, delay?: number) => {
    delays.push(Number(delay));
    return { unref() { return this; }, ref() { return this; }, hasRef: () => false, refresh() { return this; },
      [Symbol.toPrimitive]: () => 0 } as unknown as NodeJS.Timeout;
  }) as typeof setInterval);
  t.mock.method(globalThis, "clearInterval", () => undefined);
  const thirtyDays = 30 * 24 * 60;
  const h = harness(t, { ...OTHER_PASSES_OFF, skills: { enabled: true, intervalMinutes: thirtyDays } });
  t.after(() => h.runtime.stop());
  h.handlers.get("gateway_start")!();
  await h.runtime.tick();
  assert.equal(delays.length, 1);
  assert.ok(thirtyDays * 60_000 > 2 ** 31 - 1, "the configured interval itself would overflow a Node timer");
  assert.ok(delays[0]! >= 1 && delays[0]! <= 2 ** 31 - 1, `wake delay ${delays[0]} fits a 32-bit timer`);
  assert.equal(delays[0], 60 * 60_000, "the scheduler wakes hourly; workDue gates the actual pass");

  // Short intervals are untouched.
  const short = harness(t, { ...OTHER_PASSES_OFF, skills: { enabled: true, intervalMinutes: 5 } });
  t.after(() => short.runtime.stop());
  short.handlers.get("gateway_start")!();
  await short.runtime.tick();
  assert.equal(delays.at(-1), 5 * 60_000);
});

/* ═════════════════════════ OODA host provider credential ═════════════════════════ */

/** Isolates the ambient Codex key so only explicit config and the host lookup can supply a decision credential. */
function withoutAmbientCodexKey(t: TestContext) {
  const previous = process.env.CODEX_LB_API_KEY;
  delete process.env.CODEX_LB_API_KEY;
  t.after(() => { if (previous !== undefined) process.env.CODEX_LB_API_KEY = previous; });
}

/** A host lookup that only answers for the default decision endpoint and records every endpoint it was asked about. */
function hostLookup() {
  const endpoints: string[] = [];
  const hostCredential = (endpoint: string) => {
    endpoints.push(endpoint);
    return endpoint === resolveConfig({}).decisionModel.endpoint ? "host-provider-key" : undefined;
  };
  return { endpoints, hostCredential };
}

test("the Crystals worthiness gate resolves its d1.2 key via the host credential; a missing explicit key file never consults it", async t => {
  withoutAmbientCodexKey(t);
  const host = hostLookup();
  const hosted = crystalsGateHarness(t, { pluginConfig: resolveConfig({ decisionModel: { enabled: true } }), hostCredential: host.hostCredential });
  await hosted.h.runtime.tick();
  assert.partialDeepStrictEqual(hosted.h.runtime.lastCrystalsResults().get("main"), { status: "ok", synthesized: 0 });
  assert.equal(hosted.fetch.mock.callCount(), 1);
  assert.equal(new Headers(hosted.fetch.mock.calls[0]!.arguments[1]?.headers).get("authorization"), "Bearer host-provider-key");
  assert.deepEqual(host.endpoints, [resolveConfig({}).decisionModel.endpoint]);
  assert.ok(hosted.h.warnings.every(message => !message.includes("host-provider-key")));

  const missing = hostLookup();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "steward-missing-key-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const closed = crystalsGateHarness(t, { pluginConfig: resolveConfig({ decisionModel: { enabled: true, apiKeyFile: join(root, "absent.key") } }),
    hostCredential: missing.hostCredential });
  await closed.h.runtime.tick();
  // Without a key the gate abstains: the cluster reaches the (failing) runner instead of the decision model.
  assert.equal(closed.fetch.mock.callCount(), 0);
  assert.deepEqual(missing.endpoints, [], "a set apiKeyFile is fail-closed");
});

test("the Skills replay resolves its decision key via the host credential; a missing explicit key file stays replay_unavailable", async t => {
  withoutAmbientCodexKey(t);
  const runner: Pick<StewardRunner, "complete"> = { complete: async () => { throw new Error("unexpected model call"); } };
  const skills = (decisionModel: Record<string, unknown>, hostCredential?: RuntimeOptions["hostCredential"]) => {
    let ws!: ReturnType<typeof skillsWorkspace>;
    const memory: StewardMemoryAccess = {
      async getMemorySearchManager() { return { manager: null }; },
      async skillCatalog() { return [{ name: "deploy", description: "Deploy things.", path: ws.live }]; },
    };
    return harness(t, OTHER_PASSES_OFF, root => {
      ws = skillsWorkspace(root, { decisionModel: { enabled: true, ...decisionModel } });
      return { pluginConfig: ws.pluginConfig, workspaceDirForAgent: () => ws.workspace, createRunner: () => runner, memory: () => memory,
        ...(hostCredential ? { hostCredential } : {}) };
    });
  };
  const host = hostLookup();
  const hosted = skills({}, host.hostCredential);
  await hosted.runtime.tick();
  assert.partialDeepStrictEqual(hosted.runtime.lastSkillsResults().get("main"), { status: "ok", errors: [] },
    "the host credential reaches the replay (no replay_unavailable)");
  assert.deepEqual(host.endpoints, [resolveConfig({}).decisionModel.endpoint]);

  const none = skills({});
  await none.runtime.tick();
  assert.deepEqual(none.runtime.lastSkillsResults().get("main")?.errors, ["description_update:*:replay_unavailable"],
    "OpenClaw (no host lookup) and no ambient key: unchanged");

  const missing = hostLookup();
  const closed = skills({ apiKeyFile: join(realpathSync(tmpdir()), `steward-absent-${process.pid}.key`) }, missing.hostCredential);
  await closed.runtime.tick();
  assert.deepEqual(closed.runtime.lastSkillsResults().get("main")?.errors, ["description_update:*:replay_unavailable"]);
  assert.deepEqual(missing.endpoints, [], "a set apiKeyFile is fail-closed");
});

test("people_shadow auto-syncs stale Slack is_bot identities before running people learning", async t => {
  const syncedAccounts: string[] = [];
  const pluginConfig = resolveConfig({
    people: { enabled: true, whisperer: { enabled: true }, slackDirectory: { autoSyncIntervalMinutes: 1440, autoSyncMaxEntriesPerRun: 0 } },
  });
  const runner: Pick<StewardRunner, "complete"> = { complete: async () => { throw new Error("unexpected model call"); } };
  const h = harness(t, { ...OTHER_PASSES_OFF, peopleShadow: { enabled: true, mode: "publish" }, skills: { enabled: false } }, () => ({
    pluginConfig,
    createRunner: () => runner,
    slackDirectory: () => ({
      async listUsers({ accountId, onPage }) {
        syncedAccounts.push(accountId);
        const page = [{ id: "U_STALE", name: "Morgan", isBot: false, isDeactivated: false }];
        if (onPage) { await onPage(page); return { entries: [], nextCursor: null }; }
        return { entries: page, nextCursor: null };
      },
    }),
  }));
  const seed = new PeopleStore(h.dbPath, { maxOpenTodos: 10, maxBlurbChars: 1200 });
  seed.upsertIdentity({ provider: "slack", accountScope: "default", externalId: "U_STALE", displayName: "Morgan" });
  assert.equal(seed.findIdentity("slack", "default", "U_STALE")?.isBot, null);
  seed.close();

  await h.runtime.runNow("main", new AbortController().signal, "people_shadow");
  assert.deepEqual(syncedAccounts, ["default"]);
  const check = new PeopleStore(h.dbPath, { maxOpenTodos: 10, maxBlurbChars: 1200 });
  const updated = check.findIdentity("slack", "default", "U_STALE");
  assert.equal(updated?.isBot, false, "is_bot is backfilled automatically during people_shadow");
  assert.ok(updated?.lastSyncedAt, "last_synced_at is stamped");
  check.close();

  // Second run within the 24h cooldown does not re-hit Slack.
  await h.runtime.runNow("main", new AbortController().signal, "people_shadow");
  assert.deepEqual(syncedAccounts, ["default"]);
  assert.deepEqual(h.warnings, []);
});

test("scheduled tick() auto-syncs stale Slack is_bot identities even when createRunner returns undefined", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 1, 0, 0, 0) });
  const syncedAccounts: string[] = [];
  const pluginConfig = resolveConfig({
    people: {
      enabled: true,
      whisperer: { enabled: true },
      todos: { autoResolve: false },
      slackDirectory: { autoSyncIntervalMinutes: 1440, autoSyncMaxEntriesPerRun: 0 },
    },
  });
  const h = harness(t, disableAllStewards({ peopleShadow: { enabled: true, mode: "publish", intervalMinutes: 60 } }), () => ({
    pluginConfig,
    createRunner: () => undefined,
    slackDirectory: () => ({
      async listUsers({ accountId, onPage }) {
        syncedAccounts.push(accountId);
        const page = [{ id: "U_NO_RUNNER", name: "Taylor", isBot: true, isDeactivated: false }];
        if (onPage) { await onPage(page); return { entries: [], nextCursor: null }; }
        return { entries: page, nextCursor: null };
      },
    }),
  }));
  const seed = new PeopleStore(h.dbPath, { maxOpenTodos: 10, maxBlurbChars: 1200 });
  seed.upsertIdentity({ provider: "slack", accountScope: "default", externalId: "U_NO_RUNNER", displayName: "Taylor" });
  seed.close();

  await h.runtime.tick();
  assert.deepEqual(syncedAccounts, ["default"]);
  const check = new PeopleStore(h.dbPath, { maxOpenTodos: 10, maxBlurbChars: 1200 });
  assert.equal(check.findIdentity("slack", "default", "U_NO_RUNNER")?.isBot, true);
  check.close();

  // Add a newly stale identity before the 23h tick so `last_synced_at` freshness alone would trigger sync;
  // only the 24h attempt cooldown suppresses re-sync at 23h, and at 25h it runs again without a runner.
  const addStale = new PeopleStore(h.dbPath, { maxOpenTodos: 10, maxBlurbChars: 1200 });
  addStale.upsertIdentity({ provider: "slack", accountScope: "default", externalId: "U_STALE_2", displayName: "Casey" });
  addStale.close();

  // At 23h: past the 60m people_shadow interval (so tick() dispatches the pass), still inside the 24h Slack cooldown.
  t.mock.timers.tick(23 * HOUR);
  await h.runtime.tick();
  assert.deepEqual(syncedAccounts, ["default"], "24h Slack auto-sync cooldown suppresses re-sync at 23h even with a new stale row");

  // At 25h: cooldown expired, scheduled tick() without a runner re-syncs Slack.
  t.mock.timers.tick(2 * HOUR);
  await h.runtime.tick();
  assert.deepEqual(syncedAccounts, ["default", "default"], "Slack auto-sync runs again once the 24h cooldown expires");
  assert.deepEqual(h.warnings, []);
});

test("overnightInvestigate adapter propagates deep_thought runner usage into the Overnight pass result", async t => {
  const fake = fakeMemory();
  let outage = true;
  const h = harness(t, disableAllStewards({
    overnight: { enabled: true, postmortemsEnabled: false, preAnswerEnabled: false, voltaireEnabled: true, minReinvestigateMinutes: 0 },
  }), () => {
    const dtConfig = resolveStewardConfig({ enabled: true, deepThought: { enabled: true } });
    const call = (name: string, id: string, args: unknown) => ({ type: "function_call", status: "completed", call_id: id, name,
      arguments: JSON.stringify(args) });
    const replies = [
      { status: "completed", output: [call("search_memory", "c1", { bm25Query: "shipping SLA", vectorQuery: "What is our shipping SLA?" })],
        usage: { input_tokens: 120, output_tokens: 15 } },
      { status: "completed", output: [call("submit_result", "c2", { status: "complete", answer: "Shipping SLA is 24 hours.",
        confidence: "high", citations: [{ source: "qmd://memory/sla.md", quote: "Shipping SLA is 24 hours." }], openQuestions: [] })],
        usage: { input_tokens: 201, output_tokens: 30 } },
    ];
    const dtRunner = createStewardRunner({
      config: dtConfig,
      resolveApiKey: async () => "test-token",
      fetch: async () => outage ? Response.json({ error: { code: "server_is_overloaded", message: "busy" } }, { status: 503 })
        : Response.json(replies.shift()),
    });
    const memory: StewardMemoryAccess = {
      ...fake.memory,
      async getMemorySearchManager(params) {
        const { manager } = await fake.memory.getMemorySearchManager(params);
        return { manager: { ...manager!, async getCollectionGenerations() { return { memory: 2 }; }, corpusForCollection: c => c } };
      },
      deepThought() {
        return {
          runner: dtRunner,
          config: dtConfig.deepThought,
          decisionModel: resolveConfig({}).decisionModel,
          getCollectionGenerations: async () => ({ memory: 2 }),
          runtime: {
            searchableCorpora: () => ["memory"],
            async getMemorySearchManager() {
              return {
                manager: {
                  async searchCandidates() {
                    return [{ path: "qmd://memory/sla.md", startLine: 1, endLine: 2, score: 0.9, vectorScore: 0.9, textScore: 4.2,
                      snippet: "Shipping SLA is 24 hours.", source: "memory", corpus: "memory" }];
                  },
                  async readFile() { return { status: "ok", text: "Shipping SLA is 24 hours.\n", path: "sla.md", from: 1, lines: 1 }; },
                },
              } as never;
            },
          },
        };
      },
    };
    return {
      memory: () => memory,
      createRunner: () => ({
        async complete<T>(): Promise<StewardCompleteResult<T>> {
          return { ok: true, backend: "responses_api", usage: { requests: 1, inputTokens: 100, outputTokens: 20 },
            data: { shifted: false, shiftType: "none", summary: "Unchanged.", confidence: "high", keyEvidence: [] } as T };
        },
      }),
    };
  });
  // Seed a prior derived observation at generation 1 so Voltaire re-investigates at generation 2 via real overnightInvestigate().
  const dtStore = new DeepThoughtStore(h.dbPath);
  dtStore.saveDerivedObservation({
    agentId: "main",
    question: "What is our shipping SLA?",
    audienceKey: "workspace",
    corpora: ["memory"],
    answer: "Shipping SLA is 24 hours.",
    confidence: "high",
    citations: [{ source: "qmd://memory/sla.md", lines: "1-2", quote: "Shipping SLA is 24 hours." }],
    openQuestions: [],
    collectionGenerations: { memory: 1 },
    nowMs: Date.now() - 2 * HOUR,
  });
  dtStore.close();

  const failed = await h.run("overnight", "--run", "true");
  assert.deepEqual(failed.errors, ["voltaire:transient_provider"]);
  outage = false;
  const ran = await h.run("overnight", "--run", "true");
  assert.equal((ran.voltaire as { investigated: number }).investigated, 1);
  // Identical conclusion skips the diff call; all usage comes strictly from overnightInvestigate() -> StewardRunner.
  assert.deepEqual(ran.usage, { requests: 2, inputTokens: 321, outputTokens: 45 });
});

test("an index startup failure schedules Overnight retry without consuming the due window", async t => {
  const exitCode = process.exitCode;
  t.after(() => { process.exitCode = exitCode; });
  let opens = 0;
  const h = harness(t, disableAllStewards({ overnight: { enabled: true, intervalMinutes: 720, voltaireEnabled: true } }), () => ({
    createRunner: () => postmortemRunner([]),
    memory: () => ({ deepThought: () => undefined, async getMemorySearchManager() {
      if (++opens === 1) throw new Error("busy");
      return { manager: null, error: "busy" };
    } }),
  }));
  const before = Date.now();
  await h.runtime.tick();
  const result = h.runtime.lastOvernightResults().get("main")!;
  assert.partialDeepStrictEqual(result, { status: "failed", reason: "index_unavailable" });
  assert.ok(result.nextDueAt! >= before + HOUR / 4 && result.nextDueAt! <= Date.now() + HOUR / 4);
  await h.runtime.tick();
  assert.equal(opens, 1);
  const manual = await h.run("overnight", "--run", "true");
  assert.partialDeepStrictEqual(manual, { status: "failed", reason: "index_unavailable" });
  assert.ok(Number(manual.nextDueAt) >= before + HOUR / 2 && Number(manual.nextDueAt) <= Date.now() + HOUR / 2);
  assert.equal(opens, 2);
  for (const hours of [1, 2, 4, 8, 12, 12]) {
    const retry = await h.run("overnight", "--run", "true");
    assert.ok(Number(retry.nextDueAt) >= before + hours * HOUR && Number(retry.nextDueAt) <= Date.now() + hours * HOUR);
  }
});

test("an unconfigured index is a normal empty Overnight pass on the tick and CLI", async t => {
  const h = harness(t, disableAllStewards({ overnight: { enabled: true, intervalMinutes: 720, voltaireEnabled: true } }), () => ({
    createRunner: () => postmortemRunner([]),
    memory: () => ({ deepThought: () => undefined, async getMemorySearchManager() { return { manager: null }; } }),
  }));
  const before = Date.now();
  await h.runtime.tick();
  for (const result of [h.runtime.lastOvernightResults().get("main")!, await h.run("overnight", "--run", "true")]) {
    assert.partialDeepStrictEqual(result, { status: "empty", errors: [] });
    assert.ok(Number(result.nextDueAt) >= before + 12 * HOUR);
  }
});

test("manual skills --run leaves an eligible pending patch for scheduled auto-apply", async t => {
  let ws!: ReturnType<typeof skillsWorkspace>;
  const h = harness(t, disableAllStewards({ skills: { enabled: true, autoApplyEnabled: true, minPitfallEvidence: 1 } }), root => {
    ws = skillsWorkspace(root, { responseAudit: { enabled: true, senderIds: ["sender"] } });
    return { pluginConfig: ws.pluginConfig, workspaceDirForAgent: () => ws.workspace, createRunner: () => postmortemRunner([]),
      memory: () => ({ async getMemorySearchManager() { return { manager: null }; }, async skillCatalog() { return []; } }) };
  });
  const cohort = configuredResponseCohort(ws.pluginConfig);
  assert.ok(cohort);
  using db = openRecallLedger(h.dbPath);
  const at = Date.now() - HOUR;
  openedSkill(db, ws.live, "turn", at);
  grade(db, "1", at, "turn", "correction", false, cohort);
  const content = LIVE_SKILL + "\n## Pitfalls\n\n- Check flags.\n";
  seedProposals(h.dbPath, { ...descriptionUpdate(ws.live), kind: "pitfall_patch", proposedDescription: null,
    proposedContent: content, evidence: { evidenceIds: [`incident:${cohort}:1`] } });
  assert.equal((await h.run("skills", "--run", "true")).status, "ok");
  assert.equal(readFileSync(ws.live, "utf8"), LIVE_SKILL);
  assert.equal(((await h.run("skills", "--status", "pending")).proposals as unknown[]).length, 1);
  await h.runtime.runNow("main", new AbortController().signal, "steward_skills");
  assert.equal(readFileSync(ws.live, "utf8"), LIVE_SKILL, "OODA operator runs are draft-only too");
  await h.run("requeue", "--kind", "steward_skills", "--scope", "main");
  await h.runtime.tick();
  assert.equal(h.runtime.lastSkillsResults().get("main")?.autoApplied, 1);
  assert.equal(readFileSync(ws.live, "utf8"), content);
  await h.runtime.tick();
  assert.equal(h.runtime.lastSkillsResults().get("main")?.status, "not_due");
});

test("only enabled Response Audit attaches a matching historical episode to scheduled outcomes", async t => {
  for (const enabled of [false, true]) {
    const pluginConfig = resolveConfig({ responseAudit: { enabled, senderIds: ["sender"] } });
    const h = harness(t, disableAllStewards({ outcomeLedger: { enabled: true } }), () => ({ pluginConfig }));
    const at = Date.now() - 2 * HOUR;
    writeRecallBatch(h.dbPath, deliveredMemory(at, "run"));
    new ResponseAuditStore(h.dbPath).close();
    using db = new DatabaseSync(h.dbPath);
    const cohort = responseCohort(pluginConfig.responseAudit, pluginConfig.decisionModel.model, pluginConfig.decisionModel.endpoint);
    grade(db,"audit",at+20,"session","correction",false,cohort);
    const report = await h.run("outcomes");
    assert.equal(report.shortfallsPer100Turns, enabled ? 100 : null);
    assert.equal((report.byVerdict as { hurt:number }).hurt, Number(enabled));
  }
});

test("generic CLI run releases its manager even on failure and never borrows for the retired ledger", async t => {
  const fake = fakeMemory();
  let accesses = 0;
  const h = harness(t, disableAllStewards({ crystals: { enabled: true } }), () => ({
    memory: () => { accesses++; return fake.memory; },
  }));
  assert.equal((await h.run("run", "--kind", "outcome_ledger")).status, "retired");
  assert.equal(accesses, 0);
  assert.equal((await h.run("run", "--kind", "memory_crystals")).status, "ok");
  assert.equal(fake.calls.managers, 1);
  assert.deepEqual(fake.calls.released, ["main"]);
  fake.memory.getMemorySearchManager = async () => { throw new Error("index failure"); };
  await assert.rejects(h.run("run", "--kind", "memory_crystals"), /index failure/);
  assert.deepEqual(fake.calls.released, ["main", "main"]);
});
