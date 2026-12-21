import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from "react";

/**
 * Keeps Tab and Shift+Tab inside a modal panel, going round its own controls in order, as in the unsaved-changes
 * dialog, and brings focus back into it from anywhere else. Every step is the panel's, so no browser's own order
 * (WebKit skips links) leaves it. Returns what ends it.
 */
export function keepTabInside(panel: RefObject<HTMLElement | null>): () => void {
  const onTab = (event: KeyboardEvent): void => {
    const root = panel.current;
    if (event.key !== "Tab" || event.defaultPrevented || root === null) return;
    event.preventDefault();
    const controls = focusable(root);
    const active = document.activeElement;
    const at = controls.findIndex((control) => control === active);
    // From outside the panel, its first control (or last, going back).
    let to = event.shiftKey ? -1 : 0;
    if (at >= 0) to = at + (event.shiftKey ? -1 : 1);
    else if (active !== null && root.contains(active)) {
      // Inside it but off its controls (after a click on its text): the controls on either side of that point.
      const next = controls.findIndex((control) => (active.compareDocumentPosition(control) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0);
      to = (next < 0 ? controls.length : next) - (event.shiftKey ? 1 : 0);
    }
    if (controls.length > 0) controls[(to % controls.length + controls.length) % controls.length]?.focus();
  };
  document.addEventListener("keydown", onTab);
  return () => document.removeEventListener("keydown", onTab);
}

const FOCUSABLE = "a[href], button:not(:disabled), input:not(:disabled):not([type='hidden']), select:not(:disabled), textarea:not(:disabled), summary, [tabindex]";

/**
 * The controls Tab reaches inside `root`, in the page's order: inside a closed `<details>` only its summary takes
 * focus, and of a list moved through with the arrow keys only its current item. Each element is matched in turn, since
 * jsdom's `querySelectorAll` lists a selector list's matches by selector.
 */
function focusable(root: HTMLElement): readonly HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>("*")].filter((element) => {
    if (!element.matches(FOCUSABLE) || element.matches("[tabindex='-1']")) return false;
    for (let fold = element.parentElement?.closest("details") ?? null; fold !== null && root.contains(fold); fold = fold.parentElement?.closest("details") ?? null) {
      if (!fold.open && fold.querySelector(":scope > summary")?.contains(element) !== true) return false;
    }
    return element.closest("[hidden]") === null;
  });
}

/** A held Enter acts once: what it opens takes the focus, and the key's repeats would go on to act there. */
export function ignoreHeldEnter(event: ReactKeyboardEvent): void {
  if (event.key === "Enter" && event.repeat) event.preventDefault();
}
