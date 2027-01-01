import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { RunStore } from "../src/run-store.js";

// While `failingWrites` is above zero, each append to an event log fails: by default its write lands a prefix of the
// record and then fails, as a write to a full disk can; with `failing` set to "sync", the whole record lands and the
// sync after it fails. `indexReads` counts the reads of an artifact index, and while `refusedRenames` is above zero each
// rename onto one is refused, as Windows refuses it while a reader or a virus scan holds the file open.
// `indexBytes` counts what is written to a run's artifact index files, through any handle.
const partial = vi.hoisted(() => ({ failingWrites: 0, failing: "write" as "write" | "sync", indexReads: 0, refusedRenames: 0, indexBytes: 0, contextLocks: 0, contextCode: "EPERM", synced: 0 }));
vi.mock("node:timers/promises", async importOriginal => ({ ...await importOriginal<typeof import("node:timers/promises")>(), setTimeout: async () => undefined }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const open = (async (...args: Parameters<typeof actual.open>) => {
    const handle = await actual.open(...args);
    if (String(args[0]).includes("context.json.") && String(args[0]).endsWith(".tmp")) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => { await sync(); partial.synced += 1; };
    }
    if (/[\\/]artifacts\.json/u.test(String(args[0]))) {
      if (args[1] === undefined || args[1] === "r") partial.indexReads += 1;
      return new Proxy(handle, { get(target, name) {
        if (name === "writeFile") return async (data: string | Uint8Array, ...rest: unknown[]) => { partial.indexBytes += Buffer.byteLength(data); return (target.writeFile as (...a: unknown[]) => Promise<void>)(data, ...rest); };
        const value: unknown = Reflect.get(target, name);
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      } });
    }
    if (partial.failingWrites === 0 || !String(args[0]).endsWith("events.jsonl")) return handle;
    partial.failingWrites -= 1;
    const failing = partial.failing;
    const writeFile = async (data: string): Promise<void> => {
      if (failing === "sync") return handle.writeFile(data);
      await handle.writeFile(data.slice(0, 12));
      throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    };
    const sync = async (): Promise<void> => {
      if (failing === "sync") throw Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
      return handle.sync();
    };
    return { writeFile, sync, stat: () => handle.stat(), close: () => handle.close() } as unknown as typeof handle;
  }) as typeof actual.open;
  const readFile = (async (...args: Parameters<typeof actual.readFile>) => {
    if (/artifacts\.jsonl?$/u.test(String(args[0]))) partial.indexReads += 1;
    return actual.readFile(...args);
  }) as typeof actual.readFile;
  const rename = (async (from: Parameters<typeof actual.rename>[0], to: Parameters<typeof actual.rename>[1]) => {
    if (partial.contextLocks > 0 && String(to).endsWith("context.json")) {
      partial.contextLocks -= 1;
      throw Object.assign(new Error("locked context"), { code: partial.contextCode });
    }
    if (partial.refusedRenames > 0 && String(to).endsWith("helper-actions.json")) {
      partial.refusedRenames -= 1;
      throw Object.assign(new Error(`EPERM: operation not permitted, rename '${String(from)}' -> '${String(to)}'`), { code: "EPERM" });
    }
    return actual.rename(from, to);
  }) as typeof actual.rename;
  return { ...actual, open, readFile, rename };
});

describe("run store paths", () => {
  it("trims what a failed event append left before the next event is recorded", async () => {
    const directory = await mkdtemp(join(tmpdir(), "arbitra-run-partial-"));
    try {
      const store = new RunStore(directory, "run-partial");
      await store.appendEvent({ t: "run_transition", runId: store.runId, state: "CREATED" });
      partial.failingWrites = 1;
      await expect(store.appendEvent({ t: "run_transition", runId: store.runId, state: "DISCOVERY_RUNNING" })).rejects.toThrow("ENOSPC");
      await store.appendEvent({ t: "run_transition", runId: store.runId, state: "CANCELLED" });
      expect((await store.loadEvents()).map((event) => event.t === "run_transition" ? event.state : event.t)).toEqual(["CREATED", "CANCELLED"]);
    } finally { partial.failingWrites = 0; await rm(directory, { recursive: true, force: true }); }
  });
  it("records an event once when its append is retried after the record was written whole and its sync failed", async () => {
    const directory = await mkdtemp(join(tmpdir(), "arbitra-run-sync-"));
    try {
      const store = new RunStore(directory, "run-sync");
      await store.appendEvent({ t: "run_transition", runId: store.runId, state: "CREATED" });
      partial.failing = "sync"; partial.failingWrites = 1;
      const event = { t: "run_transition", runId: store.runId, state: "DISCOVERY_RUNNING", at: "2026-10-25T12:00:00.000Z" } as const;
      await expect(store.appendEvent(event, "expensive")).rejects.toThrow("EIO");
      // The failed append left nothing behind for a reader, and the retry records the event once.
      expect(await store.loadEvents()).toHaveLength(1);
      await store.appendEvent(event, "expensive");
      expect((await store.loadEvents()).map((recorded) => recorded.t === "run_transition" ? recorded.state : recorded.t)).toEqual(["CREATED", "DISCOVERY_RUNNING"]);
    } finally { partial.failingWrites = 0; partial.failing = "write"; await rm(directory, { recursive: true, force: true }); }
  });
  it("recovers an incomplete event tail and redacts artifacts before writing them", async () => {
    const directory = await mkdtemp(join(tmpdir(), "arbitra-run-durable-"));
    try {
      const store = new RunStore(directory, "run-durable");
      await store.appendEvent({ t: "run_transition", runId: store.runId, state: "CREATED" });
      await appendFile(join(store.directory, "events.jsonl"), '{"t":"run_');
      expect(await store.loadEvents()).toHaveLength(1);
      const resumed = new RunStore(directory, store.runId);
      await resumed.appendEvent({ t: "run_transition", runId: store.runId, state: "CANCELLED" });
      expect(await resumed.loadEvents()).toHaveLength(2);
      const secret = "sk-abcdefghijklmnop";
      const artifact = await resumed.publish("evidence", { excerpt: `const apiKey = '${secret}';` });
      const persisted = await readFile(join(resumed.directory, artifact.ref.relativePath), "utf8");
      expect(persisted).not.toContain(secret);
      expect(persisted).toContain("[REDACTED:");
      // A value filed under a secret's name is redacted, and JSON nested in a string survives redaction (observed
      // live: a stored prompt whose nested source line ended in an assignment no longer parsed).
      const nested = JSON.stringify({ lines: [{ line: 1, text: "    apiKey: gw7KeyForTheGateway," }, { line: 2, text: "    clock," }] });
      const stored = await resumed.publish("harness", { password: "arbitrary-long-secret", text: JSON.stringify({ layer: "round", value: nested }) });
      const read = JSON.parse((await resumed.readArtifact(stored.artifactId)).content) as { password: string; text: string };
      expect(read.password).toBe("[REDACTED:assigned_secret]");
      expect((JSON.parse((JSON.parse(read.text) as { value: string }).value) as { lines: { text: string }[] }).lines.map(({ text }) => text)).toEqual(["    apiKey: [REDACTED:assigned_secret],", "    clock,"]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  it("reads the artifact index from its file only when the file has changed, and keeps it frozen", async () => {
    const directory = await mkdtemp(join(tmpdir(), "arbitra-run-index-"));
    try {
      const store = new RunStore(directory, "run-index");
      const first = await store.publish("first", { value: 1 });
      const second = await store.publish("second", { value: 2 });
      partial.indexReads = 0;
      // What this process wrote is served from memory, to this store and to another for the same run (the HTTP routes
      // open their own): observed live, a 9.6 MB index read several times a model call was nearly always open.
      for (let lookup = 0; lookup < 3; lookup += 1) expect((await store.listArtifacts()).map(({ artifactId }) => artifactId)).toEqual([first.artifactId, second.artifactId]);
      expect((await new RunStore(directory, store.runId).listArtifacts()).map(({ artifactId }) => artifactId)).toEqual([first.artifactId, second.artifactId]);
      expect(partial.indexReads).toBe(0);
      const listed = await store.listArtifacts();
      expect(Object.isFrozen(listed) && listed.every((descriptor) => Object.isFrozen(descriptor))).toBe(true);
      // What another process appended is read, and only that.
      const third = { ...second, artifactId: "third-0123456789abcdef", kind: "third" };
      await appendFile(join(store.directory, "artifacts.jsonl"), `${JSON.stringify(third)}\n`, "utf8");
      expect((await store.listArtifacts()).map(({ artifactId }) => artifactId)).toEqual([first.artifactId, second.artifactId, third.artifactId]);
      expect(partial.indexReads).toBe(1);
      await store.listArtifacts();
      expect(partial.indexReads).toBe(1);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  // The artifact index is appended to now; the run's other whole files are still replaced by a rename.
  it("goes on saving when Windows refuses a rename for longer than half a second", async () => {
    const directory = await mkdtemp(join(tmpdir(), "arbitra-run-rename-"));
    try {
      const store = new RunStore(directory, "run-rename");
      await store.saveHelperActions({ value: 1 });
      // Twelve refusals took the earlier ten tries past their end (observed live, November 24, 2026: the run failed).
      partial.refusedRenames = 12;
      await store.saveHelperActions({ value: 2 });
      expect(partial.refusedRenames).toBe(0);
      expect(await store.loadHelperActions()).toEqual({ value: 2 });
    } finally { partial.refusedRenames = 0; await rm(directory, { recursive: true, force: true }); }
  });

  it.each(["../outside", "..\\outside", "/absolute", "C:\\absolute", ".hidden", "run/id", ""])(
    "rejects an unsafe run id before constructing state paths: %s",
    (runId) => {
      expect(() => new RunStore("state", runId)).toThrow("INVALID_RUN_ID");
    },
  );

  it("accepts the generated run-id shape", () => {
    expect(new RunStore("state", "run-1234_abcd.test").runId).toBe("run-1234_abcd.test");
  });

  it.each(["EPERM", "EACCES", "EBUSY", "permanent"])("syncs context replacement and handles a %s lock", async code => {
    const directory = await mkdtemp(join(tmpdir(), "arbitra-context-"));
    try {
      const store = new RunStore(directory, "run-context");
      const initial = { repository: directory, repositoryDigest: "a".repeat(64), scope: { kind: "repository" as const }, consensusPolicy: "minimal" as const, maximumRounds: 1, criticEnabled: false };
      const next = { ...initial, leftOutFinders: ["auditor-c"] };
      await store.saveContext(initial);
      partial.contextLocks = code === "permanent" ? 100 : 1;
      partial.contextCode = code === "permanent" ? "EPERM" : code;
      partial.synced = 0;
      if (code === "permanent") await expect(store.replaceContext(next)).rejects.toThrow("locked context");
      else await store.replaceContext(next);
      expect(await readFile(join(store.directory, "context.json"), "utf8")).toBe(JSON.stringify(code === "permanent" ? initial : next, null, 2));
      expect((await readdir(store.directory)).filter(name => name.endsWith(".tmp"))).toEqual([]);
      expect(partial.synced).toBe(1);
      expect(partial.contextLocks).toBe(code === "permanent" ? 50 : 0);
    } finally { partial.contextLocks = 0; await rm(directory, { recursive: true, force: true }); }
  });

  it("round-trips and validates the repository and consensus context needed for resume", async () => {
    const directory = await mkdtemp(join(tmpdir(), "arbitra-run-store-"));
    try {
      const store = new RunStore(directory, "run-context");
      const context = { repository: directory, repositoryDigest: "a".repeat(64), scope: { kind: "repository" as const }, consensusPolicy: "minimal" as const, maximumRounds: 1, criticEnabled: false };
      const before = Date.now();
      await store.saveContext(context);
      await expect(store.loadContext()).resolves.toEqual(context);
      await expect(store.saveContext({ ...context, maximumRounds: -1 })).rejects.toThrow("INVALID_RUN_CONTEXT_ROUNDS");
      // The creation time is recorded, so a copied run keeps it when its files take the copy's modification time.
      const created = (await store.times()).createdAt;
      expect(Date.parse(created ?? "")).toBeGreaterThanOrEqual(before - 1_000);
      await utimes(join(store.directory, "context.json"), new Date("2030-01-01"), new Date("2030-01-01"));
      expect((await store.times()).createdAt).toBe(created);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  // Review, December 12, 2026: each publication rewrote the whole index, so the bytes written grew with the square of the
  // artifacts (about 80 GB for one large run, by the project's own estimate).
  it("writes each publication once, so what a run writes to its index grows with its artifacts, not their square", async () => {
    const directory = await mkdtemp(join(tmpdir(), "arbitra-run-append-"));
    try {
      const store = new RunStore(directory, "run-append");
      partial.indexBytes = 0;
      const publications = 600;
      for (let index = 0; index < publications; index += 1) await store.publish(`kind-${index}`, { index });
      // A publication's record is about 400 bytes; a rewrite of the whole index each time wrote about 50 MB here.
      expect(partial.indexBytes).toBeLessThan(publications * 1_000);
      const listed = await new RunStore(directory, store.runId).listArtifacts();
      expect(listed).toHaveLength(publications);
      expect(listed.at(-1)?.kind).toBe(`kind-${publications - 1}`);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("keeps one artifact per kind, the latest last, and reads an index saved before the log as it was", async () => {
    const directory = await mkdtemp(join(tmpdir(), "arbitra-run-legacy-"));
    try {
      const writer = new RunStore(directory, "run-legacy");
      const first = await writer.publish("first", { value: 1 });
      const second = await writer.publish("second", { value: 2 });
      // A run saved by an earlier build: its whole index in artifacts.json, and no log.
      const legacy = join(directory, "run-legacy-old");
      const old = new RunStore(directory, "run-legacy-old");
      await mkdir(legacy, { recursive: true });
      await writeFile(join(legacy, "artifacts.json"), JSON.stringify([first, second], null, 2), "utf8");
      expect((await old.listArtifacts()).map(({ artifactId }) => artifactId)).toEqual([first.artifactId, second.artifactId]);
      // A later publication of a kind replaces it and goes last, in a run of either kind.
      const again = await old.publish("first", { value: 3 });
      const third = await old.publish("third", { value: 4 });
      expect((await new RunStore(directory, old.runId).listArtifacts()).map(({ artifactId }) => artifactId)).toEqual([second.artifactId, again.artifactId, third.artifactId]);
      expect(JSON.parse(await readFile(join(legacy, "artifacts.json"), "utf8"))).toEqual([first, second].map((descriptor) => JSON.parse(JSON.stringify(descriptor)) as unknown));
      const replaced = await writer.publish("first", { value: 5 });
      expect((await writer.listArtifacts()).map(({ artifactId }) => artifactId)).toEqual([second.artifactId, replaced.artifactId]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("leaves out a record a crash cut short, and writes the next one whole after it", async () => {
    const directory = await mkdtemp(join(tmpdir(), "arbitra-run-torn-"));
    try {
      const store = new RunStore(directory, "run-torn");
      const first = await store.publish("first", { value: 1 });
      await appendFile(join(store.directory, "artifacts.jsonl"), '{"artifactId":"second-', "utf8");
      expect((await new RunStore(directory, store.runId).listArtifacts()).map(({ artifactId }) => artifactId)).toEqual([first.artifactId]);
      const next = new RunStore(directory, store.runId);
      const second = await next.publish("second", { value: 2 });
      expect((await new RunStore(directory, store.runId).listArtifacts()).map(({ artifactId }) => artifactId)).toEqual([first.artifactId, second.artifactId]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });


  // Second reading, December 20, 2026: two stores of one run publishing at once in one process lost entries and left
  // lines that did not parse (57 of 100 kept). Nothing does this today; the log is written through one chain anyway.
  it("keeps every publication when two stores of one run publish at once", async () => {
    const directory = await mkdtemp(join(tmpdir(), "arbitra-run-two-stores-"));
    try {
      const [left, right] = [new RunStore(directory, "run-two"), new RunStore(directory, "run-two")];
      await Promise.all(Array.from({ length: 100 }, (_, index) => (index % 2 === 0 ? left : right).publish(`kind-${index}`, { index })));
      expect(await new RunStore(directory, "run-two").listArtifacts()).toHaveLength(100);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

});
