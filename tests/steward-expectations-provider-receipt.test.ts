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

test("HTTP 524 fails fast, preserves completed audiences, and backs off exponentially even across partial-progress failures", async t => {
  let calls = 0;
  const f = fixture(t, { extract: prompt => {
    calls++;
    if (prompt.sessions.some(s => s.messages.some(m => m.text.toLowerCase().includes("ship a")))) {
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
  assert.equal(f.item()?.strikes, 1, "partial-success 524 records a strike so a stuck audience backs off");
  assert.equal((first.nextDueAt ?? 0) - START, 15 * 60_000, "first strike retries after base 15m delay");
  assert.equal(f.item()?.lastError, "provider_error(extraction, backend=responses_api, gateway_timeout, http=524)");

  // Even if another healthy audience arrives and succeeds on pass 2, strikes still accumulate and back off.
  const delays: number[] = [];
  let nowMs = START;
  for (let expectedStrike = 2; expectedStrike <= 4; expectedStrike++) {
    f.advance(INTERVAL);
    nowMs += INTERVAL;
    if (expectedStrike === 2) f.seed("a2", "We will ship A2.", "channel", nowMs - 1000);
    const fail = await f.run({ ignoreDueAt: true });
    assert.equal(fail.status, "failed");
    assert.equal(f.item()?.strikes, expectedStrike);
    delays.push((fail.nextDueAt ?? 0) - nowMs);
  }
  assert.deepEqual(delays, [30 * 60_000, 60 * 60_000, 120 * 60_000], "retry delay doubles across consecutive partial and zero-progress 524 strikes");
});

test("Expectations backoff is order-independent when transient_provider and strikeable failures occur in the same pass", async t => {
  for (const order of [["transient", "overflow"], ["overflow", "transient"]] as const) {
    const firstIsTransient = order[0] === "transient";
    const f = fixture(t, {
      extract: prompt => {
        const text = prompt.sessions.flatMap(s => s.messages.map(m => m.text)).join(" ");
        if (text.includes("healthy")) return { expectations: [] };
        // Bind each failure mode strictly to its audience so inner HTTP 503 retries never flip an audience to 400.
        const isTransientAudience = firstIsTransient ? text.includes("First failing") : text.includes("Second failing");
        return isTransientAudience
          ? new Response(JSON.stringify({ error: { code: "server_is_overloaded", message: "busy" } }), { status: 503 })
          : new Response(JSON.stringify({ error: { code: "context_length_exceeded", message: "too long" } }), { status: 400 });
      },
    });
    f.seed("ch-a", "First failing channel");
    f.seed("ch-b", "Second failing channel");
    f.seed("ch-c", "healthy channel update");

    const pass1 = await f.run({ maxConsecutiveFailures: 5 });
    assert.equal(pass1.status, "failed", order.join("->"));
    // Positive control: prove the diagnostic error actually reflects the first failing audience's code.
    if (firstIsTransient) {
      assert.match(pass1.reason ?? "", /transient_provider/u, "first audience genuinely delivered transient_provider");
    } else {
      assert.match(pass1.reason ?? "", /context_overflow/u, "first audience genuinely delivered context_overflow");
    }
    assert.equal(f.item()?.strikes, 1, `pass 1 strikes for ${order.join("->")}`);
    assert.equal((pass1.nextDueAt ?? 0) - START, 15 * 60_000);

    f.advance(INTERVAL);
    const pass2 = await f.run({ ignoreDueAt: true, maxConsecutiveFailures: 5 });
    assert.equal(pass2.status, "failed", order.join("->"));
    assert.equal(f.item()?.strikes, 2, `pass 2 strikes for ${order.join("->")}`);
    assert.equal((pass2.nextDueAt ?? 0) - (START + INTERVAL), 30 * 60_000);
  }
});
