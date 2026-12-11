import { useEffect } from "react";
import { runStateLabel } from "./format.js";
import type { Route } from "./router.js";

/**
 * The browser tab's title: the place, then arbitra. A run's tab names the run's state first, in the words of its chip,
 * then its project, so a tab left open on a long run says from the tab strip whether it is running, paused or needs
 * you. Each place's name is its link in the main navigation.
 */
const PLACES: Readonly<Record<Exclude<Route["page"], "run">, string>> = Object.freeze({ runs: "Runs", "new-run": "New run", workflows: "Workflows", settings: "Settings" });

/** A place's title, or null for a run, whose page names it once it has read the run (`runTitle`). */
export function placeTitle(route: Route): string | null {
  return route.page === "run" ? null : `${PLACES[route.page]} · arbitra`;
}

/** `needs you · veritra · arbitra`; the project alone while the run's state is not read yet. */
export function runTitle(state: string | null, project: string): string {
  return [...state === null ? [] : [runStateLabel(state).text], project, "arbitra"].join(" · ");
}

/** Keeps the document's title to `title`; null leaves it to the page that knows it. */
export function useDocumentTitle(title: string | null): void {
  useEffect(() => { if (title !== null) document.title = title; }, [title]);
}
