import { parentPort, workerData } from "node:worker_threads";
import { ensureTemporalTable, inspectCluster } from "./analysis.js";
import { openQmdReadOnly } from "./qmd-sqlite.js";
import { serveWorkerReader } from "./worker-threads.js";
const { dbPath } = workerData;
serveWorkerReader(parentPort, (request) => {
    const db = openQmdReadOnly(dbPath);
    try {
        // A read-only main database still permits the connection-private chronology projection.
        ensureTemporalTable(db);
        return inspectCluster(db, request, request.annotations);
    }
    finally {
        db.close();
    }
});
