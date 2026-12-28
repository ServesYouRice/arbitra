import { expect, it, vi } from "vitest";
import { layoutWorkflow } from "../src/graph/layout.js";

it("requests elkjs again after an import rejection", async () => {
  const graph = { id: "test", nodes: [], edges: [] };
  vi.doMock("elkjs", () => { throw new Error("offline"); });
  await expect(layoutWorkflow(graph)).rejects.toThrow();
  vi.doMock("elkjs", () => ({ default: class { async layout() { return { children: [] }; } } }));
  await expect(layoutWorkflow(graph)).resolves.toEqual([]);
});
