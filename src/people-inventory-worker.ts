import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parentPort } from "node:worker_threads";
import { nonBlank, record } from "./guards.js";
import { jsonHash } from "./json-hash.js";
import { dossierAssertions, inventoryPeople, privateJson, withPeopleArtifacts, type ReviewManifest } from "./people-learning-inventory.js";
import { PeopleLearningStore, PeopleSourceConflict, peopleSourceRevision, retryPeopleSource } from "./people-learning-store.js";
import { immediateTransaction } from "./memory-database.js";
import { reviewWindow } from "./people-learning-time.js";
import { PeopleStore } from "./people-database.js";
import { serveWorkerReader } from "./worker-threads.js";
import { OodaTranscriptSource, visibleOodaEvent } from "./ooda-transcript-reader.js";
import type { CanonicalEvent } from "@unblocklabs/ooda-sdk";
import type { TranscriptSourceDescriptor } from "./transcript-source.js";

export type PeopleInventoryRequest = Omit<Parameters<typeof inventoryPeople>[0], "people" | "exportRoot" | "checkAbort" | "onCreate"> & {
  root: string; storePath: string; peoplePath: string; peopleOptions: ConstructorParameters<typeof PeopleStore>[1];
  legacyPath: string; workspaceOwners: string[]; legacyBacklogMaxBytes?: number; control: SharedArrayBuffer;
  transcriptSource?: TranscriptSourceDescriptor;
};

function importLegacyBacklog(request: PeopleInventoryRequest, ledger: PeopleLearningStore, people: PeopleStore, manifest: ReviewManifest,
  checkAbort: () => void, onCreate: (path: string) => void) {
  const { legacyPath, workspaceOwners, agentId, root, legacyBacklogMaxBytes: maxBytes = 1024 * 1024 } = request;
  if (!existsSync(legacyPath)) return;
  let legacy: unknown;
  try {
    if (maxBytes > 0 && statSync(legacyPath).size > maxBytes) throw new Error("Legacy backlog over read budget");
    legacy = JSON.parse(readFileSync(legacyPath, "utf8")) as unknown;
  } catch {
    legacy = { source: legacyPath, unresolved: "Legacy backlog unreadable; inspect original locally" };
  }
  const declaredOwner = record(legacy)?.agentId;
  const owner = declaredOwner === undefined ? (workspaceOwners.length === 1 ? workspaceOwners[0] : undefined)
    : typeof declaredOwner === "string" && workspaceOwners.includes(declaredOwner) ? declaredOwner : undefined;
  if (!owner) {
    manifest.sourceGaps.push({ id: jsonHash(["legacy-owner", legacyPath]),
      reason: "Legacy backlog in a shared workspace has no exact agentId; establish ownership before import" });
    return;
  }
  if (owner !== agentId) return;
  const hash = jsonHash(legacy), legacyId = `legacy:${hash}`;
  checkAbort();
  const legacyFile = privateJson(root, `${hash}.legacy.json`, legacy, onCreate);
  const previous = ledger.get(legacyId);
  if (!previous) {
    ledger.begin({
      ...manifest, id: legacyId, roster: [], assertions: [], sessions: [], fullValidation: true,
      sourceGaps: [{ id: hash, reason: `Imported legacy review backlog; resume every unfinished entry before resolving: ${legacyFile}` }],
    }, undefined, checkAbort);
  }
  if (previous?.status !== "complete" && record(legacy)?.bootstrapRequired === true) {
    manifest.fullValidation = true;
    manifest.assertions = manifest.roster.flatMap(person => {
      const dossier = people.getDossier(person.personId)?.dossier;
      return dossier ? dossierAssertions(person.personId, dossier) : [];
    });
  }
}

async function runInventory(request: PeopleInventoryRequest) {
  const cancelled = new Int32Array(request.control);
  const checkAbort = () => { if (Atomics.load(cancelled, 0)) throw new Error("People inventory cancelled"); };
  checkAbort();
  const { root, agentId, kind } = request;
  let people: PeopleStore | undefined, ledger: PeopleLearningStore | undefined, other: DatabaseSync | undefined;
  using ooda = request.transcriptSource?.kind === "ooda" ? await OodaTranscriptSource.open(request.transcriptSource) : undefined;
  try {
    const source = people = new PeopleStore(request.peoplePath, request.peopleOptions);
    const review = ledger = new PeopleLearningStore(request.storePath, agentId);
    if (realpathSync(request.peoplePath) !== realpathSync(request.storePath)) {
      other = new DatabaseSync(request.peoplePath);
      other.exec("PRAGMA busy_timeout=100");
    }
    const sourceRevision = () => other ? peopleSourceRevision(other) : review.sourceRevision();
    return retryPeopleSource(() => withPeopleArtifacts(root, review, artifacts => {
      checkAbort();
      const revision = sourceRevision();
      const now = request.now ?? Date.now();
      const id = `${kind}:${reviewWindow(now, request.timezone, kind, request.day).localDay}`;
      const window = () => review.get(id)?.manifest.window;
      const prior = window();
      if (ooda) {
        const bounds = reviewWindow(now, prior?.timezone ?? request.timezone, kind, prior?.localDay ?? request.day);
        // Session-level prefilter only: skip sessions with zero events in `[since, until)`; still scan the full active branch of matching sessions.
        const activeSessionIds = ooda.activeWindowSessionIds(bounds.since, bounds.until);
        for (const session of ooda.listSessions()) {
          if (session.status === "archived" || !["user", "api", "cli"].includes(session.lane)) continue;
          if (activeSessionIds !== null && !activeSessionIds.has(session.sessionId)) continue;
          const branch = ooda.branchMetadata(session.sessionId);
          const accountScope = nonBlank(branch?.conversation.accountId);
          if (!branch || !accountScope) continue;
          const seen = new Map<string, CanonicalEvent>();
          const status = ooda.scanBranch(branch, event => {
            checkAbort();
            if (event.kind === "user" && event.senderId && event.visibility.isBot === false && visibleOodaEvent(event) &&
                event.occurredAt >= bounds.since && event.occurredAt < bounds.until &&
                event.occurredAt >= (seen.get(event.senderId)?.occurredAt ?? -Infinity)) seen.set(event.senderId, event);
          }, { maxEvents: request.maxSessionEvents, maxBytes: request.maxSessionBytes });
          if (status !== "ready") continue;
          for (const [externalId, event] of seen) {
            checkAbort();
            source.observeIdentity({ provider: branch.conversation.medium, accountScope, externalId,
              displayName: event.senderName ?? undefined, isBot: false, seenAt: new Date(event.occurredAt).toISOString() });
          }
        }
      }
      const inventoryRevision = ooda ? sourceRevision() : revision;
      const validate = () => {
        checkAbort();
        if (inventoryRevision !== sourceRevision() || jsonHash(prior ?? null) !== jsonHash(window() ?? null)) {
          throw new PeopleSourceConflict("People inventory sources changed; retry");
        }
      };
      const manifest = inventoryPeople({ ...request, now, people: source, timezone: prior?.timezone ?? request.timezone,
        day: prior?.localDay ?? request.day, exportRoot: join(root, "exports"), checkAbort, onCreate: artifacts.onCreate }, ooda);
      validate();
      importLegacyBacklog(request, review, source, manifest, checkAbort, artifacts.onCreate);
      review.planMissedWindows(manifest, checkAbort);
      let manifestFile = "";
      const publish = () => review.begin(manifest, published => {
        checkAbort();
        manifestFile = artifacts.manifest(published);
      }, validate, artifacts.committed);
      const run = other ? immediateTransaction(other, publish) : publish();
      return { ...run, manifestFile, backlog: review.backlog() };
    }, { alreadyLocked: true }));
  } finally {
    other?.close(); ledger?.close(); people?.close();
  }
}

export type PeopleInventoryResult = Awaited<ReturnType<typeof runInventory>>;
serveWorkerReader(parentPort!, runInventory);
