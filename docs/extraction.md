# Session memory extraction

Opt-in observation extraction: **d1.2 selects transcript spans → code maps them to exact quotes →
d1.2 checks support and retention → SQLite appends timestamped observations → optional QMD search.**
It is independent of Inside Out: emotion scores do not select or strengthen memories.
It never writes `MEMORY.md`, daily Markdown, or people dossiers.

## Enable in shadow mode first

Merge this fragment under `plugins.entries.unblock-memory.config`, preserving
existing corpora and settings. Extraction chat types must be explicitly approved
and be a subset of the configured sessions corpus. This is channel agnostic.

```json
{
  "corpora": [
    { "name": "memory", "kind": "files", "paths": ["MEMORY.md", "USER.md", "memory/**/*.md"] },
    { "name": "sessions", "kind": "sessions", "chatTypes": ["channel", "group"] }
  ],
  "extraction": {
    "enabled": true,
    "publish": false,
    "chatTypes": ["channel", "group"],
    "intervalMinutes": 60,
    "historyMessages": 6,
    "maxBatches": 5,
    "minSupport": 0.90,
    "minRetention": 0.90
  }
}
```

Configure [decision model credentials](configuration.md#shared-decision-model-credentials).
Manual runs use the same Gateway-owned worker as scheduled runs; the Gateway must
be running and the CLI caller needs `operator.admin`. Reports can be read offline.
Extraction requires host visible-transcript delta reads and a decision-model key.
It does not use host LLM completion or require a plugin `llm` grant. Missing or
invalid credentials stop inference, but the worker still checks existing evidence
and withdraws facts from rewritten or deleted sources.

Enabling extraction sends selected visible conversation text to the configured
decision provider. The default is `liquid/d1.2-ultra` via
`https://codex.unblocklabs.ai/v1/decisions`. A custom endpoint must support both
`/decisions` and its sibling `/extractions`. Tool calls, tool results, and hidden
thinking are removed first.

## Run, backfill, inspect

```sh
openclaw memory-extract run --agent main --since 2026-09-01 --session SESSION_ID
openclaw memory-extract report --agent main
openclaw memory-extract run --agent main --since 2026-09-01
```

Without `--since`, the first enabled run establishes a live start time; historical
messages require an explicit backfill. `maxBatches` bounds session chunks, or
proof checks when inference is unavailable; `0` is unlimited. Backfill boundaries
and cursors persist across runs. A broader `--since` or policy change replays history
and retains existing facts only while their evidence anchors still match the source.
Upgrading a store without evidence anchors withdraws its unverified facts and
queues the same approved window for replay. Unchanged reruns make no model calls;
new messages resume from each session's cursor. Failed chunks do not advance it.

## Retention and thresholds

Retain explicit identities, relationships, ongoing responsibilities, stable
preferences, enduring project purposes, and adopted standing rules. Omit guesses,
hypotheticals, one-off tasks, temporary status, release/incident details, generic
technical knowledge, and credentials. The original transcripts remain searchable.

A blue guess followed by a human correction to red retains the resolved preference.
Proposals store speaker-attributed verbatim quotes. If a reply needs the preceding
question to make sense, the proposal can quote both turns. At least one quote must
come from a new message. List items below 0.50 confidence are skipped when the
provider supplies per-item confidence.

Validation shares the dated transcript across up to four proposals per request.
Each proposal must pass support and retention using its own citations. Support must
select `supported`, even if its threshold is lowered. Prior observations are not
sent to the model. `minReplacement` is accepted for older configurations but no longer
gates anything; it remains part of the checkpoint policy fingerprint, so changing it rewinds
sessions like any other policy change.

The two thresholds accept 0–1 and default to 0.90. Lowering retention changes
certainty about category membership, not the categories themselves. Agents can
edit configuration when instructed, then reload/restart the Gateway; they must
not silently lower thresholds. Decisions store their probabilities and thresholds
for inspection. Changing thresholds affects future processing, not existing records;
rejected proposals are not kept for automatic regrading.

## Why so few facts? The funnel

Every committed chunk also records how many candidates stopped at each stage, so a
store with few facts can be explained instead of guessed at. `memory-extract report`
(and `unblock-memory extract report`, on its first page) adds a `funnel` object:

| Field | Meaning |
| --- | --- |
| `chunks`, `sessions`, `newMessages` | Committed chunks in the window, the sessions they came from, and the new messages they covered |
| `returned` | Items in the model's answers. `0` across many chunks means the model proposed nothing |
| `dropped` | Returned items that never became proposals: `nullAnswer` (present when `p_null === 1`), `blank`, `lowConfidence` (under 0.50), `unmappedQuote` (no quote found in the transcript), `evidenceLimits`, `noNewEvidence` (quotes only from context), `duplicate`, `overCap` (past `maxProposals`) |
| `proposed` | Proposals sent to validation |
| `rejected` | Proposals validation stopped, by the first gate: `invalidEvidence`, `stateTooLarge`, `notSupported` (support choice was not `supported`), `supportBelowThreshold`, `retentionBelowThreshold`, `evidenceUnavailable` |
| `accepted`, `written` | Accepted by validation, and stored (the difference is facts already stored) |
| `rejectedScores` | For judged rejections: `min`/`median`/`max` of the `supported` and `useful` scores, and `wouldPassAt`, the number of threshold rejections (computed from unrounded scores with `support.choice === "supported"`) that would have passed validation had both thresholds been `0.8`, `0.7`, `0.6` or `0.5` (storage deduplication still skips already-stored occurrences) |

The funnel holds counts and scores rounded to three decimals. It never holds
transcript text, quotes or the text of a rejected proposal, and nothing in it can
be regraded. A chunk is counted in the same transaction that advances its
checkpoint, so a failed or retried chunk is counted once; a policy change or a
wider `--since` replays history and counts those chunks again. Reports include
only the last 90 days; older rows are pruned opportunistically on the next
committed chunk. `wouldPassAt` is evidence for a deliberate threshold decision, not a
recommendation: lower a threshold only as described above.

## Storage, search, and limits

Tables in the existing agent `unblock-memory.sqlite` store worker state,
session checkpoints, observations, the fact-set revision and the per-chunk funnel. An observation and its checkpoint commit
together. Its timestamp is the latest message it cites, not the time extraction ran.
A later correction or restatement is a new active observation; it never overwrites
the earlier one. For example, “I love Adidas” and a later “I only wear Yeezys”
remain independently readable at their respective dates.

Within a session, replaying the same normalized claim with the same message IDs and
normalized quotes is a no-op, regardless of citation order. The same claim from a
different message or a different quote is a new occurrence. Existing historical
revisions are preserved. Source resets or deletions withdraw the session's active
observations when the worker next checks them. Reports include active observations,
judgments, checkpoints, the funnel, and source/proposal/validation/commit failure stages without leaking provider errors or source text into error messages.

`publish: false` stores accepted facts for evaluation only. `publish: true` indexes
them in the existing QMD `index.sqlite`; `memory_search` includes them by default,
or use `corpora: ["extracted"]`. `memory_get` checks the current active revision.
No automatic whisperer/dossier changes are introduced. Published facts can be
retrieved across this agent's audiences; this is **not per-person access control**.
Do not approve private conversations for a shared agent unless sharing is intended.

The Gateway owns the scheduler; no cron/launchd job is added. Interval 0 means
manual-only; the maximum is 1,440 minutes (daily). Defaults are disabled, unpublished,
no approved chat types, hourly, six overlap messages, and five chunks per run.

Chunks target 24k input tokens and cap at 28k using an `o200k_base` estimate.
Quotes are limited to 512 characters, and overlap is capped at 8k tokens by default.
Oversized messages split with resumable offsets and original message-ID citations.
The number of previously stored observations does not limit extraction. Model errors
leave the chunk uncommitted.

This is a conservative v1, not a calibrated guarantee of memory recall or truth.
Start with a single-session shadow run and inspect the retained facts before publishing.
