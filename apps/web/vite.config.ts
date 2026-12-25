import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { configDefaults } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  resolve: { alias: {
    "elkjs": fileURLToPath(new URL("./node_modules/elkjs/lib/elk.bundled.js", import.meta.url)),
    "@arbitra/schemas/glyphs": fileURLToPath(new URL("../../packages/schemas/src/glyphs.ts", import.meta.url)),
    "@arbitra/schemas/http-control-plane": fileURLToPath(new URL("../../packages/schemas/src/http-control-plane.ts", import.meta.url)),
    // What a dollar limit has left, shared with the runtime that keeps it; the module imports nothing.
    "@arbitra/runtime/dollar-limit.js": fileURLToPath(new URL("../../packages/runtime/src/dollar-limit.ts", import.meta.url)),
    // The rules that read a failure's kind, shared with the server's run helper; the module imports nothing.
    "@arbitra/runtime/failure-kinds.js": fileURLToPath(new URL("../../packages/runtime/src/failure-kinds.ts", import.meta.url)),
    // How a leave-out is read, shared with the snapshot so New run counts what a run reads; the module imports nothing.
    "@arbitra/runtime/leave-outs.js": fileURLToPath(new URL("../../packages/runtime/src/leave-outs.ts", import.meta.url)),
    // How lines and places read, shared with the plan export; the module imports nothing.
    "@arbitra/runtime/line-span.js": fileURLToPath(new URL("../../packages/runtime/src/line-span.ts", import.meta.url)),
    // How many issues a run probably missed, in the words of its text report; the module imports nothing.
    "@arbitra/runtime/missed-estimate.js": fileURLToPath(new URL("../../packages/runtime/src/missed-estimate.ts", import.meta.url)),
    // How the Summary ranks the issues to worry about first, shared with the server's short summary; the module imports nothing.
    "@arbitra/runtime/short-summary.js": fileURLToPath(new URL("../../packages/runtime/src/short-summary.ts", import.meta.url)),
  } },
  // The entry chunk is what the size warning is for, and it sits near 300 kB. The only
  // chunk above the 500 kB default is elkjs, a single 1.4 MB vendor module that cannot be
  // split further and is already loaded on demand behind the graph view, so the limit is
  // raised past it rather than left to warn on every build.
  // Browser scenarios under e2e/ run through Playwright (`pnpm e2e`), never through vitest.
  // jsdom view tests take 1–3 s locally but crossed the 5 s default on a loaded Linux CI
  // runner (feature contract controls, 5007 ms); the limit leaves room for that.
  test: { setupFiles: ["./test/setup.ts"], exclude: [...configDefaults.exclude, "e2e/**"], testTimeout: 20_000 },
  build: { outDir: "dist", sourcemap: true, chunkSizeWarningLimit: 1500 },
  // The UI addresses the control plane with root-relative paths, so the dev server
  // forwards exactly the control-plane and evaluation route prefixes to it and serves
  // everything else itself. Without this the app fetches its own index.html and reports
  // the API as unavailable.
  server: {
    host: "127.0.0.1",
    port: 4173,
    proxy: Object.fromEntries(["/configurations", "/repositories", "/estimate", "/preflight", "/runs", "/workflows", "/diagnostics", "/handoff", "/helper", "/settings"].map((prefix) => [prefix, {
      target: "http://127.0.0.1:4178",
      changeOrigin: false,
    }])),
  },
});
