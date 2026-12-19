import { isRecord } from "./guards.js";
import { tableExists } from "./memory-database.js";
// Loaded by plain-Node Steward workers and OODA: keep this module free of `openclaw`.
const MINUTE_MS = 60_000;
const OVERFLOW_KEY = "__people_todo_overflow__";
function parseTodoContext(context) {
    return isRecord(context) ? context : {};
}
function asNonEmptyString(value) {
    return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}
function isOlderThanMinutes(isoTimestamp, nowMs, expireMinutes) {
    if (expireMinutes <= 0)
        return false;
    const parsed = Date.parse(isoTimestamp);
    return Number.isFinite(parsed) && nowMs - parsed >= expireMinutes * MINUTE_MS;
}
function resolveReasonForTodo(db, todo, nowMs, options) {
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
        `).get(provider, accountScope, externalId);
                if (!identity)
                    return "auto-resolved: referenced identity no longer exists";
                if (identity.last_synced_at !== null || identity.is_bot !== null) {
                    return "auto-resolved: Slack directory identity synced";
                }
                if (identity.person_status !== "active") {
                    return "auto-resolved: referenced person is no longer active";
                }
                return undefined;
            }
            if (personId) {
                const person = db.prepare("SELECT status FROM people WHERE id = ?").get(personId);
                if (!person || person.status !== "active") {
                    return "auto-resolved: referenced person is no longer active";
                }
            }
            return undefined;
        }
        case "soft_delete_review": {
            const personId = asNonEmptyString(ctx.personId);
            if (personId) {
                const person = db.prepare("SELECT status FROM people WHERE id = ?").get(personId);
                if (!person)
                    return "auto-resolved: soft-deleted person record removed";
                if (person.status === "active")
                    return "auto-resolved: person restored to active status";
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
export function reconcilePeopleTodos(options) {
    const empty = { examined: 0, resolved: 0, byKind: {} };
    if (options.signal?.aborted)
        return empty;
    if (!tableExists(options.db, "people_todos"))
        return empty;
    const hasOpen = options.db
        .prepare("SELECT 1 FROM people_todos WHERE status IN ('open', 'overflow') LIMIT 1")
        .get();
    if (!hasOpen)
        return empty;
    const nowMs = options.nowMs ?? Date.now();
    const limit = Math.max(0, Math.floor(options.maxTodosPerRun ?? 0));
    const store = options.openPeopleStore();
    let examined = 0;
    let resolved = 0;
    const byKind = {};
    let sawOverflow = false;
    try {
        const todos = store.listTodos(limit, 0);
        const pendingResolutions = [];
        for (const todo of todos) {
            if (options.signal?.aborted)
                break;
            if (todo.status === "overflow" || todo.deduplicationKey === OVERFLOW_KEY) {
                sawOverflow = true;
                continue;
            }
            examined += 1;
            const reason = resolveReasonForTodo(options.db, todo, nowMs, options);
            if (!reason)
                continue;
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
            if (typeof store.inTransaction === "function")
                store.inTransaction(applyBatch);
            else
                applyBatch();
        }
        if (!options.signal?.aborted) {
            if (!sawOverflow) {
                const overflowRow = options.db
                    .prepare("SELECT 1 FROM people_todos WHERE deduplication_key = ? AND status = 'overflow' LIMIT 1")
                    .get(OVERFLOW_KEY);
                sawOverflow = Boolean(overflowRow);
            }
            if (sawOverflow) {
                const openCount = options.db.prepare("SELECT COUNT(*) AS count FROM people_todos WHERE status = 'open'").get().count;
                if (options.maxOpenTodos === 0 || openCount < options.maxOpenTodos) {
                    if (store.resolveTodoByKey(OVERFLOW_KEY, "auto-resolved: open people_todos count is back below capacity")) {
                        resolved += 1;
                        byKind.overflow = (byKind.overflow ?? 0) + 1;
                    }
                }
            }
        }
    }
    finally {
        store.close();
    }
    return { examined, resolved, byKind };
}
