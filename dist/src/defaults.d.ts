import type bundledDefaults from "../defaults.json";
type ReadonlyDefaults<T> = {
    readonly [K in keyof T]: ReadonlyDefaults<T[K]>;
};
type OperationalDefaults = ReadonlyDefaults<typeof bundledDefaults>;
/** An explicit override path takes precedence over the process-wide environment setting. */
export declare function loadOperationalDefaults(overridePath?: string | undefined): OperationalDefaults;
export declare const DEFAULTS: ReadonlyDefaults<{
    decisionModel: {
        endpoint: string;
        model: string;
        timeoutMs: number;
        unboundedTimeoutMs: number;
    };
    extraction: {
        version: string;
        proposalTimeoutMs: number;
        validationTimeoutMs: number;
        minProposalConfidence: number;
        inputTargetTokens: number;
        inputLimitTokens: number;
        historyTokenBudget: number;
        promptReserveTokens: number;
        perMessageTokenOverhead: number;
        maxProposals: number;
        maxFactChars: number;
        maxQuoteChars: number;
        maxEvidencePerProposal: number;
        validatorBatchSize: number;
        validatorBatchMaxStateBytes: number;
        validatorConcurrency: number;
        runTimeoutMs: number;
        leaseMs: number;
        heartbeatMs: number;
        pollIntervalMs: number;
        intervalMinutes: number;
        historyMessages: number;
        maxBatches: number;
        minSupport: number;
        minRetention: number;
        minReplacement: number;
    };
    retrieval: {
        defaultResults: number;
        maxResults: number;
        candidatesPerLane: number;
        maxConcurrentJudgments: number;
    };
    memoryWhisperer: {
        defaultApiEndpoint: string;
        maxJudgeCandidates: number;
        minJudgePerCorpus: number;
        maxConcurrentJudgments: number;
        minJudgeBudgetMs: number;
        renderReserveMs: number;
        maxFinalists: number;
        maxQueryGenMs: number;
        queryClientTimeoutMs: number;
        queryResponseMaxBytes: number;
        maxInjectedChars: number;
        judgmentExcerptChars: number;
        judgeConversationMaxTokens: number;
        judgeConversationMaxBytes: number;
        memoryGetDefaultLines: number;
        memoryGetMaxChars: number;
        memoryGetMaxLines: number;
        fallbackMaxLexTerms: number;
        fallbackMaxTermChars: number;
        fallbackMaxLexChars: number;
        fallbackMaxVecChars: number;
        fallbackHistoryUserMessages: number;
        maxTrackedSessions: number;
        maxRunsPerSession: number;
        defaultMinUsefulness: number;
        defaultMaxHints: number;
        defaultCooldownTurns: number;
        defaultTimeoutMs: number;
        mode: string;
        gateMinScore: number;
        corpusMinScore: number;
        maxTopics: number;
        gateTimeoutMs: number;
        extractTimeoutMs: number;
        planningTimeoutMs: number;
        planningTurnShare: number;
    };
    queryContract: {
        conversationBytes: number;
        conversationTokens: number;
    };
    skillWhisperer: {
        maxCandidates: number;
        maxDirectCatalogSkills: number;
        catalogBatchSize: number;
        maxMatchesPerTurn: number;
        maxActiveSkillsPerSession: number;
        maxInjectedChars: number;
        maxDescriptionChars: number;
        sessionRetentionDays: number;
        minDecisionUsefulness: number;
        timeoutMs: number;
        contextMaxChars: number;
        defaultHistoryMessages: number;
        defaultMinScore: number;
        defaultCooldownTurns: number;
        maxTrackedSessions: number;
        maxRunsPerSession: number;
        maxEndedSessions: number;
        maxRedactionChars: number;
    };
    myTurn: {
        timeoutMs: number;
        nudgeMaxProbability: number;
        stateMaxTokens: number;
        defaultHistoryMessages: number;
        maxTrackedSessions: number;
        maxRunsPerSession: number;
    };
    safetyWhisperer: {
        stateMaxTokens: number;
        maxTrackedSessions: number;
        maxRunsPerSession: number;
        defaultHistoryMessages: number;
        defaultTimeoutMs: number;
        defaultMinProbability: number;
    };
    review: {
        minClaimSupport: number;
        minRedundancy: number;
        maxRedundancyCandidates: number;
        maxRedundancyPairs: number;
        maxRedundancyStateBytes: number;
        clusterCenterSamples: number;
        clusterEdgeSamples: number;
        minClusterConfidence: number;
        minClusterAgreeingExamples: number;
        toolTimeoutMs: number;
        maxClaimChars: number;
        maxCombinedCitationChars: number;
        maxCitationLines: number;
        maxCitations: number;
        maxCitationPathChars: number;
    };
    quality: {
        defaultMinNoise: number;
        triageNoiseThreshold: number;
        triageEvidenceHigh: number;
        triageEvidenceLow: number;
        gradeMaxChars: number;
        judgeBatchSize: number;
        judgeBatchMaxStateBytes: number;
        previewChars: number;
    };
    people: {
        defaultWhispererMaxChars: number;
        defaultTodosMaxOpen: number;
        todosAutoResolve: boolean;
        todosIncompleteIdentityExpireMinutes: number;
        todosSoftDeleteReviewExpireMinutes: number;
        backgroundMaxWords: number;
        primerExcerptChars: number;
        primerBatchSize: number;
        primerBatchMaxStateBytes: number;
        primerWorkers: number;
        primerUncertainFloor: number;
        primerTimeoutMs: number;
        primerRequestTimeoutMs: number;
        dossierMaxBytes: number;
        slackApiUrl: string;
        slackTimeoutMs: number;
        slackMaxEntriesPerRun: number;
        slackAutoSyncIntervalMinutes: number;
        slackAutoSyncMaxEntriesPerRun: number;
        slackTokenMaxChars: number;
        slackIdMaxChars: number;
        slackHandleMaxChars: number;
        slackCursorMaxChars: number;
        slackAvatarUrlMaxChars: number;
        slackDisplayNameMaxChars: number;
        learningStartupRetryMs: number;
        learningReconcileRetryMs: number;
        learningStartupRetryLimit: number;
        learningNightlyTimeoutSec: number;
        learningWeeklyTimeoutSec: number;
        primerCacheMaxRows: number;
    };
    responseAudit: {
        deadlineMs: number;
        leaseMs: number;
        maxRetries: number;
        retryBackoffMs: number;
        pollIntervalMs: number;
        maxEpisodeChars: number;
        maxSessionEvents: number;
        maxSessionBytes: number;
        maxFollowupChars: number;
        maxFollowupMessages: number;
        maxFeedbackMessages: number;
        memoryCandidateMaxDocChars: number;
        memoryCandidateLimit: number;
        memoryQueryMaxTerms: number;
        memoryQueryMinTermChars: number;
        scoreHigh: number;
        scoreLow: number;
        defaultHistoryMessages: number;
        defaultLookbackDays: number;
        defaultMaxEpisodes: number;
        maxSessionsPerPass: number;
        defaultIntervalMinutes: number;
        episodeConcurrency: number;
        reviewRefreshLimit: number;
    };
    insideOut: {
        retryFloorMs: number;
        baselineRefreshMs: number;
        batchSize: number;
        readPageSize: number;
        defaultIntervalMinutes: number;
        defaultMaxInteractions: number;
        defaultMaxContextTokens: number;
        defaultBaselineMinInteractions: number;
        gradeConcurrency: number;
    };
    sqlite: {
        mainBusyTimeoutMs: number;
        hotPathBusyTimeoutMs: number;
        skillSessionBusyTimeoutMs: number;
        peopleInventoryBusyTimeoutMs: number;
        readerBusyTimeoutMs: number;
        watchDebounceMs: number;
        watchRetryMs: number;
        flushReserveTokensFloor: number;
        readerCacheMaxEntries: number;
    };
    manager: {
        watchRetries: number;
        maxDuplicateGroups: number;
    };
    qmdMaintenance: {
        supersededOptimizeIntervalMs: number;
        vacuumMinFreelistRatio: number;
        vacuumCooldownMs: number;
        incrementalVacuumPages: number;
        shutdownFlushTimeoutMs: number;
    };
    analysis: {
        memberExcerptMaxBytes: number;
        totalExcerptMaxBytes: number;
        clusterPreviewMaxBytes: number;
    };
    recallLedger: {
        defaultRetentionDays: number;
        maxQueueSize: number;
        maxBusyRetries: number;
        pruneIntervalMs: number;
        shutdownTimeoutMs: number;
        defaultFallbackPreviewMaxChars: number;
        defaultTurnContextTtlMs: number;
        defaultMaxTurnContexts: number;
    };
    steward: {
        maxActiveBackground: number;
        maxPassMinutes: number;
        overnightDailyLogMaxSources: number;
        outcomeMatchWindowMs: number;
        overnightIncludeResponseExcerpts: boolean;
        overnightMaxExcerptChars: number;
        outcomePublicationChunkSize: number;
        leaseMs: number;
        shutdownGraceMs: number;
        work: {
            maxStrikes: number;
        };
        provider: {
            stream: boolean;
            maxTransientRetries: number;
            maxConsecutiveFailures: number;
            retryBaseMs: number;
            maxSchemaRetries: number;
            maxResponseBytes: number;
        };
        skillApply: {
            lockWaitMs: number;
            lockStaleMs: number;
        };
        peopleShadow: {
            maxClaimChars: number;
            maxReasonChars: number;
            maxScopeChars: number;
            maxHandleChars: number;
            maxSummaryChars: number;
            maxClaimEvidenceRefs: number;
            maxDossierReasonChars: number;
        };
    };
    fleetOrganism: {
        maxAliasLength: number;
    };
    sessionSync: {
        includeAutomation: boolean;
        maxAgeDays: number;
        leaseMs: number;
        heartbeatMs: number;
        maxConcurrentWorkers: number;
        maxWakeDeferralMs: number;
        unchangedBatchSize: number;
    };
    startup: {
        jitterMaxMs: number;
    };
    transcripts: {
        maxEvents: number;
        maxBytes: number;
        maxCompressedEventBytes: number;
        oodaPageEvents: number;
        oodaPageBytes: number;
    };
    eventsTools: {
        enabled: boolean;
        defaultSearchLimit: number;
        defaultSessionsLimit: number;
        defaultReadEvents: number;
        defaultReadRadius: number;
        defaultReadMaxChars: number;
        defaultReadMaxEvents: number;
        defaultSnippetMaxChars: number;
        yieldEveryRows: number;
        matchBatchRows: number;
    };
    syntheticInput: {
        headerScanChars: number;
    };
    loggie: {
        maxSpeakerLabelChars: number;
    };
}>;
export {};
