// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthoredGraph, GraphValidation, WorkflowApi } from "../src/api/workflows.js";
import { WorkflowApiError } from "../src/api/workflows.js";
import { GraphEditor } from "../src/graph/GraphEditor.js";
import { editorReducer, HISTORY_LIMIT, initialEditorState, isDirty, newEdge, parentVersionOf, type EditorState } from "../src/graph/editor-model.js";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const goal = (objective: string) => ({ objective, doneWhen: [], stopWhen: [], blockedWhen: [] });
const template: AuthoredGraph = {
  schemaVersion: 1, id: "audit-deep", goal: goal("Audit"), entryNodeId: "preflight",
  nodes: [{ id: "preflight", kind: "deterministic", label: "Preflight", goal: goal("Preflight") }, { id: "auditor-a", kind: "model", label: "Auditor A", goal: goal("Auditor A") }],
  edges: [newEdge("p-a", "preflight", "auditor-a")],
};
const edit = (state: EditorState, action: Parameters<typeof editorReducer>[1]): EditorState => editorReducer(state, action);

describe("editor model", () => {
  it("adds, connects, renames and removes with undo/redo and dirty state", () => {
    let state = initialEditorState(template, null);
    expect(isDirty(state)).toBe(false);
    state = edit(state, { type: "edit", edit: { type: "addNode", kind: "human" } });
    expect(state.graph.nodes.at(-1)).toMatchObject({ id: "human", kind: "human", config: { prompt: "New human" } });
    state = edit(state, { type: "edit", edit: { type: "connect", from: "auditor-a", to: "human" } });
    expect(state.graph.edges.at(-1)).toMatchObject({ id: "auditor-a-human", from: "auditor-a", to: "human", context: { policy: { mode: "selected_artifacts", trust: "derived" } } });
    state = edit(state, { type: "edit", edit: { type: "updateNode", id: "human", patch: { id: "signoff" } } });
    expect(state.graph.edges.at(-1)).toMatchObject({ from: "auditor-a", to: "signoff" });
    expect(isDirty(state)).toBe(true);
    state = edit(state, { type: "edit", edit: { type: "removeNode", id: "auditor-a" } });
    expect(state.graph.edges).toEqual([]);
    state = edit(state, { type: "undo" });
    expect(state.graph.nodes.map(({ id }) => id)).toEqual(["preflight", "auditor-a", "signoff"]);
    state = edit(state, { type: "redo" });
    expect(state.graph.nodes.map(({ id }) => id)).toEqual(["preflight", "signoff"]);
    for (let step = 0; step < 4; step += 1) state = edit(state, { type: "undo" });
    expect(isDirty(state)).toBe(false);
    expect(state.past).toEqual([]);
    expect(edit(state, { type: "undo" })).toBe(state);
  });

  it("coalesces typing into one undo step, bounds history and tracks the saved baseline", () => {
    let state = initialEditorState(template, null);
    for (const label of ["P", "Pr", "Pre"]) state = edit(state, { type: "edit", edit: { type: "updateNode", id: "preflight", patch: { label } }, coalesce: "preflight:label" });
    expect(state.past).toHaveLength(1);
    state = edit(state, { type: "edit", edit: { type: "setGraphId", id: "reviewed" } });
    state = edit(state, { type: "saved", submitted: state.graph, graph: state.graph, version: "a".repeat(64) });
    expect(isDirty(state)).toBe(false);
    expect(parentVersionOf(state)).toBe("a".repeat(64));
    state = edit(state, { type: "edit", edit: { type: "setGraphId", id: "renamed" } });
    expect(parentVersionOf(state)).toBeNull();
    for (let step = 0; step < HISTORY_LIMIT + 10; step += 1) state = edit(state, { type: "edit", edit: { type: "addNode", kind: "gate" } });
    expect(state.past).toHaveLength(HISTORY_LIMIT);
    // Edits that change nothing do not enter history.
    expect(edit(state, { type: "edit", edit: { type: "connect", from: "ghost", to: "preflight" } })).toBe(state);
  });
});

describe("graph editor", () => {
  // Each edit re-lays out the canvas with elkjs under jsdom: about 2 s alone, measured past
  // the 5 s default when the whole web suite runs in parallel, so this test gets the 30 s the
  // setup file's findBy timeout assumes.
  it("edits from the keyboard, shows server diagnostics as text and saves a new version", { timeout: 30_000 }, async () => {
    class Observer { observe() {} unobserve() {} disconnect() {} }
    vi.stubGlobal("ResizeObserver", Observer);
    const validations: AuthoredGraph[] = [];
    const saved: { graph: AuthoredGraph; parent: string | null }[] = [];
    const invalid: GraphValidation = { valid: false, version: null, configurationChecked: false, privileged: [], diagnostics: [{ code: "UNAUTHORIZED_CHANGE", path: "$.id", message: "<b>shipped</b> preset" }] };
    const api = {
      list: async () => ({ graphs: [], templates: [template] }),
      version: async () => { throw new Error("unused"); },
      validate: async (graph: AuthoredGraph) => { validations.push(graph); return graph.id === "audit-deep" ? invalid : { ...invalid, valid: true, version: "b".repeat(64), diagnostics: [] }; },
      save: async (graph: AuthoredGraph, parent: string | null) => {
        if (graph.id === "audit-deep") throw new WorkflowApiError(422, "WORKFLOW_GRAPH_INVALID:UNAUTHORIZED_CHANGE");
        saved.push({ graph, parent });
        return { created: true, validation: invalid, record: { graphId: graph.id, version: "b".repeat(64), parentVersion: parent, savedAt: "2026-01-01T00:00:00.000Z", authorizations: [], graph } };
      },
    } as unknown as WorkflowApi;
    const dirty = vi.fn();
    render(<GraphEditor api={api} configurationId={null} onDirtyChange={dirty} />);
    const editor = await screen.findByRole("region", { name: "workflow graph · editing audit-deep-copy" });
    // Taking the shipped preset's own ID back is refused by the server, and its diagnostics are text.
    fireEvent.change(within(editor).getByLabelText("graph id"), { target: { value: "audit-deep" } });
    const diagnostics = await within(editor).findByRole("list", { name: "validation diagnostics" });
    expect(diagnostics.textContent).toContain("<b>shipped</b> preset");
    expect(diagnostics.querySelector("b")).toBeNull();

    fireEvent.click(within(editor).getByRole("button", { name: "add human node" }));
    expect(within(editor).getByText("unsaved changes")).toBeTruthy();
    expect(dirty).toHaveBeenLastCalledWith(true);
    fireEvent.keyDown(editor, { key: "z", ctrlKey: true });
    expect(within(editor).queryByRole("button", { name: "human node human" })).toBeNull();
    fireEvent.keyDown(editor, { key: "Z", metaKey: true, shiftKey: true });
    const human = within(editor).getByRole("button", { name: "human node human" });
    human.focus();
    fireEvent.click(human);
    fireEvent.keyDown(human, { key: "Delete" });
    expect(within(editor).queryByRole("button", { name: "human node human" })).toBeNull();
    fireEvent.keyDown(editor, { key: "y", ctrlKey: true });
    fireEvent.keyDown(editor, { key: "z", ctrlKey: true });
    expect(within(editor).getByRole("button", { name: "human node human" })).toBeTruthy();

    fireEvent.keyDown(editor, { key: "s", ctrlKey: true });
    expect(await within(editor).findByRole("alert")).toHaveProperty("textContent", "save refused · WORKFLOW_GRAPH_INVALID:UNAUTHORIZED_CHANGE");
    fireEvent.change(within(editor).getByLabelText("graph id"), { target: { value: "reviewed" } });
    await waitFor(() => expect(validations.at(-1)?.id).toBe("reviewed"));
    fireEvent.click(within(editor).getByRole("button", { name: "save as new version" }));
    expect(await within(editor).findByText(`saved reviewed @ ${"b".repeat(64)}`)).toBeTruthy();
    expect(saved).toEqual([{ graph: expect.objectContaining({ id: "reviewed" }), parent: null }]);
    expect(within(editor).getByLabelText("run configuration reference").textContent).toBe(JSON.stringify({ graph: { id: "reviewed", version: "b".repeat(64) } }));
    expect(within(editor).getByText(`no unsaved changes · version ${"b".repeat(64)}`)).toBeTruthy();
    // The dirty flag is reported from a passive effect, which can run after the committed text is visible.
    await waitFor(() => expect(dirty).toHaveBeenLastCalledWith(false));
  });

  // Observed (UI inventory, October 25, 2026): Workflows opened on "invalid · 1 diagnostic · UNAUTHORIZED_CHANGE", because
  // the first graph it loads is a preset's template, which keeps the shipped preset's ID the server reserves.
  it("opens a preset as a copy under an ID no preset or saved graph has, so the server does not refuse the graph it opens on", { timeout: 30_000 }, async () => {
    class Observer { observe() {} unobserve() {} disconnect() {} }
    vi.stubGlobal("ResizeObserver", Observer);
    const validated: string[] = [];
    const refusal: GraphValidation = { valid: false, version: null, configurationChecked: false, privileged: [], diagnostics: [{ code: "UNAUTHORIZED_CHANGE", path: "$.id", message: "The graph reuses the shipped preset ID." }] };
    const api = {
      // A saved graph already holds the first copy's ID.
      list: async () => ({ graphs: [{ graphId: "audit-deep-copy", versions: [{ graphId: "audit-deep-copy", version: "c".repeat(64), parentVersion: null, savedAt: "2026-01-01T00:00:00.000Z", authorizations: [] }] }], templates: [template] }),
      version: async () => { throw new Error("unused"); },
      validate: async (graph: AuthoredGraph) => { validated.push(graph.id); return graph.id === "audit-deep" ? refusal : { ...refusal, valid: true, version: "d".repeat(64), diagnostics: [] }; },
      save: async () => { throw new Error("unused"); },
    } as unknown as WorkflowApi;
    render(<GraphEditor api={api} configurationId={null} />);
    const editor = await screen.findByRole("region", { name: "workflow graph · editing audit-deep-copy-2" });
    expect(await within(editor).findByText(/^valid · version d{64} · /u)).toBeTruthy();
    expect(within(editor).queryByRole("list", { name: "validation diagnostics" })).toBeNull();
    expect(validated).not.toContain("audit-deep");
    expect((within(editor).getByLabelText("graph id") as HTMLInputElement).value).toBe("audit-deep-copy-2");
    expect(within(editor).getByText("no unsaved changes · not saved as a version")).toBeTruthy();
    expect(within(editor).getByText("Opened from the preset template audit-deep as a copy: a saved graph cannot take a shipped preset's ID.")).toBeTruthy();
  });
});

describe("saving a workflow while editing", () => {
  async function start(failRefresh = false) {
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    let finish = (): void => {};
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const list = vi.fn().mockResolvedValueOnce({ graphs: [], templates: [template] });
    if (failRefresh) list.mockRejectedValue(new Error("listing unavailable"));
    else list.mockResolvedValue({ graphs: [], templates: [template] });
    const save = vi.fn(async (graph: AuthoredGraph, parent: string | null) => {
      await pending;
      return { created: true, record: { graphId: graph.id, graph, version: "v1", parentVersion: parent } };
    });
    const onSaved = vi.fn();
    const api = { list, save, validate: async () => ({ valid: true, diagnostics: [] }) } as unknown as WorkflowApi;
    render(<GraphEditor api={api} configurationId={null} onSaved={onSaved} />);
    const input = await screen.findByLabelText("graph id");
    fireEvent.change(input, { target: { value: "submitted" } });
    const button = screen.getByRole("button", { name: "save as new version" });
    fireEvent.click(button);
    return { finish, input, button, save, onSaved };
  }

  it("preserves edits made during a save and submits them next", async () => {
    const { finish, input, button, save, onSaved } = await start();
    fireEvent.change(input, { target: { value: "newer" } });
    finish();
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(input).toHaveProperty("value", "newer");
    expect(screen.getByText("unsaved changes")).toBeTruthy();
    fireEvent.click(button);
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ id: "newer" }), null, null);
  });

  it("reports a stored version even if the listing refresh fails", async () => {
    const { finish, onSaved } = await start(true);
    finish();
    await screen.findByText(/listing unavailable/u);
    expect(screen.queryByText(/save refused/u)).toBeNull();
    expect(screen.getByText(/saved submitted @ v1/u)).toBeTruthy();
    expect(onSaved).toHaveBeenCalledTimes(1);
  });
});

describe("opening a workflow version", () => {
  async function start() {
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    const requests = new Map<string, { accept(): void; fail(): void }>();
    const api = {
      list: async () => ({ graphs: ["one", "two"].map((graphId) => ({ graphId, versions: [{ version: "v1" }] })), templates: [template, { ...template, id: "other" }] }),
      validate: async () => ({ valid: true, diagnostics: [] }),
      version: (id: string) => new Promise((resolve, reject) => {
        requests.set(id, { accept: () => resolve({ graph: { ...template, id }, version: "v1" }), fail: () => reject(new Error("cannot open " + id)) });
      }),
    } as unknown as WorkflowApi;
    render(<GraphEditor api={api} configurationId={null} preferredSource="template:audit-deep" />);
    const select = await screen.findByLabelText("start from");
    function open(id: string) {
      fireEvent.change(select, { target: { value: id === "other" ? "template:other" : "saved:" + id + ":v1" } });
      fireEvent.click(screen.getByRole("button", { name: "open" }));
    }
    const answer = async (id: string, fail = false) => {
      const request = requests.get(id);
      if (!request) throw new Error("No request for " + id);
      await act(async () => { if (fail) request.fail(); else request.accept(); });
    };
    return { select, open, answer, input: screen.getByLabelText("graph id") };
  }

  it("ignores late versions and errors after a newer choice", async () => {
    const { open, answer, input } = await start();
    open("one"); open("two");
    await answer("two"); await answer("one");
    expect(input).toHaveProperty("value", "two");
    open("one"); open("other");
    await answer("one", true);
    expect(input).toHaveProperty("value", "other-copy");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows opening errors beside the current graph and restores the selector", async () => {
    const { open, answer, select } = await start();
    open("one"); await answer("one", true);
    expect(screen.getByRole("alert").textContent).toContain("cannot open one");
    expect(select).toHaveProperty("value", "template:audit-deep");
  });

  it("asks before replacing work edited while opening a version", async () => {
    const { open, answer, input } = await start();
    open("one");
    fireEvent.change(input, { target: { value: "pending" } });
    await answer("one");
    expect(input).toHaveProperty("value", "pending");
    fireEvent.click(screen.getByRole("button", { name: "keep editing" }));
    expect(input).toHaveProperty("value", "pending");
    open("two");
    fireEvent.click(screen.getByRole("button", { name: "discard changes" }));
    await answer("two");
    expect(input).toHaveProperty("value", "two");
  });
});

it.each(["renamed", "", "auditor-a"])("handles the focused node ID draft %j on keyboard save", async (draft) => {
  class Observer { observe() {} unobserve() {} disconnect() {} }
  vi.stubGlobal("ResizeObserver", Observer);
  const save = vi.fn(async (graph: AuthoredGraph) => ({ created: true, record: { graph, graphId: graph.id, version: "b".repeat(64) } }));
  const api = { list: async () => ({ graphs: [], templates: [template, { ...template, id: "another" }] }), save,
    validate: async () => ({ valid: true, version: "b".repeat(64), privileged: [], diagnostics: [] }) } as unknown as WorkflowApi;
  const dirty = vi.fn();
  render(<GraphEditor api={api} configurationId={null} onDirtyChange={dirty} />);
  const editor = await screen.findByRole("region", { name: "workflow graph · editing audit-deep-copy" });
  fireEvent.click(within(editor).getByRole("button", { name: /^deterministic node preflight/u }));
  const input = within(editor).getByLabelText("node id");
  input.focus();
  fireEvent.change(input, { target: { value: draft } });
  expect(dirty).toHaveBeenLastCalledWith(true);
  expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(false);
  fireEvent.keyDown(input, { key: "s", metaKey: true });
  if (draft === "renamed") {
    expect(save).toHaveBeenCalledOnce();
    expect(save.mock.calls[0]?.[0]).toMatchObject({ entryNodeId: draft, edges: [{ from: draft, to: "auditor-a" }] });
    await waitFor(() => expect(dirty).toHaveBeenLastCalledWith(false));
  } else {
    expect(save).not.toHaveBeenCalled();
    expect(within(editor).getByText(/node id .*already used|node id cannot be empty/u)).toBeTruthy();
    expect(input).toHaveProperty("value", draft);
    fireEvent.change(within(editor).getByLabelText("start from"), { target: { value: "template:another" } });
    fireEvent.click(within(editor).getByRole("button", { name: "open" }));
    expect(await screen.findByRole("alertdialog")).toBeTruthy();
  }
});

it("renders positioned graph nodes before the first resize measurement", async () => {
  class Observer { observe() {} unobserve() {} disconnect() {} }
  vi.stubGlobal("ResizeObserver", Observer);
  const api = { list: async () => ({ graphs: [], templates: [template] }),
    validate: async () => ({ valid: true, diagnostics: [], privileged: [] }) } as unknown as WorkflowApi;
  render(<GraphEditor api={api} configurationId={null} />);
  const node = await screen.findByTestId("rf__node-auditor-a");
  await waitFor(() => expect(node.style.transform).not.toBe("translate(0px, 0px)"));
  expect(node.style.visibility).toBe("visible");
});
