import { retiredWork } from "./steward-pass.js";
import { lstatSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import type { UnblockMemoryConfig } from "./config.js";
import type { AgentEnv } from "./host-env.js";
import { DEFAULTS } from "./defaults.js";
import { tableExists } from "./memory-database.js";
import { extractionReport } from "./extraction-store.js";
import { responseCohort } from "./response-audit.js";
import { ResponseAuditStore } from "./response-store.js";
import { responseLookbackStart } from "./response-config.js";
import { reportInsideOut } from "./inside-out.js";
import { dateOption } from "./date-option.js";

const offlineMethods = ["diagnostics", "steward.status", "extract.report", "responses.report", "emotions.report", "people.status"] as const;
export type OfflineMethod = typeof offlineMethods[number];
export function isOfflineMethod(method: string): method is OfflineMethod {
  return offlineMethods.some(entry => entry === method);
}

export function withReportDb<T>(path: string, read: (db: DatabaseSync) => T, offline = false): T {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (file && !file.isFile()) throw new Error("Memory report requires a regular database file");
  const pendingJournal = () => ["-wal", "-journal"].some(suffix => (lstatSync(path + suffix, { throwIfNoEntry: false })?.size ?? 0) > 0);
  if (offline && file && pendingJournal()) throw new Error("Memory database has pending journal data; start OODA to read the current report");
  // An ordinary read-only WAL open can create sidecars on an otherwise quiescent database.
  const uri = offline ? `${pathToFileURL(path).href}?immutable=1` : path;
  using db = file ? new DatabaseSync(uri, { readOnly: true }) : new DatabaseSync(":memory:");
  db.exec(`PRAGMA query_only=ON; PRAGMA busy_timeout=${DEFAULTS.sqlite.mainBusyTimeoutMs}`);
  const result = read(db);
  if (offline && file) {
    const live = lstatSync(path, { throwIfNoEntry: false });
    if (!live || live.dev !== file.dev || live.ino !== file.ino || live.ctimeMs !== file.ctimeMs || pendingJournal()) {
      throw new Error("Memory database changed during offline read; retry through OODA");
    }
  }
  return result;
}

export function textParam(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key];
  if (value === undefined) return;
  if (typeof value !== "string" || !value.trim()) throw new Error(`${key} must be a non-blank string`);
  return value;
}

export function numberParam(params: Record<string, unknown>, key: string, fallback: number): number {
  const value = params[key];
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error(`${key} must be a non-negative integer`);
  return value;
}

export function sinceParam(params: Record<string, unknown>, key: string, fallback: number): number {
  return typeof params[key] === "number" ? numberParam(params, key, fallback) : dateOption(textParam(params, key), fallback);
}

export function enumParam<T extends string>(params: Record<string, unknown>, key: string, values: readonly T[]): T | undefined {
  const raw = textParam(params, key);
  const found = values.find(value => value === raw);
  if (raw !== undefined && found === undefined) throw new Error(`${key} must be one of: ${values.join(", ")}`);
  return found;
}

export const oodaResponseCohort = (config: UnblockMemoryConfig) =>
  responseCohort(config.responseAudit, config.decisionModel.model, config.decisionModel.endpoint);

export function readOodaReport(method: OfflineMethod, env: AgentEnv, config: UnblockMemoryConfig, params: Record<string, unknown>, offline: boolean) {
  const { agentId, dbPath, indexPath, stateDir } = env;
  return withReportDb(dbPath, db => {
    switch (method) {
      case "diagnostics": return { agentId, stateDir, dbPath, indexPath, offline,
        transcript: { path: env.transcriptSource.dbPath, exists: !!lstatSync(env.transcriptSource.dbPath, { throwIfNoEntry: false }) },
        qmd: { exists: !!lstatSync(indexPath, { throwIfNoEntry: false }) },
        components: tableExists(db, "memory_schema") ? db.prepare("SELECT component,version FROM memory_schema ORDER BY component").all() : [] };
      case "steward.status": {
        const kind = textParam(params, "kind") ?? null;
        const items = tableExists(db, "work_items") ? db.prepare(
          "SELECT kind,status,count(*) n FROM work_items WHERE (? IS NULL OR kind=?) GROUP BY kind,status").all(kind, kind).filter(row => !retiredWork(String(row.kind))) : [];
        const quarantined = tableExists(db, "work_items") ? db.prepare(
          "SELECT kind,scope,strikes,last_error AS lastError FROM work_items WHERE status='quarantined' AND (? IS NULL OR kind=?) ORDER BY kind,scope").all(kind, kind).filter(row => !retiredWork(String(row.kind))) : [];
        return { agentId, enabled: config.steward.enabled, counts: items, quarantined };
      }
      case "extract.report": return extractionReport(db, numberParam(params, "limit", 0), textParam(params, "after"));
      case "responses.report": {
        if (!tableExists(db, "response_results")) return { status: "not_run" };
        return new ResponseAuditStore(db).report(oodaResponseCohort(config),
          sinceParam(params, "since", responseLookbackStart(config.responseAudit.lookbackDays, Date.now())), textParam(params, "episode"),
          { until: sinceParam(params, "until", Number.MAX_SAFE_INTEGER), bucket: enumParam(params, "bucket", ["day", "week"]),
            senderId: textParam(params, "sender"), accountScope: textParam(params, "account"), personId: textParam(params, "person"),
            taskType: textParam(params, "taskType"), agentModel: textParam(params, "model"), maxRows: numberParam(params, "maxRows", 0) });
      }
      case "emotions.report": return reportInsideOut(db, {
        ...emotionReportOptions(params, true),
        minInteractions: config.insideOut.baselineMinInteractions,
      });
      case "people.status": return { agentId, enabled: config.people.enabled,
        people: tableExists(db, "people") ? db.prepare("SELECT status,count(*) n FROM people GROUP BY status").all() : [],
        dossiers: tableExists(db, "person_dossiers") ? db.prepare("SELECT count(*) n FROM person_dossiers").get()?.n : 0,
        runs: tableExists(db, "people_learning_runs") ? db.prepare("SELECT id,status FROM people_learning_runs ORDER BY id DESC").all() : [] };
    }
  }, offline);
}

export function emotionReportOptions(params: Record<string, unknown>, summary: boolean): Parameters<typeof reportInsideOut>[1] {
  const min = params.min;
  if (min !== undefined && (typeof min !== "number" || min < 0 || min > 1 || !Number.isFinite(min))) {
    throw new Error("min must be a probability");
  }
  return { summary, personId: textParam(params, "person"), sessionId: textParam(params, "session"),
    sender: textParam(params, "sender"), emotion: textParam(params, "emotion"), bucket: enumParam(params, "bucket", ["day", "week"]),
    since: sinceParam(params, "since", 0), min, personal: !summary, deviationHistory: params.deviationHistory === true };
}
