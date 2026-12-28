import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type AnchorHTMLAttributes, type Dispatch, type MouseEvent, type ReactElement, type ReactNode, type SetStateAction } from "react";
import type { Verdict } from "./words.js";

/**
 * The address of every screen. The whole interface state that matters to someone else is
 * in the query string, so a run, a tab and the selected item are a link to send, and the
 * browser's back button walks the operator's own path through them.
 *
 * Addresses stay in the query because the control plane owns `/runs/…` and the other API
 * paths the dev server forwards to it.
 */
export const RUN_TABS = ["summary", "issues", "plan", "results", "how-it-ran", "requirements", "execution", "activity", "evaluation"] as const;
export type RunTab = typeof RUN_TABS[number];

export type Route =
  | { readonly page: "runs" }
  // `verdict`: the Issues tab's open verdict; left out of the address until one is chosen, so a link without it is as it was.
  | { readonly page: "run"; readonly runId: string; readonly tab: RunTab | null; readonly item: string | null; readonly verdict?: Verdict | null }
  | { readonly page: "new-run"; readonly from: string | null; readonly graph: string | null }
  | { readonly page: "workflows"; readonly source: string | null }
  | { readonly page: "settings" };

// Links written before the restructures name the old column-two views and the Overview tab, now the Summary.
const LEGACY_VIEWS: Readonly<Record<string, RunTab>> = Object.freeze({ graph: "activity", traces: "activity", feature: "requirements", testing: "execution", overview: "summary" });

// A verdict as the address writes it: one word, so `not checked` is `not-checked`.
const VERDICT_PARAMS: ReadonlyMap<string, Verdict> = new Map([["confirmed", "confirmed"], ["unsettled", "unsettled"], ["rejected", "rejected"], ["not-checked", "not checked"]]);
const verdictParam = (verdict: Verdict): string => verdict.replace(" ", "-");

export function parseRoute(search: string): Route {
  const query = new URLSearchParams(search);
  const run = query.get("run");
  if (run !== null && run !== "") {
    const view = query.get("view");
    const tab = view === null ? null : (RUN_TABS as readonly string[]).includes(view) ? view as RunTab : LEGACY_VIEWS[view] ?? null;
    // An unknown verdict is no verdict, as an unknown view is no tab.
    const verdict = VERDICT_PARAMS.get(query.get("verdict") ?? "");
    return { page: "run", runId: run, tab, item: query.get("item"), ...(verdict === undefined ? {} : { verdict }) };
  }
  const page = query.get("page");
  if (page === "new-run") return { page: "new-run", from: query.get("from"), graph: query.get("graph") };
  if (page === "workflows") return { page: "workflows", source: query.get("source") };
  if (page === "settings") return { page: "settings" };
  return { page: "runs" };
}

export function routeHref(route: Route, pathname = "/"): string {
  const query = new URLSearchParams();
  if (route.page === "run") {
    query.set("run", route.runId);
    if (route.tab !== null) query.set("view", route.tab);
    if (route.verdict != null) query.set("verdict", verdictParam(route.verdict));
    if (route.item !== null) query.set("item", route.item);
  } else if (route.page === "new-run") {
    query.set("page", "new-run");
    if (route.from !== null) query.set("from", route.from);
    if (route.graph !== null) query.set("graph", route.graph);
  } else if (route.page === "workflows") {
    query.set("page", "workflows");
    if (route.source !== null) query.set("source", route.source);
  } else if (route.page === "settings") {
    query.set("page", "settings");
  }
  const text = query.toString();
  return text === "" ? pathname : `${pathname}?${text}`;
}

/** What leaving the current page would discard; set while there are unsaved edits. */
export interface LeaveGuard { readonly title: string; readonly description: string }

export interface Navigation {
  readonly route: Route;
  /** `replace` rewrites the current history entry, for changes that are not a step of their own. */
  navigate(route: Route, options?: { readonly replace?: boolean }): void;
  /** Ask before any navigation away from the page while `guard` is set. */
  setGuard(guard: LeaveGuard | null): void;
  /** Read a remembered screen value (filters, scroll, selection) kept for this navigation session. */
  readViewState<T>(key: string): T | undefined;
  /** Keep a screen value so returning to the tab or list restores it. */
  writeViewState<T>(key: string, value: T): void;
}

const NavigationContext = createContext<Navigation | null>(null);

export function useNavigation(): Navigation {
  const navigation = useContext(NavigationContext);
  if (navigation === null) throw new Error("NAVIGATION_CONTEXT_MISSING");
  return navigation;
}

/** A leave waiting for the operator: through an in-app link, or a browser back/forward step already undone. */
export interface PendingLeave { readonly guard: LeaveGuard; readonly target: Route; readonly replace: boolean; readonly via: "link" | "history"; readonly delta?: number }

function historyPosition(state: unknown): number | null {
  if (typeof state !== "object" || state === null || !("arbitraPosition" in state)) return null;
  return typeof state.arbitraPosition === "number" && Number.isSafeInteger(state.arbitraPosition) ? state.arbitraPosition : null;
}

/**
 * History-backed navigation. A guarded page is left only after the operator confirms: an
 * in-app link asks before it moves, a browser back/forward step is undone and asked about
 * the same way, and a reload or close gets the browser's own prompt.
 */
export function NavigationProvider({ children, renderLeave }: { readonly children: ReactNode; readonly renderLeave: (pending: PendingLeave | null, keep: () => void, discard: () => void) => ReactNode }): ReactElement {
  const [route, setRoute] = useState<Route>(() => parseRoute(window.location.search));
  const [pending, setPending] = useState<PendingLeave | null>(null);
  const guard = useRef<LeaveGuard | null>(null);
  const restoring = useRef<PendingLeave | null>(null);
  const position = useRef(historyPosition(window.history.state) ?? 0);
  const current = useRef(route);
  current.current = route;
  // Per-provider store so filters, scroll positions and selections survive in-app navigation without leaking between tests.
  const viewStates = useRef<Map<string, unknown>>(new Map());

  const apply = useCallback((target: Route, replace: boolean): void => {
    const href = routeHref(target, window.location.pathname);
    if (replace || routeHref(target) === routeHref(current.current)) {
      window.history.replaceState({ ...window.history.state, arbitraPosition: position.current }, "", href);
    } else {
      window.history.pushState({ arbitraPosition: position.current + 1 }, "", href);
      position.current += 1;
    }
    current.current = target;
    setRoute(target);
  }, []);

  useEffect(() => {
    if (historyPosition(window.history.state) === null) {
      window.history.replaceState({ ...window.history.state, arbitraPosition: position.current }, "");
    }
    const onPop = (event: PopStateEvent): void => {
      const destination = historyPosition(event.state);
      // Present the choice only once the original entry is current again. A quick discard
      // must travel from that entry, not from the destination we are still undoing.
      if (destination === position.current) {
        if (restoring.current !== null) setPending(restoring.current);
        restoring.current = null;
        return;
      }
      const target = parseRoute(window.location.search);
      if (guard.current === null || routeHref(target) === routeHref(current.current)) {
        if (destination !== null) position.current = destination;
        current.current = target;
        setRoute(target);
        return;
      }
      if (destination === null) {
        // Fragment links and older entries have no known distance. Restore the page as before.
        window.history.pushState({ arbitraPosition: position.current }, "", routeHref(current.current, window.location.pathname));
        setPending({ guard: guard.current, target, replace: false, via: "history", delta: -1 });
        return;
      }
      const delta = destination - position.current;
      restoring.current = { guard: guard.current, target, replace: false, via: "history", delta };
      window.history.go(-delta);
    };
    const onUnload = (event: BeforeUnloadEvent): void => { if (guard.current !== null) { event.preventDefault(); event.returnValue = ""; } };
    window.addEventListener("popstate", onPop);
    window.addEventListener("beforeunload", onUnload);
    return () => { window.removeEventListener("popstate", onPop); window.removeEventListener("beforeunload", onUnload); };
  }, []);

  // Stable identities: pages hand these to effects, which must not re-run on every navigation.
  const navigate = useCallback((target: Route, options?: { readonly replace?: boolean }): void => {
    const replace = options?.replace === true;
    if (guard.current !== null && routeHref(target) !== routeHref(current.current)) setPending({ guard: guard.current, target, replace, via: "link" });
    else apply(target, replace);
  }, [apply]);
  const setGuard = useCallback((next: LeaveGuard | null): void => { guard.current = next; }, []);
  const readViewState = useCallback(<T,>(key: string): T | undefined => viewStates.current.get(key) as T | undefined, []);
  const writeViewState = useCallback(<T,>(key: string, value: T): void => { viewStates.current.set(key, value); }, []);
  const navigation = useMemo<Navigation>(() => ({ route, navigate, setGuard, readViewState, writeViewState }), [route, navigate, setGuard, readViewState, writeViewState]);

  const keep = (): void => setPending(null);
  const discard = (): void => {
    if (pending === null) return;
    guard.current = null;
    setPending(null);
    if (pending.via === "history") window.history.go(pending.delta ?? -1);
    else apply(pending.target, pending.replace);
  };
  return <NavigationContext.Provider value={navigation}>{children}{renderLeave(pending, keep, discard)}</NavigationContext.Provider>;
}

/** A real link: it opens in a new tab with the usual modifiers and navigates in place otherwise. */
export function Link({ to, replace = false, children, onClick, ...rest }: { readonly to: Route; readonly replace?: boolean; readonly children: ReactNode } & Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href">): ReactElement {
  const { navigate } = useNavigation();
  const follow = (event: MouseEvent<HTMLAnchorElement>): void => {
    onClick?.(event);
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate(to, { replace });
  };
  return <a {...rest} href={routeHref(to, typeof window === "undefined" ? "/" : window.location.pathname)} onClick={follow}>{children}</a>;
}

/**
 * React state remembered across tab and page switches under the current `NavigationProvider`.
 * Restores the remembered value for `key` on mount or when `key` changes, and writes updates back.
 */
export function useViewState<T>(key: string, initial: T): readonly [T, Dispatch<SetStateAction<T>>] {
  const { readViewState, writeViewState } = useNavigation();
  const [state, setState] = useState<T>(() => readViewState<T>(key) ?? initial);
  const keyRef = useRef(key);
  if (keyRef.current !== key) {
    keyRef.current = key;
    const restored = readViewState<T>(key) ?? initial;
    setState(restored);
  }
  const setStored = useCallback<Dispatch<SetStateAction<T>>>((next) => {
    setState((current) => {
      const value = typeof next === "function" ? (next as (prev: T) => T)(current) : next;
      writeViewState(keyRef.current, value);
      return value;
    });
  }, [writeViewState]);
  return [state, setStored];
}

/** Remembers and restores window vertical scroll position for `key` when returning to a view. */
export function useScrollMemory(key: string, ready = true): void {
  const { readViewState, writeViewState } = useNavigation();
  const scrollKey = `scroll:${key}`;
  useLayoutEffect(() => {
    const remember = (): void => { writeViewState(scrollKey, window.scrollY); };
    if (ready) {
      const saved = readViewState<number>(scrollKey);
      if (saved !== undefined && saved !== window.scrollY) window.scrollTo(0, saved);
      remember();
      window.addEventListener("scroll", remember, { passive: true });
      // During teardown the replacement page may already have clamped the window offset.
      return () => window.removeEventListener("scroll", remember);
    }
    // Ignore automatic clamps during loading, but respect scrolling initiated by the reader.
    let intentional = false;
    const mark = (): void => { intentional = true; };
    const keyDown = (event: KeyboardEvent): void => {
      if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) mark();
    };
    const scroll = (): void => { if (intentional) remember(); };
    window.addEventListener("wheel", mark, { passive: true });
    window.addEventListener("touchmove", mark, { passive: true });
    window.addEventListener("keydown", keyDown);
    window.addEventListener("scroll", scroll, { passive: true });
    return () => {
      window.removeEventListener("wheel", mark);
      window.removeEventListener("touchmove", mark);
      window.removeEventListener("keydown", keyDown);
      window.removeEventListener("scroll", scroll);
    };
  }, [scrollKey, ready, readViewState, writeViewState]);
}
