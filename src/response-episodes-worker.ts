/** One audit's ordered transcript requests on one read-only connection. */
import { lstatSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import { OodaResponseTranscriptReader, ResponseTranscriptReader, type ResponseTranscriptRequest, type ResponseTranscriptWorkerData } from "./response-episodes.js";
import { serveWorkerReader } from "./worker-threads.js";
import { OodaTranscriptSource } from "./ooda-transcript-reader.js";

const descriptor = workerData as ResponseTranscriptWorkerData;
const { dbPath: databasePath, agentId } = descriptor;
const confirmedHumans = descriptor.confirmedHumans && new Set(descriptor.confirmedHumans);
let reader: ResponseTranscriptReader | undefined, identity: string | undefined;
let ooda: OodaResponseTranscriptReader | undefined;
serveWorkerReader(parentPort!, async (request: ResponseTranscriptRequest) => {
  if (descriptor.kind === "ooda") {
    ooda ??= new OodaResponseTranscriptReader(await OodaTranscriptSource.open(descriptor));
    switch (request.op) {
      case "sessions": return ooda.sessions(request.config, request.now, request.after);
      case "candidates": return ooda.candidates(request.config, request.since, request.after);
      case "admit": return ooda.admit(request.input, request.config, request.since, request.previousRevision);
      case "read": return (await ooda.admit(request.input, request.config, undefined, request.previousRevision)).value;
    }
  }
  const stat = lstatSync(databasePath, { bigint: true });
  if (!stat.isFile()) throw new Error("Response Audit transcript database must be a regular file, not a symlink");
  const current = `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
  if (!reader || identity !== current) {
    reader?.close();
    reader = undefined;
    reader = new ResponseTranscriptReader(databasePath, agentId, confirmedHumans);
    identity = current;
  }
  switch (request.op) {
    case "sessions": return reader.sessions(request.config, request.now, request.after);
    case "candidates": return reader.candidates(request.config, request.since, request.after);
    case "admit": return reader.admit(request.input, request.config, request.since, request.previousRevision);
    case "read": return reader.read(request.input, request.config, request.previousRevision);
  }
});
