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
  /** Folders it holds that are not listed: past the most one answer lists, or a link that did not answer in time. */
  readonly omitted: number;
  /** Where else to start from: the person's own folder, then each drive. Only when the chooser opens (no `path` asked for). */
  readonly places?: readonly FolderPlace[];
}
export interface ListedFolder { readonly name: string; readonly path: string; /** It holds a `.git`. */ readonly project: boolean }
export interface FolderPlace { readonly name: string; readonly path: string }

/** `path` is the folder to list. Without it the list starts beside `near`, the folder typed so far, else in the person's own folder. */
export interface FolderRequest { readonly path?: string; readonly near?: string }
