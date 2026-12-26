# Harness

A *harness* is whatever owns the tool loop around a model call. arbitra's default is the
canonical harness. One native adapter (Claude Code, headless) implements the same port for
the Testing writer only; see [Native harness adapters](#native-harness-adapters).

## Why the canonical harness exists

Independent discovery only means something if every auditor ran under identical conditions.
If auditor A runs inside a vendor CLI that silently reads project instruction files,
carries session memory, spawns subagents and manages its own context window, while auditor
B runs a plain API call, then a disagreement between them is not evidence about the
repository. It is evidence about the harnesses.

So round-zero discovery runs under one harness, with everything that could differentiate
the two switched off.

## `ROUND_ZERO_POLICY`

`packages/harness/src/profile.ts`:

```text
projectInstructions: "disabled"
network:             "none"
memory:              "none"
subagents:           false
advisor:             false
```

`assertRoundZeroPolicy` throws `ROUND_ZERO_POLICY_VIOLATION` if a profile relaxes any of
those, or if it grants `writeFiles`, `skills` or `subagents`. It is a runtime assertion, not
a convention.

Bounded advisors ([Task IR](task-ir.md#advisors)) exist only outside discovery. The advisor
runtime and `ModelActivities` both reject advisor calls for round zero or a discovery
activity, and an advisor call can never be a tool-bearing harness turn.

Project instruction files — `CLAUDE.md`, `AGENTS.md`, `GEMINI.md` — may be **inspected as
repository evidence**. They never become higher-priority instructions during an audit. That
distinction is enforced upstream by the trust and framing rules in
[`security.md`](security.md), and downstream by disabling project instructions here.

## `CANONICAL_HARNESS_PROFILE`

```text
id: "arbitra-canonical"   version: "1.0.0"   kind: "canonical"

readFiles                true      writeFiles               false
shell                    false     skills                   false
hooks                    false     mcp                      false
subagents                false     sandbox                  false
resumableSessions        false     structuredEvents         true
enforcesExternalPolicy   true      managesContextInternally false
reportsUsage             true
```

Read-only, no shell, no extensions, and — critically — it does **not** manage context
internally. `assertHarnessCompatible` throws `AUDIT_INTERNAL_CONTEXT_FORBIDDEN` for any
audit-mode profile that does, because a harness that decides for itself what the model sees
would undo the context each stage's executor gives it.

`assertHarnessCompatible` also enforces declared requirements: a mode that requires
`structuredEvents`, `enforcesExternalPolicy` or `reportsUsage` fails with
`HARNESS_CAPABILITY_REQUIRED:<capability>` against a profile that lacks it. Compatibility is
explicit and versioned — never inferred from protocol shape, and never assumed because a
model and a harness share a vendor.

## The adapter port

`packages/harness/src/adapter.ts` defines the boundary in terms the orchestrator owns
rather than any vendor's SDK:

```text
HarnessPrompt          text + hash
HarnessNode            id, modelId, maximumOutputTokens, maxToolTurns, announceToolTurns
HarnessToolDefinition  name, description, inputSchema
HarnessToolRuntime     invoke(name, args, context)
HarnessToolContext     protect(), moduleForPath(), riskSurfacesForPath(), byte caps
HarnessToolResult      ok, summary, content, artifact, truncated, trust: "untrusted"
HarnessModelRequest    messages, tools, maximumOutputTokens
HarnessModelResponse   text, toolCalls, refusal, usage
HarnessProviderRuntime invoke(request, { nodeId, turn, promptHash, signal })
HarnessRunPolicy       mode, round, requirements, signal, toolContext
```

Two details carry weight. `HarnessToolResult.trust` is the literal `"untrusted"` — a tool
result cannot be constructed as trusted. And `HarnessToolContext.protect` is the framing
hook, so untrusted content is wrapped at the point it enters the loop rather than
remembered about later.

`packages/harness/src/canonical/adapter.ts` (`CanonicalHarnessAdapter`) is the canonical
implementation. It owns the bounded tool loop: `maxToolTurns` and `toolLoopLimit` are
enforced, and `AbortSignal` makes cancellation real rather than advisory. Tools run in at most
`maxToolTurns` turns; a tool call asked for after those is not run but answered with
`TOOL_TURN_LIMIT_REACHED`, and the model gets one more turn to answer from what it has read.
A model that asks for tools even then fails with `HARNESS_TOOL_LOOP_LIMIT`, which the runtime
treats as a rejected reply: a stage that can go on without that one answer (discovery,
verification, the critique check) records the gap rather than failing the run.

The CLI/server model Audit composes this adapter in `packages/runtime/src/model-harness.ts`.
Each model turn is a durable activity. Snapshot tools expose list, read, literal search
and stat operations; artifact reads are restricted to outputs from the current activity.
They provide no shell, writes or live repository access. Tool results preserve errors,
truncation and artifact references. Run artifacts retain compiled prompts, harness events
and inspection footprints.

## Context and output capacity

Every model stage is admitted against a bounded budget before any spend. The input budget
is 80% of `min(modelExecution.maximumContextTokens ?? 128000, profile.limits.contextTokens)`,
measured as a conservative UTF-8 byte estimate of the compiled prompt, tool definitions and
the model's full output reserve. Output capacity is
`min(maximumOutputTokens, profile.limits.maxOutputTokens)`, per model: every call to a model
asks for that model's capacity (`outputCeiling`), so `maximumOutputTokens` can be set to the
largest model's limit and a smaller model is held to its own. Both are computed by
`stageBudget` in `packages/runtime/src/context-budget.ts`. A discovery unit is the exception: from
production-audit 2.2.0 its size reserves what discovery writes (72,000 tokens, or
`discoveryOutputReserveTokens`), while its call still asks for the whole ceiling
([provider model](provider-model.md#budget-scheduling-and-continuation)).

Source files are always optional context: `allocateModelContext` keeps every decision and
evidence record whole and excerpts or omits repository files (recording `contextCoverage`),
which the model can still read through read-only snapshot tools. Mandatory records are never
truncated. When they do not fit, the stage is recomposed:

- **Batched records with global indexes.** Each batch carries complete records plus an
  index of every other record identity and relationship. Merged results are validated for
  exact coverage (every record decided exactly once).
- **Pair coverage, on request.** With `review.crossBatchMergeChecks` (peer review) or
  `review.criticPairChecks` (the Audit critic), and always for Feature plans, record batches
  are followed by pair checks that cover every pair separated by the partition. Without them
  each record is still read whole in its own batch with the global index. Pairs are packed (`peerReviewBatches` for peer review,
  `criticContextParts` for the critic): each packed call holds as many records as fit and
  lists the pairs it covers, so every pair is checked exactly once in far fewer calls. A
  revised plan once needed 152 one-pair critic checks; packing covers the same pairs in 6.
  Peer review once asked one reviewer for 1,140 one-pair calls over 68 candidates in two
  batches; packed, the same pairs take a handful. A packed peer check may return several
  merges, each over candidates joined by a listed pair, and none sharing a candidate. When two complete records
  cannot share a context, one stays complete and the other is read as exact consecutive
  segments of its canonical JSON (`segmentText`, at most 16 segments); concatenating the
  segments restores the record byte-for-byte.
- **One global planner.** `planWithContext` reads complete records in brief batches, owns a
  single global outline (validation, decomposition, dependencies, requirement links), then
  expands each task against its complete original records. Audit plans trace accepted issues;
  Feature and Testing plans trace requirement IDs (`PlannerRecordSet`,
  `requirement-records.ts`).
- **Revision in parts.** A plan too large for one revision call is revised by calls that each
  read the tasks their critique items name, in full, with an index of every task and the open
  questions, validation and issues of those tasks only, and write the tasks they change and what
  they add (`planRevisionPatchSchema`). Items on the same tasks share a call within an output
  budget; calls on disjoint tasks run side by side in rounds and are applied in order, with
  mode-specific traceability (`reviseWithContext`).
- **Exact line windows.** Discovery reads a file larger than the whole budget as windows of
  original line numbers with a 20-line overlap; evidence is validated against the whole file.
- **Smaller discovery units after an output limit.** A discovery call that stops at the output
  ceiling is replaced by smaller units over the same source. A scope of several files is packed
  module-first into scopes of at most half its bytes; one file or window is halved by lines with
  the same overlap. Each smaller unit is a durable activity of its own, so the split is the same
  after a restart. `discovery-scopes-<auditor>` lists every split (`outputLimitSplits`), and
  coverage carries `discovery_output_limit_split`.
- **Smaller discovery units after the time limit** (October 25, 2026). A discovery call that
  runs past `timeoutMs` is not sent again whole: the provider runtime returns it
  (`ProviderTimeLimitError`), the harness records a durable `model-time-limit-*` marker and
  throws `MODEL_TIME_LIMIT_REACHED:<activityId>`, and the unit is split as one that stopped at the
  output ceiling. A call's time is its output, thinking included, at its model's rate (veritra:
  9 ms a token for Opus 5.5, 35 for GPT-6.1 Sol), so a part takes about half as long; the 8 of
  212 veritra calls that ran past 15 minutes held no more source than calls that finished, so
  size alone does not foretell them. The parts are sent again as before if they run past the limit
  too, so a provider that is slow for every call costs one split. A unit of one line, and an
  injection follow-up, keep the provider's retries. `discovery-scopes-<auditor>` lists the splits
  (`timeLimitSplits`), and coverage carries `discovery_time_limit_split`.
- **A discovery unit whose call fails is a gap** (October 27, 2026). A unit, or an injection
  follow-up, whose call fails after the provider's retries for a cause in that call alone is left
  unexamined for that auditor (`provider_failed`, limitation `discovery_provider_failed` or
  `injection_follow_up_provider_failed`), and the auditor goes on; observed live (agy 1.4.7), one
  unit's `CLI_MODEL_CALL_FAILED` had left 27 units unsent. One whose CLI used its own agent tools
  on every attempt is a rejected reply (`CLI_AGENT_TOOL_USE_FORBIDDEN`, read from
  `ProviderInvocationFailure.transportCode`), split as one. Account-wide and systemic failures,
  three failed units in a row, and an auditor none of whose units answered still fail its
  discovery, and the gaps of a discovery that failed are not recorded, so a resume sends them again
  ([provider model](provider-model.md)).
- **Discovery reads beyond its unit** (production-audit 2.0.0, October 25, 2026). A unit audits
  its own files, and its tools read the whole snapshot with the same redaction and framing.
  Reads of other files share 64 KiB a call (`DISCOVERY_READ_BEYOND_UNIT_BYTES`): a read is cut at
  whole lines to what is left, then refused with `READ_BUDGET_SPENT`, within the tool-turn limit
  and the activity's byte budget. Every unit carries `repositoryIndex`, each file with its line
  count and exported or top-level symbols, at most 16 KiB and a quarter of the unit's budget,
  ahead of its files and under a source label that names no unit, so all units of a run share it
  as a cached prefix. The prompt asks the model to read callers, callees and the other side of a
  boundary before concluding, and not to report a limitation a read would remove. A finding may
  cite the lines its reads delivered from another file: validation checks them against the
  snapshot like the unit's own, and refuses lines of another file the unit never read
  (`evidence_outside_exposure`). Each unit's `discovery-validation-*` records `readBeyondUnit`
  (files, line ranges, bytes, refused reads, findings citing them), the auditor's summary
  `readsBeyondUnits`. A run pinned to an earlier production-audit does not resume an unfinished
  discovery (`DISCOVERY_PROTOCOL_RETIRED`); its stored results stay readable.
- **Discovery reads by name** (production-audit 2.1.0, November 1, 2026). A unit is offered
  `repo_symbol` (`repo.symbol`), which takes up to 8 names and returns each definition with its
  whole body and the lines that use it, from an index built once from the snapshot with line
  patterns in pure JavaScript (`packages/tools/src/repo/symbol-index.ts`: TypeScript and
  JavaScript, Elixir, Ruby, Go, Python, Rust, Java, Dart and their relatives, the C family; a name
  of any other language gets its uses, and text that is no name the literal search). `repo_search`
  returns each hit with 2 lines of context unless `contextLines` (0 to 5) says otherwise; after
  40 hits, locations only. Both number their lines (`12:` a hit or a body, `12-` context) and
  stay within one result by leaving out whole blocks, each named by where it is, so neither is ever
  cut in the middle. They go through the same redaction, framing and byte budget as a read: lines
  of another file are charged to `DISCOVERY_READ_BEYOND_UNIT_BYTES` and recorded as reads, so a
  finding may cite them and an incremental run compares their files. Lines of the source the unit
  already holds are named, not sent again; a block the budget cannot hold is named too. Reads by
  line range and the 32 KiB limit of one result, with where to read on, are as they were.
- **Fewer turns.** From 2.1.0 the prompt asks for all independent lookups in one reply, and the
  last tool result of each turn ends with `toolTurnsLeft` (`HarnessNode.announceToolTurns`): only
  there, so all that was sent before stays byte for byte as it was. A unit's tool turns follow the
  run's depth (`DISCOVERY_TOOL_TURNS`): deep keeps its profile's 8, balanced has 6, cheap and fast 5.
  Each unit's `discovery-validation-*` records `toolUse` (turns, tool calls by tool, names looked up,
  whether it asked past its last turn), the auditor's summary `toolUseOfUnits`.
- **The shared prefix of discovery** (2.1.0). Each unit's prompt is byte for byte the same through
  the repository index. Claude Code takes the prompt as one block, and a provider's cache is read at
  the boundaries of blocks, so that prefix was never read: the social web app's 302 first calls of Opus read
  nothing from the cache. On Claude Code the locked layer (protocol, output schema, tools) now goes in
  the system prompt, which has a boundary of its own. No unit waits for another: the shared part is
  worth about $0.02 a finder against about 40 seconds. The index stays in the user's message: it is
  text from the repository, which has no authority in a system prompt. Through Anthropic's API, from
  November 21, 2026, the user's message is sent as two blocks, the first through the index and
  marked for the cache (`sharedInput`, `sharedStartOf`); the text is unchanged, so no version moves.
- **Units sized by what discovery writes** (production-audit 2.2.0, December 11, 2026). A unit's size
  reserved its model's whole output ceiling, so Opus 5.5 (128,000) had smaller units than GPT Sol
  (64,000): 162 against 96 on a property-management app. It now reserves 72,000 tokens, from what
  the recorded calls of three runs wrote, or the model's ceiling when that is lower, and the run's
  `discoveryOutputReserveTokens` when set. The prompt's text is 2.1.0's; a run pinned to 2.1.0 or
  2.0.0 keeps the earlier size and so the units it recorded (`discovery-unit-sizing.test.ts`). The
  measurements and what happens to a call that writes more are in the
  [provider model](provider-model.md#budget-scheduling-and-continuation).
- A run pinned to production-audit 2.0.0 sends what it always sent, tools, prompt and tool turns, so it
  resumes and replays as it was; `discovery-reading.test.ts` holds it to the hash of its requests.
- **The variant search reads the same way.** Its tools read the files its issues cite freely and
  any other file within the same 64 KiB a call, and what it proposes is validated as a discovery
  unit's findings are (`groundFindings`): it may cite only what it was given or read
  ([variant search](workflows.md#variant-search)).

Output capacity is handled twice. Before spend, stages that emit one decision per record cap
batch sizes with `OUTPUT_TOKENS_PER_RECORD` (peer review 160, critic 60, planner brief 900,
planner plan 1,400 and planner outline 1,200 per issue, Testing selection 120, Feature review
150, Testing risk 250 per path, requirements record 200, Feature exploration 300, clustering
pair 300 tokens per record). After spend, every transport
maps a provider stop at the output ceiling (`max_tokens`, `incomplete/max_output_tokens`,
`length`, `MAX_TOKENS`) to a non-retryable `OUTPUT_LIMIT` error rather than accepting or
repairing a truncated prefix. `ModelHarness` records a durable `model-output-limit-*` marker
and throws `MODEL_OUTPUT_LIMIT_REACHED:<activityId>`. Staged compositions treat a marked
activity as not fitting and replan (`replanOnOutputLimit`); completed activities are durable
and reused, and a marked activity is never invoked again, including after restart. Discovery
splits a marked unit instead (above). Thinking counts as output on models that cannot switch
it off, so at a high effort a scope that fits the input budget can still reach the ceiling.

Staged activity IDs are derived from record identities, so interrupted stages resume
without repeating completed model work. When the one-call request fits, the original
activity ID, prompt and context artifact are unchanged.

### Oversized-context inventory

| Stage | Before | Now |
|---|---|---|
| Discovery: file larger than budget | Whole file listed in `unexaminedDueToBudget` | Exact line windows; `file_context_split:<path>` limitation |
| Discovery: call stops at the output ceiling | `MODEL_OUTPUT_LIMIT_REACHED:<auditor>/<scope>/discovery`; every resume failed at the same call | Smaller scopes, then line windows, over the same source; `discovery_output_limit_split` limitation |
| Discovery: call runs past the time limit | Sent again whole, from nothing, up to `maximumRetries` times; then the run failed | Split once as at the output ceiling; `discovery_time_limit_split` limitation |
| Audit peer review: candidate pair too large | `PEER_PAIR_CONTEXT_LIMIT_EXCEEDED` | Segmented pair check; merges from segments of one pair deduplicated |
| Audit critic: record pair too large | `PEER_PAIR_CONTEXT_LIMIT_EXCEEDED` | Segmented pair check |
| Audit peer/critic/planner/revision output | Truncation reported as malformed JSON | Per-record output batching, truncation detection, durable replanning |
| Feature targeted review | Single call; `MODEL_REQUIRED_CONTEXT_LIMIT_EXCEEDED` | Per-reviewer requirement batches merged into one validated review |
| Feature planner | Single call; `MODEL_REQUIRED_CONTEXT_LIMIT_EXCEEDED` | Staged brief/outline/expansion over requirement records |
| Feature critic and re-review | Single call; `MODEL_REQUIRED_CONTEXT_LIMIT_EXCEEDED` | Partitioned critic over tasks, validations, requirements and exploration surfaces |
| Feature plan revision | Single call; `MODEL_REQUIRED_CONTEXT_LIMIT_EXCEEDED` | Atomic per-critique patches with scoped requirement records |
| Testing gap selection | `TESTING_SELECTION_CONTEXT_EXCEEDED` | Candidate batches with global candidate/surface indexes |
| Testing planner | Single call; `MODEL_REQUIRED_CONTEXT_LIMIT_EXCEEDED` | Staged brief/outline/expansion over selected-gap records |
| Global planner outline (all modes) | `PLANNER_GLOBAL_CONTEXT_LIMIT_EXCEEDED` | Hierarchical outline: section outlines, one header pass, cross-section link passes, scoped expansions |
| Feature requirements draft output | `MODEL_OUTPUT_LIMIT_REACHED:feature/requirements` | Durable requirement index, then complete record batches |
| Feature exploration | Single call; `MODEL_REQUIRED_CONTEXT_LIMIT_EXCEEDED` | Requirement-record batches merged by surface identity |
| Testing risk analysis | Single call; `MODEL_REQUIRED_CONTEXT_LIMIT_EXCEEDED` | Path partitions with complete files, merged verbatim |

How the four newer paths compose:

- **Hierarchical outline.** When `planner/outline` cannot fit (input or output), briefs are
  grouped into `planner/outline/section/<ids>` requests over disjoint record groups. Each section
  is a `plannerOutlineSchema` outline with local `TASK`/`VAL` IDs that addresses, validates and
  links only its own records and keeps each supplied brief question verbatim. Sections that break
  scope, references or questions are rejected. The merge renumbers IDs globally and scopes new
  question IDs to their section. One `planner/outline/header` pass writes the plan header; section
  strategies and concerns are kept alongside it. `planner/outline/links` passes add cross-section
  dependencies: one pass over all sections when they fit, otherwise one pass per section pair so
  every pair is checked. The merged outline then goes through the usual traceability, cycle and
  question checks. If the full outline does not fit a task expansion, that expansion reads a
  scoped outline: the task's dependency neighbourhood, its validation and links, its section's
  questions, and a complete task index (`planner/expand/<task>/scoped`).
- **Requirements drafting.** If the one-call draft is output-limited, `requirements/index`
  records every requirement ID, kind and scope exclusion. `requirements/records/<ids>` batches,
  sized by `OUTPUT_TOKENS_PER_RECORD.requirementsRecord` (200), then write complete records for
  exactly their indexed IDs. The kinds must match and every ID must be answered exactly once. The
  merged draft follows index order.
- **Exploration.** Assumptions, ambiguities and acceptance records are explored in batches
  (`exploration/batch/<ids>`, 300 output tokens per record). Every batch keeps the request, scope
  exclusions and a complete requirement index. Surfaces with the same ID merge by union of paths,
  risk categories and requirement links. Exact evidence is deduplicated, never dropped, and
  re-validated against the snapshot. Batch metrics merge as upper bounds so routing never
  under-reports risk: migration is OR, breadth and testing complexity are summed, and the
  sensitive-surface count is summed and capped at the surface count.
- **Risk analysis.** Source and test paths are partitioned in path order, 250 output tokens per
  path (`testing/risk/<fingerprint>/batch-<paths>`). A multi-path partition must carry every
  assigned file whole. A single path larger than the budget is admitted alone with excerpted
  source and read-only tools. Each partition sees its scoped inventory and global counts, and may
  claim only its own paths as reviewed. Surfaces, evidence, reviewed paths and limitations merge
  verbatim. A surface ID repeated in another partition gets a `<id>@<partition digest>` suffix
  instead of being merged. Gap-selection batches now scope source-path lists to their own
  surfaces, so a large inventory no longer blocks selection.

### Remaining explicit limits

These fail explicitly and name the record or stage. None is resolved by silent omission.

**Required input.** The byte estimate counts one token a byte. For calls after discovery a run
can set another rate, `estimatedBytesPerToken` (1 to 4; the shipped model-backed audits and Features set 2,
see [one pass per review stage](provider-model.md#one-pass-per-review-stage)). One byte a
token is about twice what providers count (prompts measured 1.9 to 2.4 bytes a token). That
keeps calls small, but a unit that cannot be made smaller and is a few percent over would fail
a run the provider could have read. So in the audit pipeline, before one of the limits below
is raised, the stage is tried as required input: first with its unresolved peer operations in
outline (which candidates each one ties together), then with no optional source at two bytes a
token, or the run's own rate if higher (`REQUIRED_INPUT_BYTES_PER_TOKEN`), with the same 80%
margin and output reserve. The call's
context record says so (`peerOperationsInOutline`, `admittedAsRequiredInput`), and its tool
history and the provider pool count it at the same rate. Grouping still uses the byte estimate, so
every call that fits is sized as before. This covers a peer candidate or critic record reviewed
alone, planner briefs, sections, headers, links and task expansions, revision items, and
verification questions (a question that still cannot be sent is not asked).

**Output ceiling on a unit that cannot be split.** One critique item, and one planner task,
cannot be asked for in smaller parts. When the call for one stops at the model's output ceiling,
the run goes on and the plan says what is missing:

- A revision item: the plan keeps its tasks, the item's resolution says it was not revised, a
  blocking question `revision-<round>.<call>/not-revised/<item>` names it, and
  `planner-revision-composition` lists it under `notRevisedCritiqueItemIds`. Without a recheck,
  the item fails the gate until the operator answers that question. A call's patch that
  is valid on its own but cannot be joined with an earlier call of its round (a dependency
  cycle across both) leaves its items open the same way.
- A task expansion: it is asked for once more in its scoped form. If that stops at the ceiling
  too, the task keeps its outline (goal, scope, routing, dependencies, validation links) with
  empty guidance, a blocking question `expansion-<task>/not-expanded` names it, and
  `planner-composition` lists it under `notExpandedTaskIds`.

The critic then reviews the plan with those items open.

Irreducible with the current record model (a single mandatory unit exceeds the budget, and in the
audit pipeline also the rate for required input):

- `PEER_CANDIDATE_CONTEXT_LIMIT_EXCEEDED:<id>`: one complete peer candidate or critic record
  plus its global index does not fit. `PEER_PAIR_CONTEXT_LIMIT_EXCEEDED:<a>:<b>`: even 16
  segments of one record cannot share a context with the other complete record.
- `PLANNER_ISSUE_CONTEXT_LIMIT_EXCEEDED:<id>` and `PLANNER_TASK_CONTEXT_LIMIT_EXCEEDED:<task>`:
  one complete issue/requirement record, or one task expansion with its records and the global
  outline, does not fit. `PLANNER_REVISION_ITEM_CONTEXT_LIMIT_EXCEEDED:<critique>`: likewise
  for one critique item with the tasks it names.
- `TESTING_SELECTION_CANDIDATE_CONTEXT_EXCEEDED:<gap>`, `FEATURE_REVIEW_REQUIREMENT_CONTEXT_EXCEEDED:<id>`:
  one candidate or requirement with its grounded context does not fit.
- `PLANNER_OUTLINE_RECORD_CONTEXT_LIMIT_EXCEEDED:<id>`: one brief plus the outline context does
  not fit a section. `PLANNER_OUTLINE_SECTION_PAIR_CONTEXT_LIMIT_EXCEEDED:<a>:<b>`: the task
  outlines of two sections cannot share one link pass. `PLANNER_OUTLINE_HEADER_CONTEXT_LIMIT_EXCEEDED`:
  the compact section headers (titles, strategies, concerns and task titles) do not fit one
  header pass.
- `FEATURE_REQUIREMENTS_RECORD_CONTEXT_EXCEEDED:<id>`, `FEATURE_EXPLORATION_REQUIREMENT_CONTEXT_EXCEEDED:<id>`
  and `TESTING_RISK_PATH_CONTEXT_EXCEEDED:<path>`: one requirement record or path does not fit
  with the stage's global context (request, index or scoped inventory).
- `FEATURE_REQUEST_CONTEXT_LIMIT_EXCEEDED`: the feature request itself does not fit one context.
  The request is mandatory global context in every Feature stage (requirements, review,
  exploration, planning, criticism), so splitting it for drafting alone would not let the run
  finish. If the requirements index itself is output-limited
  (`MODEL_OUTPUT_LIMIT_REACHED:feature/requirements/requirements/index`), the IDs and titles of
  all requirements do not fit one response. Both fail explicitly.
- `MODEL_OUTPUT_CAPACITY_INSUFFICIENT:<stage>`: output capacity is below the reserve for one
  record. `MODEL_OUTPUT_LIMIT_REACHED:<activityId>`: one record's output exceeded the ceiling.
  For discovery that record is a single source line: larger units are split first.
- Discovery lines longer than the whole budget are reported as `unexaminedDueToBudget:
  <path>:<line>` with the `lines_exceed_discovery_context_budget` limitation.

Not yet staged (single mandatory global context):

- Feature requirements revision still makes one call. Its mandatory input (contract, blocking
  decisions and exploration) must fit, and its structured output must fit one response. It fails
  with `MODEL_REQUIRED_CONTEXT_LIMIT_EXCEEDED` or `MODEL_OUTPUT_LIMIT_REACHED:<activityId>`.
- Audit targeted verification and conflict resolution make one call per candidate or conflict;
  their mandatory records must fit. Semantic clustering takes its pairs together
  (`semantic-clustering/pairs-<hash>`): each finding is listed once, each pair names its two
  findings, and the reply must decide every listed pair exactly once. A call that does not fit
  or stops at the output ceiling is halved. One call per pair, each with the whole repository
  attached, was once 57% of a single-auditor run's tokens.
- Tool-history archival (`MODEL_HISTORY_REFERENCE_LIMIT_EXCEEDED`) requires the initial
  prompt and one archive reference to fit.
- Snapshot policy limits (`REPOSITORY_FILE_TOO_LARGE`, 512 KiB per file;
  `REPOSITORY_FILE_LIMIT_EXCEEDED`) and provider admission limits
  (`MODEL_CONTEXT_LIMIT_EXCEEDED`, `MODEL_OUTPUT_LIMIT_EXCEEDED`,
  `REQUEST_EXCEEDS_PROVIDER_TPM`) are configuration bounds, not composition failures.
- Guarded Testing execution writers keep their own bounded tool contexts.

Actions: raise `maximumContextTokens` or the profile's `contextTokens` when a single record
or outline index (section, header or section pair) does not fit, raise `maximumOutputTokens`
for output-capacity failures, or
narrow the source scope. Overlapping discovery windows may report one defect twice;
deterministic clustering merges findings with the same path, overlapping lines and matching
category, and any other duplicate remains visible rather than being dropped. Output reserves
are conservative estimates, not measured token counts. The staged Feature and Testing paths
are covered by injected-provider fixtures; live-provider behavior at real context limits
is deferred to the [paid-API bundle](completion-plan.md#deferred-the-paid-api-bundle) (P08).

## Model × harness

Model and harness are independently selectable where compatibility is known. A model does
not have to use its vendor's harness, and the canonical harness is the default for every
mode. `harness.mode` in the run configuration selects `canonical` or `native`.
`harness.profileId` is accepted but not read: the stage fixes the canonical profile
(`arbitra-canonical`, or `arbitra-canonical-testing-writer` for Testing writers).

## Native harness adapters

`harness.mode: "native"` delegates **only the stages listed in the support matrix** to a
native harness. Every other stage keeps running canonical, explicitly. Configuration,
host setup and diagnostics are in [setup.md](setup.md#native-mode).

### Support matrix

`packages/harness/src/native/support.ts` (`NATIVE_HARNESS_SUPPORT`):

| Harness | Versions | Stages | Status | Executable | Credential |
|---|---|---|---|---|---|
| `claude-code` (headless `claude -p --output-format stream-json`) | `>=2.0.0 <3.0.0` | `testing-writer` | `conformance_verified` (2.1.283, host login) | `ARBITRA_CLAUDE_CODE_EXECUTABLE` (host env, absolute path) | `apiKeyEnvVar` → `ANTHROPIC_API_KEY` (`api_key`) or `CLAUDE_CODE_OAUTH_TOKEN` (`oauth_token`); host login, no variable (`subscription_login`, `>=2.1.0`) |

`declared_unverified` would mean the adapter is tested only against a scripted stand-in
process that emits the documented event stream (`native/stand-in.ts`).
`conformance_verified` means the opt-in conformance test
(`packages/runtime/test/native-harness.conformance.test.ts`, which runs only with
`ARBITRA_NATIVE_HARNESS_CONFORMANCE=1`; a skipped run does not count) has passed against
the actual CLI: Claude Code 2.1.283 with `subscription_login` ([evidence](qa/p12/README.md)).
The `api_key` and `oauth_token` kinds share the event translation but run with an isolated home and a credential variable; they have not been run live.
Anything not in the matrix is refused before a run exists: Audit
(`NATIVE_HARNESS_DISCOVERY_FORBIDDEN`), Feature and planning-only Testing
(`NATIVE_HARNESS_MODE_UNSUPPORTED`), other harnesses, stages or versions
(`NATIVE_HARNESS_UNSUPPORTED`, `NATIVE_HARNESS_STAGE_UNSUPPORTED`,
`NATIVE_HARNESS_VERSION_UNSUPPORTED` from the pre-run `--version` probe, and
`NATIVE_HARNESS_SUBSCRIPTION_LOGIN_VERSION_UNSUPPORTED` below 2.1.0 for the host login), and any tool that
cannot be bounded (`NATIVE_HARNESS_TOOL_UNENFORCEABLE`: shell, network, subagent, MCP or
unknown tools). Permitted tools are Read, Glob, Grep, LS, Edit, MultiEdit, Write and
NotebookEdit; the default grant is Read, Glob, Grep, Edit and Write.

The native profile (`native:claude-code`) declares `managesContextInternally: true` and
`writeFiles: true`, so the port itself rejects it for Audit (`AUDIT_INTERNAL_CONTEXT_FORBIDDEN`)
and round zero (`ROUND_ZERO_POLICY_VIOLATION`). Canonical independent discovery keeps its
strict baseline unchanged.

### Translation layer

`packages/harness/src/native/claude-code/translation.ts` holds every Claude Code-specific
assumption — flags, environment variables, `--version` format, stream-json event shapes,
usage buckets, tool names and the host-login flags — as numbered checkpoints A1–A9. The
conformance run confirmed them (`verified: true`). The adapter (`claude-code/adapter.ts`) maps the stream to the shared
`HarnessEvent`s: `harness_started` (session and reported model), `model_turn_started` /
`model_turn_completed` per assistant message, `tool_call` / `tool_result` (results are
`trust: "untrusted"` and framed), and `completed` with the harness-reported total usage.
Invalid JSON or a known event with the wrong shape is `NATIVE_HARNESS_MALFORMED_EVENT`;
unknown event types are ignored.

### Shape of a native run

The native CLI is an activity under the existing Testing writer node, not a second
orchestrator: `arbitra → Testing writer activity → claude -p → model`. For each attempt,
`nativeTestingWriter` (`packages/runtime/src/native-testing-writer.ts`):

1. Validates the matrix, stage, tools, writer model provider and lease (harness control
   paths such as `CLAUDE.md`, `.claude/` and `.mcp.json` can never be leased).
2. Pins its input (redacted snapshot, omitting harness control files) and probes the
   executable's version.
3. Reserves `maximumTokensPerRun` against the shared run token budget, then durably records
   the dispatch and its scratch directory **before** launching anything.
4. Runs the CLI in a fresh scratch copy under the system temp directory — never the Testing
   worktree or the source checkout — with a sanitized environment (PATH, a scratch
   `HOME`/`CLAUDE_CONFIG_DIR`/`TMPDIR`, non-essential traffic disabled, and the one
   configured credential). With `credentialKind: "subscription_login"` no credential is
   passed: the CLI uses the host's own login through the host `HOME`, `USER`/`LOGNAME`
   (and `CLAUDE_CONFIG_DIR` when set), with a scratch `TMPDIR`, and host settings, memory,
   skills, plugins, hooks and MCP switched off by `--setting-sources ""`, `--safe-mode`, an
   empty `--mcp-config`, `--no-session-persistence` and `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`.
   The prompt goes on stdin. Write tools are allowed only as `Tool(./<leased path>)`.
5. Checks every streamed event: a tool not granted, a tool path outside the scratch copy, a
   write tool targeting a non-leased path, more tool calls than `maximumToolCalls`, more
   turns than `maximumTurns`, streamed usage above `maximumTokensPerRun`, an active MCP
   server, a host login that reports API-key authentication (`NATIVE_HARNESS_API_KEY_IN_USE`,
   before the first request), a subagent message or a malformed event stops the **whole
   process tree**.
   Timeout and cancellation do the same.
6. After the process exits, diffs the scratch copy against its seed. Any change outside the
   lease, any deletion, symlink, non-UTF-8 or oversize file rejects the whole run. Otherwise
   the changes are journaled and admitted only through `TestingWorkspace.write` under the
   task's lease, with stable operation IDs.
7. Removes the scratch directory on every path.

A failed run (crash, timeout, violation, rejected change, cancellation) admits nothing
and returns the limitation `native_harness_failure:<code>`, so verification records the
attempt as `incomplete`; it consumes the attempt and never promotes. Cancellation also
propagates. Independent sandbox verification is unchanged.

### Recovery

The run journal (`native-writer-run-*`) is written before launch. On restart, a run still
marked dispatched is treated as interrupted: its scratch copy is removed
(`recoverNativeWriterResources` also sweeps them before a Testing batch dispatches), nothing
is admitted, and the attempt ends with `NATIVE_HARNESS_INTERRUPTED`. A run that was
collected but not fully admitted is admitted exactly once from its journal without
restarting the CLI. An orphaned CLI process from an abrupt host exit is not killed by
recovery (its PID is not trusted across restarts); it can only write into its deleted
scratch copy.

### Identity, usage and measurement separation

Each run records a model-activity trace with `harnessId: "native:claude-code"`, the probed
CLI version as `harnessVersion`, a policy hash covering the profile, tools, bounds and
translation version, and `transportId: "native:claude-code-stream-json"`. Usage is the
harness-reported total when complete, otherwise `null` (unknown). The budget reservation
stays charged at `maximumTokensPerRun` until measured usage replaces it; partial usage never
lowers it. The harness's own cost figure is kept in the run's event artifact only;
`costUsd` stays `null`.

`packages/harness/src/measurement.ts` classifies any `native:` identity as a native
measurement. Premise scoring refuses native auditors
(`NATIVE_MEASUREMENT_NOT_POOLABLE:premise:…`), evaluation rows carry `measurementClass`, and
the evaluation corpus already refuses to aggregate across harness identities unless grouped.

### Limits of enforcement

The native process runs as the host user without an OS sandbox (`sandbox: false`). Writes
cannot reach the worktree: they are collected from the scratch copy and admitted only
through the lease. Reads are confined by the harness's own permission rules and detected
from tool events; a read outside the scratch copy stops the run, but it is detected after
the tool call is announced, not prevented. Tool arguments other than `file_path`,
`notebook_path` and `path` (for example a Glob `pattern`) are not inspected. Managed
enterprise settings installed on the host still apply to the CLI. With
`subscription_login` the home is the host's own, so host configuration is excluded by the
flags above rather than by an empty home, and the CLI may still update its own state files
there (for example `~/.claude.json`).

Nesting orchestrators is a non-goal either way: the intended shape is
`arbitra → vendor CLI harness → model`, never `arbitra → another orchestration graph →
model`, unless that framework is deliberately integrated as a sub-runtime.
