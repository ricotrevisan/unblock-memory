import type { OodaHostContext } from "@unblocklabs/ooda-sdk";
import { nonBlank } from "./guards.js";
import type { SlackDirectoryEntry, SlackDirectoryReader } from "./people-directory.js";

type DirectoryPage = { users: readonly {
  id: string; teamId?: string; name?: string; displayName?: string; realName?: string; isBot?: boolean; deleted?: boolean;
}[]; nextCursor?: string; accountId?: string; teamId?: string };
type DirectoryCapability = {
  accountId?: string;
  teamId?: string;
  listUsers(options: { cursor?: string; limit: number; signal?: AbortSignal }): Promise<DirectoryPage>;
};

/** ooda-slack owns auth and the network request; PeopleSQL owns paging and enrichment. */
export function oodaSlackDirectory(host: OodaHostContext, callerAccountId?: string): SlackDirectoryReader | undefined {
  const capability = host.capability<DirectoryCapability>("slack.directory");
  if (typeof capability?.listUsers !== "function") return;
  return {
    async listUsers({ accountId, limit, cursor, signal, onPage }) {
      const knownAccount = nonBlank(capability.accountId);
      const knownTeam = nonBlank(capability.teamId);
      const trustedCaller = nonBlank(callerAccountId);
      let scope = knownAccount ?? knownTeam ?? trustedCaller;
      // Single-workspace OODA installs store Slack identities under account_scope="default" while ooda-slack
      // advertises the real teamId/accountId. Accept "default" only for un-scoped auto-sync matching that single scope.
      const allowDefault = !trustedCaller && accountId === "default";
      const checkAccount = (authenticated: string | undefined) => {
        if (!authenticated) throw new Error("Cannot verify the authenticated Slack directory account; run sync from Slack or use a directory with account metadata.");
        if (accountId !== authenticated && !(allowDefault && scope !== undefined && authenticated === scope)) {
          throw new Error(`accountId does not match the authenticated Slack directory account (${authenticated}).`);
        }
      };
      if (scope) checkAccount(scope);
      const entries: SlackDirectoryEntry[] = [];
      const cursors = new Set<string>(cursor ? [cursor] : []);
      let remaining = limit || Infinity;
      do {
        signal?.throwIfAborted();
        const count = Math.min(remaining, 200);
        const { users, nextCursor, ...pageIdentity } = await capability.listUsers({ cursor, limit: count, signal });
        signal?.throwIfAborted();
        if (users.length > count || (nextCursor && cursors.has(nextCursor))) throw new Error("slack.directory returned an invalid page");
        const pageAccount = nonBlank(pageIdentity.accountId);
        const pageTeam = nonBlank(pageIdentity.teamId);
        if (knownTeam && pageTeam && knownTeam !== pageTeam) throw new Error("The authenticated Slack directory team changed during sync.");
        if (pageAccount) {
          if (allowDefault && !scope) scope = pageAccount;
          checkAccount(pageAccount);
        }
        if (!knownAccount && !trustedCaller && pageTeam) {
          if (allowDefault && !scope) scope = pageTeam;
          checkAccount(pageTeam);
        }
        if (!scope) {
          const teams = new Set(users.map(user => nonBlank(user.teamId)).filter(Boolean));
          scope = pageAccount ?? pageTeam ?? (teams.size === 1 ? teams.values().next().value : undefined);
          checkAccount(scope);
        }
        const page = users.map(user => ({
          id: user.id, name: user.displayName || user.realName || user.name, handle: user.name,
          isBot: user.isBot, isDeactivated: user.deleted,
        }));
        if (onPage) await onPage(page);
        else entries.push(...page);
        remaining -= users.length;
        cursor = nextCursor || undefined;
        if (cursor) cursors.add(cursor);
      } while (cursor && remaining > 0);
      return { entries, nextCursor: cursor ?? null };
    },
  };
}
