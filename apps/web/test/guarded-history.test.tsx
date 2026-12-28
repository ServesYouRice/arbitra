// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Link, NavigationProvider, useNavigation } from "../src/app/router.js";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function Pages() {
  const { route, setGuard, navigate } = useNavigation();
  return <>
    <output>{route.page}</output>
    <Link to={{ page: "workflows", source: null }}>Workflows</Link>
    <Link to={{ page: "settings" }}>Settings</Link>
    <Link to={{ page: "new-run", from: null, graph: null }}>New run</Link>
    <button onClick={() => navigate({ page: "workflows", source: null }, { replace: true })}>Replace</button>
    <button onClick={() => setGuard({ title: "Unsaved", description: "Leave?" })}>Edit</button>
  </>;
}

function start() {
  window.history.replaceState({ other: "kept" }, "", "/");
  render(<NavigationProvider renderLeave={(pending, keep, discard) => pending === null ? null : <>
    <button onClick={keep}>Keep</button><button onClick={discard}>Discard</button>
  </>}><Pages /></NavigationProvider>);
}

const click = (name: string) => fireEvent.click(screen.getByText(name));
const pop = () => new Promise<void>(resolve => window.addEventListener("popstate", () => resolve(), { once: true }));
async function move(delta: number) {
  await act(async () => {
    const arrived = pop();
    window.history.go(delta);
    await arrived;
  });
}

it("replaces an active link and retains other history state", () => {
  start();
  expect(window.history.state).toMatchObject({ other: "kept" });
  click("New run");
  const length = window.history.length;
  click("New run");
  expect(window.history.length).toBe(length);
});

it("walks duplicate addresses without losing the reload or link guard", async () => {
  start();
  click("Workflows"); click("Settings"); click("Replace"); click("Edit");
  await move(-1);
  expect(screen.queryByText("Discard")).toBeNull();
  const unload = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(unload);
  expect(unload.defaultPrevented).toBe(true);
  click("Settings");
  expect(screen.getByText("Discard")).toBeTruthy();
});

it.each([-1, 1, -2, 2])("keeps and replays the original history step %i without replacing neighbors", async delta => {
  start();
  click("Workflows"); click("Settings"); click("New run");
  const pages = ["runs", "workflows", "settings", "new-run"];
  const source = delta < 0 ? 2 : 1;
  await move(source - 3);
  click("Edit");
  const go = vi.spyOn(window.history, "go");
  const length = window.history.length;
  for (const decision of ["Keep", "Discard"]) {
    const restored = new Promise<void>(resolve => {
      window.addEventListener("popstate", () => { void pop().then(resolve); }, { once: true });
    });
    await move(delta);
    expect(go).toHaveBeenLastCalledWith(-delta);
    await act(async () => restored);
    expect(window.history.length).toBe(length);
    expect(new URLSearchParams(window.location.search).get("page")).toBe(pages[source]);
    if (decision === "Keep") click(decision);
    else await act(async () => { const arrived = pop(); click(decision); await arrived; });
  }
  const destination = source + delta;
  expect(screen.getByRole("status").textContent).toBe(pages[destination]);
  if (destination !== 0) await move(-destination);
  for (const page of pages) {
    if (page !== "runs") await move(1);
    expect(screen.getByRole("status").textContent).toBe(page);
  }
});

it("still asks before returning to an entry without a position", async () => {
  start();
  window.history.pushState(null, "", "/#fragment");
  click("Settings"); click("Edit");
  await move(-1);
  expect(window.location.search).toBe("?page=settings");
  await act(async () => { const arrived = pop(); click("Discard"); await arrived; });
  expect(screen.getByRole("status").textContent).toBe("runs");
});
