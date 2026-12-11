import { describe, expect, it } from "vitest";
import { placeTitle, runTitle } from "../src/app/title.js";

describe("the browser tab's title", () => {
  it("names each place as the main navigation does, then arbitra, and leaves a run's to its page", () => {
    expect(placeTitle({ page: "runs" })).toBe("Runs · arbitra");
    expect(placeTitle({ page: "new-run", from: "template:scripted-audit", graph: null })).toBe("New run · arbitra");
    expect(placeTitle({ page: "workflows", source: null })).toBe("Workflows · arbitra");
    expect(placeTitle({ page: "settings" })).toBe("Settings · arbitra");
    expect(placeTitle({ page: "run", runId: "run-1", tab: "issues", item: null })).toBeNull();
  });

  it("names a run's state first, in its chip's words, then its project", () => {
    expect(runTitle("BLOCKED", "fixture")).toBe("needs you · fixture · arbitra");
    expect(runTitle("DISCOVERY_RUNNING", "fixture")).toBe("running · fixture · arbitra");
    expect(runTitle("SUSPENDED_RATE_LIMIT", "fixture")).toBe("paused for usage · fixture · arbitra");
    expect(runTitle("SUSPENDED_BUDGET", "fixture")).toBe("paused at its token limit · fixture · arbitra");
    expect(runTitle("COMPLETED", "fixture")).toBe("done · fixture · arbitra");
    expect(runTitle("FAILED", "fixture")).toBe("failed · fixture · arbitra");
    expect(runTitle("CANCELLED", "fixture")).toBe("cancelled · fixture · arbitra");
    // Before the run's state is read, no state is guessed.
    expect(runTitle(null, "run-1")).toBe("run-1 · arbitra");
  });
});
