import { parentPort, workerData } from "node:worker_threads";
import type { OutboundIntentRecord } from "@unblocklabs/ooda-sdk";
import { OodaTranscriptSource, oodaMessage, visibleOodaEvent } from "./ooda-transcript-reader.js";
import type { OodaTranscriptSourceDescriptor } from "./transcript-source.js";
import { messageText } from "./whisperer-context.js";
import { isExactControlToken } from "./synthetic-input.js";
import { serveWorkerReader } from "./worker-threads.js";

type Window = { from: number; through: number };
export type OutcomeTranscriptRequest = Window & ({ sessionId: string } | { runId: string });
export type OutcomeReply = { at: number; id: string };
export type OutcomeBranchEvidence = {
  generation: string;
  maxSeq: number;
  users: number[];
  replies: Map<string, OutcomeReply[]>;
};
export type OutcomeTranscriptResult = { intents: OutboundIntentRecord[] } | { branch?: OutcomeBranchEvidence };

const source = await OodaTranscriptSource.open(workerData as OodaTranscriptSourceDescriptor);
serveWorkerReader(parentPort!, (request: OutcomeTranscriptRequest): OutcomeTranscriptResult => {
  const { from, through } = request;
  if ("runId" in request) {
    return { intents: source.reader.listOutboundIntents({ runId: request.runId, sinceMs: from, limit: 0 })
      .filter(intent => intent.updatedAt <= through) };
  }
  const branch = source.branchMetadata(request.sessionId);
  if (!branch || branch.session.status === "archived") return {};
  const users: number[] = [], replies = new Map<string, OutcomeReply[]>();
  const status = source.scanWindow(branch, event => {
    if (!visibleOodaEvent(event)) return;
    if (event.kind === "user" && event.visibility.isBot === false) users.push(event.occurredAt);
    if (event.kind !== "assistant" || !event.runId) return;
    const raw = messageText(oodaMessage(event))?.text;
    if (!raw || !raw.replace(/^[\s`]+|[\s`]+$/gu, "") || isExactControlToken(raw, { stripBackticks: true })) return;
    const run = replies.get(event.runId) ?? [];
    if (!run.length) replies.set(event.runId, run);
    run.push({ at: event.occurredAt, id: event.eventId });
  }, { from, through });
  if (status !== "ready") throw new Error("Outcome transcript changed during scan");
  users.sort((a, b) => a - b);
  for (const run of replies.values()) run.sort((a, b) => a.at - b.at);
  return { branch: { generation: branch.rewriteGeneration, maxSeq: branch.maxSeq, users, replies } };
});
