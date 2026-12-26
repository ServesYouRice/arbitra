# Remaining work

Updated December 24, 2026, on `main`. This file lists open work only, each item with its next step and its place in
the order below; an item is deleted once it is done, and Git keeps its history. Run records and measurements are in
[real-project runs](docs/qa/real-runs.md), phase status in the [completion plan](docs/completion-plan.md), the design
review in the [design audit](docs/design-audit.md), the research behind the pipeline in [research](docs/research.md),
and how the project's own testing runs, the vendors' terms and how to pick the work up in
[developing arbitra](docs/development.md).

## State

- **Releases:** v0.6.1 (December 24: the Windows exe, its SHA-256 and the source zip) is the latest: likelier
  duplicates asked about first and in any file, a usage limit that reset early seen within the hour, every try of a
  call counted against its dollar limit, Feature calls that carry about twice the source, sleep left out of a run's
  times, and dependencies past their known flaws. v0.6.0 (December 22) brought the folder chooser inside the page, the
  models Claude Code and Codex list, Just go, the reworked Issues, Plan and Results pages, a short summary, plans
  saved whole, dollar limits held before a call, Feature runs that settle, and the run safety part of the December 12
  review. Work continues on `main`; [`TESTERS.md`](TESTERS.md) is the testers' guide.
- **A social web app (Elixir and Next.js), November 1:** audited on v0.3.2 ([real runs](docs/qa/real-runs.md#the-runs)); its plan is in the owner's
  checkout, and the owner has started carrying it out. New projects come next: the owner would rather not run earlier ones again.
- **memoria, November 10–11** (`run-bcd4fc1e`, 562 files, 87,971 lines by the run's preflight, tests left out):
  Opus 5.5 xhigh through the owner's **Anthropic API key** (finder, checker), Sol through Codex, Gemini 3.8 Flash high
  through Antigravity; the plan on Opus through Claude Code. 684 issues, 305 verified, 292 confirmed, a plan of 243
  tasks, 130.3M tokens, $195 of API at list prices; written up in
  [real runs](docs/qa/real-runs.md#memoria-measured-november-11). It set up none of "To test next week". Fixed on
  `main` while it ran: the Anthropic API route (37f7334), Antigravity's malformed function calls (db7a0b2, b3c5026),
  and three resume options, `leaveOut` (7fefa29), `skipBelowPlanScope` (c197da9) and `reassign` (ec08507).
  Built after it on November 11: the run helper's steps 1 and 2 (a restart no longer drops a usage-limit wait), a
  fallback between an API key and a subscription with a dollar cap, an API key check in New run, and one title for a
  plan written in sections. Built from it on November 21 (measure under "Measure on the next runs"): the cache marks
  on the API's shared start, an optional step that no longer holds the run on another vendor's window, "line 20" for
  one line, and New run's count read by the run's own leave-out rules (the 567 against 562 was two saved lineups'
  leave-outs; the two sides also read a leave-out differently, now one function). Open from it:
  - Sol's Plus window ran out three times (27 and 44 minutes of Sol at xhigh); a project this size needs more than one.
  - Checking confirmed 96% (Sol's issues 100%): leniency cannot be told from precise finders until the plan is carried out.
  - The `claude` on PATH (npm 2.0.51) is refused by current models; the run used the VS Code extension's 2.1.322
    through ARBITRA_CLAUDE_CODE_EXECUTABLE.
- **A property-management app, November 21–25** (`run-5fd4c0d4`, 977 files, 138,051 lines, tests left out): Opus 5.5,
  GPT-6.2 Sol and Gemini 4 Argon high as finders, on the subscriptions. 1,308 issues, 691 checked, 634 confirmed (107
  high, 527 medium), a plan of 483 tasks, 261.2M tokens; written up in [real runs](docs/qa/real-runs.md#the-runs). Its
  plan is in the owner's checkout. Fixed on `main` while it ran: the artifact index's rename on Windows and its reads
  (05a8d7c), and a planner section whose repair could not fit beside its input (a12606a). Open from it:
  - Sol found 412 confirmed issues alone on 22.0M tokens, Opus 142 on 94.9M: deep's defaults should weigh what each
    finder costs a confirmed issue.
  - Tokens a line were 1,892, above every earlier run; New run's deep estimate counts it since December 22.
  - Merging left near-duplicates among the confirmed issues; built since (under "Measure on the next runs").
  - It ran four calls at a time and never met the Gemini fallback: both were built after it started.
- **Default lineup:** New run starts on Claude Code and Codex (`subscription-audit`: two finders at depth deep, no
  peer-review round, plan critic off); balanced and cheap depths, a third finder and the critic are separate
  choices in New run (October 25). Gemini is only ever the opt-in third finder, labelled with Google's terms. The Feature templates still use Antigravity as
  their second reviewer behind the same warning.
- **Evidence:** eleven real projects audited; nextra's plan carried out on its `dev` branch: all 126 confirmed issues
  were real, 118 shown by a failing test, and 14 more defects were found while fixing. P20 is closed on its pilot
  (October 19); its held-out set stays unrun by design.
- **Research review, October 25:** every step checked against other labs, products and our own runs
  ([research](docs/research.md#12-the-review-of-october-25)). Its ideas are placed below.
- **veritra, October 25:** audited (`run-e5546c4c`, 416 files, 103,575 lines of which about 40,000 are tests;
  generated files left out): 256 of 929 confirmed (36 high, 220 medium), a plan of 227 tasks, 70.0M tokens. It ran on
  45ed1d2, finished on that build plus the critic and revision fixes it showed were needed
  ([real runs](docs/qa/real-runs.md#the-runs)). The 400-file snapshot limit refused it and is now 1,000. The builds
  marked *before veritra* were not in it, so this run is their baseline.
- **The messaging app's plan** (`run-e5546c4c`), carried out October 31 to November 11 and read on November 21
  ([real runs](docs/qa/real-runs.md#a-messaging-apps-plan-october-31-to-november-11)): all 227 tasks done, one
  needing no change; the last ten days waited on the owner's answers; 24 of the 35 unsure reports still in the code
  held; `results.json` was left half empty. Built from it on November 21: the unsure reports as part of the work with
  both measured rates, `check-results.mjs` in every plan folder, and suggested answers to the plan's questions.

- **The review of December 12** (on the branch `codex/architecture-security-ux-review`, `docs/review-2026-12-12.md`):
  its plans, budgets and screens parts were merged on December 20 and its run safety part on December 22. Open from it:
  - Take over, for a run another computer left locked, was tried with a made-up lock, not over a real shared folder.
  - Who owns a run on a Mac and on Windows is tried by `.github/workflows/run-owner.yml` on GitHub's machines
    (`tooling/run-owner/try.mjs`: two arbitras over one state folder, the clock and the time zone changed, the first
    killed, another program under its number). Those machines cannot show a restart, real sleep or a folder two
    computers share: once, by hand, on real ones. Known on Windows: a run stays held while another arbitra has that
    number.
  - A stopped run of v0.5.0 on a folder that is no Git project but holds one, with a source file that project ignores,
    is refused on resume as changed: finish it on v0.5.0. Left so, since such runs are few.

## Order of work

1. **Testers' reports:** a defect is shown by a failing test, fixed on `main` and released as a patch; a request
   goes into the lists below. Next: a cheap run on the MacBook that lets it sleep once (keeping awake, the sleep
   seen, its calls sent again, the two-minute wait and the sleep left out of the run's times were only faked in
   tests; Linux's `systemd-inhibit` too). Left by the October 27 fixes: the CLI has no command for a new audit
   that reuses a stopped run (its refusal names `run <config> --incremental <id>`); native-harness and
   batch-lane calls get no sleep handling; the P20 premise driver does not keep the computer awake.
   Left by the December 21 fixes, which only Linux has run: in the next Windows exe, **Browse…** on a computer with a
   second drive or OneDrive, and **This computer** naming the models a signed-in Codex offers.
2. **Measure first** (no model calls, or one cheap run): they decide what to cut before anything is built.
3. **Small builds before the next real runs** ("Need design", marked *before veritra*).
4. **The next real runs:** **a property-management app** ran November 21–25 on the subscriptions (see "State") and
   tried the run helper, an optional step's limit and suggested answers; the plan's new checks wait for its plan to be
   carried out. Still for the next runs: eight calls at a time, the Gemini fallback and the experiments under "To test
   next week", one change per run. What needs API credit waits for it (owner, November 21): the
   API ↔ subscription fallback with a dollar cap, the key check and the cache marks. Then a media rating site and a strategy game, later, on
   a newer build, with "Measure on the next runs". The owner would rather not run earlier projects again.
5. **UI phase**: built on the `ui` branch, merged into `main` and released in 0.3.0; the owner's review and the
   testers' reports go on. The next round, the [UI and UX plan](docs/ui-ux-plan.md), was built on December 11;
   nothing is open from it, and where the build departs from it is at the top of that file.
6. **Improvements the measurements support** (the rest of "Need design"). The run helper's steps 1 and 2 are built;
   steps 3 and 4 wait for their measurements.
7. **P21**, the completion report and the docs reconciled with the final build, then a release.

## To test next week

On the projects not audited yet, one change at a time; each decides a default. The research is in the session's report
of November 1 (its sources are named in [real runs](docs/qa/real-runs.md#what-the-reading-costs-november-1)).

- **Unit sizes:** evened out December 25 (production-audit 2.2.0: a unit reserves 72,000 output tokens, not the
  model's whole ceiling; Opus had 162 units against Sol's 96 on the property-management app). On the next run compare
  Opus's confirmed issues and tokens a line with the runs before it.
- **Effort across whole units:** about 15 units at xhigh against high and medium on both vendors, counting confirmed
  issues and quota. Effort cannot change inside a tool loop. No study measures effort on finding bugs.
- **A scout for the reading:** Sonnet or Haiku writes a read list for about 15 units; compare it with the files the
  confirmed issues cite. Go on only at 95% or more, stop under 90%, then run the analysis on the prefetched content.
  No measured study shows a cheaper model can choose the reading without losing findings.
- **The cited files in a question:** built as `verification.sourceWindow` and off. A replay of 42 questions (December
  26, [real runs](docs/qa/real-runs.md#the-two-checking-switches-measured-december-26)) saved 25% and lost no confirmed
  issue, but gave 4 other verdicts. Next: a second unswitched pass of the same 42 questions (about 11M tokens). If two
  identical passes differ as often, the owner decides whether windows become the default. Grouping
  (`verification.maxQuestionsPerCall`) lost a high issue left open and stays off.
- **Balanced and cheap:** neither has a measured run on a real project. A run of each sets their estimates, and tests
  turn limits of 6 and 5, which would have touched at most 9 and 17 of the social web app's 175 confirmed issues.
- **Cheap's wide pass, then a deep pass,** or the union of repeated cheap runs, for cheap only.
- **Opus 5.6 and GPT-6.3 Astra as finders:** New run offers both; the depths stay on Opus 5.5 and GPT-6.1 Sol, the
  models their estimates and "measured" label come from. A measured run of the new pair decides whether deep moves.
- **Luna as the second finder at deep or balanced:** it costs 1/20 of Sol's Codex credits and Codex's window is the limit.
- **The index in the system prompt:** about 2.6% of Opus's discovery cost, but it gives repository text the authority of
  a system prompt: the owner's call.

## Measure first

From the research review; each decides a cut or a build.

- **Test the rejections by running code, once:** an agent tries to write a failing test for nextra's 13 severe and 10
  random medium rejections (about 2.8M tokens). None real: drop the second opinion before rejecting a severe issue (it
  agreed 20 of 22 times). Two or more real: build the execution rung.
- **What the severity bar throws away:** match the 14 defects found while fixing nextra against its 223 never-verified
  low candidates, then verify a random 25 (about 2M tokens).
- **A proof-replay script in each plan folder:** the proofs, checked (115 of 124 behavioural, 9 not; cited ranges
  ran in 11 of 14 re-run), showed `results.json` needs the fix commit, the proving test files and the failure's class
  (assertion, exception, hang, missing export, source text) for a script to rerun each proof on the fix's parent and
  on the fix. A prototype and the measurements are kept outside the repository, in the experiments folder's
  `measure-2026-10-25`.
- **A survival ledger** (designed October 14): every source finding traced through merging, checking and planning to a
  task or a named reason, so a lost finding names the stage that lost it.

## Measure on the next runs

- **How much was missed** (built December 24, [how](docs/evaluation.md#how-much-was-missed)): every audit's Summary
  estimates it from how far the finders' lists overlap. Its two errors pull apart: hard issues make it too low,
  duplicates left unmerged too high. On the next audit read it beside the near-duplicates left among the confirmed
  issues, and, once a plan is carried out, beside the defects found while fixing.
- **Merging by likelihood** (built December 23, after the property-management app's 634 confirmed issues held one
  payment-outbox defect five times and one receipt render three times): findings of different files that read alike are
  asked about too, each finding's closest partner first and pairs of one answer last, up to 1,000 pairs
  ([P18 record](docs/qa/p18/README.md)). It was measured on the labelled corpora only. On the next run read the
  `clustering` artifact: pairs asked, how many were the same defect by `signals` and by `similarity` (raise or lower the
  0.2 it proposes at), its tokens and time against the 0.54M and 4 minutes of that run, near-duplicates left among the
  confirmed issues, and any merge that joined two defects.
- **The API ↔ subscription fallback and dollar caps** (built November 11, from memoria's hand-made `reassign`):
  `workflow.modelExecution.fallbacks`, `maximumCostUsd` (API profiles only) and `fallbackWaitMs` (30 minutes: a
  subscription limit resetting sooner is waited for in place by the call it refused, until a minute after the reset,
  while the run's other calls and stages go on, shown on the run page; a later one switches; a subscription goes back
  after its reset). Built November 21, after a real-project audit's Sol sat idle two hours on a limit that reset in
  seven minutes: until then the limit failed the finder's discovery, and the run paused only once the other finder's
  discovery had ended. A call waits again only while the resets add up to `fallbackWaitMs`, at most three times; then
  it fails as before and the run pauses for the run helper. Count on the next runs how often a call waited, for how
  long, and whether any wait ended in a pause.
  Switches are `model_route_switched` events and the `model-routes` artifact; replay identity is the profile the stage
  asked for; prices in `packages/providers/src/pricing.ts` (`PRICES_AS_OF`, Claude only). No live run has switched
  yet: shake it down with cheap models first. Open: the native harness path is not routed; OpenAI and Gemini are not
  priced, so they take no cap; a routed call leaves the batch lane.
- **The API key check** (built November 11) proves the key and the model name through the models routes, at no cost,
  but not the credit or the request's shape: memoria's refused `thinking.effort` would have passed it. A count-tokens
  check with the encoded request would catch that; verify it live first.
- **The API cache marks** (built November 21, needs API credit): the end of the system prompt and of each stage's
  shared start (discovery's through the repository index, about 13.4K tokens; a question's layers, about 3.7K) are
  marked besides the request's end. Estimated from memoria's prompts: 29% of a first discovery call and 10% of a first
  question read instead of written, about $11 of the $195. Check on the first API run: first calls'
  `cache_read_input_tokens` near the shared start after the first few, no 400s, the compiled prompt's `sharedStart.hash`
  the same across a stage's units, cache writes down by about that much. Next if it holds: mark a question's first
  cited file too (19% of first-call tokens against 4%).
- **An optional step out of allowance** (built November 21, `optional-steps.ts`): a second opinion, the variant
  search, the critic or a finder's remaining units no longer hold the run past `fallbackWaitMs` on their model's
  window: a fallback route, else a stand-in of another vendor (never Gemini) for a second opinion, else the step goes
  without it and a severe rejection stays unsettled; `optional_step_limited` events and the `optional-steps` artifact.
  Count on the next runs how often it moved a step and what it cost in unsettled issues (the property-management app:
  once, Argon's 140 remaining units left undone at its weekly limit). Since December 26 a limited finder waits for
  its reset while another finder is at work, and is left out only once the others have finished (`finder-waits.ts`):
  on the next run with a limited third finder, count the units it answers after its first reset. Still pausing: a finder out
  during peer review or conflict votes, and an optional profile at its dollar cap. A limit resetting within
  `fallbackWaitMs` is waited for in place by the step's call; a second opinion does so in its question's place among
  the questions asked side by side, so one fewer is asked meanwhile. Watch whether that slows verification.
- **The plan's new checks** (built November 21): whether executing agents run `check-results.mjs` and leave
  `results.json` complete (a messaging app's plan left it half empty), and how many unsure reports hold on the next plan
  carried out (7 of 20, then 24 of 35 so far).
- **Discovery reading beyond its unit** (production-audit 2.0.0, cheaper from 2.1.0): on the social web app (November 1,
  [real runs](docs/qa/real-runs.md#the-runs)) every unit read beyond itself (about 12 files, against 7 to 12 in the
  unit), 151 of 175 confirmed issues cite a file beyond their unit, and it doubled the tokens a line, with 70
  limitations where the budget ran out and half of Opus's units at their last turn. It stays. Built November 1:
  `repo_symbol`, search context, asking for all lookups in one reply, the turns left in the last result of a turn,
  tool-turn limits by depth (deep 8, balanced 6, cheap 5). On the next runs: `toolUseOfUnits` (turns, calls by tool,
  names looked up), whether the citations hold, tokens a line against 1,290 to 1,892, and whether New run's estimate and
  `PLAN_WINDOWS` need new figures.
- **Test files packed with their source:** whether claims about production code that cite only tests go away, and
  what the 9% more discovery units cost.
- **The new export:** how many workarounds the executing agents still need, against nextra's stale lines, wrong
  premises and false waits; and how often a prompt's `<write_scope>` was too narrow.
- **The premise check** (built October 25, `premise-check.ts`): whether agents run `check-premises.mjs` before each
  task, act on `<not_found>` (16 of 2,132 on nextra, most of them library names), and need fewer workarounds for
  moved lines (201 moved over nextra's fixes).
- **The variant search** (built October 25, `workflow.variantSearch`, off at every depth): replay it on the six
  finished runs (the beach-status map, the web app, the blog with a CMS, the comments service, nextra, the desktop automation app) with
  `tooling/variant-replay/replay.mjs`, Sonnet 5.5 · high searching (`--searcher-copy` from a Claude Code profile),
  Gemini 3.8 Flash high where the run had three finders. How many variants it proposes, how many survive validation
  and the duplicate check, how many verification confirms and how many of those are real (nextra's 14 defects found
  while fixing are a check), and what the search and the checking of its proposals cost in tokens and minutes. That
  decides whether a depth turns it on, and the batch size (`VARIANT_SEARCH_SEEDS_PER_BATCH`, six for now).
- **Discovery units split at the time limit** (built October 25, `timeLimitSplits`): how many units split, whether a
  part ran past the limit again (it is then sent again whole), and the minutes and tokens against veritra's 8 calls
  sent again whole.
- **Gemini with the tools preamble** (#5, built October 27): replayed, Gemini asked for code 4 times of 4 instead of
  0 of 3, twice through agy's own tools first, each a retry. On the next run with Gemini: how many of its discovery
  calls use the snapshot tools, how many try agy's own (each costs an attempt; if often, answer them with a short
  corrective turn in the same conversation instead), and whether reading changes what it confirms. On the MacBook
  run it confirmed 19 issues no other finder found, as many as Opus, with no tool call at all.
- **GPT-6.1 Sol's discovery at xhigh** (#3): awake, its turns took 5 to 12 minutes at 1 to 3 output tokens a second,
  most of the 15-minute limit, where its first turns took 25 to 60 seconds; on the social web app, with reads in small turns,
  37 seconds at the median and 359 at most. Compare a run's Sol turns at xhigh and
  at high before the limit or the default effort changes.
- **Codex's system skills:** every Codex call installs its system skills under `~/.codex` (on October 26, calls side
  by side printed "failed to install system skills" to stderr). Check whether skills instructions reach the prompt,
  and whether a setting turns them off.
- **The verifier's required reason:** how often an answer leaves it out and costs a repair.
- **A Sonnet second look at medium reports Opus leaves unsettled:** build it as an option, off by default; it decided
  6 of 7 rightly on nextra, at about 28K tokens a question.
- **Eight calls at a time for every vendor** (since November 21; four before): the subscription audit templates set
  `maximumParallelCalls` 8 and `maxConcurrent` 8 for Anthropic, OpenAI and Google, `rpm` 60 (30 for Google). With
  four, the audit ran in two waves (14 minutes of a 28-minute run); the property-management app started before the
  change and ran at four. Measure wall time per stage against the earlier
  runs, throttling (`RATE_LIMIT` retries by vendor), the CLI processes' load on Windows (memory and CPU with up to 8
  of each CLI at once, and no console windows), and whether the subscriptions' usage windows run out sooner. If one
  vendor throttles, give it its own numbers (Google first; its `rpm` was kept low on purpose) rather than lower all.
- **The Gemini fallback between Antigravity's usage limits** (built November 21): a Gemini finder through Antigravity
  starts with the model of the other limit as its fallback (Neon to Argon, Argon to Neon) on the same CLI, and the
  CLI's limits are recorded per model. It has only run against the stand-in CLI (the property-management app started
  before it, so Argon's weekly limit left its units undone): watch the first live switch (the
  `model_route_switched` event on the run page, Neon's discovery units after it, no finder left out) and whether
  Antigravity's limits hold as observed (Argon's own weekly limit, the others shared).
- **A Feature run on a large project** (built November 30, feature-exploration and feature-review 1.1.0): whether an
  exploration and reviewers that may read more leave no limitation on a project of 1.0 MB, and what goes into
  `outsideFacts` (nothing that a file states). A stage there carried 9 of 406 files; since December 24 the Feature
  templates size calls at two bytes a token, as the audits do, which carries about twice as much, and the subscription
  ones stop at 3M tokens instead of 1.5M. Read on the next one how many files a stage carries and what the run uses.
  Two things to decide from it: whether the Feature templates' 128,000 tokens a call should rise towards what the models
  hold (the subscription audits set 1M), and the Testing templates with them, which still size at one byte; and an
  exploration, a Testing analysis and a critic past the output ceiling still drop one record a call where a review now
  halves.
- **Claude Code's cache on first calls:** 72 first calls in one run wrote 1.18M tokens and read none.
- **Whether the critic still lacks its source** (`critic-result.citedSourceLeftOut`), if it stays: on veritra's
  227-task plan its 12 batches carried none of the 254 files the plan cites.
- **What a verification question costs:** 179K tokens on the property-management app (691 questions, 123.9M, 3.2 calls
  a question), 159K on the social web app (197 questions, 31.4M, 3 calls a question), 116K
  on veritra, 75K to 86K before that. About 70% of a question's cost is its first call, which writes the whole cited
  files to the cache (48 KB on average, each file sent 5.3 times), and a later turn is mostly cheap cache reads. Built
  November 1 (targeted-verification 1.1.0): related source up front (2.8 KB a question), questions in the order of the
  files they cite, the locked layer in Claude Code's system prompt. The run report's `verification questions` shows
  what it does; the estimate is about 10% fewer tool calls and no net change in tokens.
- **What the injection scanner's hits hold**, before sending them to model follow-ups.
- **Four measurements from October 11 to 13:** prompts sized at one byte a token outside the stages that set
  `estimatedBytesPerToken`, discovery source as one JSON object a line, Gemini's output nearly all thinking, a pinned
  copy of each CLI per protocol. Re-read them from the new runs' traces, or drop them.

## UI phase

Audit every screen, control and term; research how people want this kind of setup and result shown; design around a
person's work (pick a project, choose how thorough with measured cost, start, watch, read the issues, take the plan,
see its results); one word per idea and models named by model and effort (`Opus 5.5 · xhigh`); mockups the owner
chooses from before code; then build on a `ui` branch with the browser tests. Done when the owner signs off and the
browser suite passes in Linux. Step one is done (October 25): an inventory of every screen with 70 screenshots and a
research report, kept outside the repository in the experiments folder's `ui-2026-10-25`, and the mockups the owner
chooses from ("arbitra UI Mockups": start, watch, issues, plan and results, and the words). The owner chose A for
every screen (October 25), with Watch's stages drawn as a graph whose lines into the running stage move, saving the
plan as the Summary's first action, and the Lighter lineup at medium and low effort. It was built on the `ui` branch
and merged into `main` on October 25: the run page first, then Issues, Plan and Results, then New run. Issues, Plan and Results
were built on October 25: the issues grouped by verdict (confirmed, unsettled, rejected, not checked), most severe
first, each with its place, who found it and who checked it by model and effort (the checker read from the run's model
attempts, so balanced's Sonnet checks show as Sonnet), "variant of" when an issue carries `variantOf`, and its
evidence, the check's reason, a second opinion and dissent one click down; the plan in its saved folder's order of work
(questions first, tasks with their model, "after" and "same files as", the unsure reports after the tasks, from a
read-only outline route that shares the export's rules), with the Summary's save card and, once saved, how much of what
the prompts name the premise check did not find; and each issue's result from `results.json`, the tasks' issues apart
from the reports checked after them. Fixed by that build: an absent run answered `RUN_API_500` (now 404); saving the
plan twice wrote a second folder (the Plan tab had its own save button); Issues scrolled sideways on a phone; a
whole-repository audit's records showed "Diff scope" and a "Disagreement" loop with no review rounds; and the Summary
said the plan checks unsettled issues first, when the saved plan checks them after its tasks. The report's copy button
was already named for the report. New run was built the same day as one page: the project, a card per depth with what each step runs and what a run
will use, the steps with their switches (the variant search among them), what to read, what goes into the plan, and
this computer, checked as it is filled in. Fixed by it: the check said "ready to start" above a refused snapshot; the
repository field started on the server's own folder; and depth meant effort, against spec §16.4. The inventory's last
defects, fixed the same evening: Workflows opened on an `UNAUTHORIZED_CHANGE` refusal (a preset's template kept the
shipped ID; it now opens as `<preset>-copy`); a failed run offered a resume that could not help (the recorded reason now
decides: start again, fix this computer and resume, resume now, or update arbitra and then resume, as veritra's four
stops needed); and the run page did not say whether the plan was reviewed (How it ran, on the Summary too, now says it,
also when Review the plan was off). Overview no longer scrolls sideways on a phone: on the rebuilt pages the three
real runs' Summary and every other place measured 0 px at 390 px. It owns:

- **New run, left for later:** what a run will use as a share of each vendor's five-hour and weekly windows (the app
  does not know the person's plan; today it shows tokens per vendor and a time range from the measured runs); a
  switch for checking each issue, which the runtime does not have; estimates for balanced and cheap, which say "not
  measured yet" until a run of each is measured; and a run through API keys, or with a model named on an
  OpenAI-compatible endpoint (Kimi through Moonshot, OpenRouter, a local server), which New run now writes but no run
  has made: the effort words it sends through the APIs follow the CLIs' and are unverified there (the paid-API
  bundle is parked).

## Need design

- **Depths and steps (owner's design, October 25; presets, effort words and the critic switch built the same day):** Gemini, when chosen, runs at
  high at every depth, since many people have it at little cost and unused while Opus and Sol must be used
  sparingly, but only on optional work (the third finder, the variant search), never a core role: the owner does not
  trust it with checking, merging or planning. Balanced and cheap send medium issues to Sonnet 5.5 · high and keep
  Opus 5.5 · high for critical and high ones (owner, October 25). Deep, balanced and cheap differ only in models
  and efforts: deep has frontier models (Opus 5.5, GPT-6.1 Sol) at xhigh and high, balanced the same models at low and
  medium, cheap mid-tier models (Sonnet 5.5, OpenAI's mid tier) at about medium. Two or three finding models is a
  separate choice. Every step from finding issues to the planner is available at every depth and can be switched off;
  a step is recommended off only where the runs showed its value is weak (the plan critic). Examples: deep with Opus
  and Sol only, balanced with all three models and every step. The defaults are then set from measured runs on a
  project smaller than veritra, with strong models at low and medium effort among them (this also answers the
  cheaper-checks item below). Replaces today's depth-as-effort, against spec §16.4. Researched October 25 (kept in
  the experiments folder's `depth-2026-10-25`): today's default is already deep; nothing lower has run on a real
  project. Effort is the lever where output dominates (finding, planning); checking is 99% input, so there only the
  model's tier saves (lowering its effort saves about 2%). OpenAI's mid tier today is GPT-6 Luna (Terra is the older
  GPT-5.6), at 1/20 of Sol's Codex credits. Built: effort words low to max for every Claude and
  OpenAI model, an effort for finding on its own, `workflow.critic` (off by default) in place of the depth rule,
  `roles.mediumVerifier` and `roles.merger`, depth presets in New run that write models and efforts, finder
  presets named by count, and the variant search (`workflow.variantSearch`, off; Gemini searches when it is a
  finder, else Sonnet 5.5 · high). Left: the measured runs that set the defaults.
- **Which read tools finders get** (owner's proposal, issue #7, October 27; the symbol lookup and limits by depth were
  built November 1, without raising deep's limit). Next, in order: Git history behind a switch, off by default
  (`repo.gitLog`, `repo.gitDiff`, blame, pinned to the snapshot's commit; emails redacted; `docs/privacy.md` says that
  messages and authors go to the vendors); then linters, type checkers and an offline advisory lookup run once by
  arbitra in the isolated execution, their output a readable artifact; regex search last (17 of 334 distinct
  queries had regex-like characters, all literal call text). Claude Code's own `Read`, `Grep` and `Glob` over a
  redacted copy only as an opt-in, and only if a side-by-side run shows more confirmed issues (results `native:`, not
  pooled). Stay refused: a shell for any vendor, Antigravity's own tools, web search and fetch, writes, MCP servers,
  subagents, skills and the operator's own CLI configuration.
- **Re-audit only what changed:** a later run on the same project audits the diff since the last run and the files
  that import it, and carries forward the issues still present. Builds on "Memory across runs". Owner: wanted, later.
- **Boundary units from a channel map:** socket events, routes and fetch paths, WHIP/WHEP and environment keys found
  without a model; one unit per channel with both sides' handlers. First check, free: does the map join the files of
  nextra's four client–server misses.
- **Severity from stated preconditions** (reachability, the login or action needed, the impact), mapped by code and
  answered again by the verifier, so the plan's scope uses a verified level. Severity is the weakest step today.
- **Review each fix from another vendor** (owner: yes, later, as "Check the fixes"): root cause or guard, a variant the test misses, a new defect.
- **Memory across runs:** stable issue fingerprints, disproved claims as prior evidence, fixed issues found again
  marked reopened.
- **Docs and standards as an oracle:** README, docs, `.env.example` and configuration as untrusted claims to check.
- **The execution rung,** only if the rejection test above shows it is needed (design in the research review).
- **Partial stages told the rest of the repository exists** and **a critic batched by task** are covered by the items
  above.
- **Cheap verification steps answer "inconclusive":** keep them as context for the verifier, not as verdicts.
- **A critique with degraded coverage blocks revision of all its items**; the spec suggests revising the accepted ones.
- **Questions are not merged** on the `outlineInSections` path, nor across revision rounds.
- **A pair check that stops at the output ceiling** is re-sent as segments up to 16 times.
- **A descendant that holds no pipe and whose parents have exited** is out of reach on POSIX; it needs a Job Object or
  a cgroup.

## Run helper (owner's proposal, November 4)

An AI helper that lives in arbitra, outside the runs: it watches runs, resumes the ones a resume can help, and
writes Feature requests by asking the owner questions. Built in four steps, each usable on its own; the next step
starts only once the one before it has worked on real runs. It never changes the project's code or arbitra's own code
(that stays the operator's job), and it never decides what the owner has not.

**An orchestrator of the orchestrator (owner, November 4):** the helper is code first. Watching, sorting a stop,
waiting, resuming, counting tries and recording are plain functions and runners, with no model call. A model is
called only where code cannot decide: the interview's questions and the request it writes, a stop no rule names, and
a repair proposal. Its model is a frontier one by default (Opus 5.5), chosen by the user in settings
(`helper.model`, any profile the lineup could use), and each call gets only the facts the code gathered (the reason,
the run's status, the report's lines that matter), never the whole run.

```text
 owner ──► interview ──► Feature request ──► run starts
                                               │
              run stops ◄──────────────────────┘
                 │  read the reason (failureWords)
     ┌───────────┼──────────────┬────────────────────┐
  resume now   fix computer   start again       inside arbitra
  (wait, then  (tell owner,   (tell owner,      (tell owner, attach the
   resume)      wait)          no resume)        report, no resume)
```

1. **Failure kinds** and 2. **auto-resume, no model** are built (November 11): `packages/runtime/src/failure-kinds.ts`
   reads a reason as a kind and rule that the web words are built from; a `RunHelper` started by the server resumes
   `resume-now` stops (a usage limit at its reset or when `usage-windows.ts` shows room, a time-out or provider
   failure after 5 minutes; at most 2 a run for time-outs and failures, never after a cancel), with its waits and actions in
   `runs/<id>/helper-actions.json`, so a restart keeps them, and `helper_action` events on the run page. Switches:
   `workflow.autoResume` and `helper.autoResume` in `<state>/settings.json`, both on. A run paused at its dollar cap is
   `fix-computer` and never resumed by itself. Open: the model reading of a stop no rule names (`StopReader`, not
   built: such a stop is never resumed); measure on the next real runs how many stops it resumed and how many of those
   then finished. Built November 21: the Settings page sets `helper.autoResume` and `helper.model` (its first call,
   the short summary's sentences, was built December 12: "Less work for the user", item 4), and an open run page now picks up the helper's decision and a later resume without a reload. Also
   November 21, after a real-project audit's second Codex window was left to the owner as "the same stop": a usage
   limit's resumes count apart, and it is resumed again whenever it resets later than the one last resumed for, or
   with no reset given when calls were answered since; the same reset met again, or a limit met again after two
   resumes in a row that no call was answered after, is left to the owner (`limitResumes` in the record).
   Measured on the property-management app (November 21–25): it resumed ten usage-limit stops by itself and the run
   finished; its two failures went to the owner, as they should. Built December 22, after Claude's weekly limit
   reset five days early there and the run sat 13 h: a wait of more than about an hour looks every hour whether the
   limit has room. Open from it: seen on made-up limits only; at the next early reset, check on the run's page that it
   resumed within the hour.
3. **The interview for Feature requests.** A model step before Feature mode's own requirements step
   (`model-requirements.ts`): from the owner's first sentence and the project's snapshot it asks at most about 5
   questions at a time, in plain words, each with a proposed answer, over at most 3 rounds; then it writes the
   `feature.request` and shows it to the owner, who edits or approves it before anything else is spent. It reuses
   the checkpoint pattern (`plan-questions`, `RequirementsCheckpoint`: versioned, durable, the same in CLI, HTTP and
   web) as a new `feature-interview` checkpoint, and a protocol of its own (`feature-interview`) so its prompt is
   versioned like the others. It runs on the helper's model (`helper.model`, frontier by default). Tokens are saved
   by code, not a smaller model: the repository context is the snapshot's file list and the symbol lookup's names,
   not file contents, unless the model asks to read a named file; answered questions are kept as short records, not
   the whole chat. Web: a chat-like panel in New run, Feature tab. CLI: `interview <config>`, then
   `respond-checkpoint`. The approved request and every question and answer are artifacts of the run. Test first on
   two Features of a project already audited, against requests the owner writes by hand: are fewer requirements left
   ambiguous.
   **For Audit too, optional and short** (decided November 4): a "Help me set it up" button in New run asks at most 3
   questions (which folders matter, what the project does, what worries the owner) and fills in the folders and a
   focus note for the finders. Skipping it starts the audit as today. Built after the Feature interview, from the same
   checkpoint.
4. **Limited repair, last and only if step 2's measurements show stops it could not help.** A model reads an
   `inside-arbitra` or `fix-computer` failure with the run's report and proposes one change from a fixed list:
   raise the run's token ceiling (the resume body already takes one), lower a stage's batch size, switch a failed
   optional step (third finder, variant search, critic) off, or name the command the owner should run on this
   computer. The owner approves each proposal; nothing is applied on its own. It never edits files, never changes the
   lineup's core roles, and never hides a failure: an `inside-arbitra` stop is always also reported as a defect for
   "Testers' reports". Spending cap per run, counted in the run's tokens.

Decided November 4: auto-resume is on by default for `resume-now` stops; the interview is offered for Audit as an
optional short setup; the helper's model is the user's choice, frontier by default, and the helper spends tokens only
where its code cannot decide.

## Less work for the user (owner, November 4)

Seven features so the person only starts a run and approves results. The research behind them, with what other tools
do and how far their numbers can be trusted, is in [what other tools do](docs/research-other-tools.md) (November 4,
mostly read from search snippets). Its main lesson: the tools that save the most work act on their own in a copy of
the code, check their own result with the same check that found the problem, and leave the last click to the person.
Order: 2 and 4 (built, their open points below), 3 first (cheap), 7 alongside, then 1, then 6 and 5. Each uses the run helper's model where a model
is needed, and code everywhere else.

1. **Fix it for me.** A button on the run's Summary that carries out the plan instead of exporting prompts only.
   - Where: one Git worktree per task on a new branch `arbitra/fix-<run>`, built on the Testing mode's
     `testing-worktree.ts`, `testing-task-runner.ts`, `testing-repair.ts` and `testing-task-verifier.ts`. The
     person's checkout is never touched; the result is a branch and a diff they apply with one click (or a PR they
     open). The model's network is off while it edits; running the project's own tests is an opt-in on the first use.
   - What: only confirmed issues, one task per diff, in the plan's order; a diff touching files outside the task's
     write scope is flagged (this builds the parked "Enforcing the write scope").
   - Proof: the task's test runs on the unchanged code (must fail) and on the fixed code (must pass), run by arbitra,
     not by the agent; the project's existing tests must still pass. Then the finder that reported the issue and one
     model of another vendor are asked whether it is gone and whether the diff adds a new defect.
   - Tampering: agents edit or delete tests to pass (ImpossibleBench: 92% on impossible tasks, 1% with a strict
     prompt). Edits to existing tests, test configs, CI files and skip markers are refused; the agent must stop and
     say why instead.
   - Honesty: a task whose test could not run is marked "unverified", never "fixed"; `results.json` gets the same
     record as today, plus applied as-is / applied with edits / thrown away, counted per model.
   - The prompt export stays for design-level tasks and for anyone who prefers it. Expect far less than vendor
     numbers: agent pull requests are merged 35–65% of the time against about 78% for people's (AIDev, 456K PRs).
   - First: run it on nextra's already-fixed issues, from the commit before the fixes, and compare with the owner's
     fixes.
2. **Just go.** Built December 11 (`apps/web/src/pages/new-run/just-go.ts`, `packages/runtime/src/agent-instructions.ts`):
   New run opens on the project's folder, what was chosen and why, and Start; changing a choice opens the full form
   filled in. Open:
   - Balanced and cheap have no measured run, so Just go steps down to them on deep's numbers alone and shows no
     estimate for them; their first real runs set those (see "Balanced and cheap" above).
   - Claude Code's meter is not read (it shows only in a model call), so its weekly window is counted as empty.
   - The instruction files go to every unit, nearest the root first; a folder's own file is not yet sent only with the
     units of its folder. Whether they change what finders report is not measured: compare two runs of one project.
3. **Suggested answers to the plan's questions.** Built November 21 (planner 1.1.0, `answer-check` 1.0.0,
   `workflow.answerCheck`, on when the lineup has another vendor): each blocking question carries the planner's
   suggestion and reason; one batched call of another vendor's model, never Gemini unless the run names it, answers
   them blind; "Accept all suggested" takes only the ones they agree on whose blast radius is not high; each answer is
   recorded as taken as suggested, chosen otherwise or written, and `questions.md` shows all of it. First live run,
   the property-management app (November 25): 21 blocking questions, each with a suggestion and the other vendor's
   answer; the two agreed on 7, and 12 of the 21 suggestions were "no option is known to work", holding the task for
   the owner. Open: whether the suggestions taken hold once the plan is carried out, and whether "no option is known"
   is too often the planner's answer; an incremental run asks the other model again.
4. **Short summary.** Built December 12 (`packages/runtime/src/short-summary.ts`, `short-summaries.ts`,
   `helper-calls.ts`; protocol `short-summary` 1.0.0): a finished Audit's Summary opens with at most 3 issues to worry
   about, ranked by code (severity, then the check's verdict, then how many vendors found it; rejected issues and
   notes are not ranked), with one place kept for a confirmed critical or high issue one model found alone. The titles
   show at once; each title opens the issue's details. One call of the run helper's model writes two sentences for
   each (what can go wrong, who can trigger it) from those issues' records only, framed as untrusted data; code
   refuses a reply that names another issue, leaves one out or is not one sentence each, and the titles stand, with the
   failure recorded. It is the helper's first model call, and the interview and the repair proposals are to take the
   same path (`HelperCalls`). It is written once when a model Audit completes, if the helper's model is of a vendor the
   run already sent the project to; otherwise (another vendor, a scripted run, an older run, a failure) the Summary
   asks for it on a click that names the model. Open:
   - The sentences are unmeasured on real runs: whether they are right, and whether a person reads the 3 first and acts
     sooner. Read the first few runs' sentences against their issues' records.
   - The ranking is unmeasured too: whether the 3 are the ones the owner would have picked, and whether the kept place
     surfaces real defects or a single model's false alarms (Sol found 412 confirmed issues alone on the
     property-management app).
   - Its call is not in the run's token count or its report; the record keeps what it used.
   - An older arbitra cannot read a run whose events include `short_summary`, as with every new event.
5. **Ask your run.** A chat on the run's page, and on each issue, answered only from the run's records (the
   issue, its verification, the snapshot's code at `file:line@commit`, the plan task); an answer that goes beyond
   them says so. It reads by tool calls over the run store, not by loading the run into the prompt. Its answers about
   rejected issues are checked separately: Semgrep's agreement was 96% on real issues but 41% on false alarms.
6. **Auto re-check.** After commits (a Git hook or a watch on the folder, the person chooses) or on a schedule, a run
   of "Re-audit only what changed" (above, in "Need design") reads the changed files and what imports them; a full
   audit runs weekly or monthly, since changed-files runs miss what spans files. Needs "Memory across runs"
   first: issue IDs from category, file and the code's text, not line numbers (line numbers make every issue below
   an edit look new). An issue is closed only when the re-check read its place and the code there changed;
   "fixed" (code changed) is kept apart from "dropped" (arbitra or its settings changed). Starts only while arbitra
   is open, within a spending cap.
7. **Auto bug report.** When a run stops `inside-arbitra`, the helper drafts the issue: what happened in plain words,
   version, system, the error and the stage, from `SendReport.tsx`'s report. No code, prompts or paths by default; a
   local secret scan must pass before the draft is shown (5,881 real secrets were found in public GitHub issues); the
   same stop seen before (a signature from error and stage) links the earlier issue instead of a new one. The person
   reads it, copies it and pastes it into the empty issue form beside it, as today (no part of a report goes in an
   address). Nothing is sent by itself.

## Parked

Out of the plan until the named event happens.

- **Engineering restructuring** (shared admission across runs, per-stage envelopes, clustering by representatives, one
  staged-call port for every mode, README and spec files as untrusted evidence; sizes in the
  [design audit](docs/design-audit.md#engineering-review-of-october-14)): when a defect traces to one of them.
- **Edge contracts of saved graphs**, stored but not applied: when the graph editor is used for real.
- **Feature and Testing output repairs not resized:** when those modes get real use.
- **Experiments 12, 13, 15 and 17** ([design audit](docs/design-audit.md#what-changes): lower efforts, a second
  varied discovery pass, another vendor verifying a sample, a static analyser): when a run shows defects being missed.
- **The paid-API bundle** ([completion plan](docs/completion-plan.md#deferred-the-paid-api-bundle)): with funded API
  accounts. P21 lists it as deferred.
- **A resumed Claude turn returned its tool-call markup as text once:** if it happens again.
- **Injection follow-ups from the scanner's hits:** once the measurement above shows what they hold.
- **Enforcing the write scope** (today it is advice in the prompt): when plans are carried out by agents arbitra
  starts itself.
- **An operator's cancel releases the call's slot at once**, before its CLI stops: if it ever overlaps a new run.
- **The plan critic's other spec triggers** (migration, deployment, auth redesign, cross-service, large task graph) have
  no data source in audit mode: if the critic stays.
- **The other six run plans** (the beach-status map, the web app, the blog with a CMS, the comments service, the desktop automation app, the social web app; its 7 open questions wait for the owner): when the owner wants
  those projects fixed. Re-export each first so it gets the current export.
