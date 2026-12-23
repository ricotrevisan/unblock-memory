import { DEFAULTS } from "./defaults.js";
import { existsSync } from "node:fs";
import { MessageChannel } from "node:worker_threads";
import { abortable } from "./abortable.js";
import { createDisposableLongSignal, setPeriodicTimer } from "./long-timer.js";
import { isSqliteBusy } from "./sqlite-busy.js";
import { HEARTBEAT_BUSY_TIMEOUT_MS } from "./work-store.js";
import { extractionProposalLimits, LEGACY_EXTRACTION_PROPOSAL_LIMITS } from "./extraction-config.js";
import { emptyProposalDrops, extractWithDecisionModel, validateExtractedMemories, EXTRACTION_VERSION, } from "./extraction-model.js";
import { buildCompleteRevision, emptyWouldPassAt, ExtractionLeaseLostError, extractionPolicyFingerprint, ExtractionStore, FUNNEL_WHAT_IF_THRESHOLDS, } from "./extraction-store.js";
import { bindExtractionPageReader } from "./extraction-source.js";
import { checkpointFence, prepareExtractionChunk } from "./extraction-chunk.js";
import { openWorkerReader, ReaderWorkerFailure, resolveWorkerSpec, serveWorkerReader } from "./worker-threads.js";
import { effectiveExtraction, resolveDecisionCredential, resolveExtractionCredential, sharesDecisionCredential, } from "./decision-client.js";
import { jsonHash } from "./json-hash.js";
function sessionOutcome(overrides = {}) {
    return { processed: 0, accepted: 0, rejected: 0, unchanged: 0, failed: 0, ...overrides };
}
function handleResetOrMissing(store, sessionId, page, owner, policyFingerprint) {
    if (page.kind !== "reset" && page.kind !== "missing")
        return false;
    store.reset(sessionId, page.kind === "reset" ? (page.cursor ?? null) : null, owner, policyFingerprint);
    return true;
}
async function validateProposals(params) {
    const { proposals, messages, newIds, apiKey, config, signal, validate } = params;
    const messageById = new Map(messages.map(m => [m.id, m]));
    const accepted = [];
    const rejections = { invalidEvidence: 0, stateTooLarge: 0, supportBelowThreshold: 0,
        retentionBelowThreshold: 0, notSupported: 0, evidenceUnavailable: 0 };
    const rejectedScores = [];
    const wouldPassAt = emptyWouldPassAt();
    const score = (value) => Math.round(value * 1000) / 1000;
    signal.throwIfAborted();
    const judgments = proposals.length ? await validate({
        proposals, messages, newIds,
        apiKey, endpoint: config.decisionModel.endpoint, model: config.decisionModel.model, signal,
        thresholds: { minSupport: config.extraction.minSupport, minRetention: config.extraction.minRetention },
        concurrency: config.extraction.validatorConcurrency ?? DEFAULTS.extraction.validatorConcurrency,
    }) : [];
    for (const [order, proposal] of proposals.entries()) {
        const judgment = judgments[order];
        if (!judgment.accepted) {
            if (judgment.reason !== "judged") {
                rejections[judgment.reason === "invalid_evidence" ? "invalidEvidence" : "stateTooLarge"]++;
                continue;
            }
            // Match validator order: support choice first, then support threshold, then retention threshold.
            // When a custom/mock validator omits `supportChoice`, infer `"n"` if both scores already cleared.
            const { scores, thresholds, supportChoice } = judgment;
            const choiceRejected = supportChoice !== undefined && supportChoice !== "supported";
            const gate = choiceRejected
                ? "n"
                : scores.supported < thresholds.minSupport
                    ? "s"
                    : scores.useful < thresholds.minRetention
                        ? "r"
                        : "n";
            rejections[gate === "s" ? "supportBelowThreshold" : gate === "r" ? "retentionBelowThreshold" : "notSupported"]++;
            rejectedScores.push([score(scores.supported), score(scores.useful), gate]);
            if (gate !== "n") {
                // Compute hypothetical validation passes from unrounded scores before serialization.
                for (const threshold of FUNNEL_WHAT_IF_THRESHOLDS) {
                    if (scores.supported >= threshold && scores.useful >= threshold) {
                        const key = String(threshold);
                        wouldPassAt[key]++;
                    }
                }
            }
            continue;
        }
        let observedAt = -Infinity;
        let missingEvidence = false;
        const mappedEvidence = [];
        for (const item of proposal.evidence) {
            const message = messageById.get(item.messageId);
            if (!message) {
                missingEvidence = true;
                break;
            }
            if (message.timestamp > observedAt)
                observedAt = message.timestamp;
            mappedEvidence.push({ ...item, messageId: message.sourceMessageId ?? item.messageId });
        }
        if (missingEvidence || !Number.isFinite(observedAt)) {
            rejections.evidenceUnavailable++;
            continue;
        }
        accepted.push({ proposal: { ...proposal, evidence: mappedEvidence }, judgment, observedAt });
    }
    const rejected = Object.values(rejections).reduce((sum, count) => sum + count, 0);
    return { accepted, rejected, rejections, rejectedScores, wouldPassAt };
}
async function processSession(params) {
    const { session, store, owner, config, since, version, policyFingerprint, keys, signal, leaseAbort, source, extract, validate, } = params;
    const extractionConfig = config.extraction;
    const verifyAnchors = async (anchors, verifiedFence) => {
        for (const cursor of anchors) {
            const fence = checkpointFence(cursor);
            if (fence === undefined)
                return false;
            if (fence === verifiedFence)
                continue;
            const page = await source.verify(fence);
            signal.throwIfAborted();
            if (page.kind === "unavailable")
                throw new Error("Source unavailable");
            if (page.kind !== "page")
                return false;
        }
        return true;
    };
    const proof = store.fencesToVerify(session.sessionId, !!keys, since, policyFingerprint);
    let matches;
    try {
        matches = proof !== null && await verifyAnchors(proof.beforeRead);
    }
    catch (error) {
        signal.throwIfAborted();
        if (error instanceof ReaderWorkerFailure)
            throw error;
        // Unavailability is not a rewrite; keep the proof for retry.
        store.error(session.sessionId, capacityFailure(error) ?? "source_unavailable", owner);
        return sessionOutcome({ processed: 1, failed: 1 });
    }
    if (!matches) {
        // Withdraw even without inference credentials; restart from the rewritten source.
        store.reset(session.sessionId, null, owner, policyFingerprint);
    }
    if (!keys) {
        if (matches)
            store.markVerified(session.sessionId, owner);
        return sessionOutcome();
    }
    const expectedCompleteRevision = session.sourceRevision === undefined
        ? undefined
        : buildCompleteRevision(session.sourceRevision, policyFingerprint);
    // Read-only fast path, after anchor verification: an already-complete session whose checkpoint() would
    // be a pure `resume` with no metadata write skips the write transaction (and its lease-renew fsync).
    if (expectedCompleteRevision !== undefined &&
        store.isUnchangedSession(session, owner, expectedCompleteRevision, policyFingerprint, since)) {
        return sessionOutcome({ unchanged: 1 });
    }
    const checkpoint = store.checkpoint(session, owner, since, policyFingerprint);
    if (expectedCompleteRevision !== undefined && checkpoint.completeRevision === expectedCompleteRevision) {
        return sessionOutcome({ unchanged: 1 });
    }
    let stage = "read";
    try {
        const page = await source.chunk({
            cursor: checkpoint.cursor,
            context: checkpoint.context, historyMessages: extractionConfig.historyMessages, since: checkpoint.since,
        });
        signal.throwIfAborted();
        if (page.kind === "unavailable") {
            store.error(session.sessionId, "source_unavailable", owner);
            return sessionOutcome({ processed: 1, failed: 1 });
        }
        if (handleResetOrMissing(store, session.sessionId, page, owner, policyFingerprint)) {
            return sessionOutcome({ processed: 1 });
        }
        const replayAnchors = matches ? (proof?.retained ?? []).filter(fence => fence !== checkpoint.cursor) : [];
        const replayMatches = async (verifiedFence) => {
            if (await verifyAnchors(replayAnchors, verifiedFence))
                return true;
            store.reset(session.sessionId, null, owner, policyFingerprint);
            return false;
        };
        // Skipped source rows are not extraction evidence. Keep the last content checkpoint
        // and record the exhausted revision so a synthetic-only window is not rescanned.
        if (!page.newIds.length) {
            if (replayAnchors.length && !await replayMatches()) {
                return sessionOutcome({ processed: 1 });
            }
            store.completeEmpty({
                sessionId: session.sessionId,
                expected: checkpoint.cursor,
                owner,
                completeRevision: page.exhausted ? expectedCompleteRevision : undefined,
                policyFingerprint,
            });
            return sessionOutcome({ unchanged: 1 });
        }
        const messages = page.messages;
        const newIds = page.eligibleIds;
        const effExtraction = effectiveExtraction(config.decisionModel, config.extractionModel);
        stage = "propose";
        const drops = emptyProposalDrops();
        const proposals = newIds.length ? await extract({ messages, newIds, apiKey: keys.extractor, signal,
            ...extractionProposalLimits(extractionConfig),
            endpoint: effExtraction.endpoint ?? null, model: effExtraction.model }, page.inputTokens, drops) : [];
        stage = "validate";
        const { accepted, rejected, rejections, rejectedScores, wouldPassAt } = await validateProposals({
            proposals,
            messages,
            newIds,
            apiKey: keys.validator,
            config,
            signal,
            validate,
        });
        // A branch rewrite during inference invalidates its proposals. Appends are safe and processed next time.
        const check = await source.verify(page.fence);
        signal.throwIfAborted();
        if (handleResetOrMissing(store, session.sessionId, check, owner, policyFingerprint)) {
            return sessionOutcome({ processed: 1, rejected });
        }
        if (check.kind === "unavailable")
            throw new Error("Source changed during extraction");
        // The rewind can start on a different branch after the first anchor check. Verify the
        // inherited proof after verifying this chunk, before committing new facts or retiring anchors.
        if (replayAnchors.length && !await replayMatches(page.fence)) {
            return sessionOutcome({ processed: 1, rejected });
        }
        stage = "commit";
        const written = store.commit({
            session,
            expected: checkpoint.cursor,
            cursor: page.cursor,
            context: page.context,
            accepted,
            owner,
            version,
            replayedFences: page.exhausted ? replayAnchors : undefined,
            completeRevision: page.exhausted ? expectedCompleteRevision : undefined,
            policyFingerprint,
            funnel: { newMessages: newIds.length, drops, proposed: proposals.length, rejections, rejectedScores, wouldPassAt, accepted: accepted.length },
        });
        return sessionOutcome({ processed: 1, accepted: written, rejected, more: !page.exhausted });
    }
    catch (error) {
        if (error instanceof ExtractionLeaseLostError) {
            leaseAbort.abort(error);
            throw error;
        }
        signal.throwIfAborted();
        if (error instanceof ReaderWorkerFailure)
            throw error;
        store.error(session.sessionId, capacityFailure(error) ?? `${stage}_failed`, owner);
        return sessionOutcome({ processed: 1, failed: 1 });
    }
}
function capacityFailure(error) {
    // Error subclasses are not preserved by structured clone.
    return error instanceof Error && /^Transcript entry requires \d+ bytes, exceeding the OpenClaw SDK's 64 MiB read capacity$/u.test(error.message)
        ? error.message : undefined;
}
/** Legacy validator state budget; only a raised/lowered budget changes the fingerprint (legacy parity). */
const LEGACY_VALIDATOR_BATCH_MAX_STATE_BYTES = 240_000;
/**
 * Legacy model slots frozen to the v0.15.x default so swapping `decisionModel.model` or `extractionModel.model`
 * resumes from existing checkpoints instead of replaying full histories (and v0.15.x upgrades stay forward-only).
 */
const LEGACY_FINGERPRINT_MODEL = "liquid/d1.2-ultra";
/**
 * Extends the legacy fingerprint only with settings that differ from their legacy values, so an unchanged node keeps
 * its cursor while a changed proposal limit or validator state budget reopens previously judged deltas.
 */
export function extractionRunFingerprint(legacyFingerprint, config, validatorBatchMaxStateBytes = DEFAULTS.extraction.validatorBatchMaxStateBytes) {
    const proposalLimits = extractionProposalLimits(config);
    const limitOverrides = Object.fromEntries(Object.entries(proposalLimits).filter(([key, value]) => value !== LEGACY_EXTRACTION_PROPOSAL_LIMITS[key]));
    const overrides = {
        ...(Object.keys(limitOverrides).length ? { proposalLimits: limitOverrides } : {}),
        ...(validatorBatchMaxStateBytes !== LEGACY_VALIDATOR_BATCH_MAX_STATE_BYTES ? { validatorBatchMaxStateBytes } : {}),
    };
    return Object.keys(overrides).length ? jsonHash({ legacyFingerprint, ...overrides }) : legacyFingerprint;
}
function openExtractionTranscriptBridge(params) {
    const workerSpec = resolveWorkerSpec(new URL("./extraction-transcript-worker.ts", import.meta.url));
    if (params.ooda) {
        const reader = openWorkerReader(workerSpec, { signal: params.signal, workerData: { transcriptSource: params.ooda } });
        return { reader, close: () => reader.close() };
    }
    if (!params.needsWorker)
        return undefined;
    const channel = new MessageChannel();
    let reader;
    try {
        serveWorkerReader(channel.port1, (request) => {
            params.signal.throwIfAborted();
            if (!params.readDelta)
                throw new Error("Host visible transcript API unavailable");
            return abortable(params.readDelta(request), params.signal);
        });
        reader = openWorkerReader(workerSpec, { signal: params.signal, workerData: { host: channel.port2 }, transferList: [channel.port2] });
    }
    catch (error) {
        channel.port1.close();
        if (!reader)
            channel.port2.close();
        throw error;
    }
    const activeReader = reader;
    return {
        reader: activeReader,
        async close() {
            channel.port1.close();
            await activeReader.close();
        },
    };
}
export async function runExtraction(params) {
    const config = params.config.extraction;
    if (!config.enabled)
        return { status: "disabled" };
    params.signal.throwIfAborted();
    const missingDecisionCredential = "Decision model API key not configured";
    const missingExtractionCredential = "Extraction model API key not configured";
    const shareCred = sharesDecisionCredential(params.config.decisionModel, params.config.extractionModel);
    const resolveCredentials = async (sig) => {
        if (shareCred) {
            const key = await abortable(resolveDecisionCredential(params.config.decisionModel, params.hostCredential), sig);
            return key ? { keys: { extractor: key, validator: key } } : { missingReason: missingDecisionCredential };
        }
        const [validator, extractor] = await Promise.all([
            abortable(resolveDecisionCredential(params.config.decisionModel, params.hostCredential), sig),
            abortable(resolveExtractionCredential(params.config.decisionModel, params.config.extractionModel, params.hostCredential), sig),
        ]);
        if (!validator)
            return { missingReason: missingDecisionCredential };
        if (!extractor)
            return { missingReason: missingExtractionCredential };
        return { keys: { extractor, validator } };
    };
    // Without a previous store there is nothing to withdraw. Don't initialize one just to report missing credentials.
    const existing = existsSync(params.storePath);
    const initialResolved = existing ? undefined : await resolveCredentials(params.signal);
    params.signal.throwIfAborted();
    if (!existing && !initialResolved?.keys) {
        return { status: "unavailable", reason: initialResolved?.missingReason ?? missingDecisionCredential };
    }
    const store = new ExtractionStore(params.storePath);
    const owner = store.claim(params.scheduled ?? false, config.intervalMinutes * 60_000);
    if (!owner) {
        store.close();
        return { status: "not_due_or_busy" };
    }
    const leaseAbort = new AbortController();
    const runDeadline = createDisposableLongSignal(DEFAULTS.extraction.runTimeoutMs);
    const signal = AbortSignal.any([params.signal, leaseAbort.signal, runDeadline.signal]);
    const heartbeat = setPeriodicTimer(() => {
        try {
            store.renew(owner, { busyTimeoutMs: HEARTBEAT_BUSY_TIMEOUT_MS });
        }
        catch (error) {
            if (isSqliteBusy(error))
                return;
            heartbeat.clear();
            leaseAbort.abort(error);
        }
    }, DEFAULTS.extraction.heartbeatMs, { unref: true });
    let processed = 0, acceptedCount = 0, rejectedCount = 0, unchanged = 0, failed = 0;
    const descriptor = params.transcriptSource;
    const ooda = descriptor?.kind === "ooda" ? descriptor : undefined;
    const databasePath = params.databasePath ?? descriptor?.dbPath;
    let bridge;
    const extract = params.extract ?? extractWithDecisionModel;
    const validate = params.validate ?? validateExtractedMemories;
    const version = params.version ?? EXTRACTION_VERSION;
    const legacyFingerprint = extractionPolicyFingerprint({
        version,
        historyMessages: config.historyMessages,
        minSupport: config.minSupport,
        minRetention: config.minRetention,
        minReplacement: config.minReplacement,
        extractorModel: LEGACY_FINGERPRINT_MODEL,
        validatorModel: LEGACY_FINGERPRINT_MODEL,
    });
    const policyFingerprint = extractionRunFingerprint(legacyFingerprint, config);
    try {
        bridge = openExtractionTranscriptBridge({
            ooda,
            needsWorker: !params.readPage || databasePath !== undefined,
            readDelta: params.readDelta,
            signal,
        });
        const sessions = ooda && bridge
            ? await bridge.reader.request({ op: "ooda-catalog", chatTypes: config.chatTypes })
            : databasePath !== undefined && bridge
                ? await bridge.reader.request({ op: "catalog", args: [databasePath, params.agentId, config.chatTypes] })
                : params.sessions?.() ?? [];
        const visible = new Set(sessions.map(s => s.sessionId));
        const active = new Set(store.db.prepare("SELECT DISTINCT session_id FROM extracted_memories WHERE status='active'").all()
            .map(({ session_id }) => String(session_id)));
        for (const sessionId of active)
            if (!visible.has(sessionId))
                store.reset(sessionId, null, owner);
        if (params.sessionId && !visible.has(params.sessionId))
            throw new Error("Unknown or unapproved extraction session");
        let keys = initialResolved?.keys;
        let missingReason = initialResolved?.missingReason;
        let credentialFailure;
        if (!keys) {
            try {
                const resolved = await resolveCredentials(signal);
                keys = resolved.keys;
                missingReason = resolved.missingReason;
            }
            catch (error) {
                credentialFailure = { error };
            }
        }
        signal.throwIfAborted();
        // Oldest last-checked first: bounded runs must not starve later sessions.
        const checked = new Map(store.db.prepare("SELECT session_id,updated_at FROM extraction_sessions").all()
            .map(r => [String(r.session_id), Number(r.updated_at)]));
        sessions.sort((a, b) => (checked.get(a.sessionId) ?? 0) - (checked.get(b.sessionId) ?? 0));
        // Keep a bounded pass fair; an unlimited pass revisits only sessions that committed a partial chunk.
        const unlimited = config.maxBatches === 0 || config.maxBatches === Infinity;
        let attempted = 0;
        for (let pending = sessions; pending.length;) {
            const next = [];
            for (const session of pending) {
                signal.throwIfAborted();
                if (params.sessionId && params.sessionId !== session.sessionId)
                    continue;
                if (!keys && !active.has(session.sessionId))
                    continue;
                if (!checked.has(session.sessionId) && (session.changedAt ?? Infinity) < (params.since ?? store.liveSince()))
                    continue;
                if (!unlimited && attempted >= config.maxBatches)
                    break;
                const scope = { agentId: params.agentId, agentName: params.agentName, session, syntheticInput: params.config.syntheticInput,
                    maxEntryBytes: config.maxEntryBytes };
                const fetchPage = params.readPage && bindExtractionPageReader({ ...scope, signal, readPage: params.readPage });
                let source;
                if (fetchPage) {
                    source = { verify: fetchPage, chunk: input => prepareExtractionChunk(input, fetchPage) };
                }
                else if (bridge) {
                    const reader = bridge.reader;
                    source = {
                        verify: cursor => reader.request({ ...scope, op: "verify", cursor }),
                        chunk: input => reader.request({ ...scope, op: "chunk", input }),
                    };
                }
                else {
                    throw new Error("Extraction transcript bridge unavailable");
                }
                const outcome = await processSession({
                    session,
                    store,
                    owner,
                    config: params.config,
                    since: params.since,
                    version,
                    policyFingerprint,
                    keys,
                    signal,
                    leaseAbort,
                    source,
                    extract,
                    validate,
                });
                attempted += keys ? outcome.processed : 1;
                processed += outcome.processed;
                acceptedCount += outcome.accepted;
                rejectedCount += outcome.rejected;
                unchanged += outcome.unchanged;
                failed += outcome.failed;
                if (unlimited && outcome.more)
                    next.push(session);
            }
            pending = next;
        }
        if (credentialFailure)
            throw credentialFailure.error;
        if (!keys)
            return { status: "unavailable", reason: missingReason ?? missingDecisionCredential };
        return { status: "completed", processed, accepted: acceptedCount, rejected: rejectedCount, unchanged, failed };
    }
    finally {
        runDeadline?.dispose();
        await bridge?.close();
        heartbeat.clear();
        try {
            store.release(owner);
        }
        finally {
            store.close();
        }
    }
}
