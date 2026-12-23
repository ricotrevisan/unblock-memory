# Retrieval, whisperers and maintenance

[Overview](../README.md) · [Configuration and credentials](configuration.md)

## Search and read

`memory_search` searches every configured **non-skill** corpus for this agent by
default. Select named corpora, or use `["all"]` alone. An empty list or unknown
name is an error. Supply `bm25Query` (distinctive keywords/names) and
`vectorQuery` (a natural-language question describing the information needed).
Each lane retrieves ten candidates; complete passages are deduplicated and
independently judged against `vectorQuery`. No query generation or
recall gate runs. Default: **5 results**, `minUsefulness: 0.7`;
`maxResults` is 1–20 and `minUsefulness` is 0–1. The old `query` and vector
`minScore` parameters are removed, not silently reinterpreted.

Example tool input (the `memory` corpus exists by default):

```json
{ "bm25Query": "staging rollout approval", "vectorQuery": "Who approved the staging rollout?", "corpora": ["memory"], "maxResults": 5 }
```

Results use compact JSON and carry `path`, `startLine`, `endLine`, `snippet`,
`corpus`, and a `score`. With `rankingMode: "decision"`, this is a
usefulness probability rounded to hundredths; ranking and threshold filtering
still use full precision. With `rankingMode: "retrieval"`, passage-level
reciprocal rank fusion (RRF, `k = 60`, with QMD's top-rank bonuses) scores
across the BM25 and vector lanes are preserved without rounding and sorted
highest first (discovery order breaks ties); this is not a usefulness
probability. Dual-lane matches combine their per-lane RRF contributions while
rank-1 single-lane hits remain competitive before `maxResults` truncation.
`scoreMeaning` and `minUsefulnessApplied` identify the score contract explicitly.
The constant `source` and top-level `provider`
fields are omitted; `path` plus line numbers replace the redundant `citation`.
Session hits also carry session metadata and, when available,
`messageTimestamp`: the original timestamp text (including timezone) of the message
containing the matched chunk. It stays tied to that message even when the excerpt
expands to the surrounding turn. Missing timestamps are omitted, not replaced by
session start time. Usefulness is not confidence in the truth of a claim.
Passages retain complete evidence within 1,200 characters; oversized matches
are omitted, never trimmed into a misleading prefix.

Session `snippet` values are arrays of messages, in source order:

```json
[{ "type": "assistant", "name": "Bill", "timestamp": "2026-08-17 15:40:09 EDT", "body": "**Original message text**, including Markdown." }]
```

Each message has its own timestamp. Only generated transcript headings are removed;
body formatting, code, mentions and HTML entities are preserved. `partial: true`
means the returned body is an excerpt, not the complete message. Metadata is resolved
from the full indexed document even when a chunk starts mid-message. Assistant agent
IDs are mapped to the configured identity name when available; other names are kept.
Unattributable legacy text is retained as `{ "body": "…", "partial": true }`, without
inventing a role, name or timestamp. File-backed snippets remain strings.
`memory_get` still returns indexed Markdown, and internal search/Whisperer contracts
still use strings. This changes output structure, not retrieval ranking.

Read the **returned** path, substituting its actual source/line values:

```json
{ "path": "qmd://source-RETURNED_ID/memory/example.md", "from": 12, "lines": 40 }
```

`memory_get` reads the indexed snapshot, not arbitrary filesystem paths. Use an
exact configured `qmd://` path. On OODA only, a QMD `docid` works when `path` is
absent and follows the same read policy. The tool excludes skills, defaults to
120 lines and bounds content to 12,000 characters. `from` is 1-based; requested
`lines` is 1–1,000. `status: "ok"` can still have `truncated: true`: use
`nextFrom` as `from`, or pass `nextCursor` as `cursor` without `from` when a
read ends mid-line. On truncated reads, `contentChars` is the UTF-16 length of
the content before the continuation notice. If a cursor becomes stale, restart
without it. `not_found` and `unavailable` are not successful empty reads.

Search snippets are leads. Inspect attribution, qualifications, dates and adjacent
context before relying on a factual claim. An old plan is not proof it happened,
and memory does not grant permission to act. No results may mean the wrong corpus,
a high threshold, an unsynced session or an unavailable index—not absence of the fact.
When enabled and configured, the decision endpoint receives the semantic query,
candidate excerpts, dates, corpus and source paths. The default route is Codex LB →
OpenRouter `liquid/d1.2-ultra`. If disabled, missing/unreadable credentials,
the query exceeds the judge context budget, or **all** eligible usefulness
requests fail, explicit search returns local retrieval-ranked leads.
The response includes `rankingMode: "retrieval"`, `scoreMeaning: "retrieval_rank"`,
`minUsefulnessApplied: false`, `fallbackReason` (`key_unavailable`,
`input_too_large`, or `all_judgments_failed`), and a degraded warning. The requested
`minUsefulness` is not applied to unjudged scores. Corpus/session restrictions, complete passage
limits, deduplication, original source links, cancellation and `maxResults` remain
in force. Read sources with `memory_get` before drawing conclusions.

Partial judging failure returns **only** successfully judged results with a
warning; retrieval scores are never mixed with usefulness probabilities. Valid
judgments below `minUsefulness` still return no results, not fallback evidence.
An empty eligible set is an ordinary empty search when judging is available.
Automatic Memory Whisperer/People review policies remain strict: this fallback
is opt-in only for explicit `memory_search`, not automatic context injection.
Queries that exceed the tool's input validation budget are rejected before credentials,
retrieval or provider calls.
Search initialization errors include an `error` alongside empty `results`;
other failures may surface as tool errors. Investigate them instead of reporting
“nothing is remembered.”
`memory_diagnostics` exposes content-free manual-search measurements under
`whisperers.telemetry.operations.memorySearch`: end-to-end latency, retrieval and
judging time, candidate/result counts and outcomes (including `partial` and
`degraded`). `requestsSucceeded`/`requestsFailed` count individual usefulness
requests; `fallbackKeyUnavailable` and `fallbackAllJudgmentsFailed` count fallback
calls by cause. These are numeric, content-free measurements; disabled and missing
or unreadable keys intentionally share one reason without recording file paths.
Capture baseline and follow-up snapshots for weekly evaluation; counters reset on
process recreation and recent percentiles retain only 256 calls.
These counters are separate from automatic `memoryWhisperer` and internal `vector`
retrieval; no query or evidence text is recorded.

Both `memorySearch` and `memoryWhisperer` also report per-call stage measurements:

- `setupMs`: credentials and manager initialization (manual search also includes input validation).
- `queueWaitMs`: waiting for admission behind other index operations.
- `metadataMs` / `metadataReloads`: session metadata refresh and evidence filtering; reload count is
  present only when the session corpus is selected and refresh completes.
- `storeSetupMs`: opening or obtaining the QMD store.
- `bm25Ms` and `vectorMs`: complete sequential candidate-discovery lanes.
- Inside `vectorMs`, QMD reports `vectorIndexCheckMs`, `vectorScopeMs`, `embeddingMs`,
  `vectorScanMs`, `hydrationMs`, and `vectorMappingMs`. Repeated scan/hydration stages are summed;
  `vectorScanAttempts` counts native scans. Embedding time includes any lazy model/context setup.
- `passageMs`: rendering merged candidates; `candidatePrepMs`: eligibility checks and deduplication
  before disclosure to the decision endpoint. `judgeMs` covers the concurrent candidate judgments, not their sum.
- `vectorOtherMs` and `retrievalOtherMs` expose time outside measured child stages. `otherMs` accounts
  for the remaining manual tool execution; Whisperer tracks individual stage timings without a
  separate whole-run residual. Parent durations must not be added to their child durations.

Each measurement includes lifetime totals/sample counts and p50/p95 over up to 256 recent calls.
`slowestRecent` contains the five slowest calls **within that same window**, each with its outcome
and numeric breakdown, so stages can be correlated without combining unrelated percentiles.
With 12 samples, nearest-rank p95 is the largest sample. Whole-tool time excludes Gateway transport.
Failed/cancelled calls retain completed stages and in-flight durations through cancellation;
unexecuted stages and unfinished native trace stages are absent, not zero. No query, passage,
path, credential or session identifier is retained; samples are process-local and reset on recreation.

Corpora and session filters select evidence; they are not audience ACLs. Normal
tools can access this agent's configured non-skill corpora, not just its current
chat. Only index material suitable for the agent's tool callers. Per-feature
decision model allowlists do not restrict ordinary retrieval.

## QMD entry points

`memory_search` is the agent-facing ranked search. The QMD CLI `query`,
`search` and `deep-search` alias, MCP `query` tool, and HTTP `/query` and
`/search` routes are removed in the companion QMD change. Existing installations
retain those commands until that QMD change is released and installed.

QMD remains the local indexing/retrieval backend. Its BM25/vector SDK primitives,
vector-only `vsearch`, indexed reads, collection maintenance and benchmark APIs
remain available. Private skill retrieval and response-audit lexical investigations
are internal workflows, not extra public plugin search tools.

Standalone QMD and the plugin need not use the same index. Do not run standalone
collection/update/embed maintenance against a live plugin-managed index as a
casual search fallback.

## Sessions

Add a `sessions` entry alongside `memory` in your configured corpora (see the
[session profile](configuration.md#example-profiles)). Start a manual refresh with
`memory_sync_sessions({})`, then poll `memory_sync_status({})` until completed
or failed. `started` / `already_running` only acknowledge background work.
Check completion counts, including per-session failures, before assuming freshness.

Use `sessionFilter` to restrict session results by metadata while leaving file
corpora searchable. Supported fields are `startedFrom` and `startedTo`
(inclusive ISO 8601 timestamps), `provider`, `chatType`, `accountId`, and
`conversationId`:

```json
{
  "bm25Query": "deployment decision",
  "vectorQuery": "What deployment decision was made?",
  "sessionFilter": {
    "startedFrom": "2026-08-01T00:00:00Z",
    "provider": "slack",
    "chatType": "channel"
  }
}
```

Provider matching is case-normalized; `chatType` uses the lowercase values
shown in the configuration example. Account and conversation IDs are trimmed
and matched exactly. When only `sessions` is selected and no sessions match,
search returns no results. With other corpora selected, their results remain
eligible.

The date bounds remain inclusive **session start times**; `messageTimestamp`
dates the matched message but is not a search filter. These metadata filters
do not change the selected file corpora or authorize disclosure to another audience.

The optional `sessions` corpus reads the current agent's normal OpenClaw SQLite
store and indexes its active user/assistant transcript branch. It defaults to
channel and group conversations; add `direct` explicitly to include DMs. A
session vector hit expands to its complete user/assistant turn when the turn
fits `maxExpandedTokens`, or to its complete enclosing message when only that
fits. The default is `500`; the original semantic chunk is preserved when
neither complete context fits, so expansion never clips the matched evidence.
Run
`memory_sync_sessions` to start a refresh, then use `memory_sync_status` to
check its progress or result. The shared read-only transcript adapter validates
agent identity and the storage capabilities it needs, rather than rejecting every
new schema number. It reads both text and bounded Zstd payloads (schema 23+),
counts decoded UTF-8 bytes for budgets, and preserves previous projections when
history is cold, oversized, or unreadable. Cold history is deferred until restored
by OpenClaw; the plugin never restores or migrates the source database. Host cold
archival is normal lifecycle, not a sync failure: an archived window keeps its
existing document and `qmd://` path (or stays skipped if it was never projected),
is reported under `diagnostics.unavailable.cold`, and never counts as `failed`, so
quiet checks keep returning `no_changes` until OpenClaw re-archives or restores it. The public
full-transcript SDK reader currently permits restoration, while its read-only
catalog redacts and truncates text, so neither supplies this full-fidelity read-only
contract. Extraction retains its supported host cursor API. Projections are private derived Markdown documents
written straight into QMD's projected sessions collection (never to disk) and can
be rebuilt from OpenClaw at any time. Their embedded text contains only `# Transcript` and
role-labeled, timestamped speaker messages; filtering metadata remains in the
session manifest in `unblock-memory.sqlite`. Projection v8 retains message metadata and exact character
boundaries there, without duplicating message bodies. Readers use those boundaries
only when the projection hash matches the indexed document. Older/mismatched snapshots
use a conservative heading parser that skips code fences and blockquotes; an unfenced
literal heading can still be ambiguous until the next session refresh rebuilds the
metadata. The projected document's modification time matches the session
start time for meaningful chronological cluster reads. Session results include
provider, chat type, conversation identity, and start time as an ISO 8601 timestamp. They
participate in the same search and clustering index as file memory. The plugin
automatically checks each configured agent's sessions every 5 minutes while
the Gateway runs. Set `syncIntervalMinutes` on the `sessions` corpus to an integer
from `1` to `1440`, or `0` for manual-only syncing. For example:

```json
{ "name": "sessions", "kind": "sessions", "syncIntervalMinutes": 5 }
```

The first refresh runs after one interval, not during startup. Restart the
Gateway after changing the interval. Refreshes are incremental; an already-running
sync is skipped, and failures are visible through `memory_sync_status` and retried
at the next interval. `memory_sync_sessions` still provides an immediate manual
refresh. Syncing and embedding run inside the Gateway process, without an LLM turn.

Quiet checks compare source metadata and the last successful index checkpoint
before initializing the memory manager. Unchanged sessions skip QMD updates and
embedding. New assistant answers count too, not just human messages. Changed
transcripts are projected and content-hashed; tool-only or filtered additions
that leave the indexed text unchanged also skip indexing. Empty/filtered sessions
are remembered. Index changes, a changed sessions-collection generation, changed projection settings,
QMD upgrades and incomplete runs invalidate the skip checkpoint; `force: true`
bypasses both gates. `memory_sync_status` reports `lastCheckedAt`, `lastIndexedAt`
and `skipReason` (`no_changes` or `no_indexable_changes`) separately. Existing
explicit intervals remain unchanged on upgrade; set them to `5` for five-minute checks.

Each agent's syncs are serialized across processes by one fenced WorkStore lease in
`unblock-memory.sqlite`; a fenced-out attempt can never publish its manifest. A Gateway
stop releases the lease immediately (no strike); a crashed owner's lease lapses after
`sessionSync.leaseMs`. Transcript reading and projection run on worker threads; at most
`sessionSync.maxConcurrentWorkers` (default `2`, `0` = unlimited) run at once per process, and further
agents' checks queue for a slot. Upgrading from 0.17 or earlier imports `sessions-manifest.json`
once and reconciles the collection; after the first successful sync the retired
`sessions/**/*.md`, `sessions-manifest.json`, `session-sync-status.json` and
`session-sync.lock*` files are deleted.

Indexes live at `~/.openclaw/agents/<agentId>/unblock-memory/index.sqlite` (or the
equivalent configured OpenClaw state directory). Durable agent-supplied event
dates, maintenance proposals, people/dossiers and response audits live separately
in `unblock-memory.sqlite`, so a QMD
index rebuild does not discard them. The first lookup builds the index;
Markdown filesystem changes queue a debounced, serialized background refresh.

### Loggie meeting interoperability

Loggie v0.1.12+ persists versioned, speaker-attributed meeting Markdown separately
from its workflow prompt. Session projection recognizes that format and also
normalizes complete legacy Loggie JSON envelopes. Unrecognized, malformed or
truncated legacy payloads keep their original text; source sessions are never
rewritten. Summaries remain labeled as generated material, distinct from speech.

QMD groups adjacent speaker blocks rather than forcing one chunk per speaker.
Search expands around the matching exchange within its existing budget. Long
monologue excerpts regain the source speaker label while citations still point
to the exact original source lines. No identity or timestamp is invented.

Within a session, identical replayed transcripts are suppressed; distinct
complete revisions with ordered source sequence numbers retain their history
and assistant follow-ups, with older versions marked superseded. Account,
workspace, meeting and external transcript identifiers scope the comparison.
Ambiguous/partial revisions are preserved. Separate session windows are not
globally deduplicated.

Use the session projection as the searchable meeting copy. Loggie raw archives
remain opt-in and should stay outside file-corpus globs (new default:
`transcripts/loggie-archive`). Memory never follows archive paths embedded in
messages. Truncated sessions stay explicitly incomplete; enabling archive
enrichment is not part of this version.

### Conservative ingestion cleanup

Session projections unwrap complete, recognized task/attachment envelopes while
keeping the actual result, task/status, filename, MIME type, and untrusted-content
label. Internal task cleanup requires structured inter-session provenance, not
just matching text. Unknown formats, malformed envelopes, and code examples stay
intact. Assistant messages and Loggie's separate projection path are unaffected.
Raw session events and workspace memory files are never rewritten.
Attachment matching has a fixed work budget; oversized or repeatedly nested/
incomplete envelopes leave the entire message unchanged rather than blocking sync.

The companion QMD semantic-chunking update skips only source-confirmed standalone
REM heading/marker spans and orphan closing fences. Reflections and useful text
remain searchable, with original source offsets. These are deterministic rules,
not decision model judgments; audit flags never authorize automatic memory deletion.

The plugin installs its exact release-pinned QMD dependency (see
[package metadata](../package.json)). Projector/chunker version changes refresh derived
projections and embeddings on their next normal sync; the first sync may take
longer while re-embedding. No manual deletion of source memories or review tasks
is needed.

## Memory Whisperer

Memory Whisperer is optional and **off by default**. It proactively retrieves
historical context before user-triggered turns, without changing `memory_search`
or `memory_get`. Enable it in the plugin config with an explicit corpus allowlist:

```json
{
  "memoryWhisperer": {
    "enabled": true,
    "corpora": ["knowledge"],
    "minUsefulness": 0.5,
    "maxHints": 3,
    "cooldownTurns": 10,
    "timeoutMs": 5000,
    "mode": "v2"
  }
}
```

Requires `hooks.allowConversationAccess: true` on the plugin entry, prompt
injection permission, and [shared decision model credentials](configuration.md#shared-decision-model-credentials).
An empty allowlist is invalid when enabled; `all`, unknown names, and `skills`
are not accepted. When `sessions` is enabled for Memory Whisperer, automatic recall
can retrieve across this agent's indexed sessions. The sessions corpus's `chatTypes`
setting controls whether direct messages are included; no additional session-scope
toggle is required. Selected excerpts are sent to the configured decision endpoint
(defaults to `https://codex.unblocklabs.ai/v1/decisions` -> OpenRouter `liquid/d1.2-ultra`)
and may be injected into any conversation using this agent. Session availability still depends on the normal
indexing/sync schedule.

The example is a plugin config fragment; `knowledge` must already be configured.
For a complete corpus example, use the [configuration profiles](configuration.md#example-profiles).

`memoryWhisperer.mode` selects how queries are planned. The default, `"v2"`, uses only the
decision model (`liquid/d1.2-ultra` by default) and never calls a query-model API;
`"legacy"` is the opt-in rollback to the [query-model API path](#legacy-mode-api-query-generation).
In v2 each user turn plans recall with two decision-model calls that run **in parallel**
under one planning deadline:

1. **Recall gate and corpus router** (`/v1/decisions`): one batched call asks whether the
   current request needs historical memory beyond the visible thread (`need_recall`) and,
   when more than one corpus is approved, whether each corpus could hold it. Below the gate
   threshold (0.45) the turn is skipped (`gate_skipped`): no QMD search, no judging, and the
   in-flight extraction is aborted immediately. Corpora scoring at least 0.35 are searched;
   when none clear that bar, every approved corpus is searched.
2. **Grounded topic extraction** (`/v1/extractions`): one call returns up to three anchor
   phrases (people, handles, project names, IDs, antecedents of "it"/"that"). Each anchor must
   occur verbatim in a conversation message, never only in a role label: a returned span is
   checked against the message it points into (UTF-16 or code-point offsets) and the message's
   own text is used, and without a span only a substring of a message is accepted.
   Single-character anchors and anchors made only of stopwords ("it", "the", "this") are
   rejected. Each anchor becomes one `{lex, vec}` pair (`lex` = anchor, `vec` = anchor plus
   the current request); pairs are deduplicated after length bounding and then capped at three.

Planning never takes more than half of `memoryWhisperer.timeoutMs`
(`min(2 s, timeoutMs / 2)`), so at least half of the turn budget remains for retrieval and
judging; each call is also bounded by its own 1.5-second stage deadline and the shared
`decisionModel.timeoutMs`. A failed, timed-out or malformed gate fails open: every approved
corpus is searched, using the extraction's grounded topics when it succeeded. A failed
extraction, or one with no grounded anchors, falls back to deterministic local `lex`/`vec`
queries. Turn cancellation is never treated as a fallback.

QMD searches each topic's independent `lex` and `vec` queries through BM25
and vectors respectively, retrieving ten candidates per backend across the
complete approved collection scope (not ten per collection) and fusing them via
passage-level RRF (`k = 60`, with QMD top-rank bonuses). With several topics, all of them run
in one queued QMD job (one wait behind background indexing, one metadata refresh) and their
lists are fused again with passage-level RRF. One topic's failure does not hide the others;
`topic_search_failed` is logged, and when nothing else was found the turn is recorded as
`failed` rather than as a clean empty result. The lexical adapter
uses literal OR keywords; quotation marks do not enable exact-phrase matching.
After deduplication and cooldown filtering, Whisperer sends at most the top **six**
fused candidates to the decision endpoint (with several topics, each topic's best candidate
is reserved a slot first), paired with the current request and
recent whole messages. The decision model evaluates one independent Noul question per candidate in
its own concurrent HTTP request: would a careful assistant use a specific factual
detail from the excerpt when answering the current request? Partial answers and
concrete leads count; repeated facts, topic/name matches without answer content,
unrelated details, and unsupported speculation do not.
Generated queries, ranks, retrieval scores, and other candidates
are never included in the passage judge's state.
`minUsefulness` defaults to `0.5` and
thresholds the probability of yes, not a calibrated guarantee of accuracy.
Explicit configured thresholds are preserved. Evaluate it on your own conversations.
With several topics, the finalists reserve the most useful qualifying passage of each topic
before filling the remaining slots by usefulness, so one topic's strong hits cannot crowd out
another topic's qualifying hit.

**Privacy and budgets:** in v2 the recall gate and topic extraction receive the same
budgeted conversation as the usefulness judge (the whole current request and newest whole
messages, up to 4,096 `o200k_base` tokens and 24,000 bytes by default), the evaluation time
and, for routing, the approved corpus names. Legacy query generation prepares the visible
conversation up to 8,192 `o200k_base` tokens and 24,000 UTF-8 bytes after serialization for
the query-model API. The whole current request and most recent whole messages are retained;
an oversized current request skips automatic memory before planning or retrieval.
Token budgets are computed locally; unusually long unbroken runs (base64, minified code) are
counted conservatively in bounded chunks so tokenizing them cannot stall the Gateway.
Diagnostics count `input_too_large`; completed logs report `outcome: "skipped"` and
`reason: "input_too_large"`, without recording the input. Each decision model usefulness
request receives the whole current request and newest whole messages that fit
its separate budget (4,096 tokens and 24,000 bytes by default), plus one complete
1,200-character excerpt, its corpus/source path, all represented message timestamps
(and, for an extracted observation, its observation date), and the request's evaluation
time, capped at six candidate requests per turn.
Dates record when source messages were said, without inferring event dates.
Session excerpts retain a complete turn or message when it fits,
otherwise the complete matched chunk. Chunks exceeding the excerpt budget are
skipped, never sliced. Public `memory_search` and Whisperer use the same fixed
1,200-character renderer, independently of `sessions.maxExpandedTokens`.
That setting controls only internal host-vector retrieval expansion.
It does not fetch a complete historical transcript; the host may
already have compacted the available context. System messages, thinking blocks,
images, and tool-result messages are omitted;
anything quoted in ordinary user/assistant text can still be transmitted.

At most three qualifying excerpts (default `maxHints: 3`, configurable `1–3`) are
appended after the current user prompt via `appendContext`, as a JSON array inside
`<memory>` tags within one `<unblock_memory>` block. Each entry contains
only `source` (the QMD path), `lines` (for example, `27-30`), and `body` (the verbatim
excerpt). No instruction paragraph or required `memory_get` call is
added. This is still part of the same user message, not a separate message.
Excerpts are deduplicated by normalized content
and overlapping source lines; recently injected content has a ten-user-turn cooldown
by default. Cooldown state is in memory and resets on session end or Gateway restart.
Memory and Skill Whisperer reuse their result when the host rebuilds the same run's
prompt, without repeating retrieval or routing.
The complete hint payload is capped at 5,000 characters plus the wrapper tags;
when multiple selected hints exceed that limit after JSON escaping, Memory
Whisperer emits the highest-ranked complete hints that fit rather than slicing
excerpts or dropping everything, and only records cooldown for emitted hints.

All whisperer contributions share that appended block, in this order: `<memory>`,
`<skills>`, then `<people>` when People Whisperer has an eligible blurb. Empty sections
are omitted; no wrapper is emitted when none qualify. The independent whisperers
run concurrently, and a failed contribution does not discard successful siblings.

Unlike Skill Whisperer, **disabled decision model, a missing key, or no qualifying successful
judgments means no memory hint**—there is no vector-only fallback. A failed candidate
does not discard successful siblings. The overall process
has a 5-second deadline (`memoryWhisperer.timeoutMs`), with the shared 4-second
`decisionModel.timeoutMs` request deadline and the planning budget above inside it;
neither performs retries. Timed-out or superseded runs cannot inject late hints.
Already-running local QMD work may finish in the background, but does not keep the
agent waiting beyond the deadline. No new indexing, clustering, or summarization runs
are triggered by this feature beyond the memory manager's normal initialization.

### Legacy mode: API query generation

`mode: "legacy"` restores the pre-v2 path: no recall gate, no corpus routing and no topic
extraction; one `{lex, vec}` pair per turn from a resident query-model API, or deterministic
local queries when no endpoint is configured. In v2 (the default) `api.endpoint` is still
accepted so existing configs keep loading, but it is ignored; the Gateway logs one
`query_api_ignored` note at startup when it is set. To keep using the query-model API, set
the mode explicitly along with its endpoint and credential file:

```json
{
  "memoryWhisperer": {
    "enabled": false,
    "mode": "legacy",
    "corpora": ["memory", "knowledge", "sessions"],
    "timeoutMs": 8000,
    "api": {
      "endpoint": "http://127.0.0.1:18087",
      "apiKeyFile": "/absolute/path/to/memory-query-api/api-token"
    }
  }
}
```

The plugin does not launch or manage the server. Use plain HTTP only on trusted networks; use TLS or a private tunnel otherwise.
Visible conversation text is sent to this endpoint, never tool outputs/thinking.
Approve only corpora suitable for every audience of the agent.

`POST /generate` accepts `{id, conversation: {history, currentRequest}}` and returns
`{response: {id, text}}`, where `text` is JSON with exactly two nonempty strings,
`lex` and `vec`. The request ID must match. Redirects, malformed/oversized responses,
missing credentials, timeouts (capped at half the whisperer deadline, up to 1.5s),
and HTTP failures log `generation_fallback` and fall back to deterministic local
`lex`/`vec` extraction rather than aborting retrieval; all fallback hits still pass
through decision model usefulness judging.
Turn cancellation aborts HTTP and prevents late hints; already-running server-side
generation may finish independently. Gateway shutdown does not stop the shared API.
Old `mlx` config is accepted but ignored; remove it after migrating.

The `lex` query retrieves ten BM25 matches and `vec` retrieves ten vector matches
across the approved scope, then fuses them with passage-level RRF (`k = 60` plus
QMD top-rank bonuses). After deduplication and cooldown filtering, up to the top
**six** fused passages proceed to the shared usefulness judge, with one HTTP request
per passage launched concurrently. With `memoryWhisperer.minJudgePerCorpus` set, after
any per-topic reservations, each corpus that has candidates receives up to that many
remaining slots (its own best unpicked passages, taken in rounds across corpora, with
topic-picked passages counting toward their corpus's share) and the rest fill by fused
score, so session transcripts cannot crowd curated files out of the judge. Each request contains the budgeted judge
conversation and only its own passage. Successful judgments remain eligible if another
request times out, fails HTTP/network delivery, or returns invalid answers. Scores
stay paired with their original passages; failed candidates are excluded, not scored
as zero. If all requests fail, nothing is injected. The total deadline and session
cancellation still apply to every result. No retries are added to the
latency-sensitive hook.
The 1,200-character complete-excerpt limit, corpus checks, citations, cooldown, and
three-hint/5,000-character complete-hint packing budget still apply. The judge sees
only the compacted conversation and passages, never generated queries or retrieval
scores.

Query output requires exactly the two nonempty string fields `lex` and `vec`;
surrounding whitespace is trimmed. Old query arrays are not accepted. Unparseable,
timed-out, or unavailable v2 output falls back to deterministic local `lex`/`vec`
queries for that turn and still requires decision model passage judgments.
Nothing changes in manual `memory_search` beyond passage-level RRF scoring in
shared candidate discovery. The default total deadline is five seconds;
measure the full path before choosing a larger explicit budget.
Already-running native retrieval may finish after cancellation, but cannot inject.

Diagnostics distinguish v2 planning (`gate_skipped`, `gate_fallback`, `topics_extracted`,
`extraction_fallback`, `topic_search_failed`), legacy generation (`queries_generated`,
`generation_fallback`), `failed`, and `judge_candidate_failed`. Gateway logs prefixed
`unblock-memory memory_whisperer` contain structured JSON with agent/run/session
IDs, candidate index, elapsed time, request timeout, and safe
failure codes (`timeout`, `cancelled`, `http_error`, `network_error`,
`invalid_response`, `credentials`, `unavailable`; HTTP failures include the status).
Unexpected local errors identify the failed stage without dumping the exception.
A single completion record per run includes its outcome/reason, available stage
timings, `mode`, gate score, topic and query/candidate counts, `queryFallback` flag, `requestsSucceeded`/`requestsFailed`,
partial-result flag, and emitted hint count. Prompt rebuilds reuse the result without
duplicate logs. Logs never include queries, prompts, excerpts, credentials, provider
bodies, or raw exceptions; exact query text is not retained by this telemetry.

## Skill Whisperer


Skill Whisperer turns on with a configured `skills` corpus and requires
`plugins.entries.unblock-memory.hooks.allowConversationAccess`. Set
`skillWhisperer.enabled: false` to opt out. Once you verify your configured corpus
covers the skills you want, you can set OpenClaw `skills.limits.maxSkillsInPrompt: 0`.

With [decision-model credentials](configuration.md#shared-decision-model-credentials),
it reads the catalog directly from skill frontmatter and scores unpinned skills
in parallel batches of up to 80 skills, without QMD embeddings. Catalogs above
500 skills are prefiltered by QMD. Without a key or with `decisionModel.enabled: false`, it
uses local vector matches above `skillWhisperer.minScore`. Provider failures and
the three-second routing deadline preserve existing skills without switching to
vector-only routing. Superseded or ended runs emit nothing.

Up to five matches are added per turn, at a default usefulness threshold of
0.7. Successful `read` calls on configured `SKILL.md` files also pin skills.
The active list holds up to 15, survives Gateway restarts and compaction, and
clears when the session ends. Inactive entries expire after 30 days. Skills
appear in activation order in a `<skills>` block (up to 4,000 characters) after
the user prompt. The block points to `SKILL.md`; it never runs the skill.

**Privacy:** decision requests include up to 12,000 characters of current request
and visible recent user/assistant text, plus candidate skill names and descriptions.
Source paths, full skill procedures, system messages, and tool results are not
added to the request. Disable `decisionModel.enabled` to keep routing local.

The `skills` corpus is private to Skill Whisperer: it is excluded from ordinary `memory_search`
(including `corpora: ["all"]`), `memory_get`, clustering, and memory-maintenance
tasks. Paths are explicit by design; the plugin does not reconstruct
OpenClaw's effective skill inventory from `openclaw.json`. Configured skill
globs follow symlinked directories, including OpenClaw's `plugin-skills`
directory.

To exclude one plugin skill without uninstalling it, narrow that configured glob,
for example `~/.openclaw/plugin-skills/!(people-whisperer)/**/SKILL.md`. Other configured
paths still apply; make sure none re-include the same skill. Restart the Gateway to
rebuild the skill index from the updated configuration.

## Review and diagnostics

- `memory_diagnostics` reports credential **availability only**, per-agent process-local
  whisperer counters, projection version, old indexed-session projection count, and
  embedding readiness. Counters are bounded to 100 agents and reset on restart.
  This is not a complete people/response feature-status report; it makes no decision model
  request, but can initialize the memory manager/index on first use.
  No prompts, excerpts, paths, keys, or provider error bodies enter these counters.
  Parser cleanup/budget-skip counts are persisted with the latest completed
  `memory_sync_status`; unchanged sessions are not counted again. QMD structural
  omission counts cover this manager's embedding passes, not the whole corpus.
- Quality-audit groups distinguish `preserve_evidence_repair`, `inspect_scaffolding`,
  and `context_review`, reusing cached noise/evidence judgments without another call.
  Evidence-preserving repair tasks sort first. Maintenance tasks expose indexed
  fingerprint presence; `not_present_in_index` is **not** a verified repair and
  never resolves or deletes the task. Chunk boundaries may simply have changed.
- `memory_review_cluster` uses the existing `qualityAudit` opt-in/corpus allowlist.
  It judges up to three representative and three low-membership members, deduplicates
  the sample, and skips unapproved or >2,000-character chunks whole. Repeated defect
  labels are investigation leads only. Stale/changed samples are rejected; useful
  or uncertain members are retained. No tasks or sources are modified.
- `memory_review_claim` accepts one atomic claim (up to 2,000 characters) and 1–3
  citations `{path, from, lines}`. It reads approved indexed evidence itself (at
  most 6,000 characters), returns supports/contradicts/insufficient_evidence with
  confidence and source hashes, and never writes or authorizes a write. Support
  below 0.9 confidence is marked for review. This threshold is provisional, not a
  guarantee of truth; read original evidence and verify current-state claims.

Optional plugin config fragment (corpora must already be configured):

```json
{
  "evidenceReview": { "enabled": true, "corpora": ["memory", "knowledge", "sessions"] },
  "memoryWhisperer": {
    "enabled": true, "corpora": ["memory", "knowledge"], "complementaryHints": true
  }
}
```

Both additions default off. Claim review sends the proposed claim and approved
source excerpts to the decision endpoint; cluster review sends one approved sampled excerpt per request.
Complementary hints use up to six concurrent directional-pair requests over at most four already-useful
candidates. Each request sees only its pair, not the other candidates. Only redundancy probability >=0.9
removes a hint; distinct evidence and contradictions should remain. Provider errors
retain baseline hints, while the existing total turn deadline/cancellation still
suppresses late results. Missing keys or disabled decision model never enable these calls.
The retrieval corpus/session boundaries are unchanged.

## Memory quality audit

`memory_audit_quality` is an on-demand, source-read-only audit. The configured decision
model flags likely ingestion noise for agent investigation; it never deletes, rewrites,
or suppresses memory. Enable it with explicit approval for the corpora sent to the
configured decision endpoint (defaults to `https://codex.unblocklabs.ai/v1/decisions` -> OpenRouter `liquid/d1.2-ultra`):

```json
{
  "qualityAudit": {
    "enabled": true,
    "corpora": ["memory", "knowledge"],
    "minNoise": 0.8
  }
}
```

This is a plugin config fragment; both corpora must already be configured.
Off by default. Uses the shared decision model credentials and request timeout. Missing
credentials or disabled decision model produces no audit. Approval includes transmission
of full eligible chunks and visibility of findings to all audiences using the agent.
Unlike Memory Whisperer, approving `sessions` includes **all indexed sessions** in
that corpus, including configured direct conversations. Only approve that when intended.

Call with `{ "limit": 10 }` (maximum 20 indexed chunk occurrences per page), then
pass the returned `next` as `after` until `done` is true. A `partial` result preserves
the completed cursor; retry there, or from the beginning if no cursor exists. This
is not a full-document audit: unindexed content is not scanned. Chunks over 6,000
characters are counted as skipped, not silently truncated. No clustering is required.

Two independent Noul questions distinguish ingestion noise from identifiable useful
evidence. High values for both can indicate valuable content trapped in a wrapper.
Low evidence alone does not create a junk finding. JSON, logs, code, terse facts,
historical records, and missing context are not automatically defects. Empty chunks
are detected locally. A JSON string that decodes to a message envelope is also
flagged as a possible double-encoding defect, even when its content is useful.
An ordinary JSON message object is not flagged from its shape alone. These are
review clues, never verdicts about whether the information should be kept.

Each unique chunk (at most 6,000 characters) and its source kind gets its own request,
without conversation context or source paths. The noise and evidence questions about
that same chunk share the request. All uncached eligible chunks on the bounded page
are graded concurrently. Successful sibling judgments are cached even if another
fails; the cursor stops at unfinished work for safe resumption. Requests do not retry
automatically and stop starting new work after a 30-second audit deadline; existing
manager initialization/indexing may finish later. Judgments are cached in the
curation database by content, source kind, model and question version. A rescan from
the beginning reuses cached results, including after corpus/index changes. Changes
behind a page cursor are picked up on the next rescan.

Suspect chunks become `quality_review` tasks in `memory_list_maintenance_tasks`.
The audit returns page-local groups by configured source and suspected issue,
with up to three examples each, not a claim that a whole cluster is defective.
Findings include source references, bounded previews, probabilities and content
fingerprints. Reviewed tasks are not reopened for unchanged content. The curator
inspects the original source and ingestion path, proposes or performs authorized
repairs, and verifies the resulting source/index before resolving with a required
note. Prefer repairing a common extractor or inclusion rule over many symptoms;
never manually edit generated session projections. Thresholds need evaluation on
your data; model probability is not proof of a defect.

## Memory analysis

Analysis is opt-in. Core indexing, `memory_search`, and `memory_get` need only
Unblock Memory and its automatically installed QMD dependency. To enable
clustering, install the public
[`unblock-cluster`](https://github.com/unblocklabs-ai/unblock-cluster) worker once
on the same host:

```bash
git clone https://github.com/unblocklabs-ai/unblock-cluster.git
cd unblock-cluster
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements-analysis.txt
```

Set `analysis.executable` to the absolute path of
`bin/unblock-memory-analysis` in that checkout. One worker installation can
serve every agent on the host. The plugin invokes it directly with
`--db <the agent's known index path>`, the plugin's non-skill collection IDs,
and, when requested, a validated `--config-json <clustering options>` payload.
Agents cannot choose a database, executable, collection, shell command, or
arbitrary arguments.

Without the worker, `memory_list_clusters` reports that memory has not been
analyzed and `memory_recluster` reports that analysis is unavailable. Ordinary
memory search and reads continue to work.

The analysis worker reads QMD's existing semantic vectors and writes only
derived results into four namespaced tables in that same `index.sqlite`:

- `memory_analysis_runs`
- `memory_analysis_clusters`
- `memory_analysis_memberships`
- `memory_analysis_duplicate_occurrences`

Unblock Memory exposes:

- `memory_list_clusters` to cheaply list current clusters and report whether the
  retained analysis is stale
- `memory_recluster` to explicitly rebuild clusters when the list is missing or stale
- `memory_fetch_cluster` to return a sorted, paginated selection of QMD chunks
  for a short `clusterId` returned by `memory_list_clusters`

`memory_recluster` optionally accepts UMAP controls (`method`, components,
neighbors, and minimum distance), HDBSCAN controls (minimum cluster size,
minimum samples, selection method and epsilon, and single-cluster behavior),
and a deterministic seed. Omitting them uses the worker's defaults.

`memory_fetch_cluster` accepts `topK` (1–50), a zero-based `offset`, and
`sort`: `representative` (the default), `score_desc`, `score_asc`, `date_desc`,
or `date_asc`. Score is cluster membership probability for normal clusters and
outlier score for noise. Each member reports raw `sourceModifiedAt` separately
from `eventTime` and `eventTimeBasis`. Session start times and dated memory paths
resolve programmatically; reviewed annotations resolve otherwise ambiguous
chunks or whole documents. Date sorting uses resolved event time when available
and the clearly labeled source modification time only as a fallback. Responses
include page totals and the next offset when more members remain.

A chronological cluster read creates a coalesced maintenance proposal only for
returned documents whose event time remains ambiguous; it does not scan the
whole corpus for chores. Persisted exact-duplicate analysis can likewise create
review proposals for non-session Markdown. `memory_list_maintenance_tasks`
returns at most ten tasks, while `memory_update_maintenance_task` can resolve,
defer, or mark one irrelevant and optionally attach a supported event date.
For duplicate proposals, defer confirmed cleanup until the source change is
complete, mark intentional repetition irrelevant, and resolve only completed
work. These tools never edit or delete source Markdown. Duplicate cleanup
remains a reviewed source change outside the maintenance tool, and generated
session projections must never be edited directly.

Member excerpts are capped at 2 KB each and 12 KB across a response; source
aliases are capped at five per member and 50 across a response. These budgets
are shared across the page so every returned member receives a useful excerpt
and at least one source path, including a full 50-member page.

If indexing changes content or vectors, the previous derived analysis is kept
and marked stale. Cluster reads include the analysis timestamp, stale timestamp,
and a hint to call `memory_recluster`; unavailable chunks reduce `availableSize`
without copying canonical text into analysis tables. A no-op sync stays fresh.
A failed rebuild leaves the stale result intact, while a successful rebuild
atomically replaces it. Analysis is never scheduled automatically. If the worker
is absent or fails, `memory_search` and `memory_get` continue to work.

## Curating knowledge

The plugin bundles the `memory-curator` skill for turning useful clusters into
durable knowledge. It becomes available when the plugin is enabled. If the
agent has an explicit skill allowlist, include `memory-curator`.

Keep maintained knowledge outside `memory/**` so each file belongs to only one
corpus. Use stable topic files updated in place:

```text
knowledge/
├── fleet.md
├── people/
│   └── rico.md
└── projects/
    └── unblock-memory.md
```

Knowledge is the agent's maintained, current understanding of its unique world:
facts such as fleet membership, local decisions and preferences, assessments,
and explicit uncertainty that would be expensive to reconstruct from scattered
history. Each claim should carry its own epistemic qualification so it remains
honest when semantic chunking retrieves it alone. Remove stale conclusions
instead of preserving history, changelogs, or `Supersedes` passages in the same
file; raw memory and sessions retain the evidence history.

Public or vendor-owned facts, generic command syntax, and behavior likely to
change with third-party releases should normally be looked up from the current
authoritative source. A local policy or deliberate divergence may belong in
knowledge, but the local decision—not copied generic documentation—is the
durable content.

For a manual run, ask the agent:

```text
Use $memory-curator to review my memory clusters and curate any durable updates.
```

For recurring curation, use an OpenClaw automation with the same thin message:

```text
Use $memory-curator to run the scheduled memory curation cycle.
```

The skill treats a cluster as an incomplete attention signal. It frames the
question raised, uses representative, score, and chronological views as useful,
searches existing knowledge and adjacent corpora, and investigates live systems,
files, documentation, or the web when those are better evidence. It then updates
a stable knowledge topic or correctly writes nothing. Its own writes are indexed
for the next cycle; it does not recluster recursively in the same run.

Existing `unblock-qmd` indexes are derived caches and may be left in place;
Unblock Memory rebuilds its own index from configured corpora.
