import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { getEventListeners } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { AgentTranscriptReader } from "../src/agent-transcript.js";
import { resolveConfig } from "../src/config.js";
import { jsonHash } from "../src/json-hash.js";
import { auditResponses } from "../src/response-audit.js";
import { responseEpisodeLimits, responseLimitOverrides, type ResponseAuditConfig } from "../src/response-config.js";
import { RESPONSE_EXTRACTOR_VERSION, responseEpisodes, ResponseTranscriptReader, ResponseTranscriptSource,
  type ResponseSession } from "../src/response-episodes.js";
import { QmdMemoryRuntime } from "../src/runtime.js";
import { createWorkerTracker, PREBUILT_WORKERS_ENV, resolveWorkerSpec } from "../src/worker-threads.js";
import { compressAgentTranscripts, createAgentDatabase, insertSession } from "./helpers/session-database.js";
import { tempDir, type AfterContext } from "./helpers/temp-dir.js";

const config = resolveConfig({ decisionModel: { apiKey: "fake-secret", timeoutMs: 1000 },
  responseAudit: { enabled: true, senderIds: ["owner"], intervalMinutes: 0 } });
const audit = config.responseAudit;
/** Non-default limits: exercises the revision hash's override tail and the per-session event budget. */
const limited: ResponseAuditConfig = { ...audit, maxSessionEvents: 6, maxEpisodeChars: 0 };

const user = (id: string, text: string, senderId = "owner") => ({ role: "user", content: text, __openclaw: { senderId,
  senderIdentity: { senderKind: "human" }, transport: { channel: "slack", conversationRef: `conversation-${id}`, threadId: "t" } } });
const answer = (text: string) => ({ role: "assistant", content: [{ type: "text", text }], model: "agent-model", stopReason: "stop" });

/** Compressed (schema 24) direct Slack sessions: two audit-eligible, one over a 6-event budget, one unapproved sender. */
async function audienceDatabase(t: AfterContext) {
  const root = await tempDir(t, "response-episodes-worker-");
  const databasePath = join(root, "agent.sqlite");
  const db = createAgentDatabase(databasePath, "main", "2026.9.2", 19);
  const now = Date.now();
  const sessions: Record<string, unknown[]> = {
    alpha: [user("alpha", "Summarize the launch plan. Don't edit files."), answer("Launch is Friday."),
      user("alpha", "Great, now list the risks 🦉"), answer("Two risks: QA and docs."), user("alpha", "Perfect, thanks.")],
    beta: [user("beta", "What did Acme ask for?"), answer("A revised quote."), user("beta", "No, the other thing."),
      answer("The SSO rollout.")],
    big: Array.from({ length: 8 }, (_, i) => i % 2 ? answer(`Reply ${i}`) : user("big", `Question ${i}`)),
    stranger: [user("stranger", "Hello from someone else", "intruder"), answer("Hi.")],
  };
  for (const [id, messages] of Object.entries(sessions)) {
    insertSession(db, { sessionId: id, chatType: "direct" });
    messages.forEach((message, i) => {
      db.prepare("INSERT INTO transcript_events VALUES (?, ?, ?, ?)")
        .run(id, i + 1, JSON.stringify({ type: "message", message }), now - 60_000 + i);
      db.prepare("INSERT INTO session_transcript_active_events VALUES (?, ?, ?, ?)").run(id, i, i + 1, i);
    });
  }
  compressAgentTranscripts(db);
  db.close();
  // Key order as `ResponseTranscriptReader.read` builds it: the revision hashes this object's JSON.
  const session = (id: string): ResponseSession => ({ sessionId: id, accountId: "workspace",
    conversationId: `conversation-${id}`, chatType: "direct" });
  return { root, databasePath, now, session };
}

/** The pre-0.23.6 collecting algorithm with the current checkpoint salt: every row resident, hashed and extracted from the array. */
function legacyRead(databasePath: string, session: ResponseSession, cfg: ResponseAuditConfig) {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    db.exec("BEGIN");
    const limits = responseEpisodeLimits(cfg);
    const snapshot = new AgentTranscriptReader(db, "main").read(session.sessionId,
      { maxEvents: limits.maxSessionEvents || Infinity, maxBytes: limits.maxSessionBytes || Infinity });
    if (snapshot.kind !== "ready") return undefined;
    const overrides = responseLimitOverrides(limits);
    const revision = jsonHash([RESPONSE_EXTRACTOR_VERSION, "agent-exclusion-v1", session, cfg.historyMessages, [...cfg.senderIds].sort(), snapshot.rows,
      ...(Object.keys(overrides).length ? [overrides] : [])]);
    return { ...responseEpisodes(session, snapshot.rows, cfg), revision };
  } finally { db.close(); }
}

/** Makes any transcript read on this thread throw, until restored. */
function forbidMainThreadReads(t: test.TestContext) {
  const { forEachActiveEvent, read } = AgentTranscriptReader.prototype;
  const fail = () => { throw new Error("transcript read on the gateway thread"); };
  AgentTranscriptReader.prototype.forEachActiveEvent = fail;
  AgentTranscriptReader.prototype.read = fail;
  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    Object.assign(AgentTranscriptReader.prototype, { forEachActiveEvent, read });
  };
  t.after(restore);
  return restore;
}

async function until(predicate: () => boolean): Promise<void> {
  for (let i = 0; !predicate(); i++) {
    if (i > 2000) throw new Error("condition never held");
    await delay(5);
  }
}

test("response discovery and episode reads run off-thread with exact inline and legacy-collecting parity", async t => {
  const h = await audienceDatabase(t);
  // Expectations computed on this thread first: the legacy collecting read and the streaming inline reader.
  const inline = new ResponseTranscriptReader(h.databasePath, "main");
  // `structuredClone`: SQLite rows are null-prototype objects; a worker's reply arrives as plain ones.
  const expected = { sessions: structuredClone(await inline.sessions(audit, h.now)),
    limitedSessions: structuredClone(await inline.sessions(limited, h.now)), reads: {} as Record<string, unknown> };
  for (const id of ["alpha", "beta", "big"]) {
    for (const [name, cfg] of [["default", audit], ["limited", limited]] as const) {
      const streamed = inline.read(h.session(id), cfg);
      assert.deepEqual(streamed, legacyRead(h.databasePath, h.session(id), cfg), `${id}/${name}: streaming == collecting`);
      expected.reads[`${id}/${name}`] = streamed;
    }
  }
  inline.close();
  assert.deepEqual(expected.sessions.sessions.map(s => s.sessionId), ["alpha", "beta", "big"]);
  assert.deepEqual([...expected.limitedSessions.oversizedSessionIds], ["big"], "over the 6-event budget");
  assert.equal(expected.reads["big/limited"], undefined);
  assert.ok((expected.reads["alpha/default"] as { episodes: unknown[] }).episodes.length > 0);

  const restore = forbidMainThreadReads(t);
  const workers = createWorkerTracker();
  let ticks = 0, spinning = true;
  const spin = () => { if (spinning) { ticks += 1; setImmediate(spin); } };
  spin();
  try {
    const source = new ResponseTranscriptSource(h.databasePath, "main", { workers });
    assert.deepEqual(await source.sessions(audit, h.now), expected.sessions);
    assert.deepEqual(await source.sessions(limited, h.now), expected.limitedSessions);
    for (const id of ["alpha", "beta", "big"]) {
      for (const [name, cfg] of [["default", audit], ["limited", limited]] as const) {
        const read = await source.read(h.session(id), cfg);
        assert.deepEqual(read, expected.reads[`${id}/${name}`], `${id}/${name}: worker == inline`);
        if (read && "revision" in read) {
          assert.deepEqual(await source.read(id, cfg, read.revision), { unchanged: true, revision: read.revision });
        }
      }
    }
    assert.equal(await source.read({ ...h.session("alpha"), accountId: "elsewhere" }, audit), null, "ineligible stays null");
    // A whole dry-run audit (discovery, reads, over-budget accounting) with this thread unable to read any transcript.
    const dryRun = await auditResponses({ agentId: "main", config: { ...config, responseAudit: limited }, databasePath: h.databasePath,
      storePath: join(h.root, "audit.sqlite"), indexPath: join(h.root, "absent.sqlite"), sources: [], dryRun: true, workers });
    assert.equal(dryRun.status, "dry_run");
    assert.deepEqual({ sessions: dryRun.coverage?.sessions, sessionsOverBudget: dryRun.coverage?.sessionsOverBudget,
      extracted: dryRun.coverage?.extractedSessions }, { sessions: 3, sessionsOverBudget: 1, extracted: 2 });
  } finally { spinning = false; restore(); }
  assert.ok(ticks > 5, `the event loop kept turning (${ticks} ticks)`);
  await workers.drain();
  assert.equal(workers.size, 0, "every request's thread exited");
});

test("a reused Response Audit worker rejects changed agent ownership and leaf symlinks", async t => {
  const h = await audienceDatabase(t);
  const source = new ResponseTranscriptSource(h.databasePath, "main", { reuse: true });
  t.after(() => source.close());
  const before = await source.read("alpha", audit);
  assert.ok(before?.revision);
  using writer = new DatabaseSync(h.databasePath);
  writer.exec("UPDATE schema_meta SET agent_id='other' WHERE meta_key='primary'");
  await assert.rejects(source.read("alpha", audit, before.revision), /schema or agent/);
  writer.exec("UPDATE schema_meta SET agent_id='main' WHERE meta_key='primary'");
  const link = join(h.root, "linked-agent.sqlite");
  await symlink(h.databasePath, link);
  const linked = new ResponseTranscriptSource(link, "main", { reuse: true });
  t.after(() => linked.close());
  await assert.rejects(linked.read("alpha", audit), /regular file, not a symlink/);
});

/** Sets (or, with `undefined`, clears) the prebuilt-worker opt-in for the rest of this test. */
function prebuiltWorkers(t: test.TestContext, value: string | undefined) {
  const previous = process.env[PREBUILT_WORKERS_ENV];
  if (value === undefined) delete process.env[PREBUILT_WORKERS_ENV];
  else process.env[PREBUILT_WORKERS_ENV] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[PREBUILT_WORKERS_ENV];
    else process.env[PREBUILT_WORKERS_ENV] = previous;
  });
}

/**
 * True when this file runs as emitted JavaScript (CI's compiled lanes emit `src/` and `tests/` beside the sources). Then
 * every `src/*-worker.ts` has its compiled `.js` sibling, exactly like a published build; a source checkout must not.
 */
const compiledLayout = import.meta.url.endsWith(".js");

test("a source checkout launches the .ts worker through tsx by default (only the opt-in starts prebuilt dist/ workers); a compiled layout starts its emitted sibling", async t => {
  const source = new URL("../src/response-episodes-worker.ts", import.meta.url).href;
  const sibling = new URL("../src/response-episodes-worker.js", import.meta.url);
  const prebuilt = new URL("../dist/src/response-episodes-worker.js", import.meta.url);
  assert.ok(existsSync(prebuilt), "build emits dist/src/response-episodes-worker.js (run `npm run build` first)");
  assert.equal(existsSync(sibling), compiledLayout,
    compiledLayout ? "the compiled layout emits the worker beside its source" : "a source checkout has no stray src/*.js");
  const spec = (entry = source) => {
    const { file, compiled, execArgv } = resolveWorkerSpec(new URL(entry));
    return { file: file.href, compiled, execArgv };
  };
  const h = await audienceDatabase(t);
  const inline = new ResponseTranscriptReader(h.databasePath, "main");
  const expected = structuredClone(await inline.sessions(audit, h.now));
  inline.close();
  const restore = forbidMainThreadReads(t);
  const workers = createWorkerTracker();
  const discover = () => new ResponseTranscriptSource(h.databasePath, "main", { workers }).sessions(audit, h.now);
  const tsxLoaded = process.execArgv.some(flag => flag.includes("tsx")) || process.env.NODE_OPTIONS?.includes("tsx") === true;

  if (compiledLayout) {
    // Emitted beside its source (as in every published build): the sibling always wins, flags inherited, whatever the
    // opt-in says; the threads load plain JavaScript with no tsx anywhere.
    for (const value of [undefined, "", "0", "true", "1"]) {
      prebuiltWorkers(t, value);
      assert.deepEqual(spec(), { file: sibling.href, compiled: true, execArgv: undefined }, `opt-in ${JSON.stringify(value)}`);
    }
    prebuiltWorkers(t, undefined);
    assert.ok(!tsxLoaded, "compiled tests run under plain Node");
    assert.deepEqual(await discover(), expected, "the compiled sibling worker discovers off-thread");
  } else {
    // Default and any value but "1": the `.ts` source, started with this thread's inherited flags (`--import tsx`).
    for (const value of [undefined, "", "0", "true"]) {
      prebuiltWorkers(t, value);
      assert.deepEqual(spec(), { file: source, compiled: false, execArgv: undefined }, `opt-in ${JSON.stringify(value)}`);
    }
    prebuiltWorkers(t, undefined);
    assert.ok(tsxLoaded, "this suite runs under tsx, so the source worker is a real tsx-loaded `.ts` launch");
    assert.deepEqual(await discover(), expected, "the tsx-loaded `.ts` worker discovers off-thread");

    // Opted in: the prebuilt `dist/` entry, with ONLY the SQLite warning flag (never the parent's tsx loader).
    prebuiltWorkers(t, "1");
    assert.deepEqual(spec(), { file: prebuilt.href, compiled: true, execArgv: ["--disable-warning=ExperimentalWarning"] });
    assert.deepEqual(await discover(), expected, "the prebuilt worker discovers off-thread with identical results");
  }
  // A worker the build never emitted stays on its source; a compiled caller always uses its own sibling, flags inherited.
  const neverBuilt = new URL("../src/never-built-worker.ts", import.meta.url).href;
  assert.deepEqual(spec(neverBuilt), { file: neverBuilt, compiled: false, execArgv: undefined });
  assert.deepEqual(spec(new URL("../dist/src/response-episodes-worker.ts", import.meta.url).href),
    { file: prebuilt.href, compiled: true, execArgv: undefined });
  restore();
  await workers.drain();
  assert.equal(workers.size, 0);
});

test("the compiled response worker runs under plain Node (no tsx, no .ts)", async t => {
  const worker = new URL("../dist/src/response-episodes-worker.js", import.meta.url);
  assert.ok(existsSync(worker), "build emits dist/src/response-episodes-worker.js");
  assert.ok(!existsSync(new URL("../dist/src/response-episodes-worker.ts", import.meta.url)));

  const h = await audienceDatabase(t);
  const inline = new ResponseTranscriptReader(h.databasePath, "main");
  t.after(() => inline.close());
  const expected = { discovered: structuredClone(await inline.sessions(limited, h.now)), alpha: inline.read(h.session("alpha"), audit) };
  const script = join(h.root, "compiled-audit.mjs");
  const compiled = (file: string) => JSON.stringify(new URL(`../dist/src/${file}`, import.meta.url).href);
  await writeFile(script, `const m = await import(${compiled("response-episodes.js")});
    const tracker = (await import(${compiled("worker-threads.js")})).createWorkerTracker();
    const source = new m.ResponseTranscriptSource(${JSON.stringify(h.databasePath)}, "main", { workers: tracker });
    const pending = source.sessions(${JSON.stringify(limited)}, ${h.now});
    await new Promise(resolve => setImmediate(resolve));
    const workers = tracker.size;
    const discovered = await pending;
    const alpha = await source.read(${JSON.stringify(h.session("alpha"))}, ${JSON.stringify(audit)});
    await tracker.drain();
    process.stdout.write(JSON.stringify({ workers, after: tracker.size,
      discovered: { ...discovered, oversizedSessionIds: [...discovered.oversizedSessionIds] }, alpha }));`);
  const { stdout } = await promisify(execFile)(process.execPath, [script],
    { env: { ...process.env, NODE_OPTIONS: "" }, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
  const out = JSON.parse(stdout);
  assert.deepEqual({ workers: out.workers, after: out.after }, { workers: 1, after: 0 }, "one compiled thread per request");
  assert.deepEqual(out.discovered,
    { ...expected.discovered, oversizedSessionIds: [...expected.discovered.oversizedSessionIds] });
  assert.deepEqual(out.alpha, expected.alpha);
});

test("abort terminates the in-flight response worker, removes its listener, and the tracker waits for its exit", async t => {
  const h = await audienceDatabase(t);
  const workers = createWorkerTracker();
  // An exclusive writer lock parks the worker in SQLite's busy wait (lengthened for its thread only), so the
  // terminated thread provably outlives the abort until the lock is released.
  const overrides = join(h.root, "defaults.json");
  await writeFile(overrides, JSON.stringify({ sqlite: { readerBusyTimeoutMs: 30_000 } }));
  const previous = process.env.UNBLOCK_MEMORY_DEFAULTS_FILE;
  process.env.UNBLOCK_MEMORY_DEFAULTS_FILE = overrides;
  t.after(() => {
    if (previous === undefined) delete process.env.UNBLOCK_MEMORY_DEFAULTS_FILE;
    else process.env.UNBLOCK_MEMORY_DEFAULTS_FILE = previous;
  });
  const lock = new DatabaseSync(h.databasePath);
  lock.exec("BEGIN EXCLUSIVE");
  const controller = new AbortController();
  const source = new ResponseTranscriptSource(h.databasePath, "main", { signal: controller.signal, workers });
  const pending = source.read(h.session("alpha"), audit);
  await until(() => workers.size === 1);
  await delay(1500); // Loaded and parked on the lock.
  controller.abort(new Error("gateway stopping"));
  await assert.rejects(pending, /gateway stopping/u, "rejects at once with the abort reason");
  assert.equal(getEventListeners(controller.signal, "abort").length, 0, "no listener left on the lifetime signal");
  let drained = false;
  const draining = workers.drain().then(() => { drained = true; });
  await delay(100);
  assert.equal(drained, false, "the terminated thread has not exited yet");
  lock.exec("ROLLBACK");
  lock.close();
  await draining;
  assert.equal(workers.size, 0);
  // An already-aborted source never spawns.
  await assert.rejects(source.sessions(audit, h.now), /gateway stopping/u);
  assert.equal(workers.size, 0);
});

async function auditRuntime(t: AfterContext, name: string) {
  const root = await tempDir(t, `response-runtime-${name}-`);
  await mkdir(join(root, "agents", "main", "unblock-memory"), { recursive: true });
  return new QmdMemoryRuntime([{ name: "sessions", kind: "sessions", chatTypes: ["channel"],
    maxExpandedTokens: 500, syncIntervalMinutes: 60 }], { stateRoot: root });
}

test("retiring a runtime between Response Audit discovery and extraction fences the extraction read", async t => {
  const h = await audienceDatabase(t);
  const runtime = await auditRuntime(t, "retire");
  t.after(() => runtime.close());
  const workers = runtime.responseTranscriptWorkers;
  const source = new ResponseTranscriptSource(h.databasePath, "main", { workers });
  const discovered = await source.sessions(audit, h.now);
  assert.ok(discovered.sessions.length > 0);
  await workers.drain();
  const reload = runtime.prepareReload({ retireRuntime: true, retiringEmbeddingProviders: [] });
  assert.deepEqual(await reload.drain(), { errors: [] });
  assert.equal(workers.size, 0);
  await assert.rejects(source.read(discovered.sessions[0]!, audit), /memory runtime is reloading/u);
  assert.equal(workers.size, 0, "a retired runtime's tracker spawns no worker for the extraction read");
  // Only a rolled-back reload reopens admission.
  reload.resume();
  assert.ok(await source.read(discovered.sessions[0]!, audit));
  await workers.drain();
});

test("a source holding a closed runtime's tracker is fenced; a standalone closeAll reopens it", async t => {
  const h = await audienceDatabase(t);
  const runtime = await auditRuntime(t, "close");
  const workers = runtime.responseTranscriptWorkers;
  const source = new ResponseTranscriptSource(h.databasePath, "main", { workers });
  await runtime.closeAllMemorySearchManagers();
  assert.ok(await source.read(h.session("alpha"), audit), "closeAll without close() keeps the runtime usable");
  await workers.drain();
  await runtime.close();
  await assert.rejects(source.read(h.session("alpha"), audit), /memory runtime is closing/u);
  await assert.rejects(source.sessions(audit, h.now), /memory runtime is closing/u);
  assert.equal(workers.size, 0, "a closed runtime's tracker never spawns another worker");
  t.after(() => runtime.close());
});

test("runtime close() and a retiring prepareReload drain wait for their own response workers, never another runtime's",
  async t => {
    const h = await audienceDatabase(t);
    const runtime = async (name: string) => {
      const root = await tempDir(t, `response-runtime-${name}-`);
      await mkdir(join(root, "agents", "main", "unblock-memory"), { recursive: true });
      return new QmdMemoryRuntime([{ name: "sessions", kind: "sessions", chatTypes: ["channel"],
        maxExpandedTokens: 500, syncIntervalMinutes: 60 }], { stateRoot: root });
    };
    const runtimeA = await runtime("a"), runtimeB = await runtime("b");
    t.after(() => runtimeB.close());
    assert.notEqual(runtimeA.responseTranscriptWorkers, runtimeB.responseTranscriptWorkers, "each runtime owns its tracker");
    const lock = new DatabaseSync(h.databasePath);
    t.after(() => { if (lock.isOpen) lock.close(); });
    const parked = () => {
      lock.exec("BEGIN EXCLUSIVE");
      const read = new ResponseTranscriptSource(h.databasePath, "main", { workers: runtimeB.responseTranscriptWorkers })
        .read(h.session("alpha"), audit).catch(() => undefined);
      return read;
    };
    const settledAfterUnlock = async (pending: Promise<unknown>) => {
      let settled = false;
      const done = pending.then(() => { settled = true; });
      await delay(100);
      assert.equal(settled, false, "waits while runtime B's response thread is still live");
      assert.equal(runtimeB.responseTranscriptWorkers.size, 1);
      lock.exec("ROLLBACK");
      await done;
      assert.equal(runtimeB.responseTranscriptWorkers.size, 0);
    };

    let read = parked();
    await until(() => runtimeB.responseTranscriptWorkers.size === 1);
    await runtimeA.close();
    assert.equal(runtimeB.responseTranscriptWorkers.size, 1, "runtime A closed without waiting for runtime B's worker");
    const reload = runtimeB.prepareReload({ retireRuntime: true, retiringEmbeddingProviders: [] });
    await settledAfterUnlock(reload.drain());
    reload.resume();
    await read;

    read = parked();
    await until(() => runtimeB.responseTranscriptWorkers.size === 1);
    await settledAfterUnlock(runtimeB.close());
    await read;
  });
