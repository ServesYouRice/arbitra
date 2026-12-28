// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { GraphEditor } from "../src/graph/GraphEditor.js";
import { GraphView } from "../src/graph/GraphView.js";
import type { WorkflowApi } from "../src/api/workflows.js";
import * as layout from "../src/graph/layout.js";

const fitView = vi.fn();
vi.mock("@xyflow/react", () => ({
  Controls: () => null, Background: () => null,
  ReactFlow: ({ onInit, nodes }: { onInit: (flow: unknown) => void; nodes: { data: { label: string } }[] }) => {
    useEffect(() => { onInit({ fitView }); }, [onInit]);
    return <span>{nodes.map((node) => node.data.label).join(" ")}</span>;
  },
}));
const goal = { objective: "work", doneWhen: [], stopWhen: [], blockedWhen: [] };
const graph = { id: "example", goal, entryNodeId: "start",
  nodes: [{ id: "start", kind: "subgraph", label: "Start", goal }, { id: "ask", kind: "human", label: "Ask", goal }],
  edges: [{ id: "link", from: "start", to: "ask" }] } as const;
const api = { list: async () => ({ templates: [graph], graphs: [] }),
  validate: async () => ({ valid: true, diagnostics: [], privileged: [] }) } as unknown as WorkflowApi;
const positions = [{ id: "start", x: 5, y: 1, width: 180, height: 44 }];
afterEach(() => { cleanup(); vi.restoreAllMocks(); fitView.mockClear(); });

it("fits only structural changes while keeping new text visible", async () => {
  const request = vi.spyOn(layout, "layoutWorkflow").mockResolvedValue(positions);
  render(<GraphEditor api={api} configurationId={null} />);
  await waitFor(() => expect(fitView).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole("button", { name: /subgraph node start/u }));
  for (const name of ["graph id", "label", "objective", "purpose"]) fireEvent.change(screen.getByLabelText(name), { target: { value: "edited" } });
  fireEvent.click(screen.getByRole("button", { name: /human node ask/u }));
  fireEvent.change(screen.getByLabelText("checkpoint prompt"), { target: { value: "new prompt" } });
  expect(screen.getByTestId("editor-canvas").textContent).toContain("edited");
  expect(request).toHaveBeenCalledOnce();
  expect(fitView).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "add human node" }));
  await waitFor(() => expect(fitView).toHaveBeenCalledTimes(2));
  expect(request).toHaveBeenCalledTimes(2);
});

it.each(["editor", "viewer"])("retries a rejected layout in the %s", async (view) => {
  const request = vi.spyOn(layout, "layoutWorkflow").mockRejectedValueOnce(new Error("layout unavailable")).mockResolvedValue(positions);
  render(view === "editor" ? <GraphEditor api={api} configurationId={null} /> : <GraphView workflowJson={graph} runEvents={[]} />);
  const retry = await screen.findByRole("button", { name: "Retry layout" }, { timeout: 1000 });
  fireEvent.click(retry);
  await waitFor(() => expect(fitView).toHaveBeenCalledOnce());
  expect(request).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("lays out an edge endpoint change and ignores a late failure of the old layout", async () => {
  let rejectOld: (cause: Error) => void = () => { throw new Error("Missing request"); };
  const request = vi.spyOn(layout, "layoutWorkflow").mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectOld = reject; })).mockResolvedValue(positions);
  const { rerender } = render(<GraphView workflowJson={graph} runEvents={[]} />);
  rerender(<GraphView workflowJson={{ ...graph, edges: [{ id: "link", from: "ask", to: "start" }] }} runEvents={[]} />);
  await waitFor(() => expect(fitView).toHaveBeenCalledOnce());
  rejectOld(new Error("superseded"));
  await Promise.resolve();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(request).toHaveBeenCalledTimes(2);
});

it("shows an empty workflow without waiting for layout", () => {
  render(<GraphView workflowJson={{ ...graph, nodes: [], edges: [] }} runEvents={[]} />);
  expect(screen.queryByText("laying out the graph")).toBeNull();
  expect(screen.getByText("This workflow has no nodes.")).toBeTruthy();
});
