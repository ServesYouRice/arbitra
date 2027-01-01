import { ModelAuditPipeline } from "../src/model-pipeline.js";
import { secondOpinionProfile } from "../src/audit-roles.js";
import { configurationDiagnostics } from "../src/preflight.js";
import { RunStore } from "../src/run-store.js";
import { outputLimitKind } from "../src/context-budget.js";
import { ModelPeerBoard } from "../src/model-peer-board.js";
import { ModelHarness } from "../src/model-harness.js";
import { cp, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { runConfigSchema, type RunConfig } from "@arbitra/schemas/config.js";
import { planIRSchema } from "@arbitra/schemas/plan.js";
import { TransportError, type HttpRequest, type HttpResponse, type TransportRequest } from "@arbitra/providers/transport-contract.js";
import { BUILTIN_TRANSPORT_FACTORIES, type TransportFactory } from "@arbitra/providers/registry.js";
import { Orchestrator } from "../src/orchestrator.js";
import { RunHelper } from "../src/run-helper.js";
import { controlPlaneCore } from "../src/control-plane-core.js";
import { orchestratorCore } from "../src/cli-core.js";
import { ModelActivities, type ModelActivityOptions, type ModelActivityRequest } from "../src/model-activities.js";
import { taskOutline } from "../src/planner-context.js";
import type { PlannerBrief, PlannerTaskOutline } from "@arbitra/schemas/planner-composition.js";
import type { TestSandbox } from "../src/test-sandbox.js";
import { FakeWaitClock } from "./wait-clock.js";
import { createHash } from "node:crypto";

/** SHA-256 of the compiled prompts of the fixture's four verification questions (`largePeerContext`, `relatedSource`)
 * as the build before verification's two cost switches wrote them (148535c, December 11, 2026), read with LF. */
const VERIFICATION_PROMPTS_BEFORE_SWITCHES = "ee138e8cb10104b53e863ba74b9b23292ffe27d959525cb7f2414a94bda08a40";

const directories: string[] = [];
/** A plan's questions with the planner's suggested answers (planner 1.1.0): two that block and one that does not. */
const SUGGESTED_QUESTIONS = [
  { id: "Q-null", question: "Throw or default when the value is null?", blocking: true, blastRadius: "medium", suggestion: { answer: "Throw a typed error.", reason: "Callers already handle typed errors.", alternatives: ["Default to zero."] } },
  { id: "Q-log", question: "Log the rejected value?", blocking: true, blastRadius: "low", suggestion: { answer: "Log at warn level.", reason: "It is rare and worth seeing.", alternatives: ["Do not log it."] } },
  { id: "Q-name", question: "What is the error class called?", blocking: false, blastRadius: "low", suggestion: { answer: "NullValueError", reason: "It matches the other error classes.", alternatives: [] } },
] as const;
afterEach(async () => { await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

async function fixture(options: { secondFile?: boolean; supplements?: boolean; revision?: "resolved" | "still_blocking" | "invalid_traceability" | "missing_resolution"; largePlannerContext?: boolean; largeCriticContext?: boolean; largePeerContext?: boolean; threeIssues?: boolean; packedPeerContext?: boolean; mergeListedPair?: boolean; reviewOutputLimit?: true | "every"; lowRisk?: boolean; structuralReview?: boolean; conflictingReview?: boolean; soleFinder?: string; emptyFirstReview?: boolean; invalidReview?: boolean; voteFlip?: "repairs" | "persists"; conflictResolution?: "retain_original" | "proposal-1"; conflictFault?: "invalid" | "output_limit"; clusteringFault?: "refusal" | "invalid" | "limit" | "provider"; ambiguousClustering?: boolean; oversizedRepository?: boolean; packedReviewSource?: boolean; wrongModeOnce?: boolean; shortId?: "planner" | "plan-answers" | "restart"; planQuestion?: boolean; outlineOnly?: boolean; verifierContextTokens?: number; invalidVerification?: boolean; beforeVerification?: () => Promise<void>; verificationOutputLimit?: "first" | "always"; invalidGroupVerification?: boolean; limitGroup?: boolean; partialGroupVerification?: "missing" | "foreign_evidence" | "repeated"; unanimousReview?: boolean; singleVote?: "accept" | "reject"; verificationByPlace?: boolean; holdingPlaces?: readonly string[]; placeBesideMerge?: boolean; severities?: readonly string[]; fiveBlockers?: boolean; issueCritique?: "linked" | "missing" | "explicit"; critiqueVerdict?: "HOLDS" | "DOES_NOT_HOLD"; lowerSeverity?: "one" | "two" | "resolved"; severeRejection?: "REJECTED" | "CONFIRMED"; omitQuestionOnce?: boolean; revisionQuestion?: boolean; revisionPatchOutputLimit?: boolean; depth?: "fast" | "balanced" | "deep"; finding?: { readonly severity?: string; readonly category?: string }; placeRisk?: boolean; undecidedPlace?: string; invalidPlace?: string; abstainAt?: string; confidenceByLine?: boolean; relatedSource?: boolean; largeCitedFile?: boolean; readsPastLimit?: boolean; answerLimit?: "fresh" | "recorded" | "singleton"; suggestedQuestions?: boolean; answerCheck?: "answers" | "quota" | "contradictory" } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "arbitra-model-run-")); directories.push(directory);
  const manyIssues = options.largePeerContext === true || options.largePlannerContext === true;
  // A cited line that names a function another file defines: the question is handed that definition.
  if (options.relatedSource === true) await writeFile(join(directory, "b.ts"), "export function helperOf(x) {\n  return x;\n}\n", "utf8");
  await writeFile(join(directory, "a.ts"), (options.relatedSource === true ? "const value = null; // see helperOf\n" : "const value = null;\n").repeat(manyIssues || options.placeBesideMerge === true ? 4 : options.ambiguousClustering === true ? 3 : 1)
    // A cited file past the size a verification question windows: 600 three-line functions after the cited lines.
    + (options.largeCitedFile === true ? Array.from({ length: 600 }, (_, index) => `export function filler${index}() {\n  return ${index};\n}\n`).join("") : ""), "utf8");
  if (options.secondFile === true) await writeFile(join(directory, "b.ts"), "export const other = 1;\n", "utf8");
  if (options.oversizedRepository === true) await writeFile(join(directory, "large.ts"), "// unrelated source\n".repeat(12_000), "utf8");
  // Many small files: a review carries as many as fit, so its prompt ends close to the size calls are packed to.
  if (options.packedReviewSource === true) for (let index = 0; index < 30; index += 1) await writeFile(join(directory, `part-${index}.ts`), `export const part${index} = "unrelated";\n`.repeat(100), "utf8");
  const example = runConfigSchema.parse(JSON.parse(await readFile(new URL("../../../examples/audit-balanced.json", import.meta.url), "utf8")));
  const template = example.models["auditor-a"];
  if (template === undefined) throw new Error("FIXTURE_PROFILE_ABSENT");
  const planTemplate = planIRSchema.parse(JSON.parse(await readFile(new URL("../../schemas/test/golden/plan-ir.valid.json", import.meta.url), "utf8")));
  if (options.answerLimit !== undefined) {
    const task = planTemplate.tasks[0]; const routing = planTemplate.routingRecommendations[0];
    if (task === undefined || routing === undefined) throw new Error("FIXTURE_PLAN_ABSENT");
    planTemplate.tasks = [1, 2, 3].map(index => ({ ...task, id: `TASK-00${index}`, scope: { ...task.scope, likelyFiles: [`part-${index}.ts`] },
      implementationGuidance: [index === 3 ? "Keep this unchanged." : "Apply Q-null and Q-log."] }));
    planTemplate.routingRecommendations = planTemplate.tasks.map(({ id }) => ({ ...routing, taskId: id }));
  }
  if (options.largeCriticContext === true) {
    const task = planTemplate.tasks[0]; const routing = planTemplate.routingRecommendations[0];
    if (task === undefined || routing === undefined) throw new Error("FIXTURE_PLAN_ABSENT");
    planTemplate.tasks = Array.from({ length: 4 }, (_, index) => ({ ...task, id: `TASK-00${index + 1}`, scope: { ...task.scope, likelyFiles: task.scope.likelyFiles.map((path) => `part-${index}/${path}`) }, implementationGuidance: ["Review this implementation detail. ".repeat(800)] }));
    planTemplate.routingRecommendations = planTemplate.tasks.map(({ id }) => ({ ...routing, taskId: id }));
  }
  const providers = ["openai", "anthropic", "google"];
  const transports = ["openai-responses", "anthropic-messages", "gemini-native"];
  const ids = ["auditor-a", "auditor-b", "auditor-c"];
  // The example reviews once. These audits allow a second round, which the tests of later rounds need. They run three
  // finders (under the preset's earlier name) with the plan critic switched on.
  const config = runConfigSchema.parse({ ...example, auditDepth: options.depth ?? "deep", maxConsensusRounds: 2, models: Object.fromEntries(ids.map((id, index) => [id, { ...template, provider: providers[index], transport: transports[index], independenceGroup: id, modelId: id }])),
    workflow: { preset: "audit-deep", critic: true, modelExecution: {
      endpoints: ids.map((id, index) => ({ id, providerId: providers[index], transport: transports[index], endpoint: `https://${id}.example/v1`, apiKeyEnvVar: "FIXTURE_KEY" })),
      modelEndpoints: Object.fromEntries(ids.map((id) => [id, id])), roles: { planner: "auditor-a", verifier: "auditor-b", critic: "auditor-c",
        ...(options.clusteringFault === undefined ? {} : { merger: "auditor-a" }),
        // Severe-rejection fixtures script a particular second model, including its fallback and quota.
        ...(options.severeRejection === undefined ? {} : { secondOpinion: "auditor-c" }) },
      maximumClusteringPairs: manyIssues ? 0 : 20, maximumOutputTokens: 2_000, maximumTokens: manyIssues || options.largeCriticContext === true && options.revision !== undefined ? 20_000_000 : 1_000_000, timeoutMs: 30_000, maximumRetries: 0,
      rateLimits: Object.fromEntries(providers.map((id) => [id, { rpm: 1000, tpm: 10_000_000, maxConcurrent: 4 }])),
    } },
  });
  if (options.largePlannerContext === true) {
    config.models["planner-model"] = { ...template, modelId: "planner-model", limits: { ...template.limits, contextTokens: 100_000 } };
    const execution = config.workflow["modelExecution"] as { modelEndpoints: Record<string, string>; roles: { planner: string } };
    execution.modelEndpoints["planner-model"] = "auditor-a"; execution.roles.planner = "planner-model";
  }
  if (options.verifierContextTokens !== undefined) {
    const verifier = config.models["auditor-b"]; if (verifier === undefined) throw new Error("FIXTURE_PROFILE_ABSENT");
    config.models["verifier-model"] = { ...verifier, modelId: "verifier-model", limits: { ...verifier.limits, contextTokens: options.verifierContextTokens } };
    const execution = config.workflow["modelExecution"] as { modelEndpoints: Record<string, string>; roles: { verifier: string } };
    execution.modelEndpoints["verifier-model"] = "auditor-b"; execution.roles.verifier = "verifier-model";
  }
  const requests: { stage: string; url: string; ceiling?: number }[] = [];
  const verificationInputs: { candidateId: string; unresolvedPeerOperations: { candidateIds: string[] }[]; sourcePaths: string[]; question?: string; findings?: Record<string, unknown>[]; request?: unknown; relatedSource?: { definitions: { at: string }[]; callers: { at: string }[] }; label?: string; keys?: string[] }[] = [];
  // By place: a question about more than one place is rejected, and of the places only the holding ones (the second
  // line unless set) hold.
  const byPlace = (question: string) => { const places = question.match(/[ab]\.ts:\d+/gu) ?? []; return places.length === 1 && (options.holdingPlaces ?? ["a.ts:2"]).includes(places[0] ?? "") ? "CONFIRMED" : "REJECTED"; };
  const plannerContexts: { unresolvedPeerOperations: { candidateIds: string[] }[] }[] = [];
  // The constraints each planner call is given.
  const plannerConstraints: { stage: string; constraints: string[] }[] = [];
  const plannerConstraint = (stage: string, user: string): void => { plannerConstraints.push({ stage, constraints: (JSON.parse(user) as { constraints: string[] }).constraints }); };
  // What the staged planner's calls read: the files, and for an expansion the locations and the findings of its issues.
  const plannerReads: { stage: "outline" | "expand"; sourcePaths: string[]; locationIds: string[]; sourceFindingIds: string[] }[] = [];
  const plannerRead = (stage: "outline" | "expand", user: string): void => {
    const read = JSON.parse(user) as { repositoryContext: { ref: string }[]; projectContext: { sourceLocations: { id: string }[] }; canonicalIssues?: { sourceFindingIds: string[] }[] };
    plannerReads.push({ stage, sourcePaths: read.repositoryContext.map(({ ref }) => ref), locationIds: read.projectContext.sourceLocations.map(({ id }) => id), sourceFindingIds: (read.canonicalIssues ?? []).flatMap(({ sourceFindingIds }) => sourceFindingIds) });
  };
  const packedChecks: (readonly [string, string])[][] = [];
  // The answers the planner is told to apply.
  const operatorAnswers: { questionId: string; question: string; answer: string }[] = [];
  // What the other vendor is asked about the plan's questions.
  const answerCheckInputs: { questions: { questionId: string; question: string; options: { label: string; answer: string }[]; dependingTaskIds: string[] }[] }[] = [];
  const criticIssueIds: string[][] = [];
  const critiqueInputs: { tasks: { id: string }[]; validation: { id: string }[] }[] = [];
  const verificationFlight = { now: 0, most: 0 };
  let mergedListedPair: readonly [string, string] | undefined;
  const reviewInputs: { url: string; repair: boolean; input: { round: number; yourEarlierVotes?: { votes: Record<string, { vote: string; citedEvidenceIds: string[] }> } } }[] = [];
  let failVerification = false;
  let failCritic = false;
  let quotaUntil: string | null = null;
  let quotaDiscovery: string | null = null;
  // A call this says is out of its account's allowance is refused as one: an API quota until the time it returns, or
  // with no time given when it returns "". It is handed the call's stage, endpoint and input.
  let quotaWhen: ((asked: { readonly stage: string; readonly url: string }, user: string) => string | null) | undefined;
  let failedPair: string | undefined;
  let failExpansion = false;
  let failRevisionPatch = false;
  let blockDiscovery: (() => void) | undefined;
  const send = async (request: HttpRequest): Promise<HttpResponse> => {
    const body = request.body as { input?: { role: string; content: string }[]; system?: { text: string }[]; messages?: { content: string | { text?: string }[] }[]; systemInstruction?: { parts: { text: string }[] }; contents?: { parts: { text: string }[] }[]; max_tokens?: number; max_output_tokens?: number; generationConfig?: { maxOutputTokens?: number } };
    const ceiling = body.max_tokens ?? body.max_output_tokens ?? body.generationConfig?.maxOutputTokens;
    // Anthropic's system prompt, and its first message when its shared start is marked for the cache, come as text blocks.
    const blocks = (content: string | { text?: string }[] | undefined) => Array.isArray(content) ? content.map(({ text }) => text ?? "").join("") : content;
    let system = body.input?.find(({ role }) => role === "system")?.content ?? blocks(body.system) ?? body.systemInstruction?.parts[0]?.text ?? "";
    let user = body.input?.find(({ role }) => role === "user")?.content ?? blocks(body.messages?.[0]?.content) ?? body.contents?.[0]?.parts[0]?.text ?? "{}";
    let label = "";
    // From production-audit 2.1.0 a discovery unit's locked layer is its system message.
    if (user.startsWith('{"layer":"locked"') || user.startsWith('{"layer":"stable_repository"')) {
      const layers = user.split("\n").map((line) => JSON.parse(line) as { layer: string; value: { instruction?: string; artifacts?: string[] } });
      system = layers.find(({ layer }) => layer === "instruction")?.value.instruction ?? "";
      const framed = layers.flatMap(({ value }) => value.artifacts ?? [])[0] ?? "";
      label = /source_id="([^"]*)"/u.exec(framed)?.[1] ?? "";
      const content = /-->\n([\s\S]*)\n<\/repository_content>$/u.exec(framed)?.[1] ?? "{}";
      user = content.replaceAll("&quot;", '"').replaceAll("&apos;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
    }
    let output: unknown;
    // Each branch records its call before anything it awaits, so this call's record is the next one.
    const at = requests.length;
    if (system.startsWith("Audit the supplied")) {
      requests.push({ stage: "discovery", url: request.url, ...(ceiling === undefined ? {} : { ceiling }) });
      if (blockDiscovery !== undefined) { blockDiscovery(); return new Promise(() => {}); }
      if (quotaDiscovery !== null && request.url.includes(quotaDiscovery)) return { status: 429, headers: {}, body: { error: { code: "insufficient_quota", message: "You exceeded your current quota until 2099-01-01T00:00:00Z" } } };
      const auditorId = /Every sourceFindingId must start with (.+)\/ and be unique/u.exec(system)?.[1];
      const line = options.ambiguousClustering === true ? ids.indexOf(auditorId ?? "") + 1 : 1;
      output = { findings: [{ schemaVersion: 1, sourceFindingId: `${auditorId}/1`, category: options.finding?.category ?? "CORRECTNESS", title: options.placeRisk === true ? `Risk at ${line}` : "Null value", severity: options.placeRisk === true ? line === 1 ? "high" : line === 2 ? "low" : "medium" : options.lowRisk === true ? "low" : options.finding?.severity ?? "high", status: "needs_verification", confidence: 0.5, productionBlocker: options.placeRisk === true && line === 1,
        locations: [{ id: `${auditorId}-L1`, path: "a.ts", startLine: line, endLine: line }], evidence: [{ id: `${auditorId}-E1`, text: "const value = null;", locationIds: [`${auditorId}-L1`] }],
        problem: "Fixture null claim", recommendedFix: "Check null", productionImpact: "", trigger: "", verification: "", dependencies: [], relatedRisks: [] }], truncated: false, unexaminedDueToBudget: [], limitations: [] };
      // Beside the merge, a finding of another kind in the same file that clustering leaves on its own.
      if (options.placeBesideMerge === true && auditorId === "auditor-a") {
        const envelope = output as { findings: Record<string, unknown>[] };
        envelope.findings.push({ ...envelope.findings[0], sourceFindingId: "auditor-a/2", category: "RELIABILITY", title: "Unchecked value", problem: "Fixture unchecked claim", recommendedFix: "Guard reads",
          locations: [{ id: "auditor-a-L4", path: "a.ts", startLine: 4, endLine: 4 }], evidence: [{ id: "auditor-a-E4", text: "const value = null;", locationIds: ["auditor-a-L4"] }] });
      }
      if (manyIssues) {
        const envelope = output as { findings: Record<string, unknown>[] };
        const original = envelope.findings[0];
        envelope.findings = Array.from({ length: options.threeIssues === true ? 3 : 4 }, (_, index) => ({ ...original, severity: options.severities?.[index] ?? original?.["severity"], sourceFindingId: `${auditorId}/${index + 1}`, title: `Null claim ${index}`, recommendedFix: `${index}: ` + "Check guard. ".repeat(options.packedPeerContext === true ? 600 : options.largePeerContext === true ? 750 : 1), locations: [{ id: `${auditorId}-L${index}`, path: "a.ts", startLine: index + 1, endLine: index + 1 }], evidence: [{ id: `${auditorId}-E${index}`, text: "const value = null;", locationIds: [`${auditorId}-L${index}`] }] }));
      }
      if (options.soleFinder !== undefined && options.soleFinder !== auditorId) (output as { findings: unknown[] }).findings = [];
    } else if (system.startsWith("Compare the supplied candidate pair")) {
      requests.push({ stage: "merge-check", url: request.url });
      expect(user).not.toMatch(/auditor-[abc]/u);
      output = { operations: [], findings: [], locations: [] };
      const input = JSON.parse(user) as { round: number; mergeCheckPairs?: (readonly [string, string])[]; candidates: Record<string, { sources?: { findingRef: string; evidence: { id: string }[] }[] }> };
      if (input.mergeCheckPairs !== undefined) packedChecks.push(input.mergeCheckPairs);
      const pair = input.mergeCheckPairs?.[0];
      // One reviewer finds that the first pair listed in its packed check shares a root cause.
      if (options.mergeListedPair === true && pair !== undefined && mergedListedPair === undefined && request.url.includes("auditor-a")) {
        mergedListedPair = pair;
        const sources = pair.flatMap((id) => input.candidates[id]?.sources ?? []);
        output = { operations: [{ operationId: "new:merge", candidateId: "new:merged", authorId: "self", round: input.round, type: "merge", citedEvidenceIds: sources.flatMap(({ evidence }) => evidence.map(({ id }) => id)), sourceCandidateIds: pair,
          candidate: { candidateId: "new:merged", title: "Merged null claim", description: "One shared null source", sourceFindingIds: sources.map(({ findingRef }) => findingRef), severity: "high", blocker: false } }], findings: [], locations: [] };
      }
    } else if (system.startsWith("Classify the relationship")) {
      requests.push({ stage: "clustering", url: request.url });
      expect(user).not.toMatch(/auditor-[abc]/u);
      // Several pairs arrive in one call; one pair keeps the single-decision reply.
      const pairs = (JSON.parse(user) as { pairs?: { pairId: string }[] }).pairs;
      if (pairs === undefined) failedPair ??= user;
      if (options.clusteringFault !== undefined && (pairs !== undefined || failedPair === user)) {
        if (options.clusteringFault === "provider") return { status: 503, headers: {}, body: {} };
        if (options.clusteringFault === "refusal") return { status: 200, headers: {}, body: { output: [{ type: "message", content: [{ type: "refusal", refusal: "cannot comply" }] }] } };
        if (options.clusteringFault === "limit") return { status: 200, headers: {}, body: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output_text: '{"relationship":', usage: { input_tokens: 10, output_tokens: 2000 } } };
        return { status: 200, headers: {}, body: { output_text: "{}", usage: { input_tokens: 10, output_tokens: 20 } } };
      }
      output = pairs === undefined ? { relationship: "same_root_cause", rationale: "Fixture shared null source" } : { decisions: pairs.map(({ pairId }) => ({ pairId, relationship: "same_root_cause", rationale: "Fixture shared null source" })) };
    } else if (system.startsWith("Resolve the supplied")) {
      requests.push({ stage: "conflict", url: request.url });
      expect(user).not.toMatch(/auditor-[abc]/u);
      const input = JSON.parse(user) as { candidates: Record<string, { sources: { evidence: { id: string }[] }[] }> };
      output = { selection: options.conflictResolution ?? "unresolved", evidenceIds: Object.values(input.candidates).flatMap(({ sources }) => sources.flatMap(({ evidence }) => evidence.map(({ id }) => id))), rationale: "Fixture resolution based on supplied source" };
      // One auditor's answer names no supplied proposal, or stops at the output ceiling (the OpenAI Responses shape).
      if (options.conflictFault === "output_limit" && request.url.includes("auditor-a")) return { status: 200, headers: {}, body: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output_text: '{"selection":', usage: { input_tokens: 10, output_tokens: 2_000 } } };
      if (options.conflictFault === "invalid" && request.url.includes("auditor-a")) output = { ...(output as object), selection: "proposal-9" };
    } else if (system.startsWith("Review every")) {
      requests.push({ stage: "review", url: request.url });
      const input = JSON.parse(user) as { round: number; candidates: Record<string, { candidateId: string; sources: { findingRef: string; evidence: { id: string }[] }[] }> };
      // One reviewer's reply to more than one candidate, or to any, stops at the output ceiling (the OpenAI Responses shape).
      if (options.reviewOutputLimit !== undefined && request.url.includes("auditor-a") && Object.keys(input.candidates).length > (options.reviewOutputLimit === "every" ? 0 : 1)) return { status: 200, headers: {}, body: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output_text: '{"operations":', usage: { input_tokens: 10, output_tokens: 2_000 } } };
      expect(user).not.toMatch(/auditor-[abc]/u);
      output = { operations: Object.values(input.candidates).map(({ candidateId, sources }, index) => ({ operationId: `new:vote-${index}`, candidateId, authorId: "self", round: input.round, type: request.url.includes("auditor-b") && options.unanimousReview !== true ? "reject" : "accept", citedEvidenceIds: sources.flatMap(({ evidence }) => evidence.map(({ id }) => id)), reason: "Fixture review of supplied evidence" })), locations: [], findings: [] };
      if (options.singleVote !== undefined) {
        const reply = output as { operations: { type: string }[] };
        reply.operations = request.url.includes("auditor-c") ? reply.operations.map((op) => ({ ...op, type: options.singleVote ?? op.type })) : [];
      }
      if (options.supplements === true && input.round === 1 && request.url.includes("auditor-a")) {
        const reply = output as { operations: unknown[]; locations: unknown[] };
        reply.locations.push({ id: "new:other", path: "b.ts", startLine: 1, endLine: 1 });
        for (const type of ["add_evidence", "add_counter_evidence"]) {
          const id = `new:quote-${type}`;
          reply.operations.push({ type, candidateId: Object.keys(input.candidates)[0], authorId: "self", round: 1,
            operationId: `new:op-${type}`, citedEvidenceIds: [id], evidence: { id, text: "export const other = 1;", locationIds: ["new:other"] } });
        }
      }
      if (options.largePlannerContext === true && input.round === 1 && request.url.includes("auditor-a")) {
        (output as { operations: unknown[] }).operations.push(...Object.values(input.candidates).map(({ candidateId, sources }, index) => ({ operationId: `new:supplement-${index}`, candidateId, authorId: "self", round: 1, type: "supplement_remediation", citedEvidenceIds: sources.flatMap(({ evidence }) => evidence.map(({ id }) => id)), text: `Original detail ${candidateId}: ` + "Preserve guard. ".repeat(1200) })));
      }
      // One reviewer, or two, lower every candidate to low.
      if (options.lowerSeverity !== undefined && input.round === 1 && (request.url.includes("auditor-a") || options.lowerSeverity !== "one" && request.url.includes("auditor-b"))) {
        (output as { operations: unknown[] }).operations.push(...Object.values(input.candidates).map(({ candidateId, sources }, index) => ({ operationId: `new:lower-${index}`, candidateId, authorId: "self", round: 1, type: "change_severity", severity: options.lowerSeverity === "resolved" && request.url.includes("auditor-b") ? "medium" : "low", reason: "Fixture: only a developer path", citedEvidenceIds: sources.flatMap(({ evidence }) => evidence.map(({ id }) => id)) })));
      }
      const repair = JSON.stringify(request.body).includes("PEER_VOTE_CHANGED_WITHOUT_NEW_EVIDENCE");
      reviewInputs.push({ url: request.url, repair, input: JSON.parse(user) as (typeof reviewInputs)[number]["input"] });
      if (options.emptyFirstReview && input.round === 1) output = { ...(output as object), operations: [] };
      // A reviewer that changes its earlier reject to accept on the same evidence.
      if (options.voteFlip !== undefined && request.url.includes("auditor-b") && input.round > 1 && !(repair && options.voteFlip === "repairs")) {
        output = { ...(output as object), operations: (output as { operations: { type: string }[] }).operations.map((operation) => ({ ...operation, type: "accept" })) };
      }
      // A reviewer whose reply always claims another author's authority.
      if (options.invalidReview === true && request.url.includes("auditor-c")) output = { ...(output as object), operations: (output as { operations: { authorId: string }[] }).operations.map((operation) => ({ ...operation, authorId: "auditor-a",
        // A long rejected reply: its repair quotes it, so the repair does not fit beside the source the review carried.
        ...(options.packedReviewSource === true ? { reason: "Fixture review of the \"supplied\" evidence. ".repeat(400) } : {}) })) };
      if ((options.structuralReview === true || options.conflictingReview === true) && input.round === 1 && (request.url.includes("auditor-a") || options.conflictingReview === true && request.url.includes("auditor-b"))) {
        const candidate = Object.values(input.candidates)[0];
        if (candidate === undefined) throw new Error("FIXTURE_CANDIDATE_ABSENT");
        const base = { candidateId: candidate.candidateId, authorId: "self", round: 1, citedEvidenceIds: candidate.sources.flatMap(({ evidence }) => evidence.map(({ id }) => id)) };
        output = { operations: [
          { ...base, operationId: "new:counter", type: "add_counter_evidence", citedEvidenceIds: ["new:counter-evidence"], evidence: { id: "new:counter-evidence", text: "const value = null;", locationIds: ["new:counter-location"] } },
          { ...base, operationId: "new:advice", type: "supplement_verification", text: "Exercise both branches." },
          { ...base, operationId: "new:split", type: "split", reason: "Separate causes", candidates: ["left", "right"].map((name) => ({ candidateId: `new:${name}`, title: name, description: "Separate source-backed claim", sourceFindingIds: candidate.sources.map(({ findingRef }) => findingRef), severity: "high", blocker: false })) },
        ], locations: [{ id: "new:counter-location", path: "a.ts", startLine: 1, endLine: 1 }], findings: [] };
      }
    } else if (system.startsWith("Answer the single")) {
      await options.beforeVerification?.();
      // A checker that, given a window, asks to read on every turn until it is told its tool turns are spent.
      if (options.readsPastLimit === true && user.includes('"window":{') && !JSON.stringify(request.body).includes("TOOL_TURN_LIMIT_REACHED")) {
        requests.push({ stage: "verification-read", url: request.url });
        return { status: 200, headers: {}, body: { stop_reason: "tool_use", content: [{ type: "tool_use", id: `read-${requests.length}`, name: "repo_read_file", input: { path: "a.ts", startLine: 100, endLine: 110 } }], usage: { input_tokens: 10, output_tokens: 20 } } };
      }
      requests.push({ stage: "verification", url: request.url, ...(ceiling === undefined ? {} : { ceiling }) });
      // With a first ceiling that is reached, the failure comes at the raised one: the question stopped, then the run broke.
      if (failVerification && (options.verificationOutputLimit === undefined || (ceiling ?? 0) > 16_000)) return { status: 503, headers: {}, body: {} };
      // The reply stops at the output ceiling (the Anthropic shape), at the first ceiling only or at any.
      if (options.verificationOutputLimit === "always" || options.verificationOutputLimit === "first" && (ceiling ?? 0) <= 16_000) return { status: 200, headers: {}, body: { stop_reason: "max_tokens", content: [{ type: "text", text: '{"outcome":' }], usage: { input_tokens: 10, output_tokens: 2_000 } } };
      const input = JSON.parse(user) as { request: { candidateId: string; question: string; context: { citedContext: { evidenceId: string }[] } }; findings: Record<string, unknown>[]; unresolvedPeerOperations: { candidateIds: string[] }[]; repository: { path: string }[]; relatedSource?: { definitions: { at: string }[]; callers: { at: string }[] } };
      verificationInputs.push({ candidateId: input.request.candidateId, unresolvedPeerOperations: input.unresolvedPeerOperations, sourcePaths: input.repository.map(({ path }) => path), question: input.request.question, findings: input.findings, label, keys: Object.keys(input),
        ...(input.relatedSource === undefined ? {} : { relatedSource: input.relatedSource }) });
      // The answers take a moment, so questions asked side by side are in flight together.
      verificationFlight.now += 1; verificationFlight.most = Math.max(verificationFlight.most, verificationFlight.now);
      await new Promise((resolve) => setTimeout(resolve, 60));
      verificationFlight.now -= 1;
      // An answer that cites evidence the question did not supply is refused.
      const places: readonly string[] = input.request.question.match(/a\.ts:\d+/gu) ?? [];
      // The verifier (auditor-b) rejects; a second opinion comes from the critic's model (auditor-c).
      const outcome = places.length === 1 && places[0] === options.undecidedPlace ? "STILL_NEEDS_VERIFICATION"
        : options.abstainAt !== undefined && places.includes(options.abstainAt) ? "STILL_NEEDS_VERIFICATION"
        : options.severeRejection !== undefined ? request.url.includes("auditor-c") ? options.severeRejection : "REJECTED"
        : options.verificationByPlace === true ? byPlace(input.request.question) : "CONFIRMED";
      // With confidenceByLine the verifier is surer the later the line it was asked about.
      const confidence = options.confidenceByLine === true ? (5 + Number(/a\.ts:(\d+)/u.exec(input.request.question)?.[1] ?? 0)) / 10 : 0.8;
      output = { outcome, evidenceIds: options.invalidVerification === true || (places.length === 1 && places[0] === options.invalidPlace) ? ["evidence-never-supplied"] : input.request.context.citedContext.map(({ evidenceId }) => evidenceId), confidence, reason: `Fixture ${outcome} at ${places.join(", ")}.` };
    } else if (system.startsWith("Answer each of the verification questions")) {
      requests.push({ stage: "verification-group", url: request.url, ...(ceiling === undefined ? {} : { ceiling }) });
      if (options.limitGroup) return { status: 200, headers: {}, body: { stop_reason: "max_tokens", content: [{ type: "text", text: '{"answers":' }], usage: { input_tokens: 10, output_tokens: 2_000 } } };
      const input = JSON.parse(user) as { questions: { unresolvedPeerOperations: { candidateIds: string[] }[]; request: { candidateId: string; question: string; context: { citedContext: { evidenceId: string }[] } }; findings: Record<string, unknown>[] }[]; repository: { path: string }[] };
      for (const { request: question, findings, unresolvedPeerOperations } of input.questions) verificationInputs.push({ candidateId: question.candidateId, unresolvedPeerOperations, sourcePaths: input.repository.map(({ path }) => path), question: question.question, findings, request: question });
      // A group answer that misses its questions is refused until its repairs run out.
      const groupAnswers = input.questions.map(({ request: question }) => {
        const outcome = options.verificationByPlace === true ? byPlace(question.question) : "CONFIRMED";
        return { candidateId: question.candidateId, outcome, evidenceIds: question.context.citedContext.map(({ evidenceId }) => evidenceId), confidence: 0.8, reason: `Fixture group ${outcome} at ${(question.question.match(/a\.ts:\d+/gu) ?? []).join(", ")}.` };
      });
      // A reply that fails its first claim only: left out, given twice, or resting on the second claim's evidence.
      const [firstAnswer, secondAnswer, ...otherAnswers] = groupAnswers;
      const partial = firstAnswer === undefined || secondAnswer === undefined ? groupAnswers
        : options.partialGroupVerification === "missing" ? [secondAnswer, ...otherAnswers]
        : options.partialGroupVerification === "repeated" ? [firstAnswer, { ...firstAnswer, outcome: "REJECTED" }, secondAnswer, ...otherAnswers]
        : options.partialGroupVerification === "foreign_evidence" ? [{ ...firstAnswer, evidenceIds: secondAnswer.evidenceIds }, secondAnswer, ...otherAnswers] : groupAnswers;
      output = options.invalidGroupVerification === true ? { answers: [] } : { answers: partial };
    } else if (system.startsWith("Read the complete accepted issues")) {
      requests.push({ stage: "planner-brief", url: request.url });
      plannerConstraint("planner-brief", user);
      const input = JSON.parse(user) as { canonicalIssues: { candidateId: string; remediationSupplements: string[] }[] };
      expect(input.canonicalIssues.every(({ remediationSupplements }) => remediationSupplements[0]?.includes("Original detail"))).toBe(true);
      output = { issues: input.canonicalIssues.map(({ candidateId }) => ({ issueId: candidateId, summary: "Null source claim with detailed guard constraints", affectedPaths: ["a.ts"], behavioralAssertions: ["Guard null values"], integrationConstraints: ["Preserve existing behavior"], unresolvedQuestions: [] })) };
    } else if (system.startsWith("Produce the single global plan outline")) {
      requests.push({ stage: "planner-outline", url: request.url });
      plannerConstraint("planner-outline", user);
      plannerRead("outline", user);
      const input = JSON.parse(user) as { issueBriefs: PlannerBrief["issues"]; acceptedIssueIds: string[]; premiseReport: unknown };
      const templateTask = planTemplate.tasks[0]; if (templateTask === undefined) throw new Error("FIXTURE_TASK_ABSENT");
      const tasks = input.acceptedIssueIds.map((issueId, index) => ({ ...taskOutline(templateTask), id: `TASK-${index + 1}`, addresses: { ...templateTask.addresses, issues: [issueId] }, dependencies: { dependsOn: index === 0 ? [] : [`TASK-${index}`], blocks: [], conflictsWith: [] } }));
      output = { ...planTemplate, acceptedIssueIds: input.acceptedIssueIds, premiseReport: input.premiseReport, tasks, taskGraph: tasks.slice(1).map(({ id }, index) => ({ from: tasks[index]?.id, to: id })),
        traceability: { ...planTemplate.traceability, issueToValidation: input.acceptedIssueIds.map((issueId) => ({ issueId, validationIds: ["VAL-001"] })) },
        routingRecommendations: tasks.map(({ id, routing }) => ({ taskId: id, capability: routing.capability, effort: routing.effort, reason: routing.reason })),
        unresolvedQuestions: input.issueBriefs.flatMap(({ unresolvedQuestions }) => unresolvedQuestions),
      };
    } else if (system.startsWith("Expand the selected task")) {
      requests.push({ stage: "planner-expand", url: request.url });
      plannerConstraint("planner-expand", user);
      const input = JSON.parse(user) as { selectedTask: PlannerTaskOutline; canonicalIssues: { candidateId: string; remediationSupplements: string[] }[] };
      if (failExpansion && input.selectedTask.id === "TASK-2") return { status: 503, headers: {}, body: {} };
      plannerRead("expand", user);
      expect(input.canonicalIssues).toHaveLength(1);
      expect(input.canonicalIssues[0]?.remediationSupplements[0]).toContain("Original detail");
      output = { task: { ...planTemplate.tasks[0], ...input.selectedTask }, unresolvedQuestions: input.selectedTask.id === "TASK-4" ? [{ id: "Q-1", question: "Integration needs operator decision", blocking: true, blastRadius: "high" }] : [] };
    } else if (system.startsWith("Produce a complete")) {
      requests.push({ stage: "planner", url: request.url });
      plannerConstraint("planner", user);
      const input = JSON.parse(user) as { canonicalIssues: { candidateId: string }[]; premiseReport: unknown };
      plannerContexts.push((JSON.parse(user) as { projectContext: (typeof plannerContexts)[number] }).projectContext);
      const acceptedIssueIds = input.canonicalIssues.map(({ candidateId }) => candidateId);
      const extra = options.issueCritique === undefined ? [] : [{ id: "VAL-002", assertion: "No unchecked null", evidence: ["test null"] }];
      output = { ...planTemplate, acceptedIssueIds, tasks: planTemplate.tasks.map((task) => ({ ...task, addresses: { ...task.addresses, issues: acceptedIssueIds } })),
        validationContract: { ...planTemplate.validationContract, validation: [...planTemplate.validationContract.validation, ...extra] },
        traceability: { ...planTemplate.traceability, issueToValidation: acceptedIssueIds.map((issueId) => ({ issueId, validationIds: ["VAL-001", ...extra.map(entry => entry.id)] })) }, premiseReport: input.premiseReport,
        ...(options.planQuestion === true ? { unresolvedQuestions: [{ id: "Q-null", question: "Throw or default when the value is null?", blocking: true, blastRadius: "high" }] } : {}),
        ...(options.suggestedQuestions === true ? { unresolvedQuestions: SUGGESTED_QUESTIONS } : {}) };
      if (options.outlineOnly) {
        const question = { id: "expansion-TASK-001/not-expanded", question: "How should it be carried out?", blocking: true, blastRadius: "high" };
        const plan = output as ReturnType<typeof planIRSchema.parse>;
        output = { ...plan, unresolvedQuestions: [question], tasks: plan.tasks.map(task => ({
          ...task, filesNotToTouch: [], readFirst: [], context: [`Not expanded: see question ${question.id}.`], invariants: [], outOfScope: [],
          implementationGuidance: [], acceptanceCriteria: [], verification: { preconditions: [], commands: [], checks: [] },
          rollbackPlan: [], escalateIf: [], expectedEvidence: [], estimatedTurns: null,
        })) };
      }
    } else if (system.startsWith("Revise the supplied Plan IR to apply the operator's answers")) {
      requests.push({ stage: "plan-answers", url: request.url });
      const input = JSON.parse(user) as { plan: ReturnType<typeof planIRSchema.parse>; operatorAnswers: { questionId: string; question: string; answer: string }[] };
      operatorAnswers.push(...input.operatorAnswers);
      if (options.suggestedQuestions !== true) expect(input.operatorAnswers).toEqual(options.revisionQuestion === true ? [{ questionId: "Q-revision", question: "Keep the old default for callers that pass no value?", answer: "Keep it." }]
        : options.revisionPatchOutputLimit === true ? expect.arrayContaining([expect.objectContaining({ questionId: expect.stringMatching(/\/not-revised\//u), answer: "Leave the task as it is." })])
        : [{ questionId: "Q-null", question: "Throw or default when the value is null?", answer: "Throw a typed error." }]);
      if (options.answerLimit !== undefined) return { status: 200, headers: {}, body: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output_text: '{"resolutions":', usage: { input_tokens: 10, output_tokens: 2_000 } } };
      // The reply keeps the answered question; the runtime removes it.
      output = { ...input.plan, title: "Answered plan" };
    } else if (system.startsWith("Apply the supplied operator answers")) {
      requests.push({ stage: "answer-patch", url: request.url });
      const input = JSON.parse(user) as { selectedTasks: ReturnType<typeof planIRSchema.parse>["tasks"]; operatorAnswers: { questionId: string; answer: string }[] };
      expect(input.selectedTasks.some(task => task.id === "TASK-003")).toBe(false);
      if (input.operatorAnswers.length > 1 || input.selectedTasks.length > 1 || options.answerLimit === "singleton" && input.operatorAnswers[0]?.questionId === "Q-log") return { status: 200, headers: {}, body: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output_text: '{"resolutions":', usage: { input_tokens: 10, output_tokens: 2_000 } } };
      output = { resolutions: input.operatorAnswers.map(({ questionId, answer }) => ({ critiqueItemId: questionId, resolution: answer })),
        tasks: input.selectedTasks.map(task => ({ ...task, acceptanceCriteria: [...task.acceptanceCriteria, ...input.operatorAnswers.map(entry => entry.answer)] })), retiredTaskIds: [],
        lineage: input.selectedTasks.map(({ id }) => ({ previousTaskId: id, nextTaskIds: [id], rationale: "Applied decision" })),
        addedQuestions: [], addedValidation: [], issueToValidation: [], requirementLinks: [], planAdditions: { implementationStrategy: [], dependencies: [], rolloutConcerns: [], migrationConcerns: [] } };
    } else if (system.startsWith("Revise the selected tasks")) {
      requests.push({ stage: "revision-patch", url: request.url });
      if (failRevisionPatch && requests.filter(({ stage }) => stage === "revision-patch").length === 2) return { status: 503, headers: {}, body: {} };
      // Every revision call stops at the output ceiling (the OpenAI Responses shape), so each item is left open.
      if (options.revisionPatchOutputLimit === true) return { status: 200, headers: {}, body: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output_text: '{"resolutions":', usage: { input_tokens: 10, output_tokens: 2_000 } } };
      const input = JSON.parse(user) as { selectedTasks: ReturnType<typeof planIRSchema.parse>["tasks"]; selectedTaskIds: string[]; critique: { id: string }[] };
      expect(input.selectedTasks.length).toBeGreaterThan(0);
      expect(input.selectedTasks.every(({ implementationGuidance }) => implementationGuidance[0]?.startsWith("Review this implementation detail."))).toBe(true);
      // A part of the plan cannot retitle it; what it adds to the plan marks it revised for the critic.
      output = { resolutions: input.critique.map(({ id }) => ({ critiqueItemId: id, resolution: "Added the required acceptance assertion and retained original implementation detail" })),
        tasks: input.selectedTasks.map((task) => ({ ...task, acceptanceCriteria: [...task.acceptanceCriteria, ...input.critique.map(({ id }) => `Resolved ${id}`)] })), retiredTaskIds: [],
        lineage: input.selectedTaskIds.map((id) => ({ previousTaskId: id, nextTaskIds: [id], rationale: "Same behavioral task with improved acceptance" })),
        addedQuestions: [], addedValidation: [], issueToValidation: [], requirementLinks: [], planAdditions: { implementationStrategy: [], dependencies: [], rolloutConcerns: ["Revised plan"], migrationConcerns: [] } };
    } else if (system.startsWith("Revise the supplied")) {
      requests.push({ stage: "revision", url: request.url });
      const input = JSON.parse(user) as { originalPlan: ReturnType<typeof planIRSchema.parse>; blockingCritique: { id: string }[] };
      // A revision may ask a blocking question of its own; its rollout note keeps the answered plan marked revised.
      const asked = options.revisionQuestion === true ? { unresolvedQuestions: [...input.originalPlan.unresolvedQuestions, { id: "Q-revision", question: "Keep the old default for callers that pass no value?", blocking: true, blastRadius: "high" }],
        rolloutConcerns: [...input.originalPlan.rolloutConcerns, "Revised plan"] } : {};
      output = { plan: { ...input.originalPlan, title: "Revised plan", ...asked,
        ...(options.omitQuestionOnce && requests.filter(request => request.stage === "revision").length === 1 ? { unresolvedQuestions: [] } : {}),
        ...(options.revision === "invalid_traceability" ? { acceptedIssueIds: [] } : {}) }, resolutions: options.revision === "missing_resolution" ? [] : input.blockingCritique.map(({ id }) => ({ critiqueItemId: id, resolution: "Added the requested validation" })) };
    } else if (system.startsWith("Decide whether the supplied blocking critique")) {
      requests.push({ stage: "critique-check", url: request.url });
      const input = JSON.parse(user) as (typeof critiqueInputs)[number];
      critiqueInputs.push(input);
      expect(input.tasks.length).toBeGreaterThan(0);
      output = { verdict: options.critiqueVerdict ?? "HOLDS", reason: "Fixture check of the named task against the source" };
    } else if (system.startsWith("Answer each supplied open question")) {
      requests.push({ stage: "answer-check", url: request.url });
      const input = JSON.parse(user) as (typeof answerCheckInputs)[number];
      answerCheckInputs.push(input);
      if (options.answerCheck === "quota") return { status: 429, headers: {}, body: { error: { code: "insufficient_quota", message: "You exceeded your current quota until 2099-01-01T00:00:00Z" } } };
      // It takes the planner's suggestion for the null value, and answers the logging question its own way.
      const label = (questionId: string, answer: string) => input.questions.find((question) => question.questionId === questionId)?.options.find((option) => option.answer === answer)?.label ?? "none";
      output = { answers: input.questions.map(({ questionId }) => questionId === "Q-null"
        ? { questionId, option: label(questionId, "Throw a typed error."), answer: options.answerCheck === "contradictory" ? "Default to zero." : "Throw a typed error.", reason: "Every caller already catches typed errors.", blastRadius: "low" }
        : { questionId, option: "none", answer: "Log at debug level.", reason: "Warn is too loud for a routine value.", blastRadius: "low" }) };
    } else if (system.startsWith("Critique the plan")) {
      requests.push({ stage: "critic", url: request.url });
      if (failCritic && requests.filter(({ stage }) => stage === "critic").length === 2) return { status: 503, headers: {}, body: {} };
      if (quotaUntil !== null && requests.filter(({ stage }) => stage === "critic").length === 1) return { status: 429, headers: {}, body: { error: { code: "insufficient_quota", message: `You exceeded your current quota until ${quotaUntil}` } } };
      const input = JSON.parse(user) as { plan: { title: string; rolloutConcerns?: string[]; tasks: { id: string }[] }; canonicalIssues: { candidateId: string }[]; reviewScope?: { globalIndex: { tasks: { id: string }[] } } };
      criticIssueIds.push(input.canonicalIssues.map(({ candidateId }) => candidateId));
      const taskId = input.plan.tasks[0]?.id ?? input.reviewScope?.globalIndex.tasks[0]?.id;
      const blocking = options.revision !== undefined && (input.plan.title !== "Revised plan" && !(input.plan.rolloutConcerns ?? []).includes("Revised plan") || options.revision === "still_blocking");
      output = { summary: "Fixture critique", items: options.largeCriticContext === true || blocking ? [{ id: "local-1", category: "weak_verification", blocking, summary: "Fixture mapped feedback", taskIds: options.issueCritique === "linked" || options.issueCritique === "missing" ? [] : [taskId],
        issueIds: options.issueCritique === undefined ? [] : [input.canonicalIssues[0]?.candidateId] }] : [] };
      if (options.fiveBlockers) {
        const critique = output as { items: object[] };
        critique.items = Array.from({ length: 5 }, (_, n) => ({ ...critique.items[0], id: `local-${n + 1}`, summary: `Check validation ${n + 1}` }));
      }
    } else throw new Error("UNKNOWN_FIXTURE_STAGE");
    const asked = requests[at];
    if (options.wrongModeOnce && asked?.stage === "planner" && requests.filter(request => request.stage === "planner").length === 1) output = { ...(output as object), mode: "testing" };
    if (options.shortId !== undefined && asked?.stage === (options.shortId === "restart" ? "planner" : options.shortId)) {
      const attempt = requests.filter(entry => entry.stage === asked.stage).length;
      if (attempt > 1) {
        expect(JSON.stringify(request.body)).toContain("PLAN_TASK_ID_INVALID");
        expect(JSON.stringify(request.body)).toContain("TASK-001");
        expect(JSON.stringify(request.body)).toContain("found TASK-1");
        if (options.shortId === "restart" && attempt === 2) return { status: 503, headers: {}, body: {} };
      }
      output = JSON.parse(JSON.stringify(output).replaceAll("TASK-001", attempt === 1 ? "TASK-1" : "TASK-293")) as unknown;
    }
    const until = asked === undefined ? null : quotaWhen?.(asked, user) ?? null;
    if (until !== null) return { status: 429, headers: {}, body: { error: { code: "insufficient_quota", message: `You exceeded your current quota${until === "" ? "" : ` until ${until}`}` } } };
    const text = JSON.stringify(output);
    const response = request.url.includes("auditor-b") ? { content: [{ type: "text", text }], usage: { input_tokens: 10, output_tokens: 20 } }
      : request.url.includes("auditor-c") ? { candidates: [{ content: { parts: [{ text }] } }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 20 } }
      : { output_text: text, usage: { input_tokens: 10, output_tokens: 20 } };
    return { status: 200, headers: {}, body: response };
  };
  const create = (testSandbox?: TestSandbox, providerOptions: ModelActivityOptions & { readonly factories?: Readonly<Record<string, TransportFactory>> } = {}, build?: string) => new Orchestrator({ repository: directory, stateDirectory: join(directory, ".runs"), providerOptions: { client: { send }, credential: () => "fixture-credential", ...providerOptions }, ...(testSandbox === undefined ? {} : { testSandbox }), ...(build === undefined ? {} : { build }) });
  return { directory, create, config, requests, critiqueInputs, verificationInputs, answerCheckInputs, operatorAnswers, plannerContexts, plannerConstraints, plannerReads, reviewInputs, packedChecks, criticIssueIds, verificationFlight, mergedListedPair: () => mergedListedPair, failRevisionPatch: (value: boolean) => { failRevisionPatch = value; }, failExpansion: (value: boolean) => { failExpansion = value; }, failCritic: (value: boolean) => { failCritic = value; }, quotaCritic: (until: string) => { quotaUntil = until; }, quotaDiscovery: (auditorId: string | null) => { quotaDiscovery = auditorId; }, quotaWhen: (when: typeof quotaWhen) => { quotaWhen = when; }, failVerification: (value: boolean) => { failVerification = value; }, blockDiscovery: (callback: () => void) => { blockDiscovery = callback; } };
}

describe("composed model audits", () => {
  it("does not resolve a disputed claim from a successful test exit alone", async () => {
    const setup = await fixture(); let calls = 0;
    const image = `local/node@sha256:${"a".repeat(64)}`;
    setup.config.verification = { maxModelQuestionsPerRound: 0, execution: { driver: "docker", image, checks: [{ id: "guard", sourcePaths: ["a.ts"], executable: "/bin/node", arguments: ["a.ts"] }] } };
    const sandbox: TestSandbox = { async recover() {}, async run() {
      calls += 1;
      return { driver: "docker", image, checkId: "guard", isolation: "read_only_snapshot_no_network", status: "exited", cleanupCompleted: true, exitCode: 0, stdout: "pass", stderr: "", stopped: null };
    } };
    const core = setup.create(sandbox); const run = await core.run(setup.config);
    expect(calls).toBe(1);
    const artifact = (await core.artifacts(run.runId)).find(({ kind }) => kind === "verification-metrics");
    if (artifact === undefined) throw new Error("METRICS_ABSENT");
    expect(JSON.parse((await core.artifact(run.runId, artifact.artifactId) as { content: string }).content)).toMatchObject({ modelCalls: 0, resolvedDisputes: 0 });
  });
  it("publishes executed checks and reuses them after a failed model verification", async () => {
    const setup = await fixture(); let calls = 0;
    const image = `local/node@sha256:${"a".repeat(64)}`;
    setup.config.verification["execution"] = { driver: "docker", image, maximumRuns: 1, checks: [{ id: "guard", sourcePaths: ["a.ts"], executable: "/bin/node", arguments: ["a.ts"] }] };
    const sandbox: TestSandbox = { async recover() { throw new Error("UNEXPECTED_RECOVERY"); }, async run() {
      calls += 1;
      return { driver: "docker", image, checkId: "guard", isolation: "read_only_snapshot_no_network", status: "exited", cleanupCompleted: true, exitCode: 0, stdout: "fixture test output", stderr: "", stopped: null };
    } };
    setup.failVerification(true);
    const core = setup.create(sandbox); const run = await core.run(setup.config);
    expect(run.state).toBe("FAILED"); expect(calls).toBe(1);
    setup.failVerification(false);
    const resumed = setup.create(sandbox); await resumed.resume(run.runId);
    expect((await resumed.wait(run.runId)).state).toBe("COMPLETED"); expect(calls).toBe(1);
    const artifacts = await resumed.artifacts(run.runId);
    const checks = artifacts.find(({ kind }) => kind.startsWith("verification-checks-"));
    if (checks === undefined) throw new Error("CHECKS_ABSENT");
    expect(JSON.parse((await resumed.artifact(run.runId, checks.artifactId) as { content: string }).content)).toMatchObject({ records: [{ state: "completed", result: { stdout: "fixture test output" } }] });
    const prompts = await Promise.all(artifacts.filter(({ kind }) => kind.startsWith("compiled-prompt-")).map(({ artifactId }) => resumed.artifact(run.runId, artifactId)));
    expect(prompts.some((artifact) => (artifact as { content: string }).content.includes("fixture test output"))).toBe(true);
  });
  it("closes a run's transports once the run settles, when it fails and when its resume completes", async () => {
    // A CLI transport keeps a session for its next tool turn and sweeps it only inside a later call, which a
    // settled run never makes.
    const setup = await fixture(); const closed: string[] = [];
    const factories = Object.fromEntries(Object.entries(BUILTIN_TRANSPORT_FACTORIES).map(([id, factory]): [string, TransportFactory] => [id,
      (configuration, options) => Object.assign(factory(configuration, options), { async close() { closed.push(configuration.endpoint); } })]));
    const endpoints = ["https://auditor-a.example/v1", "https://auditor-b.example/v1", "https://auditor-c.example/v1"];
    const failing = setup.create(undefined, { factories, client: { async send() { return { status: 503, headers: {}, body: {} }; } } });
    const failed = await failing.run(setup.config);
    expect(failed.state).toBe("FAILED");
    await vi.waitFor(() => { expect([...closed].sort()).toEqual(endpoints); });
    closed.length = 0;
    const resumed = setup.create(undefined, { factories }); await resumed.resume(failed.runId);
    expect((await resumed.wait(failed.runId)).state).toBe("COMPLETED");
    await vi.waitFor(() => { expect([...closed].sort()).toEqual(endpoints); });
  });
  it.each(["resolved", "still_blocking"] as const)("resumes oversized planner revisions and rechecks every critique claim: %s", async (revision) => {
    const { create, config, requests, failRevisionPatch } = await fixture({ largeCriticContext: true, revision });
    (config.workflow["modelExecution"] as { review?: object }).review = { recheckRevisedPlan: true, criticPairChecks: true };
    failRevisionPatch(true);
    const initial = create(); const run = await initial.run(config);
    const events = []; for await (const event of initial.events(run.runId)) events.push(event);
    expect(run.state, JSON.stringify(events.at(-1))).toBe("FAILED");
    expect(requests.filter(({ stage }) => stage === "revision-patch"), JSON.stringify(events)).toHaveLength(2);
    failRevisionPatch(false);
    const resumed = create(); await resumed.resume(run.runId);
    const result = await resumed.wait(run.runId);
    const resumedEvents = []; for await (const event of resumed.events(run.runId)) resumedEvents.push(event);
    expect(result.state, JSON.stringify(resumedEvents.at(-1))).toBe("COMPLETED");
    const artifacts = await resumed.artifacts(run.runId);
    const read = async (kind: string) => {
      const descriptor = artifacts.find((artifact) => artifact.kind === kind); if (descriptor === undefined) throw new Error(`ARTIFACT_ABSENT:${kind}`);
      return JSON.parse((await resumed.artifact(run.runId, descriptor.artifactId) as { content: string }).content);
    };
    const original = await read("critic-initial-feedback") as { items: { id: string }[] };
    const revised = await read("plan-revision") as { revisionCalls: number; resolutions: { critiqueItemId: string }[]; plan: ReturnType<typeof planIRSchema.parse> };
    expect(revised.revisionCalls).toBe(1);
    expect(revised.resolutions.map(({ critiqueItemId }) => critiqueItemId)).toEqual(original.items.map(({ id }) => id));
    // Items on the same tasks share a call; the call that failed before the resume is one more.
    const patches = await read("planner-revision-patches") as { critiqueItemIds: string[] }[];
    expect(patches.flatMap(({ critiqueItemIds }) => critiqueItemIds).sort()).toEqual(original.items.map(({ id }) => id).sort());
    expect(requests.filter(({ stage }) => stage === "revision-patch")).toHaveLength(patches.length + 1);
    expect(requests.filter(({ stage }) => stage === "revision")).toHaveLength(0);
    expect(revised.plan.tasks).toHaveLength(4);
    expect(revised.plan.tasks.every(({ implementationGuidance }) => implementationGuidance[0]?.startsWith("Review this implementation detail."))).toBe(true);
    const batches = await read("critic-revision-context-batches") as { kind: string; recordIds: string[] }[];
    const primary = batches.filter(({ kind }) => kind === "review").flatMap(({ recordIds }) => recordIds);
    expect(primary.filter((id) => id.startsWith("revision:")).sort()).toEqual(original.items.map(({ id }) => `revision:${id}`).sort());
    for (const { id } of original.items) for (const task of revised.plan.tasks) expect(batches.some(({ recordIds }) => recordIds.includes(`revision:${id}`) && recordIds.includes(`task:${task.id}`))).toBe(true);
    expect((await resumed.gate(run.runId)).reasons.includes("blocking_critic_feedback")).toBe(revision === "still_blocking");
  }); // package limit (90 s): ~32 s per case alone, over 60 s under full-suite load

  it("gives a task expansion the files and the locations of its own task and issues", async () => {
    // Observed live (P20 pilot): each of 31 expansions read the whole outline, the locations of all 52 issues and every file that fitted.
    const { create, config, plannerReads } = await fixture({ largePlannerContext: true, secondFile: true });
    const run = await create().run(config);
    expect(run.state).toBe("COMPLETED");
    const outline = plannerReads.filter(({ stage }) => stage === "outline"); const expansions = plannerReads.filter(({ stage }) => stage === "expand");
    expect(outline).toHaveLength(1); expect(expansions).toHaveLength(4);
    // The outline reads every file as far as it fits, b.ts among them, and where every issue points.
    expect(outline[0]?.sourcePaths).toContain("b.ts");
    for (const read of expansions) {
      // No issue cites b.ts. An expansion reads the file its issue cites and the locations of that issue's findings.
      expect(read.sourcePaths).toEqual(["a.ts"]);
      expect(read.locationIds.length).toBeGreaterThan(0); expect(read.locationIds.length).toBeLessThan(outline[0]?.locationIds.length ?? 0);
      expect(read.locationIds.every((id) => read.sourceFindingIds.some((sourceId) => id.startsWith(`${sourceId}/`)))).toBe(true);
    }
  });

  it("tells every planner call that the audit only read the code and that the plan is for an agent that will change it", async () => {
    // Observed live: told only "audit_mode_is_read_only", plan sections asked whether their tasks could write (two
    // blocking questions in each nextra plan; one of veritra's asked for "a separate write-enabled execution phase").
    const stages = new Set<string>();
    for (const options of [{}, { largePlannerContext: true }]) {
      const { create, config, plannerConstraints } = await fixture(options);
      expect((await create().run(config)).state).toBe("COMPLETED");
      for (const { stage, constraints } of plannerConstraints) {
        stages.add(stage);
        expect(constraints, stage).not.toContain("audit_mode_is_read_only");
        expect(constraints.join(" "), stage).toMatch(/only read the repository/u);
        expect(constraints.join(" "), stage).toMatch(/a coding agent that will change the code/u);
      }
    }
    expect([...stages].sort()).toEqual(["planner", "planner-brief", "planner-expand", "planner-outline"]);
  });

  it("plans oversized accepted issues using one global outline and resumes completed expansions", async () => {
    const { create, config, requests, failExpansion } = await fixture({ largePlannerContext: true });
    failExpansion(true);
    const initial = create(); const run = await initial.run(config);
    const events = []; for await (const event of initial.events(run.runId)) events.push(event);
    expect(run.state, JSON.stringify(events.at(-1))).toBe("FAILED");
    expect(requests.filter(({ stage }) => stage === "planner-outline")).toHaveLength(1);
    expect(requests.filter(({ stage }) => stage === "planner-expand")).toHaveLength(2);
    const briefCount = requests.filter(({ stage }) => stage === "planner-brief").length;
    expect(briefCount).toBeGreaterThan(1);
    failExpansion(false);
    const resumed = create(); await resumed.resume(run.runId);
    const result = await resumed.wait(run.runId);
    const resumedEvents = []; for await (const event of resumed.events(run.runId)) resumedEvents.push(event);
    expect(result.state, JSON.stringify(resumedEvents.at(-1))).toBe("COMPLETED");
    expect(requests.filter(({ stage }) => stage === "planner-brief")).toHaveLength(briefCount);
    expect(requests.filter(({ stage }) => stage === "planner-outline")).toHaveLength(1);
    expect(requests.filter(({ stage }) => stage === "planner-expand")).toHaveLength(5);
    expect(requests.filter(({ stage }) => stage === "planner")).toHaveLength(0);
    expect(requests.some(({ stage }) => stage === "critic")).toBe(true);
    const descriptor = (await resumed.artifacts(run.runId)).find(({ kind }) => kind === "plan-ir");
    if (descriptor === undefined) throw new Error("PLAN_ABSENT");
    const plan = planIRSchema.parse(JSON.parse((await resumed.artifact(run.runId, descriptor.artifactId) as { content: string }).content));
    expect(plan.acceptedIssueIds).toHaveLength(4); expect(plan.tasks).toHaveLength(4); expect(plan.taskGraph).toHaveLength(3);
    expect(plan.unresolvedQuestions).toMatchObject([{ id: "expansion-TASK-4/Q-1", blocking: true }]);
    expect((await resumed.gate(run.runId)).reasons).toContain("blocking_plan_questions");
    expect((await resumed.modelTraces(run.runId)).filter(({ nodeId }) => nodeId === "planner").every(({ modelId }) => modelId === "planner-model")).toBe(true);
    const artifacts = await resumed.artifacts(run.runId);
    const countArtifact = artifacts.find(({ kind }) => kind === "planner-result");
    if (countArtifact === undefined) throw new Error("PLANNER_RESULT_ABSENT");
    expect(JSON.parse((await resumed.artifact(run.runId, countArtifact.artifactId) as { content: string }).content)).toEqual({ logicalModelCalls: briefCount + 5 });
    for (const artifact of artifacts.filter(({ kind }) => kind.startsWith("model-context-"))) {
      const context = JSON.parse((await resumed.artifact(run.runId, artifact.artifactId) as { content: string }).content) as { activityId: string; estimatedTokens: number; maximumEstimatedTokens: number };
      expect(context.estimatedTokens).toBeLessThanOrEqual(context.maximumEstimatedTokens);
    }
  });

  it("reports the same token-weighted cache rate in the run and comparison views", async () => {
    const { create, config } = await fixture();
    const orchestrator = create();
    const run = await orchestrator.run(config);
    const core = controlPlaneCore(orchestrator);
    const [trace] = await orchestrator.modelTraces(run.runId);
    if (!trace) throw new Error("MISSING_TRACE");
    const source = vi.spyOn(orchestrator, "modelTraces");
    for (const [small, large, reads, expected] of [[100, 9900, 0, 0.01], [100, 9900, null, null], [0, 0, 0, null]] as const) {
      source.mockResolvedValue([
        { ...trace, tokenUsage: { inputTokens: small, cacheReadTokens: small, outputTokens: 0, cacheWriteTokens: 0 }, cacheHitRate: small ? 1 : null },
        { ...trace, activityId: "second", tokenUsage: { inputTokens: large, cacheReadTokens: reads, outputTokens: 0, cacheWriteTokens: 0 }, cacheHitRate: large && reads !== null ? 0 : null },
      ]);
      const metrics = await core.evaluation.metrics(run.runId);
      expect(metrics.cacheHitRate).toBe(expected);
      const side = { protocolIdentity: metrics.rows[0]?.protocolIdentity, runIds: [run.runId] };
      expect(await core.evaluation.compare({ a: side, b: side })).toMatchObject({
        comparable: true, sides: [side, side].map(() => ({ rows: [{ cacheHitRate: expected }] })),
      });
    }
  });

  it("reports recorded model activity without inventing ground-truth scores or cost", async () => {
    const { create, config, requests } = await fixture();
    const orchestrator = create(); const run = await orchestrator.run(config);
    expect(run.state).toBe("COMPLETED");
    const core = controlPlaneCore(orchestrator);
    const metrics = await core.evaluation.metrics(run.runId);
    expect(metrics.denominator).toEqual({ activityCount: requests.length, auditorCount: 0, groundTruthAvailable: false });
    expect(metrics.rows.length).toBeGreaterThan(3);
    expect(metrics.rows.every(({ protocolIdentity, harnessIdentity }) => protocolIdentity !== undefined && harnessIdentity !== undefined)).toBe(true);
    expect(metrics.totalCostUsd).toBeNull(); expect(metrics.consensusPrecision).toBeNull();
    expect(metrics.inputTokens).toBe(requests.length * 10);
    expect(metrics.outputTokens).toBe(requests.length * 20);
    expect(metrics.verificationResolutionRate).toBe(1);
    const browser = controlPlaneCore(create()).traces;
    const traces = await browser.list(run.runId, { limit: 100 });
    expect(traces.total).toBe(requests.length);
    expect(traces.facets.modelIds).toEqual(["auditor-a", "auditor-b", "auditor-c"]);
    for (const { traceId, trace } of traces.entries) {
      expect(await browser.detail(run.runId, traceId)).toEqual({ traceId, trace });
      const input = await browser.artifact(run.runId, traceId, "input-0");
      expect(JSON.parse(input.content)).toMatchObject({ activityId: trace.activityId });
      const output = await browser.artifact(run.runId, traceId, "output");
      expect(JSON.parse(output.content)).toHaveProperty("value");
    }
    const identity = metrics.rows[0]?.protocolIdentity;
    if (identity === undefined) throw new Error("MISSING_PROTOCOL_IDENTITY");
    expect(await core.evaluation.compare({ a: { protocolIdentity: identity, runIds: [run.runId] }, b: { protocolIdentity: identity, runIds: [run.runId] } })).toMatchObject({ comparable: true });
    await expect(core.evaluation.compare({ a: { protocolIdentity: identity }, b: { protocolIdentity: "different" } })).rejects.toThrow("CROSS_PROTOCOL_COMPARISON_REFUSED");
    expect(await core.evaluation.compare({ a: { protocolIdentity: "missing", runIds: [run.runId] }, b: { protocolIdentity: "missing", runIds: [run.runId] } })).toMatchObject({ comparable: false, error: "NO_MATCHING_PROVIDER_ACTIVITY" });
  });

  it.each(["resolved", "still_blocking"] as const)("revises blocking critique once and independently checks the result: %s", async (revision) => {
    const { create, config, requests, failCritic } = await fixture({ revision });
    (config.workflow["modelExecution"] as { review?: object }).review = { recheckRevisedPlan: true };
    failCritic(true);
    const core = create(); const result = await core.run(config);
    expect(result.state).toBe("FAILED");
    expect(requests.filter(({ stage }) => stage === "revision")).toHaveLength(1);
    failCritic(false);
    const resumed = create(); await resumed.resume(result.runId);
    expect((await resumed.wait(result.runId)).state).toBe("COMPLETED");
    expect(requests.filter(({ stage }) => stage === "revision")).toHaveLength(1);
    expect(requests.filter(({ stage }) => stage === "critic")).toHaveLength(3);
    const gate = await resumed.gate(result.runId);
    expect(gate.reasons.includes("blocking_critic_feedback")).toBe(revision === "still_blocking");
    const descriptor = (await resumed.artifacts(result.runId)).find(({ kind }) => kind === "plan-ir");
    if (descriptor === undefined) throw new Error("PLAN_ABSENT");
    expect(JSON.parse((await resumed.artifact(result.runId, descriptor.artifactId) as { content: string }).content).title).toBe("Revised plan");
  });

  it("pauses on a used-up usage allowance instead of failing, and the run helper resumes it after the reset", async () => {
    // Observed live: the Codex five-hour window ran out at the critic and failed a run whose audit and plan were done.
    // The critic is optional since November 2026 and the run goes on without it (below); the plan is not, so the
    // run pauses when the planner's allowance is out.
    const { create, config, requests, quotaWhen } = await fixture();
    // The reset is already past, so the helper resumes the run at once.
    const until = new Date(Date.now() - 120_000).toISOString();
    let refused = false;
    quotaWhen(({ stage }) => { if (refused || !stage.startsWith("planner")) return null; refused = true; return until; });
    const core = create(); const helper = new RunHelper({ orchestrator: core }); await helper.start(); onTestFinished(() => { helper.stop(); });
    const result = await core.run(config);
    expect(result.state).toBe("SUSPENDED_RATE_LIMIT");
    expect((await core.overview(result.runId)).reason).toMatch(/^ProviderUsageLimitError: .*insufficient_quota/u);
    await vi.waitFor(async () => { expect((await core.status(result.runId)).state).toBe("COMPLETED"); }, { timeout: 15_000, interval: 100 });
    expect(requests.filter(({ stage }) => stage.startsWith("planner")).length).toBeGreaterThan(1);
  });

  it("has a finder met by its subscription's limit wait in place for the reset while the others find, and the run never pauses", async () => {
    // Observed live (a real-project audit, November 21, 2026): Sol met Codex's five-hour limit seven minutes before its
    // reset. The limit failed Sol's discovery, the run paused only once Opus's discovery had ended, two hours later,
    // and Sol sat idle all that time.
    const { create, config, requests } = await fixture();
    const execution = config.workflow["modelExecution"] as { endpoints: Record<string, unknown>[] };
    // auditor-a reaches its model through a stand-in for Codex here, a subscription CLI the fixture answers for as for its API.
    execution.endpoints[0] = { id: "auditor-a", providerId: "openai", transport: "fixture-cli", endpoint: "cli://fixture", auth: "subscription_login" };
    const profile = config.models["auditor-a"]; if (profile === undefined) throw new Error("FIXTURE_PROFILE_ABSENT");
    config.models["auditor-a"] = { ...profile, transport: "fixture-cli" };
    const clock = new FakeWaitClock(Date.now());
    let refused = 0;
    const codex: TransportFactory = (_configuration, options) => {
      const api = BUILTIN_TRANSPORT_FACTORIES["openai-responses"]?.({ endpoint: "https://auditor-a.example/v1", apiKeyEnv: "FIXTURE_KEY" }, options);
      if (api === undefined) throw new Error("FIXTURE_TRANSPORT_ABSENT");
      return { id: "fixture-cli", send: async (request: TransportRequest, signal: AbortSignal) => {
        // Its first call meets the limit, which resets in seven minutes.
        refused += 1;
        if (refused === 1) throw new TransportError("QUOTA", `CLI_USAGE_LIMIT_REACHED: the Codex CLI subscription's usage allowance is exhausted until ${new Date(clock.now() + 7 * 60_000).toISOString()}`, false, 7 * 60_000);
        return await api.send(request, signal);
      } };
    };
    const core = create(undefined, { factories: { "fixture-cli": codex }, waitClock: clock });
    const running = core.run(config);
    await vi.waitFor(() => { expect(clock.pending.length).toBeGreaterThan(0); }, { timeout: 15_000, interval: 20 });
    // While auditor-a waits, the other finders' discovery is sent and answered; the run waits for auditor-a's before
    // it reviews, and does not pause.
    const finders = () => new Set(requests.filter(({ stage }) => stage === "discovery").map(({ url }) => /auditor-[a-c]/u.exec(url)?.[0]));
    await vi.waitFor(() => { expect(finders()).toEqual(new Set(["auditor-b", "auditor-c"])); }, { timeout: 15_000, interval: 20 });
    const [runId] = await core.runIds(); if (runId === undefined) throw new Error("RUN_ABSENT");
    expect((await core.status(runId)).state).toBe("DISCOVERY_RUNNING");
    expect(requests.filter(({ stage }) => stage === "review")).toEqual([]);
    clock.advance(8 * 60_000);
    const result = await running;
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.slice(-3))).toBe("COMPLETED");
    expect(events.filter((event) => event.t === "run_transition" && event.state.startsWith("SUSPENDED"))).toEqual([]);
    expect(events.filter(({ t }) => t === "model_waiting" || t === "model_wait_ended")).toMatchObject([{ t: "model_waiting", profile: "auditor-a" }, { t: "model_wait_ended", profile: "auditor-a", outcome: "went_on" }]);
    expect(events.filter(({ t }) => t === "optional_step_limited" || t === "model_route_switched")).toEqual([]);
    expect(finders()).toEqual(new Set(["auditor-a", "auditor-b", "auditor-c"]));
  });

  it("goes on without the plan critic whose allowance is out, the gate saying the plan went unreviewed", async () => {
    // The owner's rule (November 2026): an optional step never holds the run on another vendor's usage window.
    const { create, config, requests, quotaCritic } = await fixture();
    quotaCritic("2099-01-01T00:00:00Z");
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.slice(-3))).toBe("COMPLETED");
    // Asked once, refused, and not asked again; the plan stands without its review.
    expect(requests.filter(({ stage }) => stage === "critic")).toHaveLength(1);
    expect(requests.filter(({ stage }) => stage === "revision" || stage === "critique-check")).toEqual([]);
    const read = async <T>(kind: string) => { const descriptor = (await core.artifacts(result.runId)).find((artifact) => artifact.kind === kind); return JSON.parse((await core.artifact(result.runId, descriptor?.artifactId ?? "") as { content: string }).content) as T; };
    const why = "auditor-c (auditor-c, google) limited until 2099-01-01T00:00:00.000Z";
    expect(await read("critic-result")).toMatchObject({ status: "skipped", degradedReviewCoverage: true, unavailable: why });
    expect(await read("critic-feedback")).toEqual({ summary: `critic skipped: ${why}`, items: [] });
    expect((await core.gate(result.runId)).reasons).toContain("degraded_critic_coverage");
    expect(events.filter(({ t }) => t === "optional_step_limited")).toMatchObject([{ step: "critic", from: "auditor-c", to: null, resetsAt: "2099-01-01T00:00:00.000Z", detail: why }]);
  });

  it("retries finder exclusion on the same pipeline after a failed context save", async () => {
    const { directory, create, config, quotaDiscovery } = await fixture();
    const execution = config.workflow["modelExecution"] as { roles: Record<string, string> };
    execution.roles = { ...execution.roles, critic: "auditor-a" };
    quotaDiscovery("auditor-c");
    const save = vi.spyOn(RunStore.prototype, "replaceContext").mockRejectedValueOnce(new Error("context locked"));
    const exclude = vi.spyOn(ModelHarness.prototype, "leaveOut");
    const original = ModelAuditPipeline.prototype.discover;
    let excludedBeforeRetry: number | undefined;
    const discovery = vi.spyOn(ModelAuditPipeline.prototype, "discover").mockImplementation(async function (this: ModelAuditPipeline, id, signal) {
      try { return await original.call(this, id, signal); }
      catch (error) {
        if (id !== "auditor-c" || !(error instanceof Error) || error.message !== "context locked") throw error;
        excludedBeforeRetry = exclude.mock.calls.length;
        return original.call(this, id, signal);
      }
    });
    onTestFinished(() => { discovery.mockRestore(); exclude.mockRestore(); save.mockRestore(); });
    const result = await create().run(config);
    expect(result.state).toBe("COMPLETED");
    expect(save).toHaveBeenCalledTimes(2);
    expect(excludedBeforeRetry).toBe(0);
    expect(exclude).toHaveBeenCalledExactlyOnceWith("auditor-c");
    expect((await new RunStore(join(directory, ".runs", "runs"), result.runId).loadContext()).leftOutFinders).toEqual(["auditor-c"]);
  });

  it("goes on without a finder whose allowance is out for days, its unanswered units gaps made without a call", async () => {
    // Observed live (November 11, 2026): Antigravity's Gemini allowance ran out for 72 hours with 5 units answered.
    // A finder the run can do without (two others stay, and it holds no role) is left out once its allowance is out
    // for longer than the run waits. The plan's allowance is out too here, so the run pauses later and is resumed.
    const { directory, create, config, requests, quotaDiscovery, quotaWhen } = await fixture();
    const execution = config.workflow["modelExecution"] as { roles: Record<string, string> };
    execution.roles = { ...execution.roles, critic: "auditor-a" };
    quotaDiscovery("auditor-c");
    quotaWhen(({ stage }) => stage.startsWith("planner") ? "2099-01-01T00:00:00Z" : null);
    const core = create(); const result = await core.run(config);
    expect(result.state).toBe("SUSPENDED_RATE_LIMIT");
    const asked = requests.filter(({ stage, url }) => stage === "discovery" && url.includes("auditor-c")).length;
    expect(asked).toBeGreaterThan(0);
    // It is left out in the run's context, as a resume's leaveOut leaves one out, so it stays out on a resume.
    const context = JSON.parse(await readFile(join(directory, ".runs", "runs", result.runId, "context.json"), "utf8")) as { leftOutFinders?: string[] };
    expect(context.leftOutFinders).toEqual(["auditor-c"]);
    quotaWhen(undefined);
    await core.resume(result.runId);
    const finished = await core.wait(result.runId); const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(finished.state, JSON.stringify(events.slice(-3))).toBe("COMPLETED");
    // Gemini is asked nothing more: not for discovery, and not to review the others' findings.
    expect(requests.filter(({ url }) => url.includes("auditor-c"))).toHaveLength(asked);
    const read = async <T>(kind: string) => { const descriptor = (await core.artifacts(result.runId)).find((artifact) => artifact.kind === kind); return JSON.parse((await core.artifact(result.runId, descriptor?.artifactId ?? "") as { content: string }).content) as T; };
    expect(JSON.stringify(await read("discovery-validation-auditor-c"))).toContain("provider_failed");
    expect(events.filter(({ t }) => t === "optional_step_limited")).toMatchObject([{ step: "finder", from: "auditor-c", to: null, resetsAt: "2099-01-01T00:00:00.000Z" }]);
  });

  /** Gives auditor-a, a finder the run needs, a subscription CLI whose discovery `gate` holds; it is answered as its API is. */
  const gatedFinder = (config: RunConfig, gate: () => Promise<void>): Readonly<Record<string, TransportFactory>> => {
    const execution = config.workflow["modelExecution"] as { endpoints: Record<string, unknown>[] };
    execution.endpoints[0] = { id: "auditor-a", providerId: "openai", transport: "fixture-cli", endpoint: "cli://fixture", auth: "subscription_login" };
    const profile = config.models["auditor-a"]; if (profile === undefined) throw new Error("FIXTURE_PROFILE_ABSENT");
    config.models["auditor-a"] = { ...profile, transport: "fixture-cli" };
    return { "fixture-cli": (_configuration, options) => {
      const api = BUILTIN_TRANSPORT_FACTORIES["openai-responses"]?.({ endpoint: "https://auditor-a.example/v1", apiKeyEnv: "FIXTURE_KEY" }, options);
      if (api === undefined) throw new Error("FIXTURE_TRANSPORT_ABSENT");
      return { id: "fixture-cli", send: async (request: TransportRequest, signal: AbortSignal) => { await gate(); return await api.send(request, signal); } };
    } };
  };

  it("goes back to a finder it can do without once its allowance resets, when another finder is still at work", async () => {
    // Observed live (an audit of arbitra itself, December 25, 2026): Gemini's limit, due to reset in five hours, left it out for
    // good with 13 of 124 units answered, while another finder's own limits kept finding open far longer than that.
    const { directory, create, config, requests, quotaWhen } = await fixture();
    const execution = config.workflow["modelExecution"] as { roles: Record<string, string> };
    execution.roles = { ...execution.roles, critic: "auditor-a" };
    const clock = new FakeWaitClock(Date.now()); const reset = clock.now() + 5 * 60 * 60_000;
    let open = (): void => undefined; const opened = new Promise<void>((resolve) => { open = resolve; });
    const factories = gatedFinder(config, () => opened);
    quotaWhen(({ stage, url }) => stage === "discovery" && url.includes("auditor-c") && clock.now() < reset ? new Date(reset).toISOString() : null);
    const core = create(undefined, { factories, waitClock: clock });
    const running = core.run(config);
    const asked = () => requests.filter(({ stage, url }) => stage === "discovery" && url.includes("auditor-c")).length;
    // The hourly look and the wait itself: a clock moved with only the first pending would leave the second asleep.
    await vi.waitFor(() => { expect(clock.pending.length).toBeGreaterThanOrEqual(2); }, { timeout: 15_000, interval: 20 });
    expect(asked()).toBe(1);
    clock.advance(5 * 60 * 60_000 + 2 * 60_000);
    await vi.waitFor(() => { expect(asked()).toBe(2); }, { timeout: 15_000, interval: 20 });
    open();
    const result = await running; const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.slice(-3))).toBe("COMPLETED");
    expect(events.filter(({ t }) => t === "optional_step_limited")).toEqual([]);
    expect(events.filter(({ t }) => t === "model_waiting" || t === "model_wait_ended")).toMatchObject([{ t: "model_waiting", profile: "auditor-c" }, { t: "model_wait_ended", profile: "auditor-c", outcome: "went_on" }]);
    // Its unit is answered and nothing of it is a gap; it reviews the others' findings too.
    const read = async <T>(kind: string) => { const descriptor = (await core.artifacts(result.runId)).find((artifact) => artifact.kind === kind); return JSON.parse((await core.artifact(result.runId, descriptor?.artifactId ?? "") as { content: string }).content) as T; };
    expect(await read<unknown[]>("findings-auditor-c")).toHaveLength(1);
    expect(JSON.stringify(await read("discovery-validation-auditor-c"))).not.toContain("provider_failed");
    expect((JSON.parse(await readFile(join(directory, ".runs", "runs", result.runId, "context.json"), "utf8")) as { leftOutFinders?: string[] }).leftOutFinders).toBeUndefined();
  });

  it("asks a finder it can do without again after a pause that another finder's limit made", async () => {
    const { directory, create, config, requests, quotaWhen } = await fixture();
    const execution = config.workflow["modelExecution"] as { roles: Record<string, string> };
    execution.roles = { ...execution.roles, critic: "auditor-a" };
    // auditor-b, which the run needs, is out until 2098, and auditor-c until 2099: the pause is auditor-b's.
    quotaWhen(({ stage, url }) => stage !== "discovery" ? null : url.includes("auditor-b") ? "2098-01-01T00:00:00Z" : url.includes("auditor-c") ? "2099-01-01T00:00:00Z" : null);
    const core = create(undefined, { waitClock: new FakeWaitClock(Date.now()) }); const result = await core.run(config);
    expect(result.state).toBe("SUSPENDED_RATE_LIMIT");
    const reason = (await core.overview(result.runId)).reason;
    expect(reason).toContain("2098-01-01"); expect(reason).not.toContain("2099-01-01");
    const context = async () => JSON.parse(await readFile(join(directory, ".runs", "runs", result.runId, "context.json"), "utf8")) as { leftOutFinders?: string[] };
    expect((await context()).leftOutFinders).toBeUndefined();
    quotaWhen(undefined);
    const before = requests.length;
    await core.resume(result.runId);
    const finished = await core.wait(result.runId); const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(finished.state, JSON.stringify(events.slice(-3))).toBe("COMPLETED");
    expect(requests.slice(before).filter(({ stage, url }) => stage === "discovery" && url.includes("auditor-c"))).toHaveLength(1);
    expect(events.filter(({ t }) => t === "optional_step_limited")).toEqual([]);
  });

  it("leaves out a finder a resume names, but not one the run needs, nor all but one", async () => {
    // A finder whose allowance runs out after its discovery (here while it reviews the others' findings) holds the run
    // as a core step does; the operator may leave out one that holds no role.
    const { directory, create, config, requests, quotaWhen } = await fixture();
    const execution = config.workflow["modelExecution"] as { roles: Record<string, string> };
    execution.roles = { ...execution.roles, critic: "auditor-a" };
    quotaWhen(({ stage, url }) => stage === "review" && url.includes("auditor-c") ? "2099-01-01T00:00:00Z" : null);
    const core = create(); const result = await core.run(config);
    expect(result.state).toBe("SUSPENDED_RATE_LIMIT");
    // A finder the run needs after discovery, or one that is not the run's, cannot be left out, nor can all but one.
    await expect(core.resume(result.runId, { leaveOut: ["auditor-b"] })).rejects.toThrow("LEAVE_OUT_HOLDS_ROLE: auditor-b is the run's verifier");
    await expect(core.resume(result.runId, { leaveOut: ["auditor-z"] })).rejects.toThrow("LEAVE_OUT_UNKNOWN_FINDER");
    await expect(core.resume(result.runId, { leaveOut: ["auditor-b", "auditor-c"] })).rejects.toThrow("LEAVE_OUT_TOO_MANY");
    const asked = requests.filter(({ url }) => url.includes("auditor-c")).length;
    await core.resume(result.runId, { leaveOut: ["auditor-c"] });
    const finished = await core.wait(result.runId); const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(finished.state, JSON.stringify(events.slice(-3))).toBe("COMPLETED");
    // Gemini is asked nothing more: its answered discovery stands, and the others review the findings.
    expect(requests.filter(({ url }) => url.includes("auditor-c"))).toHaveLength(asked);
    // It stays left out, should the run be resumed again.
    const context = JSON.parse(await readFile(join(directory, ".runs", "runs", result.runId, "context.json"), "utf8")) as { leftOutFinders?: string[] };
    expect(context.leftOutFinders).toEqual(["auditor-c"]);
  });

  it("hands a profile's work to its fallback when its account runs out mid-stage, and the run goes on to its plan", async () => {
    // Observed live (memoria, November 10–11, 2026): the API credit ran out, and the run could go on only by a resume
    // made by hand that gave the plan to the same model through the owner's subscription.
    const { create, config, requests, quotaDiscovery } = await fixture();
    const execution = config.workflow["modelExecution"] as { endpoints: Record<string, unknown>[]; modelEndpoints: Record<string, string>; fallbacks?: Record<string, string> };
    const gemini = config.models["auditor-c"]; if (gemini === undefined) throw new Error("FIXTURE_PROFILE_ABSENT");
    config.models["auditor-c-backup"] = gemini;
    execution.endpoints.push({ id: "auditor-c-backup", providerId: "google", transport: "gemini-native", endpoint: "https://auditor-c-backup.example/v1", apiKeyEnvVar: "FIXTURE_KEY" });
    execution.modelEndpoints["auditor-c-backup"] = "auditor-c-backup";
    execution.fallbacks = { "auditor-c": "auditor-c-backup" };
    quotaDiscovery("auditor-c.example");
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.slice(-3))).toBe("COMPLETED");
    expect(events.filter(({ t }) => t === "model_route_switched")).toMatchObject([{ from: "auditor-c", to: "auditor-c-backup", reason: "credit_out", spentUsd: null }]);
    // The refused call was sent again to the fallback, and every later call of the profile went there.
    const refused = requests.filter(({ url }) => url.includes("auditor-c.example"));
    expect(refused).toHaveLength(1);
    const first = requests.findIndex(({ url }) => url.includes("auditor-c-backup"));
    expect(requests.filter(({ stage, url }) => stage === "discovery" && url.includes("auditor-c-backup")).length).toBeGreaterThan(0);
    expect(requests.findIndex(({ url }) => url.includes("auditor-c.example"))).toBeLessThan(first);
    expect(requests.filter(({ stage }) => stage !== "discovery").some(({ url }) => url.includes("auditor-c-backup"))).toBe(true);
  });

  it("pauses at an API profile's dollar cap when it has no fallback, saying why, and goes on when a resume raises the cap", async () => {
    const { create, config } = await fixture();
    const claude = config.models["auditor-b"]; if (claude === undefined) throw new Error("FIXTURE_PROFILE_ABSENT");
    // Priced as Opus 5.5: each fixture answer (10 tokens in, 20 out) costs $0.00044, so the first one meets the cap.
    claude.modelId = "claude-opus-5-5";
    (config.workflow["modelExecution"] as Record<string, unknown>)["maximumCostUsd"] = { "auditor-b": 0.0001 };
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state).toBe("SUSPENDED_BUDGET");
    expect(events.filter(({ t }) => t === "model_route_switched")).toMatchObject([{ from: "auditor-b", to: null, reason: "cost_cap", spentUsd: 0 }]);
    const paused = events.filter(({ t }) => t === "run_transition").at(-1) as { reason?: string } | undefined;
    expect(paused?.reason).toMatch(/MODEL_COST_CAP_REACHED:auditor-b: auditor-b has spent \$0\.00 of its \$0\.00 cap and has no fallback/u);
    await expect(core.resume(result.runId, { maximumCostUsd: { "auditor-b": -1 } })).rejects.toThrow("INVALID_COST_CAP");
    await core.resume(result.runId, { maximumCostUsd: { "auditor-b": 100 } });
    const finished = await core.wait(result.runId);
    const after = []; for await (const event of core.events(result.runId)) after.push(event);
    expect(finished.state, JSON.stringify(after.slice(-3))).toBe("COMPLETED");
    expect(after.filter(({ t }) => t === "model_route_switched").map((event) => (event as { reason: string }).reason)).toEqual(["cost_cap", "reset"]);
  });

  it("stops verifying issues below the plan's scope when a resume asks, and only for a run that has one", async () => {
    // Observed live (memoria, November 11, 2026): low issues were put to an API-billed verifier the plan would not use.
    const unscoped = await fixture();
    unscoped.quotaDiscovery("auditor-c");
    const failed = await unscoped.create().run(unscoped.config);
    expect(failed.state).toBe("SUSPENDED_RATE_LIMIT");
    await expect(unscoped.create().resume(failed.runId, { skipBelowPlanScope: true })).rejects.toThrow("RUN_HAS_NO_PLAN_SCOPE");
    const { directory, create, config, quotaDiscovery } = await fixture();
    const execution = config.workflow["modelExecution"] as Record<string, unknown>;
    const scoped = runConfigSchema.parse({ ...config, workflow: { ...config.workflow, modelExecution: { ...execution, planScope: { minimumSeverity: "medium" } } } });
    quotaDiscovery("auditor-c");
    const core = create(); const result = await core.run(scoped);
    expect(result.state).toBe("SUSPENDED_RATE_LIMIT");
    quotaDiscovery(null);
    await core.resume(result.runId, { skipBelowPlanScope: true });
    expect((await core.wait(result.runId)).state).toBe("COMPLETED");
    const context = JSON.parse(await readFile(join(directory, ".runs", "runs", result.runId, "context.json"), "utf8")) as { modelConfiguration: RunConfig };
    expect(context.modelConfiguration.verification["belowPlanScope"]).toBe("skip");
  });

  it("gives a stage not yet started to a profile a resume adds, keeping every recorded answer", async () => {
    // Observed live (memoria, November 11, 2026): the API credit ran out before the plan, and the owner's Claude
    // subscription had room for it.
    const { create, config, requests, quotaDiscovery } = await fixture();
    quotaDiscovery("auditor-c");
    const core = create(); const result = await core.run(config);
    expect(result.state).toBe("SUSPENDED_RATE_LIMIT");
    const profile = config.models["auditor-b"];
    await expect(core.resume(result.runId, { reassign: { roles: { planner: "auditor-a" }, models: { "auditor-a": profile } } })).rejects.toThrow("REASSIGN_REPLACES_PROFILE");
    await expect(core.resume(result.runId, { reassign: { roles: { planner: "planner-b" }, models: { "planner-b": profile } } })).rejects.toThrow("REASSIGN_ENDPOINT_REQUIRED:planner-b");
    quotaDiscovery(null);
    const discovered = requests.filter(({ stage, url }) => stage === "discovery" && !url.includes("auditor-c")).length;
    await core.resume(result.runId, { reassign: { roles: { planner: "planner-b" }, models: { "planner-b": profile }, modelEndpoints: { "planner-b": "auditor-b" } } });
    const finished = await core.wait(result.runId); const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(finished.state, JSON.stringify(events.slice(-3))).toBe("COMPLETED");
    // The other finders' discovery is not asked again, and the plan is made through the profile the resume added.
    expect(requests.filter(({ stage, url }) => stage === "discovery" && !url.includes("auditor-c"))).toHaveLength(discovered);
    const planned = requests.filter(({ stage }) => stage === "planner" || stage.startsWith("planner-"));
    expect(planned.length).toBeGreaterThan(0);
    expect(planned.every(({ url }) => url.includes("auditor-b"))).toBe(true);
  });

  it("goes on to a fallback a resume adds in the middle of a stage, keeping every recorded answer", async () => {
    // Observed live (a Feature run, December 2, 2026): the planner's subscription ran out for the week between two parts
    // of its plan, while API credit for the same model had room.
    const { create, config, requests, quotaWhen } = await fixture();
    const until = new Date(Date.now() + 7 * 24 * 3_600_000).toISOString();
    quotaWhen(({ stage, url }) => stage.startsWith("planner") && url.includes("auditor-a.example") ? until : null);
    const core = create(); const result = await core.run(config);
    expect(result.state).toBe("SUSPENDED_RATE_LIMIT");
    const profile = config.models["auditor-b"];
    const asked = requests.length;
    // A profile already in the run, a fallback to a profile with no endpoint, or none named: refused, and nothing is changed.
    await expect(core.resume(result.runId, { addFallbacks: { fallbacks: { "auditor-a": "auditor-b" }, models: { "auditor-b": profile } } })).rejects.toThrow("FALLBACK_REPLACES: auditor-b");
    await expect(core.resume(result.runId, { addFallbacks: { fallbacks: { "auditor-a": "planner-b" }, models: { "planner-b": profile } } })).rejects.toThrow(/INVALID_FALLBACK: .*Fallback model has no endpoint binding/u);
    await expect(core.resume(result.runId, { addFallbacks: { fallbacks: { "auditor-a": "auditor-b" } } })).resolves.toBeDefined();
    await core.wait(result.runId);
    await expect(core.resume(result.runId, { addFallbacks: { fallbacks: { "auditor-a": "auditor-c" } } })).rejects.toThrow(/FALLBACK_REPLACES: auditor-a|RUN_NOT_RESUMABLE/u);
    const finished = await core.wait(result.runId); const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(finished.state, JSON.stringify(events.slice(-3))).toBe("COMPLETED");
    // Nothing answered before the pause is asked again. The first plan call after it is refused once more, as the pause
    // recorded no switch, and it and every later one go to the fallback.
    expect(requests.slice(asked).filter(({ stage }) => !stage.startsWith("planner") && !stage.startsWith("critic"))).toEqual([]);
    expect(events.filter(({ t }) => t === "model_route_switched")).toMatchObject([{ from: "auditor-a", to: "auditor-b" }]);
    const planned = requests.slice(asked).filter(({ stage }) => stage.startsWith("planner"));
    expect(planned.filter(({ url }) => url.includes("auditor-a.example"))).toHaveLength(1);
    expect(planned.findIndex(({ url }) => url.includes("auditor-a.example"))).toBe(0);
    expect(planned.length).toBeGreaterThan(1);
  });

  it("keeps the profile of a stage that has started when a resume would give its role away", async () => {
    const { create, config, quotaWhen } = await fixture();
    const until = new Date(Date.now() + 3_600_000).toISOString();
    quotaWhen(({ stage }) => stage.startsWith("planner") ? until : null);
    const core = create(); const result = await core.run(config);
    expect(result.state).toBe("SUSPENDED_RATE_LIMIT");
    await expect(core.resume(result.runId, { reassign: { roles: { critic: "critic-a" }, models: { "critic-a": config.models["auditor-a"] }, modelEndpoints: { "critic-a": "auditor-a" } } }))
      .rejects.toThrow(/REASSIGN_STAGE_STARTED: secondOpinion \(verification\), critic \(planner\)/u);
  });

  it("waits for answers to blocking plan questions, then applies them with one planner call", async () => {
    // Observed live: an Audit plan correctly left "throw or clamp?" open and failed its gate, with no way to answer it.
    const { directory, create, config, requests } = await fixture({ planQuestion: true });
    const interactive = { ...config, workflow: { ...config.workflow, checkpoints: { mode: "interactive" } } };
    const core = create(); const result = await core.run(interactive);
    expect(result.state).toBe("BLOCKED");
    const status = await core.status(result.runId);
    const pending = status.checkpoints.find((checkpoint) => checkpoint.kind === "plan-questions");
    if (pending?.kind !== "plan-questions") throw new Error("PLAN_QUESTIONS_CHECKPOINT_ABSENT");
    expect(pending).toMatchObject({ checkpointId: "plan-questions", status: "pending", questions: [{ id: "Q-null", blastRadius: "high" }], check: { status: "nothing_to_check" } });
    // The planner suggested no answer, so another model has nothing to compare, and is not asked.
    expect(pending.questions[0]?.acceptable).toBeUndefined();
    expect(requests.filter(({ stage }) => stage === "answer-check")).toHaveLength(0);
    expect((await core.gate(result.runId)).reasons).toEqual(expect.arrayContaining(["checkpoint_pending:plan-questions", "blocking_plan_questions"]));
    // The run list counts the unanswered questions as the run's one pending decision.
    const listed = async () => (await core.listRuns()).find(({ runId }) => runId === result.runId);
    expect(await listed()).toMatchObject({ state: "BLOCKED", pendingDecisions: 1, gate: null });
    // Observed live: a stage's work lands as artifacts between state changes, and "last activity" stayed at the run's start.
    const later = new Date(Date.parse((await listed())?.updatedAt ?? "") + 60_000);
    await utimes(join(directory, ".runs", "runs", result.runId, "artifacts.jsonl"), later, later);
    expect((await listed())?.updatedAt).toBe(later.toISOString());
    await expect(core.respondCheckpoint(result.runId, "plan-questions", { version: pending.version, answers: [{ questionId: "Q-other", answer: "Clamp." }] })).rejects.toThrow("PLAN_QUESTION_ANSWERS_INVALID");
    await expect(core.respondCheckpoint(result.runId, "plan-questions", { version: "0".repeat(64), answers: [{ questionId: "Q-null", answer: "Clamp." }] })).rejects.toThrow("STALE_CHECKPOINT");
    // The CLI reads the answers from a file: respond-checkpoint <run> plan-questions <version> answers.json
    const answersDirectory = await mkdtemp(join(tmpdir(), "arbitra-plan-answers-")); directories.push(answersDirectory);
    await writeFile(join(answersDirectory, "answers.json"), JSON.stringify({ answers: [{ questionId: "Q-null", answer: "Throw a typed error." }] }), "utf8");
    const answered = await orchestratorCore(core).respondCheckpoint(result.runId, "plan-questions", pending.version, join(answersDirectory, "answers.json"));
    expect(answered.value).toMatchObject({ accepted: true, checkpoint: { status: "answered" } });
    // The answers are a create-once record that touches none of the files the list cache watches.
    expect(await listed()).toMatchObject({ state: "BLOCKED", pendingDecisions: 0 });
    await expect(core.respondCheckpoint(result.runId, "plan-questions", { version: pending.version, answers: [{ questionId: "Q-null", answer: "Clamp." }] })).rejects.toThrow("CHECKPOINT_ALREADY_DECIDED");
    const planned = requests.filter(({ stage }) => stage === "planner").length;
    const resumed = create(); await resumed.resume(result.runId);
    expect((await resumed.wait(result.runId)).state).toBe("COMPLETED");
    // The stored planner activities replayed; exactly one new call applied the answers.
    expect(requests.filter(({ stage }) => stage === "planner")).toHaveLength(planned);
    expect(requests.filter(({ stage }) => stage === "plan-answers")).toHaveLength(1);
    const read = async (kind: string) => {
      const descriptor = (await resumed.artifacts(result.runId)).find((entry) => entry.kind === kind);
      if (descriptor === undefined) throw new Error(`ARTIFACT_ABSENT:${kind}`);
      return JSON.parse((await resumed.artifact(result.runId, descriptor.artifactId) as { content: string }).content) as Record<string, unknown>;
    };
    expect(await read("plan-ir")).toMatchObject({ title: "Answered plan", unresolvedQuestions: [] });
    expect(await read("plan-question-resolutions")).toMatchObject({ rounds: [{ version: pending.version, activityId: `planner/answers/${pending.version}`, answeredBy: "operator", answers: [{ questionId: "Q-null", answer: "Throw a typed error." }] }] });
    const gate = await resumed.gate(result.runId);
    expect(gate.reasons).not.toContain("blocking_plan_questions");
    expect(gate.reasons).not.toContain("checkpoint_pending:plan-questions");
  });

  it.each(["fresh", "recorded", "singleton"] as const)("applies saved answers by question and task after a %s output limit", async answerLimit => {
    const { create, config, directory, requests } = await fixture({ suggestedQuestions: true, answerLimit });
    const core = create();
    const { runId } = await core.run({ ...config, workflow: { ...config.workflow, checkpoints: { mode: "interactive" }, answerCheck: false } });
    const pending = (await core.status(runId)).checkpoints.find(entry => entry.kind === "plan-questions");
    if (pending?.kind !== "plan-questions") throw new Error("PLAN_QUESTIONS_CHECKPOINT_ABSENT");
    const store = new RunStore(join(directory, ".runs", "runs"), runId);
    const read = async () => {
      const artifact = (await core.artifacts(runId)).find(entry => entry.kind === "plan-ir");
      return planIRSchema.parse(JSON.parse((await core.artifact(runId, artifact?.artifactId ?? "") as { content: string }).content));
    };
    const before = await read();
    await core.respondCheckpoint(runId, "plan-questions", { version: pending.version, answers: [{ questionId: "Q-null", answer: "Throw." }, { questionId: "Q-log", answer: "Use Log.ts." }] });
    if (answerLimit === "recorded") {
      const activityId = `planner/answers/${pending.version}`;
      await store.publish(outputLimitKind(activityId), { activityId, turnActivityId: activityId, maximumOutputTokens: 16000 }, activityId);
      expect((await core.artifacts(runId)).map(entry => entry.kind)).toContain(outputLimitKind(activityId));
    }
    const resumed = create(); await resumed.resume(runId);
    expect((await resumed.wait(runId)).state).toBe(answerLimit === "singleton" ? "BLOCKED" : "COMPLETED");
    expect(requests.filter(entry => entry.stage === "plan-answers")).toHaveLength(answerLimit === "recorded" ? 0 : 1);
    const after = await read();
    expect(after.tasks[2]).toEqual(before.tasks[2]);
    for (const task of after.tasks.slice(0, 2)) {
      expect(task.acceptanceCriteria).toContain("Throw.");
      if (answerLimit !== "singleton") expect(task.acceptanceCriteria).toContain("Use Log.ts.");
    }
    expect(after.unresolvedQuestions.filter(q => !q.blocking)).toEqual(before.unresolvedQuestions.filter(q => !q.blocking));
    const blocking = after.unresolvedQuestions.filter(q => q.blocking);
    if (answerLimit === "singleton") expect(blocking).toMatchObject([{ id: "Q-log", blocking: true, question: expect.stringContaining("Use Log.ts.") }]);
    else {
      expect(blocking).toEqual([]);
      const count = requests.length;
      await expect(create().resume(runId)).rejects.toThrow("RUN_NOT_RESUMABLE");
      expect(requests).toHaveLength(count);
    }
  });

  it("suggests an answer to each question, has another vendor answer the blocking ones on its own, and takes together only those both answered alike", async () => {
    const { create, config, requests, answerCheckInputs, operatorAnswers } = await fixture({ suggestedQuestions: true, answerCheck: "answers" });
    const interactive = { ...config, workflow: { ...config.workflow, checkpoints: { mode: "interactive" } } };
    const core = create(); const result = await core.run(interactive);
    expect(result.state).toBe("BLOCKED");
    // One call, before anyone is asked, to a model of another vendor than the planner's (OpenAI's): not the critic, which
    // is Gemini and so never answers the plan's questions unless the run names it, but the verifier's (Anthropic's).
    expect(requests.filter(({ stage }) => stage === "answer-check").map(({ url }) => url)).toEqual([expect.stringContaining("auditor-b")]);
    // It sees the answers the planner weighed in alphabetical order under letters, and not which it recommends or why.
    expect(answerCheckInputs[0]?.questions.map(({ questionId, options }) => [questionId, options])).toEqual([
      ["Q-null", [{ label: "A", answer: "Default to zero." }, { label: "B", answer: "Throw a typed error." }]],
      ["Q-log", [{ label: "A", answer: "Do not log it." }, { label: "B", answer: "Log at warn level." }]]]);
    expect(JSON.stringify(answerCheckInputs[0])).not.toMatch(/Callers already handle typed errors|blastRadius|Q-name/u);
    const pending = (await core.status(result.runId)).checkpoints.find((checkpoint) => checkpoint.kind === "plan-questions");
    if (pending?.kind !== "plan-questions") throw new Error("PLAN_QUESTIONS_CHECKPOINT_ABSENT");
    expect(pending).toMatchObject({ check: { status: "answered", profile: "auditor-b" }, questions: [
      { id: "Q-null", suggestion: { answer: "Throw a typed error.", reason: "Callers already handle typed errors." }, choices: ["Throw a typed error.", "Default to zero."], check: { agrees: true, choice: 0, blastRadius: "low" }, acceptable: true },
      { id: "Q-log", choices: ["Log at warn level.", "Do not log it.", "Log at debug level."], check: { agrees: false, choice: 2, answer: "Log at debug level.", reason: "Warn is too loud for a routine value." }, acceptable: false }] });
    // Accepting every suggestion takes only the question both models answered alike; the other is answered one by one.
    await expect(core.respondCheckpoint(result.runId, "plan-questions", { version: pending.version, answers: [], acceptSuggested: true })).rejects.toThrow(/unanswered: Q-log \(accept all suggested takes only/u);
    await expect(core.respondCheckpoint(result.runId, "plan-questions", { version: pending.version, answers: [{ questionId: "Q-log", choice: 3 }], acceptSuggested: true })).rejects.toThrow("PLAN_QUESTION_CHOICE_INVALID");
    await expect(core.respondCheckpoint(result.runId, "plan-questions", { version: pending.version, answers: [] })).rejects.toThrow("PLAN_QUESTION_ANSWERS_INVALID");
    // The CLI's answers file takes the same shape.
    const answersDirectory = await mkdtemp(join(tmpdir(), "arbitra-plan-answers-")); directories.push(answersDirectory);
    await writeFile(join(answersDirectory, "answers.json"), JSON.stringify({ acceptSuggested: true, answers: [{ questionId: "Q-log", choice: 2 }] }), "utf8");
    await orchestratorCore(core).respondCheckpoint(result.runId, "plan-questions", pending.version, join(answersDirectory, "answers.json"));
    const resumed = create(); await resumed.resume(result.runId);
    expect((await resumed.wait(result.runId)).state).toBe("COMPLETED");
    // The check is read from its record on resume; the planner is told only the answers.
    expect(requests.filter(({ stage }) => stage === "answer-check")).toHaveLength(1);
    expect(operatorAnswers).toEqual([{ questionId: "Q-null", question: "Throw or default when the value is null?", answer: "Throw a typed error." }, { questionId: "Q-log", question: "Log the rejected value?", answer: "Log at debug level." }]);
    expect(requests.filter(({ stage }) => stage === "plan-answers")).toHaveLength(1);
    const read = async (kind: string) => {
      const descriptor = (await resumed.artifacts(result.runId)).find((entry) => entry.kind === kind);
      if (descriptor === undefined) throw new Error(`ARTIFACT_ABSENT:${kind}`);
      return JSON.parse((await resumed.artifact(result.runId, descriptor.artifactId) as { content: string }).content) as Record<string, unknown>;
    };
    expect(await read("plan-question-resolutions")).toMatchObject({ rounds: [{ version: pending.version, answers: [
      { questionId: "Q-null", answer: "Throw a typed error.", how: "as_suggested", together: true, blastRadius: "medium", suggestion: { answer: "Throw a typed error." }, check: { agrees: true } },
      { questionId: "Q-log", answer: "Log at debug level.", how: "chosen_otherwise", blastRadius: "low", check: { agrees: false } }] }] });
    expect(await read("plan-ir")).toMatchObject({ unresolvedQuestions: [{ id: "Q-name", blocking: false, suggestion: { answer: "NullValueError" } }] });
  });

  it("skips a persistently contradictory answer check without making questions bulk acceptable", async () => {
    const { create, config, requests } = await fixture({ suggestedQuestions: true, answerCheck: "contradictory" });
    (config.workflow["modelExecution"] as { maximumOutputRepairs: number }).maximumOutputRepairs = 1;
    const core = create();
    const result = await core.run({ ...config, workflow: { ...config.workflow, checkpoints: { mode: "interactive" } } });
    expect(result.state).toBe("BLOCKED");
    const pending = (await core.status(result.runId)).checkpoints.find(checkpoint => checkpoint.kind === "plan-questions");
    if (pending?.kind !== "plan-questions") throw new Error("PLAN_QUESTIONS_CHECKPOINT_ABSENT");
    expect(pending.check).toMatchObject({ status: "skipped" });
    expect(pending.questions.map(({ acceptable }) => acceptable)).toEqual([false, false]);
    expect(requests.filter(({ stage }) => stage === "answer-check").length).toBeGreaterThan(1);
  });

  it.each([["the run switches the check off", "off"], ["the answer checker it names is of the planner's vendor", "no_other_vendor"]] as const)("asks no other model when %s, and takes no answer together", async (_, status) => {
    const { create, config, requests, operatorAnswers } = await fixture({ suggestedQuestions: true, answerCheck: "answers" });
    if (status === "no_other_vendor") (config.workflow["modelExecution"] as { roles: Record<string, string> }).roles["answerChecker"] = "auditor-a";
    const interactive = { ...config, workflow: { ...config.workflow, checkpoints: { mode: "interactive" }, ...(status === "off" ? { answerCheck: false } : {}) } };
    const core = create(); const result = await core.run(interactive);
    expect(result.state).toBe("BLOCKED");
    expect(requests.filter(({ stage }) => stage === "answer-check")).toHaveLength(0);
    const pending = (await core.status(result.runId)).checkpoints.find((checkpoint) => checkpoint.kind === "plan-questions");
    if (pending?.kind !== "plan-questions") throw new Error("PLAN_QUESTIONS_CHECKPOINT_ABSENT");
    expect(pending.check).toEqual({ status });
    expect(pending.questions.map(({ acceptable }) => acceptable)).toEqual([false, false]);
    // Each is answered one by one: written out, or as one of the planner's answers (written word for word counts as chosen).
    await expect(core.respondCheckpoint(result.runId, "plan-questions", { version: pending.version, answers: [{ questionId: "Q-null", choice: 0 }], acceptSuggested: true })).rejects.toThrow(/unanswered: Q-log/u);
    await core.respondCheckpoint(result.runId, "plan-questions", { version: pending.version, answers: [{ questionId: "Q-null", answer: "Default to zero, and warn." }, { questionId: "Q-log", answer: "  do not LOG it. " }] });
    const resumed = create(); await resumed.resume(result.runId);
    expect((await resumed.wait(result.runId)).state).toBe("COMPLETED");
    expect(operatorAnswers.map(({ answer }) => answer)).toEqual(["Default to zero, and warn.", "do not LOG it."]);
    const descriptor = (await resumed.artifacts(result.runId)).find(({ kind }) => kind === "plan-question-resolutions");
    const rounds = JSON.parse((await resumed.artifact(result.runId, descriptor?.artifactId ?? "") as { content: string }).content) as { rounds: { answers: Record<string, unknown>[] }[] };
    expect(rounds.rounds[0]?.answers).toMatchObject([{ questionId: "Q-null", how: "written" }, { questionId: "Q-log", answer: "do not LOG it.", how: "written" }]);
    expect(rounds.rounds[0]?.answers.some((answer) => "together" in answer || "check" in answer)).toBe(false);
  });

  it("goes on without the other model's answers when its vendor is out, and says why", async () => {
    // Automatic mode: no one answers during the run, so the final plan's questions are checked before its handoff.
    const { create, config, requests } = await fixture({ suggestedQuestions: true, answerCheck: "quota" });
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.slice(-3))).toBe("COMPLETED");
    expect(requests.filter(({ stage }) => stage === "answer-check")).toHaveLength(1);
    const artifacts = await core.artifacts(result.runId);
    const descriptor = artifacts.find(({ kind }) => kind.startsWith("answer-check-"));
    const check = JSON.parse((await core.artifact(result.runId, descriptor?.artifactId ?? "") as { content: string }).content) as { status: string; profile: string; reason: string };
    expect(check).toMatchObject({ status: "skipped", profile: "auditor-b" });
    expect(check.reason).toMatch(/quota/u);
    expect((await core.gate(result.runId)).reasons).toContain("blocking_plan_questions");
    // The handoff was rendered from the final plan all the same.
    expect(artifacts.some(({ kind }) => kind === "implementation")).toBe(true);
  });

  it.each([false, true])("waits for answers to the blocking questions a critic's revision asks, before any recheck reads the plan (recheck: %s)", async (recheck) => {
    // A revision asks blocking questions of its own: about an item it could not revise, or a decision a fix needs.
    const { create, config, requests } = await fixture({ revision: "resolved", revisionQuestion: true });
    if (recheck) (config.workflow["modelExecution"] as { review?: object }).review = { recheckRevisedPlan: true };
    const interactive = { ...config, workflow: { ...config.workflow, checkpoints: { mode: "interactive" } } };
    const core = create(); const result = await core.run(interactive);
    expect(result.state).toBe("BLOCKED");
    const pending = (await core.status(result.runId)).checkpoints.find((checkpoint) => checkpoint.kind === "plan-questions");
    if (pending?.kind !== "plan-questions") throw new Error("PLAN_QUESTIONS_CHECKPOINT_ABSENT");
    expect(pending).toMatchObject({ status: "pending", questions: [{ id: "Q-revision", blastRadius: "high" }] });
    await core.respondCheckpoint(result.runId, "plan-questions", { version: pending.version, answers: [{ questionId: "Q-revision", answer: "Keep it." }] });
    const resumed = create(); await resumed.resume(result.runId);
    expect((await resumed.wait(result.runId)).state).toBe("COMPLETED");
    // The critic, its check and the revision replayed; one new call applied the answer, and a recheck read the answered plan.
    expect(requests.filter(({ stage }) => stage === "revision")).toHaveLength(1);
    expect(requests.filter(({ stage }) => stage === "plan-answers")).toHaveLength(1);
    expect(requests.filter(({ stage }) => stage === "critic")).toHaveLength(recheck ? 2 : 1);
    const read = async (kind: string) => {
      const descriptor = (await resumed.artifacts(result.runId)).find((entry) => entry.kind === kind);
      if (descriptor === undefined) throw new Error(`ARTIFACT_ABSENT:${kind}`);
      return JSON.parse((await resumed.artifact(result.runId, descriptor.artifactId) as { content: string }).content) as Record<string, unknown>;
    };
    const plan = await read("plan-ir") as { title: string; unresolvedQuestions: { id: string; blocking: boolean }[] };
    expect(plan.title).toBe("Answered plan");
    expect(plan.unresolvedQuestions.filter(({ id, blocking }) => blocking || id === "Q-revision")).toEqual([]);
    expect(await read("plan-revision-question-resolutions")).toMatchObject({ rounds: [{ version: pending.version, answeredBy: "operator", answers: [{ questionId: "Q-revision", answer: "Keep it." }] }] });
    const gate = await resumed.gate(result.runId);
    expect(gate.reasons).not.toContain("blocking_plan_questions");
    expect(gate.reasons).not.toContain("blocking_critic_feedback");
  });

  it.each([false, true])("holds the gate on a critique item the revision could not revise until the operator answers its question (answered: %s)", async (answered) => {
    // Each item's revision call stops at the output ceiling: the plan keeps its tasks and asks how to resolve the item.
    const { create, config, requests } = await fixture({ largeCriticContext: true, revision: "resolved", revisionPatchOutputLimit: true });
    const run = answered ? { ...config, workflow: { ...config.workflow, checkpoints: { mode: "interactive" } } } : config;
    const core = create(); const result = await core.run(run); let state: string = result.state;
    if (answered) {
      expect(state).toBe("BLOCKED");
      const pending = (await core.status(result.runId)).checkpoints.find((checkpoint) => checkpoint.kind === "plan-questions");
      if (pending?.kind !== "plan-questions") throw new Error("PLAN_QUESTIONS_CHECKPOINT_ABSENT");
      expect(pending.questions.length).toBeGreaterThan(0);
      expect(pending.questions.every(({ id }) => /^revision-[\d.]+\/not-revised\//u.test(id))).toBe(true);
      await core.respondCheckpoint(result.runId, "plan-questions", { version: pending.version, answers: pending.questions.map(({ id }) => ({ questionId: id, answer: "Leave the task as it is." })) });
      const resumed = create(); await resumed.resume(result.runId); ({ state } = await resumed.wait(result.runId));
      expect(requests.filter(({ stage }) => stage === "plan-answers")).toHaveLength(1);
    }
    expect(state).toBe("COMPLETED");
    const gate = await create().gate(result.runId);
    expect(gate.reasons.includes("blocking_critic_feedback")).toBe(!answered);
    expect(gate.reasons.includes("blocking_plan_questions")).toBe(!answered);
  });

  it("runs a switched-on plan critic at every depth, and none when it is switched off", { timeout: 30_000 }, async () => {
    // Depth no longer decides the critic (a deliberate departure from spec §3.7 and §20.6, made October 25, 2026, on
    // the scored runs): switched on, it reads the plan at every depth; critic-result records the issues that would
    // once have required it.
    const cases = [
      { depth: "balanced", finding: {}, critic: true, status: "completed", reasons: ["switched_on"] },
      { depth: "fast", finding: {}, critic: true, status: "completed", reasons: ["switched_on"] },
      { depth: "balanced", finding: { severity: "critical" }, critic: true, status: "completed", reasons: ["switched_on", "critical_issue"] },
      { depth: "balanced", finding: { category: "SECURITY" }, critic: true, status: "completed", reasons: ["switched_on", "high_security_issue"] },
      { depth: "deep", finding: { severity: "critical" }, critic: false, status: null, reasons: null },
    ] as const;
    for (const { depth, finding, critic, status, reasons } of cases) {
      const { create, config, requests } = await fixture({ depth, finding });
      config.workflow["critic"] = critic;
      const core = create(); const result = await core.run(config);
      expect(result.state).toBe("COMPLETED");
      const descriptor = (await core.artifacts(result.runId)).find(({ kind }) => kind === "critic-result");
      const recorded = descriptor === undefined ? null : JSON.parse((await core.artifact(result.runId, descriptor.artifactId) as { content: string }).content) as { status: string; requirement: { reasons: string[] }; degradedReviewCoverage: boolean };
      expect({ depth, finding, status: recorded?.status ?? null, reasons: recorded?.requirement.reasons ?? null, degraded: recorded?.degradedReviewCoverage ?? false }).toEqual({ depth, finding, status, reasons, degraded: false });
      expect(requests.filter(({ stage }) => stage === "critic")).toHaveLength(status === "completed" ? 1 : 0);
      expect((await core.gate(result.runId)).reasons).not.toContain("degraded_critic_coverage");
    }
  });

  it("holds the gate when no critic qualifies, rather than reporting the plan as reviewed", async () => {
    // A critic below the planner's capability is skipped (spec §20.6); the empty feedback it leaves is not a pass.
    const { create, config, requests } = await fixture({ revision: "still_blocking" });
    const critic = config.models["auditor-c"]; if (critic === undefined) throw new Error("FIXTURE_PROFILE_ABSENT");
    config.models["auditor-c"] = { ...critic, capabilityTier: "fast" };
    const core = create(); const result = await core.run(config);
    expect(result.state).toBe("COMPLETED");
    expect(requests.filter(({ stage }) => stage === "critic" || stage === "revision")).toEqual([]);
    const read = async <T>(kind: string) => { const descriptor = (await core.artifacts(result.runId)).find((artifact) => artifact.kind === kind); return JSON.parse((await core.artifact(result.runId, descriptor?.artifactId ?? "") as { content: string }).content) as T; };
    expect(await read("critic-result")).toMatchObject({ status: "skipped", degradedReviewCoverage: true, selection: { reason: "no_available_critic_at_or_above_planner_capability" } });
    expect(await read("critic-feedback")).toEqual({ summary: "critic skipped", items: [] });
    expect((await core.gate(result.runId)).reasons).toContain("degraded_critic_coverage");
  });

  it("preserves a question during repair of a full revision", async () => {
    const { create, config, requests } = await fixture({ planQuestion: true, revision: "resolved", omitQuestionOnce: true });
    (config.workflow["modelExecution"] as { maximumOutputRepairs: number }).maximumOutputRepairs = 1;
    const core = create();
    const run = await core.run(config);
    expect(requests.filter(request => request.stage === "revision")).toHaveLength(2);
    expect(run.state).toBe("COMPLETED");
    const plan = (await core.artifacts(run.runId)).find(entry => entry.kind === "plan-ir");
    expect(JSON.parse((await core.artifact(run.runId, plan?.artifactId ?? "") as { content: string }).content)).toMatchObject({
      unresolvedQuestions: [{ id: "Q-null", question: "Throw or default when the value is null?", blocking: true, blastRadius: "high" }],
    });
  });

  it.each(["invalid_traceability", "missing_resolution"] as const)("rejects invalid planner revisions: %s", async (revision) => {
    const { create, config, requests } = await fixture({ revision });
    const result = await create().run(config);
    expect(result.state).toBe("FAILED");
    expect(requests.filter(({ stage }) => stage === "revision")).toHaveLength(1);
    expect(requests.filter(({ stage }) => stage === "critic")).toHaveLength(1);
  });

  it.each([1, 4])("partitions large critic plans while preserving complete record coverage (%i calls at a time)", async (parallel) => {
    const { create, config, requests, failCritic } = await fixture({ largeCriticContext: true });
    if (parallel > 1) (config.workflow["modelExecution"] as { maximumParallelCalls?: number }).maximumParallelCalls = parallel;
    failCritic(true);
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("FAILED");
    // One part at a time stops at the failing second part; side by side, the parts in flight run to their end.
    if (parallel === 1) expect(requests.filter(({ stage }) => stage === "critic")).toHaveLength(2);
    else expect(requests.filter(({ stage }) => stage === "critic").length).toBeGreaterThanOrEqual(2);
    failCritic(false);
    const resumed = create(); await resumed.resume(result.runId);
    expect((await resumed.wait(result.runId)).state).toBe("COMPLETED");
    const artifacts = await resumed.artifacts(result.runId);
    const descriptor = artifacts.find(({ kind }) => kind === "critic-context-batches");
    if (descriptor === undefined) throw new Error("CRITIC_BATCHES_ABSENT");
    const batches = JSON.parse((await core.artifact(result.runId, descriptor.artifactId) as { content: string }).content) as { kind: string; recordIds: string[] }[];
    expect(batches.length).toBeGreaterThan(1);
    expect(requests.filter(({ stage }) => stage === "critic")).toHaveLength(batches.length + 1);
    const primary = batches.filter(({ kind }) => kind === "review").flatMap(({ recordIds }) => recordIds);
    expect(primary.filter((id) => id.startsWith("task:"))).toHaveLength(4);
    expect(primary.filter((id) => id.startsWith("issue:"))).toHaveLength(1);
    expect(primary.filter((id) => id.startsWith("validation:"))).toHaveLength(1);
    const feedbackDescriptor = artifacts.find(({ kind }) => kind === "critic-feedback");
    if (feedbackDescriptor === undefined) throw new Error("CRITIC_FEEDBACK_ABSENT");
    const feedback = JSON.parse((await resumed.artifact(result.runId, feedbackDescriptor.artifactId) as { content: string }).content) as { items: { id: string }[] };
    expect(feedback.items).toHaveLength(batches.length);
    expect(new Set(feedback.items.map(({ id }) => id)).size).toBe(batches.length);
    const resultDescriptor = artifacts.find(({ kind }) => kind === "critic-result");
    if (resultDescriptor === undefined) throw new Error("CRITIC_RESULT_ABSENT");
    expect(JSON.parse((await resumed.artifact(result.runId, resultDescriptor.artifactId) as { content: string }).content)).toMatchObject({ criticCalls: batches.length, degradedReviewCoverage: false, citedSourceLeftOut: expect.any(Array) });
  });

  it("batches oversized peer context without losing candidate or cross-batch pair coverage", async () => {
    const { create, config, requests, failVerification } = await fixture({ largePeerContext: true });
    (config.workflow["modelExecution"] as { review?: object }).review = { crossBatchMergeChecks: true };
    failVerification(true);
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("FAILED");
    expect(requests.some(({ stage }) => stage === "merge-check")).toBe(true);
    const completedReviews = requests.filter(({ stage }) => stage === "review" || stage === "merge-check").length;
    failVerification(false);
    const resumed = create(); await resumed.resume(result.runId);
    expect((await resumed.wait(result.runId)).state).toBe("COMPLETED");
    expect(requests.filter(({ stage }) => stage === "review" || stage === "merge-check")).toHaveLength(completedReviews);
    const descriptors = (await core.artifacts(result.runId)).filter(({ kind }) => kind.startsWith("peer-review-batches-1-"));
    expect(descriptors).toHaveLength(3);
    for (const descriptor of descriptors) {
      const parts = JSON.parse((await core.artifact(result.runId, descriptor.artifactId) as { content: string }).content) as { kind: string; candidateIds: string[] }[];
      const reviewed = parts.filter(({ kind }) => kind === "review").flatMap(({ candidateIds }) => candidateIds);
      expect(reviewed).toHaveLength(4); expect(new Set(reviewed).size).toBe(4);
      for (const left of reviewed) for (const right of reviewed) if (left !== right) expect(parts.some(({ candidateIds }) => candidateIds.includes(left) && candidateIds.includes(right))).toBe(true);
    }
  });

  it.each([1, 4])("halves a reviewer's batches when a review stops at the output ceiling, and plans the same batches after a restart (%i calls at a time)", async (parallel) => {
    // Observed live (P20 pilot): thinking counts as output, a review of 19 candidates passed the ceiling, and the run could not go on.
    const { create, config, requests, failVerification } = await fixture({ largePeerContext: true, packedPeerContext: true, reviewOutputLimit: true });
    if (parallel > 1) (config.workflow["modelExecution"] as { maximumParallelCalls?: number }).maximumParallelCalls = parallel;
    failVerification(true);
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    // The run stops at verification, after peer review has finished for every reviewer.
    expect(result.state, JSON.stringify(events.at(-1))).toBe("FAILED");
    expect(requests.some(({ stage }) => stage === "verification")).toBe(true);
    const artifacts = await core.artifacts(result.runId);
    const read = async (kind: string) => { const descriptor = artifacts.find((entry) => entry.kind === kind); if (descriptor === undefined) throw new Error(`ARTIFACT_ABSENT:${kind}`); return JSON.parse((await core.artifact(result.runId, descriptor.artifactId) as { content: string }).content) as unknown; };
    // The first batch held three candidates, so the reviewer goes on one candidate at a time; the other reviewers keep their batches.
    expect(await read("peer-review-batch-limits-1-auditor-a")).toMatchObject({ review: 1 });
    expect((await read("peer-review-batches-1-auditor-a") as { kind: string; candidateIds: string[] }[]).filter(({ kind }) => kind === "review").map(({ candidateIds }) => candidateIds.length)).toEqual([1, 1, 1, 1]);
    expect((await read("peer-review-batches-1-auditor-b") as { kind: string; candidateIds: string[] }[]).filter(({ kind }) => kind === "review").map(({ candidateIds }) => candidateIds.length)).toEqual([3, 1]);
    expect(artifacts.some(({ kind }) => kind === "peer-review-batch-limits-1-auditor-b")).toBe(false);
    const reviews = requests.filter(({ stage }) => stage === "review").length;
    failVerification(false);
    const resumed = create(); await resumed.resume(result.runId);
    expect((await resumed.wait(result.runId)).state).toBe("COMPLETED");
    expect(requests.filter(({ stage }) => stage === "review")).toHaveLength(reviews);
  });

  it.each([1, 4])("records a review of one candidate that stops at the output ceiling as a rejected review, and goes on (%i calls at a time)", async (parallel) => {
    // A batch of one candidate cannot be halved: the stop was replanned, the replanned review could not be sent, and the
    // run failed with PEER_CANDIDATE_CONTEXT_LIMIT_EXCEEDED.
    const { create, config, requests, failVerification } = await fixture({ largePeerContext: true, packedPeerContext: true, reviewOutputLimit: "every" });
    if (parallel > 1) (config.workflow["modelExecution"] as { maximumParallelCalls?: number }).maximumParallelCalls = parallel;
    failVerification(true);
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    // The run stops at verification, after peer review has finished for every reviewer.
    expect(result.state, JSON.stringify(events.at(-1))).toBe("FAILED");
    expect(requests.some(({ stage }) => stage === "verification"), JSON.stringify(events.at(-1))).toBe(true);
    const artifacts = await core.artifacts(result.runId);
    const read = async (kind: string) => { const descriptor = artifacts.find((entry) => entry.kind === kind); if (descriptor === undefined) throw new Error(`ARTIFACT_ABSENT:${kind}`); return JSON.parse((await core.artifact(result.runId, descriptor.artifactId) as { content: string }).content) as unknown; };
    expect((await read("peer-review-batches-1-auditor-a") as { kind: string; candidateIds: string[] }[]).filter(({ kind }) => kind === "review").map(({ candidateIds }) => candidateIds.length)).toEqual([1, 1, 1, 1]);
    const rejected = await Promise.all(artifacts.filter(({ kind }) => kind.startsWith("peer-review-rejected-")).map(({ kind }) => read(kind) as Promise<{ round: number; auditorId: string; reason: string }>));
    expect(rejected.filter(({ round, auditorId }) => round === 1 && auditorId === "auditor-a")).toHaveLength(4);
    expect(rejected.every(({ auditorId, reason }) => auditorId === "auditor-a" && reason.startsWith("MODEL_OUTPUT_LIMIT_REACHED:peer-review/"))).toBe(true);
    const reviews = requests.filter(({ stage }) => stage === "review").length;
    failVerification(false);
    const resumed = create(); await resumed.resume(result.runId);
    expect((await resumed.wait(result.runId)).state).toBe("COMPLETED");
    // The stopped reviews are not asked again, and the report shows the gap.
    expect(requests.filter(({ stage }) => stage === "review")).toHaveLength(reviews);
    const canonical = (await core.artifacts(result.runId)).find(({ kind }) => kind === "canonical-issues");
    const value = JSON.parse((await core.artifact(result.runId, canonical?.artifactId ?? "") as { content: string }).content) as { limitations: string[]; coverage: { complete: boolean } };
    expect(value.limitations).toContain(`peer_review_output_rejected:${rejected.length}`);
    expect(value.coverage.complete).toBe(false);
  });

  it.each([1, 4])("packs the pair checks between review batches into one call and applies the merge it returns (%i calls at a time)", async (parallel) => {
    // Observed live (P20 pilot): one call per pair asked one reviewer for 1,140 calls.
    const { create, config, requests, packedChecks, mergedListedPair, failVerification } = await fixture({ largePeerContext: true, packedPeerContext: true, mergeListedPair: true });
    (config.workflow["modelExecution"] as { review?: object }).review = { crossBatchMergeChecks: true };
    if (parallel > 1) (config.workflow["modelExecution"] as { maximumParallelCalls?: number }).maximumParallelCalls = parallel;
    failVerification(true);
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    // The run stops at verification, after consensus has published the board.
    expect(result.state, JSON.stringify(events.at(-1))).toBe("FAILED");
    // Reviewers run side by side, so the merged pair is the one the fixture's reviewer was shown, not the first check to arrive.
    const merged = mergedListedPair();
    if (merged === undefined) throw new Error("PACKED_CHECK_ABSENT");
    expect(packedChecks.some((pairs) => pairs.length === 2 && JSON.stringify(pairs[0]) === JSON.stringify(merged))).toBe(true);
    const artifacts = await core.artifacts(result.runId);
    const parts = async (auditorId: string) => { const descriptor = artifacts.find(({ kind }) => kind === `peer-review-batches-1-${auditorId}`); if (descriptor === undefined) throw new Error("BATCHES_ABSENT"); return JSON.parse((await core.artifact(result.runId, descriptor.artifactId) as { content: string }).content) as { kind: string; candidateIds: string[]; pairs?: [string, string][] }[]; };
    // Three candidates fit one call: two review batches, then one packed check of two pairs and one single pair, where one call per pair took three.
    expect((await parts("auditor-a")).map(({ kind, candidateIds, pairs }) => [kind, candidateIds.length, pairs?.length ?? null])).toEqual([["review", 3, null], ["review", 1, null], ["merge_check", 3, 2], ["merge_check", 2, null]]);
    expect(requests.filter(({ stage, url }) => stage === "merge-check" && url.includes("auditor-a")).length).toBeGreaterThanOrEqual(2);
    const operations = artifacts.find(({ kind }) => kind === "board-operations");
    if (operations === undefined) throw new Error("BOARD_OPERATIONS_ABSENT");
    const merges = (JSON.parse((await core.artifact(result.runId, operations.artifactId) as { content: string }).content) as { type: string; authorId: string; sourceCandidateIds?: string[] }[]).filter(({ type }) => type === "merge");
    expect(merges).toHaveLength(1);
    expect(merges[0]).toMatchObject({ authorId: "auditor-a", sourceCandidateIds: [...merged] });
  });

  it.each(["finder_left_out", "candidate_hidden"] as const)("skips conflict calls without a possible unanimous decision (%s)", async reason => {
    const { create, config, requests, quotaDiscovery, verificationInputs } = await fixture({ conflictingReview: true, ...(reason === "candidate_hidden" ? { soleFinder: "auditor-c" } : {}) });
    if (reason === "finder_left_out") {
      const execution = config.workflow["modelExecution"] as { roles: Record<string, string> };
      execution.roles = { ...execution.roles, critic: "auditor-a" };
      quotaDiscovery("auditor-c");
    }
    const core = create();
    const result = await core.run(config);
    expect(result.state).toBe("COMPLETED");
    expect(requests.filter(request => request.stage === "conflict")).toHaveLength(0);
    expect(verificationInputs[0]?.unresolvedPeerOperations).toHaveLength(1);
    const decisions = (await core.artifacts(result.runId)).filter(({ kind }) => /^peer-conflict-[23]-/u.test(kind));
    expect(decisions.length).toBeGreaterThan(0);
    for (const decision of decisions) {
      const value = JSON.parse((await core.artifact(result.runId, decision.artifactId) as { content: string }).content);
      expect(value).toMatchObject({ selection: null, votes: [], skipped: reason });
    }
  });

  it.each([["retain_original", 1], ["proposal-1", 1], ["proposal-1", 4]] as const)("resolves deferred peer operations with evidence-backed agreement: %s, %i calls at a time", async (conflictResolution, parallel) => {
    const { create, config, requests } = await fixture({ conflictingReview: true, conflictResolution });
    if (parallel > 1) (config.workflow["modelExecution"] as { maximumParallelCalls?: number }).maximumParallelCalls = parallel;
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    expect(requests.filter(({ stage }) => stage === "conflict")).toHaveLength(3);
    const artifacts = await core.artifacts(result.runId);
    const read = async (kind: string): Promise<unknown> => {
      const descriptor = artifacts.find((artifact) => artifact.kind === kind);
      if (descriptor === undefined) throw new Error(`MISSING_ARTIFACT:${kind}`);
      return JSON.parse((await core.artifact(result.runId, descriptor.artifactId) as { content: string }).content);
    };
    expect(await read("peer-operation-conflicts")).toEqual([]);
    expect(await read("peer-operation-resolutions")).toMatchObject([{ round: 2, votes: [{ evidenceIds: expect.any(Array) }, { evidenceIds: expect.any(Array) }, { evidenceIds: expect.any(Array) }] }]);
    const state = await read("consensus-state") as { board: { candidates: Record<string, unknown> } };
    expect(Object.keys(state.board.candidates)).toHaveLength(conflictResolution === "retain_original" ? 1 : 2);
  });

  it.each(["invalid", "output_limit"] as const)("leaves a conflict unresolved and goes on when one auditor's answer is %s", async (conflictFault) => {
    // One auditor's answer that stays invalid, or stops at the output ceiling, costs its vote, not the run.
    const { create, config, requests } = await fixture({ conflictingReview: true, conflictResolution: "proposal-1", conflictFault });
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    expect(requests.filter(({ stage }) => stage === "conflict")).toHaveLength(3);
    const artifacts = await core.artifacts(result.runId);
    const read = async (kind: string): Promise<unknown> => {
      const descriptor = artifacts.find((artifact) => artifact.kind === kind);
      if (descriptor === undefined) throw new Error(`MISSING_ARTIFACT:${kind}`);
      return JSON.parse((await core.artifact(result.runId, descriptor.artifactId) as { content: string }).content);
    };
    const unanswered = artifacts.filter(({ kind }) => kind.startsWith("peer-conflict-unanswered-"));
    expect(unanswered).toHaveLength(1);
    expect(await read(unanswered[0]?.kind ?? "")).toMatchObject({ round: 2, auditorId: "auditor-a", activityId: expect.stringMatching(/^peer-conflict\/2\/.+\/auditor-a$/u) });
    // The two answers that came do not settle the conflict, so it stays open for verification and the plan.
    expect(await read("peer-operation-resolutions")).toEqual([]);
    expect(await read("peer-operation-conflicts")).toHaveLength(1);
  });

  for (const maximumClusteringPairs of [1, 3]) {
    it.each(["refusal", "invalid", "limit"] as const)(`reports one clustering gap for %s with ${maximumClusteringPairs} comparisons`, async clusteringFault => {
      const setup = await fixture({ ambiguousClustering: true, clusteringFault });
      const config = runConfigSchema.parse({ ...setup.config, workflow: { ...setup.config.workflow, modelExecution: { ...(setup.config.workflow["modelExecution"] as object), maximumClusteringPairs, maximumOutputRepairs: 1 } } });
      setup.failVerification(clusteringFault === "refusal");
      const core = setup.create(); const { runId, state } = await core.run(config);
      const artifacts = await core.artifacts(runId);
      const gaps = artifacts.filter(entry => entry.kind.startsWith("clustering-rejected-"));
      expect(gaps).toHaveLength(1);
      expect(artifacts.filter(entry => entry.kind.startsWith("clustering-decision-"))).toHaveLength(maximumClusteringPairs - 1);
      const read = async (kind: string) => {
        const entry = (await core.artifacts(runId)).find(item => item.kind === kind);
        return JSON.parse((await core.artifact(runId, entry?.artifactId ?? "") as { content: string }).content) as unknown;
      };
      const gap = await read(gaps[0]?.kind ?? "") as { pairId: string; activityId: string; reason: string };
      expect(gap.pairId).toMatch(/^[a-f0-9]{64}$/u);
      expect(gap.activityId).toBe(`semantic-clustering/${gap.pairId}`);
      expect(gap.reason).toContain(clusteringFault === "refusal" ? "MODEL_ACTIVITY_REFUSED" : clusteringFault === "limit" ? "MODEL_OUTPUT_LIMIT_REACHED" : "Model output rejected");
      expect(gap.reason.length).toBeLessThanOrEqual(1000);
      const clustering = await read("clustering") as { ambiguousPairs: { relationship: string | null }[] };
      expect(clustering.ambiguousPairs.filter(pair => pair.relationship !== null)).toHaveLength(maximumClusteringPairs - 1);
      if (clusteringFault === "refusal") {
        expect(state).toBe("FAILED");
        const count = setup.requests.filter(entry => entry.stage === "clustering").length;
        setup.failVerification(false);
        const resumed = setup.create(); await resumed.resume(runId);
        expect((await resumed.wait(runId)).state).toBe("COMPLETED");
        expect(setup.requests.filter(entry => entry.stage === "clustering")).toHaveLength(count);
        expect(await read("clustering")).toEqual(clustering);
      } else expect(state).toBe("COMPLETED");
      const issues = await read("canonical-issues") as { limitations: string[]; coverage: { complete: boolean; unexaminedSurfaces: unknown[] } };
      expect(issues.limitations).toContain("clustering_output_rejected:1");
      expect(issues.coverage.complete).toBe(false);
      expect(issues.coverage.unexaminedSurfaces).toContainEqual({ kind: "clustering_output_rejected", ...gap });
    });
  }

  it("propagates clustering provider errors without recording a model rejection", async () => {
    const setup = await fixture({ ambiguousClustering: true, clusteringFault: "provider" });
    const core = setup.create(); const result = await core.run(setup.config);
    expect(result.state).toBe("FAILED");
    expect(setup.requests.some(entry => entry.stage === "clustering")).toBe(true);
    expect((await core.artifacts(result.runId)).some(entry => entry.kind.startsWith("clustering-rejected-"))).toBe(false);
  });

  it.each([0, 1, 3])("bounds durable semantic clustering to %i pairs", async (maximumClusteringPairs) => {
    const fixture_ = await fixture({ ambiguousClustering: true });
    const config = runConfigSchema.parse({ ...fixture_.config, workflow: { ...fixture_.config.workflow, modelExecution: { ...(fixture_.config.workflow["modelExecution"] as object), maximumClusteringPairs } } });
    const core = fixture_.create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    // Observed live (P20 pilot): one call per pair, each with the whole repository, was 57% of a single-auditor run's tokens. Several pairs now share one call.
    expect(fixture_.requests.filter(({ stage }) => stage === "clustering")).toHaveLength(Math.min(maximumClusteringPairs, 1));
    expect((await core.artifacts(result.runId)).filter(({ kind }) => kind.startsWith("clustering-decision-"))).toHaveLength(maximumClusteringPairs);
    const descriptor = (await core.artifacts(result.runId)).find(({ kind }) => kind === "clustering");
    if (descriptor === undefined) throw new Error("CLUSTERING_ARTIFACT_ABSENT");
    const artifact = await core.artifact(result.runId, descriptor.artifactId) as { content: string };
    const clustering = JSON.parse(artifact.content) as { clusters: unknown[]; ambiguousPairs: { relationship: string | null }[]; metrics: { semanticClusteringTokens: number | null } };
    expect(clustering.clusters).toHaveLength(maximumClusteringPairs === 0 ? 3 : maximumClusteringPairs === 1 ? 2 : 1);
    expect(clustering.ambiguousPairs.filter(({ relationship }) => relationship === null)).toHaveLength(3 - maximumClusteringPairs);
    expect(clustering.metrics.semanticClusteringTokens).toBe(maximumClusteringPairs === 0 ? 0 : null);
  });

  it("reuses conflict resolutions after a later failure and restart", async () => {
    const fixture_ = await fixture({ conflictingReview: true, conflictResolution: "retain_original" });
    fixture_.failVerification(true);
    const result = await fixture_.create().run(fixture_.config);
    expect(result.state).toBe("FAILED");
    expect(fixture_.requests.filter(({ stage }) => stage === "conflict")).toHaveLength(3);
    fixture_.failVerification(false);
    const resumed = fixture_.create(); await resumed.resume(result.runId);
    expect((await resumed.wait(result.runId)).state).toBe("COMPLETED");
    expect(fixture_.requests.filter(({ stage }) => stage === "conflict")).toHaveLength(3);
  });

  it("bounds source context in every later model stage and records omitted source", async () => {
    const { create, config } = await fixture({ oversizedRepository: true });
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    const descriptors = (await core.artifacts(result.runId)).filter(({ kind }) => kind.startsWith("model-context-"));
    const contexts = await Promise.all(descriptors.map(async ({ artifactId }) => {
      const artifact = await core.artifact(result.runId, artifactId) as { content: string };
      return JSON.parse(artifact.content) as { activityId: string; omittedPaths: string[]; estimatedTokens: number; maximumEstimatedTokens: number };
    }));
    expect(new Set(contexts.map(({ activityId }) => activityId.split("/")[0]))).toEqual(new Set(["peer-review", "verification", "planner", "critic"]));
    expect(contexts.every(({ omittedPaths, estimatedTokens, maximumEstimatedTokens }) => omittedPaths.includes("large.ts") && estimatedTokens <= maximumEstimatedTokens)).toBe(true);
  });

  it("finishes a run whose finder failed at the provider on one part, with that part unexamined in the coverage, the gate and the progress", async () => {
    // Observed live (October 26, 2026, agy 1.4.7): one Gemini unit failed three attempts, its finder's other units were never sent, and the run failed.
    const { create, config } = await fixture({ oversizedRepository: true });
    // The unit's source reaches the transport as JSON inside JSON; read without its quotes, it names its window.
    const firstWindow = (request: TransportRequest) => request.messages.some(({ content }) => content.replace(/[\\"]|&quot;/gu, "").includes("path:large.ts,lineWindow:{startLine:1,"));
    const factories = Object.fromEntries(Object.entries(BUILTIN_TRANSPORT_FACTORIES).map(([id, factory]): [string, TransportFactory] => [id, (configuration, options) => {
      const transport = factory(configuration, options);
      const send = transport.send.bind(transport);
      return Object.assign(transport, { send: async (request: TransportRequest, signal: AbortSignal) => {
        if (configuration.endpoint.includes("auditor-c") && firstWindow(request)) throw new TransportError("HTTP", "Provider HTTP 503: upstream unavailable", true);
        return send(request, signal);
      } });
    }]));
    const core = create(undefined, { factories }); const result = await core.run(config);
    expect(result.state).toBe("COMPLETED");
    const artifacts = await core.artifacts(result.runId);
    const gaps = artifacts.filter(({ kind }) => kind.startsWith("discovery-declined-"));
    expect(gaps.map(({ kind }) => kind.startsWith("discovery-declined-auditor-c-window-"))).toEqual([true]);
    const issues = artifacts.find(({ kind }) => kind === "canonical-issues");
    if (issues === undefined) throw new Error("ISSUES_ABSENT");
    const set = JSON.parse((await core.artifact(result.runId, issues.artifactId) as { content: string }).content) as { coverage: { complete: boolean; unexaminedSurfaces: unknown[] }; limitations: string[] };
    expect(set.coverage.complete).toBe(false);
    expect(set.coverage.unexaminedSurfaces).toContainEqual({ auditorId: "auditor-c", surface: expect.stringMatching(/^discovery_provider_failed:large\.ts:1-\d+$/u) as unknown });
    expect(set.limitations).toContain("auditor-c:discovery_provider_failed");
    expect((await core.gate(result.runId)).reasons).toContain("degraded_coverage");
    const coverage = (await core.progress(result.runId)).auditors.map(({ auditorId, coverage: units }) => [auditorId, units === null ? null : units.units - units.answered, units?.notExamined]);
    expect(coverage).toEqual([["auditor-a", 0, {}], ["auditor-b", 0, {}], ["auditor-c", 1, { provider_failed: 1 }]]);
  });

  it("reuses semantic decisions after a downstream failure and restart", async () => {
    const fixture_ = await fixture({ ambiguousClustering: true });
    fixture_.failVerification(true);
    const core = fixture_.create(); const result = await core.run(fixture_.config);
    expect(result.state).toBe("FAILED");
    expect(fixture_.requests.filter(({ stage }) => stage === "clustering")).toHaveLength(1);
    fixture_.failVerification(false);
    const resumed = fixture_.create();
    await resumed.resume(result.runId);
    expect((await resumed.wait(result.runId)).state).toBe("COMPLETED");
    expect(fixture_.requests.filter(({ stage }) => stage === "clustering")).toHaveLength(1);
  });

  it("preserves conflicting structural proposals and completes with explicit unresolved coverage", async () => {
    const { create, config, verificationInputs, plannerContexts } = await fixture({ conflictingReview: true });
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    // The verification question and the plan read the unresolved operations that involve their own candidate.
    expect(verificationInputs.map(({ candidateId, unresolvedPeerOperations }) => unresolvedPeerOperations.map(({ candidateIds }) => candidateIds.includes(candidateId)))).toEqual([[true]]);
    expect(plannerContexts.map(({ unresolvedPeerOperations }) => unresolvedPeerOperations.length)).toEqual([1]);
    // The question's activity is named after that input, so a run resumed from a build that sent other input asks again.
    const contexts = await Promise.all((await core.artifacts(result.runId)).filter(({ kind }) => kind.startsWith("model-context-")).map(async ({ artifactId }) => JSON.parse((await core.artifact(result.runId, artifactId) as { content: string }).content) as { activityId: string }));
    expect(contexts.map(({ activityId }) => activityId).filter((id) => id.startsWith("verification/"))).toEqual([`verification/${verificationInputs[0]?.candidateId}/question`]);
    const artifacts = await core.artifacts(result.runId);
    const conflict = artifacts.find(({ kind }) => kind === "peer-operation-conflicts");
    const canonical = artifacts.find(({ kind }) => kind === "canonical-issues");
    if (conflict === undefined || canonical === undefined) throw new Error("CONFLICT_ARTIFACT_ABSENT");
    const recorded = await core.artifact(result.runId, conflict.artifactId) as { content: string };
    expect(JSON.parse(recorded.content)).toMatchObject([{ reason: "overlapping_structural_edits", proposals: [{ type: "split" }, { type: "split" }] }]);
    const issueArtifact = await core.artifact(result.runId, canonical.artifactId) as { content: string };
    const value = JSON.parse(issueArtifact.content) as { issues: unknown[]; limitations: string[]; coverage: { complete: boolean } };
    expect(value.issues).toHaveLength(1);
    expect(value.limitations).toContain("unresolved_peer_operation_conflicts:1");
    expect(value.coverage.complete).toBe(false);
    expect((await core.gate(result.runId)).gateStatus).toBe("failed");
  });

  it("asks a verification question that fits no usual size as required input", async () => {
    const usual = await fixture();
    const first = usual.create(); const measured = await first.run(usual.config);
    const question = async (core: typeof first, runId: string) => (await Promise.all((await core.artifacts(runId)).filter(({ kind }) => kind.startsWith("model-context-")).map(async ({ artifactId }) => JSON.parse((await core.artifact(runId, artifactId) as { content: string }).content) as { activityId: string; estimatedTokens: number; admittedAsRequiredInput: boolean }))).find(({ activityId }) => activityId.startsWith("verification/"));
    const usualQuestion = await question(first, measured.runId);
    expect(usualQuestion).toMatchObject({ admittedAsRequiredInput: false });
    // A verifier whose usual size holds about 60% of the question: too small to pack it, large enough to admit it.
    const bytes = (usualQuestion?.estimatedTokens ?? 0) - 2_000;
    const { create, config, requests } = await fixture({ verifierContextTokens: Math.ceil((0.6 * bytes + 2_000) / 0.8) });
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    expect(requests.filter(({ stage }) => stage === "verification")).toHaveLength(1);
    expect(await question(core, result.runId)).toMatchObject({ admittedAsRequiredInput: true });
  });

  it("leaves a candidate unverified when its verification question cannot fit the verifier's context", async () => {
    // Too small for the output allowance alone, so the question cannot be sent even as required input.
    const { create, config, requests } = await fixture({ verifierContextTokens: 2_600 });
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    expect(requests.filter(({ stage }) => stage === "verification")).toHaveLength(0);
    const canonical = (await core.artifacts(result.runId)).find(({ kind }) => kind === "canonical-issues");
    const value = JSON.parse((await core.artifact(result.runId, canonical?.artifactId ?? "") as { content: string }).content) as { limitations: string[] };
    expect(value.limitations).toContain("verification_question_exceeds_context:1");
  });

  it("drops a reviewer's reply that stays invalid after its repair and reports degraded review coverage", async () => {
    const { create, config, requests } = await fixture({ invalidReview: true });
    (config.workflow["modelExecution"] as { maximumOutputRepairs: number }).maximumOutputRepairs = 1;
    const core = create(); const result = await core.run(config);
    expect(result.state).toBe("COMPLETED");
    // The invalid reviewer was asked once more per round, then its reply was set aside.
    expect(requests.filter(({ stage, url }) => stage === "review" && url.includes("auditor-c")).length).toBe(2 * requests.filter(({ stage, url }) => stage === "review" && url.includes("auditor-a")).length);
    const artifacts = await core.artifacts(result.runId);
    expect(artifacts.some(({ kind }) => kind.startsWith("peer-review-rejected-"))).toBe(true);
    const canonical = artifacts.find(({ kind }) => kind === "canonical-issues");
    const value = JSON.parse((await core.artifact(result.runId, canonical?.artifactId ?? "") as { content: string }).content) as { limitations: string[]; coverage: { complete: boolean } };
    expect(value.limitations.some((limitation) => limitation.startsWith("peer_review_output_rejected:"))).toBe(true);
    expect(value).toMatchObject({ issues: [{ coverage: { missingReviewers: ["auditor-c"] } }] });
    expect(value.coverage.complete).toBe(false);
  });

  it("sends a review's output repair with less of the source its first attempt carried when the repair would not fit beside it", async () => {
    // Observed live (P20 pilot): a review carried source up to its limit, the repair of its reply appended the reason
    // and the rejected reply to all of it, and the run failed with MODEL_REQUIRED_CONTEXT_LIMIT_EXCEEDED.
    const { create, config, requests } = await fixture({ invalidReview: true, packedReviewSource: true });
    (config.workflow["modelExecution"] as { maximumOutputRepairs: number }).maximumOutputRepairs = 1;
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    expect(requests.filter(({ stage, url }) => stage === "review" && url.includes("auditor-c")).length).toBe(2 * requests.filter(({ stage, url }) => stage === "review" && url.includes("auditor-a")).length);
    const contexts = await Promise.all((await core.artifacts(result.runId)).filter(({ kind }) => kind.startsWith("model-context-")).map(async ({ artifactId }) => JSON.parse((await core.artifact(result.runId, artifactId) as { content: string }).content) as { activityId: string; fullPaths: string[]; omittedPaths: string[]; estimatedTokens: number; maximumEstimatedTokens: number }));
    const repairs = contexts.filter(({ activityId }) => activityId.startsWith("peer-review/1/auditor-c") && activityId.endsWith("/repair-1"));
    expect(repairs.length).toBeGreaterThan(0);
    for (const repair of repairs) {
      const first = contexts.find(({ activityId }) => activityId === repair.activityId.slice(0, -"/repair-1".length));
      // The first attempt left source out, so its prompt was packed; the repair carries less of it, and fits.
      expect(first?.omittedPaths.length).toBeGreaterThan(0);
      expect(repair.fullPaths.length).toBeLessThan(first?.fullPaths.length ?? 0);
      expect(repair.fullPaths).toContain("a.ts");
      expect(repair.estimatedTokens).toBeLessThanOrEqual(repair.maximumEstimatedTokens);
    }
  });

  it("shows a reviewer its earlier votes and has it repair a vote changed on the same evidence", async () => {
    const { create, config, reviewInputs } = await fixture({ voteFlip: "repairs" });
    (config.workflow["modelExecution"] as { maximumOutputRepairs: number }).maximumOutputRepairs = 1;
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    expect(reviewInputs.filter(({ input }) => input.round === 1).every(({ input }) => input.yourEarlierVotes === undefined)).toBe(true);
    const later = reviewInputs.filter(({ url, input, repair }) => url.includes("auditor-b") && input.round === 2 && !repair);
    expect(later.length).toBeGreaterThan(0);
    expect(later.every(({ input }) => Object.values(input.yourEarlierVotes?.votes ?? {}).length > 0 && Object.values(input.yourEarlierVotes?.votes ?? {}).every(({ vote, citedEvidenceIds }) => vote === "reject" && citedEvidenceIds.length > 0))).toBe(true);
    expect(reviewInputs.some(({ url, repair }) => url.includes("auditor-b") && repair)).toBe(true);
    expect((await core.artifacts(result.runId)).some(({ kind }) => kind.startsWith("peer-review-rejected-"))).toBe(false);
  });

  it("sets aside a vote changed on the same evidence instead of failing the run", async () => {
    const { create, config } = await fixture({ voteFlip: "persists" });
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    const artifacts = await core.artifacts(result.runId);
    const rejected = artifacts.find(({ kind }) => kind.startsWith("peer-review-rejected-"));
    if (rejected === undefined) throw new Error("REJECTED_REVIEW_ABSENT");
    expect(JSON.parse((await core.artifact(result.runId, rejected.artifactId) as { content: string }).content)).toMatchObject({ round: 2, auditorId: "auditor-b", reason: expect.stringContaining("PEER_VOTE_CHANGED_WITHOUT_NEW_EVIDENCE") });
    const canonical = artifacts.find(({ kind }) => kind === "canonical-issues");
    const value = JSON.parse((await core.artifact(result.runId, canonical?.artifactId ?? "") as { content: string }).content) as { limitations: string[] };
    expect(value.limitations.some((limitation) => limitation.startsWith("peer_review_output_rejected:"))).toBe(true);
  });

  it.each([1, 3])("carries a legacy retired parent conflict into verification questions (group size %i)", async maxQuestionsPerCall => {
    const apply = ModelPeerBoard.prototype.apply;
    let parent: string | undefined;
    const spy = vi.spyOn(ModelPeerBoard.prototype, "apply").mockImplementation(function (this: ModelPeerBoard, batches) {
      apply.call(this, batches);
      const split = this.operations.find(op => op.type === "split");
      if (split && !parent) {
        parent = split.candidateId;
        this.conflicts.push({ candidateIds: [parent], operationIds: ["legacy"], proposals: [{ type: "change_severity", severity: "low", reason: "Local", round: 1, authorId: "legacy", operationId: "legacy", candidateId: parent, citedEvidenceIds: ["ev"] }], reason: "contradictory_severity" });
      }
    });
    onTestFinished(() => { spy.mockRestore(); });
    const { create, config, verificationInputs, requests } = await fixture({ structuralReview: true });
    config.verification = { ...config.verification, maxQuestionsPerCall };
    const result = await create().run(config);
    expect(result.state).toBe("COMPLETED");
    expect(parent).toBeDefined();
    expect(requests.some(({ stage }) => stage === "verification-group")).toBe(maxQuestionsPerCall > 1);
    expect(verificationInputs).toHaveLength(2);
    for (const input of verificationInputs) expect(input.unresolvedPeerOperations).toMatchObject([{ candidateIds: [parent] }]);
  });

  it("carries typed structural edits and counter-evidence through verification and planning", async () => {
    const { create, config } = await fixture({ structuralReview: true });
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    const canonical = (await core.artifacts(result.runId)).find(({ kind }) => kind === "canonical-issues");
    if (canonical === undefined) throw new Error("CANONICAL_ARTIFACT_ABSENT");
    const artifact = await core.artifact(result.runId, canonical.artifactId) as { content: string };
    const value = JSON.parse(artifact.content) as { issues: { counterEvidence: unknown[]; verificationSupplements: string[] }[] };
    expect(value.issues).toHaveLength(2);
    expect(value.issues.every(({ counterEvidence, verificationSupplements }) => counterEvidence.length === 1 && verificationSupplements.includes("Exercise both branches."))).toBe(true);
  });

  it.each([0, 1])("verifies with two finders and no usable votes after %i rounds", async maxConsensusRounds => {
    // Only the absent third finder would vote.
    const { create, config, reviewInputs, verificationInputs } = await fixture({ singleVote: "accept" });
    const core = create();
    const result = await core.run(runConfigSchema.parse({ ...config, maxConsensusRounds, workflow: { ...config.workflow, preset: "audit-two-finders" } }));
    expect(result.state).toBe("COMPLETED");
    expect(reviewInputs).toHaveLength(2 * maxConsensusRounds);
    expect(verificationInputs.length).toBeGreaterThan(0);
    const artifact = (await core.artifacts(result.runId)).find(entry => entry.kind === "consensus-state");
    const state = JSON.parse((await core.artifact(result.runId, artifact?.artifactId ?? "") as { content: string }).content) as unknown;
    expect(state).toMatchObject({ consensus: { auditorCount: 2, candidates: [maxConsensusRounds === 0
      ? { outcome: "non_consensus", reason: "No peer-review round was run; only verification checks this issue." }
      : { outcome: "needs_verification", reason: "Two-auditor material disagreement has no majority semantics." }] } });
  });

  it.each([false, true])("verifies after the sole eligible vote without repeating review (supplements %s)", async supplements => {
    const { create, config, reviewInputs, verificationInputs } = await fixture({ soleFinder: "auditor-b", unanimousReview: true, supplements, secondFile: supplements });
    const core = create();
    const result = await core.run(runConfigSchema.parse({ ...config, maxConsensusRounds: 3, workflow: { ...config.workflow, preset: "audit-two-finders" } }));
    expect(result.state).toBe("COMPLETED");
    expect(reviewInputs.map(entry => entry.input.round)).toEqual([1]);
    expect(verificationInputs.length).toBeGreaterThan(0);
    const artifacts = await core.artifacts(result.runId);
    expect(artifacts.filter(entry => entry.kind.startsWith("peer-review-round-")).map(entry => entry.kind)).toEqual(["peer-review-round-1"]);
    const round = artifacts.find(entry => entry.kind === "peer-review-round-1");
    const state = JSON.parse((await core.artifact(result.runId, round?.artifactId ?? "") as { content: string }).content) as unknown;
    expect(state).toMatchObject({ consensus: { auditorCount: 2, candidates: [{ outcome: "needs_verification", reason: "Two-auditor material disagreement has no majority semantics." }] } });
  });

  it("asks both other auditors about a low-risk sole finding", async () => {
    const { create, config, requests } = await fixture({ lowRisk: true, soleFinder: "auditor-a" });
    const core = create();
    const result = await core.run(runConfigSchema.parse({ ...config, consensusPolicy: "risk_weighted", maxConsensusRounds: 1 }));
    expect(result.state).toBe("COMPLETED");
    const reviews = requests.filter(entry => entry.stage === "review");
    expect(reviews).toHaveLength(2);
    expect(reviews.every(entry => !entry.url.includes("auditor-a"))).toBe(true);
  });

  it("preserves selected-only coverage after a restart at verification", async () => {
    const setup = await fixture({ lowRisk: true });
    setup.failVerification(true);
    const run = await setup.create().run(runConfigSchema.parse({ ...setup.config, consensusPolicy: "risk_weighted", maxConsensusRounds: 1 }));
    expect(run.state).toBe("FAILED");
    setup.failVerification(false);
    const resumed = setup.create();
    await resumed.resume(run.runId);
    expect((await resumed.wait(run.runId)).state).toBe("COMPLETED");
    const canonical = (await resumed.artifacts(run.runId)).find(entry => entry.kind === "canonical-issues");
    const set = JSON.parse((await resumed.artifact(run.runId, canonical?.artifactId ?? "") as { content: string }).content);
    expect(set).toMatchObject({ issues: [{ coverage: { missingReviewers: [] } }] });
    expect(set.issues[0].coverage.reviewedBy).toHaveLength(2);
  });

  it("dispatches low-risk reviews according to policy and records selection provenance", async () => {
    for (const [consensusPolicy, count] of [["full", 3], ["risk_weighted", 2], ["minimal", 0]] as const) {
      const { create, config, requests } = await fixture({ lowRisk: true });
      const core = create();
      const result = await core.run(runConfigSchema.parse({ ...config, consensusPolicy, maxConsensusRounds: 1 }));
      expect(result.state).toBe("COMPLETED");
      expect(requests.filter(({ stage }) => stage === "review")).toHaveLength(count);
      const round = (await core.artifacts(result.runId)).find(({ kind }) => kind === "peer-review-round-1");
      if (round === undefined) throw new Error("ROUND_ARTIFACT_ABSENT");
      const artifact = await core.artifact(result.runId, round.artifactId) as { content: string };
      const recorded = JSON.parse(artifact.content) as { dispatches: { candidateIds: string[] }[] };
      expect(recorded.dispatches.filter(({ candidateIds }) => candidateIds.length > 0)).toHaveLength(count);
      const canonical = (await core.artifacts(result.runId)).find(entry => entry.kind === "canonical-issues");
      const set = JSON.parse((await core.artifact(result.runId, canonical?.artifactId ?? "") as { content: string }).content);
      expect.soft(set).toMatchObject({ issues: [{ coverage: { missingReviewers: [] } }] });
      expect.soft(set.limitations).not.toContain("incomplete_peer_review_coverage");
    }
  });

  it("executes heterogeneous models through every audit stage with durable provenance", async () => {
    const { create, config, requests } = await fixture();
    const core = create();
    expect(await core.estimate(config)).toMatchObject({ estimate: { costUsd: null, providerCalls: null } });
    const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    expect(new Set(requests.map(({ stage }) => stage))).toEqual(new Set(["discovery", "review", "verification", "planner", "critic"]));
    expect(result.summary).toMatchObject({ auditorCount: 3, acceptedCount: 1, limitations: expect.arrayContaining(["auditor_kind:model_auditors"]) });
    expect((await core.artifacts(result.runId)).some(({ kind }) => kind === "model-token-budget")).toBe(true);
    const artifacts = await core.artifacts(result.runId);
    const trace = artifacts.find(({ kind }) => kind.startsWith("model-activity-") && kind.endsWith("-trace"));
    if (trace === undefined) throw new Error("MODEL_TRACE_ABSENT");
    const recorded = await core.artifact(result.runId, trace.artifactId) as { content: string };
    expect(JSON.parse(recorded.content)).toMatchObject({ terminal: {
      harnessId: "arbitra-canonical", harnessVersion: "1.0.0", outcome: "success", costUsd: null,
      modelProfileVersion: expect.stringMatching(/^[a-f0-9]{64}$/u), protocolHash: expect.stringMatching(/^[a-f0-9]{64}$/u),
      promptHash: expect.stringMatching(/^[a-f0-9]{64}$/u), inputArtifactRefs: expect.arrayContaining([expect.stringMatching(/^artifacts\//u)]),
    } });
    expect(artifacts.some(({ kind }) => kind.startsWith("compiled-prompt-"))).toBe(true);
    expect((await core.gate(result.runId)).reasons).toContain("degraded_coverage");
  });

  it("resumes a failed verification without repeating completed discovery or review", async () => {
    const fixture_ = await fixture();
    fixture_.failVerification(true);
    const core = fixture_.create();
    const result = await core.run(fixture_.config);
    expect(result.state).toBe("FAILED");
    const completedCalls = fixture_.requests.filter(({ stage }) => stage !== "verification").length;
    fixture_.failVerification(false);
    const resumed = fixture_.create();
    await resumed.resume(result.runId);
    expect((await resumed.wait(result.runId)).state).toBe("COMPLETED");
    expect(fixture_.requests.filter(({ stage }) => stage === "discovery")).toHaveLength(3);
    expect(fixture_.requests.filter(({ stage }) => stage !== "verification")).toHaveLength(completedCalls + 2);
  });

  it("fails a resume whose recorded model work this build would ask for differently with the activity, the build it started on and what to do", async () => {
    // Observed live (veritra, October 25): after a code change that altered one sentence every critic batch carries, the
    // resume refused every recorded batch, and the run's reason was the bare code MODEL_ACTIVITY_INPUT_CHANGED.
    const fixture_ = await fixture();
    fixture_.failVerification(true);
    const result = await fixture_.create(undefined, {}, "45ed1d2").run(fixture_.config);
    expect(result.state).toBe("FAILED");
    const started = fixture_.create();
    const versions = (await started.artifacts(result.runId)).find(({ kind }) => kind === "environment-versions");
    expect(JSON.parse((await started.artifact(result.runId, versions?.artifactId ?? "") as { content: string }).content)).toMatchObject({ arbitra: "45ed1d2" });
    fixture_.failVerification(false);
    // A later build words each verification request differently.
    const invoke = ModelActivities.prototype.invoke;
    const reworded = vi.spyOn(ModelActivities.prototype, "invoke").mockImplementation(function <T>(this: ModelActivities, input: ModelActivityRequest<T>) {
      return invoke.call(this, input.activityId.startsWith("verification/") ? { ...input, messages: [...input.messages, { role: "user", content: "One sentence more." }] } : input) as Promise<T>;
    });
    try {
      const resumed = fixture_.create(undefined, {}, "9f3c2aa");
      await resumed.resume(result.runId);
      expect((await resumed.wait(result.runId)).state).toBe("FAILED");
      const { reason } = await resumed.overview(result.runId);
      expect(reason).toMatch(/MODEL_ACTIVITY_INPUT_CHANGED:verification\/\S+: the request this version of arbitra makes for verification\/\S+ differs from the one the run recorded, so the run cannot reuse that work\. Resume it with the arbitra version it started on, "45ed1d2", or start a new run\./u);
    } finally { reworded.mockRestore(); }
  });

  it("honors a zero verification question budget and rejects invalid limits", async () => {
    const { create, config, requests } = await fixture();
    for (const maximum of [-1, 1.5, "4"]) expect(runConfigSchema.safeParse({ ...config, verification: { maxModelQuestionsPerRound: maximum } }).success).toBe(false);
    const bounded = runConfigSchema.parse({ ...config, verification: { maxModelQuestionsPerRound: 0 } });
    const core = create(); const result = await core.run(bounded);
    expect(result.state).toBe("COMPLETED");
    expect(requests.filter(({ stage }) => stage === "verification")).toEqual([]);
    const artifacts = await core.artifacts(result.runId);
    const metrics = artifacts.find(({ kind }) => kind === "verification-metrics");
    if (metrics === undefined) throw new Error("VERIFICATION_METRICS_ABSENT");
    const recorded = await core.artifact(result.runId, metrics.artifactId) as { content: string };
    expect(JSON.parse(recorded.content)).toMatchObject({ itemCount: 1, modelCalls: 0, resolvedDisputes: 0 });
  });

  it("replays discovery into a distinct run and repeats downstream model stages", async () => {
    const { create, config, requests } = await fixture();
    const core = create(); const source = await core.run(config);
    const sourceEvents = []; for await (const event of core.events(source.runId)) sourceEvents.push(event);
    expect(source.state, JSON.stringify(sourceEvents.at(-1))).toBe("COMPLETED");
    const replay = await core.replay(source.runId, { consensusPolicy: "risk_weighted", maximumRounds: 1, criticEnabled: true });
    expect(replay.state).toBe("COMPLETED"); expect(replay.runId).not.toBe(source.runId);
    expect(requests.filter(({ stage }) => stage === "discovery")).toHaveLength(3);
    expect(requests.filter(({ stage }) => stage === "planner")).toHaveLength(2);
    // Zero rounds replays the same discovery without peer review (the design audit's experiment 11).
    const reviews = requests.filter(({ stage }) => stage === "review").length;
    expect(reviews).toBeGreaterThan(0);
    const withoutReview = await core.replay(source.runId, { consensusPolicy: "risk_weighted", maximumRounds: 0, criticEnabled: true });
    expect(withoutReview.state).toBe("COMPLETED");
    expect(requests.filter(({ stage }) => stage === "review")).toHaveLength(reviews);
    expect(requests.filter(({ stage }) => stage === "discovery")).toHaveLength(3);
    expect(requests.filter(({ stage }) => stage === "planner")).toHaveLength(3);
  });

  it("replays with its source run's critic unless the request or a replacement configuration switches it", async () => {
    // The critic became a switch, off by default, on October 25, 2026; a replay still turned it on unless told not to.
    const { create, config, requests } = await fixture();
    const core = create();
    const critics = () => requests.filter(({ stage }) => stage === "critic").length;
    // The fixture switches the critic on; its replay keeps it.
    const reviewed = await core.run(config);
    expect(reviewed.state).toBe("COMPLETED");
    let before = critics();
    expect((await core.replay(reviewed.runId, { consensusPolicy: "risk_weighted", maximumRounds: 0 })).state).toBe("COMPLETED");
    expect(critics()).toBeGreaterThan(before);
    const plain = runConfigSchema.parse({ ...config, workflow: { ...config.workflow, critic: false } });
    const unreviewed = await core.run(plain);
    expect(unreviewed.state).toBe("COMPLETED");
    before = critics();
    const kept = await core.replay(unreviewed.runId, { consensusPolicy: "risk_weighted", maximumRounds: 0 });
    expect(kept.state).toBe("COMPLETED");
    expect(critics()).toBe(before);
    expect(await core.overview(kept.runId)).toMatchObject({ criticEnabled: false });
    // A replacement configuration that switches it on turns it on, and the request's own switch wins over the source's.
    const switched = await core.replay(unreviewed.runId, { mode: "audit", consensusPolicy: "risk_weighted", maximumRounds: 0, configuration: runConfigSchema.parse({ ...plain, workflow: { ...plain.workflow, critic: true } }) });
    expect(switched.state).toBe("COMPLETED");
    expect(critics()).toBeGreaterThan(before);
    expect(await core.overview(switched.runId)).toMatchObject({ criticEnabled: true });
    before = critics();
    const refused = await core.replay(reviewed.runId, { consensusPolicy: "risk_weighted", maximumRounds: 0, criticEnabled: false });
    expect(refused.state).toBe("COMPLETED");
    expect(critics()).toBe(before);
  });

  it("replays the stages after discovery with another verifier, from an identical checkout, and keeps what made discovery", async () => {
    const { create, config, requests, directory } = await fixture();
    const core = create(); const source = await core.run(config);
    expect(source.state).toBe("COMPLETED");
    const hosts = (from: number, stage: string) => [...new Set(requests.slice(from).filter((request) => request.stage === stage).map(({ url }) => new URL(url).hostname))];
    expect(hosts(0, "verification")).toEqual(["auditor-b.example"]);
    const execution = config.workflow["modelExecution"] as Record<string, unknown>;
    const swapped = runConfigSchema.parse({ ...config, workflow: { ...config.workflow, modelExecution: { ...execution, roles: { ...(execution["roles"] as Record<string, string>), verifier: "auditor-c" } } } });
    // The project moved on; a copy of what the source audited stands in for it.
    const checkout = await mkdtemp(join(tmpdir(), "arbitra-model-run-checkout-")); directories.push(checkout);
    await cp(join(directory, "a.ts"), join(checkout, "a.ts"));
    const before = requests.length;
    const replay = await core.replay(source.runId, { mode: "audit", consensusPolicy: "risk_weighted", maximumRounds: 0, criticEnabled: true, configuration: swapped, repository: checkout });
    expect(replay.state).toBe("COMPLETED");
    expect(requests.slice(before).filter(({ stage }) => stage === "discovery")).toHaveLength(0);
    expect(hosts(before, "verification")).toEqual(["auditor-c.example"]);
    expect(await create().overview(replay.runId)).toMatchObject({ repository: checkout });
    // Discovery is reused, so what produced it cannot change, and another checkout must hold the same files.
    const replayOf = (configuration: RunConfig, repository?: string) => core.replay(source.runId, { mode: "audit", consensusPolicy: "risk_weighted", maximumRounds: 0, criticEnabled: true, configuration, ...(repository === undefined ? {} : { repository }) });
    const auditor = swapped.models["auditor-a"]; if (auditor === undefined) throw new Error("FIXTURE_PROFILE_ABSENT");
    await expect(replayOf(runConfigSchema.parse({ ...swapped, models: { ...swapped.models, "auditor-a": { ...auditor, modelId: "another-model" } } }))).rejects.toThrow("REPLAY_CONFIGURATION_CHANGES_DISCOVERY:models.auditor-a");
    await expect(replayOf(runConfigSchema.parse({ ...swapped, scope: { kind: "module", modules: ["src"] } }))).rejects.toThrow("REPLAY_CONFIGURATION_CHANGES_DISCOVERY:scope");
    await expect(replayOf(runConfigSchema.parse({ ...swapped, workflow: { ...swapped.workflow, preset: "audit-balanced" } }))).rejects.toThrow("REPLAY_CONFIGURATION_CHANGES_DISCOVERY:workflow.preset");
    await writeFile(join(checkout, "a.ts"), "const value = 1;\n", "utf8");
    await expect(replayOf(swapped, checkout)).rejects.toThrow(`RUN_REPOSITORY_CHANGED:${source.runId}`);
  });

  it("suspends budget exhaustion without dispatch and survives a restart", async () => {
    const { create, config, requests } = await fixture();
    const execution = config.workflow["modelExecution"] as Record<string, unknown>;
    const bounded = runConfigSchema.parse({ ...config, workflow: { ...config.workflow, modelExecution: { ...execution, maximumTokens: 2_000 } } });
    const core = create(); const result = await core.run(bounded);
    expect(result.state).toBe("SUSPENDED_BUDGET"); expect(requests).toHaveLength(0);
    const resumed = create(); await resumed.resume(result.runId);
    expect((await resumed.wait(result.runId)).state).toBe("SUSPENDED_BUDGET"); expect(requests).toHaveLength(0);
    // A limit is only raised, and a raised one lets the paused run go on to the end.
    await expect(resumed.resume(result.runId, { maximumTokens: 1_000 })).rejects.toThrow("TOKEN_LIMIT_NOT_RAISED");
    await resumed.resume(result.runId, { maximumTokens: 50_000_000 });
    const finished = await resumed.wait(result.runId); const events = []; for await (const event of resumed.events(result.runId)) events.push(event);
    expect(finished.state, JSON.stringify(events.slice(-3))).toBe("COMPLETED"); expect(requests.length).toBeGreaterThan(0);
  });

  it("puts every candidate the review left undecided to the verifier, side by side", async () => {
    // Observed live (P20 pilot): with two questions a run, 48 of 50 undecided items stayed open and 17 were never looked at.
    const { create, config, requests, verificationFlight } = await fixture({ largePeerContext: true });
    (config.workflow["modelExecution"] as { maximumParallelCalls?: number }).maximumParallelCalls = 4;
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    const read = async <T>(kind: string) => { const descriptor = (await core.artifacts(result.runId)).find((artifact) => artifact.kind === kind); return JSON.parse((await core.artifact(result.runId, descriptor?.artifactId ?? "") as { content: string }).content) as T; };
    const metrics = await read<{ itemCount: number; modelCalls: number; deferredItemIds: string[] }>("verification-metrics");
    // One reviewer rejects and the others accept, so the review decides nothing and every candidate is asked about.
    expect(metrics.itemCount).toBeGreaterThan(1);
    expect(metrics).toMatchObject({ modelCalls: metrics.itemCount, deferredItemIds: [] });
    expect(requests.filter(({ stage }) => stage === "verification")).toHaveLength(metrics.itemCount);
    expect(verificationFlight.most).toBeGreaterThan(1);
    // By default no candidates of different review batches are compared for a merge.
    expect(requests.some(({ stage }) => stage === "merge-check")).toBe(false);
    const issues = await read<{ issues: { disposition: string; verificationOutcome: string | null }[] }>("canonical-issues");
    expect(issues.issues.every(({ disposition, verificationOutcome }) => disposition === "accepted" && verificationOutcome === "CONFIRMED")).toBe(true);
  });

  it("verifies a candidate the reviewers all accepted, asking about its places and not its finders", async () => {
    const { create, config, verificationInputs } = await fixture({ unanimousReview: true });
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    const consensus = JSON.parse((await core.artifact(result.runId, (await core.artifacts(result.runId)).find(({ kind }) => kind === "consensus-state")?.artifactId ?? "") as { content: string }).content) as { consensus: { candidates: { outcome: string }[] } };
    expect(consensus.consensus.candidates.map(({ outcome }) => outcome)).toEqual(["accepted"]);
    // The vote accepted it, and it is still checked against the source.
    expect(verificationInputs).toHaveLength(1);
    expect(verificationInputs[0]?.question).toBe("Does the source show the defect the supplied findings describe at a.ts:1?");
    // The verifier reads what each finding claims, not who found it nor how sure the finder was.
    const presented = verificationInputs[0]?.findings ?? [];
    expect(presented.length).toBeGreaterThan(0);
    expect(presented.every((finding) => finding["findingRef"] !== undefined && finding["severity"] === undefined && finding["confidence"] === undefined && finding["status"] === undefined && finding["sourceFindingId"] === undefined)).toBe(true);
    expect(JSON.stringify(presented)).not.toMatch(/auditor-[abc]/u);
  });

  it("hands a verification question the definition its cited line uses and lays its prompt out for caches, from protocol 1.1.0 on", async () => {
    const { create, config, verificationInputs } = await fixture({ unanimousReview: true, relatedSource: true });
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    expect(verificationInputs).toHaveLength(1);
    const [asked] = verificationInputs;
    expect(asked?.relatedSource?.definitions.map(({ at }) => at)).toEqual(["b.ts:1-3"]);
    // It is not mistaken for a cited file: only a.ts is carried whole, and the related source follows the files.
    expect(asked?.sourcePaths).toEqual(["a.ts"]);
    expect(asked?.keys?.slice(0, 3)).toEqual(["repository", "contextCoverage", "relatedSource"]);
    // The label names the protocol, not the question, so the prompts of all questions start alike.
    expect(asked?.label).toBe("targeted-verification@1.2.0:input-0");
    const artifacts = await core.artifacts(result.runId);
    const supplied = JSON.parse((await core.artifact(result.runId, artifacts.find(({ kind }) => kind === "verification-related-source")?.artifactId ?? "") as { content: string }).content) as { candidateId: string; definitions: number; callers: number; bytes: number; leftOut: boolean }[];
    expect(supplied).toEqual([{ candidateId: asked?.candidateId, definitions: 1, callers: 0, bytes: expect.any(Number), leftOut: false }]);
    expect(supplied[0]?.bytes).toBeGreaterThan(0);
  });

  it("asks a verification question as protocol 1.0.0 did when the run is pinned there, so its recorded answers replay", async () => {
    const { create, config, verificationInputs } = await fixture({ unanimousReview: true, relatedSource: true });
    config.protocols = { ...config.protocols, verification: "1.0.0" };
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    const [asked] = verificationInputs;
    expect(asked?.relatedSource).toBeUndefined();
    expect(asked?.keys).toEqual(["repository", "contextCoverage", "request", "findings", "executionInterpretation", "unresolvedPeerOperations"]);
    expect(asked?.label).toBe(`verification/${asked?.candidateId}/question:input-0`);
    expect((await core.artifacts(result.runId)).some(({ kind }) => kind === "verification-related-source")).toBe(false);
  });

  it("records the minimum severity even when every accepted issue is planned", async () => {
    const { create, config } = await fixture();
    (config.workflow["modelExecution"] as { planScope?: { minimumSeverity: string } }).planScope = { minimumSeverity: "medium" };
    const core = create();
    const result = await core.run(config);
    expect(result.state).toBe("COMPLETED");
    const scope = (await core.artifacts(result.runId)).find(({ kind }) => kind === "plan-scope");
    expect(scope).toBeDefined();
    const record = await core.artifact(result.runId, scope?.artifactId ?? "") as { content: string };
    expect(JSON.parse(record.content)).toEqual({ minimumSeverity: "medium", planned: [expect.any(String)], notPlanned: [] });
  });

  it("plans only the accepted issues of the run's minimum severity, ranked, and lists the rest", async () => {
    const { create, config, criticIssueIds } = await fixture({ largePeerContext: true, severities: ["low", "high", "low", "critical"] });
    (config.workflow["modelExecution"] as { planScope?: { minimumSeverity: string } }).planScope = { minimumSeverity: "high" };
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    const artifacts = await core.artifacts(result.runId);
    const read = async <T>(kind: string) => JSON.parse((await core.artifact(result.runId, artifacts.find((artifact) => artifact.kind === kind)?.artifactId ?? "") as { content: string }).content) as T;
    // The list is ranked most severe first.
    const issues = await read<{ issues: { candidateId: string; severity: string; disposition: string }[] }>("canonical-issues");
    expect(issues.issues.map(({ severity }) => severity)).toEqual(["critical", "high", "low", "low"]);
    expect((await read<{ rank: number }[]>("issue-ranking")).map(({ rank }) => rank)).toEqual([1, 2, 3, 4]);
    const high = issues.issues.filter(({ severity }) => severity !== "low").map(({ candidateId }) => candidateId);
    const plan = await read<{ acceptedIssueIds: string[] }>("plan-ir");
    expect([...plan.acceptedIssueIds].sort()).toEqual([...high].sort());
    expect(await read<{ notPlanned: { severity: string }[] }>("plan-scope")).toMatchObject({ minimumSeverity: "high", notPlanned: [{ severity: "low" }, { severity: "low" }] });
    // The critic reads the issues the plan covers.
    expect(criticIssueIds.every((ids) => ids.every((id) => high.includes(id)))).toBe(true);
  });

  it.each(["both", "no-minimum", "no-skip"])("publishes a scope decision before verification only with both settings (%s)", async mode => {
    let release = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    let started = false;
    const { create, config } = await fixture({ beforeVerification: () => { started = true; return held; } });
    if (mode !== "no-minimum") (config.workflow["modelExecution"] as { planScope?: { minimumSeverity: string } }).planScope = { minimumSeverity: "medium" };
    const core = create();
    const { runId } = await core.start(mode === "no-skip" ? config : { ...config, verification: { ...config.verification, belowPlanScope: "skip" } });
    try {
      await vi.waitFor(() => { expect(started).toBe(true); }, { timeout: 5000 });
      const progress = await core.progress(runId);
      expect(progress).toMatchObject({ state: "VERIFYING", verification: { checked: 0, total: 1 } });
      const decision = (await core.artifacts(runId)).find(entry => entry.kind === "verification-below-plan-scope");
      if (mode === "both") expect(JSON.parse((await core.artifact(runId, decision?.artifactId ?? "") as { content: string }).content)).toEqual({ minimumSeverity: "medium", candidateIds: [] });
      else expect(decision).toBeUndefined();
    } finally { release(); await core.wait(runId); }
    expect((await core.progress(runId)).verification).toBeNull();
  });

  it("keeps non-consensus issues on the gate with an empty skip list", async () => {
    const { create, config, directory } = await fixture();
    const core = create(); const { runId } = await core.run(config);
    const store = new RunStore(join(directory, ".runs", "runs"), runId);
    await store.publish("canonical-issues", { summary: { unresolvedCount: 1 }, coverage: { complete: true }, limitations: [],
      issues: [{ candidateId: "C-1", disposition: "non_consensus" }] });
    expect((await core.gate(runId)).reasons).toContain("unresolved_issues");
    await store.publish("verification-below-plan-scope", { minimumSeverity: "medium", candidateIds: [] });
    expect((await core.gate(runId)).reasons).toContain("unresolved_issues");
    await store.publish("verification-below-plan-scope", { minimumSeverity: "medium", candidateIds: ["C-1"] });
    expect((await core.gate(runId)).reasons).not.toContain("unresolved_issues");
  });

  it("verifies only the issues the plan covers when asked to, leaving the others to the peer vote", async () => {
    const { create, config, verificationInputs } = await fixture({ largePeerContext: true, severities: ["low", "high", "low", "critical"] });
    (config.workflow["modelExecution"] as { planScope?: { minimumSeverity: string } }).planScope = { minimumSeverity: "high" };
    const verifying = { ...config, verification: { ...config.verification, belowPlanScope: "skip" } };
    const core = create(); const result = await core.run(verifying);
    expect(result.state).toBe("COMPLETED");
    const artifacts = await core.artifacts(result.runId);
    const read = async <T>(kind: string) => JSON.parse((await core.artifact(result.runId, artifacts.find((artifact) => artifact.kind === kind)?.artifactId ?? "") as { content: string }).content) as T;
    const issues = await read<{ issues: { candidateId: string; severity: string; verificationOutcome: string | null }[]; limitations: string[] }>("canonical-issues");
    const low = issues.issues.filter(({ severity }) => severity === "low");
    expect(low.map(({ verificationOutcome }) => verificationOutcome)).toEqual([null, null]);
    expect(issues.issues.filter(({ severity }) => severity !== "low").every(({ verificationOutcome }) => verificationOutcome !== null)).toBe(true);
    expect((await read<{ candidateIds: string[] }>("verification-below-plan-scope")).candidateIds.sort()).toEqual(low.map(({ candidateId }) => candidateId).sort());
    expect(issues.limitations).toContain("verification_skipped_below_plan_scope:2");
    expect(verificationInputs.length).toBeGreaterThan(0);
  });

  it("checks critical and high issues with the verifier and the others with the medium verifier", async () => {
    // A cheap audit checks medium issues with Sonnet; a critical or high one always goes to the strongest checker.
    const { create, config, requests, verificationInputs } = await fixture({ largePeerContext: true, severities: ["medium", "high", "low", "critical"] });
    const roles = (config.workflow["modelExecution"] as { roles: Record<string, string> }).roles;
    roles["mediumVerifier"] = "auditor-a";
    const core = create(); const result = await core.run(config);
    expect(result.state).toBe("COMPLETED");
    const canonical = (await core.artifacts(result.runId)).find(({ kind }) => kind === "canonical-issues");
    const severity = new Map((JSON.parse((await core.artifact(result.runId, canonical?.artifactId ?? "") as { content: string }).content) as { issues: { candidateId: string; severity: string }[] }).issues.map(({ candidateId, severity: level }) => [candidateId, level]));
    const asked = requests.filter(({ stage }) => stage === "verification").map(({ url }, index) => [severity.get(verificationInputs[index]?.candidateId ?? ""), url.includes("auditor-b") ? "verifier" : url.includes("auditor-a") ? "medium verifier" : url] as const);
    expect(new Set(asked.map(([level]) => level))).toEqual(new Set(["critical", "high", "medium", "low"]));
    expect(asked.every(([level, checker]) => checker === (level === "critical" || level === "high" ? "verifier" : "medium verifier")), JSON.stringify(asked)).toBe(true);
  });

  it("merges duplicates with the merger, else with the verifier", async () => {
    const usual = await fixture({ ambiguousClustering: true });
    await usual.create().run(usual.config);
    expect(usual.requests.filter(({ stage }) => stage === "clustering").map(({ url }) => url.includes("auditor-b"))).toContain(true);
    const { create, config, requests } = await fixture({ ambiguousClustering: true });
    (config.workflow["modelExecution"] as { roles: Record<string, string> }).roles["merger"] = "auditor-c";
    const result = await create().run(config);
    expect(result.state).toBe("COMPLETED");
    const merged = requests.filter(({ stage }) => stage === "clustering");
    expect(merged.length).toBeGreaterThan(0);
    expect(merged.every(({ url }) => url.includes("auditor-c"))).toBe(true);
  });

  it.each([
    ["accept", true, 3], ["reject", true, 3], ["accept", false, 3], [undefined, false, 0],
  ] as const)("selects round three by consensus with last vote %s and conflict %s", async (vote, conflict, calls) => {
    const { create, config, reviewInputs, requests } = await fixture({
      ...(vote === undefined ? { unanimousReview: true } : { singleVote: vote }),
      ...(conflict ? { lowerSeverity: "resolved" } : {}),
    });
    const core = create();
    const result = await core.run({ ...config, maxConsensusRounds: 3 });
    expect(result.state).toBe("COMPLETED");
    expect(requests.filter(({ stage }) => stage === "conflict")).toHaveLength(conflict ? 6 : 0);
    expect(reviewInputs.filter(({ input }) => input.round === 3)).toHaveLength(calls);
  });

  it.each([false, true])("preserves a unanimous downgrade below plan scope (restart: %s)", async (restart) => {
    const { create, config, failVerification, requests } = await fixture({ lowerSeverity: "resolved", conflictResolution: "proposal-1" });
    (config.workflow["modelExecution"] as { planScope?: { minimumSeverity: string } }).planScope = { minimumSeverity: "medium" };
    failVerification(restart);
    let core = create();
    const result = await core.run(config);
    if (restart) {
      expect(result.state).toBe("FAILED");
      failVerification(false);
      core = create();
      await core.resume(result.runId);
      expect((await core.wait(result.runId)).state).toBe("COMPLETED");
    } else expect(result.state).toBe("COMPLETED");
    expect(requests.filter(({ stage }) => stage === "conflict")).toHaveLength(3);
    const artifacts = await core.artifacts(result.runId);
    const read = async (kind: string): Promise<unknown> => JSON.parse((await core.artifact(result.runId, artifacts.find((artifact) => artifact.kind === kind)?.artifactId ?? "") as { content: string }).content);
    expect(await read("board-operations")).toContainEqual(expect.objectContaining({ type: "change_severity", severity: "low", authorId: "peer-resolution" }));
    expect(await read("canonical-issues")).toMatchObject({ issues: [{ severity: "low" }] });
    expect(artifacts.some(({ kind }) => kind === "severity-restored")).toBe(false);
  });

  it.each([["one", "high"], ["two", "low"]] as const)("keeps an issue in the plan's scope unless two reviewers lower it below: lowered by %s", async (lowered, severity) => {
    // Observed live (a web app): 25 issues found at medium or higher were lowered to low by one reviewer each, so they
    // were neither verified nor planned.
    const { create, config, verificationInputs } = await fixture({ lowerSeverity: lowered });
    (config.workflow["modelExecution"] as { planScope?: { minimumSeverity: string } }).planScope = { minimumSeverity: "medium" };
    const core = create(); const result = await core.run({ ...config, verification: { ...config.verification, belowPlanScope: "skip" } });
    expect(result.state).toBe("COMPLETED");
    const artifacts = await core.artifacts(result.runId);
    const read = async <T>(kind: string) => JSON.parse((await core.artifact(result.runId, artifacts.find((artifact) => artifact.kind === kind)?.artifactId ?? "") as { content: string }).content) as T;
    const issues = (await read<{ issues: { candidateId: string; severity: string; verificationOutcome: string | null }[] }>("canonical-issues")).issues;
    expect(issues.length).toBeGreaterThan(0);
    expect(issues.every((issue) => issue.severity === severity)).toBe(true);
    if (lowered === "one") {
      expect(issues.every(({ verificationOutcome }) => verificationOutcome !== null)).toBe(true);
      expect(await read<{ issues: unknown[] }>("severity-restored")).toMatchObject({ minimumSeverity: "medium", issues: issues.map(({ candidateId }) => ({ candidateId, foundAs: "high", loweredTo: "low", by: "auditor-a", reason: "Fixture: only a developer path" })) });
    } else {
      expect(verificationInputs).toHaveLength(0);
      expect(artifacts.some(({ kind }) => kind === "severity-restored")).toBe(false);
    }
  });

  it.each(["automatic", "only", "explicit"])("selects a Gemini second opinion only by explicit choice (%s)", async mode => {
    const { create, config, requests } = await fixture({ severeRejection: "REJECTED" });
    const execution = config.workflow["modelExecution"] as { roles: { verifier: string; critic: string; planner: string; secondOpinion?: string }; endpoints: { id: string; providerId: string }[] };
    if (mode === "explicit") execution.roles.secondOpinion = "auditor-c";
    else delete execution.roles.secondOpinion;
    if (mode === "only") {
      const first = config.models["auditor-a"];
      const endpoint = execution.endpoints.find(item => item.id === "auditor-a");
      if (!first || !endpoint) throw new Error("FIXTURE_PROFILE_ABSENT");
      config.models["auditor-a"] = { ...first, provider: "google" };
      endpoint.providerId = "google";
    }
    const chosen = mode === "only" ? undefined : mode === "explicit" ? "auditor-c" : "auditor-a";
    const selection = secondOpinionProfile(execution.roles, ["auditor-c", "auditor-a", "auditor-b"], config.models);
    expect.soft(selection.profile).toBe(chosen);
    const run = { ...config, verification: { ...config.verification, secondOpinion: "severe_rejections" } };
    expect.soft(configurationDiagnostics(run).some(({ code }) => code === "MODEL_SECOND_OPINION_UNAVAILABLE")).toBe(mode === "only");
    const core = create();
    const result = await core.run(run);
    expect(result.state).toBe("COMPLETED");
    const calls = requests.filter(({ stage }) => stage === "verification");
    expect(calls).toHaveLength(chosen === undefined ? 1 : 2);
    if (chosen !== undefined) expect(calls[1]?.url).toContain(chosen);
    else {
      const artifact = (await core.artifacts(result.runId)).find(({ kind }) => kind === "canonical-issues");
      const record = await core.artifact(result.runId, artifact?.artifactId ?? "") as { content: string };
      expect(JSON.parse(record.content)).toMatchObject({ issues: [{ verificationOutcome: "STILL_NEEDS_VERIFICATION" }] });
    }
  });

  it.each([
    ["severe_rejections", "high", "STILL_NEEDS_VERIFICATION"], ["off", "high", "REJECTED"], ["severe_rejections", "medium", "REJECTED"],
  ] as const)("handles a missing second model under %s at %s severity", async (secondOpinion, severity, expected) => {
    const { create, config, requests } = await fixture({ severeRejection: "REJECTED", finding: { severity } });
    const { roles } = config.workflow["modelExecution"] as { roles: { verifier: string; secondOpinion?: string } };
    roles.secondOpinion = roles.verifier;
    const core = create();
    const result = await core.run({ ...config, verification: { ...config.verification, secondOpinion } });
    expect(result.state).toBe("COMPLETED");
    const artifact = (await core.artifacts(result.runId)).find(({ kind }) => kind === "canonical-issues");
    const set = JSON.parse((await core.artifact(result.runId, artifact?.artifactId ?? "") as { content: string }).content) as { issues: { verificationReason: string }[] };
    expect(requests.filter(({ stage }) => stage === "verification")).toHaveLength(1);
    expect(set.issues).toMatchObject([{ severity, verificationOutcome: expected }]);
    if (expected === "STILL_NEEDS_VERIFICATION") expect(set.issues[0]?.verificationReason).toMatch(/Second opinion unavailable: .*verifier/u);
  });

  it.each([["CONFIRMED", "needs_verification"], ["REJECTED", "rejected"]] as const)("asks a second model before rejecting a severe issue a reviewer backed: second answer %s", async (second, disposition) => {
    // Observed live (a web app): 12 critical or high issues a reviewer backed were rejected by one question.
    const { create, config, requests } = await fixture({ severeRejection: second });
    const core = create(); const result = await core.run({ ...config, verification: { ...config.verification, secondOpinion: "severe_rejections" } });
    expect(result.state).toBe("COMPLETED");
    const artifacts = await core.artifacts(result.runId);
    const read = async <T>(kind: string) => JSON.parse((await core.artifact(result.runId, artifacts.find((artifact) => artifact.kind === kind)?.artifactId ?? "") as { content: string }).content) as T;
    const issues = (await read<{ issues: { candidateId: string; disposition: string; verificationReason?: string }[] }>("canonical-issues")).issues;
    expect(issues.map((issue) => issue.disposition)).toEqual(issues.map(() => disposition));
    expect(requests.filter(({ stage, url }) => stage === "verification" && url.includes("auditor-c"))).toHaveLength(issues.length);
    const [issue] = issues;
    // An issue the two models disagree on says what each answered.
    expect(issue?.verificationReason).toBe(second === "REJECTED" ? "Fixture REJECTED at a.ts:1." : "The verifier rejected it: Fixture REJECTED at a.ts:1. A second model answered CONFIRMED: Fixture CONFIRMED at a.ts:1.");
    expect(await read(`verification-second-opinion-${issue?.candidateId ?? ""}`)).toMatchObject({ modelProfileId: "auditor-c", first: { outcome: "REJECTED" }, second: { outcome: second } });
  });

  it("asks a second model before rejecting any severe issue when no peer review ran", async () => {
    // Observed live (blog replay without review, October 22): 7 severe rejections, none asked a second time.
    const { create, config } = await fixture({ severeRejection: "CONFIRMED" });
    const core = create(); const result = await core.run({ ...config, maxConsensusRounds: 0, verification: { ...config.verification, secondOpinion: "severe_rejections" } });
    expect(result.state).toBe("COMPLETED");
    const artifacts = await core.artifacts(result.runId);
    expect(artifacts.filter(({ kind }) => kind.startsWith("verification-second-opinion-")).length).toBeGreaterThan(0);
  });

  it("publishes the polarity of peer supplements while keeping original findings unmarked", async () => {
    const { create, config } = await fixture({ secondFile: true, supplements: true });
    const core = create();
    const result = await core.run(config);
    expect(result.state).toBe("COMPLETED");
    const artifact = (await core.artifacts(result.runId)).find(({ kind }) => kind === "source-findings");
    const rows = JSON.parse((await core.artifact(result.runId, artifact?.artifactId ?? "") as { content: string }).content) as { supplement?: unknown }[];
    expect(rows[0]).not.toHaveProperty("supplement");
    expect(rows.flatMap(({ supplement }) => supplement ?? [])).toMatchObject(["supporting", "counter"].map(polarity => ({
      polarity, authorId: "auditor-a", operationId: expect.any(String), sourceFindingIds: expect.arrayContaining(["auditor-a/1"]),
    })));
  });

  it.each([false, true])("never rechecks a supplement as an independent claim (merge: %s)", async (merge) => {
    const { create, config, verificationInputs } = await fixture({ secondFile: true, supplements: true, ambiguousClustering: merge, verificationByPlace: true, holdingPlaces: ["b.ts:1"] });
    const core = create();
    const result = await core.run({ ...config, verification: { ...config.verification, reaskMergedPlaces: "always" } });
    expect(result.state).toBe("COMPLETED");
    expect(verificationInputs).toHaveLength(merge ? 4 : 1);
    for (const input of verificationInputs.slice(1)) {
      expect(input.question).not.toContain("b.ts");
      expect(input.findings?.filter(row => JSON.stringify(row).includes("export const other = 1;"))).toHaveLength(2);
    }
    const artifact = (await core.artifacts(result.runId)).find(({ kind }) => kind === "canonical-issues");
    expect(JSON.parse((await core.artifact(result.runId, artifact?.artifactId ?? "") as { content: string }).content)).toMatchObject({ issues: [{ verificationOutcome: "REJECTED" }] });
  });

  it.each(["low", "medium", "undecided", "unanswered", "limited", "mixed", "rejected"] as const)("uses the place verdict for a rejected merge: %s", async mode => {
    const holdingPlaces = mode === "medium" ? ["a.ts:2", "a.ts:3"] : mode === "low" || mode === "mixed" ? ["a.ts:2"] : [];
    const { create, config, requests } = await fixture({ ambiguousClustering: true, verificationByPlace: true, placeRisk: true, holdingPlaces,
      ...(mode === "undecided" || mode === "mixed" ? { undecidedPlace: "a.ts:3" } : {}),
      ...(mode === "unanswered" ? { invalidPlace: "a.ts:3" } : {}) });
    (config.workflow["modelExecution"] as { planScope?: { minimumSeverity: string } }).planScope = { minimumSeverity: "medium" };
    const core = create();
    const result = await core.run({ ...config, verification: { ...config.verification, reaskMergedPlaces: "always", secondOpinion: "severe_rejections",
      ...(mode === "limited" ? { maxModelQuestionsPerRound: 2 } : {}) } });
    expect(result.state).toBe("COMPLETED");
    const artifacts = await core.artifacts(result.runId);
    const read = async (kind: string): Promise<unknown> => JSON.parse((await core.artifact(result.runId, artifacts.find(artifact => artifact.kind === kind)?.artifactId ?? "") as { content: string }).content);
    const issues = await read("canonical-issues");
    const calls = requests.filter(({ stage }) => stage === "verification");
    if (mode === "low" || mode === "medium") {
      expect(issues).toMatchObject({ issues: [{ disposition: "accepted", claim: { title: mode === "low" ? "Risk at 2" : "Risk at 3" }, severity: mode, blocker: false }] });
      if (mode === "low") expect(await read("plan-scope")).toMatchObject({ planned: [], notPlanned: [{ severity: "low" }] });
    } else if (mode === "mixed") {
      expect(issues).toMatchObject({ issues: [{ disposition: "accepted", sourceFindingIds: ["auditor-b/1"] }],
        limitations: expect.arrayContaining(["verification_place_undecided:1"]),
        coverage: { complete: false, unexaminedSurfaces: expect.arrayContaining([expect.objectContaining({ kind: "verification_place_undecided", sourceFindingIds: ["auditor-c/1"] })]) } });
    } else if (mode === "rejected") {
      expect(issues).toMatchObject({ issues: [{ disposition: "rejected" }] });
      expect(calls).toHaveLength(5);
    } else {
      expect(issues).toMatchObject({ issues: [{ disposition: "needs_verification", verificationReason: expect.stringContaining("auditor-c/1") }] });
      expect(calls.every(call => call.url.includes("auditor-b"))).toBe(true);
    }
  });

  it("retries an empty first review before verification", async () => {
    const { create, config, reviewInputs } = await fixture({ emptyFirstReview: true });
    const core = create();
    const run = await core.run(config);
    expect(run.state).toBe("COMPLETED");
    expect(reviewInputs.map(({ input }) => input.round)).toEqual([1, 1, 1, 2, 2, 2]);
  });

  it("asks about each place of a rejected merge on its own when told to, and keeps the place that holds", async () => {
    // Observed live (P20 pilot): a merge gave a real defect another finding's title, and the question was rejected.
    const { create, config, verificationInputs } = await fixture({ ambiguousClustering: true, verificationByPlace: true });
    const core = create(); const result = await core.run({ ...config, verification: { ...config.verification, reaskMergedPlaces: "always" } });
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    const artifacts = await core.artifacts(result.runId);
    const read = async <T>(kind: string) => JSON.parse((await core.artifact(result.runId, artifacts.find((artifact) => artifact.kind === kind)?.artifactId ?? "") as { content: string }).content) as T;
    // The merged question names three places and is rejected; each place is then asked about in order.
    expect(verificationInputs.map(({ question }) => question)).toEqual([
      "Does the source show the defect the supplied findings describe at a.ts:1, a.ts:2, a.ts:3?",
      "Does the source show the defect the supplied findings describe at a.ts:1?",
      "Does the source show the defect the supplied findings describe at a.ts:2?",
      "Does the source show the defect the supplied findings describe at a.ts:3?",
    ]);
    const places = artifacts.filter(({ kind }) => kind.startsWith("verification-places-"));
    expect(places).toHaveLength(1);
    const issues = await read<{ issues: { disposition: string; verificationOutcome: string; sourceFindingIds: string[] }[] }>("canonical-issues");
    expect(issues.issues.map(({ disposition, verificationOutcome, sourceFindingIds }) => [disposition, verificationOutcome, sourceFindingIds])).toEqual([["accepted", "CONFIRMED", ["auditor-b/1"]]]);
    expect(await read<Record<string, string[]>>("verification-held-findings")).toEqual({ [Object.keys(await read<Record<string, string[]>>("verification-held-findings"))[0] ?? ""]: ["auditor-b/1"] });
  });

  it("asks about every place of a rejected merge, and keeps each place that holds", async () => {
    // Self-audit (October 19, 2026): recovery stopped at the first place confirmed, so a merge of two real defects kept one.
    const { create, config, verificationInputs } = await fixture({ ambiguousClustering: true, verificationByPlace: true, holdingPlaces: ["a.ts:1", "a.ts:3"] });
    const core = create(); const result = await core.run({ ...config, verification: { ...config.verification, reaskMergedPlaces: "always" } });
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    const artifacts = await core.artifacts(result.runId);
    const read = async <T>(kind: string) => JSON.parse((await core.artifact(result.runId, artifacts.find((artifact) => artifact.kind === kind)?.artifactId ?? "") as { content: string }).content) as T;
    expect(verificationInputs.map(({ question }) => question?.replace(/^.* at /u, ""))).toEqual(["a.ts:1, a.ts:2, a.ts:3?", "a.ts:1?", "a.ts:2?", "a.ts:3?"]);
    const issues = await read<{ issues: { disposition: string; verificationOutcome: string; sourceFindingIds: string[]; verificationReason?: string }[] }>("canonical-issues");
    expect(issues.issues.map(({ disposition, verificationOutcome, sourceFindingIds }) => [disposition, verificationOutcome, sourceFindingIds])).toEqual([["accepted", "CONFIRMED", ["auditor-a/1", "auditor-c/1"]]]);
    // The issue stands for both places, so it keeps the reason given for each.
    expect(issues.issues[0]?.verificationReason).toBe("Fixture CONFIRMED at a.ts:1. Fixture CONFIRMED at a.ts:3.");
  });

  it("asks about each place of a rejected merge on its own when the merge was asked about in a group", async () => {
    // Self-audit (October 19, 2026): a grouped answer was never re-asked place by place, so a rejected merge lost the
    // defect at its other places whenever questions shared calls.
    const { create, config, verificationInputs } = await fixture({ ambiguousClustering: true, verificationByPlace: true, placeBesideMerge: true });
    config.verification = { ...config.verification, maxQuestionsPerCall: 3, reaskMergedPlaces: "always" };
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    const artifacts = await core.artifacts(result.runId);
    const read = async <T>(kind: string) => JSON.parse((await core.artifact(result.runId, artifacts.find((artifact) => artifact.kind === kind)?.artifactId ?? "") as { content: string }).content) as T;
    expect((await read<{ candidateIds: string[] }[]>("verification-groups")).map(({ candidateIds }) => candidateIds.length)).toEqual([2]);
    // Both questions are answered together; the rejected merge is then asked about place by place.
    expect(verificationInputs.slice(2).map(({ question }) => question?.replace(/^.* at /u, ""))).toEqual(["a.ts:1?", "a.ts:2?", "a.ts:3?"]);
    const issues = (await read<{ issues: { disposition: string; sourceFindingIds: string[] }[] }>("canonical-issues")).issues;
    expect(issues.map(({ disposition, sourceFindingIds }) => [disposition, sourceFindingIds]).sort()).toEqual([["accepted", ["auditor-b/1"]], ["rejected", ["auditor-a/2"]]]);
  });

  it("by default asks about the places of a rejected merge one at a time only when they are in different files", async () => {
    // Observed (P20 pilot): re-asking every place of a rejected merged issue took 10 to 16% of a panel's tokens and
    // confirmed 7 of 50, none of them a planted defect.
    const { create, config, verificationInputs } = await fixture({ ambiguousClustering: true, verificationByPlace: true });
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    const artifacts = await core.artifacts(result.runId);
    expect(verificationInputs.map(({ question }) => question)).toEqual(["Does the source show the defect the supplied findings describe at a.ts:1, a.ts:2, a.ts:3?"]);
    expect(artifacts.some(({ kind }) => kind.startsWith("verification-places-"))).toBe(false);
    const issues = JSON.parse((await core.artifact(result.runId, artifacts.find(({ kind }) => kind === "canonical-issues")?.artifactId ?? "") as { content: string }).content) as { issues: { disposition: string; verificationOutcome: string }[] };
    expect(issues.issues.map(({ disposition, verificationOutcome }) => [disposition, verificationOutcome])).toEqual([["rejected", "REJECTED"]]);
  });

  it("keeps the verifier's sentence on why with its outcome, and hands it off with an issue it could not settle", async () => {
    // Observed on the real-project runs (October 2026): "cannot tell" and "rejected" outcomes carried no reason, so
    // checking one meant reading its tool trace.
    const { create, config } = await fixture({ largePeerContext: true, abstainAt: "a.ts:2" });
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    const artifacts = await core.artifacts(result.runId);
    const read = async <T>(kind: string) => JSON.parse((await core.artifact(result.runId, artifacts.find((artifact) => artifact.kind === kind)?.artifactId ?? "") as { content: string }).content) as T;
    const results = await read<{ candidateId: string; result: string; reason?: string }[]>("verification-results");
    const open = results.find(({ result: outcome }) => outcome === "STILL_NEEDS_VERIFICATION");
    expect(open?.reason).toBe("Fixture STILL_NEEDS_VERIFICATION at a.ts:2.");
    expect(results.filter(({ result: outcome }) => outcome === "CONFIRMED").map(({ reason }) => reason).sort()).toEqual(["a.ts:1", "a.ts:3", "a.ts:4"].map((place) => `Fixture CONFIRMED at ${place}.`).sort());
    const issues = await read<{ issues: { candidateId: string; disposition: string; verificationReason?: string }[] }>("canonical-issues");
    expect(issues.issues.find(({ candidateId }) => candidateId === open?.candidateId)).toMatchObject({ disposition: "needs_verification", verificationReason: "Fixture STILL_NEEDS_VERIFICATION at a.ts:2." });
    const tree = await read<Record<string, string>>("implementation");
    expect(tree[`issues/${open?.candidateId ?? ""}.md`]).toContain("Fixture STILL_NEEDS_VERIFICATION at a.ts:2.");
  });

  it("ranks issues by severity and how many auditors found them, not by the verifier's stated confidence, which it records", async () => {
    // Observed (nextra's carried-out plan, October 24, 2026): the verifier's confidence was 0.70 to 0.86 for right
    // and wrong verdicts alike.
    const { create, config } = await fixture({ largePeerContext: true, confidenceByLine: true });
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    const artifacts = await core.artifacts(result.runId);
    const read = async <T>(kind: string) => JSON.parse((await core.artifact(result.runId, artifacts.find((artifact) => artifact.kind === kind)?.artifactId ?? "") as { content: string }).content) as T;
    const ranking = await read<{ candidateId: string; severity: string; foundBy: number; confidence: number | null }[]>("issue-ranking");
    expect(ranking).toHaveLength(4);
    expect(new Set(ranking.map(({ severity, foundBy }) => `${severity}/${foundBy}`)).size).toBe(1);
    expect(ranking.map(({ confidence }) => confidence).sort()).toEqual([0.6, 0.7, 0.8, 0.9]);
    expect(ranking.map(({ candidateId }) => candidateId)).toEqual(ranking.map(({ candidateId }) => candidateId).sort((a, b) => a.localeCompare(b)));
  });

  it.each([1, 2])("keeps second opinions within the outer verification workers at parallelism %i", async limit => {
    const { create, config, verificationInputs, verificationFlight } = await fixture({
      largePeerContext: true, verificationByPlace: true, holdingPlaces: [], severeRejection: "REJECTED",
    });
    (config.workflow["modelExecution"] as { maximumParallelCalls?: number }).maximumParallelCalls = limit;
    const core = create();
    const result = await core.run({ ...config, verification: { ...config.verification, maxQuestionsPerCall: 2, secondOpinion: "severe_rejections", maxModelQuestionsPerRound: 8 } });
    expect(result.state).toBe("COMPLETED");
    const artifacts = await core.artifacts(result.runId);
    const read = async <T>(kind: string) => JSON.parse((await core.artifact(result.runId, artifacts.find(artifact => artifact.kind === kind)?.artifactId ?? "") as { content: string }).content) as T;
    const groups = await read<{ candidateIds: string[] }[]>("verification-groups");
    expect(groups.map(group => group.candidateIds.length)).toEqual([2, 2]);
    const opinions = verificationInputs.filter(input => input.request === undefined).map(input => input.candidateId);
    expect(opinions).toHaveLength(4);
    expect(verificationFlight.most).toBeLessThanOrEqual(limit);
    for (const { candidateIds } of groups) expect(opinions.filter(id => candidateIds.includes(id))).toEqual(candidateIds);
    const results = await read<{ candidateId: string; result: string }[]>("verification-results");
    expect(results.map(entry => entry.candidateId)).toEqual((await read<{ candidateId: string }[]>("verification-operations")).map(entry => entry.candidateId));
    expect(results.map(entry => entry.result)).toEqual(Array(4).fill("REJECTED"));
  });

  it.each(["group", "single", "unlimited"] as const)("accounts for each first question in the question allowance: %s", async mode => {
    const { create, config, verificationInputs } = await fixture(mode === "group"
      ? { ambiguousClustering: true, verificationByPlace: true, placeBesideMerge: true }
      : { largePeerContext: true, threeIssues: true });
    const core = create();
    const result = await core.run({ ...config, verification: { ...config.verification, reaskMergedPlaces: "always", maxQuestionsPerCall: mode === "group" ? 2 : 1,
      ...(mode === "unlimited" ? {} : { maxModelQuestionsPerRound: 2 }) } });
    expect(result.state).toBe("COMPLETED");
    const artifacts = await core.artifacts(result.runId);
    const read = async <T>(kind: string) => JSON.parse((await core.artifact(result.runId, artifacts.find(artifact => artifact.kind === kind)?.artifactId ?? "") as { content: string }).content) as T;
    expect(verificationInputs).toHaveLength(mode === "unlimited" ? 3 : 2);
    const omitted = artifacts.filter(({ kind }) => kind === "verification-questions-not-asked");
    expect(omitted).toHaveLength(mode === "unlimited" ? 0 : 1);
    if (mode === "unlimited") return;
    const skipped = await read<{ candidateId: string; activityId: string }[]>("verification-questions-not-asked");
    if (mode === "group") {
      expect((await read<{ candidateIds: string[] }[]>("verification-groups")).map(group => group.candidateIds.length)).toEqual([2]);
      expect(skipped).toHaveLength(3);
      expect(skipped.every(entry => entry.activityId.includes("/place/"))).toBe(true);
    } else {
      const results = await read<{ candidateId: string; result: string; reason?: string }[]>("verification-results");
      const missing = results.filter(result => !verificationInputs.some(input => input.candidateId === result.candidateId));
      expect(missing).toMatchObject([{ result: "STILL_NEEDS_VERIFICATION", reason: expect.stringContaining("limit on verification questions") }]);
      expect(skipped).toEqual(missing.map(({ candidateId }) => ({ candidateId, activityId: `verification/${candidateId}/question` })));
      const { limitations } = await read<{ limitations: string[] }>("canonical-issues");
      expect(limitations.filter(value => value.startsWith("verification_question"))).toEqual(["verification_questions_not_asked:1"]);
    }
  });

  it.each([
    ["the re-asks of a rejected merge's places", { ambiguousClustering: true, verificationByPlace: true }, { reaskMergedPlaces: "always" }, 2, 2],
    ["a second opinion", { severeRejection: "CONFIRMED" }, { secondOpinion: "severe_rejections" }, 1, 1],
    ["a failed group's questions asked one at a time", { largePeerContext: true, invalidGroupVerification: true }, { maxQuestionsPerCall: 3 }, 4, 3],
  ] as const)("keeps %s within the run's question limit", async (_, options, settings, limit, notAsked) => {
    // Self-audit (October 19, 2026): only each candidate's first question counted against `maxModelQuestionsPerRound`.
    const { create, config, requests } = await fixture(options);
    const core = create(); const result = await core.run({ ...config, verification: { ...config.verification, ...settings, maxModelQuestionsPerRound: limit } });
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    const artifacts = await core.artifacts(result.runId);
    const read = async <T>(kind: string) => JSON.parse((await core.artifact(result.runId, artifacts.find((artifact) => artifact.kind === kind)?.artifactId ?? "") as { content: string }).content) as T;
    // Count every question in a failed group once, excluding repairs to the same reply.
    const grouped = "invalidGroupVerification" in options ? (await read<{ candidateIds: string[] }[]>("verification-groups")).filter(group => group.candidateIds.length > 1) : [];
    expect(artifacts.filter(({ kind }) => kind.startsWith("verification-group-split-"))).toHaveLength(grouped.length);
    expect(requests.filter(({ stage }) => stage === "verification").length + grouped.flatMap(group => group.candidateIds).length).toBe(limit);
    expect(await read<unknown[]>("verification-questions-not-asked")).toHaveLength(notAsked);
    expect((await read<{ limitations: string[] }>("canonical-issues")).limitations).toContain(`verification_questions_not_asked:${notAsked}`);
  });

  it.each([[1, [16_000], 1, 1], [2, [16_000, 32_000], 0, 0]] as const)("counts the question sent again at a higher ceiling against the run's question limit: %s", async (limit, ceilings, unanswered, notAsked) => {
    const { create, config, requests } = await fixture({ verificationOutputLimit: "first" });
    (config.workflow["modelExecution"] as { maximumOutputTokens: number }).maximumOutputTokens = 64_000;
    const core = create(); const result = await core.run({ ...config, verification: { ...config.verification, maxModelQuestionsPerRound: limit } });
    expect(result.state).toBe("COMPLETED");
    expect(requests.filter(({ stage }) => stage === "verification").map(({ ceiling }) => ceiling)).toEqual(ceilings);
    const artifacts = await core.artifacts(result.runId);
    expect(artifacts.filter(({ kind }) => kind.startsWith("verification-unanswered-"))).toHaveLength(unanswered);
    expect(artifacts.filter(({ kind }) => kind === "verification-questions-not-asked")).toHaveLength(notAsked);
  });

  it("asks another vendor's model for a second opinion when its own model's allowance is out, and records who answered", async () => {
    // Observed live (November 11, 2026): one second opinion waited 3 h 04 on Codex's five-hour window. The critic's
    // model (auditor-c, Google) is out; the openai finder answers in its place, never the verifier's vendor.
    const { create, config, requests, quotaWhen } = await fixture({ severeRejection: "CONFIRMED" });
    quotaWhen(({ stage, url }) => stage === "verification" && url.includes("auditor-c") ? "2099-01-01T00:00:00Z" : null);
    const core = create(); const result = await core.run({ ...config, verification: { ...config.verification, secondOpinion: "severe_rejections" } });
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.slice(-3))).toBe("COMPLETED");
    const artifacts = await core.artifacts(result.runId);
    const read = async <T>(kind: string) => JSON.parse((await core.artifact(result.runId, artifacts.find((artifact) => artifact.kind === kind)?.artifactId ?? "") as { content: string }).content) as T;
    const issues = (await read<{ issues: { candidateId: string; disposition: string; verificationReason?: string }[] }>("canonical-issues")).issues;
    // The stand-in rejects it too (the fixture's models other than auditor-c reject), so the rejection stands on two vendors' word.
    expect(issues.map(({ disposition }) => disposition)).toEqual(issues.map(() => "rejected"));
    const [issue] = issues;
    expect(await read(`verification-second-opinion-${issue?.candidateId ?? ""}`)).toMatchObject({ modelProfileId: "auditor-a", askedFor: "auditor-c",
      limited: [{ modelProfileId: "auditor-c", until: "2099-01-01T00:00:00.000Z" }], first: { outcome: "REJECTED" }, second: { activityId: `verification/${issue?.candidateId ?? ""}/second-opinion/auditor-a`, outcome: "REJECTED" } });
    // Once found out, auditor-c is not asked again: one refused question, whatever the number of issues.
    expect(requests.filter(({ stage, url }) => stage === "verification" && url.includes("auditor-c"))).toHaveLength(1);
    expect(requests.filter(({ stage, url }) => stage === "verification" && url.includes("auditor-a"))).toHaveLength(issues.length);
    expect(events.filter(({ t }) => t === "optional_step_limited")).toMatchObject([{ step: "secondOpinion", from: "auditor-c", to: "auditor-a", resetsAt: "2099-01-01T00:00:00.000Z" }]);
  });

  it("leaves a severe rejection open, and goes on to the plan, when no model can give the second opinion", async () => {
    // Every model of another vendor than the verifier's is out: the issue is not rejected on one model's word, and
    // nothing waits for the reset.
    const { create, config, requests, quotaWhen } = await fixture({ severeRejection: "CONFIRMED" });
    quotaWhen(({ stage, url }) => stage === "verification" && (url.includes("auditor-c") || url.includes("auditor-a")) ? "2099-01-01T00:00:00Z" : null);
    const core = create(); const result = await core.run({ ...config, verification: { ...config.verification, secondOpinion: "severe_rejections" } });
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.slice(-3))).toBe("COMPLETED");
    const artifacts = await core.artifacts(result.runId);
    const read = async <T>(kind: string) => JSON.parse((await core.artifact(result.runId, artifacts.find((artifact) => artifact.kind === kind)?.artifactId ?? "") as { content: string }).content) as T;
    const issues = (await read<{ issues: { candidateId: string; disposition: string; verificationReason?: string }[] }>("canonical-issues")).issues;
    expect(issues.map(({ disposition }) => disposition)).toEqual(issues.map(() => "needs_verification"));
    const why = "auditor-c (auditor-c, google) limited until 2099-01-01T00:00:00.000Z; auditor-a (auditor-a, openai) limited until 2099-01-01T00:00:00.000Z";
    expect(issues[0]?.verificationReason).toBe(`The verifier rejected it: Fixture REJECTED at a.ts:1. Second opinion unavailable: ${why}.`);
    expect(await read(`verification-second-opinion-${issues[0]?.candidateId ?? ""}`)).toMatchObject({ modelProfileId: "auditor-c", unavailable: why, second: null });
    // Each was asked once and found out; the verifier's vendor (auditor-b) is never asked for the second opinion.
    expect(requests.filter(({ stage, url }) => stage === "verification" && !url.includes("auditor-b"))).toHaveLength(2);
    expect(events.filter(({ t }) => t === "optional_step_limited")).toMatchObject([{ step: "secondOpinion", from: "auditor-c", to: "auditor-a" }, { step: "secondOpinion", from: "auditor-a", to: null }]);
    expect(requests.some(({ stage }) => stage === "planner" || stage.startsWith("planner-"))).toBe(true);
  });

  it("never hands a second opinion to Gemini: when it is the only other vendor left, the severe rejection stays open", async () => {
    // The owner's rule: Gemini only does optional work (a third finder, the variant search) and is not trusted with
    // checking, which a second opinion is. The second opinion is on the openai finder, out beyond the run's wait;
    // Gemini (auditor-c), as capable and on another account, is the only other vendor than the verifier's left.
    const { create, config, requests, quotaWhen } = await fixture({ severeRejection: "CONFIRMED" });
    const execution = config.workflow["modelExecution"] as { roles: Record<string, string> };
    execution.roles = { ...execution.roles, secondOpinion: "auditor-a" };
    quotaWhen(({ stage, url }) => stage === "verification" && url.includes("auditor-a") ? "2099-01-01T00:00:00Z" : null);
    const core = create(); const result = await core.run({ ...config, verification: { ...config.verification, secondOpinion: "severe_rejections" } });
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.slice(-3))).toBe("COMPLETED");
    const artifacts = await core.artifacts(result.runId);
    const read = async <T>(kind: string) => JSON.parse((await core.artifact(result.runId, artifacts.find((artifact) => artifact.kind === kind)?.artifactId ?? "") as { content: string }).content) as T;
    const issues = (await read<{ issues: { candidateId: string; disposition: string; verificationReason?: string }[] }>("canonical-issues")).issues;
    expect(issues.length).toBeGreaterThan(0);
    expect(issues.map(({ disposition }) => disposition)).toEqual(issues.map(() => "needs_verification"));
    const why = "auditor-a (auditor-a, openai) limited until 2099-01-01T00:00:00.000Z";
    expect(issues[0]?.verificationReason).toBe(`The verifier rejected it: Fixture REJECTED at a.ts:1. Second opinion unavailable: ${why}.`);
    expect(await read(`verification-second-opinion-${issues[0]?.candidateId ?? ""}`)).toMatchObject({ modelProfileId: "auditor-a", unavailable: why, second: null });
    // Gemini is not asked a verification question at all; the second opinion's own model is asked once and found out.
    expect(requests.filter(({ stage, url }) => stage === "verification" && url.includes("auditor-c"))).toEqual([]);
    expect(requests.filter(({ stage, url }) => stage === "verification" && url.includes("auditor-a"))).toHaveLength(1);
    expect(events.filter(({ t }) => t === "optional_step_limited")).toMatchObject([{ step: "secondOpinion", from: "auditor-a", to: null }]);
  });

  it("gives a second opinion to its model's fallback when its account runs out, as any call's", async () => {
    const { create, config, requests, quotaWhen } = await fixture({ severeRejection: "CONFIRMED" });
    const execution = config.workflow["modelExecution"] as { endpoints: Record<string, unknown>[]; modelEndpoints: Record<string, string>; fallbacks?: Record<string, string> };
    const gemini = config.models["auditor-c"]; if (gemini === undefined) throw new Error("FIXTURE_PROFILE_ABSENT");
    config.models["auditor-c-backup"] = gemini;
    execution.endpoints.push({ id: "auditor-c-backup", providerId: "google", transport: "gemini-native", endpoint: "https://auditor-c-backup.example/v1", apiKeyEnvVar: "FIXTURE_KEY" });
    execution.modelEndpoints["auditor-c-backup"] = "auditor-c-backup";
    execution.fallbacks = { "auditor-c": "auditor-c-backup" };
    quotaWhen(({ stage, url }) => stage === "verification" && url.includes("auditor-c.example") ? "2099-01-01T00:00:00Z" : null);
    const core = create(); const result = await core.run({ ...config, verification: { ...config.verification, secondOpinion: "severe_rejections" } });
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.slice(-3))).toBe("COMPLETED");
    expect(events.filter(({ t }) => t === "model_route_switched")).toMatchObject([{ from: "auditor-c", to: "auditor-c-backup", reason: "credit_out" }]);
    expect(events.filter(({ t }) => t === "optional_step_limited")).toEqual([]);
    const artifacts = await core.artifacts(result.runId);
    const read = async <T>(kind: string) => JSON.parse((await core.artifact(result.runId, artifacts.find((artifact) => artifact.kind === kind)?.artifactId ?? "") as { content: string }).content) as T;
    const issues = (await read<{ issues: { candidateId: string; disposition: string }[] }>("canonical-issues")).issues;
    // The backup answers as auditor-c would: it upholds the issue, which stays open.
    expect(issues.map(({ disposition }) => disposition)).toEqual(issues.map(() => "needs_verification"));
    expect(await read(`verification-second-opinion-${issues[0]?.candidateId ?? ""}`)).toMatchObject({ modelProfileId: "auditor-c", second: { outcome: "CONFIRMED" } });
    expect(requests.filter(({ stage, url }) => stage === "verification" && url.includes("auditor-c-backup")).length).toBeGreaterThan(0);
  });

  it("keeps a second opinion's stand-in on a resume, and asks its own model again only for the questions after it", async () => {
    // The first issue's second opinion goes to a stand-in, its own model out with no reset given. The verifier's
    // allowance then runs out on the second issue, a core question, and the run pauses. Resumed once both can answer,
    // the first issue keeps the stand-in's recorded answer, and only the second issue's questions are asked.
    const { create, config, requests, quotaWhen } = await fixture({ severeRejection: "CONFIRMED", placeBesideMerge: true });
    let out = true;
    quotaWhen(({ stage, url }, user) => !out || stage !== "verification" ? null : url.includes("auditor-c") ? "" : url.includes("auditor-b") && user.includes("a.ts:4") ? "2099-01-01T00:00:00Z" : null);
    const core = create(); const result = await core.run({ ...config, verification: { ...config.verification, secondOpinion: "severe_rejections" } });
    expect(result.state).toBe("SUSPENDED_RATE_LIMIT");
    const asked = (profile: string) => requests.filter(({ stage, url }) => stage === "verification" && url.includes(profile)).length;
    expect({ a: asked("auditor-a"), c: asked("auditor-c") }).toEqual({ a: 1, c: 1 });
    out = false;
    await core.resume(result.runId);
    const finished = await core.wait(result.runId); const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(finished.state, JSON.stringify(events.slice(-3))).toBe("COMPLETED");
    // The second issue's second opinion goes to auditor-c, which answers now; the first's is not asked again of either.
    expect({ a: asked("auditor-a"), c: asked("auditor-c") }).toEqual({ a: 1, c: 2 });
    const artifacts = await core.artifacts(result.runId);
    const opinions = await Promise.all(artifacts.filter(({ kind }) => kind.startsWith("verification-second-opinion-")).map(async ({ artifactId }) => JSON.parse((await core.artifact(result.runId, artifactId) as { content: string }).content) as { modelProfileId: string; askedFor?: string }));
    expect(new Set(opinions.map(({ modelProfileId, askedFor }) => `${modelProfileId}/${askedFor ?? ""}`))).toEqual(new Set(["auditor-a/auditor-c", "auditor-c/"]));
    expect(events.filter(({ t }) => t === "optional_step_limited")).toMatchObject([{ step: "secondOpinion", from: "auditor-c", to: "auditor-a" }]);
  });

  it("leaves a severe rejection open when the question limit leaves no second opinion", async () => {
    const { create, config, requests } = await fixture({ severeRejection: "REJECTED" });
    const core = create(); const result = await core.run({ ...config, verification: { ...config.verification, secondOpinion: "severe_rejections", maxModelQuestionsPerRound: 1 } });
    expect(result.state).toBe("COMPLETED");
    const artifacts = await core.artifacts(result.runId);
    const read = async <T>(kind: string) => JSON.parse((await core.artifact(result.runId, artifacts.find((artifact) => artifact.kind === kind)?.artifactId ?? "") as { content: string }).content) as T;
    expect(requests.filter(({ stage, url }) => stage === "verification" && url.includes("auditor-c"))).toHaveLength(0);
    const issues = (await read<{ issues: { disposition: string; verificationReason?: string }[] }>("canonical-issues")).issues;
    expect(issues.map(({ disposition }) => disposition)).toEqual(["needs_verification"]);
    // The reason says the rejection stands unconfirmed, not that the source showed it.
    expect(issues[0]?.verificationReason).toBe("The verifier rejected it: Fixture REJECTED at a.ts:1. No second model was asked: the run's limit on verification questions was reached.");
  });

  it("puts questions whose claims cite the same files in one call when the run allows it, and answers each on its own", async () => {
    const { create, config, requests } = await fixture({ largePeerContext: true });
    config.verification = { ...config.verification, maxQuestionsPerCall: 3 };
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    const read = async <T>(kind: string) => { const descriptor = (await core.artifacts(result.runId)).find((artifact) => artifact.kind === kind); return JSON.parse((await core.artifact(result.runId, descriptor?.artifactId ?? "") as { content: string }).content) as T; };
    const metrics = await read<{ itemCount: number; modelCalls: number; modelQuestionCalls: number }>("verification-metrics");
    const groups = await read<{ candidateIds: string[] }[]>("verification-groups");
    // The claims cite the fixture's files, so questions share calls, three at most, and every question is in one group.
    expect(groups.every(({ candidateIds }) => candidateIds.length >= 1 && candidateIds.length <= 3)).toBe(true);
    expect(groups.length).toBeLessThan(metrics.itemCount);
    expect(new Set(groups.flatMap(({ candidateIds }) => candidateIds)).size).toBe(metrics.itemCount);
    expect(metrics).toMatchObject({ modelCalls: metrics.itemCount, modelQuestionCalls: groups.length });
    expect(requests.filter(({ stage }) => stage === "verification-group" || stage === "verification")).toHaveLength(groups.length);
    const issues = await read<{ issues: { verificationOutcome: string | null }[] }>("canonical-issues");
    expect(issues.issues.every(({ verificationOutcome }) => verificationOutcome === "CONFIRMED")).toBe(true);
  });

  it("shows a group's questions their evidence and locations under neutral names, and reads the answers back under the real ones", async () => {
    // Self-audit (October 19, 2026): a grouped call carried the finder-named IDs a single question renames.
    const { create, config, verificationInputs } = await fixture({ largePeerContext: true });
    config.verification = { ...config.verification, maxQuestionsPerCall: 3 };
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    const read = async <T>(kind: string) => { const descriptor = (await core.artifacts(result.runId)).find((artifact) => artifact.kind === kind); return JSON.parse((await core.artifact(result.runId, descriptor?.artifactId ?? "") as { content: string }).content) as T; };
    const grouped = verificationInputs.filter(({ request }) => request !== undefined);
    expect(grouped.length).toBeGreaterThan(1);
    expect(JSON.stringify(grouped.map(({ request, findings }) => [request, findings]))).not.toMatch(/auditor-[abc]/u);
    // The answers cite the neutral names and are taken as given; what is recorded is the finders' evidence.
    expect((await core.artifacts(result.runId)).some(({ kind }) => kind.startsWith("verification-group-split-"))).toBe(false);
    const operations = await read<{ citedEvidenceIds: string[] }[]>("verification-operations");
    expect(operations.flatMap(({ citedEvidenceIds }) => citedEvidenceIds).every((id) => /^auditor-[abc]\/\d+\/evidence\/auditor-[abc]-E\d+$/u.test(id))).toBe(true);
    expect(operations.every(({ citedEvidenceIds }) => citedEvidenceIds.length === 3)).toBe(true);
    // Each grouped answer keeps its own reason.
    const together = new Set(grouped.map(({ candidateId }) => candidateId));
    const reasons = (await read<{ candidateId: string; reason?: string }[]>("verification-results")).filter(({ candidateId }) => together.has(candidateId)).map(({ reason }) => reason);
    expect(reasons).toHaveLength(grouped.length);
    expect(new Set(reasons).size).toBe(reasons.length);
    expect(reasons.every((reason) => /^Fixture group CONFIRMED at a\.ts:\d+\.$/u.test(reason ?? ""))).toBe(true);
  });

  it("asks a verification question for no more than an answer takes, and a group for that much a question", async () => {
    // Observed (nextra replay with Sonnet verifying, October 24, 2026): one question wrote to the 128,000-token ceiling.
    const { create, config, requests } = await fixture({ largePeerContext: true });
    (config.workflow["modelExecution"] as { maximumOutputTokens: number }).maximumOutputTokens = 64_000;
    // The plan is still asked for in one call: with the planner protocol's suggested answers its prompt is some 800
    // bytes longer, past 80% of a 128,000-token window less the 64,000 its answer may take. The tests of a plan read
    // in parts set that up on purpose.
    (config.workflow["modelExecution"] as { maximumContextTokens?: number }).maximumContextTokens = 132_000;
    config.verification = { ...config.verification, maxQuestionsPerCall: 3 };
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    const groups = JSON.parse((await core.artifact(result.runId, (await core.artifacts(result.runId)).find(({ kind }) => kind === "verification-groups")?.artifactId ?? "") as { content: string }).content) as { candidateIds: string[] }[];
    expect(groups.map(({ candidateIds }) => candidateIds.length)).toEqual([3, 1]);
    expect(requests.filter(({ stage }) => stage === "discovery").map(({ ceiling }) => ceiling)).toEqual([64_000, 64_000, 64_000]);
    expect(requests.filter(({ stage }) => stage === "verification-group").map(({ ceiling }) => ceiling)).toEqual([48_000]);
    expect(requests.filter(({ stage }) => stage === "verification").map(({ ceiling }) => ceiling)).toEqual([16_000]);
  });

  it.each(["before", "after"])("resumes a limited group interrupted %s recording its split", async (when) => {
    const { create, config, requests, verificationInputs } = await fixture({ largePeerContext: true, limitGroup: true });
    config.verification = { ...config.verification, maxQuestionsPerCall: 3 };
    const publish = RunStore.prototype.publish;
    let second = "";
    const publishing = vi.spyOn(RunStore.prototype, "publish").mockImplementation(function (this: RunStore, kind, value, node) {
      if (kind.startsWith("verification-group-split-")) {
        if (when === "before") throw new Error("Interrupted before split");
        second = `verification/${(value as { candidateIds: string[] }).candidateIds[1]}/question`;
      }
      return publish.call(this, kind, value, node);
    });
    const invoke = ModelHarness.prototype.invoke;
    const invoking = vi.spyOn(ModelHarness.prototype, "invoke").mockImplementation(function <T>(this: ModelHarness, input: ModelActivityRequest<T>, recorded?: Parameters<ModelHarness["invoke"]>[1]) {
      if (input.activityId === second) throw new Error("Interrupted after first answer");
      return invoke.call(this, input, recorded) as Promise<T>;
    });
    const core = create();
    const result = await core.run(config).finally(() => { publishing.mockRestore(); invoking.mockRestore(); });
    expect(result.state).toBe("FAILED");
    const groups = async (app: typeof core) => {
      const artifact = (await app.artifacts(result.runId)).find(({ kind }) => kind === "verification-groups");
      return JSON.parse((await app.artifact(result.runId, artifact?.artifactId ?? "") as { content: string }).content) as { candidateIds: string[]; activityId: string }[];
    };
    const original = await groups(core);
    expect(original.map(group => group.candidateIds.length)).toEqual([3, 1]);
    const kinds = (await core.artifacts(result.runId)).map(({ kind }) => kind);
    expect(kinds).toContain(outputLimitKind(original[0]?.activityId ?? ""));
    expect(kinds.some(kind => kind.startsWith("verification-group-split-"))).toBe(when === "after");
    if (when === "after") expect(verificationInputs.map(input => input.candidateId)).toContain(original[0]?.candidateIds[0]);
    const resumed = create();
    await resumed.resume(result.runId);
    expect((await resumed.wait(result.runId)).state).toBe("COMPLETED");
    expect(await groups(resumed)).toEqual(original);
    expect(requests.filter(({ stage }) => stage === "verification-group")).toHaveLength(1);
    expect(verificationInputs.map(input => input.candidateId).sort()).toEqual(original.flatMap(group => group.candidateIds).sort());
  });

  it("asks a group's questions one at a time when the group's answer stays invalid", async () => {
    const { create, config, requests } = await fixture({ largePeerContext: true, invalidGroupVerification: true });
    config.verification = { ...config.verification, maxQuestionsPerCall: 3 };
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    const artifacts = await core.artifacts(result.runId);
    const read = async <T>(kind: string) => JSON.parse((await core.artifact(result.runId, artifacts.find((artifact) => artifact.kind === kind)?.artifactId ?? "") as { content: string }).content) as T;
    const groups = (await read<{ candidateIds: string[] }[]>("verification-groups")).filter(({ candidateIds }) => candidateIds.length > 1);
    expect(groups.length).toBeGreaterThan(0);
    expect(artifacts.filter(({ kind }) => kind.startsWith("verification-group-split-"))).toHaveLength(groups.length);
    // Every grouped question was asked again alone, and answered.
    expect(requests.filter(({ stage }) => stage === "verification")).toHaveLength(groups.flatMap(({ candidateIds }) => candidateIds).length + (await read<{ candidateIds: string[] }[]>("verification-groups")).filter(({ candidateIds }) => candidateIds.length === 1).length);
    const issues = await read<{ issues: { verificationOutcome: string | null }[] }>("canonical-issues");
    expect(issues.issues.every(({ verificationOutcome }) => verificationOutcome === "CONFIRMED")).toBe(true);
  });

  it.each(["missing", "repeated", "foreign_evidence"] as const)("asks again alone only the claim a grouped reply leaves without its own valid answer (%s)", async (fault) => {
    // The claim is neither dropped nor answered from its neighbour, the group's valid answers stand, and the group is
    // not sent again to repair one claim (a repair carries the group's whole source once more).
    const { create, config, requests, verificationInputs } = await fixture({ largePeerContext: true, partialGroupVerification: fault });
    config.verification = { ...config.verification, maxQuestionsPerCall: 3 };
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    const artifacts = await core.artifacts(result.runId);
    const read = async <T>(kind: string) => JSON.parse((await core.artifact(result.runId, artifacts.find((artifact) => artifact.kind === kind)?.artifactId ?? "") as { content: string }).content) as T;
    expect((await read<{ protocolVersion: string }>("model-protocol-targeted-verification")).protocolVersion).toBe("1.2.0");
    const groups = await read<{ candidateIds: string[]; activityId: string }[]>("verification-groups");
    const [grouped] = groups.filter(({ candidateIds }) => candidateIds.length > 1);
    expect(groups.map(({ candidateIds }) => candidateIds.length)).toEqual([3, 1]);
    // In the call, the questions stand in their order of rank; the reply failed the first of them.
    const failed = verificationInputs.find(({ request }) => request !== undefined)?.candidateId;
    expect(grouped?.candidateIds).toContain(failed);
    const split = await read<{ activityId: string; candidateIds: string[]; answeredTogether: number; reason: string }>(artifacts.find(({ kind }) => kind.startsWith("verification-group-split-"))?.kind ?? "");
    expect(split).toMatchObject({ activityId: grouped?.activityId, candidateIds: [failed], answeredTogether: 2 });
    expect(split.reason).toContain(fault === "missing" ? "VERIFICATION_GROUP_ANSWER_MISSING" : fault === "repeated" ? "VERIFICATION_GROUP_ANSWER_REPEATED" : "INVALID_VERIFICATION_EVIDENCE");
    // One group call, never repaired; the failed claim's own question and the question that was alone from the start.
    expect(requests.filter(({ stage }) => stage === "verification-group")).toHaveLength(1);
    expect(requests.filter(({ stage }) => stage === "verification")).toHaveLength(2);
    const operations = await read<{ candidateId: string; verification: { activityId: string; result: string } }[]>("verification-operations");
    expect(operations.find(({ candidateId }) => candidateId === failed)?.verification).toMatchObject({ activityId: `verification/${failed}/question`, result: "CONFIRMED" });
    expect(operations.filter(({ candidateId }) => candidateId !== failed && grouped?.candidateIds.includes(candidateId) === true).map(({ verification }) => verification.activityId)).toEqual([grouped?.activityId, grouped?.activityId]);
    // Each answer keeps its own reason: the claim asked alone has a single question's, the others the group's.
    const reasons = await read<{ candidateId: string; reason?: string }[]>("verification-results");
    expect(reasons.find(({ candidateId }) => candidateId === failed)?.reason).toMatch(/^Fixture CONFIRMED at /u);
    expect(reasons.filter(({ candidateId }) => candidateId !== failed && grouped?.candidateIds.includes(candidateId) === true).every(({ reason }) => /^Fixture group CONFIRMED at /u.test(reason ?? ""))).toBe(true);
  });

  it("forms the same groups, in the same order, every time it is given the same questions", async () => {
    const groupsOf = async () => {
      const { create, config } = await fixture({ largePeerContext: true });
      config.verification = { ...config.verification, maxQuestionsPerCall: 2 };
      const core = create(); const result = await core.run(config);
      expect(result.state).toBe("COMPLETED");
      const artifacts = await core.artifacts(result.runId);
      return JSON.parse((await core.artifact(result.runId, artifacts.find(({ kind }) => kind === "verification-groups")?.artifactId ?? "") as { content: string }).content) as { candidateIds: string[]; activityId: string }[];
    };
    const first = await groupsOf();
    expect(first.map(({ candidateIds }) => candidateIds.length)).toEqual([2, 2]);
    expect(await groupsOf()).toEqual(first);
  });

  it("groups as protocol 1.1.0 did when the run is pinned there, so a run that grouped before resumes on the same calls", async () => {
    const { create, config, requests } = await fixture({ largePeerContext: true, partialGroupVerification: "missing" });
    config.verification = { ...config.verification, maxQuestionsPerCall: 3 };
    config.protocols = { ...config.protocols, "targeted-verification": "1.1.0" };
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    const artifacts = await core.artifacts(result.runId);
    const read = async <T>(kind: string) => JSON.parse((await core.artifact(result.runId, artifacts.find((artifact) => artifact.kind === kind)?.artifactId ?? "") as { content: string }).content) as T;
    // As 1.1.0 did: a reply that leaves a claim out is refused whole, repaired, and then every question is asked alone.
    const split = await read<{ candidateIds: string[]; reason: string }>(artifacts.find(({ kind }) => kind.startsWith("verification-group-split-"))?.kind ?? "");
    expect(split.candidateIds).toHaveLength(3);
    expect(split.reason).toContain("VERIFICATION_GROUP_ANSWERS_INVALID");
    expect(split).not.toHaveProperty("answeredTogether");
    expect(requests.filter(({ stage }) => stage === "verification")).toHaveLength(4);
  });

  it("asks every question as before the switches when both are off: protocol 1.1.0 and the same prompt, byte for byte", async () => {
    const promptsOf = async (verification: Record<string, string | number>) => {
      const { create, config } = await fixture({ largePeerContext: true, relatedSource: true });
      config.verification = { ...config.verification, ...verification };
      const core = create(); const result = await core.run(config);
      expect(result.state).toBe("COMPLETED");
      const artifacts = await core.artifacts(result.runId);
      const read = async <T>(artifactId: string) => JSON.parse((await core.artifact(result.runId, artifactId) as { content: string }).content) as T;
      const pinned = await read<{ protocolVersion: string }>(artifacts.find(({ kind }) => kind === "model-protocol-targeted-verification")?.artifactId ?? "");
      const prompts = (await Promise.all(artifacts.filter(({ kind, nodeId }) => kind.startsWith("compiled-prompt-") && nodeId?.startsWith("verification/") === true).map(async ({ artifactId, nodeId }) => ({ nodeId, text: (await read<{ text: string }>(artifactId)).text }))))
        .sort((a, b) => (a.nodeId ?? "") < (b.nodeId ?? "") ? -1 : 1);
      // The protocol's bytes, and so its hash, follow the checkout's line endings: the digest reads them as LF, in the
      // protocol itself and in the instruction that repeats it.
      const portable = (text: string) => {
        const [locked = "", ...rest] = text.split("\n");
        const layer = JSON.parse(locked) as { value: { protocol: { hash?: string } } };
        delete layer.value.protocol.hash;
        return [JSON.stringify(layer), ...rest].join("\n").replaceAll("\\r\\n", "\\n");
      };
      return { version: pinned.protocolVersion, prompts, digest: createHash("sha256").update(JSON.stringify(prompts.map(({ nodeId, text }) => [nodeId, portable(text)]))).digest("hex") };
    };
    const off = await promptsOf({ sourceWindow: "off" }); const one = await promptsOf({ sourceWindow: "off", maxQuestionsPerCall: 1 }); const unset = await promptsOf({});
    expect(off.prompts).toHaveLength(4);
    expect([off.version, one.version]).toEqual(["1.1.0", "1.1.0"]);
    expect(one.prompts).toEqual(off.prompts);
    // A run that sets neither may send windows, and so asks under the protocol that says how one is read.
    expect(unset.version).toBe("1.2.0");
    // The digest of the four questions' compiled prompts, taken from the build before the switches existed (148535c).
    expect(off.digest).toBe(VERIFICATION_PROMPTS_BEFORE_SWITCHES);
  });

  // The compiled first prompts of a run's verification questions, by activity, and the records the window writes.
  const windowRun = async (options: Parameters<typeof fixture>[0], verification: Record<string, string | number>, toolTurns?: number, protocol?: string) => {
    const { create, config, requests } = await fixture({ largePeerContext: true, largeCitedFile: true, ...options });
    if (protocol !== undefined) config.protocols = { ...config.protocols, "targeted-verification": protocol };
    config.verification = { ...config.verification, ...verification };
    const verifier = config.models["auditor-b"]; if (verifier === undefined) throw new Error("FIXTURE_PROFILE_ABSENT");
    if (toolTurns !== undefined) verifier.quirks = { ...verifier.quirks, toolLoopLimit: toolTurns };
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    const artifacts = await core.artifacts(result.runId);
    const read = async <T>(artifactId: string) => JSON.parse((await core.artifact(result.runId, artifactId) as { content: string }).content) as T;
    const prompts = new Map(await Promise.all(artifacts.filter(({ kind, nodeId }) => kind.startsWith("compiled-prompt-") && nodeId?.startsWith("verification/") === true).map(async ({ artifactId, nodeId }) => [nodeId ?? "", (await read<{ text: string }>(artifactId)).text] as const)));
    const fallbacks = await Promise.all(artifacts.filter(({ kind }) => kind.startsWith("verification-window-fallback-")).map(({ artifactId }) => read<{ activityId: string; candidateIds: string[]; askedAgainAs: string[]; firstOutcomes: (string | null)[] }>(artifactId)));
    const severities = new Map((await read<{ issues: { candidateId: string; severity: string }[] }>(artifacts.find(({ kind }) => kind === "canonical-issues")?.artifactId ?? "")).issues.map(({ candidateId, severity }) => [candidateId, severity]));
    // Each issue's verdict with the activity that gave it, as the verification operations record them.
    const operations = await read<{ candidateId: string; verification: { result: string; activityId: string } }[]>(artifacts.find(({ kind }) => kind === "verification-operations")?.artifactId ?? "");
    const results = operations.map(({ candidateId, verification: answered }) => ({ candidateId, outcome: answered.result, activityId: answered.activityId }));
    const pinned = await read<{ protocolVersion: string }>(artifacts.find(({ kind }) => kind === "model-protocol-targeted-verification")?.artifactId ?? "");
    // What a prompt carries of a.ts: the entry of its input's repository.
    const cited = (prompt: string) => {
      const [framed = ""] = (JSON.parse(prompt.split("\n")[2] ?? "{}") as { value: { artifacts: string[] } }).value.artifacts;
      const payload = JSON.parse(framed.split("\n").slice(4, -1).join("\n").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&")) as { repository: { path: string; content: string; excerpted?: boolean; lineNumbers?: string; window?: { lines: number; outline: string[]; outlineLeftOut?: number } }[] };
      return payload.repository.find(({ path }) => path === "a.ts");
    };
    return { requests, prompts, fallbacks, severities, results, version: pinned.protocolVersion, cited };
  };

  it("sends a question below high a window of a large cited file, with its lines numbered as in the file and each gap marked, and a high one the whole file", async () => {
    const { prompts, fallbacks, severities, version, cited } = await windowRun({ severities: ["medium", "high", "medium", "critical"] }, {});
    expect(version).toBe("1.2.0");
    expect(fallbacks).toEqual([]);
    const whole = "const value = null;\n".repeat(4) + Array.from({ length: 600 }, (_, index) => `export function filler${index}() {\n  return ${index};\n}\n`).join("");
    const lines = whole.split("\n");
    let windows = 0;
    for (const [activityId, prompt] of prompts) {
      const candidateId = /^verification\/(.+)\/question$/u.exec(activityId)?.[1] ?? "";
      const entry = cited(prompt);
      if (["high", "critical"].includes(severities.get(candidateId) ?? "")) {
        // A critical or high issue keeps the whole file, and is not told of windows.
        expect(entry).toMatchObject({ content: whole });
        expect(entry).not.toHaveProperty("window");
        expect(prompt).not.toContain("supplied as a window");
        continue;
      }
      windows += 1;
      expect(entry).toMatchObject({ excerpted: true, lineNumbers: "original_source", window: { lines: lines.length, outlineLeftOut: 450 } });
      const sent = entry?.content.split("\n") ?? [];
      // Every line sent stands under its own number in the file, the cited line among them with the 20 lines after it.
      const numbered = sent.filter((line) => /^\d+: /u.test(line));
      for (const line of numbered) { const [, number = "0", text = ""] = /^(\d+): (.*)$/u.exec(line) ?? []; expect(text).toBe(lines[Number(number) - 1]); }
      expect(numbered.slice(0, 4)).toEqual([1, 2, 3, 4].map((line) => `${line}: const value = null;`));
      expect(numbered.length).toBeGreaterThanOrEqual(21);
      // What is left out is said where it was, to the file's last line.
      const last = Number(/^(\d+): /u.exec(numbered.at(-1) ?? "")?.[1]);
      expect(sent.at(-1)).toBe(`(lines ${last + 1} to ${lines.length} omitted)`);
      expect(entry?.window?.outline).toContain("5-7 filler0");
      expect(Buffer.byteLength(entry?.content ?? "")).toBeLessThan(Buffer.byteLength(whole) / 4);
      expect(prompt).toContain("do not confirm or reject on what they might hold");
    }
    expect(windows).toBe(2);
  });

  it("sends whole files to a run that turns windows off, and to one that keeps the protocol it had before them", async () => {
    for (const [verification, selected] of [[{ sourceWindow: "off" }, undefined], [{}, "1.1.0"], [{ sourceWindow: "large_files" }, "1.1.0"]] as const) {
      const { prompts, fallbacks, version, cited } = await windowRun({ severities: ["medium", "high", "medium", "critical"] }, verification, undefined, selected);
      expect(version).toBe("1.1.0");
      expect(fallbacks).toEqual([]);
      expect(prompts.size).toBe(4);
      for (const prompt of prompts.values()) { expect(cited(prompt)).not.toHaveProperty("window"); expect(prompt).not.toContain("supplied as a window"); }
    }
  });

  it("asks a windowed question once more with whole files when its reads ran out, and takes that answer", async () => {
    const { requests, prompts, fallbacks, severities, results, cited } = await windowRun({ severities: ["medium", "high", "medium", "critical"], readsPastLimit: true }, {}, 2);
    const medium = [...severities].filter(([, severity]) => severity === "medium").map(([candidateId]) => candidateId).sort();
    expect(medium).toHaveLength(2);
    // Each windowed question read until its two tool turns were spent, answered, and was asked again with the file whole.
    expect(fallbacks.map(({ candidateIds }) => candidateIds[0]).sort()).toEqual(medium);
    for (const { activityId, askedAgainAs, firstOutcomes } of fallbacks) {
      expect(askedAgainAs).toEqual([`${activityId}/whole-files`]);
      expect(firstOutcomes).toEqual(["CONFIRMED"]);
      expect(cited(prompts.get(activityId) ?? "")).toHaveProperty("window");
      const again = cited(prompts.get(`${activityId}/whole-files`) ?? "");
      expect(again).not.toHaveProperty("window");
      expect(again?.content.startsWith("const value = null;\n")).toBe(true);
      expect(prompts.get(`${activityId}/whole-files`)).not.toContain("supplied as a window");
    }
    expect(results.filter(({ candidateId }) => medium.includes(candidateId)).map(({ activityId }) => activityId).sort()).toEqual(medium.map((candidateId) => `verification/${candidateId}/question/whole-files`));
    // The high and critical questions were never windowed, so they asked for nothing and were asked once.
    expect(requests.filter(({ stage }) => stage === "verification-read").length).toBeGreaterThanOrEqual(4);
    expect(requests.filter(({ stage }) => stage === "verification")).toHaveLength(6);
  });

  it("leaves a windowed answer open when its reads ran out and the run's limit leaves no question to ask it whole", async () => {
    const { fallbacks, severities, results } = await windowRun({ severities: ["medium", "high", "medium", "critical"], readsPastLimit: true }, { maxModelQuestionsPerRound: 4 }, 2);
    expect(fallbacks).toEqual([]);
    for (const { candidateId, outcome } of results) expect(outcome).toBe(severities.get(candidateId) === "medium" ? "STILL_NEEDS_VERIFICATION" : "CONFIRMED");
  });

  it("windows the files of a group none of whose issues is high, and asks each of its questions whole when the group's reads ran out", async () => {
    const { prompts, fallbacks, version, cited } = await windowRun({ severities: ["medium", "medium", "medium", "medium"] }, { maxQuestionsPerCall: 2 });
    expect(version).toBe("1.2.0");
    expect(fallbacks).toEqual([]);
    const groups = [...prompts].filter(([activityId]) => activityId.startsWith("verification/group/"));
    expect(groups).toHaveLength(2);
    for (const [, prompt] of groups) { expect(cited(prompt)).toHaveProperty("window"); expect(prompt).toContain("supplied as a window"); }
  });

  it("gives a verification question only the files its candidate cites", async () => {
    // Observed live (P20 pilot): with the files of the cited files' modules added, each of 51 questions read 47 of
    // a project's 57 files, 5.3M tokens in all.
    const { create, config, verificationInputs } = await fixture({ secondFile: true, conflictingReview: true });
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    expect(verificationInputs.map(({ sourcePaths }) => sourcePaths)).toEqual([["a.ts"]]);
  });

  it.each(["higher-ceiling", "second-opinion", "unexpected"] as const)("isolates only context capacity failures during verification follow-ups (%s)", async mode => {
    const retry = mode === "higher-ceiling";
    const { create, config } = await fixture({ placeBesideMerge: true, ...(retry ? { verificationOutputLimit: "first" } : { severeRejection: "REJECTED" }) });
    (config.workflow["modelExecution"] as { maximumOutputTokens: number }).maximumOutputTokens = 64_000;
    let affected: string | undefined;
    for (const method of ["estimateInitialTokens", "estimateRequiredTokens"] as const) {
      const estimate = ModelHarness.prototype[method];
      const spy = vi.spyOn(ModelHarness.prototype, method).mockImplementation(function (this: ModelHarness, input: ModelActivityRequest<unknown>, ratio?: number) {
        if (input.activityId.startsWith("verification/") && input.activityId.endsWith(retry ? "/higher-ceiling" : "/second-opinion")) {
          affected ??= input.activityId;
          if (affected === input.activityId) {
            if (mode === "unexpected") throw new Error("UNEXPECTED_ESTIMATE_FAILURE");
            return Number.MAX_SAFE_INTEGER;
          }
        }
        return estimate.call(this, input, ratio);
      });
      onTestFinished(() => { spy.mockRestore(); });
    }
    const core = create();
    const result = await core.run({ ...config, verification: { ...config.verification, secondOpinion: "severe_rejections" } });
    expect(affected).toBeDefined();
    if (mode === "unexpected") {
      expect(result.state).toBe("FAILED");
      expect((await core.overview(result.runId)).reason).toContain("UNEXPECTED_ESTIMATE_FAILURE");
      return;
    }
    expect(result.state, (await core.overview(result.runId)).reason ?? undefined).toBe("COMPLETED");
    const artifacts = await core.artifacts(result.runId);
    const unanswered = artifacts.filter(({ kind }) => kind.startsWith("verification-unanswered-"));
    expect(unanswered).toHaveLength(1);
    const read = async (id: string) => JSON.parse((await core.artifact(result.runId, id) as { content: string }).content);
    const record = await read(unanswered[0]?.artifactId ?? "") as { candidateId: string; reason: string };
    expect(record.reason).toContain("MODEL_REQUIRED_CONTEXT_LIMIT_EXCEEDED");
    if (retry) expect(record.reason).toContain("MODEL_OUTPUT_LIMIT_REACHED");
    const { issues } = await read(artifacts.find(({ kind }) => kind === "canonical-issues")?.artifactId ?? "") as { issues: { candidateId: string; verificationOutcome: string }[] };
    expect(issues).toHaveLength(2);
    expect(issues.find(issue => issue.candidateId === record.candidateId)?.verificationOutcome).toBe("STILL_NEEDS_VERIFICATION");
    expect(issues.find(issue => issue.candidateId !== record.candidateId)?.verificationOutcome).toBe(retry ? "CONFIRMED" : "REJECTED");
  });

  it("sends a verification question that stops at its output ceiling once more at twice the ceiling, and records it", async () => {
    // Observed (a social web app, November 1, 2026): 2 of 197 questions stopped at 16,000 tokens and went unanswered.
    const { create, config, requests } = await fixture({ verificationOutputLimit: "first" });
    (config.workflow["modelExecution"] as { maximumOutputTokens: number }).maximumOutputTokens = 64_000;
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    expect(requests.filter(({ stage }) => stage === "verification").map(({ ceiling }) => ceiling)).toEqual([16_000, 32_000]);
    const artifacts = await core.artifacts(result.runId);
    const raised = artifacts.filter(({ kind }) => kind.startsWith("verification-ceiling-raised-"));
    expect(raised).toHaveLength(1);
    expect(JSON.parse((await core.artifact(result.runId, raised[0]?.artifactId ?? "") as { content: string }).content)).toMatchObject({ from: 16_000, to: 32_000, askedAgainAs: expect.stringMatching(/\/question\/higher-ceiling$/u) });
    expect(artifacts.filter(({ kind }) => kind.startsWith("verification-unanswered-"))).toHaveLength(0);
    const canonical = artifacts.find(({ kind }) => kind === "canonical-issues");
    const value = JSON.parse((await core.artifact(result.runId, canonical?.artifactId ?? "") as { content: string }).content) as { issues: { verificationOutcome: string }[] };
    expect(value.issues.map(({ verificationOutcome }) => verificationOutcome)).toEqual(["CONFIRMED"]);
  });

  it("asks a resumed run's verification question again at the higher ceiling instead of leaving it unverified", async () => {
    // A question stopped at its first ceiling, and the run broke (a usage window, a provider error) before the raised
    // attempt was answered: the resume replays the raised attempt and does not call the question too large.
    const { create, config, requests, failVerification } = await fixture({ unanimousReview: true, verificationOutputLimit: "first", relatedSource: true });
    (config.workflow["modelExecution"] as { maximumOutputTokens: number }).maximumOutputTokens = 64_000;
    failVerification(true);
    const core = create(); const result = await core.run(config);
    expect(result.state).toBe("FAILED");
    failVerification(false);
    const resumed = create(); await resumed.resume(result.runId);
    expect((await resumed.wait(result.runId)).state).toBe("COMPLETED");
    expect(requests.filter(({ stage }) => stage === "verification").map(({ ceiling }) => ceiling).at(-1)).toBe(32_000);
    const artifacts = await resumed.artifacts(result.runId);
    const read = async <T>(descriptor: { artifactId: string } | undefined) => JSON.parse((await resumed.artifact(result.runId, descriptor?.artifactId ?? "") as { content: string }).content) as T;
    expect((await read<{ issues: { verificationOutcome: string }[] }>(artifacts.find(({ kind }) => kind === "canonical-issues"))).issues.map(({ verificationOutcome }) => verificationOutcome)).toEqual(["CONFIRMED"]);
    const supplied = await Promise.all(artifacts.filter(({ kind }) => kind === "verification-related-source").map((descriptor) => read<{ leftOut: boolean }[]>(descriptor)));
    expect(supplied.at(-1)?.map(({ leftOut }) => leftOut)).toEqual([false]);
  });

  it("records a verification question unanswered when the higher ceiling is reached too, and asks no third time", async () => {
    const { create, config, requests } = await fixture({ verificationOutputLimit: "always" });
    (config.workflow["modelExecution"] as { maximumOutputTokens: number }).maximumOutputTokens = 64_000;
    const core = create(); const result = await core.run(config);
    expect(result.state).toBe("COMPLETED");
    expect(requests.filter(({ stage }) => stage === "verification").map(({ ceiling }) => ceiling)).toEqual([16_000, 32_000]);
    expect((await core.artifacts(result.runId)).filter(({ kind }) => kind.startsWith("verification-unanswered-"))).toHaveLength(1);
  });

  it("leaves a candidate open when its verification answer stays invalid, and completes the run", async () => {
    const { create, config, requests } = await fixture({ invalidVerification: true });
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    expect(requests.filter(({ stage }) => stage === "verification")).toHaveLength(1);
    const canonical = (await core.artifacts(result.runId)).find(({ kind }) => kind === "canonical-issues");
    const value = JSON.parse((await core.artifact(result.runId, canonical?.artifactId ?? "") as { content: string }).content) as { limitations: string[]; issues: { disposition: string; verificationOutcome: string }[] };
    expect(value.limitations).toContain("verification_question_unanswered:1");
    expect(value.issues.map(({ disposition, verificationOutcome }) => [disposition, verificationOutcome])).toEqual([["needs_verification", "STILL_NEEDS_VERIFICATION"]]);
  });

  it("has one critic pass and one revision by default, and reports what the revision did", async () => {
    // Observed live (P20 pilot): the critic's second reading of a revised plan was 82 calls for remarks no stage read.
    const { create, config, requests, criticIssueIds } = await fixture({ revision: "still_blocking" });
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    expect(requests.filter(({ stage }) => stage === "critic")).toHaveLength(1);
    expect(requests.filter(({ stage }) => stage === "revision")).toHaveLength(1);
    const read = async <T>(kind: string) => { const descriptor = (await core.artifacts(result.runId)).find((artifact) => artifact.kind === kind); return JSON.parse((await core.artifact(result.runId, descriptor?.artifactId ?? "") as { content: string }).content) as T; };
    const feedback = await read<{ items: { id: string; blocking: boolean }[]; revision: { rechecked: boolean; resolvedCritiqueItemIds: string[]; notRevisedCritiqueItemIds: string[] } }>("critic-feedback");
    expect(feedback.items.filter(({ blocking }) => blocking)).toHaveLength(1);
    expect(feedback.revision).toEqual({ rechecked: false, resolvedCritiqueItemIds: feedback.items.map(({ id }) => id), notRevisedCritiqueItemIds: [] });
    expect((await read<{ title: string }>("plan-ir")).title).toBe("Revised plan");
    // The critic's blocking item was worked in by the one revision, so it no longer holds the run's gate.
    expect((await core.gate(result.runId)).reasons).not.toContain("blocking_critic_feedback");
    // The critic read the issues the plan resolves, and those only.
    const plan = await read<{ acceptedIssueIds: string[] }>("plan-ir");
    expect(criticIssueIds).toEqual([plan.acceptedIssueIds]);
  });

  it.each(["linked", "missing", "explicit"] as const)("checks issue-only critique against mapped tasks and assertions: %s", async mode => {
    const { create, config, requests, critiqueInputs } = await fixture({ issueCritique: mode, revision: "still_blocking", critiqueVerdict: "DOES_NOT_HOLD" });
    (config.workflow["modelExecution"] as { roles: Record<string, string> }).roles["critiqueChecker"] = "auditor-b";
    if (mode === "missing") {
      // A new plan must pass traceability. Simulate a stale issue at the critique boundary.
      const original = ModelAuditPipeline.prototype.critique;
      const spy = vi.spyOn(ModelAuditPipeline.prototype, "critique").mockImplementation(function (this: ModelAuditPipeline, plan, issues, signal, phase) {
        return original.call(this, plan, { ...issues, issues: issues.issues.map(issue => ({ ...issue, candidateId: "C-unmapped" })) }, signal, phase);
      });
      onTestFinished(() => { spy.mockRestore(); });
    }
    const core = create();
    const run = await core.run(config);
    expect(requests.filter(request => request.stage === "critique-check")).toHaveLength(mode === "missing" ? 0 : 1);
    if (mode === "missing") {
      const artifacts = await core.artifacts(run.runId);
      const read = async (kind: string) => JSON.parse((await core.artifact(run.runId, artifacts.find(entry => entry.kind === kind)?.artifactId ?? "") as { content: string }).content);
      expect(await read("critique-checks")).toMatchObject([{ verdict: "UNCLEAR", reason: expect.stringContaining("no task") }]);
      expect(await read("critic-initial-feedback")).toMatchObject({ items: [{ blocking: true }] });
    } else {
      expect(critiqueInputs[0]?.tasks.map(task => task.id)).toEqual(["TASK-001"]);
      expect(critiqueInputs[0]?.validation.map(entry => entry.id)).toEqual(mode === "linked" ? ["VAL-001", "VAL-002"] : ["VAL-001"]);
      expect(run.state).toBe("COMPLETED");
    }
  });

  it("builds repository text once across five blocking critique checks", async () => {
    const { create, config } = await fixture({ secondFile: true, fiveBlockers: true, revision: "still_blocking", critiqueVerdict: "DOES_NOT_HOLD" });
    const execution = config.workflow["modelExecution"] as { roles: Record<string, string>; maximumParallelCalls: number };
    execution.roles["critiqueChecker"] = "auditor-b";
    execution.maximumParallelCalls = 5;
    const requests = vi.spyOn(ModelHarness.prototype, "invoke");
    const joins = new Map<string, number>();
    type Pipeline = { context: { snapshot: { files: { path: string; lines: string[] }[] } }; repository(): unknown };
    const prototype = ModelAuditPipeline.prototype as unknown as Pipeline;
    const original = prototype.repository;
    const repository = vi.spyOn(prototype, "repository").mockImplementation(function (this: Pipeline) {
      // Snapshot arrays are frozen. Count only their joins during this synchronous call.
      const files = new Map(this.context.snapshot.files.map(file => [file.lines, file.path]));
      const joinLines = Array.prototype.join;
      Array.prototype.join = function (this: string[], separator?: string) {
        const path = files.get(this);
        if (path !== undefined) joins.set(path, (joins.get(path) ?? 0) + 1);
        return joinLines.call(this, separator);
      };
      try { return original.call(this); }
      finally { Array.prototype.join = joinLines; }
    });
    onTestFinished(() => { requests.mockRestore(); repository.mockRestore(); });
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    const checks = requests.mock.calls.map(([input]) => input).filter(input => input.activityId.startsWith("critique-check/"));
    expect(checks).toHaveLength(5);
    const bodies = checks.map(({ activityId, messages }) => JSON.stringify({ activityId, messages })).sort();
    expect(createHash("sha256").update(JSON.stringify(bodies)).digest("hex")).toBe("1ec54ded2c3cbe20415f71722a77a2d4de69ba909fb54a46421b221dd26984cd");
    expect(Object.fromEntries(joins)).toEqual({ "a.ts": 1, "b.ts": 1 });
  });

  it("checks each blocking critique with the critique checker and revises only for the items that hold", async () => {
    for (const verdict of ["DOES_NOT_HOLD", "HOLDS"] as const) {
      const { create, config, requests } = await fixture({ revision: "still_blocking", critiqueVerdict: verdict });
      (config.workflow["modelExecution"] as { roles: Record<string, string> }).roles["critiqueChecker"] = "auditor-b";
      const core = create(); const result = await core.run(config);
      const events = []; for await (const event of core.events(result.runId)) events.push(event);
      expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
      expect(requests.filter(({ stage }) => stage === "critique-check").map(({ url }) => url.includes("auditor-b"))).toEqual([true]);
      const read = async <T>(kind: string) => { const descriptor = (await core.artifacts(result.runId)).find((artifact) => artifact.kind === kind); return JSON.parse((await core.artifact(result.runId, descriptor?.artifactId ?? "") as { content: string }).content) as T; };
      expect(await read<{ verdict: string }[]>("critique-checks")).toMatchObject([{ verdict }]);
      const feedback = await read<{ items: { blocking: boolean; summary: string }[] }>("critic-feedback");
      if (verdict === "DOES_NOT_HOLD") {
        // The item stays in the feedback, not blocking, with the reason; no revision is asked for and the gate is not held.
        expect(feedback.items).toMatchObject([{ blocking: false, summary: expect.stringContaining("does not hold") as unknown }]);
        expect(requests.some(({ stage }) => stage === "revision" || stage === "revision-patch")).toBe(false);
        expect((await core.gate(result.runId)).reasons).not.toContain("blocking_critic_feedback");
      } else {
        expect(feedback.items.filter(({ blocking }) => blocking)).toHaveLength(1);
        expect(requests.filter(({ stage }) => stage === "revision")).toHaveLength(1);
      }
    }
  });

  it("repairs a mislabeled testing plan inside the audit planner call", async () => {
    const { create, config, requests } = await fixture({ wrongModeOnce: true });
    (config.workflow["modelExecution"] as { maximumOutputRepairs: number }).maximumOutputRepairs = 1;
    const core = create();
    const run = await core.run(config);
    expect(requests.filter(request => request.stage === "planner")).toHaveLength(2);
    expect(run.state).toBe("COMPLETED");
    const plan = (await core.artifacts(run.runId)).find(entry => entry.kind === "plan-ir");
    expect(JSON.parse((await core.artifact(run.runId, plan?.artifactId ?? "") as { content: string }).content)).toMatchObject({ mode: "audit" });
  });

  it.each(["planner", "plan-answers", "restart"] as const)("repairs short final task IDs inside the model call and renders the handoff (%s)", async shortId => {
    const interactive = shortId === "plan-answers";
    const { create, config, requests } = await fixture({ shortId, planQuestion: interactive });
    const core = create();
    const result = await core.run(runConfigSchema.parse({ ...config, workflow: { ...config.workflow,
      ...(interactive ? { checkpoints: { mode: "interactive" }, answerCheck: false } : {}),
      modelExecution: { ...(config.workflow["modelExecution"] as object), maximumOutputRepairs: 1 },
    } }));
    if (interactive) {
      const pending = (await core.status(result.runId)).checkpoints.find(entry => entry.kind === "plan-questions");
      if (pending?.kind !== "plan-questions") throw new Error("PLAN_QUESTIONS_CHECKPOINT_ABSENT");
      await core.respondCheckpoint(result.runId, "plan-questions", { version: pending.version, answers: [{ questionId: "Q-null", answer: "Throw a typed error." }] });
    }
    if (shortId === "restart") expect(result.state).toBe("FAILED");
    if (interactive || shortId === "restart") {
      const resumed = create(); await resumed.resume(result.runId);
      expect((await resumed.wait(result.runId)).state).toBe("COMPLETED");
    } else expect(result.state).toBe("COMPLETED");
    expect(requests.filter(entry => entry.stage === (interactive ? "plan-answers" : "planner"))).toHaveLength(shortId === "restart" ? 3 : 2);
    const artifacts = await core.artifacts(result.runId);
    expect(artifacts.some(entry => entry.kind === "implementation-unavailable")).toBe(false);
    const tree = JSON.parse((await core.artifact(result.runId, artifacts.find(entry => entry.kind === "implementation")?.artifactId ?? "") as { content: string }).content) as Record<string, string>;
    expect(tree["tasks/TASK-293/task.md"]).toContain("TASK-293");
  });

  it("hands off an unexpanded outline as blocked with its question", async () => {
    const { create, config } = await fixture({ outlineOnly: true });
    const core = create();
    const result = await core.run(config);
    const artifacts = await core.artifacts(result.runId);
    expect(artifacts.some(({ kind }) => kind === "implementation-unavailable")).toBe(false);
    const tree = JSON.parse((await core.artifact(result.runId, artifacts.find(({ kind }) => kind === "implementation")?.artifactId ?? "") as { content: string }).content) as Record<string, string>;
    expect(tree["AGENTS.md"]).toContain("No task is ready");
    expect(tree["tasks/TASK-001/task.md"]).toContain("expansion-TASK-001/not-expanded");
    expect(tree["tasks/TASK-001/task.md"]).toContain("Not ready");
    expect(Object.keys(tree).some(path => path.startsWith("issues/"))).toBe(true);
  });

  it("hands off the final plan with each issue's evidence, a failing test first, and a result to report", async () => {
    const { create, config } = await fixture();
    const core = create(); const result = await core.run(config);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    const artifacts = await core.artifacts(result.runId);
    expect(artifacts.some(({ kind }) => kind === "implementation-unavailable")).toBe(false);
    const tree = JSON.parse((await core.artifact(result.runId, artifacts.find(({ kind }) => kind === "implementation")?.artifactId ?? "") as { content: string }).content) as Record<string, string>;
    const plan = JSON.parse((await core.artifact(result.runId, artifacts.find(({ kind }) => kind === "plan-ir")?.artifactId ?? "") as { content: string }).content) as { acceptedIssueIds: string[] };
    const [issueId] = plan.acceptedIssueIds;
    const issue = tree[`issues/${issueId}.md`] ?? "";
    expect(tree["AGENTS.md"]).toContain(`implementation/issues/${issueId}.md`);
    expect(tree["tasks/TASK-001/task.md"]).toContain(`implementation/issues/${issueId}.md`);
    expect(issue).toContain("## Where");
    expect(issue).toContain("a.ts:1");
    expect(issue).toContain("const value = null;");
    expect(issue).toContain("Verification: `CONFIRMED`");
    expect(issue).toContain("## Reproduce first");
    expect(JSON.parse(tree["progress.schema.json"] ?? "{}")).toMatchObject({ properties: { issues: { items: { properties: { issueId: { enum: [issueId] }, result: { enum: ["fixed", "not_reproducible", "no_change_needed", "blocked"] } } } } } });
  });

  it("gives the critic only the issues the plan has to resolve", async () => {
    // Observed live (P20 pilot): 71 issues beside a plan for 6 of them were 90 records and 30 critic calls.
    const { create, config, criticIssueIds } = await fixture({ largePeerContext: true });
    const bounded = runConfigSchema.parse({ ...config, verification: { maxModelQuestionsPerRound: 1 } });
    const core = create(); const result = await core.run(bounded);
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(result.state, JSON.stringify(events.at(-1))).toBe("COMPLETED");
    const canonical = (await core.artifacts(result.runId)).find(({ kind }) => kind === "canonical-issues");
    const issues = (JSON.parse((await core.artifact(result.runId, canonical?.artifactId ?? "") as { content: string }).content) as { issues: { candidateId: string; disposition: string }[] }).issues;
    const accepted = issues.filter(({ disposition }) => disposition === "accepted").map(({ candidateId }) => candidateId);
    expect(accepted).toHaveLength(1); expect(issues.length).toBeGreaterThan(1);
    expect(criticIssueIds).toEqual([accepted]);
  });

  it("runs a checking stage at the effort the run sets for it and sizes calls at the run's bytes a token", async () => {
    const usual = await fixture();
    const first = usual.create(); const measured = await first.run(usual.config);
    const traces = async (core: typeof first, runId: string) => Promise.all((await core.artifacts(runId)).filter(({ kind }) => /^model-activity-[a-f0-9]+-trace$/u.test(kind)).map(async ({ artifactId }) => (JSON.parse((await core.artifact(runId, artifactId) as { content: string }).content) as { terminal: { activityId: string; effortRequested: string | null } }).terminal));
    const contexts = async (core: typeof first, runId: string) => Promise.all((await core.artifacts(runId)).filter(({ kind }) => kind.startsWith("model-context-")).map(async ({ artifactId }) => JSON.parse((await core.artifact(runId, artifactId) as { content: string }).content) as { activityId: string; estimatedTokens: number }));
    const depthEffort = (await traces(first, measured.runId)).find(({ activityId }) => activityId.startsWith("peer-review/"))?.effortRequested;
    expect((await traces(first, measured.runId)).filter(({ activityId }) => !activityId.includes("/discovery")).every(({ effortRequested }) => effortRequested === depthEffort)).toBe(true);
    const { create, config } = await fixture();
    // Finding issues has an effort of its own, here one per finder; auditor-c is left out of the map.
    Object.assign(config.workflow["modelExecution"] as object, { stageEffort: { discovery: { "auditor-a": "low", "auditor-b": "medium" }, verification: "low", critic: "medium" }, estimatedBytesPerToken: 2 });
    const core = create(); const result = await core.run(config);
    expect(result.state).toBe("COMPLETED");
    const efforts = await traces(core, result.runId);
    expect(efforts.filter(({ activityId }) => activityId.startsWith("verification/")).map(({ effortRequested }) => effortRequested)).toEqual(["low"]);
    expect(efforts.filter(({ activityId }) => activityId.startsWith("critic/")).map(({ effortRequested }) => effortRequested)).toEqual(["medium"]);
    const discovery = (auditorId: string) => [...new Set(efforts.filter(({ activityId }) => activityId.startsWith(`${auditorId}/`) && activityId.includes("/discovery")).map(({ effortRequested }) => effortRequested))];
    expect([discovery("auditor-a"), discovery("auditor-b"), discovery("auditor-c")]).toEqual([["low"], ["medium"], [depthEffort]]);
    // A stage the run does not name keeps the effort of the audit depth.
    expect(efforts.filter(({ activityId }) => activityId.startsWith("peer-review/")).every(({ effortRequested }) => effortRequested === depthEffort)).toBe(true);
    // At two bytes a token the same question is counted at about half, beside the unchanged output allowance.
    const question = (list: { activityId: string; estimatedTokens: number }[]) => (list.find(({ activityId }) => activityId.startsWith("verification/"))?.estimatedTokens ?? 0) - 2_000;
    const [once, twice] = [question(await contexts(first, measured.runId)), question(await contexts(core, result.runId))];
    expect(twice).toBeGreaterThan(0);
    expect(Math.abs(once - 2 * twice)).toBeLessThanOrEqual(2);
  });

  it("reads a run whose auditors are working as finding issues, not as just created", async () => {
    // Observed live (October 25, 2026): the overview of a veritra audit read CREATED for its whole hour of discovery.
    const setup = await fixture();
    let sent: () => void = () => {};
    const dispatched = new Promise<void>((resolve) => { sent = resolve; });
    setup.blockDiscovery(sent);
    const core = setup.create(); const resource = await core.start(setup.config);
    await dispatched;
    expect((await core.overview(resource.runId)).state).toBe("DISCOVERY_RUNNING");
    expect((await core.status(resource.runId)).state).toBe("DISCOVERY_RUNNING");
    expect((await core.listRuns()).find(({ runId }) => runId === resource.runId)?.state).toBe("DISCOVERY_RUNNING");
    expect((await core.cancel(resource.runId)).state).toBe("CANCELLED");
  });

  it("records each stage's state on its way, with the time the store wrote each event", async () => {
    const { create, config } = await fixture();
    const core = create();
    const result = await core.run(config);
    expect(result.state).toBe("COMPLETED");
    const events = []; for await (const event of core.events(result.runId)) events.push(event);
    expect(events.flatMap((event) => event.t === "run_transition" ? [event.state] : [])).toEqual(["CREATED", "DISCOVERY_RUNNING", "PEER_REVIEW_RUNNING", "VERIFYING", "PLANNING", "PLAN_REVIEW", "COMPLETED"]);
    expect(events.every(({ at }) => typeof at === "string" && !Number.isNaN(Date.parse(at)))).toBe(true);
    expect(events.map(({ at }) => at ?? "")).toEqual(events.map(({ at }) => at ?? "").sort());
  });

  it("tells what a run is doing while its auditors work: the stage, since when, and nothing found yet", async () => {
    const setup = await fixture();
    let sent: () => void = () => {};
    const dispatched = new Promise<void>((resolve) => { sent = resolve; });
    setup.blockDiscovery(sent);
    const core = setup.create(); const resource = await core.start(setup.config);
    await dispatched;
    const progress = await core.progress(resource.runId);
    expect(progress).toMatchObject({ runId: resource.runId, state: "DISCOVERY_RUNNING", live: true, found: { total: 0 }, tokens: { limit: 1_000_000 }, restarted: { afterTimeout: 0, timeoutMs: 30_000 } });
    expect(progress.stages.map(({ nodeId, status }) => `${nodeId} ${status}`)).toEqual(["preflight done", "auditor-a running", "auditor-b running", "auditor-c running", "consensus waiting", "verification waiting", "planner waiting", "critic waiting"]);
    for (const stage of progress.stages.filter(({ nodeId }) => nodeId.startsWith("auditor-"))) expect(Date.parse(stage.runningSince ?? "")).not.toBeNaN();
    expect(progress.run.runningSince).not.toBeNull();
    expect(progress.auditors.map(({ auditorId, modelId, partsRead, finished }) => [auditorId, modelId, partsRead, finished])).toEqual([["auditor-a", "auditor-a", 0, false], ["auditor-b", "auditor-b", 0, false], ["auditor-c", "auditor-c", 0, false]]);
    await core.cancel(resource.runId);
    const stopped = await core.progress(resource.runId);
    expect(stopped.live).toBe(false);
    expect(stopped.run.runningSince).toBeNull();
    expect(stopped.stages.filter(({ status }) => status === "stopped").map(({ nodeId }) => nodeId)).toEqual(["auditor-a", "auditor-b", "auditor-c"]);
  });

  it("tells what a finished run did: each stage's time and tokens, the parts read and every issue found", async () => {
    const { create, config } = await fixture();
    const core = create();
    const result = await core.run(config);
    expect(result.state).toBe("COMPLETED");
    const progress = await core.progress(result.runId);
    expect(progress.stages.every(({ status, elapsedMs, endedAt }) => status === "done" && elapsedMs !== null && endedAt !== null)).toBe(true);
    expect(progress.run).toMatchObject({ runningSince: null, endedAt: expect.any(String) });
    expect(progress.auditors.map(({ partsRead, findings, finished }) => [partsRead, findings, finished])).toEqual([[1, 1, true], [1, 1, true], [1, 1, true]]);
    expect(progress.found).toMatchObject({ total: 3, bySeverity: { high: 3 } });
    expect(progress.found.items.map(({ title, path, line }) => `${title} ${path}:${line}`)).toEqual(["Null value a.ts:1", "Null value a.ts:1", "Null value a.ts:1"]);
    // Every fixture call reports 10 input and 20 output tokens.
    const traces = await core.modelTraces(result.runId);
    expect(progress.tokens.used).toBe(traces.length * 30);
    expect(progress.stages.reduce((total, { calls }) => total + calls, 0)).toBe(traces.length);
    expect(progress.stages.find(({ nodeId }) => nodeId === "consensus")?.calls).toBeGreaterThan(0);
  });

  it("cancels active model calls even if HTTP clients ignore cancellation", async () => {
    const fixture_ = await fixture();
    let sent: () => void = () => {};
    const dispatched = new Promise<void>((resolve) => { sent = resolve; });
    fixture_.blockDiscovery(sent);
    const core = fixture_.create(); const resource = await core.start(fixture_.config);
    await dispatched;
    expect((await core.cancel(resource.runId)).state).toBe("CANCELLED");
    expect((await core.gate(resource.runId)).gateStatus).toBe("failed");
  });
});
