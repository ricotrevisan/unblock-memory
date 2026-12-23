/** One read-only transcript job per worker. Never send a live SQLite handle across threads. */
import { parentPort, workerData } from "node:worker_threads";
import type { TranscriptWorkerJob } from "./steward-transcript.js";
import { OodaTranscriptSource } from "./ooda-transcript-reader.js";

const job = workerData as TranscriptWorkerJob;
try {
  const descriptor = job.input.transcriptSource;
  using ooda = descriptor?.kind === "ooda" ? await OodaTranscriptSource.open(descriptor) : undefined;
  const value = job.pass === "captains-log"
    ? (await import("./steward-captains-log.js")).readCaptainsLogExcerpts(job.input, ooda)
    : (await import("./steward-expectations.js")).readExpectationExcerpts(job.input, ooda);
  parentPort!.postMessage({ ok: true, value });
} catch (error) {
  parentPort!.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
}
