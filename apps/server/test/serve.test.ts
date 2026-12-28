import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RunHelper } from "@arbitra/runtime/run-helper.js";
import { ShortSummaries } from "@arbitra/runtime/short-summaries.js";
import { ArbitraAlreadyRunningError, serve } from "../src/server-main.js";

const OLD_BUILD = "0b1a25f (2026-10-22), from a download";

/** A build from before 0.3.1 at the port: it names its build only in the environment route. */
async function diagnosticServer(diagnostics?: object, hideFirst = false): Promise<{ readonly server: Server; readonly port: number }> {
  let requests = 0;
  const server = createServer((request, response) => {
    if (hideFirst && ++requests <= 2) { response.statusCode = 404; response.end(); return; }
    if (diagnostics !== undefined) { response.setHeader("content-type", "application/json"); response.end(JSON.stringify(diagnostics)); return; }
    if (request.url === "/diagnostics/environment") { response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ build: OLD_BUILD, checkedAt: new Date().toISOString(), platform: "linux", node: process.version, clis: [], apiKeys: {} })); return; }
    response.statusCode = 404; response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: (server.address() as AddressInfo).port };
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("serve at an address another arbitra holds", () => {
  it("recognises an older environment but never reuses it, even with the same build", async () => {
    const { server, port } = await diagnosticServer();
    try {
      vi.stubEnv("ARBITRA_PORT", String(port));
      vi.stubEnv("ARBITRA_BUILD", "0.3.1, single-file app");
      const refused = await serve().then(() => null, (error: unknown) => error);
      expect(refused).toBeInstanceOf(ArbitraAlreadyRunningError);
      expect(refused).toMatchObject({ build: OLD_BUILD, ours: "0.3.1, single-file app", url: `http://127.0.0.1:${port}` });
      vi.stubEnv("ARBITRA_BUILD", OLD_BUILD);
      await expect(serve()).rejects.toBeInstanceOf(ArbitraAlreadyRunningError);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.each([
    { build: "unknown", app: "arbitra", pid: 123 },
    { build: "", app: "arbitra", pid: 123 },
    { build: "test-build", pid: 123 },
  ])("refuses ambiguous server identity %j", async (info) => {
    const { server, port } = await diagnosticServer(info);
    try {
      vi.stubEnv("ARBITRA_PORT", String(port));
      vi.stubEnv("ARBITRA_BUILD", info.build);
      await expect(serve()).rejects.toBeInstanceOf(ArbitraAlreadyRunningError);
    } finally { server.close(); }
  });

  it.each(["same", "other", "generic"])("closes after a lost port race and recognises the %s service", async (kind) => {
    const root = await mkdtemp(join(tmpdir(), "arbitra-serve-"));
    const { server, port } = await diagnosticServer(kind === "generic" ? { build: "test-build" }
      : { app: "arbitra", build: kind === "same" ? "test-build" : "other-build", pid: 123 }, kind !== "generic");
    const stopped = vi.spyOn(RunHelper.prototype, "stop");
    const closed = vi.spyOn(ShortSummaries.prototype, "close");
    try {
      vi.stubEnv("ARBITRA_PORT", String(port));
      vi.stubEnv("ARBITRA_BUILD", "test-build");
      vi.stubEnv("ARBITRA_REPOSITORY", root);
      vi.stubEnv("ARBITRA_WEB_DIST", "");
      for (const cli of ["CLAUDE_CODE", "CODEX", "ANTIGRAVITY", "GEMINI"]) vi.stubEnv(`ARBITRA_${cli}_EXECUTABLE`, join(root, "no-such-cli.exe"));
      if (kind === "generic") await expect(serve()).rejects.toMatchObject({ code: "EADDRINUSE" });
      else if (kind === "other") await expect(serve()).rejects.toBeInstanceOf(ArbitraAlreadyRunningError);
      else await expect(serve()).resolves.toMatchObject({ alreadyRunning: true, url: `http://127.0.0.1:${port}` });
      expect(stopped).toHaveBeenCalledTimes(1);
      expect(closed).toHaveBeenCalledTimes(1);
    } finally {
      server.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("starts when nothing answers, and says its build and process at once", async () => {
    const root = await mkdtemp(join(tmpdir(), "arbitra-serve-"));
    vi.stubEnv("ARBITRA_PORT", String(await freePort()));
    vi.stubEnv("ARBITRA_BUILD", "test-build");
    vi.stubEnv("ARBITRA_REPOSITORY", root);
    vi.stubEnv("ARBITRA_WEB_DIST", "");
    for (const cli of ["CLAUDE_CODE", "CODEX", "ANTIGRAVITY", "GEMINI"]) vi.stubEnv(`ARBITRA_${cli}_EXECUTABLE`, join(root, "no-such-cli.exe"));
    const summariesClosed = vi.spyOn(ShortSummaries.prototype, "close");
    const started = await serve();
    try {
      expect(started.alreadyRunning).toBe(false);
      const answer = await (await fetch(`${started.url}/diagnostics/server`, { signal: AbortSignal.timeout(5_000) })).json() as unknown;
      expect(answer).toEqual({ app: "arbitra", build: "test-build", pid: process.pid });
      await expect(serve()).resolves.toMatchObject({ url: started.url, alreadyRunning: true });
      // Without a Codex to ask, the usage windows are not read, and the route says so rather than failing.
      const windows = await (await fetch(`${started.url}/diagnostics/usage-windows`, { signal: AbortSignal.timeout(5_000) })).json() as { readonly codex: unknown; readonly claude: unknown };
      expect(windows.codex).toEqual({ state: "not_read", reason: "Codex is not installed" });
      expect(windows.claude).toMatchObject({ state: "not_read" });
      // New run's folder chooser asks this server for the computer's own folders.
      await mkdir(join(root, "web app", ".git"), { recursive: true });
      const ask = async (path: string, body: unknown): Promise<unknown> => await (await fetch(`${started.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(5_000) })).json();
      expect(await ask("/repositories/folders", { path: root })).toMatchObject({ path: root, folders: [{ name: "web app", path: join(root, "web app"), project: true }] });
      expect(await ask("/repositories/places", {})).toMatchObject({ places: [{ name: "Home", path: homedir() }, {}] });
    } finally {
      await started.close();
      expect(summariesClosed).toHaveBeenCalledTimes(1);
      await rm(root, { recursive: true, force: true });
    }
  });
});
