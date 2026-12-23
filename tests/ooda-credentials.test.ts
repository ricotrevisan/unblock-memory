import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { OodaHostContext, OodaSignals, SignalRecord } from "@unblocklabs/ooda-sdk";
import { disableAllStewards } from "./helpers/steward-config.js";
import { eventually, oodaMemory } from "./fixtures/ooda-memory.js";
import { DEFAULTS } from "../src/defaults.js";
import { ExpectationsStore } from "../src/expectations-store.js";
import { record } from "../src/guards.js";
import { MEMORY_DATABASE } from "../src/memory-database.js";
import { resolveOodaConfig } from "../src/ooda-config.js";
import { SIGNALS_CONSUMER } from "../src/ooda-signals-bridge.js";

const ENDPOINT = DEFAULTS.decisionModel.endpoint;
const WARNING = /memory_whisperer is enabled but no decision-model credential resolves/u;

/** Isolates the ambient Codex key: each case sets exactly the environment it is about. */
function codexEnv(t: TestContext, value: string | undefined) {
  const previous = process.env.CODEX_LB_API_KEY;
  if (value === undefined) delete process.env.CODEX_LB_API_KEY;
  else process.env.CODEX_LB_API_KEY = value;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_LB_API_KEY;
    else process.env.CODEX_LB_API_KEY = previous;
  });
}

/**
 * Records every decision request's bearer token; answers every noul question with a low score and every choice
 * question with a certain `still_open` (or its first option), so no consumer ever acts on the fake verdict.
 */
function decisionTokens(t: TestContext) {
  const tokens: string[] = [];
  t.mock.method(globalThis, "fetch", async (...[url, init]: Parameters<typeof fetch>) => {
    tokens.push(new Headers(init?.headers).get("authorization") ?? "");
    const body = JSON.parse(String(init?.body)) as { questions?: Record<string, { type: string; criteria?: Record<string, unknown> }> };
    const model = "liquid/d1.2-ultra-20261116";
    if (String(url).endsWith("/v1/extractions")) return Response.json({ model, answers: { topics: { type: "list", value: [] } } });
    return Response.json({ model, answers: Object.fromEntries(Object.entries(body.questions ?? {}).map(([key, question]) => {
      if (question.type !== "choice") return [key, { type: "noul", noul: 0.05 }];
      const labels = Object.keys(question.criteria ?? {});
      const choice = labels.includes("still_open") ? "still_open" : labels[0]!;
      return [key, { type: "choice", choice, confidence: 1,
        probabilities: Object.fromEntries(labels.map(label => [label, label === choice ? 1 : 0])) }];
    })) });
  });
  return tokens;
}

/** An OODA host with (or, when `lookup` is omitted, without) the optional `resolveProviderCredential` capability. */
async function host(t: TestContext, decisionModel: Record<string, unknown>,
  lookup?: (options: { provider?: string; baseUrl?: string }) => string | undefined,
  extra: { config?: Record<string, unknown>; overrides?: Partial<OodaHostContext> } = {}) {
  const warnings: string[] = [], lookups: unknown[] = [];
  const overrides = {
    logger: { debug() {}, info() {}, error() { assert.fail("Unexpected error log"); },
      warn(message: string) { warnings.push(message); } },
    ...(lookup ? { resolveProviderCredential(options: { provider?: string; baseUrl?: string }) {
      lookups.push(options);
      return lookup(options);
    } } : {}),
    ...extra.overrides,
  } as Partial<OodaHostContext>;
  const h = await oodaMemory(t, {
    decisionModel: { enabled: true, ...decisionModel },
    memoryWhisperer: { enabled: true, corpora: ["memory"], mode: "v2", cooldownTurns: 0 },
    ...extra.config,
  }, "slack", overrides);
  writeFileSync(join(h.workspace, "MEMORY.md"), "# Source\n\nThe cobalt lantern needs a velvet fuse.\n");
  return { h, warnings, lookups };
}

/** Every decision request carried exactly this bearer key (and at least one request was made). */
function onlyBearer(tokens: readonly string[], key: string) {
  assert.ok(tokens.length > 0, "the memory whisperer reached the decision model");
  assert.deepEqual([...new Set(tokens)], [`Bearer ${key}`]);
}

const keyDir = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), "unblock-ooda-key-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("OODA resolves decision credentials through host.resolveProviderCredential({ baseUrl }) when nothing explicit or ambient is set", async t => {
  codexEnv(t, undefined);
  const tokens = decisionTokens(t);
  const { h, warnings, lookups } = await host(t, {}, ({ baseUrl }) => baseUrl === ENDPOINT ? "host-provider-key" : undefined);
  await h.service.start();
  await h.wake("Where is the cobalt lantern velvet fuse?", { runId: "host-key" });
  onlyBearer(tokens, "host-provider-key");
  assert.ok(lookups.length > 0);
  assert.ok(lookups.every(options => JSON.stringify(options) === JSON.stringify({ baseUrl: ENDPOINT })), JSON.stringify(lookups));
  assert.deepEqual(warnings.filter(message => WARNING.test(message)), [], "a host-resolved key never warns at startup");
  assert.ok(warnings.every(message => !message.includes("host-provider-key")), "the host key is never logged");
});

test("an existing ambient CODEX_LB_API_KEY outranks OODA host credentials, which never get consulted", async t => {
  codexEnv(t, "ambient-codex-key");
  const tokens = decisionTokens(t);
  const ambient = await host(t, {}, () => "host-provider-key");
  await ambient.h.service.start();
  await ambient.h.wake("Where is the cobalt lantern velvet fuse?", { runId: "env-over-host" });
  onlyBearer(tokens, "ambient-codex-key");
  assert.deepEqual(ambient.lookups, [], "a resolved ambient key never consults the host");
  assert.deepEqual(ambient.warnings.filter(message => WARNING.test(message)), []);
});

test("OODA memory_search and review tools use the same host credential as automatic recall", async t => {
  codexEnv(t, undefined);
  const tokens = decisionTokens(t);
  const hosted = await host(t, {}, ({ baseUrl }) => baseUrl === ENDPOINT ? "host-provider-key" : undefined);
  await hosted.h.service.start();
  // The fake judge scores every passage low, so success is the decision ranking reaching the model with the host key.
  const search = await eventually(() => hosted.h.call("memory_search", { query: "cobalt lantern velvet fuse", corpora: ["memory"] }),
    () => tokens.length > 0);
  assert.equal(search.rankingMode, "decision", JSON.stringify(search));
  onlyBearer(tokens, "host-provider-key");
  const cluster = await hosted.h.call("memory_review_cluster", { clusterId: "a0a0a0a0a0" });
  assert.doesNotMatch(String(cluster.reason), /API key not configured/u, "review tools see the host credential");
  assert.match(String(cluster.reason), /Cluster missing or stale/u, JSON.stringify(cluster));
  assert.equal((await hosted.h.call("memory_audit_quality", { after: { documentId: 0, seq: 0 } })).status, "ok");
  await hosted.h.service.stop();

  // Without any credential the same tools report it missing instead of judging.
  tokens.length = 0;
  const none = await host(t, {}, () => undefined);
  await none.h.service.start();
  assert.match(String((await none.h.call("memory_review_cluster", { clusterId: "a0a0a0a0a0" })).reason), /API key not configured/u);
  const unjudged = await none.h.call("memory_search", { query: "cobalt lantern velvet fuse", corpora: ["memory"] });
  assert.notEqual(unjudged.rankingMode, "decision", JSON.stringify(unjudged));
  assert.deepEqual(tokens, [], "no credential never reaches the decision model");
});

test("explicit OODA apiKey and apiKeyFile take precedence over the host, and a missing explicit file stays fail-closed", async t => {
  codexEnv(t, "ambient-codex-key");
  const tokens = decisionTokens(t);
  const inline = await host(t, { apiKey: "inline-config-key" }, () => "host-provider-key");
  await inline.h.service.start();
  await inline.h.wake("Where is the cobalt lantern velvet fuse?", { runId: "inline" });
  onlyBearer(tokens, "inline-config-key");
  assert.deepEqual(inline.lookups, [], "an inline key never consults the host");
  await inline.h.service.stop();

  tokens.length = 0;
  const dir = keyDir(t), apiKeyFile = join(dir, "decision.key");
  writeFileSync(apiKeyFile, "file-config-key\n");
  const file = await host(t, { apiKeyFile }, () => "host-provider-key");
  await file.h.service.start();
  await file.h.wake("Where is the cobalt lantern velvet fuse?", { runId: "file" });
  onlyBearer(tokens, "file-config-key");
  assert.deepEqual(file.lookups, [], "an explicit key file never consults the host");
  await file.h.service.stop();

  tokens.length = 0;
  const missing = await host(t, { apiKeyFile: join(dir, "absent.key") }, () => "host-provider-key");
  await missing.h.service.start();
  const warning = (await eventually(() => missing.warnings.filter(message => WARNING.test(message)), found => found.length > 0))[0]!;
  assert.match(warning, /decisionModel\.apiKeyFile is set but missing, empty or unreadable and never falls back/u);
  assert.ok(!warning.includes("absent.key") && !warning.includes(dir), "the key file path is never logged");
  await missing.h.wake("Where is the cobalt lantern velvet fuse?", { runId: "missing-file" });
  assert.deepEqual(tokens, [], "a missing explicit key file never selects the host or ambient key");
  assert.deepEqual(missing.lookups, []);
  assert.equal(missing.warnings.filter(message => WARNING.test(message)).length, 1, "the warning is startup-only, not per turn");
});

test("an enabled OODA memory_whisperer warns once at startup when no credential resolves, naming only supported routes", async t => {
  codexEnv(t, undefined);
  const tokens = decisionTokens(t);
  // An older host without the capability, no explicit key and no ambient key.
  const legacy = await host(t, {});
  await legacy.h.service.start();
  const warning = (await eventually(() => legacy.warnings.filter(message => WARNING.test(message)), found => found.length > 0))[0]!;
  for (const hint of ["decisionModel.apiKeyFile", "CODEX_LB_API_KEY", new URL(ENDPOINT).origin]) {
    assert.ok(warning.includes(hint), `${hint} missing from: ${warning}`);
  }
  assert.ok(!warning.includes("runtime.providers"), "a host without resolveProviderCredential is never told to configure it");
  await legacy.h.wake("Where is the cobalt lantern velvet fuse?", { runId: "no-key" });
  assert.deepEqual(tokens, []);
  assert.equal(legacy.warnings.filter(message => WARNING.test(message)).length, 1, "per-turn skips stay quiet");
  await legacy.h.service.stop();

  // A host whose capability throws is treated as unavailable: still a warning, never the thrown text.
  const throwing = await host(t, {}, () => { throw new Error("sk-leaked-secret"); });
  await throwing.h.service.start();
  const capable = (await eventually(() => throwing.warnings.filter(message => WARNING.test(message)), found => found.length > 0))[0]!;
  assert.ok(capable.includes("runtime.providers"), `a host with the capability names its route: ${capable}`);
  assert.ok(throwing.warnings.every(message => !message.includes("sk-leaked-secret")));
  await throwing.h.service.stop();

  // The same older host is quiet once the ambient Codex key exists.
  codexEnv(t, "ambient-codex-key");
  const ambient = await host(t, {});
  await ambient.h.service.start();
  await ambient.h.wake("Where is the cobalt lantern velvet fuse?", { runId: "ambient" });
  await nextTurn();
  onlyBearer(tokens, "ambient-codex-key");
  assert.deepEqual(ambient.warnings.filter(message => WARNING.test(message)), []);
});

/** A one-signal OODA Signal Bus whose ambient Slack message matches the seeded workspace "invoice" expectation. */
function invoiceBus() {
  const now = Date.now(), cursors = new Map<string, number>();
  const log: SignalRecord[] = [{ seq: 1, signalId: "sig-1", source: "ooda-slack", kind: "message.ambient", key: null, dedupeKey: null,
    actor: "U_RICO", ts: now, createdAt: now, pointer: null, summary: "Rico: the Acme invoice was sent", runId: null, sessionId: null,
    expiresAt: null, disposition: "pending", dispositionMeta: null, gate: "auto", selfCaused: false, payload: {},
    audience: { scope: "channel", medium: "slack", accountId: "work", channelId: "C0OPS" } }];
  const signals: OodaSignals = {
    async emit() { return assert.fail("a still_open verdict never emits"); },
    async since(cursor) {
      const after = typeof cursor === "number" ? cursor : cursors.get(cursor) ?? 0;
      const page = log.filter(entry => entry.seq > after);
      return { signals: page, nextSeq: page.at(-1)?.seq ?? after };
    },
    async ack(consumer, seq) { cursors.set(consumer, Math.max(cursors.get(consumer) ?? 0, seq)); },
    onCommitted() { return () => {}; },
    async state() { return null; },
    async listState() { return []; },
  };
  return { signals, drained: () => cursors.get(SIGNALS_CONSUMER) === log.length };
}

/** An OODA host with People review, a skills corpus, a Signal Bus, a workspace expectation, and Mira observed as a person. */
async function operatorHost(t: TestContext, decisionModel: Record<string, unknown>,
  lookup?: (options: { provider?: string; baseUrl?: string }) => string | undefined) {
  const bus = invoiceBus();
  const hosted = await host(t, decisionModel, lookup, {
    config: { steward: disableAllStewards({ expectations: { enabled: true, signalBridge: true, extract: false } }),
      peoplePrimer: { enabled: true, corpora: ["memory"] },
      corpora: [{ name: "memory", kind: "files", paths: ["MEMORY.md"] }, { name: "skills", kind: "skills", paths: ["skills"] }] },
    overrides: { signals: bus.signals },
  });
  mkdirSync(join(hosted.h.workspace, "skills", "deploy"), { recursive: true });
  writeFileSync(join(hosted.h.workspace, "skills", "deploy", "SKILL.md"), "---\nname: deploy\ndescription: Deploy things.\n---\n\n# Deploy\n");
  const expectations = new ExpectationsStore(join(hosted.h.state, MEMORY_DATABASE));
  try {
    expectations.upsertExpectation({ agentId: "bill", dedupKey: "acme-invoice", kind: "commitment", sourceKind: "manual",
      sourceRef: "operator", audienceKey: "workspace", chatType: "workspace", summary: "Rico sends the Acme invoice",
      expectedState: "Invoice sent", triggerSpec: { keywords: ["invoice"] }, nowMs: Date.now() - 60_000 });
  } finally { expectations.close(); }
  await hosted.h.service.start();
  if (!lookup || decisionModel.apiKeyFile) {
    await eventually(() => hosted.warnings.includes("Signal verification paused: credentials unavailable"), warned => warned);
    assert.equal(bus.drained(), false, "a missing credential leaves verification pending");
  } else await eventually(() => bus.drained(), drained => drained);
  hosted.h.commit("slack:direct:mira", hosted.h.main.context.principal, "Confirmed human follow-up.");
  const person = await eventually(() => hosted.h.call("memory_people_inspect", {
    view: "person", identity: { provider: "slack", accountScope: "work", externalId: "U_MIRA" } }), found => found.status === "ok");
  const personId = record(person.person)?.id;
  assert.equal(typeof personId, "string");
  const blurb = "Mira leads Velvet Operations.";
  /** The automatic (non-manual) dossier review, which resolves its credential before touching any evidence. */
  const reviewDossier = async () => record((await hosted.h.call("memory_people_update", {
    action: "replace_dossier", personId, reason: "Checked the source",
    dossier: { schemaVersion: 1, blurb, sections: [{ category: "role", claims: [{ statement: blurb, epistemicType: "reported",
      evidence: [{ source: "memory", locator: "qmd://memory/MEMORY.md#L3" }] }] }] },
  })).review);
  /** One Steward Skills pass: its description replay needs the decision credential (else `replay_unavailable`). */
  const skillsErrors = async () => record(await hosted.h.rpc("steward.run", { kind: "steward_skills" }))?.errors;
  return { ...hosted, reviewDossier, skillsErrors };
}

const REPLAY_UNAVAILABLE = ["description_update:*:replay_unavailable"];

const NO_KEY = /API key not configured|requires a configured decision model API key/u;

test("OODA Signal Bus verify, extraction, response audit, Inside Out, dossier review and Steward Skills resolve via the host credential", async t => {
  codexEnv(t, undefined);
  const tokens = decisionTokens(t);
  const hosted = await operatorHost(t, {}, ({ baseUrl }) => baseUrl === ENDPOINT ? "host-provider-key" : undefined);
  // The Signal Bus verify step (consumer drained during startup) judged the matched expectation with the host key.
  onlyBearer(tokens, "host-provider-key");
  const consulted = async <T>(run: () => Promise<T>) => {
    hosted.lookups.length = 0;
    const result = await run();
    assert.ok(hosted.lookups.length > 0, "the host lookup was consulted");
    assert.ok(hosted.lookups.every(options => JSON.stringify(options) === JSON.stringify({ baseUrl: ENDPOINT })), JSON.stringify(hosted.lookups));
    return result;
  };
  assert.equal(record(await consulted(() => hosted.h.rpc("extract.run")))?.status, "completed");
  assert.equal(record(await consulted(() => hosted.h.rpc("responses.audit")))?.status, "ok");
  assert.deepEqual(record(await consulted(() => hosted.h.rpc("emotions.run")))?.errors, []);
  const review = await consulted(hosted.reviewDossier);
  assert.doesNotMatch(String(review?.reason), NO_KEY, JSON.stringify(review));
  assert.deepEqual(await consulted(hosted.skillsErrors), [], "the Steward Skills replay sees the host credential");
  assert.ok(hosted.warnings.every(message => !message.includes("host-provider-key")), "the host key is never logged");
  await hosted.h.service.stop();

  // The same consumers on an older host (no capability) and no ambient key report the credential missing.
  tokens.length = 0;
  const legacy = await operatorHost(t, {});
  assert.deepEqual(tokens, [], "the Signal Bus verify step never reached the model without a key");
  assert.match(String(record(await legacy.h.rpc("extract.run"))?.reason), NO_KEY);
  assert.match(String(record(await legacy.h.rpc("responses.audit"))?.reason), NO_KEY);
  await assert.rejects(legacy.h.rpc("emotions.run"), NO_KEY);
  assert.match(String((await legacy.reviewDossier())?.reason), NO_KEY);
  assert.deepEqual(await legacy.skillsErrors(), REPLAY_UNAVAILABLE);
});

test("a missing explicit OODA decisionModel.apiKeyFile keeps every secondary consumer fail-closed despite a host key", async t => {
  codexEnv(t, "ambient-codex-key");
  const tokens = decisionTokens(t);
  const missing = await operatorHost(t, { apiKeyFile: join(keyDir(t), "absent.key") }, () => "host-provider-key");
  assert.match(String(record(await missing.h.rpc("extract.run"))?.reason), NO_KEY);
  assert.match(String(record(await missing.h.rpc("responses.audit"))?.reason), NO_KEY);
  await assert.rejects(missing.h.rpc("emotions.run"), NO_KEY);
  assert.match(String((await missing.reviewDossier())?.reason), NO_KEY);
  assert.deepEqual(await missing.skillsErrors(), REPLAY_UNAVAILABLE);
  assert.deepEqual(tokens, [], "neither the host nor the ambient key reached the decision model");
  assert.deepEqual(missing.lookups, [], "a set apiKeyFile never consults the host");
});

test("OODA resolves split extractionModel credentials by origin and resolves relative extractionModel.apiKeyFile", async t => {
  codexEnv(t, undefined);
  const extEndpoint = "https://extract.example.test/v1/extractions";
  const seen: { url: string; auth: string; model: string }[] = [];
  t.mock.method(globalThis, "fetch", async (...[url, init]: Parameters<typeof fetch>) => {
    const body = JSON.parse(String(init?.body)) as { model: string; questions?: Record<string, { type: string }> };
    seen.push({ url: String(url), auth: new Headers(init?.headers).get("authorization") ?? "", model: body.model });
    if (String(url).endsWith("/v1/extractions")) {
      return Response.json({ model: body.model, answers: { topics: { type: "list", value: ["cobalt lantern"] } } });
    }
    return Response.json({
      model: body.model,
      answers: Object.fromEntries(Object.keys(body.questions ?? {}).map(k => [k, { type: "noul", noul: 0.9 }])),
    });
  });

  // 1. Cross-origin extractionModel consults host.resolveProviderCredential with the extraction URL.
  const { h, lookups } = await host(
    t,
    { model: "openai/gpt-6-luna-decisions" },
    ({ baseUrl }) => baseUrl === extEndpoint ? "host-ext-key" : baseUrl === ENDPOINT ? "host-dec-key" : undefined,
    { config: { extractionModel: { endpoint: extEndpoint, model: "liquid/d1.2-ultra" } } },
  );
  await h.service.start();
  await h.wake("Where is the cobalt lantern velvet fuse?", { runId: "split-host-key" });
  const decReq = seen.find(r => r.url === ENDPOINT);
  const extReq = seen.find(r => r.url === extEndpoint);
  assert.deepEqual(decReq, { url: ENDPOINT, auth: "Bearer host-dec-key", model: "openai/gpt-6-luna-decisions" });
  assert.deepEqual(extReq, { url: extEndpoint, auth: "Bearer host-ext-key", model: "liquid/d1.2-ultra" });
  assert.ok(lookups.some(o => JSON.stringify(o) === JSON.stringify({ baseUrl: extEndpoint })));
  await h.service.stop();

  // 2. Relative extractionModel.apiKeyFile resolves against OODA's configPath directory.
  const dir = keyDir(t);
  const keyFileName = "relative-ext.key";
  writeFileSync(join(dir, keyFileName), "file-ext-key\n");
  const resolved = resolveOodaConfig({
    agentId: "bill",
    workspace: dir,
    stateDir: dir,
    configPath: join(dir, "ooda.json"),
    timezone: "UTC",
    transcripts: { agentId: "bill", dbPath: join(dir, "t.sqlite"), readerModuleUrl: "", getConversation: () => null },
    pluginConfig: { extractionModel: { endpoint: extEndpoint, model: "liquid/d1.2-ultra", apiKeyFile: keyFileName } },
  });
  assert.equal(resolved.config.extractionModel?.apiKeyFile, join(dir, keyFileName));
});
