/**
 * The folders inside one folder of this computer (`POST /repositories/folders`), as New run's folder chooser lists
 * them. It names folders only: never a file, and nothing a file holds.
 */
export interface FolderListing {
  /** The folder listed, whole. */
  readonly path: string;
  /** The folder it is in; null at a root, such as `C:\` or `/`. */
  readonly parent: string | null;
  readonly folders: readonly ListedFolder[];
  /** Folders it holds that are not listed: past the most one answer lists, or with a name that reads as a key. */
  readonly omitted: number;
  /** The listed folder the request's `near` names, as the list writes it; absent when none does. */
  readonly near?: string;
}
export interface ListedFolder { readonly name: string; readonly path: string; /** It holds a `.git`; null when that was not found out in time. */ readonly project: boolean | null }
/** `path` is the folder to list. Without it the list starts beside `near`, the folder typed so far, else in the person's own folder. */
export interface FolderRequest { readonly path?: string; readonly near?: string }

/** Where else to start from (`POST /repositories/places`): the person's own folder, then each drive. `near` is the folder typed so far. */
export interface FolderPlaces { readonly places: readonly FolderPlace[] }
export interface FolderPlace { readonly name: string; readonly path: string }
export interface FolderPlacesRequest { readonly near?: string }
