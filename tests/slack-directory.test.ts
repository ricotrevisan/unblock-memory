import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { resolveConfig } from "../src/config.js";
import { DEFAULTS } from "../src/defaults.js";
import { primePersonDossier } from "../src/people-primer.js";
import { PeopleStore } from "../src/people-store.js";
import { oodaSlackDirectory } from "../src/ooda-slack-directory.js";
import { syncStaleSlackDirectories, type SlackAutoSyncAttempt } from "../src/people-directory.js";
import { createOpenClawSlackDirectory, syncSlackDirectory } from "../src/slack-directory.js";
import { tempDir } from "./helpers/temp-dir.js";

test("reads Slack users in-process from the active resolved account", async () => {
  const runtimeConfig = { channels: { slack: {} } };
  const inspected: Array<{ accountId: string; cfg: unknown }> = [];
  const requests: Array<{ url: URL; authorization: string }> = [];
  const reader = createOpenClawSlackDirectory({
    getConfig: () => runtimeConfig,
    inspectAccount: async ({ accountId, cfg }) => {
      inspected.push({ accountId, cfg });
      return { identity: "bot", botToken: "resolved-token" };
    },
    request: async (input, init) => {
      assert.equal(init.signal.aborted, false);
      requests.push({ url: new URL(input), authorization: init.headers.authorization });
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            ok: true,
            members: [
              {
                id: "U123",
                name: "bek",
                profile: {
                  display_name: " Bek ",
                  image_192: "https://example.test/bek.png?name=A%2BB",
                  title: "not persisted",
                },
              },
            ],
          };
        },
      };
    },
  });

  const page = await reader.listUsers({ accountId: "workspace", limit: 25 });
  assert.deepEqual(page.entries, [
    {
      id: "U123",
      name: "Bek",
      handle: "bek",
      avatarUrl: "https://example.test/bek.png?name=A%2BB",
      isBot: undefined,
      isDeactivated: undefined,
    },
  ]);
  assert.equal(page.nextCursor, null);
  assert.deepEqual(inspected, [{ accountId: "workspace", cfg: runtimeConfig }]);
  assert.equal(requests[0]?.url.href, "https://slack.com/api/users.list?limit=25");
  assert.equal(requests[0]?.authorization, "Bearer resolved-token");
});

test("rejects invalid preferred Slack credentials without falling back or exposing the token", async () => {
  for (const userToken of ["", 123, " padded-token ", "u".repeat(DEFAULTS.people.slackTokenMaxChars + 1)]) {
    let requests = 0;
    const reader = createOpenClawSlackDirectory({
      getConfig: () => ({}),
      inspectAccount: async () => ({ userToken, botToken: "fallback-bot-token" }),
      request: async () => {
        requests++;
        return { ok: true, status: 200, json: async () => ({ ok: true, members: [] }) };
      },
    });
    await assert.rejects(reader.listUsers({ accountId: "default", limit: 1 }), {
      message: "Slack directory account has an invalid userToken",
    });
    assert.equal(requests, 0);
  }
});

test("does not echo a Slack credential from a failed request or response", async () => {
  const userToken = "synthetic-user-secret";
  for (const request of [
    async () => { throw new Error(userToken); },
    async () => ({ ok: true, status: 200, json: async () => ({ ok: false, error: userToken }) }),
  ]) {
    const reader = createOpenClawSlackDirectory({
      getConfig: () => ({}),
      inspectAccount: async () => ({ userToken }),
      request,
    });
    await assert.rejects(reader.listUsers({ accountId: "default", limit: 1 }), (error: Error) =>
      /Slack directory request failed/.test(error.message) && !error.message.includes(userToken));
  }
});

test("skips invalid Slack member IDs and omits invalid metadata; only display names are cropped", async t => {
  const root = await tempDir(t, "unblock-memory-slack-values-");
  const store = new PeopleStore(join(root, "people.sqlite"), { maxOpenTodos: 10, maxBlurbChars: 1200 });
  t.after(() => store.close());
  const validId = "U".repeat(DEFAULTS.people.slackIdMaxChars);
  const validName = "a".repeat(DEFAULTS.people.slackDisplayNameMaxChars - 1);
  const reader = createOpenClawSlackDirectory({
    getConfig: () => ({}),
    inspectAccount: async () => ({ botToken: "resolved-bot-token" }),
    request: async () => ({
      ok: true,
      status: 200,
      async json() {
        return {
          ok: true,
          members: [
            { id: " U-padded " },
            { id: validId + "X", profile: { display_name: "Must not overwrite" } },
            {
              id: validId,
              name: "a".repeat(DEFAULTS.people.slackHandleMaxChars + 1),
              profile: {
                display_name: ` ${validName}🦉suffix `,
                image_512: "https://example.test/" + "a".repeat(DEFAULTS.people.slackAvatarUrlMaxChars),
                image_192: "not-a-url",
              },
            },
          ],
        };
      },
    }),
  });
  assert.equal((await syncSlackDirectory({ store, reader, accountId: "default", limit: 10 })).created, 1);
  assert.equal(store.findIdentity("slack", "default", "U-padded"), undefined);
  const saved = store.findIdentity("slack", "default", validId);
  assert.equal(saved?.displayName, validName);
  assert.equal(saved?.handle, null);
  assert.equal(saved?.avatarUrl, null);
});

test("Slack sync refuses malformed, oversized, and repeated cursors before writing the page that returned them", async t => {
  const root = await tempDir(t, "unblock-memory-slack-cursors-");
  const store = new PeopleStore(join(root, "people.sqlite"), { maxOpenTodos: 10, maxBlurbChars: 1200 });
  t.after(() => store.close());
  const validCursor = "a+b/c==";
  for (const [cursor, error] of [
    [123, /invalid cursor/],
    [" ", /invalid cursor/],
    ["a".repeat(DEFAULTS.people.slackCursorMaxChars + 1), /invalid cursor/],
    [validCursor, /repeated cursor/],
  ] as const) {
    const requests: URL[] = [];
    const reader = createOpenClawSlackDirectory({
      getConfig: () => ({}),
      inspectAccount: async () => ({ userToken: "resolved-user-token" }),
      request: async (input) => {
        requests.push(new URL(input));
        const firstPage = requests.length === 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            members: [{ id: firstPage ? "U1" : "U2" }],
            response_metadata: { next_cursor: firstPage ? validCursor : cursor },
          }),
        };
      },
    });
    await assert.rejects(syncSlackDirectory({ store, reader, accountId: "default", limit: 2 }), error);
    assert.equal(requests.length, 2);
    assert.equal(requests[1]?.searchParams.get("cursor"), validCursor);
    // Pages stream: the first page (valid cursor) is kept, the page carrying the bad cursor is never written.
    assert.ok(store.findIdentity("slack", "default", "U1"));
    assert.equal(store.findIdentity("slack", "default", "U2"), undefined);
  }
});

test("an unlimited Slack sync writes page by page, yields between pages, and stops cleanly when cancelled", async t => {
  const root = await tempDir(t, "unblock-memory-slack-stream-");
  const store = new PeopleStore(join(root, "people.sqlite"), { maxOpenTodos: 10, maxBlurbChars: 1200 });
  t.after(() => store.close());
  const controller = new AbortController();
  // Cancel from another task only once page 2's last row has actually landed (a slow write may legally yield mid-page,
  // so aborting at fetch time could beat U2-b): the yield between pages then lets the abort fire before page 3.
  const writeIdentity = store.upsertIdentity.bind(store);
  const pageWrites = t.mock.method(store, "upsertIdentity", (input: Parameters<typeof writeIdentity>[0]) => {
    const result = writeIdentity(input);
    if (input.externalId === "U2-b") setImmediate(() => controller.abort());
    return result;
  });
  let requests = 0;
  const reader = createOpenClawSlackDirectory({
    getConfig: () => ({}),
    inspectAccount: async () => ({ botToken: "resolved-bot-token" }),
    request: async () => {
      requests += 1;
      const page = requests;
      // Page 1 is already in the store by the time page 2 is requested: nothing is buffered whole.
      if (page === 2) assert.ok(store.findIdentity("slack", "default", "U1-a"), "page 1 was written before page 2 was fetched");
      return { ok: true, status: 200, json: async () => ({ ok: true,
        members: [{ id: `U${page}-a` }, { id: `U${page}-b` }], response_metadata: { next_cursor: `cursor-${page}` } }) };
    },
  });
  await assert.rejects(syncSlackDirectory({ store, reader, accountId: "default", limit: 0, signal: controller.signal }),
    { name: "AbortError" });
  assert.equal(requests, 2, "no page is fetched after cancellation");
  assert.ok(store.findIdentity("slack", "default", "U2-b"), "pages written before cancellation are kept");
  assert.equal(store.findIdentity("slack", "default", "U3-a"), undefined);
  assert.equal(pageWrites.mock.callCount(), 4, "both rows of both pages were written, nothing after the abort");
  pageWrites.mock.restore();

  // Cancellation is also checked inside a page's write loop.
  const midPage = new AbortController();
  const upsert = store.upsertIdentity.bind(store);
  let writes = 0;
  t.mock.method(store, "upsertIdentity", (input: Parameters<typeof upsert>[0]) => {
    writes += 1;
    try { return upsert(input); } finally { midPage.abort(); }
  });
  const big = { listUsers: async ({ onPage }: Parameters<Parameters<typeof syncSlackDirectory>[0]["reader"]["listUsers"]>[0]) => {
    await onPage?.(Array.from({ length: 5 }, (_, i) => ({ id: `M${i}` })));
    return { entries: [], nextCursor: null };
  } };
  await assert.rejects(syncSlackDirectory({ store, reader: big, accountId: "default", limit: 0, signal: midPage.signal }), { name: "AbortError" });
  assert.equal(writes, 1, "the write loop stops at the next entry");
  assert.ok(store.findIdentity("slack", "default", "M0"));
  assert.equal(store.findIdentity("slack", "default", "M1"), undefined);
});

test("directory sync repairs already-enriched ID names and primer searches the human name", async t => {
  const root = await tempDir(t, "unblock-memory-slack-name-");
  const path = join(root, "people.sqlite");
  const store = new PeopleStore(path, { maxOpenTodos: 10, maxBlurbChars: 1200 });
  t.after(() => store.close());
  const identity = { provider: "slack", accountScope: "workspace", externalId: "U123" };
  const person = store.upsertIdentity(identity).person;
  // Reproduce an old record whose identity was enriched but canonical name was not.
  const db = new DatabaseSync(path);
  try {
    db.prepare("UPDATE person_identities SET display_name = ? WHERE person_id = ?").run("Mira Example", person.id);
  } finally { db.close(); }
  const reader = { listUsers: async () => ({ entries: [{ id: "U123", name: "Mira Example" }], nextCursor: null }) };
  const result = await syncSlackDirectory({ store, reader, accountId: "workspace", limit: 10 });
  assert.equal(result.updated, 1);
  assert.equal(result.unchanged, 0);
  assert.equal(store.getPerson(person.id)?.displayName, "Mira Example");
  const queries: string[] = [];
  const config = resolveConfig({ people: { enabled: true }, peoplePrimer: { enabled: true, corpora: ["memory"] } });
  await primePersonDossier({ store, personId: person.id, agentName: "Bill", config: config.peoplePrimer,
    apiKey: "unused", signal: new AbortController().signal,
    search: async query => { queries.push(query); return []; },
  });
  assert.equal(queries.length, 5);
  assert.ok(queries.every(query => query.includes("Mira Example") && !query.includes("U123")));
  assert.equal((await syncSlackDirectory({ store, reader, accountId: "workspace", limit: 10 })).unchanged, 1);
});

test("preserves Slack flags through ingestion and excludes bots and deactivated people from primer", async t => {
  const root = await tempDir(t, "unblock-memory-slack-flags-");
  const store = new PeopleStore(join(root, "people.sqlite"), { maxOpenTodos: 10, maxBlurbChars: 1200 });
  t.after(() => store.close());
  let members: Record<string, unknown>[] = [
    { id: "bot", is_bot: true, deleted: false },
    { id: "gone", is_bot: false, deleted: true },
    { id: "human", is_bot: false, deleted: false },
    { id: "unknown" },
  ];
  const reader = createOpenClawSlackDirectory({
    getConfig: () => ({}),
    inspectAccount: async () => ({ botToken: "test-token" }),
    request: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, members }) }),
  });
  const sync = () => syncSlackDirectory({ store, reader, accountId: "workspace", limit: 10 });
  assert.equal((await sync()).created, 4);
  const config = resolveConfig({ people: { enabled: true }, peoplePrimer: { enabled: true, corpora: ["memory"] } });
  for (const [id, isBot, isDeactivated] of [
    ["bot", true, false], ["gone", false, true], ["human", false, false], ["unknown", null, false],
  ] as const) {
    const identity = store.findIdentity("slack", "workspace", id)!;
    assert.equal(identity.isBot, isBot);
    assert.equal(identity.isDeactivated, isDeactivated);
    let searches = 0;
    const result = await primePersonDossier({ store, personId: identity.personId, agentName: "Bill",
      config: config.peoplePrimer, apiKey: "fake-key", signal: new AbortController().signal,
      search: async () => { searches++; return []; },
    });
    assert.equal(searches, id === "bot" || id === "gone" ? 0 : 5);
    assert.equal(result.status, id === "gone" ? "not_found" : id === "bot" ? "unavailable" : "ok");
  }
  members = [{ id: "bot" }];
  assert.equal((await sync()).unchanged, 1);
  assert.equal(store.findIdentity("slack", "workspace", "bot")?.isBot, true, "missing does not clear a known flag");
  members = [{ id: "bot", is_bot: false, deleted: false }];
  assert.equal((await sync()).updated, 1, "flag-only changes count as updates");
  assert.equal(store.findIdentity("slack", "workspace", "bot")?.isBot, false);
  members = [{ id: "gone", is_bot: false, deleted: false }];
  assert.equal((await sync()).skipped, 1, "directory sync must not restore an unavailable person");
  assert.equal(store.findIdentity("slack", "workspace", "gone")?.isDeactivated, true);
});

test("Slack deactivation preserves the existing person-wide policy for linked identities", async t => {
  const root = await tempDir(t, "unblock-memory-slack-linked-");
  const path = join(root, "people.sqlite");
  const store = new PeopleStore(path, { maxOpenTodos: 10, maxBlurbChars: 1200 });
  t.after(() => store.close());
  const slack = store.upsertIdentity({ provider: "slack", accountScope: "workspace", externalId: "U1" });
  const linked = store.upsertIdentity({ provider: "email", accountScope: "work", externalId: "user@example.test" });
  // Seed a linked identity without adding a new identity-management API.
  const db = new DatabaseSync(path);
  db.prepare("UPDATE person_identities SET person_id = ? WHERE person_id = ?").run(slack.person.id, linked.person.id);
  db.close();
  const result = await syncSlackDirectory({ store, accountId: "workspace", limit: 10,
    reader: { listUsers: async () => ({ entries: [{ id: "U1", isDeactivated: true }], nextCursor: null }) },
  });
  assert.equal(result.updated, 1);
  assert.equal(store.listIdentities(slack.person.id).length, 2);
  assert.equal(store.getPerson(slack.person.id)?.status, "unavailable");
  assert.equal(store.getPerson(slack.person.id)?.injectionEnabled, false);
});

test("skips changed directory metadata for an unavailable person without mutation", async t => {
  const root = await tempDir(t, "unblock-memory-slack-directory-");
  const store = new PeopleStore(join(root, "people.sqlite"), {
    maxOpenTodos: 10,
    maxBlurbChars: 1200,
  });
  try {
    const created = store.upsertIdentity({
      provider: "slack",
      accountScope: "workspace",
      externalId: "U123",
      displayName: "Original Name",
      handle: "original",
    });
    store.softDeletePerson(created.person.id);

    const result = await syncSlackDirectory({
      store,
      accountId: "workspace",
      limit: 10,
      syncedAt: "2026-08-28T12:00:00.000Z",
      reader: {
        async listUsers() {
          return { entries: [{ id: "U123", name: "Changed Name", handle: "changed", isBot: false, isDeactivated: false }], nextCursor: null };
        },
      },
    });

    assert.deepEqual(
      {
        created: result.created,
        updated: result.updated,
        unchanged: result.unchanged,
        skipped: result.skipped,
        failed: result.failed,
      },
      { created: 0, updated: 0, unchanged: 0, skipped: 1, failed: 0 },
    );
    const identity = store.findIdentity("slack", "workspace", "U123");
    assert.equal(identity?.displayName, "Original Name");
    assert.equal(identity?.handle, "original");
    assert.equal(store.getPerson(created.person.id)?.status, "unavailable");
  } finally {
    store.close();
  }
});

test("syncSlackDirectory yields during mid-page failures so queued cancellation stops promptly instead of burning the whole page", async () => {
  const controller = new AbortController();
  let attempted = 0;
  const fakeStore = {
    findIdentity() {
      attempted += 1;
      if (attempted === 1) setImmediate(() => controller.abort(new Error("stop now")));
      throw new Error("SQLITE_BUSY");
    },
    getPerson() { return undefined; },
    upsertIdentity() { throw new Error("unreachable"); },
  } as unknown as PeopleStore;
  const page = Array.from({ length: 50 }, (_, i) => ({ id: `U${i}`, name: `User ${i}`, handle: `u${i}`, isBot: false, isDeactivated: false }));
  await assert.rejects(
    () => syncSlackDirectory({
      store: fakeStore,
      accountId: "workspace",
      limit: 50,
      signal: controller.signal,
      reader: { async listUsers({ onPage }) { if (onPage) await onPage(page); return { entries: [], nextCursor: null }; } },
    }),
    /stop now/u,
  );
  assert.ok(attempted <= 2, `expected cancellation to stop after first failed write, got ${attempted}`);
});

test("syncStaleSlackDirectories backfills NULL is_bot once, respects cooldown with residual NULLs, refreshes when stale, and backs off on errors", async t => {
  const root = await tempDir(t, "unblock-memory-slack-autosync-");
  const dbPath = join(root, "unblock-memory.sqlite");
  const seed = new PeopleStore(dbPath, { maxOpenTodos: 10, maxBlurbChars: 1200 });
  // U_HUMAN lacks is_bot (NULL) and has never synced; U_EXTERNAL is an external user absent from users.list.
  seed.upsertIdentity({ provider: "slack", accountScope: "default", externalId: "U_HUMAN", displayName: "Morgan" });
  seed.upsertIdentity({ provider: "slack", accountScope: "default", externalId: "U_PAGE2", displayName: "Sam" });
  seed.upsertIdentity({ provider: "slack", accountScope: "default", externalId: "U_EXTERNAL", displayName: "External" });
  seed.close();

  const db = new DatabaseSync(dbPath);
  t.after(() => db.close());

  let nowMs = Date.parse("2026-12-17T06:00:00.000Z");
  const calls: Array<{ accountId: string; limit: number }> = [];
  let failOnPage2 = false;
  const reader = {
    async listUsers({ accountId, limit, onPage }: Parameters<Parameters<typeof syncSlackDirectory>[0]["reader"]["listUsers"]>[0]) {
      calls.push({ accountId, limit });
      const page1 = [{ id: "U_HUMAN", name: "Morgan", isBot: false, isDeactivated: false }];
      const page2 = [{ id: "U_PAGE2", name: "Sam", isBot: false, isDeactivated: false }];
      if (onPage) {
        await onPage(page1);
        if (failOnPage2) throw new Error("Slack temporary 429 on page 2");
        await onPage(page2);
        return { entries: [], nextCursor: null };
      }
      if (failOnPage2) throw new Error("Slack temporary 429 on page 2");
      return { entries: [...page1, ...page2], nextCursor: null };
    },
  };
  const attemptedAt = new Map<string, SlackAutoSyncAttempt>();
  const warnings: string[] = [];
  const run = (intervalMinutes = 1440) => syncStaleSlackDirectories({
    db, dbPath,
    openPeopleStore: () => new PeopleStore(dbPath, { maxOpenTodos: 10, maxBlurbChars: 1200 }),
    reader, intervalMinutes, maxEntriesPerRun: 0, attemptedAt, now: () => nowMs,
    warn: msg => warnings.push(msg),
  });

  // 1. Disabled when intervalMinutes === 0.
  assert.equal((await run(0)).accountsSynced, 0);
  assert.equal(calls.length, 0);

  // 2. First pass fails partway after writing page 1 (which stamps last_synced_at).
  failOnPage2 = true;
  const partialFail = await run(1440);
  assert.equal(partialFail.accountsSynced, 0);
  assert.equal(partialFail.failed, 1);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /Slack temporary 429 on page 2/);
  const afterPartial = new PeopleStore(dbPath, { maxOpenTodos: 10, maxBlurbChars: 1200 });
  assert.equal(afterPartial.findIdentity("slack", "default", "U_HUMAN")?.isBot, false, "page 1 persisted");
  assert.equal(afterPartial.findIdentity("slack", "default", "U_PAGE2")?.isBot, null, "page 2 still NULL after mid-sync 429");
  afterPartial.close();

  // 3. 30m after mid-page failure: still backed off.
  failOnPage2 = false;
  nowMs += 30 * 60_000;
  assert.equal((await run(1440)).accountsSynced, 0);
  assert.equal(calls.length, 1);

  // 4. 65m after mid-page failure: retries even though page 1 stamped fresh MAX(last_synced_at), backfilling U_PAGE2.
  nowMs += 35 * 60_000;
  const recovered = await run(1440);
  assert.equal(recovered.accountsSynced, 1);
  assert.deepEqual(calls, [{ accountId: "default", limit: 0 }, { accountId: "default", limit: 0 }]);
  const check = new PeopleStore(dbPath, { maxOpenTodos: 10, maxBlurbChars: 1200 });
  assert.equal(check.findIdentity("slack", "default", "U_HUMAN")?.isBot, false);
  assert.equal(check.findIdentity("slack", "default", "U_PAGE2")?.isBot, false);
  assert.equal(check.findIdentity("slack", "default", "U_EXTERNAL")?.isBot, null);
  check.close();

  // 5. Immediate follow-up pass 1h later is skipped even though U_EXTERNAL still has is_bot IS NULL.
  nowMs += 60 * 60_000;
  assert.equal((await run(1440)).accountsSynced, 0);
  assert.equal(calls.length, 2);

  // 6. After 24h, stale directory refreshes cleanly.
  nowMs += 24 * 60 * 60_000;
  assert.equal((await run(1440)).accountsSynced, 1);
  assert.equal(calls.length, 3);
});

test("oodaSlackDirectory accepts 'default' for un-scoped single-workspace auto-sync and rejects mismatches", async t => {
  const host = {
    capability: (name: string) => name === "slack.directory" ? {
      teamId: "T09FU0EKW01",
      listUsers: async () => ({ users: [{ id: "U1", name: "alice", isBot: false }], teamId: "T09FU0EKW01" }),
    } : undefined,
  } as never;
  const reader = oodaSlackDirectory(host)!;
  const ok = await reader.listUsers({ accountId: "default", limit: 10 });
  assert.equal(ok.entries.length, 1);
  await assert.rejects(() => reader.listUsers({ accountId: "TOTHER", limit: 10 }), /accountId does not match/);
  const scopedReader = oodaSlackDirectory(host, "T09FU0EKW01")!;
  await assert.rejects(() => scopedReader.listUsers({ accountId: "default", limit: 10 }), /accountId does not match/);

  // Permanent mismatch backs off for the full intervalMinutes instead of retrying hourly.
  const root = await tempDir(t, "unblock-memory-slack-mismatch-");
  const dbPath = join(root, "people.sqlite");
  const store = new PeopleStore(dbPath, { maxOpenTodos: 10, maxBlurbChars: 1200 });
  store.upsertIdentity({ provider: "slack", accountScope: "TOTHER", externalId: "U1" });
  store.close();
  using db = new DatabaseSync(dbPath);
  const attemptedAt = new Map<string, SlackAutoSyncAttempt>();
  let nowMs = 1_700_000_000_000;
  let attempts = 0;
  const run = () => syncStaleSlackDirectories({
    db, dbPath, openPeopleStore: () => new PeopleStore(dbPath, { maxOpenTodos: 10, maxBlurbChars: 1200 }),
    reader: { listUsers: async p => { attempts++; return reader.listUsers(p); } },
    intervalMinutes: 1440, maxEntriesPerRun: 0, attemptedAt, now: () => nowMs,
  });
  assert.equal((await run()).failed, 1);
  nowMs += 2 * 60 * 60_000;
  assert.equal((await run()).failed, 0, "permanent mismatch does not retry after 2h");
  assert.equal(attempts, 1);
  nowMs += 23 * 60 * 60_000;
  assert.equal((await run()).failed, 1, "retries once full intervalMinutes has elapsed");
  assert.equal(attempts, 2);
});
