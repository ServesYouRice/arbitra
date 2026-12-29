// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { HumanCheckpointResource, RunResource } from "../../src/api/runs.js";
import { ApiProvider } from "../../src/app/apis.js";
import { NavigationProvider } from "../../src/app/router.js";
import { DecisionBanner } from "../../src/pages/run/DecisionBanner.js";
import { stubBrowser, stubControlPlane } from "../support.js";
import { resource } from "./fixtures.js";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const gate: HumanCheckpointResource = { kind: "human", checkpointId: "gate", version: "v1", mode: "interactive", prompt: "Ready?", status: "pending", decisions: ["approve"] };
const blocked = (checkpoints: RunResource["checkpoints"] = []) => resource({ state: "BLOCKED", checkpoints });
function banner(run: RunResource | null) {
  return <ApiProvider><NavigationProvider renderLeave={() => null}>
    <DecisionBanner run={run} mode="audit" runId="run-1" overview={null} onChanged={() => undefined} />
  </NavigationProvider></ApiProvider>;
}
const resume = () => fireEvent.click(screen.getByRole("button", { name: "resume run" }));

it.each(["early", "while running", "after reblocking"])("forgets a resume response arriving %s", async (when) => {
  stubBrowser();
  let release = (): void => undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  stubControlPlane({ "POST /runs/run-1/resume": async () => { await held; return resource({ state: "RUNNING" }); } });
  const finish = () => act(async () => { release(); await held; });
  const { rerender } = render(banner(blocked()));
  resume();
  if (when === "early") { await finish(); expect(screen.getByText("resume requested")).toBeTruthy(); }
  rerender(banner(resource({ state: "RUNNING" })));
  if (when === "while running") await finish();
  rerender(banner(blocked()));
  if (when === "after reblocking") await finish();
  expect(screen.queryByText("resume requested")).toBeNull();
});

it.each(["CLI_NOT_LOGGED_IN", "RUN_REPOSITORY_CHANGED"])("clears %s when a new checkpoint appears", async (message) => {
  stubBrowser();
  stubControlPlane({ "POST /runs/run-1/resume": () => { throw new Error(message); } });
  const { rerender } = render(banner(blocked()));
  resume();
  await screen.findByText(message);
  rerender(banner(blocked([gate])));
  expect(screen.queryByText(message)).toBeNull();
  expect((screen.getByRole("button", { name: "resume run" }) as HTMLButtonElement).disabled).toBe(true);
});

it("keeps approval through a null refresh and a decision, clearing it on a new question version", async () => {
  stubBrowser();
  stubControlPlane({ "POST /runs/run-1/checkpoints/gate": { accepted: true } });
  const question = { kind: "plan-questions", checkpointId: "plan-questions", version: "v1", status: "pending", questions: [] } as const;
  const { rerender } = render(banner(blocked([gate, question])));
  fireEvent.click(screen.getByRole("button", { name: "approve" }));
  await screen.findByText("approved gate");
  rerender(banner(null));
  rerender(banner(blocked([{ ...gate, status: "approved" }, question])));
  expect(screen.getByText("approved gate")).toBeTruthy();
  rerender(banner(blocked([{ ...question, version: "v2" }])));
  expect(screen.queryByText("approved gate")).toBeNull();
});
