import { DEFAULTS } from "./defaults.js";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { ensureSchemaUnderWriteLock, immediateTransaction, openMemoryDatabase, tableExists, withBusyTimeout } from "./memory-database.js";
import type { ResponseEpisode } from "./response-episodes.js";
import { validateCachedStage, type ResponseJudgment, type ResponseStageContracts, type ResponseStages, type judgeMemoryOpportunity, type judgeResponseFollowup } from "./response-judge.js";
import { responseOutcome, RESPONSE_REPORT_VERSION } from "./response-outcome.js";
import type { ResponseHuman } from "./response-identity.js";
import { ResponsePeople } from "./response-identity.js";
import { ResponseReviews, RESPONSE_REVIEW_POLICY } from "./response-reviews.js";

export type ResponseResult = ResponseJudgment & {
  references: { sessionId: string; request: number[]; answer: number[]; feedback: number[]; followup: number[]; inputHash: string };
  retrospective: Awaited<ReturnType<typeof judgeResponseFollowup>>;
  agentModel: string;
  human?: ResponseHuman;
  contextLimited: boolean;
  memorySearchCalls: number;
  memory: { status: "not_requested" | "unavailable" | "checked"; candidates: Awaited<ReturnType<typeof judgeMemoryOpportunity>> };
};
export type ResponseReportOptions = {
  until?: number; bucket?: "day" | "week"; senderId?: string; accountScope?: string;
  personId?: string; taskType?: string; agentModel?: string; maxRows?: number;
};

const MAX_RETRY_ATTEMPTS = DEFAULTS.responseAudit.maxRetries;
const RETRY_BACKOFF_MS = DEFAULTS.responseAudit.retryBackoffMs;
/** An episode result still owes work: not judged ok yet, or judged ok while memory was unavailable. */
const RESULT_UNSETTLED = "(status!='ok' OR json_extract(result,'$.memory.status')='unavailable')";
/** Retry budget left and backoff elapsed; binds `retryWindow(now)` in this placeholder order. */
const RETRY_WINDOW_OPEN = "attempts<? AND (attempted_at IS NULL OR attempted_at<=?)";
const retryWindow = (now: number) => [MAX_RETRY_ATTEMPTS, now - RETRY_BACKOFF_MS] as const;
/** A stage linked to result row `r` that has not settled ok; `nonMemory` ignores the memory stage. */
function incompleteStageExists(nonMemory: boolean) {
  return `EXISTS (
          SELECT 1 FROM response_stage_links l LEFT JOIN response_stages s ON s.key=l.key
          WHERE l.cohort=r.cohort AND l.episode_id=r.id AND l.input_hash=r.input_hash
            ${nonMemory ? "AND l.stage!='memory' " : ""}AND (s.status IS NULL OR s.status!='ok')
        )`;
}
const INCOMPLETE_STAGE = incompleteStageExists(false);
const INCOMPLETE_NON_MEMORY_STAGE = incompleteStageExists(true);
const inFlightScope = (cohort: string, e: ResponseEpisode) => JSON.stringify([cohort, e.id, e.inputHash]);

/** Operator-only tables: not a memory corpus and never injected into agent prompts. */
export class ResponseAuditStore {
  readonly #db: DatabaseSync;
  readonly #owned: boolean;
  /** Begun-but-unsettled stage keys per episode attempt: concurrent episodes refund only their own on cancellation. */
  readonly #inFlight = new Map<string, Set<string>>();
  #lease?: string;
  #leaseClockOffset = 0;
  readonly reviews: ResponseReviews;
  constructor(path: string | DatabaseSync) {
    this.#owned = typeof path === "string";
    this.#db = typeof path === "string" ? openMemoryDatabase(path) : path;
    if (!this.#owned) { this.reviews = new ResponseReviews(this.#db, true); return; }
    try {
      const requiredTables = [
        "response_lease", "response_results", "response_scans", "response_checkpoints",
        "response_cursors", "response_schedule", "response_stages", "response_stage_links",
        "response_review_tasks", "response_review_evidence", "response_review_decisions",
        "response_review_versions", "response_annotations",
      ];
      const requiredIndexes = ["response_results_time", "response_results_session"];
      const ready = () => {
        const version = this.#db.prepare("SELECT version FROM memory_schema WHERE component='responses'").get()?.version;
        if (version !== undefined && version !== 1) throw new Error("Unsupported response audit schema version");
        return version === 1 && requiredTables.every(name => tableExists(this.#db, name)) &&
          requiredIndexes.every(name => this.#db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name=?").get(name) !== undefined);
      };
      let reviews: ResponseReviews | undefined;
      ensureSchemaUnderWriteLock(this.#db, ready, () => {
        const version = this.#db.prepare("SELECT version FROM memory_schema WHERE component='responses'").get()?.version;
        if (version !== undefined && version !== 1) throw new Error("Unsupported response audit schema version");
        this.#db.exec(`
          CREATE TABLE IF NOT EXISTS response_lease (id INTEGER PRIMARY KEY CHECK(id=1), token TEXT, expires INTEGER);
          CREATE TABLE IF NOT EXISTS response_results (
            cohort TEXT, id TEXT, session_id TEXT NOT NULL, input_hash TEXT NOT NULL,
            episode_at INTEGER NOT NULL, active INTEGER NOT NULL, status TEXT NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0, attempted_at INTEGER, assessed_at INTEGER, result TEXT,
            PRIMARY KEY(cohort,id));
          CREATE TABLE IF NOT EXISTS response_scans (cohort TEXT PRIMARY KEY, observed_at INTEGER, coverage TEXT);
          CREATE INDEX IF NOT EXISTS response_results_time ON response_results(cohort,episode_at);
          CREATE INDEX IF NOT EXISTS response_results_session ON response_results(cohort,session_id,episode_at);`);
        this.#db.exec(`CREATE TABLE IF NOT EXISTS response_checkpoints (
          cohort TEXT NOT NULL, session_id TEXT NOT NULL, revision TEXT NOT NULL, coverage TEXT NOT NULL,
          PRIMARY KEY(cohort,session_id));
          CREATE TABLE IF NOT EXISTS response_cursors (cohort TEXT PRIMARY KEY,cursor TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS response_schedule (
            id INTEGER PRIMARY KEY CHECK(id=1), interval_ms INTEGER NOT NULL, next_due INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS response_stages (
            key TEXT PRIMARY KEY, stage TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
            attempts INTEGER NOT NULL DEFAULT 0, attempted_at INTEGER, assessed_at INTEGER, result TEXT);
          CREATE TABLE IF NOT EXISTS response_stage_links (
            cohort TEXT NOT NULL, episode_id TEXT NOT NULL, input_hash TEXT NOT NULL, stage TEXT NOT NULL, key TEXT NOT NULL,
            PRIMARY KEY(cohort,episode_id,stage));`);
        reviews = new ResponseReviews(this.#db);
        this.#db.exec("INSERT OR IGNORE INTO memory_schema VALUES ('responses',1)");
      });
      this.reviews = reviews ?? new ResponseReviews(this.#db, true);
    } catch (error) { this.#db.close(); throw error; }
  }
  /** Claim one bounded scheduled attempt, never replay every missed interval. */
  claimScheduled(now: number, intervalMs: number): boolean {
    return immediateTransaction(this.#db, () => {
      this.#db.prepare(`INSERT INTO response_schedule VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET
        next_due=next_due + excluded.interval_ms - interval_ms, interval_ms=excluded.interval_ms`)
        .run(intervalMs, now + intervalMs);
      const claimed = this.#db.prepare("UPDATE response_schedule SET next_due=? WHERE id=1 AND next_due<=?")
        .run(now + intervalMs, now).changes > 0;
      return claimed;
    });
  }
  acquire(now: number): string | undefined {
    const token = randomUUID();
    const result = this.#db.prepare(`INSERT INTO response_lease VALUES(1,?,?)
      ON CONFLICT(id) DO UPDATE SET token=excluded.token,expires=excluded.expires WHERE response_lease.expires < ?`)
      .run(token, now + DEFAULTS.responseAudit.leaseMs, now);
    if (!result.changes) return;
    this.#lease = token;
    this.#leaseClockOffset = now - Date.now();
    return token;
  }
  renew(token: string, now = Date.now(), options: { busyTimeoutMs?: number } = {}) {
    const run = () => this.#db.prepare("UPDATE response_lease SET expires=? WHERE token=? AND expires>=?")
      .run(now + DEFAULTS.responseAudit.leaseMs, token, now).changes;
    const changes = options.busyTimeoutMs === undefined ? run() : withBusyTimeout(this.#db, options.busyTimeoutMs, run);
    if (!changes) throw new Error("Response audit lease lost");
    if (this.#lease === token) this.#leaseClockOffset = now - Date.now();
  }
  release(token: string) {
    this.#db.prepare("DELETE FROM response_lease WHERE token=?").run(token);
    if (this.#lease === token) this.#lease = undefined;
  }
  #write<T>(fn: () => T): T {
    if (this.#db.isTransaction) return fn();
    return immediateTransaction(this.#db, () => {
      if (this.#lease && !this.#db.prepare("SELECT 1 FROM response_lease WHERE token=? AND expires>=?").get(this.#lease, Date.now() + this.#leaseClockOffset)) {
        throw new Error("Response audit lease lost");
      }
      return fn();
    });
  }
  refreshReviews(cohort: string, since: number) { return this.#write(() => this.reviews.refresh(cohort, since)); }
  activeSessions(cohort: string, since: number) {
    return this.#db.prepare(`SELECT DISTINCT session_id FROM response_results
      WHERE cohort=? AND active=1 AND episode_at>=? ORDER BY session_id`).all(cohort, since).map(row => String(row.session_id));
  }
  observe(cohort: string, sessionId: string, episodes: readonly ResponseEpisode[]) {
    this.#write(() => {
      this.#db.prepare("UPDATE response_results SET active=0 WHERE cohort=? AND session_id=?").run(cohort, sessionId);
      const insert = this.#db.prepare(`INSERT INTO response_results(cohort,id,session_id,input_hash,episode_at,active,status)
        VALUES(?,?,?,?,?,1,'pending') ON CONFLICT(cohort,id) DO UPDATE SET active=1,
        input_hash=excluded.input_hash,episode_at=excluded.episode_at,
        status=CASE WHEN input_hash=excluded.input_hash THEN status ELSE 'pending' END,
        attempts=CASE WHEN input_hash=excluded.input_hash THEN attempts ELSE 0 END,
        attempted_at=CASE WHEN input_hash=excluded.input_hash THEN attempted_at ELSE NULL END,
        assessed_at=CASE WHEN input_hash=excluded.input_hash THEN assessed_at ELSE NULL END,
        result=CASE WHEN input_hash=excluded.input_hash THEN result ELSE NULL END`);
      for (const e of episodes) insert.run(cohort, e.id, sessionId, e.inputHash, e.timestamp);
      this.reviews.reconcile(cohort, sessionId);
    });
  }
  needsJudgment(cohort: string, e: ResponseEpisode, now: number) {
    const row = this.#db.prepare(`SELECT 1 FROM response_results
      WHERE cohort=? AND id=? AND input_hash=? AND active=1
      AND ${RESULT_UNSETTLED} AND ${RETRY_WINDOW_OPEN}`)
      .get(cohort, e.id, e.inputHash, ...retryWindow(now));
    return !!row;
  }
  memoryRetryResult(cohort: string, e: ResponseEpisode): ResponseResult | undefined {
    const row = this.#db.prepare(`SELECT result FROM response_results r
      WHERE cohort=? AND id=? AND input_hash=? AND active=1 AND status='ok'
      AND json_extract(result,'$.memory.status')='unavailable'
      AND NOT ${INCOMPLETE_NON_MEMORY_STAGE}`).get(cohort, e.id, e.inputHash);
    return row && typeof row.result === "string" ? JSON.parse(row.result) as ResponseResult : undefined;
  }
  attempted(cohort: string, e: ResponseEpisode, now: number) {
    this.#inFlight.set(inFlightScope(cohort, e), new Set());
    this.#write(() => this.#db.prepare(`UPDATE response_results SET attempts=attempts+1,attempted_at=?,
      status=CASE WHEN status='ok' THEN 'ok' ELSE 'failed' END
      WHERE cohort=? AND id=? AND input_hash=?`)
      .run(now, cohort, e.id, e.inputHash));
  }
  stale(cohort: string, e: ResponseEpisode) {
    // Snapshot races are not provider failures and must not exhaust their retry budget.
    this.#write(() => this.#db.prepare(`UPDATE response_results SET attempts=MAX(0,attempts-1),attempted_at=NULL,
      status=CASE WHEN status='ok' THEN 'ok' ELSE 'pending' END
      WHERE cohort=? AND id=? AND input_hash=? AND active=1
      AND (status='failed' OR (status='ok' AND json_extract(result,'$.memory.status')='unavailable'))`)
      .run(cohort, e.id, e.inputHash));
  }
  /**
   * Cancellation is not a provider failure: refund the episode attempt and the stage attempts still in flight
   * when it fired, in one transaction on this connection. Stages that already settled keep their attempt.
   */
  refundCancelled(cohort: string, e: ResponseEpisode, inFlightStageKeys?: readonly string[]) {
    const scope = inFlightScope(cohort, e);
    const keys = inFlightStageKeys ?? [...this.#inFlight.get(scope) ?? []];
    this.#inFlight.delete(scope);
    this.#write(() => {
      this.stale(cohort, e);
      const refund = this.#db.prepare(`UPDATE response_stages SET attempts=MAX(0,attempts-1),attempted_at=NULL,status='pending'
        WHERE key=? AND status='failed'`);
      for (const key of keys) refund.run(key);
    });
  }
  save(cohort: string, e: ResponseEpisode, result: ResponseResult, now: number) {
    result = { ...result, human: result.human ?? new ResponsePeople().resolve(e) };
    const memoryUnavailable = result.memory.status === "unavailable" ? 1 : 0;
    this.#write(() => {
      const changed = this.#db.prepare(`UPDATE response_results SET
        attempts=CASE WHEN ?=1 AND (status!='ok' OR COALESCE(json_extract(result,'$.memory.status'),'')!='unavailable') THEN 1 ELSE attempts END,
        attempted_at=CASE WHEN ?=1 THEN ? ELSE attempted_at END,
        status='ok',assessed_at=?,result=? WHERE cohort=? AND id=? AND input_hash=? AND active=1`)
        .run(memoryUnavailable, memoryUnavailable, now, now, JSON.stringify(result), cohort, e.id, e.inputHash).changes;
      if (changed) this.reviews.sync(cohort, e.id, e.inputHash, result, now);
    });
  }
  cursor(cohort: string) { return String(this.#db.prepare("SELECT cursor FROM response_cursors WHERE cohort=?").get(cohort)?.cursor ?? ""); }
  advance(cohort: string, cursor: string) {
    this.#write(() => this.#db.prepare("INSERT INTO response_cursors VALUES(?,?) ON CONFLICT(cohort) DO UPDATE SET cursor=excluded.cursor").run(cohort, cursor));
  }
  checkpoint(cohort: string, session: string) {
    const row = this.#db.prepare("SELECT revision,coverage FROM response_checkpoints WHERE cohort=? AND session_id=?").get(cohort, session);
    return row ? { revision: String(row.revision), coverage: JSON.parse(String(row.coverage)) as ReturnType<typeof import("./response-episodes.js").responseEpisodes>["coverage"] } : undefined;
  }
  checkpointSave(cohort: string, session: string, revision: string, coverage: object) {
    this.#write(() => this.#db.prepare("INSERT INTO response_checkpoints VALUES(?,?,?,?) ON CONFLICT(cohort,session_id) DO UPDATE SET revision=excluded.revision,coverage=excluded.coverage")
      .run(cohort, session, revision, JSON.stringify(coverage)));
  }
  checkpointForget(cohort: string, session: string) {
    this.#write(() => this.#db.prepare("DELETE FROM response_checkpoints WHERE cohort=? AND session_id=?").run(cohort, session));
  }
  sessionWork(cohort: string, session: string, since: number, now: number) {
    const row = this.#db.prepare(`SELECT COUNT(*) total,SUM(CASE WHEN ${RESULT_UNSETTLED}
      AND ${RETRY_WINDOW_OPEN} THEN 1 ELSE 0 END) due FROM response_results
      WHERE cohort=? AND session_id=? AND active=1 AND episode_at>=?`)
      .get(...retryWindow(now), cohort, session, since)!;
    return { total: Number(row.total), due: Number(row.due ?? 0) };
  }
  pendingWork(cohort: string, since: number, now: number) {
    return Number(this.#db.prepare(`SELECT COUNT(*) n FROM response_results WHERE cohort=? AND active=1 AND episode_at>=?
      AND ${RESULT_UNSETTLED} AND ${RETRY_WINDOW_OPEN}`)
      .get(cohort, since, ...retryWindow(now))!.n);
  }
  /** Retry eligibility is not completion: include backoff and exhausted work. */
  unresolvedWork(cohort: string, since: number, until: number) {
    return Number(this.#db.prepare(`SELECT COUNT(*) n FROM response_results r WHERE cohort=? AND active=1
      AND episode_at>=? AND episode_at<? AND (${RESULT_UNSETTLED} OR ${INCOMPLETE_STAGE})`)
      .get(cohort, since, until)!.n);
  }
  stage<K extends keyof ResponseStages>(
    cohort: string,
    e: ResponseEpisode,
    stage: K,
    key: string,
    contract?: ResponseStageContracts[K],
  ): ResponseStages[K] | undefined {
    return this.#write(() => {
      this.#db.prepare("INSERT OR IGNORE INTO response_stages(key,stage) VALUES(?,?)").run(key, stage);
      this.#db.prepare(`INSERT INTO response_stage_links VALUES(?,?,?,?,?) ON CONFLICT(cohort,episode_id,stage)
        DO UPDATE SET input_hash=excluded.input_hash,key=excluded.key`).run(cohort, e.id, e.inputHash, stage, key);
      const row = this.#db.prepare("SELECT result FROM response_stages WHERE key=? AND status='ok'").get(key);
      if (!row) return undefined;
      try {
        if (typeof row.result !== "string") throw new Error("Missing cached response stage payload");
        const effectiveContract = (contract !== undefined
          ? contract
          : stage === "retrospective" && e.followup
            ? { status: e.followup.status }
            : undefined) as ResponseStageContracts[K];
        return validateCachedStage(stage, JSON.parse(row.result), effectiveContract);
      } catch {
        // Evict only this corrupted cached stage so valid siblings remain cached and this stage can recompute cleanly.
        this.#db.prepare(`UPDATE response_stages
          SET status='pending',attempts=0,attempted_at=NULL,assessed_at=NULL,result=NULL
          WHERE key=? AND status='ok'`).run(key);
        return undefined;
      }
    });
  }
  /** `episode` scopes the begun keys to that episode's attempt for `refundCancelled`; unscoped begins are not tracked. */
  stageBegin(keys: string[], now: number, episode?: { cohort: string; e: ResponseEpisode }) {
    this.#write(() => {
      for (const key of keys) {
        const changed = this.#db.prepare(`UPDATE response_stages SET attempts=attempts+1,attempted_at=?,status='failed'
          WHERE key=? AND status!='ok' AND ${RETRY_WINDOW_OPEN}`)
          .run(now, key, ...retryWindow(now)).changes;
        if (!changed) throw new Error("Response stage in backoff or retry exhausted");
      }
    });
    if (!episode) return;
    const scope = inFlightScope(episode.cohort, episode.e);
    const inFlight = this.#inFlight.get(scope) ?? new Set<string>();
    for (const key of keys) inFlight.add(key);
    this.#inFlight.set(scope, inFlight);
  }
  /**
   * Forget a finished episode attempt's in-flight stage scope, so a long pass never accumulates one per episode (and
   * {@link stageSettled} stays proportional to the episodes still running).
   */
  releaseScope(cohort: string, e: ResponseEpisode): void {
    this.#inFlight.delete(inFlightScope(cohort, e));
  }
  /** Mark begun stage attempts as settled with their own failure so cancellation will not refund them. */
  stageSettled(keys: readonly string[]): void {
    for (const inFlight of this.#inFlight.values()) for (const key of keys) inFlight.delete(key);
  }
  stageSave<K extends keyof ResponseStages>(key: string, result: ResponseStages[K], now: number) {
    this.#write(() => this.#db.prepare("UPDATE response_stages SET status='ok',result=?,assessed_at=? WHERE key=?").run(JSON.stringify(result), now, key));
    this.stageSettled([key]);
  }
  retryFailed(cohort: string) {
    return immediateTransaction(this.#db, () => {
      const memoryOnly = this.#db.prepare(`UPDATE response_results AS r SET attempts=0,attempted_at=NULL
        WHERE cohort=? AND active=1 AND status='ok' AND json_extract(result,'$.memory.status')='unavailable'
        AND NOT ${INCOMPLETE_NON_MEMORY_STAGE}`).run(cohort).changes;
      const reset = this.#db.prepare(`UPDATE response_results AS r
        SET attempts=0,attempted_at=NULL,assessed_at=NULL,result=NULL,status='pending'
        WHERE cohort=? AND active=1 AND (
          status!='ok'
          OR (NOT (status='ok' AND COALESCE(json_extract(result,'$.memory.status'),'')='unavailable') AND ${INCOMPLETE_STAGE})
          OR ${INCOMPLETE_NON_MEMORY_STAGE}
        )`).run(cohort).changes;
      const stages = this.#db.prepare(`UPDATE response_stages SET attempts=0,attempted_at=NULL,assessed_at=NULL,result=NULL,status='pending'
        WHERE status!='ok' AND key IN (SELECT l.key FROM response_stage_links l JOIN response_results r
        ON r.cohort=l.cohort AND r.id=l.episode_id AND r.input_hash=l.input_hash WHERE r.cohort=? AND r.active=1)`)
        .run(cohort).changes;
      return { stages: Number(stages), episodes: Number(memoryOnly) + Number(reset) };
    });
  }
  scan(cohort: string, coverage: object, now: number) {
    this.#write(() => this.#db.prepare("INSERT INTO response_scans VALUES(?,?,?) ON CONFLICT(cohort) DO UPDATE SET observed_at=excluded.observed_at,coverage=excluded.coverage")
      .run(cohort, now, JSON.stringify(coverage)));
  }
  report(cohort: string, since: number, id?: string, options: ResponseReportOptions = {}) {
    const { until = Number.MAX_SAFE_INTEGER, bucket = "week", maxRows = 0 } = options;
    if (!Number.isFinite(since) || !Number.isFinite(until) || until <= since || !["day", "week"].includes(bucket)) throw new Error("Invalid response report range");
    if (!Number.isSafeInteger(maxRows) || maxRows < 0) throw new RangeError("Invalid response report maxRows");
    if (!!options.senderId !== !!options.accountScope) throw new Error("Sender reports require both sender ID and account scope");
    const filters = [
      ["$.human.senderId", options.senderId], ["$.human.accountScope", options.accountScope], ["$.human.personId", options.personId],
      ["$.quality.taskType.choice", options.taskType], ["$.agentModel", options.agentModel],
    ].filter((pair): pair is [string, string] => pair[1] !== undefined);
    const whereSql = `WHERE cohort=? AND active=1 AND episode_at>=? AND episode_at<? ${id ? "AND id=?" : ""}
      ${filters.map(() => "AND json_extract(result,?)=?").join(" ")}`;
    const whereParams = [cohort, since, until, ...(id ? [id] : []), ...filters.flat()];
    const inSnapshot = !this.#db.isTransaction;
    if (inSnapshot) this.#db.exec("BEGIN");
    try {
      const totals = maxRows
        ? this.#db.prepare(`SELECT COUNT(*) AS stored, COALESCE(SUM(status!='ok'), 0) AS failed FROM response_results ${whereSql}`)
          .get(...whereParams) as { stored: number; failed: number } | undefined
        : undefined;
      const rows = this.#db.prepare(`SELECT id,episode_at,assessed_at,status,result FROM response_results
        ${whereSql} ORDER BY episode_at DESC,id LIMIT ?`).iterate(...whereParams, maxRows || -1);
      const scan = this.#db.prepare("SELECT observed_at,coverage FROM response_scans WHERE cohort=?").get(cohort);
      const groups = new Map<string, ReportGroup>();
      const examples: { id: string; episodeAt: number; assessedAt: number; signals: string[]; outcome: ReturnType<typeof responseOutcome> }[] = [];
      let stored = totals ? Number(totals.stored) : 0;
      let failedOrPending = totals ? Number(totals.failed) : 0;
      let episode;
      for (const row of rows) {
        if (!maxRows) {
          stored += 1;
          failedOrPending += Number(row.status !== "ok");
        }
        if (id) episode = { ...row, result: row.result ? JSON.parse(String(row.result)) : null };
        if (row.status !== "ok" || typeof row.result !== "string") continue;
        const r = JSON.parse(row.result) as ResponseResult;
        const date = new Date(Number(row.episode_at));
        if (bucket === "week") date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
        const week = date.toISOString().slice(0, 10);
        const taskType = r.quality.taskType.confidence >= DEFAULTS.responseAudit.scoreHigh ? r.quality.taskType.choice : "uncertain";
        const human = r.human ?? null;
        const key = JSON.stringify([week, taskType, r.agentModel, human?.key ?? null]);
        const g = groups.get(key) ?? createReportGroup(week, human, taskType, r.agentModel);
        const { signals, outcome } = recordEpisodeInGroup(g, r);
        groups.set(key, g);
        if (signals.length && examples.length < 20) examples.push({ id: String(row.id), episodeAt: Number(row.episode_at), assessedAt: Number(row.assessed_at), signals, outcome });
      }
      const summaries = [...groups.values()].map(summarizeGroup);
      const trends = computeTrends(summaries);
      const stages = this.#db.prepare(`SELECT s.stage,s.status,COUNT(*) count,
        SUM(CASE WHEN s.status!='ok' AND s.attempts>=? THEN 1 ELSE 0 END) exhausted
        FROM response_stage_links l JOIN response_stages s ON s.key=l.key JOIN response_results r
        ON r.cohort=l.cohort AND r.id=l.episode_id AND r.input_hash=l.input_hash
        WHERE r.cohort=? AND r.active=1 AND r.episode_at>=? AND r.episode_at<? GROUP BY s.stage,s.status`).all(MAX_RETRY_ATTEMPTS, cohort, since, until);
      return { cohort, reportVersion: RESPONSE_REPORT_VERSION, reviewPolicy: RESPONSE_REVIEW_POLICY, bucket, since, until,
        annotations: this.reviews.annotations(since, until), stages, stageCountsScope: "cohort_and_date_range_before_person_filters",
        rubricScope: "Responded-to exchanges only; observational, not factual verification or causal performance attribution.",
        coverage: scan ? { observedAt: scan.observed_at, ...JSON.parse(String(scan.coverage)) } : null,
        stored, reportCapped: maxRows > 0 && stored > maxRows, failedOrPending,
        groups: summaries, trends, examples,
        ...(id ? { episode: episode ?? null } : {}),
        limitations: ["Confidence cutoffs are provisional and need human calibration.", "Unseen artifacts and external correctness are not scored as verified.",
          "Sentiment is expressed reaction, not verified agent fault. Annoyance and frustration may overlap. Intensity is not confidence or failure severity.",
          "Sentiment rates are confident positive signals among sentiment-assessed exchanges (mixed includes dissatisfaction). Read unknown counts/rates alongside them; disabled or legacy-missing fields are not neutral. Emotion rates have their own assessed and uncertain counts.",
          "Observed success is acknowledgment among known outcomes, not all responses or verified task success. Unknowns are excluded; changes in coverage can change this rate. Reasons can overlap.",
          "Week buckets can be partial and repeated exchanges in a session are not independent. Intervals are descriptive, not calibrated uncertainty about the agent's overall performance.",
          "Score deltas require 20 confident samples per dimension in both periods and unchanged scored coverage. Rate deltas require 20 evaluated exchanges per period; acknowledgment, shortfall and unknown rates share that denominator and must be read together.",
          "Coverage flags and fixed rubric/report versions do not eliminate judge threshold variability or selection bias. Deltas are descriptive, not statistical change-point or causal evidence.",
          "No feedback is not success. Compare like task types and judge versions; score movement alone is not proof of improvement.",
          "Evidence references describe the assessed snapshot; transcript rewrites are reconciled on the next in-scope scan."] };
    } finally {
      if (inSnapshot) { try { this.#db.exec("ROLLBACK"); } catch {} }
    }
  }
  close() { if (this.#owned) this.#db.close(); }
}

type ReportGroup = ReturnType<typeof createReportGroup>;
type ReportSummary = ReturnType<typeof summarizeGroup>;

function createReportGroup(week: string, human: ResponseHuman | null, taskType: string, agentModel: string) {
  return {
    week, human, taskType, agentModel, evaluated: 0, assessable: 0, fitAssessable: 0,
    fulfillmentScored: 0, deliverableFitScored: 0,
    fulfillmentSum: 0, deliverableSum: 0, feedbackCertain: 0, accepted: 0, reworkCertain: 0, rework: 0, memoryGap: 0, dissatisfied: 0,
    sentimentAssessed: 0, sentimentCertain: 0, emotionAssessed: 0, annoyed: 0, frustrated: 0,
    annoyanceUncertain: 0, frustrationUncertain: 0, dissatisfactionIntensityScored: 0, intensitySum: 0,
    underdeliveryCertain: 0, underdelivery: 0, failureReasons: {} as Record<string, number>,
    feedbackTargets: {} as Record<string, number>, retrospectiveAssessed: 0, laterCorrections: 0, deliveryAdmissions: 0,
    outcomeKnown: 0, acknowledgedSuccess: 0, reportedShortfall: 0, outcomeReasons: {} as Record<string, number>,
  };
}

function recordEpisodeInGroup(g: ReportGroup, r: ResponseResult) {
  g.evaluated++;
  const underdelivery = r.quality.underdelivery.noul >= DEFAULTS.responseAudit.scoreHigh;
  if (r.quality.underdelivery.noul <= DEFAULTS.responseAudit.scoreLow || underdelivery) g.underdeliveryCertain++;
  if (underdelivery) {
    g.underdelivery++;
    const reason = r.quality.failureReason.confidence >= DEFAULTS.responseAudit.scoreHigh ? r.quality.failureReason.choice : "uncertain";
    g.failureReasons[reason] = (g.failureReasons[reason] ?? 0) + 1;
  }
  if (r.quality.assessability.choice === "assessable" && r.quality.assessability.confidence >= DEFAULTS.responseAudit.scoreHigh) {
    g.assessable++;
    if (r.quality.fulfillment.confidence >= DEFAULTS.responseAudit.scoreHigh) { g.fulfillmentScored++; g.fulfillmentSum += r.quality.fulfillment.score; }
  }
  if (r.quality.fitAssessability.choice === "assessable" && r.quality.fitAssessability.confidence >= DEFAULTS.responseAudit.scoreHigh) {
    g.fitAssessable++;
    if (r.quality.deliverableFit.confidence >= DEFAULTS.responseAudit.scoreHigh) { g.deliverableFitScored++; g.deliverableSum += r.quality.deliverableFit.score; }
  }
  const target = r.feedback.target.confidence >= DEFAULTS.responseAudit.scoreHigh ? r.feedback.target.choice : "uncertain";
  g.feedbackTargets[target] = (g.feedbackTargets[target] ?? 0) + 1;
  const laterCorrection = (r.retrospective.judgment?.correction.noul ?? 0) >= DEFAULTS.responseAudit.scoreHigh;
  const deliveryAdmission = (r.retrospective.judgment?.deliveryAdmission.noul ?? 0) >= DEFAULTS.responseAudit.scoreHigh;
  const outcome = responseOutcome(r);
  const reportedShortfall = outcome.status === "reported_shortfall";
  if (reportedShortfall || outcome.status === "acknowledged_success") {
    g.outcomeKnown++;
    if (reportedShortfall) {
      g.reportedShortfall++;
      for (const label of outcome.reasons.length ? outcome.reasons : ["uncertain"]) {
        g.outcomeReasons[label] = (g.outcomeReasons[label] ?? 0) + 1;
      }
    } else g.acknowledgedSuccess++;
  }
  if (r.retrospective.judgment) g.retrospectiveAssessed++;
  if (laterCorrection) g.laterCorrections++;
  if (deliveryAdmission) g.deliveryAdmissions++;
  if (r.feedback.feedbackType.confidence >= DEFAULTS.responseAudit.scoreHigh) { g.feedbackCertain++; if (r.feedback.feedbackType.choice === "acceptance") g.accepted++; }
  const burden = r.feedback.avoidableRework.noul;
  if (burden <= DEFAULTS.responseAudit.scoreLow || burden >= DEFAULTS.responseAudit.scoreHigh) { g.reworkCertain++; if (burden >= DEFAULTS.responseAudit.scoreHigh) g.rework++; }
  const memoryGap = r.feedback.memoryGap.noul >= DEFAULTS.responseAudit.scoreHigh;
  const sentiment = r.feedback.sentiment;
  const sentimentCertain = !!sentiment && sentiment.confidence >= DEFAULTS.responseAudit.scoreHigh && sentiment.choice !== "unclear";
  const dissatisfied = sentimentCertain && ["dissatisfied", "mixed"].includes(sentiment.choice);
  if (sentiment) g.sentimentAssessed++;
  if (sentimentCertain) g.sentimentCertain++;
  const { annoyance, frustration, dissatisfactionIntensity: intensity } = r.feedback;
  const annoyed = !!annoyance && annoyance.noul >= DEFAULTS.responseAudit.scoreHigh;
  const frustrated = !!frustration && frustration.noul >= DEFAULTS.responseAudit.scoreHigh;
  if (annoyance && frustration) {
    g.emotionAssessed++;
    if (annoyed) g.annoyed++;
    if (frustrated) g.frustrated++;
    if (annoyance.noul > DEFAULTS.responseAudit.scoreLow && annoyance.noul < DEFAULTS.responseAudit.scoreHigh) g.annoyanceUncertain++;
    if (frustration.noul > DEFAULTS.responseAudit.scoreLow && frustration.noul < DEFAULTS.responseAudit.scoreHigh) g.frustrationUncertain++;
  }
  if (intensity && intensity.confidence >= DEFAULTS.responseAudit.scoreHigh) { g.dissatisfactionIntensityScored++; g.intensitySum += intensity.score; }
  if (memoryGap) g.memoryGap++;
  if (dissatisfied) g.dissatisfied++;
  const signals = [underdelivery ? "clear_underdelivery" : "", burden >= DEFAULTS.responseAudit.scoreHigh ? "avoidable_rework" : "", memoryGap ? "reported_memory_gap" : "", dissatisfied ? `dissatisfied:${target}` : "",
    annoyed ? `annoyed:${target}` : "", frustrated ? `frustrated:${target}` : "",
    laterCorrection ? "later_correction" : "", deliveryAdmission ? "delivery_admission" : "", reportedShortfall ? "reported_shortfall" : ""].filter(Boolean);
  return { signals, outcome };
}

function summarizeGroup({ fulfillmentSum, deliverableSum, intensitySum, ...g }: ReportGroup) {
  return {
    ...g,
    periodStart: g.week,
    fulfillmentMean: g.fulfillmentScored ? fulfillmentSum / g.fulfillmentScored : null,
    deliverableFitMean: g.deliverableFitScored ? deliverableSum / g.deliverableFitScored : null,
    sentimentNotAssessed: g.evaluated - g.sentimentAssessed,
    sentimentUnknown: g.sentimentAssessed - g.sentimentCertain,
    sentimentCoverage: g.sentimentAssessed / g.evaluated,
    // Observed rates include uncertainty in their denominator, never silently label it neutral.
    dissatisfactionRate: g.sentimentAssessed ? g.dissatisfied / g.sentimentAssessed : null,
    sentimentUnknownRate: g.sentimentAssessed ? (g.sentimentAssessed - g.sentimentCertain) / g.sentimentAssessed : null,
    annoyanceRate: g.emotionAssessed ? g.annoyed / g.emotionAssessed : null,
    frustrationRate: g.emotionAssessed ? g.frustrated / g.emotionAssessed : null,
    dissatisfactionIntensityMean: g.dissatisfactionIntensityScored ? intensitySum / g.dissatisfactionIntensityScored : null,
    observedSuccessRate: g.outcomeKnown ? g.acknowledgedSuccess / g.outcomeKnown : null,
    observedSuccessRate95Interval: wilson(g.acknowledgedSuccess, g.outcomeKnown),
    outcomeUnknown: g.evaluated - g.outcomeKnown,
    outcomeCoverage: g.outcomeKnown / g.evaluated,
    acknowledgedRate: g.acknowledgedSuccess / g.evaluated,
    reportedShortfallRate: g.reportedShortfall / g.evaluated,
    unknownRate: (g.evaluated - g.outcomeKnown) / g.evaluated,
    underdeliveryRate: g.underdeliveryCertain ? g.underdelivery / g.underdeliveryCertain : null,
    underdeliveryRate95Interval: wilson(g.underdelivery, g.underdeliveryCertain),
    reworkRate: g.reworkCertain ? g.rework / g.reworkCertain : null,
    reworkRate95Interval: wilson(g.rework, g.reworkCertain),
    smallSample: g.evaluated < 20,
  };
}

type TrendDimensionSpec = {
  dimension:
    | "fulfillment" | "deliverableFit" | "acknowledgedRate" | "reportedShortfallRate" | "unknownRate"
    | "dissatisfactionRate" | "sentimentUnknownRate" | "annoyanceRate" | "frustrationRate" | "dissatisfactionIntensity";
  sampleKey: "fulfillmentScored" | "deliverableFitScored" | "evaluated" | "sentimentAssessed" | "emotionAssessed" | "dissatisfactionIntensityScored";
  valueKey:
    | "fulfillmentMean" | "deliverableFitMean" | "acknowledgedRate" | "reportedShortfallRate" | "unknownRate"
    | "dissatisfactionRate" | "sentimentUnknownRate" | "annoyanceRate" | "frustrationRate" | "dissatisfactionIntensityMean";
  assessedSubset: boolean;
  denominator:
    | "confident_assessable_exchanges" | "all_evaluated_exchanges" | "sentiment_assessed_exchanges"
    | "emotion_assessed_exchanges" | "confident_intensity_exchanges";
  scale: "0_to_3_visible_quality" | "0_to_1_observed_rate" | "0_to_3_expressed_dissatisfaction";
};

const TREND_DIMENSIONS: readonly TrendDimensionSpec[] = [
  { dimension: "fulfillment", sampleKey: "fulfillmentScored", valueKey: "fulfillmentMean", assessedSubset: true,
    denominator: "confident_assessable_exchanges", scale: "0_to_3_visible_quality" },
  { dimension: "deliverableFit", sampleKey: "deliverableFitScored", valueKey: "deliverableFitMean", assessedSubset: true,
    denominator: "confident_assessable_exchanges", scale: "0_to_3_visible_quality" },
  { dimension: "acknowledgedRate", sampleKey: "evaluated", valueKey: "acknowledgedRate", assessedSubset: false,
    denominator: "all_evaluated_exchanges", scale: "0_to_1_observed_rate" },
  { dimension: "reportedShortfallRate", sampleKey: "evaluated", valueKey: "reportedShortfallRate", assessedSubset: false,
    denominator: "all_evaluated_exchanges", scale: "0_to_1_observed_rate" },
  { dimension: "unknownRate", sampleKey: "evaluated", valueKey: "unknownRate", assessedSubset: false,
    denominator: "all_evaluated_exchanges", scale: "0_to_1_observed_rate" },
  { dimension: "dissatisfactionRate", sampleKey: "sentimentAssessed", valueKey: "dissatisfactionRate", assessedSubset: true,
    denominator: "sentiment_assessed_exchanges", scale: "0_to_1_observed_rate" },
  { dimension: "sentimentUnknownRate", sampleKey: "sentimentAssessed", valueKey: "sentimentUnknownRate", assessedSubset: true,
    denominator: "sentiment_assessed_exchanges", scale: "0_to_1_observed_rate" },
  { dimension: "annoyanceRate", sampleKey: "emotionAssessed", valueKey: "annoyanceRate", assessedSubset: true,
    denominator: "emotion_assessed_exchanges", scale: "0_to_1_observed_rate" },
  { dimension: "frustrationRate", sampleKey: "emotionAssessed", valueKey: "frustrationRate", assessedSubset: true,
    denominator: "emotion_assessed_exchanges", scale: "0_to_1_observed_rate" },
  { dimension: "dissatisfactionIntensity", sampleKey: "dissatisfactionIntensityScored", valueKey: "dissatisfactionIntensityMean", assessedSubset: true,
    denominator: "confident_intensity_exchanges", scale: "0_to_3_expressed_dissatisfaction" },
] as const;

function computeTrends(summaries: readonly ReportSummary[]) {
  const byStratum = new Map<string, ReportSummary[]>();
  for (const summary of summaries) {
    const stratumKey = JSON.stringify([summary.taskType, summary.agentModel, summary.human?.key ?? null]);
    const list = byStratum.get(stratumKey);
    if (list) list.push(summary);
    else byStratum.set(stratumKey, [summary]);
  }
  const previousBySummary = new Map<ReportSummary, ReportSummary>();
  for (const periods of byStratum.values()) {
    if (periods.length < 2) continue;
    periods.sort((a, b) => a.week.localeCompare(b.week));
    for (let i = 1; i < periods.length; i++) previousBySummary.set(periods[i]!, periods[i - 1]!);
  }
  return summaries.flatMap(current => {
    const previous = previousBySummary.get(current);
    if (!previous) return [];
    const unknownStratum = !current.human || !current.human.accountScope || current.taskType === "uncertain" || current.agentModel === "unknown";
    return TREND_DIMENSIONS.map(spec => {
      const beforeN = previous[spec.sampleKey];
      const afterN = current[spec.sampleKey];
      const before = previous[spec.valueKey];
      const after = current[spec.valueKey];
      const beforeCoverage = spec.assessedSubset ? beforeN / previous.evaluated : previous.outcomeCoverage;
      const afterCoverage = spec.assessedSubset ? afterN / current.evaluated : current.outcomeCoverage;
      const coverageChanged = beforeCoverage !== afterCoverage;
      const status = unknownStratum ? "unknown_stratum"
        : beforeN < 20 || afterN < 20 ? "insufficient_samples"
        : spec.assessedSubset && coverageChanged ? "coverage_changed"
        : "descriptive_comparison";
      return {
        fromWeek: previous.week, toWeek: current.week, taskType: current.taskType, agentModel: current.agentModel,
        fromPeriod: previous.week, toPeriod: current.week, human: current.human,
        dimension: spec.dimension, beforeN, afterN, status,
        before, after, beforeEvaluated: previous.evaluated, afterEvaluated: current.evaluated,
        beforeCoverage, afterCoverage, coverageChanged,
        denominator: spec.denominator, scale: spec.scale,
        delta: status === "descriptive_comparison" ? after! - before! : null,
      };
    });
  });
}

function wilson(successes: number, total: number) {
  if (!total) return null;
  const z = 1.96, p = successes / total, denominator = 1 + z * z / total;
  const center = (p + z * z / (2 * total)) / denominator;
  const half = z * Math.sqrt((p * (1 - p) + z * z / (4 * total)) / total) / denominator;
  return [Math.max(0, center - half), Math.min(1, center + half)];
}
