import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import { eventually, oodaMemory } from "./fixtures/ooda-memory.js";
import { disableAllStewards } from "./helpers/steward-config.js";
import { MEMORY_DATABASE } from "../src/memory-database.js";
import { writeRecallBatch } from "../src/recall-ledger.js";
import { WorkStore } from "../src/work-store.js";
import { QmdMemoryRuntime } from "../src/qmd-runtime.js";
import { QmdMemoryManager } from "../src/manager.js";
import { createCommitCoalescer } from "../src/ooda-plugin.js";
import { record } from "../src/guards.js";
import { ResponseTranscriptSource } from "../src/response-episodes.js";
import { resolveOodaConfig } from "../src/ooda-config.js";
import { PeopleStore } from "../src/people-database.js";
import { upsertSkillProposal } from "../src/skill-proposals-store.js";
import { shiftDate } from "../src/people-learning-time.js";
import type { CaptainsLogExcerptRead } from "../src/steward-captains-log.js";
import { runStewardExcerptRead, readActiveSessionWindows } from "../src/steward-transcript.js";
import { OodaTranscriptSource } from "../src/ooda-transcript-reader.js";
import type { OutcomeTranscriptRequest, OutcomeTranscriptResult } from "../src/outcome-transcript-worker.js";
import { openWorkerReader, resolveWorkerSpec } from "../src/worker-threads.js";

const exec = promisify(execFile);
const cliPath = fileURLToPath(new URL("../dist/src/ooda-cli.js", import.meta.url));
const key = "mock-ooda-phase3-key";
const decisions = { endpoint: "https://decisions.phase3.test/v1/decisions", apiKey: key };
const steward = { enabled: false, endpoint: "https://steward.phase3.test/v1/responses", apiKey: key };
const memoryCorpus = { name: "memory", kind: "files", paths: ["MEMORY.md"] };
const answer = (value: unknown) => Response.json({ status: "completed", output: [
  { type: "message", role: "assistant", content: [{ type: "output_text", text: JSON.stringify(value) }] },
] });
const tool = (name: string, args: unknown) => Response.json({ status: "completed", output: [
  { type: "function_call", name, call_id: name, arguments: JSON.stringify(args) },
] });
function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function decisionReply(body: Record<string, unknown>) {
  const questions = record(body.questions) ?? {};
  return Response.json({ model: body.model, answers: Object.fromEntries(Object.entries(questions).map(([id, value]) => {
    const q = record(value);
    if (q?.type === "choice") {
      const choices = Object.keys(record(q.criteria) ?? {});
      const choice = ["supported", "supports", "fulfilled", choices[0]].find(option => option && choices.includes(option));
      return [id, { type: "choice", choice, confidence: 1, probabilities: Object.fromEntries(choices.map(c => [c, Number(c === choice)])) }];
    }
    if (q?.type === "score") {
      return [id, { type: "score", score: 2, confidence: 1, probabilities: { "0": 0, "1": 0, "2": 1, "3": 0 } }];
    }
    return [id, { type: "noul", noul: 0.95 }];
  })) });
}

test("strict OODA search and read prefer populated selectors and ignore unused placeholders", async t => {
  const h = await oodaMemory(t);
  await h.service.start();
  h.commit("slack:direct:extra", h.main.context.principal, "The cobalt lantern is in storage.");
  await h.sync();
  const results = (value: Record<string, unknown>) => {
    assert.equal(value.error, undefined, JSON.stringify(value));
    return value.results as { path: string }[];
  };
  const conflicting = await h.call("memory_search", {
    query: "zzzzunindexed", bm25Query: "cobalt", vectorQuery: "cobalt lantern", limit: 2, maxResults: 1,
  });
  assert.equal(results(conflicting).length, 1, "the query pair and maxResults take precedence");
  const hit = results(conflicting)[0]!;
  const padded = await h.call("memory_search", {
    query: "cobalt", bm25Query: "  ", vectorQuery: "zzzzunindexed", limit: 2, maxResults: 0,
    corpora: [""], sessionFilter: { chatType: "", startedFrom: null, accountId: "" }, minUsefulness: 0,
  });
  assert.equal(results(padded).length, 2, "fall back to query and limit when the preferred slots are blank");
  assert.ok(results(await h.call("memory_search", { query: "cobalt", bm25Query: null, vectorQuery: "", corpora: null, sessionFilter: null })).length);
  const read = await h.call("memory_get", { path: hit.path, docid: "deadbe", from: null, lines: 0, cursor: { line: 0, offset: 0, revision: "" } });
  assert.equal(read.status, "ok");
  assert.match(String(read.text), /cobalt lantern/i);
  assert.equal((await h.registry.execute("memory_get", { path: hit.path, cursor: { line: 5, offset: 0, revision: "" } },
    h.main.context)).isError, true);
  const { env } = resolveOodaConfig(h.host);
  using db = new DatabaseSync(env.indexPath);
  const doc = db.prepare("SELECT hash FROM documents WHERE active=1 AND 'qmd://'||collection||'/'||path=?").get(hit.path);
  assert.ok(doc);
  assert.equal((await h.call("memory_get", { path: "", docid: String(doc.hash) })).path, hit.path);
  assert.equal(db.prepare("UPDATE documents SET hash=? WHERE id=(SELECT id FROM documents WHERE active=1 AND hash<>? LIMIT 1)")
    .run(doc.hash!, doc.hash!).changes, 1);
  const collision = await h.registry.execute("memory_get", { docid: String(doc.hash).slice(0, 6) }, h.main.context);
  assert.equal(collision.isError, true);
  assert.match(JSON.stringify(collision.content), /longer docid or the exact path/);
  assert.equal((await h.call("memory_get", { path: hit.path })).path, hit.path);
});

test("strict OODA union modes ignore inactive slots without weakening the selected action", async t => {
  const h = await oodaMemory(t, { eventsTools: { defaultReadEvents: 1 } });
  await h.service.start();
  const principal = h.main.context.principal;
  h.commit(h.main.context.sessionKey, principal, "Confirmed human sighting for the dossier.");
  const identity = { provider: "slack", accountScope: principal.accountId, externalId: principal.userId };
  const lookup = await eventually(() => h.call("memory_people_inspect", { view: "person", identity, personId: "", changeId: null,
    limit: 0, offset: null, includeInactive: null }), value => value.status === "ok");
  const personId = record(lookup.person)!.id;
  assert.ok(typeof personId === "string");
  assert.equal((await h.call("memory_people_inspect", { view: "person", personId, identity: { ...identity, externalId: "U_WRONG" }, limit: 5 })).status, "ok");
  assert.equal((await h.call("memory_people_inspect", { view: "people", limit: 0 })).status, "ok");
  const update = await h.call("memory_people_update", { action: "set_injection", personId, enabled: false,
    dossier: { schemaVersion: 0, blurb: "", sections: [] },
    expectedRevision: null, reason: "", manualVerification: "", companyName: "Ignore this inactive field", note: null });
  assert.equal(update.status, "ok");
  assert.equal(record(update.person)?.injectionEnabled, false);
  const mutation = h.tools.get("memory_people_update")!;
  for (const enabled of [0, "false"]) {
    const arguments_: Record<string, string | number> = { action: "set_injection", personId, enabled };
    assert.throws(() => validateToolArguments(mutation, { type: "toolCall", id: "test-mutation",
      name: mutation.name, arguments: arguments_ }), /Validation failed/);
    assert.equal((await h.registry.execute(mutation.name, arguments_, h.main.context)).isError, true);
  }
  assert.equal((await h.registry.execute("memory_people_update", { action: "set_injection", personId, enabled: null },
    h.main.context)).isError, true, "a blank required action argument remains invalid");
  const save = { action: "replace_dossier", personId, expectedRevision: null, agentName: "",
    reason: "Verified the identity against the session", manualVerification: "Checked the human-authored source message.",
    dossier: { schemaVersion: 1, blurb: "Mira participates in the lantern review.", sections: [] } };
  assert.equal((await h.call("memory_people_update", save)).status, "ok");
  assert.equal((await h.call("memory_people_update", save)).status, "conflict",
    "explicit null in the selected mode still means expect no prior dossier");
  const events = await h.call("memory_events_read", { sessionId: h.main.context.sessionId, aroundMessageId: h.main.event.eventId,
    fromSeq: 0, toSeq: 0, fromPosition: null, toPosition: null, radius: 0, includeTools: null });
  assert.deepEqual((events.events as { messageId: string }[]).map(event => event.messageId), [h.main.event.eventId]);
  const selection = { sessionId: h.main.context.sessionId, limit: 0, maxChars: 0, maxEvents: 0, fromSeq: 0, toSeq: 0 };
  assert.equal(((await h.call("memory_events_read", selection)).events as unknown[]).length, 1);
  const positioned = await h.call("memory_events_read", { ...selection, fromPosition: 0, toPosition: 0 });
  assert.deepEqual((positioned.events as { messageId: string }[]).map(event => event.messageId), [h.main.event.eventId]);
  const competing = await h.registry.execute("memory_events_read", { ...selection, toSeq: 2, fromPosition: 1 }, h.main.context);
  assert.equal(competing.isError, true);
  assert.match(JSON.stringify(competing.content), /sequence range, active-position range/);
  for (let i = 0; i < 18; i++) h.writer.appendEvent(h.main.context.sessionId, {
    kind: "assistant", role: "assistant", payload: { text: `Sequence fixture ${i}` },
  });
  const from17 = { ...selection, fromSeq: 17 };
  const expected = h.publicReader.readBranch(h.main.context.sessionId, { fromSeq: 17, limit: 1 })!.events[0]!;
  const from17Result = await h.call("memory_events_read", from17);
  assert.equal((from17Result.events as { messageId: string }[])[0]?.messageId, expected.eventId);
  const competing17 = await h.registry.execute("memory_events_read", { ...from17, fromPosition: 2 }, h.main.context);
  assert.equal(competing17.isError, true);
  assert.match(JSON.stringify(competing17.content), /sequence range, active-position range/);
  assert.equal((await h.call("memory_update_maintenance_task", { taskId: "absent", action: "resolve", note: "",
    annotation: { scope: "", eventTime: "", basis: "", evidence: "" } })).status, "not_found");
});

test("all 21 real tools expose MCP schemas; Deep Thought searches OODA evidence, polls and cancels", async t => {
  const h = await oodaMemory(t, { steward: { ...steward, deepThought: { syncWaitMs: 10 } },
    decisionModel: decisions, memoryWhisperer: { corpora: ["sessions"], cooldownTurns: 0 } });
  const list = [...h.tools.values()].map(({ name, description, parameters: inputSchema }) => ({ name, description, inputSchema }));
  assert.equal(list.length, 21);
  for (const { inputSchema } of list) {
    assert.equal(inputSchema.type, "object");
    assert.ok(record(inputSchema.properties));
    for (const key of ["anyOf", "oneOf", "allOf", "not"]) assert.ok(!Object.hasOwn(inputSchema, key), key);
  }
  assert.ok(ListToolsResultSchema.safeParse({ tools: list }).success);
  assert.ok(Buffer.byteLength(JSON.stringify(list.map(tool => tool.inputSchema))) < 25_000, "keep the registered schema budget under 25 KB");
  assert.ok(h.rpcs.has("request.cancel"));
  const canceled = new AbortController();
  const submission = latch();
  let curatorSearch = false;
  t.mock.method(globalThis, "fetch", async (url: URL | string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (!String(url).includes("steward.phase3.test")) return decisionReply(body);
    const input = JSON.stringify(body.input);
    if (input.includes("cancel this investigation")) return new Promise<Response>((_resolve, reject) => {
      canceled.abort();
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    });
    const output = (body.input as Record<string, unknown>[]).find(item => item.type === "function_call_output");
    if (!output) return tool("search_memory", { bm25Query: "cobalt", vectorQuery: "cobalt", corpora: ["sessions"] });
    assert.match(String(output.output), /cobalt lantern/i, "the real search tool returned canonical OODA evidence");
    const results = (JSON.parse(String(output.output)) as { results: { path: string }[] }).results;
    curatorSearch = true;
    await submission.promise;
    return tool("submit_result", { status: "complete", answer: "The lantern is cobalt.", confidence: "high",
      citations: [{ source: results[0]!.path, quote: "Remember the cobalt lantern." }] });
  });
  await h.service.start();
  await h.sync();
  assert.equal((await h.call("memory_list_maintenance_tasks", { status: "", limit: 0, offset: null })).status, "ok");
  assert.equal((await h.call("memory_update_maintenance_task", { taskId: "absent", action: "resolve" })).status, "not_found");
  assert.ok(await h.call("memory_list_clusters"));
  assert.ok(await h.call("memory_fetch_cluster", { clusterId: "a0a0a0a0a0" }));
  assert.equal((await h.call("memory_recluster")).status, "unavailable", "the real engine reports its missing analysis executable");
  assert.equal((await h.call("memory_audit_quality", { after: { documentId: 0, seq: 0 } })).status, "ok");
  assert.match(String((await h.call("memory_review_cluster", { clusterId: "a0a0a0a0a0" })).reason), /Cluster missing or stale/);
  const search = await h.call("memory_search", { bm25Query: "cobalt", vectorQuery: "cobalt", corpora: ["sessions"] });
  const hit = (search.results as { path: string; startLine: number }[])[0]!;
  assert.ok(hit);
  const claims = await h.call("memory_review_claim", { claim: "The lantern is cobalt.", citations: [{ path: hit.path, from: 1, lines: 10 }] });
  assert.equal(claims.status, "ok", JSON.stringify(claims));
  assert.equal(claims.verdict, "supports");
  const start = await h.call("deep_thought", { question: "What color is the lantern?", jobId: "", focus: null,
    corpora: ["sessions"], maxHops: 0, cancel: false });
  submission.resolve();
  assert.equal(start.status, "running", JSON.stringify(start));
  const result = await eventually(() => h.call("deep_thought", { jobId: start.jobId, question: "A filled but inactive question",
    corpora: [], focus: "", maxHops: null }), value => value.status !== "running");
  assert.equal(result.status, "complete", JSON.stringify(result));
  assert.equal((result.citations as unknown[]).length, 1);
  assert.ok(curatorSearch);
  assert.ok(result.derivedObservationId);
  const wake = await h.wake("What color is the lantern?", { runId: "following-synthesis" });
  assert.match(wake?.contextBlocks?.join("\n") ?? "", /The lantern is cobalt/);
  const keepAlive = setInterval(() => {}, 1000);
  try {
    const pending = await h.call("deep_thought", { question: "cancel this investigation", fresh: true });
    assert.equal(pending.status, "running", JSON.stringify(pending));
    await eventually(() => canceled.signal.aborted, Boolean);
    assert.equal((await h.call("deep_thought", { jobId: pending.jobId, cancel: true })).status, "cancelled");
  } finally { clearInterval(keepAlive); }
});

test("OODA recall rhythms reuse the same unscoped audience as Whisperer and respect scoped overrides", async t => {
  const h = await oodaMemory(t, { steward: { ...steward, overnight: {
    voltaireEnabled: false, postmortemsEnabled: false, recallChatTypes: ["direct", "channel"],
  } }, sessionRecall: { scope: "all", scopeByChatType: { channel: "thread" } } });
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url: URL | string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (!String(url).includes("steward.phase3.test")) return decisionReply(body);
    calls++;
    const output = body.input.find((item: { type: string }) => item.type === "function_call_output");
    if (!output) return tool("search_memory", { bm25Query: "cobalt", vectorQuery: "cobalt", corpora: ["sessions"] });
    const { results } = JSON.parse(String(output.output));
    return tool("submit_result", { status: "complete", answer: "The lantern is cobalt.", confidence: "high",
      citations: [{ source: results[0].path, quote: "Remember the cobalt lantern." }] });
  });
  await h.service.start();
  await h.sync();
  const path = join(h.state, MEMORY_DATABASE);
  const now = Date.now();
  for (const chatType of ["channel", "direct"]) for (const days of [7, 14]) {
    writeRecallBatch(path, [{ kind: "query", record: { agentId: "bill", eventKey: chatType + days, source: "whisperer",
      createdAtMs: now - days * 86_400_000 + 3_600_000, sessionKey: h.main.context.sessionKey, chatType,
      provider: "slack", accountId: "work", senderId: "U_MIRA", vecQuery: "What color is the lantern?",
      queryFallback: false, corpora: ["sessions"], rankingMode: "decision", outcome: "emitted", hits: [] } }]);
  }
  const run = () => h.rpc("steward.overnight", { run: true });
  const first = await run();
  assert.partialDeepStrictEqual(first, { savedObservations: 2 }, JSON.stringify(first));
  using db = new DatabaseSync(path, { readOnly: true });
  const audiences = db.prepare("SELECT audience_key FROM derived_observations ORDER BY audience_key").all();
  assert.match(String(audiences[0]?.audience_key), /^caller:/);
  assert.equal(audiences[1]?.audience_key, "ooda:bill");
  assert.equal(calls, 4);
  assert.partialDeepStrictEqual(await run(), { savedObservations: 0 });
  assert.equal(calls, 4);
});

test("OODA workers extract and publish facts, reconstruct episodes, grade feelings, and correlate durable delivery", async t => {
  const h = await oodaMemory(t, { decisionModel: decisions, recallLedger: { enabled: true },
    steward: { ...steward, outcomeLedger: { matchWindowMs: 500 } },
    extraction: { enabled: true, publish: true, intervalMinutes: 0 },
    responseAudit: { enabled: true, intervalMinutes: 0, deadlineMs: 0 }, insideOut: { enabled: false } }, "matrix");
  const { sessionId, runId, principal } = h.main.context;
  const fact = "The cobalt lantern is stored in the west cabinet.";
  const seen: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL | string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    seen.push(body);
    if (String(url).endsWith("/v1/extractions")) {
      return Response.json({ model: body.model, answers: { memories: { type: "list", value: [fact] } } });
    }
    return decisionReply(body);
  });
  await h.service.start();
  await h.sync();
  const search = await h.call("memory_search", { bm25Query: "cobalt", vectorQuery: "cobalt", corpora: ["sessions"] });
  const hit = (search.results as { path: string }[])[0]!;
  assert.equal((await h.call("memory_get", { path: hit.path })).status, "ok");
  h.writer.appendEvent(sessionId, { kind: "tool_call", role: "assistant", runId, payload: { toolName: "memory_search" } });
  const parent = h.writer.getSessionById(sessionId).activeLeafEventId!;
  await delay(2);
  h.writer.appendEvent(sessionId, { kind: "user", role: "user", visibility: { isBot: false }, payload: { text: "Abandoned detour." } });
  h.writer.setActiveLeaf(sessionId, parent);
  const reply = h.writer.appendEvent(sessionId, { kind: "assistant", role: "assistant", runId, payload: { text: fact, model: "fixture" } });
  h.writer.recordOutboundIntent({ operationId: "phase3-delivery", sessionId, runId, medium: principal.medium, status: "committed",
    target: { channelId: principal.channelId!, threadId: principal.threadId }, platformReceipt: { externalId: "phase3-receipt" } });
  writeFileSync(`${h.dbPath}.intent-actions`, JSON.stringify({ "phase3-delivery": "post" }));
  await delay(5);
  const feedback = h.commit(h.main.context.sessionKey, principal, "Thanks, the lantern is right where you said.");
  h.writer.appendEvent(sessionId, { kind: "assistant", role: "assistant", payload: { text: "Glad you found it." } });
  // Identity writes are coalesced independently of transcript commits. Audit after the identity it should link exists.
  await eventually(() => h.call("memory_people_inspect", { view: "people" }), ({ people }) =>
    Array.isArray(people) && people.some(person => {
      const identities = record(person)?.identities;
      return Array.isArray(identities) && identities.some(identity => {
        const found = record(identity);
        return found?.provider === principal.medium && found.accountScope === principal.accountId && found.externalId === principal.userId;
      });
    }));
  const setup = resolveOodaConfig(h.host);
  const reader = new ResponseTranscriptSource(h.dbPath, "bill", { transcriptSource: setup.env.transcriptSource });
  const reconstructed = await reader.admit(sessionId, setup.config.responseAudit);
  const entry = reconstructed.value && "episodes" in reconstructed.value ? reconstructed.value.episodes[0] : undefined;
  assert.ok(entry);
  assert.equal(entry.senderId, principal.userId);
  assert.equal(entry.request[0]?.text, "Remember the cobalt lantern.");
  assert.equal(entry.memorySearchCalls, 1);
  assert.equal(entry.answer[0]?.text, fact);
  assert.equal(entry.feedback[0]?.seq, feedback.event.seq);
  const audited = record(await h.rpc("responses.audit"));
  assert.equal(record(audited?.coverage)?.evaluated, 1, JSON.stringify(audited));
  const extraction = record(await h.rpc("extract.run", { since: 0 }));
  assert.equal(extraction?.accepted, 1, JSON.stringify(extraction));
  const report = record(await h.rpc("extract.report"));
  assert.match(JSON.stringify(report), /west cabinet/);
  assert.match(JSON.stringify(report), new RegExp(reply.eventId));
  const page = record(await h.rpc("extract.report", { limit: 1 }))!;
  assert.equal((page.memories as unknown[]).length, 1);
  assert.deepEqual(page.sessions, []);
  assert.equal(typeof page.next, "string");
  const continued = record(await h.rpc("extract.report", { limit: 1, after: page.next }))!;
  assert.deepEqual(continued.memories, []);
  assert.deepEqual(continued.sessions, report!.sessions);
  assert.equal(continued.next, undefined);
  const extracted = await h.call("memory_search", { bm25Query: "cabinet", vectorQuery: "cabinet", corpora: ["extracted"] });
  assert.match(JSON.stringify(extracted.results), /west cabinet/);
  const graded = record(await h.rpc("emotions.run"));
  assert.equal(graded?.reviewed, 1, JSON.stringify(graded));
  assert.match(JSON.stringify(seen), /Thanks, the lantern is right where you said/);
  const shelf = join(h.state, MEMORY_DATABASE);
  await delay(500);
  const outcome = record(await h.rpc("steward.outcomes", { run: true }));
  assert.equal(outcome?.status, "ok", JSON.stringify(outcome));
  {
    using db = new DatabaseSync(shelf, { readOnly: true });
    assert.ok(Number(db.prepare("SELECT count(*) n FROM recall_queries WHERE run_id=?").get(runId)?.n) > 0);
    assert.ok(Number(db.prepare("SELECT count(*) n FROM recall_reads WHERE run_id=?").get(runId)?.n) > 0);
    const signals = db.prepare("SELECT signals_json FROM memory_outcomes WHERE session_id=?").all(sessionId);
    const evidence = signals.map(row => record(JSON.parse(String(row.signals_json))));
    assert.ok(evidence.some(row => row?.outboundDelivered === true && row.outboundIntentId === "phase3-delivery" &&
      row.replyEventId === reply.eventId && typeof row.responseEpisodeId === "string"), JSON.stringify(evidence));
    const human = record(JSON.parse(String(db.prepare("SELECT result FROM response_results WHERE status='ok'").get()?.result)).human);
    assert.equal(human?.provider, "matrix");
    assert.equal(JSON.parse(String(human?.key))[0], "matrix");
    assert.ok(human?.personId, "native provider resolves the linked People identity");
    const grade = db.prepare("SELECT sender_id,message_id,joy,error FROM inside_out WHERE message_id=?").get(feedback.event.eventId);
    assert.deepEqual({ ...grade }, { sender_id: principal.userId, message_id: feedback.event.eventId, joy: 0.95, error: null });
  }
  using db = new DatabaseSync(shelf, { readOnly: true });
  const person = db.prepare("SELECT person_id FROM person_identities WHERE provider='matrix' AND external_id=?").get(principal.userId!)?.person_id;
  assert.ok(person);
  const preview = record(await h.rpc("emotions.purge", { person, grades: true, dryRun: true }));
  assert.equal(preview?.status, "preview");
  assert.equal(preview.grades, 1);
  assert.equal(db.prepare("SELECT joy FROM inside_out WHERE message_id=?").get(feedback.event.eventId)?.joy, 0.95);
  assert.equal(db.prepare("SELECT generation FROM inside_out_person_generations WHERE person_id=?").get(String(person)), undefined);
});

test("on-demand Steward runs without a scheduled lane and bootstraps a first grounded People dossier", async t => {
  const h = await oodaMemory(t, { steward: { ...steward, captainsLog: { lookbackMinutes: 0 },
    expectations: { lookbackMinutes: 0, sweep: false }, crystals: { autoRecluster: false } }, decisionModel: decisions });
  const { principal, sessionKey } = h.main.context;
  const historical = h.commit(sessionKey, principal, "I lead the Cobalt Operations group.", false, Date.now() - 36 * 3_600_000);
  // Also ensure the latest completed UTC day has a confirmed human sighting.
  const yesterday = new Date();
  yesterday.setUTCHours(0, 0, 0, 0);
  const recent = h.commit(sessionKey, principal, "I lead the Cobalt Operations group.", false, yesterday.getTime() - 3_600_000);
  let modelCalls = 0;
  t.mock.method(globalThis, "fetch", async (url: URL | string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (!String(url).includes("steward.phase3.test")) return decisionReply(body);
    modelCalls++;
    const input = (body.input as { role?: string; content?: string }[]).find(item => item.role === "user")?.content ?? "";
    if (input.includes("Evidence excerpts (user")) {
      const handle = /\[([^\]]+)\][^\n]+user: I lead the Cobalt Operations group\./u.exec(input)?.[1];
      assert.ok(handle, input);
      return answer({ status: "learned", summary: "Role established from the speaker's own words.", proposals: [
        { section: "role", statement: "Leads the Cobalt Operations group.", scope: "Cobalt Operations", reason: "Self-reported role.",
          epistemicType: "reported", confidence: "high", citedHandles: [handle] },
      ] });
    }
    if (String(body.instructions).includes("Distill recent eligible session activity")) {
      assert.match(input, /Cobalt Operations/);
      return answer({ shouldAppend: true, entries: [{ topic: "Cobalt Operations", summary: "Mira leads Cobalt Operations." }] });
    }
    if (record(record(record(body.text)?.format)?.schema)?.properties &&
        JSON.stringify(record(record(body.text)?.format)?.schema).includes('"expectations"')) {
      assert.match(input, /Cobalt Operations/);
      return answer({ expectations: [{ kind: "commitment", summary: "Check Cobalt inventory", expectedState: "Inventory checked", sessionRefs: ["s1"] }] });
    }
    assert.fail("Unexpected Steward request: " + JSON.stringify(body));
  });
  await h.service.start();
  const before = record(await h.rpc("steward.status"));
  assert.equal(before?.enabled, false);
  assert.deepEqual(before.counts, []);
  assert.equal(modelCalls, 0);
  const published = record(await h.rpc("steward.run", { kind: "people_shadow" }));
  assert.equal(record(published?.learned)?.claimsAdded, 1, JSON.stringify(published));
  const people = record(await h.rpc("people.status"));
  assert.equal(people?.dossiers, 1);
  const view = await h.call("memory_people_inspect", { view: "person", identity: {
    provider: "slack", accountScope: "work", externalId: principal.userId,
  } });
  const evidence = JSON.stringify(view);
  assert.match(evidence, /Leads the Cobalt Operations group/);
  assert.ok(evidence.includes(`#${recent.event.seq}`) || evidence.includes(`#${historical.event.seq}`));
  const preview = record(await h.rpc("steward.run", { kind: "captains_log", dryRun: true }));
  assert.equal(preview?.status, "preview");
  assert.equal(existsSync(String(preview?.filePath)), false);
  const log = record(await h.rpc("steward.captains-log"));
  assert.equal(log?.status, "appended", JSON.stringify(log));
  const expectations = record(await h.rpc("steward.expectations", { run: true }));
  assert.ok(Number(expectations?.sessions) > 0, JSON.stringify(expectations));
  assert.match(JSON.stringify(await h.rpc("steward.expectations")), /Check Cobalt inventory/);
  assert.match(JSON.stringify(await h.rpc("steward.crystals", { run: true })), /status/);
});

test("CLI routes via a real 0600 socket and reads offline without DB writes, WALs or migrations", async t => {
  const h = await oodaMemory(t);
  const config = join(h.root, "operator.json"), socket = join(h.root, ".ooda", "ooda.sock");
  mkdirSync(join(h.root, ".ooda"));
  writeFileSync(config, JSON.stringify({ agent: { id: "bill", stateDir: ".", workspace: "workspace" }, api: { socketPath: socket } }));
  const call = async (...command: string[]) => JSON.parse((await exec(process.execPath,
    [cliPath, "--config", config, "--json", ...command])).stdout);
  const requests: { method?: string; url?: string; body: unknown }[] = [];
  await h.service.start();
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push({ method: req.method, url: req.url, body });
    try {
      const result = await h.rpc(req.url!.split("/").at(-1)!, body.params);
      res.end(JSON.stringify({ ok: true, result }));
    } catch (e) { res.statusCode = 500; res.end(JSON.stringify({ ok: false, error: { message: String(e) } })); }
  });
  await new Promise<void>(done => server.listen(socket, done));
  chmodSync(socket, 0o600);
  try {
    const status = await call("steward", "status", "--kind", "people_shadow");
    assert.equal(status.agentId, "bill");
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.method, "POST");
    assert.equal(requests[0]?.url, "/v1/plugins/unblock-memory/rpc/steward.status");
    const { requestId, ...sent } = record(record(requests[0]?.body)?.params)!;
    assert.ok(typeof requestId === "string" && requestId.length > 0);
    assert.deepEqual(sent, { kind: "people_shadow", agentId: "bill" });
    const missing = join(h.root, "nonexistent", "path.json"), command = ["emotions", "purge", "--person", "x"];
    for (const useEnv of [false, true]) {
      await assert.rejects(exec(process.execPath, [cliPath, ...(useEnv ? [] : ["--config", missing]), ...command], {
        env: { ...process.env, HOME: h.root, OODA_CONFIG: useEnv ? missing : config },
      }), error => {
        assert.equal(record(error)?.code, 1);
        assert.match(String(record(error)?.stderr), /ENOENT.*nonexistent\/path\.json/);
        return true;
      });
      assert.equal(requests.length, 1, "missing explicit config must not reach even a live default socket");
    }
  } finally { await new Promise<void>((done, fail) => server.close(error => error ? fail(error) : done())); }
  await h.service.stop();
  const empty = await call("extract", "report");
  assert.equal(empty.status, "not_run");
  mkdirSync(h.state, { recursive: true });
  const dbPath = join(h.state, MEMORY_DATABASE);
  const work = new WorkStore(dbPath);
  work.enqueue({ kind: "phase3", scope: "bill", mode: "run" });
  work.close();
  const before = readFileSync(dbPath), files = readdirSync(h.state).sort(), time = statSync(dbPath).mtimeMs;
  const status = await call("steward", "status");
  assert.ok(status.counts.some((row: { kind: string }) => row.kind === "phase3"));
  for (const command of [["diagnostics"], ["extract", "report"], ["responses", "report"], ["emotions", "report"], ["people", "status"]]) {
    await call(...command);
  }
  assert.deepEqual(readdirSync(h.state).sort(), files);
  assert.equal(statSync(dbPath).mtimeMs, time);
  assert.deepEqual(readFileSync(dbPath), before);
  assert.equal(existsSync(dbPath + "-wal"), false);
  writeFileSync(join(h.root, "ooda.lock"), JSON.stringify({ pid: process.pid }));
  await assert.rejects(call("extract", "run"), /daemon PID .* is live.*refused extract.run/);
  assert.deepEqual(readFileSync(dbPath), before);
});

test("Captain's Log previews through the CLI and RPC leave a cold store untouched", async t => {
  const h = await oodaMemory(t, { corpora: [memoryCorpus], people: { enabled: false }, steward: {
    ...steward, captainsLog: { excludeChatTypes: [], lookbackMinutes: 0 },
  } });
  t.mock.method(globalThis, "fetch", async () => answer({ shouldAppend: true, entries: [
    { topic: "Cobalt lantern", summary: "Mira asked us to remember the lantern." },
  ] }));
  await h.service.start();
  const socket = join(h.root, "preview.sock"), config = join(h.root, "preview.json");
  writeFileSync(config, JSON.stringify({ agent: { id: "bill" }, api: { socketPath: socket } }));
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    try {
      const result = await h.rpc(req.url!.split("/").at(-1)!, JSON.parse(Buffer.concat(chunks).toString()).params);
      res.end(JSON.stringify({ ok: true, result }));
    } catch (error) { res.statusCode = 500; res.end(JSON.stringify({ ok: false, error: { message: String(error) } })); }
  });
  await new Promise<void>(done => server.listen(socket, done));
  chmodSync(socket, 0o600);
  t.after(() => new Promise<void>(done => server.close(() => done())));
  const pluginFiles = () => readdirSync(h.root, { recursive: true }).filter(path =>
    typeof path === "string" && (/\.sqlite(?:-wal|-shm)?$|\.md$|\.unblock-memory-captains-log\.lock$/u.test(path)));
  assert.deepEqual(pluginFiles(), []);
  const { stdout } = await exec(process.execPath, [cliPath, "--config", config, "--json", "steward", "run", "--kind", "captains_log", "--dry-run"]);
  assert.equal(JSON.parse(stdout).status, "preview");
  assert.deepEqual(pluginFiles(), []);
  assert.equal(record(await h.rpc("steward.captains-log", { dryRun: true }))?.status, "preview");
  assert.deepEqual(pluginFiles(), []);
});

test("CLI resolves OODA_CONFIG and cwd sockets, rejects wrong targets, and reports terminal failures and cancellation", async t => {
  const h = await oodaMemory(t, { indexFile: "broken-index", decisionModel: { ...decisions, timeoutMs: 60_000 } });
  const configDir = join(h.root, "config"), socket = join(h.root, "rpc.sock");
  mkdirSync(configDir);
  mkdirSync(join(h.state, "broken-index"), { recursive: true });
  const configPath = join(configDir, "author.json");
  const config = { agent: { id: "${PHASE3_AGENT}", stateDir: "..", workspace: "../workspace" },
    api: { socketPath: "${PHASE3_SOCKET}" } };
  writeFileSync(configPath, JSON.stringify(config));
  writeFileSync(join(h.root, "ooda.json"), JSON.stringify({ api: { enabled: false } }));
  const run = (...args: string[]) => exec(process.execPath, [cliPath, "--json", ...args], { cwd: h.root,
    env: { ...process.env, OODA_CONFIG: "config/author.json", PHASE3_AGENT: "bill", PHASE3_SOCKET: "../rpc.sock" } });
  let requests = 0;
  await h.service.start();
  const server = createServer(async (req, res) => {
    requests++;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    try {
      const result = await h.rpc(req.url!.split("/").at(-1)!, JSON.parse(Buffer.concat(chunks).toString()).params);
      res.end(JSON.stringify({ ok: true, result }));
    } catch (error) { res.statusCode = 400; res.end(JSON.stringify({ ok: false, error: { message: String(error) } })); }
  });
  await new Promise<void>(done => server.listen(socket, done));
  chmodSync(socket, 0o600);
  t.after(() => new Promise<void>(done => server.close(() => done())));
  assert.equal(JSON.parse((await run("steward", "status", "--timeout-ms", "0")).stdout).agentId, "bill");
  assert.equal(JSON.parse((await run("--socket", "rpc.sock", "steward", "status")).stdout).agentId, "bill");
  await assert.rejects(run("--agent", "someone-else", "emotions", "purge", "--person", "unknown"), /agent mismatch.*someone-else.*bill/);
  await assert.rejects(run("sync", "run", "--wait"), error => {
    const failure = record(error);
    assert.equal(failure?.code, 1);
    const result = JSON.parse(String(failure?.stdout));
    assert.equal(result.status, "failed");
    assert.equal(result.sessionSync.status, "failed");
    return true;
  });
  const admission = JSON.parse((await run("sync", "run", "--no-wait")).stdout);
  assert.ok(["started", "already_running"].includes(admission.status));
  const before = requests;
  await assert.rejects(run("--config", "ooda.json", "--socket", "rpc.sock", "sync", "run"), /API is disabled/);
  assert.equal(requests, before, "disabled API must not call even an explicitly named socket");

  let entered = latch(), cancelled = latch();
  t.mock.method(globalThis, "fetch", (_url: URL | string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
    entered.resolve();
    const signal = init.signal!;
    const abort = () => { cancelled.resolve(); reject(signal.reason); };
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  }));
  const since = JSON.stringify({ since: 0 });
  const timed = assert.rejects(run("--timeout-ms", "4000", "extract", "run", "--params", since), /timed out|TimeoutError|operation was aborted/i);
  await Promise.race([
    entered.promise,
    timed.then(() => { throw new Error("CLI timed out before extract.run reached mocked fetch"); }),
  ]);
  await timed;
  await cancelled.promise;

  entered = latch(); cancelled = latch();
  const interrupted = run("extract", "run", "--params", since, "--timeout-ms", "0");
  const rejected = assert.rejects(interrupted, /Interrupted/);
  await Promise.race([
    entered.promise,
    rejected.then(() => { throw new Error("CLI exited before extract.run reached mocked fetch"); }),
  ]);
  interrupted.child.kill("SIGINT");
  await rejected;
  await cancelled.promise;
});

test("invalid RPC arguments and unsupported dry runs never create a writable store", async t => {
  const h = await oodaMemory(t, { corpora: [memoryCorpus], people: { enabled: false } });
  await h.service.start();
  const path = join(h.state, MEMORY_DATABASE);
  assert.equal(existsSync(path), false);
  for (const [method, params, message] of [
    ["sync.run", { wait: "false" }, /wait must be a boolean/],
    ["steward.requeue", {}, /scope is required/],
    ["emotions.purge", { person: "p", grades: 1 }, /grades must be a boolean/],
    ["emotions.run", { dryRun: true }, /does not support dryRun/],
    ["extract.run", { since: "2026-02-31" }, /valid date/],
    ["steward.run", { kind: "outcome_ledger", dryRun: true }, /does not support dryRun/],
    ["steward.crystals", { run: true, tier: "not-a-tier" }, /tier must be one of/],
    ["steward.expectations", { run: true, status: "not-a-status" }, /status must be one of/],
    ["steward.skills", { run: true, kind: "not-a-kind" }, /kind must be one of/],
    ["responses.annotate", { date: "2026-12-01", kind: "not-a-kind", note: "Test" }, /kind must be one of/],
    ["emotions.report", { emotion: "not-an-emotion" }, /emotion must be one of/],
    ["extract.report", { after: "not-a-cursor" }, /continuation cursor/],
    ["responses.retry-failed", { agentId: "other" }, /agent mismatch/],
  ] as const) await assert.rejects(h.rpc(method, params), message);
  assert.equal(record(await h.rpc("emotions.purge", { person: "p", dryRun: true }))?.grades, 0);
  assert.equal(existsSync(path), false);
});

test("skill apply yields during a contended lock, aborts, then applies after an unlimited wait", async t => {
  const h = await oodaMemory(t, { corpora: [memoryCorpus, { name: "skills", kind: "skills", paths: ["skills"] }] });
  const dir = join(h.workspace, "skills", "lantern");
  mkdirSync(dir, { recursive: true });
  mkdirSync(h.state, { recursive: true });
  const target = join(dir, "SKILL.md"), lock = join(dir, ".SKILL.md.apply.lock");
  const content = "---\nname: lantern\ndescription: Maintain the lantern.\n---\n";
  const store = new WorkStore(join(h.state, MEMORY_DATABASE));
  const { proposal: { id } } = upsertSkillProposal(store.db, { agentId: "bill", kind: "new_skill", skillName: "lantern",
    skillPath: "lantern/SKILL.md", title: "Lantern maintenance", rationale: "Repeatable workflow", proposedContent: content });
  store.close();
  await h.service.start();
  await h.rpc("steward.skill-review", { id, approve: true });
  writeFileSync(lock, "{}");
  const controller = new AbortController();
  const rejected = assert.rejects(h.rpc("steward.skill-apply", { id, lockWaitMs: 250, lockStaleMs: 0 }, controller.signal), /operator cancelled|AbortError/);
  await delay(10);
  assert.equal(record(await h.rpc("sync.status"))?.status, "idle");
  controller.abort(new Error("operator cancelled"));
  await rejected;
  assert.equal(existsSync(target), false);
  const pending = h.rpc("steward.skill-apply", { id, lockWaitMs: 0, lockStaleMs: 0 });
  await delay(10);
  unlinkSync(lock);
  assert.equal(record(await pending)?.status, "applied");
  assert.equal(readFileSync(target, "utf8"), content);
});

test("commit sync retries without an interval after a foreign lease or a failed start", async t => {
  for (const trigger of ["foreign lease", "failed start"] as const) await t.test(trigger, async t => {
    const h = await oodaMemory(t);
    mkdirSync(h.state, { recursive: true });
    const store = new WorkStore(join(h.state, MEMORY_DATABASE));
    t.after(() => store.close());
    let claim: ReturnType<WorkStore["claim"]>;
    if (trigger === "foreign lease") {
      const key = { kind: "session_sync", scope: "bill", mode: "run" } as const;
      store.enqueue({ ...key, dueAt: 0 });
      claim = store.claim({ ...key, owner: "another daemon", leaseMs: 60_000 });
      assert.ok(claim);
    }
    const attempted = latch();
    const start = QmdMemoryRuntime.prototype.beginSessionSync;
    t.mock.method(QmdMemoryRuntime.prototype, "beginSessionSync", async function (this: QmdMemoryRuntime, ...args: Parameters<typeof start>) {
      if (trigger === "failed start") {
        attempted.resolve();
        throw new Error("transient sync admission failure");
      }
      const admitted = await start.apply(this, args);
      assert.equal(admitted.status, "already_running");
      attempted.resolve();
      return admitted;
    }, { times: 1 });
    await h.service.start();
    const committed = h.commit(h.main.context.sessionKey, h.main.context.principal, "Remember the heliotrope pendulum.");
    try { await Promise.race([attempted.promise, delay(2_000, undefined, { ref: false }).then(() => assert.fail("no sync admission attempt"))]); }
    finally { if (claim) store.commitWithDomain(claim, {}, () => {}); }
    await eventually(() => h.call("memory_sync_status"), receipt => receipt.status === "completed");
    const result = await h.call("memory_search", { query: "heliotrope pendulum" }, committed.context);
    assert.match(JSON.stringify(result.results), /heliotrope pendulum/u, "the automatic retry indexed the owed commit");
  });
});

test("a failed admitted sync retries the owed OODA commit with no periodic interval", async t => {
  const h = await oodaMemory(t, { syncIntervalMs: 0 });
  await h.service.start();
  await eventually(() => h.call("memory_sync_status"), receipt => receipt.status === "completed");
  const starts: number[] = [];
  const sync = QmdMemoryManager.prototype.syncSessions;
  t.mock.method(QmdMemoryManager.prototype, "syncSessions", async function (this: QmdMemoryManager, ...args: Parameters<typeof sync>) {
    starts.push(performance.now());
    if (starts.length <= 2) throw new Error("transient session index failure");
    return sync.apply(this, args);
  });
  const committed = h.commit(h.main.context.sessionKey, h.main.context.principal, "Remember the indigo metronome.");
  await eventually(() => h.call("memory_sync_status"), receipt => receipt.status === "failed" && receipt.error === "transient session index failure");
  await eventually(() => h.call("memory_sync_status"), receipt => receipt.status === "completed" && receipt.failed === 0);
  assert.equal(starts.length, 3);
  assert.ok(starts[1]! - starts[0]! >= 250, "the retry waits for the initial backoff");
  assert.ok(starts[2]! - starts[1]! >= 500, "consecutive failures increase the backoff");
  const result = await h.call("memory_search", { query: "indigo metronome" }, committed.context);
  assert.match(JSON.stringify(result.results), /indigo metronome/u);
});

test("a retrieval wake defers the commit-triggered sync until it settles or reaches its deadline", { timeout: 60_000 }, async t => {
  for (const release of ["settles", "deadline"] as const) await t.test(release, async t => {
    const h = await oodaMemory(t, { syncIntervalMs: 0, decisionModel: decisions,
      memoryWhisperer: { corpora: ["sessions"], cooldownTurns: 0 } });
    const recalling = latch(), finish = latch();
    t.after(() => finish.resolve());
    // Every wake whisperer's model call holds until `finish`: the retrieval wake stays in flight meanwhile.
    t.mock.method(globalThis, "fetch", async (_url: URL | string, init: RequestInit) => {
      recalling.resolve();
      await finish.promise;
      return decisionReply(JSON.parse(String(init.body)));
    });
    await h.service.start();
    await eventually(() => h.call("memory_sync_status"), receipt => receipt.status === "completed");
    let syncs = 0;
    const sync = QmdMemoryManager.prototype.syncSessions;
    t.mock.method(QmdMemoryManager.prototype, "syncSessions", function (this: QmdMemoryManager, ...args: Parameters<typeof sync>) {
      syncs++;
      return sync.apply(this, args);
    });
    const woke = h.wake("Where is the cobalt lantern?", { runId: `deferred-${release}`, deadlineMs: release === "deadline" ? 1_500 : 60_000 });
    await recalling.promise;
    const committed = h.commit(h.main.context.sessionKey, h.main.context.principal, "Remember the saffron gyroscope.");
    await delay(250);
    assert.equal(syncs, 0, "the commit sync waits for the in-flight retrieval wake");
    if (release === "settles") {
      finish.resolve();
      await woke;
    }
    // The deadline releases the hold even though recall is still blocked.
    await eventually(() => syncs, count => count === 1);
    finish.resolve();
    await woke;
    await eventually(() => h.call("memory_sync_status"), receipt => receipt.status === "completed");
    assert.equal(syncs, 1, "the deferred commit runs exactly one sync");
    const result = await h.call("memory_search", { query: "saffron gyroscope" }, committed.context);
    assert.match(JSON.stringify(result.results), /saffron gyroscope/u);
  });
});

test("overlapping retrieval wakes cannot defer an owed commit sync past maxWakeDeferralMs", async t => {
  for (const maxWakeDeferralMs of [300, 0]) await t.test(`maxWakeDeferralMs=${maxWakeDeferralMs}`, async t => {
    const lifetime = new AbortController();
    t.after(() => lifetime.abort());
    const starts: number[] = [];
    const runtime = {
      beginSessionSync: async () => { starts.push(performance.now()); return { status: "started", completion: Promise.resolve("completed") }; },
      waitForSessionSync: () => undefined,
    } as unknown as QmdMemoryRuntime;
    const coalescer = createCommitCoalescer({
      agentId: "bill", stores: {} as never, runtime, runtimeInit: { cfg: {}, agentId: "bill" }, sessionSyncEnabled: true,
      retry: { initialMs: 250, maxMs: 30_000 }, maxWakeDeferralMs, signal: lifetime.signal,
      logger: { info() {}, warn() {}, error() {}, debug() {} } as never, warn: error => assert.fail(String(error)),
    });
    t.after(() => coalescer.cancelTimer());
    // Wakes overlap so at least one is always in flight: the owed sync is never released by "last wake settled".
    let release = coalescer.beginWake();
    const committed = performance.now();
    coalescer.queue(true);
    for (let hop = 0; hop < 16; hop++) {
      await delay(50);
      const next = coalescer.beginWake();
      release();
      release = next;
    }
    const overlapEnded = performance.now();
    if (maxWakeDeferralMs) {
      assert.equal(starts.length, 1, "the owed sync ran while wakes were still in flight");
      assert.ok(starts[0]! - committed >= maxWakeDeferralMs, "wakes still deferred the sync up to the bound");
      assert.ok(starts[0]! < overlapEnded, "the bound, not the last wake settling, released the sync");
    } else {
      assert.equal(starts.length, 0, "0 keeps the sync deferred until every wake settles");
    }
    release();
    await eventually(() => starts.length, count => count >= 1);
    await delay(100);
    assert.equal(starts.length, 1, "one owed commit runs exactly one sync");
  });
});

test("syncRetryMs and syncRetryMaxMs configure the failed commit-sync backoff", async t => {
  const h = await oodaMemory(t, { syncIntervalMs: 0, syncRetryMs: 600, syncRetryMaxMs: 600 });
  await h.service.start();
  await eventually(() => h.call("memory_sync_status"), receipt => receipt.status === "completed");
  const starts: number[] = [];
  const sync = QmdMemoryManager.prototype.syncSessions;
  t.mock.method(QmdMemoryManager.prototype, "syncSessions", async function (this: QmdMemoryManager, ...args: Parameters<typeof sync>) {
    starts.push(performance.now());
    if (starts.length <= 2) throw new Error("purge could not certify yet");
    return sync.apply(this, args);
  });
  h.commit(h.main.context.sessionKey, h.main.context.principal, "Remember the cobalt escapement.");
  await eventually(() => h.call("memory_sync_status"), receipt => receipt.status === "failed");
  await eventually(() => h.call("memory_sync_status"), receipt => receipt.status === "completed" && receipt.failed === 0);
  assert.equal(starts.length, 3);
  assert.ok(starts[1]! - starts[0]! >= 600, "the first retry waits the configured syncRetryMs");
  assert.ok(starts[2]! - starts[1]! >= 600, "the doubled backoff is capped at syncRetryMaxMs, not below it");
  assert.ok(starts[2]! - starts[1]! < 2400, "the doubled backoff never exceeds syncRetryMaxMs");
  for (const invalid of [{ syncRetryMs: 0 }, { syncRetryMs: 1.5 }, { syncRetryMs: 500, syncRetryMaxMs: 499 }]) {
    assert.throws(() => resolveOodaConfig({ ...h.host, pluginConfig: { ...h.host.pluginConfig, ...invalid } }), /syncRetry/u);
  }
});

test("OODA plugin config resolves and validates qmdMaintenance like the OpenClaw surface", async t => {
  const h = await oodaMemory(t);
  const resolve = (qmdMaintenance: unknown) =>
    resolveOodaConfig({ ...h.host, pluginConfig: { ...h.host.pluginConfig, qmdMaintenance } }).config.qmdMaintenance;
  assert.equal(resolveOodaConfig(h.host).config.qmdMaintenance.supersededOptimizeIntervalMs, 600_000);
  assert.deepEqual(resolve({ supersededOptimizeIntervalMs: 0, vacuumMinFreelistRatio: 0.5, vacuumCooldownMs: 0, incrementalVacuumPages: 0 }), {
    supersededOptimizeIntervalMs: 0, vacuumMinFreelistRatio: 0.5, vacuumCooldownMs: 0, incrementalVacuumPages: 0,
    shutdownFlushTimeoutMs: 5000,
  });
  for (const invalid of [{ vacuumMinFreelistRatio: 2 }, { vacuumCooldownMs: -1 }, { incrementalVacuumPages: 0.5 }, { unknown: 1 }]) {
    assert.throws(() => resolve(invalid), /qmdMaintenance/u, JSON.stringify(invalid));
  }
});

test("a throwing OODA disposer does not skip later cleanup or strand the replacement", async t => {
  const h = await oodaMemory(t);
  const subscribe = h.host.transcripts.onCommitted.bind(h.host.transcripts);
  t.mock.method(h.host.transcripts, "onCommitted", (listener: Parameters<typeof subscribe>[0]) => {
    const unsubscribe = subscribe(listener);
    return () => { unsubscribe(); throw new Error("first disposer failed"); };
  }, { times: 1 });
  let retired = 0;
  h.host.onEphemeralSessionEnded = () => () => { retired++; };
  await h.service.start();
  await h.sync();
  await h.service.onConfigReload!({ ...h.host.pluginConfig, wakeDeadlineMs: 17 });
  assert.equal(retired, 1, "a later disposer ran");
  assert.equal(h.listeners.size, 1, "only the replacement owns the transcript listener");
  assert.equal(h.contributors[0]?.deadlineMs, 17);
  assert.equal(record(await h.rpc("sync.status"))?.status, "completed");
});

test("a completed runtime retirement still installs settings after People cleanup fails", async t => {
  const h = await oodaMemory(t);
  await h.service.start();
  await h.sync();
  h.commit(h.main.context.sessionKey, h.main.context.principal, "Remember this change.");
  await eventually(() => h.call("memory_people_inspect", { view: "people" }), value => Number(value.count ?? (value.people as unknown[])?.length) > 0);
  const close = PeopleStore.prototype.close;
  const failure = t.mock.method(PeopleStore.prototype, "close", function (this: PeopleStore) {
    close.call(this);
    throw new Error("injected People drain failure");
  }, { times: 1 });
  assert.ok(h.service.onConfigReload);
  await h.service.onConfigReload({ ...h.host.pluginConfig, wakeDeadlineMs: 17 });
  assert.equal(h.contributors[0]?.deadlineMs, 17);
  failure.mock.restore();
  assert.ok(record(await h.rpc("sync.status"))?.status);
  await h.sync();
});

test("a failed QMD retirement fences OODA's next generation", async t => {
  const h = await oodaMemory(t);
  await h.service.start();
  await h.sync();
  const close = QmdMemoryManager.prototype.close;
  t.mock.method(QmdMemoryManager.prototype, "close", async function (this: QmdMemoryManager) {
    await close.call(this);
    throw new Error("QMD ownership unconfirmed");
  }, { times: 1 });
  await assert.rejects(async () => h.service.onConfigReload!({ ...h.host.pluginConfig, wakeDeadlineMs: 17 }), /QMD ownership unconfirmed/u);
  await assert.rejects(async () => h.service.start(), /QMD ownership unconfirmed/u);
  await assert.rejects(h.rpc("sync.status"), /not running/u);
  assert.equal(h.listeners.size, 0, "neither the retired generation nor a new generation admits commits");
});

test("People publishing honors both opt-outs and reuses a weekly manifest; backfill dates don't overwrite newer sightings", async t => {
  const h = await oodaMemory(t, { steward, decisionModel: decisions,
    people: { learning: { enabled: false, agents: { bill: { enabled: true } }, nightly: false } } });
  const { principal, sessionKey } = h.main.context;
  const midnight = new Date();
  midnight.setUTCHours(0, 0, 0, 0);
  const older = midnight.getTime() - 36 * 3_600_000;
  const day = shiftDate(midnight.toISOString().slice(0, 10), -2);
  const backfill = { ...principal, userName: "Historical Name" };
  const oldOnly = { ...backfill, userId: "U_BACKFILL" };
  h.commit(sessionKey, backfill, "This is an earlier observation.", false, older);
  h.commit("slack:direct:backfill", oldOnly, "This person hasn't reappeared.", false, older + 100);
  t.mock.method(globalThis, "fetch", async () => answer({ status: "no_change", summary: "No new material.", proposals: [] }));
  await h.service.start();
  const peopleRun = async () => record(await h.rpc("steward.run", { kind: "people_shadow" }))!.inventory as Record<string, unknown>[];
  const reload = (learning: Record<string, unknown>) => h.service.onConfigReload!({ ...h.host.pluginConfig, people: { learning } });
  assert.deepEqual((await peopleRun()).map(item => item.status), ["disabled", "disabled"]);
  await reload({ enabled: true, agents: { bill: { enabled: false } }, nightly: false });
  assert.deepEqual((await peopleRun()).map(item => item.status), ["disabled", "disabled"]);
  await reload({ enabled: true, nightly: false });
  h.commit(sessionKey, principal, "I use my current name.");
  await eventually(() => h.call("memory_people_inspect", { view: "person", identity: {
    provider: principal.medium, accountScope: principal.accountId, externalId: principal.userId,
  } }), value => value.status === "ok");
  const weekly = record(await h.rpc("people.inventory", { kind: "weekly", day }))!;
  assert.equal(record(weekly.manifest)?.id, `weekly:${day}`);
  const inventory = await peopleRun();
  assert.deepEqual(inventory.map(item => item.status), ["disabled", "fresh"]);
  assert.equal(inventory[1]?.runId, `weekly:${day}`);
  using db = new DatabaseSync(join(h.state, MEMORY_DATABASE), { readOnly: true });
  const sighting = db.prepare("SELECT display_name,last_seen_at FROM person_identities WHERE external_id=?");
  assert.equal(sighting.get(principal.userId!)?.display_name, principal.userName);
  assert.ok(String(sighting.get(principal.userId!)?.last_seen_at) > new Date(older).toISOString());
  assert.equal(sighting.get(oldOnly.userId)?.last_seen_at, new Date(older + 100).toISOString());
});

test("Inside Out discards an in-flight grade on branch rewrite and keeps unclosed reasoning text", async t => {
  const h = await oodaMemory(t, { decisionModel: decisions });
  const { sessionId, sessionKey, principal } = h.main.context;
  const assistant = h.writer.appendEvent(sessionId, { kind: "assistant", role: "assistant", payload: { text: "It is cobalt." } });
  h.commit(sessionKey, principal, "Thanks, it matches!");
  const entered = latch(), finish = latch();
  let observed = "";
  let defer = true;
  t.mock.method(globalThis, "fetch", async (_url: URL | string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    observed += JSON.stringify(body);
    if (defer) { entered.resolve(); await finish.promise; }
    return decisionReply(body);
  });
  await h.service.start();
  const grading = h.rpc("emotions.run", { sessionId });
  await entered.promise;
  h.writer.setActiveLeaf(sessionId, assistant.eventId);
  defer = false;
  finish.resolve();
  assert.equal(record(await grading)?.reviewed, 0);
  const replacement = h.commit(sessionKey, principal, "Thanks <think> That's exactly what I needed.");
  assert.equal(record(await h.rpc("emotions.run", { sessionId }))?.reviewed, 1);
  assert.match(observed, /exactly what I needed/);
  using db = new DatabaseSync(join(h.state, MEMORY_DATABASE), { readOnly: true });
  assert.deepEqual(db.prepare("SELECT message_id FROM inside_out").all().map(row => row.message_id), [replacement.event.eventId]);
});

test("an archived session only holds Steward watermarks when it has unread events in the requested window", async t => {
  const h = await oodaMemory(t);
  const now = Date.now(), from = now - 10_000, to = now + 100;
  const old = h.commit("slack:direct:archived-old", h.main.context.principal, "Archive outside the capture window.", false, from - 1);
  const recent = h.commit("slack:direct:archived-recent", h.main.context.principal, "Archive inside the capture window.", false, now);
  using db = new DatabaseSync(h.dbPath);
  db.prepare("UPDATE sessions SET status='archived' WHERE session_id IN (?,?)").run(old.context.sessionId, recent.context.sessionId);
  const { env } = resolveOodaConfig(h.host);
  const capture = (cursor: Record<string, number>) => runStewardExcerptRead<CaptainsLogExcerptRead>("captains-log",
    { databasePath: h.dbPath, agentId: "bill", transcriptSource: env.transcriptSource, excludeChatTypes: [], from, to,
      cursor, maxSessions: 0, maxCharsPerSession: 0 }, undefined, () => assert.fail("OODA excerpts must run in a worker"));
  assert.equal((await capture({})).resumeAtMs, now, "the stale archive cannot move the hold back to the start of the window");
  assert.equal((await capture({ [recent.context.sessionId]: recent.event.seq })).resumeAtMs, undefined);
});

test("windowed workers retain backdated evidence without hydrating the out-of-window tail", async t => {
  const h = await oodaMemory(t);
  const { sessionId, runId } = h.main.context;
  const from = h.main.event.occurredAt, through = from + 10;
  const append = (occurredAt: number, text: string) => h.writer.appendEvent(sessionId, {
    kind: "assistant", role: "assistant", runId, occurredAt, payload: { text },
  });
  append(through + 10, "A later event committed before a backfill.");
  const reply = append(from + 2, "Backfilled answer about the cobalt lantern.");
  for (let i = 0; i < 110; i++) append(through + 20 + i, "Out-of-window tail.");
  {
    using db = new DatabaseSync(h.dbPath);
    // Core eagerly parses even the first event in this tail on an unbounded read.
    db.prepare("UPDATE events SET payload_json='invalid json' WHERE session_id=? AND seq>?").run(sessionId, reply.seq);
  }
  const { env } = resolveOodaConfig(h.host);
  assert.equal(env.transcriptSource.kind, "ooda");
  const worker = openWorkerReader<OutcomeTranscriptRequest, OutcomeTranscriptResult>(
    resolveWorkerSpec(new URL("../src/outcome-transcript-worker.ts", import.meta.url)), { workerData: env.transcriptSource });
  try {
    const evidence = await worker.request({ sessionId, from, through });
    assert.ok("branch" in evidence && evidence.branch);
    assert.deepEqual(evidence.branch.replies.get(runId), [{ at: reply.occurredAt, id: reply.eventId }]);
  } finally { await worker.close(); }
  const log = await runStewardExcerptRead<CaptainsLogExcerptRead>("captains-log", {
    databasePath: h.dbPath, agentId: "bill", transcriptSource: env.transcriptSource, excludeChatTypes: [], from, to: through,
    cursor: {}, maxSessions: 0, maxCharsPerSession: 0,
  }, undefined, () => assert.fail("OODA excerpts must run in a worker"));
  assert.deepEqual(log.excerpts[0]?.messages.map(message => message.text), ["Remember the cobalt lantern.", "Backfilled answer about the cobalt lantern."]);
});

test("Slack receipts only confirm reply delivery when Core exposes a delivery action", async t => {
  const h = await oodaMemory(t, { recallLedger: { enabled: true }, steward: { ...steward, outcomeLedger: { matchWindowMs: 1000 } } });
  const principal = h.main.context.principal;
  const cases = [
    { id: "legacy", action: undefined, text: "A real Slack reply", delivered: undefined },
    { id: "post", action: "post", text: "A real Slack reply", delivered: true },
    { id: "delete", action: "delete", text: "A real Slack reply", delivered: false },
    { id: "no-reply", action: undefined, text: "`NO_REPLY`", delivered: undefined },
  ] as const;
  const sessions = cases.map(({ id }) => h.commit(`slack:direct:${id}`, principal, "Remember the cobalt lantern.").context);
  await h.service.start();
  await h.sync();
  writeFileSync(`${h.dbPath}.intent-actions`, JSON.stringify({ post: "post", delete: "delete" }));
  const replies = [];
  for (const [i, { id, text }] of cases.entries()) {
    const context = sessions[i]!;
    const { runId, sessionId } = context;
    await h.call("memory_search", { query: "cobalt lantern", corpora: ["sessions"] }, context);
    replies.push(h.writer.appendEvent(sessionId, { kind: "assistant", role: "assistant", runId, payload: { text } }));
    h.writer.recordOutboundIntent({ operationId: id, sessionId, runId, medium: "slack", status: "committed",
      target: { channelId: principal.channelId!, threadId: principal.threadId }, platformReceipt: { externalId: id } });
  }
  const damaged = h.commit("slack:direct:damaged", principal, "Remember the cobalt lantern.").context;
  await h.call("memory_search", { query: "cobalt lantern", corpora: ["sessions"] }, damaged);
  const broken = h.writer.appendEvent(damaged.sessionId, { kind: "assistant", role: "assistant", runId: damaged.runId,
    payload: { text: "Recoverable reply" } });
  using transcript = new DatabaseSync(h.dbPath);
  transcript.prepare("UPDATE events SET payload_json='invalid json' WHERE event_id=?").run(broken.eventId);
  await delay(1020);
  const result = record(await h.rpc("steward.outcomes", { run: true }));
  assert.deepEqual(result?.errors, ["transcript:" + damaged.sessionId + ":unreadable"]);
  assert.ok(Number(result?.measured) >= cases.length, JSON.stringify(result));
  using db = new DatabaseSync(join(h.state, MEMORY_DATABASE), { readOnly: true });
  const count = () => db.prepare("SELECT count(*) n FROM memory_outcomes WHERE session_id=?").get(damaged.sessionId)?.n;
  assert.equal(count(), 0);
  transcript.prepare("UPDATE events SET payload_json=? WHERE event_id=?").run(JSON.stringify(broken.payload), broken.eventId);
  assert.equal(record(await h.rpc("steward.outcomes", { run: true }))?.status, "ok");
  assert.ok(Number(count()) > 0);
  for (const [i, { id, delivered }] of cases.entries()) {
    const signals = db.prepare("SELECT signals_json FROM memory_outcomes WHERE session_id=?").all(sessions[i]!.sessionId)
      .map(row => JSON.parse(String(row.signals_json)));
    assert.ok(signals.length, id);
    for (const signal of signals) {
      assert.equal(signal.outboundDelivered, delivered, id);
      assert.equal(signal.replyEventId, id === "no-reply" ? undefined : replies[i]!.eventId, id);
    }
  }
});

test("Fleet manual-only disables startup pulls and still supports an abortable unlimited request", async t => {
  const h = await oodaMemory(t, { fleetCommons: { enabled: true, endpoint: "https://fleet.phase3.test/feed",
    syncIntervalMinutes: 0, timeoutMs: 0 } });
  let requests = 0, hold = false;
  const started = latch();
  t.mock.method(globalThis, "fetch", async (_url: URL | string, init: RequestInit) => {
    requests++;
    if (!hold) return Response.json({ entries: [] });
    started.resolve();
    return new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal?.reason), { once: true }));
  });
  await h.service.start();
  await h.sync();
  assert.equal(requests, 0);
  assert.equal(record(await h.rpc("steward.fleet-commons", { sync: true }))?.status, "synced");
  assert.equal(requests, 1);
  hold = true;
  const controller = new AbortController();
  const cancelled = assert.rejects(h.rpc("steward.fleet-commons", { sync: true }, controller.signal), /stop fleet pull/);
  await started.promise;
  controller.abort(new Error("stop fleet pull"));
  await cancelled;
});

test("relative state and legacy index keep existing 0.26 cwd stores after moving config to a subdirectory", async t => {
  const h = await oodaMemory(t);
  const subdir = join(h.root, "config");
  mkdirSync(subdir); mkdirSync(join(h.root, "prior"));
  const memory = new WorkStore(join(h.root, "prior", MEMORY_DATABASE));
  memory.enqueue({ kind: "previous-release", scope: "bill", mode: "run" });
  memory.close();
  new DatabaseSync(join(h.root, "legacy.sqlite")).close();
  const cfg = { ...h.host, configPath: join(subdir, "ooda.json"),
    pluginConfig: { stateDir: "prior", legacyImport: { indexPath: "legacy.sqlite" } } };
  const module = new URL("../dist/src/ooda-config.js", import.meta.url).href;
  const { stdout } = await exec(process.execPath, ["--input-type=module", "-e",
    `import {resolveOodaConfig} from ${JSON.stringify(module)};
     const {env,legacyImport}=resolveOodaConfig(JSON.parse(process.argv[1]));
     console.log(JSON.stringify([env.dbPath,legacyImport.indexPath]));`, JSON.stringify(cfg)], { cwd: h.root });
  assert.deepEqual(JSON.parse(stdout), [join(realpathSync(h.root), "prior", MEMORY_DATABASE), join(realpathSync(h.root), "legacy.sqlite")]);
});

test("compiled plugin and CLI cold-load with all OpenClaw imports blocked", async () => {
  const { stdout } = await exec(process.execPath, ["--input-type=module", "--eval", `
    import { registerHooks } from "node:module";
    import assert from "node:assert/strict";
    registerHooks({ resolve(id, ctx, next) {
      if (/^openclaw(?:\\/|$)/u.test(id)) throw new Error("Blocked OpenClaw: " + id);
      return next(id, ctx);
    } });
    const plugin = await import("@unblocklabs/unblock-memory/ooda");
    await import("@unblocklabs/unblock-memory/cli");
    const { default: pkg } = await import("@unblocklabs/unblock-memory/package.json", { with: { type: "json" } });
    assert.equal(plugin.default.manifest.version, pkg.version);
    console.log("host-free");
  `], { cwd: new URL("..", import.meta.url) });
  assert.equal(stdout.trim(), "host-free");
});

test("RPC abort and config reload drain an extraction lease; opted-in Steward schedules after reload", async t => {
  const h = await oodaMemory(t, { decisionModel: decisions });
  const entered = latch();
  let infer = 0;
  t.mock.method(globalThis, "fetch", async (_url: URL | string, init: RequestInit) => {
    infer++;
    entered.resolve();
    return new Promise<Response>((_resolve, reject) => {
      const signal = init.signal;
      if (!signal || signal.aborted) reject(signal?.reason);
      else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  await h.service.start();
  const abort = new AbortController();
  const run = h.rpc("extract.run", { since: 0 }, abort.signal);
  const rejected = assert.rejects(run, /operator cancelled/);
  await entered.promise;
  abort.abort(new Error("operator cancelled"));
  await rejected;
  const dbPath = join(h.state, MEMORY_DATABASE);
  {
    using db = new DatabaseSync(dbPath, { readOnly: true });
    assert.equal(db.prepare("SELECT owner FROM extraction_worker WHERE id=1").get()?.owner, null);
  }
  await h.service.onConfigReload?.({ ...h.host.pluginConfig, steward: disableAllStewards({ outcomeLedger: { enabled: true } }) });
  await eventually(() => h.rpc("steward.status"), status => JSON.stringify(status).includes("outcome_ledger"));
  assert.equal(infer, 1, "enabling one deterministic lane does not launch other pipelines");
  await h.service.stop();
  assert.equal(h.listeners.size, 0);
  using db = new DatabaseSync(dbPath, { readOnly: true });
  assert.equal(db.prepare("SELECT count(*) n FROM work_items WHERE status='running'").get()?.n, 0);
});

test("OodaTranscriptSource.windowActivity returns null on unreadable preview DB so Steward holds capture window", async t => {
  const h = await oodaMemory(t);
  const receipt = h.commit("slack:channel:C123", h.main.context.principal, "Please ship the quarterly report.");
  using source = await OodaTranscriptSource.open({
    kind: "ooda",
    agentId: "bill",
    moduleUrl: h.host.transcripts.readerModuleUrl,
    dbPath: h.host.transcripts.dbPath,
  });
  const branch = source.branchMetadata(receipt.event.sessionId);
  assert.ok(branch);
  const now = Date.now() + 60_000;
  // Normal WAL preview returns activity, and an out-of-range window returns undefined (distinct from null).
  const active = source.windowActivity(branch, 0, 0, now);
  assert.ok(active && active.latestSeq >= 1);
  assert.strictEqual(source.windowActivity(branch, 0, now + 10_000, now + 20_000), undefined);

  // Simulate an unreadable rollback hot journal: preview must fail closed with null so readActiveSessionWindows returns missing.
  const journalPath = `${h.host.transcripts.dbPath}-journal`;
  writeFileSync(journalPath, "hot-journal");
  try {
    assert.strictEqual(source.windowActivity(branch, 0, 0, now), null);
    const result = readActiveSessionWindows(
      { databasePath: h.host.transcripts.dbPath, agentId: "bill", excludeChatTypes: [], from: 0, to: now },
      "empty",
      () => "read",
      "missing",
      source,
    );
    assert.equal(result, "missing");
  } finally {
    if (existsSync(journalPath)) unlinkSync(journalPath);
  }
});

test("OodaTranscriptSource rethrows caller visit errors instead of returning unreadable", async t => {
  const h = await oodaMemory(t);
  const receipt = h.commit("slack:channel:C999", h.main.context.principal, "Callback failure propagation check.");
  using source = await OodaTranscriptSource.open({
    kind: "ooda",
    agentId: "bill",
    moduleUrl: h.host.transcripts.readerModuleUrl,
    dbPath: h.host.transcripts.dbPath,
  });
  const branch = source.branchMetadata(receipt.event.sessionId);
  assert.ok(branch);
  const boom = new Error("caller visitor exploded");
  assert.throws(() => source.scanBranch(branch, () => { throw boom; }), err => err === boom);
  assert.throws(() => source.scanWindow(branch, () => { throw boom; }, { from: 0, through: Date.now() + 60_000 }), err => err === boom);
  await assert.rejects(() => source.scanVisible(branch, () => { throw boom; }), err => err === boom);
  // Positive control: the SQLite snapshot rolled back cleanly and subsequent reads still succeed.
  const seen: string[] = [];
  assert.equal(source.scanBranch(branch, event => { seen.push(event.eventId); }), "ready");
  assert.ok(seen.includes(receipt.event.eventId));
});
