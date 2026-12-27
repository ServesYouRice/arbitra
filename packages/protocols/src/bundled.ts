import { readFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, parse } from "node:path";
import type { ProtocolControlPlane } from "./registry.js";
import { assertProtocolId, parseSemver } from "./versioning.js";

/**
 * Resolve installed assets relative to this package, never the audited repository. The single-file app, which has no
 * installed packages, names where it unpacked them in ARBITRA_PROTOCOL_ASSETS.
 */
export function bundledProtocolControlPlane(): ProtocolControlPlane {
  const override = process.env["ARBITRA_PROTOCOL_ASSETS"];
  if (override !== undefined && (!isAbsolute(override) || (process.platform === "win32" && parse(override).root.length === 1))) {
    throw new Error("PROTOCOL_ASSETS_PATH_NOT_ABSOLUTE: ARBITRA_PROTOCOL_ASSETS");
  }
  const root = override ?? join(dirname(createRequire(import.meta.url).resolve("@arbitra/protocols/package.json")), "assets");
  return {
    async read(id, version) {
      assertProtocolId(id); parseSemver(version);
      try {
        const [protocolBytes, metadataBytes] = await Promise.all([
          readFile(join(root, id, version, "protocol.md")),
          readFile(join(root, id, version, "metadata.json")),
        ]);
        return { protocolBytes, metadataBytes, source: "trusted_base", sourceRevision: `installed:${id}@${version}` };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    },
    async listVersions(id) {
      assertProtocolId(id);
      try {
        return (await readdir(join(root, id), { withFileTypes: true })).filter((entry) => entry.isDirectory()).map(({ name }) => name).filter((version) => {
          try { parseSemver(version); return true; } catch { return false; }
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
    },
  };
}
