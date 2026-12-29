import { useEffect, useRef, useState, type ReactElement } from "react";

// All copy buttons share one clipboard, including reports that take time to fetch.
let latestCopy = 0;

/**
 * Copies `text` (or what `read` returns, read at the click) and says whether it worked. The clipboard exists only in a
 * secure context; localhost is one, other hosts may not be. `label` says what is copied; for two seconds after a click
 * the button says whether it worked instead.
 */
export function CopyButton({ text, read, label, className = "button" }: { readonly text?: string; readonly read?: () => Promise<string>; readonly label: string; readonly className?: string }): ReactElement {
  const [copied, setCopied] = useState<"copied" | "failed" | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; clearTimeout(timer.current); };
  }, []);
  const copy = async (): Promise<void> => {
    const request = ++latestCopy;
    const current = (): boolean => mounted.current && request === latestCopy;
    clearTimeout(timer.current);
    setCopied(null);
    const done = (outcome: "copied" | "failed"): void => {
      if (!current()) return;
      setCopied(outcome);
      timer.current = setTimeout(() => setCopied(null), 2_000);
    };
    try {
      const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard;
      if (clipboard === undefined) { done("failed"); return; }
      const value = read === undefined ? text ?? "" : await read();
      if (!current()) return;
      await clipboard.writeText(value);
      done("copied");
    } catch { done("failed"); }
  };
  return <button aria-live="polite" className={className} type="button" onClick={copy}>{copied === null ? label : copied === "copied" ? "Copied" : "Could not copy"}</button>;
}
