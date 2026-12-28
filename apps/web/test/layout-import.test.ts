import { expect, it, vi } from "vitest";
import { layoutWorkflow } from "../src/graph/layout.js";

it("requests elkjs again after an import rejection", async () => {
  const graph = { id: "test", nodes: [{ id: "one" }], edges: [] };
  vi.doMock("elkjs", () => { throw new Error("offline"); });
  await expect(layoutWorkflow(graph)).rejects.toThrow();
  const load = vi.fn(() => ({ default: class { async layout() { return { children: [] }; } } }));
  vi.doMock("elkjs", load);
  await expect(layoutWorkflow(graph)).resolves.toEqual([]);
  vi.doMock("elkjs", () => { throw new Error("unexpected second import"); });
  await expect(layoutWorkflow(graph)).resolves.toEqual([]);
  expect(load).toHaveBeenCalledOnce();
});
