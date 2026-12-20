import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { fromPackageRoot } from "./package-root.js";

/**
 * WCAG 2.1 contrast ratio checks for actual design-token pairs in both light and dark themes.
 * Fails if muted or body text drops below 4.5:1 on any ground/surface/sunken neutral background.
 */
function parseHex(hex: string): readonly [number, number, number] {
  const clean = hex.replace(/^#/u, "");
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = parseHex(hex);
  const lin = (channel: number): number => {
    const s = channel / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrastRatio(foreground: string, background: string): number {
  const l1 = relativeLuminance(foreground);
  const l2 = relativeLuminance(background);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function extractTokens(block: string): ReadonlyMap<string, string> {
  const tokens = new Map<string, string>();
  for (const match of block.matchAll(/(--[a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})\s*;/gu)) {
    const name = match[1];
    const value = match[2];
    if (name !== undefined && value !== undefined) tokens.set(name, value);
  }
  return tokens;
}

describe("design token contrast in light and dark themes", () => {
  const shipped = readFileSync(fromPackageRoot("src/tokens.css"), "utf8");
  const brand = readFileSync(resolve(fromPackageRoot("."), "../../docs/brand/tokens.css"), "utf8");
  const lightBlock = shipped.slice(0, shipped.indexOf("@media (prefers-color-scheme: dark)"));
  const prefersDarkBlock = shipped.slice(shipped.indexOf("@media (prefers-color-scheme: dark)"), shipped.indexOf(':root[data-theme="dark"]'));
  const explicitDarkBlock = shipped.slice(shipped.indexOf(':root[data-theme="dark"]'));

  it("keeps apps/web/src/tokens.css aligned with docs/brand/tokens.css", () => {
    expect(shipped).toBe(brand);
  });

  for (const [themeName, block] of [["light", lightBlock], ["prefers-dark", prefersDarkBlock], ["data-theme=dark", explicitDarkBlock]] as const) {
    it(`meets 4.5:1 normal-text contrast for all neutral text and button token pairs in ${themeName}`, () => {
      const tokens = extractTokens(block);
      const get = (name: string): string => {
        const value = tokens.get(name);
        if (value === undefined) throw new Error(`Missing token ${name} in ${themeName}`);
        return value;
      };
      const backgrounds = ["--ground", "--surface", "--sunken"] as const;
      const foregrounds = ["--ink", "--body", "--mute"] as const;
      for (const fg of foregrounds) {
        for (const bg of backgrounds) {
          const ratio = contrastRatio(get(fg), get(bg));
          expect(ratio, `${themeName}: ${fg} (${get(fg)}) on ${bg} (${get(bg)}) = ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
        }
      }
      // Primary button text (--surface on --ink) and confirmed verdict word (--verified on --surface).
      expect(contrastRatio(get("--surface"), get("--ink")), `${themeName}: --surface on --ink`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(get("--verified"), get("--surface")), `${themeName}: --verified on --surface`).toBeGreaterThanOrEqual(4.5);
    });
  }
});
