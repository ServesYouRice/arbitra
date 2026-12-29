import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { resolvedImports } from "../../src/preflight/modules.js";

describe("preflight import extraction", () => {
  it("keeps side effects, lists, re-exports and call forms", () => {
    const content = `import './side'; import d from './default'; import { x } from './named';
      import * as n from './namespace'; import {
        a,
        b
      } from './multi';
      export {z} from './export'; export * from './star';
      require( './require' ); route('./route'); register('./register'); use('./use');`;
    const expected = ["default.ts", "export.ts", "multi.ts", "named.ts", "namespace.ts", "register.ts",
      "require.ts", "route.ts", "side.ts", "star.ts", "use.ts"];
    const paths = resolvedImports([{ path: "main.ts", content }, ...expected.map((path) => ({ path }))]);
    expect(paths.get("main.ts")).toEqual(expected);
  });

  // A synchronous matcher can block the test runner's own timeout. Bound it in a child.
  it.each(["whitespace", "exports"])("finishes a near-limit file with %s", (kind) => {
    const url = new URL("../../src/preflight/modules.ts", import.meta.url).href;
    const script = `
      import { resolvedImports } from ${JSON.stringify(url)};
      const content = ${kind === "whitespace" ? '"import " + " ".repeat(510 * 1024) + "x"' : '"export const x = 0;".repeat(27000)'};
      console.log(resolvedImports([{ path: "main.ts", content }]).get("main.ts").length);
    `;
    const result = execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", script],
      { encoding: "utf8", timeout: 12_000 });
    expect(result.trim()).toBe("0");
  }, 20_000);
});
