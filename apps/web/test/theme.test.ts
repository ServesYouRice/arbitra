// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { appliedTheme, applyTheme, chooseTheme, startTheme, storedTheme, THEME_KEY } from "../src/app/theme.js";

afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); applyTheme("system"); });

const attribute = (): string | null => document.documentElement.getAttribute("data-theme");

describe("this browser's theme", () => {
  it("reads as the system's until one is chosen, and a choice sets the root's data-theme that the tokens read", () => {
    expect(storedTheme()).toBe("system");
    expect(appliedTheme()).toBe("system");
    chooseTheme("dark");
    expect(attribute()).toBe("dark");
    expect(localStorage.getItem(THEME_KEY)).toBe("dark");
    expect([storedTheme(), appliedTheme()]).toEqual(["dark", "dark"]);
    chooseTheme("light");
    expect(attribute()).toBe("light");
    // The system's leaves the attribute off, so prefers-color-scheme decides.
    chooseTheme("system");
    expect(attribute()).toBeNull();
    expect(localStorage.getItem(THEME_KEY)).toBe("system");
  });

  it("reads a kept value it does not know as the system's", () => {
    localStorage.setItem(THEME_KEY, "sepia");
    expect(storedTheme()).toBe("system");
    document.documentElement.setAttribute("data-theme", "sepia");
    expect(appliedTheme()).toBe("system");
  });

  it("reads unreadable storage as the system's, and keeps a choice it cannot store for this page", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("SecurityError"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("QuotaExceededError"); });
    expect(storedTheme()).toBe("system");
    chooseTheme("dark");
    expect(attribute()).toBe("dark");
    expect(appliedTheme()).toBe("dark");
  });

  it("shows the kept choice at start, and follows a choice made in another tab of this browser", () => {
    localStorage.setItem(THEME_KEY, "light");
    const stop = startTheme();
    expect(attribute()).toBe("light");
    localStorage.setItem(THEME_KEY, "dark");
    window.dispatchEvent(new StorageEvent("storage", { key: THEME_KEY, newValue: "dark" }));
    expect(attribute()).toBe("dark");
    // Another key changes nothing; storage cleared in another tab reads as the system's.
    window.dispatchEvent(new StorageEvent("storage", { key: "arbitra.notify-on-stop", newValue: "on" }));
    expect(attribute()).toBe("dark");
    localStorage.clear();
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
    expect(attribute()).toBeNull();
    stop();
    localStorage.setItem(THEME_KEY, "dark");
    window.dispatchEvent(new StorageEvent("storage", { key: THEME_KEY, newValue: "dark" }));
    expect(attribute()).toBeNull();
  });
});
