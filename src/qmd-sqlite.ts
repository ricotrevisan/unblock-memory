import { createRequire } from "node:module";
import type { QMDStore } from "@unblocklabs/qmd";
import { DEFAULTS } from "./defaults.js";

type QmdDb = QMDStore["internal"]["db"];
type QmdDatabaseCtor = new (
  path: string,
  options: { readonly: boolean; fileMustExist?: boolean; timeout: number },
) => QmdDb;

let cachedDatabase: QmdDatabaseCtor | undefined;

/**
 * Open a QMD index read-only through QMD's own `better-sqlite3` binding.
 * Never open QMD's index via `node:sqlite` in the same PID as `QmdMemoryManager`:
 * closing a second SQLite library's file descriptor drops POSIX locks for that PID on macOS.
 */
export function openQmdReadOnly(dbPath: string, timeoutMs = DEFAULTS.sqlite.readerBusyTimeoutMs): QmdDb {
  cachedDatabase ??= createRequire(import.meta.resolve("@unblocklabs/qmd"))("better-sqlite3") as QmdDatabaseCtor;
  return new cachedDatabase(dbPath, { readonly: true, fileMustExist: true, timeout: timeoutMs });
}
