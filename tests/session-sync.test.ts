import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { zstdCompressSync } from "node:zlib";
import { PROJECTOR_VERSION, readSnapshot, syncSessionProjections, unchangedSessionSync } from "../src/session-sync.js";
import { MEMORY_DATABASE, openMemoryDatabase } from "../src/memory-database.js";
import { SessionSyncState } from "../src/session-sync-state.js";
import { createAgentDatabase, insertSession } from "./helpers/session-database.js";
import { fakeSessionIndex, listFiles, sqliteSessionState } from "./helpers/session-index.js";
import { tempDir, type AfterContext } from "./helpers/temp-dir.js";

async function harness(t: AfterContext, prefix: string, legacy = false) {
  const root = await tempDir(t, prefix);
  const sqlite = sqliteSessionState(join(root, MEMORY_DATABASE), "main", legacy ? root : undefined);
  const fake = fakeSessionIndex();
  return { root, ...sqlite, fake };
}

test("refresh retains compressed active history and preserves projections when history goes cold or corrupt", async (t) => {
  const h = await harness(t, "unblock-memory-storage-evolution-");
  t.after(h.close);
  const databasePath = join(h.root, "agent.sqlite");
  const params = { databasePath, state: h.store, index: h.fake.index,
    agentId: "main", agentName: "Theo", timezone: "UTC", chatTypes: ["channel"] as const };
  const db = createAgentDatabase(databasePath, "main", "2026.9.2", 19);
  const eventJson = JSON.stringify({ type: "message", message: { role: "user", content: "Keep this compressed history 🦉" } });
  insertSession(db, { sessionId: "evolved", chatType: "channel", message: JSON.parse(eventJson) });
  const original = await syncSessionProjections(params);
  const path = original.manifest.sessions.evolved!.documentPath;
  const text = h.fake.content(path);
  assert.ok(text);
  db.exec(`PRAGMA user_version=24; UPDATE schema_meta SET schema_version=24;
    ALTER TABLE transcript_events ADD COLUMN event_zstd BLOB;
    ALTER TABLE transcript_events ADD COLUMN event_utf8_bytes INTEGER;
    CREATE TABLE session_transcript_cold_archives (session_id TEXT PRIMARY KEY);`);
  db.prepare("UPDATE transcript_events SET event_json=NULL,event_zstd=?,event_utf8_bytes=?")
    .run(zstdCompressSync(Buffer.from(eventJson)), Buffer.byteLength(eventJson));
  const compressed = await syncSessionProjections({ ...params, force: true });
  assert.equal(compressed.result.failed, 0);
  assert.equal(h.fake.content(path), text);
  // A storage transition must invalidate the incremental fast path even without a rewrite.
  db.prepare("INSERT INTO session_transcript_cold_archives VALUES ('evolved')").run();
  db.exec("DELETE FROM transcript_events; DELETE FROM session_transcript_active_events;");
  const cold = await syncSessionProjections(params);
  assert.deepEqual({ failed: cold.result.failed, unchanged: cold.result.unchanged, removed: cold.result.removed },
    { failed: 0, unchanged: 1, removed: 0 }, "host archival is lifecycle, not a sync failure");
  assert.deepEqual(cold.result.diagnostics?.unavailable, { cold: 1 });
  assert.equal(h.fake.content(path), text);
  assert.deepEqual(cold.manifest.sessions.evolved, compressed.manifest.sessions.evolved);
  assert.equal(cold.manifest.failedSessions, undefined);
  assert.equal(cold.manifest.coldSessions?.evolved, JSON.stringify(
    { sessionId: "evolved", chatType: "channel", provider: "slack", accountId: "workspace", conversationId: "native-evolved",
      label: "label-evolved", startedAt: 2000, sourceGeneration: "generation-evolved", maxSeq: null, activeEventCount: 0,
      cold: "cold::" }), "fixture archives without generation/last_seq columns still fingerprint as cold");
  db.exec("DELETE FROM session_transcript_cold_archives");
  db.prepare("INSERT INTO transcript_events VALUES ('evolved',1,NULL,3000,?,?)")
    .run(zstdCompressSync(Buffer.from(eventJson)), Buffer.byteLength(eventJson) + 1);
  db.exec("INSERT INTO session_transcript_active_events VALUES ('evolved',0,1,0)");
  const corrupt = await syncSessionProjections({ ...params, force: true });
  assert.equal(corrupt.result.failed, 1);
  assert.equal(corrupt.result.removed, 0);
  assert.equal(h.fake.content(path), text);
  assert.equal(typeof corrupt.manifest.failedSessions?.evolved, "string");
  db.close();
});

test("incrementally projects only configured active sessions straight into QMD", async (t) => {
  const h = await harness(t, "unblock-memory-sessions-");
  t.after(h.close);
  const databasePath = join(h.root, "openclaw-agent.sqlite");
  const db = createAgentDatabase(databasePath);
  insertSession(db, {
    sessionId: "channel-1",
    chatType: "channel",
    message: {
      type: "message",
      timestamp: "2026-08-25T14:32:09Z",
      message: { role: "user", content: "Hello memory", __openclaw: { senderName: "Bek" } },
    },
  });
  db.prepare("INSERT INTO transcript_events VALUES ('channel-1', 99, ?, 3500)").run(JSON.stringify({
    type: "message", message: { role: "user", content: "Abandoned branch" },
  }));
  insertSession(db, {
    sessionId: "direct-1",
    chatType: "direct",
    message: { type: "message", message: { role: "user", content: "Private DM" } },
  });
  insertSession(db, { sessionId: "empty-1", chatType: "group" });
  db.close();

  const run = (force = false) => syncSessionProjections({
    databasePath, state: h.store, index: h.fake.index,
    agentId: "main", agentName: "Bill", timezone: "UTC", chatTypes: ["channel", "group"], force,
  });

  const first = await run();
  assert.deepEqual({
    scanned: first.result.scanned,
    updated: first.result.updated,
    skipped: first.result.skipped,
    embedded: first.result.embedded,
  }, { scanned: 2, updated: 1, skipped: 1, embedded: 1 });
  // The first sync has no committed generation, so it reconciles the whole collection atomically.
  assert.deepEqual(h.fake.stats, { upserts: 0, retracts: 0, replaces: 1, embeds: 1 });
  const [session] = Object.values(first.manifest.sessions);
  assert.ok(session);
  assert.equal(session.chatType, "channel");
  assert.equal(session.provider, "slack");
  assert.equal(session.conversationId, "native-channel-1");
  const indexed = h.fake.documents.get(session.documentPath)!;
  const document = indexed.content;
  assert.match(document, /## User — Bek — .*\n\nHello memory/u);
  assert.doesNotMatch(document, /Private DM/);
  assert.doesNotMatch(document, /Abandoned branch/);
  assert.equal(session.projectorVersion, PROJECTOR_VERSION);
  assert.deepEqual(session.messages, [{ type: "user", name: "Bek", timestamp: "2026-08-25 14:32:09 UTC",
    timestampMs: Date.UTC(2026, 7, 25, 14, 32, 9),
    start: document.indexOf("## User"), bodyStart: document.indexOf("Hello memory"), end: document.length - 1 }]);
  // Session chronology: QMD dates match the session start, as the file-era mtime did.
  assert.equal(indexed.modifiedAt, new Date(session.startedAt).toISOString());
  assert.equal(indexed.createdAt, new Date(session.startedAt).toISOString());
  assert.equal(first.manifest.generation, await h.fake.index.generation());
  assert.deepEqual(h.state.readManifest(), first.manifest);

  const second = await run();
  assert.equal(second.result.unchanged, 2); // Includes the checkpointed empty session.
  assert.equal(second.result.updated, 0);
  assert.equal(second.result.embedded, 1); // No index file to certify, so embedding re-runs (incrementally).
  assert.equal(h.fake.stats.replaces, 1, "a matching generation never reconciles again");
  assert.equal(h.fake.stats.upserts, 0);

  const oldProjectorManifest = structuredClone(second.manifest);
  oldProjectorManifest.sessions["channel-1"]!.projectorVersion = PROJECTOR_VERSION - 1;
  delete oldProjectorManifest.sessions["channel-1"]!.messages;
  h.state.writeManifest(oldProjectorManifest);
  const migrated = await run();
  assert.equal(migrated.result.updated, 1);
  assert.equal(migrated.manifest.sessions["channel-1"]!.projectorVersion, PROJECTOR_VERSION);
  assert.deepEqual(migrated.manifest.sessions["channel-1"]!.messages, session.messages);
  assert.equal(h.fake.content(session.documentPath), document);

  const changed = new DatabaseSync(databasePath);
  changed.prepare("UPDATE transcript_rewrite_watermarks SET generation = 'generation-2' WHERE session_id = 'channel-1'").run();
  changed.prepare("INSERT INTO transcript_events VALUES ('channel-1', 2, ?, 4000)").run(JSON.stringify({
    type: "message", timestamp: "2026-08-25T14:33:00Z",
    message: { role: "assistant", content: [{ type: "text", text: "Indexed response" }] },
  }));
  changed.prepare("INSERT INTO session_transcript_active_events VALUES ('channel-1', 1, 2, 1)").run();
  changed.close();

  const generationBefore = await h.fake.index.generation();
  const third = await run();
  assert.equal(third.result.updated, 1);
  assert.equal(await h.fake.index.generation(), generationBefore + 1, "one upsert, one generation bump");
  assert.match(h.fake.content(third.manifest.sessions["channel-1"]!.documentPath)!,
    /## Assistant — Bill — .*\n\nIndexed response/u);

  const removed = new DatabaseSync(databasePath);
  removed.prepare("DELETE FROM session_transcript_active_events WHERE session_id = 'channel-1'").run();
  removed.prepare("DELETE FROM transcript_events WHERE session_id = 'channel-1'").run();
  removed.prepare("DELETE FROM transcript_rewrite_watermarks WHERE session_id = 'channel-1'").run();
  removed.prepare("DELETE FROM session_windows WHERE session_id = 'channel-1'").run();
  removed.close();
  const swept = await run();
  assert.equal(swept.result.removed, 1);
  assert.equal(Object.keys(swept.manifest.sessions).length, 0);
  assert.equal(h.fake.documents.size, 0, "retracted from QMD");
  assert.equal(h.fake.stats.retracts, 1);
});

test("never writes Markdown transport, manifest, lock or status sidecars", async (t) => {
  const h = await harness(t, "unblock-memory-no-sidecars-");
  t.after(h.close);
  const databasePath = join(h.root, "openclaw-agent.sqlite");
  const db = createAgentDatabase(databasePath);
  insertSession(db, { sessionId: "s", chatType: "channel",
    message: { type: "message", message: { role: "user", content: "Only QMD holds this" } } });
  db.close();
  const before = listFiles(h.root);
  const params = { databasePath, state: h.store, index: h.fake.index,
    agentId: "main", agentName: "Agent", timezone: "UTC", chatTypes: ["channel"] as const };
  await syncSessionProjections(params);
  await syncSessionProjections({ ...params, force: true });
  assert.deepEqual(listFiles(h.root), before);
  assert.ok(!listFiles(h.root).some(file => file.endsWith(".md") || file.endsWith(".json") || file.includes("session-sync")));
  assert.equal(existsSync(join(h.root, "sessions")), false);
  assert.equal(h.fake.documents.size, 1);
});

test("imports a legacy sessions-manifest.json once, then reconciles the collection via a full replace", async (t) => {
  const h = await harness(t, "unblock-memory-legacy-import-", true);
  t.after(h.close);
  const databasePath = join(h.root, "openclaw-agent.sqlite");
  const db = createAgentDatabase(databasePath);
  insertSession(db, { sessionId: "kept", chatType: "channel",
    message: { type: "message", message: { role: "user", content: "Carried over" } } });
  db.close();
  const params = { databasePath, state: h.store, index: h.fake.index,
    agentId: "main", agentName: "Agent", timezone: "UTC", chatTypes: ["channel"] as const };
  // Produce a realistic v8 manifest, then model the pre-0.18 sidecar (no generation) left on disk.
  const scratch = fakeSessionIndex();
  const legacyState = sqliteSessionState(join(h.root, "scratch.sqlite"));
  const produced = await syncSessionProjections({ ...params, state: legacyState.store, index: scratch.index });
  legacyState.close();
  const legacy = { ...structuredClone(produced.manifest), generation: undefined, indexSignature: "file-era" };
  legacy.sessions.gone = { ...legacy.sessions.kept!, sessionId: "gone", documentPath: "slack/channel/w/gone.md" };
  await writeFile(join(h.root, "sessions-manifest.json"), JSON.stringify(legacy));
  // The upgraded index still holds the file-era documents (including a stray for a vanished session).
  for (const document of scratch.documents.values()) await h.fake.index.upsert(document);
  await h.fake.index.upsert({ path: "slack/channel/w/gone.md", content: "stale", createdAt: "x", modifiedAt: "x" });

  assert.equal(h.state.revision(), 0);
  const imported = h.state.readManifest();
  assert.equal(h.state.revision(), 1, "imported into SQLite");
  assert.equal(imported.generation, undefined);
  assert.ok(imported.sessions.gone);
  await writeFile(join(h.root, "sessions-manifest.json"), "{ corrupt after import");
  assert.deepEqual(h.state.readManifest(), imported, "the legacy file is never read again");

  const upgraded = await syncSessionProjections(params);
  assert.equal(h.fake.stats.replaces, 1, "legacy manifests reconcile through syncProjectedCollection");
  assert.deepEqual([...h.fake.documents.keys()], [produced.manifest.sessions.kept!.documentPath]);
  assert.equal(upgraded.result.removed, 1);
  assert.equal(upgraded.result.updated, 0, "identical content is not re-counted");
  assert.equal(upgraded.manifest.generation, await h.fake.index.generation());
  assert.equal(await unchangedSessionSync({ ...params }, join(h.root, "missing-index.sqlite")), undefined);

  await syncSessionProjections(params);
  assert.equal(h.fake.stats.replaces, 1, "incremental once the generation is committed");
});

test("a collection changed behind the manifest reconciles and restores retracted documents", async (t) => {
  const h = await harness(t, "unblock-memory-reconcile-");
  t.after(h.close);
  const databasePath = join(h.root, "openclaw-agent.sqlite");
  const db = createAgentDatabase(databasePath);
  insertSession(db, { sessionId: "s", chatType: "channel",
    message: { type: "message", message: { role: "user", content: "Restore me" } } });
  db.close();
  const params = { databasePath, state: h.store, index: h.fake.index,
    agentId: "main", agentName: "Agent", timezone: "UTC", chatTypes: ["channel"] as const };
  const first = await syncSessionProjections(params);
  h.fake.documents.clear();
  h.fake.externalChange();
  const repaired = await syncSessionProjections(params);
  assert.equal(h.fake.stats.replaces, 2);
  assert.ok(h.fake.content(first.manifest.sessions.s!.documentPath)?.includes("Restore me"));
  assert.equal(repaired.manifest.generation, await h.fake.index.generation());
});

test("a v10 manifest reprojects on upgrade to v11, replacing stale analysis and raw draft text", async (t) => {
  assert.equal(PROJECTOR_VERSION, 11, "the analysis/display-override filter ships as projector v11");
  const h = await harness(t, "unblock-memory-projector-v10-");
  t.after(h.close);
  const databasePath = join(h.root, "openclaw-agent.sqlite");
  const db = createAgentDatabase(databasePath);
  insertSession(db, { sessionId: "v10", chatType: "channel", message: { type: "message", message: { role: "assistant", content: "secret raw draft", openclawDisplayContent: "   public final  " } } });
  db.close();
  const params = { databasePath, state: h.store, index: h.fake.index, agentId: "main", agentName: "Pearl",
    timezone: "UTC", chatTypes: ["channel"] as const, force: false };
  const first = await syncSessionProjections(params);
  const entry = first.manifest.sessions.v10!;
  const clean = h.fake.content(entry.documentPath)!;
  assert.match(clean, /public final/);
  assert.doesNotMatch(clean, /secret raw draft/);
  // Model v10's indexed document (raw draft retained) plus its manifest, with the source unchanged.
  await h.fake.index.upsert({ ...h.fake.documents.get(entry.documentPath)!, content: clean.replace("public final", "secret raw draft") });
  entry.projectorVersion = 10;
  h.state.writeManifest({ ...first.manifest, generation: await h.fake.index.generation() });
  const upgraded = await syncSessionProjections(params);
  assert.equal(upgraded.result.updated, 1, "an unchanged v10 source is still reprojected");
  assert.equal(upgraded.manifest.sessions.v10!.projectorVersion, 11);
  assert.equal(h.fake.content(entry.documentPath), clean);
  const settled = await syncSessionProjections(params);
  assert.equal(settled.result.updated, 0, "a v11 manifest settles");
});

test("upgrading a v5 projection reindexes cleaned content without editing raw events", async (t) => {
  const h = await harness(t, "unblock-memory-noise-migration-");
  t.after(h.close);
  const databasePath = join(h.root, "openclaw-agent.sqlite");
  const body = '<file name="decision.txt" mime="text/plain">\n\n<<<EXTERNAL_UNTRUSTED_CONTENT id="abc123">>>\nSource: External\nDecision: ship Friday.\n<<<END_EXTERNAL_UNTRUSTED_CONTENT id="abc123">>>\n</file>';
  const event = { type: "message", message: { role: "user", content: body } };
  const db = createAgentDatabase(databasePath);
  insertSession(db, { sessionId: "upgrade", chatType: "channel", message: event });
  db.close();
  const params = { databasePath, state: h.store, index: h.fake.index, agentId: "main", agentName: "Pearl",
    timezone: "UTC", chatTypes: ["channel"] as const, force: false };
  const first = await syncSessionProjections(params);
  const entry = first.manifest.sessions.upgrade!;
  const clean = h.fake.content(entry.documentPath)!;
  assert.match(clean, /Attachment \(untrusted\).*decision.txt/);
  assert.doesNotMatch(clean, /EXTERNAL_UNTRUSTED_CONTENT/);
  // Model the previous release's indexed projection plus manifest without modifying its source event.
  const legacy = clean.slice(0, clean.indexOf("Attachment (untrusted)")) + body + "\n";
  await h.fake.index.upsert({ ...h.fake.documents.get(entry.documentPath)!, content: legacy });
  entry.projectorVersion = 5;
  h.state.writeManifest({ ...first.manifest, generation: await h.fake.index.generation() });
  let indexed = false;
  h.fake.hooks.embed = () => {
    assert.equal(h.fake.content(entry.documentPath), clean);
    indexed = true;
    return 1;
  };
  const upgraded = await syncSessionProjections(params);
  assert.equal(upgraded.result.updated, 1);
  assert.equal(upgraded.manifest.sessions.upgrade!.projectorVersion, PROJECTOR_VERSION);
  assert.ok(indexed);
  const source = new DatabaseSync(databasePath, { readOnly: true });
  try { assert.equal(source.prepare("SELECT event_json FROM transcript_events").get()!.event_json, JSON.stringify(event)); }
  finally { source.close(); }
});

test("rejects manifest document paths that are not collection-relative", async (t) => {
  const h = await harness(t, "unblock-memory-session-path-");
  t.after(h.close);
  const databasePath = join(h.root, "openclaw-agent.sqlite");
  createAgentDatabase(databasePath).close();
  h.state.writeManifest({ version: 1, sessions: { stale: {
    sessionId: "stale", chatType: "channel", startedAt: 1, sourceGeneration: "generation", maxSeq: 1,
    activeEventCount: 1, sizeBytes: 8, projectionHash: "hash", documentPath: "../outside.md", projectorVersion: 1,
  } } });
  await assert.rejects(syncSessionProjections({
    databasePath, state: h.store, index: h.fake.index,
    agentId: "main", agentName: "Agent", timezone: "UTC", chatTypes: ["channel", "group"],
  }), /invalid unblock-memory session document path/);
  assert.deepEqual(h.fake.stats, { upserts: 0, retracts: 0, replaces: 0, embeds: 0 });
});

test("accepts the tested OpenClaw schema 17 through 19 contract", async (t) => {
  for (const { appVersion, schemaVersion } of [
    { appVersion: "2026.8.1-beta.3", schemaVersion: 17 },
    { appVersion: "2026.8.1", schemaVersion: 18 },
    { appVersion: "2026.8.1", schemaVersion: 19 },
  ]) {
    const h = await harness(t, "unblock-memory-session-schema-");
    const databasePath = join(h.root, "openclaw-agent.sqlite");
    createAgentDatabase(databasePath, "main", appVersion, schemaVersion).close();
    try {
      const synced = await syncSessionProjections({
        databasePath, state: h.store, index: h.fake.index,
        agentId: "main", agentName: "Agent", timezone: "UTC", chatTypes: ["channel", "group"],
      });
      assert.equal(synced.result.scanned, 0);
    } finally { h.close(); }
  }
});

test("schema and malformed-event failures preserve prior projections", async (t) => {
  const h = await harness(t, "unblock-memory-session-errors-");
  t.after(h.close);
  const databasePath = join(h.root, "openclaw-agent.sqlite");
  const db = createAgentDatabase(databasePath);
  insertSession(db, {
    sessionId: "session-1",
    chatType: "group",
    message: { type: "message", message: { role: "user", content: "Keep this" } },
  });
  db.close();
  const params = {
    databasePath, state: h.store, index: h.fake.index,
    agentId: "main", agentName: "Agent", timezone: "UTC", chatTypes: ["group"] as const,
  };
  const first = await syncSessionProjections(params);
  const projectedPath = first.manifest.sessions["session-1"]!.documentPath;
  const original = h.fake.content(projectedPath);
  const originalManifest = h.state.readManifest();
  h.fake.hooks.embed = () => { throw new Error("embedding failed"); };
  await assert.rejects(syncSessionProjections({ ...params, force: true }), /embedding failed/);
  assert.deepEqual(h.state.readManifest(), originalManifest, "manifest only commits after QMD accepted the run");
  delete h.fake.hooks.embed;

  const malformed = new DatabaseSync(databasePath);
  malformed.prepare("UPDATE transcript_rewrite_watermarks SET generation = 'changed' WHERE session_id = 'session-1'").run();
  malformed.prepare("UPDATE transcript_events SET event_json = '{broken' WHERE session_id = 'session-1'").run();
  malformed.close();
  const partial = await syncSessionProjections(params);
  assert.equal(partial.result.failed, 1);
  assert.equal(partial.result.updated, 0);
  assert.equal(h.fake.content(projectedPath), original);

  const unsupported = new DatabaseSync(databasePath);
  unsupported.exec("PRAGMA user_version = 16");
  await assert.rejects(syncSessionProjections(params), /unsupported.*schema.*found 16/);
  unsupported.exec("PRAGMA user_version = 20");
  unsupported.prepare("UPDATE schema_meta SET schema_version = 20 WHERE meta_key = 'primary'").run();
  unsupported.close();
  await assert.rejects(syncSessionProjections(params), /Unsupported transcript cold-storage capabilities/);
  assert.equal(h.fake.content(projectedPath), original);
});

test("a cold window keeps its document across a projection config change, stays quiet, and reprojects once restored", async (t) => {
  const root = await tempDir(t, "unblock-memory-partial-config-change-");
  const indexPath = join(root, "index.sqlite");
  const sqlite = sqliteSessionState(join(root, MEMORY_DATABASE));
  t.after(sqlite.close);
  const fake = fakeSessionIndex({ path: indexPath });
  const databasePath = join(root, "agent.sqlite");
  const db = createAgentDatabase(databasePath, "main", "2026.9.2", 19);
  insertSession(db, {
    sessionId: "stable",
    chatType: "channel",
    message: {
      type: "message",
      timestamp: "2026-08-25T14:32:09Z",
      message: { role: "assistant", content: "Stable window reply" },
    },
  });
  insertSession(db, {
    sessionId: "cold-window",
    chatType: "channel",
    message: {
      type: "message",
      timestamp: "2026-08-25T15:00:00Z",
      message: { role: "assistant", content: "Cold window reply" },
    },
  });
  db.exec(`
    PRAGMA user_version=24;
    UPDATE schema_meta SET schema_version=24;
    ALTER TABLE transcript_events ADD COLUMN event_zstd BLOB;
    ALTER TABLE transcript_events ADD COLUMN event_utf8_bytes INTEGER;
    CREATE TABLE session_transcript_cold_archives (session_id TEXT PRIMARY KEY);
  `);
  const baseParams = { databasePath, state: sqlite.store, index: fake.index, agentId: "main", chatTypes: ["channel"] as const };
  const utcParams = { ...baseParams, agentName: "Theo", timezone: "UTC" };
  const nyParams = { ...baseParams, agentName: "Bill", timezone: "America/New_York" };

  try {
    const first = await syncSessionProjections(utcParams);
    assert.equal(first.result.failed, 0);
    assert.equal(first.result.updated, 2);
    assert.ok(first.manifest.lastSuccessfulSyncAt);
    assert.ok(first.manifest.indexSignature);
    const coldDocPath = first.manifest.sessions["cold-window"]!.documentPath;
    assert.match(fake.content(coldDocPath)!, /## Assistant — Theo — 2026-08-25 15:00:00 UTC/u);

    // A v1 manifest without per-entry projectionKey before config change + host archival.
    const legacyManifest = structuredClone(first.manifest);
    delete legacyManifest.sessions.stable!.projectionKey;
    delete legacyManifest.sessions["cold-window"]!.projectionKey;
    sqlite.state.writeManifest(legacyManifest);

    db.prepare("INSERT INTO session_transcript_cold_archives VALUES ('cold-window')").run();
    const archived = await syncSessionProjections(nyParams);
    assert.deepEqual({ failed: archived.result.failed, updated: archived.result.updated, unchanged: archived.result.unchanged },
      { failed: 0, updated: 1, unchanged: 1 });
    assert.deepEqual(archived.result.diagnostics?.unavailable, { cold: 1 });
    assert.ok((archived.manifest.lastSuccessfulSyncAt ?? 0) >= (first.manifest.lastSuccessfulSyncAt ?? 0));
    assert.notEqual(archived.manifest.projectionKey, first.manifest.projectionKey);
    assert.ok(archived.manifest.indexSignature);
    assert.equal(archived.manifest.failedSessions, undefined);
    assert.equal(typeof archived.manifest.coldSessions?.["cold-window"], "string");
    // The archived document cannot be re-projected: it keeps its original projection key, content and path.
    assert.equal(archived.manifest.sessions["cold-window"]!.projectionKey, first.manifest.projectionKey);
    assert.equal(archived.manifest.sessions["cold-window"]!.documentPath, coldDocPath);
    assert.notEqual(archived.manifest.sessions.stable!.projectionKey, first.manifest.projectionKey);
    assert.match(fake.content(coldDocPath)!, /## Assistant — Theo — 2026-08-25 15:00:00 UTC/u);
    assert.equal((await unchangedSessionSync(nyParams, indexPath))?.skipReason, "no_changes");

    db.exec("DELETE FROM session_transcript_cold_archives");
    assert.equal(await unchangedSessionSync(nyParams, indexPath), undefined, "a restore is a change");

    const recovered = await syncSessionProjections(nyParams);
    assert.equal(recovered.result.failed, 0);
    assert.equal(recovered.result.updated, 1);
    assert.equal(recovered.result.unchanged, 1);
    assert.equal(recovered.manifest.failedSessions, undefined);
    assert.equal(recovered.manifest.coldSessions, undefined);
    assert.match(fake.content(coldDocPath)!, /## Assistant — Bill — 2026-08-25 11:00:00 EDT/u);
    assert.notEqual(recovered.manifest.projectionKey, first.manifest.projectionKey);
    assert.ok(recovered.manifest.indexSignature);
    assert.ok((recovered.manifest.lastSuccessfulSyncAt ?? 0) >= (first.manifest.lastSuccessfulSyncAt ?? 0));
    assert.equal((await unchangedSessionSync(nyParams, indexPath))?.skipReason, "no_changes");
  } finally {
    db.close();
  }
});

test("a never-projected cold window is skipped (not failed), stays quiet, and projects once the host restores it", async (t) => {
  const root = await tempDir(t, "unblock-memory-failed-sessions-");
  const indexPath = join(root, "index.sqlite");
  const sqlite = sqliteSessionState(join(root, MEMORY_DATABASE));
  t.after(sqlite.close);
  const fake = fakeSessionIndex({ path: indexPath });
  const databasePath = join(root, "agent.sqlite");
  const db = createAgentDatabase(databasePath, "main", "2026.9.2", 19);
  insertSession(db, {
    sessionId: "healthy",
    chatType: "channel",
    message: { type: "message", message: { role: "user", content: "Healthy window" } },
  });
  insertSession(db, {
    sessionId: "cold-new",
    chatType: "channel",
    message: { type: "message", message: { role: "user", content: "Cold new window" } },
  });
  db.exec(`
    PRAGMA user_version=24;
    UPDATE schema_meta SET schema_version=24;
    ALTER TABLE transcript_events ADD COLUMN event_zstd BLOB;
    ALTER TABLE transcript_events ADD COLUMN event_utf8_bytes INTEGER;
    CREATE TABLE session_transcript_cold_archives (session_id TEXT PRIMARY KEY);
    INSERT INTO session_transcript_cold_archives VALUES ('cold-new');
  `);
  const params = { databasePath, state: sqlite.store, index: fake.index,
    agentId: "main", agentName: "Theo", timezone: "UTC", chatTypes: ["channel"] as const };
  try {
    const first = await syncSessionProjections(params);
    assert.deepEqual({ failed: first.result.failed, updated: first.result.updated, skipped: first.result.skipped },
      { failed: 0, updated: 1, skipped: 1 });
    assert.deepEqual(first.result.diagnostics?.unavailable, { cold: 1 });
    assert.ok(first.result.lastSuccessfulSyncAt, "archival never freezes lastSuccessfulSyncAt");
    assert.equal(first.manifest.sessions["cold-new"], undefined);
    assert.equal(first.manifest.failedSessions, undefined);
    assert.equal(first.manifest.ignoredSessions?.["cold-new"], undefined);
    assert.equal(typeof first.manifest.coldSessions?.["cold-new"], "string");
    assert.equal(first.manifest.generation, await fake.index.generation());

    assert.deepEqual(sqlite.state.readManifest().coldSessions, first.manifest.coldSessions);
    const quiet = await unchangedSessionSync(params, indexPath);
    assert.equal(quiet?.skipReason, "no_changes");
    assert.equal(quiet?.failed, 0);
    // Steady state: a later full sync keeps counting it as cold, never as failed.
    const again = await syncSessionProjections(params);
    assert.deepEqual({ failed: again.result.failed, skipped: again.result.skipped, unavailable: again.result.diagnostics?.unavailable },
      { failed: 0, skipped: 1, unavailable: { cold: 1 } });

    // Re-archived under a new identity: the fingerprint moves, so the quiet check falls through once.
    db.exec(`ALTER TABLE session_transcript_cold_archives ADD COLUMN generation TEXT;
      ALTER TABLE session_transcript_cold_archives ADD COLUMN last_seq INTEGER;
      UPDATE session_transcript_cold_archives SET generation='g2', last_seq=1;`);
    assert.equal(await unchangedSessionSync(params, indexPath), undefined);
    const rearchived = await syncSessionProjections(params);
    assert.match(rearchived.manifest.coldSessions?.["cold-new"] ?? "", /"cold":"cold:g2:1"/u);
    assert.equal((await unchangedSessionSync(params, indexPath))?.skipReason, "no_changes");

    db.exec("DELETE FROM session_transcript_cold_archives");
    assert.equal(await unchangedSessionSync(params, indexPath), undefined, "a restore is a change");
    const recovered = await syncSessionProjections(params);
    assert.equal(recovered.result.failed, 0);
    assert.equal(recovered.result.updated, 1);
    assert.ok(recovered.manifest.sessions["cold-new"]);
    assert.match(fake.content(recovered.manifest.sessions["cold-new"]!.documentPath)!, /Cold new window/u);
    assert.equal(recovered.manifest.failedSessions, undefined);
    assert.equal(recovered.manifest.coldSessions, undefined);
    assert.equal(sqlite.state.readManifest().failedSessions, undefined);
    assert.equal((await unchangedSessionSync(params, indexPath))?.skipReason, "no_changes");
  } finally {
    db.close();
  }
});

async function coldCapableDatabase(databasePath: string, sessions: Record<string, string>) {
  const db = createAgentDatabase(databasePath, "main", "2026.9.2", 19);
  for (const [sessionId, content] of Object.entries(sessions)) {
    insertSession(db, { sessionId, chatType: "channel", message: { type: "message", message: { role: "user", content } } });
  }
  db.exec(`PRAGMA user_version=24; UPDATE schema_meta SET schema_version=24;
    ALTER TABLE transcript_events ADD COLUMN event_zstd BLOB;
    ALTER TABLE transcript_events ADD COLUMN event_utf8_bytes INTEGER;
    CREATE TABLE session_transcript_cold_archives (session_id TEXT PRIMARY KEY);`);
  return db;
}

test("a reconcile with a permanently cold window keeps its document, sweeps true strays and stays incremental", async (t) => {
  const h = await harness(t, "unblock-memory-partial-reconcile-");
  t.after(h.close);
  const databasePath = join(h.root, "agent.sqlite");
  const db = await coldCapableDatabase(databasePath, { healthy: "Healthy window", frozen: "Frozen window" });
  t.after(() => db.close());
  const indexPath = join(h.root, "index.sqlite");
  const fake = fakeSessionIndex({ path: indexPath });
  const params = { databasePath, state: h.store, index: fake.index,
    agentId: "main", agentName: "Theo", timezone: "UTC", chatTypes: ["channel"] as const };
  const first = await syncSessionProjections(params);
  const frozenPath = first.manifest.sessions.frozen!.documentPath;
  const frozenText = fake.content(frozenPath);
  assert.ok(frozenText);
  // The window goes permanently cold, and someone else changes the collection (a stray appears): reconcile.
  db.prepare("INSERT INTO session_transcript_cold_archives VALUES ('frozen')").run();
  await fake.index.upsert({ path: "slack/channel/w/stray.md", content: "stale stray", createdAt: "x", modifiedAt: "x" });
  const replacesBefore = fake.stats.replaces;
  const partial = await syncSessionProjections(params);
  assert.deepEqual({ failed: partial.result.failed, unchanged: partial.result.unchanged, removed: partial.result.removed },
    { failed: 0, unchanged: 2, removed: 0 }, "archival is lifecycle: the stray sweep is not a removal of a session");
  assert.deepEqual(partial.result.diagnostics?.unavailable, { cold: 1 });
  assert.equal(fake.stats.replaces, replacesBefore, "a partial reconcile never replaces the whole collection");
  assert.equal(fake.content(frozenPath), frozenText, "the archived window keeps its existing document");
  assert.equal(fake.content("slack/channel/w/stray.md"), undefined, "a true stray is retracted");
  assert.ok(fake.content(first.manifest.sessions.healthy!.documentPath));
  assert.equal(partial.manifest.generation, await fake.index.generation(), "the swept generation is certified");
  assert.deepEqual(partial.manifest.sessions.frozen, first.manifest.sessions.frozen, "its entry (and reserved path) stays");
  assert.equal(partial.manifest.failedSessions, undefined);
  assert.equal(typeof partial.manifest.coldSessions?.frozen, "string");
  assert.ok(partial.manifest.indexSignature, "a run with only archived windows certifies the index");
  const quiet = await unchangedSessionSync(params, indexPath);
  assert.deepEqual({ skipReason: quiet?.skipReason, failed: quiet?.failed }, { skipReason: "no_changes", failed: 0 });

  // Later syncs are incremental: no full reconcile, no re-upsert of healthy windows, the cold window never re-read.
  fake.writes.length = 0;
  const next = await syncSessionProjections({ ...params, force: false });
  assert.deepEqual({ failed: next.result.failed, unchanged: next.result.unchanged }, { failed: 0, unchanged: 2 });
  assert.deepEqual(fake.writes, [], "no QMD writes at all");
  assert.equal(next.manifest.generation, await fake.index.generation());

  // Once the host restores the window it is re-read incrementally, still without a full reconcile.
  db.exec("DELETE FROM session_transcript_cold_archives");
  assert.equal(await unchangedSessionSync(params, indexPath), undefined, "a restore is a change");
  const recovered = await syncSessionProjections(params);
  assert.equal(recovered.result.failed, 0);
  assert.equal(recovered.manifest.failedSessions, undefined);
  assert.equal(recovered.manifest.coldSessions, undefined);
  assert.equal(recovered.manifest.sessions.frozen!.documentPath, frozenPath);
  assert.equal(fake.content(frozenPath), frozenText);
  assert.equal(fake.stats.replaces, replacesBefore);
});

/** QMD accepts `fresh`'s projection, the manifest write is interrupted, then the host archives the window. */
async function interruptedColdPreserve(t: AfterContext, prefix: string) {
  const h = await harness(t, prefix);
  t.after(h.close);
  const databasePath = join(h.root, "agent.sqlite");
  const db = await coldCapableDatabase(databasePath, { fresh: "Fresh window" });
  t.after(() => db.close());
  const indexPath = join(h.root, "index.sqlite");
  const fake = fakeSessionIndex({ path: indexPath });
  const params = { databasePath, state: h.store, index: fake.index,
    agentId: "main", agentName: "Theo", timezone: "UTC", chatTypes: ["channel"] as const };
  const interrupted = { read: h.store.read, write: () => { throw new Error("interrupted before the manifest write"); } };
  await assert.rejects(syncSessionProjections({ ...params, state: interrupted }), /interrupted/u);
  const [path] = await fake.index.activePaths();
  assert.ok(path && fake.content(path), "QMD holds the projection");
  assert.equal(h.store.read().sessions.fresh, undefined, "no manifest entry records it");
  // Archived before the retry: the reconcile cannot re-read it, so it must not sweep its document.
  db.prepare("INSERT INTO session_transcript_cold_archives VALUES ('fresh')").run();
  const retried = await syncSessionProjections(params);
  assert.deepEqual({ failed: retried.result.failed, skipped: retried.result.skipped }, { failed: 0, skipped: 1 });
  assert.deepEqual(await fake.index.activePaths(), [path], "the archived window's document survives the reconcile");
  assert.equal(typeof retried.manifest.coldSessions?.fresh, "string");
  assert.equal(retried.manifest.sessions.fresh, undefined);
  assert.deepEqual(retried.manifest.preservedSessionPaths, { fresh: path }, "the manifest owns the preserved document");
  // Cold to cold: the ownership is carried forward and the quiet check stays quiet.
  const again = await syncSessionProjections(params);
  assert.deepEqual(again.manifest.preservedSessionPaths, { fresh: path });
  assert.equal((await unchangedSessionSync(params, indexPath))?.skipReason, "no_changes");
  return { h, db, fake, params, indexPath, path };
}

test("a window archived after QMD accepted its projection but before the manifest was written keeps its document", async (t) => {
  const { fake, path } = await interruptedColdPreserve(t, "unblock-memory-cold-unrecorded-");
  assert.ok(fake.content(path));
});

test("deleting a window whose unrecorded document was preserved while cold retracts that document", async (t) => {
  const { db, fake, params, indexPath } = await interruptedColdPreserve(t, "unblock-memory-cold-unrecorded-delete-");
  db.exec(`DELETE FROM session_windows WHERE session_id='fresh';
    DELETE FROM transcript_events WHERE session_id='fresh';
    DELETE FROM session_transcript_active_events WHERE session_id='fresh';
    DELETE FROM session_transcript_cold_archives WHERE session_id='fresh';`);
  assert.equal(await unchangedSessionSync(params, indexPath), undefined, "a deletion is a change");
  const deleted = await syncSessionProjections(params);
  assert.deepEqual({ failed: deleted.result.failed, removed: deleted.result.removed }, { failed: 0, removed: 1 });
  assert.deepEqual(await fake.index.activePaths(), [], "the deleted transcript is retracted from QMD");
  assert.equal(deleted.manifest.coldSessions, undefined);
  assert.equal(deleted.manifest.preservedSessionPaths, undefined);
  assert.equal((await unchangedSessionSync(params, indexPath))?.skipReason, "no_changes");
  assert.deepEqual(await fake.index.activePaths(), []);
});

test("restoring empty a window whose unrecorded document was preserved while cold retracts that document", async (t) => {
  const { db, fake, params, indexPath } = await interruptedColdPreserve(t, "unblock-memory-cold-unrecorded-empty-");
  db.exec(`DELETE FROM transcript_events WHERE session_id='fresh';
    DELETE FROM session_transcript_active_events WHERE session_id='fresh';
    DELETE FROM transcript_rewrite_watermarks WHERE session_id='fresh';
    DELETE FROM session_transcript_cold_archives WHERE session_id='fresh';`);
  assert.equal(await unchangedSessionSync(params, indexPath), undefined, "a restore is a change");
  const emptied = await syncSessionProjections(params);
  assert.deepEqual({ failed: emptied.result.failed, skipped: emptied.result.skipped, removed: emptied.result.removed },
    { failed: 0, skipped: 1, removed: 1 });
  assert.deepEqual(await fake.index.activePaths(), [], "the old transcript is retracted from QMD");
  assert.equal(typeof emptied.manifest.ignoredSessions?.fresh, "string");
  assert.equal(emptied.manifest.coldSessions, undefined);
  assert.equal(emptied.manifest.preservedSessionPaths, undefined);
  assert.equal((await unchangedSessionSync(params, indexPath))?.skipReason, "no_changes");
  assert.deepEqual(await fake.index.activePaths(), []);
});

test("an unrecorded cold window's preserved path stays reserved and is kept when the window is restored hot", async (t) => {
  const { h, db, fake, params, path } = await interruptedColdPreserve(t, "unblock-memory-cold-unrecorded-reserve-");
  insertSession(db, { sessionId: "newcomer", chatType: "channel" });
  db.prepare("INSERT INTO transcript_rewrite_watermarks VALUES ('newcomer', 'generation-newcomer')").run();
  db.prepare("INSERT INTO transcript_events VALUES ('newcomer', 1, ?, 3000, NULL, NULL)")
    .run(JSON.stringify({ type: "message", message: { role: "user", content: "Newcomer window" } }));
  db.exec("INSERT INTO session_transcript_active_events VALUES ('newcomer', 0, 1, 0)");
  // Simulate a preserved path the newcomer's literal path collides with (e.g. issued under an older path scheme).
  let literal: string | undefined;
  readSnapshot({ databasePath: params.databasePath, agentId: "main", chatTypes: ["channel"], force: false,
    previousManifest: { sessions: {} }, currentProjectionKey: "" }, window => {
    if (window.row.sessionId === "newcomer") literal = window.documentPath;
  });
  assert.ok(literal);
  const manifest = h.state.readManifest();
  h.state.writeManifest({ ...manifest, preservedSessionPaths: { fresh: literal } });
  fake.documents.set(literal, { ...fake.documents.get(path)!, path: literal });
  fake.documents.delete(path);

  const collided = await syncSessionProjections(params);
  assert.equal(collided.result.failed, 0);
  const newcomer = collided.manifest.sessions.newcomer!.documentPath;
  assert.notEqual(newcomer, literal, "the newcomer never takes the cold window's preserved path");
  assert.match(fake.content(literal)!, /Fresh window/u, "the preserved document is untouched");
  assert.match(fake.content(newcomer)!, /Newcomer window/u);
  assert.deepEqual(collided.manifest.preservedSessionPaths, { fresh: literal });

  // Restored hot: the window keeps its preserved path, now as a recorded entry.
  db.exec("DELETE FROM session_transcript_cold_archives");
  const restored = await syncSessionProjections(params);
  assert.deepEqual({ failed: restored.result.failed, updated: restored.result.updated }, { failed: 0, updated: 1 });
  assert.equal(restored.manifest.sessions.fresh!.documentPath, literal);
  assert.equal(restored.manifest.sessions.newcomer!.documentPath, newcomer);
  assert.equal(restored.manifest.preservedSessionPaths, undefined);
  assert.deepEqual((await fake.index.activePaths()).toSorted(), [literal, newcomer].toSorted());
});

test("an unrecorded cold window restored hot at a different path retracts its preserved document", async (t) => {
  const { h, db, fake, params, indexPath, path } = await interruptedColdPreserve(t, "unblock-memory-cold-unrecorded-move-");
  // A preserved path the manifest also assigned to another (live, still cold) owner cannot be kept: the window
  // re-projects elsewhere, and only its own move can retract the old document (no deletion or sweep covers it).
  insertSession(db, { sessionId: "ghost", chatType: "channel" });
  db.prepare("INSERT INTO session_transcript_cold_archives VALUES ('ghost')").run();
  const stale = path.replace(/\.md$/u, "-stale.md");
  const manifest = h.state.readManifest();
  h.state.writeManifest({ ...manifest, preservedSessionPaths: { fresh: stale, ghost: stale },
    coldSessions: { ...manifest.coldSessions, ghost: "{}" } });
  fake.documents.set(stale, { ...fake.documents.get(path)!, path: stale });
  fake.documents.delete(path);
  db.exec("DELETE FROM session_transcript_cold_archives WHERE session_id='fresh'");
  const restored = await syncSessionProjections(params);
  assert.equal(restored.result.failed, 0);
  assert.equal(restored.manifest.generation, manifest.generation! + 2, "incremental: one upsert, one retraction");
  const moved = restored.manifest.sessions.fresh!.documentPath;
  assert.notEqual(moved, stale);
  assert.deepEqual(await fake.index.activePaths(), [moved], "the old preserved document is retracted");
  assert.match(fake.content(moved)!, /Fresh window/u);
  assert.equal(restored.manifest.preservedSessionPaths?.fresh, undefined, "its preserved ownership is cleared");
  assert.notEqual(restored.manifest.preservedSessionPaths?.ghost, stale);
  assert.equal((await unchangedSessionSync(params, indexPath))?.skipReason, "no_changes");
});

/**
 * What 0.23.5 persisted after QMD accepted `fresh`'s projection and the manifest write was interrupted: the retry
 * recorded the window in `failedSessions` with a matching generation, but recorded no path for its document.
 */
async function legacyUnownedFailed(t: AfterContext, prefix: string) {
  const setup = await interruptedColdPreserve(t, prefix);
  const { coldSessions, preservedSessionPaths: _owned, indexSignature: _signature, ...manifest } = setup.h.state.readManifest();
  setup.h.state.writeManifest({ ...manifest, failedSessions: { fresh: coldSessions!.fresh! } });
  assert.equal(setup.h.state.readManifest().generation, await setup.fake.index.generation(), "the generation matches");
  assert.deepEqual(await setup.fake.index.activePaths(), [setup.path], "QMD holds the unowned document");
  return setup;
}

test("a legacy manifest's unowned failed window reconciles once: deleting it before the upgrade retracts its document", async (t) => {
  const { h, db, fake, params, indexPath } = await legacyUnownedFailed(t, "unblock-memory-legacy-failed-delete-");
  db.exec(`DELETE FROM session_windows WHERE session_id='fresh';
    DELETE FROM transcript_events WHERE session_id='fresh';
    DELETE FROM session_transcript_active_events WHERE session_id='fresh';
    DELETE FROM session_transcript_cold_archives WHERE session_id='fresh';`);
  assert.equal(await unchangedSessionSync(params, indexPath), undefined);
  const upgraded = await syncSessionProjections(params);
  assert.equal(upgraded.result.failed, 0);
  assert.deepEqual(await fake.index.activePaths(), [], "the deleted transcript is retracted from QMD");
  assert.equal(upgraded.manifest.failedSessions, undefined);
  assert.equal(upgraded.manifest.generation, await fake.index.generation());
  assert.equal(h.state.readManifest().preservedSessionPaths, undefined);
  assert.equal((await unchangedSessionSync(params, indexPath))?.skipReason, "no_changes");
  assert.deepEqual(await fake.index.activePaths(), []);
});

test("a legacy manifest's unowned failed window reconciles once: restoring it empty before the upgrade retracts its document", async (t) => {
  const { db, fake, params, indexPath } = await legacyUnownedFailed(t, "unblock-memory-legacy-failed-empty-");
  db.exec(`DELETE FROM transcript_events WHERE session_id='fresh';
    DELETE FROM session_transcript_active_events WHERE session_id='fresh';
    DELETE FROM transcript_rewrite_watermarks WHERE session_id='fresh';
    DELETE FROM session_transcript_cold_archives WHERE session_id='fresh';`);
  assert.equal(await unchangedSessionSync(params, indexPath), undefined);
  const upgraded = await syncSessionProjections(params);
  assert.deepEqual({ failed: upgraded.result.failed, skipped: upgraded.result.skipped }, { failed: 0, skipped: 1 });
  assert.deepEqual(await fake.index.activePaths(), [], "the old transcript is retracted from QMD");
  assert.equal(typeof upgraded.manifest.ignoredSessions?.fresh, "string");
  assert.equal(upgraded.manifest.failedSessions, undefined);
  assert.equal((await unchangedSessionSync(params, indexPath))?.skipReason, "no_changes");
  assert.deepEqual(await fake.index.activePaths(), []);
});

test("a legacy manifest's unowned cold window refuses the quiet check and reconciles once to record its document", async (t) => {
  const { h, fake, params, indexPath, path } = await interruptedColdPreserve(t, "unblock-memory-legacy-cold-unowned-");
  const { preservedSessionPaths: _owned, ...manifest } = h.state.readManifest();
  h.state.writeManifest(manifest);
  assert.equal(await unchangedSessionSync(params, indexPath), undefined, "an unowned cold window is never quiet");
  const upgraded = await syncSessionProjections(params);
  assert.equal(upgraded.result.failed, 0);
  assert.deepEqual(await fake.index.activePaths(), [path], "the archived window keeps its document");
  assert.deepEqual(upgraded.manifest.preservedSessionPaths, { fresh: path }, "and now owns it");
  assert.equal((await unchangedSessionSync(params, indexPath))?.skipReason, "no_changes");
});

test("an unrecorded window keeps its issued document path when its conversation gains a native channel id", async (t) => {
  const h = await harness(t, "unblock-memory-cold-unrecorded-rechannel-");
  t.after(h.close);
  const databasePath = join(h.root, "agent.sqlite");
  const db = await coldCapableDatabase(databasePath, { fresh: "Fresh window" });
  t.after(() => db.close());
  db.exec("UPDATE conversations SET native_channel_id=NULL");
  const indexPath = join(h.root, "index.sqlite");
  const fake = fakeSessionIndex({ path: indexPath });
  const params = { databasePath, state: h.store, index: fake.index,
    agentId: "main", agentName: "Theo", timezone: "UTC", chatTypes: ["channel"] as const };
  const interrupted = { read: h.store.read, write: () => { throw new Error("interrupted before the manifest write"); } };
  await assert.rejects(syncSessionProjections({ ...params, state: interrupted }), /interrupted/u);
  const [issued] = await fake.index.activePaths();
  assert.match(issued ?? "", /\/peer-fresh\//u, "issued under the peer id while native_channel_id was null");
  // Before the retry the host populates the channel id (moving today's path) and archives the window.
  db.exec("UPDATE conversations SET native_channel_id='canonical-channel'");
  db.prepare("INSERT INTO session_transcript_cold_archives VALUES ('fresh')").run();
  const retried = await syncSessionProjections(params);
  assert.deepEqual({ failed: retried.result.failed, skipped: retried.result.skipped }, { failed: 0, skipped: 1 });
  assert.deepEqual(await fake.index.activePaths(), [issued], "the issued document is preserved, not swept as a stray");
  assert.match(fake.content(issued!)!, /Fresh window/u);
  assert.deepEqual(retried.manifest.preservedSessionPaths, { fresh: issued }, "the manifest owns the issued path");
  assert.equal((await unchangedSessionSync(params, indexPath))?.skipReason, "no_changes");
  // Deleting the window later retracts the issued document cleanly.
  db.exec(`DELETE FROM session_windows WHERE session_id='fresh';
    DELETE FROM transcript_events WHERE session_id='fresh';
    DELETE FROM session_transcript_active_events WHERE session_id='fresh';
    DELETE FROM session_transcript_cold_archives WHERE session_id='fresh';`);
  const deleted = await syncSessionProjections(params);
  assert.deepEqual({ failed: deleted.result.failed, removed: deleted.result.removed }, { failed: 0, removed: 1 });
  assert.deepEqual(await fake.index.activePaths(), []);
  assert.equal(deleted.manifest.preservedSessionPaths, undefined);
});

test("a window restored hot after its document was lost while archived re-upserts even with an identical hash", async (t) => {
  const h = await harness(t, "unblock-memory-cold-lost-doc-");
  t.after(h.close);
  const databasePath = join(h.root, "agent.sqlite");
  const db = await coldCapableDatabase(databasePath, { lost: "Lost window" });
  t.after(() => db.close());
  const indexPath = join(h.root, "index.sqlite");
  const fake = fakeSessionIndex({ path: indexPath });
  const params = { databasePath, state: h.store, index: fake.index,
    agentId: "main", agentName: "Theo", timezone: "UTC", chatTypes: ["channel"] as const };
  const first = await syncSessionProjections(params);
  const path = first.manifest.sessions.lost!.documentPath;
  const text = fake.content(path);
  assert.ok(text);
  // Archived, then its QMD document is pruned; the reconcile while cold certifies that generation with the old hash.
  db.prepare("INSERT INTO session_transcript_cold_archives VALUES ('lost')").run();
  assert.equal(await fake.index.retract(path), true);
  const cold = await syncSessionProjections(params);
  assert.equal(cold.result.failed, 0);
  assert.equal(cold.manifest.generation, await fake.index.generation());
  assert.equal(cold.manifest.sessions.lost!.projectionHash, first.manifest.sessions.lost!.projectionHash);
  assert.deepEqual(await fake.index.activePaths(), []);
  // The host restores the identical transcript: the incremental sync must recreate the document, not trust the hash.
  db.exec("DELETE FROM session_transcript_cold_archives");
  const restored = await syncSessionProjections(params);
  assert.deepEqual({ failed: restored.result.failed, updated: restored.result.updated }, { failed: 0, updated: 1 });
  assert.deepEqual(await fake.index.activePaths(), [path]);
  assert.equal(fake.content(path), text);
  assert.equal(restored.manifest.coldSessions, undefined);
  assert.equal((await unchangedSessionSync(params, indexPath))?.skipReason, "no_changes");
  assert.deepEqual(await fake.index.activePaths(), [path], "the quiet check holds with the document present");
});

test("upgrading from a manifest that recorded archived windows as failed clears them and certifies the quiet check", async (t) => {
  const h = await harness(t, "unblock-memory-cold-upgrade-");
  t.after(h.close);
  const databasePath = join(h.root, "agent.sqlite");
  const db = await coldCapableDatabase(databasePath, { healthy: "Healthy window", frozen: "Frozen window" });
  t.after(() => db.close());
  const indexPath = join(h.root, "index.sqlite");
  const fake = fakeSessionIndex({ path: indexPath });
  const params = { databasePath, state: h.store, index: fake.index,
    agentId: "main", agentName: "Theo", timezone: "UTC", chatTypes: ["channel"] as const };
  const first = await syncSessionProjections(params);
  const frozenText = fake.content(first.manifest.sessions.frozen!.documentPath);
  db.prepare("INSERT INTO session_transcript_cold_archives VALUES ('frozen')").run();
  // What 0.23.5 persisted on every tick: the archived window as failed, nothing certified.
  const { indexSignature: _signature, ...stuck } = first.manifest;
  h.state.writeManifest({ ...stuck, failedSessions: { frozen: "{\"cold\":1}" } });
  assert.equal(await unchangedSessionSync(params, indexPath), undefined);
  const upgraded = await syncSessionProjections(params);
  assert.deepEqual({ failed: upgraded.result.failed, unchanged: upgraded.result.unchanged }, { failed: 0, unchanged: 2 });
  assert.equal(upgraded.manifest.failedSessions, undefined);
  assert.ok((upgraded.manifest.lastSuccessfulSyncAt ?? 0) >= (first.manifest.lastSuccessfulSyncAt ?? Infinity), "lastSuccessfulSyncAt advances");
  assert.equal(fake.content(first.manifest.sessions.frozen!.documentPath), frozenText);
  assert.equal((await unchangedSessionSync(params, indexPath))?.skipReason, "no_changes");
});

test("a fenced-out sync never mutates QMD and the reconcile replace receives the abort signal", async (t) => {
  const h = await harness(t, "unblock-memory-fenced-sync-");
  t.after(h.close);
  const databasePath = join(h.root, "agent.sqlite");
  const db = createAgentDatabase(databasePath);
  insertSession(db, { sessionId: "s", chatType: "channel",
    message: { type: "message", message: { role: "user", content: "Fenced content" } } });
  db.close();
  const params = { databasePath, state: h.store, index: h.fake.index,
    agentId: "main", agentName: "Agent", timezone: "UTC", chatTypes: ["channel"] as const };

  // Fence lost right before the first write: the probe aborts, nothing reaches QMD or the manifest.
  const fenced = new AbortController();
  let probes = 0;
  await assert.rejects(syncSessionProjections({ ...params, signal: fenced.signal,
    beforeWrite: () => { probes += 1; fenced.abort(new Error("fence lost")); } }), /fence lost/u);
  assert.equal(probes, 1);
  assert.deepEqual(h.fake.writes, []);
  assert.equal(h.fake.documents.size, 0);
  assert.equal(h.state.revision(), 0, "no manifest from the fenced attempt");

  // The live attempt hands its signal to QMD's bulk reconcile.
  const live = new AbortController();
  const seen: (AbortSignal | undefined)[] = [];
  const replace = h.fake.index.replace;
  const index = { ...h.fake.index, replace: (documents: Parameters<typeof replace>[0], signal?: AbortSignal) => {
    seen.push(signal);
    return replace(documents, signal);
  } };
  const synced = await syncSessionProjections({ ...params, index, signal: live.signal, beforeWrite: () => { probes += 1; } });
  assert.deepEqual(seen, [live.signal]);
  assert.ok(probes >= 3, "probed before the replace and before embedding");
  assert.equal(synced.result.updated, 1);

  // Incremental writes probe before every upsert/retract: a fence lost mid-batch stops the remaining writes.
  const changed = new DatabaseSync(databasePath);
  insertSession(changed, { sessionId: "t", chatType: "channel",
    message: { type: "message", message: { role: "user", content: "Second" } } });
  changed.prepare("DELETE FROM session_windows WHERE session_id='s'").run();
  changed.close();
  h.fake.writes.length = 0;
  const midway = new AbortController();
  await assert.rejects(syncSessionProjections({ ...params, signal: midway.signal,
    beforeWrite: () => { if (h.fake.writes.length) midway.abort(new Error("fence lost mid-batch")); } }), /mid-batch/u);
  assert.equal(h.fake.writes.length, 1, "exactly one write before the fence loss, none after");
});

test("an indexed host's never-written window is ready-empty, not an endless failure; real index gaps still fail", async (t) => {
  const h = await harness(t, "unblock-memory-empty-indexed-");
  t.after(h.close);
  const databasePath = join(h.root, "agent.sqlite");
  const db = createAgentDatabase(databasePath);
  db.exec("CREATE TABLE session_transcript_index_state (session_id TEXT PRIMARY KEY, indexed_seq INTEGER, needs_rebuild INTEGER)");
  insertSession(db, { sessionId: "live", chatType: "channel",
    message: { type: "message", message: { role: "user", content: "Indexed history" } } });
  db.exec("INSERT INTO session_transcript_index_state VALUES ('live',1,0)");
  // Zero raw events, zero active events, no index-state row yet (fred's four stuck windows).
  for (const id of ["empty-a", "empty-b"]) insertSession(db, { sessionId: id, chatType: "channel" });
  // Events exist but the index never caught up: genuinely unreadable.
  insertSession(db, { sessionId: "gap", chatType: "channel",
    message: { type: "message", message: { role: "user", content: "Not indexed yet" } } });
  const params = { databasePath, state: h.store, index: h.fake.index,
    agentId: "main", agentName: "Fred", timezone: "UTC", chatTypes: ["channel"] as const };

  const first = await syncSessionProjections(params);
  assert.deepEqual({ updated: first.result.updated, skipped: first.result.skipped, failed: first.result.failed },
    { updated: 1, skipped: 2, failed: 1 });
  assert.deepEqual(Object.keys(first.manifest.failedSessions ?? {}), ["gap"]);
  assert.equal(first.manifest.ignoredSessions?.["empty-a"] !== undefined, true);

  db.exec("DELETE FROM transcript_events WHERE session_id='gap'; DELETE FROM session_transcript_active_events WHERE session_id='gap';" +
    "DELETE FROM transcript_rewrite_watermarks WHERE session_id='gap'");
  const second = await syncSessionProjections(params);
  assert.equal(second.result.failed, 0);
  const third = await syncSessionProjections(params);
  assert.deepEqual({ unchanged: third.result.unchanged, failed: third.result.failed }, { unchanged: 4, failed: 0 },
    "ready-empty windows settle as unchanged instead of retrying forever");
  assert.deepEqual(second.manifest.failedSessions ?? {}, {});
  db.close();
});

test("manifest revision is a scalar lookup: receipt-only rows read 0, each manifest write bumps it", async (t) => {
  const root = await tempDir(t, "unblock-memory-revision-");
  const db = openMemoryDatabase(join(root, MEMORY_DATABASE));
  try {
    const state = new SessionSyncState(db, "main");
    assert.equal(state.revision(), 0);
    state.writeReceipt({ status: "running", phase: "queued", startedAt: "2026-11-29T00:00:00.000Z", attempt: 1 });
    assert.equal(state.revision(), 0, "a receipt without a manifest is not a manifest revision");
    assert.equal(db.prepare("SELECT receipt_json FROM session_sync_state WHERE agent_id=?").get("main"), undefined,
      "receipt writes live in session_sync_receipts, never touching the multi-MB manifest row");
    assert.equal(state.readReceipt()?.status, "running");
    const manifest = state.readManifest();
    state.writeManifest(manifest);
    state.writeManifest(manifest);
    assert.equal(state.revision(), 2);
    // Simulate a legacy upgrade where a receipt still sits in session_sync_state.receipt_json: schema init migrates it.
    db.exec("DROP TABLE session_sync_receipts");
    db.prepare("UPDATE session_sync_state SET receipt_json=? WHERE agent_id=?")
      .run(JSON.stringify({ status: "running", phase: "indexing", startedAt: "2026-11-29T00:00:00.000Z", attempt: 2 }), "main");
    const migrated = new SessionSyncState(db, "main");
    assert.equal(migrated.readReceipt()?.status, "running");
    assert.equal(db.prepare("SELECT receipt_json FROM session_sync_state WHERE agent_id=?").get("main")?.receipt_json, null);
    assert.equal(new SessionSyncState(db, "other").revision(), 0);
    // The scalar revision check must stay index-only so multi-MB manifest_json overflow pages are never walked.
    const query = "EXPLAIN QUERY PLAN SELECT revision FROM session_sync_state INDEXED BY idx_session_sync_state_revision WHERE agent_id=?";
    const plan = db.prepare(query)
      .all("main").map(row => String((row as { detail?: unknown }).detail ?? "")).join(" | ");
    assert.match(plan, /USING COVERING INDEX idx_session_sync_state_revision/);
    // Additive upgrade on an existing v1 table without the index creates it while keeping schema version 1.
    db.exec("DROP INDEX idx_session_sync_state_revision");
    assert.equal(new SessionSyncState(db, "main").revision(), 2);
    assert.equal(db.prepare("SELECT version FROM memory_schema WHERE component='session_sync'").get()?.version, 1);
    const upgradedPlan = db.prepare(query)
      .all("main").map(row => String((row as { detail?: unknown }).detail ?? "")).join(" | ");
    assert.match(upgradedPlan, /USING COVERING INDEX idx_session_sync_state_revision/);
  } finally { db.close(); }
});

test("failed windows keep their exact reason in diagnostics; transcripts are unlimited unless a limit is configured", async (t) => {
  const h = await harness(t, "unblock-memory-unavailable-reasons-");
  t.after(h.close);
  const databasePath = join(h.root, "agent.sqlite");
  const db = await coldCapableDatabase(databasePath, { healthy: "Healthy window", frozen: "Frozen window", big: "x".repeat(4096) });
  t.after(() => db.close());
  db.prepare("INSERT INTO session_transcript_cold_archives VALUES ('frozen')").run();
  const params = { databasePath, state: h.store, index: h.fake.index,
    agentId: "main", agentName: "Theo", timezone: "UTC", chatTypes: ["channel"] as const };
  const unlimited = await syncSessionProjections(params);
  assert.equal(unlimited.result.failed, 0, "an archived window is reported, never failed");
  assert.deepEqual(unlimited.result.diagnostics?.unavailable, { cold: 1 });
  const limited = await syncSessionProjections({ ...params, force: true, limits: { maxBytes: 1024 } });
  assert.equal(limited.result.failed, 1, "only the oversized window fails");
  assert.deepEqual(limited.result.diagnostics?.unavailable, { cold: 1, oversized: 1 });
  assert.ok(limited.manifest.sessions.big, "an oversized window keeps its previous projection");
  db.exec("DELETE FROM session_transcript_cold_archives");
  const healthy = await syncSessionProjections(params);
  assert.equal(healthy.result.failed, 0);
  assert.equal(healthy.result.diagnostics?.unavailable, undefined);
});

test("streams a ~96 MB transcript through the projector without the collecting read()", async (t) => {
  const h = await harness(t, "unblock-memory-streaming-sync-");
  t.after(h.close);
  const databasePath = join(h.root, "agent.sqlite");
  const db = createAgentDatabase(databasePath);
  insertSession(db, { sessionId: "huge", chatType: "channel",
    message: { type: "message", message: { role: "user", content: "Kick off the big job" } } });
  // 24 × 4 MiB tool payloads (Theo's 92 MB / Bill's 89 MB sessions) plus one indexable assistant reply.
  const blob = "x".repeat(4 * 1024 * 1024);
  const insert = db.prepare("INSERT INTO transcript_events VALUES ('huge', ?, ?, 3000)");
  const active = db.prepare("INSERT INTO session_transcript_active_events VALUES ('huge', ?, ?, ?)");
  db.exec("BEGIN");
  for (let seq = 2; seq <= 25; seq++) {
    insert.run(seq, JSON.stringify({ type: "message", message: { role: "toolResult", content: [{ type: "text", text: blob }] } }));
    active.run(seq - 1, seq, seq - 1);
  }
  insert.run(26, JSON.stringify({ type: "message", message: { role: "assistant", content: "All 24 shards done." } }));
  active.run(25, 26, 25);
  db.exec("COMMIT");
  db.close();
  const { AgentTranscriptReader } = await import("../src/agent-transcript.js");
  const collecting = AgentTranscriptReader.prototype.read;
  AgentTranscriptReader.prototype.read = () => { throw new Error("session-sync must stream, not collect"); };
  t.after(() => { AgentTranscriptReader.prototype.read = collecting; });
  const synced = await syncSessionProjections({ databasePath, state: h.store, index: h.fake.index,
    agentId: "main", agentName: "Theo", timezone: "UTC", chatTypes: ["channel"] });
  assert.deepEqual({ updated: synced.result.updated, failed: synced.result.failed }, { updated: 1, failed: 0 });
  const content = h.fake.content(synced.manifest.sessions.huge!.documentPath)!;
  assert.match(content, /Kick off the big job[\s\S]*All 24 shards done\./u);
  assert.ok(content.length < 1024, "only the compact projection is kept, never the raw payloads");
  // The pass above ran on the session-sync worker, which cannot see this thread's patch: the shared read path streams.
  const projected: string[] = [];
  readSnapshot({ databasePath, agentId: "main", chatTypes: ["channel"], force: true, previousManifest: { sessions: {} },
    currentProjectionKey: "", projection: { agentName: "Theo", timezone: "UTC" } }, window => {
    if (window.transcript.state === "ready" && typeof window.transcript.projection === "object") {
      projected.push(window.transcript.projection.content);
    }
  });
  assert.deepEqual(projected, [content]);
});

test("keeps a pre-upgrade document path (stable qmd:// citations) reserved for its owner, even while it is cold", async (t) => {
  const h = await harness(t, "unblock-memory-legacy-paths-");
  t.after(h.close);
  const databasePath = join(h.root, "agent.sqlite");
  const db = createAgentDatabase(databasePath);
  insertSession(db, { sessionId: "a b", chatType: "channel",
    message: { type: "message", message: { role: "user", content: "Original citation" } } });
  db.exec("UPDATE conversations SET native_channel_id='C1'");
  const params = { databasePath, state: h.store, index: h.fake.index,
    agentId: "main", agentName: "Bill", timezone: "UTC", chatTypes: ["channel"] as const };
  const first = await syncSessionProjections(params);
  const fresh = first.manifest.sessions["a b"]!.documentPath;
  assert.match(fresh, /--h~a-b-[0-9a-f]{16}\.md$/u, "lossy ids now hash into the reserved namespace");
  // Simulate a v0.23.3 index: the same session was projected (and cited) at its lossy literal path.
  const legacy = fresh.replace(/--h~a-b-[0-9a-f]{16}\.md$/u, "--a-b.md");
  const manifest = structuredClone(first.manifest);
  manifest.sessions["a b"]!.documentPath = legacy;
  h.state.writeManifest(manifest);
  h.fake.documents.set(legacy, { ...h.fake.documents.get(fresh)!, path: legacy });
  h.fake.documents.delete(fresh);

  const quiet = await syncSessionProjections(params);
  assert.equal(quiet.result.unchanged, 1);
  assert.equal(quiet.manifest.sessions["a b"]!.documentPath, legacy);
  db.prepare("INSERT INTO transcript_events VALUES ('a b', 2, ?, 4000)")
    .run(JSON.stringify({ type: "message", message: { role: "assistant", content: "Follow-up reply" } }));
  db.exec("INSERT INTO session_transcript_active_events VALUES ('a b', 1, 2, 1)");
  const updated = await syncSessionProjections(params);
  assert.equal(updated.result.updated, 1);
  assert.equal(updated.manifest.sessions["a b"]!.documentPath, legacy, "existing citations keep resolving");
  assert.match(h.fake.content(legacy)!, /Original citation[\s\S]*Follow-up reply/u);
  assert.equal(h.fake.content(fresh), undefined);

  // The legacy owner goes cold: its issued path stays reserved, so a newcomer whose literal path equals it is hashed.
  db.exec(`CREATE TABLE session_transcript_cold_archives (session_id TEXT PRIMARY KEY);
    INSERT INTO session_transcript_cold_archives VALUES ('a b');`);
  insertSession(db, { sessionId: "a-b", chatType: "channel",
    message: { type: "message", message: { role: "user", content: "Different session" } } });
  db.exec("UPDATE session_windows SET primary_conversation_id='conversation-a b' WHERE session_id='a-b'");
  const collided = await syncSessionProjections(params);
  assert.equal(collided.result.failed, 0, "the cold owner never fails and keeps its manifest entry");
  assert.deepEqual(collided.result.diagnostics?.unavailable, { cold: 1 });
  assert.equal(collided.manifest.sessions["a b"]!.documentPath, legacy);
  const newcomer = collided.manifest.sessions["a-b"]!.documentPath;
  assert.match(newcomer, /--h~session-[0-9a-f]{16}\.md$/u, "the newcomer takes the hashed alternative");
  assert.notEqual(newcomer, fresh);
  assert.match(h.fake.content(legacy)!, /Original citation/u, "the old citation still returns the old session");
  assert.doesNotMatch(h.fake.content(legacy)!, /Different session/u);
  assert.match(h.fake.content(newcomer)!, /Different session/u);

  // Once the owner is readable again both sessions keep their issued paths.
  db.exec("DELETE FROM session_transcript_cold_archives");
  db.close();
  const recovered = await syncSessionProjections(params);
  assert.equal(recovered.result.failed, 0);
  assert.equal(recovered.manifest.sessions["a b"]!.documentPath, legacy);
  assert.equal(recovered.manifest.sessions["a-b"]!.documentPath, newcomer);
  assert.match(h.fake.content(legacy)!, /Original citation/u);
  assert.match(h.fake.content(newcomer)!, /Different session/u);
});
