import type { DatabaseSync } from "node:sqlite";
import type { PeopleStore } from "./people-database.js";
import { DEFAULTS } from "./defaults.js";
import { nonBlank } from "./guards.js";
import { tableExists } from "./memory-database.js";

export function displayName(value: unknown): string | undefined {
  return nonBlank(value)?.slice(0, DEFAULTS.people.slackDisplayNameMaxChars)
    .replace(/\p{Cs}/gu, "").trimEnd() || undefined;
}

export function opaqueValue(value: unknown, maxChars: number): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= maxChars &&
    !/[\s\p{Cc}\p{Cs}]/u.test(value) ? value : undefined;
}

export function slackAvatarUrl(value: unknown): string | undefined {
  const url = opaqueValue(value, DEFAULTS.people.slackAvatarUrlMaxChars);
  if (!url || !/^https?:\/\//iu.test(url)) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.username || parsed.password ? undefined : url;
  } catch {
    return undefined;
  }
}

export type SlackDirectoryEntry = {
  id: string;
  name?: string;
  handle?: string;
  avatarUrl?: string;
  isBot?: boolean;
  isDeactivated?: boolean;
};

export type SlackDirectoryReader = {
  /**
   * With `onPage`, each validated page is handed over as it arrives (and not returned in `entries`), so an unlimited
   * directory is never buffered whole and cancelling between pages keeps what was already written.
   */
  listUsers(params: { accountId: string; limit: number; cursor?: string; signal?: AbortSignal;
    onPage?: (entries: readonly SlackDirectoryEntry[]) => void | Promise<void> }): Promise<{
    entries: readonly SlackDirectoryEntry[];
    nextCursor: string | null;
  }>;
};

export async function syncSlackDirectory(params: {
  store: PeopleStore;
  reader: SlackDirectoryReader;
  accountId: string;
  limit: number;
  cursor?: string;
  signal?: AbortSignal;
  syncedAt?: string;
}) {
  const counts = { created: 0, updated: 0, unchanged: 0, skipped: 0, failed: 0 };
  const syncedAt = params.syncedAt ?? new Date().toISOString();
  let received = 0;
  const writeEntry = (entry: SlackDirectoryEntry) => {
    const externalId = opaqueValue(entry.id, DEFAULTS.people.slackIdMaxChars);
    if (!externalId) {
      counts.skipped += 1;
      return;
    }
    const name = displayName(entry.name);
    const handle = opaqueValue(entry.handle, DEFAULTS.people.slackHandleMaxChars);
    const avatarUrl = slackAvatarUrl(entry.avatarUrl);
    try {
      const existing = params.store.findIdentity("slack", params.accountId, externalId);
      const existingPerson = existing ? params.store.getPerson(existing.personId) : undefined;
      if (existing && existingPerson?.status !== "active") {
        counts.skipped += 1;
        return;
      }
      const changed =
        existing !== undefined &&
        ((name !== undefined && name !== existing.displayName) ||
          (handle !== undefined && handle !== existing.handle) ||
          (avatarUrl !== undefined && avatarUrl !== existing.avatarUrl) ||
          (entry.isBot !== undefined && entry.isBot !== existing.isBot) ||
          (entry.isDeactivated !== undefined && entry.isDeactivated !== existing.isDeactivated));
      const result = params.store.upsertIdentity({
        provider: "slack",
        accountScope: params.accountId,
        externalId,
        displayName: name,
        handle,
        avatarUrl,
        isBot: entry.isBot,
        isDeactivated: entry.isDeactivated,
        syncedAt,
      });
      if (result.created) counts.created += 1;
      else if (changed || result.person.displayName !== existingPerson?.displayName) counts.updated += 1;
      else counts.unchanged += 1;
    } catch {
      counts.failed += 1;
    }
  };
  const write = async (entries: readonly SlackDirectoryEntry[]) => {
    let sinceYield = 0;
    for (const entry of entries) {
      params.signal?.throwIfAborted();
      received += 1;
      const before = Date.now();
      const prevFailed = counts.failed;
      writeEntry(entry);
      sinceYield += 1;
      // Yield promptly on lock contention/failures or periodically so cancellation and gateway I/O never stall for a full page.
      if (sinceYield >= 8 || counts.failed > prevFailed || Date.now() - before >= 15) {
        sinceYield = 0;
        await new Promise(resolve => setImmediate(resolve));
      }
    }
  };
  // Pages are written as they arrive; a reader that does not stream returns its entries instead.
  const { entries, nextCursor } = await params.reader.listUsers({
    accountId: params.accountId,
    limit: params.limit,
    cursor: params.cursor,
    signal: params.signal,
    onPage: write,
  });
  params.signal?.throwIfAborted();
  await write(entries);
  return {
    status: "ok" as const,
    accountId: params.accountId,
    received,
    nextCursor,
    ...counts,
  };
}

const SLACK_AUTO_SYNC_ERROR_RETRY_MS = 60 * 60_000;

export type SlackAutoSyncAttempt = { at: number; ok: boolean; permanent?: boolean };

export type StaleSlackSyncResult = {
  accountsSynced: number;
  created: number;
  updated: number;
  failed: number;
};

/**
 * Keeps Slack `person_identities.is_bot` / `last_synced_at` fresh before People Learning inventories sessions.
 * Without `is_bot = 0`, hosts whose events emit `senderKind: "unknown"` drop every human message as unmapped.
 * Syncs each distinct Slack `account_scope` when stale (`>= intervalMinutes`), once on startup when any row has
 * `is_bot IS NULL`, or after the error retry window when a prior sync failed (even if earlier pages already wrote
 * `last_synced_at`). `attemptedAt` bounds retries so permanently-unknown external/deleted users never cause hourly loops.
 */
export async function syncStaleSlackDirectories(params: {
  db: DatabaseSync;
  dbPath: string;
  openPeopleStore: () => PeopleStore;
  reader: SlackDirectoryReader;
  intervalMinutes: number;
  maxEntriesPerRun: number;
  attemptedAt: Map<string, SlackAutoSyncAttempt>;
  now?: () => number;
  signal?: AbortSignal;
  warn?: (message: string) => void;
}): Promise<StaleSlackSyncResult> {
  const summary: StaleSlackSyncResult = { accountsSynced: 0, created: 0, updated: 0, failed: 0 };
  if (params.intervalMinutes <= 0 || params.signal?.aborted || !tableExists(params.db, "person_identities")) {
    return summary;
  }
  const rows = params.db.prepare(`
    SELECT account_scope,
           SUM(CASE WHEN is_bot IS NULL THEN 1 ELSE 0 END) AS unknown_bot_count,
           MAX(last_synced_at) AS last_synced_at
    FROM person_identities
    WHERE provider = 'slack'
    GROUP BY account_scope
  `).all() as { account_scope: string; unknown_bot_count: number; last_synced_at: string | null }[];
  if (!rows.length) return summary;

  const now = params.now ?? Date.now;
  const intervalMs = params.intervalMinutes * 60_000;
  const dueAccounts: string[] = [];
  const nowMs = now();
  for (const row of rows) {
    const accountScope = nonBlank(row.account_scope);
    if (!accountScope) continue;
    const key = JSON.stringify([params.dbPath, accountScope]);
    const lastAttempt = params.attemptedAt.get(key);
    if (lastAttempt !== undefined) {
      if (lastAttempt.ok) {
        if (nowMs - lastAttempt.at < intervalMs) continue;
      } else {
        // A prior pass failed (possibly mid-page after writing last_synced_at): retry once the backoff expires.
        const retryMs = lastAttempt.permanent ? intervalMs : Math.min(intervalMs, SLACK_AUTO_SYNC_ERROR_RETRY_MS);
        if (nowMs - lastAttempt.at >= retryMs) dueAccounts.push(accountScope);
        continue;
      }
    }
    const syncedMs = row.last_synced_at ? Date.parse(row.last_synced_at) : NaN;
    const stale = Number.isNaN(syncedMs) || nowMs - syncedMs >= intervalMs;
    const needsBotBackfill = Number(row.unknown_bot_count) > 0 && lastAttempt === undefined;
    if (stale || needsBotBackfill) dueAccounts.push(accountScope);
  }
  if (!dueAccounts.length) return summary;

  const store = params.openPeopleStore();
  try {
    for (const accountId of dueAccounts) {
      if (params.signal?.aborted) break;
      const key = JSON.stringify([params.dbPath, accountId]);
      const attemptMs = now();
      try {
        const res = await syncSlackDirectory({
          store,
          reader: params.reader,
          accountId,
          limit: params.maxEntriesPerRun,
          signal: params.signal,
          syncedAt: new Date(attemptMs).toISOString(),
        });
        params.attemptedAt.set(key, { at: attemptMs, ok: true });
        summary.accountsSynced += 1;
        summary.created += res.created;
        summary.updated += res.updated;
        summary.failed += res.failed;
      } catch (error) {
        if (params.signal?.aborted) break;
        const message = error instanceof Error ? error.message : String(error);
        const permanent = /accountId does not match/iu.test(message);
        params.attemptedAt.set(key, { at: attemptMs, ok: false, ...(permanent ? { permanent: true } : {}) });
        summary.failed += 1;
        params.warn?.(`unblock-memory slack directory auto-sync (${accountId}): ${message}`);
      }
    }
  } finally {
    store.close();
  }
  return summary;
}
