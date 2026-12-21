import { DEFAULTS } from "./defaults.js";
import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { ensureSchemaUnderWriteLock, immediateTransaction, inTransaction, openMemoryDatabase, tableExists, withBusyTimeout } from "./memory-database.js";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import {
  AGENT_LESSON_MAX_TTL_MS,
  backgroundWordCount,
  INTERACTION_DOSSIER_CATEGORIES,
  isInteractionCategory,
  PEOPLE_BACKGROUND_MAX_WORDS,
} from "./people-background.js";

const BASELINE_DOSSIER_CATEGORIES = [
  "role",
  "priorities",
  "preferences",
  "successCriteria",
  "workingStyle",
  "relationship",
  "openLoops",
] as const;

const isoTimestampSchema = Type.String({
  pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,9})?(?:Z|[+-]\\d{2}:\\d{2})$",
});

const evidenceRefSchema = Type.Object(
  {
    source: Type.Union([
      Type.Literal("session"),
      Type.Literal("memory"),
      Type.Literal("directory"),
      Type.Literal("manual"),
    ]),
    locator: Type.String({ minLength: 1, maxLength: 1000 }),
    observedAt: Type.Optional(isoTimestampSchema),
  },
  { additionalProperties: false },
);

/**
 * Dossier write bounds shared with Steward People Learning (`DEFAULTS.steward.peopleShadow`; `0` = unlimited), so a
 * raised Steward limit is accepted by the store instead of moving the rejection to the publish write.
 */
const WRITE_LIMITS = DEFAULTS.steward.peopleShadow;
const bounded = (max: number) => max > 0 ? { maxLength: max } : {};

const claimSchema = Type.Object(
  {
    statement: Type.String({ minLength: 1 }),
    evidence: Type.Array(evidenceRefSchema, { minItems: 1 }),
    epistemicType: Type.Union([
      Type.Literal("observed"),
      Type.Literal("reported"),
      Type.Literal("inferred"),
      Type.Literal("agent_assessment"),
    ]),
    confidence: Type.Optional(
      Type.Union([Type.Literal("low"), Type.Literal("medium"), Type.Literal("high")]),
    ),
    scope: Type.Optional(Type.String({ pattern: "\\S" })),
    reviewedAt: Type.Optional(isoTimestampSchema),
    expiresAt: Type.Optional(isoTimestampSchema),
  },
  { additionalProperties: false },
);

// Keep the broad schema for legacy dossier and history reads only.
const PERSON_DOSSIER_SCHEMA = Type.Object(
  {
    schemaVersion: Type.Literal(1),
    blurb: Type.String({ minLength: 1, pattern: "\\S" }),
    sections: Type.Array(
      Type.Object(
        {
          category: Type.Enum(BASELINE_DOSSIER_CATEGORIES),
          claims: Type.Array(claimSchema, { minItems: 1 }),
        },
        { additionalProperties: false },
      ),
      { maxItems: BASELINE_DOSSIER_CATEGORIES.length },
    ),
  },
  { additionalProperties: false },
);

export const PERSON_DOSSIER_WRITE_SCHEMA = Type.Object({
  ...PERSON_DOSSIER_SCHEMA.properties,
  sections: Type.Array(Type.Object({
    category: Type.Enum(["role", "relationship", ...INTERACTION_DOSSIER_CATEGORIES]),
    claims: Type.Array(Type.Object({
      ...claimSchema.properties,
      statement: Type.String({ minLength: 1, ...bounded(WRITE_LIMITS.maxClaimChars) }),
      scope: Type.Optional(Type.String({ pattern: "\\S", ...bounded(WRITE_LIMITS.maxScopeChars) })),
      epistemicType: Type.Enum(["observed", "reported", "agent_assessment"]),
    }, { additionalProperties: false }), { minItems: 1 }),
  }, { additionalProperties: false }), { maxItems: 4 }),
}, { additionalProperties: false });

export type PersonDossier = Static<typeof PERSON_DOSSIER_SCHEMA>;

type WhisperSnapshot = {
  runId: string;
  contribution: string;
  /** Legacy receipts have no proof and cannot be replayed. */
  dossierRevision: string | null;
  validUntil: number | null;
};
type WhisperReceipt = WhisperSnapshot & { injectedAt: string };
type WhisperReceiptInput = WhisperSnapshot & { threadKey: string; personId: string; dossierRevision: string };

export class DossierConflictError extends Error {
  constructor() { super("Dossier or person changed during review; inspect again before retrying"); }
}

export type PersonDossierChange = {
  id: string;
  personId: string;
  action: "replace" | "delete";
  beforeDossier: PersonDossier | null;
  afterDossier: PersonDossier | null;
  reason: string;
  changedAt: string;
};

export type PersonDossierChangeSummary = Omit<
  PersonDossierChange,
  "beforeDossier" | "afterDossier"
> & {
  beforeDossierBytes: number | null;
  afterDossierBytes: number | null;
};

function serializeDossier(dossier: PersonDossier, maxBytes: number): string {
  const json = JSON.stringify(dossier);
  if (maxBytes > 0 && Buffer.byteLength(json, "utf8") > maxBytes) {
    throw new Error(`dossier must serialize to at most ${maxBytes} bytes`);
  }
  return json;
}

function parseDossierJson(json: string): PersonDossier {
  return Value.Parse(PERSON_DOSSIER_SCHEMA, JSON.parse(json));
}

export type Person = {
  id: string;
  corePersonId?: string;
  displayName: string;
  preferredName: string | null;
  status: "active" | "unavailable" | "archived";
  companyId: string | null;
  injectionEnabled: boolean;
  lastSeenAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type PersonIdentity = {
  personId: string;
  provider: string;
  accountScope: string;
  externalId: string;
  displayName: string | null;
  realName: string | null;
  handle: string | null;
  avatarUrl: string | null;
  title: string | null;
  isBot: boolean | null;
  isDeactivated: boolean;
  firstSeenAt: string;
  lastSeenAt: string;
  lastSyncedAt: string | null;
};

export type PeopleTodo = {
  id: string;
  deduplicationKey: string;
  kind: string;
  context: unknown;
  status: "open" | "resolved" | "overflow";
  occurrenceCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
  resolvedAt: string | null;
  resolutionNote: string | null;
};

export type Company = {
  id: string;
  name: string;
  primaryDomain: string | null;
  status: "active" | "archived";
  createdAt: string;
  updatedAt: string;
};

type PersonRow = {
  id: string;
  core_person_id: string | null;
  display_name: string;
  preferred_name: string | null;
  status: Person["status"];
  company_id: string | null;
  injection_enabled: number;
  last_seen_at: string | null;
  created_at: string;
  updated_at: string;
};

type IdentityRow = {
  person_id: string;
  provider: string;
  account_scope: string;
  external_id: string;
  display_name: string | null;
  real_name: string | null;
  handle: string | null;
  avatar_url: string | null;
  title: string | null;
  is_bot: number | null;
  is_deactivated: number;
  first_seen_at: string;
  last_seen_at: string;
  last_synced_at: string | null;
};

type TodoRow = {
  id: string;
  deduplication_key: string;
  kind: string;
  context_json: string;
  status: PeopleTodo["status"];
  occurrence_count: number;
  first_seen_at: string;
  last_seen_at: string;
  resolved_at: string | null;
  resolution_note: string | null;
};

type CompanyRow = {
  id: string;
  name: string;
  primary_domain: string | null;
  status: Company["status"];
  created_at: string;
  updated_at: string;
};

type DossierChangeRow = {
  id: string;
  person_id: string;
  action: PersonDossierChange["action"];
  before_dossier_json: string | null;
  after_dossier_json: string | null;
  reason: string;
  changed_at: string;
};

type DossierChangeSummaryRow = Omit<
  DossierChangeRow,
  "before_dossier_json" | "after_dossier_json"
> & {
  before_dossier_bytes: number | null;
  after_dossier_bytes: number | null;
};

const OVERFLOW_KEY = "__people_todo_overflow__";

function required(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`${label} must be a non-empty string`);
  return normalized;
}

function optional(value: string | undefined): string | null {
  return value?.trim() || null;
}

type IdentityInput = {
  provider: string;
  accountScope: string;
  externalId: string;
  displayName?: string;
  realName?: string;
  handle?: string;
  avatarUrl?: string;
  title?: string;
  isBot?: boolean;
  isDeactivated?: boolean;
  seenAt?: string;
  syncedAt?: string;
};

/** Normalized `#writeIdentity` input shared by its insert and update paths. */
type IdentityWrite = {
  input: IdentityInput;
  provider: string;
  accountScope: string;
  externalId: string;
  directorySync: boolean;
  now: string;
};

/** Default window in which a repeat inbound sighting with unchanged metadata skips the `last_seen_at` write. */
export const OBSERVATION_COALESCE_MS = 60_000;

function seenWithin(lastSeenAt: string | null, now: string, windowMs: number): boolean {
  if (lastSeenAt === null) return false;
  // Out-of-order (older) sightings coalesce too: they would only move `last_seen_at` backwards.
  return Date.parse(now) - Date.parse(lastSeenAt) < windowMs;
}

/** True when writing this observation would change nothing but `last_seen_at`/`updated_at`. */
function observationUnchanged(row: IdentityRow, owner: PersonRow, input: IdentityInput): boolean {
  if (input.isDeactivated === true) return false;
  const same = (value: string | undefined, current: string | null) => {
    const next = optional(value);
    return next === null || next === current;
  };
  if (!same(input.displayName, row.display_name) || !same(input.realName, row.real_name) ||
      !same(input.handle, row.handle) || !same(input.avatarUrl, row.avatar_url) || !same(input.title, row.title)) return false;
  if (input.isBot !== undefined && Number(input.isBot) !== row.is_bot) return false;
  if (input.isDeactivated !== undefined && Number(input.isDeactivated) !== row.is_deactivated) return false;
  // A pending placeholder-name repair is a real change.
  const name = [optional(input.displayName), optional(input.realName)].find(value => value !== null && value !== row.external_id);
  return !(name && owner.display_name === row.external_id && owner.preferred_name === null);
}

function dossierReason(value: string): string {
  const reason = required(value, "reason");
  const max = WRITE_LIMITS.maxDossierReasonChars;
  if (max > 0 && reason.length > max) throw new Error(`reason must not exceed ${max} characters`);
  return reason;
}

function person(row: PersonRow): Person {
  return {
    id: row.id,
    ...(row.core_person_id === null ? {} : { corePersonId: row.core_person_id }),
    displayName: row.display_name,
    preferredName: row.preferred_name,
    status: row.status,
    companyId: row.company_id,
    injectionEnabled: row.injection_enabled === 1,
    lastSeenAt: row.last_seen_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function identity(row: IdentityRow): PersonIdentity {
  return {
    personId: row.person_id,
    provider: row.provider,
    accountScope: row.account_scope,
    externalId: row.external_id,
    displayName: row.display_name,
    realName: row.real_name,
    handle: row.handle,
    avatarUrl: row.avatar_url,
    title: row.title,
    isBot: row.is_bot === null ? null : row.is_bot === 1,
    isDeactivated: row.is_deactivated === 1,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    lastSyncedAt: row.last_synced_at,
  };
}

function todo(row: TodoRow): PeopleTodo {
  let context: unknown = {};
  try {
    context = JSON.parse(row.context_json) as unknown;
  } catch {
    context = {};
  }
  return {
    id: row.id,
    deduplicationKey: row.deduplication_key,
    kind: row.kind,
    context,
    status: row.status,
    occurrenceCount: row.occurrence_count,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    resolvedAt: row.resolved_at,
    resolutionNote: row.resolution_note,
  };
}

function company(row: CompanyRow): Company {
  return {
    id: row.id,
    name: row.name,
    primaryDomain: row.primary_domain,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * `FROM ... WHERE` selecting person `?`'s dossier (`d`) only while it is exactly the content of its latest change
 * (`c`), a `replace` that a verification (`v`) certified. Any later edit makes the dossier unverified again.
 */
export const VERIFIED_DOSSIER_SQL = `
  FROM person_dossiers d
  JOIN person_dossier_verification v ON v.person_id = d.person_id
  JOIN person_dossier_changes c ON c.person_id = d.person_id AND c.id = v.revision
  WHERE d.person_id = ?
    AND c.action = 'replace'
    AND c.after_dossier_json = d.dossier_json
    AND c.id = (
      SELECT latest.id FROM person_dossier_changes latest
      WHERE latest.person_id = d.person_id
      ORDER BY latest.rowid DESC
      LIMIT 1
    )`;

function ensureDossierVerificationTable(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS person_dossier_verification (
    person_id TEXT PRIMARY KEY REFERENCES people(id) ON DELETE CASCADE,
    revision TEXT NOT NULL, verification TEXT NOT NULL, verified_at TEXT NOT NULL
  ) STRICT`);
}

function insertDossierChangeRow(
  db: DatabaseSync,
  params: {
    personId: string;
    action: PersonDossierChange["action"];
    beforeDossierJson: string | null;
    afterDossierJson: string | null;
    reason: string;
    changedAt: string;
  },
): string {
  const id = randomUUID();
  db.prepare(`
      INSERT INTO person_dossier_changes
        (id, person_id, action, before_dossier_json, after_dossier_json, reason, changed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `)
    .run(
      id,
      params.personId,
      params.action,
      params.beforeDossierJson,
      params.afterDossierJson,
      params.reason,
      params.changedAt,
    );
  return id;
}

function upsertDossierVerificationRow(
  db: DatabaseSync,
  personId: string,
  revision: string,
  verification: string,
  verifiedAt: string,
): void {
  db.prepare(`
      INSERT INTO person_dossier_verification (person_id, revision, verification, verified_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(person_id) DO UPDATE SET
        revision = excluded.revision,
        verification = excluded.verification,
        verified_at = excluded.verified_at
    `)
    .run(personId, revision, verification, verifiedAt);
}

/**
 * Records a dossier verification inside the caller's existing SQLite write transaction.
 * Callers sharing `unblock-memory.sqlite` use this to commit dossier verifications
 * atomically with learning-receipt completion without nesting BEGIN IMMEDIATE.
 */
export function recordDossierVerificationInTransaction(
  db: DatabaseSync,
  personId: string,
  revision: string | null,
  verification: string,
  now = new Date().toISOString(),
): void {
  const normalizedVerification = required(verification, "verification");
  ensureDossierVerificationTable(db);
  const latestChange = db
    .prepare(
      "SELECT id, action, after_dossier_json FROM person_dossier_changes WHERE person_id = ? ORDER BY rowid DESC LIMIT 1",
    )
    .get(personId) as
    | { id: string; action: PersonDossierChange["action"]; after_dossier_json: string | null }
    | undefined;
  if ((latestChange?.id ?? null) !== revision) throw new DossierConflictError();
  const existing = db
    .prepare("SELECT dossier_json FROM person_dossiers WHERE person_id = ?")
    .get(personId) as { dossier_json: string } | undefined;
  if (!existing) throw new DossierConflictError();
  let verifiedRevision = revision;
  if (verifiedRevision === null) {
    // Pre-v4 dossiers have no change revision. Establish a baseline snapshot
    // without rewriting their data or pretending the old write happened now.
    verifiedRevision = insertDossierChangeRow(db, {
      personId,
      action: "replace",
      beforeDossierJson: existing.dossier_json,
      afterDossierJson: existing.dossier_json,
      reason: "Legacy baseline after complete source validation",
      changedAt: now,
    });
  } else if (
    !latestChange ||
    latestChange.action !== "replace" ||
    latestChange.after_dossier_json !== existing.dossier_json
  ) {
    throw new DossierConflictError();
  }
  upsertDossierVerificationRow(db, personId, verifiedRevision, normalizedVerification, now);
}

/**
 * Whether person `personId`'s dossier is verified, read on the caller's connection/transaction. A missing optional
 * verification table means unverified and is never created by this read.
 */
export function isDossierVerifiedInTransaction(
  db: DatabaseSync,
  personId: string,
  hasVerificationTable = tableExists(db, "person_dossier_verification"),
): boolean {
  return hasVerificationTable && db.prepare(`SELECT 1 ${VERIFIED_DOSSIER_SQL}`).get(personId) !== undefined;
}

/**
 * Writes one audited `replace` dossier revision inside the caller's existing write transaction: upserts the dossier,
 * appends its change row, and (when `verification` is given) binds that verification to the new revision.
 * Returns the new change id. Callers own staleness checks and dossier validation.
 */
export function writeDossierInTransaction(
  db: DatabaseSync,
  params: {
    personId: string;
    dossierJson: string;
    blurb: string;
    beforeDossierJson: string | null;
    reason: string;
    at: string;
    verification?: string;
  },
): string {
  db.prepare(`
      INSERT INTO person_dossiers (person_id, dossier_json, blurb, reviewed_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(person_id) DO UPDATE SET
        dossier_json = excluded.dossier_json,
        blurb = excluded.blurb,
        reviewed_at = excluded.reviewed_at
    `)
    .run(params.personId, params.dossierJson, params.blurb, params.at);
  const changeId = insertDossierChangeRow(db, {
    personId: params.personId,
    action: "replace",
    beforeDossierJson: params.beforeDossierJson,
    afterDossierJson: params.dossierJson,
    reason: params.reason,
    changedAt: params.at,
  });
  if (params.verification !== undefined) {
    upsertDossierVerificationRow(db, params.personId, changeId, params.verification, params.at);
  }
  return changeId;
}

export type PeopleStoreOptions = {
  maxOpenTodos: number;
  /** @deprecated Display limits no longer apply to dossier writes. */
  maxBlurbChars?: number;
  dossierMaxBytes?: number;
  maxEvidenceRefsPerClaim?: number;
  maxClaimsPerSection?: number;
  agentLessonMaxTtlMs?: number;
};

/**
 * The one mapping from resolved `people` config to store limits, shared by every entry point (plugin hooks, People
 * learning, Steward publish). Each limit treats `0` as unlimited natively; omitted config uses `DEFAULTS.people`.
 */
export function peopleStoreOptions(people?: { todos: { maxOpen: number } }): PeopleStoreOptions {
  return { maxOpenTodos: people?.todos.maxOpen ?? DEFAULTS.people.defaultTodosMaxOpen, dossierMaxBytes: DEFAULTS.people.dossierMaxBytes };
}

export class PeopleStore {
  readonly #db: DatabaseSync;
  readonly #maxOpenTodos: number;
  readonly #dossierMaxBytes: number;
  readonly #maxEvidenceRefsPerClaim: number;
  readonly #maxClaimsPerSection: number;
  readonly agentLessonMaxTtlMs: number;
  #primerCacheReady = false;
  #dossierVerificationReady = false;

  /**
   * `busyTimeoutMs` bounds the lock wait of the open itself (WAL switch, schema and migration), so a hot-path cold start
   * fails fast instead of stalling a turn; the connection then reverts to the main default for later callers.
   */
  constructor(path: string, options: PeopleStoreOptions & { busyTimeoutMs?: number }) {
    this.#db = openMemoryDatabase(path, options.busyTimeoutMs === undefined ? {} : { busyTimeoutMs: options.busyTimeoutMs });
    this.#maxOpenTodos = options.maxOpenTodos;
    this.#dossierMaxBytes = options.dossierMaxBytes ?? DEFAULTS.people.dossierMaxBytes;
    // Do not reject a verified correction just because it brings a claim to 51 references.
    this.#maxEvidenceRefsPerClaim = options.maxEvidenceRefsPerClaim ?? 0;
    this.#maxClaimsPerSection = options.maxClaimsPerSection ?? 100;
    this.agentLessonMaxTtlMs = options.agentLessonMaxTtlMs ?? AGENT_LESSON_MAX_TTL_MS;
    try {
      this.#migrate();
      // Keep v5 readable by older releases: this nullable association is independent of the dossier schema.
      ensureSchemaUnderWriteLock(this.#db,
        () => Boolean(this.#db.prepare("SELECT 1 FROM pragma_table_info('people') WHERE name = 'core_person_id'").get()),
        () => this.#db.exec("ALTER TABLE people ADD COLUMN core_person_id TEXT"));
      // The second index serves cross-scope matches (inside-out-store PERSON_MATCH).
      // Additive, self-healing indexes: the dossier-change one serves the latest-rowid revision lookup,
      // the people ones serve both listActivePeople shapes in index order.
      this.#db.exec(`CREATE INDEX IF NOT EXISTS person_whisper_receipts_injected ON person_whisper_receipts(injected_at, run_id);
        CREATE INDEX IF NOT EXISTS person_whisper_receipts_run ON person_whisper_receipts(run_id, person_id, injected_at);
        CREATE INDEX IF NOT EXISTS person_identities_person
        ON person_identities(person_id, provider, account_scope, external_id);
        CREATE INDEX IF NOT EXISTS person_identities_provider_external
        ON person_identities(provider, external_id);
        CREATE INDEX IF NOT EXISTS person_dossier_changes_person ON person_dossier_changes(person_id);
        CREATE INDEX IF NOT EXISTS people_active_seen_id ON people(status, last_seen_at DESC, id);
        CREATE INDEX IF NOT EXISTS people_seen_id ON people(last_seen_at DESC, id);
        CREATE INDEX IF NOT EXISTS idx_people_core_person_id ON people(core_person_id)`);
      if (options.busyTimeoutMs !== undefined) this.#db.exec(`PRAGMA busy_timeout=${DEFAULTS.sqlite.mainBusyTimeoutMs}`);
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  close(): void {
    this.#db.close();
  }

  // Derived, bounded cache: no source text or credentials. Kept outside the
  // authoritative dossier schema so older plugin versions can still open it.
  #ensurePrimerCache(): void {
    if (this.#primerCacheReady) return;
    this.#db.exec(`CREATE TABLE IF NOT EXISTS person_primer_judgments (
      cache_key TEXT PRIMARY KEY,
      person_id TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
      judgment_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS person_primer_judgments_created
      ON person_primer_judgments(created_at DESC, cache_key)`);
    this.#primerCacheReady = true;
  }

  getPrimerJudgment(key: string): unknown {
    this.#ensurePrimerCache();
    const row = this.#db.prepare("SELECT judgment_json FROM person_primer_judgments WHERE cache_key = ?")
      .get(key) as { judgment_json: string } | undefined;
    if (!row) return undefined;
    try { return JSON.parse(row.judgment_json) as unknown; } catch { return undefined; }
  }

  cachePrimerJudgment(personId: string, key: string, judgment: unknown): void {
    this.#ensurePrimerCache();
    const maxRows = DEFAULTS.people.primerCacheMaxRows;
    immediateTransaction(this.#db, () => {
      this.#db.prepare("INSERT OR REPLACE INTO person_primer_judgments VALUES (?, ?, ?, ?)")
        .run(key, personId, JSON.stringify(judgment), new Date().toISOString());
      if (maxRows > 0) {
        const count = Number((this.#db.prepare("SELECT COUNT(*) AS count FROM person_primer_judgments").get() as { count: number }).count);
        if (count > maxRows) {
          this.#db.prepare(`DELETE FROM person_primer_judgments WHERE cache_key IN (
            SELECT cache_key FROM person_primer_judgments ORDER BY created_at DESC, cache_key LIMIT -1 OFFSET ?
          )`).run(maxRows);
        }
      }
    });
  }

  upsertIdentity(input: IdentityInput): { person: Person; identity: PersonIdentity; created: boolean } {
    return immediateTransaction(this.#db, () => {
      const { personId, created } = this.#writeIdentity(input);
      const personRow = this.#personRow(personId)!;
      const identityRow = this.#identityRow(input.provider.trim(), input.accountScope.trim(), input.externalId.trim())!;
      return { person: person(personRow), identity: identity(identityRow), created };
    });
  }

  /**
   * Hot-path inbound sighting (one per Slack message). Reads outside the write lock and skips the write when the
   * identity was seen within `coalesceMs` with unchanged metadata; otherwise writes atomically (first creation and
   * the inactive-person check stay under `BEGIN IMMEDIATE`) without hydrating a read-back result.
   * `corePersonId` is host-only: null unlinks, undefined leaves the link unchanged.
   */
  observeIdentity(input: Omit<IdentityInput, "syncedAt">, options: { coalesceMs?: number; corePersonId?: string | null } = {}): "coalesced" | "created" | "updated" | "inactive" {
    const coalesceMs = options.coalesceMs ?? OBSERVATION_COALESCE_MS;
    const corePersonId = options.corePersonId === null ? null : optional(options.corePersonId) ?? undefined;
    const now = input.seenAt ?? new Date().toISOString();
    const observation = { ...input, seenAt: now };
    if (coalesceMs > 0) {
      const existing = this.#identityRow(required(input.provider, "provider"), required(input.accountScope, "accountScope"),
        required(input.externalId, "externalId"));
      const owner = existing && this.#personRow(existing.person_id);
      if (existing && owner?.status === "active" && observationUnchanged(existing, owner, observation) &&
          (corePersonId === undefined || corePersonId === owner.core_person_id) &&
          seenWithin(existing.last_seen_at, now, coalesceMs) && seenWithin(owner.last_seen_at, now, coalesceMs)) return "coalesced";
    }
    const result = immediateTransaction(this.#db, () => this.#writeIdentity(observation, corePersonId));
    return result.created ? "created" : result.active ? "updated" : "inactive";
  }

  /** Runs `fn` with a temporary lock wait on this store's connection (hot-path callers fail fast). */
  withBusyTimeout<T>(busyTimeoutMs: number, fn: () => T): T {
    return withBusyTimeout(this.#db, busyTimeoutMs, fn);
  }

  /** Caller holds the write lock. */
  #writeIdentity(input: IdentityInput, corePersonId?: string | null): { personId: string; created: boolean; active: boolean } {
    const write: IdentityWrite = {
      input,
      provider: required(input.provider, "provider"),
      accountScope: required(input.accountScope, "accountScope"),
      externalId: required(input.externalId, "externalId"),
      directorySync: input.syncedAt !== undefined,
      now: input.seenAt ?? input.syncedAt ?? new Date().toISOString(),
    };
    const existing = this.#identityRow(write.provider, write.accountScope, write.externalId);
    return existing ? this.#updateIdentity(write, existing, corePersonId) : this.#insertIdentity(write, corePersonId);
  }

  /** First sighting: creates the person and identity (plus a Slack enrichment todo for live sightings). */
  #insertIdentity(
    { input, provider, accountScope, externalId, directorySync, now }: IdentityWrite,
    corePersonId?: string | null,
  ): { personId: string; created: boolean; active: boolean } {
    const personId = randomUUID();
    const displayName = optional(input.displayName) ?? optional(input.realName) ?? externalId;
    this.#db
      .prepare(`
      INSERT INTO people
        (id, core_person_id, display_name, status, injection_enabled, last_seen_at, created_at, updated_at)
      VALUES (?, ?, ?, 'active', 1, ?, ?, ?)
    `)
      .run(personId, corePersonId ?? null, displayName, directorySync ? null : now, now, now);
    this.#db
      .prepare(`
      INSERT INTO person_identities
        (person_id, provider, account_scope, external_id, display_name, real_name,
         handle, avatar_url, title, is_bot, is_deactivated, first_seen_at,
         last_seen_at, last_synced_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
      .run(
        personId,
        provider,
        accountScope,
        externalId,
        optional(input.displayName),
        optional(input.realName),
        optional(input.handle),
        optional(input.avatarUrl),
        optional(input.title),
        input.isBot === undefined ? null : Number(input.isBot),
        Number(input.isDeactivated ?? false),
        now,
        now,
        input.syncedAt ?? null,
      );
    if (provider === "slack" && !directorySync) {
      this.#upsertTodoRow(
        {
          deduplicationKey: `needs-enrichment:slack:${accountScope}:${externalId}`,
          kind: "needs_enrichment",
          context: { personId, provider, accountScope, externalId },
        },
        now,
      );
    }
    this.#markDeactivated(input, personId, now);
    return { personId, created: true, active: true };
  }

  /** Repeat sighting or directory sync of a known identity; inactive people only get their core link updated. */
  #updateIdentity(
    { input, provider, accountScope, externalId, directorySync, now }: IdentityWrite,
    existing: IdentityRow,
    corePersonId?: string | null,
  ): { personId: string; created: boolean; active: boolean } {
    const personId = existing.person_id;
    const existingPerson = this.#personRow(personId)!;
    if (corePersonId !== undefined && corePersonId !== existingPerson.core_person_id) {
      this.#db.prepare("UPDATE people SET core_person_id = ? WHERE id = ?").run(corePersonId, personId);
    }
    if (existingPerson.status !== "active") return { personId, created: false, active: false };
    // A historical sighting isn't a directory update: it may establish
    // first contact, but cannot replace current identity metadata.
    if (!directorySync && (now < (existing.last_seen_at ?? "") || now < (existing.last_synced_at ?? ""))) {
      if (now < existing.first_seen_at) {
        this.#db.prepare("UPDATE person_identities SET first_seen_at=? WHERE provider=? AND account_scope=? AND external_id=?")
          .run(now, provider, accountScope, externalId);
      }
      return { personId, created: false, active: true };
    }
    this.#db
      .prepare(`
      UPDATE person_identities SET
        display_name = COALESCE(?, display_name),
        real_name = COALESCE(?, real_name),
        handle = COALESCE(?, handle),
        avatar_url = COALESCE(?, avatar_url),
        title = COALESCE(?, title),
        is_bot = COALESCE(?, is_bot),
        is_deactivated = COALESCE(?, is_deactivated),
        last_seen_at = ?,
        last_synced_at = COALESCE(?, last_synced_at)
      WHERE provider = ? AND account_scope = ? AND external_id = ?
    `)
      .run(
        optional(input.displayName),
        optional(input.realName),
        optional(input.handle),
        optional(input.avatarUrl),
        optional(input.title),
        input.isBot === undefined ? null : Number(input.isBot),
        input.isDeactivated === undefined ? null : Number(input.isDeactivated),
        existing.last_seen_at && existing.last_seen_at > now ? existing.last_seen_at : now,
        input.syncedAt ?? null,
        provider,
        accountScope,
        externalId,
      );
    const displayName = [optional(input.displayName), optional(input.realName)]
      .find(name => name !== null && name !== externalId);
    if (displayName) {
      // Repair generated ID placeholders without renaming an established person.
      this.#db.prepare(`
        UPDATE people SET display_name = ?, updated_at = max(updated_at,?)
        WHERE id = ? AND display_name = ? AND preferred_name IS NULL
      `).run(displayName, now, personId, externalId);
    }
    if (!directorySync) {
      this.#db
        .prepare("UPDATE people SET last_seen_at = max(coalesce(last_seen_at,?),?), updated_at = max(updated_at,?) WHERE id = ?")
        .run(now, now, now, personId);
    }
    this.#markDeactivated(input, personId, now);
    return { personId, created: false, active: true };
  }

  #markDeactivated(input: IdentityInput, personId: string, now: string): void {
    if (input.isDeactivated !== true) return;
    this.#db
      .prepare(`
      UPDATE people SET status = 'unavailable', injection_enabled = 0,
        updated_at = ? WHERE id = ?
    `)
      .run(now, personId);
  }

  findPersonByIdentity(
    provider: string,
    accountScope: string,
    externalId: string,
  ): Person | undefined {
    const row = this.#db
      .prepare(`
      SELECT people.* FROM people
      JOIN person_identities ON person_identities.person_id = people.id
      WHERE person_identities.provider = ?
        AND person_identities.account_scope = ?
        AND person_identities.external_id = ?
    `)
      .get(provider, accountScope, externalId) as PersonRow | undefined;
    return row ? person(row) : undefined;
  }

  findPeopleByCorePersonId(corePersonId: string, { provider, accountScope }: Pick<PersonIdentity, "provider" | "accountScope">): Person[] {
    return (this.#db.prepare(`
      SELECT * FROM people WHERE core_person_id = ? AND EXISTS (
        SELECT 1 FROM person_identities i WHERE i.person_id = people.id
          AND i.provider = ? AND i.account_scope = ? AND i.is_bot IS NOT 1 AND i.is_deactivated = 0
      ) ORDER BY id
    `).all(corePersonId, provider, accountScope) as PersonRow[]).map(person);
  }

  getPerson(personId: string): Person | undefined {
    const row = this.#personRow(personId);
    return row ? person(row) : undefined;
  }

  #personRow(personId: string): PersonRow | undefined {
    return this.#db.prepare("SELECT * FROM people WHERE id = ?").get(personId) as PersonRow | undefined;
  }

  listIdentities(personId: string): PersonIdentity[] {
    return this.#db
      .prepare(`
      SELECT * FROM person_identities WHERE person_id = ?
      ORDER BY provider, account_scope, external_id
    `)
      .all(personId)
      .map((row) => identity(row as IdentityRow));
  }

  getCompany(companyId: string): Company | undefined {
    const row = this.#db.prepare("SELECT * FROM companies WHERE id = ?").get(companyId) as
      | CompanyRow
      | undefined;
    return row ? company(row) : undefined;
  }

  setCompany(
    personId: string,
    input: { name: string; primaryDomain?: string },
  ): Company | undefined {
    const name = required(input.name, "company name");
    const primaryDomain = optional(input.primaryDomain);
    const now = new Date().toISOString();
    return immediateTransaction(this.#db, () => {
      const target = this.#db.prepare("SELECT id FROM people WHERE id = ?").get(personId) as
        | { id: string }
        | undefined;
      if (!target) {
        return undefined;
      }
      let row = this.#db
        .prepare("SELECT * FROM companies WHERE name = ? COLLATE NOCASE")
        .get(name) as CompanyRow | undefined;
      if (!row) {
        const id = randomUUID();
        this.#db
          .prepare(`
          INSERT INTO companies (id, name, primary_domain, status, created_at, updated_at)
          VALUES (?, ?, ?, 'active', ?, ?)
        `)
          .run(id, name, primaryDomain, now, now);
        row = this.#db.prepare("SELECT * FROM companies WHERE id = ?").get(id) as CompanyRow;
      } else if (primaryDomain && primaryDomain !== row.primary_domain) {
        this.#db
          .prepare("UPDATE companies SET primary_domain = ?, updated_at = ? WHERE id = ?")
          .run(primaryDomain, now, row.id);
        row = this.#db.prepare("SELECT * FROM companies WHERE id = ?").get(row.id) as CompanyRow;
      }
      this.#db
        .prepare("UPDATE people SET company_id = ?, updated_at = ? WHERE id = ?")
        .run(row.id, now, personId);
      return company(row);
    });
  }

  listActivePeople(limit = 50, offset = 0, includeInactive = false): Person[] {
    // Separate shapes so each is served in order by its own index (no `? OR status=...` temp B-tree sort).
    const sql = includeInactive
      ? "SELECT * FROM people ORDER BY last_seen_at DESC, id LIMIT ? OFFSET ?"
      : "SELECT * FROM people WHERE status = 'active' ORDER BY last_seen_at DESC, id LIMIT ? OFFSET ?";
    return this.#db.prepare(sql).all(limit, offset).map((row) => person(row as PersonRow));
  }

  findIdentity(
    provider: string,
    accountScope: string,
    externalId: string,
  ): PersonIdentity | undefined {
    const row = this.#identityRow(provider, accountScope, externalId);
    return row ? identity(row) : undefined;
  }

  setInjection(personId: string, enabled: boolean): Person | undefined {
    const now = new Date().toISOString();
    this.#db
      .prepare("UPDATE people SET injection_enabled = ?, updated_at = ? WHERE id = ?")
      .run(Number(enabled), now, personId);
    return this.getPerson(personId);
  }

  validateDossier(input: unknown): PersonDossier {
    return this.#parseAndSerializeDossier(input).dossier;
  }

  getDossierRevision(personId: string): string | null {
    const row = this.#db
      .prepare("SELECT id FROM person_dossier_changes WHERE person_id = ? ORDER BY rowid DESC LIMIT 1")
      .get(personId) as { id: string } | undefined;
    return row?.id ?? null;
  }

  canBorrowSiblingDossier(personId: string): boolean {
    // Verification survives deletion and unverified edits. A deletion blocks fallback even if never verified.
    if (this.#hasDossierVerification() && this.#db.prepare(
      "SELECT 1 FROM person_dossier_verification WHERE person_id = ?",
    ).get(personId)) return false;
    const latest = this.#db.prepare("SELECT action FROM person_dossier_changes WHERE person_id = ? ORDER BY rowid DESC LIMIT 1")
      .get(personId);
    return latest?.action !== "delete";
  }

  isDossierVerified(personId: string): boolean {
    // Absence is unverified. An inventory read must never initialize this optional write-side table.
    return isDossierVerifiedInTransaction(this.#db, personId, this.#hasDossierVerification());
  }

  getVerifiedDossier(personId: string): { dossier: PersonDossier; reviewedAt: string; dossierRevision: string } | undefined {
    if (!this.#hasDossierVerification()) return;
    const row = this.#db
      .prepare(`SELECT d.dossier_json, d.reviewed_at, v.revision ${VERIFIED_DOSSIER_SQL}`)
      .get(personId) as { dossier_json: string; reviewed_at: string; revision: string } | undefined;
    return row
      ? {
          dossier: parseDossierJson(row.dossier_json),
          reviewedAt: row.reviewed_at,
          dossierRevision: row.revision,
        }
      : undefined;
  }

  #hasDossierVerification(): boolean {
    return this.#dossierVerificationReady ||= tableExists(this.#db, "person_dossier_verification");
  }

  recordDossierVerification(personId: string, revision: string | null, verification: string): void {
    const normalizedVerification = required(verification, "verification");
    this.#ensureDossierVerification();
    const now = new Date().toISOString();
    immediateTransaction(this.#db, () => {
      recordDossierVerificationInTransaction(this.#db, personId, revision, normalizedVerification, now);
    });
  }

  #ensureDossierVerification(): void {
    if (this.#dossierVerificationReady) return;
    ensureDossierVerificationTable(this.#db);
    this.#dossierVerificationReady = true;
  }

  #writeDossier(
    personId: string,
    reasonInput: string,
    input: unknown,
    expectedRevision?: string | null,
    verificationInput?: string,
  ): { dossier: PersonDossier; changeId: string } | undefined {
    const { dossier, dossierJson } = this.#parseAndSerializeDossier(input);
    const reason = dossierReason(reasonInput);
    const verification =
      verificationInput === undefined ? undefined : required(verificationInput, "verification");
    if (verification !== undefined) this.#ensureDossierVerification();
    const reviewedAt = new Date().toISOString();
    return immediateTransaction(this.#db, () => {
      const target = this.#db.prepare("SELECT id, status FROM people WHERE id = ?").get(personId) as
        | { id: string; status: string }
        | undefined;
      if (!target) return undefined;
      if (
        expectedRevision !== undefined &&
        (target.status !== "active" || this.getDossierRevision(personId) !== expectedRevision)
      ) {
        throw new DossierConflictError();
      }
      const existing = this.#db
        .prepare("SELECT dossier_json FROM person_dossiers WHERE person_id = ?")
        .get(personId) as { dossier_json: string } | undefined;
      if (existing) parseDossierJson(existing.dossier_json);
      const changeId = writeDossierInTransaction(this.#db, {
        personId,
        dossierJson,
        blurb: dossier.blurb,
        beforeDossierJson: existing?.dossier_json ?? null,
        reason,
        at: reviewedAt,
        ...(verification === undefined ? {} : { verification }),
      });
      return { dossier, changeId };
    });
  }

  /** Returns undefined when the person does not exist. */
  replaceDossier(
    personId: string,
    reasonInput: string,
    input: unknown,
    expectedRevision?: string | null,
  ): PersonDossier | undefined {
    return this.#writeDossier(personId, reasonInput, input, expectedRevision)?.dossier;
  }

  /** Atomically replaces a dossier, records its history revision, and binds verification to that revision. */
  replaceVerifiedDossier(
    personId: string,
    reasonInput: string,
    input: unknown,
    verificationInput: string,
    expectedRevision?: string | null,
  ): { dossier: PersonDossier; changeId: string } | undefined {
    return this.#writeDossier(personId, reasonInput, input, expectedRevision, verificationInput);
  }

  deleteDossier(personId: string, reasonInput: string, expectedRevision?: string | null): boolean {
    const reason = dossierReason(reasonInput);
    const changedAt = new Date().toISOString();
    return immediateTransaction(this.#db, () => {
      if (expectedRevision !== undefined && this.getDossierRevision(personId) !== expectedRevision) {
        throw new DossierConflictError();
      }
      const existing = this.#db
        .prepare("SELECT dossier_json FROM person_dossiers WHERE person_id = ?")
        .get(personId) as { dossier_json: string } | undefined;
      if (!existing) {
        return false;
      }
      parseDossierJson(existing.dossier_json);
      this.#db.prepare("DELETE FROM person_dossiers WHERE person_id = ?").run(personId);
      insertDossierChangeRow(this.#db, {
        personId,
        action: "delete",
        beforeDossierJson: existing.dossier_json,
        afterDossierJson: null,
        reason,
        changedAt,
      });
      return true;
    });
  }

  getWhisperReceipt(
    threadKey: string,
    personId: string,
  ): WhisperReceipt | undefined {
    const row = this.#db
      .prepare(`
      SELECT run_id, contribution, injected_at, dossier_revision, valid_until FROM person_whisper_receipts
      WHERE thread_key = ? AND person_id = ?
    `)
      .get(threadKey, personId) as
      | { run_id: string; contribution: string; injected_at: string; dossier_revision: string | null; valid_until: number | null }
      | undefined;
    return row
      ? { runId: row.run_id, contribution: row.contribution, injectedAt: row.injected_at,
          dossierRevision: row.dossier_revision, validUntil: row.valid_until }
      : undefined;
  }

  isWhisperReceiptCurrent(personId: string, receipt: WhisperSnapshot): boolean {
    if (receipt.dossierRevision === null || !this.#hasDossierVerification()) return false;
    const current = this.#db.prepare(`SELECT 1 ${VERIFIED_DOSSIER_SQL} AND v.revision = ?
      AND EXISTS (SELECT 1 FROM people WHERE id = d.person_id AND status = 'active' AND injection_enabled = 1)`)
      .get(personId, receipt.dossierRevision);
    return current !== undefined && (receipt.validUntil === null || receipt.validUntil > Date.now());
  }

  /** Replays the winning receipt or records the prepared snapshot only if it can be delivered now. */
  deliverWhisperReceipt(input: WhisperReceiptInput, canDeliver: (snapshot: WhisperSnapshot) => boolean): WhisperReceipt | undefined {
    const replay = this.getWhisperReceipt(input.threadKey, input.personId);
    if (replay) return canDeliver(replay) ? replay : undefined;
    return immediateTransaction(this.#db, () => {
      const existing = this.getWhisperReceipt(input.threadKey, input.personId);
      if (!canDeliver(existing ?? input)) return;
      return existing ?? this.recordWhisperReceipt(input);
    });
  }

  recordWhisperReceipt(input: WhisperReceiptInput): WhisperReceipt {
    const threadKey = required(input.threadKey, "threadKey");
    const runId = required(input.runId, "runId");
    const contribution = required(input.contribution, "contribution");
    const injectedAt = new Date().toISOString();
    this.#db
      .prepare(`
      INSERT OR IGNORE INTO person_whisper_receipts
        (thread_key, person_id, run_id, contribution, injected_at, dossier_revision, valid_until)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `)
      .run(threadKey, input.personId, runId, contribution, injectedAt, input.dossierRevision, input.validUntil);
    return this.getWhisperReceipt(threadKey, input.personId)!;
  }

  getDossier(personId: string): { dossier: PersonDossier; reviewedAt: string } | undefined {
    const row = this.#db
      .prepare("SELECT dossier_json, reviewed_at FROM person_dossiers WHERE person_id = ?")
      .get(personId) as { dossier_json: string; reviewed_at: string } | undefined;
    return row
      ? {
          dossier: parseDossierJson(row.dossier_json),
          reviewedAt: row.reviewed_at,
        }
      : undefined;
  }

  getDossierReviewedAt(personId: string): string | undefined {
    const row = this.#db
      .prepare("SELECT reviewed_at FROM person_dossiers WHERE person_id = ?")
      .get(personId) as { reviewed_at: string } | undefined;
    return row?.reviewed_at;
  }

  listDossierChanges(
    personId: string,
    limit = 20,
    offset = 0,
  ): PersonDossierChangeSummary[] {
    return this.#db
      .prepare(`
        SELECT id, person_id, action, reason, changed_at,
          CASE WHEN before_dossier_json IS NULL THEN NULL
            ELSE length(CAST(before_dossier_json AS BLOB)) END AS before_dossier_bytes,
          CASE WHEN after_dossier_json IS NULL THEN NULL
            ELSE length(CAST(after_dossier_json AS BLOB)) END AS after_dossier_bytes
        FROM person_dossier_changes
        WHERE person_id = ?
        ORDER BY changed_at DESC, rowid DESC
        LIMIT ? OFFSET ?
      `)
      .all(personId, limit, offset)
      .map((value) => {
        const row = value as DossierChangeSummaryRow;
        return {
          id: row.id,
          personId: row.person_id,
          action: row.action,
          beforeDossierBytes: row.before_dossier_bytes,
          afterDossierBytes: row.after_dossier_bytes,
          reason: row.reason,
          changedAt: row.changed_at,
        };
      });
  }

  getDossierChange(personId: string, changeId: string): PersonDossierChange | undefined {
    const row = this.#db
      .prepare("SELECT * FROM person_dossier_changes WHERE person_id = ? AND id = ?")
      .get(personId, changeId) as DossierChangeRow | undefined;
    return row
      ? {
          id: row.id,
          personId: row.person_id,
          action: row.action,
          beforeDossier:
            row.before_dossier_json === null
              ? null
              : parseDossierJson(row.before_dossier_json),
          afterDossier:
            row.after_dossier_json === null
              ? null
              : parseDossierJson(row.after_dossier_json),
          reason: row.reason,
          changedAt: row.changed_at,
        }
      : undefined;
  }

  getDossierBlurb(personId: string): string | undefined {
    const row = this.#db
      .prepare("SELECT blurb FROM person_dossiers WHERE person_id = ?")
      .get(personId) as { blurb: string } | undefined;
    return row?.blurb;
  }

  softDeletePerson(personId: string): Person | undefined {
    const now = new Date().toISOString();
    return immediateTransaction(this.#db, () => {
      const changed = this.#db
        .prepare(`
        UPDATE people SET status = 'unavailable', injection_enabled = 0,
          updated_at = ? WHERE id = ?
      `)
        .run(now, personId);
      if (changed.changes === 0) {
        return undefined;
      }
      this.#upsertTodoRow(
        {
          deduplicationKey: `soft-delete-review:${personId}`,
          kind: "soft_delete_review",
          context: { personId },
        },
        now,
      );
      const updated = this.getPerson(personId)!;
      return updated;
    });
  }

  restorePerson(personId: string): Person | undefined {
    const now = new Date().toISOString();
    return immediateTransaction(this.#db, () => {
      const changed = this.#db
        .prepare(`
        UPDATE people SET status = 'active', injection_enabled = 0, updated_at = ?
        WHERE id = ? AND status = 'unavailable'
      `)
        .run(now, personId);
      if (changed.changes === 0) {
        return undefined;
      }
      const restored = this.getPerson(personId)!;
      return restored;
    });
  }

  /** Run multiple store writes in a single transaction to avoid per-row `synchronous=FULL` fsyncs. */
  inTransaction<T>(fn: () => T): T {
    return inTransaction(this.#db, fn);
  }

  /**
   * Read-only indexed lookup of active, injectable people who hold at least one active non-bot identity in the
   * caller's exact `(provider, accountId)` scope (case-insensitive). Returns people in `last_seen_at DESC, id` order
   * with their matching identities in `(provider, account_scope, external_id)` order so callers can apply JS
   * Unicode-safe matching without N+1 `listIdentities(person.id)` queries.
   */
  *iterateScopedPeople(origin: { provider: string; accountId: string }): Iterable<{ person: Person; identities: PersonIdentity[] }> {
    const provider = origin.provider.toLowerCase();
    const accountId = origin.accountId.toLowerCase();
    const asciiOnly = !/[^\x00-\x7f]/u.test(provider) && !/[^\x00-\x7f]/u.test(accountId);
    const scopeSql = asciiOnly ? " AND lower(i.provider) = ? AND lower(i.account_scope) = ?" : "";
    const scopeArgs = asciiOnly ? [provider, accountId] : [];
    const personRows = this.#db.prepare(`
      SELECT DISTINCT p.*
      FROM people p
      JOIN person_identities i ON i.person_id = p.id
      WHERE p.status = 'active' AND p.injection_enabled = 1
        AND i.is_deactivated = 0 AND (i.is_bot IS NULL OR i.is_bot = 0)${scopeSql}
      ORDER BY p.last_seen_at DESC, p.id
    `).all(...scopeArgs) as PersonRow[];
    if (!personRows.length) return;
    const identityRows = this.#db.prepare(`
      SELECT i.*
      FROM person_identities i
      JOIN people p ON p.id = i.person_id
      WHERE p.status = 'active' AND p.injection_enabled = 1
        AND i.is_deactivated = 0 AND (i.is_bot IS NULL OR i.is_bot = 0)${scopeSql}
      ORDER BY i.provider, i.account_scope, i.external_id
    `).all(...scopeArgs) as IdentityRow[];
    const byPerson = new Map<string, PersonIdentity[]>();
    for (const row of identityRows) {
      const parsed = identity(row);
      if (parsed.provider.toLowerCase() !== provider || parsed.accountScope.toLowerCase() !== accountId) continue;
      const list = byPerson.get(parsed.personId);
      if (list) list.push(parsed);
      else byPerson.set(parsed.personId, [parsed]);
    }
    for (const row of personRows) {
      const p = person(row);
      const scoped = byPerson.get(p.id);
      if (scoped?.length) yield { person: p, identities: scoped };
    }
  }

  resolveTodoByKey(deduplicationKey: string, note?: string): PeopleTodo | undefined {
    const now = new Date().toISOString();
    if (!this.#resolveTodoRow(deduplicationKey, note, now)) return undefined;
    const row = this.#todoRowByKey(deduplicationKey);
    return row ? todo(row) : undefined;
  }

  upsertTodo(input: { deduplicationKey: string; kind: string; context?: unknown }): PeopleTodo {
    const deduplicationKey = required(input.deduplicationKey, "deduplicationKey");
    const kind = required(input.kind, "kind");
    const now = new Date().toISOString();
    return immediateTransaction(this.#db, () => {
      const row = this.#upsertTodoRow({ deduplicationKey, kind, context: input.context }, now);
      return todo(row);
    });
  }

  listTodos(limit = 100, offset = 0): PeopleTodo[] {
    const requested = Math.floor(limit);
    const bounded = Number.isFinite(requested) && requested > 0 ? requested : requested === 0 ? -1 : 1;
    return this.#db
      .prepare(`
      SELECT * FROM people_todos
      WHERE status IN ('open', 'overflow')
      ORDER BY first_seen_at, id
      LIMIT ? OFFSET ?
    `)
      .all(bounded, Math.max(0, Math.floor(offset)) || 0)
      .map((row) => todo(row as TodoRow));
  }

  #upsertTodoRow(
    input: { deduplicationKey: string; kind: string; context?: unknown },
    now: string,
  ): TodoRow {
    const contextJson = JSON.stringify(input.context ?? {});
    const row = this.#todoRowByKey(input.deduplicationKey);
    if (this.#maxOpenTodos > 0 && (!row || row.status === "resolved")) {
      const count = this.#db
        .prepare("SELECT COUNT(*) AS count FROM people_todos WHERE status = 'open'")
        .get() as { count: number };
      if (count.count >= this.#maxOpenTodos) return this.#incrementOverflowTodo(now);
    }
    if (row) {
      // A recurring resolved todo is reopened; an open one just counts the new occurrence.
      const reopen = row.status === "resolved" ? ", status = 'open', resolved_at = NULL, resolution_note = NULL" : "";
      this.#db
        .prepare(`
        UPDATE people_todos
        SET occurrence_count = occurrence_count + 1, context_json = ?, last_seen_at = ?${reopen}
        WHERE id = ?
      `)
        .run(contextJson, now, row.id);
      return this.#todoRowById(row.id);
    }
    const id = randomUUID();
    this.#db
      .prepare(`
      INSERT INTO people_todos
        (id, deduplication_key, kind, context_json, status, occurrence_count,
         first_seen_at, last_seen_at)
      VALUES (?, ?, ?, ?, 'open', 1, ?, ?)
    `)
      .run(id, input.deduplicationKey, input.kind, contextJson, now, now);
    return this.#todoRowById(id);
  }

  #incrementOverflowTodo(now: string): TodoRow {
    const row = this.#todoRowByKey(OVERFLOW_KEY);
    if (row) {
      this.#db
        .prepare(`
        UPDATE people_todos SET occurrence_count = occurrence_count + 1, last_seen_at = ?,
          status = 'overflow', resolved_at = NULL, resolution_note = NULL
        WHERE id = ?
      `)
        .run(now, row.id);
      return this.#todoRowById(row.id);
    }
    const id = randomUUID();
    this.#db
      .prepare(`
      INSERT INTO people_todos
        (id, deduplication_key, kind, context_json, status, occurrence_count,
         first_seen_at, last_seen_at)
      VALUES (?, ?, 'overflow', '{}', 'overflow', 1, ?, ?)
    `)
      .run(id, OVERFLOW_KEY, now, now);
    return this.#todoRowById(id);
  }

  #todoRowById(id: string): TodoRow {
    return this.#db.prepare("SELECT * FROM people_todos WHERE id = ?").get(id) as TodoRow;
  }

  #todoRowByKey(deduplicationKey: string): TodoRow | undefined {
    return this.#db.prepare("SELECT * FROM people_todos WHERE deduplication_key = ?").get(deduplicationKey) as TodoRow | undefined;
  }

  #resolveTodoRow(deduplicationKey: string, note: string | undefined, now: string): boolean {
    const changed = this.#db
      .prepare(`
      UPDATE people_todos SET status = 'resolved', resolved_at = ?, resolution_note = ?, last_seen_at = ?
      WHERE deduplication_key = ? AND status IN ('open', 'overflow')
    `)
      .run(now, note ?? null, now, deduplicationKey);
    return changed.changes === 1;
  }

  #identityRow(
    provider: string,
    accountScope: string,
    externalId: string,
  ): IdentityRow | undefined {
    return this.#db
      .prepare(`
      SELECT * FROM person_identities
      WHERE provider = ? AND account_scope = ? AND external_id = ?
    `)
      .get(provider, accountScope, externalId) as IdentityRow | undefined;
  }

  #parseAndSerializeDossier(input: unknown): { dossier: PersonDossier; dossierJson: string } {
    const dossier = Value.Parse(PERSON_DOSSIER_WRITE_SCHEMA, input);
    this.#checkDossierRules(dossier);
    return { dossier, dossierJson: serializeDossier(dossier, this.#dossierMaxBytes) };
  }

  #checkDossierRules(dossier: PersonDossier): void {
    const categories = dossier.sections.map((section) => section.category);
    if (new Set(categories).size !== categories.length) {
      throw new Error("dossier sections must have unique categories");
    }
    if (backgroundWordCount(dossier.blurb) > PEOPLE_BACKGROUND_MAX_WORDS) {
      throw new Error(`dossier blurb must not exceed ${PEOPLE_BACKGROUND_MAX_WORDS} words`);
    }
    for (const section of dossier.sections) {
      if (this.#maxClaimsPerSection > 0 && section.claims.length > this.#maxClaimsPerSection) {
        throw new Error(`A dossier section must not exceed ${this.#maxClaimsPerSection} claims`);
      }
      const interaction = isInteractionCategory(section.category);
      for (const claim of section.claims) {
        if (this.#maxEvidenceRefsPerClaim > 0 && claim.evidence.length > this.#maxEvidenceRefsPerClaim) {
          throw new Error(`A dossier claim must not exceed ${this.#maxEvidenceRefsPerClaim} evidence references`);
        }
        if (interaction && (!claim.reviewedAt || !claim.scope)) {
          throw new Error("Interaction claims require explicit scope and reviewedAt after source verification");
        }
        const reviewedAtMs = claim.reviewedAt === undefined ? undefined : Date.parse(claim.reviewedAt);
        const expiresAtMs = claim.expiresAt === undefined ? undefined : Date.parse(claim.expiresAt);
        if (
          (reviewedAtMs !== undefined && !Number.isFinite(reviewedAtMs)) ||
          (expiresAtMs !== undefined && !Number.isFinite(expiresAtMs))
        ) {
          throw new Error("Invalid claim review/expiry date");
        }
        if (claim.epistemicType === "agent_assessment") {
          if (!interaction || reviewedAtMs === undefined || expiresAtMs === undefined) {
            throw new Error("Agent lessons require a preference/workingStyle section, reviewedAt and expiresAt");
          }
          const lifetime = expiresAtMs - reviewedAtMs;
          if (lifetime <= 0) throw new Error("Agent lessons must expire after review");
          if (this.agentLessonMaxTtlMs > 0 && lifetime > this.agentLessonMaxTtlMs) {
            throw new Error(`Agent lessons must expire within ${this.agentLessonMaxTtlMs / 86_400_000} days of review`);
          }
        }
      }
    }
  }

  #migrate(): void {
    // Already current: never take the write lock (a hot-path open must not queue behind a writer just to confirm this).
    if (this.#db.prepare("SELECT version FROM memory_schema WHERE component='people'").get()?.version === 5) return;
    return immediateTransaction(this.#db, () => {
      // Re-read under the write lock so concurrent first opens cannot both migrate.
      const version = this.#db.prepare("SELECT version FROM memory_schema WHERE component='people'").get()?.version
        ?? this.#db.prepare("PRAGMA user_version").get()?.user_version ?? 0;
      if (![0, 1, 2, 3, 4, 5].includes(Number(version))) throw new Error(`unsupported PeopleSQL schema version: ${version}`);
      if (version === 5) return;
      if (version === 2) {
        this.#db.exec(`
          DROP TABLE person_evidence_receipts;
        `);
      } else if (version === 1) {
        this.#db.exec(`
          DROP INDEX people_policy_seen;
          ALTER TABLE people DROP COLUMN refinement_enabled;
          UPDATE people SET injection_enabled = 1 WHERE status = 'active';

          CREATE TABLE person_whisper_receipts (
            thread_key TEXT NOT NULL,
            person_id TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
            run_id TEXT NOT NULL,
            contribution TEXT NOT NULL,
            injected_at TEXT NOT NULL,
            PRIMARY KEY (thread_key, person_id)
          ) STRICT;
        `);
      } else if (version === 0) {
        this.#db.exec(`
        CREATE TABLE companies (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          primary_domain TEXT,
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;

        CREATE TABLE IF NOT EXISTS people (
          id TEXT PRIMARY KEY,
          core_person_id TEXT,
          display_name TEXT NOT NULL,
          preferred_name TEXT,
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'unavailable', 'archived')),
          company_id TEXT REFERENCES companies(id),
          injection_enabled INTEGER NOT NULL DEFAULT 1 CHECK (injection_enabled IN (0, 1)),
          last_seen_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;

        CREATE TABLE person_identities (
          person_id TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
          provider TEXT NOT NULL,
          account_scope TEXT NOT NULL,
          external_id TEXT NOT NULL,
          display_name TEXT,
          real_name TEXT,
          handle TEXT,
          avatar_url TEXT,
          title TEXT,
          is_bot INTEGER CHECK (is_bot IN (0, 1)),
          is_deactivated INTEGER NOT NULL DEFAULT 0 CHECK (is_deactivated IN (0, 1)),
          first_seen_at TEXT NOT NULL,
          last_seen_at TEXT NOT NULL,
          last_synced_at TEXT,
          PRIMARY KEY (provider, account_scope, external_id)
        ) STRICT;

        CREATE TABLE person_dossiers (
          person_id TEXT PRIMARY KEY REFERENCES people(id) ON DELETE CASCADE,
          dossier_json TEXT NOT NULL,
          blurb TEXT NOT NULL,
          reviewed_at TEXT NOT NULL
        ) STRICT;

        CREATE TABLE people_todos (
          id TEXT PRIMARY KEY,
          deduplication_key TEXT NOT NULL UNIQUE,
          kind TEXT NOT NULL,
          context_json TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('open', 'resolved', 'overflow')),
          occurrence_count INTEGER NOT NULL DEFAULT 1 CHECK (occurrence_count > 0),
          first_seen_at TEXT NOT NULL,
          last_seen_at TEXT NOT NULL,
          resolved_at TEXT,
          resolution_note TEXT
        ) STRICT;

        CREATE TABLE person_whisper_receipts (
          thread_key TEXT NOT NULL,
          person_id TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
          run_id TEXT NOT NULL,
          contribution TEXT NOT NULL,
          injected_at TEXT NOT NULL,
          PRIMARY KEY (thread_key, person_id)
        ) STRICT;

        CREATE INDEX people_status_seen ON people(status, last_seen_at);
        CREATE INDEX people_todos_status_seen ON people_todos(status, last_seen_at);
        `);
      }
      if (Number(version) < 4) this.#db.exec(`
        CREATE TABLE person_dossier_changes (
          id TEXT PRIMARY KEY,
          person_id TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
          action TEXT NOT NULL CHECK (action IN ('replace', 'delete')),
          before_dossier_json TEXT,
          after_dossier_json TEXT,
          reason TEXT NOT NULL,
          changed_at TEXT NOT NULL
        ) STRICT;

        CREATE INDEX person_dossier_changes_person_changed
          ON person_dossier_changes(person_id, changed_at DESC);
      `);
      // Keep legacy receipts for the outcome ledger, but leave their unknown revisions unbound.
      this.#db.exec(`
        ALTER TABLE person_whisper_receipts ADD COLUMN dossier_revision TEXT;
        ALTER TABLE person_whisper_receipts ADD COLUMN valid_until INTEGER;
        INSERT INTO memory_schema VALUES ('people',5)
          ON CONFLICT(component) DO UPDATE SET version=excluded.version;
      `);
    });
  }
}
