import assert from "node:assert/strict";
import test from "node:test";
import { createStewardRunner } from "../src/steward-runner.js";
import { resolveStewardConfig } from "../src/steward-config.js";
import { fixture, INTERVAL, START } from "../tests/helpers/steward-expectations.js";

test("a staged extraction retry records HTTP status and upstream code, not the response body or credential", async t => {
  const f = fixture(t, { extract: () => Response.json({ error: { code: "bad_gateway", message: "private prompt sk-secret" } },
    { status: 502 }) });
  f.seed("work", "We will ship the release tomorrow.");
  const result = await f.run();
  assert.equal(result.status, "failed");
  assert.equal(f.item()?.lastError, "provider_error(extraction, backend=responses_api, transient_provider, http=502, code=bad_gateway)");
});

test("HTTP 200 envelope with server_is_overloaded classifies as transient_provider and trips the circuit breaker", async t => {
  let calls = 0;
  const f = fixture(t, { extract: () => {
    calls++;
    return Response.json({ status: "failed", error: { code: "server_is_overloaded", message: "busy" } }, { status: 200 });
  } });
  const runner = createStewardRunner({
    config: resolveStewardConfig({ provider: { maxTransientRetries: 0 } }),
    resolveApiKey: async () => "test-key",
    fetch: async () => {
      calls++;
      return Response.json({ status: "failed", error: { code: "server_is_overloaded", message: "busy" } }, { status: 200 });
    },
  });
  for (const id of ["a", "b", "c", "d"]) f.seed(id, `Audience ${id} commitment.`);
  const result = await f.run({ runner, maxConsecutiveFailures: 2 });
  assert.equal(result.status, "failed");
  assert.equal(calls, 2, "circuit breaker stops after 2 consecutive provider-wide failures");
  assert.match(f.item()?.lastError ?? "", /transient_provider, http=200, code=server_is_overloaded/u);
});

test("a host exception reaches the retry receipt with its status, code, and error class — never raw body text", async t => {
  const f = fixture(t);
  f.seed("work", "We shipped the fix.");
  const runner = createStewardRunner({ config: resolveStewardConfig(undefined), resolveApiKey: async () => undefined,
    useHostLlm: true, hostLlmComplete: async () => {
      throw Object.assign(new Error("Upstream refused Bearer privatecredential echoed prompt text\nprivate trace"), { status: 503, code: "EUPSTREAM" });
    } });
  const result = await f.run({ runner });
  assert.equal(result.status, "failed");
  assert.equal(f.item()?.lastError, "provider_error(extraction, backend=host_llm, http=503, code=EUPSTREAM, type=Error)");
});

test("HTTP 524 fails fast, preserves completed audiences, and backs off exponentially on consecutive zero-progress failures", async t => {
  let calls = 0;
  const f = fixture(t, { extract: prompt => {
    calls++;
    if (calls === 1) {
      return { expectations: [{ kind: "commitment", summary: "Ship A", expectedState: "Done", sessionRefs: [prompt.sessions[0]!.ref] }] };
    }
    return new Response("Cloudflare timeout", { status: 524 });
  } });
  f.seed("a", "We will ship A.");
  f.seed("b", "We will ship B.");

  const first = await f.run();
  assert.equal(first.status, "failed");
  assert.equal(calls, 2, "524 fails fast without inner retries");
  assert.equal(first.extracted, 1, "completed audience commits even when the next fails");
  assert.equal(f.item()?.strikes, 0, "pass made forward progress so strikes stayed 0");
  assert.equal(f.item()?.lastError, "provider_error(extraction, backend=responses_api, gateway_timeout, http=524)");

  const delays: number[] = [];
  let nowMs = START;
  for (let expectedStrike = 1; expectedStrike <= 3; expectedStrike++) {
    f.advance(INTERVAL);
    nowMs += INTERVAL;
    const fail = await f.run({ ignoreDueAt: true });
    assert.equal(fail.status, "failed");
    assert.equal(f.item()?.strikes, expectedStrike);
    delays.push((fail.nextDueAt ?? 0) - nowMs);
  }
  assert.deepEqual(delays, [15 * 60_000, 30 * 60_000, 60 * 60_000], "retry delay doubles on consecutive 524 strikes");
});
