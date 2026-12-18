import type { DatabaseSync } from "node:sqlite";
import type { PeopleStore } from "./people-database.js";
export declare function displayName(value: unknown): string | undefined;
export declare function opaqueValue(value: unknown, maxChars: number): string | undefined;
export declare function slackAvatarUrl(value: unknown): string | undefined;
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
    listUsers(params: {
        accountId: string;
        limit: number;
        cursor?: string;
        signal?: AbortSignal;
        onPage?: (entries: readonly SlackDirectoryEntry[]) => void | Promise<void>;
    }): Promise<{
        entries: readonly SlackDirectoryEntry[];
        nextCursor: string | null;
    }>;
};
export declare function syncSlackDirectory(params: {
    store: PeopleStore;
    reader: SlackDirectoryReader;
    accountId: string;
    limit: number;
    cursor?: string;
    signal?: AbortSignal;
    syncedAt?: string;
}): Promise<{
    created: number;
    updated: number;
    unchanged: number;
    skipped: number;
    failed: number;
    status: "ok";
    accountId: string;
    received: number;
    nextCursor: string | null;
}>;
export type SlackAutoSyncAttempt = {
    at: number;
    ok: boolean;
    permanent?: boolean;
};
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
export declare function syncStaleSlackDirectories(params: {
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
}): Promise<StaleSlackSyncResult>;
