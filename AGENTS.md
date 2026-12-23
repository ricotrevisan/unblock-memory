# AGENTS.md

Architectural invariants for `unblock-memory`. Every rule here reflects a
recurring class of shipped bugs that types or single-unit tests alone do not
catch. If a rule can be enforced by a type, test, or script, move it there
and remove it from this file.

## 1. Recurring work must converge
- Running scheduled model work twice on unchanged input must make zero model
  calls the second time across every terminal outcome (completed, skipped,
  declined, invalid, empty, low-confidence, unresolved).
- Key "already done" state from that item's own inputs, never a global
  revision that moves on unrelated updates.
- Every failure path must either advance a bounded limit or stop the pass;
  account for worst-case calls across nested retries, phases, and partial
  success.
- Preserve completed progress without losing unfinished work, and recheck
  ownership/eligibility before publishing after async work.

## 2. Enumerate siblings; never assume symmetry
- This repo has parallel consumers of the same contracts (multiple hosts,
  scheduled passes, transcript readers, and stores). When fixing or adding a
  rule, search for every other place that handles the same concern and
  explicitly decide whether it applies or intentionally differs.
- Prefer one shared owner for shared semantics; keep intentional host or
  consumer differences explicit at the boundary.
- Preserve the documented semantics of omitted values, explicit overrides,
  and disabled capabilities.

## 3. Enforce content and privacy boundaries in code
- Strip content the user never wrote or never saw (hidden reasoning,
  replaced drafts, host-injected context, control tokens, synthetic prompts)
  before storing as evidence or sending to a model.
- Filter private/audience-scoped data at the write/publication boundary, not
  only when reading; permission to process does not grant permission to
  publish broadly.
- Never rely on prompt text alone to enforce privacy or exclusion rules.
- Record delivery, cooldowns, and side effects only when the effect actually
  occurs.

## 4. Distrust host and provider shapes
- Treat external fields as potentially absent, `null`, empty, or differently
  typed, error codes as an open set, and incoming configs as `Object.freeze`'d.

## 5. Verification
- Test at the boundary responsible for preventing the failure. Include a
  positive control proving the guarded path would otherwise fire, and verify
  subsequent runs (including request/write counts), not just the first run.
- When an existing test fails after a fix, verify whether the test asserted
  the old bug before changing either.
- Never hand-edit version fields across manifests — run `npm run release` and `npm run preflight` before tagging or publishing.
