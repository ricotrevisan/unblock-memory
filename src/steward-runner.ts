import { randomUUID } from "node:crypto";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { Type, type TSchema } from "typebox";
import { Value } from "typebox/value";
import { abortable, abortedByTimeout } from "./abortable.js";
import { longDelay, setLongTimeout } from "./long-timer.js";
import { isRecord, record } from "./guards.js";
import { o200kTokenCount } from "./o200k.js";
import type { StewardConfig } from "./steward-config.js";
import { redactSecrets, redactStructured } from "./expectations-store.js";

type JsonObject = Record<string, unknown>;
/** Plain JSON Schema or a TypeBox schema (TypeBox interfaces lack an index signature). */
type Schema = JsonObject | TSchema;
const json = (schema: Schema) => schema as JsonObject;
export type StewardUsage = { requests: number; inputTokens?: number; outputTokens?: number; cachedInputTokens?: number;
  reasoningTokens?: number; costUsd?: number };
export type StewardToolDef<TParams = JsonObject> = { name: string; description: string; parameters: Schema;
  execute: (params: TParams, signal: AbortSignal) => Promise<unknown> };
type Prompt = { purpose: string; systemPrompt: string; userPrompt: string; model?: string;
  reasoning?: StewardConfig["reasoning"]; cachedPrefix?: string; promptCacheKey?: string; signal?: AbortSignal };
export type StewardCompleteRequest<_T = unknown> = Prompt & { schema: Schema; timeoutMs?: number; maxRetries?: number };
export const STEWARD_ERROR_CODES = [
  "aborted",
  "timeout",
  "gateway_timeout",
  "lifecycle_reload",
  "missing_credentials",
  "auth_denied",
  "context_overflow",
  "transient_provider",
  "invalid_output",
  "budget_exhausted",
  "provider_error",
] as const;
export type StewardErrorCode = (typeof STEWARD_ERROR_CODES)[number];
type Backend = "host_llm" | "responses_api";
type Failure = { ok: false; code: StewardErrorCode; error: string; retryable: boolean; usage: StewardUsage; backend?: Backend };
export type StewardCompleteResult<T> = Failure | { ok: true; data: T; usage: StewardUsage; model?: string;
  backend: Backend };
export type StewardRunRequest<_T = unknown> = Prompt & { tools: readonly StewardToolDef[]; submitSchema: Schema; submitDescription?: string;
  /** Maximum investigation turns (`0` = unlimited). */
  maxTurns: number;
  /** Maximum tool calls (`0` = unlimited). */
  maxToolCalls: number;
  /** Maximum client-side input tokens per request (`0` = unlimited). */
  maxInputTokens?: number;
  /** Maximum characters per tool result (`0` = unlimited). */
  maxToolResultChars?: number;
  /** Wall-clock timeout in ms (`0` = unlimited; caller `signal` still aborts). */
  wallTimeoutMs: number;
  /** When `wallTimeoutMs > 0`, reserve this many ms to force a final wrap-up submission (`0` = disabled). */
  wrapUpReserveMs?: number;
  onToolCall?: (event: { name: string; ok: boolean; elapsedMs: number }) => void };
type Status = "complete" | "incomplete" | "needs_decision";
type Counts = { turns: number; toolCalls: number };
export type StewardRunResult<T> = Counts & (Failure | { ok: true; status: Status; data: T; summary: string; usage: StewardUsage; model?: string });
export interface StewardRunner {
  complete<T>(req: StewardCompleteRequest<T>): Promise<StewardCompleteResult<T>>;
  run<T>(req: StewardRunRequest<T>): Promise<StewardRunResult<T>>;
}
type Deps = { config: StewardConfig; resolveApiKey: () => Promise<string | undefined>;
  /**
   * Opt-in only (`useHostLlm: true`): OpenClaw denies plugin model overrides by default
   * (`LLM_COMPLETION_NOT_AUTHORIZED`) and ignores `steward.endpoint`/credentials, so `complete()` defaults to
   * the direct `/v1/responses` path.
   */
  hostLlmComplete?: OpenClawPluginApi["runtime"]["llm"]["complete"]; useHostLlm?: boolean; fetch?: typeof fetch };
class Fault extends Error {
  constructor(readonly code: StewardErrorCode, message: string, readonly retryAfterMs = 0) { super(message); }
}
const invalid = (message: string) => new Fault("invalid_output", message);
const budget = (name: string) => new Fault("budget_exhausted", `Exceeded ${name}`);
function parse(text: unknown): unknown {
  if (typeof text !== "string") return undefined;
  try { return JSON.parse(text); } catch { return undefined; }
}
function conforms<T>(schema: Schema, value: unknown): value is T {
  return value !== undefined && Value.Check(Type.Unsafe<T>(json(schema)), value);
}

/** Validation keywords OpenAI strict mode rejects; stripped from the wire schema only (local checks keep them). */
const STRICT_UNSUPPORTED = new Set(["maxLength", "minLength", "pattern", "minimum", "maximum", "minItems", "maxItems", "format",
  "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "uniqueItems", "minProperties", "maxProperties", "not", "default"]);
const COMBINATORS = ["anyOf", "oneOf", "allOf"] as const;
const jsonType = (value: unknown) => value === null ? "null" : Array.isArray(value) ? "array"
  : typeof value === "number" ? (Number.isInteger(value) ? "integer" : "number") : typeof value;
const nullable = (node: JsonObject): JsonObject => {
  if (Array.isArray(node.type) && node.type.includes("null")) return node;
  if (typeof node.type === "string" && !["object", "array", "null"].includes(node.type) && node.enum === undefined &&
    node.const === undefined) return { ...node, type: [node.type, "null"] };
  return { anyOf: [node, { type: "null" }] };
};
function strictNode(input: unknown, root = false): unknown {
  if (!isRecord(input)) return input;
  const node: JsonObject = {};
  for (const [key, value] of Object.entries(input)) if (!STRICT_UNSUPPORTED.has(key)) node[key] = value;
  if (node.type === undefined && !COMBINATORS.some(c => Array.isArray(node[c])) && typeof node.$ref !== "string") {
    const values = Array.isArray(node.enum) ? node.enum : Object.hasOwn(node, "const") ? [node.const] : undefined;
    const types = values && [...new Set(values.map(jsonType))];
    if (types?.length) node.type = types.length === 1 ? types[0] : types;
    else if (root || isRecord(node.properties)) node.type = "object";
  }
  if (node.type === "object" || isRecord(node.properties)) {
    const properties = isRecord(node.properties) ? node.properties : {};
    const required = new Set(Array.isArray(input.required) ? input.required.filter(k => typeof k === "string") : []);
    node.properties = Object.fromEntries(Object.entries(properties).map(([key, value]) => {
      const strict = strictNode(value);
      return [key, required.has(key) || !isRecord(strict) ? strict : nullable(strict)];
    }));
    node.required = Object.keys(properties);
    node.additionalProperties = false;
  }
  if (Array.isArray(node.items)) node.items = node.items.map(item => strictNode(item));
  else if (node.items !== undefined) node.items = strictNode(node.items);
  for (const c of COMBINATORS) if (Array.isArray(node[c])) node[c] = node[c].map(branch => strictNode(branch));
  for (const d of ["$defs", "definitions"]) {
    const defs = node[d];
    if (isRecord(defs)) node[d] = Object.fromEntries(Object.entries(defs).map(([k, v]) => [k, strictNode(v)]));
  }
  return node;
}
/**
 * Wire form of `schema` for OpenAI/codex-lb `strict: true`: every object closes `additionalProperties`, lists
 * every property in `required` (originally optional ones become nullable) and drops unsupported validation
 * keywords. Decode replies with `stripOptionalNulls` and validate them against the ORIGINAL schema.
 */
export function toStrictJsonSchema(schema: Schema): JsonObject {
  return strictNode(json(schema), true) as JsonObject;
}
/** Remove the `null`s strict mode forces onto originally optional keys (unless the original accepts null). */
export function stripOptionalNulls(value: unknown, schema: Schema): unknown {
  const node = json(schema);
  if (value === null || typeof value !== "object") return value;
  for (const c of COMBINATORS) {
    const branches = node[c];
    if (!Array.isArray(branches)) continue;
    for (const branch of branches) {
      if (!isRecord(branch)) continue;
      const stripped = stripOptionalNulls(value, branch);
      if (conforms(branch, stripped)) return stripped;
    }
  }
  if (Array.isArray(value)) return isRecord(node.items) ? value.map(item => stripOptionalNulls(item, node.items as JsonObject)) : value;
  if (!isRecord(node.properties) || !isRecord(value)) return value;
  const properties = node.properties;
  const required = new Set(Array.isArray(node.required) ? node.required : []);
  const out: JsonObject = {};
  for (const [key, item] of Object.entries(value)) {
    const property = properties[key];
    if (item === null && !required.has(key) && isRecord(property) && !conforms(property, null)) continue;
    out[key] = isRecord(property) ? stripOptionalNulls(item, property) : item;
  }
  return out;
}

/** One deadline and accounting ledger across retries, tools and correction turns. `timeoutMs === 0` means unlimited. */
function attempt(timeoutMs: number, caller?: AbortSignal) {
  const controller = new AbortController();
  const signal = caller ? AbortSignal.any([caller, controller.signal]) : controller.signal;
  const bounded = timeoutMs > 0;
  const deadline = bounded ? performance.now() + timeoutMs : Number.POSITIVE_INFINITY;
  const expire = () => controller.abort(new DOMException("Steward deadline", "TimeoutError"));
  const timer = bounded ? setLongTimeout(expire, timeoutMs) : undefined;
  const check = () => {
    if (bounded && performance.now() >= deadline) expire();
    signal.throwIfAborted();
  };
  const usage: StewardUsage = { requests: 0 };
  let reportedCosts = 0, totalCost = 0;
  function account(fields: Partial<Record<Exclude<keyof StewardUsage, "requests">, unknown>>) {
    for (const key of ["inputTokens", "outputTokens", "cachedInputTokens", "reasoningTokens", "costUsd"] as const) {
      const n = fields[key];
      if (typeof n !== "number" || !Number.isFinite(n) || n < 0) continue;
      if (key === "costUsd") { totalCost += n; reportedCosts++; }
      else usage[key] = (usage[key] ?? 0) + n;
    }
  }
  function receipt(): StewardUsage {
    return reportedCosts && reportedCosts === usage.requests ? { ...usage, costUsd: totalCost } : { ...usage };
  }
  function failure(error: unknown, token?: string): Failure {
    const fault = signal.aborted || (bounded && performance.now() >= deadline)
      ? (abortedByTimeout(signal) || !signal.aborted ? new Fault("timeout", "Steward deadline elapsed") : new Fault("aborted", "Steward aborted"))
      : error instanceof Fault ? error : new Fault("provider_error", providerExceptionDetail(error));
    const detail = redactSecrets(token ? fault.message.replaceAll(token, "[redacted]") : fault.message).split(/[\r\n]/u, 1)[0]!;
    return { ok: false, code: fault.code, error: detail, retryable: ["lifecycle_reload", "timeout", "gateway_timeout", "transient_provider"].includes(fault.code),
      usage: receipt() };
  }
  return { signal, deadline, check, usage, account, receipt, failure, close: () => timer?.clear() };
}
type Attempt = ReturnType<typeof attempt>;

async function credential(deps: Deps, a: Attempt) {
  a.check();
  let token;
  try { token = await abortable(deps.resolveApiKey(), a.signal); } catch { /* Do not expose credential source details. */ }
  a.check();
  if (!token || /\s/u.test(token)) throw new Fault("missing_credentials", "No usable Steward credential");
  return token;
}

async function readSseEnvelope(reader: ReadableStreamDefaultReader<Uint8Array>, signal: AbortSignal, maxBytes: number): Promise<JsonObject | undefined> {
  const decoder = new TextDecoder("utf-8");
  let retainedBytes = 0;
  let buffer = "";
  let bufferBytes = 0;
  let heldCr = false;
  let terminal: JsonObject | undefined;
  let streamError: JsonObject | undefined;
  const doneItems: JsonObject[] = [];
  const consumeFrame = (frame: string) => {
    const dataLines: string[] = [];
    for (const line of frame.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (!dataLines.length) return;
    const payload = dataLines.join("\n").trim();
    if (!payload || payload === "[DONE]") return;
    const event = record(parse(payload));
    if (!event) return;
    const type = typeof event.type === "string" ? event.type : "";
    if (type === "response.output_item.done") {
      const item = record(event.item);
      if (item) {
        retainedBytes += Buffer.byteLength(payload, "utf8");
        if (maxBytes > 0 && retainedBytes > maxBytes) throw invalid("Provider response exceeds byte limit");
        doneItems.push(item);
      }
    } else if (type === "response.completed" || type === "response.failed" || type === "response.incomplete") {
      if (maxBytes > 0 && Buffer.byteLength(payload, "utf8") > maxBytes) throw invalid("Provider response exceeds byte limit");
      terminal = record(event.response);
    } else if (type === "error") {
      streamError = record(event.error) ?? event;
    }
  };
  const drain = (chunk: string, flush: boolean) => {
    const combined = (heldCr ? "\r" : "") + chunk;
    heldCr = !flush && combined.endsWith("\r");
    const piece = heldCr ? combined.slice(0, -1) : combined;
    const normalized = piece.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
    const prevLen = buffer.length;
    if (normalized) {
      buffer += normalized;
      bufferBytes += Buffer.byteLength(normalized, "utf8");
    }
    let scanFrom = Math.max(0, prevLen - 1);
    for (;;) {
      const split = buffer.indexOf("\n\n", scanFrom);
      if (split === -1) break;
      const frame = buffer.slice(0, split);
      buffer = buffer.slice(split + 2);
      bufferBytes -= Buffer.byteLength(frame, "utf8") + 2;
      scanFrom = 0;
      consumeFrame(frame);
    }
    if (flush && buffer.trim()) {
      consumeFrame(buffer);
      buffer = "";
      bufferBytes = 0;
    }
    if (maxBytes > 0 && bufferBytes + (heldCr ? 1 : 0) > maxBytes) throw invalid("Provider response exceeds byte limit");
  };
  try {
    for (;;) {
      const { done, value } = await abortable(reader.read(), signal);
      if (done) break;
      drain(decoder.decode(value, { stream: true }), false);
    }
    drain(decoder.decode(), true);
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (terminal) {
    if ((!Array.isArray(terminal.output) || terminal.output.length === 0) && doneItems.length > 0) {
      return { ...terminal, output: doneItems };
    }
    return terminal;
  }
  if (streamError) return { status: "failed", error: streamError };
  return { status: "failed", error: { code: "stream_incomplete" } };
}

async function envelope(response: Response, signal: AbortSignal, maxBytes: number) {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("text/event-stream")) {
    return readSseEnvelope(reader, signal, maxBytes);
  }
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await abortable(reader.read(), signal);
      if (done) break;
      bytes += value.byteLength;
      if (maxBytes > 0 && bytes > maxBytes) throw invalid("Provider response exceeds byte limit");
      chunks.push(value);
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return record(parse(Buffer.concat(chunks).toString("utf8")));
}

function retryAfter(header: string | null) {
  if (!header) return 0;
  const n = Number(header);
  return Math.max(0, Number.isFinite(n) ? n * 1000 : Date.parse(header) - Date.now()) || 0;
}
/** Exceptions can carry an SDK status/code (fetch often puts the transport code on cause). Never persist raw response bodies. */
export function providerExceptionDetail(error: unknown): string {
  const fields = record(error);
  const code = fields?.code ?? record(fields?.cause)?.code;
  const status = fields?.status ?? fields?.statusCode;
  const name = error instanceof Error && error.name && /^[\w.-]+$/u.test(error.name) ? error.name : undefined;
  const parts = [
    typeof status === "number" && `http=${status}`,
    typeof code === "string" && /^[\w.-]+$/u.test(code) && `code=${code}`,
    name && `type=${name}`,
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : "Steward request failed";
}

const PROVIDER_WIDE_CODES = new Set<StewardErrorCode>([
  "transient_provider", "gateway_timeout", "missing_credentials", "auth_denied", "lifecycle_reload",
]);

/** True when a completion failure indicates a provider/account outage rather than a single audience or prompt fault. */
export function isProviderWideFailure(code: StewardErrorCode, detail?: string): boolean {
  if (PROVIDER_WIDE_CODES.has(code)) return true;
  return code === "provider_error" && typeof detail === "string" &&
    /(?:server_is_overloaded|rate_limit(?:_exceeded)?|too_many_requests|overloaded)/iu.test(detail);
}

function providerFault(response: Response, body?: JsonObject) {
  const err = record(body?.error) ?? body;
  // Inspect classification only; upstream bodies may contain prompts or credentials.
  const detail = [err?.code, err?.type, err?.message, body?.error, record(body?.incomplete_details)?.reason]
    .filter(x => typeof x === "string").join(" ");
  // Persist status and a machine-readable code only; response text can echo the request.
  const code = err?.code ?? err?.type;
  const diagnostic = `http=${response.status}` + (typeof code === "string" && /^[\w.-]+$/u.test(code) ? `, code=${code}` : "");
  if (/context[_ -](?:length[_ -]exceeded|overflow|window)|exceeds? (?:the )?(?:maximum )?context/i.test(detail)) {
    return new Fault("context_overflow", "Provider context window exceeded");
  }
  if ([401, 403].includes(response.status)) return new Fault("auth_denied", `Provider denied the credential (HTTP ${response.status})`);
  // Origin/gateway timeouts (408/504/524) mean the upstream may still be running and billing the POST:
  // fail fast as `gateway_timeout` instead of burning immediate back-to-back retries inside `post()`, while keeping
  // item-scoped callers (e.g. people-shadow) from mistaking a proxy outage for an item fault.
  if ([408, 504, 524].includes(response.status)) return new Fault("gateway_timeout", diagnostic);
  const inStreamTransient = typeof code === "string" &&
    /^(?:server_error|server_is_overloaded|rate_limit_exceeded|turn_rate_limit_exceeded|overloaded|service_unavailable|internal_error|too_many_requests|bad_gateway|upstream_error|upstream_unavailable|proxy_network_unavailable|preferred_account_unavailable|model_source_error|model_source_unreachable)$/iu.test(code);
  if (response.status !== 400 && ([429, 500, 502, 503, 520, 521, 522, 523].includes(response.status) ||
    inStreamTransient || /stream_incomplete|upstream.*clos(?:ed|ing)|stream.*closed/i.test(detail))) {
    return new Fault("transient_provider", diagnostic, retryAfter(response.headers.get("retry-after")));
  }
  if (!response.ok || body?.error || body?.status === "failed") return new Fault("provider_error", diagnostic);
  if (body?.status !== undefined && body.status !== "completed") return invalid("Provider response did not complete");
}

async function post(deps: Deps, a: Attempt, token: string, body: string, beforeSend?: () => void, promptCacheKey?: string,
  transientBudget?: { remaining: number }) {
  const { stream, maxTransientRetries, retryBaseMs, maxResponseBytes } = deps.config.provider;
  const sessionId = promptCacheKey?.trim();
  for (let retry = 0; ; retry++) {
    a.check();
    beforeSend?.();
    a.usage.requests++;
    let response: Response | undefined;
    try {
      response = await abortable((deps.fetch ?? fetch)(deps.config.endpoint, { method: "POST", redirect: "error", signal: a.signal,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json",
          Accept: stream ? "text/event-stream, application/json" : "application/json",
          ...(sessionId ? { session_id: sessionId } : {}) }, body }), a.signal);
      const json = await envelope(response, a.signal, maxResponseBytes);
      const u = record(json?.usage);
      a.account({ inputTokens: u?.input_tokens, outputTokens: u?.output_tokens, cachedInputTokens: record(u?.input_tokens_details)?.cached_tokens,
        reasoningTokens: record(u?.output_tokens_details)?.reasoning_tokens, costUsd: u?.cost_usd });
      a.check();
      const fault = providerFault(response, json);
      if (fault) throw fault;
      if (!json || !Array.isArray(json.output) || !json.output.every(isRecord)) throw invalid("Malformed Responses output");
      const output: JsonObject[] = json.output;
      if (output.some(item => (item.status !== undefined && item.status !== "completed") || item.type === "refusal" ||
        (Array.isArray(item.content) && item.content.some(part => record(part)?.type === "refusal")))) {
        throw invalid("Provider refused or returned unfinished output");
      }
      return { output, model: typeof json.model === "string" ? json.model : undefined };
    } catch (error) {
      a.check();
      const fault = error instanceof Fault ? error : (response && providerFault(response)) ??
        new Fault("transient_provider", providerExceptionDetail(error));
      const allowed = transientBudget ? transientBudget.remaining > 0 : retry < maxTransientRetries;
      if (fault.code !== "transient_provider" || !allowed) throw fault;
      if (transientBudget) transientBudget.remaining--;
      const backoff = retryBaseMs ? (1 + Math.random()) * retryBaseMs * 2 ** retry : 0;
      const wait = Math.max(fault.retryAfterMs, backoff);
      if (wait >= a.deadline - performance.now()) throw fault;
      if (wait > 0) await longDelay(wait, a.signal);
    }
  }
}
function baseRequest(req: Prompt, config: StewardConfig) {
  const effort = req.reasoning ?? config.reasoning;
  const cacheKey = req.promptCacheKey?.trim();
  return { model: req.model ?? config.model, instructions: req.systemPrompt, stream: config.provider.stream, store: false,
    ...(effort === "off" ? {} : { reasoning: { effort } }),
    ...(cacheKey ? { prompt_cache_key: cacheKey } : {}) };
}
/**
 * Redacts a prompt or tool result. Serialized JSON is parsed and redacted leaf-by-leaf (the greedy plain-text redactor could
 * swallow its delimiters); anything else is plain text. The active runner token is always blanked literally.
 */
function redactRunnerText(text: string, token?: string) {
  if (/^\s*[[{]/u.test(text)) {
    try { return JSON.stringify(redactStructured(JSON.parse(text), token)); } catch { /* not JSON: plain text */ }
  }
  return redactSecrets(token ? text.replaceAll(token, "[redacted]") : text);
}
function toolText(value: unknown, token: string, max: number) {
  const text = typeof value === "string" ? redactRunnerText(value, token) : JSON.stringify(redactStructured(value, token)) ?? "null";
  return max <= 0 || text.length <= max ? text : text.slice(0, max).replace(/[\uD800-\uDBFF]$/u, "");
}

export function createStewardRunner(deps: Deps): StewardRunner {
  return {
    async complete<T>(req: StewardCompleteRequest<T>): Promise<StewardCompleteResult<T>> {
      const a = attempt(req.timeoutMs ?? deps.config.deepThought.timeoutMs, req.signal);
      const host = deps.useHostLlm ? deps.hostLlmComplete : undefined;
      let token: string | undefined;
      try {
        a.check();
        token = host ? undefined : await credential(deps, a);
        const wireSchema = toStrictJsonSchema(req.schema);
        const prefix = req.cachedPrefix ? redactRunnerText(req.cachedPrefix, token) : undefined;
        const prompt = redactRunnerText(req.userPrompt, token);
        const maxSchemaRetries = req.maxRetries ?? deps.config.provider.maxSchemaRetries;
        if (!Number.isSafeInteger(maxSchemaRetries) || maxSchemaRetries < 0) throw budget("maxSchemaRetries");
        // Share the transient retry allowance across all schema passes so transient × schema retries never multiply.
        const transientBudget = { remaining: deps.config.provider.maxTransientRetries };
        for (let pass = 0; ; pass++) {
          a.check();
          const userPrompt = pass > 0
            ? prompt + "\nYour previous output did not match the schema. Return only a JSON value matching the requested schema."
            : prompt;
          let model, text;
          if (host) {
            a.usage.requests++;
            let reply;
            try {
              reply = await abortable(host({ model: req.model ?? deps.config.model, systemPrompt: req.systemPrompt,
                messages: [...(prefix ? [{ role: "user" as const, content: prefix }] : []), { role: "user" as const, content: userPrompt }],
                responseFormat: json(req.schema), reasoning: req.reasoning ?? deps.config.reasoning,
                purpose: req.purpose, signal: a.signal }), a.signal);
            } catch (error) {
              const code = record(error)?.code;
              if (code === "LLM_RUNTIME_LIFECYCLE") throw new Fault("lifecycle_reload", "Host runtime reloading");
              if (code === "LLM_COMPLETION_NOT_AUTHORIZED" || (error instanceof Error && /LLM_COMPLETION_NOT_AUTHORIZED/u.test(error.message))) {
                throw new Fault("auth_denied", "Host denied the plugin completion");
              }
              throw error;
            }
            a.account({ ...reply.usage, cachedInputTokens: reply.usage?.cacheReadTokens });
            if (reply.stopReason === "error") {
              throw new Fault("provider_error", reply.provider ? `provider=${reply.provider}, stopReason=error` : "stopReason=error");
            }
            if (reply.stopReason === "aborted") throw new Fault("aborted", "Host completion aborted");
            if (reply.stopReason && reply.stopReason !== "stop") throw invalid("Host completion did not finish");
            text = reply.text;
            model = reply.responseModel ?? reply.model;
          } else {
            const reply = await post(deps, a, token!, JSON.stringify({ ...baseRequest(req, deps.config),
              input: [...(prefix ? [{ role: "user", content: prefix }] : []), { role: "user", content: userPrompt }],
              text: { format: { type: "json_schema", name: "steward_output", schema: wireSchema, strict: true } } }),
              undefined, req.promptCacheKey, transientBudget);
            text = reply.output.filter(i => i.type === "message" && Array.isArray(i.content))
              .flatMap(i => i.content).map(record).filter(i => i?.type === "output_text" && typeof i.text === "string").map(i => i!.text).join("");
            model = reply.model;
          }
          const data = stripOptionalNulls(parse(text), req.schema);
          if (conforms<T>(req.schema, data)) {
            a.check();
            return { ok: true, data, usage: a.receipt(), model, backend: host ? "host_llm" : "responses_api" };
          }
          if (pass >= maxSchemaRetries) throw invalid("Completion does not match schema");
        }
      } catch (error) { return { ...a.failure(error, token), backend: host ? "host_llm" : "responses_api" }; }
      finally { a.close(); }
    },
    run: req => run(deps, req),
  };
}

const SUBMIT = "submit_result";
const WRAP_UP = "The investigation budget is exhausted: no further tools are available. Call submit_result now with your best " +
  "answer synthesized ONLY from the evidence already gathered in this conversation, citing only sources you actually " +
  "searched or read. Use status \"incomplete\" if that evidence is insufficient.";
function submissionSchema(input: Schema) {
  const schema = json(input);
  const properties = schema.properties ?? {};
  if ((schema.type !== undefined && schema.type !== "object") || !isRecord(properties) ||
    Object.hasOwn(properties, "status") || (schema.required !== undefined && !Array.isArray(schema.required))) {
    throw invalid("submitSchema must describe an object without a reserved status property");
  }
  return { ...schema, type: "object", additionalProperties: false,
    properties: { ...properties, status: { type: "string", enum: ["complete", "incomplete", "needs_decision"] } },
    required: [...(Array.isArray(schema.required) ? schema.required : []), "status"] };
}

async function run<T>(deps: Deps, req: StewardRunRequest<T>): Promise<StewardRunResult<T>> {
  const a = attempt(req.wallTimeoutMs, req.signal);
  let turns = 0, toolCalls = 0;
  let activeToken: string | undefined;
  try {
    a.check();
    const maxInput = req.maxInputTokens ?? deps.config.deepThought.maxInputTokens;
    const maxChars = req.maxToolResultChars ?? deps.config.deepThought.maxToolResultChars;
    const wrapUpReserveMs = req.wrapUpReserveMs ??
      (req.wallTimeoutMs > deps.config.deepThought.wrapUpReserveMs ? deps.config.deepThought.wrapUpReserveMs : 0);
    const maxCorrections = deps.config.provider.maxSchemaRetries;
    for (const [name, value] of Object.entries({ maxTurns: req.maxTurns, maxToolCalls: req.maxToolCalls,
      maxInputTokens: maxInput, maxToolResultChars: maxChars, wallTimeoutMs: req.wallTimeoutMs, wrapUpReserveMs,
      maxSchemaRetries: maxCorrections })) {
      if (!Number.isSafeInteger(value) || value < 0) throw budget(name);
    }
    const submit = submissionSchema(req.submitSchema);
    const byName = new Map(req.tools.map(tool => [tool.name, tool]));
    if (byName.size !== req.tools.length || byName.has(SUBMIT)) throw invalid("Tool names must be unique and may not shadow submit_result");
    const submitTool = { type: "function", name: SUBMIT, description: req.submitDescription ?? "Submit the final structured result.",
      parameters: toStrictJsonSchema(submit), strict: true };
    const tools = [...req.tools.map(({ name, description, parameters }) =>
      ({ type: "function", name, description, parameters: toStrictJsonSchema(parameters), strict: true })), submitTool];
    const token = activeToken = await credential(deps, a);
    // Keep one opaque cache/session affinity key across all turns of a multi-turn investigation.
    const promptCacheKey = req.promptCacheKey?.trim() || `steward-run:${randomUUID()}`;
    const runReq = { ...req, promptCacheKey };
    const input: JsonObject[] = [
      ...(req.cachedPrefix ? [{ role: "user", content: redactRunnerText(req.cachedPrefix, token) }] : []),
      { role: "user", content: redactRunnerText(req.userPrompt, token) },
    ];
    const seen = new Set<string>();
    const priorToolOutputs = new Map<string, string>();
    const DUPLICATE_TOOL_NOTICE = "Already retrieved earlier in this investigation with identical arguments (see prior tool output above); do not repeat this call.";
    let model: string | undefined;

    /** One model turn. When `maxInputTokens > 0`, it bounds each request body; transient retries resend it uncharged. */
    const send = async (options: { forced: boolean; only?: JsonObject[] }) => {
      a.check();
      const body = JSON.stringify({ ...baseRequest(runReq, deps.config), tools: options.only ?? tools, input,
        include: ["reasoning.encrypted_content"], ...(options.forced ? { tool_choice: { type: "function", name: SUBMIT } } : {}) });
      if (maxInput > 0 && o200kTokenCount(body) > maxInput) throw budget("maxInputTokens");
      let dispatched = false;
      const reply = await post(deps, a, token, body, () => { if (!dispatched) { dispatched = true; turns++; } }, promptCacheKey);
      model = reply.model ?? model;
      // Replay whole output first, including encrypted reasoning; then append one output per call.
      for (const item of reply.output) input.push(item);
      return reply.output.filter(item => item.type === "function_call").map(item => {
        if (typeof item.name !== "string" || typeof item.call_id !== "string" || !item.call_id.trim() || seen.has(item.call_id)) {
          throw invalid("Malformed or duplicate function call ID");
        }
        seen.add(item.call_id);
        return { name: item.name, id: item.call_id, args: parse(item.arguments) };
      });
    };
    const report = (name: string, ok: boolean, elapsedMs: number) =>
      req.onToolCall?.({ name: redactRunnerText(name, token).slice(0, 128), ok, elapsedMs });
    /** Decode a strict-mode submission (optional keys arrive as null) and validate it against the caller's schema. */
    const accept = (args: unknown) => {
      const decoded = stripOptionalNulls(args, submit);
      if (!isRecord(decoded) || !conforms<JsonObject & { status: Status }>(submit, decoded)) return undefined;
      const { status, ...data } = decoded;
      if (!conforms<T>(req.submitSchema, data)) return undefined;
      a.check();
      const summary = typeof data.summary === "string" ? data.summary : typeof data.answer === "string" ? data.answer : status;
      return { ok: true as const, status, data, summary, turns, toolCalls, model, usage: a.receipt() };
    };

    /** Deterministic key for identical tool invocations within one investigation. */
    const stableKey = (value: unknown): string => {
      if (value === null || typeof value !== "object") return JSON.stringify(value);
      if (Array.isArray(value)) return `[${value.map(stableKey).join(",")}]`;
      return `{${Object.keys(value as Record<string, unknown>).sort().map(k => `${JSON.stringify(k)}:${stableKey((value as Record<string, unknown>)[k])}`).join(",")}}`;
    };

    /** Run one non-submit tool call. A tool fault becomes an error output for the model, never a failed run. */
    const executeToolCall = async ({ name, id, args }: { name: string; id: string; args: unknown }) => {
      a.check();
      const start = performance.now();
      let ok = false;
      let output: string;
      const tool = byName.get(name);
      const decoded = tool && stripOptionalNulls(args, tool.parameters);
      if (!tool) output = "Error: unknown tool.";
      else if (!isRecord(decoded) || !conforms(tool.parameters, decoded)) output = "Error: invalid tool arguments.";
      else {
        const callKey = `${name}\0${stableKey(decoded)}`;
        const cached = priorToolOutputs.get(callKey);
        if (cached !== undefined) {
          output = cached.length > DUPLICATE_TOOL_NOTICE.length ? DUPLICATE_TOOL_NOTICE : cached;
          ok = true;
        } else {
          try {
            const result = await abortable(tool.execute(decoded, a.signal), a.signal);
            output = toolText(result, token, maxChars);
            // Do not cache soft-failure / state-dependent tool results (e.g. `not_found` before a path is discovered).
            const softFailure = isRecord(result) && (result.ok === false || result.error !== undefined ||
              (typeof result.status === "string" && result.status !== "ok"));
            if (!softFailure) priorToolOutputs.set(callKey, output);
            ok = true;
          } catch {
            a.check();
            output = "Error: tool execution failed.";
          }
        }
      }
      return { name, id, ok, elapsedMs: performance.now() - start, output: maxChars > 0 ? output.slice(0, maxChars) : output };
    };

    // Correction turns after a missing/invalid submission, bounded by `provider.maxSchemaRetries`.
    let corrections = 0, exhausted: "maxTurns" | "maxToolCalls" | "wallTimeoutMs" | undefined;
    const requestCorrection = (failure: string) => {
      if (corrections >= maxCorrections) throw invalid(failure);
      corrections++;
      input.push({ role: "user", content: "Call submit_result once with a result matching its schema." });
    };
    for (;;) {
      if (req.maxTurns > 0 && turns >= req.maxTurns) { exhausted = "maxTurns"; break; }
      // When a finite wall clock is configured, reserve time for one forced wrap-up turn instead of discarding research.
      if (turns > 0 && Number.isFinite(a.deadline) && wrapUpReserveMs > 0 && a.deadline - performance.now() <= wrapUpReserveMs) {
        exhausted = "wallTimeoutMs";
        break;
      }
      const correcting = corrections > 0;
      const calls = await send({ forced: correcting });
      if (calls.some(c => c.name === SUBMIT) && calls.length !== 1) throw invalid("Ambiguous final submission");
      // A correction turn may only submit: anything else is answered with an error and asks again (bounded).
      if (correcting && (calls.length !== 1 || calls[0]?.name !== SUBMIT)) {
        for (const { id } of calls) input.push({ type: "function_call_output", call_id: id, output: "Error: only submit_result may be called now." });
        requestCorrection("Missing corrected submit_result");
        continue;
      }
      // submit_result never counts against maxToolCalls. A batch that would overrun a finite budget executes nothing.
      const nonSubmitCount = calls.filter(c => c.name !== SUBMIT).length;
      if (req.maxToolCalls > 0 && nonSubmitCount > req.maxToolCalls - toolCalls) {
        for (const { id } of calls) input.push({ type: "function_call_output", call_id: id, output: "Error: tool call budget exhausted; not executed." });
        exhausted = "maxToolCalls";
        break;
      }
      let needsCorrection = calls.length === 0;
      if (calls.length === 1 && calls[0]!.name === SUBMIT) {
        const { name, id, args } = calls[0]!;
        a.check();
        const start = performance.now();
        const accepted = accept(args);
        if (accepted) {
          report(name, true, performance.now() - start);
          return accepted;
        }
        report(name, false, performance.now() - start);
        input.push({ type: "function_call_output", call_id: id, output: "Error: final submission did not match the schema." });
        needsCorrection = true;
      } else if (calls.length > 0) {
        // Fan out all tool calls in this turn concurrently; replay outputs and telemetry in deterministic call order.
        toolCalls += calls.length;
        const settled = await Promise.all(calls.map(call => executeToolCall(call)));
        a.check();
        for (const item of settled) {
          report(item.name, item.ok, item.elapsedMs);
          input.push({ type: "function_call_output", call_id: item.id, output: item.output });
        }
      }
      if (needsCorrection) requestCorrection(correcting ? "Invalid corrected submit_result" : "Missing or invalid submit_result");
      if (req.maxToolCalls > 0 && toolCalls >= req.maxToolCalls) { exhausted = "maxToolCalls"; break; }
    }
    // Budget reached without a submission: one forced, submit-only wrap-up turn keeps the research instead of discarding it.
    input.push({ role: "user", content: WRAP_UP });
    const calls = await send({ forced: true, only: [submitTool] });
    const final = calls.length === 1 && calls[0]!.name === SUBMIT ? calls[0]! : undefined;
    const start = performance.now();
    const accepted = final && accept(final.args);
    if (final) report(final.name, !!accepted, performance.now() - start);
    if (accepted) return accepted;
    throw budget(exhausted);
  } catch (error) { return { ...a.failure(error, activeToken), turns, toolCalls }; }
  finally { a.close(); }
}
