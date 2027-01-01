import assert from "node:assert/strict";
import test from "node:test";
import { parseArguments } from "./arguments.mjs";

for (const variant of ["whole", "sections"]) {
  for (const size of [[], ["8"]]) {
    for (const flags of [[], ["--limits", "200000:32000"]]) {
      const args = ["run", "out", variant, ...size, ...flags];
      test(args.join(" "), () => {
        const parsed = parseArguments(args);
        assert.deepEqual(parsed.limits, flags.length ? [200000, 32000] : undefined);
        assert.equal(parsed.issuesPerSection, size.length ? 8 : 13);
        assert.deepEqual([parsed.source, parsed.output, parsed.variant], ["run", "out", variant]);
      });
    }
  }
}

test("allows limits before section size without changing the argument array", () => {
  const args = Object.freeze(["run", "out", "sections", "--limits", "100:20", "7"]);
  assert.deepEqual(parseArguments(args), { source: "run", output: "out", variant: "sections", limits: [100, 20], issuesPerSection: 7 });
});

test("rejects malformed or repeated options and invalid sizes with usage", () => {
  for (const rest of [["--limits"], ["--limits", "10:2", "--limits", "10:2"], ["--other"], ["8", "extra"], ["8", "--bad"],
    ...["", "0", "-1", "1.2", "1e2", "501", "eight"].map(value => [value]),
    ...["", "1", ":2", "1:", "1:2:3", "0:1", "5:0", "-1:2", "7:2.5", "1e2:1", "9007199254740992:1"].map(value => ["--limits", value])]) {
    assert.throws(() => parseArguments(["run", "out", "sections", ...rest]), /usage: plan.mjs/u, rest.join(" "));
  }
  for (const args of [[], ["run", "out"], ["run", "out", "other"], ["run", "out", "whole", "--bad"]]) {
    assert.throws(() => parseArguments(args), /usage: plan.mjs/u);
  }
});
