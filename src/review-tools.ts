import { DEFAULTS } from "./defaults.js";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { jsonResult } from "./tool-result.js";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { UnblockMemoryConfig } from "./config.js";
import type { QmdMemoryRuntime } from "./qmd-runtime.js";
import type { WhispererDiagnostics } from "./diagnostics.js";
import { getContext } from "./tool-context.js";
import {
  resolveDecisionCredential,
  resolveExtractionCredential,
  sharesDecisionCredential,
  type DecisionCredentialSource,
} from "./decision-client.js";
import { safetyStatus } from "./safety-whisperer.js";
import { abortable } from "./abortable.js";

const { maxCitations, maxCitationPathChars } = DEFAULTS.review;
const claimParameters = Type.Object({
  claim: Type.String({ pattern: "\\S", maxLength: DEFAULTS.review.maxClaimChars }),
  citations: Type.Array(Type.Object({
    path: Type.String({ pattern: "^qmd://", ...(maxCitationPathChars > 0 ? { maxLength: maxCitationPathChars } : {}) }),
    from: Type.Integer({ minimum: 1 }), lines: Type.Integer({ minimum: 1, maximum: DEFAULTS.review.maxCitationLines }),
  }, { additionalProperties: false }), { minItems: 1, ...(maxCitations > 0 ? { maxItems: maxCitations } : {}) }),
}, { additionalProperties: false });
const clusterParameters = Type.Object({ clusterId: Type.String({ pattern: "^[0-9a-f]{10}$" }) }, { additionalProperties: false });
const noParameters = Type.Object({}, { additionalProperties: false });

/** Bound initialization as well as inference, without cancelling shared managers. */
export async function reviewRequestContext(runtime: QmdMemoryRuntime, active: NonNullable<ReturnType<typeof getContext>>,
  decisionModel: UnblockMemoryConfig["decisionModel"], signal?: AbortSignal, credential?: DecisionCredentialSource) {
  const deadline = AbortSignal.timeout(DEFAULTS.review.toolTimeoutMs);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const apiKey = await abortable(credential ? credential() : resolveDecisionCredential(decisionModel), combined);
  if (!apiKey) return { status: "unavailable", reason: "Decision model API key not configured" } as const;
  const { manager } = await abortable(runtime.getMemorySearchManager(active), combined);
  if (!manager) return { status: "unavailable", reason: "Memory manager unavailable" } as const;
  return { status: "ready", manager, apiKey, endpoint: decisionModel.endpoint, model: decisionModel.model, signal: combined, timeoutMs: decisionModel.timeoutMs } as const;
}

type ReviewContext = Awaited<ReturnType<typeof reviewRequestContext>>;
type ReadyReview = Extract<ReviewContext, { status: "ready" }>;
type ReviewRequest = Omit<ReadyReview, "status" | "manager">;

async function runReview(
  runtime: QmdMemoryRuntime,
  active: NonNullable<ReturnType<typeof getContext>>,
  decisionModel: UnblockMemoryConfig["decisionModel"],
  signal: AbortSignal | undefined,
  review: (manager: ReadyReview["manager"], request: ReviewRequest) => Promise<unknown>,
  unavailable: { status: "unavailable"; reason: string; needsReview?: true },
  credential?: DecisionCredentialSource,
) {
  try {
    const context = await reviewRequestContext(runtime, active, decisionModel, signal, credential);
    if (context.status !== "ready") return jsonResult(context);
    const { status: _status, manager, ...request } = context;
    return jsonResult(await review(manager, request));
  } catch { return jsonResult(unavailable); }
}

export function registerReviewTools(api: Pick<OpenClawPluginApi, "registerTool" | "config">, runtime: QmdMemoryRuntime,
  config: UnblockMemoryConfig, diagnostics: WhispererDiagnostics, includeDiagnostics = true,
  credential: DecisionCredentialSource = () => resolveDecisionCredential(config.decisionModel)) {
  if (includeDiagnostics) api.registerTool(ctx => {
    const active = getContext(ctx);
    if (!active) return null;
    return {
      name: "memory_diagnostics", label: "Memory Diagnostics",
      description: "Read content-free manual-search and whisperer telemetry, configuration state, projection version and index readiness. Does not call decision model.",
      parameters: noParameters,
      async execute(_id: string, params: unknown) {
        Value.Parse(noParameters, params);
        let status: "disabled" | "available" | "missing" | "unreadable" = "disabled";
        let extractionStatus: "disabled" | "available" | "missing" | "unreadable" = "disabled";
        if (config.decisionModel.enabled) {
          try { status = await credential() ? "available" : "missing"; }
          catch { status = "unreadable"; }
          if (sharesDecisionCredential(config.decisionModel, config.extractionModel)) {
            extractionStatus = status;
          } else {
            try {
              extractionStatus = await resolveExtractionCredential(config.decisionModel, config.extractionModel)
                ? "available" : "missing";
            } catch {
              extractionStatus = "unreadable";
            }
          }
        }
        const result = { status: "ok", credential: status, extractionCredential: extractionStatus,
          enabled: { skill: config.skillWhisperer.enabled, memory: config.memoryWhisperer.enabled && config.decisionModel.enabled,
            complementaryHints: config.memoryWhisperer.complementaryHints, qualityAudit: config.qualityAudit.enabled, evidenceReview: config.evidenceReview.enabled,
            safety: config.safetyWhisperer.enabled, myTurn: config.myTurn.enabled && config.decisionModel.enabled },
          safety: safetyStatus(api.config, config),
          whisperers: diagnostics.snapshot(active.agentId) };
        try {
          const { manager } = await runtime.getMemorySearchManager(active);
          return jsonResult({ ...result, index: manager ? await manager.diagnostics() : { status: "unavailable" } });
        } catch { return jsonResult({ ...result, index: { status: "unavailable" } }); }
      },
    };
  }, { names: ["memory_diagnostics"] });

  api.registerTool(ctx => {
    const active = getContext(ctx);
    if (!active) return null;
    return {
      name: "memory_review_claim", label: "Review Memory Claim",
      description: "Before a knowledge or dossier write, check one proposed atomic claim against cited indexed source lines. decision model advisory only; does not write, authorize writes, or establish current truth. Requires evidenceReview approval for every cited corpus.",
      parameters: claimParameters,
      async execute(_id: string, params: unknown, signal?: AbortSignal) {
        const parsed = Value.Parse(claimParameters, params);
        if (!config.evidenceReview.enabled || !config.decisionModel.enabled) return jsonResult({ status: "disabled" });
        return runReview(runtime, active, config.decisionModel, signal,
          (manager, request) => manager.reviewClaim({ ...parsed, corpora: config.evidenceReview.corpora, ...request }),
          { status: "unavailable", needsReview: true, reason: "Claim review failed or was cancelled; no claim verified" }, credential);
      },
    };
  }, { names: ["memory_review_claim"] });

  api.registerTool(ctx => {
    const active = getContext(ctx);
    if (!active) return null;
    return {
      name: "memory_review_cluster", label: "Review Cluster Ingestion",
      description: "Inspect up to six complete center/edge cluster members for recurring ingestion defects. Uses qualityAudit approved corpora and decision model. Does not modify tasks, sources or clusters; findings apply only to sampled members.",
      parameters: clusterParameters,
      async execute(_id: string, params: unknown, signal?: AbortSignal) {
        const parsed = Value.Parse(clusterParameters, params);
        if (!config.qualityAudit.enabled || !config.decisionModel.enabled) return jsonResult({ status: "disabled" });
        return runReview(runtime, active, config.decisionModel, signal,
          (manager, request) => manager.reviewCluster({ ...parsed, corpora: config.qualityAudit.corpora, ...request }),
          { status: "unavailable", reason: "Cluster review failed or was cancelled; no cluster judgment made" }, credential);
      },
    };
  }, { names: ["memory_review_cluster"] });
}
