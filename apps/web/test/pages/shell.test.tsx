// @vitest-environment jsdom
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../src/app/App.js";
import { applyTheme, THEME_KEY } from "../../src/app/theme.js";
import { fromPackageRoot } from "../package-root.js";
import { json, stubBrowser, stubControlPlane, visit } from "../support.js";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); visit(""); localStorage.clear(); applyTheme("system"); });

const SETTINGS = { helper: { autoResume: true, model: { transport: "claude-code-cli", modelId: "claude-opus-5-5" } } };
const ENVIRONMENT = { build: "test", clis: [], apiKeys: {} };

describe("the Settings page's appearance", () => {
  it("chooses light, dark or the system's for this browser, shown at once and never sent to the server", async () => {
    stubBrowser();
    const calls = stubControlPlane({ "GET /settings": SETTINGS, "GET /diagnostics/environment": ENVIRONMENT });
    visit("?page=settings");
    const { unmount } = render(<App />);
    await screen.findByRole("region", { name: "run helper" });
    const appearance = screen.getByRole("region", { name: "appearance" });
    expect(appearance.textContent).toContain("This browser's choice: it is kept here, not in settings.json");
    const group = within(appearance).getByRole("radiogroup", { name: "appearance" });
    const radio = (name: RegExp): HTMLInputElement => within(group).getByRole("radio", { name }) as HTMLInputElement;
    expect(within(group).getAllByRole("radio").map((input) => (input as HTMLInputElement).value)).toEqual(["system", "light", "dark"]);
    expect(radio(/^system/u).checked).toBe(true);

    fireEvent.click(radio(/^dark$/u));
    expect(radio(/^dark$/u).checked).toBe(true);
    expect(radio(/^system/u).checked).toBe(false);
    expect(document.documentElement.dataset["theme"]).toBe("dark");
    expect(localStorage.getItem(THEME_KEY)).toBe("dark");
    // Nothing to save on the server, and no "saved" beside the run helper's settings.
    expect(calls.filter((call) => call.startsWith("PUT"))).toEqual([]);
    expect(screen.queryByRole("status")).toBeNull();

    // Opened again, the page shows the choice the browser keeps.
    unmount();
    render(<App />);
    await screen.findByRole("region", { name: "run helper" });
    expect((screen.getByRole("radio", { name: /^dark$/u }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole("radio", { name: /^system/u }));
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
  });

  it("is there when the settings cannot be read, since the browser keeps it", async () => {
    stubBrowser();
    stubControlPlane({ "GET /settings": json({ message: "EACCES" }, 500), "GET /diagnostics/environment": ENVIRONMENT });
    visit("?page=settings");
    render(<App />);
    await screen.findByRole("alert");
    fireEvent.click(within(screen.getByRole("region", { name: "appearance" })).getByRole("radio", { name: /^light$/u }));
    expect(document.documentElement.dataset["theme"]).toBe("light");
  });

  it("says how often the run helper resumes: each reset of a usage limit, twice after a time-out or a failure", async () => {
    stubBrowser();
    stubControlPlane({ "GET /settings": SETTINGS, "GET /diagnostics/environment": ENVIRONMENT });
    visit("?page=settings");
    render(<App />);
    const helper = await screen.findByRole("region", { name: "run helper" });
    expect(helper.textContent).toContain("After a usage limit it resumes the run each time the limit resets, until twice in a row no model call is answered after the resume; after a time-out or a provider failure, at most twice. It never resumes a run you cancelled");
    expect(helper.textContent).not.toContain("It resumes a run at most twice");
  });
});

describe("the shell's sources", () => {
  const sources = walk(fromPackageRoot("src"));
  const read = (path: string): string => readFileSync(path, "utf8");

  it("keeps New run's numbered sections to New run, so its lazy stylesheet cannot restyle Settings or Workflows", () => {
    for (const path of sources.filter((file) => file.endsWith(".css"))) {
      expect(`${path}:${/(?<!\.new-run )\.form-section(?![\w-])/u.test(read(path))}`).toBe(`${path}:false`);
    }
    const users = sources.filter((file) => file.endsWith(".tsx") && /\bform-section\b/u.test(read(file))).map((file) => file.slice(fromPackageRoot("src").length + 1).replaceAll("\\", "/"));
    expect(users).toContain("pages/new-run/NewRunPage.tsx");
    expect(users.filter((file) => !file.startsWith("pages/new-run/"))).toEqual([]);
    for (const page of ["SettingsPage.tsx", "WorkflowsPage.tsx"]) expect(read(fromPackageRoot(`src/pages/${page}`))).toContain('className="surface surface-stack"');
    expect(read(fromPackageRoot("src/app/app.css"))).toContain(".surface-stack { display: grid; gap: var(--s3); min-width: 0; }");
  });

  it("names the icon mark as the favicon", () => {
    const html = read(fromPackageRoot("index.html"));
    expect(html).toContain('<link rel="icon" type="image/svg+xml" href="/src/assets/brand/mark-triangle-icon.svg" />');
    expect(existsSync(fromPackageRoot("src/assets/brand/mark-triangle-icon.svg"))).toBe(true);
  });

  it("bundles IBM Plex Mono 400, 500 and 600 and Sans 400 and 600, Latin and woff2 only, loaded before the app", () => {
    const css = read(fromPackageRoot("src/app/fonts.css"));
    const faces = [...css.matchAll(/@font-face \{ font-family: "([^"]+)"; font-style: normal; font-weight: (\d+); font-display: swap; src: url\("([^"]+)"\) format\("woff2"\); \}/gu)].map(([, family, weight, url]) => ({ family, weight, url }));
    expect(faces.map(({ family, weight }) => `${family} ${weight}`)).toEqual(["IBM Plex Mono 400", "IBM Plex Mono 500", "IBM Plex Mono 600", "IBM Plex Sans 400", "IBM Plex Sans 600"]);
    expect(css.match(/@font-face/gu)).toHaveLength(faces.length);
    const resolve = createRequire(fromPackageRoot("package.json")).resolve;
    for (const { family, weight, url } of faces) {
      expect(url).toBe(`@fontsource/${(family ?? "").toLowerCase().replaceAll(" ", "-")}/files/${(family ?? "").toLowerCase().replaceAll(" ", "-")}-latin-${weight}-normal.woff2`);
      expect(existsSync(resolve(url ?? ""))).toBe(true);
    }
    const main = read(fromPackageRoot("src/main.tsx"));
    expect(main.startsWith('import "./app/fonts.css";')).toBe(true);
    // A package's own stylesheet would bring every subset, and a woff copy of each, into the build.
    for (const path of sources.filter((file) => /\.(?:tsx?|css)$/u.test(file))) expect(`${path}:${/@fontsource\/[\w-]+(?:\/[\w-]+)?\.css|["']@fontsource\/[\w-]+["']/u.test(read(path))}`).toBe(`${path}:false`);
  });
});

function walk(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? walk(join(directory, entry.name)) : [join(directory, entry.name)]);
}
