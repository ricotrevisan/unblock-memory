import assert from "node:assert/strict";
import { symlink } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ExtractionStore, readExtractedKeys, readExtractedRecords } from "../src/extraction-store.js";
import { tempDir } from "./helpers/temp-dir.js";

test("read-only extraction readers refuse a symlinked database instead of disclosing its target", async t => {
  const root = await tempDir(t, "extraction-store-");
  const other = join(root, "other-agent.sqlite");
  new ExtractionStore(other).close();
  assert.deepEqual(readExtractedRecords(other), [], "a regular, initialized store reads normally");
  const link = join(root, "unblock-memory.sqlite");
  await symlink(other, link);
  assert.throws(() => readExtractedRecords(link), /symlink/u);
  assert.throws(() => readExtractedKeys(link), /symlink/u);
  assert.deepEqual(readExtractedRecords(join(root, "missing.sqlite")), [], "a missing store still reads as empty");
});

test("v1 extraction schema migration clears stale carry-over context without resetting cursor or facts", async t => {
  const root = await tempDir(t, "extraction-store-v1-");
  const dbPath = join(root, "unblock-memory.sqlite");
  new ExtractionStore(dbPath).close();
  const raw = new DatabaseSync(dbPath);
  try {
    raw.exec("UPDATE memory_schema SET version=1 WHERE component='extraction'");
    raw.prepare(`INSERT INTO extraction_sessions(session_id,metadata,cursor,extract_since,context,updated_at,source_fences)
      VALUES('s1','{}','cursor-7',0,'[{"role":"assistant","text":"stale draft"}]',1,'[]')`).run();
  } finally { raw.close(); }
  const migrated = new ExtractionStore(dbPath);
  try {
    const version = migrated.db.prepare("SELECT version FROM memory_schema WHERE component='extraction'").get()?.version;
    const row = migrated.db.prepare("SELECT cursor, context FROM extraction_sessions WHERE session_id='s1'").get() as { cursor: string; context: string };
    assert.equal(version, 2);
    assert.equal(row.cursor, "cursor-7");
    assert.equal(row.context, "[]");
  } finally { migrated.close(); }
});
