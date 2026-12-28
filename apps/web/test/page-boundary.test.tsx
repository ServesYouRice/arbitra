// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../src/app/App.js";

vi.mock("../src/pages/RunsPage.js", () => ({ RunsPage: () => { throw new Error("render failed"); } }));
vi.mock("../src/pages/SettingsPage.js", () => ({ SettingsPage: () => <h1>Computer settings</h1> }));

afterEach(() => { cleanup(); vi.restoreAllMocks(); window.history.replaceState(null, "", "/"); });

it("contains a render failure and clears it when a different page opens", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  render(<App />);
  expect(screen.getByRole("alert").textContent).toContain("could not load");
  fireEvent.click(screen.getByRole("link", { name: "Settings" }));
  expect(await screen.findByText("Computer settings")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});
