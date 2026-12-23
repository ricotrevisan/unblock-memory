import { createHash } from "node:crypto";
import { basename } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { openMemoryDatabase, immediateTransaction, tableExists } from "./memory-database.js";
import type { ReviewAssertion, ReviewManifest } from "./people-learning-inventory.js";
import { jsonHash } from "./json-hash.js";
import { reviewWindow, shiftDate } from "./people-learning-time.js";

type RunToken = ReturnType<ReturnType<DatabaseSync["prepare"]>["get"]>;

// Deleted people remain as roster tombstones; identity removals, dossier edits and verification also change the source.
export function peopleSourceRevision(db: DatabaseSync) {
  const snapshot = !db.isTransaction;
  if (snapshot) db.exec("BEGIN");
  try {
    const digest = createHash("sha256");
    for (const table of ["people", "person_identities", "person_dossiers", "person_dossier_changes", "person_dossier_verification"]) {
      digest.update(`\n${table}:`);
      if (!tableExists(db, table)) continue;
      // person_dossier_changes is append-only, so its row count, highest rowid and rowid sum identify every committed
      // change without rehashing the full before/after dossier JSON of the entire history on each check (the sum still
      // moves if a delete + insert ever reused rowids under the same count and maximum).
      const rows = table === "person_dossier_changes"
        ? [db.prepare("SELECT COUNT(*) AS count, COALESCE(MAX(rowid), 0) AS max_rowid, COALESCE(SUM(rowid), 0) AS sum_rowid "
          + "FROM person_dossier_changes").get()]
        : db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).iterate();
      for (const row of rows) digest.update(JSON.stringify(row) + "\n");
    }
    return digest.digest("hex");
  } finally { if (snapshot) db.exec("ROLLBACK"); }
}

export class PeopleSourceConflict extends Error {}

export function retryPeopleSource<T>(attempt: () => T): T {
  for (let tries = 1; ; tries++) {
    try { return attempt(); }
    catch (error) { if (!(error instanceof PeopleSourceConflict) || tries >= 3) throw error; }
  }
}

const text = Type.String({ pattern: "\\S" });
const verification = { reason: text, sourceRefs: Type.Array(text), reviewedAt: text };
export const LEARNING_RECEIPT_SCHEMA = Type.Object({
  manifestRevision: Type.Optional(text),
  peopleReviews: Type.Array(Type.Object({ personId: text, status: Type.Enum(["reviewed", "no_interactions", "unresolved"]),
    sessionIds: Type.Array(text), ...verification }, { additionalProperties: false })),
  assertionReviews: Type.Array(Type.Object({ assertionId: text,
    disposition: Type.Enum(["revalidated", "corrected", "retired", "unresolved"]),
    correctionsCheckedAt: Type.Optional(text), ...verification }, { additionalProperties: false })),
  sourceGapReviews: Type.Array(Type.Object({ sourceGapId: text, status: Type.Enum(["resolved", "unresolved"]),
    ...verification }, { additionalProperties: false })),
  analysis: Type.Object({ status: Type.Enum(["complete", "not_approved", "unresolved"]), reason: text }, { additionalProperties: false }),
  changes: Type.Array(Type.Object({ personId: text, changeId: text }, { additionalProperties: false })),
  executionFollowups: Type.Array(text),
}, { additionalProperties: false });
export type LearningReceipt = Static<typeof LEARNING_RECEIPT_SCHEMA>;

export type RecordAnalysisOptions = {
  expectedManifestRevision?: string;
  startedAt?: number;
  recordedAt?: number;
  generation?: number;
  sequence?: number;
  instanceId?: string;
};

type CoverageResult = ReturnType<typeof verifyLearningCoverage>;
type StagedCheckpoint = { manifest: string; receipt: string; coverage: string };
type CheckpointResult = { receiptId: string; manifestRevision: string; backlog: ReturnType<PeopleLearningStore["backlog"]> } & CoverageResult;
/** Transaction 1 of a checkpoint: `finished` is final; `staged` still awaits dossier verification (transaction 2). */
type CheckpointOutcome =
  | { kind: "finished"; result: CheckpointResult }
  | { kind: "staged"; result: CheckpointResult; pending: StagedCheckpoint; manifest: ReviewManifest; sourceStillCurrent: () => boolean };
type StoredRunRow = {
  manifest: ReviewManifest;
  manifestRevision: string;
  receipt: LearningReceipt | undefined;
  status: string;
  coverage: unknown;
  reopenedRevision: string | null;
};

type IncomingAnalysis = {
  status: "complete" | "unresolved";
  basis: string;
  manifestRevision: string;
  startedAt: number;
  generation?: number;
  sequence?: number;
  instanceId?: string;
};

/**
 * Whether a stored analysis row outranks `incoming` for the same run. Precedence: a different manifest revision never
 * supersedes; then same-instance generation, then start time, then same-instance sequence, then a complete result
 * for the same basis over an incomplete one.
 */
function isSupersededAnalysis(existing: Record<string, unknown>, incoming: IncomingAnalysis): boolean {
  const existingManifestRevision = typeof existing.manifestRevision === "string" ? existing.manifestRevision : undefined;
  if (existingManifestRevision !== undefined && existingManifestRevision !== incoming.manifestRevision) return false;
  const sameInstance = typeof incoming.instanceId === "string" && incoming.instanceId === existing.instanceId;
  const existingGen = typeof existing.generation === "number" ? existing.generation : undefined;
  if (sameInstance && incoming.generation !== undefined && existingGen !== undefined && incoming.generation !== existingGen) {
    return incoming.generation < existingGen;
  }
  const existingStartedAt = typeof existing.startedAt === "number"
    ? existing.startedAt
    : Date.parse(String(existing.checked_at));
  if (Number.isFinite(existingStartedAt) && incoming.startedAt !== existingStartedAt) return incoming.startedAt < existingStartedAt;
  const existingSeq = typeof existing.sequence === "number" ? existing.sequence : undefined;
  if (sameInstance && incoming.sequence !== undefined && existingSeq !== undefined && incoming.sequence < existingSeq) return true;
  return existing.basis === incoming.basis && existing.status === "complete" && incoming.status !== "complete";
}

// A review timestamp can change without changing the assertion ID. Keep the first snapshot for each ID.
function appendNewAssertions(existing: readonly ReviewAssertion[], incoming: readonly ReviewAssertion[]): ReviewAssertion[] {
  const seen = new Set(existing.map(a => a.id));
  const merged = [...existing];
  for (const assertion of incoming) {
    if (seen.has(assertion.id)) continue;
    seen.add(assertion.id);
    merged.push(assertion);
  }
  return merged;
}

/**
 * Re-inventory of a stored run: union of sessions, roster session ids and assertions, keeping the original
 * `createdAt`; sessions no longer readable become source gaps. Drops `refreshedAt` (stamped only on change).
 */
function mergeManifests(prior: ReviewManifest, manifest: ReviewManifest): Omit<ReviewManifest, "refreshedAt"> {
  if (prior.kind !== manifest.kind || JSON.stringify(prior.window) !== JSON.stringify(manifest.window)) throw new Error("Review window changed");
  const incomingSessionIds = new Set(manifest.sessions.map(s => s.sessionId));
  const missingSessions = prior.sessions.filter(s => !incomingSessionIds.has(s.sessionId));
  const sessions = [...manifest.sessions, ...missingSessions];
  const sourceGaps = [...manifest.sourceGaps, ...missingSessions.map(s => ({
    id: jsonHash(["missing-session", s.sessionId]), sessionId: s.sessionId,
    reason: "Previously inventoried session is no longer readable; preserve original export and verify source",
  }))];
  const priorRosterById = new Map(prior.roster.map(p => [p.personId, p]));
  const roster = [...new Map([...prior.roster, ...manifest.roster].map(person => {
    const old = priorRosterById.get(person.personId);
    return [person.personId, { ...person, sessionIds: [...new Set([...(old?.sessionIds ?? []), ...person.sessionIds])] }];
  })).values()];
  const assertions = appendNewAssertions(prior.assertions, manifest.assertions);
  const { refreshedAt: _incomingRefresh, ...incoming } = manifest;
  return {
    ...incoming,
    createdAt: prior.createdAt,
    fullValidation: prior.fullValidation || manifest.fullValidation,
    roster,
    sessions,
    sourceGaps,
    assertions,
  };
}

/** The prior receipt carried onto a refreshed manifest: kept when only assertions changed, reset when sources did. */
function receiptForRefresh(
  receipt: LearningReceipt | undefined,
  sourcesChanged: boolean,
  nextRevision: string,
  sourceGaps: ReviewManifest["sourceGaps"],
) {
  if (!receipt) return undefined;
  const gapIds = new Set(sourceGaps.map(g => g.id));
  return {
    ...receipt,
    manifestRevision: sourcesChanged
      ? undefined
      : receipt.manifestRevision !== undefined ? nextRevision : undefined,
    peopleReviews: sourcesChanged ? [] : receipt.peopleReviews,
    assertionReviews: sourcesChanged ? [] : receipt.assertionReviews,
    sourceGapReviews: sourcesChanged ? [] : receipt.sourceGapReviews.filter(r => gapIds.has(r.sourceGapId)),
    analysis: sourcesChanged ? { status: "unresolved" as const, reason: "Source inventory changed; recheck analysis" } : receipt.analysis,
  };
}

export function manifestRevision(manifest: ReviewManifest): string {
  return jsonHash(manifest);
}

export function verifyLearningCoverage(manifest: ReviewManifest, receipt: LearningReceipt, now = Date.now()) {
  const missing: string[] = [], errors: string[] = [], unresolved: string[] = [];
  const manifestCreatedAt = Date.parse(manifest.createdAt);
  const currentRevision = manifestRevision(manifest);
  if (receipt.manifestRevision !== undefined && receipt.manifestRevision !== currentRevision) {
    errors.push(`Stale manifest revision: expected ${currentRevision}, got ${receipt.manifestRevision}`);
  }
  if (manifest.inventoryPending) missing.push("inventory");
  const indexBy = <T>(items: T[], key: (item: T) => string, known: Set<string>) => {
    const result = new Map<string, T>();
    for (const item of items) {
      const id = key(item);
      if (result.has(id)) errors.push(`Duplicate disposition: ${id}`);
      if (!known.has(id)) errors.push(`Unknown disposition: ${id}`);
      result.set(id, item);
    }
    return result;
  };
  const verified = (value: { reason: string; sourceRefs: string[]; reviewedAt: string }, id: string) => {
    const date = Date.parse(value.reviewedAt);
    if (!value.reason.trim() || !value.sourceRefs.length || value.sourceRefs.some(s => !s.trim()) ||
        !Number.isFinite(date) || date < manifestCreatedAt || date > now) {
      errors.push(`Missing actual source verification: ${id}`);
    }
  };
  const gaps = indexBy(receipt.sourceGapReviews, r => r.sourceGapId, new Set(manifest.sourceGaps.map(g => g.id)));
  let hasUnresolvedGaps = false;
  for (const gap of manifest.sourceGaps) {
    const review = gaps.get(gap.id);
    if (review?.status === "resolved") verified(review, gap.id);
    else {
      hasUnresolvedGaps = true;
      unresolved.push(`source:${gap.id}`);
    }
  }
  const people = indexBy(receipt.peopleReviews, r => r.personId, new Set(manifest.roster.map(p => p.personId)));
  if (manifest.kind === "nightly") for (const person of manifest.roster) {
    const review = people.get(person.personId);
    if (!review) { missing.push(`person:${person.personId}`); continue; }
    if (review.status === "unresolved") { unresolved.push(`person:${person.personId}`); continue; }
    if (review.status === "no_interactions") {
      if (person.sessionIds.length) errors.push(`Skipped interactions: ${person.personId}`);
      if (hasUnresolvedGaps) unresolved.push(`activity-unknown:${person.personId}`);
    } else {
      verified(review, person.personId);
      const reviewedSessions = new Set(review.sessionIds);
      const expectedSessions = new Set(person.sessionIds);
      for (const id of person.sessionIds) if (!reviewedSessions.has(id)) missing.push(`session:${person.personId}:${id}`);
      if (review.sessionIds.some(id => !expectedSessions.has(id))) errors.push(`Wrong session attribution: ${person.personId}`);
    }
  }
  const assertions = indexBy(receipt.assertionReviews, r => r.assertionId, new Set(manifest.assertions.map(a => a.id)));
  for (const assertion of manifest.assertions) {
    const review = assertions.get(assertion.id);
    if (!review) { missing.push(`assertion:${assertion.id}`); continue; }
    if (review.disposition === "unresolved") { unresolved.push(`assertion:${assertion.id}`); continue; }
    verified(review, assertion.id);
    const corrected = Date.parse(review.correctionsCheckedAt ?? "");
    if (!Number.isFinite(corrected) || corrected < manifestCreatedAt || corrected > now) {
      errors.push(`Missing newer-correction research: ${assertion.id}`);
    }
  }
  if (receipt.analysis.status === "unresolved") unresolved.push("analysis");
  return {
    status: errors.length ? "invalid" as const : missing.length || unresolved.length ? "partial" as const : "complete" as const,
    expectedPeople: manifest.kind === "nightly" ? manifest.roster.length : 0,
    expectedSessions: manifest.sessions.length,
    expectedAssertions: manifest.assertions.length,
    missing,
    errors,
    unresolved,
  };
}

export class PeopleLearningStore {
  readonly #db;
  constructor(path: string, readonly agentId: string) {
    this.#db = openMemoryDatabase(path);
    try {
      this.#db.exec(`CREATE TABLE IF NOT EXISTS people_learning_owner (
          singleton INTEGER PRIMARY KEY CHECK(singleton=1), agent_id TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS people_learning_runs (
          id TEXT PRIMARY KEY, manifest TEXT NOT NULL, receipt TEXT, status TEXT NOT NULL, coverage TEXT NOT NULL,
          reopened_revision TEXT
        ) STRICT;
        CREATE TABLE IF NOT EXISTS people_learning_receipts (
          id TEXT PRIMARY KEY, run_id TEXT NOT NULL, receipt TEXT NOT NULL, coverage TEXT NOT NULL, created_at TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS people_learning_inventories (
          id TEXT PRIMARY KEY, run_id TEXT NOT NULL, manifest TEXT NOT NULL, captured_at TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS people_learning_analysis (
          run_id TEXT PRIMARY KEY, status TEXT NOT NULL, result TEXT NOT NULL, checked_at TEXT NOT NULL
        ) STRICT;`);
      const hasReopened = () => this.#db.prepare("PRAGMA table_info(people_learning_runs)").all()
        .some(col => col.name === "reopened_revision");
      if (!hasReopened()) {
        immediateTransaction(this.#db, () => {
          if (!hasReopened()) this.#db.exec("ALTER TABLE people_learning_runs ADD COLUMN reopened_revision TEXT");
        });
      }
      this.#db.prepare("INSERT OR IGNORE INTO people_learning_owner VALUES (1,?)").run(agentId);
      const owner = this.#db.prepare("SELECT agent_id FROM people_learning_owner").get();
      if (owner && owner.agent_id !== agentId) throw new Error("People learning state belongs to another agent");
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }
  close() { this.#db.close(); }
  sourceRevision() { return peopleSourceRevision(this.#db); }
  hasInventory(revision: string) {
    return this.#db.prepare("SELECT 1 FROM people_learning_inventories WHERE id=?").get(revision) !== undefined;
  }
  artifactIsReferenced(path: string): boolean {
    const file = basename(path);
    if (file.endsWith(".legacy.json")) {
      return Boolean(this.#runToken(`legacy:${file.slice(0, -".legacy.json".length)}`));
    }
    if (file.endsWith(".manifest.json")) {
      const revision = file.slice(0, -".manifest.json".length);
      return this.hasInventory(revision) || this.#db.prepare("SELECT manifest FROM people_learning_runs").all()
        .some(row => manifestRevision(JSON.parse(String(row.manifest)) as ReviewManifest) === revision);
    }
    // An already committed inventory may have just had its missing export restored by this attempt.
    return Boolean(this.#db.prepare(`SELECT 1 FROM (
      SELECT manifest FROM people_learning_inventories UNION ALL SELECT manifest FROM people_learning_runs
    ) i, json_each(i.manifest,'$.sessions') s
      WHERE json_extract(s.value,'$.file')=? OR json_extract(s.value,'$.revision')=? LIMIT 1`)
      .get(path, file.slice(0, -".json".length)));
  }

  recordAnalysis(
    id: string,
    status: "complete" | "unresolved",
    result: unknown,
    basis: string,
    options: RecordAnalysisOptions = {},
  ): { recorded: boolean; reason?: "manifest_changed" | "superseded" } {
    return immediateTransaction(this.#db, () => {
      const run = this.#getRunRow(id);
      if (!run) throw new Error("Unknown review run");
      if (options.expectedManifestRevision !== undefined && run.manifestRevision !== options.expectedManifestRevision) {
        return { recorded: false, reason: "manifest_changed" };
      }
      const recordedAt = options.recordedAt ?? Date.now();
      const startedAt = options.startedAt ?? recordedAt;
      const existing = this.#db.prepare(`SELECT status, checked_at,
        json_extract(result,'$.basis') basis,
        json_extract(result,'$.manifestRevision') manifestRevision,
        json_extract(result,'$.startedAt') startedAt,
        json_extract(result,'$.generation') generation,
        json_extract(result,'$.sequence') sequence,
        json_extract(result,'$.instanceId') instanceId
        FROM people_learning_analysis WHERE run_id=?`).get(id);
      if (existing && isSupersededAnalysis(existing, { status, basis, manifestRevision: run.manifestRevision, startedAt,
        generation: options.generation, sequence: options.sequence, instanceId: options.instanceId })) {
        return { recorded: false, reason: "superseded" };
      }
      this.#db.prepare(`INSERT INTO people_learning_analysis VALUES (?,?,?,?) ON CONFLICT(run_id) DO UPDATE SET
        status=excluded.status,result=excluded.result,checked_at=excluded.checked_at`)
        .run(
          id,
          status,
          JSON.stringify({
            basis,
            manifestRevision: run.manifestRevision,
            startedAt,
            ...(options.generation !== undefined ? { generation: options.generation } : {}),
            ...(options.sequence !== undefined ? { sequence: options.sequence } : {}),
            ...(options.instanceId !== undefined ? { instanceId: options.instanceId } : {}),
            result,
          }),
          new Date(recordedAt).toISOString(),
        );
      return { recorded: true };
    });
  }

  analysis(id: string) {
    return this.#db.prepare("SELECT status,checked_at,json_extract(result,'$.basis') basis FROM people_learning_analysis WHERE run_id=?").get(id);
  }

  #inventoryWrite(snapshot: ReviewManifest) {
    const revision = manifestRevision(snapshot), json = JSON.stringify(snapshot);
    return () => this.#db.prepare("INSERT OR IGNORE INTO people_learning_inventories VALUES (?,?,?,?)")
      .run(revision, snapshot.id, json, snapshot.refreshedAt ?? snapshot.createdAt);
  }

  #runToken(id: string) {
    return this.#db.prepare("SELECT manifest,receipt,status,coverage,reopened_revision FROM people_learning_runs WHERE id=?").get(id);
  }

  #checkRunToken(id: string, expected: RunToken) {
    const unchanged = expected ? this.#db.prepare(`SELECT 1 FROM people_learning_runs WHERE id=?
      AND manifest IS ? AND receipt IS ? AND status IS ? AND coverage IS ? AND reopened_revision IS ?`)
      .get(id, expected.manifest, expected.receipt, expected.status, expected.coverage, expected.reopened_revision)
      : !this.#db.prepare("SELECT 1 FROM people_learning_runs WHERE id=?").get(id);
    if (!unchanged) {
      throw new PeopleSourceConflict("Review manifest or receipt changed; retry against the current inventory");
    }
  }

  begin(manifest: ReviewManifest, beforeCommit?: (manifest: ReviewManifest) => void, validateSource?: () => void, onCommit?: () => void) {
    if (manifest.agentId !== this.agentId) throw new Error("Cross-agent review manifest");
    const token = this.#runToken(manifest.id);
    const previous = this.#decodeRun(token);
    let write: () => void;
    if (previous && !manifest.inventoryPending) {
      const prior = previous.manifest;
      const next = mergeManifests(prior, manifest);
      const { sessions, sourceGaps, roster } = next;
      const { refreshedAt: _oldRefresh, ...oldComparable } = prior;
      if (jsonHash(next) === jsonHash(oldComparable)) {
        beforeCommit?.(previous.manifest);
        write = this.#inventoryWrite(previous.manifest);
      } else {
        const sourcesChanged = jsonHash([prior.sessions, prior.sourceGaps, prior.roster]) !== jsonHash([sessions, sourceGaps, roster]);
        const nextManifest: ReviewManifest = { ...next, refreshedAt: new Date(Date.now()).toISOString() };
        const nextRevision = manifestRevision(nextManifest);
        const receipt = receiptForRefresh(previous.receipt, sourcesChanged, nextRevision, sourceGaps);
        const reopen = this.#prepareReopen(nextManifest.id, previous.manifest, nextManifest, nextRevision, receipt);
        beforeCommit?.(nextManifest);
        write = () => {
          if (sourcesChanged) this.#db.prepare("DELETE FROM people_learning_analysis WHERE run_id=?").run(nextManifest.id);
          reopen();
        };
      }
    } else if (!previous) {
      // Publish the manifest artifact BEFORE committing the ledger/run row pointing to it.
      beforeCommit?.(manifest);
      const json = JSON.stringify(manifest);
      const coverage = JSON.stringify({ missing: ["receipt"], unresolved: manifest.sourceGaps.map(g => g.id) });
      const inventory = this.#inventoryWrite(manifest);
      write = () => {
        this.#db.prepare("INSERT INTO people_learning_runs (id,manifest,receipt,status,coverage,reopened_revision) VALUES (?,?,NULL,'partial',?,NULL)")
          .run(manifest.id, json, coverage);
        inventory();
      };
    } else {
      const prior = this.#inventoryWrite(previous.manifest), incoming = this.#inventoryWrite(manifest);
      write = () => { prior(); incoming(); };
    }
    const committed = immediateTransaction(this.#db, () => {
      validateSource?.();
      this.#checkRunToken(manifest.id, token);
      write();
      return this.#runToken(manifest.id);
    });
    onCommit?.();
    return this.#toPublicRun(this.#decodeRun(committed)!);
  }

  /**
   * Persist a refreshed manifest for run `id`: publish its artifact BEFORE committing the run row pointing to it, keep
   * both inventories, and reopen the run. reopened_revision is recorded whenever a manifest refreshes (even before any
   * receipt was saved) so an unversioned receipt for an earlier export can never mark the refreshed manifest complete.
   */
  #prepareReopen(
    id: string,
    prior: ReviewManifest,
    next: ReviewManifest,
    nextRevision: string,
    receipt: LearningReceipt | undefined,
    now?: number,
  ) {
    const priorInventory = this.#inventoryWrite(prior), nextInventory = this.#inventoryWrite(next);
    const manifest = JSON.stringify(next), receiptJson = receipt ? JSON.stringify(receipt) : null;
    const coverage = JSON.stringify(receipt ? verifyLearningCoverage(next, receipt, now) : { missing: ["receipt"] });
    return () => {
      priorInventory();
      this.#db.prepare("UPDATE people_learning_runs SET manifest=?,receipt=?,status='partial',coverage=?,reopened_revision=? WHERE id=?")
        .run(manifest, receiptJson, coverage, nextRevision, id);
      nextInventory();
    };
  }

  planMissedWindows(manifest: ReviewManifest, checkAbort?: () => void) {
    const latest = this.#db.prepare("SELECT id FROM people_learning_runs WHERE id LIKE ? ORDER BY id DESC LIMIT 1");
    const prefix = `${manifest.kind}:%`;
    let last = latest.get(prefix)?.id;
    if (typeof last !== "string") return;
    const step = manifest.kind === "nightly" ? 1 : 7;
    const createdAt = Date.parse(manifest.createdAt);
    let day = shiftDate(last.slice(manifest.kind.length + 1), step);
    while (day < manifest.window.localDay) {
      checkAbort?.();
      const id = `${manifest.kind}:${day}`;
      this.begin({
        ...manifest, id, inventoryPending: true,
        window: reviewWindow(createdAt, manifest.window.timezone, manifest.kind, day),
        roster: [], assertions: [], sessions: [],
        sourceGaps: [{ id: `inventory:${day}`, reason: "Missed scheduled window; inventory and review still required" }],
      }, undefined, () => {
        checkAbort?.();
        if (latest.get(prefix)?.id !== last) throw new PeopleSourceConflict("People review windows changed; retry");
      });
      last = id;
      day = shiftDate(day, step);
    }
  }

  #getRunRow(id: string): StoredRunRow | undefined {
    return this.#decodeRun(this.#runToken(id));
  }

  #decodeRun(row: RunToken): StoredRunRow | undefined {
    if (!row) return undefined;
    const manifest = JSON.parse(String(row.manifest)) as ReviewManifest;
    return {
      manifest,
      manifestRevision: manifestRevision(manifest),
      receipt: row.receipt ? Value.Parse(LEARNING_RECEIPT_SCHEMA, JSON.parse(String(row.receipt))) : undefined,
      status: String(row.status),
      coverage: JSON.parse(String(row.coverage)) as unknown,
      reopenedRevision: typeof row.reopened_revision === "string" ? row.reopened_revision : null,
    };
  }

  #toPublicRun(row: StoredRunRow) {
    return {
      manifest: row.manifest,
      manifestRevision: row.manifestRevision,
      receipt: row.receipt,
      status: row.status,
      coverage: row.coverage,
    };
  }

  get(id: string) {
    const row = this.#getRunRow(id);
    return row ? this.#toPublicRun(row) : undefined;
  }

  backlog() {
    return this.#db.prepare("SELECT id,status,coverage FROM people_learning_runs WHERE status!='complete' ORDER BY id").all()
      .map(row => ({ id: String(row.id), status: String(row.status), coverage: JSON.parse(String(row.coverage)) as unknown }));
  }

  #mergeReceipt(prior: LearningReceipt | undefined, patch: LearningReceipt, expectedManifestRevision?: string): LearningReceipt {
    const merge = <T>(previous: T[], next: T[], key: (row: T) => string) => {
      if (new Set(next.map(key)).size !== next.length) throw new Error("Duplicate review disposition");
      return [...new Map([...previous, ...next].map(row => [key(row), row])).values()];
    };
    const mergedRevision = patch.manifestRevision ?? expectedManifestRevision ?? prior?.manifestRevision;
    return {
      ...patch,
      ...(mergedRevision !== undefined ? { manifestRevision: mergedRevision } : {}),
      peopleReviews: merge(prior?.peopleReviews ?? [], patch.peopleReviews, r => r.personId),
      assertionReviews: merge(prior?.assertionReviews ?? [], patch.assertionReviews, r => r.assertionId),
      sourceGapReviews: merge(prior?.sourceGapReviews ?? [], patch.sourceGapReviews, r => r.sourceGapId),
      changes: merge(prior?.changes ?? [], patch.changes, r => r.changeId),
      executionFollowups: [...new Set([...(prior?.executionFollowups ?? []), ...patch.executionFollowups])],
    };
  }

  #publishFinalized(
    id: string,
    pending: StagedCheckpoint,
    manifest: ReviewManifest,
    result: CheckpointResult,
    finalize: (receiptId: string, db: DatabaseSync, manifest: ReviewManifest) => void,
    sourceStillCurrent: () => boolean,
  ) {
    // Run staged-revision freshness check, ALL dossier verification writes (on this.#db),
    // and final completion UPDATE inside ONE atomic SQLite transaction. If the staged
    // revision changed or any person's verification fails, the entire transaction rolls
    // back and zero newly verified dossiers become visible.
    const { receiptId: _pendingId, manifestRevision: revision, backlog: _backlog, ...pendingCoverage } = result;
    const coverage = { ...pendingCoverage, status: "complete" as const, unresolved: result.unresolved.filter(r => r !== "dossier-verification") };
    const receiptId = jsonHash([result.receiptId, "verified"]);
    let published = false;
    try {
      published = immediateTransaction(this.#db, () => {
        const current = this.#db.prepare(
          "SELECT 1 FROM people_learning_runs WHERE id=? AND manifest=? AND receipt=? AND coverage=? AND status='partial'",
        ).get(id, pending.manifest, pending.receipt, pending.coverage);
        if (!current || !sourceStillCurrent()) return false;
        finalize(result.receiptId, this.#db, manifest);
        const updated = this.#db.prepare(
          "UPDATE people_learning_runs SET status='complete',coverage=? WHERE id=? AND manifest=? AND receipt=? AND coverage=? AND status='partial'",
        ).run(JSON.stringify(coverage), id, pending.manifest, pending.receipt, pending.coverage);
        if (!updated.changes) throw new Error("Staged checkpoint changed during finalization");
        this.#db.prepare("INSERT INTO people_learning_receipts VALUES (?,?,?,?,?)")
          .run(receiptId, id, pending.receipt, JSON.stringify(coverage), new Date(Date.now()).toISOString());
        return true;
      });
    } catch {
      return { ...result, backlog: this.backlog() };
    }
    return published ? { ...coverage, receiptId, manifestRevision: revision, backlog: this.backlog() } : { ...result, backlog: this.backlog() };
  }

  /** Reasons the caller's manifest revision (explicit argument or receipt field) does not match the stored run. */
  #validateRevision(run: StoredRunRow, patch: LearningReceipt, expectedManifestRevision: string | undefined): string[] {
    const revisionErrors: string[] = [];
    if (expectedManifestRevision !== undefined && patch.manifestRevision !== undefined &&
        expectedManifestRevision !== patch.manifestRevision) {
      revisionErrors.push(`Conflicting manifest revision: ${expectedManifestRevision} vs ${patch.manifestRevision}`);
    }
    const suppliedRevision = expectedManifestRevision ?? patch.manifestRevision;
    if (suppliedRevision !== undefined && suppliedRevision !== run.manifestRevision) {
      revisionErrors.push(`Stale manifest revision: expected ${run.manifestRevision}, got ${suppliedRevision}`);
    } else if (suppliedRevision === undefined && run.reopenedRevision !== null) {
      revisionErrors.push(`Manifest was refreshed; provide current manifestRevision ${run.manifestRevision}`);
    }
    return revisionErrors;
  }

  /**
   * Refreshes the run's manifest with newly discovered assertions (undefined without a collector or when none are new): returns the reopened
   * run view and the deferred reopen write; the prior receipt follows the new revision.
   */
  #expandAssertions(
    id: string,
    run: StoredRunRow,
    now: number,
    options: {
      collectAssertions?: (manifest: ReviewManifest) => ReviewManifest["assertions"];
      beforeManifestCommit?: (manifest: ReviewManifest) => void;
    },
  ): { run: StoredRunRow; reopen: () => void } | undefined {
    if (!options.collectAssertions) return undefined;
    const discovered = options.collectAssertions(run.manifest);
    const mergedAssertions = appendNewAssertions(run.manifest.assertions, discovered);
    if (mergedAssertions.length === run.manifest.assertions.length) return undefined;
    const nextManifest: ReviewManifest = {
      ...run.manifest,
      assertions: mergedAssertions,
      refreshedAt: new Date(now).toISOString(),
    };
    const nextRevision = manifestRevision(nextManifest);
    const updatedPriorReceipt = run.receipt ? {
      ...run.receipt,
      manifestRevision: run.receipt.manifestRevision !== undefined ? nextRevision : undefined,
    } : undefined;
    const reopen = this.#prepareReopen(id, run.manifest, nextManifest, nextRevision, updatedPriorReceipt, now);
    options.beforeManifestCommit?.(nextManifest);
    return {
      run: {
        ...run,
        manifest: nextManifest,
        manifestRevision: nextRevision,
        receipt: updatedPriorReceipt,
        status: "partial",
        reopenedRevision: nextRevision,
      },
      reopen,
    };
  }

  checkpoint(
    id: string,
    input: unknown,
    now = Date.now(),
    checkSaves?: (receipt: LearningReceipt, manifest: ReviewManifest) => string[],
    finalize?: (receiptId: string, db: DatabaseSync, manifest: ReviewManifest) => void,
    expectedManifestRevision?: string,
    options?: {
      collectAssertions?: (manifest: ReviewManifest) => ReviewManifest["assertions"];
      beforeManifestCommit?: (manifest: ReviewManifest) => void;
      shouldFinalize?: (manifest: ReviewManifest) => boolean;
    },
  ) {
    const patch = Value.Parse(LEARNING_RECEIPT_SCHEMA, input);
    const prepare = (): CheckpointOutcome => {
      const revision = this.sourceRevision();
      const analysis = jsonHash(this.analysis(id) ?? null);
      const sourceStillCurrent = () => this.sourceRevision() === revision && jsonHash(this.analysis(id) ?? null) === analysis;
      const token = this.#runToken(id);
      const commit = (write: () => void) => immediateTransaction(this.#db, () => {
        this.#checkRunToken(id, token);
        if (!sourceStillCurrent()) {
          throw new PeopleSourceConflict("People review sources changed; retry checkpoint");
        }
        write();
      });
      let run = this.#decodeRun(token);
      if (!run) throw new Error("Unknown review run");
      if (run.manifest.inventoryPending) throw new Error("Inventory the missed window before checkpointing it");
      const revisionErrors = this.#validateRevision(run, patch, expectedManifestRevision);
      if (revisionErrors.length) {
        const coverage: CoverageResult = {
          status: "invalid",
          expectedPeople: run.manifest.kind === "nightly" ? run.manifest.roster.length : 0,
          expectedSessions: run.manifest.sessions.length,
          expectedAssertions: run.manifest.assertions.length,
          missing: [],
          errors: revisionErrors,
          unresolved: [],
        };
        const receiptId = jsonHash([id, patch, now]);
        const patchJson = JSON.stringify(patch), coverageJson = JSON.stringify(coverage);
        commit(() => this.#db.prepare("INSERT INTO people_learning_receipts VALUES (?,?,?,?,?)")
          .run(receiptId, id, patchJson, coverageJson, new Date(now).toISOString()));
        return { kind: "finished", result: { receiptId, manifestRevision: run.manifestRevision, ...coverage, backlog: this.backlog() } };
      }

      const expansion = options ? this.#expandAssertions(id, run, now, options) : undefined;
      const assertionsExpanded = expansion !== undefined;
      const reopen = expansion?.reopen;
      if (expansion) run = expansion.run;

      const patchForMerge = assertionsExpanded && patch.manifestRevision !== undefined
        ? { ...patch, manifestRevision: run.manifestRevision }
        : patch;
      const mergedExpectedRevision = assertionsExpanded
        ? (expectedManifestRevision !== undefined ? run.manifestRevision : undefined)
        : expectedManifestRevision;
      const receipt = this.#mergeReceipt(run.receipt, patchForMerge, mergedExpectedRevision);
      const coverage = verifyLearningCoverage(run.manifest, receipt, now);
      coverage.errors.push(...checkSaves?.(receipt, run.manifest) ?? []);
      if (coverage.errors.length) coverage.status = "invalid";
      const needsFinalize = Boolean(finalize && (options?.shouldFinalize ? options.shouldFinalize(run.manifest) : true));
      if (coverage.status === "complete" && needsFinalize) {
        coverage.status = "partial";
        coverage.unresolved.push("dossier-verification");
      }
      const receiptId = jsonHash([id, receipt, now]);
      const pending = { manifest: JSON.stringify(run.manifest), receipt: JSON.stringify(receipt), coverage: JSON.stringify(coverage) };
      commit(() => {
        reopen?.();
        this.#db.prepare("INSERT INTO people_learning_receipts VALUES (?,?,?,?,?)")
          .run(receiptId, id, pending.receipt, pending.coverage, new Date(now).toISOString());
        if (coverage.status !== "invalid") {
          this.#db.prepare("UPDATE people_learning_runs SET receipt=?,status=?,coverage=? WHERE id=?")
            .run(pending.receipt, coverage.status, pending.coverage, id);
        }
      });
      const result = { receiptId, manifestRevision: run.manifestRevision, ...coverage, backlog: this.backlog() };
      if (!coverage.unresolved.includes("dossier-verification")) return { kind: "finished", result };
      return { kind: "staged", result, pending, manifest: run.manifest, sourceStillCurrent };
    };
    const outcome = retryPeopleSource(prepare);
    // Transaction 2 (dossier verification + completion) runs only for a checkpoint staged for finalization.
    if (!finalize || outcome.kind === "finished") return outcome.result;
    return this.#publishFinalized(id, outcome.pending, outcome.manifest, outcome.result, finalize, outcome.sourceStillCurrent);
  }
}
