import { useSyncExternalStore } from "react";

/**
 * Light, dark, or as the system is set: this browser's own choice, kept in local storage and applied as `data-theme` on
 * the root element, which tokens.css and app.css read. With no attribute, `prefers-color-scheme` decides. The server's
 * settings.json never holds it. Storage that cannot be read reads as the system's, and a choice that cannot be kept
 * lasts for this page only.
 */
export const THEMES = ["system", "light", "dark"] as const;
export type Theme = typeof THEMES[number];
export const THEME_KEY = "arbitra.theme";

const isTheme = (value: unknown): value is Theme => THEMES.some((theme) => theme === value);
const listeners = new Set<() => void>();

/** The kept choice; the system's when there is none, or storage cannot be read. */
export function storedTheme(): Theme {
  try { const value = window.localStorage.getItem(THEME_KEY); return isTheme(value) ? value : "system"; } catch { return "system"; }
}

/** The choice the page shows now, read from the root element. */
export function appliedTheme(): Theme {
  const value = document.documentElement.dataset["theme"];
  return value === "light" || value === "dark" ? value : "system";
}

export function applyTheme(theme: Theme): void {
  const root = document.documentElement;
  if (theme === "system") delete root.dataset["theme"]; else root.dataset["theme"] = theme;
  for (const listener of listeners) listener();
}

/** Keeps a choice and shows it. */
export function chooseTheme(theme: Theme): void {
  try { window.localStorage.setItem(THEME_KEY, theme); } catch { /* the choice lasts for this page only */ }
  applyTheme(theme);
}

/**
 * Shows the kept choice before the app first renders (main.tsx), and follows a choice made in another tab of this
 * browser. Returns what stops following it.
 */
export function startTheme(): () => void {
  applyTheme(storedTheme());
  const follow = (event: StorageEvent): void => { if (event.key === THEME_KEY || event.key === null) applyTheme(storedTheme()); };
  window.addEventListener("storage", follow);
  return () => { window.removeEventListener("storage", follow); };
}

/** The choice the page shows, and the way to change it; a change made in another tab shows here too. */
export function useTheme(): readonly [Theme, (theme: Theme) => void] {
  return [useSyncExternalStore(subscribe, appliedTheme), chooseTheme];
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
