import { createHash } from "node:crypto";
import type { PinnedProtocol } from "@arbitra/protocols/registry.js";
import { plannerOutputSchema } from "./answer-check.js";
import { allocateSizedContext } from "./model-context.js";
import { isCapacityError, ModelOutputLimitError } from "./context-budget.js";
import type { ModelActivityRequest } from "./model-activities.js";
import type { ModelHarness } from "./model-harness.js";
import type { PlannerCompositionPort, PlannerStage } from "./planner-context.js";
import type { RepositorySnapshot } from "./repository.js";
import type { RunStore } from "./run-store.js";

export interface HarnessStagePortOptions {
  readonly store: RunStore;
  readonly harness: ModelHarness;
  readonly snapshot: RepositorySnapshot;
  readonly protocol: PinnedProtocol;
  readonly modelProfileId: string;
  readonly signal: AbortSignal;
  readonly effort?: "low" | "medium" | "high";
  readonly maximumInputTokens: number;
  /** Opt in when composition distinguishes a recorded output stop from an input that cannot fit. */
  readonly reportOutputLimits?: boolean;
  /** See ModelActivityRequest.sourceReadBytes. */
  readonly sourceReadBytes?: number;
  /** See ModelActivityRequest.keepsReads. */
  readonly keepsReads?: boolean;
  /** Durable identity prefix for staged activities, e.g. `feature/planner/<fingerprint>`. */
  readonly stagePrefix: string;
  /** Mode-specific rules appended to every staged instruction. */
  readonly instructionSuffix: string;
  readonly artifactPrefix: string;
  readonly nodeId: string;
  /** The pre-existing one-call activity. It keeps its identity, prompt and context artifact. */
  readonly full: { readonly stageActivityId: string; readonly activityId: string; readonly instruction: string; readonly input: unknown; readonly schema: { parse(value: unknown): unknown }; readonly outputSchema: unknown; readonly contextArtifact: string };
}

/** Durable model port for staged composition behind Feature/Testing harness stages.
 * Source files stay optional/excerptable; mandatory stage records must fit whole. */
export function harnessStagePort(options: HarnessStagePortOptions): PlannerCompositionPort {
  const { protocol } = options;
  const isFull = (stage: PlannerStage) => stage.activityId === options.full.stageActivityId;
  // A planner asks for each question's suggestion from planner 1.1.0; a Feature or Testing run pinned earlier, as they
  // are unless they select it, sends the schema it sent.
  const outputSchema = (schema: unknown) => protocol.protocolId === "planner" ? plannerOutputSchema(schema, protocol.protocolVersion) : schema;
  const activityId = (stage: PlannerStage) => isFull(stage) ? options.full.activityId : `${options.stagePrefix}/${stage.activityId}`;
  const request = (stage: PlannerStage, payload: unknown): ModelActivityRequest<unknown> => ({
    activityId: activityId(stage), modelProfileId: options.modelProfileId, signal: options.signal, effort: options.effort ?? "high", ...(options.sourceReadBytes === undefined ? {} : { sourceReadBytes: options.sourceReadBytes }),
    ...(options.keepsReads === true ? { keepsReads: true } : {}),
    protocol: `${protocol.protocolId}@${protocol.protocolVersion}`, protocolAsset: protocol,
    protocolIdentity: { protocolId: protocol.protocolId, protocolVersion: protocol.protocolVersion, protocolHash: protocol.protocolHash },
    schema: isFull(stage) ? options.full.schema : stage.schema, outputSchema: outputSchema(isFull(stage) ? options.full.outputSchema : stage.jsonSchema), messages: [
      { role: "system", content: isFull(stage) ? options.full.instruction : `${stage.instruction} ${options.instructionSuffix} Source may be excerpted; consult contextCoverage and read-only source tools. Return only JSON matching the locked schema.` },
      { role: "user", content: JSON.stringify(payload) },
    ] });
  const repository = options.snapshot.files.map(({ path, lines }) => ({ path, content: lines.join("\n"), trust: "untrusted_data" }));
  /** `appended` are messages the call carries after its input (an output repair's), measured with it. */
  const allocate = async (stage: PlannerStage, appended: ModelActivityRequest<unknown>["messages"] = []) => {
    if (await options.harness.outputLimited(activityId(stage))) throw new ModelOutputLimitError(activityId(stage));
    const input = isFull(stage) ? options.full.input : stage.input;
    const record = typeof input === "object" && input !== null && !Array.isArray(input) ? input as Record<string, unknown> : { input };
    const withAppended = (payload: unknown) => { const sent = request(stage, payload); return { ...sent, messages: [...sent.messages, ...appended] }; };
    return allocateSizedContext({ ...record, repository }, {
      maximum: options.maximumInputTokens, measure: payload => options.harness.estimateInitialTokens(withAppended(payload)),
      of: source => options.harness.estimateSourceTokens(source),
    }, payload => options.harness.withinInputBudget(payload, options.maximumInputTokens));
  };
  return {
    ...(options.reportOutputLimits ? { outputLimited: (stage: PlannerStage) => options.harness.outputLimited(activityId(stage)) } : {}),
    async fits(stage) {
      try { await allocate(stage); return true; }
      catch (error) { if (isCapacityError(error)) return false; throw error; }
    },
    async call(stage) {
      const allocated = await allocate(stage);
      const kind = isFull(stage) ? options.full.contextArtifact : `${options.full.contextArtifact}-${createHash("sha256").update(activityId(stage)).digest("hex").slice(0, 24)}`;
      await options.store.publish(kind, { ...(isFull(stage) ? {} : { activityId: activityId(stage) }), ...allocated.coverage, maximumEstimatedTokens: options.maximumInputTokens }, options.nodeId);
      // A repair carries the stage's input with the validator's reason and the rejected reply after it; the optional
      // source that filled the first attempt gives way to what the repair adds, as in the audit pipeline.
      return options.harness.invoke({ ...request(stage, allocated.input), refit: async (appended) => {
        const refitted = await allocate(stage, appended);
        return { messages: [...request(stage, refitted.input).messages, ...appended], admittedAsRequired: false };
      } });
    },
    publish: (kind, value) => options.store.publish(`${options.artifactPrefix}${kind}`, value, options.nodeId),
  };
}
