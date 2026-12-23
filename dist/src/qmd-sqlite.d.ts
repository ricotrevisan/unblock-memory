import type { QMDStore } from "@unblocklabs/qmd";
type QmdDb = QMDStore["internal"]["db"];
/**
 * Open a QMD index read-only through QMD's own `better-sqlite3` binding.
 * Never open QMD's index via `node:sqlite` in the same PID as `QmdMemoryManager`:
 * closing a second SQLite library's file descriptor drops POSIX locks for that PID on macOS.
 */
export declare function openQmdReadOnly(dbPath: string, timeoutMs?: number): QmdDb;
export {};
