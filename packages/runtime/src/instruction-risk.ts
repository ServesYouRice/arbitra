import { INJECTION_SCANNER_VERSION, scan } from "@arbitra/security/scanner/index";
import { suppressionCandidates, type SuppressionCandidate } from "@arbitra/security/suppression";
import type { AuditFinding } from "./auditors.js";
import type { RepositorySnapshot } from "./repository.js";

export const INSTRUCTION_RISK_KIND = "instruction-risk-scan";

/** A file the scanner flagged, with its matches as line ranges. */
export interface FlaggedFile {
  readonly path: string;
  readonly level: "high" | "medium" | "low";
  readonly matches: readonly { readonly ruleId: string; readonly level: string; readonly reason: string; readonly startLine: number; readonly endLine: number }[];
}

/** A suppression candidate with the lines it covers, so a person can open them. */
export type InstructionRiskCandidate = SuppressionCandidate & { readonly lines: readonly { readonly startLine: number; readonly endLine: number }[] };

/**
 * Text in the audited files that reads like instructions to a model (hidden Unicode and tag characters, encoded
 * payloads, "do not report" wording, text that closes a prompt's wrapper), found without a model call, and the
 * flagged places an auditor read but no finding cites. Repository text is framed as untrusted and the models report
 * instruction-shaped text themselves; this is the deterministic check beside them. A candidate is a warning, not an
 * issue: it is listed for a person and changes no verdict.
 *
 * An auditor read every file of its scope except the surfaces its discovery recorded as unexamined, which name the
 * file paths they left out.
 */
export function instructionRisk(snapshot: RepositorySnapshot, auditors: readonly { readonly auditorId: string; readonly unexamined: readonly string[] }[], findings: readonly AuditFinding[]): { readonly report: { readonly scannerVersion: string; readonly filesScanned: number; readonly flagged: readonly FlaggedFile[] }; readonly candidates: readonly InstructionRiskCandidate[] } {
  const lineStarts = new Map<string, readonly number[]>();
  const flagged: FlaggedFile[] = [];
  const scans: Parameters<typeof suppressionCandidates>[0][number][] = [];
  for (const file of snapshot.files) {
    const starts: number[] = [];
    let offset = 0;
    for (const line of file.lines) { starts.push(offset); offset += Buffer.byteLength(line) + 1; }
    starts.push(offset);
    lineStarts.set(file.path, starts);
    const result = scan(file.lines.join("\n"), file.path);
    if (result.instructionRisk.level === null) continue;
    scans.push({ path: file.path, instructionRisk: result.instructionRisk });
    flagged.push({ path: file.path, level: result.instructionRisk.level, matches: result.instructionRisk.affectedRanges.map(({ ruleId, level, reason, byteStart, byteEnd }) => ({ ruleId, level, reason, ...lineRange(starts, byteStart, byteEnd) })) });
  }
  const paths = snapshot.files.map(({ path }) => path);
  const exposure = auditors.map(({ auditorId, unexamined }) => ({ auditorId, ranges: readRanges(lineStarts, unexamined) }));
  const citations = findings.map(({ sourceFindingId, locations }) => ({ sourceFindingId, citations: locations.flatMap(({ path, startLine, endLine }) => {
    const starts = lineStarts.get(path);
    return starts === undefined ? [] : [{ path, start: starts[startLine - 1] ?? 0, end: starts[endLine] ?? starts.at(-1) ?? 0 }];
  }) }));
  const candidates = suppressionCandidates(scans, { paths }, exposure, citations).map((candidate) => {
    const starts = lineStarts.get(candidate.path) ?? [0];
    return Object.freeze({ ...candidate, lines: Object.freeze(candidate.affectedRanges.map(({ start, end }) => lineRange(starts, start, end))) });
  });
  return { report: Object.freeze({ scannerVersion: INJECTION_SCANNER_VERSION, filesScanned: snapshot.files.length, flagged: Object.freeze(flagged) }), candidates: Object.freeze(candidates) };
}

/** Subtract only unambiguous primary gaps. Follow-ups and joint context are additional passes. */
function readRanges(lineStarts: ReadonlyMap<string, readonly number[]>, unexamined: readonly string[]) {
  const gaps = new Map<string, { start: number; end: number }[]>();
  for (const entry of unexamined) {
    if (entry.startsWith("injection_follow_up:") || entry.startsWith("module_joint_context:")) continue;
    const surface = entry.replace(/^discovery_(?:provider_refused|reply_rejected|provider_failed|output_limited|context_exceeded):/u, "");
    if (surface !== entry && lineStarts.has(entry)) continue;
    // Only consume a numeric suffix if the remaining path exists. A colon can be part of a filename.
    const suffix = /:([1-9][0-9]*)(?:-([1-9][0-9]*))?$/u.exec(surface);
    const base = suffix === null ? surface : surface.slice(0, suffix.index);
    const partial = suffix !== null && lineStarts.has(base);
    if (partial && lineStarts.has(surface)) continue;
    const path = partial ? base : surface;
    const starts = lineStarts.get(path);
    if (starts === undefined) continue;
    const first = partial ? Number(suffix[1]) : 1;
    const last = partial ? Number(suffix[2] ?? suffix[1]) : starts.length - 1;
    const start = starts[first - 1]; const end = starts[last];
    if (first > last || start === undefined || end === undefined) continue;
    const missing = gaps.get(path) ?? [];
    missing.push({ start, end });
    gaps.set(path, missing);
  }
  const ranges: { path: string; start: number; end: number }[] = [];
  for (const [path, starts] of lineStarts) {
    let start = 0;
    for (const gap of (gaps.get(path) ?? []).sort((a, b) => a.start - b.start)) {
      if (gap.start > start) ranges.push({ path, start, end: gap.start });
      start = Math.max(start, gap.end);
    }
    const end = starts.at(-1) ?? 0;
    if (start < end) ranges.push({ path, start, end });
  }
  return ranges;
}

/** The 1-based lines a byte range covers. */
function lineRange(starts: readonly number[], byteStart: number, byteEnd: number): { readonly startLine: number; readonly endLine: number } {
  // Find the last start at or before the byte, excluding the end sentinel.
  const lineOf = (byte: number) => {
    let low = 0;
    let high = starts.length - 1;
    while (low + 1 < high) {
      const middle = Math.floor((low + high) / 2);
      if ((starts[middle] ?? Infinity) <= byte) low = middle;
      else high = middle;
    }
    return low + 1;
  };
  return { startLine: lineOf(byteStart), endLine: lineOf(Math.max(byteStart, byteEnd - 1)) };
}
