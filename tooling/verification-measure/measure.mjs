#!/usr/bin/env node
// Counts, without a model call, what verification's cost switches would have changed on a finished audit run: the bytes
// of the questions' first calls, the calls, and how many times each cited file is sent.
//   node tooling/verification-measure/measure.mjs <stored run directory>... [--out <file>]
//
// A stored run is only read. For every verification question the run asked alone, the script takes the question's
// first prompt as the run recorded it (compiled-prompt-*), reads back the input it carried (the cited files, the
// coverage note, the related source, the claim), and composes what each arm would have sent instead, with the code a
// run uses: questions grouped by packages/runtime's verification-groups (two and three to a call). Each arm's prompt is
// measured as the recorded one was, so the first figure it prints is a check: how many recorded prompts it reproduces
// to the byte. What a grouped call would go on to read with its tools is not known without asking a model; the calls
// after the first are therefore given as the run recorded them, and as bounds for the groups.
//
// The output is counts only: no path, no claim and no source text. Build the packages first (pnpm build).
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const usage = "usage: measure.mjs <stored run directory>... [--out <file>]\n";
const args = process.argv.slice(2);
const outAt = args.indexOf("--out");
const out = outAt < 0 ? undefined : args[outAt + 1];
const runs = args.filter((_, index) => outAt < 0 || (index !== outAt && index !== outAt + 1));
if (runs.length === 0 || runs.some((run) => run.startsWith("--")) || (outAt >= 0 && out === undefined)) { process.stderr.write(usage); process.exit(2); }
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const built = (path) => import(pathToFileURL(join(root, path)).href);
const { verificationGroups, VERIFICATION_GROUP_SOURCE_CHARACTERS } = await built("packages/runtime/dist/src/verification-groups.js");
const { frameUntrusted } = await built("packages/security/dist/src/framing.js");

/** What one verification answer may write (VERIFICATION_OUTPUT_TOKENS in model-pipeline.ts); a call is admitted with it reserved. */
const ANSWER_TOKENS = 16_000;
const bytes = (text) => Buffer.byteLength(text);
const sum = (values) => values.reduce((total, value) => total + value, 0);
const round = (value, digits = 1) => Math.round(value * 10 ** digits) / 10 ** digits;
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/** The round layer of a compiled prompt for one input, as the prompt compiler writes it (packages/core/src/prompt/compiler.ts). */
const roundLayer = (payload, sourceId) => JSON.stringify({ layer: "round", value: { artifacts: [frameUntrusted(JSON.stringify(payload), { sourceId })] } });

/** A recorded first prompt read back: its five layers and the input its round layer carried. */
function recordedPrompt(text) {
  const layers = text.split("\n");
  if (layers.length !== 5) return undefined;
  const [framed] = JSON.parse(layers[2]).value.artifacts;
  if (typeof framed !== "string") return undefined;
  const lines = framed.split("\n");
  // The frame: an opening tag, three lines of comment, the input with its markup escaped, a closing tag.
  const payload = JSON.parse(lines.slice(4, -1).join("\n").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&"));
  const sourceId = /source_id="([^"]*)"/u.exec(lines[0] ?? "")?.[1]?.replaceAll("&quot;", "\"").replaceAll("&apos;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
  return Array.isArray(payload.repository) && payload.request !== undefined ? { layers, payload, sourceId } : undefined;
}

/** The bytes of a first prompt that carries `payload` between the other layers of a recorded one. */
const promptBytes = (layers, payload, sourceId) => bytes(layers[0]) + bytes(layers[1]) + bytes(roundLayer(payload, sourceId)) + bytes(layers[3]) + bytes(layers[4]) + 4;

/** The input of one call that asks `members` together, as model-pipeline.ts composes a group's from 1.2.0. */
function groupPayload(members) {
  const [first] = members;
  if (members.length === 1) return first.payload;
  const entries = new Map();
  for (const { payload } of members) for (const entry of payload.repository) { const known = entries.get(entry.path); if (known === undefined || (known.excerpted === true && entry.excerpted !== true)) entries.set(entry.path, entry); }
  const repository = [...entries.values()].sort((a, b) => a.path.localeCompare(b.path));
  const everyPath = [...new Set(members.flatMap(({ payload }) => [...payload.contextCoverage.fullPaths, ...payload.contextCoverage.excerptPaths, ...payload.contextCoverage.omittedPaths]))];
  const carried = new Set(repository.map(({ path }) => path));
  const beyond = (excerpts) => excerpts.filter(({ at }) => !carried.has(at.slice(0, at.lastIndexOf(":"))));
  return { repository,
    contextCoverage: { complete: false, fullPaths: repository.filter(({ excerpted }) => excerpted !== true).map(({ path }) => path), excerptPaths: repository.filter(({ excerpted }) => excerpted === true).map(({ path }) => path), omittedPaths: everyPath.filter((path) => !carried.has(path)) },
    questions: members.map(({ payload }) => {
      const related = payload.relatedSource === undefined ? undefined : { ...payload.relatedSource, definitions: beyond(payload.relatedSource.definitions), callers: beyond(payload.relatedSource.callers) };
      return { ...(related === undefined || related.definitions.length + related.callers.length === 0 ? {} : { relatedSource: related }), request: payload.request, findings: payload.findings,
        ...(payload.executedChecks === undefined ? {} : { executedChecks: payload.executedChecks }), unresolvedPeerOperations: payload.unresolvedPeerOperations };
    }),
    executionInterpretation: first.payload.executionInterpretation };
}

async function measure(directory) {
  const index = JSON.parse(readFileSync(join(directory, "artifacts.json"), "utf8"));
  const latest = new Map(index.map((artifact) => [artifact.kind, artifact]));
  const read = (artifact) => JSON.parse(readFileSync(join(directory, artifact.ref.relativePath), "utf8"));
  const stage = (kind) => { const artifact = latest.get(kind); return artifact === undefined ? undefined : read(artifact); };
  const configuration = JSON.parse(readFileSync(join(directory, "context.json"), "utf8")).modelConfiguration;
  const results = stage("verification-results");
  if (configuration === undefined || results === undefined) throw new Error(`${basename(directory)}: not a model audit with recorded verification results`);
  const execution = configuration.workflow.modelExecution;
  const severities = new Map((stage("canonical-issues")?.issues ?? []).map(({ candidateId, severity }) => [candidateId, severity]));
  // Every recorded call of a verification question, by the activity it was a turn of.
  const calls = index.filter(({ kind, nodeId }) => /^model-activity-[0-9a-f]+-trace$/u.test(kind) && typeof nodeId === "string" && nodeId.startsWith("verification/")).map((artifact) => {
    const trace = read(artifact); const used = trace.terminal?.tokenUsage ?? trace.provenance?.usage ?? {};
    return { activityId: String(trace.activityId), checker: String(trace.modelProfileId), input: used.inputTokens ?? 0, output: used.outputTokens ?? 0, cacheRead: used.cacheReadTokens ?? 0, cacheWrite: used.cacheWriteTokens ?? 0 };
  });
  const questions = []; let withoutPrompt = 0; let exact = 0;
  for (const { candidateId, method } of results) {
    if (method !== "single_model_question") continue;
    const activityId = `verification/${candidateId}/question`;
    const prompt = latest.get(`compiled-prompt-${sha256(activityId)}`);
    const recorded = prompt === undefined ? undefined : recordedPrompt(read(prompt).text);
    const own = calls.filter((call) => call.activityId.startsWith(`${activityId}/`));
    const first = own.find((call) => call.activityId === `${activityId}/turn-0`);
    if (prompt === undefined || recorded === undefined || first === undefined) { withoutPrompt += 1; continue; }
    const recordedBytes = bytes(read(prompt).text);
    if (promptBytes(recorded.layers, recorded.payload, recorded.sourceId) === recordedBytes) exact += 1;
    const locations = recorded.payload.findings.flatMap((finding) => finding.locations.map(({ path, startLine, endLine }) => ({ path, startLine, endLine })));
    // The first question's own later calls, in order (a repair or a raised ceiling starts the question over and is left to `laterCalls`).
    const turns = own.filter((call) => /\/question\/turn-\d+$/u.test(call.activityId) && call !== first).sort((a, b) => Number(a.activityId.split("-").at(-1)) - Number(b.activityId.split("-").at(-1)));
    questions.push({ candidateId, checker: first.checker, severity: severities.get(candidateId) ?? "unknown", locations, ...recorded, recordedBytes, firstCall: first, laterCalls: own.length - 1,
      readSince: turns.map(({ input }) => Math.max(0, input - first.input)) });
  }
  // What a byte of a first prompt came to in the checker's tokens, over the run's own first calls.
  const bytesAToken = sum(questions.map(({ recordedBytes }) => recordedBytes)) / Math.max(1, sum(questions.map(({ firstCall }) => firstCall.input)));
  if (questions.length === 0) throw new Error(`${basename(directory)}: no verification question with a recorded first prompt (a run that grouped its questions cannot be measured)`);
  const asked = new Set(questions.map(({ candidateId }) => `verification/${candidateId}/question/`));
  const otherCalls = calls.filter(({ activityId }) => ![...asked].some((prefix) => activityId.startsWith(prefix))).length;
  // Sizes as the run counts them when it groups: characters of each cited file, whole.
  const characters = new Map(questions.flatMap(({ payload }) => payload.repository.filter(({ excerpted }) => excerpted !== true).map(({ path, content }) => [path, content.length + 1])));
  const contextTokens = (checker) => Math.floor(Math.min(execution.maximumContextTokens ?? 128_000, configuration.models[checker]?.limits?.contextTokens ?? Number.POSITIVE_INFINITY) * 0.8);
  const bytesPerToken = execution.estimatedBytesPerToken ?? 1;
  const callBytes = (members) => promptBytes(members[0].layers, groupPayload(members), members[0].sourceId);

  const arm = async (perCall) => {
    const groups = perCall === 1 ? questions.map((question) => [question]) : await verificationGroups(questions, { perCall, fileSize: (path) => characters.get(path) ?? 0, maximumSourceSize: VERIFICATION_GROUP_SOURCE_CHARACTERS,
      // As the run admits a call: its prompt at the run's bytes a token, with every answer's allowance reserved, and no cited file cut to fit.
      fits: (members) => Math.ceil(callBytes(members) / bytesPerToken) + ANSWER_TOKENS * members.length <= contextTokens(members[0].checker) });
    const sizes = groups.map(callBytes);
    const carried = groups.map((members) => groupPayload(members).repository);
    const sends = new Map();
    for (const repository of carried) for (const { path } of repository) sends.set(path, (sends.get(path) ?? 0) + 1);
    const sourceBytes = sum(carried.map((repository) => sum(repository.map(({ content }) => bytes(content)))));
    const coverageBytes = sum(groups.map((members) => bytes(JSON.stringify(groupPayload(members).contextCoverage))));
    const later = groups.map((members) => members.map(({ laterCalls }) => laterCalls));
    // Input tokens over every call, first and later. A later call carries its first prompt again (read from the cache)
    // with what its question has read since, which the run recorded for each call (`readSince`). A group's later calls
    // are not known: at least, its questions' reads share turns; at most, each question's turns follow the last one's.
    const first = sizes.map((size) => size / bytesAToken);
    const inputs = groups.map((members, at) => {
      const prompt = first[at] ?? 0; const turns = Math.max(...members.map(({ readSince }) => readSince.length));
      let together = prompt; let inTurn = prompt; let before = 0;
      for (let turn = 0; turn < turns; turn += 1) together += prompt + sum(members.map(({ readSince }) => readSince[Math.min(turn, readSince.length - 1)] ?? 0));
      for (const { readSince } of members) { inTurn += sum(readSince.map((read) => prompt + before + read)); before += readSince.at(-1) ?? 0; }
      return { atLeast: together, atMost: inTurn };
    });
    return {
      inputTokens: { firstCalls: Math.round(sum(first)), allCalls: perCall === 1 && !inputs.some(({ atLeast, atMost }) => Math.round(atLeast) !== Math.round(atMost)) ? Math.round(sum(inputs.map(({ atMost }) => atMost))) : { atLeast: Math.round(sum(inputs.map(({ atLeast }) => atLeast))), atMost: Math.round(sum(inputs.map(({ atMost }) => atMost))) } },
      firstCalls: groups.length, questionsPerCall: Object.fromEntries([1, 2, 3].map((size) => [size, groups.filter((members) => members.length === size).length]).filter(([, count]) => count > 0)),
      firstCallBytes: sum(sizes), firstCallBytesAQuestion: Math.round(sum(sizes) / questions.length),
      citedSourceBytes: sourceBytes, coverageNoteBytes: coverageBytes,
      filesSent: { distinct: sends.size, sends: sum([...sends.values()]), timesEach: round(sum([...sends.values()]) / sends.size, 2), mostTimes: Math.max(...sends.values()) },
      // A group's calls after its first: at least those of the member that made most, at most all its members' together.
      callsAfterFirst: perCall === 1 ? sum(later.flat()) : { atLeast: sum(later.map((counts) => Math.max(...counts))), atMost: sum(later.flat()) },
    };
  };
  const baseline = await arm(1);
  const tokens = (list) => ({ calls: list.length, input: sum(list.map(({ input }) => input)), output: sum(list.map(({ output }) => output)), cacheRead: sum(list.map(({ cacheRead }) => cacheRead)), cacheWrite: sum(list.map(({ cacheWrite }) => cacheWrite)) });
  const firstTokens = tokens(questions.map(({ firstCall }) => firstCall));
  const allTokens = tokens(calls.filter(({ activityId }) => [...asked].some((prefix) => activityId.startsWith(prefix))));
  // A token's weight against one of uncached input: written to the cache 1.25, read from it 0.1, output 5 (the checker's
  // vendor's published price ratios), so a share of cost can be told from a share of tokens.
  const cost = ({ input, output, cacheRead, cacheWrite }) => input - cacheRead - cacheWrite + 1.25 * cacheWrite + 0.1 * cacheRead + 5 * output;
  const arms = {};
  for (const [name, perCall] of [["group2", 2], ["group3", 3]]) {
    const measured = await arm(perCall);
    const saved = baseline.firstCallBytes - measured.firstCallBytes;
    arms[name] = { ...measured, firstCallBytesSaved: saved, firstCallBytesSavedShare: round(saved / baseline.firstCallBytes, 3) };
  }
  return { run: basename(directory), protocol: stage("model-protocol-targeted-verification")?.protocolVersion ?? null,
    questions: questions.length, questionsWithoutRecordedPrompt: withoutPrompt, promptsReproducedToTheByte: exact,
    bySeverity: Object.fromEntries([...new Set(questions.map(({ severity }) => severity))].sort().map((severity) => [severity, questions.filter((question) => question.severity === severity).length])),
    checkers: new Set(questions.map(({ checker }) => checker)).size,
    recorded: { ...baseline, otherVerificationCalls: otherCalls,
      bytesAToken: round(bytesAToken, 2),
      tokens: { firstCalls: firstTokens, allCallsOfTheseQuestions: allTokens, firstCallShareOfInputTokens: round(firstTokens.input / allTokens.input, 3), firstCallShareOfCost: round(cost(firstTokens) / cost(allTokens), 3) } },
    arms };
}

const report = [];
for (const run of runs) report.push(await measure(resolve(run)));
const text = `${JSON.stringify(report, null, 1)}\n`;
if (out !== undefined) writeFileSync(resolve(out), text);
process.stdout.write(text);
