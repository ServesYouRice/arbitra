# Real-project runs

Audits of the owner's own projects on the current build, from October 20, 2026, and what came of carrying out their
plans. These are the product's working evidence: the [completion plan](../completion-plan.md) covers P01 to P20, and
[remaining work](../../WORK-REMAINING.md) says what is still open. Earlier measurements are in that file's history:
the P20 pilot in `git show e917ec7:WORK-REMAINING.md`, the first narratives of these runs in
`git show 7a68462:WORK-REMAINING.md`.

## The runs

| Project, date | Run | Size | Time | Calls | Tokens (per line) | Outcome | Tokens per confirmed issue | Found alone: Opus / Sol / Gemini |
|---|---|---|---|---|---|---|---|---|
| A beach-status map (Next.js), Oct 20 | — | 84 files, 11,291 lines | 80 min | 613 | 17.6M (1,560) | 81 accepted (3 high, 25 medium, 52 low), 40 rejected, 11 open | — | — |
| A web app (TanStack Start), Oct 21 | `run-757824f4` | 117 files, 10,716 lines | about 110 min | 480 | 15.6M (1,455) | 23 of 212 confirmed (3 high, 20 medium) | 677K | 12 / 2 / 0 |
| A blog with a CMS, Oct 22 | `run-7fb6177a` | 164 files, 14,204 lines | 63 min | 359 | 13.1M (922) | 41 of 180 confirmed (3 high, 38 medium) | 320K | 16 / 7 / 2 |
| A comments service, Oct 23 | `run-5a90c75d` | 93 files, 11,719 lines | 40 min | 234 | 7.5M (640) | 51 of 150 confirmed (1 critical, 7 high, 43 medium) | 146K | 20 / 8 / 2 |
| nextra, Oct 23 | `run-ccd3ccea` | 172 files, 38,967 lines | 105 min | 683 | 26.8M (688) | 126 of 415 confirmed (1 critical, 21 high, 104 medium) | 213K | 40 / 30 / 3 |
| A desktop automation app (Python and React), Oct 24 | `run-869f90f0` | 125 files, about 26,100 lines | 71 min | 418 | 15.8M (605) | 102 of 300 confirmed (10 high, 92 medium) | 155K | 45 / 15 / — |
| veritra, Oct 25 | `run-e5546c4c` | 416 files, 103,575 lines | about 5 h 25 | 1,451 | 70.0M (675) | 256 of 929 confirmed (36 high, 220 medium) | 273K | 133 / 50 / — |
| Java and React project (MacBook), Oct 26–27 | `run-755a4cc3` | about 33,000 lines | 28 h wall, most of it asleep or stopped | 917 | 42.6M (about 1,290) | 84 of 275 confirmed (1 critical, 18 high, 65 medium) | 507K | 19 / 11 / 19 |
| A social web app (Elixir and Next.js), Nov 1 | `run-b1997046` | 572 files, 84,380 lines, no tests | 3 h 17 (6 h 19 with its pause) | 1,627 | 112.2M (1,330) | 175 of 434 confirmed (36 high, 139 medium) | 641K | 81 / 51 / — |
| memoria, Nov 10–11 | `run-bcd4fc1e` | 562 files, 87,971 lines, no tests | about 4 h 30 (21 h 09 with its pauses) | 2,252 | 130.3M (1,482) | 292 of 684 confirmed (42 high, 250 medium) | 446K | 134 / 89 / 4 |
| A property-management app, Nov 21–25 | `run-5fd4c0d4` | 977 files, 138,051 lines, no tests | 7 h 22 awake (4 days 9 h with its waits and sleeps) | 3,884 | 261.2M (1,892) | 634 of 1,308 confirmed (107 high, 527 medium) | 412K | 142 / 412 / 31 |

The beach-status map ran before confirmed issues were reported, so its counts are accepted issues. The beach-status map, the web app and
the blog ran with one peer-review round; the comments service, nextra and the desktop automation app without one, the default since October 23.
Gemini ran at high thinking on the beach-status map and the web app, at medium after that; the desktop automation app ran on the two-auditor default
(Claude Code and Codex) with the plan critic. memoria ran three finders at depth deep (Opus 5.5 xhigh through the
owner's Anthropic API key, GPT-6.1 Sol xhigh through Codex, Gemini 3.8 Flash high through Antigravity), checking on
the same Opus at high, the plan on Claude Code, critic and variant search off.

What each run changed:

- **The beach-status map** (Gemini critic, every issue verified; verification 10.6M of its tokens): Sol as critic and Opus as
  critique checker; verification only of the issues the plan covers (58% of the candidates were below it); the token
  limit sized from the project (3,500 tokens a line, about twice the measured 1,560); raising the limit of a paused
  run; files Git ignores left out of the snapshot (a 600 KB Playwright report refused the project); model-activity
  artifacts open again (their IDs were too long a route).
- **The web app** stopped at the critic on the Codex five-hour window and was resumed. Because of it: a usage limit
  pauses the run and resumes it after the reset (475ca4e); "last activity" and the report's state during a stage
  (557d265); and safeguards against losing issues (db282ef, 11bd2cb): check-first prompts for issues the verifier
  could not settle, a severity lowered by one reviewer alone no longer takes an issue out of the plan's scope (25
  such issues here), a second model before a critical or high issue a reviewer backed is rejected (12 here), and the
  accepted issues no task fixes listed in the saved plan (48 here). Together these add about 37 questions to a run
  of this size, about 3M tokens.
- **The blog** showed that the snapshot read a fixed list of extensions and left out all 30 `.astro` files;
  Astro, shell, C-family and other common sources are now read (ede4b14). Its replay without peer review is
  `run-d6fbbf98` (experiment 11 below).
- **The comments service**, the first run without peer review. A first attempt failed when Gemini asked for a ninth tool
  turn on one discovery window: a tool call past the limit is now answered unrun with `TOOL_TURN_LIMIT_REACHED` and
  the model gets one more turn, and a model that still asks gives a rejected reply that the stage records as a gap
  (26e13e4). With no review round, the consensus reason now says that no review ran (b386e0e).
- **nextra**, the largest so far (13,487 of its lines are tests). Wall time: discovery 53 minutes (Opus the long
  pole; Gemini done after 25, Sol after 29), clustering 6, verification 19 (14.4M tokens in 497 calls for 192
  questions), plan 17, critic and its check 4, revision 5. Of the project's known defects, both access-control
  concerns were found and confirmed, one as the critical issue; a gap that spans client and server (the client never
  sends the operator token a remote host needs) was not. Because of it (80d7065, c419640): Sol opened every finding
  with the `<quotes>` block the prompt asks for before reasoning, 44% of the text, repeated into every later stage,
  and discovery now drops a leading block and records which findings had one (`quoteBlocksRemoved`); and a completed
  run whose gate fails only on work left for a person reads "done · needs you" in the web app, with the issues to
  check by hand, the questions only the project owner can answer and what the run could not see. Without peer
  review no auditor is counted as a missing reviewer. The CLI gate is unchanged and still exits 1.
- **The desktop automation app**, the first default run on two auditors with the plan critic (fixed that morning, see below), audited
  from a clone of its `origin/main`. No call failed. Verification took 8.9M of the 15.8M tokens (319 calls), the
  critic and its check 1.4M (9%), planning and revision 2.2M. 83 of the plan's 84 tasks verify with the project's
  own commands, read from its manifests. The snapshot masked three lines of code as secrets
  (`secrets.token_urlsafe(32)` and two reads of the token header), so the auditors wrote that they could not check
  how the capability token was made and compared: a call or an index on a secret's name now reads as code
  (6daff11). Once, near the end of planning, the server took more than 20 seconds to answer a status request; it
  did not happen again.
- **veritra**, the largest so far (about 40,000 of its lines are tests; generated files left out), on the two-auditor deep
  lineup with the plan critic, from a clone of its `origin/main` (67ecb85). The 400-file snapshot limit refused it and
  is now 1,000 (45ed1d2). Its time is active time: the run also waited 55 minutes on Codex's five-hour limit and 2 h 20
  stopped on a failure. Wall time: discovery 2 h 50 (Opus done after 2 h 37, Sol the long pole; 9 turns ended without
  an answer, most at the 15-minute call limit), clustering 7 minutes, verification 40 (45.5M of the 70.0M tokens,
  391 questions at 116K each), plan 39 for 227 tasks (a plan of 1.5 MB, 120 open questions), critic 61 in 12 batches,
  its check 2, revision 7 (17 calls, all 19 blocking points revised). The critic and its check took 5.7M (8%), and
  its batches carried none of the 254 files the plan cites. The run stopped three times after the plan, each time
  fixed at the cause and resumed with every finished stage replayed: the critic's sizing measured the whole plan and
  the prompt compiler refused it at 1 MiB (44a5225); every critic batch carried the plan's 370 KB of plan-wide notes
  and reserved Sol's whole 128,000-token output ceiling, so no batch fit (766a289); and the revision's calls carried
  the same notes (3539d7c). A fourth stop was a slip in that last fix: rewording a sentence every critic batch
  carries changed their recorded inputs (23e0f59).
- **The MacBook run**, the first on a tester's machine: v0.3.1 from the download, macOS on Apple silicon, three
  finders at depth deep (Opus 5.5 xhigh, GPT-6.1 Sol xhigh, Gemini 3.8 Flash medium), a private project the owner
  keeps there. It reached COMPLETED after several resumes; the gate failed on unresolved issues, degraded coverage
  and blocking plan questions. 118 of the 275 candidates were not checked, 27 the source could not settle. Its
  reports are GitHub issues #2 to #9, all fixed on `main` on October 27 (604d5ac, 2bf3a54, f55ca5b, 4609874,
  04a155f): agy 1.4.7's bare `unknown` step failed every Gemini call (#2); the Mac's idle sleep ran out the
  15-minute call limits in its dark wakes and failed the run twice as provider timeouts, once blamed on Claude and
  once on Sol (#3; 20 of Sol's 143 calls failed, 1,271 call-minutes); the ChatGPT app's own Codex CLI (0.158.0) did
  not know Sol and the error blamed the plan (#4); Gemini made no tool call in 10 discovery calls, since the CLI
  preamble forbade reading (#5); a hex identifier read as a failed call's reason, and one failed unit ended a
  finder's whole discovery, Gemini's after 5 of 32 units (#6); five unrelated files edited the next morning made
  the failed run unresumable and its finished discovery unusable (#8). Gemini, with no tool call, confirmed 19
  issues no other finder found, as many as Opus, for 5.0M discovery tokens against Opus's 18.3M.
- **The social web app**, the first run of v0.3.2 here, on the two-finder deep lineup with the plan critic off, from a clone
  of its `origin/main` (9e3a070). A first attempt with the tests in (909 files, 173,244 lines) was cancelled after 12
  minutes by the owner's choice: this run leaves out the tests, the generated files, `design`, `implementation`,
  `scripts` and the test and lint settings. Wall time: Opus's discovery 1 h 45 (84 units, 62.8M tokens), Sol's 2 h 30
  active (49 units, 14.8M) with a 3 h pause on Codex's five-hour limit between, which ended by itself; merging 3
  minutes (0.5M), checking 20 (31.4M, 197 questions in 601 calls, 159K each), the plan 22 (2.7M; 166 tasks, 7 open
  questions). Reading beyond each unit is now the largest cost: discovery was 69% of the tokens (veritra 18%), Opus
  715K input and 32 tool calls a unit (veritra 62K and 1.8), Sol 292K and 24 (52K and 1.4), 86% and 75% of it from the
  cache, and in 70 limitations the out-of-unit budget ran out. Codex's five-hour window went from 0 to 100% in about an
  hour on 10.3M input and 0.33M output, counting the cancelled attempt. Nothing crashed: the server ran throughout,
  and the only failed calls were the 4 refused at that limit and 2 questions stopped at the verifier's 16,000-token
  ceiling, which stayed unsettled. None came near the 15-minute limit: Sol's turns at xhigh took 37 seconds at the
  median, 359 at most. 89% of the checked issues were confirmed (veritra and nextra 65%) and 2.1 per 1,000 lines of
  production code (4.0 and 4.9), on different projects. The reading is in real use: 151 of the 175 confirmed issues
  cite a file beyond their unit, though that does not show they would have been missed without it. 158 of the premise
  check's 209 "not found" are Elixir's `name/arity` read as literal text.
  Because of it, New run now estimates from the runs that read this way (it said 600 to 700 tokens a line), offers
  one click to leave out a file over the 512 KB limit, and keeps the tests' tick when a project over the file limit
  is read again without them.
- **memoria**, the first run through the Anthropic API key, from a clone at fe02fa0 with the tests, `scripts`,
  `implementation`, `docs`, `public` and the test and lint settings left out (New run counted 567 files and 88,659
  lines; the run's own preflight 562 and 87,971, used here). Wall time: Opus's discovery 1 h 50 (96 units and one
  injection follow-up, 59.3M tokens); Sol's 53 units in three stretches between Codex's limits (16.6M); Gemini 5 of
  its 104 units (2.7M); merging 4 minutes (0.4M); checking about 39 minutes of calls (45.5M, 305 questions in 1,100
  calls); the plan 39 minutes on Claude Code (5.9M, 46 calls; 243 tasks). It stopped five times, each resumed with the
  finished work replayed (measured below). Fixed on `main` because of it: the API transport had never run against a
  current model, so every call was refused (effort sent as `thinking.effort`), nothing was cached and thinking was not
  replayed (37f7334); Antigravity 1.5.4 follows Gemini's reply with "improperly formatted function call", which lost
  the reply and ended Gemini's discovery after three such units (db7a0b2, b3c5026); and a resume can now leave out a
  finder whose allowance is out for days (`leaveOut`, 7fefa29), stop checking issues below the plan's scope
  (`skipBelowPlanScope`, c197da9) and give a stage not yet started to a profile it adds (`reassign`, ec08507), each
  for a stop this run met. The run used these as builds 664e9fa, 1906cfd, 5d4b08b, f3f0971, a10f773 and b0a0803,
  before they were rebased onto `main`. The `claude` on PATH (npm, 2.0.51) is refused by current models; the plan ran
  on the VS Code extension's 2.1.322 through `ARBITRA_CLAUDE_CODE_EXECUTABLE`.
- **The property-management app**, the largest so far, on three finders at depth deep through the subscriptions
  (Opus 5.5, GPT-6.2 Sol, Gemini 4 Argon at high through Antigravity), at f6bdb50 with the tests left out. It started
  before eight calls at a time and the Gemini fallback were built, and a resumed run keeps its lineup, so it ran four
  at a time and never switched Gemini's model. Finding took 4 h 14 awake: Opus 162 of 162 units (94.9M tokens, 1,116
  calls), Sol 96 of 96 (22.0M, 365 calls) over four Codex Plus windows, Argon 23 of 163 (7.0M, 94 calls) before its
  own weekly limit, after which its units went undone (`optional_step_limited`). Sol and Argon made 61 and 71
  tool-call errors, Opus 9. Merging took 4 minutes (1,410 findings to 1,308 issues: 76 merged, 57 rejected; 0.54M),
  checking 1 h 29 awake (691 questions in 2,203 calls, 123.9M, 179K a question; the 617 low and informational issues
  were not checked; 92% of the checked were confirmed), the plan 1 h 35 (12.9M in 100 calls: 483 tasks in 51 sections,
  288 questions, 21 of them blocking, with suggested answers checked). Sol was by far the cheapest finder: 412
  confirmed issues no other finder found, 73 of them high, on 22.0M tokens, against Opus's 142 (19 high) on 94.9M.
  Merging left near-duplicates among the confirmed issues: one payment-outbox defect five times, one receipt render
  three times. Of the 4 days 9 h, 27.6 h were awake waits on usage limits and about 70 h the PC asleep (six sleeps;
  checking's stage time counts 9.7 h of one). Claude's weekly limit stopped merging on November 22 and the run helper
  waited for its reset on the 28th, but the limit reset early and the run sat 13 h until resumed by hand: a wait never
  reads the meter again, and Claude's meter is read only from a model call. Claude's five-hour window then held about
  26M of the run's tokens (shared with a coding session), against about 57M measured in October. The helper resumed
  ten usage-limit stops by itself. Fixed on `main` because of it: Windows refused the rename of the artifact index
  (16,234 entries, 9.9 MB, rewritten whole on every publish) for longer than its retries, which failed the run during
  the plan, and every read of the index parsed the whole file again; it is now read from memory until its file
  changes and the rename is retried for about 10 seconds (05a8d7c). A planner section whose output repair could not
  fit beside its input failed the run; such a section now counts as output-limited, so its stage splits it (a12606a;
  two sections split 7 and 6).

Verification costs 75K to 86K tokens a question. Gemini's confirmed finds that no other model made, against what its
audit cost: the web app 0 for 2.1M tokens at high thinking (560 call-minutes; 17 of 51 calls lost, 12 to its content
filter and 5 to its output ceiling), 7 in that run's replay; the blog 2 for 1.9M at medium (135 call-minutes; 9 of 47
calls refused); the comments service 2 for 1.1M (6 of 21 refused); nextra 3 for 2.0M (2 of 39 refused); the MacBook run 19 for 5.0M
(200 call-minutes; 8 of 94 calls failed, most before the fix for agy 1.4.7); memoria 4 for 2.7M at high (263
call-minutes; 25 of 70 calls failed, and 99 of its 104 units were never answered); the property-management app 31
for 7.0M on Gemini 4 Argon at high (94 calls; 23 of its 163 units before Argon's weekly limit). Gemini has been
opt-in since v0.2.1, so its share is measured only on a run that uses it.

## What the reading costs (November 1)

From the social web app's records. At list prices the run would cost about $106 for Opus's discovery alone, an estimate; a
subscription's meter may weigh these differently: output about half, cache writes $41, cached reads $10. So pruning old
tool results in a loop can raise the cost, since an edit rewrites what follows it. Why Opus used 4× Sol's tokens: 84 units
against 49 (sizing reserves each model's whole output ceiling, 128K against 64K), 9 to 10 turns a unit against 5, 79K
against 59K a turn, and 397 findings against 130. Its turns that ask for reads took 231 of 417 call-minutes and 1.40M of
2.71M output, 817 tokens at the median and 6,222 at the 90th percentile, so reading is not a separate simple job.

Of the confirmed issues, 39 cite a file first read after turn 3, 23 after turn 4, 13 after turn 5 and 0 after turn 7 (no
tool ran later), so deep keeps its 8 tool turns. A first prompt was byte-identical through the index (about 24,000 characters) and
was still never read from the cache by Claude Code, which sends a prompt as one block: 0 of 302 first calls.

Sources that shaped what was built and what is left to test, seen as abstracts or secondary summaries where marked:
[prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) and
[effort](https://platform.claude.com/docs/en/build-with-claude/effort) (Anthropic);
[SWE-Pruner](https://arxiv.org/html/2601.16746v1) (line pruning cut tokens 23 to 38% on another kind of agent);
[a budget tracker](https://arxiv.org/abs/2511.17006v1) (web-search agents, summaries only);
[CodeScout](https://arxiv.org/pdf/2603.17829) (localization by model size);
[RepoAudit](https://arxiv.org/pdf/2501.18160) ($0.95 per true bug, 78% precision);
[project-scale recall](https://arxiv.org/html/2601.19239v1) (21 to 34%);
[SWE-Router](https://arxiv.org/abs/2607.00053) (abstract and summaries);
[a CVE portfolio study](https://icml.cc/virtual/2026/78010) (abstract only). None measures a cheaper model choosing what a
stronger one reads for bug finding.

A cheap run of the v0.4.0 build (November 1, 11,689 lines from the social web app, Sonnet 5.5 and GPT-6 Luna, `run-26ae97b0`)
took 6 minutes and 4.9M tokens with no failed call, 2 units each and no finding rejected for its quotes. `repo_symbol` was
used 11 times for 52 names, and the saved plan is no longer ignored by Git. Luna's second unit read 156K of 307K from the
cache; Sonnet's read none. A cheap run of 11,689 lines is too small to measure the savings, which wait for a real project.

## memoria measured (November 11)

From `run-bcd4fc1e`'s records (`metrics/model-activity.jsonl`, the discovery, verification and plan artifacts, the
events), with no model calls. Times are UTC, from the events and the times the call records were written.

| Stage | Model, route | Calls (failed) | Call-minutes | Tokens | Read from the cache / written |
|---|---|---|---|---|---|
| Discovery | Opus 5.5 xhigh, API | 755 (0) | 429 | 59.3M | 47.2M / 9.2M |
| Discovery | Sol xhigh, Codex 0.162.1 | 277 (5) | 317 | 16.6M | 12.2M / — |
| Discovery | Gemini 3.8 Flash high, Antigravity 1.5.4, then 1.5.5 | 70 (25) | 263 | 2.7M | 2.0M / — |
| Merging | Opus 5.5 low, API | 4 (0) | 3 | 0.4M | 0 / 0.4M |
| Checking | Opus 5.5 high, API | 1,097 (0) | 143 | 45.4M | 32.0M / 13.0M |
| Second opinion | Sol high, Codex | 3 (1) | 1 | 0.04M | — |
| Plan | Opus 5.5 high, Claude Code 2.1.322 | 46 (0) | 139 | 5.9M | 2.2M / 2.8M |

2,252 calls, 31 failed, 130.3M tokens (125.2M in, 5.2M out). Discovery was 60% of the tokens (the social web app 69%),
checking 35%. By vendor: Anthropic 85%, Codex 13%, Antigravity 2% (New run's three-finder shares are 81, 12 and 7).

**What the API cost.** No call recorded a price (`costUsd` is empty), so this is the recorded tokens at Opus 5.5's list
prices: $4 a million uncached input, $5 a five-minute cache write (the only kind the transport asks for), $0.20 a
cache read, $20 output. The plan on the Max login and Sol and Gemini on their subscriptions have no price.
- **Discovery $112.88:** cache writes $45.91 (9.18M), reads $9.44 (47.2M), output $57.52 (2.88M).
- **Merging $2.46. Checking $80.09:** writes $65.05 (13.01M), reads $6.40 (32.0M), output $8.63 (0.43M); $38.86 before
  the stop at 09:04, $41.22 after it.
- **Together $195.43:** cache writes $112.98 (58%), output $66.59, reads $15.84, uncached input $0.02.
- **Nothing is shared across conversations:** the transport marks only the end of a request for the cache
  (`cache_control` in `anthropic-messages.ts`), so a call reads only what an earlier turn of its own conversation
  wrote. 0 of the 98 first discovery calls and 0 of the 305 first question calls read anything, though each begins
  with the same instructions, and discovery's with the same index. Discovery's first calls wrote $22.43, checking's
  $57.

**Reading beyond the unit** (`toolUseOfUnits` and `readsBeyondUnits`; the social web app's figures in brackets, from its
records counted the same way):

| | Opus | Sol | Gemini |
|---|---|---|---|
| Units | 97 [84] | 53 [49] | 5 of 104 |
| Turns a unit | 7.8 [9 to 10] | 5.1 [5] | 9 |
| Units at their last tool turn | 33 [about half] | 0 | 5 |
| Tool calls a unit | 25 [32] | 21 [24] | 24 |
| Input a unit, share from the cache | 581K, 84% [715K, 86%] | 300K, 77% [292K, 75%] | 480K, 81% |
| Files read beyond a unit, median | 35 [13] | 32 [11] | 23 |
| Bytes read beyond a unit | 53 KB [46 KB] | 63 KB [64 KB] | 44 KB |
| Reads refused at the budget | 231 [10] | 261 [99] | 0 |
| Limitations that name the budget | 35 [35] | 19 [35] | 1 |

- **Calls by tool:** Opus `repo_search` 1,071, `repo_read_file` 1,065, `repo_symbol` 297, `repo_list_tree` 18,
  `repo_stat` 3, `artifact_read` 2; Sol `repo_read_file` 667, `repo_symbol` 221, `repo_search` 219, `repo_list_tree`
  19; Gemini `repo_read_file` 62, `repo_search` 51, `repo_symbol` 3. Failed tool calls: Opus 56, Sol 61, Gemini 4.
- **`repo_symbol`** looked up 1,281 names for Opus (in 96 of its 97 units), 977 for Sol (all 53) and 12 for Gemini.
  The records count the names; the names themselves are only in each call's transcript. No unit asked for a tool
  after its last tool turn (`askedPastLimit` 0).
- **The citations hold:** 247 of the 292 confirmed issues cite a file beyond their unit (the social web app 151 of 175).
  Of the checked issues, 247 of the 253 that cite beyond their unit were confirmed, and 45 of the 52 that do not.
- **Tokens a line:** 1,482 (the social web app 1,330), discovery alone 892 (920). The rise is checking: 305 questions
  against 197. New run's deep estimate was built on 1,290 and 1,330 a line; since
  December 22 it counts this run and the property-management app too (1,290 to 1,892).

**The verification questions** (Opus only; targeted-verification 1.1.0 on every call here, 1.0.0 through Claude Code
on the other two):

| | memoria | the social web app | veritra |
|---|---|---|---|
| Questions | 305 | 197 | 377 |
| Calls a question | 3.6 | 3.1 | 2.8 |
| Tool calls a question | 4.2 | 4.6 | 4.1 |
| Tokens a question | 149K | 159K | 115K |
| Written to the cache by the first call | 37.8K | 48.2K | 36.7K |
| First calls that read the cache | 0 of 305 | 0 of 197 | 0 of 377 |
| Tokens read back for each one written | 2.5 | 1.9 | 1.7 |
| First calls' share of the list price | 75% | 80% | 79% |
| A question at API list prices | $0.26 | $0.31 | $0.25 |

- **The related source ran:** `verification-related-source` has an entry for each of the 305 questions, 1.2 KB at the
  mean (the estimate was 2.8 KB), 8 with nothing found, none left out. Tool calls a question fell 9% from the social web app,
  near the estimate of about 10%, but on another project and another route, so it is not a clean comparison. The
  locked layer in Claude Code's system prompt did not run, since checking went through the API.
- **No answer needed a repair** (0 of 1,097 calls), so the verifier's required reason cost nothing here.
- **292 of 305 confirmed** (96%; the social web app 89%), 5 rejected, 8 unsettled. By finder: Sol 154 of its 154 checked,
  Opus 199 of 206, Gemini 5 of 11. The one severe rejection got its second opinion from Sol, which rejected it too.

**Units and issues by finder.** Sizing still reserves each model's whole output ceiling (Opus 128,000 tokens, Sol
64,000, Gemini 65,536): Opus had 96 units of 30 KB at the median (5 files), Sol 53 of 52 KB (9 files), Gemini 104 of
28 KB (5 files), measured on the clone at the audited commit. The 805 findings (Opus 601, Sol 192, Gemini 12) made 684
issues:
- **Opus** is in 567 (493 alone), 199 confirmed (134 alone); it raised 346 of the 364 low issues and all 15
  informational ones, which the plan's scope leaves unchecked.
- **Sol** is in 180 (106 alone), 154 confirmed (89 alone).
- **Gemini** is in 12 (11 alone), 5 confirmed (4 alone).
- **Together:** Opus and Sol 73 issues, 64 confirmed; all three 1, confirmed.

**Gemini.** 17 of its 104 units were sent: 5 answered, 3 were blocked by Gemini's filter, and 9 failed on
Antigravity's "improperly formatted function call" (18 calls, each after three attempts, up to 23 minutes a call).
Then its allowance ran out for 72 hours (4 calls) and the resume left it out, so 99 units are gaps. With the tools
preamble it reads: each answered unit used all 8 tool turns, 40 of its 45 answered calls asked for the snapshot's
tools (the other 5 are the final answers), 121 tool calls in all. Calls to Antigravity's own tools are not recorded
apart. 5 confirmed of 11 checked is too few to say whether reading changes what it confirms.

**Sol at xhigh.** Its 277 discovery calls took 42 seconds at the median, 189 at the 90th percentile and 430 at most,
none near the 15-minute limit (the social web app 37 and 359), at 30 output tokens a second at the median. No unit split at
the time limit (`timeLimitSplits` is empty for all three finders). No turn ran at high, so the two efforts are still
to compare.

**The stops.** Paused or stopped for 16 h 37 of the 21 h 09:
1. **Codex, 17:49:34:** Sol's last answer before the five-hour limit came at 16:26, 27 minutes in (88 calls, 5.1M in,
   0.20M out); the run paused when Opus's discovery ended. Reset 20:41; the server's wakeup resumed it at 20:42:34.
2. **Codex, 21:27:20:** after 171 calls in 44 minutes (10.1M in, 0.39M out); reset 01:43. A restart for a new build at
   21:28 dropped the wakeup, and the run was resumed by hand at 07:14:53, 5 h 32 after the reset.
3. **Antigravity, 07:49:08:** out for 72 h 49, until November 14, 08:28. Resumed at 08:18:18 with Gemini left out.
4. **A restart:** checking was stopped for the `skipBelowPlanScope` build after its last answer at 08:40:48 (the stop's
   own time is not recorded) and resumed at 09:04:12.
5. **Codex, 09:22:32,** on the one second-opinion question, when Opus had answered every other question. That window
   had seen 13 discovery calls (0.73M in, 0.06M out); whether other use of the same ChatGPT account shared it is not
   recorded. Reset 12:17; resumed by hand at 12:26:56 with the plan given to Claude Code. The second opinion took 2
   calls, the plan 39 minutes, and the run completed at 13:07:56.

**The plan.** 243 tasks for the 292 accepted issues (43 for a strong model, 161 balanced, 39 fast), then the 8 unsure
reports, 12 blocking questions and 110 more with a default; 23 sections of up to 13 issues and one call merging their
questions. Its title is the 23 sections' titles joined with ";" (3,709 characters: `planner-sections.ts` joins them
when there is more than one section), and the README shows it as 23 bullets under "Plan · 243 tasks for 292 issues".
The premise check found 4,905 of the 5,006 things the prompts name; 101 were not found, in 69 prompts, and 21 quotes
sat at other lines. The note on the one instruction-shaped line says "`src/lib/ai/sort-piles.ts` lines 20".

**What it answered** of the lists in [remaining work](../../WORK-REMAINING.md). Nothing under "To test next week" was
set up: the run used deep's default efforts (xhigh, xhigh and high for finding, high for checking and the plan, low
for merging), and its one departure from the default lineup, Opus through the API key in place of Claude Code, is not
one of those experiments. Two of them got data in passing: units still split 96 to 53 by output ceiling, and none of
the 98 first discovery calls read the shared index from the cache. Of "Measure on the next runs":
- **Answered:** discovery reading beyond its unit (above; `PLAN_WINDOWS` not checked), the verifier's required reason,
  Claude Code's cache on first calls (the plan's 26 first calls wrote 2.58M and read none), and what a verification
  question costs with 1.1.0's related source.
- **In part:** Gemini with the tools preamble (it reads; its own tools are not recorded), Sol at xhigh (no turn at
  high), the time-limit splits (none happened), the premise check (when the plan was saved, not by an agent), and the
  injection scanner (one uncited hit, not read).
- **Not touched:** test files packed with their source (tests left out), the new export, the variant search, Codex's
  system skills, the Sonnet second look, eight units at a time, the critic's source and the four October measurements.

What it says about arbitra:
- **The API route pays for its cache writes in full:** with one cache mark at the end of a request, the shared start
  of every unit and every question is written again, never read. Cache writes were 58% of the $195.
- **An optional step can hold the run:** the one second opinion waited 3 h 04 on Codex's window while Opus had
  answered every other question and the plan, on another login, could have run.
- **A restart loses the wakeup:** twice here, the longer one 5 h 32 past the reset.
- **Codex's Plus window lasts well under an hour of Sol at xhigh on a project this size:** 27 and 44 minutes, and the
  run met Codex's limit three times.
- **Gemini through Antigravity is the least reliable finder:** 5 of 104 units answered, 263 call-minutes for 4
  confirmed issues no other finder found.
- **Checking confirms nearly all it is asked** (96%; Sol 154 of 154). Until the plan is carried out, a lenient
  checker cannot be told from precise finders.
- **Reading grew again:** nearly three times the files beyond a unit and four and a half times the refused reads of
  the social web app, with fewer of Opus's units at their last turn; 1,482 tokens a line is above New run's basis.
- **Small defects:** the plan's title joins every section's title; the instruction note says "lines 20" for one line;
  New run and the run's preflight disagree on the project's size (567 files and 88,659 lines against 562 and 87,971).

## Peer review measured (October 23)

Item 11 of the design audit, no peer review, is measured and is now the default of the
subscription Audit template (October 23; the API-key templates keep one round, so the smoke checks still cover
the review path). Each finished run was replayed with zero rounds on its own discovery
(`replay <run> --max-rounds 0`):
- The blog, same build: 44 confirmed against 41 with review, 39 the same; after discovery 3.9M tokens against
  9.4M (the whole run about 7.6M against 13.1M). Review's one addition was a defect a reviewer raised, confirmed
  twice under two titles. The five only the replay confirmed were most likely lowered below the plan's minimum by
  review and never verified.
- The web app (its run predates later fixes, so only indicative): 39 confirmed against 23, 21 the same, 2 added by
  review; after discovery 6.4M tokens against about 11.8M.
- Without review no reviewer votes, so the second opinion before rejecting a severe issue never fired (7 severe
  rejections on the blog). Every severe rejection now gets it when no review ran.

## A cheaper verifier measured (October 24)

Verification is about half a run's tokens (nextra 14.4M of 26.8M, 192 questions). Issues below the plan's severity
bar are no longer verified by default (`belowPlanScope: "skip"`; before that, low and informational questions were 29
to 35% of a run). A cheaper verifier (design audit item 14) was measured by replaying nextra's run with Sonnet 5.5
verifying every question (`run-98e2ee7a`, in the experiments folder):

  - **Cost:** hardly lower. Verification took 11.7M tokens in 412 calls against Opus's 13.3M in 454, and 62
    call-minutes against 70; the saving is only what a Sonnet token costs against an Opus one.
  - **Verdicts:** of 188 verified issues, 22 differ (12%). Sonnet confirmed 10 that Opus left unsettled or
    rejected, rejected 2 that Opus left unsettled, and left unsettled 6 that Opus confirmed (2 of them high) and 4
    that Opus rejected.
  - **Where the truth is known** (nextra's plan carried out): Sonnet was wrong all three times. It confirmed the fMP4
    restart claim (check 05, which does not hold), left the forwarded-IP defect unsettled (TASK-005, proven by a
    failing test), and rejected the OBS gate on tunnelled sockets (check 07, real when audited). Opus confirmed the
    second and left the other two unsettled. One more Sonnet confirmation, "`TRUST_PROXY=1` enables IP spoofing",
    looks wrong too: Express's `req.ip` is only logged.
  - **Scored against the carried-out plan** (nextra's `.arbitra/dev-notes/verifier-comparison.md`, since removed there and
    kept in its Git history at `607d3d1`): 15 of the 22
    differing verdicts have a known truth; the other 7 were Opus rejections that never reached the plan.
    - **Opus:** right on all 6 of its definite calls, all real defects proven by a failing test, which Sonnet left
      unsettled. It left the other 9 unsettled.
    - **Sonnet:** right on 6 of its 9 definite calls, all medium. It was wrong on both highs it decided (it
      confirmed check 05 and rejected check 07) and confirmed check 18, a medium that did not hold.
    - **Confidence:** it does not separate Sonnet's right calls from its wrong ones (0.70 to 0.86 for either).
    - **Where Opus left a medium unsettled:** Sonnet decided 6 of 7 rightly.
    - **One Sonnet question ran to the 128K-token output limit** (C-5a27b05f4697) and was recorded as unanswered.
      A verifier answer that long means something looped; cap or stop it far earlier.
  - **So far:** a cheaper primary verifier is not worth it, since it misses real defects Opus confirms; the default
    keeps Opus. Worth one measured try in balanced audits: a Sonnet second look at medium reports Opus leaves
    unsettled (about 28K tokens a question, against about 122K for an agent to decide a check), off until the next
    real run shows it holds beyond these 7 cases. High and critical stay with frontier verifiers, as in deep audits.

## The two checking switches measured (December 26)

42 of the messaging app's 377 verification questions (22 confirmed, 12 rejected and 8 left open by the run; 11 high)
were asked again on Opus 5.5 at high, each time with one setting changed (`tooling/verification-measure/replay.mjs`).
The sample favours questions that share files, large files, and rejected, open and severe issues, so it is harder and
dearer than a run's average.

| Arm | Calls | Tokens | At list-price weights | Same verdict as the unswitched arm | Same verdict as the run |
|---|---|---|---|---|---|
| Both switches off | 211 | 10.7M | 4.17M | – | 33 of 42 |
| `maxQuestionsPerCall: 3` | 101 | 6.6M | 2.66M (−36%) | 37 of 42 | 33 of 42 |
| `sourceWindow: "large_files"` | 205 | 7.7M | 3.13M (−25%) | 38 of 42 | 34 of 42 |

- **Neither met the bar** set on December 11 (98% of verdicts the same, no critical or high issue lost, tokens saved).
- **Grouped,** the checker rejected a high issue that the run and the unswitched arm left open, and a medium one that
  both confirmed.
- **With windows** it confirmed all 22 issues the run had confirmed (the unswitched arm left two of them open) and one
  medium the run had rejected. High issues get no window: the one high verdict that changed is the checker's own noise.
- **The bar was stricter than the checker is steady:** a second unswitched pass of the same 42 questions (10.2M tokens,
  3.97M at list-price weights) gave 3 of them another verdict than the first. Windows differ from the two passes on 4
  and 5, so they miss even that bar by one or two questions, which 42 questions cannot tell from chance.
- **What windows changed:** they kept all 23 issues both unswitched passes confirmed (grouping kept 21). The two extra
  differences are medium issues both passes rejected and windows confirmed, at 0.55 confidence and from the same facts:
  a borderline case judged the other way, not source that was missed. They save 21% against the second pass.
- **Decided** by the owner on December 26: windows are the default (`verification.sourceWindow: "off"` turns them off),
  and grouping stays off. Only Opus 5.5 was measured as the checker.

## Test files packed with their source (October 24)

Units were packed in path order, so `tests/` filled units of its own: 6 to 14 accepted issues a run were claims about
production code that cited only test lines, which clustering cannot join to a report citing the source. Now each test
file goes into the unit of the file it imports whose name it carries (else the last file it imports), Python imports
are resolved for this, and an oversized module splits between a file and its tests rather than inside. Measured on
the six real-run projects at a 60 KB unit: test files packed with the source their name points at went from 37 of 119
to 82 (nextra 0 to 31 of 48), test-only units from 23 to 10, and units from 99 to 108 (9% more discovery calls).

## Plans carried out

The runs were on the owner's own projects, so their plans are carried out there, on a `dev` branch of each project
(never `main`), counting the issues fixed, not reproducible and blocked, what the fixes broke, and the work the plan's
prompts did not cover (edits made by hand, questions only the owner could answer). First findings, before nextra's
plan was carried out: 79 of nextra's 105 prompts cited validation ids (`VAL-003 tests exist and pass`) and 47 cited open
questions (`section-…/Q-004`) that the folder never defined, since only the 5 blocking questions of 68 reached
the README; each prompt now carries the checks and questions it cites, and `questions.md` lists the others with
their defaults. Ten of its tasks (026, 033, 063, 071, 075, 079, 087, 091, 092, 093) cited VAL-145, VAL-146 or
VAL-147, other tasks' assertions, in place of their own (renumbered into VAL-147 to VAL-163): a revision call's
new assertions and tasks were renumbered but its prose kept the ids the model chose. Everything a patch writes
now follows the renumbering, and a prompt marks a cited assertion that is not one of its task's checks; the plan
already exported for nextra keeps the wrong ids in those ten prompts.

### nextra, October 24

Carried out on nextra's `dev` branch (pushed October 24). One agent per item on the model its tier names (Haiku 19 tasks, Sonnet 70, Opus 15 tasks and the 20
checks), up to 17 at once in git worktrees, each reviewed and merged by the driving session. Records are in
nextra's `.arbitra/dev-notes/` (`log.md`, `followups.md`, `results/`), of which only `followups.md` is still there; the
rest is in its Git history at `607d3d1`.
- **All 146 issues have a result:** 130 fixed, 1 fixed by another task, 15 no change needed (13 unsure claims
  that did not hold, check 07, and TASK-027, which check 17 had fixed). 124 are recorded as proven by a test that
  failed on the unchanged code (checked October 25, below). Unit tests went from 421 to 1,510, all passing, and the
  browser suite passes 126 (13 desktop-only tests skip on the phone project).
- **Cost:** about 16.4M tokens and 1,495 agent-minutes for the 124 items. A Haiku item took 3 minutes and 71K
  tokens on average, a Sonnet one 10 and 128K, an Opus task 29 and 254K, a check 15 and 122K. The follow-ups
  below took about 2M more.
- **Reviewer corrections: 3 of 124.** A Haiku agent skipped the browser check its prompt asked for, because the
  prompt said "ask before running". An agent stopped as blocked because an existing test pinned the defect: the
  brief now says to change such a test as little as keeps its intent and cite it, which 12 later items did. One
  agent's throwaway worktree deleted the shared `node_modules`; the brief now forbids extra worktrees. Running
  items in parallel cost the driver about a dozen merge fixes (tests written before a shared helper existed, hand
  merges of a shared spec), none an agent's error.
- **What the prompts got wrong** (the agents worked around each and said so):
  - **Line numbers and quoted code:** stale in most prompts, since earlier items had changed the code.
  - **Read-first lists:** five named files the task itself creates.
  - **"Ask before running":** 75 of 125 prompts' verify lines say it, against the plan's own "prove first".
  - **A wrong file:** check 19 pointed at `fmp4RelayPlayer.js`; the defect was in WatchView's relay player.
  - **Five wrong premises:** a restore endpoint that did not exist, a ref cleared after `stop()` and not before, a
    reconnect that would retry, a tunnel origin that cannot reach WebRTC, a refused `SetVideoSettings` that only
    warns.
  - **Blocking question 1:** its recommended option, answering with the consumer's payload types, was taken, and
    it cannot work. Under RFC 3264 a recvonly offer names the payload types its offerer expects to receive. The
    browser check the owner asked for showed playback failed either way. The fix needed a router per payload-type
    layout.
- **The order serialised more than it had to:** 36 of 125 prompts wait for another task only because both edit
  a file ("Ordered by arbitra, not a functional dependency"). Run in parallel, each merged cleanly or with one
  append conflict.
- **Defects the plan did not cover, found while carrying it out, each fixed with a failing test first:**
  - **WHEP:** a browser-hosted room could not be watched over WHEP in Chromium or Firefox, in 2.1.6 too.
  - **Host reclaim:** reclaim requests went out after the host left, on two paths.
  - **OBS:** a failed setup's rollback restarted a stream OBS was only retrying; the host page missed a WHIP
    DELETE; the encoder settings file was never really restored.
  - **Layout:** a 320 px overflow, and a clipped Resolution toggle.
  - **Port search:** it ran past 65535.
  - **Host stop:** a stop sent while the host was offline was ignored, so viewers waited the 30 s window.
  - **Late relay viewers:**
    - the catch-up buffer counted with live chunks against the queue's 24 MB, and an MP4 catch-up left its init
      segment out of the ceiling;
    - the 16 MB slow-viewer cap counted a catch-up still on its way, so on a slow link a late viewer was dropped;
    - live chunks that arrived before `get-media-init` answered were thrown away.
  - **Viewer page:** a transport recovery dropped the relay without asking for it again, and attempts in flight
    could restart playback during Leave Room's 5 s wait.
  - **Not real:** 4 of the 18 suspected defects the agents reported while working did not hold: three browser
    tests failing on an old build, a chunk-count overflow and two of five viewer-page gaps.

- **Built from it (October 24),** checked by re-exporting nextra's run with the new exporter:
  - **Order:** a wait only for a shared file shows as "same files as" in the README and under
    `shares_files_with` in the prompt, not as work to finish first (35 of nextra's 36; the 36th note had gained a
    revision's instruction, so it stays an order). Tasks with no "after" can run side by side.
  - **Prompts:** say that what they state about the code (lines, quoted code, behaviour) is a claim to check, to
    find code by name and follow the code where it differs. The planner is told to name code by symbol and file,
    to state an issue's premise as a claim, and to recommend a question's answer only when the source, a cited
    standard or a test shows it works (`PLAN_TEXT_RULE`).
  - **Commands:** "run them yourself"; ask first only for one that installs software, deletes data outside the
    build output or reaches the network. No prompt says "ask before running" now (75 of 125 did).
  - **Read first:** a listed file the repository lacks moves to `new_files` (27 of nextra's prompts).
  - **`AGENTS.md`** and each prompt: run the checks; an existing test that pins the defect is changed as little
    as keeps its intent and named; a fix that crosses a boundary (browser and server, processes, what a person
    sees) gets an end-to-end check.
  - **`results.json`:** `checkedEndToEnd` per issue and `foundWhileFixing` for defects no issue named; the run
    report and the Evaluation tab read both back.
  - **Overlaps:** each prompt lists up to three reports elsewhere in the plan that read like its issue
    (`related_reports`, TF-IDF cosine of title and description at 0.35). On nextra: 24 prompts, 16 pairs; it
    finds 4 of the 5 overlaps the agents met (all but TASK-048's half covered by TASK-043, at 0.30), and the
    other pairs are related work in the same code. Location overlap did worse (2 of 5, with 48 pairs).
- **Premise check (October 25),** no model: the export looks up what each prompt names (paths, symbols, routes and
  socket events, quoted code, cited lines) in the project's code, marks what it cannot find under `<not_found>` and
  counts it in the README; `check-premises.mjs` in the folder looks again before each task and prints what moved, what
  is gone and what was never found (`packages/runtime/src/premise-check.ts`). Re-exporting nextra's run: of 2,132
  things the prompts state about the code, 2,116 were found and 16 were not, in 11 prompts. The restore endpoint is one
  (TASK-083); 8 are library, platform or H.264 field names outside the project, 4 example values, 2 names a context
  line gives as if they existed, 1 a described command. Names a task's steps add are not counted. At the audited
  commit no quote sat at other lines; run against nextra's `dev` history at the parent of each of 106 fix commits, 88
  prompts had something moved, 51 had quoted or cited lines moved (201 of them) and 7 had something gone. Not caught,
  as expected: check 19's wrong file (it exists) and the four behavioural premises.

### Unsure reports

7 of nextra's 20 unsure reports held, and no confirmed issue was a false alarm. The executing agents decided all 20
from the code and a test. 13 did not hold. 7 did: 5 fixed with a failing test first, 1 already removed by a task, and
check 07, real when audited and fixed for 2.1.6. The severe ones were mostly the false alarms: 2 of 10 high or
critical held (both security: a viewer could connect the host's transport, and the OBS gate let tunnelled sockets
through), and 5 of 10 medium. Deciding them took about 2.4M tokens (Opus, 122K each), about what a second look would
cost. No confirmed issue turned out unreal (the proofs are checked below). Decided: the second look at unsure reports
before the plan stays an option, off by default in both modes, since carrying out the check costs the same and proves
the answer; the plan's README gives this rate.

### A messaging app's plan, October 31 to November 11

The 227-task plan of `run-e5546c4c` (audited October 25), read on November 21 from the project's own history and its
plan folder. It was carried out on the project's `main` through feature branches, not one `dev` branch.
- **All 227 tasks ticked.** 258 of the 288 commits naming a task or check came on October 31, the rest from November 1
  to 11. One task needed no change: its policy question was answered by documenting the residual.
- **The tail was the owner's answers:** ten days waited on the blocking questions behind eight tasks, answered in one
  sitting on November 7, and on a feature the project was building at the time. Built from it: suggested answers to
  the plan's questions (November 21).
- **Unsure reports:** of 42, 24 held and were fixed, 7 had been fixed before they were checked, and 11 did not hold:
  24 of the 35 still in the code. With the 7 of 20 above, between a third and two thirds held; the plan's README gave
  "most such reports do not hold", from the first 6 decided, and now gives both measurements (November 21).
- **`results.json` was left half empty** while every task in PROGRESS.md was ticked: 122 of 257 task entries and 40 of
  42 check entries had no result; 116 proofs said only that the evidence was in each commit message; `failedBefore` was
  true for 36 of 135 fixed and held a sentence once; one defect was recorded as found while fixing. The verdicts went
  into notes in PROGRESS.md, which arbitra does not read. So the proof replay and the export's measurements cannot be
  taken from this plan. Built from it: `check-results.mjs` in every plan folder, and the run page lists entries that
  break its rules (November 21).
- **The code moved on:** 7 of the unsure reports had been fixed by other work between the audit and the check.

### The proofs, checked (October 25)

Each of the 124 proofs was classed by hand from nextra's `results.json`, dev-notes and `dev` history, with no model
calls.
- **115 failed on the defect's behaviour:** 106 on an assertion (17 of them in the browser), 4 on the defect's own
  exception and 5 on a bounded wait where the defect is a hang.
- **3 more were shown by a script** while the committed test failed only on a missing export.
- **9 were not a failing test of the defect's behaviour:** 5 failed only on a missing module or export, 2 asserted on
  source text, 1 had no failing run (TASK-095, a test gap shown by a mutant) and 1 failed on another defect (TASK-102).
- **Re-run:** 14 unit proofs, rerun in a separate clone, all failed on the fix's parent with assertions and passed on
  the fix. Every cited range ran in 11. In the other 3, the cited code that did not run was a caller, a route file or
  the producer's side.
- **The records disagree in places:** TASK-095 and TASK-102 are marked `failedBefore: true` against their own proof
  text, and 18 behavioural proofs also added tests that failed only on a missing export, so a count of failing tests
  overstates them. The raw failing output was kept for 11 issues only.

### The plan critic, scored (October 25)

nextra's critic items were checked against the code and against what carrying out the plan met, and a sample of
the desktop automation app's against its source, with no model calls.
- **Precision is high:** 18 of nextra's 20 distinct items were real, and the 2 that were not are the 2 the critique
  check rejected. All 10 of the desktop automation app's items checked rest on true facts.
- **Recall of what execution met is near zero:** none of the 8 named problems above (five wrong premises, question 1's
  unworkable answer, check 19's wrong file, stale lines), and 1 of the 21 plan errors the dev-notes record (TASK-051
  and 052's exit clash, which the revision fixed). The critic saw almost no source (`citedSourceLeftOut`: 124 files on
  nextra, 88 on the desktop automation app), and those problems are about the source.
- **The revision added errors:** TASK-091's wrong premise ("so onReconnect can retry") is not in the plan before the
  critique, the 10 prompts with wrong validation ids are all revised tasks, and TASK-092's step 8 had to be
  overridden.
- **Cost:** the critic, its check and the revision took 11.5% of nextra's tokens and 8.6% of its time (3.1M, 9 of 105
  minutes), and 16.9% and 10.6% of the desktop automation app's.
- No prompt carries the 6 non-blocking items, and the agents dealt with 5 of them on their own.

## Decisions of December 11

The list of remaining work had grown to 511 lines, most of it waiting on a measurement from "the next run". The owner's
direction: enough projects have been audited; decide from the runs above and build. Each decision below was put, with
the same six questions, to two models of other vendors that answered apart: GPT-6.2 Sol at high through Codex, reading
the repository read-only, and Gemini 4 Neon at high through Antigravity, given the list and this file. Where they
disagreed, the choice and its reason are given.

- **Checking's cost is cut by sharing source across questions and by windows on large files, each behind a switch
  until a verdict replay.** Checking was 123.9M of the property-management app's 261.2M tokens, 179K a question; a
  first call carries 48 KB of cited files on average and each cited file was sent 5.3 times. Both models proposed
  the sharing unasked (`verification.maxQuestionsPerCall` exists and defaults to 1) and both wanted the windows
  behind a switch: a different checker changed 12% of nextra's verdicts and was wrong where the truth is known
  ("A cheaper verifier measured"). A switch becomes the default at 98% agreement on a replayed sample, no high or
  critical issue lost and a net saving after follow-up reads.
- **Discovery units are sized by what a call writes, not by the model's output ceiling.** Sizing reserved 128K of
  output for Opus against 64K for Sol while a discovery call writes a few thousand tokens, which gave Opus 162 units
  and 94.9M tokens on the last run against Sol's 96 and 22.0M. Both models chose this over moving work to Sol, whose
  Codex Plus allowance already ran out four times in that run, and over lowering Opus's effort unmeasured: Opus found
  142 confirmed issues alone there, 19 of them high, and more than Sol on the runs before.
- **No recall percentage in the run report.** On the last run 585 of 634 confirmed issues were found by one finder
  alone (142, 412 and 31) and 49 by more than one; capture–recapture reads that as a third found, where October's
  runs read 82 to 87%. The finders are not independent and unmerged duplicates count as found alone, so the report
  keeps the counts and makes no estimate.
- **Duplicates are fixed before anything ranks issues by agreement,** and the new choice of pairs is measured on
  labelled duplicates and near-misses from the finished runs before a ceiling is raised (Sol).
- **New run's estimate is kept by lineup.** The 1,482 and 1,892 tokens a line of the two latest runs are three-finder
  figures, one of them through the API route; the two-finder default measured 1,290 to 1,330 (Neon).
- **The run helper resumes on the bucket that refused the call,** not on any window of that vendor (Sol).
- **No run is made only to set a default.** Balanced and cheap are calibrated by the first ordinary run of each.
- **The order after that:** severity from stated preconditions, then the short summary from its fields; the
  incremental audit with an issue's status across runs; "Fix it for me" as a pilot with proof records. Sol put the
  incremental audit first and Neon severity; severity goes first because it decides what is checked, how large the
  plan is and what the summary shows on every project, where the incremental audit pays on a project's second run.
  Both dropped "Ask your run" and parked the Feature interview.
- **Where they differed otherwise:** the variant search's replay (Sol: none; Neon: one project) is dropped and the
  search stays off; the bug report draft (Sol: now; Neon: later) is placed after the pilot; the short summary (Sol:
  from code now; Neon: after duplicates) waits for severity's fields, which are its sentences.
- **Still unproven, and watched:** the three large runs since October confirmed 89 to 96% of what they checked, against
  65% on the two projects whose plans were carried out. Only a plan carried out tells a lenient checker from precise
  finders.

**Changed since:** since December 24 the Summary, the run's report and the Evaluation tab do give a rough number of
the issues the models missed, never a percentage, and none when too few issues were found by more than one model. The likeliest duplicates are asked about first since December 23, and the short summary
was built on December 12 without waiting for severity's fields. Units reserve 72,000 output tokens since December 25.
Both checking switches were [replayed on December 26](#the-two-checking-switches-measured-december-26): windows are the
default although they missed the 98% by one or two questions, and sharing stays off.

What was dropped, each with its reason, is listed in [remaining work](../../WORK-REMAINING.md#dropped-on-december-11).
