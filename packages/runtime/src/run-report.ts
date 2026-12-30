import { redactSecrets } from "@arbitra/security/redaction";
import type { FinderCoverage } from "@arbitra/schemas/run-progress.js";
import type { DetectedEnvironment } from "./environment.js";
import { missedWords } from "./missed-estimate.js";
import type { Orchestrator } from "./orchestrator.js";

/**
 * A run's diagnostic report as plain text, for a tester to copy and send: arbitra's build, the machine, the models it
 * found, the run's settings and outcome, each stage's calls and time, and every failed call with its error. It holds
 * no source code and no model output; every line passes the secret redactor before it leaves.
 */
export async function runReport(orchestrator: Orchestrator, runId: string, environment: DetectedEnvironment | null, build: string): Promise<string> {
  const lines: string[] = [];
  const add = (...values: string[]) => { for (const value of values) lines.push(value); };
  const overview = await orchestrator.overview(runId);
  const traces = await orchestrator.modelTraces(runId);
  add(`arbitra run report · ${new Date().toISOString()}`, `build ${build}`);
  if (environment !== null) {
    add(`machine ${environment.platform} · node ${environment.node}`);
    for (const cli of environment.clis) add(`  ${cli.name}: ${cli.state}${cli.version === null ? "" : ` ${cli.version}`} · ${cli.note}${(cli.others ?? []).map(({ path, version }) => ` · also found ${version ?? "unreadable version"} at ${path}`).join("")}`);
    add(`  API keys set: ${Object.entries(environment.apiKeys).filter(([, set]) => set).map(([name]) => name).join(", ") || "none"}`);
  }
  const awake = orchestrator.keepAwake();
  if (awake !== null) add(`  keep awake: ${awake.state} · ${awake.detail}`);
  add("", `run ${runId}`, `  mode ${overview.mode ?? "unknown"} · workflow ${overview.workflowId ?? "unknown"} · state ${overview.state ?? "unreadable"}${overview.reason === null ? "" : ` (${overview.reason})`}${overview.live ? " · running now" : ""}`,
    `  gate ${overview.gate === null ? "not reached" : `${overview.gate.status}${overview.gate.reasons.length === 0 ? "" : ` · ${overview.gate.reasons.join(", ")}`}`}`,
    `  created ${overview.createdAt ?? "unknown"} · last activity ${overview.updatedAt ?? "unknown"}`,
    `  scope ${JSON.stringify(overview.scope)}`);
  // A sleep is named here, so a timeout across one is not read as the provider's (issue #3, October 26, 2026).
  for (const { from, to } of await orchestrator.slept(runId).catch(() => [])) add(`  the computer slept from ${from} to ${to} (${Math.round((Date.parse(to) - Date.parse(from)) / 60_000)} min); calls in flight were sent again`);
  const configuration = overview.configuration as { models?: Record<string, { modelId?: string; transport?: string }>; workflow?: { modelExecution?: { roles?: Record<string, string>; stageEffort?: Record<string, string> } }; auditDepth?: string } | null;
  if (configuration?.models !== undefined) {
    add(`  depth ${configuration.auditDepth ?? "default"} · stage effort ${JSON.stringify(configuration.workflow?.modelExecution?.stageEffort ?? {})}`);
    for (const [profile, model] of Object.entries(configuration.models)) add(`  ${profile}: ${model.modelId ?? "?"} via ${model.transport ?? "?"}`);
    add(`  roles ${JSON.stringify(configuration.workflow?.modelExecution?.roles ?? {})}`);
  }
  const metrics = await orchestrator.metrics(runId).catch(() => null);
  const outcome = metrics?.confirmedYield ?? null;
  if (outcome !== null) {
    const severities = Object.entries(outcome.confirmedBySeverity).map(([severity, count]) => `${severity} ${count}`).join(", ");
    add("", "checked against the source",
      `  ${outcome.candidates} candidates · ${outcome.confirmed} confirmed${severities === "" ? "" : ` (${severities})`} · ${outcome.rejected} rejected · ${outcome.unsettled} the source could not settle · ${outcome.acceptedUnchecked} accepted without a check · ${outcome.notChecked} not checked`,
      `  ${outcome.tokens === null ? "tokens not recorded" : `${tokenCount(outcome.tokens)} tokens${withoutTokens(traces)}`}${outcome.tokensPerConfirmed === null ? "" : ` · ${tokenCount(outcome.tokensPerConfirmed)} per confirmed issue`}`);
    if (outcome.missed !== null) { const { headline, note } = missedWords(outcome.missed, outcome.confirmed); add(`  missed: ${headline}. ${note}`); }
    // Each finder's units answered of those it sent: a finder that answered 5 of 32 is not an opinion on the other 27.
    const coverage = new Map((await orchestrator.progress(runId).catch(() => null))?.auditors.map(({ auditorId, coverage: units }) => [auditorId, units]) ?? []);
    for (const auditor of outcome.auditors)
      add(`  ${auditor.auditorId} (${auditor.modelId ?? "?"}): ${auditor.findings} findings · ${auditor.confirmed} confirmed · ${auditor.confirmedAlone} confirmed that no other auditor found${unitsAnswered(coverage.get(auditor.auditorId) ?? null)} · discovery ${auditor.discoveryTokens === null ? "tokens not recorded" : `${tokenCount(auditor.discoveryTokens)} tokens${withoutTokens(traces.filter(({ nodeId }) => nodeId === auditor.auditorId))}`}`);
  }
  const carried = metrics?.planResults ?? null;
  // A plan saved and not yet carried out has a results.json with no result in it (observed October 27, 2026: "0 of 111
  // issues reported · fixed 0 · ..." read like results).
  if (carried !== null && carried.reported === 0 && carried.foundWhileFixing.reported === 0) add("", "plan carried out (results.json)", `  not yet: none of the plan's ${carried.issues} issues has a result`);
  else if (carried !== null) add("", "plan carried out (results.json)", `  ${carried.reported} of ${carried.issues} issues reported · ${carried.provenByFailingTest} failed first, as the agent reports · ${carried.notProvenByTest} no test could show · ${carried.checkedEndToEnd} checked end to end`,
    `  ${Object.entries(carried.results).map(([result, count]) => `${result.replaceAll("_", " ")} ${count}`).join(" · ")}`,
    ...(carried.foundWhileFixing.reported === 0 ? [] : [`  found while fixing, no issue named them: ${carried.foundWhileFixing.reported} · ${carried.foundWhileFixing.provenByFailingTest} failed first, as the agent reports`]),
    // Entries the plan's check-results.mjs would reject: a field of the wrong type was counted as not recorded.
    ...(carried.invalid > 0 ? [`  ${carried.invalid} ${carried.invalid === 1 ? "entry breaks" : "entries break"} the rules of the plan's check-results.mjs; a field of the wrong type counts as not recorded`] : []));
  const stages = new Map<string, (typeof traces)[number][]>();
  for (const trace of traces) stages.set(trace.nodeId, [...stages.get(trace.nodeId) ?? [], trace]);
  add("", `model calls ${traces.length} · failed ${traces.filter(({ outcome }) => outcome !== "success").length}`);
  for (const [stage, calls] of [...stages.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    const minutes = Math.round(calls.reduce((total, { durationMs }) => total + durationMs, 0) / 60_000 * 10) / 10;
    const input = measurement(calls, "inputTokens");
    const output = measurement(calls, "outputTokens");
    const tokens = input.count + output.count === 0 ? "tokens not recorded" : `${input.sum + output.sum} tokens${withoutTokens(calls)}`;
    add(`  ${stage}: ${calls.length} calls · ${calls.filter(({ outcome }) => outcome !== "success").length} failed · ${minutes} call-minutes · ${tokens}`);
  }
  add(...verificationQuestions(traces));
  const failed = traces.filter(({ outcome }) => outcome !== "success");
  if (failed.length > 0) {
    add("", "failed calls");
    // Room for a timed-out call's stream trace (its last event, the end of stderr) after the provider's own words.
    for (const trace of failed.slice(-40)) add(`  ${trace.activityId} · ${trace.modelId} · ${trace.outcome} · ${trace.error?.code ?? trace.refusal ?? ""} ${trace.error?.message.replace(/\s+/gu, " ").slice(0, 600) ?? ""}`);
    if (failed.length > 40) add(`  (${failed.length - 40} earlier failures left out)`);
  }
  return lines.map((line) => redactSecrets(line).text).join("\n");
}

/** Transports that reach a vendor's own service, whose model names are the vendor's; any other names a private endpoint's. */
const VENDOR_TRANSPORTS = new Set(["claude-code-cli", "codex-cli", "antigravity-cli", "gemini-cli", "anthropic-messages", "openai-responses", "gemini-native"]);
/** The upper-case code a recorded reason leads with (`Error: MODEL_ACTIVITY_REFUSED: ...`), never a word of its free text. */
const reasonCode = (reason: string | null): string | null => /^(?:[A-Za-z]+: )?([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)(?::|$)/u.exec(reason ?? "")?.[1] ?? null;
/** The stages arbitra names itself; an authored graph's own node names stay out of the short report. */
const OWN_STAGES = /^(?:auditor-[a-z0-9]+|discovery|clustering|peer-review|verification|second-opinion|variant-search|planner|critic|critique-check|revision|requirements|testing)$/u;

/**
 * The short text a person can edit and share when they report a problem: only fields named here, and no free text. It
 * leaves out the project and its paths, the run's scope, where the CLIs are installed, which API keys are set, times,
 * and every message a provider or CLI wrote, whose contents a pattern cannot prove safe; `runReport` has those.
 */
export async function runSummaryReport(orchestrator: Orchestrator, runId: string, environment: DetectedEnvironment | null, build: string): Promise<string> {
  const overview = await orchestrator.overview(runId);
  const traces = await orchestrator.modelTraces(runId);
  const configuration = overview.configuration as { models?: Record<string, { modelId?: string; transport?: string }>; auditDepth?: string } | null;
  const lines = ["arbitra problem report", `build ${build}`];
  if (environment !== null) {
    lines.push(`machine ${environment.platform} · node ${environment.node}`);
    for (const { name, state, version } of environment.clis) lines.push(`  ${name}: ${state.replaceAll("_", " ")}${version === null ? "" : ` ${version}`}`);
  }
  const code = reasonCode(overview.reason);
  lines.push("", `run: ${overview.mode ?? "unknown mode"} · ${configuration?.auditDepth ?? "default"} depth · ${overview.state ?? "state unreadable"}${code === null ? "" : ` · ${code}`}${overview.gate === null ? "" : ` · gate ${overview.gate.status}`}`);
  for (const [profile, { modelId, transport }] of Object.entries(configuration?.models ?? {})) {
    const vendor = transport !== undefined && VENDOR_TRANSPORTS.has(transport);
    lines.push(`  ${/^(?:auditor|fallback)-[a-z0-9-]+$/u.test(profile) ? profile : "model"}: ${vendor ? `${modelId ?? "unknown"} via ${transport}` : "a model on another endpoint"}`);
  }
  const failed = traces.filter(({ outcome }) => outcome !== "success");
  lines.push(`model calls: ${traces.length} · ${failed.length} failed`);
  const codes = new Map<string, number>();
  for (const { nodeId, outcome, error } of failed) {
    const what = `${OWN_STAGES.test(nodeId) ? nodeId : "another stage"} ${outcome}${/^[A-Za-z][A-Za-z0-9_]*$/u.test(error?.code ?? "") ? ` ${error?.code ?? ""}` : ""}${reasonCode(error?.message ?? null) === null ? "" : ` ${reasonCode(error?.message ?? null) ?? ""}`}`;
    codes.set(what, (codes.get(what) ?? 0) + 1);
  }
  for (const [what, count] of [...codes].sort(([, a], [, b]) => b - a).slice(0, 12)) lines.push(`  ${what} × ${count}`);
  return lines.map((line) => redactSecrets(line).text).join("\n");
}

/**
 * What the verification questions cost, to set one run against another: the calls a question took (each tool turn is a
 * call), its tool calls, and what the first call and the later calls read from the provider's cache and wrote to it.
 * A recorded run of 197 questions averaged 3.1 calls; the first wrote 48,000 tokens and read none, and the later
 * ones read 49,000 and wrote 3,000. Nothing for a run that asked no question.
 */
function verificationQuestions(traces: Awaited<ReturnType<Orchestrator["modelTraces"]>>): string[] {
  const calls = traces.filter(({ activityId }) => activityId.startsWith("verification/") && /\/turn-\d+$/u.test(activityId));
  if (calls.length === 0) return [];
  const questions = new Set(calls.map(({ activityId }) => activityId.replace(/\/turn-\d+$/u, "")));
  const perCall = (list: typeof calls) => {
    const input = measurement(list, "inputTokens");
    const read = measurement(list, "cacheReadTokens");
    const written = measurement(list, "cacheWriteTokens");
    if (input.count + read.count + written.count === 0) return "tokens not recorded";
    const shared = list.every(({ tokenUsage: usage }) => usage == null ||
      (usage.inputTokens != null && usage.cacheReadTokens != null && usage.cacheWriteTokens != null));
    const mean = ({ count, sum }: ReturnType<typeof measurement>, label: string) => {
      if (count === 0) return `unknown ${label}`;
      const missing = shared || count === list.length ? "" : ` (${list.length - count} of ${list.length} missing)`;
      return `${tokenCount(Math.round(sum / count))} ${label}${missing}`;
    };
    return `${mean(input, "tokens in")}, ${mean(read, "read from the cache")}, ${mean(written, "written to it")}${shared ? missingCalls(list.length - input.count, list.length) : ""}`;
  };
  const first = calls.filter(({ activityId }) => activityId.endsWith("/turn-0")); const later = calls.filter(({ activityId }) => !activityId.endsWith("/turn-0"));
  const failed = calls.reduce((total, trace) => total + (trace.toolCallErrors ?? 0), 0);
  return ["", "verification questions", `  ${questions.size} questions · ${calls.length} calls (${(calls.length / questions.size).toFixed(1)} a question) · ${calls.reduce((total, trace) => total + (trace.toolCallCount ?? 0), 0)} tool calls (${failed} failed)`,
    `  first call of a question: ${perCall(first)}`, ...(later.length === 0 ? [] : [`  later calls: ${perCall(later)}`])];
}

/** ` · 27 of 32 units answered (5 not examined: provider_failed 3, reply_rejected 2)`; nothing for a run that recorded no units. */
function unitsAnswered(coverage: FinderCoverage | null): string {
  if (coverage === null) return "";
  const gaps = Object.entries(coverage.notExamined).sort(([left], [right]) => left.localeCompare(right));
  return ` · ${coverage.answered} of ${coverage.units} units answered${gaps.length === 0 ? "" : ` (${coverage.units - coverage.answered} not examined: ${gaps.map(([cause, count]) => `${cause} ${count}`).join(", ")})`}`;
}

type Calls = Awaited<ReturnType<Orchestrator["modelTraces"]>>;
function measurement(calls: Calls, field: keyof NonNullable<Calls[number]["tokenUsage"]>) {
  let sum = 0; let count = 0;
  for (const { tokenUsage } of calls) {
    const value = tokenUsage?.[field];
    if (value != null) { sum += value; count++; }
  }
  return { sum, count };
}

function missingCalls(missing: number, total: number): string {
  return missing === 0 ? "" : ` (${missing} of ${total} calls reported none)`;
}

function withoutTokens(traces: Calls): string {
  const total = traces.length;
  const input = traces.filter(({ tokenUsage }) => tokenUsage?.inputTokens == null).length;
  const output = traces.filter(({ tokenUsage }) => tokenUsage?.outputTokens == null).length;
  if (traces.every(({ tokenUsage }) => (tokenUsage?.inputTokens == null) === (tokenUsage?.outputTokens == null))) return missingCalls(input, total);
  const gaps = [input && `${input} of ${total} missing input`, output && `${output} of ${total} missing output`];
  return ` (${gaps.filter(Boolean).join(", ")})`;
}

function tokenCount(value: number): string {
  return value >= 1_000_000 ? `${(value / 1_000_000).toFixed(1)}M` : value >= 1_000 ? `${Math.round(value / 1_000)}K` : String(value);
}
