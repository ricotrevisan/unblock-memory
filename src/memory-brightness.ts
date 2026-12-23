import { memorySignals } from "./outcome-signals.js";
import { DatabaseSync } from "node:sqlite";
import { readPathSalience } from "./emotional-salience.js";
import { HOT_PATH_BUSY_TIMEOUT_MS, readTableColumns } from "./memory-database.js";
import { createWorkerTracker, openWorkerReader, resolveWorkerSpec, type WorkerTracker } from "./worker-threads.js";

export const BRIGHTNESS_RECIPES = ["off", "actr_v1", "outcome_v1", "emotion_v1"] as const;
export type BrightnessRecipe = typeof BRIGHTNESS_RECIPES[number];

export type BrightnessConfig = {
  recipe: BrightnessRecipe;
  weight: number;
  decayRate: number;
  lookbackDays: number;
  maxBoost: number;
  emotionDecayStretch?: number;
  emotionMaxBonus?: number;
};

export const DEFAULT_BRIGHTNESS_CONFIG: Required<BrightnessConfig> = {
  recipe: "off", weight: 0.08, decayRate: 0.5, lookbackDays: 90, maxBoost: 0.15,
  emotionDecayStretch: 3, emotionMaxBonus: 0.35,
};

export type BrightnessScore = {
  score: number;
  normalized: number;
  recipe: BrightnessRecipe;
  samples: number;
  emotionSalience?: number;
  /** Net additive contribution to the raw score, including stretched outcome decay. */
  emotionBonus?: number;
};

export function brightnessRecipeHash(recipe: BrightnessRecipe): string {
  return recipe === "off" ? "default" : `brightness:${recipe}`;
}

export function memorySubjectId(_corpus: string, path: string): string {
  // Recall records recall_hits.source_path verbatim; it does not add a corpus or locator prefix.
  return path;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const OUTCOME_DECAY_MS = 30 * DAY_MS;
// One bound batch parameter, without a SQLite variable-count limit on the number of subjects.
const SUBJECTS = "(SELECT value FROM json_each(:subjects))";

type EvidenceAccumulator = (subject: string, value: number) => void;
type HasColumns = (table: string, ...required: string[]) => boolean;
type QueryScope = { agent: string; subjects: string };
type QueryWindow = QueryScope & { since: number; now: number };
type EmotionContribution = { emotionSalience: number; emotionBonus: number };

function accumulateActrEvidence(
  db: DatabaseSync,
  hasColumns: HasColumns,
  window: QueryWindow,
  nowMs: number,
  decayRate: number,
  add: EvidenceAccumulator,
): boolean {
  const hasReads = hasColumns("recall_reads", "source_path", "read_at_ms", "agent_id", "status");
  const hasHits = hasColumns("recall_hits", "source_path", "hit_at_ms", "query_id", "disposition") &&
    hasColumns("recall_queries", "id", "agent_id");
  if (!hasReads && !hasHits) return false;
  const activation = (at: number) => Math.max(1, (nowMs - at) / HOUR_MS) ** -decayRate;
  if (hasReads) {
    for (const row of db.prepare(`SELECT source_path, read_at_ms FROM recall_reads
      WHERE agent_id=:agent AND status='ok' AND read_at_ms BETWEEN :since AND :now
        AND source_path IN ${SUBJECTS}`).iterate(window)) {
      add(String(row.source_path), 2 * activation(Number(row.read_at_ms)));
    }
  }
  if (hasHits) {
    for (const row of db.prepare(`SELECT h.source_path, h.hit_at_ms FROM recall_hits h JOIN recall_queries q ON q.id=h.query_id
      WHERE q.agent_id=:agent AND h.disposition IN ('emitted','returned')
        AND h.hit_at_ms BETWEEN :since AND :now AND h.source_path IN ${SUBJECTS}`).iterate(window)) {
      add(String(row.source_path), 0.5 * activation(Number(row.hit_at_ms)));
    }
  }
  return true;
}

function accumulateOutcomeAndEmotionEvidence(
  db: DatabaseSync,
  hasColumns: HasColumns,
  params: {
    agentId: string;
    recipe: Exclude<BrightnessRecipe, "off" | "actr_v1">;
    responseCohort?: string;
    keys: ReadonlySet<string>;
    scope: QueryScope;
    window: QueryWindow;
    nowMs: number;
    lookbackDays: number;
    baselineMinInteractions?: number;
    emotionDecayStretch: number;
    emotionMaxBonus: number;
  },
  add: EvidenceAccumulator,
  emotionContributions: Map<string, EmotionContribution>,
): boolean {
  const { agentId, recipe, keys, scope, window, nowMs, lookbackDays, baselineMinInteractions,
    emotionDecayStretch, emotionMaxBonus } = params;
  // The same evidence window as outcomes: a grade or log entry outside the lookback is no Flashbulb signal.
  const emotionalEvidence = new Map<string, { salience: number; decayDelta: number; hurt: boolean }>();
  if (recipe === "emotion_v1") {
    const paths = readPathSalience(db, agentId, [...keys], {
      nowMs, lookbackDays, ...(baselineMinInteractions !== undefined ? { baselineMinInteractions } : {}),
    });
    for (const [path, { salienceScore }] of paths) {
      if (salienceScore > 0) emotionalEvidence.set(path, { salience: salienceScore, decayDelta: 0, hurt: false });
    }
  }
  const outcomes = memorySignals(db, { agentId, cohort: params.responseCohort, sinceMs: window.since, nowMs }, scope.subjects);
  const hasCore = hasColumns("core_memories", "agent_id", "source_path");
  const hasExpectations = hasColumns("expectations", "evidence_json", "surprise_score", "agent_id", "status", "resolved_at_ms");
  if (!outcomes && !hasCore && !hasExpectations && !emotionalEvidence.size) return false;
  // Operator-tunable without a ceiling; only negative or non-finite values fall back to "no emotional effect".
  const stretch = Number.isFinite(emotionDecayStretch) ? Math.max(0, emotionDecayStretch) : 0;
  const maxBonus = Number.isFinite(emotionMaxBonus) ? Math.max(0, emotionMaxBonus) : 0;
  for (const { path, at, value } of outcomes ?? []) {
    if (!value) continue;
    const age = (nowMs - at) / OUTCOME_DECAY_MS;
    const baseline = value * Math.exp(-age);
    add(path, baseline);
    const emotion = emotionalEvidence.get(path);
    if (emotion) {
      emotion.decayDelta += value * Math.exp(-age / (1 + emotion.salience * stretch)) - baseline;
      emotion.hurt ||= value < 0;
    }
  }
  if (hasCore) {
    for (const row of db.prepare(`SELECT DISTINCT source_path FROM core_memories
      WHERE agent_id=:agent AND source_path IN ${SUBJECTS}`).iterate(scope)) {
      add(String(row.source_path), 0.35);
    }
  }
  if (hasExpectations) {
    // Only explicit source links contribute; session or text overlap does not establish a link.
    for (const row of db.prepare(`SELECT json_extract(evidence_json,'$.sourcePath') AS source_path, surprise_score
      FROM expectations WHERE agent_id=:agent AND status!='open' AND resolved_at_ms BETWEEN :since AND :now
        AND surprise_score>=0.5 AND json_extract(evidence_json,'$.sourcePath') IN ${SUBJECTS}`).iterate(window)) {
      add(String(row.source_path), 0.35 * Number(row.surprise_score));
    }
  }
  for (const [subject, { salience, decayDelta, hurt }] of emotionalEvidence) {
    // A confirmed hurt may persist longer, but emotion cannot improve that subject over outcome_v1.
    const adjustment = hurt ? Math.min(0, decayDelta) : decayDelta + maxBonus * salience;
    if (adjustment) {
      add(subject, adjustment);
      emotionContributions.set(subject, { emotionSalience: salience, emotionBonus: adjustment });
    }
  }
  return true;
}

/** Missing or unavailable evidence is neutral. Never initialize or migrate a ledger on the search path. */
export function computeBrightnessMap(dbOrPath: DatabaseSync | string, options: Pick<BrightnessConfig, "recipe"> &
  Partial<Pick<BrightnessConfig, "decayRate" | "lookbackDays" | "emotionDecayStretch" | "emotionMaxBonus">> & {
  agentId: string;
  responseCohort?: string;
  subjects: readonly string[];
  nowMs?: number;
  /** Prior intensity grades a person needs before relative intensity counts (`insideOut.baselineMinInteractions`). */
  baselineMinInteractions?: number;
  /** Lock wait when opening by path (hot path: fail fast to neutral). */
  busyTimeoutMs?: number;
}): Map<string, BrightnessScore> {
  const { agentId, recipe, subjects, nowMs = Date.now(), decayRate = DEFAULT_BRIGHTNESS_CONFIG.decayRate,
    lookbackDays = DEFAULT_BRIGHTNESS_CONFIG.lookbackDays, emotionDecayStretch = DEFAULT_BRIGHTNESS_CONFIG.emotionDecayStretch,
    emotionMaxBonus = DEFAULT_BRIGHTNESS_CONFIG.emotionMaxBonus } = options;
  const result = new Map<string, BrightnessScore>();
  if (recipe === "off" || !subjects.length) return result;

  const evidence = new Map<string, { total: number; samples: number }>();
  const emotionContributions = new Map<string, EmotionContribution>();
  const add: EvidenceAccumulator = (subject, value) => {
    const entry = evidence.get(subject);
    if (entry) {
      entry.total += value;
      entry.samples++;
    } else evidence.set(subject, { total: value, samples: 1 });
  };
  const keys = new Set(subjects);
  const scope: QueryScope = { agent: agentId, subjects: JSON.stringify([...keys]) };
  const window: QueryWindow = { ...scope, since: lookbackDays === 0 ? -Infinity : nowMs - lookbackDays * DAY_MS, now: nowMs };

  try {
    const db = typeof dbOrPath === "string" ? new DatabaseSync(dbOrPath, { readOnly: true }) : dbOrPath;
    try {
      if (typeof dbOrPath === "string") {
        db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(options.busyTimeoutMs ?? HOT_PATH_BUSY_TIMEOUT_MS))}`);
      }
      const hasColumns: HasColumns = (table, ...required) => {
        const columns = readTableColumns(db, table);
        return required.every(column => columns.has(column));
      };
      const hasSource = recipe === "actr_v1"
        ? accumulateActrEvidence(db, hasColumns, window, nowMs, decayRate, add)
        : accumulateOutcomeAndEmotionEvidence(db, hasColumns, {
          agentId, recipe, keys, scope, window, nowMs, lookbackDays,
          responseCohort: options.responseCohort, baselineMinInteractions: options.baselineMinInteractions, emotionDecayStretch, emotionMaxBonus,
        }, add, emotionContributions);
      if (!hasSource) return result;
    } finally {
      if (typeof dbOrPath === "string") db.close();
    }
  } catch {
    // Missing file, incompatible schema or a busy ledger must not break recall.
    return result;
  }

  for (const subject of keys) {
    const entry = evidence.get(subject);
    const score = !entry ? 0 : recipe === "actr_v1" ? Math.log1p(entry.total) : entry.total;
    result.set(subject, { score, normalized: Math.tanh(score / 3), recipe, samples: entry?.samples ?? 0,
      ...emotionContributions.get(subject) });
  }
  return result;
}

export type BrightnessOptions = Parameters<typeof computeBrightnessMap>[1];
export type BrightnessRequest = { dbPath: string; options: BrightnessOptions };
type Scores = Map<string, BrightnessScore>;
type Reader = ReturnType<typeof openWorkerReader<BrightnessRequest, Scores>>;

/** One lazy, serial worker per ledger. Only the thread stays warm; each lookup opens and closes its own read-only DB. */
export function createBrightnessWorkerPool(tracker?: WorkerTracker) {
  const readers = new Map<string, Reader>();
  const tails = new Map<string, Promise<void>>();
  let closed = false;

  function readerFor(dbPath: string): Reader {
    tracker?.admit();
    const warm = readers.get(dbPath);
    if (warm) return warm;

    // Observe actual exit (including an idle crash) without draining the caller's other workers.
    const lifetime = createWorkerTracker();
    const reader = openWorkerReader<BrightnessRequest, Scores>(
      resolveWorkerSpec(new URL("./memory-brightness-worker.ts", import.meta.url)), { tracker: lifetime, unrefWhenIdle: true });
    const exited = lifetime.drain();
    tracker?.track(exited, reason => { void reader.close(reason); });
    void exited.then(() => { readers.delete(dbPath); });
    const tracked = {
      request: reader.request,
      close() { void reader.close(); return exited; },
    };
    readers.set(dbPath, tracked);
    return tracked;
  }

  function lookup(dbPath: string, options: BrightnessOptions, signal?: AbortSignal): Promise<Scores> {
    if (closed || signal?.aborted || options.recipe === "off" || !options.subjects.length || dbPath === ":memory:") {
      return Promise.resolve(new Map());
    }
    return new Promise(resolve => {
      let active: Reader | undefined;
      const abort = () => {
        // A queued cancellation must not terminate another turn's query.
        if (active) void active.close();
        resolve(new Map());
      };
      signal?.addEventListener("abort", abort, { once: true });
      const run = async () => {
        try {
          if (closed || signal?.aborted) { resolve(new Map()); return; }
          active = readerFor(dbPath);
          resolve(await active.request({ dbPath, options }));
        } catch {
          if (active) await active.close();
          resolve(new Map());
        } finally {
          signal?.removeEventListener("abort", abort);
        }
      };
      const previous = tails.get(dbPath);
      const tail = previous ? previous.then(run) : run();
      tails.set(dbPath, tail);
      void tail.then(() => { if (tails.get(dbPath) === tail) tails.delete(dbPath); });
    });
  }

  return {
    lookup,
    start(): void {
      closed = false;
    },
    async close(): Promise<void> {
      closed = true;
      await Promise.all([...Array.from(readers.values(), reader => reader.close()), ...tails.values()]);
    },
  };
}

/** Standalone callers own one lookup. The reply path should keep a pool instead. */
export async function computeBrightnessMapAsync(dbPath: string, options: BrightnessOptions,
  runtime?: { signal?: AbortSignal; tracker?: WorkerTracker }): Promise<Scores> {
  const pool = createBrightnessWorkerPool(runtime?.tracker);
  try { return await pool.lookup(dbPath, options, runtime?.signal); }
  finally { await pool.close(); }
}
