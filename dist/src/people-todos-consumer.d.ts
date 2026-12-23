import type { DatabaseSync } from "node:sqlite";
import type { PeopleStore } from "./people-database.js";
export type ReconcilePeopleTodosOptions = {
    /** Read-only/shared handle on `unblock-memory.sqlite` to short-circuit when no open/overflow todos exist. */
    db: DatabaseSync;
    /** Lazily opens `PeopleStore` only when at least one open/overflow todo needs inspection. */
    openPeopleStore: () => PeopleStore;
    /** Maximum todos inspected per pass (`0` = unlimited). */
    maxTodosPerRun?: number;
    /** Age in minutes after which `incomplete_slack_identity` auto-resolves (`0` = never expire by age). */
    incompleteIdentityExpireMinutes: number;
    /** Age in minutes after which `soft_delete_review` auto-resolves (`0` = never expire by age). */
    softDeleteReviewExpireMinutes: number;
    /** Configured `people.todos.maxOpen` (`0` = unlimited), used to clear `__people_todo_overflow__` once back under capacity. */
    maxOpenTodos: number;
    nowMs?: number;
    signal?: AbortSignal;
};
export type ReconcilePeopleTodosResult = {
    examined: number;
    resolved: number;
    byKind: Record<string, number>;
};
/**
 * Deterministic, zero-LLM consumer for administrative `people_todos`:
 * - Resolves `needs_enrichment` once Slack directory sync populates `last_synced_at` / `is_bot` (or person deactivates).
 * - Resolves `soft_delete_review` once the person is restored, removed, or the configured review window elapses.
 * - Expires stale `incomplete_slack_identity` events after the configured window.
 * - Clears `__people_todo_overflow__` once open todos drop back below `maxOpenTodos`.
 */
export declare function reconcilePeopleTodos(options: ReconcilePeopleTodosOptions): ReconcilePeopleTodosResult;
