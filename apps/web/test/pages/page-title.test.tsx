// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../src/app/App.js";
import { stubBrowser, stubControlPlane, visit } from "../support.js";
import { artifactRoutes, listItem, overview, resource } from "./fixtures.js";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); visit(""); document.title = ""; });

describe("the browser tab's title", () => {
  it("follows the place, and a run's names its state and project, from the list into a run and back", async () => {
    stubBrowser();
    stubControlPlane({ "GET /repositories/selected": { repository: "/work/fixture" }, "GET /runs": [listItem()], "GET /runs/run-1": resource(), "GET /runs/run-1/overview": overview(), ...artifactRoutes("run-1") });
    render(<App />);
    await waitFor(() => expect(document.title).toBe("Runs · arbitra"));
    fireEvent.click(await screen.findByRole("link", { name: "fixture, open run run-1" }));
    await waitFor(() => expect(document.title).toBe("done · fixture · arbitra"));
    // Another tab of the same run keeps the run's title.
    fireEvent.click(screen.getByRole("navigation", { name: "run views" }).querySelector("a[href$='view=issues']") as HTMLElement);
    await screen.findByRole("tablist", { name: "verdict" });
    expect(document.title).toBe("done · fixture · arbitra");
    fireEvent.click(screen.getByRole("link", { name: "Settings" }));
    await waitFor(() => expect(document.title).toBe("Settings · arbitra"));
    fireEvent.click(screen.getByRole("link", { name: "Workflows" }));
    await waitFor(() => expect(document.title).toBe("Workflows · arbitra"));
    fireEvent.click(screen.getByRole("link", { name: "New run" }));
    await waitFor(() => expect(document.title).toBe("New run · arbitra"));
  });

  it("says a run that waits on the person needs them, in the words of the run's chip", async () => {
    stubBrowser();
    let state = "BLOCKED";
    stubControlPlane({ "GET /runs/run-1": () => resource({ state, resumable: true }), "GET /runs/run-1/overview": () => overview({ state, gate: null }), ...artifactRoutes("run-1") });
    visit("?run=run-1");
    render(<App />);
    await waitFor(() => expect(document.title).toBe("needs you · fixture · arbitra"));
    state = "CANCELLED";
    cleanup();
    render(<App />);
    await waitFor(() => expect(document.title).toBe("cancelled · fixture · arbitra"));
  });
});
