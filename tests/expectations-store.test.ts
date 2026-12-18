import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import {
  conversationAudienceKey, directAudienceKey, EXPECTATIONS_COMPONENT, ExpectationsStore, getExpectation, isAdministrativePeopleTodo,
  listExpectations, redactSecrets, redactStructured, summarizeExpectations, syncDeterministicExpectations,
  touchExpectationEvidence, withReadOnlyExpectations, type ExpectationInput,
} from "../src/expectations-store.js";
import { listCaptainsLogEntries } from "../src/steward-captains-log.js";
import { compiledModule, runPlainNode } from "./helpers/plain-node.js";

const NOW = Date.parse("2026-11-27T12:00:00Z");
const MINUTE = 60_000;
const BLOCKER_AUDIENCE = "channel:slack:team:C1";
const blockerKey = (topic: string) => `captains_log_topic:${JSON.stringify([BLOCKER_AUDIENCE, topic])}`;

// Exact production DDL (steward-captains-log.ts / people-store.ts) so ingestion runs against the real shapes.
const CAPTAINS_LOG_DDL = `CREATE TABLE IF NOT EXISTS captains_log_entries (
  id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, day TEXT NOT NULL, captured_at_ms INTEGER NOT NULL, section_hash TEXT NOT NULL,
  ordinal INTEGER NOT NULL, topic TEXT NOT NULL, summary TEXT NOT NULL, blocked INTEGER NOT NULL CHECK(blocked IN (0, 1)),
  resolved_at_ms INTEGER, resolution_note TEXT, channels_json TEXT NOT NULL CHECK(json_valid(channels_json)),
  session_refs_json TEXT NOT NULL CHECK(json_valid(session_refs_json)), audience_key TEXT NOT NULL DEFAULT 'workspace') STRICT;`;
const PEOPLE_TODOS_DDL = `CREATE TABLE IF NOT EXISTS people_todos (
  id TEXT PRIMARY KEY, deduplication_key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, context_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'resolved', 'overflow')),
  occurrence_count INTEGER NOT NULL DEFAULT 1 CHECK (occurrence_count > 0), first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
  resolved_at TEXT, resolution_note TEXT) STRICT;`;

function fixture(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "expectations-store-"));
  const path = join(root, "unblock-memory.sqlite");
  const store = new ExpectationsStore(path);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, path, store, db: store.db };
}

const base = (overrides: Partial<ExpectationInput> = {}): ExpectationInput => ({
  agentId: "main", dedupKey: "manual:release", kind: "commitment", sourceKind: "manual", sourceRef: "operator",
  audienceKey: "workspace", chatType: "workspace", summary: "Ship the Acme release", expectedState: "Acme release is live",
  dueAtMs: NOW + 60 * MINUTE, nowMs: NOW, ...overrides,
});

function addBlocker(db: DatabaseSync, id: string, options: { agentId?: string; blocked?: 0 | 1; channels?: unknown; topic?: string; audience?: string } = {}) {
  db.prepare(`INSERT INTO captains_log_entries VALUES (?,?,?,?,?,?,?,?,?,NULL,NULL,?,?,?)`)
    .run(id, options.agentId ?? "main", "2026-11-27", NOW - MINUTE, "hash", 0, options.topic ?? "Shopify API quota",
      "Acme sync is blocked on the Shopify rate limit", options.blocked ?? 1, JSON.stringify(options.channels ?? ["#acme-ops", "#eng"]),
      JSON.stringify(["session-1"]), options.audience ?? BLOCKER_AUDIENCE);
}

function addTodo(db: DatabaseSync, id: string, context: string, status = "open", kind = "missing_dossier") {
  db.prepare(`INSERT INTO people_todos VALUES (?,?,?,?,?,1,?,?,NULL,NULL)`)
    .run(id, `key-${id}`, kind, context, status, "2026-11-27T11:00:00.000Z", "2026-11-27T11:00:00.000Z");
}

// The production `people` columns the gate reads (people-store.ts).
const PEOPLE_DDL = `CREATE TABLE IF NOT EXISTS people (
  id TEXT PRIMARY KEY, display_name TEXT, status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'unavailable', 'archived')),
  injection_enabled INTEGER NOT NULL DEFAULT 1 CHECK (injection_enabled IN (0, 1))) STRICT;`;
function addPerson(db: DatabaseSync, id: string, status = "active", injection = 1) {
  db.exec(PEOPLE_DDL);
  db.prepare("INSERT OR REPLACE INTO people VALUES (?,?,?,?)").run(id, id, status, injection);
}

test("plain Node loads the store without OpenClaw and registers schema v1 with the shared contract", () => {
  // Compiled dist/ under plain Node (no tsx), with the OpenClaw SDK unresolvable, on a fresh in-memory database.
  runPlainNode(`
    const { DatabaseSync } = await import("node:sqlite");
    const { ExpectationsStore } = await import(${JSON.stringify(compiledModule(new URL("../src/expectations-store.ts", import.meta.url)))});
    const db = new DatabaseSync(":memory:");
    new ExpectationsStore(db).close();
    db.close();
  `);
  const db = new DatabaseSync(":memory:");
  try {
    const store = new ExpectationsStore(db);
    new ExpectationsStore(db).close(); // Idempotent re-open on a borrowed connection.
    store.close();
    assert.equal(db.isOpen, true, "borrowed connections stay open");
    assert.equal(db.prepare("SELECT version FROM memory_schema WHERE component=?").get(EXPECTATIONS_COMPONENT)?.version, 1);
    db.exec("ALTER TABLE expectations DROP COLUMN revision");
    new ExpectationsStore(db).close(); // Upgrade a stamp-1 store without making it unreadable to the old binary.
    assert.equal(db.prepare("SELECT version FROM memory_schema WHERE component=?").get(EXPECTATIONS_COMPONENT)?.version, 1);
    assert.equal(db.prepare("SELECT strict FROM pragma_table_list WHERE name='expectations'").get()?.strict, 1);
    const indexes = db.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND tbl_name='expectations' AND name LIKE 'idx_%' ORDER BY name")
      .all().map(row => row.name);
    assert.deepEqual(indexes, ["idx_expectations_agent_audience", "idx_expectations_agent_channel", "idx_expectations_agent_person",
      "idx_expectations_agent_resolved_source", "idx_expectations_agent_status_due"]);
    db.exec("DROP INDEX idx_expectations_agent_resolved_source");
    new ExpectationsStore(db).close(); // An existing v1 store picks up the additive Brightness index.
    const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT json_extract(evidence_json,'$.sourcePath') AS source_path, surprise_score
      FROM expectations WHERE agent_id=? AND status!='open' AND resolved_at_ms BETWEEN ? AND ?
        AND surprise_score>=0.5 AND json_extract(evidence_json,'$.sourcePath') IN (?,?)`)
      .all("main", 0, 1, "a.md", "b.md").map(row => String(row.detail)).join("\n");
    assert.match(plan, /idx_expectations_agent_resolved_source/, plan);
    const columns = db.prepare("PRAGMA table_info(expectations)").all().map(row => row.name);
    assert.deepEqual(columns, ["id", "agent_id", "dedup_key", "kind", "source_kind", "source_ref", "audience_key", "chat_type",
      "subject_person_id", "subject_label", "channel", "summary", "expected_state", "due_at_ms", "trigger_spec_json", "evidence_json",
      "status", "surprise_score", "resolution_note", "resolution_evidence_json", "created_at_ms", "updated_at_ms", "last_evidence_at_ms", "resolved_at_ms", "revision"]);
    assert.throws(() => db.exec(`INSERT INTO expectations VALUES ('x','main','k','commitment','manual','r','workspace','workspace',
      NULL,NULL,NULL,'s','e',NULL,'{}','{}','open',1.5,NULL,NULL,0,0,NULL,NULL,0)`), /CHECK constraint/);
    assert.throws(() => db.exec(`INSERT INTO expectations VALUES ('x','main','k','wish','manual','r','workspace','workspace',
      NULL,NULL,NULL,'s','e',NULL,'{}','{}','open',NULL,NULL,NULL,0,0,NULL,NULL,0)`), /CHECK constraint/);
    db.exec("UPDATE memory_schema SET version=3 WHERE component='expectations'");
    assert.throws(() => new ExpectationsStore(db), /Unsupported expectations schema version/);
  } finally { db.close(); }
});

test("upsert is idempotent by (agent, dedup_key), preserves resolutions and only reopens explicitly", t => {
  const { store } = fixture(t);
  const first = store.upsertExpectation(base({ triggerSpec: { channels: ["#acme", "#acme", " "], keywords: ["release"], dueLeadMs: 5 } }));
  assert.equal(first.action, "inserted");
  assert.equal(first.expectation.status, "open");
  assert.deepEqual(first.expectation.triggerSpec, { channels: ["#acme"], keywords: ["release"], dueLeadMs: 5 });
  assert.equal(store.upsertExpectation(base({ triggerSpec: { channels: ["#acme"], keywords: ["release"], dueLeadMs: 5 }, nowMs: NOW + 1 })).action, "unchanged");
  assert.equal(store.getExpectation(first.expectation.id, "main")?.updatedAtMs, NOW, "no-op upserts do not churn updated_at");

  // Identity columns are fixed by the first write: a later upsert cannot widen the audience.
  const updated = store.upsertExpectation(base({ summary: "Ship the Acme release (v2)", audienceKey: "direct:acct:u1", chatType: "direct",
    dueAtMs: NOW + 120 * MINUTE, nowMs: NOW + 2 }));
  assert.equal(updated.action, "updated");
  assert.equal(updated.expectation.id, first.expectation.id);
  assert.equal(updated.expectation.audienceKey, "workspace");
  assert.equal(updated.expectation.dueAtMs, NOW + 120 * MINUTE);
  assert.equal(store.upsertExpectation(base({ agentId: "other" })).action, "inserted", "agents are isolated");

  assert.equal(store.resolveExpectation({ id: first.expectation.id, agentId: "other", status: "kept" }), false);
  assert.equal(store.resolveExpectation({ id: first.expectation.id, agentId: "main", status: "kept", surpriseScore: 0.1,
    resolutionNote: "Shipped. token=abc123", resolutionEvidence: { sessionRefs: ["s"] }, resolvedAtMs: NOW + 3 }), true);
  assert.equal(store.resolveExpectation({ id: first.expectation.id, agentId: "main", status: "broken" }), false, "resolves once");
  assert.throws(() => store.resolveExpectation({ id: first.expectation.id, agentId: "main", status: "kept", surpriseScore: 2 }), /0\.\.1/);
  const resolved = store.getExpectation(first.expectation.id, "main")!;
  assert.equal(resolved.status, "kept");
  assert.equal(resolved.surpriseScore, 0.1);
  assert.equal(resolved.resolutionNote, "Shipped. token=[redacted]");
  assert.deepEqual(resolved.resolutionEvidence, { sessionRefs: ["s"] });

  const replay = store.upsertExpectation(base({ summary: "Ship the Acme release (v3)", nowMs: NOW + 4 }));
  assert.equal(replay.action, "updated");
  assert.equal(replay.expectation.status, "kept", "re-upsert preserves the resolution");
  const reopened = store.upsertExpectation(base({ summary: "Ship the Acme release (v3)", reopen: true, nowMs: NOW + 5 }));
  assert.equal(reopened.action, "reopened");
  assert.equal(reopened.expectation.status, "open");
  assert.equal(reopened.expectation.surpriseScore, null);
  assert.equal(reopened.expectation.resolvedAtMs, null);

  assert.throws(() => store.upsertExpectation(base({ dedupKey: "bad", chatType: "direct" })), /direct/);
  assert.throws(() => store.upsertExpectation(base({ dedupKey: "bad", kind: "wish" as never })), /kind/);
  assert.throws(() => store.upsertExpectation(base({ dedupKey: "bad", summary: " " })), /summary/);
});

test("list filters, unlimited default limit and summary statistics", t => {
  const { store, db } = fixture(t);
  for (let i = 0; i < 120; i++) store.upsertExpectation(base({ dedupKey: `bulk:${i}`, dueAtMs: null, kind: "prediction", nowMs: NOW + i }));
  store.upsertExpectation(base({ dedupKey: "due", dueAtMs: NOW - MINUTE, channel: "#acme", subjectPersonId: "p1" }));
  store.upsertExpectation(base({ dedupKey: "dm", audienceKey: directAudienceKey("Slack", "acct", "u1")!, chatType: "direct" }));
  assert.equal(store.listExpectations({ agentId: "main" }).length, 122, "omitted limit is unlimited");
  assert.equal(store.listExpectations({ agentId: "main", limit: 0 }).length, 122, "limit 0 is unlimited");
  assert.equal(store.listExpectations({ agentId: "main", limit: 5 }).length, 5);
  assert.throws(() => store.listExpectations({ agentId: "main", limit: -1 }), /limit/);
  assert.equal(store.listExpectations({ agentId: "main" })[0]?.dedupKey, "due", "due-first ordering");
  assert.deepEqual(store.listExpectations({ agentId: "main", channel: "#acme" }).map(e => e.dedupKey), ["due"]);
  assert.deepEqual(store.listExpectations({ agentId: "main", personId: "p1" }).map(e => e.dedupKey), ["due"]);
  assert.deepEqual(store.listExpectations({ agentId: "main", dueBeforeMs: NOW }).map(e => e.dedupKey), ["due"]);
  assert.deepEqual(store.listExpectations({ agentId: "main", audienceKeys: ["direct:slack:acct:u1"] }).map(e => e.dedupKey), ["dm"]);
  assert.equal(store.listExpectations({ agentId: "main", audienceKeys: [] }).length, 0);
  assert.equal(store.listExpectations({ agentId: "main", kind: ["commitment"] }).length, 2);

  const bulk = store.listExpectations({ agentId: "main", kind: "prediction", limit: 2 });
  store.resolveExpectation({ id: bulk[0]!.id, agentId: "main", status: "right", surpriseScore: 0.2 });
  store.resolveExpectation({ id: bulk[1]!.id, agentId: "main", status: "wrong", surpriseScore: 0.8 });
  const summary = summarizeExpectations(store, "main", NOW);
  assert.equal(summary.total, 122);
  assert.equal(summary.byStatus.open, 120);
  assert.equal(summary.byStatus.right, 1);
  assert.equal(summary.byKind.prediction, 120);
  assert.equal(summary.overdue, 1);
  assert.equal(summary.resolvedWithSurprise, 2);
  assert.ok(Math.abs(summary.averageSurprise! - 0.5) < 1e-9);
  assert.deepEqual(summarizeExpectations(db, "nobody", NOW).averageSurprise, null);
});

test("read helpers tolerate a missing table, a missing file and a read-only connection", t => {
  const { root, path, store } = fixture(t);
  const bare = new DatabaseSync(":memory:");
  try {
    assert.deepEqual(listExpectations(bare, { agentId: "main" }), []);
    assert.equal(getExpectation(bare, "x", "main"), undefined);
    assert.equal(summarizeExpectations(bare, "main").total, 0);
    assert.equal(ExpectationsStore.list(bare, { agentId: "main" }).length, 0);
  } finally { bare.close(); }
  assert.equal(withReadOnlyExpectations(join(root, "missing.sqlite"), "fallback", () => "opened"), "fallback");
  store.upsertExpectation(base());
  const rows = ExpectationsStore.readOnly(path, [], db => {
    assert.throws(() => db.exec("DELETE FROM expectations"), /readonly|read-only/i);
    return ExpectationsStore.list(db, { agentId: "main", status: "open" });
  });
  assert.equal(rows.length, 1);
});

test("audience keys are provider-scoped, conversation-scoped and fail closed", () => {
  assert.equal(directAudienceKey("Slack", "T1", "U1"), "direct:slack:T1:U1");
  assert.notEqual(directAudienceKey("slack", "T1", "U1"), directAudienceKey("discord", "T1", "U1"), "same ids on another provider never collide");
  for (const [provider, account, sender] of [[undefined, "T1", "U1"], ["slack", " ", "U1"], ["slack", "T1", ""]]) {
    assert.equal(directAudienceKey(provider, account, sender), undefined);
  }
  assert.equal(conversationAudienceKey("group", "Slack", "T1", "C0AHZFCAS1K:thread:171"), "group:slack:T1:c0ahzfcas1k");
  assert.equal(conversationAudienceKey("channel", "slack", "T1", "COPS"), "channel:slack:T1:cops");
  assert.equal(conversationAudienceKey("group", "slack", undefined, "G1"), undefined);
  assert.equal(conversationAudienceKey("group", "slack", "T1", null), undefined);
});

test("upserts never pair the workspace audience with a conversation chat type", t => {
  const { store } = fixture(t);
  assert.throws(() => store.upsertExpectation(base({ dedupKey: "pooled", chatType: "group" })), /workspace/);
  assert.throws(() => store.upsertExpectation(base({ dedupKey: "mislabelled", audienceKey: "group:slack:T1:g1" })), /workspace/);
  assert.equal(store.upsertExpectation(base({ dedupKey: "group", chatType: "group", audienceKey: "group:slack:T1:g1" })).action, "inserted");
});

test("Slack incoming webhook URLs are redacted with the other secrets", () => {
  const text = "Alerts go to https://hooks.slack.com/services/T0AAA111/B0BBB222/abcDEF123ghi_jk-l now";
  assert.equal(redactSecrets(text), "Alerts go to [redacted] now");
});

test("redactSecrets is greedy on unquoted values so no secret tail leaks, and is idempotent", () => {
  for (const secret of ['Xk9]mQ2}vLp"7z', "]fixtureValue", 'ab\\"cd}tail']) {
    const once = redactSecrets(`password=${secret} next`);
    assert.equal(once, "password=[redacted] next", secret);
    assert.equal(redactSecrets(once), once, "re-redacting already-redacted text changes nothing");
  }
  assert.equal(redactSecrets("token=[redacted]tail"), "token=[redacted]", "a fake [redacted] prefix cannot shield a tail");
});

test("redactStructured redacts string leaves and credential-named keys without corrupting JSON", () => {
  const value = { members: [{ text: "Use the checklist. api_key=sk-fixture-secret" }, { text: 'password=Xk9]mQ2}vLp"7z' }],
    password: "fixture", note: "the password:", next: "val", n: 1, nested: { db_token: 42, other: "keep LIT-SECRET" } };
  const text = JSON.stringify(redactStructured(value, "LIT-SECRET"));
  assert.deepEqual(JSON.parse(text), { members: [{ text: "Use the checklist. api_key=[redacted]" }, { text: "password=[redacted]" }],
    password: "[redacted]", note: "the password:", next: "val", n: 1, nested: { db_token: "[redacted]", other: "keep [redacted]" } });
  assert.doesNotMatch(text, /fixture|Xk9|vLp|LIT-SECRET/u);
  assert.deepEqual(redactStructured(JSON.parse(text)), JSON.parse(text), "idempotent");
});

test("redactSecrets is linear on long hyphen-/dot-joined runs and still redacts keyed credentials and URL userinfo", () => {
  for (const input of ["a-".repeat(50_000), "a.".repeat(50_000), "token-".repeat(20_000), "api-key-".repeat(15_000), `https://${"a.".repeat(50_000)}`]) {
    redactSecrets(input); // warm-up
    const started = performance.now();
    assert.equal(redactSecrets(input), input);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 20, `${input.slice(0, 8)}… took ${elapsed.toFixed(1)}ms`);
  }
  assert.equal(redactSecrets('my_api_key = "abc" via https://user:pass@db.example.test/x, x-secret-header: q; db_password_v2=1'),
    'my_api_key = [redacted] via https://[redacted]@db.example.test/x, x-secret-header: [redacted]; db_password_v2=[redacted]');
  assert.equal(redactSecrets(`${"a-".repeat(40)}token=hunter2`), `${"a-".repeat(40)}token=[redacted]`, "any identifier prefix is kept");
});

test("deterministic sync does not mirror Captain's Log blockers and applies source-agnostic TTL expiry (0 = never)", t => {
  const { db, store } = fixture(t);
  assert.deepEqual(syncDeterministicExpectations(db, "main", NOW), {
    expired: { blockers: 0, overdue: 0, undated: 0, legacyCaptainsLog: 0 },
    peopleTodos: { upserted: 0, resolved: 0, reopened: 0, suppressed: 0, skipped: true }, retired: 0,
  }, "missing optional tables are skipped");
  db.exec(CAPTAINS_LOG_DDL);
  addBlocker(db, "b1");
  addBlocker(db, "unscoped", { audience: "" });
  assert.deepEqual(syncDeterministicExpectations(db, "main", NOW).expired, { blockers: 0, overdue: 0, undated: 0, legacyCaptainsLog: 0 });
  assert.equal(listExpectations(db, { agentId: "main" }).length, 0, "Captain's Log blockers are never mirrored into expectations");

  const blocker = store.upsertExpectation(base({
    dedupKey: "session_steward:b1", kind: "blocker", sourceKind: "session_steward",
    audienceKey: BLOCKER_AUDIENCE, chatType: "channel", dueAtMs: null, nowMs: NOW,
  })).expectation;
  const undated = store.upsertExpectation(base({
    dedupKey: "session_steward:u1", kind: "commitment", sourceKind: "session_steward",
    audienceKey: BLOCKER_AUDIENCE, chatType: "channel", dueAtMs: null, nowMs: NOW,
  })).expectation;
  const day = 24 * 60 * MINUTE;
  const overdue = store.upsertExpectation(base({
    dedupKey: "session_steward:o1", kind: "commitment", sourceKind: "session_steward",
    audienceKey: BLOCKER_AUDIENCE, chatType: "channel", dueAtMs: NOW + day, nowMs: NOW,
  })).expectation;
  const manual = store.upsertExpectation(base({
    dedupKey: "manual:m1", kind: "blocker", sourceKind: "manual",
    audienceKey: BLOCKER_AUDIENCE, chatType: "channel", dueAtMs: null, nowMs: NOW,
  })).expectation;

  // 0 disables every TTL rule.
  assert.deepEqual(syncDeterministicExpectations(db, "main", NOW + 30 * day, {
    blockerAutoExpireMinutes: 0, undatedExpireMinutes: 0, overdueGraceMinutes: 0,
  }).expired, { blockers: 0, overdue: 0, undated: 0, legacyCaptainsLog: 0 });

  // Refreshing evidence delays expiry and never regresses.
  assert.equal(touchExpectationEvidence(db, { id: blocker.id, agentId: "main", evidenceAtMs: NOW + day, nowMs: NOW + day }), true);
  assert.equal(touchExpectationEvidence(db, { id: blocker.id, agentId: "main", evidenceAtMs: NOW + 1000, nowMs: NOW + day }), false);

  // At +3d: legacy Captain's Log rows expire (both scoped and unscoped!), blocker stays alive because evidence refreshed at +1d.
  let sync = syncDeterministicExpectations(db, "main", NOW + 3 * day);
  assert.deepEqual(sync.expired, { blockers: 0, overdue: 0, undated: 0, legacyCaptainsLog: 2 });
  assert.equal(listCaptainsLogEntries(db, { agentId: "main", openOnly: true, blockedOnly: true }).length, 0);

  // At +4d: blocker hits 72h since its +1d evidence refresh.
  sync = syncDeterministicExpectations(db, "main", NOW + 4 * day);
  assert.equal(sync.expired.blockers, 1);
  assert.equal(getExpectation(db, blocker.id, "main")?.surpriseScore, null, "auto-expiry never fabricates a surprise score");

  // At +8d: overdue item (due +1d) hits 7d grace; undated (14d) stays open.
  sync = syncDeterministicExpectations(db, "main", NOW + 8 * day);
  assert.equal(sync.expired.overdue, 1);
  assert.equal(getExpectation(db, overdue.id, "main")?.status, "expired");
  assert.equal(getExpectation(db, undated.id, "main")?.status, "open");

  // At +14d: undated expires; manual never auto-expires.
  sync = syncDeterministicExpectations(db, "main", NOW + 14 * day);
  assert.equal(sync.expired.undated, 1);
  assert.equal(getExpectation(db, manual.id, "main")?.status, "open");

  assert.throws(() => syncDeterministicExpectations(db, "main", NOW, { blockerAutoExpireMinutes: -1 }), /blockerAutoExpireMinutes/);
  assert.throws(() => syncDeterministicExpectations(db, "main", NOW, { undatedExpireMinutes: -1 }), /undatedExpireMinutes/);
  assert.throws(() => syncDeterministicExpectations(db, "main", NOW, { overdueGraceMinutes: -1 }), /overdueGraceMinutes/);
});

test("unproven pre-0.20 blockers and Steward rows are retired; valid rows stay open", t => {
  const { db, store } = fixture(t);
  const unproven = store.upsertExpectation(base({ dedupKey: "captains_log:legacy",
    kind: "blocker", sourceKind: "captains_log", audienceKey: "workspace", chatType: "workspace",
    sourceRef: "legacy", summary: "Shopify API quota", expectedState: "x", dueAtMs: null })).expectation;
  db.prepare(`INSERT INTO expectations (id, agent_id, dedup_key, kind, source_kind, source_ref, audience_key, chat_type, summary,
      expected_state, trigger_spec_json, evidence_json, status, created_at_ms, updated_at_ms)
    VALUES (?, 'main', ?, 'commitment', 'session_steward', 's', ?, ?, 'x', 'x', '{}', '{}', 'open', ?, ?)`).run("pooled-group", "pooled-group",
    "workspace", "group", NOW, NOW);
  db.prepare(`INSERT INTO expectations (id, agent_id, dedup_key, kind, source_kind, source_ref, audience_key, chat_type, summary,
      expected_state, trigger_spec_json, evidence_json, status, created_at_ms, updated_at_ms)
    VALUES (?, 'main', ?, 'commitment', 'session_steward', 's', ?, 'direct', 'x', 'x', '{}', '{}', 'open', ?, ?)`).run("old-dm", "old-dm",
    "direct:T1:U1", NOW, NOW);
  store.upsertExpectation(base({ dedupKey: "session_steward:new-dm", sourceKind: "session_steward", chatType: "direct",
    audienceKey: directAudienceKey("slack", "T1", "U1")! }));

  const sync = syncDeterministicExpectations(db, "main", NOW);
  assert.equal(sync.retired, 3);
  assert.equal(getExpectation(db, unproven.id, "main")?.status, "dismissed");
  assert.equal(getExpectation(db, "pooled-group", "main")?.status, "dismissed");
  assert.equal(getExpectation(db, "old-dm", "main")?.status, "dismissed");
  assert.equal(listExpectations(db, { agentId: "main", status: "open", sourceKind: "session_steward" }).length, 1, "new-shape DM kept");
});

test("admin People todos and todos about soft-deleted or injection-disabled people are never mirrored", t => {
  const { db } = fixture(t);
  db.exec(PEOPLE_TODOS_DDL);
  addPerson(db, "active");
  addPerson(db, "gone", "unavailable", 0);
  addPerson(db, "muted", "active", 0);
  addTodo(db, "ok", JSON.stringify({ personId: "active", summary: "Confirm Dana's role" }));
  addTodo(db, "soft", JSON.stringify({ personId: "active" }), "open", "soft_delete_review");
  addTodo(db, "enrich", JSON.stringify({ personId: "active" }), "open", "needs_enrichment");
  addTodo(db, "identity", JSON.stringify({ personId: "active" }), "open", "incomplete_slack_identity");
  addTodo(db, "deleted-person", JSON.stringify({ personId: "gone", summary: "Follow up with a deleted person" }));
  addTodo(db, "muted-person", JSON.stringify({ personId: "muted", summary: "Follow up with a muted person" }));
  addTodo(db, "unknown-person", JSON.stringify({ personId: "nobody", summary: "Unknown person" }));
  assert.ok(isAdministrativePeopleTodo("soft_delete_review") && !isAdministrativePeopleTodo("missing_dossier"));

  const sync = syncDeterministicExpectations(db, "main", NOW);
  assert.equal(sync.peopleTodos.upserted, 1);
  assert.deepEqual(listExpectations(db, { agentId: "main" }).map(row => row.dedupKey), ["people_todo:ok"]);

  // Soft-deleting the person later retires the already-mirrored todo; restoring them brings it back.
  db.exec("UPDATE people SET status='unavailable', injection_enabled=0 WHERE id='active'");
  assert.equal(syncDeterministicExpectations(db, "main", NOW + MINUTE).peopleTodos.suppressed, 1);
  assert.equal(listExpectations(db, { agentId: "main" })[0]?.status, "dismissed");
  db.exec("UPDATE people SET status='active', injection_enabled=1 WHERE id='active'");
  assert.equal(syncDeterministicExpectations(db, "main", NOW + 2 * MINUTE).peopleTodos.reopened, 1);
});

test("deterministic ingestion mirrors people todos, parses arbitrary context safely and follows resolve/reopen", t => {
  const { db } = fixture(t);
  db.exec(PEOPLE_TODOS_DDL);
  addPerson(db, "person-1");
  addTodo(db, "t1", JSON.stringify({ personId: "person-1", displayName: "Dana Lee", senderId: "U123", summary: "Confirm Dana's role at Acme" }));
  addTodo(db, "t2", "not json at all");
  addTodo(db, "t3", JSON.stringify([1, 2, 3]));
  addTodo(db, "t4", JSON.stringify({ personId: 42, summary: { nested: true } }));
  addTodo(db, "overflow", "{}", "overflow");

  let sync = syncDeterministicExpectations(db, "main", NOW);
  assert.deepEqual(sync.peopleTodos, { upserted: 4, resolved: 0, reopened: 0, suppressed: 0, skipped: false });
  const todo = listExpectations(db, { agentId: "main", personId: "person-1" })[0]!;
  assert.equal(todo.dedupKey, "people_todo:t1");
  assert.equal(todo.kind, "todo");
  assert.equal(todo.sourceKind, "people_todo");
  assert.equal(todo.audienceKey, "workspace");
  assert.equal(todo.subjectLabel, "Dana Lee");
  assert.equal(todo.summary, "Confirm Dana's role at Acme");
  assert.deepEqual(todo.triggerSpec, { personIds: ["person-1"], senderIds: ["U123"] });
  const malformed = listExpectations(db, { agentId: "main", sourceKind: "people_todo" }).filter(e => e.dedupKey !== "people_todo:t1");
  assert.equal(malformed.length, 3);
  for (const row of malformed) {
    assert.equal(row.subjectPersonId, null);
    assert.equal(row.summary, "People todo: missing dossier");
  }

  db.prepare("UPDATE people_todos SET status='resolved', resolved_at=?, resolution_note='Dossier written' WHERE id='t1'")
    .run(new Date(NOW + 5 * MINUTE).toISOString());
  sync = syncDeterministicExpectations(db, "main", NOW + 10 * MINUTE);
  assert.equal(sync.peopleTodos.resolved, 1);
  let current = getExpectation(db, todo.id, "main")!;
  assert.equal(current.status, "kept");
  assert.equal(current.resolutionNote, "Dossier written");
  assert.equal(current.resolvedAtMs, NOW + 5 * MINUTE);

  // The source reopening an auto-resolved todo makes the expectation live again.
  db.exec("UPDATE people_todos SET status='open', resolved_at=NULL, resolution_note=NULL WHERE id='t1'");
  sync = syncDeterministicExpectations(db, "main", NOW + 20 * MINUTE);
  assert.equal(sync.peopleTodos.reopened, 1);
  current = getExpectation(db, todo.id, "main")!;
  assert.equal(current.status, "open");

  // A Steward/operator resolution is never undone by the still-open source row.
  const steward = listExpectations(db, { agentId: "main", sourceKind: "people_todo" }).find(e => e.dedupKey === "people_todo:t2")!;
  db.prepare("UPDATE expectations SET status='dismissed', resolved_at_ms=? WHERE id=?").run(NOW, steward.id);
  assert.equal(syncDeterministicExpectations(db, "main", NOW + 30 * MINUTE).peopleTodos.reopened, 0);
  assert.equal(getExpectation(db, steward.id, "main")?.status, "dismissed");
});

test("redactStructured masks nested arrays/objects under credential-named keys and redactSecrets masks bracketed lists", () => {
  const redacted = redactStructured({
    apiKeys: ["synthetic-1", "synthetic-2"],
    credentials: { primary: "synthetic-a", nested: [{ val: "synthetic-b" }] },
    note: "safe",
  }) as Record<string, unknown>;
  assert.deepEqual(redacted, {
    apiKeys: ["[redacted]", "[redacted]"],
    credentials: { primary: "[redacted]", nested: [{ val: "[redacted]" }] },
    note: "safe",
  });
  const plain = redactSecrets(`excerpt: {"apiKeys": [["a]b", "s1"], ["secret-two"]], "credentials": {"p": {"k": "s3"}}, "other": "ok"} password=[prefix]suffix`);
  for (const secret of ["a]b", "s1", "secret-two", "s3", "suffix"]) assert.equal(plain.includes(secret), false, secret);
  assert.equal(plain.includes(`"other": "ok"`), true);
  // Pretty-printed multiline nested lists redact completely while preserving following non-secret fields.
  const multiline = redactSecrets(JSON.stringify({ apiKeys: [["m1]x", "m2"], ["m3"]], other: "still-visible" }, null, 2));
  for (const secret of ["m1]x", "m2", "m3"]) assert.equal(multiline.includes(secret), false, secret);
  assert.equal(multiline.includes(`"other": "still-visible"`), true);
  // Pathological repeated unterminated lists stay strictly linear.
  const start = performance.now();
  const pathological = "token=[ ".repeat(15_000);
  const out = redactSecrets(pathological);
  assert.equal(out, "token=[redacted]");
  assert.ok(performance.now() - start < 200, "redactSecrets stays linear on repeated unterminated brackets");
});
