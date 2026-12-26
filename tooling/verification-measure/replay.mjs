#!/usr/bin/env node
// Asks a sample of a finished audit's verification questions again under each of verification's cost switches, so a
// switch is turned on by default only on measured verdicts.
//   node tooling/verification-measure/replay.mjs plan <stored run directory> <output directory> [--size <n>] [--repository <checkout>]
//   node tooling/verification-measure/replay.mjs ask <stored run directory> <output directory> --arm control|grouped|window
//     [--effort <level>] [--parallel <n>] [--maximum-tokens <n>] [--repository <checkout>]
//   node tooling/verification-measure/replay.mjs compare <output directory>
//
// `plan` makes no model call: it picks the sample from the questions both switches change (questions that share a call
// under the grouping rule, as many as possible with a cited file large enough for a window), weighted towards rejected,
// unsettled and severe issues, and writes sample.json. `ask` makes real model calls: it puts the sample to the run's own
// verifier, in a run store of its own under the output directory. The control arm asks as a run does with both
// switches off: two answers of one model to one question differ too, so an arm is held against it and not only
// against the recorded run. Second opinions are off in every arm; the checker's own verdict is what is compared.
// The stored run is only read. Build the packages first (pnpm build).
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const usage = "usage: replay.mjs plan|ask <stored run directory> <output directory> [options] | compare <output directory>\n";
const fail = (message) => { process.stderr.write(`${message}\n`); process.exit(2); };
const [command, ...given] = process.argv.slice(2);
const places = []; const options = {};
for (let index = 0; index < given.length; index += 1) {
  const word = given[index] ?? "";
  if (!word.startsWith("--")) { places.push(word); continue; }
  if (!["--size", "--repository", "--arm", "--effort", "--parallel", "--maximum-tokens"].includes(word) || given[index + 1] === undefined) fail(usage);
  options[word.slice(2)] = given[index += 1];
}
// Both switches are named in every arm: windows are a run's default, and the stored run may have set either.
const OFF = { maxQuestionsPerCall: 1, sourceWindow: "off" };
const ARMS = { control: OFF, grouped: { ...OFF, maxQuestionsPerCall: 3 }, window: { ...OFF, sourceWindow: "large_files" } };
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const built = (path) => import(pathToFileURL(join(root, "packages/runtime/dist/src", path)).href);
const { RunStore } = await built("run-store.js");
const { readStage } = await built("pipeline.js");
const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const outcomeOf = (operations) => new Map(operations.map(({ candidateId, verification }) => [candidateId, verification.result]));
const tally = (values) => values.reduce((counts, value) => ({ ...counts, [value]: (counts[value] ?? 0) + 1 }), {});

/** The stored run: its snapshot read again, its configuration and the questions its verifier was asked. */
async function stored(directory) {
  const source = new RunStore(dirname(resolve(directory)), basename(resolve(directory)));
  const context = await source.loadContext();
  const { sourceSnapshot } = await built("variant-replay.js");
  const snapshot = await sourceSnapshot(source, options.repository ?? context.repository, context);
  const convergence = await readStage(source, "consensus-state");
  const recorded = outcomeOf(await readStage(source, "verification-operations"));
  const severity = new Map((await readStage(source, "canonical-issues")).issues.map((issue) => [issue.candidateId, issue.severity]));
  return { source, context, snapshot, convergence, recorded, severity };
}

async function plan(run, output) {
  const { snapshot, convergence, recorded, severity } = await stored(run);
  const { verificationGroups, VERIFICATION_GROUP_SOURCE_CHARACTERS } = await built("verification-groups.js");
  const { sourceWindow } = await built("source-window.js");
  const content = new Map(snapshot.files.map(({ path, lines }) => [path, lines.join("\n")]));
  const severe = (id) => ["critical", "high"].includes(severity.get(id));
  const questions = [...recorded.keys()].flatMap((candidateId) => {
    const locations = (convergence.candidateFindings[candidateId] ?? []).flatMap(({ locations: found }) => found);
    if (locations.length === 0) return [];
    const windows = severe(candidateId) ? 0 : [...new Set(locations.map(({ path }) => path))].filter((path) =>
      sourceWindow(path, content.get(path) ?? "", locations.filter((place) => place.path === path).map(({ startLine, endLine }) => ({ start: startLine, end: endLine }))) !== undefined).length;
    return [{ candidateId, checker: "verifier", locations, windows, severity: severity.get(candidateId), recorded: recorded.get(candidateId) }];
  }).sort((a, b) => JSON.stringify(a.locations.map(({ path }) => path).sort()).localeCompare(JSON.stringify(b.locations.map(({ path }) => path).sort())));
  const groups = await verificationGroups(questions, { perCall: 3, fileSize: (path) => content.get(path)?.length ?? 0, maximumSourceSize: VERIFICATION_GROUP_SOURCE_CHARACTERS });
  const size = Number(options.size ?? 40);
  // What the sample should hold: verdicts are lost where the checker doubts, so those are asked more often than they occur.
  const want = { REJECTED: size * 0.3, STILL_NEEDS_VERIFICATION: size * 0.2, CONFIRMED: size * 0.5, severe: size * 0.25, windowed: size * 0.6 };
  const labels = (question) => [question.recorded, ...(severe(question.candidateId) ? ["severe"] : []), ...(question.windows > 0 ? ["windowed"] : [])];
  const held = {}; const sample = []; const order = (group) => createHash("sha256").update(group.map(({ candidateId }) => candidateId).join()).digest("hex");
  const open = groups.filter((group) => group.length > 1).sort((a, b) => order(a).localeCompare(order(b)));
  while (sample.length < size && open.length > 0) {
    const worth = (group) => group.reduce((sum, question) => sum + labels(question).reduce((part, label) => part + Math.max(-0.5, (want[label] - (held[label] ?? 0)) / want[label]), 0), 0) / group.length;
    const best = open.reduce((top, group) => worth(group) > worth(top) ? group : top);
    open.splice(open.indexOf(best), 1);
    for (const question of best) { sample.push(question); for (const label of labels(question)) held[label] = (held[label] ?? 0) + 1; }
  }
  mkdirSync(output, { recursive: true });
  writeFileSync(join(output, "sample.json"), JSON.stringify(sample.map(({ candidateId, severity: level, recorded: verdict, windows }) => ({ candidateId, severity: level, recorded: verdict, windows })), null, 1));
  return { questions: questions.length, inGroups: groups.filter((group) => group.length > 1).flat().length, calls: groups.length, withWindow: questions.filter(({ windows }) => windows > 0).length, sample: sample.length, held };
}

async function ask(run, output) {
  const arm = options.arm;
  if (!Object.hasOwn(ARMS, arm)) fail(usage);
  if (!existsSync(join(output, "sample.json"))) fail("Run `plan` first: there is no sample.json.");
  const chosen = new Set(json(join(output, "sample.json")).map(({ candidateId }) => candidateId));
  const { source, context, snapshot, convergence } = await stored(run);
  const { runConfigSchema } = await import(pathToFileURL(join(root, "packages/schemas/dist/src/config.js")).href);
  const { ModelAuditPipeline } = await built("model-pipeline.js"); const { auditorIdsFor } = await built("graphs.js");
  const original = context.modelConfiguration; const execution = original.workflow.modelExecution;
  const config = runConfigSchema.parse({ ...original, verification: { ...original.verification, secondOpinion: "off", ...ARMS[arm] },
    workflow: { ...original.workflow, modelExecution: { ...execution, maximumParallelCalls: Number(options.parallel ?? 4), maximumTokens: Number(options["maximum-tokens"] ?? 9_000_000),
      stageEffort: { ...execution.stageEffort, verification: options.effort ?? "high" } } } });
  const auditors = auditorIdsFor((await source.definitions().load(source.runId)).graph).map((auditorId) => ({ auditorId, independenceGroup: config.models[auditorId].independenceGroup, ruleIds: [] }));
  // One store an arm, so an arm stopped by a usage limit goes on where it stopped when it is asked again.
  const store = new RunStore(output, `run-replay-${arm}`);
  await store.saveContext({ ...context, repository: snapshot.root, criticEnabled: false, modelConfiguration: config });
  const held = new Set((await store.listArtifacts()).map(({ kind }) => kind));
  const kinds = (await source.listArtifacts()).map(({ kind }) => kind).filter((kind) => ["peer-operation-conflicts", "source-findings"].includes(kind) || /^discovery-validation-auditor-[a-z]$/u.test(kind));
  for (const kind of new Set(kinds)) if (!held.has(kind)) await store.publish(kind, await readStage(source, kind));
  const only = (record) => Object.fromEntries(Object.entries(record).filter(([id]) => chosen.has(id)));
  const sampled = { ...convergence, board: { ...convergence.board, candidates: only(convergence.board.candidates) }, candidateFindings: only(convergence.candidateFindings),
    consensus: { ...convergence.consensus, candidates: convergence.consensus.candidates.filter(({ candidateId }) => chosen.has(candidateId)) } };
  const pipeline = new ModelAuditPipeline({ snapshot, store, auditors, auditorKind: "model_auditors", policy: { name: context.consensusPolicy, quorum: 2, minimumIndependentGroupsForHighRisk: 2 },
    maximumRounds: context.maximumRounds, criticEnabled: false }, config, { credential: (name) => process.env[name] });
  const started = Date.now();
  try { await pipeline.verify(sampled, new AbortController().signal); } finally { await pipeline.close(); }
  const operations = await readStage(store, "verification-operations");
  const artifacts = await store.listArtifacts();
  const traces = await Promise.all(artifacts.filter(({ kind }) => /^model-activity-[0-9a-f]+-trace$/u.test(kind)).map(({ ref }) => store.artifacts.get(ref)));
  const used = traces.flatMap(({ attempts }) => attempts).reduce((sum, { usage: tokens }) => ({ calls: sum.calls + 1, input: sum.input + (tokens?.inputTokens ?? 0), output: sum.output + (tokens?.outputTokens ?? 0),
    cacheRead: sum.cacheRead + (tokens?.cacheReadTokens ?? 0), cacheWrite: sum.cacheWrite + (tokens?.cacheWriteTokens ?? 0) }), { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  const count = (prefix) => artifacts.filter(({ kind }) => kind.startsWith(prefix)).length;
  const result = { arm, minutes: Math.round((Date.now() - started) / 6_000) / 10, protocol: (await readStage(store, "model-protocol-targeted-verification")).protocolVersion, used,
    windowFallbacks: count("verification-window-fallback-"), groupsSplit: count("verification-group-split-"), unanswered: count("verification-unanswered-"),
    answers: operations.map(({ candidateId, verification }) => ({ candidateId, outcome: verification.result, confidence: verification.confidence, activityId: verification.activityId, reason: verification.reason ?? null })) };
  writeFileSync(join(output, `arm-${arm}.json`), JSON.stringify(result, null, 1));
  return { ...result, answers: tally(result.answers.map(({ outcome }) => outcome)) };
}

/** Tokens at list-price weights: a cached read a tenth of fresh input, a cache write 1.25 times it, output five times. */
const weighted = ({ input, output, cacheRead, cacheWrite }) => input - cacheRead - cacheWrite + cacheRead * 0.1 + cacheWrite * 1.25 + output * 5;

function compare(output) {
  const sample = json(join(output, "sample.json"));
  const arms = Object.keys(ARMS).filter((arm) => existsSync(join(output, `arm-${arm}.json`))).map((arm) => json(join(output, `arm-${arm}.json`)));
  const verdicts = new Map([["recorded", new Map(sample.map(({ candidateId, recorded }) => [candidateId, recorded]))], ...arms.map(({ arm, answers }) => [arm, new Map(answers.map(({ candidateId, outcome }) => [candidateId, outcome]))])]);
  const differ = (left, right) => sample.filter(({ candidateId }) => verdicts.get(left).get(candidateId) !== verdicts.get(right).get(candidateId))
    .map(({ candidateId, severity, windows }) => ({ candidateId, severity, windows, [left]: verdicts.get(left).get(candidateId), [right]: verdicts.get(right).get(candidateId) }));
  const names = [...verdicts.keys()];
  const pairs = names.flatMap((left, index) => names.slice(index + 1).map((right) => { const found = differ(left, right); return { pair: `${left} / ${right}`, agree: sample.length - found.length, of: sample.length, differ: found }; }));
  const control = arms.find(({ arm }) => arm === "control");
  return { arms: arms.map(({ answers, ...arm }) => ({ ...arm, tokens: arm.used.input + arm.used.output, weighted: Math.round(weighted(arm.used)), ...(control === undefined ? {} : { ofControl: Math.round(weighted(arm.used) / weighted(control.used) * 100) / 100 }), verdicts: tally(answers.map(({ outcome }) => outcome)) })), pairs };
}

const [first, second] = places;
const result = command === "plan" && second !== undefined ? await plan(first, resolve(second)) : command === "ask" && second !== undefined ? await ask(first, resolve(second)) : command === "compare" && first !== undefined ? compare(resolve(first)) : fail(usage);
process.stdout.write(`${JSON.stringify(result, null, 1)}\n`);
