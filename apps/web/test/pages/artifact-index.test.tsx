// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../src/app/App.js";
import { stubBrowser, stubControlPlane, visit } from "../support.js";
import { EMPTY_TRACES, overview, resource } from "./fixtures.js";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); visit(""); });

/** A run whose check recorded 120 artifacts, as one step of a long Audit records many more, and three of its own. */
const hash = (index: number): string => `${index.toString(16).padStart(8, "0")}${"ab".repeat(4)}`;
const descriptor = (kind: string, nodeId: string | null) => ({ artifactId: `artifact:${kind}`, kind, mediaType: "application/json", bytes: 256, redacted: true, nodeId });
const LISTING = [
  descriptor("preflight", null), descriptor("canonical-issues", null), descriptor("plan-ir", null),
  ...Array.from({ length: 120 }, (_, index) => descriptor(`verification-result-${hash(index)}`, `verification/candidate-${index}`)),
];
function routes(extra: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return { "GET /runs/run-1": resource(), "GET /runs/run-1/overview": overview(), "GET /runs/run-1/traces*": EMPTY_TRACES, "GET /runs/run-1/artifacts": LISTING, ...extra };
}
const rows = (owner: string): number => screen.queryByRole("list", { name: `artifacts of ${owner}` }) === null ? 0 : within(screen.getByRole("list", { name: `artifacts of ${owner}` })).getAllByRole("listitem").length;
function openGroup(label: string): void {
  const details = screen.getByText(label, { selector: "summary" }).closest("details") as HTMLDetailsElement;
  details.open = true;
  fireEvent(details, new Event("toggle"));
}

describe("the artifact index", () => {
  it("recovers in the same panel when another artifact is selected after a render error", async () => {
    stubBrowser();
    stubControlPlane(routes({
      "GET /runs/run-1/artifacts/artifact%3Apreflight": { ...LISTING[0], kind: null },
      "GET /runs/run-1/artifacts/artifact%3Acanonical-issues": { ...LISTING[1], content: "second artifact", truncated: false, continuationArtifactId: null },
    }));
    visit("?run=run-1&view=activity&item=artifact%3Aartifact%3Apreflight");
    render(<App />);
    const failure = await screen.findByText(/^this item could not be shown/);
    const panel = failure.closest("aside");
    const list = await screen.findByRole("list", { name: "artifacts of run" });
    fireEvent.click(within(list).getByRole("button", { name: "canonical-issues" }));
    expect((await screen.findByText("second artifact")).closest("aside")).toBe(panel);
    expect(failure.isConnected).toBe(false);
  });

  it("lists a group's rows only once it is opened, fifty at a time", async () => {
    stubBrowser();
    stubControlPlane(routes());
    visit("?run=run-1&view=activity");
    render(<App />);
    expect(await screen.findByRole("heading", { name: "recorded artifacts · 123" })).toBeTruthy();
    // A closed group holds no rows in the page.
    expect(rows("verification")).toBe(0);
    expect(rows("run")).toBe(0);
    openGroup("verification · 120");
    expect(rows("verification")).toBe(50);
    fireEvent.click(screen.getByRole("button", { name: "Show 50 more" }));
    expect(rows("verification")).toBe(100);
    expect(screen.queryByRole("button", { name: "Show all" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show 20 more" }));
    expect(rows("verification")).toBe(120);
    expect(screen.queryByRole("button", { name: /^Show / })).toBeNull();
  });

  it("shows the rest of a group at once", async () => {
    stubBrowser();
    stubControlPlane(routes());
    visit("?run=run-1&view=activity");
    render(<App />);
    await screen.findByRole("heading", { name: "recorded artifacts · 123" });
    openGroup("verification · 120");
    fireEvent.click(screen.getByRole("button", { name: "Show all" }));
    expect(rows("verification")).toBe(120);
  });

  it("finds artifacts by kind, readable name or step, and opens the groups it found them in", async () => {
    stubBrowser();
    stubControlPlane(routes());
    visit("?run=run-1&view=activity");
    render(<App />);
    await screen.findByRole("heading", { name: "recorded artifacts · 123" });
    const find = screen.getByRole("searchbox", { name: "Find artifact" });
    fireEvent.change(find, { target: { value: "Canonical" } });
    expect(screen.getByText("1 of 123 match").getAttribute("role")).toBe("status");
    expect(screen.getByText("run · 1", { selector: "summary" })).toBeTruthy();
    expect(within(screen.getByRole("list", { name: "artifacts of run" })).getByRole("button", { name: "canonical-issues" })).toBeTruthy();
    expect(screen.queryByText(/^verification · /u, { selector: "summary" })).toBeNull();
    fireEvent.change(find, { target: { value: "candidate-11" } });
    expect(screen.getByText("11 of 123 match")).toBeTruthy();
    expect(rows("verification")).toBe(11);
    fireEvent.change(find, { target: { value: hash(7).slice(0, 8) } });
    expect(rows("verification")).toBe(1);
    fireEvent.change(find, { target: { value: "nothing recorded by this name" } });
    expect(screen.getByText("No artifact matches.").dataset.state).toBe("unexamined");
    fireEvent.change(find, { target: { value: "" } });
    expect(screen.queryByText(/ of 123 match$/u)).toBeNull();
    expect(screen.getByText("verification · 120", { selector: "summary" })).toBeTruthy();
  });

  it("opens the group of the selected artifact and keeps it in view past the first fifty", async () => {
    stubBrowser();
    const kind = `verification-result-${hash(110)}`;
    stubControlPlane(routes({ [`GET /runs/run-1/artifacts/${encodeURIComponent(`artifact:${kind}`)}`]: { ...descriptor(kind, "verification/candidate-110"), content: "{}", truncated: false, continuationArtifactId: null } }));
    visit(`?run=run-1&view=activity&item=${encodeURIComponent(`artifact:artifact:${kind}`)}`);
    render(<App />);
    const list = await screen.findByRole("list", { name: "artifacts of verification" });
    expect(rows("verification")).toBe(111);
    expect(within(list).getByRole("button", { name: `verification-result · ${hash(110).slice(0, 8)}` }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "Show 9 more" })).toBeTruthy();
  });
});
