import { useEffect, useRef, type ReactElement, type ReactNode } from "react";
import { DETAILS_OVERLAY_QUERY, useMediaQuery } from "../../app/media.js";
import { keepTabInside } from "../../controls/modal.js";
import { ViewBoundary } from "../../controls/ViewBoundary.js";

/** Where the selected item stands in the list it was opened from (`position` counts from 1), and the steps to its neighbours. */
export interface DetailsNavigation { readonly position: number; readonly total: number; readonly onPrevious: () => void; readonly onNext: () => void }

/**
 * The one place a selected thing is explained: beside the page on a wide screen, over it
 * on a narrow one. It exists only while something is selected, so it never covers
 * controls with an empty panel. Escape closes it; as an overlay it is a modal drawer: it takes focus and gives it
 * back when it closes, Tab stays inside it, and a click on the page behind closes it. Opened from a list, it steps
 * through that list in place, with Previous and Next or with k and j. A view that fails to render fails inside the
 * panel, so its title and close stay.
 */
export function DetailsPanel({ title, resetKey = title, onClose, navigation = null, children }: { readonly title: string; readonly resetKey?: string; readonly onClose: () => void; readonly navigation?: DetailsNavigation | null; readonly children: ReactNode }): ReactElement {
  const overlay = useMediaQuery(DETAILS_OVERLAY_QUERY);
  const panel = useRef<HTMLElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const latestClose = useRef(onClose);
  latestClose.current = onClose;
  const latestNavigation = useRef(navigation);
  latestNavigation.current = navigation;
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.defaultPrevented) return;
      if (event.key === "Escape") { latestClose.current(); return; }
      const steps = latestNavigation.current;
      if (steps === null || (event.key !== "j" && event.key !== "k") || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || ownsKeys(event.target, panel.current)) return;
      event.preventDefault();
      if (event.key === "j" && steps.position < steps.total) steps.onNext();
      if (event.key === "k" && steps.position > 1) steps.onPrevious();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => {
    if (!overlay) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    close.current?.focus();
    const release = keepTabInside(panel);
    return () => { release(); previous?.focus(); };
  }, [overlay]);
  // A step at either end stays focusable and says it is unavailable, so focus is not lost from the drawer.
  const atFirst = navigation !== null && navigation.position <= 1;
  const atLast = navigation !== null && navigation.position >= navigation.total;
  return <>
    {overlay ? <div aria-hidden="true" className="details-backdrop" onClick={onClose} /> : null}
    <aside aria-label={`details · ${title}`} aria-modal={overlay ? true : undefined} className="details" data-overlay={overlay} ref={panel} role={overlay ? "dialog" : "complementary"}>
      <div className="details__head">
        <h2 className="details__title">{title}</h2>
        <div className="details__actions">
          {navigation === null ? null : <>
            <button aria-disabled={atFirst} aria-keyshortcuts="k" className="button details__step" type="button" onClick={() => { if (!atFirst) navigation.onPrevious(); }}>← Previous</button>
            <span aria-live="polite" className="details__position">{navigation.position.toLocaleString("en")} of {navigation.total.toLocaleString("en")}</span>
            <button aria-disabled={atLast} aria-keyshortcuts="j" className="button details__step" type="button" onClick={() => { if (!atLast) navigation.onNext(); }}>Next →</button>
          </>}
          <button aria-label="close details" className="button" ref={close} type="button" onClick={onClose}>close</button>
        </div>
      </div>
      <div className="details__body"><ViewBoundary resetKey={resetKey} label="this item">{children}</ViewBoundary></div>
    </aside>
  </>;
}

/** A key typed into a field, or into another modal dialog over the page, is that one's to handle, not a step. */
function ownsKeys(target: EventTarget | null, panel: HTMLElement | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.matches("input, textarea, select") || target.closest("[contenteditable]:not([contenteditable='false'])") !== null) return true;
  const modal = target.closest("[aria-modal='true']");
  return modal !== null && modal !== panel;
}
