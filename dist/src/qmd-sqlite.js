import { createRequire } from "node:module";
import { DEFAULTS } from "./defaults.js";
let cachedDatabase;
/**
 * Open a QMD index read-only through QMD's own `better-sqlite3` binding.
 * Never open QMD's index via `node:sqlite` in the same PID as `QmdMemoryManager`:
 * closing a second SQLite library's file descriptor drops POSIX locks for that PID on macOS.
 */
export function openQmdReadOnly(dbPath, timeoutMs = DEFAULTS.sqlite.readerBusyTimeoutMs) {
    cachedDatabase ??= createRequire(import.meta.resolve("@unblocklabs/qmd"))("better-sqlite3");
    return new cachedDatabase(dbPath, { readonly: true, fileMustExist: true, timeout: timeoutMs });
}
