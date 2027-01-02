import { z } from "zod";
import { runConfigSchema } from "./config.js";
import { traceQuerySchema } from "./trace-browser.js";
import { requirementsApprovalSchema } from "./feature-execution.js";
import { requirementsDraftSchema } from "./requirements.js";
import { CHECKPOINT_ID_PATTERN, checkpointResponseSchema, planQuestionAnswersSchema } from "./checkpoint-policy.js";
import { replayRequestSchema } from "./replay.js";
import { incrementalAuditSchema } from "./incremental.js";
import { BATCH_SUBMISSION_ID_PATTERN, batchResolutionRequestSchema } from "./provider-execution.js";
import { WORKFLOW_GRAPH_ID_PATTERN, WORKFLOW_GRAPH_VERSION_PATTERN, workflowGraphSaveRequestSchema, workflowGraphValidateRequestSchema } from "./workflow-graphs.js";

const idParams = { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]*$" } } } as const;
const artifactParams = { type: "object", additionalProperties: false, required: ["id", "artifactId"], properties: { ...idParams.properties, artifactId: { type: "string", minLength: 1, maxLength: 256 } } } as const;
const checkpointParams = { type: "object", additionalProperties: false, required: ["id", "checkpointId"], properties: { ...idParams.properties, checkpointId: { type: "string", minLength: 1, maxLength: 128, pattern: CHECKPOINT_ID_PATTERN.source } } } as const;
const runConfigJsonSchema = z.toJSONSchema(runConfigSchema, { target: "draft-7", unrepresentable: "any" });
const { definitions: runConfigDefinitions, ...nestedRunConfigJsonSchema } = runConfigJsonSchema as typeof runConfigJsonSchema & { definitions?: unknown };
const configurationBody = { type: "object", additionalProperties: false, required: ["name", "config"], properties: { name: { type: "string", minLength: 1, maxLength: 200 }, config: nestedRunConfigJsonSchema }, ...(runConfigDefinitions === undefined ? {} : { definitions: runConfigDefinitions }) } as const;
const workflowParams = { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string", minLength: 1, maxLength: 128, pattern: WORKFLOW_GRAPH_ID_PATTERN.source } } } as const;
const workflowVersionParams = { type: "object", additionalProperties: false, required: ["id", "version"], properties: { ...workflowParams.properties, version: { type: "string", pattern: WORKFLOW_GRAPH_VERSION_PATTERN.source } } } as const;
const jsonResponse = { 200: true, 201: true, 202: true } as const;
// Resume can add partially specified profiles. Their full validation depends on the saved run.
const resumeProfiles = {
  models: z.record(z.string(), z.unknown()).optional(),
  endpoints: z.array(z.looseObject({ id: z.string() })).optional(),
};
const nonblank = z.string().regex(/\S/u);
const profileNames = z.record(z.string(), nonblank);
const resumeRequestSchema = z.strictObject({
  maximumTokens: z.int().positive().optional(),
  maximumCostUsd: z.record(z.string(), z.number().positive()).optional(),
  leaveOut: z.array(nonblank).min(1).optional(),
  skipBelowPlanScope: z.boolean().optional(),
  reassign: z.strictObject({ ...resumeProfiles, roles: z.record(z.string(), z.string()), modelEndpoints: z.record(z.string(), z.string()).optional() }).optional(),
  addFallbacks: z.strictObject({ ...resumeProfiles, fallbacks: profileNames.refine((names) => Object.keys(names).length > 0),
    modelEndpoints: profileNames.optional() }).optional(),
});
/** Keep bodyless requests distinct from explicit null, including callers outside HTTP. */
export function assertResumeBody(body: unknown): void {
  if (body !== undefined && !resumeRequestSchema.safeParse(body).success) throw Object.assign(new Error("INVALID_RESUME_REQUEST"), { statusCode: 400 });
}
// Fastify validates an absent body as null. The handler can distinguish explicit JSON null.
const resumeBody = z.toJSONSchema(resumeRequestSchema.nullable(), { target: "draft-7", unrepresentable: "any" });
const runBody = { type: "object", additionalProperties: false, required: ["configurationId"], properties: { configurationId: idParams.properties.id, repository: { type: "string", minLength: 1 }, incremental: z.toJSONSchema(incrementalAuditSchema, { target: "draft-7" }) } } as const;
/** Start also takes the files the check showed, so a run never reads others (`Orchestrator.start`). */
const selectedPaths = { type: "array", maxItems: 10_000, items: { type: "string", minLength: 1, maxLength: 4_096 } } as const;
const startBody = { ...runBody, properties: { ...runBody.properties, checkedConfig: { type: "object" }, selection: { type: "object", additionalProperties: false, required: ["files"], properties: { files: selectedPaths, instructions: selectedPaths } } } } as const;
const comparisonSide = { type: "object", additionalProperties: false, required: ["protocolIdentity"], properties: { protocolIdentity: { type: "string", minLength: 1, maxLength: 512 }, runIds: { type: "array", items: { type: "string", minLength: 1, maxLength: 128 } } } } as const;
// HTTP query parameters arrive as text. The runtime performs bounded numeric parsing;
// request body schemas deliberately do not coerce operator-supplied JSON types.
const traceHttpQuerySchema = traceQuerySchema.omit({ offset: true, limit: true }).extend({
  offset: z.union([z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), z.string().regex(/^(0|[1-9][0-9]{0,15})$/u)]).optional(),
  limit: z.union([z.number().int().min(1).max(100), z.string().regex(/^(100|[1-9][0-9]?)$/u)]).optional(),
});

export const HTTP_ROUTE_SCHEMAS = Object.freeze({
  "POST /runs/:id/replay": { params: idParams, body: z.toJSONSchema(replayRequestSchema, { target: "draft-7", unrepresentable: "any" }), response: jsonResponse },
  "GET /runs/:id/replay": { params: idParams, response: jsonResponse },
  "GET /runs/:id/incremental": { params: idParams, response: jsonResponse },
  // Bodiless: a new Audit with the run's own settings and the run as its incremental base.
  "POST /runs/:id/incremental": { params: idParams, response: jsonResponse },
  "GET /runs/:id/batches": { params: idParams, response: jsonResponse },
  "POST /runs/:id/batches/:submissionId/resolve": { params: { ...idParams, required: ["id", "submissionId"], properties: { ...idParams.properties, submissionId: { type: "string", pattern: BATCH_SUBMISSION_ID_PATTERN.source } } }, body: z.toJSONSchema(batchResolutionRequestSchema, { target: "draft-7" }), response: jsonResponse },
  "GET /runs/:id/requirements": { params: idParams, response: jsonResponse },
  "POST /runs/:id/requirements/apply-revision": { params: idParams, body: z.toJSONSchema(z.strictObject({ artifactId: z.string().min(1) }), { target: "draft-7" }), response: jsonResponse },
  "POST /runs/:id/requirements/approve": { params: idParams, body: z.toJSONSchema(requirementsApprovalSchema, { target: "draft-7" }), response: jsonResponse },
  "POST /runs/:id/requirements/revise": { params: idParams, body: z.toJSONSchema(z.strictObject({ artifactId: z.string().min(1), draft: requirementsDraftSchema }), { target: "draft-7" }), response: jsonResponse },
  "GET /runs/:id/testing": { params: idParams, response: jsonResponse },
  "GET /runs/:id/testing/change-set": { params: idParams, response: jsonResponse },
  "GET /runs/:id/traces": { params: idParams, querystring: z.toJSONSchema(traceHttpQuerySchema, { target: "draft-7" }), response: jsonResponse },
  "GET /runs/:id/traces/:traceId": { params: { ...idParams, required: ["id", "traceId"], properties: { ...idParams.properties, traceId: { type: "string", pattern: "^(0|[1-9][0-9]*)$", maxLength: 16 } } }, response: jsonResponse },
  "GET /runs/:id/traces/:traceId/artifacts/:slot": { params: { ...idParams, required: ["id", "traceId", "slot"], properties: { ...idParams.properties, traceId: { type: "string", pattern: "^(0|[1-9][0-9]*)$", maxLength: 16 }, slot: { type: "string", pattern: "^(output|input-(0|[1-9][0-9]*))$", maxLength: 32 } } }, response: jsonResponse },
  "GET /configurations": { response: { 200: { type: "array", items: { type: "object", required: ["id", "name"], properties: { id: { type: "string" }, name: { type: "string" }, problem: { type: "string" } } } } } },
  "POST /configurations": { body: configurationBody, response: jsonResponse },
  "GET /configurations/:id": { params: idParams, response: jsonResponse },
  "PUT /configurations/:id": { params: idParams, body: configurationBody, response: jsonResponse },
  "POST /configurations/:id/duplicate": { params: idParams, body: { type: "object", additionalProperties: false, required: ["name"], properties: { name: { type: "string", minLength: 1, maxLength: 200 } } }, response: jsonResponse },
  "POST /configurations/validate": { body: runConfigJsonSchema, response: jsonResponse },
  "GET /configurations/:id/export": { params: idParams, response: jsonResponse },
  "POST /repositories/select": { body: { type: "object", additionalProperties: false, required: ["path"], properties: { path: { type: "string", minLength: 1 } } }, response: jsonResponse },
  "GET /repositories/selected": { response: jsonResponse },
  // The folders inside one folder of this computer (`FolderListing` in repository-folders.ts), and where else to start; POSTs so that another website's page cannot ask.
  "POST /repositories/folders": { body: { type: "object", additionalProperties: false, properties: { path: { type: "string", minLength: 1, maxLength: 4096 }, near: { type: "string", maxLength: 4096 } } }, response: jsonResponse },
  "POST /repositories/places": { body: { type: "object", additionalProperties: false, properties: { near: { type: "string", maxLength: 4096 } } }, response: jsonResponse },
  "POST /estimate": { body: runBody, response: jsonResponse },
  // The configuration is deliberately not schema-checked here: preflight reports schema problems itself.
  "POST /preflight": { body: { type: "object", additionalProperties: false, required: ["config"], properties: { config: { type: "object" }, repository: { type: "string", minLength: 1 } } }, response: jsonResponse },
  "GET /runs": { response: jsonResponse },
  "POST /runs": { body: startBody, response: jsonResponse },
  "GET /runs/:id": { params: idParams, response: jsonResponse },
  "GET /runs/:id/overview": { params: idParams, response: jsonResponse },
  // Read-only: what the run has done so far (`RunProgress` in run-progress.ts).
  "GET /runs/:id/progress": { params: idParams, response: jsonResponse },
  "POST /runs/:id/resume": { params: idParams, body: resumeBody, response: jsonResponse },
  // Frees a run another computer left owned; the body is the owner the page showed, so no other is freed.
  "POST /runs/:id/take-over": { params: idParams, body: { type: "object", additionalProperties: false, required: ["pid", "host", "since"], properties: { pid: { type: "integer" }, host: { type: "string", maxLength: 256 }, since: { type: "string", maxLength: 64 } } }, response: jsonResponse },
  "GET /runs/:id/events": { params: idParams },
  "POST /runs/:id/cancel": { params: idParams, response: jsonResponse },
  // A generic human checkpoint takes a decision; the reserved plan-questions checkpoint takes answers.
  "POST /runs/:id/checkpoints/:checkpointId": { params: checkpointParams, body: z.toJSONSchema(z.union([checkpointResponseSchema, planQuestionAnswersSchema]), { target: "draft-7" }), response: jsonResponse },
  "GET /runs/:id/artifacts": { params: idParams, response: jsonResponse },
  "GET /runs/:id/artifacts/:artifactId": { params: artifactParams, response: jsonResponse },
  "GET /runs/:id/metrics": { params: idParams, response: jsonResponse },
  // Operator-authored graphs: list, read one immutable version, validate (server-side,
  // authoritative) and save a new content-addressed version.
  "GET /workflows": { response: jsonResponse },
  "GET /workflows/:id": { params: workflowParams, response: jsonResponse },
  "GET /workflows/:id/versions/:version": { params: workflowVersionParams, response: jsonResponse },
  "POST /workflows/validate": { body: z.toJSONSchema(workflowGraphValidateRequestSchema, { target: "draft-7", unrepresentable: "any", io: "input" }), response: jsonResponse },
  "POST /workflows": { body: z.toJSONSchema(workflowGraphSaveRequestSchema, { target: "draft-7", unrepresentable: "any", io: "input" }), response: jsonResponse },
  "POST /runs/compare": { body: { type: "object", additionalProperties: false, required: ["a", "b"], properties: { a: comparisonSide, b: comparisonSide } }, response: jsonResponse },
} as const);

export type HttpRouteKey = keyof typeof HTTP_ROUTE_SCHEMAS;
