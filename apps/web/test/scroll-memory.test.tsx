// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { NavigationProvider, useScrollMemory } from "../src/app/router.js";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
function View({ name, ready }: { name: string; ready: boolean }) {
  useScrollMemory(name, ready);
  return <p>{name}</p>;
}
function views(name: string, ready = true) {
  return <NavigationProvider renderLeave={() => null}><View name={name} ready={ready} /></NavigationProvider>;
}
function position(value: number) { vi.stubGlobal("scrollY", value); }
function scroll(value: number) { position(value); fireEvent.scroll(window); }

it("keeps the previous view's last scroll through a clamp and restores zero separately", () => {
  vi.stubGlobal("scrollTo", (_x: number, y: number) => position(y));
  position(0);
  const { rerender } = render(views("long"));
  scroll(850);
  position(0);
  rerender(views("short", false));
  fireEvent.scroll(window);
  rerender(views("short"));
  rerender(views("long", false));
  fireEvent.scroll(window);
  expect(window.scrollY).toBe(0);
  rerender(views("long"));
  expect(window.scrollY).toBe(850);
  rerender(views("short"));
  expect(window.scrollY).toBe(0);
});

it("respects a person's scroll while a returning view is still loading", () => {
  vi.stubGlobal("scrollTo", (_x: number, y: number) => position(y));
  position(0);
  const { rerender } = render(views("a"));
  scroll(510);
  rerender(views("b"));
  rerender(views("a", false));
  fireEvent.wheel(window);
  scroll(150);
  rerender(views("a"));
  expect(window.scrollY).toBe(150);
});
