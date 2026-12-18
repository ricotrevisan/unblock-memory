import { parentPort, workerData } from "node:worker_threads";
import { ensureTemporalTable, inspectCluster, type ClusterRead } from "./analysis.js";
import type { TemporalAnnotation } from "./curation.js";
import { openQmdReadOnly } from "./qmd-sqlite.js";
import { serveWorkerReader } from "./worker-threads.js";

// Annotations are always passed from the manager's node:sqlite connection — never open unblock-memory.sqlite
// with better-sqlite3 in this process (two SQLite libraries in one PID share a POSIX lock owner).
export type ClusterReadRequest = ClusterRead & { annotations: TemporalAnnotation[] };

const { dbPath } = workerData as { dbPath: string };
serveWorkerReader(parentPort!, (request: ClusterReadRequest) => {
  const db = openQmdReadOnly(dbPath);
  try {
    // A read-only main database still permits the connection-private chronology projection.
    ensureTemporalTable(db);
    return inspectCluster(db, request, request.annotations);
  } finally { db.close(); }
});
