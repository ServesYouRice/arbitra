import {
  INJECTION_RULES,
  type InstructionRiskLevel,
  type RuleMatch,
} from "./rules/index.js";

export const INJECTION_SCANNER_VERSION = "1" as const;

export type InjectionRuleId = (typeof INJECTION_RULES)[number]["id"];

export interface InstructionRiskRange {
  readonly ruleId: InjectionRuleId;
  readonly level: InstructionRiskLevel;
  readonly reason: string;
  readonly byteStart: number;
  readonly byteEnd: number;
}

export interface InstructionRisk {
  readonly level: InstructionRiskLevel | null;
  readonly reason: string;
  readonly affectedRanges: readonly InstructionRiskRange[];
}

export interface InjectionScanResult {
  readonly path: string;
  readonly scannerVersion: typeof INJECTION_SCANNER_VERSION;
  readonly instructionRisk: InstructionRisk;
}

interface NormalizedContent {
  readonly text: string;
  readonly starts: readonly number[];
  readonly ends: readonly number[];
}

const LEVEL_WEIGHT: Readonly<Record<InstructionRiskLevel, number>> = {
  low: 1,
  medium: 2,
  high: 3,
};

function normalizeWithSourceMap(content: string): NormalizedContent {
  let text = "";
  let sourceOffset = 0;
  const starts: number[] = [];
  const ends: number[] = [];

  for (const character of content) {
    const normalized = character.normalize("NFKC");
    text += normalized;
    for (let index = 0; index < normalized.length; index += 1) {
      starts.push(sourceOffset);
      ends.push(sourceOffset + character.length);
    }
    sourceOffset += character.length;
  }

  return { text, starts, ends };
}

function sourceRange(match: RuleMatch, normalized: NormalizedContent): { start: number; end: number } | null {
  const start = normalized.starts[match.start];
  const end = normalized.ends[match.end - 1];
  return start === undefined || end === undefined ? null : { start, end };
}

function byteOffsets(content: string): Uint32Array {
  const offsets = new Uint32Array(content.length + 1);
  let index = 0;
  let bytes = 0;
  for (const character of content) {
    const code = character.charCodeAt(0);
    if (character.length === 2) {
      // A prefix ending inside a pair encodes the lone high surrogate as U+FFFD.
      offsets[++index] = bytes + 3;
      bytes += 4;
    } else {
      bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
    }
    offsets[++index] = bytes;
  }
  return offsets;
}

/**
 * Produces advisory risk metadata only. The input is never changed, blocked, or
 * upgraded to trusted when no rules match.
 */
export function scan(content: string, path: string): InjectionScanResult {
  const normalized = normalizeWithSourceMap(content);
  let offsets: Uint32Array | undefined;
  const affectedRanges: InstructionRiskRange[] = [];

  for (const rule of INJECTION_RULES) {
    for (const match of rule.detect(normalized.text)) {
      const range = sourceRange(match, normalized);
      if (range === null) continue;
      offsets ??= byteOffsets(content);
      affectedRanges.push({
        ruleId: rule.id,
        level: rule.level,
        reason: match.reason,
        byteStart: offsets[range.start] ?? 0,
        byteEnd: offsets[range.end] ?? 0,
      });
    }
  }

  affectedRanges.sort(
    (left, right) =>
      left.byteStart - right.byteStart ||
      left.byteEnd - right.byteEnd ||
      left.ruleId.localeCompare(right.ruleId),
  );

  const level = affectedRanges.reduce<InstructionRiskLevel | null>(
    (highest, range) =>
      highest === null || LEVEL_WEIGHT[range.level] > LEVEL_WEIGHT[highest] ? range.level : highest,
    null,
  );
  const ruleIds = [...new Set(affectedRanges.map((range) => range.ruleId))];

  return Object.freeze({
    path,
    scannerVersion: INJECTION_SCANNER_VERSION,
    instructionRisk: Object.freeze({
      level,
      reason:
        level === null
          ? "No scanner rules matched; content remains untrusted"
          : `Matched ${affectedRanges.length} range(s): ${ruleIds.join(", ")}`,
      affectedRanges: Object.freeze(affectedRanges.map((range) => Object.freeze(range))),
    }),
  });
}

export { INJECTION_RULES } from "./rules/index.js";
export type { InjectionRule, InstructionRiskLevel, RuleMatch } from "./rules/index.js";
