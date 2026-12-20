import { createHash } from "node:crypto";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { abortable } from "./abortable.js";
import type { CurationStore, MaintenanceStatus, MaintenanceTask, TemporalBasis } from "./curation.js";
import { DEFAULTS } from "./defaults.js";
import { redactSecrets } from "./expectations-store.js";
import type { QualityCursor } from "./quality-audit.js";
import {
  claimStewardRun, createStewardFence, isStrikeableScheduledFailure, mergeCompletionUsage, releaseScheduledAttempt, scheduledRetryDueAt,
} from "./steward-pass.js";
import { isProviderWideFailure, type StewardErrorCode, type StewardRunner, type StewardUsage } from "./steward-runner.js";
import type { WorkClaim, WorkStore } from "./work-store.js";

// Loaded by plain-Node workers and OODA: keep this module free of `openclaw`.

export const MAINTENANCE_KIND = "steward_maintenance";

export const MAINTENANCE_DEFAULTS = {
  intervalMinutes: 360,
  /** Maximum pending maintenance tasks processed per pass (`0` = unlimited). */
  maxTasksPerRun: 0,
  /** Deterministic failures on unchanged model input before deferral (`0` = unlimited). */
  maxTaskAttempts: 3,
  /** Maximum document characters sent to the model per task (`0` = unlimited). */
  maxContextChars: 8000,
  /** Per model call timeout in ms (`0` = unlimited). */
  timeoutMs: 0,
  /** Run incremental `quality_audit` pages before draining `maintenance_tasks` when `qualityAudit.enabled` + decision key exist. */
  autoAuditQuality: true,
  /** Maximum `quality_audit` pages scanned per pass (`0` = until cursor exhausted). */
  auditMaxPagesPerRun: 5,
} as const;

const MINUTE_MS = 60_000;

const WATERMARK = Type.Object({
  schemaVersion: Type.Literal(1),
  auditCursor: Type.Optional(Type.Object({
    documentId: Type.Integer({ minimum: 0 }),
    seq: Type.Integer({ minimum: 0 }),
  }, { additionalProperties: false })),
  systemicInvalidSignature: Type.Optional(Type.String()),
}, { additionalProperties: false });
type MaintenanceWatermark = Static<typeof WATERMARK>;

const AMBIGUOUS_TIME_SCHEMA = Type.Object({
  decision: Type.Union([Type.Literal("resolve"), Type.Literal("irrelevant"), Type.Literal("defer")]),
  note: Type.String({ minLength: 1, maxLength: 500 }),
  scope: Type.Optional(Type.Union([Type.Literal("chunk"), Type.Literal("document")])),
  eventTime: Type.Optional(Type.String()),
  basis: Type.Optional(Type.Union([
    Type.Literal("path"),
    Type.Literal("frontmatter"),
    Type.Literal("session"),
    Type.Literal("agent_verified"),
  ])),
  evidence: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
}, { additionalProperties: false });
// Both schemas require decision and note. Only event-time tasks can supply the optional annotation fields.
type MaintenanceVerdict = Static<typeof AMBIGUOUS_TIME_SCHEMA>;

const TRIAGE_VERDICT_SCHEMA = Type.Object({
  decision: Type.Union([Type.Literal("resolve"), Type.Literal("irrelevant"), Type.Literal("defer")]),
  note: Type.String({ minLength: 1, maxLength: 500 }),
}, { additionalProperties: false });

type MaintenanceTaskWithPresence = MaintenanceTask & {
  indexPresence?: "present_in_index" | "not_present_in_index";
};

export type MaintenanceMemoryManager = {
  listMaintenanceTasks(params?: { status?: MaintenanceStatus; limit?: number; offset?: number }): Promise<MaintenanceTaskWithPresence[]>;
  recordMaintenanceTaskFailure?: CurationStore["recordTaskFailure"];
  updateMaintenanceTask(params: {
    id: string;
    status: Exclude<MaintenanceStatus, "pending">;
    note?: string;
    annotation?: {
      scope: "chunk" | "document";
      eventTime: string;
      basis: TemporalBasis;
      evidence: string;
    };
  }): MaintenanceTask | undefined;
  readFile(params: { relPath: string; from?: number; lines?: number; signal?: AbortSignal }): Promise<{ status?: string; text: string; path: string }>;
  auditQuality?(params: {
    corpora: readonly string[];
    apiKey: string;
    endpoint?: string;
    model?: string;
    timeoutMs: number;
    minNoise: number;
    limit?: number;
    after?: QualityCursor;
    signal: AbortSignal;
  }): Promise<{ status: string; done?: boolean; next?: QualityCursor; flagged?: number }>;
};

type MaintenanceQualityAuditConfig = {
  enabled: boolean;
  corpora: readonly string[];
  minNoise: number;
  apiKey: string;
  endpoint?: string;
  model?: string;
  timeoutMs: number;
};

export type StewardMaintenancePassOptions = {
  agentId: string;
  owner: string;
  workStore: WorkStore;
  manager: MaintenanceMemoryManager;
  runner?: Pick<StewardRunner, "complete">;
  qualityAudit?: MaintenanceQualityAuditConfig;
  intervalMinutes?: number;
  maxTasksPerRun?: number;
  maxTaskAttempts?: number;
  maxContextChars?: number;
  timeoutMs?: number;
  /** Optional model fingerprint included in failure inputRevision so switching models resets failure counts. */
  modelId?: string;
  /** Stop model calls after this many provider failures or timeouts without a success (`0` = unlimited). */
  maxConsecutiveFailures?: number;
  /** Cooperative wall-clock budget for this pass in minutes (`0` = unlimited). */
  maxPassMinutes?: number;
  autoAuditQuality?: boolean;
  auditMaxPagesPerRun?: number;
  leaseMs?: number;
  heartbeatMs?: number;
  ignoreDueAt?: boolean;
  now?: () => number;
  signal?: AbortSignal;
};

export type StewardMaintenancePassResult = {
  status: "ok" | "not_due" | "already_running" | "failed" | "aborted" | "unavailable";
  auditedPages: number;
  tasksExamined: number;
  resolved: number;
  irrelevant: number;
  deferred: number;
  annotationsWritten: number;
  modelCalls: number;
  errors: string[];
  nextDueAt?: number;
  usage?: StewardUsage;
  reason?: string;
};

function clipText(text: string, maxChars: number): string {
  const clean = redactSecrets(text);
  if (maxChars <= 0 || clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars)}\n...[truncated ${clean.length - maxChars} chars]`;
}

function parseQualityDetail(detail: string | null | undefined): { from?: number; to?: number; excerpt?: string; triage?: string } {
  if (!detail) return {};
  try {
    const parsed = JSON.parse(detail) as Record<string, unknown>;
    return {
      from: typeof parsed.from === "number" && Number.isSafeInteger(parsed.from) && parsed.from >= 1 ? parsed.from : undefined,
      to: typeof parsed.to === "number" && Number.isSafeInteger(parsed.to) && parsed.to >= 1 ? parsed.to : undefined,
      excerpt: typeof parsed.excerpt === "string" ? parsed.excerpt : undefined,
      triage: typeof parsed.triage === "string" ? parsed.triage : undefined,
    };
  } catch {
    return {};
  }
}

function statusFromDecision(decision: "resolve" | "irrelevant" | "defer"): Exclude<MaintenanceStatus, "pending"> {
  if (decision === "resolve") return "resolved";
  if (decision === "irrelevant") return "irrelevant";
  return "deferred";
}

function sanitizeNote(note: string, fallback: string): string {
  const trimmed = redactSecrets(note).trim();
  if (!trimmed) return fallback;
  return trimmed.length > 500 ? `${trimmed.slice(0, 497)}...` : trimmed;
}

const AMBIGUOUS_TIME_SYSTEM = `You are a background memory curator resolving an ambiguous_event_time maintenance task.
Inspect the document path, metadata/frontmatter, and content excerpt.
- Return decision="resolve" ONLY when there is concrete, grounded evidence of when the events described occurred (ISO 8601 eventTime, basis, and exact short evidence quote <= 500 chars).
- Return decision="irrelevant" when the document is timeless/evergreen reference material (e.g., guidelines, playbooks, glossaries, static profiles) that has no meaningful event date.
- Return decision="defer" ONLY if it clearly describes dated events whose date cannot be determined from the available text.
Never invent or guess a date.`;

const DUPLICATE_SYSTEM = `You are a background memory curator triaging an exact_duplicate maintenance task.
You cannot edit source Markdown; you are classifying the maintenance inbox item:
- Return decision="irrelevant" if the repeated text is intentional boilerplate, template headers, standard section structure, or benign recurring formatting.
- Return decision="resolve" if the repetition is genuine accidental duplication worth recording in the resolution note (state briefly what repeats and where).
- Return decision="defer" only if context is insufficient to tell.`;

const QUALITY_REVIEW_SYSTEM = `You are a background memory curator triaging a quality_review maintenance task.
Never assume you should edit or delete source files or session projections; your job is to classify the flagged chunk accurately:
- Return decision="irrelevant" if the flagged excerpt is legitimate structured data (JSON/YAML/code/logs/config), intentional formatting, or a false positive.
- Return decision="resolve" with a concise diagnostic note if it is confirmed ingestion noise, double-encoded message text, or empty scaffolding (note whether it's harmless noise vs an upstream ingestion quirk).
- Return decision="defer" only when context is genuinely insufficient to classify.`;

export async function runStewardMaintenancePass(options: StewardMaintenancePassOptions): Promise<StewardMaintenancePassResult> {
  const {
    agentId,
    workStore,
    manager,
    runner,
    qualityAudit,
    intervalMinutes = MAINTENANCE_DEFAULTS.intervalMinutes,
    maxTasksPerRun = MAINTENANCE_DEFAULTS.maxTasksPerRun,
    maxTaskAttempts = MAINTENANCE_DEFAULTS.maxTaskAttempts,
    maxContextChars = MAINTENANCE_DEFAULTS.maxContextChars,
    timeoutMs = MAINTENANCE_DEFAULTS.timeoutMs,
    autoAuditQuality = MAINTENANCE_DEFAULTS.autoAuditQuality,
    auditMaxPagesPerRun = MAINTENANCE_DEFAULTS.auditMaxPagesPerRun,
    leaseMs = DEFAULTS.steward.leaseMs,
    heartbeatMs = Math.max(1, Math.floor(leaseMs / 3)),
    now = Date.now,
  } = options;

  for (const [name, value, min] of [
    ["intervalMinutes", intervalMinutes, 1],
    ["maxTasksPerRun", maxTasksPerRun, 0],
    ["maxTaskAttempts", maxTaskAttempts, 0],
    ["maxContextChars", maxContextChars, 0],
    ["timeoutMs", timeoutMs, 0],
    ["auditMaxPagesPerRun", auditMaxPagesPerRun, 0],
    ["leaseMs", leaseMs, 1],
    ["heartbeatMs", heartbeatMs, 1],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < min) throw new RangeError(`${name} must be an integer >= ${min}`);
  }
  if (heartbeatMs > leaseMs) throw new RangeError("heartbeatMs must not exceed leaseMs");

  let auditedPages = 0;
  let tasksExamined = 0;
  let resolved = 0;
  let irrelevant = 0;
  let deferred = 0;
  let annotationsWritten = 0;
  let modelCalls = 0;
  let nextDueAt: number | undefined;
  let usage: StewardUsage | undefined;
  const errors: string[] = [];

  const makeResult = (
    status: StewardMaintenancePassResult["status"],
    reason?: string,
  ): StewardMaintenancePassResult => ({
    status,
    auditedPages,
    tasksExamined,
    resolved,
    irrelevant,
    deferred,
    annotationsWritten,
    modelCalls,
    errors: [...errors],
    ...(nextDueAt === undefined ? {} : { nextDueAt }),
    ...(usage ? { usage } : {}),
    ...(reason ? { reason } : {}),
  });

  if (options.signal?.aborted) return makeResult("aborted");

  const startedAt = now();
  const intervalMs = intervalMinutes * MINUTE_MS;
  const targetDueAt = startedAt + intervalMs;
  const key = { kind: MAINTENANCE_KIND, scope: agentId, mode: "run" } as const;
  let claim: WorkClaim | undefined;
  const fence = createStewardFence(workStore, { signal: options.signal, leaseMs, heartbeatMs, now });
  const { signal } = fence;

  try {
    const run = claimStewardRun(workStore, key, {
      owner: options.owner,
      leaseMs,
      now: startedAt,
      ignoreDueAt: options.ignoreDueAt,
    });
    if (!run.claim) {
      nextDueAt = run.dueAt;
      return makeResult(run.status);
    }
    const held = claim = run.claim;
    const priorStrikes = workStore.get(held.kind, held.scope)?.strikes ?? 0;
    fence.startHeartbeat(held);

    const prior: unknown = held.artifactJson === null ? undefined : JSON.parse(held.artifactJson);
    const priorWatermark = prior !== undefined && Value.Check(WATERMARK, prior) ? prior : undefined;
    let auditCursor: QualityCursor | undefined = priorWatermark?.auditCursor;
    const priorSystemicInvalidSignature = priorWatermark?.systemicInvalidSignature;
    let nextSystemicInvalidSignature: string | undefined = priorSystemicInvalidSignature;

    // Phase 1: Incremental quality_audit discovery (when enabled and decision credentials exist).
    if (autoAuditQuality && manager.auditQuality && qualityAudit?.enabled && qualityAudit.apiKey) {
      let pagesRemaining = auditMaxPagesPerRun > 0 ? auditMaxPagesPerRun : Infinity;
      while (pagesRemaining > 0 && !signal.aborted) {
        try {
          const page = await abortable(manager.auditQuality({
            corpora: qualityAudit.corpora,
            apiKey: qualityAudit.apiKey,
            ...(qualityAudit.endpoint ? { endpoint: qualityAudit.endpoint } : {}),
            ...(qualityAudit.model ? { model: qualityAudit.model } : {}),
            timeoutMs: qualityAudit.timeoutMs,
            minNoise: qualityAudit.minNoise,
            ...(auditCursor ? { after: auditCursor } : {}),
            signal,
          }), signal);
          if (page.status !== "ok" && page.status !== "partial") {
            if (page.status !== "busy") errors.push(`quality_audit:${page.status}`);
            break;
          }
          auditedPages += 1;
          pagesRemaining -= 1;
          if (page.done) {
            auditCursor = undefined;
            break;
          }
          if (page.next) auditCursor = page.next;
          if (page.status === "partial" || !page.next) break;
        } catch (error) {
          signal.throwIfAborted();
          errors.push(`quality_audit:${redactSecrets(error instanceof Error ? error.message : String(error))}`);
          break;
        }
      }
    }

    // Phase 2: Drain pending maintenance_tasks (deterministic stale cleanup + model-backed triage/dating).
    const tasks = await abortable(manager.listMaintenanceTasks({ status: "pending", limit: maxTasksPerRun }), signal);
    let breakerTrip: StewardErrorCode | undefined;
    let breakerStrikeable = false;
    let consecutiveProviderFailures = 0;
    let consecutiveInvalidOutput = 0;
    let succeededCalls = 0;
    let strikeableStreak = false;
    const pendingInvalidFailures: Array<{ id: string; inputRevision: string; note: string }> = [];
    const flushInvalidFailures = () => {
      for (const item of pendingInvalidFailures) {
        const failure = manager.recordMaintenanceTaskFailure?.({
          id: item.id, inputRevision: item.inputRevision, maxAttempts: maxTaskAttempts, note: item.note,
        });
        if (failure?.deferred) deferred += 1;
      }
      pendingInvalidFailures.length = 0;
    };
    const maxConsecutiveFailures = Math.max(0, options.maxConsecutiveFailures ?? DEFAULTS.steward.provider.maxConsecutiveFailures);
    const maxPassMs = Math.max(0, options.maxPassMinutes ?? DEFAULTS.steward.maxPassMinutes) * MINUTE_MS;

    for (const task of tasks) {
      signal.throwIfAborted();
      tasksExamined += 1;

      if (task.indexPresence === "not_present_in_index") {
        const status = task.type === "quality_review" ? "resolved" : "irrelevant";
        manager.updateMaintenanceTask({
          id: task.id,
          status,
          note: "auto-resolved: source chunk is no longer present in the index",
        });
        if (status === "resolved") resolved += 1;
        else irrelevant += 1;
        continue;
      }

      if (!runner || breakerTrip || (maxPassMs > 0 && modelCalls > 0 && now() - startedAt >= maxPassMs)) continue;

      const detailMeta = task.type === "quality_review" ? parseQualityDetail(task.detail) : {};
      const virtualPath = `qmd://${task.collection}/${task.path}`;
      const fromLine = detailMeta.from ? Math.max(1, detailMeta.from - 15) : 1;
      const readLines = maxContextChars === 0
        ? undefined
        : (detailMeta.from && detailMeta.to ? Math.max(60, (detailMeta.to - detailMeta.from) + 40) : 120);

      let readResult: { status?: string; text: string; path: string };
      try {
        readResult = await abortable(manager.readFile({
          relPath: virtualPath,
          from: fromLine,
          ...(readLines === undefined ? {} : { lines: readLines }),
          signal,
        }), signal);
      } catch (error) {
        signal.throwIfAborted();
        errors.push(`read:${task.id}:${redactSecrets(error instanceof Error ? error.message : String(error))}`);
        continue;
      }

      if (readResult.status !== undefined && readResult.status !== "ok") {
        // Never permanently close a task on a read miss: config drift, transient realpath errors, or index rebuilds can
        // return not_found for live data. Only authoritative `indexPresence === "not_present_in_index"` auto-closes.
        errors.push(readResult.status === "not_found" ? `read_not_found:${task.id}` : `read_error:${task.id}`);
        continue;
      }

      const excerpt = clipText(readResult.text || detailMeta.excerpt || "", maxContextChars);
      const taskHeader = [
        `Task ID: ${task.id}`,
        `Type: ${task.type}`,
        `Corpus: ${task.corpus}`,
        `Collection: ${task.collection}`,
        `Path: ${task.path}`,
        `Reason: ${task.reason}`,
        task.detail ? `Detail: ${clipText(task.detail, maxContextChars)}` : undefined,
        `\nDocument excerpt (${virtualPath}, starting at line ${fromLine}):\n${excerpt}`,
      ].filter(Boolean).join("\n");

      const schema = task.type === "ambiguous_event_time" ? AMBIGUOUS_TIME_SCHEMA : TRIAGE_VERDICT_SCHEMA;
      const systemPrompt = task.type === "ambiguous_event_time" ? AMBIGUOUS_TIME_SYSTEM
        : task.type === "exact_duplicate" ? DUPLICATE_SYSTEM : QUALITY_REVIEW_SYSTEM;
      const completion = await abortable(runner.complete<MaintenanceVerdict>({
        purpose: `${MAINTENANCE_KIND}:${task.type}`,
        schema,
        systemPrompt,
        userPrompt: taskHeader,
        timeoutMs,
        signal,
      }), signal);
      usage = mergeCompletionUsage(usage, completion.usage);
      modelCalls += 1;
      signal.throwIfAborted();
      if (!completion.ok) {
        const { code } = completion;
        errors.push(`${task.type}:${task.id}:${code}`);
        if (code === "aborted") {
          breakerTrip = code;
          breakerStrikeable = false;
          continue;
        }
        if (code === "invalid_output" || code === "context_overflow" || code === "budget_exhausted") {
          // Hash the bounded prompt, schema, and model so rediscovery never restarts the allowance,
          // while switching to a fixed model automatically resets per-task failure counts.
          const inputRevision = createHash("sha256")
            .update(JSON.stringify([
              task.contentFingerprint, systemPrompt, schema, taskHeader,
              options.modelId ?? "",
            ])).digest("hex");
          if (code === "invalid_output") {
            if (succeededCalls > 0) {
              const failure = manager.recordMaintenanceTaskFailure?.({
                id: task.id, inputRevision, maxAttempts: maxTaskAttempts, note: code,
              });
              if (failure?.deferred) deferred += 1;
            } else {
              consecutiveInvalidOutput += 1;
              pendingInvalidFailures.push({ id: task.id, inputRevision, note: code });
              // Systemic invalid_output (every call in the pass failing with 0 successes):
              // 1st trip on this head signature spares the queue and records the signature in the run artifact;
              // 2nd identical trip confirms persistent poison and flushes item failures so healthy tasks leapfrog ahead.
              if (maxConsecutiveFailures > 0 && consecutiveInvalidOutput >= maxConsecutiveFailures) {
                const signature = pendingInvalidFailures
                  .map(item => `${item.id}:${item.inputRevision}`)
                  .sort()
                  .join("|");
                if (priorSystemicInvalidSignature === signature) {
                  flushInvalidFailures();
                  nextSystemicInvalidSignature = undefined;
                } else {
                  pendingInvalidFailures.length = 0;
                  nextSystemicInvalidSignature = signature;
                }
                breakerTrip = code;
                breakerStrikeable = true;
                continue;
              }
            }
          } else {
            const failure = manager.recordMaintenanceTaskFailure?.({
              id: task.id, inputRevision, maxAttempts: maxTaskAttempts, note: code,
            });
            if (failure?.deferred) deferred += 1;
          }
        } else if (code === "missing_credentials" || code === "auth_denied") {
          breakerTrip = code;
          breakerStrikeable = false;
        } else if (code === "timeout" || code === "provider_error" || isProviderWideFailure(code, completion.error)) {
          consecutiveProviderFailures += 1;
          strikeableStreak ||= isStrikeableScheduledFailure(code);
          if (maxConsecutiveFailures > 0 && consecutiveProviderFailures >= maxConsecutiveFailures) {
            breakerTrip = code;
            breakerStrikeable = strikeableStreak;
          }
        }
        continue;
      }
      succeededCalls += 1;
      consecutiveProviderFailures = 0;
      consecutiveInvalidOutput = 0;
      strikeableStreak = false;
      nextSystemicInvalidSignature = undefined;
      flushInvalidFailures();
      const v = completion.data;
      const note = sanitizeNote(v.note, "auto-triaged by Steward maintenance consumer");
      if (task.type === "ambiguous_event_time" && v.decision === "resolve") {
        const validTime = typeof v.eventTime === "string" && Number.isFinite(Date.parse(v.eventTime));
        const evidence = v.evidence ? sanitizeNote(v.evidence, "") : "";
        const scope = v.scope ?? (task.contentFingerprint ? "chunk" : "document");
        const canAnnotate = validTime && evidence.length > 0 && (scope === "document" || Boolean(task.contentFingerprint));
        if (canAnnotate) {
          manager.updateMaintenanceTask({
            id: task.id,
            status: "resolved",
            note,
            annotation: {
              scope,
              eventTime: v.eventTime!,
              basis: v.basis ?? "agent_verified",
              evidence,
            },
          });
          resolved += 1;
          annotationsWritten += 1;
        } else {
          manager.updateMaintenanceTask({
            id: task.id,
            status: "deferred",
            note: sanitizeNote(`${note} (deferred: model did not provide a valid ISO timestamp + evidence)`, "deferred: invalid timestamp"),
          });
          deferred += 1;
        }
        continue;
      }

      const nextStatus = statusFromDecision(v.decision);
      manager.updateMaintenanceTask({ id: task.id, status: nextStatus, note });
      if (nextStatus === "resolved") resolved += 1;
      else if (nextStatus === "irrelevant") irrelevant += 1;
      else deferred += 1;
    }
    flushInvalidFailures();

    signal.throwIfAborted();
    const committedAt = now();
    const strikes = breakerTrip ? priorStrikes + Number(breakerStrikeable) : 0;
    // The default six-hour retry cap would flatten backoff at the normal maintenance interval.
    const dueAt = strikes > priorStrikes
      ? Math.max(targetDueAt, scheduledRetryDueAt(committedAt, intervalMs, priorStrikes, Math.max(6 * 60 * MINUTE_MS, intervalMs * 4)))
      : targetDueAt;
    const hasWatermark = Boolean(auditCursor || nextSystemicInvalidSignature);
    const watermark: MaintenanceWatermark = {
      schemaVersion: 1,
      ...(auditCursor ? { auditCursor } : {}),
      ...(nextSystemicInvalidSignature ? { systemicInvalidSignature: nextSystemicInvalidSignature } : {}),
    };
    workStore.commitWithDomain(held, {
      nextDueAt: dueAt,
      strikes,
      keepArtifact: hasWatermark,
      usageJson: usage && JSON.stringify(usage),
      now: committedAt,
    }, () => {
      if (hasWatermark) {
        workStore.stageArtifact(held, { stage: "cursor", artifactJson: JSON.stringify(watermark), now: committedAt });
      }
    });
    nextDueAt = dueAt;
    return breakerTrip ? makeResult("failed", breakerTrip) : makeResult("ok");
  } catch (error) {
    if (fence.lost(error)) return makeResult("failed", "fence_lost");
    if (options.signal?.aborted) return release("aborted", "aborted");
    return release("failed", redactSecrets(error instanceof Error ? error.message : String(error)));
  } finally {
    fence.stopHeartbeat();
  }

  function release(status: "failed" | "aborted", reason: string): StewardMaintenancePassResult {
    if (claim) {
      const retryAt = releaseScheduledAttempt(workStore, claim, { status, reason, targetDueAt, usage, now });
      if (retryAt === undefined) return makeResult("failed", "fence_lost");
      nextDueAt = retryAt;
    }
    return makeResult(status, status === "aborted" ? undefined : reason);
  }
}
