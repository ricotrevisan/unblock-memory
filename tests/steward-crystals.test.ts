import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore, type QMDStore } from "@unblocklabs/qmd";
import { ensureMemoryAnalysisSchema, readCluster, readClusters, type MemoryAnalysisSummary, type MemoryClusterList } from "../src/analysis.js";
import { OutcomeLedgerStore } from "../src/outcome-ledger.js";
import { upsertCrystal } from "../src/memory-crystals.js";
import { CRYSTALS_KIND, runCrystalsPass, type CrystalSynthesis, type CrystalsAnalysis, type CrystalsPassOptions } from "../src/steward-crystals.js";
import { resolveStewardConfig } from "../src/steward-config.js";
import { createStewardRunner } from "../src/steward-runner.js";
import { WorkStore } from "../src/work-store.js";

const MINUTE = 60_000;
const INTERVAL = 360 * MINUTE;
const START = Date.parse("2026-11-27T19:00:00Z");
const AT = new Date(START - MINUTE).toISOString();
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const config = resolveStewardConfig(undefined);
type Member = NonNullable<Awaited<ReturnType<CrystalsAnalysis["fetchCluster"]>>["members"]>[number];
type Prompt = { existingCrystals: { id: string; title: string; summary: string }[];
  members: { handle: string; text: string; eventTime: string | null; sourceModifiedAt: string }[] };
type Cluster = { id: string; members: Member[] };

function member(name: string, patch: Partial<Member> = {}): Member {
  const text = patch.text ?? `Release evidence from ${name}`;
  const path = `memory/${name}.md`;
  return { text, hash: hash(text), seq: 0, contentFingerprint: hash(text), probability: 0.9, outlierScore: 0.1,
    x: 0, y: 0, representativeRank: null, sourceModifiedAt: AT, eventTime: AT, eventTimeBasis: "path",
    eventTimeSource: path, sourcePaths: [path], ...patch };
}

const cluster = (id: string): Cluster => ({ id, members: [member(`${id}-a`), member(`${id}-b`), member(`${id}-c`)] });
const synthesis = (citedHandles: string[], summary = "Release after the smoke test passes.", title = "Release gate"): CrystalSynthesis =>
  ({ action: "create", title, summary, citedHandles });

const notAnalyzed: MemoryClusterList = { status: "not_analyzed", stale: true, staleSince: null, analyzedAt: null, clusters: [], noise: null };

function fixture(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE memory_schema(component TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT");
  const workStore = new WorkStore(db);
  let now = START;
  let clusters: Cluster[] = [];
  let state: { runId: string; stale: boolean } | undefined = { runId: "run-1", stale: false };
  const events: string[] = [];
  const load = (data: Cluster[], stale = false, runId = "run-1") => { clusters = data; state = { runId, stale }; };
  const analysis: CrystalsAnalysis = {
    async listClusters(limit = 20, offset = 0) {
      events.push(offset ? `list:${limit}@${offset}` : `list:${limit}`);
      if (!state) return notAnalyzed;
      const page = clusters.slice(offset, offset + limit);
      const nextOffset = offset + page.length;
      return { status: "ok", ...state, staleSince: null, analyzedAt: AT, noise: null,
        clusters: page.map(({ id, members }) => ({ clusterId: id,
          size: members.length, availableSize: members.length, meanProbability: 0.9 })),
        page: { offset, returned: page.length, total: clusters.length, hasMore: nextOffset < clusters.length, nextOffset } };
    },
    async fetchCluster({ clusterId, memberLimit = 50, offset = 0 }) {
      events.push(`fetch:${clusterId}:${offset}:${memberLimit}`);
      const total = clusters.find(cluster => cluster.id === clusterId)!.members;
      // Native analysis reads `0` as the whole cluster.
      const members = total.slice(offset, memberLimit ? offset + memberLimit : undefined);
      const nextOffset = offset + members.length;
      return { status: "ok", ...state!, staleSince: null, analyzedAt: AT, members,
        page: { offset, returned: members.length, total: total.length, hasMore: nextOffset < total.length, nextOffset } };
    },
  };
  const prompts: Prompt[] = [];
  const scopedSynthesis = ({ members }: Prompt) => synthesis(["m1", "m2", "m3"],
    members.slice(0, 3).map(value => value.text.split(" ").at(-1)).join(" "), members[0]!.text.split(" ").at(-1));
  let respond: (prompt: Prompt) => CrystalSynthesis | Promise<CrystalSynthesis> = scopedSynthesis;
  const runner = createStewardRunner({ config, resolveApiKey: async () => "fake-provider-credential", fetch: async (_url, init) => {
    const request: { input: Array<{ content: string }> } = JSON.parse(String(init?.body));
    const prompt = Object.assign({}, ...request.input.map(entry => JSON.parse(entry.content))) as Prompt;
    prompts.push(prompt);
    const value = await respond(prompt);
    return Response.json({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(value) }] }] });
  } });
  const run = (overrides: Partial<CrystalsPassOptions> = {}) => runCrystalsPass({
    agentId: "main", owner: "crystallizer-test", workStore, analysis, runner, now: () => now, ...overrides,
  });
  const item = () => workStore.get(CRYSTALS_KIND, "main");
  const rows = (sql: string) => db.prepare(sql).all().map(row => ({ ...row }));
  const time = () => now;
  const advance = (ms = INTERVAL) => { now += ms; };
  return { db, workStore, analysis, events, prompts, load, run, item, rows, time, advance,
    scopedSynthesis, setResponse: (fn: typeof respond) => { respond = fn; }, clearAnalysis: () => { state = undefined; } };
}

test("a stale analysis is reclustered under the lease, reread, and throttled by its durable watermark", async t => {
  const f = fixture(t);
  f.load([], true);
  f.analysis.recluster = async signal => {
    assert.ok(signal && !signal.aborted);
    assert.equal(f.item()?.status, "running");
    assert.equal((await f.run({ owner: "competing-tick" })).status, "already_running");
    f.events.push("recluster");
    f.load([cluster("fresh")], false, "new-run");
    return { status: "ok", runId: "new-run", createdAt: AT, completedAt: AT, inputDigest: "qmd-input", model: "embedder",
      embeddingFingerprint: "embedding", dimensions: 3, clusters: 1, members: 3, noise: 0, stale: false, staleSince: null } satisfies MemoryAnalysisSummary;
  };
  const first = await f.run({ maxClusters: 7 });
  assert.equal(first.status, "ok");
  assert.equal(first.reclustered, true);
  assert.equal(first.created, 1);
  assert.deepEqual(f.events.filter(event => !event.startsWith("fetch:")), ["list:7", "recluster", "list:7"]);
  assert.equal(f.item()?.dueAt, START + INTERVAL);
  assert.equal(JSON.parse(f.item()!.artifactJson!).lastReclusterAtMs, START);
  assert.equal((await f.run()).status, "not_due");

  f.clearAnalysis();
  f.advance();
  assert.equal((await f.run()).reclustered, false);
  assert.equal(f.events.filter(event => event === "recluster").length, 1);
  f.advance();
  assert.equal((await f.run()).reclustered, true);
  assert.equal(f.events.filter(event => event === "recluster").length, 2);
});

test("no configured worker is a clean, re-armed pass with no model call or strike", async t => {
  const f = fixture(t);
  f.clearAnalysis();
  for (const key of ["maxPassMinutes", "maxConsecutiveFailures"]) {
    await assert.rejects(f.run({ [key]: NaN }), RangeError);
  }
  assert.equal((await f.run({ maxPassMinutes: 0, maxConsecutiveFailures: 0 })).status, "ok");
  assert.equal(f.item()?.dueAt, START + INTERVAL);
  assert.equal(f.item()?.lastError, null);
  assert.equal(f.item()?.strikes, 0);
  assert.equal(f.item()?.artifactJson, null);
  f.advance();
  f.analysis.recluster = async () => {
    throw new Error("Memory analysis is unavailable: configure analysis.executable with an absolute worker path");
  };
  assert.equal((await f.run()).status, "ok");
  assert.equal(f.item()?.dueAt, START + 2 * INTERVAL);
  assert.equal(f.item()?.lastError, null);
  assert.equal(f.item()?.strikes, 0);
  assert.equal(f.prompts.length, 0);
});

test("only grounded opaque handles persist; reordered inputs reverify without another model call", async t => {
  const f = fixture(t);
  const secret = "sk-crystal-fixture-secret";
  const sourcePath = "qmd://source-123456789abc/alpha.md";
  const raw = `Use the release checklist. api_key=${secret}`;
  const full = `Header\n${raw}\nFooter`;
  const alpha = member("alpha", { sourcePaths: [sourcePath], eventTimeSource: sourcePath, text: raw,
    hash: hash(full), chunkPos: "Header\n".length, chunkLen: raw.length });
  const beta = member("beta");
  const gamma = member("gamma");
  f.load([{ id: "release", members: [alpha, beta, gamma] }, cluster("hallucinated-only")]);
  f.setResponse(prompt => prompt.members[0]?.text.includes("checklist")
    ? synthesis(["m1", "[m2]", "m99", "m1"])
    : synthesis(["m99", "m0", "memory/beta.md"]));
  const options = { corpusForCollection: (id: string) => id === "source-123456789abc" ? "memory" : undefined };
  const created = await f.run(options);
  assert.equal(created.created, 1);
  assert.deepEqual(f.prompts[0]?.members.map(value => value.handle), ["[m1]", "[m2]", "[m3]"]);
  assert.deepEqual(f.prompts[0]?.members[0], { handle: "[m1]", text: "Use the release checklist. api_key=[redacted]", eventTime: AT, sourceModifiedAt: AT });
  assert.doesNotMatch(JSON.stringify(f.prompts), /sk-crystal|alpha\.md|beta\.md|source-123456789abc/u);
  assert.deepEqual(f.rows("SELECT corpus,source_path,doc_hash,chunk_pos,chunk_len,quote_sha256,cited FROM memory_crystal_members ORDER BY ordinal"), [
    { corpus: "memory", source_path: sourcePath, doc_hash: alpha.hash, chunk_pos: 7, chunk_len: raw.length, quote_sha256: hash(raw), cited: 1 },
    { corpus: "memory", source_path: "qmd://memory/beta.md", doc_hash: beta.hash, chunk_pos: 0, chunk_len: beta.text.length, quote_sha256: hash(beta.text), cited: 1 },
    { corpus: "memory", source_path: "qmd://memory/gamma.md", doc_hash: gamma.hash, chunk_pos: 0, chunk_len: gamma.text.length, quote_sha256: hash(gamma.text), cited: 0 },
  ]);
  const [before] = f.rows("SELECT id,tier,input_digest,revision,verified_ms,stale_after_ms FROM memory_crystals");
  assert.match(String(before?.input_digest), /^[a-f0-9]{64}$/u);
  assert.notEqual(before?.input_digest, hash([alpha, beta, gamma].map(m => `${m.hash}:${m.seq}`).sort().join("\n")),
    "the digest covers quote fingerprints and corpus membership, not document IDs");
  assert.equal(before?.tier, "stm");
  assert.equal(before?.revision, 1);
  assert.equal(before?.stale_after_ms, START + 20_160 * MINUTE);
  assert.deepEqual(f.rows("SELECT version FROM memory_schema WHERE component='memory_crystals'"), [{ version: 1 }]);

  f.advance();
  f.load([{ id: "release-after-recluster", members: [gamma, alpha, beta] }], false, "run-2");
  assert.equal((await f.run(options)).skippedUnchanged, 1);
  assert.equal(f.prompts.length, 2);
  assert.deepEqual(f.rows("SELECT id,tier,input_digest,revision,verified_ms,stale_after_ms FROM memory_crystals"), [
    { ...before, verified_ms: f.time() },
  ], "re-verification leaves the zero-hit STM decay clock alone");
});

test("audience filtering crosses pages without hiding a private tail or poisoning the authorized cluster", async t => {
  const f = fixture(t);
  const tail = cluster("private-tail");
  tail.members[2] = member("dm", { text: "DM_TAIL_SENTINEL", sourcePaths: ["qmd://sessions/direct/dm.md"] });
  tail.members.push(member("tail-c"), member("tail-d"));
  const alias = cluster("mixed-alias");
  alias.members[0] = member("alias", { text: "DM_ALIAS_SENTINEL", sourcePaths: ["memory/alias.md", "sessions/direct/alias.md"] });
  const shared = cluster("shared");
  shared.members[1] = member("policy", { eventTimeSource: "qmd://knowledge/policy.md", sourcePaths: ["knowledge/policy.md"] });
  f.load([tail, alias, shared]);
  // A mixed-alias member is ineligible, but a private member does not disqualify unrelated public evidence.
  const result = await f.run({ maxMembersPerCluster: 2, readPageSize: 2 });
  assert.equal(result.skippedAudience, 1);
  assert.equal(result.created, 2);
  assert.ok(f.events.includes("fetch:private-tail:4:2"), "the rejected member does not change the next offset");
  assert.equal(f.prompts.length, 2);
  assert.equal(f.prompts[1]?.members.length, 2);
  assert.doesNotMatch(JSON.stringify(f.prompts), /DM_.*_SENTINEL/u);
  assert.deepEqual(f.rows("SELECT cluster_id,audience_key,corpora_json FROM memory_crystals ORDER BY cluster_id"), [
    { cluster_id: "private-tail", audience_key: "workspace", corpora_json: '["memory"]' },
    { cluster_id: "shared", audience_key: "workspace", corpora_json: '["knowledge","memory"]' },
  ]);
});

test("a changed durable summary keeps the crystal identity and records only newly cited evidence as core", async t => {
  const f = fixture(t);
  const previous = cluster("release");
  f.load([previous]);
  assert.equal((await f.run()).created, 1);
  const [original] = f.rows("SELECT id,created_ms,revision FROM memory_crystals");
  assert.equal(f.rows("SELECT id FROM core_memories").length, 0);

  const newEvidence = member("release-canary", { text: "Canary is mandatory. token=sk-canary-secret" });
  f.load([{ id: "new-analysis-cluster-id", members: [...previous.members.slice(0, 2), newEvidence] }], false, "run-2");
  f.setResponse(() => synthesis(["m1", "m2", "m3", "m99"], "Release after both the smoke test and canary pass."));
  f.advance();
  const result = await f.run();
  assert.equal(result.created, 0);
  assert.equal(result.revised, 1);
  assert.deepEqual(f.rows("SELECT id,created_ms,revision,cluster_id FROM memory_crystals"), [
    { id: original?.id, created_ms: START, revision: 2, cluster_id: "new-analysis-cluster-id" },
  ]);
  assert.deepEqual(f.rows("SELECT source_kind,target_id,corpus,source_path,doc_hash,quote_excerpt,created_ms FROM core_memories"), [
    { source_kind: "crystal_revision", target_id: original?.id, corpus: "memory", source_path: "qmd://memory/release-canary.md",
      doc_hash: newEvidence.hash, quote_excerpt: "Canary is mandatory. token=[redacted]", created_ms: f.time() },
  ]);
  assert.ok(!f.rows("SELECT doc_hash FROM memory_crystal_members").some(row => row.doc_hash === previous.members[2]?.hash));
});

test("one citation in a twelve-member window preserves identity across appends, evidence changes, and recipe upgrades", async t => {
  const f = fixture(t);
  const members = Array.from({ length: 12 }, (_, index) => member(`daily-${index}`, {
    text: `Smoke test receipt from rollout ${index}`,
  }));
  f.load([{ id: "first", members }]);
  f.setResponse(() => synthesis(["m1"]));
  assert.equal((await f.run()).created, 1);
  const [original] = f.rows("SELECT id,input_digest,stale_after_ms FROM memory_crystals");
  assert.deepEqual(f.rows("SELECT COUNT(*) AS n, SUM(cited) AS citations FROM memory_crystal_members"), [{ n: 12, citations: 1 }]);

  const appended = members.map(item => ({ ...item, hash: hash(`header\n${item.text}\nappended notes`),
    seq: 1, chunkPos: 7, chunkLen: item.text.length }));
  f.load([{ id: "appended", members: appended }], false, "run-2");
  f.advance();
  assert.equal((await f.run()).skippedUnchanged, 1);
  assert.equal(f.prompts.length, 1, "doc hashes, sequence and offsets do not change quote identity");

  const cited = member("gate", { text: "The API canary must be green." });
  const uncited = member("context", { text: "The release team coordinates with support." });
  f.load([{ id: "reclustered", members: [...appended.slice(0, 10), cited, uncited] }], false, "run-3");
  f.setResponse(() => synthesis(["m1", "m11"], "Canary approval is mandatory.", "Rollout approval"));
  f.advance();
  const revised = await f.run();
  assert.equal(revised.created, 0, "ten shared quotes match even though the original synthesis cited only one");
  assert.equal(revised.revised, 1);
  const [updated] = f.rows("SELECT id,input_digest,stale_after_ms FROM memory_crystals");
  assert.equal(updated?.id, original?.id);
  assert.notEqual(updated?.input_digest, original?.input_digest);
  assert.ok(Number(updated?.stale_after_ms) > Number(original?.stale_after_ms));
  assert.deepEqual(f.rows("SELECT source_path FROM core_memories"), [{ source_path: "qmd://memory/gate.md" }]);

  f.db.exec("UPDATE memory_crystals SET recipe_hash='outdated'");
  f.setResponse(() => synthesis(["m11"], "Canary approval is mandatory before rollout.", "Rollout approval"));
  f.advance();
  const upgraded = await f.run();
  assert.equal(upgraded.created, 0);
  assert.equal(upgraded.revised, 1);
  const [after] = f.rows("SELECT id,input_digest,recipe_hash,stale_after_ms FROM memory_crystals");
  assert.equal(after?.id, original?.id);
  assert.equal(after?.input_digest, updated?.input_digest);
  assert.notEqual(after?.recipe_hash, "outdated");
  assert.equal(after?.stale_after_ms, updated?.stale_after_ms, "recipe-only changes do not renew zero-hit STM");
  assert.equal(f.rows("SELECT id FROM core_memories").length, 1);
});

test("each committed revision is visible in the same pass and lexical overlap converts create into update", async t => {
  const f = fixture(t);
  f.load([cluster("policy"), cluster("rollout"), cluster("regional")]);
  f.setResponse(prompt => {
    const theme = prompt.members[0]?.text;
    if (theme?.includes("policy")) return synthesis(["m1"], "Catalog shipments require warehouse approval.", "Warehouse release approval");
    if (theme?.includes("rollout")) return synthesis(["m1"], "Catalog shipments require warehouse approval and signed manifest.",
      "Warehouse release approval");
    return { action: "update", targetCrystalId: prompt.existingCrystals[0]?.id, citedHandles: ["m1"],
      title: "Warehouse release approval", summary: "Catalog shipments require warehouse approval and a signed regional manifest." };
  });
  const pass = await f.run();
  assert.equal(pass.created, 1);
  assert.equal(pass.revised, 2);
  assert.deepEqual(f.prompts[0]?.existingCrystals, []);
  const [first] = f.prompts[1]!.existingCrystals;
  const [second] = f.prompts[2]!.existingCrystals;
  assert.equal(first?.id, second?.id);
  assert.match(second?.summary ?? "", /signed manifest/);
  assert.deepEqual(f.rows("SELECT id,revision,cluster_id FROM memory_crystals"), [{ id: first?.id, revision: 3, cluster_id: "regional" }]);
});

test("existing-crystal context is bounded by relevance and never admits a restricted update target", async t => {
  const f = fixture(t);
  const seed = (id: string, title: string, audienceKey = "workspace", corpus = "memory") => upsertCrystal(f.db, {
    id, agentId: "main", audienceKey, title, summary: title, inputDigest: id, corpora: [corpus],
    members: [{ corpus, sourcePath: "qmd://memory/old.md", docHash: hash(id), chunkPos: 0, chunkLen: 1, quoteSha256: hash(id) }],
  });
  for (let index = 0; index < 51; index++) seed(`unrelated-${index}`, `Weather station ${index}`);
  seed("zz-hidden", "Lunar eclipse telescope tripod");
  seed("z-relevant", "Warehouse catalog shipments");
  seed("private-id", "PRIVATE_CRYSTAL Warehouse catalog shipments", "direct:private");
  seed("session-id", "PRIVATE_SESSION Warehouse catalog shipments", "workspace", "sessions");
  seed("retired-id", "RETIRED Warehouse catalog shipments");
  f.db.exec("UPDATE memory_crystals SET status='retired' WHERE id='retired-id'");
  f.load(["private-id", "session-id", "retired-id"].map(id => ({ id, members: [
    member(`${id}-a`, { text: `Warehouse catalog shipments use ${id} controls` }),
    member(`${id}-b`, { text: "An approver verifies packaging." }),
    member(`${id}-c`, { text: "Shipping teams retain the manifest." }),
  ] })));
  f.setResponse(prompt => ({ ...synthesis(["m1"], "An unrelated revision."), action: "update",
    targetCrystalId: prompt.members[0]?.text.split(" ").at(-2) }));
  const result = await f.run();
  assert.deepEqual(result.errors, ["private-id:invalid_update_target", "session-id:invalid_update_target", "retired-id:invalid_update_target"]);
  assert.equal(result.created + result.revised, 0);
  for (const prompt of f.prompts) {
    assert.equal(prompt.existingCrystals.length, 20);
    assert.equal(prompt.existingCrystals[0]?.id, "z-relevant");
    assert.doesNotMatch(JSON.stringify(prompt.existingCrystals), /PRIVATE_|RETIRED/);
  }
  f.advance();
  f.load([cluster("new")]);
  f.setResponse(() => synthesis(["m1"], "Lunar eclipse telescope tripod", "Lunar eclipse telescope tripod"));
  assert.partialDeepStrictEqual(await f.run(), { created: 1, revised: 0 });
  assert.ok(!f.prompts.at(-1)!.existingCrystals.some(item => item.id === "zz-hidden"));
  assert.deepEqual(f.rows("SELECT revision FROM memory_crystals WHERE id='zz-hidden'"), [{ revision: 1 }]);
  f.advance();
  assert.equal((await f.run()).synthesized, 0);
});

test("synthetic inputs and repeated recaps cost zero calls; distinct substantive support must survive filtering", async t => {
  const f = fixture(t);
  const alerts = Array.from({ length: 15 }, (_, index) => {
    const text = index % 2 ? "OpenAI Status reports elevated latency for API completions across customer accounts today"
      : "OpenAI Status reports elevated latency for API completions across customer accounts";
    const header = `Daily note ${index}\n`;
    return member(`alert-${index}`, { text, hash: hash(header + text), chunkPos: header.length, chunkLen: text.length,
      eventTime: new Date(START + index * MINUTE).toISOString() });
  });
  const synthetic = [
    member("heartbeat", { text: "HEARTBEAT_OK" }),
    member("cron", { text: "[cron:ship ship]\nRun the overnight job." }),
    member("wake", { text: "Continue the OpenClaw runtime event." }),
  ];
  const oneFile = cluster("one-file");
  oneFile.members = oneFile.members.map(item => ({ ...item, eventTimeSource: "memory/single.md", sourcePaths: ["memory/single.md"] }));
  f.load([{ id: "alerts", members: [...alerts, ...synthetic] }, oneFile]);
  let gateCalls = 0;
  const clusterGate = async () => { gateCalls++; return 0.9; };
  assert.equal((await f.run({ clusterGate })).synthesized, 0);
  assert.equal(gateCalls, 0);

  f.advance();
  f.load([{ id: "eligible", members: [...alerts, ...synthetic, member("local-a", { text: "The API throttling limit is 300 RPM." }),
    member("local-b", { text: "Escalate queue saturation to the on-call." })] }, oneFile]);
  assert.equal((await f.run({ clusterGate, minDistinctSources: 0 })).created, 2);
  const retained = f.prompts[0]!.members.map(item => item.text);
  assert.equal(retained.length, 3);
  assert.equal(retained.at(-1), alerts.at(-1)?.text, "only the newest recap is retained");
  assert.equal(gateCalls, 2);
});

test("Crystals confirms the sorted model-scoped signature on the second trip and keeps ok status", async t => {
  const f = fixture(t);
  f.load([cluster("alpha"), cluster("beta")]);
  let calls = 0;
  const runner: CrystalsPassOptions["runner"] = { async complete() {
    calls++;
    return { ok: false, code: "invalid_output", error: "bad", retryable: false, usage: { requests: 1 } };
  } };
  const run = () => f.run({ runner, modelId: "broken", maxConsecutiveFailures: 2, ignoreDueAt: true });
  assert.equal((await run()).status, "ok");
  const signature = JSON.parse(f.item()!.artifactJson!).systemicInvalidSignature;
  assert.equal(f.rows("SELECT * FROM memory_crystal_skips").length, 0);
  assert.equal((await run()).status, "ok");
  const skips = f.rows("SELECT input_digest, recipe_hash FROM memory_crystal_skips");
  assert.equal(skips.length, 2);
  assert.equal(signature, skips.map(row => `${row.input_digest}:${row.recipe_hash}`).sort().join("|"));
  assert.match(signature, /:broken\|.*:broken$/u);
  assert.equal(f.item()?.strikes, 0);
  assert.equal(f.item()?.artifactJson, null);
  assert.equal((await run()).synthesized, 0);
  assert.equal(calls, 4);
});

test("cluster gate previews keep 320 BMP units and never split an emoji", async t => {
  const f = fixture(t);
  const prefix = "a".repeat(319);
  f.load([{ id: "clip", members: [member("a", { text: prefix + "😀 tail" }), member("b", { text: prefix + "bc" }), member("c")] }]);
  const texts: string[] = [];
  const clusterGate: CrystalsPassOptions["clusterGate"] = async previews => {
    texts.push(...previews.map(p => p.text));
    return 0;
  };
  assert.equal((await f.run({ clusterGate })).synthesized, 0);
  assert.ok(texts.includes(prefix));
  assert.ok(texts.includes(prefix + "b"));
  f.advance();
  assert.equal((await f.run({ clusterGate })).skippedUnchanged, 1);
  assert.equal(texts.length, 3);
});

test("skip cache saves both calls across passes and invalidates on changed evidence or recipe", async t => {
  const f = fixture(t);
  const weak = cluster("weak"), noRule = cluster("no-rule");
  f.load([weak, noRule]);
  let gateCalls = 0;
  const clusterGate: NonNullable<CrystalsPassOptions["clusterGate"]> = async previews => {
    gateCalls++;
    return previews[0]?.text.includes("weak") ? 0.1 : 0.65;
  };
  f.setResponse(() => ({ action: "skip", skipReason: "status chatter" }));
  assert.equal((await f.run({ clusterGate })).synthesized, 1);
  assert.equal(gateCalls, 2);
  assert.deepEqual(f.rows("SELECT agent_id,audience_key,skip_reason FROM memory_crystal_skips ORDER BY skip_reason"), [
    { agent_id: "main", audience_key: "workspace", skip_reason: "below_cluster_worthiness" },
    { agent_id: "main", audience_key: "workspace", skip_reason: "status chatter" },
  ]);
  f.advance();
  assert.equal((await f.run({ clusterGate })).skippedUnchanged, 2);
  assert.equal(gateCalls, 2);
  assert.equal(f.prompts.length, 1);

  f.advance();
  weak.members[2] = member("weak-fresh");
  f.db.exec("UPDATE memory_crystal_skips SET recipe_hash='old' WHERE skip_reason='status chatter'");
  assert.equal((await f.run({ clusterGate })).synthesized, 1);
  assert.equal(gateCalls, 4);
  assert.equal(f.prompts.length, 2);

  f.advance();
  f.load([cluster("offline")]);
  f.setResponse(f.scopedSynthesis);
  assert.equal((await f.run({ clusterGate: async () => { throw new Error("offline"); } })).created, 1, "fail open");
  f.advance();
  f.load([cluster("disabled")]);
  assert.equal((await f.run({ clusterGate, minClusterWorthiness: 0 })).created, 1);
  assert.equal(gateCalls, 4, "0 disables the gate");
});

test("disjoint chunks of the same documents produce distinct crystals", async t => {
  const f = fixture(t);
  const indexed = ["a", "b", "c"].map(name => {
    const smoke = `Smoke test for ${name}.`;
    const backup = `Backup restore for ${name}.`;
    const docHash = hash(`${smoke}\n${backup}`);
    return [member(name, { text: smoke, hash: docHash, chunkPos: 0, chunkLen: smoke.length }),
      member(name, { text: backup, hash: docHash, seq: 1, chunkPos: smoke.length + 1, chunkLen: backup.length })] as const;
  });
  f.load([{ id: "smoke", members: indexed.map(pair => pair[0]) }]);
  assert.equal((await f.run()).created, 1);
  f.advance();
  f.load([{ id: "backup", members: indexed.map(pair => pair[1]) }], false, "run-2");
  f.setResponse(() => synthesis(["m1", "m2", "m3"], "Verify restore from backup before the migration."));
  assert.equal((await f.run()).created, 1);
  assert.deepEqual(f.rows("SELECT cluster_id,revision FROM memory_crystals ORDER BY cluster_id"), [
    { cluster_id: "backup", revision: 1 }, { cluster_id: "smoke", revision: 1 },
  ]);
  assert.equal(f.rows("SELECT id FROM core_memories").length, 0);
});

test("only opt-in, positive Crystal hit thresholds promote; file outcomes never promote", async t => {
  const f = fixture(t);
  f.load([cluster("helped"), cluster("hits"), cluster("stale"), cluster("no-expiry")]);
  assert.equal((await f.run({ stmStaleAfterMinutes: 1 })).created, 4);
  f.db.exec(`UPDATE memory_crystals SET hit_count=5 WHERE cluster_id='hits';
    UPDATE memory_crystals SET hit_count=3 WHERE cluster_id='stale';
    UPDATE memory_crystals SET stale_after_ms=NULL WHERE cluster_id IN ('no-expiry','helped','hits');`);
  new OutcomeLedgerStore(f.db);
  const outcome = f.db.prepare(`INSERT INTO memory_outcomes
    (id,agent_id,subject_kind,subject_id,verdict,confidence,evidence_turn_id,signals_json,measured_at)
    VALUES (?,?,?,?,?,0.9,?,'{}',?)`);
  for (const [id, agent, kind, path, verdict] of [
    ["h1", "main", "memory_hit", "qmd://memory/helped-a.md", "helped"],
    ["h2", "main", "memory_hit", "qmd://memory/helped-b.md", "helped"],
    ["h3", "main", "memory_hit", "qmd://memory/helped-b.md", "helped"],
    ["x1", "other-agent", "memory_hit", "qmd://memory/stale-a.md", "helped"],
    ["x2", "main", "skill", "qmd://memory/stale-a.md", "helped"],
    ["x3", "main", "memory_hit", "qmd://memory/stale-a.md", "ignored"],
  ] as const) outcome.run(id, agent, kind, path, verdict, id, START);
  f.advance();
  f.clearAnalysis();
  const defaults = await f.run({ runner: undefined });
  assert.equal(defaults.promoted, 0, "promotion defaults off");
  assert.equal(defaults.retired, 1, "decay works without a runner");
  f.advance();
  const disabled = await f.run({ runner: undefined, autoPromoteLtm: true, ltmPromoteMinHits: 0 });
  assert.equal(disabled.promoted, 0);
  f.advance();
  const pass = await f.run({ runner: undefined, autoPromoteLtm: true });
  assert.equal(pass.status, "ok");
  assert.equal(pass.promoted, 1);
  assert.equal(f.prompts.length, 4);
  assert.deepEqual(f.rows("SELECT cluster_id,tier,status,stale_after_ms FROM memory_crystals ORDER BY cluster_id"), [
    { cluster_id: "helped", tier: "stm", status: "active", stale_after_ms: null },
    { cluster_id: "hits", tier: "ltm", status: "active", stale_after_ms: null },
    { cluster_id: "no-expiry", tier: "stm", status: "active", stale_after_ms: null },
    { cluster_id: "stale", tier: "stm", status: "retired", stale_after_ms: START + MINUTE },
  ]);
  f.advance();
  f.load([cluster("stale")]);
  assert.equal((await f.run()).created, 0, "unchanged retired evidence cannot immediately start a new STM");
  assert.equal(f.prompts.length, 4);
});

test("a superseded lease publishes neither late synthesis nor scheduled decay", async t => {
  const f = fixture(t);
  f.load([cluster("stale")]);
  assert.equal((await f.run({ stmStaleAfterMinutes: 1 })).created, 1);
  f.advance();
  f.load([cluster("late")]);
  f.setResponse(() => {
    assert.equal(f.workStore.interruptOwner("crystallizer-test", f.time()), 1);
    return synthesis(["m1"], "A superseded worker must not publish this.");
  });
  const result = await f.run();
  assert.equal(result.status, "failed");
  if (result.status === "failed") assert.equal(result.reason, "fence_lost");
  assert.equal(result.created, 0);
  assert.equal(result.retired, 0);
  assert.deepEqual(f.rows("SELECT cluster_id,status FROM memory_crystals"), [{ cluster_id: "stale", status: "active" }]);
  assert.equal(f.rows("SELECT crystal_id FROM memory_crystal_members").length, 3);
  assert.equal(f.rows("SELECT id FROM core_memories").length, 0);
  assert.equal(f.item()?.status, "pending");
  assert.equal(f.item()?.artifactJson, null);
  assert.equal(f.item()?.strikes, 0);
});

test("an interrupted unlimited pass keeps both completed synthesis and re-verification", async t => {
  const f = fixture(t);
  f.load([cluster("known")]);
  assert.equal((await f.run()).created, 1);
  f.advance();
  f.load([cluster("known"), cluster("finished"), cluster("interrupted")]);
  const controller = new AbortController();
  f.setResponse(prompt => {
    if (prompt.members[0]!.text.includes("interrupted")) controller.abort();
    return synthesis(["m1"]);
  });
  const result = await f.run({ signal: controller.signal, maxClustersPerRun: 0 });
  assert.equal(result.status, "aborted");
  assert.deepEqual(f.rows("SELECT cluster_id, verified_ms FROM memory_crystals ORDER BY cluster_id"), [
    { cluster_id: "finished", verified_ms: f.time() }, { cluster_id: "known", verified_ms: f.time() },
  ]);
});

test("a pre-wave retired digest prevents resurrection even when stored citations are only a subset", async t => {
  const f = fixture(t);
  const evidence = cluster("legacy");
  f.load([evidence]);
  f.setResponse(() => synthesis(["m1"]));
  assert.equal((await f.run()).created, 1);
  const legacyDigest = hash(evidence.members.map(item => `${item.hash}:${item.seq}`).sort().join("\n"));
  f.db.prepare("UPDATE memory_crystals SET status='retired', input_digest=?").run(legacyDigest);
  f.advance();
  const result = await f.run();
  assert.equal(result.status, "ok");
  assert.equal(result.synthesized, 0);
  assert.deepEqual(f.rows("SELECT status, input_digest FROM memory_crystals"), [{ status: "retired", input_digest: legacyDigest }]);
});

test("only synthesis candidates are rehydrated and rechecked before their excerpts reach the prompt", async t => {
  const f = fixture(t);
  f.load([cluster("now-private"), cluster("first"), cluster("beyond-budget")]);
  const reads = new Map<string, number>();
  const fetchCluster: CrystalsAnalysis["fetchCluster"] = async request => {
    const count = (reads.get(request.clusterId) ?? 0) + 1;
    reads.set(request.clusterId, count);
    const detail = await f.analysis.fetchCluster(request);
    return { ...detail, members: detail.members?.map(item => ({ ...item, chunkPos: 0, chunkLen: item.text.length,
      text: count === 1 ? item.text.replace("Release", "Preview") : item.text,
      ...(count === 2 && request.clusterId === "now-private" ? { sourcePaths: ["sessions/private.md"] } : {}),
    })) };
  };
  const result = await f.run({ analysis: { ...f.analysis, fetchCluster }, maxClustersPerRun: 1 });
  assert.equal(result.created, 1);
  assert.equal(result.skippedAudience, 1);
  assert.deepEqual([...reads], [["now-private", 2], ["first", 2], ["beyond-budget", 1]]);
  assert.equal(f.prompts.length, 1);
  assert.match(f.prompts[0]!.members[0]!.text, /^Release evidence from first-/u);
});

test("pages past the first 50 clusters and 0 members per cluster means every member", async t => {
  const f = fixture(t);
  const big = { id: "big", members: Array.from({ length: 60 }, (_, index) => member(`big-${index}`)) };
  f.load([big, ...Array.from({ length: 52 }, (_, index) => cluster(`c${String(index).padStart(2, "0")}`))]);
  const result = await f.run({ maxClustersPerRun: 0, maxMembersPerCluster: 0 });
  assert.equal(result.status, "ok");
  assert.equal(result.created, 53, "clusters 51+ are reached");
  assert.ok(f.events.includes("list:50@50"));
  assert.ok(f.events.includes("fetch:big:50:50"), "members page at the native page size");
  assert.equal(f.prompts.find(prompt => prompt.members.length > 3)?.members.length, 60, "0 = unlimited, not 50");
});

test("readWorkspaceEvidence advances past pages where session policy drops members", async t => {
  const f = fixture(t);
  const mixed = { id: "mixed", members: Array.from({ length: 6 }, (_, index) => member(`m-${index}`)) };
  const blockedHashes = new Set([mixed.members[0]!.hash, mixed.members[1]!.hash]);
  f.load([mixed]);
  let dropped = 0;
  const fetchCluster: CrystalsAnalysis["fetchCluster"] = async request => {
    const detail = await f.analysis.fetchCluster(request);
    if (!detail.members || !detail.page) return detail;
    const kept = detail.members.filter(item => !blockedHashes.has(item.hash));
    dropped += detail.members.length - kept.length;
    return { ...detail, members: kept, page: { ...detail.page, returned: kept.length } };
  };
  const result = await f.run({ analysis: { ...f.analysis, fetchCluster }, readPageSize: 2, minClusterSize: 3 });
  assert.equal(result.status, "ok");
  assert.ok(dropped >= 2, "positive control: the first full page was genuinely policy-filtered out");
  assert.equal(result.created, 1, "policy-filtered empty pages must not abort pagination");
  const blockedTexts = new Set([mixed.members[0]!.text, mixed.members[1]!.text]);
  assert.ok(f.prompts[0]?.members.every(m => !blockedTexts.has(m.text)), "blocked members never reach synthesis");
});

test("a finite member cap above one 50-row page gathers its representative sample across pages", async t => {
  const f = fixture(t);
  const big = { id: "big", members: Array.from({ length: 80 }, (_, index) => member(`big-${String(index).padStart(2, "0")}`)) };
  f.load([big]);
  const result = await f.run({ maxMembersPerCluster: 70 });
  assert.equal(result.status, "ok");
  assert.ok(f.events.includes("fetch:big:50:50"), "the second page is read");
  const sent = f.prompts[0]?.members ?? [];
  assert.equal(sent.length, 70, "70 representatives, not the first page's 50");
  assert.deepEqual(sent.map(m => m.text), big.members.slice(0, 70).map(m => m.text), "in native representative order");
});

test("cluster reads page by readPageSize, not maxMembersPerCluster, while ranking still caps evidence", async t => {
  const f = fixture(t);
  const big = { id: "big", members: Array.from({ length: 30 }, (_, index) => member(`big-${String(index).padStart(2, "0")}`)) };
  f.load([big]);
  const result = await f.run();
  assert.equal(result.created, 1);
  // Discovery plus the pre-synthesis recheck: one 50-row read each, not ceil(30 / 12) = 3 reads each.
  assert.deepEqual(f.events.filter(event => event.startsWith("fetch:")), ["fetch:big:0:50", "fetch:big:0:50"]);
  assert.deepEqual(f.prompts[0]?.members.map(m => m.text), big.members.slice(0, 12).map(m => m.text),
    "maxMembersPerCluster = 12 still caps the ranked evidence");

  const whole = fixture(t);
  whole.load([big]);
  assert.equal((await whole.run({ readPageSize: 0 })).created, 1);
  assert.deepEqual(whole.events.filter(event => event.startsWith("fetch:")), ["fetch:big:0:0", "fetch:big:0:0"], "0 = one whole-cluster read");
  assert.equal(whole.prompts[0]?.members.length, 12);
  await assert.rejects(whole.run({ readPageSize: -1 }), /readPageSize must be an integer >= 0/u);
});

test("a corpus-membership change is not a free re-verification", async t => {
  const f = fixture(t);
  const members = [member("alpha"), member("beta"), member("gamma")];
  f.load([{ id: "release", members }]);
  assert.equal((await f.run()).created, 1);
  f.advance();
  // Same chunks (hash:seq), now served only from the knowledge corpus.
  f.load([{ id: "release", members: members.map(item => ({ ...item, sourcePaths: [item.sourcePaths[0]!.replace("memory/", "knowledge/")],
    eventTimeSource: item.eventTimeSource!.replace("memory/", "knowledge/") })) }]);
  const second = await f.run();
  assert.equal(second.skippedUnchanged, 0);
  assert.equal(f.prompts.length, 2, "re-synthesized under the new audience");
  assert.deepEqual(f.rows("SELECT corpora_json FROM memory_crystals"), [{ corpora_json: JSON.stringify(["knowledge"]) }]);
});

/* ───────────── v0.21.0 regressions ───────────── */

type QmdDb = QMDStore["internal"]["db"];

/** A real QMD index with a real analysis run, read back through the native `readClusters` / `readCluster` seam. */
async function realAnalysis(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "crystals-real-analysis-"));
  const store = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  t.after(async () => { await store.close(); rmSync(root, { recursive: true, force: true }); });
  const db: QmdDb = store.internal.db;
  ensureMemoryAnalysisSchema(db);
  db.prepare(`INSERT INTO memory_analysis_runs (id,created_at,completed_at,input_digest,model,embedding_fingerprint,dimensions,params_json,stale_at)
    VALUES ('run-real','2026-11-27T18:00:00Z','2026-11-27T18:00:00Z','digest','model','fingerprint',768,'{}',NULL)`).run();
  let clusterId = 0;
  /** Each document has TWO indexed chunks; only the second (pos > 0) joins the cluster. */
  const addCluster = (names: readonly string[], aliases: (name: string) => Array<{ collection: string; path: string; modifiedAt: string }>) => {
    clusterId += 1;
    db.prepare("INSERT INTO memory_analysis_clusters (run_id,cluster_id,size,mean_probability) VALUES ('run-real',?,?,0.9)").run(clusterId, names.length);
    return names.map((name, index) => {
      const header = `# ${name}\nUnrelated preamble for ${name}.\n`;
      const chunk = [
        `Deploys for ${name} require the green smoke test before release.`,
        `The ${name} smoke-test report goes in the launch ledger.`,
        `The on-call signs the readiness checklist after validating ${name}.`,
      ][index % 3]!;
      const doc = `${header}${chunk}`;
      const docHash = hash(doc);
      db.prepare("INSERT INTO content(hash,doc,created_at) VALUES (?,?,?)").run(docHash, doc, AT);
      for (const alias of aliases(name)) {
        db.prepare(`INSERT INTO documents(collection,path,title,hash,created_at,modified_at,active) VALUES (?,?,?,?,?,?,1)`)
          .run(alias.collection, alias.path, name, docHash, AT, alias.modifiedAt);
      }
      const vector = db.prepare(`INSERT INTO content_vectors(hash,seq,pos,chunk_len,model,embed_fingerprint,total_chunks,embedded_at)
        VALUES (?,?,?,?,'model','fingerprint',2,?)`);
      vector.run(docHash, 0, 0, header.length, AT);
      vector.run(docHash, 1, header.length, chunk.length, AT);
      db.prepare(`INSERT INTO memory_analysis_memberships (run_id,hash,seq,cluster_id,probability,outlier_score,x,y,representative_rank)
        VALUES ('run-real',?,1,?,0.9,0.1,0,0,?)`).run(docHash, clusterId, index + 1);
      return { docHash, chunk, pos: header.length };
    });
  };
  const analysis: CrystalsAnalysis = {
    async listClusters(limit) { return readClusters(db, limit); },
    async fetchCluster({ clusterId: id, memberLimit, sort, offset }) { return readCluster(db, id, memberLimit, offset, sort); },
  };
  return { db, analysis, addCluster };
}

test("real readCluster output (multi-chunk documents) crystallizes into a cited STM crystal at the indexed span", async t => {
  const f = fixture(t);
  const real = await realAnalysis(t);
  const members = real.addCluster(["alpha", "beta", "gamma"], name => [{ collection: "memory", path: `notes/${name}.md`, modifiedAt: AT }]);
  const fetched = await real.analysis.fetchCluster({ clusterId: (await real.analysis.listClusters(50)).clusters[0]!.clusterId });
  assert.deepEqual(fetched.members?.map(member => [member.chunkPos, member.chunkLen, member.sourceCollections]),
    members.map(member => [member.pos, member.chunk.length, ["memory"]]), "the native seam returns locators and exhaustive collections");
  const result = await f.run({ analysis: real.analysis, corpusForCollection: id => id === "memory" ? "memory" : undefined });
  assert.equal(result.status, "ok", JSON.stringify(result));
  assert.equal(result.created, 1);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(f.prompts[0]?.members.map(member => member.text), members.map(member => member.chunk));
  assert.deepEqual(f.rows("SELECT tier,status,audience_key,corpora_json FROM memory_crystals"),
    [{ tier: "stm", status: "active", audience_key: "workspace", corpora_json: '["memory"]' }]);
  assert.deepEqual(f.rows("SELECT corpus,source_path,doc_hash,chunk_pos,chunk_len,quote_sha256 FROM memory_crystal_members ORDER BY ordinal"),
    ["alpha", "beta", "gamma"].map((name, index) => ({ corpus: "memory", source_path: `qmd://memory/notes/${name}.md`,
      doc_hash: members[index]!.docHash, chunk_pos: members[index]!.pos, chunk_len: members[index]!.chunk.length,
      quote_sha256: hash(members[index]!.chunk) })));
});

test("a restricted 6th alias hidden behind five display-capped memory aliases is still caught by sourceCollections", async t => {
  const f = fixture(t);
  const real = await realAnalysis(t);
  real.addCluster(["leaky", "plain-b", "plain-c"], name => name !== "leaky"
    ? [{ collection: "memory", path: `notes/${name}.md`, modifiedAt: AT }]
    : [...["a", "b", "c", "d", "e"].map(letter => ({ collection: "memory", path: `copies/${letter}.md`, modifiedAt: AT })),
      { collection: "vault", path: "board/secret.md", modifiedAt: "2020-01-01T00:00:00.000Z" }]);
  const detail = await real.analysis.fetchCluster({ clusterId: (await real.analysis.listClusters(50)).clusters[0]!.clusterId });
  const leaky = detail.members!.find(member => member.sourceCollections?.includes("vault"))!;
  assert.equal(leaky.sourcePaths.length, 5, "the display list is capped");
  assert.ok(leaky.sourcePaths.every(path => path.startsWith("qmd://memory/")), "the restricted alias is invisible in sourcePaths");
  const result = await f.run({ analysis: real.analysis,
    corpusForCollection: id => ({ memory: "memory", vault: "board-private" } as Record<string, string>)[id] });
  assert.equal(result.status, "ok");
  assert.ok(result.skippedAudience >= 1);
  assert.equal(result.created, 0);
  assert.equal(f.prompts.length, 0, "nothing from the cluster reached the model");
});

test("one cluster's model failure is isolated: other crystals commit and promotion/decay still run", async t => {
  const f = fixture(t);
  f.load([cluster("expiring")]);
  assert.equal((await f.run({ stmStaleAfterMinutes: 1 })).created, 1);
  f.advance();
  f.load([cluster("good"), cluster("bad"), cluster("also-good")]);
  f.setResponse(prompt => prompt.members[0]?.text.includes("bad-a")
    ? ({ action: "yes" } as unknown as CrystalSynthesis) : f.scopedSynthesis(prompt));
  const result = await f.run({ stmStaleAfterMinutes: 1 });
  assert.equal(result.status, "ok", JSON.stringify(result));
  assert.equal(result.created, 2);
  assert.equal(result.retired, 1, "decay still ran");
  assert.equal(result.synthesized, 3);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0]!, /^bad:(?:invalid_output|transient_provider)$/u, "the failing cluster is named with its code");
  assert.deepEqual(f.rows("SELECT cluster_id,status FROM memory_crystals ORDER BY cluster_id"), [
    { cluster_id: "also-good", status: "active" }, { cluster_id: "expiring", status: "retired" }, { cluster_id: "good", status: "active" },
  ]);
  assert.equal(f.item()?.status, "pending");
  assert.equal(f.item()?.strikes, 0);
});

test("missing credentials stop further model calls but still re-verify, promote and decay", async t => {
  const f = fixture(t);
  f.load([cluster("kept"), cluster("expiring")]);
  assert.equal((await f.run({ stmStaleAfterMinutes: 10 })).created, 2);
  f.db.exec("UPDATE memory_crystals SET stale_after_ms=0 WHERE cluster_id='expiring'; UPDATE memory_crystals SET hit_count=1 WHERE cluster_id='kept'");
  f.advance();
  let calls = 0;
  const runner: CrystalsPassOptions["runner"] = { async complete() {
    calls += 1;
    return { ok: false, code: "missing_credentials", error: "no key", retryable: false, usage: { requests: 0 } };
  } };
  f.load([cluster("kept"), cluster("new-a"), cluster("new-b")]);
  const result = await f.run({ runner, stmStaleAfterMinutes: 10 });
  assert.equal(result.status, "ok");
  assert.equal(calls, 1, "no further model calls after a credential fault");
  assert.deepEqual(result.errors, ["new-a:missing_credentials"]);
  assert.equal(result.skippedUnchanged, 1);
  assert.equal(result.retired, 1);
});

test("unchanged STM re-verification updates brightness and expires the unused Crystal but renews one with a hit", async t => {
  const f = fixture(t);
  f.load([cluster("unused"), cluster("healthy")]);
  assert.equal((await f.run({ stmStaleAfterMinutes: 10 })).created, 2);
  f.db.exec("UPDATE memory_crystals SET hit_count=1 WHERE cluster_id='healthy'; UPDATE memory_crystals SET brightness=0.1");
  f.advance(); // 6h later: far past the 10-minute STM window.
  const result = await f.run({ stmStaleAfterMinutes: 10 });
  assert.equal(result.skippedUnchanged, 2);
  assert.equal(result.retired, 1);
  assert.deepEqual(f.rows("SELECT status,brightness,verified_ms,stale_after_ms FROM memory_crystals ORDER BY cluster_id"),
    [{ status: "active", brightness: 0.9, verified_ms: f.time(), stale_after_ms: f.time() + 10 * MINUTE },
     { status: "retired", brightness: 0.9, verified_ms: f.time(), stale_after_ms: START + 10 * MINUTE }]);
  f.advance();
  assert.equal((await f.run({ stmStaleAfterMinutes: 0 })).skippedUnchanged, 1);
  assert.deepEqual(f.rows("SELECT stale_after_ms FROM memory_crystals WHERE cluster_id='healthy'"), [{ stale_after_ms: null }], "0 = never stale");
});

test("maxClustersPerRun counts synthesis attempts only, never unchanged or private clusters", async t => {
  const f = fixture(t);
  f.load([cluster("known")]);
  assert.equal((await f.run()).created, 1);
  f.advance();
  const restricted = cluster("restricted");
  restricted.members[0] = member("dm", { sourcePaths: ["qmd://sessions/direct/dm.md"] });
  f.load([cluster("known"), restricted, cluster("fresh-1"), cluster("fresh-2")]);
  const result = await f.run({ maxClustersPerRun: 1 });
  assert.equal(result.skippedUnchanged, 1);
  assert.equal(result.skippedAudience, 1);
  assert.equal(result.synthesized, 1);
  assert.equal(result.created, 1, "the budget reaches the first cluster that actually needs synthesis");
  assert.equal(f.prompts.length, 2);
  assert.deepEqual(f.rows("SELECT cluster_id FROM memory_crystals ORDER BY cluster_id"), [{ cluster_id: "fresh-1" }, { cluster_id: "known" }]);
});

test("Flashbulb evidence wins the synthesis budget and a representative slot only after cluster-wide ACL", async t => {
  const f = fixture(t);
  const mundane = cluster("mundane"), salient = cluster("salient"), privateTail = cluster("private-tail");
  const publicPath = "qmd://memory/2026-11-26.md";
  const privatePath = "qmd://sessions/direct/2026-11-26--private-session.md";
  salient.members[2] = member("release-failure", { sourcePaths: [publicPath], eventTimeSource: publicPath });
  privateTail.members[2] = member("private", { text: "PRIVATE_FLASHBULB", sourcePaths: [privatePath], eventTimeSource: privatePath });
  f.db.exec(`CREATE TABLE captains_log_entries (agent_id TEXT, day TEXT, salience_score REAL) STRICT;
    INSERT INTO captains_log_entries VALUES ('main', '2026-11-26', 0.8);
    CREATE TABLE inside_out (session_id TEXT, intensity REAL) STRICT;
    INSERT INTO inside_out VALUES ('private-session', 3);`);
  f.load([mundane, privateTail, salient]);

  const result = await f.run({ maxClustersPerRun: 1, maxMembersPerCluster: 2 });
  assert.equal(result.status, "ok");
  assert.equal(result.skippedAudience, 1);
  assert.equal(result.synthesized, 1);
  assert.equal(result.created, 1);
  assert.deepEqual(f.prompts.map(prompt => prompt.members.map(member => member.text)),
    [[salient.members[0]!.text, salient.members[2]!.text]]);
  assert.deepEqual(f.rows("SELECT cluster_id, tier, corpora_json FROM memory_crystals"),
    [{ cluster_id: "salient", tier: "stm", corpora_json: '["memory"]' }]);
  assert.deepEqual(f.rows("SELECT source_path FROM memory_crystal_members ORDER BY ordinal"),
    [{ source_path: "qmd://memory/salient-a.md" }, { source_path: publicPath }]);
  assert.deepEqual(f.rows("SELECT id FROM core_memories"), [], "high salience alone cannot create a core memory");
});

test("allowedCorpora is the source of truth: explicitly listing sessions opts session evidence in (unresolved source ids never)", async t => {
  const f = fixture(t);
  const personal = cluster("personal-ea");
  personal.members[0] = member("dm", { text: "Victoria prefers morning flights.", sourcePaths: ["qmd://sessions/direct/dm.md"],
    eventTimeSource: "qmd://sessions/direct/dm.md", eventTimeBasis: "session" });
  personal.members[1] = member("chat", { text: "Victoria books aisle seats.", sourcePaths: ["qmd://source-aaaaaaaaaaaa/chat.md"],
    eventTimeSource: "qmd://source-aaaaaaaaaaaa/chat.md", sourceCollections: ["source-aaaaaaaaaaaa"] });
  const opaque = cluster("opaque");
  opaque.members[0] = member("unresolved", { sourcePaths: ["qmd://source-bbbbbbbbbbbb/x.md"], eventTimeSource: "qmd://source-bbbbbbbbbbbb/x.md" });
  f.load([personal, opaque]);
  const resolve = (id: string) => id === "source-aaaaaaaaaaaa" ? "sessions" : undefined;

  const safe = await f.run({ corpusForCollection: resolve });
  assert.equal(safe.skippedAudience, 2, "the default allowedCorpora keeps sessions out");
  assert.equal(safe.created, 0);
  assert.equal(f.prompts.length, 0);

  f.advance();
  const optedIn = await f.run({ corpusForCollection: resolve, allowedCorpora: ["memory", "knowledge", "sessions"] });
  assert.equal(optedIn.created, 1, "an explicitly allowed sessions corpus is honored");
  assert.equal(optedIn.skippedAudience, 1, "an unresolved native source id is still never trusted");
  assert.match(JSON.stringify(f.prompts), /morning flights/u);
  assert.deepEqual(f.rows("SELECT cluster_id,corpora_json FROM memory_crystals"),
    [{ cluster_id: "personal-ea", corpora_json: '["memory","sessions"]' }]);
});

test("Flashbulb evidence takes at most a bounded, high-salience-only reserve; representatives keep the rest and the toggle turns it off", async t => {
  const f = fixture(t);
  const big: Cluster = { id: "big", members: Array.from({ length: 11 }, (_, i) => member(`big-${i}`)) };
  const day = (i: number) => `qmd://memory/2026-11-${String(10 + i).padStart(2, "0")}.md`;
  // Tail members 8..10 sit outside the representative page of 8; 9 and 10 are high salience, 8 is only routine.
  for (const i of [8, 9, 10]) big.members[i] = member(`big-${i}`, { sourcePaths: [day(i)], eventTimeSource: day(i) });
  f.db.exec(`CREATE TABLE captains_log_entries (agent_id TEXT, day TEXT, salience_score REAL, salience_signals_json TEXT) STRICT;
    INSERT INTO captains_log_entries VALUES ('main', '2026-11-18', 0.6, '{"highSalience":false}'),
      ('main', '2026-11-19', 0.8, '{"highSalience":true}'), ('main', '2026-11-20', 0.95, '{"highSalience":true}');`);
  f.load([big]);
  const texts = () => f.prompts.at(-1)!.members.map(entry => entry.text);
  const representative = big.members.slice(0, 8).map(entry => entry.text);

  assert.equal((await f.run({ maxMembersPerCluster: 8 })).status, "ok");
  assert.deepEqual(texts(), [...representative.slice(0, 6), big.members[9]!.text, big.members[10]!.text],
    "two of eight slots (a quarter) go to the strongest high-salience evidence; the routine 0.6 entry never moves");
  const digest = f.rows("SELECT input_digest FROM memory_crystals")[0]?.input_digest;

  // A new routine grade on a tail member cannot churn the crystal input.
  f.db.exec(`UPDATE captains_log_entries SET salience_score=0.69 WHERE day='2026-11-18'`);
  f.advance();
  const again = await f.run({ maxMembersPerCluster: 8 });
  assert.equal(again.status, "ok");
  assert.equal(again.skippedUnchanged, 1, "the same evidence re-verifies instead of re-synthesizing");
  assert.equal(f.rows("SELECT input_digest FROM memory_crystals")[0]?.input_digest, digest);

  const off = fixture(t);
  off.db.exec(`CREATE TABLE captains_log_entries (agent_id TEXT, day TEXT, salience_score REAL, salience_signals_json TEXT) STRICT;
    INSERT INTO captains_log_entries VALUES ('main', '2026-11-20', 0.95, '{"highSalience":true}');`);
  off.load([big]);
  assert.equal((await off.run({ maxMembersPerCluster: 8, prioritizeEmotionalSalience: false })).status, "ok");
  assert.deepEqual(off.prompts.at(-1)!.members.map(entry => entry.text), representative,
    "prioritizeEmotionalSalience: false sends the representative sample only");
});

test("a salience write between discovery and hydration takes effect only on the next pass", async t => {
  const f = fixture(t);
  const path = "qmd://memory/2026-11-19.md";
  const members = [...cluster("release").members, member("tail", { sourcePaths: [path], eventTimeSource: path })];
  f.load([{ id: "release", members }]);
  f.db.exec("CREATE TABLE captains_log_entries (agent_id TEXT, day TEXT, salience_score REAL) STRICT");
  const fetch = f.analysis.fetchCluster;
  let reads = 0;
  f.analysis.fetchCluster = async args => {
    if (++reads === 2) f.db.exec("INSERT INTO captains_log_entries VALUES ('main','2026-11-19',1)");
    return fetch(args);
  };
  assert.equal((await f.run({ maxMembersPerCluster: 3 })).created, 1);
  assert.equal(reads, 2);
  assert.ok(!f.prompts[0]!.members.some(item => item.text === members[3]!.text));
  f.advance();
  assert.equal((await f.run({ maxMembersPerCluster: 3 })).synthesized, 1);
  assert.ok(f.prompts[1]!.members.some(item => item.text === members[3]!.text));
});

test("chronological sample keeps oldest and newest evidence outside the representative window", async t => {
  const f = fixture(t);
  const day = (date: number) => `2026-11-${String(date).padStart(2, "0")}T19:00:00.000Z`;
  const oldest = member("old-policy", { text: "Warehouse managers manually approved orders.", eventTime: day(1) });
  const newest = member("new-policy", { text: "The warehouse approval bot now signs confirmed orders.",
    eventTime: null, sourceModifiedAt: day(27) });
  const representatives = Array.from({ length: 14 }, (_, index) => member(`support-${index}`, { eventTime: day(20 - index) }));
  f.load([{ id: "policy-evolution", members: [...representatives, newest, oldest] }]);
  f.setResponse(() => synthesis(["m1", "m12"], "As of Nov 27: the bot signs confirmed orders. Previously (Nov 1): managers approved manually."));
  assert.equal((await f.run()).created, 1);
  const sent = f.prompts[0]!.members;
  assert.equal(sent.length, 12);
  assert.deepEqual(sent.map(item => item.text), [oldest.text, ...representatives.slice(0, 10).reverse().map(item => item.text), newest.text]);
  assert.equal(sent[0]?.eventTime, day(1));
  assert.equal(sent[11]?.sourceModifiedAt, day(27));
});

test("converging clusters do not ping-pong across passes, invalid/empty synthesis caches a skip, and provider breaker halts outages", async t => {
  const f = fixture(t);
  const c1 = { id: "c1", members: [member("a1", { text: "shared topic alpha one" }), member("a2", { text: "shared topic alpha two" }), member("a3", { text: "shared topic alpha three" })] };
  const c2 = { id: "c2", members: [member("b1", { text: "shared topic beta one" }), member("b2", { text: "shared topic beta two" }), member("b3", { text: "shared topic beta three" })] };
  f.load([c1, c2]);
  f.setResponse(() => synthesis(["m1", "m2"], "Unified topic crystal", "Unified topic summary"));
  const p1 = await f.run();
  assert.equal(p1.synthesized, 2);
  const pass1Prompts = f.prompts.length;
  assert.equal(pass1Prompts, 2);
  f.advance();
  const p2 = await f.run();
  assert.equal(p2.synthesized, 0, "absorbed cluster digest is cached in skips so pass 2 fires 0 model calls");
  assert.equal(f.prompts.length, pass1Prompts, "pass 2 must make zero synthesis transport calls");

  // Empty synthesis AND invalid_update_target are both cached so unchanged evidence makes 0 calls on pass 2.
  const f2 = fixture(t);
  f2.load([{ id: "empty-c", members: [member("e1"), member("e2"), member("e3")] }]);
  f2.setResponse(() => ({ action: "create", title: "", summary: "", citedHandles: [] }));
  assert.equal((await f2.run()).synthesized, 1);
  assert.equal(f2.prompts.length, 1);
  f2.advance();
  assert.equal((await f2.run()).synthesized, 0, "empty synthesis is cached in memory_crystal_skips");
  assert.equal(f2.prompts.length, 1, "empty synthesis pass 2 makes zero transport calls");

  const fInvalid = fixture(t);
  fInvalid.load([{ id: "bad-upd", members: [member("u1"), member("u2"), member("u3")] }]);
  fInvalid.setResponse(() => ({ action: "update", targetCrystalId: "nonexistent-id", title: "Bad", summary: "Bad", citedHandles: ["m1"] }));
  assert.equal((await fInvalid.run()).synthesized, 1);
  assert.equal(fInvalid.prompts.length, 1);
  fInvalid.advance();
  assert.equal((await fInvalid.run()).synthesized, 0, "invalid_update_target is cached in memory_crystal_skips");
  assert.equal(fInvalid.prompts.length, 1, "invalid_update_target pass 2 makes zero transport calls");

  // Deterministic item faults (invalid_output) cache a model-scoped skip (0 calls on Pass 2 with same model; retries on new model).
  const fDet = fixture(t);
  fDet.load([{ id: "det-bad", members: [member("d1"), member("d2"), member("d3")] }]);
  let detCalls = 0;
  let detShouldFail = true;
  const detRunner: CrystalsPassOptions["runner"] = { async complete<T>() {
    detCalls += 1;
    if (detShouldFail) return { ok: false, code: "invalid_output", error: "bad json", retryable: false, usage: { requests: 1 } };
    return { ok: true, data: synthesis(["m1", "m2"], "Recovered crystal", "Recovered after model switch") as T, usage: { requests: 1 }, backend: "host_llm" };
  } };
  assert.equal((await fDet.run({ runner: detRunner, modelId: "model-broken" })).synthesized, 1);
  assert.equal(detCalls, 1);
  fDet.advance();
  assert.equal((await fDet.run({ runner: detRunner, modelId: "model-broken" })).synthesized, 0, "deterministic invalid_output caches a skip for unchanged evidence and model");
  assert.equal(detCalls, 1, "pass 2 makes zero transport calls after deterministic invalid_output");
  detShouldFail = false;
  fDet.advance();
  const detRecovered = await fDet.run({ runner: detRunner, modelId: "model-fixed" });
  assert.equal(detRecovered.created, 1, "switching modelId retries previously fault-skipped cluster");
  assert.equal(detCalls, 2);

  // Systemic malformed-envelope invalid_output (0 successes across maxConsecutiveFailures clusters) stops the pass
  // without caching permanent skips, so the SAME model recovers all clusters once the provider heals.
  const fSys = fixture(t);
  fSys.load([
    { id: "sys-1", members: [member("s1a"), member("s1b"), member("s1c")] },
    { id: "sys-2", members: [member("s2a"), member("s2b"), member("s2c")] },
    { id: "sys-3", members: [member("s3a"), member("s3b"), member("s3c")] },
  ]);
  let sysCalls = 0;
  let sysOutage = true;
  const sysRunner: CrystalsPassOptions["runner"] = { async complete<T>(req: { userPrompt: string }) {
    sysCalls += 1;
    if (sysOutage) return { ok: false, code: "invalid_output", error: "malformed envelope", retryable: false, usage: { requests: 1 } };
    const text = req.userPrompt.includes("s1a") ? "Crystal One" : req.userPrompt.includes("s2a") ? "Crystal Two" : "Crystal Three";
    return { ok: true, data: synthesis(["m1", "m2"], text, `${text} summary`) as T, usage: { requests: 1 }, backend: "host_llm" };
  } };
  const pSys1 = await fSys.run({ runner: sysRunner, modelId: "same-model", maxConsecutiveFailures: 2 });
  assert.equal(pSys1.synthesized, 2, "systemic invalid_output trips breaker after 2 calls instead of wiping all clusters");
  assert.equal(pSys1.created, 0);
  sysOutage = false;
  fSys.advance();
  const pSys2 = await fSys.run({ runner: sysRunner, modelId: "same-model", maxConsecutiveFailures: 2 });
  assert.equal(pSys2.created, 3, "all 3 clusters recover on the SAME model after malformed provider stretch ends");
  assert.equal(sysCalls, 5);

  const f3 = fixture(t);
  f3.load([
    { id: "o1", members: [member("x1"), member("x2"), member("x3")] },
    { id: "o2", members: [member("y1"), member("y2"), member("y3")] },
    { id: "o3", members: [member("z1"), member("z2"), member("z3")] },
    { id: "o4", members: [member("w1"), member("w2"), member("w3")] },
  ]);
  let outageCalls = 0;
  const outageCodes = ["transient_provider", "invalid_output", "transient_provider", "transient_provider"] as const;
  const outageRunner: CrystalsPassOptions["runner"] = { async complete() {
    const code = outageCodes[outageCalls++] ?? "transient_provider";
    return { ok: false, code, error: code, retryable: code === "transient_provider", usage: { requests: 1 } };
  } };
  const p3 = await f3.run({ runner: outageRunner, maxConsecutiveFailures: 2 });
  assert.equal(p3.status, "ok");
  assert.equal(outageCalls, 3, "interleaved invalid_output does not reset consecutiveProviderFailures; breaker stops on 2nd provider failure");

  // Ambiguous failures (timeout, non-overload provider_error) trip maxConsecutiveFailures WITHOUT caching
  // permanent skips, so a provider hiccup mid-pass stops cleanly and recovers on the next pass.
  for (const code of ["timeout", "provider_error"] as const) {
    const fAmb = fixture(t);
    fAmb.load([
      { id: "amb-1", members: [member("a1a"), member("a1b"), member("a1c")] },
      { id: "amb-2", members: [member("a2a"), member("a2b"), member("a2c")] },
      { id: "amb-3", members: [member("a3a"), member("a3b"), member("a3c")] },
      { id: "amb-4", members: [member("a4a"), member("a4b"), member("a4c")] },
    ]);
    let ambCalls = 0;
    let healthy = false;
    const ambRunner: CrystalsPassOptions["runner"] = { async complete<T>(req: { userPrompt: string }) {
      ambCalls += 1;
      if (healthy || req.userPrompt.includes("a1a")) {
        const title = req.userPrompt.includes("a1a") ? "Crystal A1"
          : req.userPrompt.includes("a2a") ? "Crystal A2"
          : req.userPrompt.includes("a3a") ? "Crystal A3" : "Crystal A4";
        return { ok: true, data: synthesis(["m1", "m2"], title, `${title} summary`) as T, usage: { requests: 1 }, backend: "host_llm" };
      }
      return { ok: false, code, error: "provider=openai, stopReason=error", retryable: false, usage: { requests: 1 } };
    } };
    const p1Amb = await fAmb.run({ runner: ambRunner, modelId: "m-amb", maxConsecutiveFailures: 2 });
    assert.equal(p1Amb.created, 1, `${code}: first cluster succeeds`);
    assert.equal(ambCalls, 3, `${code}: stops after 2 consecutive failures mid-pass (1 ok + 2 fails)`);
    healthy = true;
    fAmb.advance();
    const p2Amb = await fAmb.run({ runner: ambRunner, modelId: "m-amb", maxConsecutiveFailures: 2 });
    assert.equal(p2Amb.created, 3, `${code}: failed clusters are NOT permanently skipped and recover on pass 2`);
  }
});
