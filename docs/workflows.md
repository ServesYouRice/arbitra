# Workflows

One workflow engine, three modes. Audit, Feature and Testing are graphs over the same
runner and the same node kinds; there is no second engine.

## The graph model

A workflow is JSON validated by `packages/workflow/src/graph-schema.ts`
(`WORKFLOW_SCHEMA_VERSION`, `validateWorkflow`, `parseWorkflow`, `serialiseWorkflow`).
Validation failures are `Diagnostic` values on a `WorkflowValidationError`, not thrown
strings, so a bad graph reports every problem at once.

`packages/core/src/runner/workflow-runner.ts` executes it, bounded by
`DEFAULT_CONCURRENCY_LIMIT` and resumable from the journal.

### Node kinds

The taxonomy is **closed** at six kinds. It lives in `packages/schemas/src/glyphs.ts` —
in `schemas`, deliberately, because a seventh kind is a change to the shared contract rather
than a UI change. `packages/workflow/src/node-kinds.ts` enforces it.

| Glyph | Kind | Meaning |
|---|---|---|
| ■ | `deterministic` | Application code. No model, no spend, no ambiguity. |
| ◆ | `model` | One model call or a bounded tool loop. The only place tokens are spent. |
| ◇ | `gate` | Deterministic branch. Decides whether more models are worth paying for. |
| ↻ | `loop` | Bounded iteration with an explicit maximum. Never open-ended. |
| ◫ | `human` | Checkpoint requiring an operator decision. |
| ▣ | `subgraph` | Composed, typed sub-workflow. Verification is one of these. |

The same table drives the CLI, the Markdown renderer and the graph view. `pnpm run
design:check` fails if a second copy appears anywhere.

### Edges carry contracts

`packages/workflow/src/edge-contracts.ts` types what crosses an edge: an `InputContract`,
a `PromptContract`, a `ContextContract` and an `OutputContract` with an explicit
`ValidationBehaviour`. The workflow schema validates their shape and a saved graph stores
them, but the runner does not apply them: what a node sees and must return is fixed by its
executor. The [operator-authored graph](#operator-authored-graphs) validator also refuses
an edge that carries model output as system-trusted context (`CONTEXT_TRUST_ESCALATION`).

### Context policy

`packages/workflow/src/context-policy.ts` declares `CONTEXT_MODES` (`none`,
`selected_artifacts`, `summary`, `delta`, `recent_turns`, `full_context`) and
`CONTEXT_TRUST_LEVELS`. Graph edges carry these policies, but no run reads them: each
stage's context is fixed by its executor, and a run configuration's `contextPolicies` only
draws the `CONTEXT_POLICIES_NOT_ENFORCED` warning ([preflight reference](setup.md#preflight-reference)).
Discovery stays independent by construction: an auditor does not receive another auditor's
findings, so agreement between them means something. Weakening that isolation to "help" a
model is how a multi-auditor run quietly becomes a single-auditor run with extra cost.

### Gates and human checkpoints

`packages/core/src/runner/graph-checkpoints.ts` gives every graph the same `gate` and
`human` executors, in Audit, Feature and Testing runs alike. Neither kind passes implicitly.
The shipped presets do not contain these nodes. Graphs registered through the
orchestrator's `graphs` option use them, and so do
[operator-authored graphs](#operator-authored-graphs).

A `gate` node names a deterministic policy in `config.policy`. The built-in `quality_gate`
evaluates the public quality-gate reasons over the artifacts written so far, without the
terminal-state requirement. A composition root can register more policies through
`gatePolicies`; it cannot replace a built-in. A missing policy fails with
`GATE_POLICY_REQUIRED:<node>`, and an unregistered one fails with `UNKNOWN_GATE_POLICY:<node>:<policy>`.
Every evaluation is published as `gate-evaluation-<node>`. A failed evaluation fails
the run before downstream nodes, and the public gate reports `gate_failed:<node>`.

A `human` node needs the run policy `workflow.checkpoints`:

```json
{ "checkpoints": { "mode": "interactive" } }
{ "checkpoints": { "mode": "automatic", "decisions": { "approval": "approve" } } }
```

- **Interactive.** The node persists a pending checkpoint and the run becomes `BLOCKED`.
  The checkpoint's `version` is a hash of the node definition and its inputs. Changed
  inputs create a new version, and earlier decisions no longer apply. The only
  decisions are `approve` and `reject`. The prompt is `config.prompt` or the node label.
- **Automatic.** The node never waits, and it never makes up an approval either. Every human node needs an
  explicit operator-authored decision in `decisions`. Otherwise the run is refused with
  `AUTOMATIC_CHECKPOINT_DECISION_REQUIRED:<node>`. Decisions are recorded as
  `decidedBy: "run_policy"`. Interactive policies cannot preconfigure decisions.

A human node without a policy fails with `CHECKPOINT_POLICY_REQUIRED:<node>`. An unknown mode fails
configuration validation. The same checks run in `estimate` and `start`, and on
resume/replay against the stored definition. They fail before a run is created. The policy is stored with the run
context when the run is created. Later edits to the saved configuration cannot change how
an existing run's checkpoints resolve.

Run status lists each dispatched human node as a `kind: "human"` checkpoint with
`checkpointId` (the node ID), `version`, `status` (`pending`, `approved` or `rejected`),
`prompt`, `decisions`, `mode` and `decidedBy`, plus the run's `checkpointMode`. Respond to the
current version through either interface:

```text
node apps/cli/dist/src/bin.js respond-checkpoint <run-id> <checkpoint-id> <version> approve|reject
POST /runs/:id/checkpoints/:checkpointId   {"version": "<64 hex>", "decision": "approve"}
```

A response requires a blocked, idle run and an interactive policy. An unknown checkpoint
returns 404. A stale version, a second decision for the same version (from any process),
automatic mode or a non-blocked run returns 409. Deciding does not resume the run; call `resume`.
Approval completes the node. Rejection fails the run as a policy outcome: the public
gate reports `checkpoint_rejected:<node>`, and the CLI exits `1`, not `2`. Until an operator decides,
the public gate reports `checkpoint_pending:<node>`, and `run`/`resume`/`status` exit `3`.

**Plan questions.** With an interactive policy, an Audit plan that leaves blocking questions
open waits for answers instead of failing its gate. Observed live: an Audit plan correctly
left "throw or clamp?" open and failed, and nothing could answer it and resume.

- The planner node publishes the plan and blocks at the reserved checkpoint
  `plan-questions`. Run status lists it as `kind: "plan-questions"` with its `version` (a hash
  of the exact plan), `status` (`pending` or `answered`) and the blocking `questions`. Until
  it is answered, the public gate reports `checkpoint_pending:plan-questions` and
  `blocking_plan_questions`.
- From planner protocol 1.1.0 (the Audit default since November 21, 2026; a run pinned at
  1.0.0 is sent the schema it was always sent) every question the plan leaves open carries a
  `suggestion`: the answer the planner recommends, why, and the other answers it weighed. For
  a question that does not block, the recommended answer is the default the plan went ahead on.
- Before the run waits, a model of another vendor than the planner's answers the blocking
  questions on its own, in one call (`answer-check/<version>`, protocol `answer-check`). It is
  shown the answers the planner weighed in alphabetical order under neutral labels, never which
  one is recommended or why, and it gives a label or its own answer, a reason, and the blast
  radius of a wrong answer. The profile is `roles.answerChecker`, else the critic, else the
  second opinion, else a finder, whichever is first of another vendor (the profile's
  `provider`); its effort follows `planner` unless `stageEffort.answerCheck` sets it.
  `workflow.answerCheck: false` switches it off; it is on by default only when the lineup has
  another vendor. It never holds the run: a vendor that is out, limited or failing, or a reply
  that cannot be used, is recorded as `skipped` with the reason, and the run goes on. The result
  is kept per plan version (`answer-check-<version prefix>`), so a resume does not ask again.
- Each question in the checkpoint lists `choices` (the suggestion first, then the others
  weighed, then the other model's own answer when it is none of them), the other model's
  `check` (its answer as a choice, its reason, its blast radius, and whether it `agrees`), and
  `acceptable`: both models proposed the same answer, and neither rates a wrong answer's blast
  radius high. The record's `check` says whether the other model was asked, or why not (`off`,
  `no_other_vendor`, `nothing_to_check`, `skipped`).
- The operator answers every question once, for the current version:

  ```text
  node apps/cli/dist/src/bin.js respond-checkpoint <run-id> plan-questions <version> answers.json
  POST /runs/:id/checkpoints/plan-questions   {"version": "<64 hex>", "answers": [{"questionId": "Q-1", "answer": "Throw a typed error."}, {"questionId": "Q-2", "choice": 1}], "acceptSuggested": true}
  ```

  `answers.json` holds `{"answers": [...], "acceptSuggested": true}`. An answer is written out
  (`answer`) or one of the question's `choices` by index (`choice`). `acceptSuggested` takes
  the suggestion of every question marked `acceptable` that `answers` leaves out; every other
  question is answered one by one, since people shown a wrong suggestion tend to follow it.
  With no model of another vendor, nothing is `acceptable`. In the web app, the run page's
  decision banner lists each question's choices with none chosen in advance, an "Other"
  answer, and "Accept all suggested" for the questions both models answered alike. A missing,
  unknown or repeated question ID, or a choice the question does not list, is refused with
  400. A stale version or a second set of answers for the same version is refused with 409.
- On `resume`, the stored planner activities replay. Exactly one new activity,
  `planner/answers/<version>`, revises the plan with the answers. The runtime, not the
  model, then removes the answered questions. `plan-question-resolutions` records each
  round: the version, the activity and the operator's answers, each with the suggestion, the
  other model's answer and how it was given (`as_suggested`, `chosen_otherwise` or `written`;
  `together` when "accept all suggested" took it). The planner is told only the answers. If
  the revised plan asks new blocking questions, the run waits again under a new version.
- The critic's revision waits at the same checkpoint, in the critic node, when it leaves
  blocking questions: one for each critique item it could not revise, and any a fix needs.
  The answers are applied before a recheck (`review.recheckRevisedPlan`) reads the plan, and
  `plan-revision-question-resolutions` records their rounds. Without a recheck, an item whose
  question the operator answered no longer fails the gate (`blocking_critic_feedback`).
- A revision that cannot fit the planner's context fails with
  `PLAN_QUESTION_REVISION_CONTEXT_EXCEEDED:<version>`. No graph may use `plan-questions`
  as a gate or human node ID (`RESERVED_CHECKPOINT_ID`). Automatic mode and runs without a
  checkpoint policy keep the old behaviour: blocking questions fail the gate. The other model
  still answers the final plan's blocking questions before the handoff.
- The saved plan's `questions.md` lists the questions answered while the plan was written
  (with the suggestion, the other model's answer and how each was answered), the blocking
  questions still open (with the suggestion, the answers weighed, the other model's answer or
  why it was not asked, and which both models agree on), and the questions that do not block,
  each with its default.

### Operator-authored graphs

An operator can edit a graph and save it as a version, then run that version. The graph
uses the shared workflow schema (`packages/workflow/src/graph-schema.ts`), the six node kinds
and the edge and context contracts. It runs through the one shared runner with the Audit
executors. There is no second engine, and nothing generates a graph from a model.

**Versions.** `packages/persistence/src/workflow-graph-store.ts` stores each graph once in
a content-addressed artifact store. The version is the SHA-256 of the graph's canonical JSON.
Each version record holds the parent version, the save time from an injected clock, and the
authorizations the graph needed. It is created once and cannot be replaced. Every read
re-checks the record and the body's content address. Saving an identical graph again returns
the existing version. State lives under `<state>/workflows/`.

**Validation.** The server's validator (`packages/runtime/src/authored-graphs.ts`) decides
every check. Each diagnostic has a stable code and a path:

| Check | Codes |
|---|---|
| Schema, the six kinds, edge and context contract shapes | `SCHEMA`, `INVALID_GRAPH_ID`, `INVALID_NODE_ID` |
| Edges and reachability (`packages/workflow/src/graph-structure.ts`) | `SELF_LOOP`, `DUPLICATE_EDGE`, `EDGE_INTO_ENTRY`, `UNREACHABLE_NODE`, `CONTEXT_TRUST_ESCALATION` (model output carried as system-trusted context) |
| Bounded loops | `UNBOUNDED_CYCLE` rejects any edge cycle, because iteration must be a `loop` node with an explicit `maximum`. `LOOP_BOUND_EXCEEDED` rejects a maximum above 3. At run time, the loop's maximum caps the configuration's consensus rounds. |
| Audit stage contracts | `ENTRY_NOT_DETERMINISTIC`, `UNSUPPORTED_NODE`, `UNKNOWN_MODEL_ROLE` (model nodes are `auditor-<name>`, `planner` or `critic`), `AUDITOR_REQUIRED`, `CONSENSUS_LOOP_REQUIRED`, `VERIFICATION_SUBGRAPH_REQUIRED`, `EDGE_CONTRACT_UNSATISFIED` (each auditor must be upstream of consensus, then verification, then the planner, then the critic) |
| Gates and human checkpoints (P09) | `GATE_POLICY_REQUIRED`, `UNKNOWN_GATE_POLICY`, and, against a configuration, `CHECKPOINT_POLICY_REQUIRED`, `AUTOMATIC_CHECKPOINT_DECISION_REQUIRED`, `UNKNOWN_CHECKPOINT_NODE` |
| Model roles, against a configuration | `MODEL_ROLE_UNAVAILABLE`: an auditor with no profile (or, with no models configured, no scripted auditor), or a planner or critic role not bound in `workflow.modelExecution.roles` |
| Privileged changes | `UNAUTHORIZED_CHANGE` |

Some changes are privileged: control-plane protocol sources (non-empty
`prompt.protocolLayers`, or a node config key `protocol`, `protocols`, `protocolSource(s)`,
`protocolOverride(s)` or `controlPlane`), write authority (`write`, `writes`,
`writeAuthority`, `allowWrites`, `authorization(s)`, `apply`, `applyChanges`), Testing
execution (a node named `execute`, or a `testing`, `testingExecution`, `execution` or
`sandbox` key), and reusing a shipped preset ID. Keys match exactly, ignoring case.
Each category needs its own explicit authorization (`authorize: ["write_authority", …]`).
Without one, the change is rejected. The record keeps only the authorizations the graph uses.
An authorization lets a graph be saved and dispatched. It never gives a run authority it does
not already have: the Audit executors ignore these keys, and write authority still comes
only from a Testing configuration's own execution authorization.

**Dispatch.** A run configuration names one exact version:

```json
{ "mode": "audit", "workflow": { "graph": { "id": "reviewed-audit", "version": "<64 hex>" }, "checkpoints": { "mode": "interactive" } } }
```

`workflow.graph` requires audit mode and cannot be combined with `workflow.preset`. It never
means "latest". `estimate` and `start` load the version and validate it again against the
run's configuration, before any run exists. Failures are preflight configuration
diagnostics (HTTP 400, also listed by `preflight`): `WORKFLOW_GRAPH_VERSION_ABSENT` at `workflow.graph`,
`WORKFLOW_GRAPH_ID_MISMATCH` at `workflow.graph.id`, or each validator code at
`workflow.graph(<id>).<path>`. The run context records `workflowGraph`
(`id`, `version`). The runner's stored definition is the saved graph itself. Resume and Audit
replay re-check that the definition's content address equals the recorded version and that
the version still exists (`RUN_WORKFLOW_GRAPH_MISMATCH`, `WORKFLOW_GRAPH_VERSION_ABSENT`).
A later version of the same graph never changes an existing run. A replay cannot toggle the
critic on a saved graph (`REPLAY_SAVED_GRAPH_IMMUTABLE`). Run status reports
`workflowGraph: { id, version, executedVersion }`.

**Interfaces.**

```text
GET  /workflows                              saved graphs by ID, plus an editable template of each Audit preset
GET  /workflows/:id                          the versions of one graph
GET  /workflows/:id/versions/:version        one immutable version
POST /workflows/validate  {"graph", "configurationId"?, "authorize"?}   diagnostics; writes nothing
POST /workflows           {"graph", "parentVersion"?, "configurationId"?, "authorize"?}

node apps/cli/dist/src/bin.js workflow list | show <id> [version]
node apps/cli/dist/src/bin.js workflow validate <graph.json> [--configuration=<id>] [--authorize=<category,...>]
node apps/cli/dist/src/bin.js workflow save <graph.json> [--parent=<version>] [--configuration=<id>] [--authorize=<category,...>]
```

In the web app, the editor is the **Workflows** page (`?page=workflows`); a run's graph is
read-only, on its Activity tab. The editor starts from a preset template or a saved version.
A preset template opens as a copy under its own ID (`<preset>-copy`, or `-copy-2` and on when that
ID is taken), because the server refuses a saved graph that takes a shipped preset's ID. You can add, remove and connect nodes of the six kinds, and its inspector edits each node
and edge. It shows the server's diagnostics as you edit, checked against the configuration
chosen above it. Undo and redo cover every edit, and saving creates a new version. Unsaved
changes are marked. Leaving the page by a link or the back button, opening another graph or
unloading the page asks first. Every operation works from the keyboard. The shortcuts are
Ctrl/⌘+Z to undo, Ctrl/⌘+Shift+Z or Ctrl+Y to redo, Ctrl/⌘+S to save, and Delete to remove
the selected node or edge. After a save, the editor shows the exact `workflow.graph`
reference for a run configuration, and a link starts a new run that executes that version.
A run's Activity tab shows the saved version it executes, and whether the executed graph
matches it. Browser evidence is in [`docs/qa/p16/`](qa/p16/README.md).

## Audit mode

```text
■ preflight ─┬─ ◆ auditor A ─┐
             ├─ ◆ auditor B ─┼─ ■ validate ─ ■ cluster ─ ■ issue board
             └─ ◆ auditor C ─┘
   ─ ◆ peer review (↻ bounded) ─ ◇ converged? ─ ▣ verification ─ ■ canonical issues
   ─ ◇ variants on? ─ ◆ variant search ─ ▣ verification of variants ─ ■ canonical issues
   ─ ◆ planner ─ ◇ critic on? ─ ◆ critic ─ ■ renderer
```

This is the logical pipeline. The executable `audit-three-finders` graph is preflight, three
auditors, one consensus loop, a verification subgraph and the planner, with the variant search
between verification and the planner when `workflow.variantSearch` is `true`, and the critic
after the planner when `workflow.critic` is `true` ([`graphs.ts`](../packages/runtime/src/graphs.ts));
the other stages run inside those nodes' executors.

**Routing.** No shipped pipeline scores repository complexity or task difficulty: the
preset decides how many auditors run, and the planner writes each task's routing.

**Depth.** `auditDepth` (`deep`, `balanced`, `cheap`) names a preset of models and
efforts: depths differ in nothing else, and every step runs at every depth. New run's Just go
chooses one in code (`apps/web/src/pages/new-run/just-go.ts`): deep when deep's measured tokens
fit every usage window whose size was measured, less what Codex's meter says is used now;
balanced when they would fit an empty window but not what is left; cheap when they would fill a
whole window. Balanced and cheap are not measured, so it never says they fit. New run writes a
depth's models, roles and per-step efforts (`workflow.modelExecution.stageEffort`, in each
vendor's own effort word); the table is in [setup](setup.md#depths-finders-and-the-plan-critic).
Each model call asks for its step's effort, for its profile
(`packages/runtime/src/stage-effort.ts`); a step the configuration leaves out runs at the
depth's level (`deep` `high`, `fast`, the earlier low-effort depth, `low`, otherwise `medium`),
so stored runs ask for what they asked for when they started. Preflight checks each step's
level against the profile it calls (`packages/runtime/src/preflight.ts`). The number of
finders is its own choice (the preset), and so is the plan critic (`workflow.critic`). Depth
does not change how the source is divided: `allocateDiscoveryScopes`
(`packages/runtime/src/discovery-scope.ts`, called from `model-discovery.ts`) packs whole
modules, then whole files, into scopes that fit the discovery budget, and every finder reads
the whole scope at every depth. That departs on purpose from spec §16.4, where depth was how
far the auditors' reading overlapped (decided October 25, 2026).

**Checking by severity.** A critical or high issue is checked by `roles.verifier`, the
strongest checker; one below high by `roles.mediumVerifier` when the run names one (balanced
and cheap check medium issues with Sonnet 5.5), else by the verifier. Questions are grouped
(`verification.maxQuestionsPerCall`, off by default) only with others the same checker answers
whose cited files strongly overlap, and each claim keeps its own answer
([provider model](provider-model.md#budget-scheduling-and-continuation)). `roles.merger`, when set,
decides whether two findings are one issue (cheap merges with Sonnet); otherwise the verifier
does.

**Validation before opinion.** `packages/workflow/src/nodes/validate-findings.ts` rejects a
finding whose evidence range does not exist in the snapshot, before any model is asked
about it. A model cannot argue a finding into existence.

**Planted instructions.** Each `PROMPT_INJECTION` finding an auditor reports gets one
bounded follow-up discovery of the code around it, so the report cannot stand in for the
audit. See [security](security.md#injection-follow-ups).

**Clustering.** `packages/workflow/src/clustering/deterministic.ts` (`structural-v4`) clusters
findings deterministically; `clustering/escalate.ts` sends ambiguous pairs to the bounded
semantic check of a model run and records each decision with its token usage
(`SemanticClusteringDecision`, `recordSplit`), so the cost of the semantic path is measured
rather than assumed. A `PROMPT_INJECTION` report
clusters only with other such reports: it describes repository text aimed at the auditor,
never the defect beside it. Other category differences stay a scored signal, because real
duplicates are filed under different categories. The structural rule never puts two findings
of one answer (one auditor, one scope) in one cluster, directly or through a third finding:
an auditor lists a defect once, so two findings of one answer are two defects however close
they sit. The bounded semantic check is asked about such a pair after the likely pairs of
different answers, and may still establish one root cause. Merges are made strongest first (score,
then shared lines), so the closer of an answer's two findings joins another auditor's report
([P18 record](qa/p18/README.md)). Two findings of different answers that share no line but read
alike (`text-similarity.ts`) are proposed to the semantic check too, never joined by the rule, so
one defect reported in two files can still become one issue.

**Issue board.** `packages/core/src/issue-board/operations.ts` and `projection.ts` build the
board from an append-only operation log. Every Audit stores the log with the run as its
`issue-operations` artifact; a model Audit keeps it in `ModelPeerBoard`
(`packages/runtime/src/model-peer-board.ts`) and also stores it as `board-operations`. The
board is a projection; the log is the truth.

**Consensus.** `packages/workflow/src/consensus/engine.ts` runs bounded rounds under a
`ConsensusPolicy` (`full`, `risk_weighted`, `minimal`; `DEFAULT_CONSENSUS_POLICY`).
Converged issues stop early; disputed issues go another round, to a maximum of three.
Dissent is retained, never discarded — a 2–1 result keeps the losing evidence and its
review denominator.

**Verification.** `packages/workflow/src/nodes/verification/` is a `subgraph`. Its ladder
(`ladder.ts`) tries deterministic methods first — cited lines, symbol or call path, route
and middleware config, dependency path, an allowlisted safe test, a bounded deterministic
check — and only then asks a single model question (`engine.ts`). In a live-model run the
deterministic rungs are placeholders that answer *inconclusive* (`inconclusiveTools` in
`packages/runtime/src/model-pipeline.ts`): only a configured allowlisted test runs, and its
output goes to the model question rather than deciding the claim. Every live claim is
therefore decided by a model; the execution rung was
[dropped on December 11](../WORK-REMAINING.md#dropped-on-december-11). A high-risk, evidence-
backed, location-citing objection escalates an issue here rather than being outvoted. The
number of disputes verification resolves is reported, because that number is what says
whether the stage was worth building.

**Canonical issues.** `packages/workflow/src/nodes/canonical-issues.ts` emits support
count, review denominator, dissent, counter-evidence, coverage, minority findings,
suppression candidates (always empty for now: the detector is
[built, not yet wired](security.md#injection-follow-ups)), unexamined surfaces and recorded
limitations. The planner receives
`accepted` issues and, in a one-auditor run, `verified_single_source` issues: those whose
targeted verification returned `CONFIRMED`. The plan's premise report then carries
`single_source_issues_planned_on_targeted_verification_without_second_auditor`, because no
second auditor checked them. Unverified one-auditor issues stay `single_source` and are
not planned.

**Planner and critic.** `packages/workflow/src/nodes/planner/` produces the Validation
Contract, Task DAG and capability routing (see [`task-ir.md`](task-ir.md)).
`nodes/critic/selection.ts` picks a critic at or above the planner's capability tier and
records `kind: "skipped"` with `reason: "no_available_critic_at_or_above_planner_capability"`
when none qualifies — a skipped critic is a recorded degradation, not a silent absence.
`nodes/revision.ts` revises only on blocking critique. The critic runs only when the
executed graph has a `critic` node, which `workflow.critic: true` adds after any audit graph's
planner (see [Presets](#presets)); it is off by default at every depth. A switched-on critic
reads the plan at every depth: `critic-result` records `switched_on`, and beside it
`critical_issue` or `high_security_issue` when a planned issue would once have required it.
Spec §3.7 and §20.6 made the critic mandatory at depth deep and for those issues; the owner
made it an option on October 25, 2026, because on the scored runs its items were precise (18 of
20 real on nextra) but it caught 1 of the 21 plan errors met when the plan was carried out, and
its revision added errors. The tier rule above (a critic at or above the planner, else skipped
and recorded) still holds when it is on.

### Variant search

`workflow.variantSearch: true` (off by default at every depth, until it is measured) puts a
`variant-search` node, shown as "Searching for variants", between verification and the planner of
any audit graph (`withVariantSearch` in [`graphs.ts`](../packages/runtime/src/graphs.ts), as
`withCritic` adds the critic); a stored run keeps the graph it started with. For each issue
verification confirmed at or above the plan's minimum severity (`planScope.minimumSeverity`), it
looks for the same defect elsewhere in the repository, and the variants verification then
confirms join the issue set (`searchVariants` in
[`model-pipeline.ts`](../packages/runtime/src/model-pipeline.ts), the parts without a model in
[`variant-search.ts`](../packages/runtime/src/variant-search.ts)):

- **Batches.** The confirmed issues of one module (of one file, for a file in none) go together,
  up to six a call (`VARIANT_SEARCH_SEEDS_PER_BATCH`, not measured yet) while the files they cite
  stay within 60,000 characters and the call fits. A call that does not fit, or stops at the output
  ceiling, goes on as two halves. Up to `maximumParallelCalls` calls are in flight.
- **What the searcher reads.** `roles.variantSearcher`, at `stageEffort.variantSearch`, gets each
  issue's claim, findings and cited evidence, the files they cite, the repository index, every
  place the run already reports (`alreadyReported`) and the read-only snapshot tools. These read
  the issues' files freely and any other file up to 65,536 bytes a call, within the scope's
  exclusions and with secrets masked, as discovery's reads are. It is asked for other places with
  the same defect: a sibling handler of the same family, another call to the same callee used the
  same wrong way, the same flag or configuration value read the same wrong way, or copied code. It
  answers in the audit's finding shape, each finding naming its issue in `variantOf` (protocol
  `variant-search` 1.0.0).
- **It only proposes.** Each proposal goes through discovery's evidence validation
  (`groundFindings`: every range in the snapshot and in what the call read, every quotation exact).
  One whose every place beside its issue's own overlaps the places of one existing candidate
  (accepted, rejected, unverified or below the plan) is that candidate again and is dropped;
  `variant-search-duplicates` records it with that candidate's disposition, so a rejected issue is
  not brought back. So is one that restates its issue, or repeats an earlier variant. The rest are
  verified as every candidate is: critical and high by `roles.verifier`, the others by
  `roles.mediumVerifier` when set, with the second opinion before a severe rejection and
  `verification.belowPlanScope` as configured. Nothing tells the verifier a candidate is a variant:
  its ID is named as clustering names any candidate, and `variantOf` is not in the question.
- **What joins.** The variants verification confirms join the canonical issue set with `variantOf`
  (their source findings are `variant-search/<batch>/…`), so the planner plans them and the export
  lists them like any other issue; their consensus is that of a run without review rounds. The issue set records `variant_search_issues_added:N`, and
  `variant_search_batches_unanswered:N` when a batch got no usable answer (declined, still invalid
  after its repairs, or too large even alone); the run goes on either way. The search's own records
  hold the rest: `variant-search` (its counts), `variant-search-batch-<id>`,
  `variant-search-rejection-*`, and `variant-verification-results`, `-operations` and `-metrics`.
- **Resume.** The issue set the search started from (`variant-search-base`), its batches and each
  batch's validated result are stored, so a resumed run does not search a finished batch again and
  never searches its own additions; verification answers are durable activities, as everywhere.
- **Cost.** Every call comes out of the run's token budget and limits. The estimate counts the step
  and says the run searches (`variantSearch: true`), with no figure for it: it is not measured yet.

To measure it on a finished run without running the audit again, build (`pnpm build`) and run
`node tooling/variant-replay/replay.mjs <run directory> <output directory>`
([`variant-replay.ts`](../packages/runtime/src/variant-replay.ts)). It copies the run's verified
issue set, source findings, verification results and pinned protocols into a new store under the
output directory and runs only the search and the verification of what it proposes; the stored
run is only read. `--searcher <profile>` names the profile that searches, `--searcher-copy
auditor-a:claude-sonnet-5-5` adds one as a copy of a profile with another model, `--effort` sets
the search's effort, `--config` replaces the model configuration and `--repository` reads a
checkout of the run's commit. The files the run read must still match; files an earlier build did
not read are left out. It prints the search's counts and the tokens of the search and of the
verification.

This departs from the specification on purpose (decided October 25, 2026): the canonical Audit
graph (spec §8.1) has no model step between verification and the planner, and every issue there
comes from an independent auditor's findings (§16.3, §17.1). A variant comes from one model that
read the confirmed issues, so it is never counted as an auditor's (its findings are namespaced
`variant-search`) and no peer reviews it; verification decides it.

## Feature mode

The shared CLI/server runtime dispatches configured Feature runs. Use `mode: "feature"`,
the `feature-simple` preset, provider bindings in `workflow.modelExecution`, and explicit
Feature settings:

```json
{
  "preset": "feature-simple",
  "feature": {
    "request": "Add session preferences while preserving existing sessions",
    "mode": "interactive",
    "maximumRequirementsRevisions": 1,
    "roles": {
      "requirements": "requirements-profile",
      "exploration": "exploration-profile",
      "planner": "planner-profile",
      "reviewers": ["reviewer-a", "reviewer-b"],
      "critic": "critic-profile"
    }
  }
}
```

These profile IDs must exist in `models` and have endpoint bindings. Reviewers need
distinct independence groups; the critic must be independent of the planner. Low-risk
Features skip targeted review and criticism, so reviewers and critic may be omitted for
that path. If exploration requires review, missing profiles fail explicitly.

Interactive high-impact defaults pause the run in `BLOCKED`. Inspect, revise, approve
and resume through the CLI:

```text
node apps/cli/dist/src/bin.js run feature-config.json
node apps/cli/dist/src/bin.js requirements <run-id>
node apps/cli/dist/src/bin.js revise-requirements <run-id> <artifact-id> draft.json
node apps/cli/dist/src/bin.js approve-requirements <run-id> <current-artifact-id> <ambiguity-id>...
node apps/cli/dist/src/bin.js resume <run-id>
```

The localhost API exposes `GET /runs/:id/requirements`,
`POST /runs/:id/requirements/approve` (`artifactId`, `ambiguityIds`) and
`POST /runs/:id/requirements/revise` (`artifactId`, `draft`). Mutations require a
blocked run and the current artifact ID; stale versions return HTTP 409. An edit clears
interactive approvals. Approval does not resume execution automatically. Unresolved
requirements review also blocks, allowing an operator draft revision followed by fresh
exploration/review. Automatic mode records defaults without operator checkpoints but
does not override disputed review.

**Documented behaviour.** Current code shows what the code does, not what it should do.
Observed live: the requirements model adopted a seeded expiry bug as the contract twice, and
Haiku reviewers accepted it both times. The requirements model, exploration and reviewers now
carry `DOCUMENTED_BEHAVIOUR_RULE`. Exploration and each reviewer report every contradiction
between documentation (a doc comment or the request) and the code that a requirement
adopts or leaves undecided, as `documentedBehaviourConflicts`. A README is not named: the
snapshot holds source files only unless the scope also reads documentation (`scope.alsoRead`),
so by default no stage can read one. Each conflict gives:

- the requirement IDs it bears on;
- `contractPosition`: `adopts_code` when those requirements keep the code's contradicting
  behaviour, `undecided` when they leave it open, `follows_documentation` when they require
  the documented behaviour, so the implementation must change the code;
- an exact quotation of the documentation: a repository excerpt, or the request with a null
  path;
- an exact quotation of the contradicting code.

Both quotations are grounded inside the model call, so a misquote is repaired, not dropped.
A requirement that any reviewer or the exploration reports as `adopts_code` or `undecided` is
never accepted. It blocks like disputed review: the bounded revision addresses it, or the
operator decides it at the requirements checkpoint. Such an exploration conflict makes review
mandatory. Without reviewers, the run blocks at the checkpoint instead
(`feature-requirements-blocker`, reason `documented_behaviour_conflict`). A
`follows_documentation` conflict blocks nothing: fixing the code is the feature's work.
Observed live: before this distinction, exploration and a reviewer reported the expiry
contradiction against requirements that already required the fix, and blocked a correct
contract. A requirement that deliberately changes the documented behaviour is not a
conflict. Reviewers are also told to judge each requirement, not the current code: in the same
live rerun, a reviewer voted to revise a correct requirement and proposed the code fix as the
change.

**What no file settles.** A limitation (something in the repository a stage could not inspect) blocks the review and
withholds the handoff. A fact that no file can settle, such as a provider's current price or the state of a server, is
not one: from `feature-exploration` and `feature-review` 1.1.0 (the defaults since November 30, 2026; a run pinned at
1.0.0 goes on as it was) it goes into `outsideFacts`, as what to verify and the requirement IDs it bears on. It blocks
nothing. The planner reads the exploration's and both reviewers' facts as `factsToVerify` and must not state one as
settled, and `withFactsToVerify` (`packages/runtime/src/outside-facts.ts`) adds each to the plan as an open question
that does not block (`outside-fact-001`, "Verify before relying on it: …"), again after a revision, so none is lost. An
unread file stays a limitation. Observed live (a deployment handbook and its infrastructure, November 30, 2026): three
reviews in a row blocked on prices and on a server that did not exist yet, beside their real objections. From 1.2.0 (the
same day) a stage is also told that line numbers and values arbitra masked are not limitations: an exact excerpt is
located in its file (`locateLineEvidence`: near the stated lines, and for a reviewer anywhere it is the only one) and
grounded as the whole lines it is on, and a masked value a requirement turns on is an
outside fact for the owner to check. A quotation that stopped inside its last line had been refused, and its repair sent
the whole review again. A quotation that names its file and leaves its lines null is located the same way where the file
holds it once (`locateUnstated`), and from 1.2.0 an output repair is told which files the rejected attempts read
(`keepsReads`), and a call whose earlier tool exchanges were archived to fit its context that they count as read.
Observed live (December 1, 2026): a review that had read every file was refused for three quotations without line
numbers, and its repair, a new conversation, recorded those files as unread, which blocks; another recorded the files of
its archived exchanges.

**What a reviewer would add.** A vote to revise blocks. From `feature-review` 1.3.0 (the default since December 1, 2026)
a reviewer votes so when a requirement, as written, is wrong, unsafe, cannot be checked or leaves out something the
request asks for. A requirement that is right and could only be more precise is accepted, and the precision goes into
`refinements` (what must also hold, and the requirement IDs). It blocks nothing: the planner must carry every refinement
in a task for its requirements, a revision of the plan keeps to the same rule, and the critic reports each one that no
task carries (`packages/runtime/src/refinements.ts`). Observed live (the same run as above): one reviewer accepted 31 of
34 requirements and asked for three more precise; with those words in, it accepted 30 and asked for four others, and
each round reads the whole project again. A review is checked inside its call against the requirements it was asked
about, so one that leaves a requirement out, or decides one it was not asked about, is repaired and does not fail the
run (`checkReviewCoverage`); observed live (December 2, 2026), a reviewer decided 24 of 25.

**Reading and splitting.** From the same versions an exploration and each reviewer may take as many bytes of tool
results as their model's context holds at the run's `estimatedBytesPerToken`, up to the project's size, and never less
than the 128,000 of any other call (`wholeProjectReadBytes`); the same run's stages had spent those on a project of
1.0 MB and reported the rest as unread. A review that stops at the output ceiling goes on in halves, each a durable
batch; a review of 36 requirements had been sent again whole and would then have dropped one requirement a call.

`maximumRequirementsRevisions` defaults to one proposal per run and accepts 0–3; zero
keeps operator-only revision. A complete independent review with unresolved requirements
can trigger a proposal from the configured requirements model. Proposals retain explicit
lineage, acceptance responsibility, scope exclusions and high-impact ambiguity coverage.
Review limitations block proposal generation. The durable reservation counts across
restarts and checkpoint changes, so repeated resume cannot reset the limit.

In automatic mode a validated proposal becomes a new contract, then fresh exploration
and independent review check it. In interactive mode it remains separate from the approved
contract. `requirements <run-id>` exposes `revisionProposal`; select it with
`apply-requirements-revision <run-id> <proposal-artifact-id>` or
`POST /runs/:id/requirements/apply-revision` with `artifactId`. Application clears prior
approvals, so inspect and approve the new high-impact defaults before resuming. Re-review
receives immutable original feedback and the model's resolution claims, and remains
mandatory after model revision even if the new risk score is lower. Continuing disagreement
at the revision limit remains `BLOCKED` and permits an operator draft revision.

Successful plans publish an `implementation` artifact containing the rendered file tree,
including `manifest.json`, requirements, tasks and validation. Export it through the
existing artifact/JSON export interfaces, or save the plan into the project as prompts
([Getting started](setup.md#export-the-plan-into-the-project)). Source files are not
modified; command policy and write authority still need resolution in the consuming
executor. Blocking questions, critic feedback or exploration limitations fail the gate and
withhold that handoff.
All model stages share one harness, provider scheduler and durable budget within the run.

Same engine. `packages/workflow/src/nodes/requirements/` produces a durable Requirements
Contract and routes by ambiguity and repository risk (`routing.ts`), preserving assumption
and acceptance traceability into planning.

The runtime library has durable requirements checkpoints, grounded exploration and
targeted independent requirements review with up to three rounds. Draft revisions
invalidate operator approvals and downstream review identities. The web Feature contract
view offers the same inspect, approve, revise, apply-proposal and resume operations through
these routes (see [Web](architecture.md#web)). Feature uses the runner's subgraph primitive.
The graph view expands it into the stages its artifacts record; full stage detail stays in
artifacts and traces. Audit-policy replay is rejected for Feature runs; Feature
replay has its own contract (see [Feature and Testing replay](#feature-and-testing-replay)).
Ordinary durable resume is supported.

`packages/runtime/src/model-feature-planning.ts` composes the selected planner with an
independent critic and at most one revision/re-review. Only a complete, non-degraded
critique with blocking items triggers revision. Revisions must preserve requirement
traceability, premise provenance and existing unresolved questions, and provide exactly
one resolution claim per blocking item. The independent re-review receives the original
plan, critique and claims; remaining blockers, rejected mappings and blocking plan
questions prevent a passing result. Completed model activities are reused on restart,
including when the revised plan is unchanged. Oversized mandatory review, planning,
critique and revision contexts use staged composition over complete requirement records;
see [context and output capacity](harness.md#context-and-output-capacity) for the
remaining explicit limits.

## Testing mode

The shared CLI/server runtime runs Testing in plan mode, and in execute mode when
authorized (see below). For a plan run, configure `mode: "testing"`,
the canonical harness, model endpoint bindings in `workflow.modelExecution`, and:

```json
{
  "preset": "testing-plan",
  "testing": {
    "mode": "plan",
    "goal": "Protect authorization and session behavior against regressions",
    "roles": { "analyst": "gap-analyst", "planner": "planner" },
    "commands": []
  }
}
```

The analyst must have frontier capability. Deterministic inventory includes test files
and supported manifests within the selected source scope. Risk surfaces require exact
source evidence; every candidate must be selected or explicitly rejected with a reason.
A test category elsewhere in the repository does not establish coverage of a surface.
Unreviewed source/test paths and model-reported limitations fail the planning gate.
So does a documented-behaviour conflict the analyst reports (grounded as in Feature; a null
path quotes the goal): planning stops with `documented_behaviour_conflict:<path>:<line>`,
because a test planned against the contradiction would pin one side of it. A writer that meets
such a contradiction reports it instead of writing a test that pins the code. Its attempt fails
verification, and the task halts at once with `documented_behaviour_conflict:<task>`, so the
change set is withheld: another attempt would meet the same contradiction. A native writer's
reply cannot be repaired, so its conflicts halt the task without being grounded.

Package `test` and `test:*` scripts provide command candidates. For other frameworks,
`commands` accepts `{command, evidence: {path, startLine, endLine, text}}`; the exact
repository line range must contain that command alone. Explicit evidence paths are
included only within the selected scope. Custom commands retain `requires_approval`;
derived package scripts record their origin without granting execution permission.
Missing commands with selected gaps prevent planning. Resume rejects source or command
metadata changes. Oversized gap selection and planning contexts are composed in bounded
durable stages; see [context and output capacity](harness.md#context-and-output-capacity).

The planner links every selected gap to tasks and validation assertions. Concrete write
paths must classify as tests or test configuration; production-file paths and invented
commands are rejected. Successful nonempty plans publish the implementation tree under
run artifacts. An analysis selecting no gaps publishes an explicit no-work outcome;
it is not proof of test coverage. Blocking questions withhold the handoff.

All stages share the durable model budget and resume machinery. In plan mode commands
are never run, the source tree stays unchanged, and the planning result records `testsExecuted: false`.
Audit-policy replay is rejected for Testing runs; Testing replay has its own contract (see
[Feature and Testing replay](#feature-and-testing-replay)). The web Testing execution view reviews the
stored authority, plan versus execution, attempts, checks, repair and the verified change set
through `GET /runs/:id/testing` and `GET /runs/:id/testing/change-set`. The graph view
expands both Testing subgraphs into their recorded stages.
Guarded execution is opt-in: use `workflow.preset: "testing-execute"` (or omit the preset),
set `workflow.testing.mode: "execute"`, and supply `workflow.testing.execution` with:

- `authorization`: concrete `partitions: [{id, paths}]`, exact `tasks: [{taskId, partitionId, exclusive}]`, and `maximumParallelTasks` from 1–16. Disjoint ready tasks can write concurrently; dependencies, shared files, declared conflicts and exclusive tasks constrain batches.
- `models`: `fast`, `balanced`, and `frontier` profile IDs, each tool-capable and meeting its capability tier.
- `maximumAttempts`: 1–10, preserved across restart.
- `maximumRepairRounds` (optional): 0–5 repair rounds after final verification, default 3; `0` disables repair.
- `verification`: `execution` containing a local digest-pinned Docker image, a bounded `maximumRuns`, and `checks: [{id, executable, arguments, sourcePaths}]`; plus `bindings: [{command, checkId, expectedExitCode, authorization}]`. Binding authorization is `repository_script`, `allowlisted`, or `operator_approved` and must match each planned command's policy.

Write grants are operator authority, not model output. Every planned task and path must
match the grants before any worktree is created. Sandbox checks use a read-only copy of
the current worktree with no network; provide an already available image containing its
test dependencies. The runtime does not install dependencies or pull images. The model
receives leased file tools, not shell access. Source checkout files remain unchanged.

The summary keeps `outcome` for planning and adds `execution` for actual task/final-check
results. Passing execution requires a `testing-execution-completion` artifact referencing
an exact `testing-change-set-*` artifact. Retrieve it through the existing artifact API, or from `GET /runs/:id/testing/change-set`, which rechecks the completion and content hashes first.
Each changed file contains `expectedHash`, `contentHash` and UTF-8 `content`; an applying
tool must compare the destination bytes with `expectedHash` before replacing them.
Successful finalization cleans up its worktree and replays without new model/check calls.
Failed checks, incomplete evidence or missing handoff fail the public gate. No selected
gaps remains an explicit no-work result, not evidence that tests ran or coverage is complete.

Each writer batch settles before serial verification begins. Interrupted batches preserve
completed tool work and release leases only after every dispatched writer stops.

A later task can break an earlier task's passing check. If final verification finds
deterministic failures, the coordinator can reopen tasks for repair. It computes the
dependency/conflict closure of the failing tasks. The failing tasks are reopened. Other
tasks are reopened if they declared a conflict with a failing task or wrote a file in
its write scope or check sources, such as a shared fixture. Downstream dependents and
tasks sharing its scope are marked stale. The coordinator invalidates the reopened tasks'
passing attempts before any new writer is dispatched. Then the normal schedule runs again.
Reopened tasks receive the failing final evidence as feedback. They use their original write
grant, lease, attempt ledger and task check. Completed tasks are not rerun. The workspace
is then verified again in full. Repair never widens a write grant or adds scope.
Stale per-task and final evidence cannot complete a task or be exported.

Repair is bounded. Reopening consumes the task's `maximumAttempts`. Model tokens and
sandbox `maximumRuns` remain shared by the whole run. `maximumRepairRounds` limits the number
of reopen decisions. Each round is recorded in the durable `testing-repair-lineage` artifact
with its invalidated snapshot, failures, and reopened and stale tasks. The execution outcome's
`repair` field reports these rounds. Restart finishes a committed reopen and resumes an
interrupted repair attempt without repeating completed writes. It returns the recorded
terminal decision without new model or sandbox calls. The run blocks without a handoff for
exhausted rounds (`repair_rounds_exhausted`) or exhausted attempts (`repair_attempts_exhausted`
or `task_attempts_exhausted`). It also blocks when the workspace returns to invalidated bytes
(`repair_oscillation`). Incomplete final checks, including exhausted sandbox budgets, also block;
they are not repaired. Cancellation stops the run, and a later resume can continue it. Only
the exact final bytes that pass fresh verification are exported. Repair is covered with
injected sandbox/provider ports, and every repair case has also run against real containers
([qa/p04](qa/p04/README.md)). Testing plan and execute have run live on the subscription
CLIs ([qa/p03-subscription](qa/p03-subscription/README.md)); the OpenAI and Anthropic API
protocols still have no live evidence.
The [completion plan](completion-plan.md) also tracks oversized contexts and the remaining extensions.

## Feature and Testing replay

Replay creates a **new run** from a saved source run; it never continues or modifies the
source. Continuing an interrupted run is `resume`, which keeps the run's own identity,
journal and contract. Each mode has its own replay contract
([`replay-contracts.ts`](../packages/runtime/src/replay-contracts.ts)). Audit replay keeps
its existing meaning: reuse round-zero discovery under new consensus policy
(`replay <run-id> --consensus-policy …`). Audit policy overrides are rejected for Feature
and Testing runs.

An Audit replay request may also carry a `configuration` for every stage after discovery
(another verifier, critic or planner, other efforts or verification settings) and a
`repository`, another checkout of the files the source read, such as a worktree at its
commit after the project moved on:

```json
{ "mode": "audit", "consensusPolicy": "risk_weighted", "maximumRounds": 0, "criticEnabled": true,
  "configuration": { "...": "the source's, with roles.verifier changed" }, "repository": "../project-at-run-commit" }
```

The configuration must keep the source's mode, scope, preset and each auditor's profile,
since their discovery is reused (`REPLAY_CONFIGURATION_CHANGES_DISCOVERY:<field>`, HTTP 409),
and pass the same environment check as a new run. The repository must hold byte for byte the
files the source read (`RUN_REPOSITORY_CHANGED`). This is how a change to the stages after
discovery is measured on a finished run without paying for discovery again.

A Feature or Testing replay request names its mode and may replace the saved
configuration with one of the same mode:

```json
{ "mode": "feature", "configuration": { "...": "optional, same mode" },
  "requirements": { "decision": "reuse_approved", "artifactId": "requirements-contract-version-…" } }
{ "mode": "testing", "execution": { "mode": "plan" } }
{ "mode": "testing", "execution": { "mode": "execute", "authorization": { "maximumParallelTasks": 1,
  "partitions": [{ "id": "tests", "paths": ["test/session.test.ts"] }], "tasks": [{ "taskId": "TASK-001", "partitionId": "tests", "exclusive": false }] } } }
```

Submit it with `replay <run-id> --request <file.json>` or `POST /runs/:id/replay`. Both
call the same orchestrator. The route returns once the new run exists, with its stage
decisions, and the run then streams on its own events. `GET /runs/:id/replay` and the
run summary's `replay` field report provenance. A request whose mode differs from the
source run fails with `REPLAY_MODE_MISMATCH` (HTTP 409). Malformed requests fail with
`INVALID_REPLAY_REQUEST` (400). No run is created for either.

**Stages.** Feature has five stages: `requirements`, `exploration`, `review`,
`requirements-revision` and `planning`. Testing has three: `analysis`, `planning` and,
in execute mode, `execution`. Each stage owns the model activities whose IDs it matches.
Its identity binds several components:

- the repository snapshot digest and scope;
- the harness;
- its own settings: the Feature request and requirements mode; for Testing analysis the
  goal, roles and declared commands; for Testing planning the goal. Execution settings,
  including the write grant, bind only the execution stage;
- the model profiles and endpoints of its roles, plus the output limit;
- the pinned protocol versions and hashes, and prompt overrides;
- the identity of the preceding stage.

The replay computes both runs' identities before creating the new run. It stores the
decisions in the new run's immutable `replay-contract` artifact. A stage is reused only
when every component is equal; otherwise the decision names each changed component
(`changed:models`, `changed:upstream`, and so on). Protocol bytes are pinned into the new
run before it starts. A protocol the source never pinned cannot have produced a source
output, so it does not invalidate the stage; the decision lists it as
`sourceUnpinnedProtocols`. A source whose pinned copy is missing or corrupt is treated
the same way and listed there too; its outputs are still reused only under the
per-activity check below, which includes the protocol hash they were produced under.

Within a reused stage each activity is also checked on its own. Its saved output must
carry a replay identity equal to the new request's. That identity covers the full
messages, the model profile and endpoint, the protocol, the output ceiling, the harness
policy, tools and source paths; budgets, retries, rate limits and the batch lane are
excluded. A request whose stage sets a ceiling below its model's (a verification answer's
16,000 tokens) also takes an output saved under the model's ceiling that wrote no more
output tokens than its own; a resumed run still takes only its own request's. Reused
outputs are published in the new run with `replayedFrom` provenance naming the source
artifact. They make no provider call and consume none of the new run's token budget.
Every other activity is regenerated and charged to the new run. Each lookup is recorded
as `replay-activity-<key>` with `reused` or a reason:

- `stage_invalidated`
- `source_activity_absent`
- `source_artifact_unreadable` (missing or corrupt, detected by content hash)
- `source_activity_identity_unavailable` (saved before replay identities existed)
- `activity_identity_changed`
- `source_output_above_ceiling`, `source_output_tokens_unavailable` (saved under a higher
  ceiling, and its output tokens are above the request's or were not reported)
- `source_output_invalid`

Missing or corrupt source artifacts are never trusted. They force regeneration.

**Requirements.** By default (`reapprove`) a Feature replay derives its requirements
again. It reuses a compatible saved draft, but interactive high-impact defaults need a
fresh approval in the new run. `reuse_approved` must name the source's *current*,
fully approved contract. The replay then copies that contract, its lineage and any
revision ledger into the new run and verifies that the copy resolves to the same version.
The request fails with HTTP 409 in these cases:

- `REPLAY_REQUIREMENTS_CONTRACT_STALE`: a superseded version is named;
- `REPLAY_REQUIREMENTS_NOT_APPROVED`: approvals are pending;
- `REPLAY_REQUIREMENTS_CONTRACT_INCOMPATIBLE`: the requirements stage, request, source or
  model changed;
- `REPLAY_REQUIREMENTS_ARTIFACT_MISSING`: a contract artifact is missing.

**Testing execution.** A Testing replay must choose its execution. A `plan` replay drops
the execution settings. Its graph has no execute node, and it holds no sandbox, so it
cannot dispatch writers or checks. An `execute` replay is a new, explicitly authorized
execution. Its write grant comes only from the request, never from the source run or a
supplied configuration. The contract records the grant's digest with authority
`replay_request`. Execution is never reused. The run gets its own worktree, and writers
and checks run again, so its change set and completion rest on fresh evidence. A source
run in plan mode has no execution settings to reuse. An `execute` replay of it needs a
`configuration` that supplies them; otherwise it fails with
`REPLAY_EXECUTION_CONFIGURATION_REQUIRED`. Analysis and planning never see execution
settings (the planner is not shown the write grant), so an execute replay of a plan run
reuses exactly the plan the operator inspected and granted, and a changed grant or
verification policy regenerates only execution.

Resuming a replay run uses its stored contract and never re-decides reuse from the
current configuration. A replay run whose contract is missing, corrupt or names another
source or mode is not resumed or reported (`REPLAY_CONTRACT_ABSENT`,
`REPLAY_CONTRACT_UNREADABLE`, `REPLAY_CONTRACT_MISMATCH`; HTTP 409).

Coverage runs through the public orchestrator, and through both the CLI request port and
HTTP for parity, with injected fake providers and sandboxes
([`model-replay.test.ts`](../packages/runtime/test/model-replay.test.ts),
[`replay-end-to-end.test.ts`](../packages/runtime/test/replay-end-to-end.test.ts),
[server `replay.test.ts`](../apps/server/test/replay.test.ts)). It includes full reuse;
changed models, wire protocols (endpoint transport), protocol prompts, scope, source,
requests, write grants and verification; stale and unapproved requirements contracts;
missing and corrupt source outputs, protocol pins and replay contracts; failed Feature
and Testing execution replays resumed as the same run; fresh worktrees and checks for
every execution replay; byte-level source immutability; and matching Feature and Testing
decisions over the CLI port and HTTP. A Testing execute replay of a plan run has run live
on the subscription CLIs, with checks in real Docker
([qa/p03-subscription](qa/p03-subscription/README.md#testing)). Feature replay has not been
exercised live.

## Incremental Audit

An incremental Audit is a **new** model-backed Audit of the current snapshot that may reuse
work from an earlier Audit, its *base*. Replay reuses work for the same snapshot.
An incremental run reuses work from a base that audited a changed snapshot. It is off by
default and is always requested explicitly:

```text
node apps/cli/dist/src/bin.js run audit.json --incremental <base-run-id>
POST /runs   {"configurationId": "…", "incremental": {"baseRunId": "<base-run-id>"}}
node apps/cli/dist/src/bin.js start-incremental <base-run-id>   (the base's own settings and repository)
POST /runs/<base-run-id>/incremental                             (the same, over HTTP)
workflow.incremental: {"baseRunId": "<base-run-id>"}      (in the saved configuration)
```

The CLI flag and the HTTP field override the saved configuration's value. The request
becomes part of the run's stored configuration. `run <config> --incremental` takes its
settings from the file and audits the folder the CLI is opened in, so it reuses a base only
when that folder is the base's repository. `start-incremental <base-run-id>` and
`POST /runs/:id/incremental` (no body) need neither: they start a new Audit of the run's
repository as it is now, with the configuration the run was created with and the run as its
base. That is the way on for a run started in the app, which has no configuration file and
whose project is another folder than the one arbitra was opened in. The CLI command is given
in the folder that keeps the run and waits for the new run to finish, as `run` does; the
route returns once the run exists. The web UI offers it when a resume is refused because the
project's files changed (see [resume checks](durability.md#resume-checks)), and the refusal
names the CLI command. `node apps/cli/dist/src/bin.js incremental <run-id>`,
`GET /runs/:id/incremental` and the run summary's `incremental` field (with the base's
`baseState`) report the outcome.
`scope.exclude` (repository-relative path prefixes) removes paths from the snapshot for
any scope kind.

**Requests that fail before a run is created.** An absent base returns
`INCREMENTAL_BASE_ABSENT` (404). A base that is a Feature, Testing or scripted run returns
`INCREMENTAL_BASE_MODE_MISMATCH:<mode>` (409). A scripted target returns
`INCREMENTAL_REQUIRES_MODEL_AUDIT` (a preflight error). `workflow.incremental` outside
Audit mode fails schema validation. A malformed base ID returns 400.

**A base that did not complete.** A base may have stopped before it completed: failed,
cancelled, blocked, paused on its token limit or a usage limit, or left in a working state
when its process stopped. Every model Audit records each discovery unit as the unit
finishes, so such a base holds the units it finished. Only those are reused, under the same
rules as a completed base's; every stage after discovery runs again in full, with the stage
reason `base_run_not_completed:<state>`, and a unit the base never finished is
`base_unit_absent`. The contract and the report record the base's state (`baseState`). No
run ever mixes two snapshots: the new run audits the current snapshot, and the base is only
read. Observed live (October 27, 2026, v0.3.1, macOS): a deep audit failed after ten hours
with one finder's 32 units and another's 16 finished, five unrelated files were edited the
next morning, and an incremental run from it was a full audit.

**Fallback.** Some bases cannot establish safe reuse. The run is then a full audit, and
the reasons are recorded in `fallbackReasons`:

- `base_run_live` (this arbitra is still running the base, so what it has finished is still growing)
- `base_repository_differs`
- `base_snapshot_identity_unavailable` (the base predates this feature)
- `git_identity_unavailable`
- `git_history_rewritten` (the base commit is no longer an ancestor of `HEAD`)
- `workflow_graph_changed` (the executed graph differs from the base's, in its saved-graph
  `{id, version}` reference or its content version; a saved-graph run reuses only from a
  base that ran the same graph)
- `base_workflow_graph_unavailable`

**Snapshot identity.** Every run records a `snapshot-identity` artifact before any
stage runs. It holds the SHA-256 of each snapshot file, the SHA-256 of each build or
dependency manifest (`package.json`, lockfiles, `tsconfig.json`, `go.mod`, `Cargo.toml`
and similar) in any ancestor directory of a snapshot file, and the Git `HEAD`. The run
compares these hashes with the base's to compute the changed files and manifests. Those
changes are expanded to affected surfaces (module topology, import and manifest relations),
and hotspots rank the changed paths when Git history is available. Paths from
`git diff` are recorded for information only. The byte hashes decide.

**Reuse unit.** The unit of reuse is one discovery activity: one auditor over one discovery
scope or one exact line window. Every model Audit records a `discovery-unit-<auditor>-<scope>`
artifact for each unit as the unit finishes. The record holds the unit's identity, its
cited line ranges and the harness inspection footprint (the files the model read through
tools). The identity covers:

- the exact bytes of every file the unit was given or could read (its footprint);
- the transitive repository-internal imports of those files;
- the manifests in their ancestor directories;
- the run scope, including exclusions, and any line window;
- the pinned `production-audit` protocol and its prompt override;
- the model profile, endpoint and output reserve;
- the harness;
- the discovery policy (audit depth, effort, discovery budget, `security`, `contextPolicies`);
- the project's instructions for coding agents the unit was sent, masked and cut as sent, when
  the scope sends them (`scope.agentInstructions`).

Before dispatching a unit, an incremental run compares the unit's identity with the
base's record of the same unit. It stores the decision as `incremental-unit-<key>` and
names each component that changed:

- `changed:footprint:<path>`, `changed:cited_lines:<path>:<a>-<b>`, `changed:imports:<path>`,
  `changed:manifests:<path>`
- `changed:scope`, `changed:protocol`, `changed:model`, `changed:harness`, `changed:policy`
- `changed:instructions` (instruction files added, changed, cut differently or removed; a base
  that sent some, recorded before this was compared, also reads as changed)
- `base_unit_absent` (for example, allocation changed, or a base that stopped did not finish
  the unit), `base_unit_identity_unavailable`
- `changed:read_beyond_unit:<path>` (a file the unit read through its tools beyond itself
  changed or is gone)
- `base_footprint_unavailable`, `footprint_outside_unit:<path>` (a read beyond the unit with
  no base snapshot identity to compare it against), `manifest_unverifiable:<path>`

A missing record or footprint never counts as equal. A reusable unit obtains its model
outputs through the replay mechanism: each harness turn is reused only if its per-activity
replay identity (see [replay](#feature-and-testing-replay)) is unchanged. Tool calls
re-execute against the current snapshot. Findings are validated again against the current
snapshot. `incremental-unit-result-<key>` lists each finding with `reusedFrom` (base run
and findings artifact) and whether the findings equal the base's.

Units are allocated on the current snapshot in the same way as in a full run. A small
repository that fits one context is a single unit per auditor, so any change regenerates
that auditor's discovery; partial reuse comes from partitioned discovery. Only a
byte-identical unit is reused, so reused findings always cite unchanged bytes. Since
production-audit 2.0.0 every unit carries the index of the whole repository, which any
change to a file's line count or symbols changes; a unit the run reuses is sent the index
its base sent (`discovery-index-<auditor>`), so its request stays the base's. Its tools
read the whole snapshot, so most units read files beyond themselves. Each file a unit read
beyond itself is compared by its bytes in the base's `snapshot-identity` and in this run's:
a unit whose read file changed or is gone is regenerated (`changed:read_beyond_unit`), and
one whose reads are all unchanged may be reused. Searches and listings also cover the
whole snapshot; their results reach the model only in a later turn's request, so a changed
result changes that turn's replay identity and the turn is asked afresh. From
production-audit 2.1.0 the lines a symbol lookup or a search with context delivers count
as reads of their files, so they are compared the same way.
`baseFindingLineage` re-anchors each base finding by exact content only:

- `unchanged`
- `moved`, with the new location, when exactly one exact match exists
- `absent`
- `ambiguous`, when more than one exact match exists
- `unverifiable`, when the stored text was redacted

**Independence.** Reused discovery comes from independent discovery of identical inputs.
It is served only to the same auditor's same unit. Round-zero inputs never contain base,
peer or reused findings.

**Downstream stages.** Clustering, peer review, verification and planning are recomputed
over the union of reused and fresh findings. There is one exception: a stage whose whole
input identity matches the base may reuse the base's saved outputs. That identity covers
the repository digest, manifests, scope, harness, models, protocols, the consensus,
verification and discovery policy, and the upstream stage. Each output must also match
its per-activity replay identity. In that case the run also keeps the base's peer-review
view seed, so identical views can be reused. Consensus-policy changes therefore
regenerate only downstream stages; discovery is still reused.

**Report.** `savedWork` gives:

- reused and regenerated units;
- model calls reused and made;
- tokens saved, from the base's traces (usage the base provider did not report is counted
  as `callsWithUnknownUsage`, never as zero);
- regeneration reasons.

`coverage` lists uncovered snapshot paths per auditor and reused units that carried
truncation or unexamined surfaces. `degradedVersusFullRun` is true if either is non-empty.
The base run is only read. Resuming an incremental run keeps its recorded contract and
unit decisions; it never re-decides against the base.

**Evidence.** The evidence comes from injected fake providers and a Git fixture
([`incremental-audit.test.ts`](../packages/runtime/test/incremental-audit.test.ts)):

- An identical rerun made zero provider calls.
- Edits to cited lines, uncited lines, an imported file, a nested manifest, the root
  manifest, exclusions, consensus policy and audit depth each regenerated exactly the
  expected units or stages.
- The fixture compared a full run with an incremental run over a moved, a fixed, a recurring
  and a new defect in five modules. Both produced the same canonical issues and summary,
  with no coverage degradation. The full run made 25 provider calls (10 discovery); the
  incremental run made 21 (6 discovery) and reused 4 discovery units. Downstream stages
  regenerated because the repository changed.
- An interrupted incremental run resumed without repaying completed units.
- A base that failed partway (each finder had finished two of its three units), with one
  file edited after it, refused its resume naming the file (409). `startIncremental` then
  reused each finder's finished unit over unchanged files, regenerated the edited unit and
  the unfinished one, and ran every stage after discovery again, with the same issues as a
  full audit.
- A unit that read a file beyond itself was reused while that file was unchanged, and
  regenerated, read and all, once it changed.
- A base still running, and rewritten Git history, fell back to a full audit.
- The CLI and HTTP cores made identical decisions.

Live providers have not been exercised.

## Presets

Seven presets are executable through the shared runtime's
[`PRESET_GRAPHS`](../packages/runtime/src/graphs.ts). Six schema-only examples live in
[`../examples`](../examples); runnable model-backed templates for Audit, both Feature
modes, `testing-plan` and `testing-execute` live in
[`../examples/model-backed`](../examples/model-backed). See [Getting started](setup.md).

| Preset | Mode | Runtime shape |
|---|---|---|
| `audit-two-finders` | audit | Two auditors, bounded consensus, verification and planner (earlier name `audit-balanced`) |
| `audit-three-finders` | audit | Three auditors, bounded consensus, verification and planner (earlier name `audit-deep`) |
| `diff-fast` | audit | One auditor, deterministic verification and planner; no peer review |
| `diff-review` | audit | Two auditors, bounded review, verification and planner |
| `feature-simple` | feature | Requirements, exploration, risk-directed review, planning/revision and handoff |
| `testing-plan` | testing | Inventory, grounded risk/gap selection, planner and handoff; no execution |
| `testing-execute` | testing | Planning, guarded writer/check/finalization stages and verified change handoff |

The audit presets are named by how many finders they run. `audit-balanced` and `audit-deep`,
their earlier names, still resolve to the same graphs and stay reserved, so saved
configurations load and run; a run stored before the rename keeps the graph it started with
(its ID, and its critic if it had one), so it shows and resumes as it was.

An Audit plan is criticised only when the executed graph has a `critic` node, and no preset
has one: `workflow.critic: true` adds it after the planner of any audit preset, `false` keeps
it out. A critic role alone (`workflow.modelExecution.roles.critic`) does not turn it on; it is
then used only as the default model for a second opinion (`verification.secondOpinion`) unless
`roles.secondOpinion` names one. An Audit replay keeps its source run's critic unless it says
otherwise: `criticEnabled` in the request (the CLI's `replay <run-id> --critic` or `--no-critic`)
decides, else `workflow.critic` of a replacement `configuration`, else whether the source had
one. Every shipped template leaves the critic off.

No preset has a variant search either: `workflow.variantSearch: true` adds it between the
verification and the planner of any audit preset; the subscription templates set it `false` and the
others leave it out ([Variant search](#variant-search)). An Audit replay keeps its source's graph, the variant search
included; `tooling/variant-replay/replay.mjs` runs the search alone on a finished run.

`pnpm run validate:examples` parses the schema-only examples and model-backed templates
with `runConfigSchema`, checks the templates against runtime preflight, and runs negative
controls proving a stale example fails. `pnpm run smoke:examples` runs every template
through the public runtime with fixture transports. It proves wiring, not live-provider
behavior. An unknown preset ID fails explicitly (`UNKNOWN_WORKFLOW_PRESET`).
