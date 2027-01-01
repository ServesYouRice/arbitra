import { EventStreams } from "./sse.js";
import Fastify, { type FastifyInstance, type RouteOptions } from "fastify";
import type { IncomingHttpHeaders } from "node:http";
import { HTTP_ROUTE_SCHEMAS } from "@arbitra/schemas/http-control-plane";
import { redactSecrets } from "@arbitra/security/redaction";
import { registerControlPlaneRoutes, type ControlPlaneCore, type HttpSchemas, type RouteServer } from "./routes/control-plane.js";
import { registerEvaluationRoutes, type EvaluationCore } from "./routes/evaluation.js";
import { registerTraceRoutes, type TraceCore } from "./routes/traces.js";
import { registerRequirementsRoutes, type RequirementsCore } from "./routes/requirements.js";
import { registerReplayRoutes, type ReplayCore } from "./routes/replay.js";
import { registerTestingRoutes, type TestingCore } from "./routes/testing.js";
import { registerIncrementalRoutes, type IncrementalCore } from "./routes/incremental.js";
import { registerWorkflowRoutes, type WorkflowGraphCore } from "./routes/workflows.js";
import { registerBatchRoutes, type BatchCore } from "./routes/batches.js";
import { registerProgressRoutes, type ProgressCore } from "./routes/progress.js";
import { registerFolderRoutes, type FolderCore } from "./routes/folders.js";

export const DEFAULT_SERVER_HOST = "127.0.0.1" as const;
export const DEFAULT_SERVER_PORT = 4178 as const;
export type LoopbackHost = typeof DEFAULT_SERVER_HOST | "::1";

/** This server has no authentication boundary, so it must never bind off-loopback. */
export function assertLoopbackHost(host: string): LoopbackHost {
  if (host !== DEFAULT_SERVER_HOST && host !== "::1") throw new Error(`NON_LOOPBACK_SERVER_HOST:${host}`);
  return host;
}

export interface ListeningRouteServer extends RouteServer { listen(options: { host: string; port: number }): Promise<unknown> }
/** The control plane plus, when the run store exposes metrics, the evaluation surface over the same core. */
export type ServerCore = ControlPlaneCore & { readonly evaluation?: EvaluationCore; readonly traces?: TraceCore; readonly requirements?: RequirementsCore; readonly replay?: ReplayCore; readonly testing?: TestingCore; readonly workflows?: WorkflowGraphCore; readonly incremental?: IncrementalCore; readonly batches?: BatchCore; readonly progress?: ProgressCore; readonly folders?: FolderCore };
export function buildServer(core: ServerCore, schemas: HttpSchemas = HTTP_ROUTE_SCHEMAS): FastifyInstance {
  // JSON unions must preserve their original types; coercion can turn model budgets
  // into strings while trying the first branch of a recursive JSON schema.
  // Zod emits union types such as type: ["number", "string"] for these fields, which Ajv's strictTypes
  // only accepts with allowUnionTypes; strict checks stay on for everything else.
  // Artifact IDs of model activities run to about 120 characters; Fastify refuses a path parameter over 100 by default.
  const app = Fastify({ logger: false, routerOptions: { maxParamLength: 512 }, ajv: { customOptions: { allowUnionTypes: true, coerceTypes: false, removeAdditional: false } } });
  app.addHook("onRequest", async (request, reply) => {
    reply.header("X-Frame-Options", "DENY");
    reply.header("Content-Security-Policy", "frame-ancestors 'none'");
    if (!localRequest(request.method, request.headers)) await reply.code(403).send({ error: "NON_LOCAL_CONTROL_PLANE_REQUEST" });
  });
  app.setErrorHandler((error, _request, reply) => {
    if (reply.raw.headersSent) { reply.raw.end(); return; }
    const failure = error instanceof Error ? error : new Error("Request failed");
    const secret = redactSecrets(failure.message).redactions.length > 0;
    const status = (error as { statusCode?: number }).statusCode;
    const statusCode = secret || status === undefined || status < 400 || status > 599 ? 500 : status;
    void reply.code(statusCode).send({ statusCode, error: "REQUEST_FAILED", message: secret ? "HTTP_SECRET_EGRESS_BLOCKED" : failure.message });
  });
  const adapter: RouteServer = { route(options) { app.route(options as RouteOptions); } };
  const streams = new EventStreams();
  app.addHook("preClose", async () => streams.close());
  registerAll(adapter, core, schemas, streams);
  return app;
}
export async function startServer(server: ListeningRouteServer, core: ServerCore, schemas: HttpSchemas = HTTP_ROUTE_SCHEMAS, options: { host?: string; port?: number } = {}): Promise<void> {
  registerAll(server, core, schemas);
  await server.listen({ host: assertLoopbackHost(options.host ?? DEFAULT_SERVER_HOST), port: options.port ?? DEFAULT_SERVER_PORT });
}
function registerAll(server: RouteServer, core: ServerCore, schemas: HttpSchemas, streams?: EventStreams): void {
  registerControlPlaneRoutes(server, core, schemas, streams);
  if (core.evaluation !== undefined) registerEvaluationRoutes(server, core.evaluation, schemas);
  if (core.traces !== undefined) registerTraceRoutes(server, core.traces, schemas);
  if (core.requirements !== undefined) registerRequirementsRoutes(server, core.requirements, schemas);
  if (core.replay !== undefined) registerReplayRoutes(server, core.replay, schemas);
  if (core.testing !== undefined) registerTestingRoutes(server, core.testing, schemas);
  if (core.incremental !== undefined) registerIncrementalRoutes(server, core.incremental, schemas);
  if (core.workflows !== undefined) registerWorkflowRoutes(server, core.workflows, schemas);
  if (core.batches !== undefined) registerBatchRoutes(server, core.batches, schemas);
  if (core.progress !== undefined) registerProgressRoutes(server, core.progress, schemas);
  if (core.folders !== undefined) registerFolderRoutes(server, core.folders, schemas);
}

/**
 * Whether a request comes from this server's own pages or from a program on this computer. The address must be a
 * loopback name, so a site that rebinds its name to this computer is refused. A browser's request must come from the
 * address it was sent to, the same origin exactly: a page another program serves on another port of this computer is
 * another origin. The Vite dev server forwards its own address as the host (`changeOrigin: false`), so its pages are
 * their own origin too. A request a page sends without an origin (an image's address) still says where it comes from
 * (`Sec-Fetch-Site`); only a top-level document navigation may come from another site. Frames also
 * navigate, so the destination matters. A tool on
 * this computer that sends neither header is let through: it can read the state directory anyway.
 */
function localRequest(method: string, headers: IncomingHttpHeaders): boolean {
  const own = `http://${headers.host ?? ""}`;
  if (!localUrl(own)) return false;
  if (headers.origin !== undefined && !sameOrigin(headers.origin, own)) return false;
  const site = headers["sec-fetch-site"];
  if (site === undefined || site === "same-origin" || site === "none") return true;
  return method === "GET" && headers["sec-fetch-mode"] === "navigate" && headers["sec-fetch-dest"] === "document";
}

function sameOrigin(origin: string, own: string): boolean {
  try { return new URL(origin).origin === new URL(own).origin; } catch { return false; }
}

function localUrl(value: string): boolean {
  try { const url = new URL(value); return (url.protocol === "http:" || url.protocol === "https:") && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) && url.username === "" && url.password === ""; }
  catch { return false; }
}
