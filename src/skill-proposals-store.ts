import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeSync,
} from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as delayAsync } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import picomatch from "picomatch";
import { isMap, isNode, isScalar, parseDocument, type Document } from "yaml";
import { DEFAULTS } from "./defaults.js";
import { ensureSchemaUnderWriteLock, immediateTransaction, inTransaction, tableExists, withReadOnlyMemoryDb } from "./memory-database.js";

// Loaded by plain-Node workers and offline tools (`memory-steward skills`): keep this module free of `openclaw`.

/**
 * Durable, review-only skill proposals. The Steward writes `pending` rows; nothing here ever touches a live `SKILL.md`
 * except {@link applyApprovedProposal}, which an operator calls explicitly on an `approved` row.
 *
 * State machine: `pending -> approved | rejected | superseded`, `approved -> applied | superseded`.
 */

const SKILL_PROPOSALS_COMPONENT = "skill_proposals";
const SKILL_PROPOSALS_SCHEMA_VERSION = 1;
const TABLE = "skill_proposals";

export const SKILL_PROPOSAL_KINDS = ["description_update", "pitfall_patch", "new_skill"] as const;
export const SKILL_PROPOSAL_STATUSES = ["pending", "approved", "rejected", "applied", "superseded"] as const;
export type SkillProposalKind = typeof SKILL_PROPOSAL_KINDS[number];
type SkillProposalStatus = typeof SKILL_PROPOSAL_STATUSES[number];
/** The filename every proposal targets: an apply can never write any other file. */
export const SKILL_FILE_NAME = "SKILL.md";

const SKILL_PROPOSALS_SCHEMA = `CREATE TABLE IF NOT EXISTS skill_proposals (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('description_update', 'pitfall_patch', 'new_skill')),
  skill_name TEXT NOT NULL,
  skill_path TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending', 'approved', 'rejected', 'applied', 'superseded')),
  title TEXT NOT NULL,
  rationale TEXT NOT NULL,
  base_description TEXT,
  proposed_description TEXT,
  proposed_content TEXT NOT NULL,
  diff_summary TEXT NOT NULL,
  base_sha256 TEXT,
  replay_metrics_json TEXT CHECK(replay_metrics_json IS NULL OR json_valid(replay_metrics_json)),
  evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json)),
  proposal_hash TEXT NOT NULL,
  recipe_hash TEXT NOT NULL DEFAULT 'default',
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  reviewed_at_ms INTEGER,
  reviewed_by TEXT,
  review_note TEXT,
  applied_at_ms INTEGER,
  applied_path TEXT,
  base_content TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS idx_skill_proposals_agent_status ON skill_proposals(agent_id, status, created_at_ms);
CREATE INDEX IF NOT EXISTS idx_skill_proposals_subject ON skill_proposals(agent_id, kind, skill_name, status);
CREATE INDEX IF NOT EXISTS idx_skill_proposals_hash ON skill_proposals(agent_id, kind, skill_name, proposal_hash);`;

/* ───────────────────────────── Types ───────────────────────────── */

export type SkillReplayMetrics = {
  baselineRecall: number;
  candidateRecall: number;
  recallGainPp: number;
  baselineFalseActivation: number;
  candidateFalseActivation: number;
  falseActivationDeltaPp: number;
  criticalRegressions: number;
  samplesEvaluated: number;
  positives?: number;
  negatives?: number;
  /** Examples dropped because a baseline or candidate judgment failed (scorer error / outage). */
  examplesFailed?: number;
  /**
   * What the replayed prompts were: the exact request the skill router saw (`routed_request`), the recall query recorded
   * for the same run as a stand-in for historical rows without one (`query_proxy`), or a mix of both.
   */
  replayBasis?: "routed_request" | "query_proxy" | "mixed";
  routedExamples?: number;
  proxyExamples?: number;
};

export type SkillProposal = {
  id: string; agentId: string; kind: SkillProposalKind; skillName: string;
  /** Absolute live path for `description_update`/`pitfall_patch`; `<name>/SKILL.md` relative to the new-skills dir for `new_skill`. */
  skillPath: string;
  status: SkillProposalStatus; title: string; rationale: string;
  baseDescription: string | null; proposedDescription: string | null; proposedContent: string; diffSummary: string;
  baseSha256: string | null; replayMetrics: SkillReplayMetrics | null; evidence: Record<string, unknown>;
  proposalHash: string; recipeHash: string; createdAtMs: number; updatedAtMs: number;
  reviewedAtMs: number | null; reviewedBy: string | null; reviewNote: string | null;
  appliedAtMs: number | null; appliedPath: string | null;
  /** Exact pre-apply file bytes captured when an edit/patch lands (`null` for `new_skill` or unapplied rows). */
  baseContent: string | null;
};

export type SkillProposalInput = {
  agentId: string;
  kind: SkillProposalKind;
  skillName: string;
  skillPath: string;
  title: string;
  rationale: string;
  baseDescription?: string | null;
  proposedDescription?: string | null;
  /** The complete file the apply step writes. */
  proposedContent: string;
  diffSummary?: string;
  /** Required for `description_update`/`pitfall_patch`: SHA-256 of the live file the proposal was derived from. */
  baseSha256?: string | null;
  replayMetrics?: SkillReplayMetrics | null;
  evidence?: Record<string, unknown>;
  /** Defaults to a hash of `(kind, skillName, proposedDescription, proposedContent)`. */
  proposalHash?: string;
  recipeHash?: string;
  nowMs?: number;
};

export type SkillProposalUpsertResult = {
  /**
   * `inserted`: new pending row. `unchanged`: an identical proposal is already pending/approved. `previously_reviewed`:
   * an operator already rejected (or applied) this exact proposal, so it is not re-raised. `kept_existing`: a strictly
   * better pending proposal for the same live file is already queued.
   */
  action: "inserted" | "unchanged" | "previously_reviewed" | "kept_existing";
  proposal: SkillProposal;
  /** Ids of older pending proposals this one superseded. */
  superseded: string[];
};

export type SkillProposalFilter = {
  agentId: string;
  status?: SkillProposalStatus | readonly SkillProposalStatus[];
  kind?: SkillProposalKind | readonly SkillProposalKind[];
  skillName?: string;
  /** `0`/omitted = unlimited. */
  limit?: number;
};

export type SkillProposalsSummary = {
  total: number;
  byStatus: Record<SkillProposalStatus, number>;
  byKind: Record<SkillProposalKind, number>;
  /** Oldest still-pending proposal, or `null` when none waits for review. */
  oldestPendingAtMs: number | null;
};

export type SkillProposalErrorCode = "not_found" | "invalid_state" | "invalid_input" | "path_outside_root" | "conflict" | "target_exists" | "locked";
export class SkillProposalError extends Error {
  readonly code: SkillProposalErrorCode;
  constructor(code: SkillProposalErrorCode, message: string) {
    super(message);
    this.name = "SkillProposalError";
    this.code = code;
  }
}

export class SkillProposalValidationError extends SkillProposalError {
  constructor(message: string) {
    super("invalid_input", message);
    this.name = "SkillProposalValidationError";
  }
}

/* ───────────────────────────── Helpers ───────────────────────────── */

export const sha256 = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

function requireText(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw new SkillProposalValidationError(`Skill proposal ${field} must be a non-empty string`);
  return value.trim();
}

function requireEnum<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw new SkillProposalValidationError(`Skill proposal ${field} must be one of ${allowed.join(", ")}`);
  }
  return value as T;
}

function optionalText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function requireNow(value: number | undefined): number {
  const now = value ?? Date.now();
  if (!Number.isSafeInteger(now) || now < 0) throw new SkillProposalValidationError("nowMs must be a non-negative integer");
  return now;
}

function parseJson(text: unknown, fallback: unknown): unknown {
  if (typeof text !== "string") return fallback;
  try { return JSON.parse(text) as unknown; } catch { return fallback; }
}

const nullableText = (value: unknown) => value === null || value === undefined ? null : String(value);
const nullableNumber = (value: unknown) => value === null || value === undefined ? null : Number(value);

function proposal(row: Record<string, unknown>): SkillProposal {
  const evidence = parseJson(row.evidence_json, {});
  return {
    id: String(row.id), agentId: String(row.agent_id), kind: row.kind as SkillProposalKind, skillName: String(row.skill_name),
    skillPath: String(row.skill_path), status: row.status as SkillProposalStatus, title: String(row.title), rationale: String(row.rationale),
    baseDescription: nullableText(row.base_description), proposedDescription: nullableText(row.proposed_description),
    proposedContent: String(row.proposed_content), diffSummary: String(row.diff_summary), baseSha256: nullableText(row.base_sha256),
    replayMetrics: parseJson(row.replay_metrics_json, null) as SkillReplayMetrics | null,
    evidence: evidence && typeof evidence === "object" && !Array.isArray(evidence) ? evidence as Record<string, unknown> : {},
    proposalHash: String(row.proposal_hash), recipeHash: String(row.recipe_hash),
    createdAtMs: Number(row.created_at_ms), updatedAtMs: Number(row.updated_at_ms),
    reviewedAtMs: nullableNumber(row.reviewed_at_ms), reviewedBy: nullableText(row.reviewed_by), reviewNote: nullableText(row.review_note),
    appliedAtMs: nullableNumber(row.applied_at_ms), appliedPath: nullableText(row.applied_path),
    baseContent: nullableText(row.base_content),
  };
}

function hasTable(db: DatabaseSync): boolean {
  try { return tableExists(db, TABLE); } catch { return false; }
}

/** Create or upgrade the table and register `memory_schema('skill_proposals', 1)`. Additive nullable columns stay rollback-safe. */
export function ensureSkillProposalsSchema(db: DatabaseSync): void {
  const hasBaseContentColumn = () =>
    (db.prepare("PRAGMA table_info(skill_proposals)").all() as Array<{ name: string }>).some(col => col.name === "base_content");
  const ready = () => {
    if (!tableExists(db, "memory_schema")) return false;
    const version = db.prepare("SELECT version FROM memory_schema WHERE component=?").get(SKILL_PROPOSALS_COMPONENT)?.version;
    if (version !== undefined && version !== SKILL_PROPOSALS_SCHEMA_VERSION) {
      throw new Error("Unsupported skill_proposals schema version");
    }
    return version === SKILL_PROPOSALS_SCHEMA_VERSION && tableExists(db, TABLE) && hasBaseContentColumn();
  };
  const install = () => {
    db.exec("CREATE TABLE IF NOT EXISTS memory_schema (component TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT");
    db.exec(SKILL_PROPOSALS_SCHEMA);
    if (!hasBaseContentColumn()) {
      db.exec("ALTER TABLE skill_proposals ADD COLUMN base_content TEXT");
    }
    db.prepare("INSERT OR IGNORE INTO memory_schema VALUES (?,?)").run(SKILL_PROPOSALS_COMPONENT, SKILL_PROPOSALS_SCHEMA_VERSION);
  };
  // Joins a caller's transaction (a fenced commit) instead of nesting `BEGIN`.
  ensureSchemaUnderWriteLock(db, ready, install);
}

/** Default dedup identity: what the apply step would write, not when or why it was proposed. */
function skillProposalHash(input: Pick<SkillProposalInput, "kind" | "skillName" | "proposedDescription" | "proposedContent">): string {
  return sha256(JSON.stringify([input.kind, input.skillName, input.proposedDescription ?? null, input.proposedContent]));
}

/** Replay quality for "better proposal" comparisons; `undefined` = not comparable (newer simply wins). */
function quality(metrics: SkillReplayMetrics | null | undefined): number | undefined {
  if (!metrics || !Number.isFinite(metrics.recallGainPp) || !Number.isFinite(metrics.falseActivationDeltaPp)) return undefined;
  return metrics.recallGainPp - metrics.falseActivationDeltaPp - 100 * (metrics.criticalRegressions || 0);
}

/* ───────────────────────────── Writes ───────────────────────────── */

export function validateSkillProposalInput(input: SkillProposalInput) {
  const agentId = requireText(input.agentId, "agentId");
  const kind = requireEnum(input.kind, SKILL_PROPOSAL_KINDS, "kind");
  const skillName = requireText(input.skillName, "skillName");
  const rawPath = requireText(input.skillPath, "skillPath");
  // Absolute targets are normalized (`.`/`..` collapsed) so one file always has one dedup / supersession identity.
  const skillPath = isAbsolute(rawPath) ? resolve(rawPath) : rawPath;
  const title = requireText(input.title, "title");
  const rationale = requireText(input.rationale, "rationale");
  if (typeof input.proposedContent !== "string" || !input.proposedContent.trim()) {
    throw new SkillProposalValidationError("Skill proposal proposedContent must be a non-empty string");
  }
  if (basename(skillPath) !== SKILL_FILE_NAME) throw new SkillProposalValidationError(`Skill proposal skillPath must name a ${SKILL_FILE_NAME}`);
  const baseSha256 = optionalText(input.baseSha256)?.toLowerCase() ?? null;
  if (kind === "new_skill") {
    if (isAbsolute(skillPath) || skillPath.split(/[\\/]/u).some(part => part === "" || part === "." || part === "..")) {
      throw new SkillProposalValidationError("new_skill skillPath must be a plain relative <name>/SKILL.md");
    }
  } else {
    if (!isAbsolute(skillPath)) throw new SkillProposalValidationError(`${kind} skillPath must be absolute`);
    if (!baseSha256 || !/^[a-f0-9]{64}$/u.test(baseSha256)) throw new SkillProposalValidationError(`${kind} requires a SHA-256 baseSha256`);
  }
  if (kind === "description_update" && !optionalText(input.proposedDescription)) {
    throw new SkillProposalValidationError("description_update requires proposedDescription");
  }
  const nowMs = requireNow(input.nowMs);
  return { agentId, kind, skillName, skillPath, title, rationale, baseSha256, nowMs };
}

/**
 * Insert a `pending` proposal, deduplicated by `(agent_id, kind, skill_name, proposal_hash)` (open twins must also share
 * `skill_path` and `base_sha256`). Competition is scoped to one target file, `(agent_id, kind, skill_name, skill_path)`:
 * a new proposal supersedes older `pending` ones for that same file, unless one of them targets the same live file revision
 * with strictly better replay metrics (then that one is kept). Two skills sharing a name in different roots never compete.
 * `approved` rows are never superseded here: an operator decision outranks a background pass.
 */
export function upsertSkillProposal(db: DatabaseSync, input: SkillProposalInput): SkillProposalUpsertResult {
  ensureSkillProposalsSchema(db);
  const { agentId, kind, skillName, skillPath, title, rationale, baseSha256, nowMs } = validateSkillProposalInput(input);
  const evidenceJson = JSON.stringify(input.evidence ?? {});
  const metricsJson = input.replayMetrics ? JSON.stringify(input.replayMetrics) : null;
  const proposalHash = optionalText(input.proposalHash) ?? skillProposalHash({ ...input, kind, skillName });

  return inTransaction(db, () => {
    // An open (pending/approved) twin only counts when it targets the same file revision: a stale-base twin can never
    // apply, so it must not strand this fresh draft. An operator's reject/apply of the same content stays final, but only
    // for that same canonical file: a decision on one SKILL.md never suppresses a proposal for a different file.
    const same = db.prepare(`SELECT * FROM skill_proposals WHERE agent_id=? AND kind=? AND skill_name=? AND proposal_hash=?
      AND skill_path=? AND (status IN ('rejected','applied') OR (status IN ('pending','approved') AND base_sha256 IS ?))
      ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, created_at_ms DESC LIMIT 1`)
      .get(agentId, kind, skillName, proposalHash, skillPath, baseSha256);
    if (same) {
      const existing = proposal(same);
      return { action: existing.status === "pending" || existing.status === "approved" ? "unchanged" : "previously_reviewed",
        proposal: existing, superseded: [] };
    }
    const pending = db.prepare(`SELECT * FROM skill_proposals WHERE agent_id=? AND kind=? AND skill_name=? AND skill_path=?
      AND status='pending' ORDER BY created_at_ms`).all(agentId, kind, skillName, skillPath).map(proposal);
    const incoming = quality(input.replayMetrics);
    const better = pending.find(old => old.baseSha256 === baseSha256 && incoming !== undefined &&
      (quality(old.replayMetrics) ?? -Infinity) > incoming);
    if (better) return { action: "kept_existing", proposal: better, superseded: [] };
    const superseded = pending.map(old => old.id);
    const supersede = db.prepare("UPDATE skill_proposals SET status='superseded', updated_at_ms=? WHERE id=? AND status='pending'");
    for (const id of superseded) supersede.run(nowMs, id);
    const id = `skillprop:${randomUUID()}`;
    db.prepare(`INSERT INTO skill_proposals (id,agent_id,kind,skill_name,skill_path,status,title,rationale,base_description,
        proposed_description,proposed_content,diff_summary,base_sha256,replay_metrics_json,evidence_json,proposal_hash,recipe_hash,
        created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,'pending',?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, agentId, kind, skillName, skillPath, title, rationale, input.baseDescription ?? null, optionalText(input.proposedDescription),
        input.proposedContent, input.diffSummary ?? "", baseSha256, metricsJson, evidenceJson, proposalHash,
        optionalText(input.recipeHash) ?? "default", nowMs, nowMs);
    return { action: "inserted", proposal: getSkillProposal(db, id, agentId)!, superseded };
  });
}

/** Same evidence may have several bases after a rebase. Break timestamp ties by insertion order. */
export function latestPitfallProposal(db: DatabaseSync, agentId: string, path: string, digest: string): SkillProposal | undefined {
  const row = db.prepare(`SELECT * FROM skill_proposals WHERE agent_id=? AND kind='pitfall_patch' AND skill_path=?
    AND json_extract(evidence_json, '$.inputDigest')=? ORDER BY created_at_ms DESC, rowid DESC LIMIT 1`).get(agentId, path, digest);
  return row ? proposal(row) : undefined;
}

function requireProposal(db: DatabaseSync, id: string, agentId: string): SkillProposal {
  const found = getSkillProposal(db, id, agentId);
  if (!found) throw new SkillProposalError("not_found", `Skill proposal ${id} not found`);
  return found;
}

/** Operator review: `pending -> approved | rejected`. Any other state throws `invalid_state`. */
export function reviewSkillProposal(db: DatabaseSync, input: { id: string; agentId: string; decision: "approved" | "rejected";
  reviewedBy?: string; note?: string; nowMs?: number }): SkillProposal {
  const decision = requireEnum(input.decision, ["approved", "rejected"] as const, "decision");
  const nowMs = requireNow(input.nowMs);
  if (!hasTable(db)) throw new SkillProposalError("not_found", `Skill proposal ${input.id} not found`);
  return inTransaction(db, () => {
    const current = requireProposal(db, input.id, input.agentId);
    if (current.status !== "pending") throw new SkillProposalError("invalid_state", `Skill proposal ${input.id} is ${current.status}, not pending`);
    db.prepare(`UPDATE skill_proposals SET status=?, reviewed_at_ms=?, reviewed_by=?, review_note=?, updated_at_ms=?
      WHERE id=? AND agent_id=? AND status='pending'`)
      .run(decision, nowMs, optionalText(input.reviewedBy), optionalText(input.note), nowMs, input.id, input.agentId);
    return requireProposal(db, input.id, input.agentId);
  });
}

/**
 * `approved -> applied`, recording where the file landed. For an edit, every other open proposal for the same file that was
 * derived from the bytes just displaced (`base_sha256` = this proposal's base) is superseded: its base is gone. Drafts
 * already based on the newly installed bytes (or any other revision) are left alone.
 */
export function markSkillProposalApplied(db: DatabaseSync, input: { id: string; agentId: string; appliedPath: string;
  baseContent?: string | null; nowMs?: number }): SkillProposal {
  const appliedPath = requireText(input.appliedPath, "appliedPath");
  const nowMs = requireNow(input.nowMs);
  if (!hasTable(db)) throw new SkillProposalError("not_found", `Skill proposal ${input.id} not found`);
  ensureSkillProposalsSchema(db);
  return inTransaction(db, () => {
    const current = requireProposal(db, input.id, input.agentId);
    if (current.status !== "approved") throw new SkillProposalError("invalid_state", `Skill proposal ${input.id} is ${current.status}, not approved`);
    db.prepare(`UPDATE skill_proposals SET status='applied', applied_at_ms=?, applied_path=?, base_content=?, updated_at_ms=?
      WHERE id=? AND agent_id=? AND status='approved'`)
      .run(nowMs, appliedPath, input.baseContent ?? null, nowMs, input.id, input.agentId);
    if (current.kind !== "new_skill" && current.baseSha256) {
      db.prepare(`UPDATE skill_proposals SET status='superseded', updated_at_ms=?
        WHERE agent_id=? AND id!=? AND skill_path=? AND kind!='new_skill' AND base_sha256=? AND status IN ('pending','approved')`)
        .run(nowMs, input.agentId, input.id, current.skillPath, current.baseSha256);
    }
    return requireProposal(db, input.id, input.agentId);
  });
}

/** Mark a stale `pending` or `approved` proposal `superseded` (e.g. target drifted before auto-apply). */
export function supersedeSkillProposal(db: DatabaseSync, input: { id: string; agentId: string; note?: string; nowMs?: number }): SkillProposal {
  const nowMs = requireNow(input.nowMs);
  if (!hasTable(db)) throw new SkillProposalError("not_found", `Skill proposal ${input.id} not found`);
  return inTransaction(db, () => {
    const current = requireProposal(db, input.id, input.agentId);
    if (current.status !== "pending" && current.status !== "approved") {
      throw new SkillProposalError("invalid_state", `Skill proposal ${input.id} is ${current.status}, not pending or approved`);
    }
    db.prepare(`UPDATE skill_proposals SET status='superseded', review_note=COALESCE(?, review_note), updated_at_ms=?
      WHERE id=? AND agent_id=? AND status IN ('pending','approved')`)
      .run(optionalText(input.note), nowMs, input.id, input.agentId);
    return requireProposal(db, input.id, input.agentId);
  });
}

/** Revert an auto-approved row back to `pending` when a transient lock/abort interrupts apply before writing. */
export function requeueAutoApprovedProposal(db: DatabaseSync, input: { id: string; agentId: string; reviewedBy: string; nowMs?: number }): boolean {
  const nowMs = requireNow(input.nowMs);
  if (!hasTable(db)) return false;
  return inTransaction(db, () => {
    const res = db.prepare(`UPDATE skill_proposals
      SET status='pending', reviewed_at_ms=NULL, reviewed_by=NULL, review_note=NULL, updated_at_ms=?
      WHERE id=? AND agent_id=? AND status='approved' AND reviewed_by=?`)
      .run(nowMs, input.id, input.agentId, input.reviewedBy);
    return Number(res.changes) > 0;
  });
}

/* ───────────────────────────── Apply ───────────────────────────── */

export type ApplySkillProposalResult = {
  status: "applied" | "preview";
  proposal: SkillProposal;
  targetPath: string;
  /** Line diff between the live file (empty for `new_skill`) and the proposed content. */
  diff: string;
  bytesWritten: number;
};

export const bundledSkills = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "../skills" : "../../skills", import.meta.url));
/** One configured skills source: a root directory plus the corpus glob (relative to it) a `SKILL.md` must match. */
export type SkillSource = { root: string; pattern: string };

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel);
}

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

/** The deepest ancestor of `path` (or `path` itself) that exists on disk. */
function nearestExisting(path: string): string {
  let current = path;
  while (!lstatSync(current, { throwIfNoEntry: false })) {
    const parent = dirname(current);
    if (parent === current) return current;
    current = parent;
  }
  return current;
}

/** Where `path` really lands: the deepest existing ancestor resolved through symlinks, plus the not-yet-created tail. */
function realLocation(path: string): string {
  const existing = nearestExisting(path);
  return join(realpathSync(existing), relative(existing, path));
}

/** Same matching as the skills catalog: strictly under `root`, and the portable relative path matches the corpus glob. */
const matchesSource = (source: SkillSource, root: string, path: string) =>
  isInside(root, path) && picomatch.isMatch(relative(root, path).split(sep).join("/"), source.pattern, { dot: false });

const validSource = (source: SkillSource) =>
  typeof source.root === "string" && !!source.root.trim() && typeof source.pattern === "string" && !!source.pattern;

/**
 * The skills-corpus admission check shared by `skill-apply` and the Skills pass: `path` is a `SKILL.md` matching one
 * configured source's glob, both lexically (against the configured or canonical root) and after resolving every symlink.
 * A configured root that does not exist yet is located through its nearest existing ancestor.
 */
export function isAdmittedSkillPath(path: string, sources: readonly SkillSource[]): boolean {
  const lexical = resolve(path);
  if (basename(lexical) !== SKILL_FILE_NAME) return false;
  let real: string;
  try { real = realLocation(lexical); } catch { return false; }
  if (isInside(bundledSkills, real)) return false;
  return sources.some(source => {
    if (!validSource(source)) return false;
    const root = resolve(source.root);
    let realRoot: string;
    try { realRoot = realLocation(root); } catch { return false; }
    return (matchesSource(source, root, lexical) || matchesSource(source, realRoot, lexical)) && matchesSource(source, realRoot, real);
  });
}

/** The target must be admitted by {@link isAdmittedSkillPath}, be named `SKILL.md`, and must not itself be a symlink. */
function confinedTarget(target: string, sources: readonly SkillSource[]): string {
  if (!sources.length) throw new SkillProposalError("path_outside_root", "allowedSources must list at least one skills source");
  const lexical = resolve(target);
  if (basename(lexical) !== SKILL_FILE_NAME) throw new SkillProposalError("path_outside_root", `Refusing to write ${lexical}: not a ${SKILL_FILE_NAME}`);
  const entry = lstatSync(lexical, { throwIfNoEntry: false });
  if (entry && !entry.isFile()) throw new SkillProposalError("path_outside_root", `Refusing to write ${lexical}: not a regular file`);
  if (!isAdmittedSkillPath(lexical, sources)) {
    throw new SkillProposalError("path_outside_root", `Refusing to write ${lexical}: outside every configured skills source`);
  }
  return lexical;
}

/**
 * Before creating any directory for a first `new_skill`: the nearest EXISTING ancestor of the target's directory must be a
 * real directory whose resolved location keeps the whole target inside a configured source root (that root may not exist
 * yet). Returns the directories `mkdir` will create, outermost first, so each new entry can be made durable.
 */
function creatableDirectories(target: string, sources: readonly SkillSource[]): string[] {
  const dir = dirname(target);
  const ancestor = nearestExisting(dir);
  const stat = statSync(ancestor, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) throw new SkillProposalError("path_outside_root", `Refusing to create ${dir}: ${ancestor} is not a directory`);
  const realTarget = join(realpathSync(ancestor), relative(ancestor, target));
  const inside = sources.some(source => {
    if (!validSource(source)) return false;
    try { return matchesSource(source, realLocation(resolve(source.root)), realTarget); } catch { return false; }
  });
  if (!inside) throw new SkillProposalError("path_outside_root", `Refusing to create ${dir}: ${ancestor} resolves outside every configured skills source`);
  const created: string[] = [];
  for (let current = dir; current !== ancestor; current = dirname(current)) created.unshift(current);
  return created;
}

/** Minimal line diff (common prefix/suffix trimmed) for operator previews. */
function lineDiff(before: string, after: string, context = 2): string {
  const a = before === "" ? [] : before.split("\n"), b = after.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  if (start === endA && start === endB) return "";
  const from = Math.max(0, start - context);
  const lines = [`@@ -${from + 1},${endA - from} +${from + 1},${endB - from} @@`];
  for (let i = from; i < start; i++) lines.push(` ${a[i]}`);
  for (let i = start; i < endA; i++) lines.push(`-${a[i]}`);
  for (let i = start; i < endB; i++) lines.push(`+${b[i]}`);
  for (let i = endA; i < Math.min(a.length, endA + context); i++) lines.push(` ${a[i]}`);
  return lines.join("\n");
}

/** `write(2)` may write fewer bytes than asked: loop until every byte landed (a zero-byte write is an error, never a spin). */
function writeAll(descriptor: number, bytes: Buffer): void {
  for (let offset = 0; offset < bytes.length;) {
    const written = writeSync(descriptor, bytes, offset, bytes.length - offset);
    if (!Number.isSafeInteger(written) || written <= 0) throw new Error(`Short write: ${offset} of ${bytes.length} bytes`);
    offset += written;
  }
}

/** Filesystems that cannot fsync a directory (some network, FUSE and container mounts) report one of these. */
const DIR_FSYNC_UNSUPPORTED = new Set(["EINVAL", "ENOTSUP", "EOPNOTSUPP", "EPERM"]);

/**
 * Make a directory entry change (rename / link / mkdir / unlink) durable. Best-effort where the filesystem cannot fsync a
 * directory at all: the entry change itself already happened, so failing here would only strand an applied proposal.
 */
export function fsyncDirectory(dir: string): void {
  if (process.platform === "win32") return; // Windows cannot open a directory for fsync; NTFS journals the entry itself.
  const descriptor = openSync(dir, "r");
  try { fsyncSync(descriptor); }
  catch (error) { if (!DIR_FSYNC_UNSUPPORTED.has(errorCode(error) ?? "")) throw error; }
  finally { closeSync(descriptor); }
}

/** Writes `content` completely through `descriptor` (just created at `path`) and fsyncs it; a failure removes `path`. */
function writeSyncedFile(descriptor: number, path: string, content: string | Buffer): void {
  try {
    writeAll(descriptor, typeof content === "string" ? Buffer.from(content, "utf8") : content);
    fsyncSync(descriptor);
  } catch (error) {
    try { closeSync(descriptor); } catch { /* already closed */ }
    try { unlinkSync(path); } catch { /* already gone */ }
    throw error;
  }
  closeSync(descriptor);
}

/** Fully written + fsynced sibling temp file; the caller links or renames it into place. Never leaves a partial temp. */
function writeTemp(target: string, content: string | Buffer, mode: number): string {
  const temp = join(dirname(target), `.${SKILL_FILE_NAME}.${randomUUID()}.tmp`);
  writeSyncedFile(openSync(temp, "wx", mode), temp, content);
  return temp;
}

/**
 * Atomic no-clobber create: the complete file appears at `target` via `link(2)`, which fails with `EEXIST` instead of
 * replacing anything, so two concurrent creates can never overwrite each other (or an operator's hand-written file).
 * The directory entry is fsynced before returning.
 */
export function createFileExclusively(target: string, content: string, mode = 0o644, installed?: (identity: string) => void): void {
  const temp = writeTemp(target, content, mode);
  try {
    const identity = installed && fileIdentity(temp);
    linkSync(temp, target);
    if (identity) installed?.(identity);
  } catch (error) {
    if (errorCode(error) === "EEXIST") throw new SkillProposalError("target_exists", `${target} already exists`);
    throw error;
  } finally {
    try { unlinkSync(temp); } catch { /* already gone */ }
  }
  fsyncDirectory(dirname(target));
}

/** Replace `target` only while it still hashes to `expectedSha`, via temp file + rename + directory fsync. */
function fileIdentity(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false, bigint: true });
  return info?.isFile() ? `${info.dev}:${info.ino}:${info.birthtimeNs}` : undefined;
}

function replaceAtomically(target: string, content: string | Buffer, mode: number, expectedSha: string,
  installed?: (identity: string) => void): void {
  const temp = writeTemp(target, content, mode);
  try {
    // Re-check right before the rename: the window for a non-cooperating editor is only this one syscall.
    const live = lstatSync(target, { throwIfNoEntry: false });
    if (!live?.isFile() || sha256(readFileSync(target)) !== expectedSha) throw new SkillProposalError("conflict", `${target} changed during apply`);
    const identity = installed && fileIdentity(temp);
    renameSync(temp, target);
    if (identity) installed?.(identity);
  } catch (error) {
    try { unlinkSync(temp); } catch { /* already renamed or gone */ }
    throw error;
  }
  fsyncDirectory(dirname(target));
}

/* ── Cross-process apply lock ── */

/** One lock per target directory: every proposal for one `SKILL.md` (any kind, any process) serializes on it. */
const APPLY_LOCK_NAME = `.${SKILL_FILE_NAME}.apply.lock`;
/** How long an apply waits for a busy lock (`DEFAULTS.steward.skillApply.lockWaitMs`; `0` = wait indefinitely). */
const DEFAULT_LOCK_WAIT_MS = DEFAULTS.steward.skillApply.lockWaitMs;
/**
 * Age after which a lock whose owner CANNOT be checked (another host, or an unreadable/partial owner record) is broken;
 * `0` = never. A same-host owner is only ever judged by its pid: a live process's lock is never broken by age.
 */
const DEFAULT_LOCK_STALE_MS = DEFAULTS.steward.skillApply.lockStaleMs;

type LockOwner = { token: string; pid: number; host: string; acquiredAtMs: number };

const sleepSync = (ms: number) => { if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

function lockOwner(raw: string): Partial<LockOwner> | undefined {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? parsed as Partial<LockOwner> : undefined;
  } catch { return undefined; }
}

/**
 * Same-process owners must still hold their token. Other local owners are checked by PID, never by age.
 * Uncheckable owners are stale only past `staleMs` (`0` = never).
 */
const heldLocksKey = Symbol.for("unblock-memory.publication-locks");
const lockGlobal = globalThis as typeof globalThis & { [heldLocksKey]?: Set<string> };
const heldLocks = lockGlobal[heldLocksKey] ??= new Set<string>();
function lockIsStale(raw: string, ageMs: number, staleMs: number): boolean {
  const owner = lockOwner(raw);
  const checkable = owner?.host === hostname() && typeof owner.token === "string" && Number.isSafeInteger(owner.pid) && owner.pid! > 0;
  if (!checkable) return staleMs > 0 && ageMs > staleMs;
  if (owner.pid === process.pid) return !heldLocks.has(owner.token!);
  try { process.kill(owner.pid!, 0); return false; } catch (error) { return errorCode(error) === "ESRCH"; }
}

/** Write `owner` into a freshly `O_EXCL`-created file at `path`; `false` when the file already exists. */
function createOwnerFile(path: string, owner: LockOwner): boolean {
  let descriptor: number;
  try { descriptor = openSync(path, "wx", 0o600); }
  catch (error) { if (errorCode(error) === "EEXIST") return false; throw error; }
  writeSyncedFile(descriptor, path, JSON.stringify(owner));
  return true;
}

/** Unlink `path` only while it still holds exactly `raw` (the record judged stale / owned); `true` when it is gone. */
function unlinkIfUnchanged(path: string, raw: string): boolean {
  let current: string;
  try { current = readFileSync(path, "utf8"); } catch (error) { if (errorCode(error) === "ENOENT") return true; throw error; }
  if (current !== raw) return false;
  try { unlinkSync(path); } catch (error) { if (errorCode(error) !== "ENOENT") throw error; }
  return true;
}

/**
 * Break a stale lock; `true` when the lock is gone (broken here or released meanwhile), so the caller retries at once.
 * Never renames a lock aside: under an exclusive `<lock>.break` guard (one breaker at a time), the lock is re-read and
 * unlinked only if it is still the exact stale record judged — so a fresh lock taken meanwhile can never be removed.
 */
function breakStaleLock(path: string, staleMs: number, owner: LockOwner): boolean {
  const read = (target: string) => {
    try { return { raw: readFileSync(target, "utf8"), ageMs: Date.now() - lstatSync(target).mtimeMs }; }
    catch (error) { if (errorCode(error) === "ENOENT") return undefined; throw error; }
  };
  const judged = read(path);
  if (!judged) return true;
  if (!lockIsStale(judged.raw, judged.ageMs, staleMs)) return false;
  const guard = `${path}.break`;
  if (!createOwnerFile(guard, owner)) {
    // Another breaker is at work. Its guard is itself freed only once its owner is provably dead (or uncheckable + old).
    const held = read(guard);
    if (held && lockIsStale(held.raw, held.ageMs, staleMs)) unlinkIfUnchanged(guard, held.raw);
    return false;
  }
  try { return unlinkIfUnchanged(path, judged.raw); }
  finally { unlinkIfUnchanged(guard, JSON.stringify(owner)); }
}

/** Acquire the per-target apply lock (an `O_EXCL` lock file holding `{token,pid,host}`); returns its release function. */
function fileLockAttempt(path: string, staleMs: number) {
  const owner: LockOwner = { token: randomUUID(), pid: process.pid, host: hostname(), acquiredAtMs: Date.now() };
  return () => {
    heldLocks.add(owner.token);
    let acquired = false;
    try {
      // A stale-break race is also contention; let the caller bound the wait.
      for (let i = 0; i < 2; i++) {
        if (createOwnerFile(path, owner)) {
          acquired = true;
          return () => {
            try { unlinkIfUnchanged(path, JSON.stringify(owner)); } catch { /* no longer ours */ }
            finally { heldLocks.delete(owner.token); }
          };
        }
        if (!breakStaleLock(path, staleMs, owner)) break;
      }
    } finally { if (!acquired) heldLocks.delete(owner.token); }
  };
}

const PUBLICATION_DELAYS_MS = [0, 5, 10, 20, 40];

/** Brief bounded wait for other local file writers (distinct lock paths, same stale-owner rules). */
export function tryPublicationLock(path: string): () => void {
  const attempt = fileLockAttempt(path, DEFAULT_LOCK_STALE_MS);
  for (const delay of PUBLICATION_DELAYS_MS) {
    sleepSync(delay);
    const release = attempt();
    if (release) return release;
  }
  throw new Error("Another publication holds the file lock; retry");
}

/** Async publishers let another publisher on this thread finish while they wait. */
export async function waitForPublicationLock(path: string, signal?: AbortSignal): Promise<() => void> {
  const attempt = fileLockAttempt(path, DEFAULT_LOCK_STALE_MS);
  for (const delay of PUBLICATION_DELAYS_MS) {
    if (delay) await delayAsync(delay, undefined, { signal });
    signal?.throwIfAborted();
    const release = attempt();
    if (release) return release;
  }
  throw new Error("Another publication holds the file lock; retry");
}

function acquireApplyLock(dir: string, waitMs: number, staleMs: number): () => void {
  const path = join(dir, APPLY_LOCK_NAME);
  const attempt = fileLockAttempt(path, staleMs);
  const deadline = waitMs > 0 ? Date.now() + waitMs : Infinity;
  for (let delay = 5; ; delay = Math.min(delay * 2, 100)) {
    const release = attempt();
    if (release) return release;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new SkillProposalError("locked", `Another skill apply holds ${path}`);
    sleepSync(Math.min(delay, remaining));
  }
}

async function waitForApplyLock(dir: string, waitMs: number, staleMs: number, signal: AbortSignal): Promise<() => void> {
  const path = join(dir, APPLY_LOCK_NAME), attempt = fileLockAttempt(path, staleMs);
  const deadline = waitMs > 0 ? performance.now() + waitMs : Infinity;
  for (let delay = 5; ; delay = Math.min(delay * 2, 100)) {
    signal.throwIfAborted();
    const release = attempt();
    if (release) return release;
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new SkillProposalError("locked", `Another skill apply holds ${path}`);
    await delayAsync(Math.min(delay, remaining), undefined, { signal });
  }
}

/** A `description_update` must carry exactly the description its content declares, or the reviewed text is not what lands. */
function assertDescriptionRoundTrip(proposal: SkillProposal): void {
  if (proposal.kind !== "description_update") return;
  if (readSkillDescription(proposal.proposedContent) !== proposal.proposedDescription) {
    throw new SkillProposalError("invalid_input", `Skill proposal ${proposal.id}: proposedContent does not declare proposedDescription`);
  }
}

export const AUTO_APPLY_REVIEWER = "steward:auto-apply";
export function hasPitfallIncidents(proposal: SkillProposal, minimum: number, live?: ReadonlySet<string>) {
  const ids = proposal.evidence.evidenceIds;
  return Array.isArray(ids) && new Set(ids.filter(id => typeof id === "string" && (!live || live.has(id)) && /^incident:\S+:[^:\s]+$/u.test(id))).size >= minimum;
}

type ApplyInput = { liveIncidents?: (path: string) => ReadonlySet<string>; minPitfallEvidence?: number; id: string; agentId: string; allowedSources: readonly SkillSource[]; targetDirForNewSkills?: string;
  dryRun?: boolean; nowMs?: number;
  /** How long to wait for another process's apply of the same file (default 30 s; `0` = wait indefinitely). */
  lockWaitMs?: number;
  /**
   * Break a lock whose owner cannot be checked (another host, or an unreadable owner record) once older than this
   * (default 10 min; `0` = never). A same-host lock is broken only when its owner pid is dead, never by age.
   */
  lockStaleMs?: number };

function approvedProposal(db: DatabaseSync, input: ApplyInput): SkillProposal {
  const current = requireProposal(db, input.id, input.agentId);
  if (current.status !== "approved") throw new SkillProposalError("invalid_state", `Skill proposal ${input.id} is ${current.status}, not approved`);
  assertDescriptionRoundTrip(current);
  return current;
}

function targetOf(current: SkillProposal, input: ApplyInput): string {
  if (current.kind !== "new_skill") return confinedTarget(current.skillPath, input.allowedSources);
  if (!input.targetDirForNewSkills?.trim()) throw new SkillProposalError("invalid_input", "new_skill proposals require targetDirForNewSkills");
  return confinedTarget(join(resolve(input.targetDirForNewSkills), current.skillPath), input.allowedSources);
}

/** What an apply would do to the live file right now; throws `conflict` / `target_exists` when it must not. */
function planApply(current: SkillProposal, target: string): { alreadyApplied: boolean; diff: string; mode: number; prior?: Buffer } {
  const live = statSync(target, { throwIfNoEntry: false });
  const bytes = live?.isFile() ? readFileSync(target) : undefined;
  // Crash recovery: an earlier apply wrote exactly these bytes but died before recording that.
  if (bytes && sha256(bytes) === sha256(current.proposedContent)) return { alreadyApplied: true, diff: "", mode: 0o644 };
  if (current.kind === "new_skill") {
    if (live) throw new SkillProposalError("target_exists", `${target} already exists`);
    return { alreadyApplied: false, diff: lineDiff("", current.proposedContent), mode: 0o644 };
  }
  if (!bytes || !live) throw new SkillProposalError("conflict", `${target} no longer exists`);
  if (sha256(bytes) !== current.baseSha256) {
    throw new SkillProposalError("conflict", `${target} changed since the proposal was drafted (base SHA-256 mismatch)`);
  }
  return { alreadyApplied: false, diff: lineDiff(bytes.toString("utf8"), current.proposedContent), mode: live.mode & 0o777, prior: bytes };
}

/**
 * Apply one operator-approved proposal: confine the target to the configured skills sources, then — under a cross-process
 * lock on the target's directory held from the approval re-check through the `applied` receipt — re-read the approval,
 * verify the live file still matches `base_sha256` (or, for `new_skill`, does not exist yet), write it completely (temp +
 * fsync + rename, or an atomic no-clobber link for `new_skill`), fsync the directory, and only then mark it `applied`.
 * Crash-safe: when the live file already holds exactly the proposed bytes (an earlier apply wrote it but died before
 * recording that), the row is marked `applied` without writing. `dryRun` previews the diff without locking, writing or
 * changing state.
 */
function prepareApply(db: DatabaseSync, input: ApplyInput) {
  if (!input.dryRun && db.isTransaction) throw new Error("Skill apply must own its publication transaction");
  if (!hasTable(db)) throw new SkillProposalError("not_found", `Skill proposal ${input.id} not found`);
  const lockWaitMs = input.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS, lockStaleMs = input.lockStaleMs ?? DEFAULT_LOCK_STALE_MS;
  for (const [name, value] of [["lockWaitMs", lockWaitMs], ["lockStaleMs", lockStaleMs]] as const) {
    if (!Number.isSafeInteger(value) || value < 0) throw new SkillProposalError("invalid_input", `${name} must be a non-negative integer`);
  }
  const initial = approvedProposal(db, input);
  let target = targetOf(initial, input);
  if (input.dryRun) {
    const plan = planApply(initial, target);
    return { preview: { status: "preview", proposal: initial, targetPath: target, diff: plan.diff, bytesWritten: 0 } as const };
  }
  if (initial.kind === "new_skill") {
    const created = creatableDirectories(target, input.allowedSources);
    if (created.length) {
      mkdirSync(dirname(target), { recursive: true, mode: 0o755 });
      for (const dir of created) fsyncDirectory(dirname(dir));
      // A symlink swapped in while the directories were created is caught here, before any file is written.
      target = targetOf(initial, input);
    }
  }
  return { target, lockWaitMs, lockStaleMs };
}

export function applyApprovedProposal(db: DatabaseSync, input: ApplyInput): ApplySkillProposalResult {
  const plan = prepareApply(db, input);
  if (plan.preview) return plan.preview;
  const release = acquireApplyLock(dirname(plan.target), plan.lockWaitMs, plan.lockStaleMs);
  try { return applyUnderLock(db, input, plan.target); } finally { release(); }
}

export async function applyApprovedProposalAsync(db: DatabaseSync, input: ApplyInput, signal: AbortSignal): Promise<ApplySkillProposalResult> {
  signal.throwIfAborted();
  const plan = prepareApply(db, input);
  if (plan.preview) return plan.preview;
  const release = await waitForApplyLock(dirname(plan.target), plan.lockWaitMs, plan.lockStaleMs, signal);
  try {
    signal.throwIfAborted();
    return applyUnderLock(db, input, plan.target);
  } finally { release(); }
}

function applyUnderLock(db: DatabaseSync, input: ApplyInput, target: string): ApplySkillProposalResult {
  // Lock order is always file lock, then SQLite write lock, so two appliers can never deadlock on each other.
  const current = approvedProposal(db, input);
  if (current.reviewedBy === AUTO_APPLY_REVIEWER && current.kind === "pitfall_patch" &&
      (!input.liveIncidents || !hasPitfallIncidents(current, input.minPitfallEvidence ?? 2, input.liveIncidents(current.skillPath)))) {
    throw new SkillProposalError("invalid_input", "Insufficient distinct shortfall incidents");
  }
  if (targetOf(current, input) !== target) throw new SkillProposalError("conflict", `Skill proposal ${input.id} target changed during apply`);
  const plan = planApply(current, target);
  const expectedSha = sha256(current.proposedContent);
  const bytesWritten = plan.alreadyApplied ? 0 : Buffer.byteLength(current.proposedContent);
  let installed: string | undefined;
  try {
    if (plan.alreadyApplied) fsyncDirectory(dirname(target)); // the earlier writer may have died before its fsync
    else {
      const onInstall = (identity: string) => { installed = identity; };
      if (current.kind === "new_skill") createFileExclusively(target, current.proposedContent, plan.mode, onInstall);
      else replaceAtomically(target, current.proposedContent, plan.mode, current.baseSha256!, onInstall);
    }
    const applied = immediateTransaction(db, () => {
      const live = db.prepare(`SELECT 1 FROM skill_proposals WHERE id=? AND agent_id=? AND status='approved'
        AND skill_path=? AND kind=? AND proposed_content=? AND base_sha256 IS ? AND updated_at_ms=?`)
        .get(current.id, current.agentId, current.skillPath, current.kind, current.proposedContent, current.baseSha256, current.updatedAtMs);
      if (!live) throw new SkillProposalError("conflict", `Skill proposal ${input.id} changed during apply`);
      return markSkillProposalApplied(db, { id: current.id, agentId: current.agentId, appliedPath: target,
        baseContent: plan.prior?.toString("utf8") ?? null,
        ...(input.nowMs === undefined ? {} : { nowMs: input.nowMs }) });
    });
    return { status: "applied" as const, proposal: applied, targetPath: target, diff: plan.diff, bytesWritten };
  } catch (error) {
    // Restore only our own still-live install, never an independently edited target or a recovered prior install.
    if (installed && targetOf(current, input) === target && fileIdentity(target) === installed &&
      sha256(readFileSync(target)) === expectedSha) {
      if (plan.prior) replaceAtomically(target, plan.prior, plan.mode, expectedSha);
      else { unlinkSync(target); fsyncDirectory(dirname(target)); }
    }
    throw error;
  }
}

export type RevertSkillProposalResult = {
  status: "reverted";
  proposal: SkillProposal;
  targetPath: string;
  action: "restored" | "deleted";
};

type RevertInput = {
  id: string;
  agentId: string;
  allowedSources: readonly SkillSource[];
  reviewedBy?: string;
  note?: string;
  nowMs?: number;
  lockWaitMs?: number;
  lockStaleMs?: number;
};

function prepareRevert(db: DatabaseSync, input: RevertInput) {
  if (db.isTransaction) throw new Error("Skill revert must own its publication transaction");
  if (!hasTable(db)) throw new SkillProposalError("not_found", `Skill proposal ${input.id} not found`);
  const lockWaitMs = input.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS, lockStaleMs = input.lockStaleMs ?? DEFAULT_LOCK_STALE_MS;
  for (const [name, value] of [["lockWaitMs", lockWaitMs], ["lockStaleMs", lockStaleMs]] as const) {
    if (!Number.isSafeInteger(value) || value < 0) throw new SkillProposalError("invalid_input", `${name} must be a non-negative integer`);
  }
  const current = requireProposal(db, input.id, input.agentId);
  if (current.status !== "applied" || !current.appliedPath) {
    throw new SkillProposalError("invalid_state", `Skill proposal ${input.id} is ${current.status}, not applied`);
  }
  if (current.kind !== "new_skill" && current.baseContent === null) {
    throw new SkillProposalError("invalid_state", `Skill proposal ${input.id} has no saved pre-apply base_content snapshot`);
  }
  const target = confinedTarget(current.appliedPath, input.allowedSources);
  return { target, lockWaitMs, lockStaleMs };
}

function revertUnderLock(db: DatabaseSync, input: RevertInput, target: string): RevertSkillProposalResult {
  const current = requireProposal(db, input.id, input.agentId);
  if (current.status !== "applied" || !current.appliedPath) {
    throw new SkillProposalError("invalid_state", `Skill proposal ${input.id} is ${current.status}, not applied`);
  }
  if (confinedTarget(current.appliedPath, input.allowedSources) !== target) {
    throw new SkillProposalError("conflict", `Skill proposal ${input.id} target changed during revert`);
  }
  const live = statSync(target, { throwIfNoEntry: false });
  const bytes = live?.isFile() ? readFileSync(target) : undefined;
  const appliedSha = sha256(current.proposedContent);
  const action: "restored" | "deleted" = current.kind === "new_skill" ? "deleted" : "restored";
  if (action === "restored" && current.baseContent === null) {
    throw new SkillProposalError("invalid_state", `Skill proposal ${input.id} has no saved pre-apply base_content snapshot`);
  }
  // Crash recovery: if an earlier revert already restored/deleted the file before failing its DB write, finish the DB commit.
  const alreadyReverted = action === "deleted"
    ? !live
    : Boolean(bytes && current.baseContent !== null && sha256(bytes) === sha256(current.baseContent));
  if (!alreadyReverted && (!bytes || !live || sha256(bytes) !== appliedSha)) {
    throw new SkillProposalError("conflict", `${target} changed since proposal ${input.id} was applied; refusing to overwrite`);
  }
  const mode = live ? live.mode & 0o777 : 0o644;
  let mutatedDisk = false;
  try {
    if (alreadyReverted) {
      fsyncDirectory(dirname(target));
    } else if (action === "deleted") {
      unlinkSync(target);
      fsyncDirectory(dirname(target));
      mutatedDisk = true;
    } else {
      replaceAtomically(target, current.baseContent!, mode, appliedSha);
      mutatedDisk = true;
    }
    const nowMs = requireNow(input.nowMs);
    const updated = immediateTransaction(db, () => {
      db.prepare(`UPDATE skill_proposals SET status='rejected', reviewed_at_ms=?, reviewed_by=COALESCE(?, reviewed_by),
        review_note=?, updated_at_ms=? WHERE id=? AND agent_id=? AND status='applied'`)
        .run(nowMs, optionalText(input.reviewedBy) ?? "steward:revert", optionalText(input.note) ?? "reverted applied proposal",
          nowMs, current.id, current.agentId);
      return requireProposal(db, current.id, current.agentId);
    });
    return { status: "reverted", proposal: updated, targetPath: target, action };
  } catch (error) {
    // Roll back our own disk change if the DB commit failed so file and row stay consistent.
    if (mutatedDisk && bytes) {
      try {
        if (action === "deleted") createFileExclusively(target, current.proposedContent, mode);
        else replaceAtomically(target, bytes, mode, sha256(current.baseContent!));
      } catch {
        // Crash recovery on the next revert will reconcile if rollback also fails.
      }
    }
    throw error;
  }
}

/** Revert an `applied` proposal back to its saved `base_content` snapshot (or delete a `new_skill` file). */
export function revertAppliedProposal(db: DatabaseSync, input: RevertInput): RevertSkillProposalResult {
  const plan = prepareRevert(db, input);
  const release = acquireApplyLock(dirname(plan.target), plan.lockWaitMs, plan.lockStaleMs);
  try { return revertUnderLock(db, input, plan.target); } finally { release(); }
}

/** Async, abortable variant of {@link revertAppliedProposal}. */
export async function revertAppliedProposalAsync(db: DatabaseSync, input: RevertInput, signal: AbortSignal): Promise<RevertSkillProposalResult> {
  signal.throwIfAborted();
  const plan = prepareRevert(db, input);
  const release = await waitForApplyLock(dirname(plan.target), plan.lockWaitMs, plan.lockStaleMs, signal);
  try {
    signal.throwIfAborted();
    return revertUnderLock(db, input, plan.target);
  } finally { release(); }
}

/* ───────────────────────────── Reads ───────────────────────────── */

const asList = <T>(value: T | readonly T[] | undefined): readonly T[] | undefined =>
  value === undefined ? undefined : Array.isArray(value) ? value as readonly T[] : [value as T];

/** Newest first. Missing table → `[]`; never creates anything. */
export function listSkillProposals(db: DatabaseSync, filter: SkillProposalFilter): SkillProposal[] {
  if (!hasTable(db)) return [];
  const limit = filter.limit ?? 0;
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError("limit must be a non-negative integer");
  const where = ["agent_id=?"], params: (string | number)[] = [filter.agentId];
  for (const [column, values] of [["status", asList(filter.status)], ["kind", asList(filter.kind)]] as const) {
    if (!values) continue;
    if (!values.length) return [];
    where.push(`${column} IN (${values.map(() => "?").join(",")})`);
    params.push(...values);
  }
  if (filter.skillName !== undefined) { where.push("skill_name=?"); params.push(filter.skillName); }
  const sql = `SELECT * FROM skill_proposals WHERE ${where.join(" AND ")} ORDER BY created_at_ms DESC, id${limit ? " LIMIT ?" : ""}`;
  return db.prepare(sql).all(...params, ...(limit ? [limit] : [])).map(proposal);
}

export function getSkillProposal(db: DatabaseSync, id: string, agentId: string): SkillProposal | undefined {
  if (!hasTable(db)) return undefined;
  const row = db.prepare("SELECT * FROM skill_proposals WHERE id=? AND agent_id=?").get(id, agentId);
  return row ? proposal(row) : undefined;
}

export function summarizeSkillProposals(db: DatabaseSync, agentId: string): SkillProposalsSummary {
  const summary: SkillProposalsSummary = {
    total: 0, oldestPendingAtMs: null,
    byStatus: Object.fromEntries(SKILL_PROPOSAL_STATUSES.map(status => [status, 0])) as Record<SkillProposalStatus, number>,
    byKind: Object.fromEntries(SKILL_PROPOSAL_KINDS.map(kind => [kind, 0])) as Record<SkillProposalKind, number>,
  };
  if (!hasTable(db)) return summary;
  for (const row of db.prepare("SELECT status, kind, COUNT(*) AS n FROM skill_proposals WHERE agent_id=? GROUP BY status, kind").all(agentId)) {
    const n = Number(row.n);
    summary.total += n;
    const status = row.status as SkillProposalStatus, kind = row.kind as SkillProposalKind;
    if (status in summary.byStatus) summary.byStatus[status] += n;
    if (kind in summary.byKind) summary.byKind[kind] += n;
  }
  const oldest = db.prepare("SELECT MIN(created_at_ms) AS at FROM skill_proposals WHERE agent_id=? AND status='pending'").get(agentId)?.at;
  summary.oldestPendingAtMs = oldest === null || oldest === undefined ? null : Number(oldest);
  return summary;
}

/** Open `path` read-only (never creating it), run `fn`, close. A missing file yields `fallback`. */
export function withReadOnlySkillProposals<T>(path: string, fallback: T, fn: (db: DatabaseSync) => T): T {
  return withReadOnlyMemoryDb(path, fallback, fn, { queryOnly: true });
}

/* ───────────────────────────── SKILL.md text helpers ───────────────────────────── */

/** Same frontmatter framing as the skills catalog (`manager.ts`): `---` line, YAML lines, `---` line. */
const FRONTMATTER = /^(---[ \t]*\r?\n)((?:[^\n]*\n)*?)(---[ \t]*(?:\r?\n|$))/u;
const BOM = "﻿";
const DESCRIPTION_LINE = /^description[ \t]*:/u;

/** `[bom, rest]`: a leading UTF-8 BOM is carried through every rewrite untouched. */
const splitBom = (content: string): [string, string] => content.startsWith(BOM) ? [BOM, content.slice(1)] : ["", content];
const eolOf = (content: string) => content.includes("\r\n") ? "\r\n" : "\n";
/** Parsed exactly like the skills catalog does (`failsafe`: every scalar is a string, so routing reads what it sees). */
const parseFrontmatter = (source: string) => parseDocument(source, { schema: "failsafe" });

/** The top-level `description` pair of a parsed frontmatter document (quoted or plain key, block or flow map). */
function descriptionPair(document: Document) {
  const contents = document.contents;
  if (!isMap(contents)) return undefined;
  return contents.items.find(pair => isScalar(pair.key) && pair.key.value === "description");
}

function scalarText(document: Document): string | undefined {
  const value = descriptionPair(document)?.value;
  return isScalar(value) && typeof value.value === "string" ? value.value.trim() : undefined;
}

/**
 * The frontmatter `description` (plain, quoted or block scalar), or `undefined` when absent. Parsed with the same `yaml`
 * package and schema as the skills catalog; like the catalog, frontmatter that is not valid YAML (an unquoted `: ` in a
 * legacy description) falls back to the raw `description:` line.
 */
export function readSkillDescription(content: string): string | undefined {
  const match = FRONTMATTER.exec(splitBom(content)[1]);
  if (!match) return undefined;
  const document = parseFrontmatter(match[2]!);
  const text = scalarText(document);
  if (text !== undefined || !document.errors.length) return text;
  return /^description:[ \t]*(.+)$/mu.exec(match[2]!)?.[1]?.trim() || undefined;
}

/** Legacy fallback for frontmatter the YAML parser rejects: one past the last line of the scalar at `lines[index]`. */
function scalarEnd(lines: readonly string[], index: number): number {
  let end = index + 1;
  for (let i = index + 1; i < lines.length; i++) {
    if (/^\s+\S/u.test(lines[i]!)) end = i + 1;
    else if (lines[i]!.trim()) break;
  }
  return end;
}

/** Rewrite the description inside frontmatter `source` (the text between the `---` lines, including its last newline). */
function rewriteFrontmatter(source: string, value: string, newline: string): string {
  const document = parseFrontmatter(source);
  const pair = document.errors.length ? undefined : descriptionPair(document);
  const range = isNode(pair?.value) ? pair.value.range ?? undefined : undefined;
  if (pair && range) {
    // Exact source span of the value node: the key (however quoted), comments and every other byte stay put.
    const [start, end] = range;
    const replaced = source.slice(start, end);
    const lineBreak = replaced.endsWith("\r\n") ? "\r\n" : replaced.endsWith("\n") ? "\n" : ""; // a block scalar owns its last newline
    const gap = start > 0 && source[start - 1] === ":" ? " " : "";
    return `${source.slice(0, start)}${gap}${value}${lineBreak}${source.slice(end)}`;
  }
  if (!document.errors.length && document.contents !== null && !isMap(document.contents)) {
    throw new SkillProposalError("invalid_input", "SKILL.md frontmatter is not a mapping");
  }
  if (!document.errors.length && isMap(document.contents) && document.contents.flow) {
    // A flow map (`{name: x}`) gains the key through the AST; the round-trip check below validates the result.
    document.set("description", value === "" ? "" : JSON.parse(value) as string);
    return document.toString();
  }
  // No description yet, or legacy frontmatter the parser rejects: line-based replace (or append) of the `description` key.
  const lines = source.split(/\r?\n/u);
  if (lines.at(-1) === "") lines.pop();
  const line = `description: ${value}`;
  const index = lines.findIndex(text => DESCRIPTION_LINE.test(text));
  if (index < 0) lines.push(line);
  else lines.splice(index, scalarEnd(lines, index) - index, line);
  return lines.length ? `${lines.join(newline)}${newline}` : "";
}

/**
 * Replace (or add) the frontmatter `description`, leaving every other byte intact: a UTF-8 BOM and the file's line endings
 * are preserved, and the value node's exact YAML source range is replaced (quoted keys, indented or flow maps, block
 * scalars with blank lines). The value is written as a JSON string, which is a valid YAML double-quoted scalar. A file
 * without frontmatter gains one. Throws `invalid_input` unless the rewritten frontmatter parses without any YAML error
 * (e.g. `DUPLICATE_KEY`), every other key parses exactly as before, and its `description` is exactly the
 * (whitespace-normalized) proposed one.
 */
export function replaceSkillDescription(content: string, description: string, name?: string): string {
  const proposed = description.replace(/\s+/gu, " ").trim();
  const value = JSON.stringify(proposed);
  const [bom, body] = splitBom(content);
  const match = FRONTMATTER.exec(body);
  let updated: string, before: string | undefined, after: string;
  if (!match) {
    const eol = eolOf(body);
    after = [...(name ? [`name: ${JSON.stringify(name)}`] : []), `description: ${value}`].join(eol) + eol;
    updated = `${bom}---${eol}${after}---${eol}${eol}${body}`;
  } else {
    const newline = match[1]!.endsWith("\r\n") ? "\r\n" : "\n";
    before = match[2]!;
    after = rewriteFrontmatter(before, value, newline);
    updated = `${bom}${match[1]}${after}${match[3]}${body.slice(match[0].length)}`;
  }
  const document = parseFrontmatter(after);
  const fail = (why: string) => { throw new SkillProposalError("invalid_input", `Rewritten SKILL.md frontmatter ${why}`); };
  if (document.errors.length) fail(`is not valid YAML (${document.errors.map(error => error.code).join(", ")})`);
  if (scalarText(document) !== proposed || readSkillDescription(updated) !== proposed) fail("does not read back as the proposed description");
  if (before !== undefined) {
    const original = parseFrontmatter(before);
    if (!original.errors.length) {
      const others = (doc: Document) => {
        const data = doc.toJS() as unknown;
        if (!data || typeof data !== "object" || Array.isArray(data)) return {};
        const { description: _ignored, ...rest } = data as Record<string, unknown>;
        return rest;
      };
      if (JSON.stringify(others(original)) !== JSON.stringify(others(document))) fail("changed keys other than description");
    }
  }
  return updated;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/u;
/** CommonMark ATX `## Pitfalls` (≤ 3 spaces of indent: 4 is an indented code block), optional closing `#`s. */
const PITFALLS_HEADING = /^ {0,3}##[ \t]+pitfalls(?:[ \t]+#+)?[ \t]*$/iu;
const PITFALLS_SETEXT_TEXT = /^ {0,3}pitfalls[ \t]*$/iu;
/** Any level-1/2 ATX heading (including an empty `##`). */
const SECTION_HEADING = /^ {0,3}#{1,2}(?:[ \t]|$)/u;
const SETEXT_H1 = /^ {0,3}=+[ \t]*$/u;
const SETEXT_H2 = /^ {0,3}-+[ \t]*$/u;
/** Lines that can never be setext heading text: blank, ATX headings, list items, block quotes, indented code. */
const NOT_PARAGRAPH = /^(?:\s*$| {0,3}(?:#{1,6}(?:[ \t]|$)|[-+*][ \t]|\d{1,9}[.)][ \t]|>)| {4}|\t)/u;

/** Which lines are inside (or delimit) a fenced code block, and the fence still open at the end of the file, if any. */
function fencedLines(lines: readonly string[]): { fenced: boolean[]; open?: { at: number; marker: string } } {
  const fenced: boolean[] = [];
  let open: { at: number; marker: string } | undefined;
  lines.forEach((line, at) => {
    const match = FENCE.exec(line);
    if (open) {
      fenced.push(true);
      if (match && match[1]![0] === open.marker[0] && match[1]!.length >= open.marker.length && !match[2]!.trim()) open = undefined;
    } else if (match && !(match[1]![0] === "`" && match[2]!.includes("`"))) {
      open = { at, marker: match[1]! };
      fenced.push(true);
    } else fenced.push(false);
  });
  return { fenced, ...(open ? { open } : {}) };
}

/** How many leading rows (`\n`-terminated lines) the YAML frontmatter block occupies, its closing `---` included; 0 if none. */
function frontmatterRows(content: string): number {
  const match = FRONTMATTER.exec(splitBom(content)[1]);
  if (!match) return 0;
  const block = match[0];
  return (block.match(/\n/gu)?.length ?? 0) + (block.endsWith("\n") ? 0 : 1);
}

/** `lines[i]` is setext heading text underlined (`===` = h1, `---` = h2) by `lines[i + 1]`, outside any fence. */
const setextAt = (lines: readonly string[], fenced: readonly boolean[], i: number) =>
  i + 1 < lines.length && !fenced[i] && !fenced[i + 1] && !NOT_PARAGRAPH.test(lines[i]!) &&
  (SETEXT_H1.test(lines[i + 1]!) || SETEXT_H2.test(lines[i + 1]!));

function pitfallSection(content: string) {
  // Each element keeps its own terminator, so untouched lines stay byte-for-byte identical.
  const rows = content.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
  const lines = rows.map(row => row.replace(/\r?\n$/u, ""));
  // Markdown starts strictly AFTER the YAML frontmatter's closing `---`: a `# comment` (or a ``` inside a block scalar)
  // up there is YAML, never a heading or a fence, so frontmatter rows are masked out of every scan below.
  const frontmatter = frontmatterRows(content);
  const scanned = fencedLines(lines.slice(frontmatter));
  const fenced = [...Array.from({ length: frontmatter }, () => true), ...scanned.fenced];
  const open = scanned.open && { ...scanned.open, at: scanned.open.at + frontmatter };
  let bodyStart = -1;
  for (let i = 0; i < lines.length && bodyStart < 0; i++) {
    if (fenced[i]) continue;
    if (PITFALLS_HEADING.test(lines[i]!)) bodyStart = i + 1;
    else if (PITFALLS_SETEXT_TEXT.test(lines[i]!) && setextAt(lines, fenced, i) && SETEXT_H2.test(lines[i + 1]!)) bodyStart = i + 2;
  }
  if (bodyStart < 0) return { rows, lines, fenced, open, bodyStart, end: 0 };
  let end = bodyStart;
  while (end < lines.length && (fenced[end] || !(SECTION_HEADING.test(lines[end]!) || setextAt(lines, fenced, end)))) end++;
  // A fence left open inside the section swallows the rest of the file: insert before it.
  if (open && open.at >= bodyStart && open.at < end) end = open.at;
  return { rows, lines, fenced, open, bodyStart, end };
}

/** Compare only real bullets in the section where patches land. */
export function existingSkillPitfalls(content: string): Set<string> {
  const { lines, fenced, bodyStart, end } = pitfallSection(content);
  const bullets = new Set<string>();
  if (bodyStart < 0) return bullets;
  for (let i = bodyStart; i < end; i++) {
    const bullet = !fenced[i] && /^ {0,3}[-+*]\s+(.+)$/u.exec(lines[i]!);
    if (bullet) bullets.add(bullet[1]!.trim().replace(/\s+/gu, " ").toLowerCase());
  }
  return bullets;
}

/**
 * Append bullets under the file's `## Pitfalls` section (created at the end when missing). Existing text is untouched,
 * the file's line endings are kept, and section detection follows CommonMark: a heading needs at most 3 spaces of indent
 * (4 = indented code), headings inside fenced code (``` / ~~~) are ignored, and the section ends at the next level-1/2
 * ATX heading or setext (`===` / `---` underlined) heading, so a bullet never lands inside code or the next section.
 */
export function appendSkillPitfalls(content: string, bullets: readonly string[]): string {
  const items = bullets.map(bullet => bullet.replace(/\s+/gu, " ").trim()).filter(Boolean).map(bullet => `- ${bullet}`);
  if (!items.length) return content;
  const eol = eolOf(content);
  const { rows, lines, open, bodyStart, end } = pitfallSection(content);
  if (bodyStart < 0) {
    // An unclosed fence runs to the end of the file: close it first so the new section is never code.
    const body = `${content.replace(/\s+$/u, "")}${open ? `${eol}${open.marker}` : ""}`;
    return `${body}${eol}${eol}## Pitfalls${eol}${eol}${items.join(eol)}${eol}`;
  }
  let insert = end;
  while (insert > bodyStart && lines[insert - 1]!.trim() === "") insert--;
  const before = rows.slice(0, insert), after = rows.slice(insert);
  if (before.length && !before.at(-1)!.endsWith("\n")) before[before.length - 1] += eol;
  const spacer = insert === bodyStart ? [eol] : [];
  const added = items.map((item, i) => i === items.length - 1 && !after.length && !content.endsWith("\n") ? item : `${item}${eol}`);
  return [...before, ...spacer, ...added, ...after].join("");
}
