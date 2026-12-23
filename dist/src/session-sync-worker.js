/**
 * `worker_threads` entry for `streamSnapshot`: one session-sync pass's catalog query, transcript decompression and
 * Markdown projection off the gateway event loop. Quiet checks post one summary; projections stream windows.
 */
import { parentPort, workerData } from "node:worker_threads";
import { DEFAULTS } from "./defaults.js";
import { runWorkerSnapshot } from "./session-sync.js";
const port = parentPort;
const { request, control } = workerData;
// Slot 0 holds the last message batch the parent consumed (`-1` = aborted).
const acknowledged = new Int32Array(control);
const batchSize = DEFAULTS.sessionSync.unchangedBatchSize;
let postedMessages = 0;
let postedWindows = 0;
let metadataBatch = [];
const waitForAck = () => {
    Atomics.wait(acknowledged, 0, postedMessages - 1);
    if (Atomics.load(acknowledged, 0) < 0)
        throw new Error("session sync aborted");
};
const flushMetadataBatch = () => {
    if (!metadataBatch.length)
        return;
    const windows = metadataBatch;
    metadataBatch = [];
    port.postMessage({ type: "windows", windows });
    postedMessages += 1;
    postedWindows += windows.length;
    waitForAck();
};
try {
    const result = await runWorkerSnapshot(request, window => {
        if (window.transcript.state !== "ready") {
            metadataBatch.push(window);
            if (batchSize > 0 && metadataBatch.length >= batchSize)
                flushMetadataBatch();
            return;
        }
        flushMetadataBatch();
        port.postMessage({ type: "window", window });
        postedMessages += 1;
        postedWindows += 1;
        // Backpressure: block until the parent consumed this projected window, so at most one is ever in flight.
        waitForAck();
    });
    flushMetadataBatch();
    port.postMessage(result === undefined ? { type: "done", count: postedWindows } : { type: "unchanged", result });
}
catch (error) {
    port.postMessage({ type: "error", message: error instanceof Error ? error.message : String(error) });
}
