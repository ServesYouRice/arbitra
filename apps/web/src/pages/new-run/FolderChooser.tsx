import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactElement } from "react";
import type { FolderListing, FolderPlace, FolderRequest } from "../../api/runs.js";
import { useApis } from "../../app/apis.js";
import { basename } from "../../app/format.js";
import { counted } from "../../app/words.js";
import { ignoreHeldEnter, keepTabInside } from "../../controls/modal.js";

/** "Opening…" shows only for a folder that takes this long, so an ordinary click does not flicker. */
const SLOW_MS = 250;

/**
 * Chooses a folder of this computer inside the page, the same on every system: open folders until the project's own is
 * open, or paste its path, then choose it. The path field always says which folder that is. A modal dialog: Tab stays
 * inside it, Escape closes it, and the page gives the focus back to Browse. The folders are one stop for Tab; the arrow
 * keys move through them. It opens beside `typed`, the path already in the page's own field.
 */
export function FolderChooser({ typed, onChoose, onClose }: { readonly typed: string; readonly onChoose: (path: string) => void; readonly onClose: () => void }): ReactElement {
  const { runs } = useApis();
  const [listing, setListing] = useState<FolderListing | null>(null);
  const [places, setPlaces] = useState<readonly FolderPlace[]>([]);
  const [path, setPath] = useState("");
  const [current, setCurrent] = useState(0);
  const [failure, setFailure] = useState<string | null>(null);
  const [opening, setOpening] = useState(true);
  const [slow, setSlow] = useState(false);
  const pathField = useRef<HTMLInputElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const chooseButton = useRef<HTMLButtonElement>(null);
  const latestClose = useRef(onClose);
  latestClose.current = onClose;
  // Only the last folder asked for is shown: one that a slow drive answers later is not.
  const ticket = useRef(0);
  const entered = useRef(false);

  /** Lists a folder. `enter`: the focus follows into the list; `choose`: it is chosen once it is known to be there. */
  const open = async (request: FolderRequest, { enter = false, choose = false }: { readonly enter?: boolean; readonly choose?: boolean } = {}): Promise<void> => {
    const mine = ++ticket.current;
    const before = path;
    setOpening(true); setFailure(null);
    try {
      const next = await runs.folders(request);
      if (mine !== ticket.current) return;
      if (choose && pathField.current?.value === before) { onChoose(asField(next.path)); return; }
      entered.current = enter;
      setListing(next); setCurrent(Math.max(0, next.folders.findIndex((folder) => folder.path === next.near)));
      // What the person has typed since then stays.
      setPath((now) => now === before ? asField(next.path) : now);
    } catch (cause) { if (mine === ticket.current) setFailure(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (mine === ticket.current) setOpening(false); }
  };

  useEffect(() => {
    panel.current?.focus();
    void open({ near: typed.trim() });
    // On their own, so that they are there whether or not the first folder answers. Without them the paths still work.
    void runs.folderPlaces({ near: typed.trim() }).then(({ places: known }) => setPlaces(known), () => undefined);
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      latestClose.current();
    };
    document.addEventListener("keydown", onKey);
    const release = keepTabInside(panel);
    return () => { ticket.current += 1; release(); document.removeEventListener("keydown", onKey); };
  }, []);
  useEffect(() => {
    if (!opening) { setSlow(false); return; }
    const timer = setTimeout(() => setSlow(true), SLOW_MS);
    return () => clearTimeout(timer);
  }, [opening]);
  // A folder opened from the list takes its button away, so the focus goes on to its first folder, or to choosing it
  // when it has none. Going up or to a drive leaves the focus where it is. As the folder shows, not after: a folder
  // chosen in between would take the focus with it as the chooser closes.
  useLayoutEffect(() => {
    if (listing === null) return;
    const item = itemsOf(list.current)[current];
    if (entered.current || document.activeElement === panel.current) (item ?? chooseButton.current)?.focus();
    else item?.scrollIntoView({ block: "nearest" });
  }, [listing]);

  const onListKey = (event: ReactKeyboardEvent): void => {
    const items = itemsOf(list.current);
    const to = event.key === "ArrowDown" ? current + 1 : event.key === "ArrowUp" ? current - 1 : event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : null;
    if (to === null) return;
    event.preventDefault();
    items[Math.min(Math.max(to, 0), items.length - 1)]?.focus();
  };
  // Windows' "Copy as path" puts quotes around it: the server takes them off, and the button does not show them.
  const written = path.trim();
  const choose = (): void => { if (listing !== null && written === asField(listing.path)) onChoose(written); else void open({ path: written }, { choose: true }); };
  const parent = listing?.parent ?? null;
  const folders = listing?.folders ?? [];
  const projects = folders.filter(({ project }) => project === true).length;
  const unchecked = folders.filter(({ project }) => project === null).length;
  // It names the folder listed, since the field can hold another: one being typed, or one that was not found.
  const status = slow ? "Opening…" : listing === null ? "" : `In “${basename(listing.path)}”: ${[folders.length === 0 ? "no folders" : counted(folders.length, "folder"),
    ...projects === 0 ? [] : [counted(projects, "Git project")], ...unchecked === 0 ? [] : [`${unchecked.toLocaleString("en")} not checked for Git`], ...listing.omitted === 0 ? [] : [`${listing.omitted.toLocaleString("en")} more not listed: paste the path to open one`]].join(" · ")}`;
  return <div className="chooser-backdrop">
    <div aria-describedby="chooser-how" aria-labelledby="chooser-title" aria-modal="true" className="chooser" ref={panel} role="dialog" tabIndex={-1} onKeyDownCapture={ignoreHeldEnter}>
      <div className="chooser__head">
        <h2 className="panel-title" id="chooser-title">Choose the project folder</h2>
        <p className="note" id="chooser-how">Open the project's folder, or paste its path. Then choose it.</p>
      </div>
      <form className="chooser__path" onSubmit={(event) => { event.preventDefault(); if (written !== "") void open({ path: written }); }}>
        <input ref={pathField} aria-label="folder path" spellCheck={false} value={path} onChange={(event) => setPath(event.target.value)} />
        <button className="button" disabled={written === ""} type="submit">Open</button>
      </form>
      {failure === null ? null : <p className="state" data-state="degraded" role="alert">{folderFailure(failure)}</p>}
      <div className="chooser__places">
        <button aria-disabled={parent === null} className="button" type="button" onClick={() => { if (parent !== null) void open({ path: parent, ...listing === null ? {} : { near: listing.path } }); }}>Up one folder</button>
        {places.map((place) => <button className="button" key={place.path} title={place.path} type="button" onClick={() => { void open({ path: place.path }); }}>{place.name}</button>)}
      </div>
      <p className="note" role="status">{status}</p>
      <div className="chooser__folders">
        {folders.length === 0 ? null : <ul aria-busy={opening} aria-label={`folders in ${basename(listing?.path ?? "")}`} key={listing?.path} ref={list} onKeyDown={onListKey}>
          {folders.map((folder, index) => <li key={folder.name}>
            <button className="chooser__folder" data-project={folder.project === true} tabIndex={index === current ? 0 : -1} type="button" onClick={once(() => { void open({ path: folder.path }, { enter: true }); })} onFocus={() => setCurrent(index)}>
              <span className="chooser__name">{folder.name}</span>{folder.project === true ? <> <span className="chooser__tag">Git project</span></> : folder.project === null ? <> <span className="note">Git not checked</span></> : null}
            </button></li>)}
        </ul>}
      </div>
      <div className="actions">
        <button className="button button--primary" disabled={written === ""} ref={chooseButton} type="button" onClick={once(choose)}>{written === "" ? "Choose this folder" : `Choose “${basename(written.replaceAll("\"", ""))}”`}</button>
        <button className="button" type="button" onClick={onClose}>Cancel</button>
      </div>
    </div>
  </div>;
}

/**
 * A double click acts once: its second click lands on whatever the first one brought there. The browser counts it as the
 * second even when the list has changed in between, at the double-click speed the person has set.
 */
const once = (act: () => void) => (event: ReactMouseEvent): void => { if (event.detail < 2) act(); };

/** A listed folder's path as the path fields hold it: a separator keeps a space at its end, which they trim as typed. */
const asField = (path: string): string => /\s$/u.test(path) ? `${path}/` : path;

const itemsOf = (list: HTMLUListElement | null): readonly HTMLButtonElement[] => [...list?.querySelectorAll("button") ?? []];

/** The server's own words for a folder it could not list; another failure keeps what it says beside what to do. */
function folderFailure(message: string): string {
  return /^FOLDER_[A-Z_]+: (.+) \(RUN_API_\d+\)$/su.exec(message)?.[1] ?? `The folders could not be read; close this and paste the path under Project instead · ${message}`;
}
