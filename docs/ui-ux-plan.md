# UI & UX Improvements Plan

**Built on December 11, 2026** (all five phases, in seven parts merged on one branch; the full check passed on the
merged code). Where the build departs from the plan below, it says so here:

- **Details panel:** `← Previous · 2 of 36 · Next →` in the app's "N of M" words; `Copy the place` copies `path:line`,
  since the range on screen uses an en dash an editor cannot open; the focus trap moves every Tab itself, as WebKit's
  own order skips links.
- **Issues:** the verdict is written to the address whenever one is chosen; the order is one `By file` toggle; the list
  shows 25 issues, then 50 more or all.
- **Plan:** a task's `after`, `same files as` and `depends on` are links, as "variant of" and "fixed by" already are;
  `Answer first` moves focus to the decision banner without a fragment in the address.
- **Results:** only IDs in the plan's order of work are links, so `check 01` and a scripted audit's `T-1` stay safe.
- **Live run:** a limit's wait shows on every running stage bound to the waiting model, which follows fallbacks;
  Found so far shows 4 issues, then 20 more.
- **Page titles:** New run reads `New run · arbitra` in every mode.
- **Plan questions:** unsent answers survive moves inside the app, so only closing or reloading the tab asks first.
- **New run:** the strip shows tokens only when the estimate gives them; a jump moves focus without a fragment. The
  lineup `<select>` no longer widens the page on a phone in WebKit.
- **Fonts:** only the Latin `.woff2` files are bundled, through the app's own `fonts.css`.
- **Still open:** no browser test reaches the plan questions (no fixture stops there); saving a scripted audit's plan
  fails with `task.readFirst is not iterable` in `plan-export.ts`, a defect older than this work.

Proposed work plan for `apps/web`, with additive fields in `packages/schemas` and `packages/runtime` that read only records a run already writes (Phases 3.1 and 5.1). Nothing here changes the audited repository, weakens existing gates, or departs from the design language in [`DESIGN-LANGUAGE.md`](DESIGN-LANGUAGE.md).

This plan focuses on concrete gaps in the current UI and complements — rather than duplicates — items already tracked in [`WORK-REMAINING.md`](../WORK-REMAINING.md) (*Just go*, *Short summary*, *Feature interview*, *Ask your run*).

## Normative Constraints & Gates

Every change in this plan must continue passing `pnpm run ci`, `pnpm build`, and `pnpm --filter @arbitra/web e2e` across Chromium, Firefox, and WebKit:

- **Tokens only (`R2`, `R4`):** No raw colour literals (`#hex`, `rgb()`, `rgba()`, `hsl()`, `oklch()`, `color-mix()`), gradients, shadows, rounded corners, or raw border pixel widths outside [`apps/web/src/tokens.css`](../apps/web/src/tokens.css). Do not add or remove custom property names in `tokens.css` (must stay 1:1 with [`docs/brand/tokens.css`](brand/tokens.css), enforced by [`examples/design-check.test.ts`](../examples/design-check.test.ts)).
- **Brass discipline (`R2`, `R5`):** `--brass` is used only in selectors matching `dissent` or `operator-proposal` (enforced by [`apps/web/test/design.test.ts`](../apps/web/test/design.test.ts)).
- **Closed icon & type scales (`R3`):** Import the six node glyphs exclusively from `@arbitra/schemas/glyphs`; stay on the 6 type sizes and 7 space steps; keep [`apps/web/src/assets/brand/`](../apps/web/src/assets/brand) strictly to the five production SVGs.
- **Forced-colours & responsive invariants:** Every stylesheet containing `solid` includes `@media (forced-colors: active)`. Keep `.details[data-overlay="true"] { position: fixed;` in [`apps/web/src/pages/run/run.css`](../apps/web/src/pages/run/run.css). Preserve `0 px` horizontal overflow at `390 px` on all run views and Settings, `0` covered controls at `1100 px` and `800 px`, and `0` violations in `accessibilityAudit(page)`.
- **Evidentiary honesty (`R1`):** Never fabricate counts, ETAs, or totals. Unknown or historical values stay `null` / labelled unavailable.
- **Privacy gate:** Keep docs, copy, commit messages, and tests free of private project names (`pnpm run privacy:check`).

## Decisions (owner, December 11, 2026)

1. **Two-step Cancel confirmation: yes.** Cancel stops the calls in flight, and the run helper never resumes a cancelled run, so a stray click on a long run loses those calls and leaves the run stopped until someone notices. Changing `Cancel` in [`RunHeader.tsx`](../apps/web/src/pages/run/RunHeader.tsx) to an inline `Cancel` → `Confirm cancel` / `Keep running` step changes existing single-click behaviour asserted in [`apps/web/e2e/lifecycle.spec.ts`](../apps/web/e2e/lifecycle.spec.ts) and [`apps/web/test/pages/run-page.test.tsx`](../apps/web/test/pages/run-page.test.tsx). Those tests will be updated to match the deliberate two-step flow.
2. **Offline IBM Plex font bundling: yes.** Adding `@fontsource/ibm-plex-mono` (weights 400, 500, 600) and `@fontsource/ibm-plex-sans` (weights 400, 600) adds two npm packages and their `.woff2` files (which [`apps/server/src/web-app.ts`](../apps/server/src/web-app.ts) already serves as `font/woff2`) while keeping `pnpm audit --prod` clean. Import only the Latin subset: the packages' default imports pull in every subset (Cyrillic, Greek, Vietnamese, Latin Extended), which the build would copy into the release zip and exe.
3. **Additive runtime fields: only those read from existing records.** In: `RunListItem`'s elapsed duration and confirmed count for completed runs (Phase 5.1), and `RunProgress`'s verification count (Phase 3.1). Out: a live discovery total. It would need a new `discovery-plan-<auditorId>` artifact published from inside `discoverPrimary`, a change to the durable pipeline that must also say what a resumed or incremental run does with an existing one. And a unit that splits mid-run (`outputLimitSplits`, `declinedSplits`) makes a total published at the start wrong until it is published again (R1). The stage graph keeps `14 parts read` while discovery runs and the finder's coverage once it finishes.
4. **Plan re-export: not planned.** [`PlanCard.tsx`](../apps/web/src/pages/run/PlanCard.tsx) removes the save button once saved on purpose ("so a second click cannot write a second folder"). Deleting the saved folder under `.arbitra/plans/` and reloading already brings the button back, since the card lists the saved folders from the project. A second folder beside the first would give the coding agent two copies of the plan. Revisit if a tester asks for it.

## Overview of Phases

```mermaid
flowchart LR
  P1["Phase 1: Bugs, A11y & Design Polish"] --> P2["Phase 2: Deep Links & Real-Scale Triage"]
  P2 --> P3["Phase 3: Live Progress & Run Safety"]
  P3 --> P4["Phase 4: New Run & Checkpoints UX"]
  P4 --> P5["Phase 5: Runs List, Activity & Graph Editor"]
  P5 --> P6["Phase 6: Full Verification & Release Check"]
```

---

## Phase 1 — Concrete UI Bugs, Accessibility & Design-System Polish

**Proposed commit:** `Fix the shared form spacing, the evaluation tables' overflow and the drawer's focus; add a theme choice, the favicon and the fonts`

### 1.1 Fix lazy-loaded `.form-section` CSS leak
- **Problem:** [`SettingsPage.tsx`](../apps/web/src/pages/SettingsPage.tsx) (`className="surface form-section"`) and [`WorkflowsPage.tsx`](../apps/web/src/pages/WorkflowsPage.tsx) (`className="surface form-section"`) rely on `.form-section`, which is defined only in [`apps/web/src/pages/new-run/new-run.css`](../apps/web/src/pages/new-run/new-run.css) (lazy-loaded with `NewRunPage`). Before visiting `New run`, Settings and Workflows lack the grid spacing; after visiting `New run`, `.form-section`'s `padding-block-start: var(--s5)` and `border-block-start: var(--hairline) solid var(--line-soft)` clobber `.surface`'s uniform `--s4` padding and `--line` border.
- **Change:** Add a clean shared `.surface-stack` (or scoped `.surface.form-section`) rule in [`apps/web/src/app/app.css`](../apps/web/src/app/app.css) supplying `display: grid; gap: var(--s3); min-width: 0;`, and scope `new-run.css`'s rule under `.new-run .form-section`.

### 1.2 Fix sideways overflow in `EvaluationView`
- **Problem:** [`EvaluationView.tsx`](../apps/web/src/views/evaluation/EvaluationView.tsx) renders a 12-column `per-auditor contribution` table and a `confirmed by auditor` table without `.table-scroll` wrappers, causing horizontal overflow on narrower viewports.
- **Change:** Wrap both `<table>` elements in `<div className="table-scroll">`.

### 1.3 Add focus trap & click-outside backdrop to modal `DetailsPanel` (`<1180px`)
- **Problem:** Below `1180px`, [`DetailsPanel.tsx`](../apps/web/src/pages/run/DetailsPanel.tsx) renders with `role="dialog"` and `aria-modal="true"`, but unlike [`UnsavedChangesDialog.tsx`](../apps/web/src/controls/UnsavedChangesDialog.tsx) it does not trap `Tab` focus inside the drawer and has no backdrop separating it from underlying content or supporting click-outside dismiss.
- **Change:**
  - When `overlay` is true, render a sibling `<div aria-hidden="true" className="details-backdrop" onClick={onClose} />` styled strictly with design tokens (`position: fixed; inset: 0; z-index: 19; background: var(--ground); opacity: 0.72;` — zero `rgba()` or `color-mix()`).
  - Trap `Tab` and `Shift+Tab` across focusable descendants inside `<aside>` while `overlay` is true.
  - Keep `.details[data-overlay="true"] { position: fixed;` verbatim in [`apps/web/src/pages/run/run.css`](../apps/web/src/pages/run/run.css) so `design.test.ts` stays satisfied.

### 1.4 Expose Light / Dark / System theme preference
- **Problem:** [`apps/web/src/tokens.css`](../apps/web/src/tokens.css) maintains full light, `prefers-color-scheme: dark`, and `[data-theme="dark"]` / `[data-theme="light"]` tokens, but no control ever sets `data-theme`.
- **Change:**
  - Add `apps/web/src/app/theme.ts` to read/persist `arbitra.theme` (`"system" | "dark" | "light"`) in `localStorage` and apply/remove `document.documentElement.dataset.theme` in [`apps/web/src/main.tsx`](../apps/web/src/main.tsx) before the first render.
  - Add an **Appearance** section on [`SettingsPage.tsx`](../apps/web/src/pages/SettingsPage.tsx) (clearly labelled as this browser's preference, independent of server-side `settings.json`).

### 1.5 Wire favicon & bundle IBM Plex Mono / Sans locally
- **Problem:** [`apps/web/index.html`](../apps/web/index.html) has no `<link rel="icon">` despite shipping [`mark-triangle-icon.svg`](../apps/web/src/assets/brand/mark-triangle-icon.svg) (designated for favicon/app icon in [`DESIGN-LANGUAGE.md`](DESIGN-LANGUAGE.md)), and `IBM Plex Mono` / `IBM Plex Sans` are not bundled, so systems without them installed fall back to generic system fonts.
- **Change:**
  - Add `<link rel="icon" type="image/svg+xml" href="/src/assets/brand/mark-triangle-icon.svg" />` to [`apps/web/index.html`](../apps/web/index.html).
  - Add `@fontsource/ibm-plex-mono` and `@fontsource/ibm-plex-sans` to [`apps/web/package.json`](../apps/web/package.json) and import weights 400/500/600 (Mono) and 400/600 (Sans) in [`apps/web/src/main.tsx`](../apps/web/src/main.tsx), verifying `pnpm audit --prod` passes cleanly.

### 1.6 Update stale/dev-only copy on Settings and Runs
- **Problem:**
  - [`SettingsPage.tsx`](../apps/web/src/pages/SettingsPage.tsx) states *"It resumes a run at most twice"*, whereas usage-limit stops now resume across multiple resets (only timeouts and provider failures cap at two).
  - [`RunsPage.tsx`](../apps/web/src/pages/RunsPage.tsx) tells disconnected users only to run `node apps/server/dist/src/serve.js` after `pnpm build`, which does not match `.exe` or zip testers.
- **Change:** Clarify both sentences while keeping the existing `node apps/server/dist/src/serve.js` command text intact for developers and [`runs-page.test.tsx`](../apps/web/test/pages/runs-page.test.tsx).

### Phase 1 Tests
- Unit tests for `theme.ts`, Settings appearance selector, `DetailsPanel` backdrop click and focus trap, and `EvaluationView` scroll wrappers.
- Verify `pnpm run design:check` and `pnpm --filter @arbitra/web test`.

---

## Phase 2 — Real-Scale Triage & Verdict Deep-Linking (Issues, Plan & Results)

**Proposed commit:** `Link to each verdict, filter Issues, Plan and Results, and step through the details panel`

Real runs now regularly produce 256–634 confirmed issues and 227–483 plan tasks. This phase makes navigating and triaging at that scale fast and keyboard-friendly.

### 2.1 URL verdict deep-linking & clickable Summary verdict cards
- **Problem:** Clicking `"N issues the check could not settle → See them"` in [`SummaryTab.tsx`](../apps/web/src/pages/run/SummaryTab.tsx) navigates to `?view=issues` with no verdict parameter, landing on **Confirmed** instead of **Unsettled**. The four verdict cards in Summary are non-interactive `<div>`s.
- **Change:**
  - Extend the `"run"` route in [`apps/web/src/app/router.tsx`](../apps/web/src/app/router.tsx) with an optional `verdict?: Verdict | null` query param (`?verdict=confirmed|unsettled|rejected|not-checked`). Omit it from URLs when null/default so existing `?run=<id>&view=issues` URL assertions in [`navigation.spec.ts`](../apps/web/e2e/navigation.spec.ts) remain unchanged.
  - Sync [`IssuesTab.tsx`](../apps/web/src/pages/run/IssuesTab.tsx) active verdict with the route param (replacing history entry on verdict tab switches).
  - Link `NeedsYou`'s unsettled row to `verdict: "unsettled"` and turn the four `.verdict` tiles in `SummaryTab` into `<Link>`s pointing directly to their matching verdict tab.

### 2.2 Issues filtering, file grouping & stepped pagination
- **Files:** [`IssuesTab.tsx`](../apps/web/src/pages/run/IssuesTab.tsx), [`issues.ts`](../apps/web/src/pages/run/issues.ts), [`issues.css`](../apps/web/src/pages/run/issues.css)
- **Changes:**
  - Make the existing severity counts in `.issue-group__head` (`critical · high · medium · low`) toggleable filter buttons (`aria-pressed`) — zero added visual noise.
  - Add compact filter controls: **Disputed only** toggle (advances R5), **Finder** select (`all`, each model present, and `one model only`), and **Order** toggle (`severity` vs `file`).
  - Expand `matches()` in `issues.ts` to also match `candidateId`, `verificationReason`, `foundBy`, and `checkedBy`.
  - Replace all-at-once `"Show N more"` with stepped pagination (`Show 50 more` alongside `Show all`) so 600-issue lists stay responsive.
  - Keep existing `role="tablist"` / `role="searchbox"` (`Find`) / `/^\d+ of \d+ match$/` / `/^\d+ issues? · \d+ confirmed …/` contracts intact for [`views.spec.ts`](../apps/web/e2e/views.spec.ts).

### 2.3 Details panel Prev / Next navigation & quick copy in `IssuePanel`
- **Files:** [`DetailsPanel.tsx`](../apps/web/src/pages/run/DetailsPanel.tsx), [`RunPage.tsx`](../apps/web/src/pages/run/RunPage.tsx), [`IssuePanel.tsx`](../apps/web/src/pages/run/IssuePanel.tsx), [`run.css`](../apps/web/src/pages/run/run.css)
- **Changes:**
  - Add an optional `navigation?: { position: number; total: number; onPrevious: () => void; onNext: () => void }` prop to `DetailsPanel`, rendering `← Prev`, `3 / 36`, `Next →` in `.details__head`.
  - Support `j` / `k` keyboard shortcuts to step next/previous while `DetailsPanel` is open (strictly ignored when focus is inside `input`, `textarea`, `select`, or `contentEditable`, or when modifier keys are held).
  - Wire ordered IDs from the active filtered view in `IssuesTab` and `PlanTab` so users — especially inside the `<1180px` modal drawer — can triage continuously without closing and reopening the panel.
  - Add a `Copy path` button (via [`CopyButton.tsx`](../apps/web/src/controls/CopyButton.tsx)) beside the primary `file:line` range in `IssuePanel`.

### 2.4 Plan tab filtering, clickable dependencies & question link
- **Files:** [`PlanTab.tsx`](../apps/web/src/pages/run/PlanTab.tsx), [`plan-tab.css`](../apps/web/src/pages/run/plan-tab.css), [`TaskPanel.tsx`](../apps/web/src/pages/run/TaskPanel.tsx)
- **Changes:**
  - Make the three `.tier` summary cards (`Strongest / Mid / Light model`) toggleable tier filters (`aria-pressed`) and add a `Find` searchbox matching task ID, title, and `likelyFiles`.
  - Render `after TASK-…` and `same files as TASK-…` entries in `PlanTab` (and `depends on` in `TaskPanel`) as clickable buttons selecting that task in `DetailsPanel`.
  - Use stepped pagination (`Show 50 more` / `Show all`) for 200–480-task plans.
  - When the run is `BLOCKED` on blocking questions, link the `Answer first` heading in `PlanTab` to `#decision-title` so users can jump straight to answering them.

### 2.5 Results tab cross-links & filters
- **Files:** [`ResultsTab.tsx`](../apps/web/src/pages/run/ResultsTab.tsx)
- **Changes:**
  - Turn each issue title in `ResultGroup` into a `<Link>` to `?run=<id>&view=issues&item=issue:<candidateId>` and each `TASK-*` identifier into a `<Link>` to `?run=<id>&view=plan&item=trace:task:<taskId>`. An entry checked after the tasks names `check 01` rather than a task (see `workLine` in `ResultsTab.tsx`): leave it unlinked or point it at the Plan tab's "Check after the tasks" list, never at a `trace:task:` item that does not exist.
  - Add a compact `Find` searchbox and a `Not proven by test` filter toggle for large `results.json` files.

### Phase 2 Tests
- Extend [`router.test.ts`](../apps/web/test/router.test.ts), [`issues-model.test.ts`](../apps/web/test/pages/issues-model.test.ts), [`work-tabs.test.tsx`](../apps/web/test/pages/work-tabs.test.tsx), and [`views.spec.ts`](../apps/web/e2e/views.spec.ts).

---

## Phase 3 — Live-Run Monitoring, Progress Fractions & Header Safety

**Proposed commit:** `Show the check's progress as a count of its total, waits on their stage, page titles and a cancel confirmation`

### 3.1 Additive live verification count in `RunProgress`
- **Files:** [`packages/schemas/src/run-progress.ts`](../packages/schemas/src/run-progress.ts), [`packages/runtime/src/run-progress.ts`](../packages/runtime/src/run-progress.ts)
- **Changes:**
  - No live discovery total (Decision 3).
  - Add optional `verification?: { readonly checked: number; readonly total: number } | null` to `RunProgress`: compute `total` from already-published `consensus-state` minus `verification-below-plan-scope` (no new verification artifact needed) and `checked` from distinct completed candidate IDs in `verification` traces (or `verification-operations` once written). Return `null` when unavailable.
  - Cache digests in existing `Orchestrator.#digests` so polling stays cheap.

### 3.2 Richer `StageGraph` notes, active waits & `FoundSoFar` controls
- **Files:** [`facts.ts`](../apps/web/src/pages/run/facts.ts), [`StageGraph.tsx`](../apps/web/src/pages/run/StageGraph.tsx), [`SummaryTab.tsx`](../apps/web/src/pages/run/SummaryTab.tsx), [`words.ts`](../apps/web/src/app/words.ts)
- **Changes:**
  - In `stageNotes`: show `142 of 691 checked` on the `Check each issue` box while verifying. Discovery keeps its `14 parts read` note.
  - Surface active in-place usage-limit waits (`waiting until 12:28`) directly on the affected finder's stage box in addition to `RouteNotes`.
  - Include relative reset time (`in 14 min · 21 Nov, 12:28`) in `limitWaitWords` / `helperWords` while a wait is active.
  - Step `FoundSoFar` expansion (`Show 20 more` / `Show all` / `Show fewer`) so large live runs stay readable.

### 3.3 Dynamic browser tab titles
- **Files:** `apps/web/src/app/title.ts` (new), [`App.tsx`](../apps/web/src/app/App.tsx), [`RunPage.tsx`](../apps/web/src/pages/run/RunPage.tsx)
- **Changes:** Set `document.title` reflectively per route and state (`needs you · veritra · arbitra`, `running · veritra · arbitra`, `paused for usage · veritra · arbitra`, `New audit · arbitra`, `Workflows · arbitra`, `Settings · arbitra`, `Runs · arbitra`).

### 3.4 Two-step Cancel confirmation
- **Files:** [`RunHeader.tsx`](../apps/web/src/pages/run/RunHeader.tsx)
- **Changes:** Clicking `Cancel` switches inline to `Confirm cancel` and `Keep running` (resetting automatically if the run leaves an active state), protecting multi-hour runs from accidental single-click cancellation.

A plan re-export from `PlanCard` was proposed here and is not planned (Decision 4).

### Phase 3 Tests
- Runtime unit tests for `summariseProgress` (`verification` counts and the `null` fallback on legacy runs).
- Web unit tests for `title.ts`, `RunHeader` two-step cancel, and `StageGraph` live notes/waits.
- Update [`apps/web/e2e/lifecycle.spec.ts`](../apps/web/e2e/lifecycle.spec.ts) for the two-step Cancel confirmation.

---

## Phase 4 — New Run & Interactive Checkpoints Ergonomics

**Proposed commit:** `Keep unsent plan answers, add New run's section strip and a folder filter`

### 4.1 `PlanQuestionsForm` draft persistence, progress & collapse
- **Files:** [`DecisionBanner.tsx`](../apps/web/src/pages/run/DecisionBanner.tsx), [`run.css`](../apps/web/src/pages/run/run.css)
- **Changes:**
  - Persist draft answers in `sessionStorage` keyed by `arbitra.plan-answers:${runId}:${checkpoint.version}` and clear on successful submit.
  - Register a leave guard via `useNavigation().setGuard(...)` whenever unsent draft answers exist so accidental Back/navigation asks before discarding work.
  - Show an answered counter (`7 of 21 answered`) beside `send answers` so users immediately know why submission is still disabled.
  - Add a `Hide questions` / `Show N questions` toggle in the banner header so operators can inspect the `Issues` or `Plan` tab beneath without scrolling past 20+ radio groups.

### 4.2 `NewRunPage` non-overlapping summary strip & actionable Readiness links
- **Files:** [`NewRunPage.tsx`](../apps/web/src/pages/new-run/NewRunPage.tsx), [`new-run.css`](../apps/web/src/pages/new-run/new-run.css), [`HowThorough.tsx`](../apps/web/src/pages/new-run/HowThorough.tsx)
- **Changes:**
  - Add a compact, **non-sticky** section jump & live summary strip directly beneath `.page-head` (`1 Project · 2 How thorough · 3 Steps · 4 What to read · 5 Plan · This computer · Start`, plus live `files · lines · ≈ tokens` once read). That list is a model-backed Audit's; the strip follows the sections the page actually renders, as the `number()` counter does: Feature and Testing show `What to plan` / `What to test` (`#what`) and no Steps or plan section, and a scripted Audit has no Steps. Avoiding `position: sticky/fixed` preserves `coveredControls(page) === []` at `1100 px` and `800 px` in [`navigation.spec.ts`](../apps/web/e2e/navigation.spec.ts).
  - Turn `Readiness` warnings (`the project could not be read`, `see This computer above`, etc.) into anchor links (`#project`, `#thorough`, `#read`, `#computer`) that jump directly to the relevant section.
  - Add `.lineup-card:has(input:focus-visible)` focus styling so keyboard focus highlights the whole depth card cleanly.

### 4.3 `WhatToRead` & `OverLimit` folder filtering
- **Files:** [`WhatToRead.tsx`](../apps/web/src/pages/new-run/WhatToRead.tsx), [`new-run.css`](../apps/web/src/pages/new-run/new-run.css)
- **Changes:** Add a `Find folder` filter input (when `groups.length > 8`) and `Read all` / `Leave out all` buttons above the folder table in `WhatToRead` and `OverLimit`.

### 4.4 `FeatureView` ergonomics
- **Files:** [`FeatureView.tsx`](../apps/web/src/views/feature/FeatureView.tsx)
- **Changes:** Add a `Select all pending` / `Clear selection` control when `pendingAmbiguityIds.length > 1`, and display the actual JSON syntax error message in the draft revision form instead of generic `DRAFT_NOT_JSON`.

### Phase 4 Tests
- Extend [`new-run.test.tsx`](../apps/web/test/pages/new-run.test.tsx), [`run-page.test.tsx`](../apps/web/test/pages/run-page.test.tsx) (PlanQuestionsForm persistence, progress count, collapse, leave guard), and [`feature.test.tsx`](../apps/web/test/views/feature.test.tsx).

---

## Phase 5 — Runs List, Activity/Traces & Graph Editor Ergonomics

**Proposed commit:** `Filter the runs list, debounce the activity filter, page the artifact index and put the graph inspector beside the canvas`

### 5.1 Runs list filters, actionable attention banner & cached summary metrics
- **Files:** [`packages/runtime/src/orchestrator.ts`](../packages/runtime/src/orchestrator.ts), [`apps/web/src/api/runs.ts`](../apps/web/src/api/runs.ts), [`RunsPage.tsx`](../apps/web/src/pages/RunsPage.tsx), [`runs.css`](../apps/web/src/pages/runs.css)
- **Changes:**
  - Add optional cached summary fields on `RunListItem` inside `Orchestrator.#runListItem` (already cached in `#listCache` by file timestamps + liveness):
    - `elapsedMs?: number | null` computed from events already loaded in `#runListItem`.
    - `confirmedIssues?: number | null` read once from `canonical-issues` only for `COMPLETED` Audit runs (immutable once done).
  - Add a compact filter bar on `RunsPage`: `Find` (project/run ID), `Mode` (`all / Audit / Feature / Testing`), `Status` (`all / running / needs you / paused / done / failed`), and `Hide scripted` checkbox.
  - Keep the exact `role="status"` text (`"1 run is waiting for your decision."`) for [`runs-page.test.tsx`](../apps/web/test/pages/runs-page.test.tsx), paired beside a direct action link (`Open it` when 1 run waits, `Show waiting runs` when multiple wait).
  - Display confirmed issue count and duration concisely when present.

### 5.2 Trace browser debounce & tokens column
- **Files:** [`TraceView.tsx`](../apps/web/src/views/traces/TraceView.tsx)
- **Changes:**
  - Debounce `activity contains` input by `250 ms` (flush immediately on clear or `Enter`) so typing does not fire an HTTP request per keystroke.
  - Add a `tokens` column (`inputTokens + outputTokens` via `tokenWords`, or `unavailable` when null — R1) to the attempts table.

### 5.3 Artifact index search & pagination
- **Files:** [`ActivityTab.tsx`](../apps/web/src/pages/run/ActivityTab.tsx)
- **Changes:** Add a `Find artifact` input filtering across artifact kind/nodeId and paginate each expanded group to `50` items (`Show 50 more` / `Show all`) so a long run's index does not stall the browser. Today every group renders all its rows into the DOM even while its `<details>` is closed. No run's artifact count is recorded yet: count one from a large real run before choosing the page size.

### 5.4 Side-by-side Graph Editor inspector
- **Files:** [`GraphEditor.tsx`](../apps/web/src/graph/GraphEditor.tsx), [`graph-editor.css`](../apps/web/src/graph/graph-editor.css)
- **Changes:** Above `1180 px`, place `.editor-inspector` in a sticky side column beside `.graph-canvas` (matching `RunPage`'s main + details layout), collapsing back to a single column below `1180 px`.

### Phase 5 Tests
- Extend [`runs-page.test.tsx`](../apps/web/test/pages/runs-page.test.tsx), [`traces.test.tsx`](../apps/web/test/views/traces.test.tsx), [`graph-editor.test.tsx`](../apps/web/test/graph-editor.test.tsx), and [`workflow-editor.spec.ts`](../apps/web/e2e/workflow-editor.spec.ts).

---

## Phase 6 — Full Local Verification & Branch Publication

Before merging or opening a PR from the implementation branch, run the complete local verification gate matching [`.claude/hooks/check.sh`](../.claude/hooks/check.sh):

1. `pnpm run ci` — typecheck, ESLint (`no-raw-color`, `no-workflow-nondeterminism`), all workspace unit tests, lint-rule tests, example validation, `design:check`, `privacy:check`, and `pnpm audit`.
2. `pnpm build` — full workspace and web production build.
3. Playwright browser acceptance across **Chromium, Firefox, and WebKit** with screenshots routed to a temporary directory (`E2E_PORT=4545`, `ARBITRA_QA_DIRECTORY=<temp>`):
   ```bash
   pnpm --filter @arbitra/web e2e
   ```
4. Confirm `git status` is clean (zero unexpected modified/untracked files).
5. Push the branch to `origin` (`main` untouched).

---

## Risk & Regression Matrix

| Risk | Mitigation |
|---|---|
| `coveredControls(page)` failing at `1100 px` / `800 px` | Avoid sticky/fixed overlays over form controls on `NewRunPage`; verify via Playwright `navigation.spec.ts` on all 3 browsers. |
| `design.test.ts` or `design-check.test.ts` failing on new CSS | Zero raw colour/gradient/shadow/radius/border-px literals; `@media (forced-colors: active)` in every stylesheet with borders; `--brass` limited strictly to dissent/proposal selectors; exact `.details[data-overlay="true"] { position: fixed;` rule preserved. |
| Existing E2E selectors breaking | Preserve existing ARIA names, default `?view=issues` URL shape, and count formats; update `lifecycle.spec.ts` explicitly only for the intentional two-step Cancel confirmation. |
| Performance impact on `GET /runs` | Derive `elapsedMs` from already-loaded events and cache `confirmedIssues` in `#listCache` strictly for immutable `COMPLETED` runs. |
| `pnpm audit` failing on added font packages | Verify `pnpm audit --prod` right after adding `@fontsource/ibm-plex-mono` and `@fontsource/ibm-plex-sans`. |
