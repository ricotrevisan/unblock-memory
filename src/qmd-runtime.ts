import { DEFAULTS } from "./defaults.js";
import { abortable } from "./abortable.js";
import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { MEMORY_DATABASE } from "./memory-database.js";
import { join } from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/plugin-entry";
import type { CorpusConfig } from "./config.js";
import type { ExtractionConfig } from "./extraction-config.js";
import type { FleetCommonsConfig, FleetCommonsSyncResult } from "./fleet-commons.js";
import type { MemoryPluginRuntimeContract } from "./contracts.js";
import { QmdMemoryManager, type ManagerSessionConfig, type QmdMaintenanceConfig, type SkillCatalogEntry } from "./manager.js";
import { resolveTimezone } from "./session-projector.js";
import { createSessionSyncWorkerTracker, unchangedSessionSync, type SessionSyncResult } from "./session-sync.js";
import { createWorkerTracker } from "./worker-threads.js";
import {
  SessionSyncState, legacySessionArtifactsRetirable, removeLegacySessionSyncArtifacts, type SessionSyncReceipt,
} from "./session-sync-state.js";
import { resolveConfiguredSkillPath, resolveSessionSource, resolveSources } from "./sources.js";
import type { AgentEnv } from "./host-env.js";
import { setLongInterval, type LongTimeout } from "./long-timer.js";
import { WorkFenceLostError, WorkStore, startWorkHeartbeat, type WorkClaim, type WorkItem } from "./work-store.js";
import { legacySources } from "./qmd-legacy-import.js";

export type SessionSyncStatus =
  | { status: "idle" }
  | { status: "running"; phase: "queued" | "projecting" | "indexing"; startedAt: string }
  | ({ status: "completed"; startedAt: string; completedAt: string } & SessionSyncResult)
  | { status: "failed"; startedAt: string; completedAt: string; error: string };

export type SessionSyncStartResult =
  | { status: "started"; startedAt: string }
  | { status: "already_running"; startedAt: string }
  | { status: "unavailable"; error: string };

type SessionSyncOutcome = "completed" | "failed" | "interrupted";
type SessionSyncAdmission = Exclude<SessionSyncStartResult, { status: "started" }> |
  { status: "started"; startedAt: string; completion: Promise<SessionSyncOutcome> };

/** One fenced `mode='run'` WorkStore row per agent (`scope = agentId`) serializes syncs across processes. */
const SESSION_SYNC_WORK_KIND = "session_sync";

type SessionSyncRun = { work: WorkStore; state: SessionSyncState; claim: WorkClaim; startedAt: string };

function publicStatus(receipt: SessionSyncReceipt): SessionSyncStatus {
  if (receipt.status !== "running") return receipt;
  const { attempt: _attempt, ...running } = receipt;
  return running;
}

function runningStatus(row: WorkItem, receipt: SessionSyncReceipt | undefined): Extract<SessionSyncStatus, { status: "running" }> {
  // Between claim and the owner's first receipt write, only the lease itself is visible.
  return receipt?.status === "running" && receipt.attempt === row.attempt
    ? { status: "running", phase: receipt.phase, startedAt: receipt.startedAt }
    : { status: "running", phase: "queued", startedAt: new Date(row.updatedAt).toISOString() };
}

function liveRun(row: WorkItem | undefined, now = Date.now()): row is WorkItem {
  return row?.status === "running" && row.leaseUntil > now;
}

const curationDatabasePath = (directory: string) => join(directory, MEMORY_DATABASE);
const qmdDatabasePath = (directory: string) => join(directory, "index.sqlite");

type FleetCommonsScheduleHooks = {
  onError: (error: unknown) => void;
  /** Receives one warning per sync that rejected feed entries (sanitized ids and fixed reasons only). */
  onRejected?: (message: string) => void;
  /** Gateway lifetime signal: aborting it stops the schedule and in-flight requests. */
  signal?: AbortSignal;
};
type FleetCommonsSchedule = { controller: AbortController; hooks: FleetCommonsScheduleHooks };
type ManagerEntry = { status: "open"; manager: QmdMemoryManager; withdrawn: AbortController; ready?: Promise<void>; started?: boolean };
type ManagerSlot = ManagerEntry | { status: "closing"; done: Promise<void> } | { status: "failed"; error: unknown };

function managerCloseBlockedReason(slot: ManagerSlot | undefined): string | undefined {
  if (slot?.status === "closing") return "memory manager is closing";
  if (slot?.status === "failed") return `memory manager close failed: ${slot.error instanceof Error ? slot.error.message : String(slot.error)}`;
}

export type MemoryRuntimeHost = {
  stateRoot(): string;
  agentIds(cfg: OpenClawConfig): readonly string[];
  agentName(cfg: OpenClawConfig, agentId: string): string;
  workspace(cfg: OpenClawConfig, agentId: string): string;
  transcript(cfg: OpenClawConfig, agentId: string): AgentEnv["transcriptSource"];
};

export class QmdMemoryRuntime implements MemoryPluginRuntimeContract {
  readonly #corpora: readonly CorpusConfig[];
  readonly #extraction?: ExtractionConfig;
  readonly #fleetCommons?: FleetCommonsConfig;
  readonly #syntheticInput?: ManagerSessionConfig["syntheticInput"];
  readonly #analysisExecutable?: string;
  readonly #keepEmbeddingModelWarm: boolean;
  readonly #stateRoot: string;
  readonly #agentEnv?: AgentEnv;
  readonly #onError?: (error: unknown) => void;
  readonly #recallLedgerEnabled: boolean;
  readonly #candidatesPerLane?: number;
  readonly #qmdMaintenance?: QmdMaintenanceConfig;
  readonly #embeddings?: boolean;
  readonly #legacyImport?: import("./qmd-legacy-import.js").LegacyImport;
  readonly #sessionCurrent?: ManagerSessionConfig["isCurrent"];
  readonly #sessionScope?: ManagerSessionConfig["scope"];
  readonly #legacyRecall?: (context: import("./contracts.js").MemoryRequestContext | undefined) => boolean;
  readonly #managers = new Map<string, ManagerSlot>();
  readonly #activeSessionSyncs = new Map<string, Promise<SessionSyncOutcome>>();
  readonly #pendingSessionSyncStarts = new Set<Promise<unknown>>();
  /** Lease owner for this runtime's session syncs; `close()` (gateway_stop) releases it with 0 strikes. */
  readonly #workOwner = `session-sync:${process.pid}:${randomUUID()}`;
  readonly #runningSyncs = new Set<AbortController>();
  /** This runtime's session-sync threads: shutdown drains only these, never another runtime's. */
  readonly #sessionSyncWorkers = createSessionSyncWorkerTracker();
  /** This runtime's Response Audit transcript threads (handed to its scheduler); shutdown drains them with the rest. */
  readonly responseTranscriptWorkers = createWorkerTracker();
  #shutdownStarted = false;
  #reloadFences = 0;
  #closeAllFences = 0;
  #closePromise?: Promise<void>;
  #sessionSyncTimer?: LongTimeout;
  #schedule?: { cfg: OpenClawConfig; onError: (error: unknown) => void };
  #fleetCommonsTimer?: LongTimeout;
  #fleetCommonsRun?: Promise<void>;
  /** Retain the aborted schedule so a manager finishing startup cannot lose the gateway's cancellation. */
  #fleetCommonsSchedule?: FleetCommonsSchedule;
  /** Aborted by `close()`: stops in-flight Fleet Commons requests instead of waiting out their timeouts. */
  readonly #fleetCommonsLifetime = new AbortController();

  /**
   * Periodic Fleet Commons sync (only when `fleetCommons.enabled`): every `syncIntervalMinutes`, each already-open agent
   * manager pulls the feed into its own cache and projected collection; unused agents are never cold-started. A run still
   * in flight skips the next tick. `close()` or the gateway `signal` stops the timer and aborts in-flight requests.
   */
  startFleetCommonsSchedule(onError: (error: unknown) => void, options: Omit<FleetCommonsScheduleHooks, "onError"> = {}): void {
    this.stopFleetCommonsSchedule();
    const fleetCommons = this.#fleetCommons;
    if (this.#shutdownStarted || !fleetCommons?.enabled || !fleetCommons.syncIntervalMinutes) return;
    const scheduleController = new AbortController();
    const schedule = { controller: scheduleController, hooks: { ...options, onError } };
    this.#fleetCommonsSchedule = schedule;
    if (options.signal?.aborted) {
      scheduleController.abort(options.signal.reason);
      return;
    }
    options.signal?.addEventListener("abort", () => this.stopFleetCommonsSchedule(),
      { once: true, signal: scheduleController.signal });
    const intervalMs = Math.max(1, Math.round(fleetCommons.syncIntervalMinutes * 60_000));
    this.#fleetCommonsTimer = setLongInterval(() => {
      if (scheduleController.signal.aborted || this.#shutdownStarted || this.#fleetCommonsRun) return;
      this.#fleetCommonsRun = (async () => {
        for (const [agentId, entry] of [...this.#managers]) {
          if (scheduleController.signal.aborted || this.#shutdownStarted) return;
          if (entry.status === "open" && entry.started && this.#managers.get(agentId) === entry) {
            await this.#syncFleetCommonsFor(agentId, entry.manager, schedule);
          }
        }
      })().catch(onError).finally(() => { this.#fleetCommonsRun = undefined; });
    }, intervalMs, { unref: true });
  }

  stopFleetCommonsSchedule(): void {
    this.#fleetCommonsTimer?.clear();
    this.#fleetCommonsTimer = undefined;
    this.#fleetCommonsSchedule?.controller.abort();
  }

  /** One Fleet Commons sync for one agent; `disabled` without touching the index when `fleetCommons.enabled` is false. */
  async syncFleetCommons(params: { cfg: OpenClawConfig; agentId: string }, signal?: AbortSignal): Promise<FleetCommonsSyncResult> {
    if (!this.#fleetCommons?.enabled) return { status: "disabled" };
    const manager = await this.#requireManager(params, true);
    return manager.syncFleetCommons(signal);
  }

  /** Background sync of one open manager: errors and rejected entries are reported, never thrown. */
  async #syncFleetCommonsFor(agentId: string, manager: QmdMemoryManager, schedule?: FleetCommonsSchedule): Promise<void> {
    if (!this.#fleetCommons?.enabled || !this.#fleetCommons.syncIntervalMinutes) return;
    const hooks = schedule?.hooks;
    const lifetime = this.#fleetCommonsLifetime.signal;
    const signal = schedule ? AbortSignal.any([lifetime, schedule.controller.signal]) : lifetime;
    if (signal.aborted || this.#shutdownStarted) return;
    try {
      const result = await manager.syncFleetCommons(signal);
      if (signal.aborted || result.status === "disabled" || !result.rejected.length) return;
      const message = `unblock-memory fleet commons rejected ${result.rejected.length} entr${result.rejected.length === 1 ? "y" : "ies"}` +
        ` for agent ${agentId}: ${result.rejected.map(({ id, reasons }) => `${id} (${reasons.join(", ")})`).join("; ")}`;
      if (hooks?.onRejected) hooks.onRejected(message);
      else console.warn(message);
    } catch (error) {
      if (signal.aborted || this.#shutdownStarted) return;
      if (hooks) hooks.onError(error);
      else this.#reportError(error);
    }
  }

  startSessionSyncSchedule(cfg: OpenClawConfig, onError: (error: unknown) => void): void {
    this.stopSessionSyncSchedule();
    if (this.#shutdownStarted) return;
    const sessions = this.#corpora.find((corpus) => corpus.kind === "sessions");
    if (!sessions?.syncIntervalMinutes) return;
    this.#schedule = { cfg, onError };
    if (this.#reloadFences === 0 && this.#closeAllFences === 0) {
      this.#startSessionSyncTimer(sessions.syncIntervalMinutes, cfg, onError);
    }
  }

  stopSessionSyncSchedule(): void {
    this.#schedule = undefined;
    this.#pauseSessionSyncSchedule();
  }

  #pauseSessionSyncSchedule(): void {
    this.#sessionSyncTimer?.clear();
    this.#sessionSyncTimer = undefined;
  }

  #maybeResumeSessionSyncSchedule(): void {
    if (
      this.#shutdownStarted ||
      this.#reloadFences > 0 ||
      this.#closeAllFences > 0 ||
      this.#sessionSyncTimer ||
      !this.#schedule
    ) {
      return;
    }
    const sessions = this.#corpora.find((corpus) => corpus.kind === "sessions");
    if (!sessions?.syncIntervalMinutes) return;
    this.#startSessionSyncTimer(sessions.syncIntervalMinutes, this.#schedule.cfg, this.#schedule.onError);
  }

  #startSessionSyncTimer(
    syncIntervalMinutes: number,
    cfg: OpenClawConfig,
    onError: (error: unknown) => void,
  ): void {
    this.#sessionSyncTimer = setLongInterval(() => {
      for (const agentId of this.host.agentIds(cfg)) {
        void this.startSessionSync({ cfg, agentId }).catch(onError);
      }
    }, syncIntervalMinutes * 60_000, { unref: true });
  }

  #admissionBlockedReason(): string | undefined {
    if (this.#shutdownStarted) return "memory runtime is closing";
    if (this.#reloadFences > 0) return "memory runtime is reloading";
    if (this.#closeAllFences > 0) return "memory runtime is closing";
    return undefined;
  }

  /**
   * Mirror admission onto this runtime's worker trackers, synchronously: a source or sync still holding a tracker
   * cannot spawn a thread after (or during) a retiring drain. Shutdown is permanent, so `close()` never reopens them.
   */
  #fenceWorkers(): void {
    const reason = this.#admissionBlockedReason();
    for (const workers of [this.#sessionSyncWorkers, this.responseTranscriptWorkers]) {
      if (reason) workers.fence(reason);
      else workers.unfence();
    }
  }

  #reportError(error: unknown): void {
    const onError = this.#onError ?? this.#schedule?.onError;
    if (onError) onError(error);
    else console.warn(`unblock-memory session sync: ${String(error)}`);
  }

  #legacySessionStateDir(agentId: string): string | undefined {
    if (this.#env(agentId)?.host !== "ooda") return this.#stateDir(agentId);
  }

  #openSessionWork(agentId: string): { work: WorkStore; state: SessionSyncState; directory: string } {
    const directory = this.#stateDir(agentId);
    const work = new WorkStore(this.memoryDatabasePath(agentId));
    try { return { work, state: new SessionSyncState(work.db, agentId, this.#legacySessionStateDir(agentId)), directory }; }
    catch (error) { work.close(); throw error; }
  }

  constructor(
    private readonly host: MemoryRuntimeHost,
    corpora: readonly CorpusConfig[],
    options: {
      analysisExecutable?: string;
      keepEmbeddingModelWarm?: boolean;
      stateRoot?: string;
      agentEnv?: AgentEnv;
      embeddings?: boolean;
      legacyImport?: import("./qmd-legacy-import.js").LegacyImport;
      sessionCurrent?: ManagerSessionConfig["isCurrent"];
      sessionScope?: ManagerSessionConfig["scope"];
      legacyRecall?: (context: import("./contracts.js").MemoryRequestContext | undefined) => boolean;
      extraction?: ExtractionConfig;
      fleetCommons?: FleetCommonsConfig;
      syntheticInput?: ManagerSessionConfig["syntheticInput"];
      recallLedgerEnabled?: boolean;
      /** `retrieval.candidatesPerLane`: passages per lane before fusion (`0` = backend maximum). */
      candidatesPerLane?: number;
      /** `qmdMaintenance`: QMD purge maintenance policy for every agent's index. */
      qmdMaintenance?: QmdMaintenanceConfig;
      onError?: (error: unknown) => void;
    } = {},
  ) {
    this.#corpora = corpora;
    this.#extraction = options.extraction;
    this.#fleetCommons = options.fleetCommons;
    this.#syntheticInput = options.syntheticInput;
    this.#analysisExecutable = options.analysisExecutable;
    this.#keepEmbeddingModelWarm = options.keepEmbeddingModelWarm ?? true;
    this.#stateRoot = options.stateRoot ?? host.stateRoot();
    this.#agentEnv = options.agentEnv;
    this.#recallLedgerEnabled = options.recallLedgerEnabled ?? false;
    this.#candidatesPerLane = options.candidatesPerLane;
    this.#qmdMaintenance = options.qmdMaintenance;
    this.#onError = options.onError;
    this.#embeddings = options.embeddings;
    this.#legacyImport = options.legacyImport;
    this.#sessionCurrent = options.sessionCurrent;
    this.#sessionScope = options.sessionScope;
    this.#legacyRecall = options.legacyRecall;
  }

  memoryDatabasePath(agentId: string): string {
    return this.#env(agentId)?.dbPath ?? curationDatabasePath(this.#stateDir(agentId));
  }

  get fleetCommonsAllowExpired(): boolean {
    return this.#fleetCommons?.enabled === true && this.#fleetCommons.allowExpired;
  }

  searchableCorpora(): string[] {
    const names = this.#corpora.filter((corpus) => corpus.kind !== "skills").map((corpus) => corpus.name);
    if (this.#extraction?.enabled && this.#extraction.publish && !names.includes("extracted")) {
      names.push("extracted");
    }
    if (this.#fleetCommons?.enabled && !names.includes("fleet")) names.push("fleet");
    for (const name of this.#legacyImport?.collections ?? []) names.push(`legacy-${name}`);
    return names;
  }

  getMemorySearchManager(params: { cfg: OpenClawConfig; agentId: string }) {
    return this.#getManager(params, true);
  }

  async syncExtracted(params: { cfg: OpenClawConfig; agentId: string }, signal: AbortSignal) {
    const manager = await this.#requireManager(params, false, "Extraction index unavailable");
    await manager.syncExtracted(signal);
  }

  async #requireManager(
    params: { cfg: OpenClawConfig; agentId: string },
    startMemory: boolean,
    fallbackError = "memory unavailable",
  ): Promise<QmdMemoryManager> {
    const { manager, error } = await (startMemory ? this.getMemorySearchManager(params) : this.#getManager(params, false));
    if (!manager) throw new Error(error ?? fallbackError);
    return manager;
  }

  async #getManager(params: { cfg: OpenClawConfig; agentId: string }, startMemory: boolean) {
    while (true) {
      const blocked = this.#admissionBlockedReason();
      if (blocked) {
        return { manager: null, error: blocked };
      }
      let entry = this.#managers.get(params.agentId);
      if (entry?.status === "closing") {
        await entry.done.catch(() => undefined);
        continue;
      }
      if (entry?.status === "failed") return { manager: null, error: managerCloseBlockedReason(entry) };
      try {
        if (!entry) {
          entry = { status: "open", manager: this.#createManager(params.cfg, params.agentId), withdrawn: new AbortController() };
          this.#managers.set(params.agentId, entry);
        }
        if (startMemory) {
          entry.ready ??= this.#startManager(params.agentId, entry);
          await abortable(entry.ready, entry.withdrawn.signal);
        }
        const blockedAfter = this.#admissionBlockedReason();
        if (blockedAfter) {
          return { manager: null, error: blockedAfter };
        }
        if (this.#managers.get(params.agentId) !== entry || entry.withdrawn.signal.aborted) {
          // Never re-enter a closing slot after selecting a manager: close may be draining this very caller.
          return { manager: null, error: "memory manager is closing" };
        }
        return { manager: entry.manager };
      } catch (error) {
        return { manager: null, error: error instanceof Error ? error.message : String(error) };
      }
    }
  }

  resolveMemoryBackendConfig() {
    return { backend: "builtin" as const };
  }

  async startSessionSync(
    params: { cfg: OpenClawConfig; agentId: string },
    force = false,
  ): Promise<SessionSyncStartResult> {
    const admission = await this.beginSessionSync(params, force);
    return admission.status === "started" ? { status: "started", startedAt: admission.startedAt } : admission;
  }

  /** Admission with the exact attempt's completion, even if a later attempt has already taken its slot. */
  beginSessionSync(
    params: { cfg: OpenClawConfig; agentId: string },
    force = false,
  ): Promise<SessionSyncAdmission> {
    const blocked = this.#admissionBlockedReason() ?? managerCloseBlockedReason(this.#managers.get(params.agentId));
    if (blocked) {
      return Promise.resolve({
        status: "unavailable",
        error: blocked,
      });
    }
    if (!this.#corpora.some((corpus) => corpus.kind === "sessions")) {
      return Promise.resolve({
        status: "unavailable",
        error: 'memory session sync requires a configured "sessions" corpus',
      });
    }
    const pending = this.#startSessionSync(params, force);
    this.#pendingSessionSyncStarts.add(pending);
    const cleanup = () => {
      this.#pendingSessionSyncStarts.delete(pending);
    };
    pending.then(cleanup, cleanup);
    return pending;
  }

  async #startSessionSync(
    params: { cfg: OpenClawConfig; agentId: string },
    force: boolean,
  ): Promise<SessionSyncAdmission> {
    const { work, state, directory } = this.#openSessionWork(params.agentId);
    let handedOff = false;
    try {
      const key = { kind: SESSION_SYNC_WORK_KIND, scope: params.agentId };
      // One clock sample per actual claim: it is both the lease row's `updated_at` (what a losing caller reports
      // before the first receipt) and the winner's receipt/return `startedAt`, so the two can never disagree.
      let claimedAt = 0;
      const claimRun = () => {
        claimedAt = Date.now();
        return work.claim({ ...key, mode: "run", owner: this.#workOwner,
          leaseMs: DEFAULTS.sessionSync.leaseMs, ignoreDueAt: true, now: claimedAt });
      };
      work.enqueue({ ...key, mode: "run" });
      let claim = claimRun();
      // Re-arm a row some other path left settled; `requeue` never steals a live lease.
      if (!claim && !liveRun(work.get(key.kind, key.scope)) && work.requeue(key.kind, key.scope, 0)) claim = claimRun();
      if (!claim) {
        const row = work.get(key.kind, key.scope);
        return { status: "already_running", startedAt: row ? runningStatus(row, state.readReceipt()).startedAt : new Date().toISOString() };
      }
      const startedAt = new Date(claimedAt).toISOString();
      const blocked = this.#admissionBlockedReason() ?? managerCloseBlockedReason(this.#managers.get(params.agentId));
      if (blocked) {
        work.fail(claim, { error: blocked, retryAt: 0 });
        return { status: "unavailable", error: blocked };
      }
      const held = claim;
      work.withFence(held, () => state.writeReceipt({ status: "running", phase: "queued", startedAt, attempt: held.attempt }));
      const run = this.#runSessionSync(params, force, { work, state, claim: held, startedAt });
      handedOff = true;
      this.#activeSessionSyncs.set(directory, run);
      const cleanupRun = () => {
        if (this.#activeSessionSyncs.get(directory) === run) {
          this.#activeSessionSyncs.delete(directory);
        }
      };
      run.then(cleanupRun, cleanupRun);
      return { status: "started", startedAt, completion: run };
    } finally {
      if (!handedOff) work.close();
    }
  }

  async #runSessionSync(
    params: { cfg: OpenClawConfig; agentId: string },
    force: boolean,
    run: SessionSyncRun,
  ): Promise<SessionSyncOutcome> {
    const { work, state, claim, startedAt } = run;
    const abort = new AbortController();
    this.#runningSyncs.add(abort);
    const heartbeat = startWorkHeartbeat(work, claim, {
      intervalMs: DEFAULTS.sessionSync.heartbeatMs,
      leaseMs: DEFAULTS.sessionSync.leaseMs,
      onFenceLost: (error) => abort.abort(error),
      onError: (error) => this.#reportError(error),
    });
    // Probe the fence before every QMD mutation (a cheap read): a reclaimed or interrupted attempt aborts at once
    // instead of writing until the next heartbeat notices.
    const beforeWrite = () => {
      const row = work.get(claim.kind, claim.scope);
      if (row?.status !== "running" || row.attempt !== claim.attempt) abort.abort(new WorkFenceLostError(claim, "session sync write"));
    };
    const writePhase = (phase: "projecting" | "indexing") => {
      try { work.withFence(claim, () => state.writeReceipt({ status: "running", phase, startedAt, attempt: claim.attempt })); }
      catch (error) { if (error instanceof WorkFenceLostError) abort.abort(error); /* A busy phase write is cosmetic. */ }
    };
    try {
      const sessions = this.#sessionConfig(params.cfg, params.agentId);
      let result = !force && sessions
        ? await unchangedSessionSync({ ...sessions, state: { manifestSource: state.manifestSource,
          revision: () => state.revision(), read: () => state.readManifest() }, signal: abort.signal,
          workers: this.#sessionSyncWorkers }, this.#indexPath(params.agentId))
        : undefined;
      if (!result) {
        abort.signal.throwIfAborted();
        // A sync joining after withdrawal must not wait on the close that is draining that very sync.
        const blocked = managerCloseBlockedReason(this.#managers.get(params.agentId));
        if (blocked) throw new Error(blocked);
        const { manager, error } = await abortable(this.getMemorySearchManager(params), abort.signal);
        if (!manager) throw new Error(error ?? "memory unavailable");
        result = await manager.syncSessions(force, writePhase, {
          signal: abort.signal,
          beforeWrite,
          workers: this.#sessionSyncWorkers,
          // We still hold the lease while draining, but a cancelled attempt may not publish.
          persist: (manifest) => {
            abort.signal.throwIfAborted();
            work.withFence(claim, () => state.writeManifest(manifest));
          },
        });
      }
      abort.signal.throwIfAborted();
      const completed: SessionSyncReceipt = { status: "completed", startedAt, completedAt: new Date().toISOString(), ...result };
      work.commitWithDomain(claim, { nextDueAt: 0 }, () => state.writeReceipt(completed));
      // SQLite now owns a certified manifest: retire the Markdown-transport sidecars and plaintext projections, unless
      // a still-failing (cold, unreadable) window still has a usable legacy disk projection.
      try {
        const legacyDir = this.#legacySessionStateDir(params.agentId);
        if (legacyDir && state.revision() > 0 && legacySessionArtifactsRetirable(legacyDir, () => state.readManifest())) {
          removeLegacySessionSyncArtifacts(legacyDir);
        }
      } catch (error) { this.#reportError(error); }
      return result.failed === 0 ? "completed" : "failed";
    } catch (error) {
      // Cancelled by gateway_stop or reclaimed elsewhere: do not record a failed attempt here.
      if (error instanceof WorkFenceLostError || abort.signal.aborted) return "interrupted";
      const message = error instanceof Error ? error.message : String(error);
      try {
        work.withFence(claim, () => state.writeReceipt({ status: "failed", startedAt, completedAt: new Date().toISOString(), error: message }));
        work.fail(claim, { error: message, retryAt: 0 });
      } catch (failure) {
        // Fence lost while failing: the next status read reports the interruption.
        if (failure instanceof WorkFenceLostError) return "interrupted";
      }
      return "failed";
    } finally {
      heartbeat.stop();
      // Even when QMD cannot cancel a native embed, keep renewing the lease until it drains.
      if (abort.signal.aborted && this.#shutdownStarted) {
        try { work.interruptOwner(this.#workOwner); } catch { /* A busy store lets the lease expire. */ }
      }
      this.#runningSyncs.delete(abort);
      work.close();
    }
  }

  async sessionSyncStatus(agentId: string): Promise<SessionSyncStatus> {
    const legacyDir = this.#legacySessionStateDir(agentId);
    if (!lstatSync(this.memoryDatabasePath(agentId), { throwIfNoEntry: false }) &&
      !(legacyDir && lstatSync(join(legacyDir, "session-sync-status.json"), { throwIfNoEntry: false }))) {
      return { status: "idle" };
    }
    const { work, state } = this.#openSessionWork(agentId);
    try {
      const row = work.get(SESSION_SYNC_WORK_KIND, agentId);
      const receipt = state.readReceipt();
      if (liveRun(row)) return runningStatus(row, receipt);
      if (receipt?.status === "running") {
        // Its lease expired or gateway_stop released it: that attempt can never finish.
        const current = state.interruptReceipt(receipt.attempt, new Date().toISOString());
        const refreshed = work.get(SESSION_SYNC_WORK_KIND, agentId);
        if (liveRun(refreshed)) return runningStatus(refreshed, current);
        return current ? publicStatus(current) : { status: "idle" };
      }
      return receipt ? publicStatus(receipt) : { status: "idle" };
    } finally {
      work.close();
    }
  }

  /** Wait for an accepted local run; commit notifications can coalesce behind its real completion. */
  waitForSessionSync(agentId: string): Promise<SessionSyncOutcome> | undefined {
    return this.#activeSessionSyncs.get(this.#stateDir(agentId));
  }

  /** Abort immediately on gateway_stop; each sync releases its lease after draining. */
  #interruptSessionSyncs(): void {
    for (const abort of this.#runningSyncs) abort.abort(new Error("memory runtime is closing"));
  }

  async #drainSessionSyncs(): Promise<void> {
    while (this.#pendingSessionSyncStarts.size > 0 || this.#activeSessionSyncs.size > 0) {
      await Promise.allSettled([
        ...this.#pendingSessionSyncStarts,
        ...this.#activeSessionSyncs.values(),
      ]);
    }
  }

  #hasWorkToDrain(): boolean {
    return this.#pendingSessionSyncStarts.size > 0 || this.#activeSessionSyncs.size > 0 ||
      [...this.#managers.values()].some(slot => slot.status !== "failed");
  }

  #closeManagerBatch(): Promise<PromiseSettledResult<void>[]> | undefined {
    const agentIds = [...this.#managers].filter(([, slot]) => slot.status !== "failed").map(([agentId]) => agentId);
    if (agentIds.length) return Promise.allSettled(agentIds.map(agentId => this.closeMemorySearchManager({ agentId })));
  }

  #managerCloseFailures() {
    return [...this.#managers.values()].flatMap(slot => slot.status === "failed" ? [slot] : []);
  }

  async #drainAllWork(shouldContinue: () => boolean = () => true): Promise<void> {
    while (shouldContinue() && this.#hasWorkToDrain()) {
      // Withdraw manager readiness before waiting for any sync that may be awaiting it.
      const batch = this.#closeManagerBatch();
      await this.#drainSessionSyncs();
      await batch;
    }
    // A settled sync's snapshot thread (or audit read) may still be terminating: retire/stop only once all have exited.
    if (shouldContinue()) {
      await Promise.all([this.#sessionSyncWorkers.drain(), this.responseTranscriptWorkers.drain()]);
    }
  }

  prepareReload(
    change: Parameters<NonNullable<MemoryPluginRuntimeContract["prepareReload"]>>[0],
  ): ReturnType<NonNullable<MemoryPluginRuntimeContract["prepareReload"]>> {
    // QMD embeds locally rather than via host MemoryEmbeddingProviderAdapter instances,
    // so only retiring this runtime affects its managers and session syncs.
    if (!change.retireRuntime) {
      return {
        drain: async () => ({ errors: [] }),
        resume() {},
      };
    }
    this.#reloadFences += 1;
    this.#fenceWorkers();
    this.#pauseSessionSyncSchedule();
    let resumed = false;
    let drainPromise: Promise<{ errors: readonly unknown[] }> | undefined;
    return {
      drain: () => {
        if (!drainPromise) {
          drainPromise = (async () => {
            if (resumed) return { errors: [] };
            await this.#drainAllWork(() => !resumed);
            return { errors: this.#managerCloseFailures().map(slot => slot.error) };
          })();
        }
        return drainPromise;
      },
      resume: () => {
        if (resumed) return;
        resumed = true;
        this.#reloadFences = Math.max(0, this.#reloadFences - 1);
        this.#fenceWorkers();
        this.#maybeResumeSessionSyncSchedule();
      },
    };
  }

  async closeMemorySearchManager(params: { agentId: string }): Promise<void> {
    const { agentId } = params;
    const entry = this.#managers.get(agentId);
    if (entry?.status === "closing") return entry.done;
    if (entry?.status === "failed") throw entry.error;
    const activeSync = this.#activeSessionSyncs.get(this.#stateDir(agentId));
    if (!activeSync && !entry) return;

    const done = this.#retireManager(agentId, async () => {
      await activeSync?.catch(() => undefined);
      if (entry) {
        // Signal manager cancellation before waiting for startup, which may still be awaiting the watcher.
        const [closed] = await Promise.allSettled([Promise.resolve().then(() => entry.manager.close()), entry.ready]);
        if (closed.status === "rejected") throw closed.reason;
      }
    });
    entry?.withdrawn.abort(new Error("memory manager is closing"));
    return done;
  }

  #retireManager(agentId: string, cleanup: () => Promise<void>): Promise<void> {
    const done = Promise.resolve().then(cleanup).then(
      () => {
        this.#managers.delete(agentId);
      },
      (error: unknown) => {
        // An unsuccessful close cannot prove a replacement would be the sole owner of its index.
        this.#managers.set(agentId, { status: "failed", error });
        throw error;
      },
    );
    this.#managers.set(agentId, { status: "closing", done });
    return done;
  }

  async closeAllMemorySearchManagers(): Promise<void> {
    this.#closeAllFences += 1;
    this.#fenceWorkers();
    this.stopSessionSyncSchedule();
    try {
      await this.#drainAllWork();
    } finally {
      this.#closeAllFences = Math.max(0, this.#closeAllFences - 1);
      this.#fenceWorkers();
    }
    const [failure] = this.#managerCloseFailures();
    if (failure) throw failure.error;
  }

  close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#shutdownStarted = true;
    this.#fenceWorkers();
    this.stopFleetCommonsSchedule();
    this.#fleetCommonsLifetime.abort(new Error("memory runtime is closing"));
    this.#interruptSessionSyncs();
    const closing = this.closeAllMemorySearchManagers();
    this.#closePromise = closing;
    return closing;
  }

  async searchSkills(
    params: { cfg: OpenClawConfig; agentId: string },
    query: string,
    minScore: number,
    limit: number,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    const manager = await this.#requireManager(params, false);
    return manager.searchSkills(query, minScore, limit, signal);
  }

  async committedCollectionGenerations(params: { cfg: OpenClawConfig; agentId: string }, corpora: readonly string[]) {
    const { manager } = await this.#getManager(params, false);
    return manager?.committedCollectionGenerations(corpora);
  }

  async listSkills(params: { cfg: OpenClawConfig; agentId: string }): Promise<SkillCatalogEntry[]> {
    // The first-use memory sync can load QMD embeddings; the catalog does not need it.
    const manager = await this.#requireManager(params, false);
    return manager.listSkills();
  }

  resolveSkillPath(params: { cfg: OpenClawConfig; agentId: string }, path: string): string | undefined {
    const workspaceDir = this.#workspaceDir(params.cfg, params.agentId);
    const skillCorpora = this.#corpora.filter((corpus) => corpus.kind === "skills");
    const sources = resolveSources(workspaceDir, skillCorpora);
    const direct = resolveConfiguredSkillPath(workspaceDir, path, sources);
    if (direct) return direct;
    // A read can pin a configured alias even when its name lost catalog deduplication.
    const entry = this.#managers.get(params.agentId);
    const aliases = entry?.status === "open" ? entry.manager.skillAliases(path) : [];
    if (aliases.some(alias => resolveConfiguredSkillPath(workspaceDir, alias, sources) === path)) return path;
  }

  #createManager(cfg: OpenClawConfig, agentId: string): QmdMemoryManager {
    const workspaceDir = this.#workspaceDir(cfg, agentId);
    const fileCorpora = this.#corpora.filter((corpus) => corpus.kind === "files" || corpus.kind === "skills");
    const sessions = this.#sessionConfig(cfg, agentId);
    const sources = resolveSources(workspaceDir, fileCorpora);
    sources.push(...legacySources(this.#legacyImport));
    if (sessions) sources.push(this.#sessionSource(agentId, sessions.chatTypes));
    return new QmdMemoryManager({
      workspaceDir,
      dbPath: this.#indexPath(agentId),
      curationPath: this.memoryDatabasePath(agentId),
      extraction: this.#extraction,
      ...(this.#fleetCommons ? { fleetCommons: this.#fleetCommons } : {}),
      sources,
      keepModelsWarm: this.#keepEmbeddingModelWarm,
      analysisExecutable: this.#analysisExecutable,
      sessions,
      embeddings: this.#embeddings,
      legacyImport: this.#legacyImport,
      legacyRecall: this.#legacyRecall,
      oodaAgentId: this.#env(agentId)?.host === "ooda" ? agentId : undefined,
      trackRecallLocators: this.#recallLedgerEnabled,
      ...(this.#candidatesPerLane !== undefined ? { candidatesPerLane: this.#candidatesPerLane } : {}),
      ...(this.#qmdMaintenance ? { maintenance: this.#qmdMaintenance } : {}),
    });
  }

  async #startManager(agentId: string, entry: ManagerEntry): Promise<void> {
    const { manager } = entry;
    const schedule = this.#fleetCommonsSchedule;
    try {
      await manager.start();
    } catch (error) {
      // Startup cleanup owns retirement here; neither this readiness promise nor its waiting sync can be drained by it.
      if (this.#managers.get(agentId) === entry) await this.#retireManager(agentId, () => manager.close());
      throw error;
    }
    entry.started = true;
    // A stopped schedule stays cancelled even if a replacement was installed during this startup.
    if (this.#managers.get(agentId) === entry) {
      void this.#syncFleetCommonsFor(agentId, manager, schedule ?? this.#fleetCommonsSchedule);
    }
  }

  #sessionConfig(cfg: OpenClawConfig, agentId: string): ManagerSessionConfig | undefined {
    const corpus = this.#corpora.find(corpus => corpus.kind === "sessions");
    if (!corpus) return;
    const transcriptSource = this.#env(agentId)?.transcriptSource ?? this.host.transcript(cfg, agentId);
    return {
      agentId, agentName: this.host.agentName(cfg, agentId),
      chatTypes: corpus.chatTypes, maxExpandedTokens: corpus.maxExpandedTokens,
      includeAutomation: corpus.includeAutomation, maxAgeDays: corpus.maxAgeDays,
      collection: this.#sessionSource(agentId, corpus.chatTypes).collection,
      databasePath: transcriptSource.dbPath,
      transcriptSource,
      isCurrent: this.#sessionCurrent,
      scope: this.#sessionScope,
      statePath: this.memoryDatabasePath(agentId),
      legacyStateDir: this.#legacySessionStateDir(agentId),
      timezone: resolveTimezone(this.#env(agentId)?.timezone ?? cfg.agents?.defaults?.userTimezone?.trim()),
      syntheticInput: this.#syntheticInput,
    };
  }

  /** Projected (no files): the retired projection directory only keeps the collection identity stable. */
  #sessionSource(agentId: string, chatTypes: ManagerSessionConfig["chatTypes"]) {
    return resolveSessionSource(join(this.#stateDir(agentId), "sessions"), chatTypes);
  }

  #stateDir(agentId: string): string {
    return this.#env(agentId)?.stateDir ?? join(this.#stateRoot, "agents", agentId, "unblock-memory");
  }

  #env(agentId: string): AgentEnv | undefined {
    return this.#agentEnv?.agentId === agentId ? this.#agentEnv : undefined;
  }

  #workspaceDir(cfg: OpenClawConfig, agentId: string): string {
    return this.#env(agentId)?.workspaceDir ?? this.host.workspace(cfg, agentId);
  }

  #indexPath(agentId: string): string {
    return this.#env(agentId)?.indexPath ?? qmdDatabasePath(this.#stateDir(agentId));
  }

}
