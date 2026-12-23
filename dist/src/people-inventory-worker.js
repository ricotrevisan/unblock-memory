var __addDisposableResource = (this && this.__addDisposableResource) || function (env, value, async) {
    if (value !== null && value !== void 0) {
        if (typeof value !== "object" && typeof value !== "function") throw new TypeError("Object expected.");
        var dispose, inner;
        if (async) {
            if (!Symbol.asyncDispose) throw new TypeError("Symbol.asyncDispose is not defined.");
            dispose = value[Symbol.asyncDispose];
        }
        if (dispose === void 0) {
            if (!Symbol.dispose) throw new TypeError("Symbol.dispose is not defined.");
            dispose = value[Symbol.dispose];
            if (async) inner = dispose;
        }
        if (typeof dispose !== "function") throw new TypeError("Object not disposable.");
        if (inner) dispose = function() { try { inner.call(this); } catch (e) { return Promise.reject(e); } };
        env.stack.push({ value: value, dispose: dispose, async: async });
    }
    else if (async) {
        env.stack.push({ async: true });
    }
    return value;
};
var __disposeResources = (this && this.__disposeResources) || (function (SuppressedError) {
    return function (env) {
        function fail(e) {
            env.error = env.hasError ? new SuppressedError(e, env.error, "An error was suppressed during disposal.") : e;
            env.hasError = true;
        }
        var r, s = 0;
        function next() {
            while (r = env.stack.pop()) {
                try {
                    if (!r.async && s === 1) return s = 0, env.stack.push(r), Promise.resolve().then(next);
                    if (r.dispose) {
                        var result = r.dispose.call(r.value);
                        if (r.async) return s |= 2, Promise.resolve(result).then(next, function(e) { fail(e); return next(); });
                    }
                    else s |= 1;
                }
                catch (e) {
                    fail(e);
                }
            }
            if (s === 1) return env.hasError ? Promise.reject(env.error) : Promise.resolve();
            if (env.hasError) throw env.error;
        }
        return next();
    };
})(typeof SuppressedError === "function" ? SuppressedError : function (error, suppressed, message) {
    var e = new Error(message);
    return e.name = "SuppressedError", e.error = error, e.suppressed = suppressed, e;
});
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parentPort } from "node:worker_threads";
import { nonBlank, record } from "./guards.js";
import { jsonHash } from "./json-hash.js";
import { dossierAssertions, inventoryPeople, privateJson, withPeopleArtifacts } from "./people-learning-inventory.js";
import { PeopleLearningStore, PeopleSourceConflict, peopleSourceRevision, retryPeopleSource } from "./people-learning-store.js";
import { immediateTransaction } from "./memory-database.js";
import { reviewWindow } from "./people-learning-time.js";
import { PeopleStore } from "./people-database.js";
import { serveWorkerReader } from "./worker-threads.js";
import { OodaTranscriptSource, visibleOodaEvent } from "./ooda-transcript-reader.js";
function importLegacyBacklog(request, ledger, people, manifest, checkAbort, onCreate) {
    const { legacyPath, workspaceOwners, agentId, root, legacyBacklogMaxBytes: maxBytes = 1024 * 1024 } = request;
    if (!existsSync(legacyPath))
        return;
    let legacy;
    try {
        if (maxBytes > 0 && statSync(legacyPath).size > maxBytes)
            throw new Error("Legacy backlog over read budget");
        legacy = JSON.parse(readFileSync(legacyPath, "utf8"));
    }
    catch {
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
    if (owner !== agentId)
        return;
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
async function runInventory(request) {
    const env_1 = { stack: [], error: void 0, hasError: false };
    try {
        const cancelled = new Int32Array(request.control);
        const checkAbort = () => { if (Atomics.load(cancelled, 0))
            throw new Error("People inventory cancelled"); };
        checkAbort();
        const { root, agentId, kind } = request;
        let people, ledger, other;
        const ooda = __addDisposableResource(env_1, request.transcriptSource?.kind === "ooda" ? await OodaTranscriptSource.open(request.transcriptSource) : undefined, false);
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
                        if (session.status === "archived" || !["user", "api", "cli"].includes(session.lane))
                            continue;
                        if (activeSessionIds !== null && !activeSessionIds.has(session.sessionId))
                            continue;
                        const branch = ooda.branchMetadata(session.sessionId);
                        const accountScope = nonBlank(branch?.conversation.accountId);
                        if (!branch || !accountScope)
                            continue;
                        const seen = new Map();
                        const status = ooda.scanBranch(branch, event => {
                            checkAbort();
                            if (event.kind === "user" && event.senderId && event.visibility.isBot === false && visibleOodaEvent(event) &&
                                event.occurredAt >= bounds.since && event.occurredAt < bounds.until &&
                                event.occurredAt >= (seen.get(event.senderId)?.occurredAt ?? -Infinity))
                                seen.set(event.senderId, event);
                        }, { maxEvents: request.maxSessionEvents, maxBytes: request.maxSessionBytes });
                        if (status !== "ready")
                            continue;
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
        }
        finally {
            other?.close();
            ledger?.close();
            people?.close();
        }
    }
    catch (e_1) {
        env_1.error = e_1;
        env_1.hasError = true;
    }
    finally {
        __disposeResources(env_1);
    }
}
serveWorkerReader(parentPort, runInventory);
