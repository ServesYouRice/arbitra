// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../src/app/App.js";
import { stubBrowser, stubControlPlane, visit } from "../support.js";
import { ARTIFACT_CONTENT } from "../views/fixtures.js";
import { artifactRoutes, CONFIRMED_YIELD, finishedProgress, metrics, modelOverview, resource } from "./fixtures.js";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); visit(""); });

async function summary(missed: unknown): Promise<void> {
  stubBrowser();
  stubControlPlane({ "GET /runs/run-1": resource(), "GET /runs/run-1/overview": modelOverview(), "GET /runs/run-1/progress": finishedProgress(), "GET /runs/run-1/metrics": metrics({ confirmedYield: { ...CONFIRMED_YIELD, missed } }),
    "GET /handoff/runs/run-1": { saved: [] }, ...artifactRoutes("run-1", ARTIFACT_CONTENT) });
  visit("?run=run-1");
  render(<App />);
  await screen.findByRole("region", { name: "Issues · 415 found" });
}

describe("How much did we miss?", () => {
  it("draws what was confirmed beside what was probably missed, with the number and how far to trust it", async () => {
    await summary({ status: "estimated", missed: 26, shared: 53 });
    const section = screen.getByRole("region", { name: "How much did we miss?" });
    expect(within(section).getByText("About 25 more were probably missed")).toBeTruthy();
    expect([...section.querySelectorAll<HTMLElement>(".missed__part")].map((part) => [part.textContent, part.style.flexGrow])).toEqual([["126 confirmed", "126"], ["about 25 missed", "26"]]);
    expect(within(section).getByText(/53 of the 126 confirmed issues were found by more than one model\. The true number may be much higher/)).toBeTruthy();
    // Under the issues it is about, above how the run went.
    expect([...document.querySelectorAll(".summary > section")].map((part) => part.getAttribute("aria-labelledby")).slice(-3)).toEqual(["issues-title", "missed-title", "ran-title"]);
  });

  it("draws no bar and names no number where the count cannot be trusted", async () => {
    await summary({ status: "mostly_missed", shared: 12 });
    const section = screen.getByRole("region", { name: "How much did we miss?" });
    expect(within(section).getByText("Perhaps more were missed than found")).toBeTruthy();
    expect(section.querySelector(".missed__bar")).toBeNull();
    expect(within(section).queryByText("What can make it wrong")).toBeNull();
  });

  it("gives no estimate where some models share nothing with the others", async () => {
    await summary({ status: "unconnected", shared: 7 });
    const section = screen.getByRole("region", { name: "How much did we miss?" });
    expect(within(section).getByText("No estimate for this run")).toBeTruthy();
    expect(within(section).getByText(/some of them share no confirmed issue with the others/)).toBeTruthy();
    expect(section.querySelector(".missed__bar")).toBeNull();
  });

  it("says nothing of it for scripted detectors", async () => {
    await summary(null);
    expect(screen.queryByRole("region", { name: "How much did we miss?" })).toBeNull();
  });
});
