import { posix } from "node:path";

export interface ModuleSourceFile {
  readonly path: string;
  readonly content?: string;
}

export interface ApproximatedModule {
  readonly id: string;
  readonly files: readonly string[];
  readonly evidence: readonly string[];
}

export function approximateModules(files: readonly ModuleSourceFile[]): readonly ApproximatedModule[] {
  const sourceFiles = files
    .filter(({ path }) => isSourceFile(path))
    .map(({ path, content }) => ({ path: normalize(path), content: content ?? "" }))
    .sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  const paths = new Set(sourceFiles.map(({ path }) => path));
  const parents = new Map(sourceFiles.map(({ path }) => [path, path]));
  const evidence = new Map<string, Set<string>>();

  for (const file of sourceFiles) {
    for (const specifier of extractEdges(file.content)) {
      const target = resolveSpecifier(file.path, specifier, paths);
      if (target !== null) {
        union(parents, file.path, target);
        addEvidence(evidence, file.path, `import:${specifier}`);
        addEvidence(evidence, target, `imported-by:${file.path}`);
      }
    }
  }

  const groups = new Map<string, string[]>();
  for (const file of sourceFiles) {
    const root = find(parents, file.path);
    const group = groups.get(root) ?? [];
    group.push(file.path);
    groups.set(root, group);
  }

  return Object.freeze([...groups.values()].map((group) => {
    const sorted = group.sort();
    const id = commonModuleName(sorted);
    return Object.freeze({
      id,
      files: Object.freeze(sorted),
      evidence: Object.freeze([...new Set(sorted.flatMap((path) => [...(evidence.get(path) ?? [])]))].sort()),
    });
  }).sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}

/**
 * Each source file's repository-internal imports, resolved with the same rules the module
 * approximation uses. Unresolvable and package imports are omitted.
 */
export function resolvedImports(files: readonly ModuleSourceFile[], additionalTargets: ReadonlySet<string> = new Set()): ReadonlyMap<string, readonly string[]> {
  const sourceFiles = files.filter(({ path }) => isSourceFile(path)).map(({ path, content }) => ({ path: normalize(path), content: content ?? "" }));
  const paths = new Set(sourceFiles.map(({ path }) => path));
  // A removed target can have a surviving fallback. Keep both edges but only current importers.
  const known = additionalTargets.size === 0 ? paths : new Set([...paths, ...[...additionalTargets].filter(isSourceFile).map(normalize)]);
  return new Map(sourceFiles.map((file) => [file.path, Object.freeze([...new Set(extractEdges(file.content).flatMap((specifier) => {
    const target = resolveSpecifier(file.path, specifier, paths);
    const prior = known === paths ? null : resolveSpecifier(file.path, specifier, known);
    return [target, prior].filter((path): path is string => path !== null && path !== file.path);
  }))].sort())]));
}

function extractEdges(content: string): readonly string[] {
  const values: string[] = [];
  // A quote ends every pending import/export prefix. Scan the gap once, even
  // when a file contains thousands of exports before its first quoted string.
  const token = /\bimport\s*\(\s*(["'])([^"']+)\1\s*(?=[,)])|(?:import|export)\s+|require\(\s*["']([^"']+)["']\s*\)|(?:route|register|use)\(\s*["']([^"']+)["']|["']/gu;
  const quoted = /["']([^"']+)["']/uy;
  let firstKeywordEnd: number | undefined;
  let whitespaceEnd = -1;
  for (let match = token.exec(content); match !== null; match = token.exec(content)) {
    const argument = match[2] ?? match[3] ?? match[4];
    if (argument !== undefined) {
      values.push(argument);
    } else if (match[0].length > 1) {
      firstKeywordEnd ??= match.index + 6; // Both keywords have six letters.
      whitespaceEnd = token.lastIndex;
      continue;
    } else if (firstKeywordEnd !== undefined) {
      if (match.index === whitespaceEnd || endsWithFrom(content, firstKeywordEnd, match.index)) {
        quoted.lastIndex = match.index;
        const specifier = quoted.exec(content)?.[1];
        if (specifier !== undefined) {
          values.push(specifier);
          token.lastIndex = quoted.lastIndex;
        }
      }
    }
    firstKeywordEnd = undefined;
  }
  return values;
}

function endsWithFrom(content: string, keywordEnd: number, quote: number): boolean {
  let end = quote;
  while (end > keywordEnd && /\s/u.test(content.charAt(end - 1))) end -= 1;
  // The keyword and "from" each require their own preceding/following gap.
  return end < quote && end - 5 > keywordEnd && content.endsWith("from", end)
    && /\s/u.test(content.charAt(end - 5));
}

function resolveSpecifier(from: string, specifier: string, paths: ReadonlySet<string>): string | null {
  if (!specifier.startsWith(".")) return null;
  const base = posix.normalize(posix.join(posix.dirname(from), specifier));
  if (base.endsWith(".mjs") || base.endsWith(".cjs")) {
    if (paths.has(base)) return base;
    const source = base.slice(0, -2) + "ts";
    return paths.has(source) ? source : null;
  }
  const withoutRuntimeExtension = base.replace(/\.(?:js|jsx)$/u, "");
  const candidates = [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.jsx`,
    `${withoutRuntimeExtension}.ts`, `${withoutRuntimeExtension}.tsx`,
    `${base}/index.ts`, `${base}/index.tsx`, `${base}/index.js`];
  return candidates.find((candidate) => paths.has(candidate)) ?? null;
}

function isSourceFile(path: string): boolean {
  return /\.(?:c|m)?(?:js|ts)x?$|\.(?:py|rb|go|rs|java|kt|cs)$/u.test(path);
}

function normalize(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.\//u, "");
}

function find(parents: Map<string, string>, value: string): string {
  const parent = parents.get(value);
  if (parent === undefined) throw new Error(`UNKNOWN_MODULE_FILE:${value}`);
  if (parent === value) return value;
  const root = find(parents, parent);
  parents.set(value, root);
  return root;
}

function union(parents: Map<string, string>, left: string, right: string): void {
  const leftRoot = find(parents, left);
  const rightRoot = find(parents, right);
  if (leftRoot !== rightRoot) parents.set(rightRoot, leftRoot < rightRoot ? leftRoot : rightRoot);
  if (leftRoot > rightRoot) parents.set(leftRoot, rightRoot);
}

function addEvidence(target: Map<string, Set<string>>, path: string, value: string): void {
  const entries = target.get(path) ?? new Set<string>();
  entries.add(value);
  target.set(path, entries);
}

function commonModuleName(files: readonly string[]): string {
  const parts = files.map((file) => file.split("/"));
  let length = 0;
  const maximum = Math.min(...parts.map((part) => part.length));
  while (length < maximum && parts.every((part) => part[length] === parts[0]?.[length])) length += 1;
  const prefix = parts[0]?.slice(0, Math.max(1, length)).join("/") ?? "module";
  return prefix.replace(/\.[^.]+$/u, "") || "module";
}
