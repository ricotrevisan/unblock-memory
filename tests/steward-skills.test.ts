import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { ensureMemoryCrystalsSchema } from "../src/memory-crystals.js";
import { grade } from "./helpers/outcome-signals.js";
import { openRecallLedger } from "../src/recall-ledger.js";
import { applyApprovedProposal, reviewSkillProposal, supersedeSkillProposal, ensureSkillProposalsSchema, listSkillProposals, readSkillDescription, sha256, SkillProposalValidationError, upsertSkillProposal } from "../src/skill-proposals-store.js";
import { ensureOvernightThinkingSchema } from "../src/steward-overnight.js";
import type { StewardCompleteRequest, StewardCompleteResult, StewardRunner } from "../src/steward-runner.js";
import {
  autoApplySkillProposals, replayGateFailure, replaySkillDescription, runStewardSkillsPass, SKILLS_DEFAULTS, SKILLS_WORK_KIND,
  type ReplayExample, type SkillCatalogScorer, type StewardSkillsPassOptions,
} from "../src/steward-skills.js";
import { WorkStore } from "../src/work-store.js";

const AGENT = "main";
const START = Date.parse("2026-11-27T19:00:00Z");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const GATES = { minRecallGainPp: SKILLS_DEFAULTS.minRecallGainPp, maxFalseActivationPp: SKILLS_DEFAULTS.maxFalseActivationPp,
  maxCriticalRegressions: SKILLS_DEFAULTS.maxCriticalRegressions, minPositivesEvaluated: SKILLS_DEFAULTS.minPositivesEvaluated,
  minNegativesEvaluated: SKILLS_DEFAULTS.minNegativesEvaluated, minSamplesEvaluated: SKILLS_DEFAULTS.minSamplesPerSkill,
  maxReplayFailureRate: SKILLS_DEFAULTS.maxReplayFailureRate };
/** Positive-only replays: the recall gates alone, with the negative minimum switched off. */
const RECALL_ONLY = { ...GATES, minNegativesEvaluated: 0 };
const DECISION = { apiKey: "test-key" };

/* ───────────────────────────── Replay gate (pure) ───────────────────────────── */

/** Scorer seam: a description activates exactly for the prompts listed for it. */
function tableScorer(table: Record<string, ReadonlySet<string>>): SkillCatalogScorer & { calls: number } {
  const scorer = async (params: Parameters<SkillCatalogScorer>[0]) => {
    scorer.calls++;
    assert.equal(params.candidates.length, 1, "each replay judgment isolates one candidate");
    const active = table[params.candidates[0]!.description]?.has(params.currentRequest) ?? false;
    return active ? [{ index: 0, score: 0.95 }] : [];
  };
  scorer.calls = 0;
  return scorer;
}

const range = (prefix: string, from: number, to: number) => Array.from({ length: to - from }, (_, i) => `${prefix}${from + i}`);
const examples = (positives: string[], negatives: string[]): ReplayExample[] => [
  ...positives.map(prompt => ({ prompt, label: "positive" as const, source: `open:${prompt}` })),
  ...negatives.map(prompt => ({ prompt, label: "negative" as const, source: `route:${prompt}` })),
];
async function replay(table: Record<string, ReadonlySet<string>>, set: ReplayExample[]) {
  return replaySkillDescription({ skillName: "deploy", baselineDescription: "base", candidateDescription: "cand", examples: set,
    scoreCatalog: tableScorer(table), decision: DECISION, timeoutMs: 1000, minUsefulness: 0.7 });
}

test("replay gate rejects a description that regresses a previously-passing positive", async () => {
  const positives = range("p", 0, 10);
  const { metrics } = await replay({ base: new Set(range("p", 0, 5)), cand: new Set(range("p", 1, 10)) }, examples(positives, []));
  assert.equal(metrics.recallGainPp, 40);
  assert.equal(metrics.criticalRegressions, 1);
  assert.equal(replayGateFailure(metrics, RECALL_ONLY), "critical_regressions");
});

test("replay gate rejects insufficient recall gain (+1pp < +3pp)", async () => {
  const positives = range("p", 0, 100);
  const { metrics } = await replay({ base: new Set(range("p", 0, 50)), cand: new Set(range("p", 0, 51)) }, examples(positives, []));
  assert.equal(metrics.recallGainPp, 1);
  assert.equal(metrics.criticalRegressions, 0);
  assert.equal(replayGateFailure(metrics, RECALL_ONLY), "insufficient_recall_gain");
});

test("replay gate rejects excessive false activations (+5pp > +1pp)", async () => {
  const positives = range("p", 0, 10), negatives = range("n", 0, 20);
  const { metrics } = await replay({ base: new Set(range("p", 0, 5)), cand: new Set([...positives, "n0"]) }, examples(positives, negatives));
  assert.equal(metrics.recallGainPp, 50);
  assert.equal(metrics.falseActivationDeltaPp, 5);
  assert.equal(replayGateFailure(metrics, GATES), "excessive_false_activation");
});

test("replay gate accepts a clean +20pp improvement with zero regressions", async () => {
  const positives = range("p", 0, 10), negatives = range("n", 0, 10);
  const { metrics, judgments, failures } = await replay({ base: new Set(range("p", 0, 6)), cand: new Set(range("p", 0, 8)) },
    examples(positives, negatives));
  assert.deepEqual(metrics, { baselineRecall: 0.6, candidateRecall: 0.8, recallGainPp: 20, baselineFalseActivation: 0,
    candidateFalseActivation: 0, falseActivationDeltaPp: 0, criticalRegressions: 0, samplesEvaluated: 20, positives: 10, negatives: 10,
    examplesFailed: 0 });
  assert.equal(judgments, 40);
  assert.equal(failures, 0);
  assert.equal(replayGateFailure(metrics, GATES), undefined);
  // Gates are configuration, not constants.
  assert.equal(replayGateFailure(metrics, { ...GATES, minRecallGainPp: 25 }), "insufficient_recall_gain");
});

/* ───────────────────────────── Pass fixture ───────────────────────────── */

type Handler = (req: StewardCompleteRequest<unknown>) => unknown;
function fakeRunner(handlers: Record<string, Handler>) {
  const calls: StewardCompleteRequest<unknown>[] = [];
  const runner: Pick<StewardRunner, "complete"> = {
    async complete<T>(req: StewardCompleteRequest<T>): Promise<StewardCompleteResult<T>> {
      calls.push(req as StewardCompleteRequest<unknown>);
      const phase = req.purpose.split(":")[1]!;
      const handler = handlers[phase];
      if (!handler) throw new Error(`unexpected model call ${req.purpose}`);
      return { ok: true, data: handler(req as StewardCompleteRequest<unknown>) as T, usage: { requests: 1, inputTokens: 10 }, backend: "responses_api" };
    },
  };
  return { runner, calls };
}

const DEPLOY = `---\nname: deploy\ndescription: Deploy services to staging\n---\n\n# Deploy\n\n1. Run \`make deploy\`.\n2. Watch the canary.\n`;

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "steward-skills-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const db: DatabaseSync = openRecallLedger(join(root, "memory.sqlite"));
  t.after(() => db.close());
  ensureOvernightThinkingSchema(db);
  ensureMemoryCrystalsSchema(db);
  const workStore = new WorkStore(db);
  const skillPath = join(root, "skills", "deploy", "SKILL.md");
  mkdirSync(join(root, "skills", "deploy"), { recursive: true });
  writeFileSync(skillPath, DEPLOY);
  const catalog = [{ name: "deploy", description: "Deploy services to staging", path: skillPath }];
  let seq = 0;
  const query = (runId: string, prompt: string, chatType: string | null = "channel", at = START - 60 * MINUTE) => {
    db.prepare(`INSERT INTO recall_queries (event_key,created_at_ms,agent_id,source,run_id,session_id,chat_type,vec_query,corpora_json,ranking_mode,outcome)
      VALUES (?,?,?,'whisperer',?,?,?,?,'["memory"]','decision','emitted')`).run(`q${++seq}`, at, AGENT, runId, `s-${runId}`, chatType, prompt);
  };
  const open = (runId: string, path: string, whispered: boolean, at = START - 50 * MINUTE) => {
    db.prepare(`INSERT INTO skill_open_events (created_at_ms,agent_id,session_id,run_id,skill_path,tool_name,was_whispered,was_pinned)
      VALUES (?,?,?,?,?,'read',?,0)`).run(at, AGENT, `s-${runId}`, runId, path, whispered ? 1 : 0);
  };
  const route = (runId: string, eventKey: string, emitted: string[], at = START - 55 * MINUTE) => {
    db.prepare(`INSERT INTO skill_routing_events (event_key,created_at_ms,agent_id,session_id,run_id,mode,candidate_count,emitted_json,fresh_json,scores_json,outcome,chat_type,request_text)
      VALUES (?,?,?,?,?,'direct',1,?,?,'[]','emitted','channel',?)`).run(eventKey, at, AGENT, `s-${runId}`, runId, JSON.stringify(emitted), JSON.stringify(emitted),
        db.prepare("SELECT 1 FROM recall_queries WHERE run_id=?").get(runId) ? null : "Deploy the application");
  };
  const outcome = (id: string, path: string, verdict: "helped" | "hurt", eventKey: string) => {
    const run = String(db.prepare("SELECT run_id FROM skill_routing_events WHERE event_key=?").get(eventKey)?.run_id);
    if (!db.prepare("SELECT 1 FROM skill_open_events WHERE run_id=?").get(run)) open(run,path,true);
    grade(db,id,START - 40 * MINUTE,`s-${run}`,verdict === "hurt" ? "correction" : "success");
  };
  const crystal = (id: string, patch: { title: string; summary: string; corpora: string[]; tier?: "stm" | "ltm"; audience?: string;
    hitCount?: number; brightness?: number }) => {
    db.prepare(`INSERT INTO memory_crystals (id,agent_id,tier,revision,title,summary,audience_key,corpora_json,status,input_digest,brightness,hit_count,created_ms,verified_ms)
      VALUES (?,?,?,1,?,?,?,?,'active',?,?,?,?,?)`).run(id, AGENT, patch.tier ?? "ltm", patch.title, patch.summary, patch.audience ?? "workspace",
      JSON.stringify(patch.corpora), `digest-${id}`, patch.brightness ?? 0.5, patch.hitCount ?? 0, START - 1000, START - 1000);
    patch.corpora.forEach((corpus, ordinal) => db.prepare(`INSERT INTO memory_crystal_members
      (crystal_id,ordinal,corpus,source_path,doc_hash,chunk_pos,chunk_len,quote_sha256) VALUES (?,?,?,?,?,0,10,?)`)
      .run(id, ordinal, corpus, `qmd://${corpus}/${id}-${ordinal}.md`, sha256(`${id}${ordinal}`), sha256(`q${id}${ordinal}`)));
  };
  const live = () => ({ content: readFileSync(skillPath, "utf8"), mtimeMs: statSync(skillPath).mtimeMs });
  const options = (patch: Partial<StewardSkillsPassOptions>): StewardSkillsPassOptions => ({
    agentId: AGENT, owner: "test-owner", responseCohort: "current", workStore, catalog, decision: DECISION, now: () => START, ignoreDueAt: true,
    enableDescriptionOptimizer: false, enablePitfallPatches: false, enableNewSkills: false, ...patch,
  });
  return { root, db, workStore, skillPath, catalog, query, open, route, outcome, crystal, live, options };
}

/** Six release prompts the skill was opened for without a whisper (missed activations), four unrelated prompts. */
function seedMissedActivations(f: ReturnType<typeof fixture>, chatType: string | null = "channel") {
  for (let i = 0; i < 6; i++) {
    f.query(`miss-${i}`, `how do I ship release ${i} to production`, chatType);
    f.open(`miss-${i}`, f.skillPath, false);
  }
  for (let i = 0; i < 4; i++) {
    f.query(`other-${i}`, `summarize the weather report ${i}`, chatType);
    f.open(`other-${i}`, "/elsewhere/weather/SKILL.md", false);
  }
}

/** Keyword scorer: activates when the description shares the triggering keyword with the request. */
const keywordScorer: SkillCatalogScorer = async ({ candidates, currentRequest }) => {
  const description = candidates[0]!.description.toLowerCase(), request = currentRequest.toLowerCase();
  const hit = description.includes("anything") || ["release", "deploy", "weather"].some(word => description.includes(word) && request.includes(word));
  return hit ? [{ index: 0, score: 0.9 }] : [];
};

/* ───────────────────────────── Phase 1 ───────────────────────────── */

test("description optimizer proposes a replay-validated description as pending and never touches SKILL.md", async t => {
  const f = fixture(t);
  seedMissedActivations(f);
  const before = f.live();
  const { runner, calls } = fakeRunner({ description: () => ({ shouldPropose: true,
    description: "Ship a release to production and verify the canary", rationale: "Missed release requests" }) });
  const result = await runStewardSkillsPass(f.options({ runner, scoreCatalog: keywordScorer, enableDescriptionOptimizer: true }));
  assert.equal(result.status, "ok", JSON.stringify(result));
  assert.equal(result.descriptionUpdates, 1);
  assert.equal(result.modelCalls, 1);
  assert.equal(result.replayJudgments, 20);
  const prompt = JSON.parse(calls[0]!.userPrompt) as { missedRequests: string[] };
  assert.equal(prompt.missedRequests.length, 6);

  const [proposal] = listSkillProposals(f.db, { agentId: AGENT });
  assert.equal(proposal?.status, "pending");
  assert.equal(proposal?.kind, "description_update");
  assert.equal(proposal?.baseSha256, sha256(DEPLOY));
  assert.equal(proposal?.baseDescription, "Deploy services to staging");
  assert.equal(readSkillDescription(proposal!.proposedContent), "Ship a release to production and verify the canary");
  assert.deepEqual(proposal?.replayMetrics, { baselineRecall: 0, candidateRecall: 1, recallGainPp: 100, baselineFalseActivation: 0,
    candidateFalseActivation: 0, falseActivationDeltaPp: 0, criticalRegressions: 0, samplesEvaluated: 10, positives: 6, negatives: 4,
    examplesFailed: 0, replayBasis: "query_proxy", routedExamples: 0, proxyExamples: 10 });
  assert.deepEqual(f.live(), before, "the live SKILL.md is never modified by the pass");

  // Same evidence on the next pass: no repeat model call, no duplicate proposal.
  const again = await runStewardSkillsPass(f.options({ runner, scoreCatalog: keywordScorer, enableDescriptionOptimizer: true }));
  assert.equal(again.status, "ok");
  assert.equal(again.modelCalls, 0);
  assert.equal(listSkillProposals(f.db, { agentId: AGENT }).length, 1);
  assert.equal(f.workStore.get(SKILLS_WORK_KIND, AGENT)?.status, "pending");
});

test("description optimizer drops a candidate that fails the replay gate (false activations)", async t => {
  const f = fixture(t);
  seedMissedActivations(f);
  const before = f.live();
  const { runner } = fakeRunner({ description: () => ({ shouldPropose: true, description: "Use for release work and anything else", rationale: "broad" }) });
  const result = await runStewardSkillsPass(f.options({ runner, scoreCatalog: keywordScorer, enableDescriptionOptimizer: true }));
  assert.equal(result.status, "ok");
  assert.equal(result.descriptionUpdates, 0);
  assert.equal(result.rejected[0]?.reason, "excessive_false_activation");
  assert.equal(result.rejected[0]?.replayMetrics?.falseActivationDeltaPp, 100);
  assert.deepEqual(listSkillProposals(f.db, { agentId: AGENT }), []);
  assert.deepEqual(f.live(), before);
});

test("description optimizer needs a replay scorer, minSamplesPerSkill, and allowed chat types", async t => {
  const f = fixture(t);
  seedMissedActivations(f, "direct");
  const { runner, calls } = fakeRunner({ description: () => ({ shouldPropose: true, description: "Ship a release", rationale: "r" }) });
  // No injected scorer and no decision key: the phase is skipped before any model spend.
  const unavailable = await runStewardSkillsPass(f.options({ runner, decision: undefined, enableDescriptionOptimizer: true }));
  assert.deepEqual(unavailable.errors, ["description_update:*:replay_unavailable"]);
  // DM prompts are excluded by default, leaving too few replayable samples.
  const privateByDefault = await runStewardSkillsPass(f.options({ runner, scoreCatalog: keywordScorer, enableDescriptionOptimizer: true }));
  assert.equal(privateByDefault.modelCalls, 0);
  assert.equal(calls.length, 0);
  // A 1:1 node opts DMs in via config.
  const optedIn = await runStewardSkillsPass(f.options({ runner, scoreCatalog: keywordScorer, enableDescriptionOptimizer: true,
    allowedChatTypes: ["workspace", "channel", "direct"] }));
  assert.equal(optedIn.descriptionUpdates, 1);
});

/* ───────────────────────────── Phase 2 ───────────────────────────── */

test("pitfall patches are grounded in hurt outcomes + shortfall postmortems, redacted, and saved as pending", async t => {
  const f = fixture(t);
  f.query("hurt-1", "deploy the billing service");
  f.route("hurt-1", "rk1", [f.skillPath]);
  f.outcome("o1", f.skillPath, "hurt", "rk1");
  f.query("hurt-2", "deploy the auth service");
  f.route("hurt-2", "rk2", [f.skillPath]);
  f.outcome("o2", f.skillPath, "hurt", "rk2");
  f.outcome("o3", f.skillPath, "helped", "rk2");
  f.db.prepare(`INSERT INTO shortfall_postmortems (id,agent_id,outcome_id,evidence_turn_id,subject_kind,subject_id,root_cause,diagnosis,recommended_fix,confidence,analyzed_at_ms)
    VALUES ('p1',?,'episode:current:o1','route:rk1','skill',?,'wrong_skill','Deploy ran before migrations sk-supersecret123456','Document running migrations first','high',?)`)
    .run(AGENT, f.skillPath, START - 30 * MINUTE);
  f.db.prepare(`INSERT INTO shortfall_postmortems VALUES
    ('p2',?,'episode:current:o2','route:rk2','skill',?,'noisy_whisper','Private Thursday','Private Friday','high',?,1)`)
    .run(AGENT, f.skillPath, START);
  // o3 was re-scored `helped`: its earlier shortfall postmortem must not ground a pitfall any more.
  f.db.prepare(`INSERT INTO shortfall_postmortems (id,agent_id,outcome_id,evidence_turn_id,subject_kind,subject_id,root_cause,diagnosis,recommended_fix,confidence,analyzed_at_ms)
    VALUES ('p3',?,'episode:current:o3','route:rk2','skill',?,'wrong_skill','Stale diagnosis','Stale fix','high',?)`)
    .run(AGENT, f.skillPath, START - 20 * MINUTE);
  const before = f.live();
  const { runner, calls } = fakeRunner({ pitfall: req => {
    const { evidence } = JSON.parse(req.userPrompt) as { evidence: Array<{ id: string }> };
    assert.deepEqual(evidence.map(item => item.id).sort(), ["incident:current:o1", "incident:current:o2"]);
    assert.match(req.userPrompt,/Deploy ran before migrations/);
    assert.match(req.userPrompt,/Document running migrations first/);
    assert.match(req.userPrompt,/noisy_whisper/);
    assert.doesNotMatch(req.userPrompt,/Stale diagnosis|Private Thursday|Private Friday/);
    return { shouldPatch: true, rationale: "Two hurt deploys", pitfalls: [
      { text: "Run database migrations before `make deploy`; deploying first breaks the canary.", evidenceIds: ["incident:current:o1", "incident:current:o2"] },
      { text: "Invented pitfall with no evidence", evidenceIds: ["outcome:nope"] },
    ] };
  } });
  const result = await runStewardSkillsPass(f.options({ runner, enablePitfallPatches: true }));
  assert.equal(result.status, "ok", JSON.stringify(result));
  assert.equal(result.pitfallPatches, 1);
  assert.doesNotMatch(calls[0]!.userPrompt, /sk-supersecret/u, "evidence is redacted before the model sees it");
  const [proposal] = listSkillProposals(f.db, { agentId: AGENT, kind: "pitfall_patch" });
  assert.equal(proposal?.status, "pending");
  assert.equal(proposal?.baseSha256, sha256(DEPLOY));
  assert.ok(proposal!.proposedContent.startsWith(DEPLOY.trimEnd()));
  assert.match(proposal!.proposedContent, /## Pitfalls\n\n- Run database migrations before `make deploy`; deploying first breaks the canary\.\n$/u);
  assert.doesNotMatch(proposal!.proposedContent, /Invented pitfall/u);
  assert.deepEqual((proposal!.evidence.evidenceIds as string[]).sort(), ["incident:current:o1", "incident:current:o2"]);
  assert.deepEqual(f.live(), before, "the live SKILL.md is never modified by the pass");
});

test("pitfall patches wait for minPitfallEvidence", async t => {
  const f = fixture(t);
  f.route("hurt-1", "rk1", [f.skillPath]);
  f.outcome("o1", f.skillPath, "hurt", "rk1");
  f.db.prepare("INSERT INTO shortfall_postmortems VALUES ('pm',?,'episode:current:o1','turn','response_episode','o1','other','d','f','high',?,0)").run(AGENT, START);
  const { runner, calls } = fakeRunner({ pitfall: () => ({ shouldPatch: true, rationale: "r", pitfalls: [] }) });
  const result = await runStewardSkillsPass(f.options({ runner, enablePitfallPatches: true }));
  assert.equal(result.modelCalls, 0);
  assert.equal(calls.length, 0);
  const lowered = await runStewardSkillsPass(f.options({ runner, enablePitfallPatches: true, minPitfallEvidence: 1 }));
  assert.equal(lowered.modelCalls, 1);
  assert.equal(lowered.rejected[0]?.reason, "ungrounded");
});

/* ───────────────────────────── Phase 3 ───────────────────────────── */

const RELEASE_DRAFT = (req: StewardCompleteRequest<unknown>) => {
  const { members } = JSON.parse(req.userPrompt) as { members: Array<{ handle: string }> };
  return { shouldDraft: true, name: "invoice-reconciliation", title: "Invoice reconciliation", rationale: "Recurring month-end procedure",
    description: "Reconcile vendor invoices against the ledger at month end", whenToUse: "At month end before closing the books",
    steps: ["Export open invoices", "Match each invoice to a ledger entry", "Flag mismatches to finance"], pitfalls: [],
    citedSources: [members[0]!.handle, "m99", "qmd://memory/invented.md"] };
};

test("new skills are mined from procedural crystals whose corpora are all allowed (sessions excluded by default)", async t => {
  const f = fixture(t);
  f.crystal("c-sessions", { title: "Invoice reconciliation", summary: "Month-end reconcile invoices against the ledger", corpora: ["memory", "sessions"] });
  f.crystal("c-covered", { title: "Deploy services", summary: "Deploy services to staging with make deploy", corpora: ["memory"] });
  f.crystal("c-dim", { title: "Payroll", summary: "Run payroll exports", corpora: ["memory"], tier: "stm", hitCount: 0, brightness: 0.2 });
  const { runner, calls } = fakeRunner({ new_skill: RELEASE_DRAFT });
  const safe = await runStewardSkillsPass(f.options({ runner, enableNewSkills: true }));
  assert.equal(safe.status, "ok");
  assert.equal(calls.length, 0, "sessions-derived, already-covered and dim crystals never reach the model by default");
  assert.equal(safe.newSkills, 0);

  const optedIn = await runStewardSkillsPass(f.options({ runner, enableNewSkills: true, allowedCorpora: ["memory", "knowledge", "sessions"] }));
  assert.equal(optedIn.status, "ok", JSON.stringify(optedIn));
  assert.equal(calls.length, 1);
  assert.equal(optedIn.newSkills, 1);
  const [proposal] = listSkillProposals(f.db, { agentId: AGENT, kind: "new_skill" });
  assert.equal(proposal?.status, "pending");
  assert.equal(proposal?.skillName, "invoice-reconciliation");
  assert.equal(proposal?.skillPath, "invoice-reconciliation/SKILL.md");
  assert.equal(proposal?.baseSha256, null);
  const content = proposal!.proposedContent;
  assert.match(content, /^---\nname: "invoice-reconciliation"\ndescription: "Reconcile vendor invoices against the ledger at month end"\n---\n/u);
  assert.equal(readSkillDescription(content), "Reconcile vendor invoices against the ledger at month end");
  assert.match(content, /## Steps\n\n1\. Export open invoices\n2\. Match each invoice to a ledger entry\n3\. Flag mismatches to finance/u);
  assert.match(content, /## Sources\n\n- `qmd:\/\/memory\/c-sessions-0\.md`\n$/u);
  assert.doesNotMatch(content, /invented/u, "only supplied member sources can be cited");
  assert.deepEqual(proposal!.evidence.corpora, ["memory", "sessions"]);
});

test("new skills honor allowedAudiences and reject invalid or ungrounded drafts", async t => {
  const f = fixture(t);
  f.crystal("c-dm", { title: "Invoice reconciliation", summary: "Month-end reconcile invoices", corpora: ["memory"], audience: "direct:slack:acct:u1" });
  const { runner, calls } = fakeRunner({ new_skill: req => ({ ...RELEASE_DRAFT(req), name: "Bad Name!" }) });
  await runStewardSkillsPass(f.options({ runner, enableNewSkills: true }));
  assert.equal(calls.length, 0, "a DM-audience crystal stays out by default");
  const optedIn = await runStewardSkillsPass(f.options({ runner, enableNewSkills: true, allowedAudiences: ["*"] }));
  assert.equal(calls.length, 1);
  assert.equal(optedIn.rejected[0]?.reason, "invalid_name");
  assert.deepEqual(listSkillProposals(f.db, { agentId: AGENT }), []);
});

/* ───────────────────────────── Whole pass ───────────────────────────── */

test("a full pass with every phase leaves every live SKILL.md byte-for-byte unchanged", async t => {
  const f = fixture(t);
  seedMissedActivations(f);
  f.route("hurt-1", "rk1", [f.skillPath]);
  f.outcome("o1", f.skillPath, "hurt", "rk1");
  f.outcome("o2", f.skillPath, "hurt", "rk1");
  f.crystal("c1", { title: "Invoice reconciliation", summary: "Month-end reconcile invoices against the ledger", corpora: ["knowledge"] });
  const before = f.live();
  const { runner } = fakeRunner({
    description: () => ({ shouldPropose: true, description: "Ship a release to production", rationale: "r" }),
    pitfall: () => ({ shouldPatch: true, rationale: "r", pitfalls: [{ text: "Check migrations first", evidenceIds: ["incident:current:o1","incident:current:o2"] }] }),
    new_skill: RELEASE_DRAFT,
  });
  const result = await runStewardSkillsPass(f.options({ runner, scoreCatalog: keywordScorer,
    enableDescriptionOptimizer: true, enablePitfallPatches: true, enableNewSkills: true }));
  assert.equal(result.status, "ok", JSON.stringify(result));
  assert.deepEqual([result.descriptionUpdates, result.pitfallPatches, result.newSkills], [1, 1, 1]);
  assert.ok(listSkillProposals(f.db, { agentId: AGENT }).every(proposal => proposal.status === "pending"));
  assert.deepEqual(f.live(), before);
  assert.equal(result.usage?.requests, 3 + result.replayJudgments);
});

test("a readable NOTSKILL.md with missed activations is excluded before inference", async t => {
  const f = fixture(t);
  const path = join(f.root, "NOTSKILL.md");
  writeFileSync(path, DEPLOY);
  f.catalog[0]!.path = path;
  seedMissedActivations({ ...f, skillPath: path });
  const { runner, calls } = fakeRunner({ description: decline });
  const result = await runStewardSkillsPass(f.options({ runner, scoreCatalog: keywordScorer, enableDescriptionOptimizer: true }));
  assert.equal(result.status, "ok");
  assert.equal(result.modelCalls, 0);
  assert.equal(calls.length, 0);
});

test("an unsupported proposal schema fails before the first description call", async t => {
  const f = fixture(t);
  seedMissedActivations(f);
  ensureSkillProposalsSchema(f.db);
  f.db.exec("UPDATE memory_schema SET version=999 WHERE component='skill_proposals'");
  const { runner, calls } = fakeRunner({ description: decline });
  const result = await runStewardSkillsPass(f.options({ runner, scoreCatalog: keywordScorer, enableDescriptionOptimizer: true }));
  assert.equal(result.status, "failed");
  assert.match(result.reason, /Unsupported skill_proposals schema version/u);
  assert.equal(result.modelCalls, 0);
  assert.equal(calls.length, 0);
});

test("an invalid draft is rejected at construction and its evidence stays attempted", async t => {
  const f = fixture(t);
  f.route("hurt-1", "rk1", [f.skillPath]);
  f.outcome("o1", f.skillPath, "hurt", "rk1");
  const { runner } = fakeRunner({ pitfall: () => {
    f.catalog[0]!.name = " "; // Invalidate the admitted entry while inference is in flight.
    return { shouldPatch: true, rationale: "r", pitfalls: [{ text: "Check migrations", evidenceIds: ["incident:current:o1"] }] };
  } });
  const options = f.options({ runner, enablePitfallPatches: true, minPitfallEvidence: 1 });
  const result = await runStewardSkillsPass(options);
  assert.equal(result.status, "ok");
  assert.deepEqual(result.rejected, [{ kind: "pitfall_patch", skillName: " ", reason: "invalid_input" }]);
  assert.deepEqual(result.proposals, []);
  f.catalog[0]!.name = "deploy";
  assert.equal((await runStewardSkillsPass(options)).modelCalls, 0);
});

function siblingDrafts(f: ReturnType<typeof fixture>) {
  for (const id of ["one", "two", "three"]) {
    f.crystal(id, { title: `Invoice reconciliation ${id}`, summary: "Month-end accounting steps", corpora: ["memory"] });
  }
  let n = 0;
  const { runner } = fakeRunner({ new_skill: req => ({ ...RELEASE_DRAFT(req), name: `procedure-${++n}` }) });
  return f.options({ runner, enableNewSkills: true, maxNewSkillsPerRun: 0 });
}

test("draft validation after supersession restores the pending row and commits siblings and all attempts", async t => {
  const f = fixture(t);
  const options = siblingDrafts(f);
  const old = upsertSkillProposal(f.db, { agentId: AGENT, kind: "new_skill", skillName: "procedure-2",
    skillPath: "procedure-2/SKILL.md", title: "Original", rationale: "Earlier evidence", proposedContent: "# Original" });
  f.db.function("invalid_draft", () => { throw new SkillProposalValidationError("private draft text"); });
  f.db.exec(`CREATE TEMP TRIGGER invalid_draft AFTER UPDATE OF status ON skill_proposals
    WHEN NEW.status='superseded' BEGIN SELECT invalid_draft(); END`);
  const result = await runStewardSkillsPass(options);
  assert.equal(result.status, "ok", JSON.stringify(result));
  assert.deepEqual(result.errors, ["new_skill:procedure-2:invalid_input"]);
  assert.deepEqual(result.proposals.map(p => p.skillName), ["procedure-1", "procedure-3"]);
  const rows = listSkillProposals(f.db, { agentId: AGENT });
  assert.equal(rows.length, 3);
  assert.equal(rows.find(p => p.id === old.proposal.id)?.status, "pending");
  const repeat = await runStewardSkillsPass(options);
  assert.equal(repeat.status, "ok");
  assert.equal(repeat.modelCalls, 0);
});

test("SQLite failure rolls back sibling proposals and leaves every attempted digest retryable", async t => {
  const f = fixture(t);
  const options = siblingDrafts(f);
  ensureSkillProposalsSchema(f.db);
  f.db.exec(`CREATE TRIGGER fail_insert BEFORE INSERT ON skill_proposals
    WHEN NEW.skill_name='procedure-2' BEGIN SELECT RAISE(ABORT, 'insert failed'); END`);
  const result = await runStewardSkillsPass(options);
  assert.equal(result.status, "failed");
  assert.match(result.reason, /insert failed/u);
  assert.deepEqual(listSkillProposals(f.db, { agentId: AGENT }), []);
  f.db.exec("DROP TRIGGER fail_insert");
  const retry = await runStewardSkillsPass(options);
  assert.equal(retry.status, "ok");
  assert.equal(retry.modelCalls, 3);
  assert.equal(retry.newSkills, 3);
});

test("per-phase caps are configurable and 0 means unlimited", async t => {
  const f = fixture(t);
  for (const id of ["c1", "c2", "c3"]) {
    f.crystal(id, { title: `Procedure ${id} reconciliation`, summary: `Month-end steps for ${id}`, corpora: ["memory"] });
  }
  let n = 0;
  const { runner, calls } = fakeRunner({ new_skill: req => ({ ...RELEASE_DRAFT(req), name: `procedure-${++n}` }) });
  const capped = await runStewardSkillsPass(f.options({ runner, enableNewSkills: true, maxNewSkillsPerRun: 1 }));
  assert.equal(capped.newSkills, 1);
  const unlimited = await runStewardSkillsPass(f.options({ runner, enableNewSkills: true, maxNewSkillsPerRun: 0 }));
  assert.equal(unlimited.newSkills, 2, "the remaining crystals are drafted; the already-drafted one is not re-asked");
  assert.equal(calls.length, 3);
});

test("schedule, abort and validation", async t => {
  const f = fixture(t);
  for (const key of ["maxPassMinutes", "maxConsecutiveFailures"]) {
    await assert.rejects(runStewardSkillsPass(f.options({ [key]: NaN })), RangeError);
  }
  const scheduled = await runStewardSkillsPass(f.options({ ignoreDueAt: false, maxPassMinutes: 0, maxConsecutiveFailures: 0 }));
  assert.equal(scheduled.status, "ok");
  assert.equal(scheduled.nextDueAt, START + SKILLS_DEFAULTS.intervalMinutes * MINUTE);
  const early = await runStewardSkillsPass(f.options({ ignoreDueAt: false }));
  assert.equal(early.status, "not_due");
  const controller = new AbortController();
  controller.abort();
  assert.equal((await runStewardSkillsPass(f.options({ signal: controller.signal }))).status, "aborted");
  await assert.rejects(runStewardSkillsPass(f.options({ maxReplayExamples: -1 })), RangeError);
});

/* ───────────────────────────── Step 4 review fixes ───────────────────────────── */

/** Raw recall_queries row: any source, chat type (or NULL) and session key. */
function rawQuery(f: ReturnType<typeof fixture>, row: { key: string; runId: string; prompt: string; source?: "whisperer" | "tool";
  chatType?: string | null; sessionKey?: string | null; at?: number }) {
  f.db.prepare(`INSERT INTO recall_queries (event_key,created_at_ms,agent_id,source,run_id,session_id,session_key,chat_type,vec_query,corpora_json,ranking_mode,outcome)
    VALUES (?,?,?,?,?,?,?,?,?,'["memory"]','decision','emitted')`).run(row.key, row.at ?? START - 60 * MINUTE, AGENT, row.source ?? "whisperer",
    row.runId, `s-${row.runId}`, row.sessionKey ?? null, row.chatType === undefined ? "channel" : row.chatType, row.prompt);
}

const decline = () => ({ shouldPropose: false, description: "", rationale: "no" });

test("replay prompts are redacted and bounded before both the drafter and the replay scorer see them", async t => {
  const f = fixture(t);
  for (let i = 0; i < 6; i++) {
    f.query(`miss-${i}`, `ship release ${i} using sk-livesecret${i}abcdefghijkl and token: hunter2 ${"padding ".repeat(80)}`);
    f.open(`miss-${i}`, f.skillPath, false);
  }
  for (let i = 0; i < 4; i++) { f.query(`other-${i}`, `summarize the weather report ${i}`); f.open(`other-${i}`, "/elsewhere/weather/SKILL.md", false); }
  const requests: string[] = [];
  const scorer: SkillCatalogScorer = async params => { requests.push(params.currentRequest); return keywordScorer(params); };
  const { runner, calls } = fakeRunner({ description: () => ({ shouldPropose: true, description: "Ship a release to production", rationale: "r" }) });
  const result = await runStewardSkillsPass(f.options({ runner, scoreCatalog: scorer, enableDescriptionOptimizer: true, maxEvidenceChars: 80 }));
  assert.equal(result.status, "ok", JSON.stringify(result));
  assert.ok(requests.length > 0);
  for (const text of [...requests, calls[0]!.userPrompt]) {
    assert.doesNotMatch(text, /sk-livesecret|hunter2/u, "secrets never reach the drafter or the scorer");
  }
  assert.ok(requests.every(request => request.length <= 81), "every replayed prompt is bounded by maxEvidenceChars");
  const { missedRequests } = JSON.parse(calls[0]!.userPrompt) as { missedRequests: string[] };
  assert.ok(missedRequests.every(request => request.length <= 81 && request.includes("[redacted]")));
});

test("a hurt outcome is never a positive, even when the skill was opened in that same run", async t => {
  const f = fixture(t);
  seedMissedActivations(f);
  f.query("hurt-run", "release the hotfix straight to production");
  f.route("hurt-run", "rk-hurt", [f.skillPath]);
  f.open("hurt-run", f.skillPath, false);
  f.outcome("o-hurt", f.skillPath, "hurt", "rk-hurt");
  const { runner, calls } = fakeRunner({ description: () => ({ shouldPropose: true, description: "Ship a release to production", rationale: "r" }) });
  const result = await runStewardSkillsPass(f.options({ runner, scoreCatalog: keywordScorer, enableDescriptionOptimizer: true }));
  const prompt = JSON.parse(calls[0]!.userPrompt) as { missedRequests: string[]; falseActivations: string[] };
  assert.equal(prompt.missedRequests.length, 6, "the hurt run is not a missed activation");
  assert.deepEqual(prompt.falseActivations, ["release the hotfix straight to production"]);
  const metrics = result.rejected[0]?.replayMetrics;
  assert.deepEqual([metrics?.positives, metrics?.negatives], [6, 5], "the hurt prompt is replayed as a negative");
  assert.equal(result.rejected[0]?.reason, "excessive_false_activation", "routing the hurt prompt again counts against the candidate");
});

test("the replay gate is indeterminate, never vacuously passing, without enough evaluated positives, negatives or samples", async () => {
  const positivesOnly = (await replay({ base: new Set(), cand: new Set(range("p", 0, 6)) }, examples(range("p", 0, 6), []))).metrics;
  assert.equal(replayGateFailure(positivesOnly, GATES), "indeterminate:insufficient_negatives");
  const negativesOnly = (await replay({ base: new Set(), cand: new Set() }, examples([], range("n", 0, 6)))).metrics;
  assert.equal(replayGateFailure(negativesOnly, { ...GATES, minRecallGainPp: -100 }), "indeterminate:insufficient_positives");
  const tiny = (await replay({ base: new Set(), cand: new Set(["p0"]) }, examples(["p0"], ["n0"]))).metrics;
  assert.equal(replayGateFailure(tiny, GATES), "indeterminate:insufficient_samples");
  assert.equal(replayGateFailure(tiny, { ...GATES, minSamplesEvaluated: 0 }), undefined, "every minimum is configurable");
});

test("a pass with no replayable negatives proposes nothing (no vacuous false-activation pass)", async t => {
  const f = fixture(t);
  for (let i = 0; i < 6; i++) { f.query(`miss-${i}`, `how do I ship release ${i}`); f.open(`miss-${i}`, f.skillPath, false); }
  const { runner } = fakeRunner({ description: () => ({ shouldPropose: true, description: "Ship a release to production", rationale: "r" }) });
  const result = await runStewardSkillsPass(f.options({ runner, scoreCatalog: keywordScorer, enableDescriptionOptimizer: true }));
  assert.equal(result.descriptionUpdates, 0);
  assert.equal(result.rejected[0]?.reason, "indeterminate:insufficient_negatives");
});

test("a scorer outage is indeterminate and leaves the watermark unattempted, so the next pass retries", async t => {
  const f = fixture(t);
  seedMissedActivations(f);
  const { runner, calls } = fakeRunner({ description: () => ({ shouldPropose: true, description: "Ship a release to production", rationale: "r" }) });
  const outage: SkillCatalogScorer = async () => { throw new Error("503 from the decision model"); };
  const down = await runStewardSkillsPass(f.options({ runner, scoreCatalog: outage, enableDescriptionOptimizer: true, replayConcurrency: 1, maxConsecutiveFailures: 2 }));
  assert.equal(down.status, "ok");
  assert.equal(down.rejected[0]?.reason, "indeterminate:interrupted");
  assert.equal(down.replayJudgments, 2);
  assert.equal(down.usage?.requests, 3);
  assert.equal(down.rejected[0]?.replayMetrics?.examplesFailed, 10);
  assert.deepEqual(listSkillProposals(f.db, { agentId: AGENT }), []);
  const recovered = await runStewardSkillsPass(f.options({ runner, scoreCatalog: keywordScorer, enableDescriptionOptimizer: true }));
  assert.equal(calls.length, 1, "a scorer outage preserves the paid draft");
  assert.equal(recovered.replayJudgments, 20, "failed judgments are retried");
  assert.equal(recovered.descriptionUpdates, 1);
  // A partial outage under maxReplayFailureRate still decides; above it, it is indeterminate.
  let n = 0;
  const flaky: SkillCatalogScorer = async params => { if (++n % 4 === 0) throw new Error("flaky"); return keywordScorer(params); };
  const metrics = (await replaySkillDescription({ skillName: "deploy", baselineDescription: "Deploy services", candidateDescription: "Ship a release",
    examples: examples(range("release ", 0, 10), range("weather ", 0, 10)), scoreCatalog: flaky, decision: DECISION, timeoutMs: 1000,
    minUsefulness: 0.7, concurrency: 1 })).metrics;
  assert.ok(metrics.examplesFailed! > 0);
  assert.equal(replayGateFailure(metrics, { ...GATES, maxReplayFailureRate: 1 }), undefined);
  assert.equal(replayGateFailure(metrics, { ...GATES, maxReplayFailureRate: 0 }), "indeterminate:scorer_failures");
});

test("description digests cover each skill's own evidence, so new unrelated prompts never starve lower-ranked skills", async t => {
  const f = fixture(t);
  seedMissedActivations(f);
  const rollback = join(f.root, "skills", "rollback", "SKILL.md");
  mkdirSync(join(f.root, "skills", "rollback"), { recursive: true });
  writeFileSync(rollback, "---\nname: rollback\ndescription: Roll back releases\n---\n\n# Rollback\n");
  for (let i = 0; i < 5; i++) { f.query(`rb-${i}`, `undo deploy ${i}`); f.open(`rb-${i}`, rollback, false); }
  const catalog = [...f.catalog, { name: "rollback", description: "Roll back releases", path: rollback }];
  const drafted: string[] = [];
  const { runner } = fakeRunner({ description: req => { drafted.push((JSON.parse(req.userPrompt) as { skill: { name: string } }).skill.name); return decline(); } });
  const pass = () => runStewardSkillsPass(f.options({ runner, catalog, scoreCatalog: keywordScorer, enableDescriptionOptimizer: true,
    maxDescriptionsPerRun: 1 }));
  await pass();
  assert.deepEqual(drafted, ["deploy"], "the top-ranked skill goes first");
  // A brand-new unrelated prompt changes the shared negative pool, not either skill's own evidence.
  f.query("new-other", "plan the team offsite");
  f.open("new-other", "/elsewhere/offsite/SKILL.md", false);
  await pass();
  assert.deepEqual(drafted, ["deploy", "rollback"], "the next pass reaches the lower-ranked skill");
  await pass();
  assert.deepEqual(drafted, ["deploy", "rollback"], "nothing is re-asked without new evidence of its own");
});

test("each pass loads replay prompts in a bounded number of grouped ledger reads as runs grow (no per-run N+1)", async t => {
  /** One pass over `extraMisses` more missed-activation runs: its ledger reads and the requests the drafter was shown. */
  const measure = async (extraMisses: number) => {
    const f = fixture(t);
    seedMissedActivations(f);
    const missed = Array.from({ length: 6 }, (_, i) => `how do I ship release ${i} to production`);
    for (let i = 0; i < extraMisses; i++) {
      missed.push(`how do I ship hotfix ${i} to production`);
      f.query(`more-${i}`, missed.at(-1)!);
      f.open(`more-${i}`, f.skillPath, false);
    }
    f.route("hurt-1", "rk1", [f.skillPath]);
    f.outcome("o1", f.skillPath, "hurt", "rk1");
    f.outcome("o2", f.skillPath, "hurt", "rk1");
    const prepare = f.db.prepare.bind(f.db);
    // Count executions (not just prepares) of every statement reading recall_queries: a per-run `.get()` on one prepared
    // statement is still N+1.
    const executions: string[] = [];
    Object.assign(f.db, { prepare: (sql: string) => {
      const statement = prepare(sql);
      if (!/\bFROM\s+recall_queries\b/u.test(sql)) return statement;
      for (const method of ["get", "all", "iterate"] as const) {
        const original = statement[method].bind(statement) as (...args: unknown[]) => unknown;
        Object.assign(statement, { [method]: (...args: unknown[]) => { executions.push(sql); return original(...args); } });
      }
      return statement;
    } });
    t.after(() => { Object.assign(f.db, { prepare }); });
    const { runner, calls } = fakeRunner({ description: decline,
      pitfall: () => ({ shouldPatch: false, rationale: "r", pitfalls: [] }) });
    const result = await runStewardSkillsPass(f.options({ runner, scoreCatalog: keywordScorer, enableDescriptionOptimizer: true,
      enablePitfallPatches: true }));
    assert.equal(result.modelCalls, 2);
    const description = calls.find(call => call.purpose.endsWith(":description"))!;
    const shown = (JSON.parse(description.userPrompt) as { missedRequests: string[] }).missedRequests;
    assert.deepEqual([...shown].sort(), [...missed].sort(), "every missed run's own prompt is replayed to the drafter");
    return executions;
  };
  const small = await measure(0), grown = await measure(6);
  // One grouped read per ledger plus a single clock scan: the recall_queries pass, plus the routing pass whose candidate-run subquery names
  // recall_queries too. Each runs exactly once, never once per run, whatever the number of runs.
  for (const executions of [small, grown]) {
    assert.equal(executions.length, 3, executions.join("\n---\n"));
    assert.equal(new Set(executions).size, 3, "no statement is re-executed per run");
    assert.deepEqual(executions.map(sql => /\bFROM\s+(recall_queries|skill_routing_events)\s+WHERE\b/u.exec(sql)?.[1]),
      ["recall_queries", "skill_routing_events", "recall_queries"]);
  }
  assert.equal(grown.length, small.length, "doubling the missed runs adds no ledger read");
});

test("rows without a chat_type infer it from the session key; untyped keys stay unknown (excluded by default)", async t => {
  const f = fixture(t);
  const seed = (sessionKey: string | null, prefix: string) => {
    for (let i = 0; i < 6; i++) {
      rawQuery(f, { key: `${prefix}-q${i}`, runId: `${prefix}-${i}`, prompt: `ship release ${prefix} ${i}`, chatType: null, sessionKey });
      f.open(`${prefix}-${i}`, f.skillPath, false);
    }
    for (let i = 0; i < 4; i++) {
      rawQuery(f, { key: `${prefix}-w${i}`, runId: `${prefix}-w${i}`, prompt: `weather ${prefix} ${i}`, chatType: null, sessionKey });
      f.open(`${prefix}-w${i}`, "/elsewhere/weather/SKILL.md", false);
    }
  };
  seed(null, "untyped");
  const { runner, calls } = fakeRunner({ description: decline });
  await runStewardSkillsPass(f.options({ runner, scoreCatalog: keywordScorer, enableDescriptionOptimizer: true }));
  assert.equal(calls.length, 0, "no chat type and no session key = unknown, which is not allowed by default");
  seed("agent:main:slack:channel:c123", "channel");
  await runStewardSkillsPass(f.options({ runner, scoreCatalog: keywordScorer, enableDescriptionOptimizer: true }));
  const { missedRequests } = JSON.parse(calls[0]!.userPrompt) as { missedRequests: string[] };
  assert.ok(missedRequests.length === 6 && missedRequests.every(request => request.includes("channel")));
  seed("agent:main:main", "dm");
  await runStewardSkillsPass(f.options({ runner, scoreCatalog: keywordScorer, enableDescriptionOptimizer: true, lookbackDays: 0 }));
  assert.ok(calls.every(call => !call.userPrompt.includes("release dm")), "the untyped main session infers direct, excluded by default");
});

test("stale STM crystals are skipped in new-skill mining; fresh STM and LTM crystals still qualify", async t => {
  const f = fixture(t);
  f.crystal("c-stale", { title: "Invoice reconciliation", summary: "Month-end reconcile invoices", corpora: ["memory"], tier: "stm", hitCount: 9 });
  f.db.prepare("UPDATE memory_crystals SET stale_after_ms=? WHERE id='c-stale'").run(START);
  const { runner, calls } = fakeRunner({ new_skill: RELEASE_DRAFT });
  await runStewardSkillsPass(f.options({ runner, enableNewSkills: true }));
  assert.equal(calls.length, 0, "a crystal whose stale_after_ms has passed never reaches the model");
  f.db.prepare("UPDATE memory_crystals SET stale_after_ms=? WHERE id='c-stale'").run(START + 1);
  const fresh = await runStewardSkillsPass(f.options({ runner, enableNewSkills: true }));
  assert.equal(calls.length, 1);
  assert.equal(fresh.newSkills, 1);
});

test("catalog skills outside the configured skills sources are skipped before any model spend", async t => {
  const f = fixture(t);
  seedMissedActivations(f);
  mkdirSync(join(f.root, "other-skills"));
  const { runner, calls } = fakeRunner({ description: decline });
  const outside = await runStewardSkillsPass(f.options({ runner, scoreCatalog: keywordScorer, enableDescriptionOptimizer: true,
    allowedSkillSources: [{ root: join(f.root, "other-skills"), pattern: "**/SKILL.md" }] }));
  assert.equal(calls.length, 0);
  assert.deepEqual(outside.errors, ["catalog:deploy:outside_skill_sources"]);
  await runStewardSkillsPass(f.options({ runner, scoreCatalog: keywordScorer, enableDescriptionOptimizer: true,
    allowedSkillSources: [{ root: join(f.root, "skills"), pattern: "**/SKILL.md" }] }));
  assert.equal(calls.length, 1, "inside its source, the same skill is considered");
});

test("pitfall evidence carries the failing turn's bounded, redacted query context, and only from allowed chat types", async t => {
  const f = fixture(t);
  rawQuery(f, { key: "h1", runId: "hurt-1", prompt: "deploy billing with sk-billingsecret123456" });
  rawQuery(f, { key: "h1-tool", runId: "hurt-1", prompt: "billing migration order password=letmein", source: "tool", at: START - 59 * MINUTE });
  f.route("hurt-1", "rk1", [f.skillPath]);
  f.outcome("o1", f.skillPath, "hurt", "rk1");
  rawQuery(f, { key: "h2", runId: "hurt-2", prompt: "private dm deploy question", chatType: "direct" });
  f.route("hurt-2", "rk2", [f.skillPath]);
  f.outcome("o2", f.skillPath, "hurt", "rk2");
  let evidence: Array<{ id: string; text: string }> = [];
  const { runner } = fakeRunner({ pitfall: req => {
    ({ evidence } = JSON.parse(req.userPrompt) as { evidence: Array<{ id: string; text: string }> });
    return { shouldPatch: false, rationale: "r", pitfalls: [] };
  } });
  await runStewardSkillsPass(f.options({ runner, enablePitfallPatches: true, minPitfallEvidence: 1, maxEvidenceChars: 400 }));
  const byId = Object.fromEntries(evidence.map(item => [item.id, JSON.parse(item.text.replace(/…$/u, "")) as Record<string, unknown>]));
  assert.equal(byId["incident:current:o1"]?.request, "deploy billing with [redacted]");
  assert.deepEqual(byId["incident:current:o1"]?.turnQueries, ["billing migration order password=[redacted]"]);
  assert.equal(byId["incident:current:o2"]?.request, undefined, "a DM turn is never quoted under the default allowedChatTypes");
  assert.doesNotMatch(JSON.stringify(evidence), /sk-billingsecret|letmein|private dm/u);
  assert.ok(evidence.every(item => item.text.length <= 401));
});

/* ───────────────────────────── Round 1 review fixes ───────────────────────────── */

const SHIP = "Ship a release to production and verify the canary";
const shipDraft = () => ({ shouldPropose: true, description: SHIP, rationale: "Missed release requests" });
/** A scorer seam that records every request and description it judged. */
function recordingScorer(inner: SkillCatalogScorer = keywordScorer) {
  const seen: Array<{ request: string; description: string }> = [];
  const scorer: SkillCatalogScorer = async params => {
    seen.push({ request: params.currentRequest, description: params.candidates[0]!.description });
    return inner(params);
  };
  return { scorer, seen };
}

test("a textless recall row in a disallowed chat type (a skipped whisperer gate) still blocks its whole run", async t => {
  const f = fixture(t);
  seedMissedActivations(f);
  // The whisperer skipped these DM turns (no query text), but the same runs also carry channel-tagged rows.
  for (const runId of ["miss-0"]) {
    f.db.prepare(`INSERT INTO recall_queries (event_key,created_at_ms,agent_id,source,run_id,session_id,chat_type,corpora_json,ranking_mode,outcome)
      VALUES (?,?,?,'whisperer',?,?,'direct','["memory"]','decision','skipped')`).run(`skip-${runId}`, START - 59 * MINUTE, AGENT, runId, `s-${runId}`);
  }
  const { runner, calls } = fakeRunner({ description: shipDraft });
  const { scorer, seen } = recordingScorer();
  const result = await runStewardSkillsPass(f.options({ runner, scoreCatalog: scorer, enableDescriptionOptimizer: true }));
  assert.equal(calls.length, 1, JSON.stringify(result));
  const prompt = JSON.parse(calls[0]!.userPrompt) as { missedRequests: string[] };
  assert.deepEqual(prompt.missedRequests.filter(text => /release 0 /u.test(text)), [], "a blocked run never reaches the drafter");
  assert.equal(prompt.missedRequests.length, 5);
  assert.ok(seen.length && seen.every(({ request }) => !/release 0 /u.test(request)), "nor the replay scorer");
});

test("replay prefers the routed request recorded on skill_routing_events and labels its basis", async t => {
  const f = fixture(t);
  seedMissedActivations(f);
  let seq = 0;
  const routed = (runId: string, text: string, chatType: string | null = null) => f.db.prepare(`INSERT INTO skill_routing_events
    (event_key,created_at_ms,agent_id,session_id,run_id,mode,candidate_count,emitted_json,scores_json,outcome,request_text,chat_type)
    VALUES (?,?,?,?,?,'direct',1,'[]','[]','rejected',?,?)`).run(`routed-${++seq}`, START - 58 * MINUTE, AGENT, `s-${runId}`, runId, text, chatType);
  for (let i = 0; i < 6; i++) routed(`miss-${i}`, `please ship release ${i} to prod, routed text`);
  for (let i = 0; i < 4; i++) routed(`other-${i}`, `weather digest ${i}, routed text`);
  // A routing row tagged with a disallowed chat type blocks its run even though its recall rows say "channel".
  routed("miss-5", "duplicate routed row from a DM", "direct");
  const { runner, calls } = fakeRunner({ description: shipDraft });
  const { scorer, seen } = recordingScorer();
  const result = await runStewardSkillsPass(f.options({ runner, scoreCatalog: scorer, enableDescriptionOptimizer: true }));
  assert.equal(result.status, "ok", JSON.stringify(result));
  const prompt = JSON.parse(calls[0]!.userPrompt) as { missedRequests: string[] };
  assert.ok(prompt.missedRequests.length === 5 && prompt.missedRequests.every(text => text.endsWith("routed text")), JSON.stringify(prompt));
  assert.ok(seen.length && seen.every(({ request }) => request.endsWith("routed text")), "the scorer replays exactly what routing saw");
  assert.ok(seen.every(({ request }) => !request.includes("release 5")));
  const [proposal] = listSkillProposals(f.db, { agentId: AGENT });
  assert.equal(proposal?.replayMetrics?.replayBasis, "routed_request");
  assert.equal(proposal?.replayMetrics?.routedExamples, 9);
  assert.equal(proposal?.replayMetrics?.proxyExamples, 0);
});

test("a textless DM-tagged routing row (no recorded request) still vetoes its whole run", async t => {
  const f = fixture(t);
  seedMissedActivations(f);
  // The run's recall row says "channel", but routing saw a DM turn whose request text was never recorded.
  f.db.prepare(`INSERT INTO skill_routing_events
    (event_key,created_at_ms,agent_id,session_id,run_id,mode,candidate_count,emitted_json,scores_json,outcome,request_text,chat_type)
    VALUES ('textless-dm',?,?,'s-miss-0','miss-0','direct',1,'[]','[]','rejected',NULL,'direct')`).run(START - 58 * MINUTE, AGENT);
  const { runner, calls } = fakeRunner({ description: shipDraft });
  const { scorer, seen } = recordingScorer();
  const result = await runStewardSkillsPass(f.options({ runner, scoreCatalog: scorer, enableDescriptionOptimizer: true }));
  assert.equal(calls.length, 1, JSON.stringify(result));
  const prompt = JSON.parse(calls[0]!.userPrompt) as { missedRequests: string[] };
  assert.deepEqual(prompt.missedRequests.filter(text => /release 0 /u.test(text)), [], "the vetoed run never reaches the drafter");
  assert.equal(prompt.missedRequests.length, 5);
  assert.ok(seen.length && seen.every(({ request }) => !/release 0 /u.test(request)), "nor the replay scorer");
});

test("a textless DM routing row just BEFORE the lookback cutoff still vetoes its run's in-window channel rows", async t => {
  const f = fixture(t);
  seedMissedActivations(f);
  // miss-0 also issued a channel tool query inside the window, but the same run's routing saw a DM turn one minute before
  // the cutoff: the run is a candidate (it has in-window rows), so EVERY retained row of it counts toward the veto.
  f.db.prepare(`INSERT INTO recall_queries (event_key,created_at_ms,agent_id,source,run_id,session_id,chat_type,vec_query,corpora_json,ranking_mode,outcome)
    VALUES ('tool-miss-0',?,?,'tool','miss-0','s-miss-0','channel','ship release 0 tool lookup','["memory"]','decision','emitted')`)
    .run(START - 59 * MINUTE, AGENT);
  f.db.prepare(`INSERT INTO skill_routing_events
    (event_key,created_at_ms,agent_id,session_id,run_id,mode,candidate_count,emitted_json,scores_json,outcome,request_text,chat_type)
    VALUES ('pre-cutoff-dm',?,?,'s-miss-0','miss-0','direct',1,'[]','[]','rejected',NULL,'direct')`).run(START - DAY - MINUTE, AGENT);
  const { runner, calls } = fakeRunner({ description: shipDraft });
  const { scorer, seen } = recordingScorer();
  const result = await runStewardSkillsPass(f.options({ runner, scoreCatalog: scorer, enableDescriptionOptimizer: true, lookbackDays: 1 }));
  assert.equal(calls.length, 1, JSON.stringify(result));
  const prompt = JSON.parse(calls[0]!.userPrompt) as { missedRequests: string[] };
  assert.deepEqual(prompt.missedRequests.filter(text => /release 0 /u.test(text)), [], "the vetoed run never reaches the drafter");
  assert.equal(prompt.missedRequests.length, 5);
  assert.ok(seen.length && seen.every(({ request }) => !/release 0 /u.test(request)), "nor the replay scorer");
});

test("replayBasis follows the selected exposure's own source, never a prompt-text match against another run", async t => {
  const f = fixture(t);
  seedMissedActivations(f);
  // An OLDER run routed the exact text that miss-0 only issued as a recall query: the newest exposure (miss-0, a query
  // proxy) is the one selected, so its example must be labelled `query_proxy`, not `routed_request`.
  f.db.prepare(`INSERT INTO skill_routing_events
    (event_key,created_at_ms,agent_id,session_id,run_id,mode,candidate_count,emitted_json,scores_json,outcome,request_text,chat_type)
    VALUES ('older-routed',?,?,'s-older','older','direct',1,'[]','[]','rejected',?,'channel')`)
    .run(START - 70 * MINUTE, AGENT, "how do I ship release 0 to production");
  f.open("older", f.skillPath, false, START - 65 * MINUTE);
  const { runner } = fakeRunner({ description: shipDraft });
  const result = await runStewardSkillsPass(f.options({ runner, scoreCatalog: keywordScorer, enableDescriptionOptimizer: true }));
  assert.equal(result.status, "ok", JSON.stringify(result));
  const [proposal] = listSkillProposals(f.db, { agentId: AGENT });
  assert.equal(proposal?.replayMetrics?.replayBasis, "query_proxy");
  assert.equal(proposal?.replayMetrics?.routedExamples, 0);
  assert.equal(proposal?.replayMetrics?.proxyExamples, 10);
});

test("too few replay examples is detected before any model spend and is not watermarked, so it re-evaluates later", async t => {
  const f = fixture(t);
  for (let i = 0; i < 6; i++) {
    f.query(`miss-${i}`, `how do I ship release ${i} to production`);
    f.open(`miss-${i}`, f.skillPath, false);
  }
  const { runner, calls } = fakeRunner({ description: shipDraft });
  const first = await runStewardSkillsPass(f.options({ runner, scoreCatalog: keywordScorer, enableDescriptionOptimizer: true }));
  assert.equal(first.status, "ok");
  assert.equal(calls.length, 0, "no negatives: the draft call is never made");
  assert.equal(first.replayJudgments, 0);
  assert.deepEqual(first.rejected.map(entry => entry.reason), ["indeterminate:insufficient_negatives"]);
  // Negatives arrive later; the skill's own evidence (and so its digest) is unchanged, yet it is evaluated now.
  for (let i = 0; i < 4; i++) {
    f.query(`other-${i}`, `summarize the weather report ${i}`);
    f.open(`other-${i}`, "/elsewhere/weather/SKILL.md", false);
  }
  const second = await runStewardSkillsPass(f.options({ runner, scoreCatalog: keywordScorer, enableDescriptionOptimizer: true }));
  assert.equal(second.status, "ok", JSON.stringify(second));
  assert.equal(calls.length, 1);
  assert.equal(second.descriptionUpdates, 1);
});

test("replayConcurrency bounds individual scoreCatalog judgments (1 = strictly one in flight)", async () => {
  const set = examples(range("p", 0, 6), range("n", 0, 6));
  for (const [concurrency, peakAllowed] of [[1, 1], [3, 3], [0, set.length * 2]] as const) {
    let active = 0, peak = 0;
    const scorer: SkillCatalogScorer = async () => {
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setTimeout(resolve, 2));
      active--;
      return [];
    };
    const outcome = await replaySkillDescription({ skillName: "deploy", baselineDescription: "base", candidateDescription: "cand",
      examples: set, scoreCatalog: scorer, decision: DECISION, timeoutMs: 1000, minUsefulness: 0.7, concurrency });
    assert.equal(outcome.judgments, set.length * 2);
    assert.equal(peak, peakAllowed, `concurrency ${concurrency}`);
  }
});

test("descriptions and crystal summaries are redacted and bounded before any model; crystal members are opaque handles", async t => {
  const f = fixture(t);
  seedMissedActivations(f);
  const secretDescription = "Deploy services to staging with api_key=sk-supersecret123456 and then verify every canary carefully";
  const catalog = [{ ...f.catalog[0]!, description: secretDescription }];
  f.crystal("c-proc", { title: "Invoice reconciliation", corpora: ["memory"],
    summary: `Month-end reconcile invoices; password=hunter2hunter2 ${"long detail ".repeat(50)}` });
  f.db.exec(`INSERT INTO memory_crystal_members (crystal_id,ordinal,corpus,source_path,doc_hash,chunk_pos,chunk_len,quote_sha256,cited)
    SELECT crystal_id,1,corpus,'qmd://memory/context-only.md',doc_hash,chunk_pos,chunk_len,quote_sha256,0
    FROM memory_crystal_members WHERE crystal_id='c-proc'`);
  const { runner, calls } = fakeRunner({ description: shipDraft, new_skill: RELEASE_DRAFT });
  const { scorer, seen } = recordingScorer();
  const result = await runStewardSkillsPass(f.options({ runner, catalog, scoreCatalog: scorer, enableDescriptionOptimizer: true,
    enableNewSkills: true, maxDescriptionChars: 60, maxEvidenceChars: 80 }));
  assert.equal(result.status, "ok", JSON.stringify(result));
  const description = calls.find(call => call.purpose.endsWith(":description"))!;
  const drafted = JSON.parse(description.userPrompt) as { skill: { currentDescription: string } };
  assert.doesNotMatch(drafted.skill.currentDescription, /sk-supersecret/u);
  assert.ok(drafted.skill.currentDescription.length <= 61, drafted.skill.currentDescription);
  const baselines = seen.filter(({ description: text }) => text !== SHIP);
  assert.ok(baselines.length && baselines.every(({ description: text }) => !text.includes("sk-supersecret") && text.length <= 61),
    "the replay baseline is redacted and bounded too");

  const mined = calls.find(call => call.purpose.endsWith(":new_skill"))!;
  const payload = JSON.parse(mined.userPrompt) as { crystal: { summary: string }; members: Array<Record<string, unknown>>;
    existingSkills: Array<{ description: string }> };
  assert.doesNotMatch(payload.crystal.summary, /hunter2/u);
  assert.ok(payload.crystal.summary.length <= 81, `summary bounded: ${payload.crystal.summary.length}`);
  assert.deepEqual(payload.members, [{ handle: "m1", corpus: "memory" }]);
  assert.doesNotMatch(mined.userPrompt, /qmd:\/\//u, "raw member paths never reach the model");
  assert.ok(payload.existingSkills.every(skill => !skill.description.includes("sk-supersecret")));
  const [proposal] = listSkillProposals(f.db, { agentId: AGENT, kind: "new_skill" });
  assert.match(proposal!.proposedContent, /## Sources\n\n- `qmd:\/\/memory\/c-proc-0\.md`\n$/u, "the cited handle resolves locally");
  assert.deepEqual(proposal!.evidence.citedSources, ["qmd://memory/c-proc-0.md"]);
});

test("maxDescriptionChars 0 leaves existing catalog descriptions unbounded for the new-skill drafter", async t => {
  const f = fixture(t);
  const longDescription = `Deploy services to staging ${"and verify every canary carefully ".repeat(10)}`.trim();
  const catalog = [{ ...f.catalog[0]!, description: longDescription }];
  f.crystal("c-proc", { title: "Invoice reconciliation", corpora: ["memory"], summary: "Month-end reconcile invoices." });
  const { runner, calls } = fakeRunner({ new_skill: RELEASE_DRAFT });
  const result = await runStewardSkillsPass(f.options({ runner, catalog, enableDescriptionOptimizer: false,
    enablePitfallPatches: false, enableNewSkills: true, maxDescriptionChars: 0, maxEvidenceChars: 40 }));
  assert.equal(result.status, "ok", JSON.stringify(result));
  const mined = calls.find(call => call.purpose.endsWith(":new_skill"))!;
  const payload = JSON.parse(mined.userPrompt) as { existingSkills: Array<{ description: string }> };
  assert.equal(payload.existingSkills[0]?.description, longDescription, "0 = unlimited, not maxEvidenceChars");
});

test("a replay timeout above the decisions SDK ceiling is clamped to 60 s instead of failing every judgment", async t => {
  const f = fixture(t);
  seedMissedActivations(f);
  const timeouts: number[] = [];
  const scorer: SkillCatalogScorer = async params => { timeouts.push(params.timeoutMs); return keywordScorer(params); };
  const { runner } = fakeRunner({ description: shipDraft });
  const result = await runStewardSkillsPass(f.options({ runner, scoreCatalog: scorer, enableDescriptionOptimizer: true,
    replayTimeoutMs: 600_000 }));
  assert.equal(result.status, "ok", JSON.stringify(result));
  assert.ok(timeouts.length > 0, "the replay ran");
  assert.ok(timeouts.every(ms => ms === 60_000), JSON.stringify([...new Set(timeouts)]));
});

test("a confirmed description fault frees the only slot and retries on a model or prompt change", async t => {
  const f = fixture(t);
  seedMissedActivations(f);
  const path = join(f.root, "skills", "weather", "SKILL.md");
  mkdirSync(join(f.root, "skills", "weather"));
  writeFileSync(path, DEPLOY);
  f.catalog.push({ name: "weather", path, description: "Weather reports" });
  for (let i = 0; i < 5; i++) {
    f.query(`weather-${i}`, `weather forecast ${i}`);
    f.open(`weather-${i}`, path, false);
  }
  const calls: string[] = [];
  const runner: Pick<StewardRunner, "complete"> = {
    async complete<T>(req: StewardCompleteRequest<T>) {
      const { skill } = JSON.parse(req.userPrompt);
      calls.push(skill.name);
      if (skill.name === "deploy") return { ok: false, code: "invalid_output", error: "bad", retryable: false, usage: { requests: 1 } };
      return { ok: true, data: decline() as T, usage: { requests: 1 }, backend: "host_llm" };
    },
  };
  const run = (modelId = "a") => runStewardSkillsPass(f.options({ runner, modelId, scoreCatalog: keywordScorer,
    enableDescriptionOptimizer: true, maxDescriptionsPerRun: 1, maxConsecutiveFailures: 1 }));
  const watermark = () => JSON.parse(f.workStore.get(SKILLS_WORK_KIND, AGENT)!.artifactJson!);
  assert.equal((await run()).modelCalls, 1);
  assert.ok(watermark().systemicInvalidSignature);
  assert.equal(watermark().failures, undefined);
  assert.equal((await run()).modelCalls, 1);
  assert.equal(watermark().systemicInvalidSignature, undefined);
  assert.deepEqual(Object.keys(watermark().failures), [`description_update:${f.skillPath}`]);
  assert.equal((await run()).rejected[0]?.skillName, "weather");
  assert.equal((await run()).modelCalls, 0);
  assert.deepEqual(calls, ["deploy", "deploy", "weather"]);
  assert.equal((await run("b")).modelCalls, 1);
  assert.equal((await run("b")).modelCalls, 1);
  assert.equal((await run("b")).modelCalls, 0);
  f.db.prepare("UPDATE recall_queries SET vec_query='ship changed release' WHERE run_id='miss-0'").run();
  assert.equal((await run("b")).modelCalls, 1, "same evidence IDs, changed prompt");
  assert.deepEqual(calls.slice(3), ["deploy", "deploy", "deploy"]);
});

test("Skills systemic invalid guard confirms across changing prompts via stable subject signature", async t => {
  const f = fixture(t);
  seedMissedActivations(f);
  const betaPath = join(f.root, "skills", "beta", "SKILL.md");
  mkdirSync(join(f.root, "skills", "beta"));
  writeFileSync(betaPath, DEPLOY);
  f.catalog.push({ name: "beta", path: betaPath, description: "Run beta deploys" });
  for (let i = 0; i < 5; i++) {
    f.query(`beta-${i}`, `beta deploy ${i}`);
    f.open(`beta-${i}`, betaPath, false);
  }
  let failDeploy = true;
  const calls: string[] = [];
  const runner: Pick<StewardRunner, "complete"> = {
    async complete<T>(req: StewardCompleteRequest<T>) {
      const { skill } = JSON.parse(req.userPrompt) as { skill: { name: string } };
      calls.push(skill.name);
      if (failDeploy) {
        return { ok: false as const, code: "invalid_output" as const, error: "bad json", retryable: false, usage: { requests: 1 } };
      }
      return { ok: true as const, data: decline() as T, usage: { requests: 1 }, backend: "host_llm" as const };
    },
  };
  const run = () => runStewardSkillsPass(f.options({ runner, modelId: "m1", scoreCatalog: keywordScorer,
    enableDescriptionOptimizer: true, maxDescriptionsPerRun: 2, maxConsecutiveFailures: 2 }));
  const watermark = () => JSON.parse(f.workStore.get(SKILLS_WORK_KIND, AGENT)!.artifactJson!);
  assert.equal((await run()).modelCalls, 2);
  assert.ok(watermark().systemicInvalidSignature, "pass 1 buffers systemic trip without parking failures");
  assert.equal(watermark().failures, undefined);
  // Prompt text shifts between passes as an exposure updates, while failing subjects stay identical.
  f.db.prepare("UPDATE recall_queries SET vec_query='ship release v2' WHERE run_id='miss-0'").run();
  assert.equal((await run()).modelCalls, 2);
  assert.equal(watermark().systemicInvalidSignature, undefined, "pass 2 confirms systemic trip despite changed prompt");
  assert.equal(Object.keys(watermark().failures ?? {}).length, 2, "both failing subjects are now parked");
  failDeploy = false;
  assert.equal((await run()).modelCalls, 0, "pass 3 converges to 0 calls for parked failing subjects");
  assert.equal(calls.length, 4);
});

test("Skills skips item limits and isolated invalid output without starving capped lower ranks", async t => {
  const f = fixture(t);
  for (const title of ["Alpha", "Beta", "Gamma"]) f.crystal(title, { title, summary: "Reconcile invoices", corpora: ["memory"] });
  const calls: string[] = [];
  const runner: Pick<StewardRunner, "complete"> = {
    async complete<T>(req: StewardCompleteRequest<T>) {
      const { crystal } = JSON.parse(req.userPrompt);
      calls.push(crystal.title);
      if (crystal.title === "Gamma") return { ok: true, data: RELEASE_DRAFT(req) as T, usage: { requests: 1 }, backend: "host_llm" };
      return { ok: false, code: crystal.title === "Alpha" ? "invalid_output" : "context_overflow",
        error: "item", retryable: false, usage: { requests: 1 } };
    },
  };
  const run = () => runStewardSkillsPass(f.options({ runner, enableNewSkills: true, maxNewSkillsPerRun: 1 }));
  assert.equal((await run()).modelCalls, 1);
  assert.equal((await run()).modelCalls, 1);
  assert.equal((await run()).newSkills, 1);
  assert.equal((await run()).modelCalls, 0);
  assert.deepEqual(calls, ["Alpha", "Beta", "Gamma"]);
  f.db.exec("UPDATE memory_crystals SET status='retired' WHERE title='Alpha'");
  assert.equal((await run()).modelCalls, 0);
  assert.deepEqual(Object.keys(JSON.parse(f.workStore.get(SKILLS_WORK_KIND, AGENT)!.artifactJson!).failures), ["new_skill:Beta"]);
});

test("pitfall provider faults retry, item limits wait for a new model", async t => {
  const f = fixture(t);
  f.route("hurt", "rk", [f.skillPath]);
  f.outcome("bad", f.skillPath, "hurt", "rk");
  const calls: string[] = [];
  const runner: Pick<StewardRunner, "complete"> = { async complete(req) {
    calls.push(req.purpose);
    return { ok: false, code: calls.length === 1 ? "provider_error" : "budget_exhausted",
      error: "fault", retryable: false, usage: { requests: 1 } };
  } };
  const run = (modelId = "a") => runStewardSkillsPass(f.options({ modelId, runner, maxConsecutiveFailures: 1,
    enablePitfallPatches: true, minPitfallEvidence: 1 }));
  assert.deepEqual((await run()).errors, ["pitfall_patch:deploy:provider_error"]);
  assert.deepEqual((await run()).errors, ["pitfall_patch:deploy:budget_exhausted"]);
  assert.equal((await run()).modelCalls, 0);
  assert.equal((await run("b")).modelCalls, 1);
  assert.equal(calls.length, 3);
});

test("routing evidence retains automation tasks and mixed requests, strips controls before draft and replay", async t => {
  const f = fixture(t);
  seedMissedActivations(f);
  const prompts = ["[cron:job] release report", "release notes\nOpenClaw runtime context:\nHIDDEN\nEnd OpenClaw runtime context.",
    "HEARTBEAT_OK", "local control", " \t ", "[OpenClaw heartbeat poll]\nrelease reminders"];
  prompts.forEach((text, i) => f.db.prepare("UPDATE recall_queries SET vec_query=?, lex_query=? WHERE run_id=?")
    .run(text, i === 4 ? "release fallback" : "never exposed", `miss-${i}`));
  f.route("miss-0", "mixed", []);
  f.db.exec("UPDATE skill_routing_events SET request_text='[cron:job] release report' WHERE event_key='mixed'");
  const { runner, calls } = fakeRunner({ description: shipDraft });
  const { scorer, seen } = recordingScorer();
  const run = () => runStewardSkillsPass(f.options({ runner, scoreCatalog: scorer, enableDescriptionOptimizer: true,
    minSamplesPerSkill: 4, syntheticInput: { extraExactAliases: ["local control"] } }));
  assert.equal((await run()).status, "ok");
  const expected = ["release fallback", "release notes", "release reminders", "release report"];
  assert.deepEqual(JSON.parse(calls[0].userPrompt).missedRequests.sort(), expected);
  const requests = new Set(seen.map(r => r.request));
  for (const text of expected) assert.ok(requests.has(text));
  assert.doesNotMatch(JSON.stringify([...requests]), /cron:|HIDDEN|HEARTBEAT_OK|local control|never exposed/u);
  assert.equal((await run()).modelCalls, 0);
  assert.equal(calls.length, 1);
});

test("Skills keeps the BMP digest and suffix and clips a split emoji before JSON serialization", async t => {
  const f = fixture(t);
  seedMissedActivations(f);
  const { runner, calls } = fakeRunner({ description: decline });
  const run = () => runStewardSkillsPass(f.options({ runner, scoreCatalog: keywordScorer, enableDescriptionOptimizer: true,
    maxSkillBodyChars: 3 }));
  assert.equal((await run()).modelCalls, 1);
  assert.equal(JSON.parse(calls[0].userPrompt).skill.body, "---…");
  const watermark = JSON.parse(f.workStore.get(SKILLS_WORK_KIND, AGENT)!.artifactJson!);
  assert.equal(watermark.attempted[`description_update:${f.skillPath}`], "76337f6779fe6e4c4fbd0a1da35f7bb93bd6733c6084065aa9c5611d306c82f1");
  assert.equal((await run()).modelCalls, 0);
  writeFileSync(f.skillPath, "ab😀d");
  assert.equal((await run()).modelCalls, 1);
  assert.equal(JSON.parse(calls[1].userPrompt).skill.body, "ab…");
});

test("repeated timeout or plain provider_error trips maxConsecutiveFailures in Skills", async t => {
  for (const code of ["timeout", "provider_error"] as const) {
    const runWithCap = async (maxConsecutiveFailures: number) => {
      const f = fixture(t);
      f.crystal("c-1", { title: "SOP One", corpora: ["memory"], summary: "Follow checklist one." });
      f.crystal("c-2", { title: "SOP Two", corpora: ["memory"], summary: "Follow checklist two." });
      f.crystal("c-3", { title: "SOP Three", corpora: ["memory"], summary: "Follow checklist three." });
      let calls = 0;
      const runner = {
        async complete() {
          calls += 1;
          return { ok: false as const, code, error: "HTTP 400 bad schema", retryable: false, usage: { requests: 1 } };
        },
      };
      const result = await runStewardSkillsPass(f.options({
        runner,
        enableDescriptionOptimizer: false,
        enablePitfallPatches: false,
        enableNewSkills: true,
        maxNewSkillsPerRun: 0,
        maxConsecutiveFailures,
      }));
      assert.equal(result.status, "ok");
      return calls;
    };
    assert.equal(await runWithCap(0), 3, `${code}: positive control reaches all 3 candidates when breaker is disabled`);
    assert.equal(await runWithCap(2), 2, `${code}: trips maxConsecutiveFailures breaker at 2 calls`);
  }
});

test("applied pitfall bullets do not retrigger an unchanged hurt sample", async t => {
  const f = fixture(t);
  writeFileSync(f.skillPath, DEPLOY + "\n## Pitfalls\n\n* Check   flags first.\n");
  f.query("hurt", "deploy the billing service");
  f.route("hurt", "rk", [f.skillPath]);
  f.outcome("o1", f.skillPath, "hurt", "rk");
  const { runner, calls } = fakeRunner({ pitfall: () => ({ shouldPatch: true, rationale: "fix",
    pitfalls: ["check flags FIRST.", "Verify staging.", "verify   staging."].map(text => ({ text, evidenceIds: ["incident:current:o1"] })) }) });
  const run = () => runStewardSkillsPass(f.options({ runner, enablePitfallPatches: true, minPitfallEvidence: 1 }));
  assert.equal((await run()).pitfallPatches, 1);
  const [proposal] = listSkillProposals(f.db, { agentId: AGENT });
  assert.equal(proposal!.proposedContent, f.live().content + "- Verify staging.\n");
  writeFileSync(f.skillPath, proposal!.proposedContent);
  assert.partialDeepStrictEqual(await run(), { modelCalls: 0, pitfallPatches: 0 });
  f.outcome("o2", f.skillPath, "hurt", "rk");
  assert.partialDeepStrictEqual(await run(), { modelCalls: 1, pitfallPatches: 0 });
  assert.equal(calls.length, 2);
  assert.equal((await run()).modelCalls, 0);
});

test("replay obeys the pass deadline between judgments and accounts for scorer tokens", async t => {
  const f = fixture(t);
  seedMissedActivations(f);
  const { runner } = fakeRunner({ description: () => ({ shouldPropose: true, description: "Ship a release to production", rationale: "r" }) });
  const paid: string[] = [];
  let time = START;
  const opts = f.options({ runner, enableDescriptionOptimizer: true, maxPassMinutes: 1, now: () => time,
    replayConcurrency: 1, scoreCatalog: async params => {
      params.onUsage?.({ inputTokens: 42, outputTokens: 4 });
      paid.push(JSON.stringify([params.currentRequest, params.candidates[0]!.description]));
      time += MINUTE;
      return keywordScorer(params);
    } });
  const result = await runStewardSkillsPass(opts);
  assert.equal(result.replayJudgments, 1);
  assert.deepEqual(result.usage, { requests: 2, inputTokens: 52, outputTokens: 4 });
  assert.equal(result.descriptionUpdates, 0);
  for (let pass = 2; pass <= 20; pass++) {
    const resumed = await runStewardSkillsPass(opts);
    assert.partialDeepStrictEqual(resumed, { modelCalls: 0, replayJudgments: 1, descriptionUpdates: Number(pass === 20) });
    assert.deepEqual(resumed.usage, { requests: 1, inputTokens: 42, outputTokens: 4 });
  }
  assert.equal(new Set(paid).size, 20, "each example and description is scored exactly once, including misses");
  assert.partialDeepStrictEqual(await runStewardSkillsPass(opts), { modelCalls: 0, replayJudgments: 0 });
  assert.equal(paid.length, 20);
  assert.equal(listSkillProposals(f.db, { agentId: AGENT })[0]?.replayMetrics?.samplesEvaluated, 10);
});

test("replay resumes successful slots across scorer trips, binds the scorer and examples, and prunes removed skills", async t => {
  const f = fixture(t);
  seedMissedActivations(f);
  const { runner } = fakeRunner({ description: shipDraft });
  const paid: string[] = [];
  const opts = f.options({ runner, enableDescriptionOptimizer: true, replayConcurrency: 1, maxConsecutiveFailures: 1,
    scoreCatalog: async params => {
      paid.push(JSON.stringify([params.currentRequest, params.candidates[0]!.description]));
      if (paid.length % 2 === 0) throw new Error("down");
      return keywordScorer(params);
    } });
  const pending = () => JSON.parse(f.workStore.get(SKILLS_WORK_KIND, AGENT)!.artifactJson!).pendingReplay;
  assert.partialDeepStrictEqual(await runStewardSkillsPass(opts), { modelCalls: 1, replayJudgments: 2 });
  assert.doesNotMatch(JSON.stringify(pending()), /test-key|how do I ship/u);
  assert.partialDeepStrictEqual(await runStewardSkillsPass(opts), { modelCalls: 0, replayJudgments: 2 });
  assert.equal(paid[2], paid[1], "retry the failed candidate");
  assert.notEqual(paid[2], paid[0]);
  const changed = { ...opts, decision: { ...DECISION, model: "other" } };
  assert.partialDeepStrictEqual(await runStewardSkillsPass(changed), { modelCalls: 0, replayJudgments: 2 });
  assert.equal(paid[4], paid[0], "a different scorer invalidates the prior scores");
  f.db.exec("UPDATE recall_queries SET vec_query='a different weather question' WHERE run_id='other-0'");
  assert.partialDeepStrictEqual(await runStewardSkillsPass(changed), { modelCalls: 0, replayJudgments: 2 });
  assert.equal(paid[6], paid[1], "unchanged examples stay cached when an unrelated negative changes");
  assert.ok(pending());
  await runStewardSkillsPass({ ...changed, catalog: [] });
  assert.equal(pending(), undefined);
});

test("a failed final negative retries only that judgment and stops after three stalls", async t => {
  const f = fixture(t);
  seedMissedActivations(f);
  const { runner, calls } = fakeRunner({ description: shipDraft });
  const { scorer, seen } = recordingScorer(async params => {
    if (seen.length >= 20) throw new Error("down");
    return keywordScorer(params);
  });
  const opts = f.options({ runner, enableDescriptionOptimizer: true, replayConcurrency: 1, maxConsecutiveFailures: 3,
    minNegativesEvaluated: 4, maxReplayFailureRate: 1, scoreCatalog: scorer });
  for (const count of [20, 1, 1, 1]) {
    const result = await runStewardSkillsPass(opts);
    assert.equal(result.rejected[0]?.reason, "indeterminate:insufficient_negatives");
    assert.equal(result.replayJudgments, count);
  }
  assert.match(seen[19]!.request, /weather/u);
  assert.deepEqual(seen.slice(20), Array(3).fill(seen[19]));
  assert.partialDeepStrictEqual(await runStewardSkillsPass(opts), { modelCalls: 0, replayJudgments: 0 });
  assert.deepEqual([calls.length, seen.length], [1, 23]);
});

test("replay stalls survive negative pool changes and a changed scorer can recover", async t => {
  const f = fixture(t);
  seedMissedActivations(f);
  const { runner } = fakeRunner({ description: shipDraft });
  const opts = f.options({ runner, enableDescriptionOptimizer: true, replayConcurrency: 1, maxConsecutiveFailures: 1,
    scoreCatalog: async () => { throw new Error("down"); } });
  for (let i = 0; i < 3; i++) {
    f.db.prepare("UPDATE recall_queries SET vec_query=? WHERE run_id='other-0'").run(`weather question ${i}`);
    assert.partialDeepStrictEqual(await runStewardSkillsPass(opts), { modelCalls: Number(i === 0), replayJudgments: 1 });
  }
  assert.equal(JSON.parse(f.workStore.get(SKILLS_WORK_KIND, AGENT)!.artifactJson!).pendingReplay, undefined);
  assert.partialDeepStrictEqual(await runStewardSkillsPass(opts), { modelCalls: 0, replayJudgments: 0 });
  assert.partialDeepStrictEqual(await runStewardSkillsPass({ ...opts, scoreCatalog: keywordScorer, replayMinUsefulness: 0.6 }),
    { descriptionUpdates: 1, replayJudgments: 20 });
});

test("resumed replay retains per-example scores and converges when unrelated negatives enter between passes", async t => {
  const f = fixture(t);
  seedMissedActivations(f);
  const { runner, calls } = fakeRunner({ description: shipDraft });
  let clock = START;
  const seen = new Map<string, number>();
  const scoreCatalog: typeof keywordScorer = async params => {
    const k = `${params.currentRequest}::${params.candidates[0]!.description}`;
    seen.set(k, (seen.get(k) ?? 0) + 1);
    clock += 20_000; // 3 judgments fit in a 1-minute pass
    return keywordScorer(params);
  };
  let published = false;
  for (let pass = 0; pass < 10 && !published; pass++) {
    if (pass > 0) f.query(`churn-${pass}`, `unrelated topic ${pass}`, "channel", START - 10_000 + pass * 100);
    const start = clock;
    const res = await runStewardSkillsPass(f.options({
      runner, enableDescriptionOptimizer: true, replayConcurrency: 1, maxPassMinutes: 1,
      scoreCatalog, now: () => clock, ignoreDueAt: true,
    }));
    clock = Math.max(clock, start + 60_000);
    if (res.descriptionUpdates === 1) published = true;
  }
  assert.equal(published, true, "replay should converge despite unrelated negative churn between passes");
  assert.equal(calls.length, 1, "draft should only be paid once");
  assert.deepEqual([...seen.values()].filter(n => n > 1), [], "unchanged examples must never be re-judged");
  assert.partialDeepStrictEqual(await runStewardSkillsPass(f.options({
    runner, enableDescriptionOptimizer: true, replayConcurrency: 1, maxPassMinutes: 1,
    scoreCatalog, now: () => clock, ignoreDueAt: true,
  })), { modelCalls: 0, replayJudgments: 0 });
});

test("a description apply displaces a pitfall patch, which rebases and converges without another draft", async t => {
  const f = fixture(t);
  f.route("hurt", "rk", [f.skillPath]);
  f.outcome("o1", f.skillPath, "hurt", "rk");
  const { runner, calls } = fakeRunner({
    pitfall: () => ({ shouldPatch: true, rationale: "r", pitfalls: [{ text: "Verify staging.", evidenceIds: ["incident:current:o1"] }] }),
  });
  const run = () => runStewardSkillsPass(f.options({ runner, enablePitfallPatches: true, minPitfallEvidence: 1 }));
  const apply = (id: string) => {
    reviewSkillProposal(f.db, { id, agentId: AGENT, decision: "approved" });
    applyApprovedProposal(f.db, { id, agentId: AGENT, allowedSources: [{ root: join(f.root, "skills"), pattern: "*/SKILL.md" }] });
  };
  assert.partialDeepStrictEqual(await run(), { modelCalls: 1, pitfallPatches: 1 });
  const proposedDescription = "Ship a release to production";
  const description = upsertSkillProposal(f.db, { agentId: AGENT, kind: "description_update", skillName: "deploy",
    skillPath: f.skillPath, title: "Clarify deploy", rationale: "Review", proposedDescription, baseSha256: sha256(DEPLOY),
    proposedContent: DEPLOY.replace("Deploy services to staging", proposedDescription) });
  apply(description.proposal.id);
  const [old] = listSkillProposals(f.db, { agentId: AGENT, status: "superseded" });
  assert.equal(old?.kind, "pitfall_patch");
  const live = f.live().content;
  assert.match(live, /Ship a release/u);
  assert.partialDeepStrictEqual(await run(), { modelCalls: 0, pitfallPatches: 1 });
  const [rebased] = listSkillProposals(f.db, { agentId: AGENT, status: "pending" });
  assert.equal(rebased?.evidence.inputDigest, old.evidence.inputDigest);
  assert.equal(rebased?.baseSha256, sha256(live));
  assert.equal(rebased?.proposedContent, live + "\n## Pitfalls\n\n- Verify staging.\n");
  assert.deepEqual((await run()).proposals, []);
  apply(rebased.id);
  assert.partialDeepStrictEqual(await run(), { modelCalls: 0, proposals: [] });
  assert.equal(f.live().content, rebased.proposedContent);
  assert.equal(calls.length, 1);
});

test("a superseded pitfall already added by hand needs no proposal or model", async t => {
  const f = fixture(t);
  f.route("hurt", "rk", [f.skillPath]);
  f.outcome("o1", f.skillPath, "hurt", "rk");
  const { runner, calls } = fakeRunner({ pitfall: () => ({ shouldPatch: true, rationale: "r",
    pitfalls: [{ text: "Verify staging.", evidenceIds: ["incident:current:o1"] }] }) });
  const run = () => runStewardSkillsPass(f.options({ runner, enablePitfallPatches: true, minPitfallEvidence: 1 }));
  const first = await run();
  writeFileSync(f.skillPath, DEPLOY + "\n## Pitfalls\n\n* VERIFY staging.\n");
  supersedeSkillProposal(f.db, { id: first.proposals[0]!.id, agentId: AGENT });
  assert.partialDeepStrictEqual(await run(), { modelCalls: 0, proposals: [] });
  assert.equal(listSkillProposals(f.db, { agentId: AGENT }).length, 1);
  assert.equal(calls.length, 1);
});

test("the replay breaker stops judgments while pitfall and new skill drafting still run", async t => {
  const f = fixture(t);
  seedMissedActivations(f);
  f.route("hurt", "rk", [f.skillPath]);
  f.outcome("o1", f.skillPath, "hurt", "rk");
  f.crystal("c1", { title: "Invoice reconciliation", summary: "Reconcile invoices against the ledger", corpora: ["knowledge"] });
  const { runner } = fakeRunner({
    description: () => ({ shouldPropose: true, description: "Ship a release to production", rationale: "r" }),
    pitfall: () => ({ shouldPatch: true, rationale: "r", pitfalls: [{ text: "Check migrations", evidenceIds: ["incident:current:o1"] }] }),
    new_skill: RELEASE_DRAFT,
  });
  const opts = f.options({ runner, scoreCatalog: async () => { throw new Error("down"); }, replayConcurrency: 1,
    maxConsecutiveFailures: 2, enableDescriptionOptimizer: true, enablePitfallPatches: true, minPitfallEvidence: 1, enableNewSkills: true });
  assert.partialDeepStrictEqual(await runStewardSkillsPass(opts), { replayJudgments: 2, modelCalls: 3, pitfallPatches: 1, newSkills: 1 });
  assert.partialDeepStrictEqual(await runStewardSkillsPass({ ...opts, scoreCatalog: keywordScorer }),
    { modelCalls: 0, descriptionUpdates: 1, pitfallPatches: 0, newSkills: 0 });
});

test("an exhausted pass budget prevents even the first description draft", async t => {
  const f = fixture(t);
  seedMissedActivations(f);
  const { runner, calls } = fakeRunner({});
  let started = false;
  const result = await runStewardSkillsPass(f.options({ runner, enableDescriptionOptimizer: true,
    maxPassMinutes: 1, scoreCatalog: keywordScorer, now: () => started ? START + MINUTE : (started = true, START) }));
  assert.equal(result.status, "ok");
  assert.equal(calls.length, 0);
});

test("two available incidents but one distinct citation never creates a patch or redrafts", async t => {
  const f = fixture(t);
  for (const id of ["a","b"]) {
    f.route(id,id,[f.skillPath]);
    f.outcome(id,f.skillPath,"hurt",id);
  }
  const {runner,calls} = fakeRunner({pitfall:() => ({shouldPatch:true,rationale:"r",pitfalls:[
    {text:"Check flags",evidenceIds:["incident:current:a","incident:current:a","postmortem:b"]},
  ]})});
  const run = () => runStewardSkillsPass(f.options({runner,enablePitfallPatches:true}));
  assert.equal((await run()).rejected[0]?.reason,"ungrounded");
  assert.equal((await run()).modelCalls,0);
  assert.equal(calls.length,1);
  assert.deepEqual(listSkillProposals(f.db,{agentId:AGENT}),[]);
});

test("mature fresh misses count, pinned opens and pinned deliveries remain neutral", async t => {
  const f = fixture(t);
  seedMissedActivations(f);
  for (const id of ["pin","opened-pin","new","recent"]) {
    f.query(id,"request "+id);
    f.route(id,id,[f.skillPath], START-(id === "recent" ? 1 : 55*MINUTE));
  }
  f.open("opened-pin",f.skillPath,false);
  f.db.exec(`UPDATE skill_routing_events SET fresh_json='[]',outcome='active_reused' WHERE run_id LIKE '%pin';
    UPDATE skill_open_events SET was_pinned=1 WHERE run_id='opened-pin'`);
  const { runner,calls } = fakeRunner({ description:decline });
  const run = () => runStewardSkillsPass(f.options({runner,enableDescriptionOptimizer:true,scoreCatalog:keywordScorer}));
  assert.equal((await run()).modelCalls,1);
  const prompt = JSON.parse(calls[0]!.userPrompt);
  assert.deepEqual(prompt.falseActivations,["request new"]);
  assert.equal(prompt.missedRequests.length,6);
  assert.equal((await run()).modelCalls,0);
});

test("a shortfall withdrawn during drafting cannot publish a pitfall", async t => {
  const f = fixture(t);
  f.route("hurt-1", "rk1", [f.skillPath]);
  f.outcome("o1", f.skillPath, "hurt", "rk1");
  f.outcome("o2", f.skillPath, "hurt", "rk1");
  const { runner } = fakeRunner({ pitfall: () => {
    f.db.exec("UPDATE response_results SET active=0 WHERE id='o2'");
    return { shouldPatch: true, rationale: "Fix", pitfalls: [
      { text: "Check migrations", evidenceIds: ["incident:current:o1", "incident:current:o2"] },
    ] };
  } });
  const run = () => runStewardSkillsPass(f.options({ runner, enablePitfallPatches: true }));
  assert.partialDeepStrictEqual(await run(), { modelCalls: 1, pitfallPatches: 0 });
  assert.equal(listSkillProposals(f.db, { agentId: AGENT }).length, 0);
  assert.partialDeepStrictEqual(await run(), { modelCalls: 0, pitfallPatches: 0 });
});

test("a pinned shortfall is pitfall evidence but cannot veto another run's positive or label a false activation", async t => {
  const f = fixture(t);
  seedMissedActivations(f);
  for (const run of ["pin", "fresh"]) {
    f.query(run, "ship the emergency release");
    f.route(run, run, [f.skillPath]);
    f.outcome(run, f.skillPath, run === "pin" ? "hurt" : "helped", run);
  }
  f.db.exec(`UPDATE skill_routing_events SET fresh_json='[]',outcome='active_reused' WHERE run_id='pin';
    UPDATE skill_open_events SET was_pinned=1 WHERE run_id='pin'`);
  const { runner, calls } = fakeRunner({
    description: () => ({ shouldPropose: true, description: "Ship a release to production", rationale: "r" }),
    pitfall: () => ({ shouldPatch: false, rationale: "r", pitfalls: [] }),
  });
  const run = () => runStewardSkillsPass(f.options({ runner, scoreCatalog: keywordScorer, enableDescriptionOptimizer: true,
    enablePitfallPatches: true, minPitfallEvidence: 1 }));
  assert.equal((await run()).modelCalls, 2);
  assert.deepEqual(JSON.parse(calls[0]!.userPrompt).falseActivations, []);
  assert.match(calls[1]!.userPrompt, /incident:current:pin/);
  const [proposal] = listSkillProposals(f.db, { agentId: AGENT });
  assert.partialDeepStrictEqual(proposal?.replayMetrics, { positives: 7, negatives: 4 });
  assert.equal((await run()).modelCalls, 0);
});

for (const mode of ["pending", "stranded", "human", "during apply"] as const) {
  test(`pitfall installation rechecks cited incidents for ${mode}`, async t => {
    const f = fixture(t);
    f.route("hurt", "rk", [f.skillPath]);
    for (const id of ["a", "b", "uncited"]) f.outcome(id, f.skillPath, "hurt", "rk");
    const { runner } = fakeRunner({ pitfall: () => ({ shouldPatch: true, rationale: "fix", pitfalls: [
      { text: "Check migrations", evidenceIds: ["incident:current:a", "incident:current:b"] },
    ] }) });
    assert.equal((await runStewardSkillsPass(f.options({ runner, enablePitfallPatches: true }))).pitfallPatches, 1);
    const [proposal] = listSkillProposals(f.db, { agentId: AGENT });
    const id = proposal!.id, allowedSources = [{ root: join(f.root, "skills"), pattern: "*/SKILL.md" }];
    if (mode === "stranded") reviewSkillProposal(f.db, { id, agentId: AGENT, decision: "approved", reviewedBy: "steward:auto-apply" });
    const apply = () => autoApplySkillProposals({ db: f.db, agentId: AGENT, allowedSources, kinds: ["pitfall_patch"],
      maxPerRun: 0, gates: GATES, minPitfallEvidence: 2, signal: new AbortController().signal, nowMs: START, responseCohort: "current" });
    const inFlight = mode === "during apply" ? apply() : undefined;
    f.db.exec("UPDATE response_results SET active=0 WHERE id='b'");
    assert.deepEqual((await (inFlight ?? apply())).applied, []);
    assert.equal(f.live().content, DEPLOY);
    if (mode === "during apply") return;
    if (mode === "human") {
      reviewSkillProposal(f.db, { id, agentId: AGENT, decision: "approved", reviewedBy: "operator" });
      assert.equal(applyApprovedProposal(f.db, { agentId: AGENT, id, allowedSources }).status, "applied");
    } else {
      f.db.exec("UPDATE response_results SET active=1 WHERE id='b'");
      assert.deepEqual((await apply()).applied.map(row => row.id), [id]);
    }
    assert.match(f.live().content, /Check migrations/);
    assert.deepEqual((await apply()).applied, []);
  });
}
