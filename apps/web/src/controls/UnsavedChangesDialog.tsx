import { useEffect, useRef, type ReactElement } from "react";
import { keepTabInside } from "./modal.js";

/**
 * The unsaved-changes guard. It is a modal alert dialog rather than `window.confirm`, so it
 * follows the design language, is fully keyboard operable (focus starts on the safe choice,
 * Escape keeps editing, Tab stays inside) and never blocks the page's event loop.
 */
export function UnsavedChangesDialog({ open, title = "unsaved graph changes", description, onDiscard, onKeep }: { readonly open: boolean; readonly title?: string; readonly description: string; readonly onDiscard: () => void; readonly onKeep: () => void }): ReactElement | null {
  const keep = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    keep.current?.focus();
    const releaseTab = keepTabInside(panel);
    return () => { releaseTab(); previous?.focus(); };
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const escape = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      onKeep();
    };
    document.addEventListener("keydown", escape, true);
    return () => document.removeEventListener("keydown", escape, true);
  }, [open, onKeep]);
  if (!open) return null;
  return <div className="unsaved-backdrop">
    <div aria-describedby="unsaved-description" aria-labelledby="unsaved-title" aria-modal="true" className="unsaved-dialog" role="alertdialog"
      ref={panel} tabIndex={-1}>
      <h2 className="panel-title" id="unsaved-title">{title}</h2>
      <p id="unsaved-description">{description}</p>
      <div className="unsaved-actions">
        <button className="button button--primary" ref={keep} type="button" onClick={onKeep}>keep editing</button>
        <button className="button" type="button" onClick={onDiscard}>discard changes</button>
      </div>
    </div>
  </div>;
}
