import { useEffect, useId, useRef, useState, type ReactElement } from "react";
import { CopyButton } from "../../controls/CopyButton.js";

/** Where problems are reported. Opened empty: an address is logged and kept in history, so no part of a report is put in one. */
export const ISSUES_NEW = "https://github.com/ServesYouRice/arbitra/issues/new";
/** The agreement earlier versions kept, under which saving any project's plan also opened a filled-in issue. */
const RETIRED_KEY = "arbitra.send-reports";

async function problemReport(runId: string): Promise<string> {
  const response = await fetch(`/diagnostics/runs/${encodeURIComponent(runId)}/summary`);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return await response.text();
}

/**
 * "Report a problem": a short text about the run to read, edit and copy, and a link to an empty issue form. arbitra
 * sends nothing, and the text goes into no address: GitHub has it once the person pastes it there.
 */
export function SendReport({ runId, className = "link-button more-link" }: { readonly runId: string; readonly className?: string }): ReactElement {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  useEffect(() => { try { window.localStorage.removeItem(RETIRED_KEY); } catch { /* nothing was kept where storage cannot be read */ } }, []);
  const pending = useRef<Promise<string> | null>(null);
  useEffect(() => () => { pending.current = null; }, [runId]);
  const toggle = (): void => {
    setOpen(!open);
    if (open || text !== null || pending.current !== null) return;
    setFailure(null);
    const request = problemReport(runId);
    pending.current = request;
    void request.then((draft) => {
      if (pending.current !== request) return;
      pending.current = null;
      setText(draft);
    }, (error: unknown) => {
      if (pending.current !== request) return;
      pending.current = null;
      setFailure(error instanceof Error ? error.message : String(error));
    });
  };
  return <>
    <button aria-controls={open ? id : undefined} aria-expanded={open} className={className} type="button" onClick={toggle}>Report a problem</button>
    {!open ? null : <div aria-label="problem report" className="send-report" id={id} role="group">
      {failure !== null ? <p className="state" data-state="degraded" role="alert">The text could not be read ({failure}). You can still open an empty issue.</p>
        : text === null ? <p className="note" role="status">reading the run</p> : <>
          <p className="prose">Nothing has left this computer. Edit the text, copy it, then paste it into a new issue. Issues are public.</p>
          <textarea aria-label="report text" className="run-report__text" rows={10} value={text} onChange={(event) => setText(event.target.value)} />
        </>}
      <div className="actions">
        {text === null ? null : <CopyButton className="button button--primary" label="Copy the text" text={text} />}
        <a className="button" href={ISSUES_NEW} referrerPolicy="no-referrer" rel="noopener noreferrer" target="_blank">Open an empty issue on GitHub</a>
      </div>
      <p className="note">GitHub gets the text when you paste it there, before you submit. If copying fails, select the text and copy it yourself.</p>
    </div>}
  </>;
}
