import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { LEGACY_SYSTEMONE_ENDPOINT } from "@unblocklabs/decisions";
import manifest from "../openclaw.plugin.json" with { type: "json" };
import { DEFAULT_CORPORA, DEFAULT_PEOPLE_CONFIG, resolveConfig } from "../src/config.js";
import { DEFAULTS } from "../src/defaults.js";

test("whisperer trigger allowlists default empty and deduplicate in input order", () => {
  assert.deepEqual(resolveConfig({}).whispererTriggers, { cron: [], subagent: [], heartbeat: [] });
  assert.deepEqual(resolveConfig({ whispererTriggers: {
    cron: ["skill", "memory", "skill", "myTurn", "memory"],
    subagent: ["people", "safety", "people"],
  } }).whispererTriggers, {
    cron: ["skill", "memory", "myTurn"], subagent: ["people", "safety"], heartbeat: [],
  });
});

test("host and runtime reject unknown whisperer surfaces and invalid allowlists", async () => {
  const validate = await manifestValidator("unblock-memory:test:whisperer-triggers");
  const valid = validate({ whispererTriggers: { cron: ["skill", "skill"], heartbeat: ["memory", "people", "myTurn", "safety"] } });
  assert.equal(valid.ok, true);
  assert.deepEqual(resolveConfig(valid.value).whispererTriggers, {
    cron: ["skill"], subagent: [], heartbeat: ["memory", "people", "myTurn", "safety"],
  });
  for (const value of [null, false, [], { "": [] }, { user: [] }, { memory: [] }, { cron: "skill" },
    { subagent: ["unknown"] }, { heartbeat: [1] }, { heartbeat: null }]) {
    assert.equal(validate({ whispererTriggers: value }).ok, false, JSON.stringify(value));
    assert.throws(() => resolveConfig({ whispererTriggers: value }), /whispererTriggers/);
  }
});

test("Decision model is enabled by default with optional explicit credentials, endpoint, and model", () => {
  const defaultDecisionModel = {
    enabled: true,
    endpoint: "https://codex.unblocklabs.ai/v1/decisions",
    model: "liquid/d1.2-ultra",
    timeoutMs: 4000,
  };
  assert.deepEqual(resolveConfig(undefined).decisionModel, defaultDecisionModel);
  assert.deepEqual(resolveConfig({}).decisionModel, defaultDecisionModel);
  assert.deepEqual(resolveConfig({ decisionModel: { apiKey: " fake-key " } }).decisionModel,
    { ...defaultDecisionModel, apiKey: "fake-key" });
  assert.deepEqual(resolveConfig({ decisionModel: { enabled: false, apiKeyFile: " /tmp/decisionModel.env ", timeoutMs: 500 } }).decisionModel,
    { ...defaultDecisionModel, enabled: false, timeoutMs: 500, apiKeyFile: "/tmp/decisionModel.env" });
  assert.deepEqual(resolveConfig({ decisionModel: { endpoint: "https://other.example/v1/decisions///" } }).decisionModel,
    { ...defaultDecisionModel, endpoint: "https://other.example/v1/decisions" });
  assert.equal(resolveConfig({ decisionModel: { endpoint: LEGACY_SYSTEMONE_ENDPOINT } }).decisionModel.model, defaultDecisionModel.model);
  assert.deepEqual(resolveConfig({ decisionModel: { endpoint: "https://other.example/v1/decisions/", model: " custom/model " } }).decisionModel,
    { ...defaultDecisionModel, endpoint: "https://other.example/v1/decisions", model: "custom/model" });
  for (const loopback of ["http://127.0.0.1:8787/v1/decisions", "http://localhost:8787/v1/decisions", "http://[::1]:8787/v1/decisions"]) {
    assert.equal(resolveConfig({ decisionModel: { endpoint: loopback } }).decisionModel.endpoint, loopback);
  }
  for (const decisionModel of [false, [], { enabled: "yes" }, { apiKey: " " }, { apiKeyFile: "relative" },
    { apiKey: "fake", apiKeyFile: "/tmp/key" }, { unknownKey: true },
    { endpoint: "ftp://other.example" }, { endpoint: "http://other.example/v1/decisions" },
    { endpoint: "https://" },
    { endpoint: "https://:443/v1/decisions" },
    { endpoint: " https://codex.unblocklabs.ai/v1/decisions " },
    { endpoint: "https://codex.unblocklabs.ai/v1/decisions path" },
    { endpoint: "https://user:pass@other.example/v1" },
    { endpoint: "https://other.example/v1?" }, { endpoint: "https://other.example/v1#" },
    { endpoint: "https://other.example/v1?x=1" }, { endpoint: "https://other.example/v1#frag" },
    { model: " " }, { model: 123 }, { model: "liquid/d1.2-ultra-20261116" },
    { timeoutMs: 0 }, { timeoutMs: 60001 }, { timeoutMs: 1.2 }]) {
    assert.throws(() => resolveConfig({ decisionModel }), /decisionModel/);
  }
});

async function manifestValidator(cacheKey: string) {
  const { validateJsonSchemaValue } = await import(import.meta.resolve("openclaw/plugin-sdk/json-schema-runtime")) as {
    validateJsonSchemaValue: (args: {
      schema: Record<string, unknown>;
      cacheKey: string;
      value: unknown;
      applyDefaults?: boolean;
    }) => { ok: boolean; value?: Record<string, unknown>; errors?: unknown[] };
  };
  return (value: unknown) => validateJsonSchemaValue({
    schema: manifest.configSchema,
    cacheKey,
    value,
    applyDefaults: true,
  });
}

test("qmdMaintenance resolves production defaults, accepts 0 sentinels and rejects invalid values on both surfaces", async () => {
  const validate = await manifestValidator("unblock-memory:test:qmd-maintenance");
  assert.deepEqual(resolveConfig({}).qmdMaintenance, {
    supersededOptimizeIntervalMs: 600_000, vacuumMinFreelistRatio: 0.25, vacuumCooldownMs: 86_400_000,
    incrementalVacuumPages: 256, shutdownFlushTimeoutMs: 5000,
  });
  assert.deepEqual(resolveConfig({}).qmdMaintenance, { ...DEFAULTS.qmdMaintenance });
  const zeros = { supersededOptimizeIntervalMs: 0, vacuumMinFreelistRatio: 0, vacuumCooldownMs: 0, incrementalVacuumPages: 0,
    shutdownFlushTimeoutMs: 0 };
  for (const qmdMaintenance of [zeros, { vacuumMinFreelistRatio: 1 }, { supersededOptimizeIntervalMs: 60_000 }]) {
    const valid = validate({ qmdMaintenance });
    assert.equal(valid.ok, true, JSON.stringify(valid.errors));
    assert.deepEqual(resolveConfig({ qmdMaintenance }).qmdMaintenance, { ...DEFAULTS.qmdMaintenance, ...qmdMaintenance });
  }
  for (const invalid of [null, [], { supersededOptimizeIntervalMs: -1 }, { supersededOptimizeIntervalMs: 1.5 },
    { vacuumMinFreelistRatio: -0.1 }, { vacuumMinFreelistRatio: 1.5 }, { vacuumMinFreelistRatio: "0.25" },
    { vacuumCooldownMs: -1 }, { incrementalVacuumPages: -1 }, { incrementalVacuumPages: 2.5 },
    { shutdownFlushTimeoutMs: 2_147_483_648 }, { extra: 1 }]) {
    assert.equal(validate({ qmdMaintenance: invalid }).ok, false, JSON.stringify(invalid));
    assert.throws(() => resolveConfig({ qmdMaintenance: invalid }), /qmdMaintenance/, JSON.stringify(invalid));
  }
  // NaN is not JSON, but a programmatic config can still carry it.
  assert.throws(() => resolveConfig({ qmdMaintenance: { vacuumMinFreelistRatio: Number.NaN } }), /qmdMaintenance/);
  assert.throws(() => resolveConfig({ qmdMaintenance: { vacuumCooldownMs: Number.NaN } }), /qmdMaintenance/);
});

test("event tool config inherits the session ACL, rejects invalid settings, and preserves unlimited caps", async () => {
  const validate = await manifestValidator("unblock-memory:test:events-tools");
  const corpora = [...DEFAULT_CORPORA, { name: "sessions", kind: "sessions", chatTypes: ["direct"] }];
  assert.deepEqual(resolveConfig({}).eventsTools.chatTypes, ["channel", "group"]);
  assert.equal(resolveConfig({}).eventsTools.enabled, true);
  assert.deepEqual(resolveConfig({ corpora }).eventsTools.chatTypes, ["direct"]);
  const eventsTools = {
    enabled: false, chatTypes: [], defaultSearchLimit: 0, defaultSessionsLimit: 0,
    defaultReadEvents: 0, defaultReadRadius: 0, defaultReadMaxChars: 0, defaultReadMaxEvents: 0, defaultSnippetMaxChars: 0,
    yieldEveryRows: 0, matchBatchRows: 0,
  };
  const valid = validate({ corpora, eventsTools });
  assert.equal(valid.ok, true, JSON.stringify(valid.errors));
  assert.deepEqual(resolveConfig(valid.value).eventsTools, eventsTools);
  for (const invalid of [null, [], { enabled: "yes" }, { chatTypes: ["public"] }, { chatTypes: null },
    { defaultSessionsLimit: -1 }, { defaultSearchLimit: 1.5 }, { defaultReadMaxEvents: Number.MAX_SAFE_INTEGER + 1 }, { extra: 1 },
    { yieldEveryRows: -1 }, { matchBatchRows: 1.5 }]) {
    assert.equal(validate({ eventsTools: invalid }).ok, false, JSON.stringify(invalid));
    assert.throws(() => resolveConfig({ eventsTools: invalid }), /eventsTools/);
  }
});

test("host and runtime reject the old provider key and unsafe endpoint forms", async () => {
  const validate = await manifestValidator("unblock-memory:test:manifest");
  for (const valid of [
    "https://codex.unblocklabs.ai/v1/decisions",
    "https://other.example/v1/decisions",
    "http://127.0.0.1:8787/v1/decisions",
    "http://localhost:8787/v1/decisions",
    "http://[::1]:8787/v1/decisions",
  ]) {
    const host = validate({ decisionModel: { endpoint: valid } });
    assert.equal(host.ok, true, valid);
    assert.equal(resolveConfig(host.value).decisionModel.endpoint, valid);
  }
  const canonicalized = validate({ decisionModel: { endpoint: "HTTPS://other.example./v1/decisions" } });
  assert.equal(canonicalized.ok, true);
  assert.equal(resolveConfig(canonicalized.value).decisionModel.endpoint, "https://other.example./v1/decisions");
  const legacy = { typesafe: { apiKey: "old-key" } };
  for (const value of [legacy, { ...legacy, decisionModel: { apiKey: "new-key" } }]) {
    assert.equal(validate(value).ok, false);
    assert.throws(() => resolveConfig(value), /config has unknown property/);
  }
  for (const invalid of [
    "https://",
    "https://:443/v1/decisions",
    "https://other.example:65536/v1/decisions",
    "https://[:::]/v1/decisions",
    "http://other.example/v1/decisions",
    "https://user:pass@other.example/v1",
    "https://other.example/v1?",
    "https://other.example/v1#",
    "https://other.example/v1?x=1",
    "https://other.example/v1#frag",
    "https://codex.unblocklabs.ai/v1/decisions path",
    " https://codex.unblocklabs.ai/v1/decisions ",
  ]) {
    assert.equal(validate({ decisionModel: { endpoint: invalid } }).ok, false, invalid);
    assert.throws(() => resolveConfig({ decisionModel: { endpoint: invalid } }), /decisionModel/);
  }
  const emptyRes = validate({});
  assert.equal(emptyRes.ok, true);
  assert.equal(resolveConfig(emptyRes.value).decisionModel.endpoint, "https://codex.unblocklabs.ai/v1/decisions");
  assert.equal(resolveConfig(emptyRes.value).decisionModel.model, "liquid/d1.2-ultra");
});

test("uses the canonical memory corpus when corpora are absent", () => {
  assert.deepEqual(resolveConfig(undefined), resolveConfig({}));
  assert.deepEqual(resolveConfig(null), resolveConfig({}));
  assert.deepEqual(resolveConfig(undefined).corpora, DEFAULT_CORPORA);
  assert.deepEqual(resolveConfig({}).corpora, DEFAULT_CORPORA);
});

test("validates the session sync interval and manual-only opt-out", () => {
  const resolve = (syncIntervalMinutes: unknown) => resolveConfig({
    corpora: [...DEFAULT_CORPORA, { name: "sessions", kind: "sessions", syncIntervalMinutes }],
  }).corpora[1];
  // The sync timer chunks periods past Node's 32-bit limit, so a 30+ day interval is honored, not clamped.
  for (const minutes of [0, 1, 5, 15, 60, 1440, 35_791, 35_792, 525_600]) {
    const corpus = resolve(minutes);
    assert.ok(corpus?.kind === "sessions");
    assert.equal(corpus.syncIntervalMinutes, minutes);
  }
  for (const invalid of [-1, 0.5, Math.floor(Number.MAX_SAFE_INTEGER / 60_000) + 1, Infinity, "15", true]) {
    assert.throws(() => resolve(invalid), /syncIntervalMinutes/);
  }
});

test("host schema and runtime agree on configurable QMD session retention and automation", async () => {
  const validate = await manifestValidator("unblock-memory:test:session-retention");
  const input = (settings: Record<string, unknown> = {}) =>
    ({ corpora: [...DEFAULT_CORPORA, { name: "sessions", kind: "sessions", ...settings }] });
  const schema = manifest.configSchema.properties.corpora.items.oneOf.find(entry => entry.properties.kind.const === "sessions")!;
  assert.deepEqual({ includeAutomation: schema.properties.includeAutomation?.default, maxAgeDays: schema.properties.maxAgeDays?.default },
    { includeAutomation: DEFAULTS.sessionSync.includeAutomation, maxAgeDays: DEFAULTS.sessionSync.maxAgeDays });
  for (const settings of [{}, { includeAutomation: true, maxAgeDays: 0 }, { includeAutomation: false, maxAgeDays: 7 },
    { maxAgeDays: Number.MAX_SAFE_INTEGER }]) {
    const validated = validate(input(settings));
    assert.ok(validated.ok);
    assert.partialDeepStrictEqual(resolveConfig(validated.value).corpora[1],
      { includeAutomation: false, maxAgeDays: 0, ...settings });
  }
  for (const settings of [{ includeAutomation: "true" }, { includeAutomation: null }, { maxAgeDays: -1 }, { maxAgeDays: 0.5 },
    { maxAgeDays: Number.MAX_SAFE_INTEGER + 1 }, { maxAgeDays: "0" }, { maxAgeDays: null }]) {
    assert.equal(validate(input(settings)).ok, false);
    assert.throws(() => resolveConfig(input(settings)), /includeAutomation|maxAgeDays/u);
  }
  const unlimited = validate({ steward: { maxActiveBackground: 0 } });
  assert.ok(unlimited.ok);
  assert.equal(resolveConfig(unlimited.value).steward.maxActiveBackground, 0);
  const unsafe = { steward: { maxActiveBackground: Number.MAX_SAFE_INTEGER + 1 } };
  assert.equal(validate(unsafe).ok, false);
  assert.throws(() => resolveConfig(unsafe), /maxActiveBackground/u);
});

test("keeps the embedding model warm by default and accepts an opt-out", () => {
  assert.equal(resolveConfig(undefined).keepEmbeddingModelWarm, true);
  assert.equal(resolveConfig({ keepEmbeddingModelWarm: false }).keepEmbeddingModelWarm, false);
  assert.throws(() => resolveConfig({ keepEmbeddingModelWarm: "yes" }), /must be a boolean/);
});

test("keeps disablePlanCompletionCheck off by default and validates boolean opt-in", async () => {
  const validate = await manifestValidator("unblock-memory:test:disable-plan-completion-check");
  assert.equal(resolveConfig(undefined).disablePlanCompletionCheck, false);
  assert.equal(resolveConfig({ disablePlanCompletionCheck: true }).disablePlanCompletionCheck, true);
  assert.equal(resolveConfig({ disablePlanCompletionCheck: false }).disablePlanCompletionCheck, false);
  assert.ok(validate({ disablePlanCompletionCheck: true }).ok);
  assert.equal(validate({ disablePlanCompletionCheck: "yes" }).ok, false);
  assert.throws(() => resolveConfig({ disablePlanCompletionCheck: "yes" }), /must be a boolean/);
});

test("keeps PeopleSQL off by default and validates its bounded controls", () => {
  assert.deepEqual(resolveConfig(undefined).people, DEFAULT_PEOPLE_CONFIG);
  assert.deepEqual(
    resolveConfig({
      people: {
        enabled: true,
        whisperer: { enabled: true, maxChars: 800 },
        todos: { maxOpen: 20, autoResolve: true, incompleteIdentityExpireMinutes: 10080, softDeleteReviewExpireMinutes: 10080 },
      },
    }).people,
    {
      enabled: true,
      whisperer: { enabled: true, maxChars: 800, siblingChatTypes: ["direct"] },
      todos: { maxOpen: 20, autoResolve: true, incompleteIdentityExpireMinutes: 10080, softDeleteReviewExpireMinutes: 10080 },
      learning: { ...DEFAULT_PEOPLE_CONFIG.learning, enabled: true },
      slackDirectory: { maxEntriesPerRun: 200, autoSyncIntervalMinutes: 1440, autoSyncMaxEntriesPerRun: 0 },
    },
  );
  assert.throws(() => resolveConfig({ people: true }), /people must be an object/);
  assert.throws(() => resolveConfig({ people: { enabled: "yes" } }), /enabled must be a boolean/);
  assert.throws(
    () => resolveConfig({ people: { evidenceCorpora: ["sessions"] } }),
    /unknown property: evidenceCorpora/,
  );
  assert.throws(
    () => resolveConfig({ people: { refinement: { maxPeoplePerRun: 2 } } }),
    /unknown property: refinement/,
  );
  assert.throws(
    () => resolveConfig({ people: { whisperer: { maxChars: 1.5 } } }),
    /non-negative integer/,
  );
  assert.throws(() => resolveConfig({ people: { todos: { maxOpen: -1 } } }), /non-negative integer/);
  // `0` = unlimited is preserved; consumers treat it natively rather than via a MAX_SAFE_INTEGER stand-in.
  const unlimitedPeople = resolveConfig({ people: { whisperer: { maxChars: 0 }, todos: { maxOpen: 0 } } }).people;
  assert.equal(unlimitedPeople.whisperer.maxChars, 0);
  assert.equal(unlimitedPeople.todos.maxOpen, 0);
  assert.throws(() => resolveConfig({ people: { extra: true } }), /unknown property/);
});

test("People sibling chat types accept opt-ins and an empty list, and reject invalid values", async () => {
  const validate = await manifestValidator("unblock-memory:test:people-sibling-chat-types");
  const config = (siblingChatTypes: unknown) => ({ people: { whisperer: { siblingChatTypes } } });
  assert.deepEqual(resolveConfig({}).people.whisperer.siblingChatTypes, ["direct"]);
  for (const [input, expected] of [[[], []], [["direct", "channel", "group", "direct"], ["direct", "channel", "group"]]]) {
    const hosted = validate(config(input));
    assert.equal(hosted.ok, true);
    assert.deepEqual(resolveConfig(hosted.value).people.whisperer.siblingChatTypes, expected);
  }
  for (const input of [null, "direct", ["dm"], [1], ["internal"]]) {
    assert.equal(validate(config(input)).ok, false, JSON.stringify(input));
    assert.throws(() => resolveConfig(config(input)), /people\.whisperer\.siblingChatTypes/u);
  }
});

test("enables skill whispering by default only once a skills corpus exists and validates its lean controls", () => {
  assert.partialDeepStrictEqual(resolveConfig(undefined).skillWhisperer, {
    enabled: false,
    historyMessages: 5,
    minScore: 0.5,
    cooldownTurns: 10,
    recipeHash: "default",
  });
  const corpora = [
    { name: "memory", kind: "files", paths: ["MEMORY.md"] },
    { name: "skills", kind: "skills", paths: [" skills/**/SKILL.md "] },
  ];
  assert.partialDeepStrictEqual(
    resolveConfig({
      corpora,
      skillWhisperer: { enabled: true, historyMessages: 0, minScore: 0.7, cooldownTurns: 0 },
    }).skillWhisperer,
    {
      enabled: true,
      historyMessages: 0,
      minScore: 0.7,
      cooldownTurns: 0,
      recipeHash: "default",
    },
  );
  assert.deepEqual(resolveConfig({ corpora }).corpora[1], {
    name: "skills",
    kind: "skills",
    paths: ["skills/**/SKILL.md"],
  });
  // No skills corpus means nothing to suggest: inactive, even when explicitly or host-defaulted true.
  assert.equal(resolveConfig({ skillWhisperer: {} }).skillWhisperer.enabled, false);
  assert.equal(resolveConfig({ skillWhisperer: { enabled: true } }).skillWhisperer.enabled, false);
  assert.equal(resolveConfig({ corpora }).skillWhisperer.enabled, true, "a skills corpus turns it on by default");
  assert.equal(resolveConfig({ corpora, skillWhisperer: {} }).skillWhisperer.enabled, true);
  assert.equal(resolveConfig({ corpora, skillWhisperer: { enabled: false } }).skillWhisperer.enabled, false);
  assert.throws(
    () => resolveConfig({ skillWhisperer: { historyMessages: -1 } }),
    /non-negative integer/,
  );
  assert.throws(() => resolveConfig({ skillWhisperer: { minScore: 1.1 } }), /between 0 and 1/);
  assert.throws(
    () => resolveConfig({ skillWhisperer: { cooldownTurns: 1.5 } }),
    /non-negative integer/,
  );
  assert.throws(() => resolveConfig({ skillWhisperer: { extra: true } }), /unknown property/);
});

test("validates and trims named file corpora", () => {
  assert.deepEqual(
    resolveConfig({
      corpora: [
        { name: " memory ", kind: "files", paths: [" MEMORY.md "] },
        { name: " projects ", kind: "files", paths: [" ../shared/**/*.md "] },
      ],
    }).corpora,
    [
      { name: "memory", kind: "files", paths: ["MEMORY.md"] },
      { name: "projects", kind: "files", paths: ["../shared/**/*.md"] },
    ],
  );
});

test("validates the optional sessions corpus and defaults its chat types", () => {
  const memory = { name: "memory", kind: "files", paths: ["MEMORY.md"] };
  assert.deepEqual(
    resolveConfig({
      corpora: [
        memory,
        {
          name: "sessions",
          kind: "sessions",
        },
      ],
    }).corpora,
    [
      memory,
      {
        name: "sessions",
        kind: "sessions",
        chatTypes: ["channel", "group"],
        maxExpandedTokens: 500,
        syncIntervalMinutes: 5,
        includeAutomation: false,
        maxAgeDays: 0,
      },
    ],
  );
  assert.deepEqual(
    resolveConfig({
      corpora: [
        memory,
        {
          name: "sessions",
          kind: "sessions",
          chatTypes: ["direct", "direct"],
        },
      ],
    }).corpora[1],
    {
      name: "sessions",
      kind: "sessions",
      chatTypes: ["direct"],
      maxExpandedTokens: 500,
      syncIntervalMinutes: 5,
      includeAutomation: false,
      maxAgeDays: 0,
    },
  );
  assert.deepEqual(resolveConfig({
    corpora: [memory, {
      name: "sessions",
      kind: "sessions",
      maxExpandedTokens: 800,
    }],
  }).corpora[1], {
    name: "sessions",
    kind: "sessions",
    chatTypes: ["channel", "group"],
    maxExpandedTokens: 800,
    syncIntervalMinutes: 5,
    includeAutomation: false,
    maxAgeDays: 0,
  });
});

test("host schema and runtime preserve large budgets and explicit zero sentinels", async () => {
  const validate = await manifestValidator("unblock-memory:test:wave-1b-limits");
  const requestors = Array.from({ length: 501 }, (_, i) => ({ provider: "slack", accountId: "default", senderId: `U${i}` }));
  const scenario = { instructions: "a".repeat(2001), flaggedPrompt: "b".repeat(2001), approvedRequestors: requestors };
  const input = {
    corpora: [
      { name: "memory", kind: "files", paths: ["MEMORY.md"] },
      { name: "sessions", kind: "sessions", syncIntervalMinutes: 1500, maxExpandedTokens: 0 },
    ],
    decisionModel: { timeoutMs: 60_000 },
    retrieval: { defaultResults: 25, maxResults: 0, candidatesPerLane: 0, maxConcurrentJudgments: 0 },
    memoryWhisperer: { maxHints: 0, timeoutMs: 25_000, cooldownTurns: 1001, planningTurnShare: 0,
      maxTopics: 20, maxJudgeCandidates: 30, minJudgePerCorpus: 3, maxConcurrentJudgments: 0, maxFinalists: 15, maxInjectedChars: 7500,
      minJudgeBudgetMs: 0, renderReserveMs: 0, judgeConversationMaxBytes: 0, judgeConversationMaxTokens: 0,
      planningTimeoutMs: 21_000, gateTimeoutMs: 0, extractTimeoutMs: 18_000 },
    skillWhisperer: { maxCandidates: 0, maxDirectCatalogSkills: 700, maxMatchesPerTurn: 10, maxInjectedChars: 9000, timeoutMs: 0 },
    safetyWhisperer: { timeoutMs: 0, scenarios: Array.from({ length: 21 }, (_, i) => ({ ...scenario, id: `scenario-${i}` })) },
    extraction: { intervalMinutes: 1500, historyMessages: 25, maxBatches: 0 },
    responseAudit: { senderIds: requestors.map(r => r.senderId), intervalMinutes: 1500, historyMessages: 30,
      lookbackDays: 0, maxEpisodes: 0, maxSessionsPerPass: 150 },
    people: { whisperer: { maxChars: 4001 }, todos: { maxOpen: 10_001 }, slackDirectory: { maxEntriesPerRun: 0 } },
    peoplePrimer: { hitsPerQuestion: 41, maxEvidencePerQuestion: 11 },
    myTurn: { chatTypes: ["direct"], historyMessages: 51 },
    recallLedger: { retentionDays: 0 },
    steward: { shutdownGraceMs: 7500, work: { maxStrikes: 0 },
      provider: { maxSchemaRetries: 3, retryBaseMs: 0, maxTransientRetries: 0, maxResponseBytes: 0 } },
  };
  const host = validate(input);
  assert.equal(host.ok, true, JSON.stringify(host.errors));
  const { corpora, ...rest } = input;
  const resolved = resolveConfig(host.value);
  assert.partialDeepStrictEqual(resolved, rest);
  assert.partialDeepStrictEqual(resolved.corpora[1], corpora[1]);

  const aboveOldCaps = { memoryWhisperer: { maxHints: 10, timeoutMs: 0 },
    extraction: { maxBatches: 75 }, responseAudit: { lookbackDays: 730, maxEpisodes: 150 },
    recallLedger: { retentionDays: 5000 }, safetyWhisperer: { timeoutMs: 25_000 } };
  const large = validate(aboveOldCaps);
  assert.equal(large.ok, true, JSON.stringify(large.errors));
  assert.partialDeepStrictEqual(resolveConfig(large.value), aboveOldCaps);
  // Cross-wave limits: every `0 = unlimited` key resolvers accept is also declared in the host manifest.
  const zeroLimits = {
    extraction: { maxEntryBytes: 0, maxProposals: 0, maxFactChars: 0, maxQuoteChars: 0, maxEvidencePerProposal: 0,
      validatorConcurrency: 0 },
    responseAudit: { episodeConcurrency: 0, maxSessionEvents: 0, maxSessionBytes: 0, maxEpisodeChars: 0, maxFollowupChars: 0, maxFollowupMessages: 0,
      maxFeedbackMessages: 0, memoryCandidateMaxDocChars: 0, memoryCandidateLimit: 0 },
    peoplePrimer: { minUsefulness: 0, maxEvidencePerQuestion: 0, maxUncertainPerQuestion: 0 },
    recallLedger: { maxQueueSize: 0, shutdownTimeoutMs: 0 },
    insideOut: { intervalMinutes: 525_600, baselineMinInteractions: 50_000, leaseMs: 600_000, heartbeatMs: 60_000, gradeConcurrency: 0 },
  };
  const zeroHost = validate(zeroLimits);
  assert.equal(zeroHost.ok, true, JSON.stringify(zeroHost.errors));
  assert.partialDeepStrictEqual(resolveConfig(zeroHost.value), zeroLimits);
  const ledgerDefaults = resolveConfig({}).recallLedger;
  assert.deepEqual([ledgerDefaults.maxQueueSize, ledgerDefaults.shutdownTimeoutMs], [256, 3500]);
  const defaults = resolveConfig({});
  assert.deepEqual([defaults.retrieval.maxConcurrentJudgments, defaults.memoryWhisperer.maxConcurrentJudgments,
    defaults.eventsTools.yieldEveryRows, defaults.eventsTools.matchBatchRows], [8, 8, 200, 64]);
  for (const bad of [
    { retrieval: { defaultResults: 0 } }, { retrieval: { candidatesPerLane: -1 } }, { retrieval: { maxConcurrentJudgments: -1 } },
    { memoryWhisperer: { maxConcurrentJudgments: 1.5 } }, { steward: { crystals: { readPageSize: -1 } } },
    { memoryWhisperer: { planningTurnShare: 1.1 } }, { skillWhisperer: { maxCandidates: 1.5 } },
    { responseAudit: { maxSessionsPerPass: -1 } }, { recallLedger: { retentionDays: -1 } },
    { steward: { work: { maxStrikes: -1 } } }, { steward: { provider: { maxSchemaRetries: 1.5 } } },
    { extraction: { maxEntryBytes: -1 } }, { responseAudit: { memoryCandidateLimit: 1.5 } },
    { peoplePrimer: { maxUncertainPerQuestion: -1 } }, { recallLedger: { maxQueueSize: -1 } },
    { recallLedger: { shutdownTimeoutMs: 2_147_483_648 } }, { insideOut: { heartbeatMs: 0 } },
  ]) {
    assert.equal(validate(bad).ok, false);
    assert.throws(() => resolveConfig(bad));
  }
});

test("analysis is opt-in and requires an absolute executable path", () => {
  assert.equal(resolveConfig(undefined).analysis.executable, undefined);
  assert.equal(resolveConfig({ analysis: {} }).analysis.executable, undefined);
  assert.equal(
    resolveConfig({ analysis: { executable: " /opt/unblock-memory-analysis " } }).analysis
      .executable,
    "/opt/unblock-memory-analysis",
  );
  assert.throws(
    () => resolveConfig({ analysis: { executable: "unblock-memory-analysis" } }),
    /absolute/,
  );
  assert.throws(() => resolveConfig({ analysis: { executable: "" } }), /absolute/);
  assert.throws(() => resolveConfig({ analysis: true }), /must be an object/);
  assert.throws(() => resolveConfig({ analysis: [] }), /must be an object/);
  assert.throws(() => resolveConfig({ analysis: { extra: true } }), /unknown property/);
});

test("rejects malformed or ambiguous corpora", () => {
  const memory = { name: "memory", kind: "files", paths: ["MEMORY.md"] };
  assert.throws(() => resolveConfig({ paths: ["MEMORY.md"] }), /unknown property: paths/);
  assert.throws(() => resolveConfig({ corpora: [] }), /non-empty array/);
  assert.throws(() => resolveConfig({ corpora: [{ ...memory, paths: [] }] }), /non-empty array/);
  assert.throws(
    () => resolveConfig({ corpora: [{ ...memory, kind: "sessions" }] }),
    /unknown property: paths/,
  );
  assert.throws(() => resolveConfig({ corpora: [{ ...memory, name: "all" }] }), /reserved/);
  assert.throws(
    () => resolveConfig({ corpora: [{ ...memory, name: "sessions" }] }),
    /must have kind "sessions"/,
  );
  assert.throws(
    () => resolveConfig({ corpora: [{ ...memory, name: "skills" }] }),
    /must have kind "skills"/,
  );
  assert.throws(() => resolveConfig({ corpora: [{ ...memory, extra: true }] }), /unknown property/);
  assert.throws(
    () =>
      resolveConfig({
        corpora: [memory, { ...memory, paths: ["other.md"] }],
      }),
    /unique/,
  );
  assert.throws(
    () =>
      resolveConfig({
        corpora: [{ ...memory, name: "projects" }],
      }),
    /exactly one.*memory/,
  );
  assert.throws(() => resolveConfig({ corpora: "memory" }), /non-empty array/);
  assert.throws(
    () =>
      resolveConfig({
        corpora: [
          memory,
          {
            name: "sessions",
            kind: "sessions",
            chatTypes: ["private"],
          },
        ],
      }),
    /chatTypes/,
  );
  assert.throws(
    () =>
      resolveConfig({
        corpora: [
          memory,
          {
            name: "history",
            kind: "sessions",
          },
        ],
      }),
    /must be named "sessions"/,
  );
  assert.throws(
    () =>
      resolveConfig({
        corpora: [
          memory,
          {
            name: "abilities",
            kind: "skills",
            paths: ["skills/**/SKILL.md"],
          },
        ],
      }),
    /must be named "skills"/,
  );
});

test("memoryWhisperer.mode defaults to v2, accepts legacy, and keeps old fleet api/mlx configs loading", async () => {
  const validate = await manifestValidator("unblock-memory:test:memory-whisperer-mode");
  assert.equal(resolveConfig({}).memoryWhisperer.mode, "v2");
  assert.deepEqual(manifest.configSchema.properties.memoryWhisperer.properties.mode.enum, ["v2", "legacy"]);
  const fleet = { memoryWhisperer: { enabled: true, corpora: ["memory"],
    api: { endpoint: "http://192.168.1.191:18087", apiKeyFile: "/Users/agent/.openclaw/query-token" } } };
  const hosted = validate(fleet);
  assert.equal(hosted.ok, true, JSON.stringify(hosted.errors));
  const resolved = resolveConfig(hosted.value).memoryWhisperer;
  assert.equal(resolved.mode, "v2", "an old query endpoint does not opt back into legacy");
  assert.equal(resolved.api.endpoint, "http://192.168.1.191:18087");
  const deprecated = { memoryWhisperer: { mlx: { pythonPath: "/usr/bin/python3", modelPath: "/models/query" } } };
  assert.equal(validate(deprecated).ok, true);
  assert.equal(resolveConfig(deprecated).memoryWhisperer.mode, "v2");
  for (const mode of ["v2", "legacy"] as const) {
    assert.equal(validate({ memoryWhisperer: { mode } }).ok, true);
    assert.equal(resolveConfig({ memoryWhisperer: { mode } }).memoryWhisperer.mode, mode);
  }
  for (const mode of ["v1", "", "V2", 2]) {
    assert.equal(validate({ memoryWhisperer: { mode } }).ok, false, JSON.stringify(mode));
    assert.throws(() => resolveConfig({ memoryWhisperer: { mode } }), /memoryWhisperer\.mode/u);
  }
});

test("steward is optional and enabled by default; host manifest and runtime resolver agree on its shape", async () => {
  const validate = await manifestValidator("unblock-memory:test:steward");
  // Existing fleet configs carry no steward section: both host defaults and the runtime enable it by default.
  for (const fleet of [{}, { decisionModel: { enabled: true } }]) {
    const host = validate(fleet);
    assert.equal(host.ok, true);
    assert.deepEqual(host.value?.steward, { enabled: true, maxActiveBackground: 1, maxPassMinutes: 0 });
    const steward = resolveConfig(host.value).steward;
    assert.equal(steward.enabled, true);
    assert.equal(steward.deepThought.enabled, true);
    assert.equal(steward.peopleShadow.enabled, true);
    assert.equal(steward.peopleShadow.includeInteractionLearning, undefined);
    assert.equal(steward.peopleShadow.includeResponseAudit, true);
    assert.deepEqual(steward.outcomeLedger, {
      enabled: true, intervalMinutes: 60, lookbackMs: 604_800_000, maxRowsPerPass: 0, publicationChunkSize: 200,
      matchWindowMs: 1_800_000, retentionDays: 0,
    }, "lateEvidenceRescanMs stays unset: the ledger's own two-day default applies");
    assert.deepEqual(steward.expectations, {
      enabled: true, intervalMinutes: 60, lookbackMinutes: 70, dueLeadMinutes: 60, maxSessionsPerRun: 0,
      maxCharsPerSession: 0, timeoutMs: 0, excludeChatTypes: ["direct"], extract: true,
      blockerAutoExpireMinutes: 4320, undatedExpireMinutes: 20160, overdueGraceMinutes: 10080,
      decisionResolveChatTypes: ["workspace", "channel"], decisionResolveMinConfidence: 0.85,
      decisionResolveTimeoutMs: 15_000, decisionBatchSize: 24, mirrorSelfWork: true, signalBridge: true,
    });
    assert.deepEqual(resolveConfig(fleet).steward, steward);
  }
  const enabled = {
    steward: {
      enabled: true, model: "gpt-6.2-sol", reasoning: "low", endpoint: "http://127.0.0.1:8787/v1/responses",
      apiKeyFile: "/run/secrets/steward", maxActiveBackground: 6,
      deepThought: {
        enabled: true, maxTurns: 25, maxToolCalls: 100, maxConcurrent: 8, timeoutMs: 300_000, syncWaitMs: 60_000, jobRetentionMs: 600_000,
        wrapUpReserveMs: 15_000, maxToolResultChars: 64_000, maxInputTokens: 200_000, searchRanking: "decision" as const, searchMinUsefulness: 0.25,
        defaultSearchResults: 15, maxSnippetChars: 4_000, maxQuoteChars: 1_200, maxPeopleMatches: 20, reasoning: "low" as const,
      },
      peopleShadow: {
        enabled: true, mode: "shadow" as const, intervalMinutes: 120, maxItemsPerRun: 5, timeoutMs: 30_000,
        minConfidence: "high" as const, maxHandles: 12, maxExcerptChars: 1000, maxExportBytes: 2_000_000,
        includeInteractionLearning: true, maxNewClaimsPerPerson: 3, maxInteractionHandles: 24, includeResponseAudit: false,
      },
      captainsLog: {
        enabled: true, intervalMinutes: 120, lookbackMinutes: 130, maxSessionsPerRun: 10,
        maxCharsPerSession: 8_000, maxExistingLogChars: 12_000, timeoutMs: 60_000, excludeChatTypes: ["direct" as const],
        dailyLogChatTypes: ["workspace" as const, "channel" as const, "direct" as const],
        includeEmotionalSalience: false, minSalienceScore: 0.6, minAbsoluteIntensity: 2.5, minRelativeIntensity: 1,
      },
      outcomeLedger: {
        enabled: false, intervalMinutes: 30, lookbackMs: 86_400_000, maxRowsPerPass: 5_000, matchWindowMs: 600_000, retentionDays: 90,
        lateEvidenceRescanMs: 0, publicationChunkSize: 11,
      },
      expectations: {
        enabled: false, intervalMinutes: 30, lookbackMinutes: 40, dueLeadMinutes: 0, maxSessionsPerRun: 10,
        maxCharsPerSession: 4_000, timeoutMs: 45_000, excludeChatTypes: ["direct" as const, "group" as const],
        extract: false, blockerAutoExpireMinutes: 0, undatedExpireMinutes: 0, overdueGraceMinutes: 0,
        decisionResolveChatTypes: ["workspace" as const, "channel" as const, "group" as const, "direct" as const],
        decisionResolveMinConfidence: 0.9, decisionResolveTimeoutMs: 0,
        decisionBatchSize: 0, mirrorSelfWork: false, signalBridge: false,
      },
    },
  };
  const host = validate(enabled);
  assert.equal(host.ok, true, JSON.stringify(host.errors));
  const steward = resolveConfig(host.value).steward;
  assert.equal(steward.endpoint, "http://127.0.0.1:8787/v1/responses");
  assert.deepEqual(steward.deepThought, enabled.steward.deepThought);
  assert.deepEqual(steward.peopleShadow, enabled.steward.peopleShadow);
  assert.deepEqual(steward.captainsLog, enabled.steward.captainsLog);
  assert.deepEqual(steward.outcomeLedger, enabled.steward.outcomeLedger, "an explicit 0 rescan (= full lookback) is preserved");
  assert.deepEqual(steward.expectations, enabled.steward.expectations);
  // `0` = all history on every steward lookback, in the manifest and the resolver alike.
  const allHistory = { steward: { captainsLog: { lookbackMinutes: 0 }, expectations: { lookbackMinutes: 0 }, outcomeLedger: { lookbackMs: 0 } } };
  assert.equal(validate(allHistory).ok, true);
  const resolvedAllHistory = resolveConfig(allHistory).steward;
  assert.deepEqual([resolvedAllHistory.captainsLog.lookbackMinutes, resolvedAllHistory.expectations.lookbackMinutes,
    resolvedAllHistory.outcomeLedger.lookbackMs], [0, 0, 0]);
  for (const invalid of [
    { steward: { outcomeLedger: { lateEvidenceRescanMs: -1 } } },
    { steward: { outcomeLedger: { lateEvidenceRescanMs: 1.5 } } },
    { steward: { outcomeLedger: { lateEvidenceRescanMs: "0" } } },
    { steward: { expectations: { extra: true } } },
    { steward: { expectations: { enabled: "true" } } },
    { steward: { expectations: { intervalMinutes: 0 } } },
    { steward: { expectations: { lookbackMinutes: -1 } } },
    { steward: { expectations: { dueLeadMinutes: -1 } } },
    { steward: { expectations: { sweepAfterMinutes: -1 } } },
    { steward: { expectations: { maxSessionsPerRun: -1 } } },
    { steward: { expectations: { blockerAutoExpireMinutes: -1 } } },
    { steward: { expectations: { blockerAutoExpireMinutes: 1.5 } } },
    { steward: { expectations: { maxCharsPerSession: 1.5 } } },
    { steward: { expectations: { maxSweepItems: -1 } } },
    { steward: { expectations: { sweepBatchSize: -1 } } },
    { steward: { expectations: { sweepBatchSize: 1.5 } } },
    { steward: { expectations: { maxSweepEvidenceChars: -1 } } },
    { steward: { expectations: { maxSweepEvidenceChars: 1.5 } } },
    { steward: { provider: { stream: "yes" } } },
    { steward: { expectations: { timeoutMs: -1 } } },
    { steward: { expectations: { excludeChatTypes: ["dm"] } } },
    { steward: { expectations: { excludeChatTypes: "direct" } } },
    { steward: { expectations: { workspaceSweepChatTypes: ["workspace"] } } },
    { steward: { expectations: { workspaceSweepChatTypes: "channel" } } },
    { steward: { expectations: { extract: 1 } } },
    { steward: { expectations: { sweep: "yes" } } },
    { steward: { captainsLog: { includeEmotionalSalience: "true" } } },
    { steward: { captainsLog: { minSalienceScore: 1.5 } } },
    { steward: { captainsLog: { minAbsoluteIntensity: 4 } } },
    { steward: { captainsLog: { minRelativeIntensity: -0.5 } } },
    { steward: { expectations: { captainsLogDecisionResolve: "true" } } },
    { steward: { expectations: { captainsLogResolveMinConfidence: 1.5 } } },
    { steward: { expectations: { captainsLogResolveMinConfidence: -0.1 } } },
    { steward: { expectations: { captainsLogResolveChatTypes: ["dm"] } } },
    { steward: { expectations: { captainsLogResolveTimeoutMs: -1 } } },
    { steward: { expectations: { captainsLogResolveTimeoutMs: 1.5 } } },
    { steward: { expectations: { decisionBatchSize: -1 } } },
    { steward: { expectations: { maxVerifyAttempts: 1.5 } } },
    { steward: { expectations: { mirrorSelfWork: "false" } } },
    { steward: { extra: true } },
    { steward: { deepThought: { extra: 1 } } },
    { steward: { deepThought: { maxTurns: -1 } } },
    { steward: { deepThought: { timeoutMs: -1 } } },
    { steward: { deepThought: { searchRanking: "hybrid" } } },
    { steward: { deepThought: { searchMinUsefulness: 1.5 } } },
    { steward: { deepThought: { defaultSearchResults: 0 } } },
    { steward: { peopleShadow: { intervalMinutes: 0 } } },
    { steward: { reasoning: "adaptive" } },
    { steward: { endpoint: "http://remote.example/v1/responses" } },
    { steward: { endpoint: "https://user:pass@remote.example/v1/responses" } },
    { steward: { apiKey: "two words" } },
    { steward: { maxActiveBackground: -1 } },
    { steward: { peopleShadow: { includeInteractionLearning: "yes" } } },
    { steward: { peopleShadow: { maxNewClaimsPerPerson: -1 } } },
    { steward: { peopleShadow: { maxInteractionHandles: 1.5 } } },
    { steward: { peopleShadow: { includeResponseAudit: 1 } } },
    { steward: { outcomeLedger: { extra: true } } },
    { steward: { outcomeLedger: { enabled: "true" } } },
    { steward: { outcomeLedger: { intervalMinutes: 0 } } },
    { steward: { outcomeLedger: { lookbackMs: -1 } } },
    { steward: { outcomeLedger: { maxRowsPerPass: -1 } } },
    { steward: { outcomeLedger: { matchWindowMs: 0 } } },
    { steward: { outcomeLedger: { retentionDays: -1 } } },
  ]) {
    assert.equal(validate(invalid).ok, false, JSON.stringify(invalid));
    assert.throws(() => resolveConfig(invalid), /steward/, JSON.stringify(invalid));
  }
});

test("expectationsWhisperer is on by default, preserves explicit 0 = unlimited, and host and runtime reject bad shapes", async () => {
  const validate = await manifestValidator("unblock-memory:test:expectations-whisperer");
  const defaults = { enabled: true, maxHints: 5, cooldownTurns: 10, dueLeadMs: 86_400_000, maxPayloadChars: 0, includeWorkspaceBlockers: true };
  assert.deepEqual(resolveConfig({}).expectationsWhisperer, defaults);
  const host = validate({});
  assert.equal(host.ok, true);
  assert.deepEqual(host.value?.expectationsWhisperer, { enabled: true });
  assert.deepEqual(resolveConfig(host.value).expectationsWhisperer, defaults);
  const zeros = { enabled: false, maxHints: 0, cooldownTurns: 0, dueLeadMs: 0, maxPayloadChars: 0, includeWorkspaceBlockers: false };
  assert.equal(validate({ expectationsWhisperer: zeros }).ok, true);
  assert.deepEqual(resolveConfig({ expectationsWhisperer: zeros }).expectationsWhisperer, zeros, "0 is never replaced by a default");
  assert.deepEqual(resolveConfig({ expectationsWhisperer: { maxHints: 2, maxPayloadChars: 4_000 } }).expectationsWhisperer,
    { ...defaults, maxHints: 2, maxPayloadChars: 4_000 });
  for (const expectationsWhisperer of [null, [], "on", { extra: 1 }, { enabled: "yes" }, { includeWorkspaceBlockers: 1 },
    { maxHints: -1 }, { cooldownTurns: 1.5 }, { dueLeadMs: "1" }, { maxPayloadChars: -5 }]) {
    assert.equal(validate({ expectationsWhisperer }).ok, false, JSON.stringify(expectationsWhisperer));
    assert.throws(() => resolveConfig({ expectationsWhisperer }), /expectationsWhisperer/u, JSON.stringify(expectationsWhisperer));
  }
  assert.throws(() => resolveConfig({ expectationsWhisperer: { maxHints: Number.MAX_SAFE_INTEGER + 1 } }), /expectationsWhisperer\.maxHints/u);
  // The whisperer participates in trigger allowlists, ordered just before safety.
  const triggers = { cron: ["safety", "expectations"], heartbeat: ["expectations"] };
  assert.equal(validate({ whispererTriggers: triggers }).ok, true);
  assert.deepEqual(resolveConfig({ whispererTriggers: triggers }).whispererTriggers,
    { cron: ["safety", "expectations"], subagent: [], heartbeat: ["expectations"] });
});

test("recipeHash defaults to \"default\", is trimmed, and derivedObservations defaults on for the Memory Whisperer", async () => {
  const validate = await manifestValidator("unblock-memory:test:recipe-hash");
  const corpora = [{ name: "memory", kind: "files", paths: ["MEMORY.md"] }, { name: "skills", kind: "skills", paths: ["skills/**/SKILL.md"] }];
  assert.equal(resolveConfig({}).memoryWhisperer.recipeHash, "default");
  assert.equal(resolveConfig({}).memoryWhisperer.derivedObservations, true);
  assert.equal(resolveConfig({ corpora }).skillWhisperer.recipeHash, "default");
  const configured = { corpora, memoryWhisperer: { recipeHash: " rr-b ", derivedObservations: false }, skillWhisperer: { recipeHash: "skills-b" } };
  const host = validate(configured);
  assert.equal(host.ok, true, JSON.stringify(host.errors));
  const resolved = resolveConfig(host.value);
  assert.equal(resolved.memoryWhisperer.recipeHash, "rr-b");
  assert.equal(resolved.memoryWhisperer.derivedObservations, false);
  assert.equal(resolved.skillWhisperer.recipeHash, "skills-b");
  assert.equal(resolveConfig(validate({}).value).memoryWhisperer.derivedObservations, true, "host defaults keep it on");
  for (const [section, value] of [["memoryWhisperer", { recipeHash: " " }], ["memoryWhisperer", { recipeHash: 7 }],
    ["memoryWhisperer", { recipeHash: "" }], ["memoryWhisperer", { derivedObservations: "yes" }],
    ["skillWhisperer", { recipeHash: "" }], ["skillWhisperer", { recipeHash: null }]] as const) {
    assert.equal(validate({ [section]: value }).ok, false, JSON.stringify({ [section]: value }));
    assert.throws(() => resolveConfig({ corpora, [section]: value }), new RegExp(section, "u"), JSON.stringify(value));
  }
});

test("memoryWhisperer derived-observation caps and thresholds are configurable through the manifest", async () => {
  const validate = await manifestValidator("unblock-memory:test:derived");
  const configured = { memoryWhisperer: { derivedMaxHints: 0, derivedMinTokenOverlap: 0.6, derivedMinSharedTokens: 3 } };
  const host = validate(configured);
  assert.equal(host.ok, true, JSON.stringify(host.errors));
  const resolved = resolveConfig(host.value).memoryWhisperer;
  assert.deepEqual([resolved.derivedMaxHints, resolved.derivedMinTokenOverlap, resolved.derivedMinSharedTokens], [0, 0.6, 3]);
  const defaults = resolveConfig({}).memoryWhisperer;
  assert.deepEqual([defaults.derivedMaxHints, defaults.derivedMinTokenOverlap, defaults.derivedMinSharedTokens], [2, 0.45, 2]);
  for (const invalid of [{ derivedMaxHints: -1 }, { derivedMaxHints: 1.5 }, { derivedMinTokenOverlap: 1.5 },
    { derivedMinTokenOverlap: -0.1 }, { derivedMinSharedTokens: 0 }, { derivedMinSharedTokens: "2" }]) {
    assert.equal(validate({ memoryWhisperer: invalid }).ok, false, JSON.stringify(invalid));
    assert.throws(() => resolveConfig({ memoryWhisperer: invalid }), /derived/u, JSON.stringify(invalid));
  }
});

test("memoryWhisperer.brightness is off by default; a one-line recipe flip stamps its own recipe hash unless one is set", async () => {
  const validate = await manifestValidator("unblock-memory:test:memory-whisperer-brightness");
  const defaults = resolveConfig({}).memoryWhisperer;
  assert.deepEqual(defaults.brightness, { recipe: "off", weight: 0.08, decayRate: 0.5, lookbackDays: 90, maxBoost: 0.15,
    emotionDecayStretch: 3, emotionMaxBonus: 0.35 });
  assert.equal(defaults.recipeHash, "default", "existing configs stay untouched");
  assert.deepEqual([defaults.crystalsEnabled, defaults.crystalMaxHints, defaults.crystalMinTokenOverlap, defaults.crystalMinSharedTokens,
    defaults.crystalLtmRankBoost], [true, 2, 0.35, 2, 0.01]);
  const hostDefaults = validate({});
  assert.equal(hostDefaults.ok, true);
  assert.deepEqual(resolveConfig(hostDefaults.value).memoryWhisperer.brightness, defaults.brightness);

  for (const recipe of ["actr_v1", "outcome_v1", "emotion_v1"] as const) {
    const flip = { memoryWhisperer: { brightness: { recipe } } };
    const hosted = validate(flip);
    assert.equal(hosted.ok, true, JSON.stringify(hosted.errors));
    const resolved = resolveConfig(hosted.value).memoryWhisperer;
    assert.equal(resolved.brightness?.recipe, recipe);
    assert.equal(resolved.brightness?.weight, 0.08);
    assert.equal(resolved.recipeHash, `brightness:${recipe}`);
  }
  // An explicit operator label always wins, including over an active recipe.
  assert.equal(resolveConfig({ memoryWhisperer: { recipeHash: " exp-42 ", brightness: { recipe: "outcome_v1" } } }).memoryWhisperer.recipeHash,
    "exp-42");
  assert.equal(resolveConfig({ memoryWhisperer: { brightness: { recipe: "off" } } }).memoryWhisperer.recipeHash, "default");
  const tuned = { memoryWhisperer: { brightness: { recipe: "emotion_v1", weight: 0, decayRate: 1.2, lookbackDays: 0, maxBoost: 0,
    emotionDecayStretch: 0, emotionMaxBonus: 0.2 },
    crystalsEnabled: false, crystalMaxHints: 0, crystalMinTokenOverlap: 1, crystalMinSharedTokens: 5, crystalLtmRankBoost: 0 } };
  assert.equal(validate(tuned).ok, true);
  // The former 3 / 0.35 ceilings were artificial: larger nonnegative values validate in both layers.
  const wide = { memoryWhisperer: { brightness: { recipe: "emotion_v1", emotionDecayStretch: 12, emotionMaxBonus: 0.9 } } };
  assert.equal(validate(wide).ok, true);
  assert.deepEqual([resolveConfig(wide).memoryWhisperer.brightness?.emotionDecayStretch,
    resolveConfig(wide).memoryWhisperer.brightness?.emotionMaxBonus], [12, 0.9]);
  const resolved = resolveConfig(tuned).memoryWhisperer;
  assert.deepEqual(resolved.brightness, tuned.memoryWhisperer.brightness, "weight 0 and lookbackDays 0 (= unlimited) are preserved");
  assert.deepEqual([resolved.crystalsEnabled, resolved.crystalMaxHints, resolved.crystalMinTokenOverlap, resolved.crystalMinSharedTokens,
    resolved.crystalLtmRankBoost], [false, 0, 1, 5, 0]);

  for (const invalid of [
    { brightness: { recipe: "actr_v2" } }, { brightness: { recipe: "" } }, { brightness: { extra: 1 } }, { brightness: [] },
    { brightness: { weight: -0.1 } }, { brightness: { decayRate: 0 } }, { brightness: { decayRate: -1 } },
    { brightness: { lookbackDays: -1 } }, { brightness: { lookbackDays: 1.5 } }, { brightness: { maxBoost: -1 } },
    { brightness: { emotionDecayStretch: -1 } }, { brightness: { emotionDecayStretch: "4" } },
    { brightness: { emotionMaxBonus: -0.1 } }, { brightness: { emotionMaxBonus: "0.4" } },
    // Only `undefined` takes a default; `null` is rejected by both the manifest and the resolver.
    { brightness: { emotionDecayStretch: null } }, { brightness: { emotionMaxBonus: null } }, { brightness: { weight: null } },
    { crystalsEnabled: "yes" }, { crystalMaxHints: -1 }, { crystalMaxHints: 1.5 }, { crystalMinTokenOverlap: 1.1 },
    { crystalMinSharedTokens: 0 }, { crystalLtmRankBoost: -0.01 },
  ]) {
    const config = { memoryWhisperer: invalid };
    assert.equal(validate(config).ok, false, JSON.stringify(config));
    assert.throws(() => resolveConfig(config), /memoryWhisperer\.(brightness|crystal)/u, JSON.stringify(config));
  }
});

test("steward.crystals and steward.overnight are on by default; host manifest and runtime resolver agree on their shape", async () => {
  const validate = await manifestValidator("unblock-memory:test:steward-pillar-1");
  const host = validate({});
  assert.equal(host.ok, true);
  const steward = resolveConfig(host.value).steward;
  assert.deepEqual(steward.crystals, {
    enabled: true, intervalMinutes: 360, reclusterMinIntervalMinutes: 720, autoRecluster: true, minClusterSize: 3, maxClustersPerRun: 0,
    minDistinctSources: 2, minClusterWorthiness: 0.65, maxMembersPerCluster: 12, readPageSize: 50, stmStaleAfterMinutes: 20_160,
    autoPromoteLtm: false, ltmPromoteMinHelped: 0, ltmPromoteMinHits: 5,
    allowedCorpora: ["memory", "knowledge"], timeoutMs: 0, prioritizeEmotionalSalience: true,
  });
  assert.deepEqual(steward.overnight, {
    enabled: true, intervalMinutes: 720, voltaireEnabled: true, postmortemsEnabled: true, preAnswerEnabled: true, lookbackDays: 30,
    includeResponseExcerpts: false, maxExcerptChars: 1200,
    minRecurrence: 2, lookaheadMinutes: 720, maxVoltairePerRun: 5, maxPostmortemsPerRun: 5, maxPreAnswersPerRun: 3,
    minConfidence: "medium", recallChatTypes: ["channel", "group"], saveDerivedObservations: true, writeDailyLogNotes: true,
    dailyLogChatTypes: ["workspace", "channel"], dailyLogCorpora: ["memory", "knowledge"], dailyLogMaxSources: 3, minReinvestigateMinutes: 1440, timeoutMs: 0,
  });
  const tuned = { steward: {
    crystals: { enabled: false, intervalMinutes: 30, reclusterMinIntervalMinutes: 0, autoRecluster: false, minClusterSize: 1,
      minDistinctSources: 0, minClusterWorthiness: 0, maxClustersPerRun: 4, maxMembersPerCluster: 0, readPageSize: 0, stmStaleAfterMinutes: 0,
      autoPromoteLtm: true, ltmPromoteMinHelped: 3, ltmPromoteMinHits: 0,
      allowedCorpora: ["memory", "knowledge", "sessions"], timeoutMs: 5000,
      prioritizeEmotionalSalience: false },
    overnight: { enabled: false, intervalMinutes: 60, quietHoursStartHour: 22, quietHoursEndHour: 6, voltaireEnabled: false,
      postmortemsEnabled: false, includeResponseExcerpts: true, maxExcerptChars: 0, preAnswerEnabled: false, lookbackDays: 0, minRecurrence: 1, lookaheadMinutes: 0, maxVoltairePerRun: 0,
      maxPostmortemsPerRun: 0, maxPreAnswersPerRun: 0, minConfidence: "high", recallChatTypes: ["channel", "group", "direct"],
      saveDerivedObservations: false, writeDailyLogNotes: false,
      dailyLogChatTypes: ["workspace", "channel", "group", "direct"], dailyLogCorpora: ["memory", "knowledge", "sessions", "extracted"],
      dailyLogMaxSources: 0, minReinvestigateMinutes: 0, timeoutMs: 1 },
  } };
  const hosted = validate(tuned);
  assert.equal(hosted.ok, true, JSON.stringify(hosted.errors));
  const resolved = resolveConfig(hosted.value).steward;
  assert.deepEqual(resolved.crystals, tuned.steward.crystals, "explicit 0 = unlimited/never values are preserved");
  assert.deepEqual(resolved.overnight, tuned.steward.overnight);
  for (const invalid of [
    { steward: { overnight: { includeResponseExcerpts: "true" } } },
    { steward: { overnight: { maxExcerptChars: -1 } } },
    { steward: { crystals: { extra: true } } },
    { steward: { crystals: { enabled: "true" } } },
    { steward: { crystals: { intervalMinutes: 0 } } },
    { steward: { crystals: { reclusterMinIntervalMinutes: -1 } } },
    { steward: { crystals: { autoRecluster: 1 } } },
    { steward: { crystals: { minClusterSize: 0 } } },
    { steward: { crystals: { minDistinctSources: -1 } } },
    { steward: { crystals: { minClusterWorthiness: 1.1 } } },
    { steward: { crystals: { autoPromoteLtm: 1 } } },
    { steward: { crystals: { maxClustersPerRun: -1 } } },
    { steward: { crystals: { stmStaleAfterMinutes: 1.5 } } },
    { steward: { crystals: { allowedCorpora: "memory" } } },
    { steward: { crystals: { allowedCorpora: [""] } } },
    { steward: { crystals: { timeoutMs: -1 } } },
    { steward: { overnight: { extra: true } } },
    { steward: { overnight: { intervalMinutes: 0 } } },
    { steward: { overnight: { quietHoursStartHour: 22 } } },
    { steward: { overnight: { quietHoursEndHour: 6 } } },
    { steward: { overnight: { quietHoursStartHour: 24, quietHoursEndHour: 6 } } },
    { steward: { overnight: { quietHoursStartHour: 22, quietHoursEndHour: -1 } } },
    { steward: { overnight: { voltaireEnabled: "no" } } },
    { steward: { overnight: { minRecurrence: 0 } } },
    { steward: { overnight: { lookaheadMinutes: -1 } } },
    { steward: { overnight: { maxPreAnswersPerRun: 1.5 } } },
    { steward: { overnight: { minConfidence: "certain" } } },
    { steward: { overnight: { recallChatTypes: ["dm"] } } },
    { steward: { overnight: { writeDailyLogNotes: "true" } } },
    { steward: { overnight: { dailyLogChatTypes: ["dm"] } } },
    { steward: { overnight: { dailyLogChatTypes: "channel" } } },
    { steward: { overnight: { dailyLogCorpora: [""] } } },
    { steward: { overnight: { dailyLogCorpora: "memory" } } },
    { steward: { overnight: { timeoutMs: -1 } } },
    { steward: { overnight: { dailyLogMaxSources: -1 } } },
  ]) {
    assert.equal(validate(invalid).ok, false, JSON.stringify(invalid));
    assert.throws(() => resolveConfig(invalid), /steward/, JSON.stringify(invalid));
  }
});

test("steward.skills is on by default (review-only), mirrors SKILLS_DEFAULTS, and host manifest and runtime resolver agree", async () => {
  const { SKILLS_DEFAULTS } = await import("../src/steward-skills.js");
  const validate = await manifestValidator("unblock-memory:test:steward-skills");
  const host = validate({});
  assert.equal(host.ok, true);
  const skills = resolveConfig(host.value).steward.skills;
  assert.deepEqual(skills, { enabled: true, ...SKILLS_DEFAULTS, allowedCorpora: ["memory", "knowledge"], allowedAudiences: ["workspace"],
    allowedChatTypes: ["workspace", "channel"], autoApplyKinds: ["description_update", "pitfall_patch", "new_skill"] });
  const tuned = { steward: { skills: {
    enabled: false, intervalMinutes: 60, lookbackDays: 0, enableDescriptionOptimizer: false, enablePitfallPatches: false,
    enableNewSkills: false, minSamplesPerSkill: 0, minRecallGainPp: -5, maxFalseActivationPp: 0, maxCriticalRegressions: 2,
    minPositivesEvaluated: 0, minNegativesEvaluated: 0, maxReplayFailureRate: 1, maxDescriptionsPerRun: 0, maxPitfallsPerRun: 0, maxNewSkillsPerRun: 0, maxReplayExamples: 0, replayConcurrency: 0,
    replayTimeoutMs: 5000, replayMinUsefulness: 0.5, minPitfallEvidence: 1, maxEvidencePerSkill: 0, maxEvidenceChars: 0,
    maxSkillBodyChars: 0, maxDescriptionChars: 300, allowedCorpora: ["memory", "sessions", "extracted"], allowedAudiences: ["*"],
    allowedChatTypes: ["workspace", "channel", "group", "direct", "unknown"], newSkillMinHits: 0, newSkillMinBrightness: 0,
    coverageMinOverlap: 1, timeoutMs: 1, autoApplyEnabled: false, autoApplyKinds: ["description_update"], autoApplyMaxPerRun: 0,
  } } };
  const hosted = validate(tuned);
  assert.equal(hosted.ok, true, JSON.stringify(hosted.errors));
  assert.deepEqual(resolveConfig(hosted.value).steward.skills, tuned.steward.skills, "explicit 0 = unlimited values are preserved");
  const maintenanceTuned = { steward: { maintenance: {
    enabled: false, intervalMinutes: 30, maxTasksPerRun: 0, maxTaskAttempts: 0, maxContextChars: 0, timeoutMs: 0, autoAuditQuality: false, auditMaxPagesPerRun: 0,
  } } };
  const maintenanceHosted = validate(maintenanceTuned);
  assert.equal(maintenanceHosted.ok, true, JSON.stringify(maintenanceHosted.errors));
  assert.deepEqual(resolveConfig(maintenanceHosted.value).steward.maintenance, maintenanceTuned.steward.maintenance);
  for (const maxTaskAttempts of [-1, 1.5]) {
    const config = { steward: { maintenance: { maxTaskAttempts } } };
    assert.equal(validate(config).ok, false);
    assert.throws(() => resolveConfig(config), /maxTaskAttempts/u);
  }
  for (const invalid of [
    { extra: true }, { enabled: "true" }, { intervalMinutes: 0 }, { lookbackDays: -1 }, { enableNewSkills: 1 },
    { minRecallGainPp: 101 }, { maxFalseActivationPp: -101 }, { maxDescriptionsPerRun: 1.5 }, { replayConcurrency: -1 },
    { replayMinUsefulness: 1.1 }, { minPitfallEvidence: 0 }, { allowedCorpora: "memory" }, { allowedCorpora: [""] },
    { allowedAudiences: [""] }, { allowedChatTypes: ["dm"] }, { newSkillMinBrightness: 2 }, { coverageMinOverlap: -0.1 },
    { timeoutMs: -1 }, { minPositivesEvaluated: -1 }, { minNegativesEvaluated: 0.5 }, { maxReplayFailureRate: 1.5 },
    { maxReplayFailureRate: -0.1 },
  ]) {
    const config = { steward: { skills: invalid } };
    assert.equal(validate(config).ok, false, JSON.stringify(invalid));
    assert.throws(() => resolveConfig(config), /steward/u, JSON.stringify(invalid));
  }
});

test("fleetCommons is off by default; enabling it admits \"fleet\" in memoryWhisperer.corpora and reserves the corpus name", async () => {
  const validate = await manifestValidator("unblock-memory:test:fleet-commons");
  const host = validate({});
  assert.equal(host.ok, true);
  assert.deepEqual(resolveConfig(host.value).fleetCommons,
    { enabled: false, syncIntervalMinutes: 15, timeoutMs: 10_000, maxEntries: 0, maxFeedBytes: 5 * 1024 * 1024, allowExpired: false });
  const enabled = {
    fleetCommons: { enabled: true, endpoint: "https://fleet.example.test/api/v1/commons", apiKeyFile: "/etc/fleet-token",
      syncIntervalMinutes: 0.5, timeoutMs: 2000, maxEntries: 50, maxFeedBytes: 0, allowExpired: true },
    memoryWhisperer: { enabled: true, corpora: ["memory", "fleet"] },
  };
  const hosted = validate(enabled);
  assert.equal(hosted.ok, true, JSON.stringify(hosted.errors));
  const resolved = resolveConfig(hosted.value);
  assert.deepEqual(resolved.fleetCommons, enabled.fleetCommons);
  assert.deepEqual(resolved.memoryWhisperer.corpora, ["memory", "fleet"]);
  assert.deepEqual(resolveConfig({ fleetCommons: { enabled: true, feedPath: "/srv/fleet/feed.json" } }).fleetCommons.feedPath,
    "/srv/fleet/feed.json");
  // "fleet" is only a whisperer corpus while the feed is enabled (parallel to published "extracted").
  assert.throws(() => resolveConfig({ memoryWhisperer: { enabled: true, corpora: ["memory", "fleet"] } }),
    /may list "fleet" only when fleetCommons\.enabled/u);
  assert.throws(() => resolveConfig({ fleetCommons: { enabled: false, feedPath: "/srv/feed.json" },
    memoryWhisperer: { enabled: true, corpora: ["fleet"] } }), /fleetCommons\.enabled/u);
  assert.throws(() => resolveConfig({ fleetCommons: { enabled: true, feedPath: "/srv/feed.json" },
    corpora: [{ name: "memory", kind: "files", paths: ["MEMORY.md"] }, { name: "fleet", kind: "files", paths: ["fleet"] }] }),
  /reserves the derived corpus name fleet/u);
  const manualOnly = { fleetCommons: { enabled: true, feedPath: "/srv/fleet/feed.json", syncIntervalMinutes: 0, timeoutMs: 0 } };
  assert.equal(validate(manualOnly).ok, true);
  assert.equal(resolveConfig(manualOnly).fleetCommons.syncIntervalMinutes, 0);
  assert.equal(resolveConfig(manualOnly).fleetCommons.timeoutMs, 0);
  for (const invalid of [
    { enabled: true }, { enabled: "yes" }, { extra: true }, { endpoint: "ftp://fleet.example.test" },
    { endpoint: "https://user:pass@fleet.example.test" }, { feedPath: "relative/feed.json" }, { apiKeyFile: "token" },
    { syncIntervalMinutes: -1 }, { timeoutMs: -1 }, { timeoutMs: 1.5 }, { maxEntries: -1 }, { allowExpired: 1 },
    { maxFeedBytes: -1 }, { endpoint: "https://user@fleet.example.test/commons" }, { endpoint: "https://fleet.example.test/a b" },
    { enabled: true, apiKeyFile: "/etc/fleet-token" },
  ]) {
    // Host schema and resolver agree, including "enabled requires endpoint or feedPath".
    assert.throws(() => resolveConfig({ fleetCommons: invalid }), /unblock-memory .*fleetCommons/u, JSON.stringify(invalid));
    assert.equal(validate({ fleetCommons: invalid }).ok, false, JSON.stringify(invalid));
  }
  // `@` is allowed in the endpoint path (never in the authority) by both.
  for (const endpoint of ["https://fleet.example.test/@team/commons", "https://fleet.example.test/commons?scope=@ops"]) {
    const config = { fleetCommons: { enabled: true, endpoint } };
    assert.equal(validate(config).ok, true, endpoint);
    assert.equal(resolveConfig(config).fleetCommons.endpoint, endpoint);
  }
});

test("insideOut, extraction and responseAudit reject an explicit null for every field instead of defaulting", () => {
  const defaults = resolveConfig({});
  for (const section of ["insideOut", "extraction", "responseAudit"] as const) {
    const keys = Object.keys(defaults[section]);
    assert.ok(keys.includes("enabled"), section);
    for (const key of keys) {
      assert.throws(() => resolveConfig({ [section]: { [key]: null } }), new RegExp(section, "u"), `${section}.${key}: null`);
    }
  }
});

test("extractionModel stores validated overrides, normalizes /decisions to /extractions, and stays aligned with manifest schema", async () => {
  const validate = await manifestValidator("unblock-memory:test:extraction-model");
  assert.equal(resolveConfig({}).extractionModel, undefined);
  assert.equal(resolveConfig({ extractionModel: {} }).extractionModel, undefined);

  const normalized = resolveConfig({
    decisionModel: { endpoint: "https://codex.unblocklabs.ai/v1/decisions", model: "openai/gpt-6-luna-decisions" },
    extractionModel: { endpoint: "https://codex.unblocklabs.ai/v1/decisions", model: "liquid/d1.2-ultra", timeoutMs: 8000 },
  });
  assert.deepEqual(normalized.extractionModel, {
    endpoint: "https://codex.unblocklabs.ai/v1/extractions",
    model: "liquid/d1.2-ultra",
    timeoutMs: 8000,
  });

  const literal = resolveConfig({
    extractionModel: { endpoint: "http://127.0.0.1:18820/custom-extract", model: "LiquidAI/d1-2B-MLX-8bit", apiKeyFile: "/tmp/ext.env" },
  });
  assert.deepEqual(literal.extractionModel, {
    endpoint: "http://127.0.0.1:18820/custom-extract",
    model: "LiquidAI/d1-2B-MLX-8bit",
    apiKeyFile: "/tmp/ext.env",
  });
  assert.equal(validate({ extractionModel: literal.extractionModel }).ok, true);

  for (const invalid of [
    { enabled: true },
    { apiKey: "a", apiKeyFile: "/tmp/ext.env" },
    { timeoutMs: 0 },
    { timeoutMs: 60_001 },
    { endpoint: "http://example.com/v1/extractions" },
    { extra: 1 },
  ]) {
    assert.equal(validate({ extractionModel: invalid }).ok, false, JSON.stringify(invalid));
    assert.throws(() => resolveConfig({ extractionModel: invalid }), /extractionModel/u, JSON.stringify(invalid));
  }
  for (const invalid of [
    { endpoint: "https://api.typesafe.ai/v1/systemone" },
    { apiKeyFile: "relative/ext.env" },
    { apiKey: "has space" },
    { endpoint: "https://codex.unblocklabs.ai/v1/extractions", model: "liquid/d1.2-ultra-20261116" },
  ]) {
    assert.throws(() => resolveConfig({ extractionModel: invalid }), /extractionModel/u, JSON.stringify(invalid));
  }
});

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

test("resolveConfig handles deeply frozen inputs across all sections without throwing", () => {
  const frozen = deepFreeze({
    corpora: [{ name: "memory", kind: "files", paths: ["MEMORY.md"] }],
    decisionModel: { enabled: true, endpoint: "https://codex.unblocklabs.ai/v1/decisions", model: "liquid/d1.2-ultra" },
    extractionModel: { endpoint: "https://codex.unblocklabs.ai/v1/extractions", model: "liquid/d1.2-ultra", timeoutMs: 8000 },
    people: { enabled: true },
    peoplePrimer: { enabled: true, corpora: ["memory"] },
    fleetCommons: { enabled: true, feedPath: "/srv/fleet/feed.json" },
    whispererTriggers: { cron: ["safety"], heartbeat: [], subagent: ["skill"] },
    steward: {
      enabled: true,
      maintenance: { enabled: true, maxTaskAttempts: 0, maxTasksPerRun: 0 },
      skills: { enabled: true, allowedCorpora: ["memory", "knowledge"] },
      overnight: { enabled: true, minReinvestigateMinutes: 0 },
    },
  });
  const resolved = resolveConfig(frozen);
  assert.equal(resolved.peoplePrimer.enabled, true);
  assert.equal(resolved.steward.maintenance.maxTaskAttempts, 0);
  assert.equal(resolved.fleetCommons.enabled, true);
});

test("every npm run script referenced in root AGENTS.md exists in package.json", () => {
  const agentsMd = readFileSync(new URL("../AGENTS.md", import.meta.url), "utf8");
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { scripts?: Record<string, string> };
  const matches = [...agentsMd.matchAll(/\bnpm run ([a-z0-9:_-]+)/giu)];
  assert.ok(matches.length > 0, "expected AGENTS.md to reference at least one npm run script");
  for (const [, script] of matches) {
    assert.ok(pkg.scripts && Object.hasOwn(pkg.scripts, script!), `AGENTS.md references unknown script: npm run ${script}`);
  }
});
