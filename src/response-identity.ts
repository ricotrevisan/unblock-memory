import { DEFAULTS } from "./defaults.js";
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MEMORY_DATABASE, readTableColumns } from "./memory-database.js";
import type { ResponseEpisode } from "./response-episodes.js";

export type ResponseHuman = { key: string; provider: string; accountScope: string; senderId: string; personId: string | null };

function confirmedHumanQuery(db: DatabaseSync) {
  const identities = readTableColumns(db, "person_identities"), people = readTableColumns(db, "people");
  if (!["person_id", "provider", "account_scope", "external_id", "is_bot"].every(name => identities.has(name)) ||
      !people.has("id") || !people.has("status")) return;
  // Archived people can retain identity rows for history. Only active people authorize audit evidence.
  return `SELECT i.provider, i.account_scope, i.external_id
    FROM person_identities i JOIN people p ON p.id = i.person_id
    WHERE p.status = 'active' AND i.is_bot = 0${identities.has("is_deactivated") ? " AND COALESCE(i.is_deactivated, 0) = 0" : ""}`;
}

/** Identity is trusted metadata, never inferred from names or transcript text. */
export class ResponsePeople {
  #db: DatabaseSync | undefined;
  constructor(path?: string) {
    // Dry-run audits must not migrate or create stores just to resolve identities.
    if (path && basename(path) === MEMORY_DATABASE && !existsSync(path)) path = join(dirname(path), "people.sqlite");
    if (!path || !existsSync(path)) return;
    try {
      this.#db = new DatabaseSync(path, { readOnly: true });
      this.#db.exec(`PRAGMA query_only=ON; PRAGMA busy_timeout=${DEFAULTS.sqlite.readerBusyTimeoutMs}`);
    } catch (error) { this.#db?.close(); throw error; }
  }
  confirmedHumanKeys(): ReadonlySet<string> {
    const query = this.#db && confirmedHumanQuery(this.#db);
    if (!this.#db || !query) return new Set();
    return new Set(this.#db.prepare(query).all().map(row => JSON.stringify([row.provider, row.account_scope, row.external_id])));
  }
  isConfirmedHuman(provider: string, accountScope: string, senderId: string): boolean {
    const query = this.#db && confirmedHumanQuery(this.#db);
    return !!query && !!this.#db?.prepare(`${query} AND i.provider=? AND i.account_scope=? AND i.external_id=?`)
      .get(provider, accountScope, senderId);
  }
  resolve(e: ResponseEpisode): ResponseHuman {
    const { accountId: accountScope, provider = "slack" } = e.session, senderId = e.senderId;
    let personId: string | null = null;
    if (accountScope) {
      try {
        const row = this.#db?.prepare(`SELECT p.id FROM people p JOIN person_identities i ON i.person_id=p.id
          WHERE i.provider=? AND i.account_scope=? AND i.external_id=? AND p.status='active'`).get(provider, accountScope, senderId);
        if (typeof row?.id === "string") personId = row.id;
      } catch { /* Optional people-store compatibility must not break the audit. */ }
    }
    return { key: JSON.stringify([provider, accountScope || `unknown-session:${e.session.sessionId}`, senderId]),
      provider, accountScope, senderId, personId };
  }
  close() { this.#db?.close(); }
}
