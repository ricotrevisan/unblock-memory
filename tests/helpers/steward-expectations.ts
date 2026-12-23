import { realpathSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { ExpectationsStore, listExpectations, type ExpectationInput } from "../../src/expectations-store.js";
import { resolveStewardConfig } from "../../src/steward-config.js";
import {
  EXPECTATIONS_KIND, runExpectationsPass, type ExpectationExtraction, type ExpectationsPassOptions,
} from "../../src/steward-expectations.js";
import { createStewardRunner } from "../../src/steward-runner.js";
import { WorkStore } from "../../src/work-store.js";
import { createAgentDatabase, insertSession } from "./session-database.js";
import { tempDirSync } from "./temp-dir.js";

export const MINUTE = 60_000;
export const START = Date.parse("2026-11-27T17:00:00Z");
export const INTERVAL = 60 * MINUTE;
const config = resolveStewardConfig(undefined);

type Session = { ref: string; chatType: string; channel?: string; messages: { role: string; at: string; text: string }[] };
export type OpenExpectationRef = {
  ref: string; kind: string; summary: string; expectedState: string; dueAt?: string; overdue?: boolean; openedAt: string;
};
export type ExtractionPrompt = {
  nowIso: string; timezone?: string; audience: string; openExpectations: OpenExpectationRef[]; sessions: Session[];
};
type Prompt = { kind: "extract"; prompt: ExtractionPrompt };
type Responder = {
  extract?: (prompt: ExtractionPrompt) => ExpectationExtraction | Response | Promise<ExpectationExtraction | Response>;
};

type CapturedRequest = { body: { instructions?: string; input: { role: string; content: string }[] };
  headers: Record<string, string> };

function provider(responder: Responder) {
  const prompts: Prompt[] = [];
  const systems: string[] = [];
  const requests: CapturedRequest[] = [];
  const runner = createStewardRunner({ config, resolveApiKey: async () => "test-provider-credential", fetch: async (_url, init) => {
    const request: CapturedRequest["body"] = JSON.parse(String(init?.body));
    const headers: Record<string, string> = {};
    if (init?.headers && typeof init.headers === "object" && !Array.isArray(init.headers)) {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) headers[k.toLowerCase()] = String(v);
    }
    requests.push({ body: request, headers });
    systems.push(request.instructions ?? "");
    const parsed = Object.assign({}, ...request.input.map(msg => JSON.parse(msg.content) as Record<string, unknown>)) as ExtractionPrompt;
    prompts.push({ kind: "extract", prompt: parsed });
    const value = await (responder.extract?.(parsed) ?? { expectations: [] });
    if (value instanceof Response) return value;
    return Response.json({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(value) }] }] });
  } });
  return { runner, prompts, systems, requests };
}

/** A private workspace (removed after every other after-hook of `t`) with a work store, a transcript DB and a fake model. */
export function fixture(t: TestContext, responder: Responder = {}) {
  const root = realpathSync(tempDirSync(t, "steward-expectations-"));
  const databasePath = join(root, "openclaw-agent.sqlite");
  const workStore = new WorkStore(join(root, "memory.sqlite"));
  let agentDb: DatabaseSync | undefined;
  let time = START;
  t.after(() => { agentDb?.close(); workStore.close(); });
  const database = () => (agentDb ??= createAgentDatabase(databasePath));
  const { runner, prompts, systems, requests } = provider(responder);
  const run = (overrides: Partial<ExpectationsPassOptions> = {}) => runExpectationsPass({
    agentId: "main", owner: "test-owner", workStore, runner, databasePath, timezone: "America/New_York", now: () => time, ...overrides,
  });
  const seed = (sessionId: string, text: string, chatType: "direct" | "channel" | "group" = "channel", at = START - MINUTE, seq = 1) => {
    if (seq === 1) insertSession(database(), { sessionId, chatType });
    const event = { type: "message", message: { role: "user", content: [{ type: "text", text }] } };
    database().prepare("INSERT INTO transcript_events VALUES (?, ?, ?, ?)").run(sessionId, seq, JSON.stringify(event), at);
    database().prepare("INSERT INTO session_transcript_active_events VALUES (?, ?, ?, ?)").run(sessionId, seq - 1, seq, seq - 1);
  };
  const store = new ExpectationsStore(workStore.db);
  const expect = (overrides: Partial<ExpectationInput>) => store.upsertExpectation({
    agentId: "main", dedupKey: "manual:x", kind: "commitment", sourceKind: "manual", sourceRef: "operator", audienceKey: "workspace",
    chatType: "workspace", summary: "Ship the Acme invoice fix", expectedState: "Acme invoices render correctly", nowMs: START - 2 * 24 * 60 * MINUTE,
    ...overrides,
  }).expectation;
  const rows = () => listExpectations(workStore.db, { agentId: "main" });
  const item = () => workStore.get(EXPECTATIONS_KIND, "main");
  const promptText = () => JSON.stringify(prompts);
  return { root, databasePath, workStore, database, run, seed, expect, rows, item, prompts, systems, requests, promptText,
    advance: (ms: number) => { time += ms; } };
}
