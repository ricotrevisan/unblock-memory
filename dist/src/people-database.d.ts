import type { DatabaseSync } from "node:sqlite";
import { Type, type Static } from "typebox";
declare const PERSON_DOSSIER_SCHEMA: Type.TObject<{
    schemaVersion: Type.TLiteral<1>;
    blurb: Type.TString;
    sections: Type.TArray<Type.TObject<{
        category: Type.TEnum<["role", "priorities", "preferences", "successCriteria", "workingStyle", "relationship", "openLoops"]>;
        claims: Type.TArray<Type.TObject<{
            statement: Type.TString;
            evidence: Type.TArray<Type.TObject<{
                source: Type.TUnion<[Type.TLiteral<"session">, Type.TLiteral<"memory">, Type.TLiteral<"directory">, Type.TLiteral<"manual">]>;
                locator: Type.TString;
                observedAt: Type.TOptional<Type.TString>;
            }>>;
            epistemicType: Type.TUnion<[Type.TLiteral<"observed">, Type.TLiteral<"reported">, Type.TLiteral<"inferred">, Type.TLiteral<"agent_assessment">]>;
            confidence: Type.TOptional<Type.TUnion<[Type.TLiteral<"low">, Type.TLiteral<"medium">, Type.TLiteral<"high">]>>;
            scope: Type.TOptional<Type.TString>;
            reviewedAt: Type.TOptional<Type.TString>;
            expiresAt: Type.TOptional<Type.TString>;
        }>>;
    }>>;
}>;
export declare const PERSON_DOSSIER_WRITE_SCHEMA: Type.TObject<{
    sections: Type.TArray<Type.TObject<{
        category: Type.TEnum<["role", "relationship", "preferences", "workingStyle"]>;
        claims: Type.TArray<Type.TObject<{
            statement: Type.TString;
            scope: Type.TOptional<Type.TString>;
            epistemicType: Type.TEnum<["observed", "reported", "agent_assessment"]>;
            evidence: Type.TArray<Type.TObject<{
                source: Type.TUnion<[Type.TLiteral<"session">, Type.TLiteral<"memory">, Type.TLiteral<"directory">, Type.TLiteral<"manual">]>;
                locator: Type.TString;
                observedAt: Type.TOptional<Type.TString>;
            }>>;
            confidence: Type.TOptional<Type.TUnion<[Type.TLiteral<"low">, Type.TLiteral<"medium">, Type.TLiteral<"high">]>>;
            reviewedAt: Type.TOptional<Type.TString>;
            expiresAt: Type.TOptional<Type.TString>;
        }>>;
    }>>;
    schemaVersion: Type.TLiteral<1>;
    blurb: Type.TString;
}>;
export type PersonDossier = Static<typeof PERSON_DOSSIER_SCHEMA>;
type WhisperSnapshot = {
    runId: string;
    contribution: string;
    /** Legacy receipts have no proof and cannot be replayed. */
    dossierRevision: string | null;
    validUntil: number | null;
};
type WhisperReceipt = WhisperSnapshot & {
    injectedAt: string;
};
type WhisperReceiptInput = WhisperSnapshot & {
    threadKey: string;
    personId: string;
    dossierRevision: string;
};
export declare class DossierConflictError extends Error {
    constructor();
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
export type PersonDossierChangeSummary = Omit<PersonDossierChange, "beforeDossier" | "afterDossier"> & {
    beforeDossierBytes: number | null;
    afterDossierBytes: number | null;
};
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
/** Default window in which a repeat inbound sighting with unchanged metadata skips the `last_seen_at` write. */
export declare const OBSERVATION_COALESCE_MS = 60000;
/**
 * `FROM ... WHERE` selecting person `?`'s dossier (`d`) only while it is exactly the content of its latest change
 * (`c`), a `replace` that a verification (`v`) certified. Any later edit makes the dossier unverified again.
 */
export declare const VERIFIED_DOSSIER_SQL = "\n  FROM person_dossiers d\n  JOIN person_dossier_verification v ON v.person_id = d.person_id\n  JOIN person_dossier_changes c ON c.person_id = d.person_id AND c.id = v.revision\n  WHERE d.person_id = ?\n    AND c.action = 'replace'\n    AND c.after_dossier_json = d.dossier_json\n    AND c.id = (\n      SELECT latest.id FROM person_dossier_changes latest\n      WHERE latest.person_id = d.person_id\n      ORDER BY latest.rowid DESC\n      LIMIT 1\n    )";
/**
 * Records a dossier verification inside the caller's existing SQLite write transaction.
 * Callers sharing `unblock-memory.sqlite` use this to commit dossier verifications
 * atomically with learning-receipt completion without nesting BEGIN IMMEDIATE.
 */
export declare function recordDossierVerificationInTransaction(db: DatabaseSync, personId: string, revision: string | null, verification: string, now?: string): void;
/**
 * Whether person `personId`'s dossier is verified, read on the caller's connection/transaction. A missing optional
 * verification table means unverified and is never created by this read.
 */
export declare function isDossierVerifiedInTransaction(db: DatabaseSync, personId: string, hasVerificationTable?: boolean): boolean;
/**
 * Writes one audited `replace` dossier revision inside the caller's existing write transaction: upserts the dossier,
 * appends its change row, and (when `verification` is given) binds that verification to the new revision.
 * Returns the new change id. Callers own staleness checks and dossier validation.
 */
export declare function writeDossierInTransaction(db: DatabaseSync, params: {
    personId: string;
    dossierJson: string;
    blurb: string;
    beforeDossierJson: string | null;
    reason: string;
    at: string;
    verification?: string;
}): string;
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
export declare function peopleStoreOptions(people?: {
    todos: {
        maxOpen: number;
    };
}): PeopleStoreOptions;
export declare class PeopleStore {
    #private;
    readonly agentLessonMaxTtlMs: number;
    /**
     * `busyTimeoutMs` bounds the lock wait of the open itself (WAL switch, schema and migration), so a hot-path cold start
     * fails fast instead of stalling a turn; the connection then reverts to the main default for later callers.
     */
    constructor(path: string, options: PeopleStoreOptions & {
        busyTimeoutMs?: number;
    });
    close(): void;
    getPrimerJudgment(key: string): unknown;
    cachePrimerJudgment(personId: string, key: string, judgment: unknown): void;
    upsertIdentity(input: IdentityInput): {
        person: Person;
        identity: PersonIdentity;
        created: boolean;
    };
    /**
     * Hot-path inbound sighting (one per Slack message). Reads outside the write lock and skips the write when the
     * identity was seen within `coalesceMs` with unchanged metadata; otherwise writes atomically (first creation and
     * the inactive-person check stay under `BEGIN IMMEDIATE`) without hydrating a read-back result.
     * `corePersonId` is host-only: null unlinks, undefined leaves the link unchanged.
     */
    observeIdentity(input: Omit<IdentityInput, "syncedAt">, options?: {
        coalesceMs?: number;
        corePersonId?: string | null;
    }): "coalesced" | "created" | "updated" | "inactive";
    /** Runs `fn` with a temporary lock wait on this store's connection (hot-path callers fail fast). */
    withBusyTimeout<T>(busyTimeoutMs: number, fn: () => T): T;
    findPersonByIdentity(provider: string, accountScope: string, externalId: string): Person | undefined;
    findPeopleByCorePersonId(corePersonId: string, { provider, accountScope }: Pick<PersonIdentity, "provider" | "accountScope">): Person[];
    getPerson(personId: string): Person | undefined;
    listIdentities(personId: string): PersonIdentity[];
    getCompany(companyId: string): Company | undefined;
    setCompany(personId: string, input: {
        name: string;
        primaryDomain?: string;
    }): Company | undefined;
    listActivePeople(limit?: number, offset?: number, includeInactive?: boolean): Person[];
    findIdentity(provider: string, accountScope: string, externalId: string): PersonIdentity | undefined;
    setInjection(personId: string, enabled: boolean): Person | undefined;
    validateDossier(input: unknown): PersonDossier;
    getDossierRevision(personId: string): string | null;
    canBorrowSiblingDossier(personId: string): boolean;
    isDossierVerified(personId: string): boolean;
    getVerifiedDossier(personId: string): {
        dossier: PersonDossier;
        reviewedAt: string;
        dossierRevision: string;
    } | undefined;
    recordDossierVerification(personId: string, revision: string | null, verification: string): void;
    /** Returns undefined when the person does not exist. */
    replaceDossier(personId: string, reasonInput: string, input: unknown, expectedRevision?: string | null): PersonDossier | undefined;
    /** Atomically replaces a dossier, records its history revision, and binds verification to that revision. */
    replaceVerifiedDossier(personId: string, reasonInput: string, input: unknown, verificationInput: string, expectedRevision?: string | null): {
        dossier: PersonDossier;
        changeId: string;
    } | undefined;
    deleteDossier(personId: string, reasonInput: string, expectedRevision?: string | null): boolean;
    getWhisperReceipt(threadKey: string, personId: string): WhisperReceipt | undefined;
    isWhisperReceiptCurrent(personId: string, receipt: WhisperSnapshot): boolean;
    /** Replays the winning receipt or records the prepared snapshot only if it can be delivered now. */
    deliverWhisperReceipt(input: WhisperReceiptInput, canDeliver: (snapshot: WhisperSnapshot) => boolean): WhisperReceipt | undefined;
    recordWhisperReceipt(input: WhisperReceiptInput): WhisperReceipt;
    getDossier(personId: string): {
        dossier: PersonDossier;
        reviewedAt: string;
    } | undefined;
    getDossierReviewedAt(personId: string): string | undefined;
    listDossierChanges(personId: string, limit?: number, offset?: number): PersonDossierChangeSummary[];
    getDossierChange(personId: string, changeId: string): PersonDossierChange | undefined;
    getDossierBlurb(personId: string): string | undefined;
    softDeletePerson(personId: string): Person | undefined;
    restorePerson(personId: string): Person | undefined;
    /** Run multiple store writes in a single transaction to avoid per-row `synchronous=FULL` fsyncs. */
    inTransaction<T>(fn: () => T): T;
    /**
     * Read-only indexed lookup of active, injectable people who hold at least one active non-bot identity in the
     * caller's exact `(provider, accountId)` scope (case-insensitive). Returns people in `last_seen_at DESC, id` order
     * with their matching identities in `(provider, account_scope, external_id)` order so callers can apply JS
     * Unicode-safe matching without N+1 `listIdentities(person.id)` queries.
     */
    iterateScopedPeople(origin: {
        provider: string;
        accountId: string;
    }): Iterable<{
        person: Person;
        identities: PersonIdentity[];
    }>;
    resolveTodoByKey(deduplicationKey: string, note?: string): PeopleTodo | undefined;
    upsertTodo(input: {
        deduplicationKey: string;
        kind: string;
        context?: unknown;
    }): PeopleTodo;
    listTodos(limit?: number, offset?: number): PeopleTodo[];
}
export {};
