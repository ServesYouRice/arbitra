import { Agent, get } from "node:http";
import { serveWebApp } from "../src/web-app.js";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { assertLoopbackHost, buildServer, DEFAULT_SERVER_HOST, startServer, type ServerCore } from "../src/main.js";
import { registerControlPlaneRoutes, type ControlPlaneCore } from "../src/routes/control-plane.js";
import { EVALUATION_ROUTE_INVENTORY } from "../src/routes/evaluation.js";
import { TRACE_ROUTE_INVENTORY } from "../src/routes/traces.js";
import { REQUIREMENTS_ROUTE_INVENTORY } from "../src/routes/requirements.js";
import { REPLAY_ROUTE_INVENTORY } from "../src/routes/replay.js";
import { TESTING_ROUTE_INVENTORY } from "../src/routes/testing.js";
import { INCREMENTAL_ROUTE_INVENTORY } from "../src/routes/incremental.js";
import { WORKFLOW_ROUTE_INVENTORY } from "../src/routes/workflows.js";
import { BATCH_ROUTE_INVENTORY } from "../src/routes/batches.js";
import { PROGRESS_ROUTE_INVENTORY, registerProgressRoutes } from "../src/routes/progress.js";
import { FOLDER_ROUTE_INVENTORY } from "../src/routes/folders.js";
import { ROUTE_INVENTORY } from "../src/routes/inventory.js";
import { HTTP_ROUTE_SCHEMAS } from "@arbitra/schemas/http-control-plane";

describe("localhost control plane contracts", () => {
  it("registers every declared schema-backed route, uses localhost and has no websocket surface", async () => {
    const server = fakeServer();
    await startServer(server, core());
    expect(server.routes.map(({ method, url }) => [method, url])).toEqual(ROUTE_INVENTORY);
    expect(server.listenOptions).toEqual({ host: "127.0.0.1", port: 4178 }); expect(DEFAULT_SERVER_HOST).toBe("127.0.0.1");
    expect(JSON.stringify(ROUTE_INVENTORY)).not.toMatch(/websocket|ws:/iu);
    expect(Object.keys(HTTP_ROUTE_SCHEMAS).sort()).toEqual([...ROUTE_INVENTORY, ...EVALUATION_ROUTE_INVENTORY, ...TRACE_ROUTE_INVENTORY, ...REQUIREMENTS_ROUTE_INVENTORY, ...REPLAY_ROUTE_INVENTORY, ...TESTING_ROUTE_INVENTORY, ...WORKFLOW_ROUTE_INVENTORY, ...INCREMENTAL_ROUTE_INVENTORY, ...BATCH_ROUTE_INVENTORY, ...PROGRESS_ROUTE_INVENTORY, ...FOLDER_ROUTE_INVENTORY].map(([method, url]) => `${method} ${url}`).sort());
    expect(assertLoopbackHost("::1")).toBe("::1");
    expect(() => assertLoopbackHost("0.0.0.0")).toThrow("NON_LOOPBACK_SERVER_HOST");
    await expect(startServer(fakeServer(), core(), HTTP_ROUTE_SCHEMAS, { host: "localhost" })).rejects.toThrow("NON_LOOPBACK_SERVER_HOST");
  });

  it("compiles the route schemas without Ajv strict-mode or Fastify deprecation warnings", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const emitWarning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    // Every route family is registered, so every schema compiles; the handlers, which the cores serve, never run here.
    const everyFamily = { ...core(), evaluation: {}, traces: {}, requirements: {}, replay: {}, testing: {}, incremental: {}, workflows: {}, batches: {}, progress: {}, folders: {} } as unknown as ServerCore;
    try {
      const app = buildServer(everyFamily);
      await app.ready();
      await app.close();
      expect(warn.mock.calls).toEqual([]);
      expect(emitWarning.mock.calls.map(([warning]) => String(warning))).toEqual([]);
    } finally {
      warn.mockRestore();
      emitWarning.mockRestore();
    }
  });

  it("round-trips canonical configurations byte-stably and rejects resolved credentials", async () => {
    const { ConfigStore } = await configStoreModule();
    const directory = await mkdtemp(join(tmpdir(), "arbitra-config-")); let next = 0;
    try {
      const store = new ConfigStore(directory, { parse(value) { if (typeof value !== "object" || value === null) throw new Error("invalid"); return value as Record<string, unknown>; } }, () => `id-${++next}`);
      const value = { models: { primary: { credentialEnvVar: "OPENAI_API_KEY", provider: "openai" } }, mode: "audit" };
      const saved = await store.save("Default", value); expect(await store.load(saved.id)).toEqual(saved);
      const duplicate = await store.duplicate(saved.id, "Copy"); expect(duplicate.config).toEqual(value);
      expect(await store.export(saved.id)).toBe('{"mode":"audit","models":{"primary":{"credentialEnvVar":"OPENAI_API_KEY","provider":"openai"}}}\n');
      expect(await readFile(join(directory, `${saved.id}.json`), "utf8")).not.toContain("resolved-secret");
      expect(() => store.validate({ apiKey: "sk-this-must-never-persist" })).toThrow("RESOLVED_CREDENTIAL_FORBIDDEN");
      await writeFile(join(directory, "spoof.json"), JSON.stringify({ id: "other", name: "Spoof", config: value }));
      await expect(store.load("spoof")).rejects.toThrow("CONFIGURATION_ID_MISMATCH:spoof");
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("supports lifecycle, SSE, cancellation, artifacts and durable checkpoint responses", async () => {
    const calls: string[] = []; const service = core(calls); const server = fakeServer(); const schemas = Object.fromEntries(ROUTE_INVENTORY.map(([method, url]) => [`${method} ${url}`, {}]));
    registerControlPlaneRoutes(server, service, schemas);
    await invoke(server, "POST", "/repositories/select", { body: { path: "fixture" } }); await invoke(server, "GET", "/repositories/selected", {}); await invoke(server, "POST", "/estimate", { body: {} }); await invoke(server, "POST", "/preflight", { body: { config: {} } }); await invoke(server, "GET", "/runs", {}); await invoke(server, "POST", "/runs", { body: {} }); await invoke(server, "GET", "/runs/:id", { params: { id: "run-1" } }); await invoke(server, "GET", "/runs/:id/overview", { params: { id: "run-1" } }); await invoke(server, "POST", "/runs/:id/resume", { params: { id: "run-1" } }); await invoke(server, "POST", "/runs/:id/take-over", { params: { id: "run-1" }, body: { pid: 7, host: "studio", since: "" } }); await invoke(server, "GET", "/runs/:id/artifacts", { params: { id: "run-1" } }); await invoke(server, "GET", "/runs/:id/artifacts/:artifactId", { params: { id: "run-1", artifactId: "a-1" } }); await invoke(server, "POST", "/runs/:id/cancel", { params: { id: "run-1" } });
    expect(calls).toEqual(["select", "selected", "estimate", "preflight", "list", "start", "status", "overview:run-1", "resume", "takeOver:run-1:studio", "artifacts", "artifact", "cancel"]);
    // The route holds no checkpoint state: it forwards the versioned body to the shared core.
    expect(await invoke(server, "POST", "/runs/:id/checkpoints/:checkpointId", { params: { id: "run-1", checkpointId: "approval" }, body: { version: "a".repeat(64), decision: "approve" } })).toEqual({ accepted: true });
    expect(calls.at(-1)).toBe(`respond:run-1:approval:${JSON.stringify({ version: "a".repeat(64), decision: "approve" })}`);
    const reply = sseReply(); await invoke(server, "GET", "/runs/:id/events", { params: { id: "run-1" } }, reply); expect(reply.chunks.join("")).toContain('data: {"t":"run_transition","runId":"run-1","state":"COMPLETED"}');
  });

  it("fails closed when core output contains a credential", async () => {
    const server = fakeServer(); const schemas = Object.fromEntries(ROUTE_INVENTORY.map(([method, url]) => [`${method} ${url}`, {}])); const service = core(); service.configurations.list = async () => [{ apiKey: "sk-abcdefghijklmnop" }]; registerControlPlaneRoutes(server, service, schemas);
    await expect(invoke(server, "GET", "/configurations", {})).rejects.toThrow("HTTP_SECRET_EGRESS_BLOCKED");
    for (const secret of ["github_pat_abcdefghijklmnopqrstuvwxyz", "password=abcdefghijklmnop", "-----BEGIN PRIVATE KEY-----\nabcdefghijklmnop\n-----END PRIVATE KEY-----"]) {
      service.configurations.list = async () => [{ value: secret }];
      await expect(invoke(server, "GET", "/configurations", {})).rejects.toThrow("HTTP_SECRET_EGRESS_BLOCKED");
    }
  });

  it("serves a run's progress read-only from the shared core, through the outbound secret guard", async () => {
    const server = fakeServer(); const read: string[] = [];
    let progress: unknown = { runId: "run-1", found: { items: [{ title: "Null value" }] } };
    registerProgressRoutes(server, { read: async (id) => { read.push(id); return progress; } }, HTTP_ROUTE_SCHEMAS);
    expect(server.routes.map(({ method, url }) => `${method} ${url}`)).toEqual(["GET /runs/:id/progress"]);
    expect(await invoke(server, "GET", "/runs/:id/progress", { params: { id: "run-1" } })).toEqual(progress);
    expect(read).toEqual(["run-1"]);
    // A finding title is model text, so a credential in one never leaves the control plane.
    progress = { found: { items: [{ title: "key sk-abcdefghijklmnop in config" }] } };
    await expect(invoke(server, "GET", "/runs/:id/progress", { params: { id: "run-1" } })).rejects.toThrow("HTTP_SECRET_EGRESS_BLOCKED");
    const app = buildServer({ ...core(), progress: { read: async (id) => ({ runId: id }) } });
    try { expect((await app.inject({ method: "GET", url: "/runs/run-2/progress" })).json()).toEqual({ runId: "run-2" }); }
    finally { await app.close(); }
  });

  it("applies the outbound secret guard to SSE frames", async () => {
    const service = core(); service.runs.events = async function* events() { yield { token: "github_pat_abcdefghijklmnopqrstuvwxyz" }; };
    const server = fakeServer(); registerControlPlaneRoutes(server, service, HTTP_ROUTE_SCHEMAS);
    const reply = sseReply();
    await expect(invoke(server, "GET", "/runs/:id/events", { params: { id: "run-secret" } }, reply)).rejects.toThrow("HTTP_SECRET_EGRESS_BLOCKED");
    expect(reply.chunks.join("")).not.toContain("github_pat_");
  });

  it("serves the route inventory through a real Fastify instance", async () => {
    const app = buildServer(core());
    const response = await app.inject({ method: "GET", url: "/configurations" });
    expect(response.statusCode).toBe(200); expect(response.json()).toEqual([]);
    const invalid = await app.inject({ method: "POST", url: "/configurations", payload: { name: "Invalid", config: { mode: "audit" } } });
    expect(invalid.statusCode).toBe(400);
    // A model activity's artifact ID is longer than Fastify's default limit on a path parameter (observed live).
    const long = await app.inject({ method: "GET", url: `/runs/run-1/artifacts/model-activity-${"c".repeat(64)}-input-${"b".repeat(16)}` });
    expect(long.statusCode).not.toBe(414);
    await app.close();
  });

  it("blocks off-host browser requests and secrets in error responses", async () => {
    const service = core();
    const app = buildServer(service);
    try {
      expect((await app.inject({ method: "GET", url: "/configurations", headers: { host: "attacker.example" } })).statusCode).toBe(403);
      expect((await app.inject({ method: "POST", url: "/runs/run-1/cancel", headers: { origin: "https://attacker.example" } })).statusCode).toBe(403);
      service.configurations.list = async () => { throw new Error("upstream key sk-abcdefghijklmnop failed"); };
      const response = await app.inject({ method: "GET", url: "/configurations" });
      expect(response.statusCode).toBe(500);
      expect(response.body).not.toContain("sk-abcdefghijklmnop");
      expect(response.body).toContain("HTTP_SECRET_EGRESS_BLOCKED");
    } finally { await app.close(); }
  });

  // Review, December 12, 2026: any page served from this computer, on any port, passed the origin check, and a page of
  // any site could send it requests that carry no origin (an image's address).
  it("takes browser requests only from its own origin, and refuses other local pages and sites", async () => {
    const service = core();
    let cancelled = 0;
    service.runs.cancel = async (id) => { cancelled += 1; return { runId: id, state: "CANCELLED", resumable: true, checkpoints: [], preservedArtifacts: 0 }; };
    const app = buildServer(service);
    const cancel = (headers: Record<string, string>) => app.inject({ method: "POST", url: "/runs/run-1/cancel", headers: { host: "127.0.0.1:4178", ...headers } });
    try {
      // Another program's page on this computer, on another port.
      expect((await cancel({ origin: "http://localhost:3000" })).statusCode).toBe(403);
      expect((await cancel({ origin: "http://127.0.0.1:4179" })).statusCode).toBe(403);
      // A request a page of another site or port sends without an origin.
      expect((await app.inject({ method: "GET", url: "/configurations", headers: { host: "127.0.0.1:4178", "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors" } })).statusCode).toBe(403);
      expect((await app.inject({ method: "GET", url: "/configurations", headers: { host: "127.0.0.1:4178", "sec-fetch-site": "same-site", "sec-fetch-mode": "no-cors" } })).statusCode).toBe(403);
      expect(cancelled).toBe(0);
      // Its own pages, under either loopback name, and the Vite dev server, which forwards the page's own host.
      expect((await cancel({ origin: "http://127.0.0.1:4178", "sec-fetch-site": "same-origin" })).statusCode).toBe(200);
      expect((await app.inject({ method: "POST", url: "/runs/run-1/cancel", headers: { host: "localhost:4178", origin: "http://localhost:4178" } })).statusCode).toBe(200);
      expect((await app.inject({ method: "POST", url: "/runs/run-1/cancel", headers: { host: "127.0.0.1:4173", origin: "http://127.0.0.1:4173" } })).statusCode).toBe(200);
      // A tool on this computer (the launcher, curl) sends neither, and a link opened from elsewhere is a navigation.
      expect((await app.inject({ method: "GET", url: "/configurations", headers: { host: "127.0.0.1:4178" } })).statusCode).toBe(200);
      expect((await app.inject({ method: "GET", url: "/configurations", headers: { host: "127.0.0.1:4178", "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" } })).statusCode).toBe(200);
      expect(cancelled).toBe(3);
    } finally { await app.close(); }
  });

  it("keeps the event loop responsive while a large SSE stream is active", async () => {
    const service = core(); service.runs.events = async function* events(id) { for (let index = 0; index < 500; index += 1) yield { t: "node_completed", runId: id, nodeId: `node-${index}` }; };
    const server = fakeServer(); registerControlPlaneRoutes(server, service, HTTP_ROUTE_SCHEMAS);
    let timerRan = false; setImmediate(() => { timerRan = true; });
    const reply = sseReply(); await invoke(server, "GET", "/runs/:id/events", { params: { id: "run-heavy" } }, reply);
    expect(timerRan).toBe(true); expect(reply.chunks.filter((chunk) => chunk.startsWith("data:"))).toHaveLength(500);
    expect(reply.chunks.at(-1)).toBe("event: end\ndata: {}\n\n");
  });
});

function core(calls: string[] = []): ControlPlaneCore { return { configurations: { async list() { return []; }, async save() { return {}; }, async load() { return {}; }, async update() { return {}; }, async duplicate() { return {}; }, validate() { return {}; }, async export() { return {}; } }, repositories: { async select() { calls.push("select"); return {}; }, async selected() { calls.push("selected"); return { repository: "fixture" }; } }, runs: { async list() { calls.push("list"); return []; }, async overview(id) { calls.push(`overview:${id}`); return {}; }, async estimate() { calls.push("estimate"); return {}; }, async preflight() { calls.push("preflight"); return {}; }, async start() { calls.push("start"); return {}; }, async status() { calls.push("status"); return {}; }, async resume() { calls.push("resume"); return {}; }, async takeOver(id, body) { calls.push(`takeOver:${id}:${(body as { host: string }).host}`); return {}; }, async *events(id) { yield { t: "run_transition", runId: id, state: "COMPLETED" }; }, async cancel() { calls.push("cancel"); return {}; }, async respondCheckpoint(id, checkpointId, body) { calls.push(`respond:${id}:${checkpointId}:${JSON.stringify(body)}`); return { accepted: true }; }, async artifacts() { calls.push("artifacts"); return []; }, async artifact() { calls.push("artifact"); return {}; } } }; }
function fakeServer() { const server = { routes: [] as Array<{ method: string; url: string; schema: unknown; handler: (request: never, reply: never) => unknown }>, listenOptions: null as null | { host: string; port: number }, route(options: never) { server.routes.push(options); }, async listen(options: { host: string; port: number }) { server.listenOptions = options; } }; return server; }
async function invoke(server: ReturnType<typeof fakeServer>, method: string, url: string, request: object, reply: unknown = {}): Promise<unknown> { const route = server.routes.find((candidate) => candidate.method === method && candidate.url === url); if (route === undefined) throw new Error("route missing"); return route.handler(request as never, reply as never); }
function sseReply() { const chunks: string[] = []; return { chunks, header() {}, raw: { write(chunk: string) { chunks.push(chunk); return true; }, end() {}, on() {} } }; }
async function configStoreModule(): Promise<{ ConfigStore: new <T>(directory: string, schema: { parse(value: unknown): T }, id: () => string) => { save(name: string, value: unknown): Promise<{ id: string; name: string; config: T }>; load(id: string): Promise<{ id: string; name: string; config: T }>; duplicate(id: string, name: string): Promise<{ config: T }>; export(id: string): Promise<string>; validate(value: unknown): T } }> { const moduleUrl = new URL("../../../packages/core/src/config/config-store.ts", import.meta.url).href; return await import(moduleUrl) as never; }

it("admits only top-level navigations from other sites and ports", async () => {
  const app = buildServer(core());
  try {
    for (const site of ["same-site", "cross-site"]) {
      for (const destination of ["iframe", "frame", "embed", "object", undefined, "document"]) {
        const headers = { host: "localhost:4178", "sec-fetch-site": site, "sec-fetch-mode": "navigate",
          ...(destination === undefined ? {} : { "sec-fetch-dest": destination }) };
        const response = await app.inject({ method: "GET", url: "/configurations", headers });
        expect(response.statusCode, site + " " + String(destination)).toBe(destination === "document" ? 200 : 403);
      }
    }
  } finally { await app.close(); }
});

it("denies framing on HTML, JSON and refusal responses", async () => {
  const app = buildServer(core());
  const web = await mkdtemp(join(tmpdir(), "web-headers-"));
  try {
    await writeFile(join(web, "index.html"), "<title>test</title>");
    serveWebApp(app, web);
    for (const [url, destination, status] of [["/", "document", 200], ["/configurations", "document", 200], ["/", "iframe", 403]] as const) {
      const response = await app.inject({ method: "GET", url, headers: {
        host: "localhost:4178", "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": destination,
      } });
      expect(response.statusCode).toBe(status);
      expect(response.headers["x-frame-options"]).toBe("DENY");
      expect(response.headers["content-security-policy"]).toBe("frame-ancestors 'none'");
    }
  } finally { await app.close(); await rm(web, { recursive: true, force: true }); }
});

it.each([1, 12, "paused"] as const)("closes open event subscriptions on shutdown (%s)", async count => {
  const service = core();
  const returned = vi.fn(() => new Promise<IteratorResult<unknown>>(() => {}));
  const pending = new Promise<IteratorResult<unknown>>(() => {});
  service.runs.events = () => ({ [Symbol.asyncIterator]() {
    let first = true;
    return { return: returned, async next() {
      if (first) { first = false; return { done: false, value: { step: 1 } }; }
      if (count === "paused") return { done: false, value: { step: "a ".repeat(64 * 1024) } };
      return pending;
    } };
  } });
  const app = buildServer(service);
  const agent = new Agent({ keepAlive: true });
  const url = await app.listen({ host: DEFAULT_SERVER_HOST, port: 0 });
  const streams = count === "paused" ? 1 : count;
  const bodies = Array<string>(streams).fill("");
  const ended: Promise<void>[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.all(bodies.map((_, index) => new Promise<void>((resolve, reject) => {
      get(url + "/runs/run-1/events", { agent }, response => {
        ended.push(new Promise<void>(finish => response.once("end", finish)));
        response.on("data", (chunk: Buffer) => {
          bodies[index] += chunk.toString();
          if (count === "paused") response.pause();
          resolve();
        });
      }).on("error", reject);
    })));
    if (count === "paused") await new Promise(resolve => setTimeout(resolve, 150));
    const close = async () => {
      await app.close();
      if (count !== "paused") await Promise.all(ended);
    };
    await Promise.race([close(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("SSE shutdown timed out")), 1500); })]);
    expect(returned).toHaveBeenCalledTimes(streams);
    for (const body of bodies) {
      expect(body).toContain('data: {"step":1}');
      expect(body).not.toContain("event: end");
    }
  } finally {
    clearTimeout(timer);
    agent.destroy();
    app.server.closeAllConnections();
  }
});

it("keeps early stream failures as JSON and sends only fixed error codes after the first frame", async () => {
  const service = core();
  service.runs.events = async function* (id) {
    if (id === "missing") throw Object.assign(new Error("RUN_NOT_FOUND"), { statusCode: 404 });
    if (id === "empty") return;
    if (id !== "secret") yield { step: 1 };
    if (id === "late") throw new Error("private detail");
    yield { token: "github_pat_abcdefghijklmnopqrstuvwxyz" };
  };
  const app = buildServer(service);
  try {
    const get = (id: string) => app.inject({ method: "GET", url: "/runs/" + id + "/events" });
    for (const [id, status, message] of [["missing", 404, "RUN_NOT_FOUND"], ["secret", 500, "HTTP_SECRET_EGRESS_BLOCKED"]] as const) {
      const response = await get(id);
      expect(response.statusCode).toBe(status);
      expect(response.headers["content-type"]).toContain("application/json");
      expect(response.json()).toMatchObject({ message });
    }
    expect((await get("empty")).body).toBe("event: end\ndata: {}\n\n");
    for (const [id, code] of [["late", "EVENT_STREAM_FAILED"], ["blocked", "HTTP_SECRET_EGRESS_BLOCKED"]] as const) {
      const response = await get(id);
      expect(response.statusCode).toBe(200);
      expect(response.body).toBe('data: {"step":1}\n\nevent: stream_error\ndata: ' + JSON.stringify({ code }) + '\n\n');
    }
  } finally { await app.close(); }
});

it("validates resume bodies before dispatch and preserves supported options", async () => {
  const port = core();
  const received: unknown[] = [];
  port.runs.resume = async (_, body) => { received.push(body); return {}; };
  const app = buildServer(port);
  const send = (body: unknown) => app.inject({ method: "POST", url: "/runs/run-1/resume",
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, payload: JSON.stringify(body) }) });
  try {
    const profiles = { models: { extra: { modelId: "fixture" } }, endpoints: [{ id: "sub", transport: "claude-code-cli" }], modelEndpoints: { extra: "sub" } };
    const accepted = [undefined, {}, { maximumTokens: 1234 }, { maximumCostUsd: { finder: 2.5 } }, { leaveOut: ["finder"] },
      { skipBelowPlanScope: false }, { reassign: { roles: { verifier: "extra" }, ...profiles } },
      { addFallbacks: { fallbacks: { finder: "extra" }, ...profiles } }];
    for (const body of accepted) expect((await send(body)).statusCode).toBe(200);
    expect(received).toEqual(accepted);
    for (const body of [[], "text", 3, false, null, { maximumToken: 42 }, { maximumTokens: 3, other: true },
      { maximumTokens: "1" }, { maximumCostUsd: { a: -1 } }, { leaveOut: [] }, { skipBelowPlanScope: 1 },
      { reassign: [] }, { addFallbacks: { fallbacks: { a: "" } } }]) {
      expect.soft((await send(body)).statusCode).toBe(400);
    }
    expect(received).toEqual(accepted);
  } finally { await app.close(); }
});
