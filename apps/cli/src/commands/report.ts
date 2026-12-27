import { redactNamedValue, redactSecrets, REDACTION_PATTERN_VERSION } from "@arbitra/security/redaction";
import type { CoreCommandResult } from "../core.js";

/**
 * `report <run-id>` renders the evaluation surface for one run.
 *
 * The core returns exactly what the guarded query layer produced: an identity refusal is
 * a refusal, and an unmeasured value is null, never zero. This command adds one thing —
 * outbound redaction — and then fails closed if anything secret-shaped survived it, so no
 * report can leave the application unredacted.
 */
export interface ReportCommandPort { report(runId: string): Promise<CoreCommandResult> }
export interface RedactedReport { readonly report: unknown; readonly redaction: { readonly patternVersion: typeof REDACTION_PATTERN_VERSION; readonly count: number } }

export async function executeReport(core: ReportCommandPort, argv: readonly string[]): Promise<CoreCommandResult> {
  const [runId, ...options] = argv;
  if (runId === undefined || runId.startsWith("--")) return { disposition: "system_failure", reasons: ["missing_argument:report"], value: null };
  if (options.length !== 0) return { disposition: "system_failure", reasons: ["invalid_arguments:report"], value: null };
  const result = await core.report(runId);
  const clean = {
    ...result,
    ...(result.reasons === undefined ? {} : { reasons: result.reasons.map((reason) => redactSecrets(reason).text) }),
    ...(result.value == null ? {} : { value: redactReport(result.value) }),
  };
  if (redactSecrets(JSON.stringify(clean)).redactions.length > 0) {
    return { disposition: "system_failure", reasons: ["report_redaction_failed"], value: null };
  }
  return clean;
}

export function redactReport(value: unknown): RedactedReport {
  let count = 0;
  const mask = (text: string): string => {
    const clean = redactSecrets(text);
    count += clean.redactions.length;
    return clean.text;
  };
  const walk = (node: unknown): unknown => {
    if (typeof node === "string") return mask(node);
    if (Array.isArray(node)) return node.map(walk);
    if (typeof node === "object" && node !== null) {
      const entries = new Map<string, unknown>();
      const suffixes = new Map<string, number>();
      for (const [key, item] of Object.entries(node as Record<string, unknown>)) {
        const base = mask(key);
        let name = base;
        let suffix = suffixes.get(base) ?? 2;
        while (entries.has(name)) name = base + "#" + suffix++;
        suffixes.set(base, suffix);
        if (typeof item === "string") {
          const text = redactNamedValue(key, item);
          if (text !== item) count++;
          entries.set(name, text);
        } else entries.set(name, walk(item));
      }
      return Object.fromEntries(entries);
    }
    return node;
  };
  const report = walk(value);
  return { report, redaction: { patternVersion: REDACTION_PATTERN_VERSION, count } };
}
