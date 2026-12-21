import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { after } from "node:test";
import { openRecallLedger } from "../../src/recall-ledger.js";

export function signalDatabase() {
  const dir = mkdtempSync(join(tmpdir(), "signal-db-"));
  after(() => rmSync(dir, { recursive: true }));
  return openRecallLedger(join(dir, "memory.sqlite"));
}

/** Minimal upgraded database fixture for the two legacy erasers and diagnosis bridge. */
export function legacyOutcomes(db: DatabaseSync) {
  db.exec(`CREATE TABLE memory_outcomes (
    id TEXT PRIMARY KEY, agent_id TEXT, subject_kind TEXT, subject_id TEXT, recipe_hash TEXT DEFAULT 'default',
    verdict TEXT, confidence REAL, evidence_turn_id TEXT, session_id TEXT, signals_json TEXT, measured_at INTEGER)`);
}

export function auditPayload(status: "success" | "correction" | "unknown", gap = false) {
  const noul = (value: number) => ({ noul: value });
  return JSON.stringify({
    quality: { underdelivery: noul(0) }, feedback: { memoryGap: noul(gap ? 1 : 0) },
    retrospective: { judgment: {
      correction: noul(status === "correction" ? 0.99 : 0), deliveryAdmission: noul(0), regression: noul(0),
      outcome: { choice: status === "success" ? "acknowledged_success" : "unknown", confidence: 0.95 },
      scopeClarification: noul(0), reason: { choice: "none_or_unclear", confidence: 0.95 },
    } },
  });
}

export function grade(db: DatabaseSync, id: string, at: number, session = id,
  status: Parameters<typeof auditPayload>[0] = "correction", gap = true, cohort = "current", inputHash = "hash") {
  db.exec(`CREATE TABLE IF NOT EXISTS response_results (
    cohort TEXT, id TEXT, session_id TEXT NOT NULL, input_hash TEXT NOT NULL, episode_at INTEGER NOT NULL,
    active INTEGER NOT NULL,status TEXT NOT NULL,assessed_at INTEGER,result TEXT,PRIMARY KEY(cohort,id));
    CREATE INDEX IF NOT EXISTS response_results_time ON response_results(cohort,episode_at);
    CREATE INDEX IF NOT EXISTS response_results_session ON response_results(cohort,session_id,episode_at)`);
  db.prepare(`INSERT INTO response_results(cohort,id,session_id,input_hash,episode_at,active,status,assessed_at,result)
    VALUES (?,?,?,?,?,1,'ok',?,?)`).run(cohort,id,session,inputHash,at,at,auditPayload(status,gap));
}

export function memoryHit(db: DatabaseSync, run: string, path: string, at: number, read: boolean, agent = "main", recipe = "default") {
  const { lastInsertRowid } = db.prepare(`INSERT INTO recall_queries(event_key,created_at_ms,agent_id,source,session_id,run_id,
    corpora_json,ranking_mode,outcome,recipe_hash) VALUES (?,?,?,'whisperer',?,?,'[]','decision','emitted',?)`)
    .run(run,at,agent,run,run,recipe);
  db.prepare(`INSERT INTO recall_hits(query_id,hit_at_ms,raw_leaf_id,passage_id,corpus,source_path,start_line,end_line,
    retrieval_rank,disposition) VALUES (?,?,'leaf','passage','memory',?,1,3,1,'emitted')`).run(lastInsertRowid,at,path);
  if (read) db.prepare(`INSERT INTO recall_reads(event_key,read_at_ms,agent_id,session_id,run_id,source_path,status)
    VALUES (?,?,?,?,?,?,'ok')`).run(run,at,agent,run,run,path);
}

export function openedSkill(db: DatabaseSync, path: string, session: string, at: number) {
  db.prepare(`INSERT INTO recall_queries(event_key,created_at_ms,agent_id,source,session_id,run_id,chat_type,
    vec_query,corpora_json,ranking_mode,outcome) VALUES (?,?,'main','whisperer',?,?,'channel','deploy the app','[]','decision','emitted')`)
    .run(session, at, session, session);
  db.prepare(`INSERT INTO skill_open_events(created_at_ms,agent_id,session_id,run_id,skill_path,tool_name,was_whispered,was_pinned)
    VALUES (?,'main',?,?,?,'read',0,1)`).run(at, session, session, path);
}
