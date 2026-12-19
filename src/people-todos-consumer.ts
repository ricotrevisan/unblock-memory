import type { DatabaseSync } from "node:sqlite";
import { isRecord } from "./guards.js";
import { tableExists } from "./memory-database.js";
import type { PeopleStore, PeopleTodo } from "./people-database.js";

// Loaded by plain-Node Steward workers and OODA: keep this module free of `openclaw`.

const MINUTE_MS = 60_000;
const OVERFLOW_KEY = "__people_todo_overflow__";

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

function parseTodoContext(context: unknown): Record<string, unknown> {
  return isRecord(context) ? context : {};
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function isOlderThanMinutes(isoTimestamp: string, nowMs: number, expireMinutes: number): boolean {
  if (expireMinutes <= 0) return false;
  const parsed = Date.parse(isoTimestamp);
  return Number.isFinite(parsed) && nowMs - parsed >= expireMinutes * MINUTE_MS;
}

function resolveReasonForTodo(
  db: DatabaseSync,
  todo: PeopleTodo,
  nowMs: number,
  options: Pick<ReconcilePeopleTodosOptions, "incompleteIdentityExpireMinutes" | "softDeleteReviewExpireMinutes">,
): string | undefined {
  const ctx = parseTodoContext(todo.context);
  switch (todo.kind) {
    case "needs_enrichment": {
      const provider = asNonEmptyString(ctx.provider) ?? "slack";
      const accountScope = asNonEmptyString(ctx.accountScope);
      const externalId = asNonEmptyString(ctx.externalId);
      const personId = asNonEmptyString(ctx.personId);
      if (accountScope && externalId) {
        const identity = db.prepare(`
          SELECT i.last_synced_at, i.is_bot, p.status AS person_status
          FROM person_identities i
          LEFT JOIN people p ON p.id = i.person_id
          WHERE i.provider = ? AND i.account_scope = ? AND i.external_id = ?
        `).get(provider, accountScope, externalId) as
          | { last_synced_at: string | null; is_bot: number | null; person_status: string | null }
          | undefined;
        if (!identity) return "auto-resolved: referenced identity no longer exists";
        if (identity.last_synced_at !== null || identity.is_bot !== null) {
          return "auto-resolved: Slack directory identity synced";
        }
        if (identity.person_status !== "active") {
          return "auto-resolved: referenced person is no longer active";
        }
        return undefined;
      }
      if (personId) {
        const person = db.prepare("SELECT status FROM people WHERE id = ?").get(personId) as
          | { status: string }
          | undefined;
        if (!person || person.status !== "active") {
          return "auto-resolved: referenced person is no longer active";
        }
      }
      return undefined;
    }
    case "soft_delete_review": {
      const personId = asNonEmptyString(ctx.personId);
      if (personId) {
        const person = db.prepare("SELECT status FROM people WHERE id = ?").get(personId) as
          | { status: string }
          | undefined;
        if (!person) return "auto-resolved: soft-deleted person record removed";
        if (person.status === "active") return "auto-resolved: person restored to active status";
      }
      if (isOlderThanMinutes(todo.lastSeenAt, nowMs, options.softDeleteReviewExpireMinutes)) {
        return "auto-resolved: soft-delete review window elapsed";
      }
      return undefined;
    }
    case "incomplete_slack_identity": {
      if (isOlderThanMinutes(todo.lastSeenAt, nowMs, options.incompleteIdentityExpireMinutes)) {
        return "auto-resolved: stale incomplete Slack identity event expired";
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

/**
 * Deterministic, zero-LLM consumer for administrative `people_todos`:
 * - Resolves `needs_enrichment` once Slack directory sync populates `last_synced_at` / `is_bot` (or person deactivates).
 * - Resolves `soft_delete_review` once the person is restored, removed, or the configured review window elapses.
 * - Expires stale `incomplete_slack_identity` events after the configured window.
 * - Clears `__people_todo_overflow__` once open todos drop back below `maxOpenTodos`.
 */
export function reconcilePeopleTodos(options: ReconcilePeopleTodosOptions): ReconcilePeopleTodosResult {
  const empty: ReconcilePeopleTodosResult = { examined: 0, resolved: 0, byKind: {} };
  if (options.signal?.aborted) return empty;
  if (!tableExists(options.db, "people_todos")) return empty;
  const hasOpen = options.db
    .prepare("SELECT 1 FROM people_todos WHERE status IN ('open', 'overflow') LIMIT 1")
    .get();
  if (!hasOpen) return empty;

  const nowMs = options.nowMs ?? Date.now();
  const limit = Math.max(0, Math.floor(options.maxTodosPerRun ?? 0));
  const store = options.openPeopleStore();
  let examined = 0;
  let resolved = 0;
  const byKind: Record<string, number> = {};
  let sawOverflow = false;

  try {
    const todos = store.listTodos(limit, 0);
    const pendingResolutions: { deduplicationKey: string; kind: string; reason: string }[] = [];
    for (const todo of todos) {
      if (options.signal?.aborted) break;
      if (todo.status === "overflow" || todo.deduplicationKey === OVERFLOW_KEY) {
        sawOverflow = true;
        continue;
      }
      examined += 1;
      const reason = resolveReasonForTodo(options.db, todo, nowMs, options);
      if (!reason) continue;
      pendingResolutions.push({ deduplicationKey: todo.deduplicationKey, kind: todo.kind, reason });
    }
    if (pendingResolutions.length && !options.signal?.aborted) {
      const applyBatch = () => {
        for (const item of pendingResolutions) {
          if (store.resolveTodoByKey(item.deduplicationKey, item.reason)) {
            resolved += 1;
            byKind[item.kind] = (byKind[item.kind] ?? 0) + 1;
          }
        }
      };
      if (typeof store.inTransaction === "function") store.inTransaction(applyBatch);
      else applyBatch();
    }

    if (!options.signal?.aborted) {
      if (!sawOverflow) {
        const overflowRow = options.db
          .prepare("SELECT 1 FROM people_todos WHERE deduplication_key = ? AND status = 'overflow' LIMIT 1")
          .get(OVERFLOW_KEY);
        sawOverflow = Boolean(overflowRow);
      }
      if (sawOverflow) {
        const openCount = (
          options.db.prepare("SELECT COUNT(*) AS count FROM people_todos WHERE status = 'open'").get() as {
            count: number;
          }
        ).count;
        if (options.maxOpenTodos === 0 || openCount < options.maxOpenTodos) {
          if (store.resolveTodoByKey(OVERFLOW_KEY, "auto-resolved: open people_todos count is back below capacity")) {
            resolved += 1;
            byKind.overflow = (byKind.overflow ?? 0) + 1;
          }
        }
      }
    }
  } finally {
    store.close();
  }

  return { examined, resolved, byKind };
}
