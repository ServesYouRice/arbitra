const { RuleTester } = require("eslint");
const rule = require("../no-workflow-nondeterminism.cjs");

const core = "import { ActivityRuntime } from '@arbitra/core/activity.js'; ";
const runtime = core + "const runtime = new ActivityRuntime(options); ";
const typed = { parser: require("typescript-eslint").parser };
const outside = [{ messageId: "outsideActivity" }];

const tester = new RuleTester({
  languageOptions: { ecmaVersion: 2022, sourceType: "module" },
});

tester.run("no-workflow-nondeterminism", rule, {
  valid: [
    "a.localeCompare(b, 'cs')",
    "new Intl.Collator(['en'])",
    "Intl.Collator('fr')",
    runtime + "runtime.activity('clock', async () => Date.now())",
    runtime + "runtime.activity('rng', async () => Math.random())",
    runtime + "runtime.activity('network', async () => fetch('https://example.invalid'))",
    runtime + "import { exec } from 'node:child_process'; runtime.activity('shell', async () => exec('git status'))",
    {
      filename: "packages/core/src/runner/workflow-runner.ts",
      code: "import { ActivityRuntime as Runtime } from '../activity.js'; const r = new Runtime(config); r.activity(id, async () => list.map(() => Date.now()))",
      languageOptions: typed,
    },
    { code: core + "function run(r: ActivityRuntime) { r.activity(id, function () { return Date.now() }) }", languageOptions: typed },
    { code: core + "class Runner { runtime: ActivityRuntime; run() { this.runtime.activity(id, () => Date.now()) } }", languageOptions: typed },
    { code: core + "class Runner { constructor(private runtime: ActivityRuntime) {} run() { this.runtime.activity(id, () => Date.now()) } }", languageOptions: typed },
    { filename: "packages/core/src/activity.ts", code: "export class ActivityRuntime {} const r = new ActivityRuntime(); r.activity(id, () => Date.now())" },
    "const value = new Date(0)",
    "// arbitra-determinism: allow -- adapter boundary\nDate.now()",
  ],
  invalid: [
    ...[
      "edges.sort((a, b) => a.id.localeCompare(b.id))",
      "a.localeCompare(b, undefined, options)",
      "a['localeCompare'](b)",
      "new Intl.Collator()",
      "Intl.Collator(undefined)",
      runtime + "runtime.activity(id, () => a.localeCompare(b))",
    ].map((code) => ({ code, errors: [{ messageId: "implicitLocale" }] })),
    { code: "const activity = fn => fn(); activity(() => Date.now())", errors: outside },
    { code: "runtime.activity(id, () => Date.now())", errors: outside },
    { code: "const r = {}; r.activity(id, () => Date.now())", errors: outside },
    { code: runtime + "runtime.activity(() => Date.now(), fn)", errors: outside },
    { code: runtime + "runtime.activity(id, fn, () => Date.now())", errors: outside },
    { code: runtime + "function other(runtime) { runtime.activity(id, () => Date.now()) }", errors: outside },
    { code: "import { ActivityRuntime } from './activity.js'; const r = new ActivityRuntime(); r.activity(id, () => Date.now())", filename: "packages/workflow/src/run.ts", errors: outside },
    { code: core + "class Runner { runtime: ActivityRuntime; run() { function other() { this.runtime.activity(id, () => Date.now()) } } }", languageOptions: typed, errors: outside },
    { code: core + "let r = new ActivityRuntime(); r = other; r.activity(id, () => Date.now())", errors: outside },
    { code: "Date.now()", errors: [{ messageId: "outsideActivity" }] },
    { code: "new Date()", errors: [{ messageId: "outsideActivity" }] },
    { code: "Math.random()", errors: [{ messageId: "outsideActivity" }] },
    { code: "fetch('https://example.invalid')", errors: [{ messageId: "outsideActivity" }] },
    {
      code: "import { exec as run } from 'node:child_process'; run('git status')",
      errors: [{ messageId: "outsideActivity" }],
    },
    {
      code: "const cp = require('child_process'); cp.spawn('git', ['status'])",
      languageOptions: { sourceType: "script" },
      errors: [{ messageId: "outsideActivity" }],
    },
  ],
});
