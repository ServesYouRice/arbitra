import type { FolderListing, FolderPlaces, FolderPlacesRequest, FolderRequest } from "@arbitra/schemas/repository-folders.js";
import { assertNoSecretEgress, type HttpSchemas, type RouteServer } from "./control-plane.js";

/** The folders of this computer, listed one folder at a time (`LocalFolders` in ../folders.ts). Read-only. */
export interface FolderCore {
  list(request: FolderRequest): Promise<FolderListing>;
  places(request: FolderPlacesRequest): Promise<FolderPlaces>;
}

/**
 * POSTs, though they only read: a browser sends the `Origin` of the page behind every POST, so another website's
 * request is refused before the disk is touched. A link or an image on that site could send a GET without one, and on
 * Windows a path naming that site's own server would then have this computer sign in to it.
 */
export const FOLDER_ROUTE_INVENTORY = [["POST", "/repositories/folders"], ["POST", "/repositories/places"]] as const;

export function registerFolderRoutes(server: RouteServer, core: FolderCore, schemas: HttpSchemas): void {
  for (const [method, url] of FOLDER_ROUTE_INVENTORY) {
    const schema = schemas[`${method} ${url}`];
    if (schema === undefined) throw new Error(`MISSING_HTTP_SCHEMA:${method} ${url}`);
    server.route({ method, url, schema, handler: async ({ body }) => assertNoSecretEgress(await (url === "/repositories/folders" ? core.list(body as FolderRequest) : core.places(body as FolderPlacesRequest))) });
  }
}
