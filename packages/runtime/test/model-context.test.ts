import { describe, expect, it } from "vitest";
import { allocateModelContext, allocateSizedContext, minimumSourceContext, allocateStageContext, withinStringBudget } from "../src/model-context.js";

const bytes = (value: unknown): number => {
  const input = value as { repository?: { content: string }[]; repositoryContext?: { content: string }[] };
  return (input.repository ?? input.repositoryContext ?? []).reduce((sum, { content }) => sum + content.length, 0);
};

describe("later-stage source allocation", () => {
  it("prioritizes cited source over unrelated files while retaining required decision data", () => {
    const decision = { candidateId: "C1", evidence: [{ path: "z.ts", startLine: 1, endLine: 1, text: "danger" }] };
    const input = { decision, repository: [{ path: "a.ts", content: "unrelated" }, { path: "z.ts", content: "danger" }] };
    const result = allocateModelContext(input, (value) => bytes(value) <= 8);
    expect(result.coverage).toEqual({ fullPaths: ["z.ts"], excerptPaths: [], omittedPaths: ["a.ts"] });
    expect((result.input as { decision: unknown }).decision).toEqual(decision);
    expect(input.repository).toHaveLength(2);
  });

  it("preserves original line numbers when only a cited excerpt can fit", () => {
    const lines = Array.from({ length: 50 }, (_, index) => index === 24 ? "important" : "unrelated content");
    const result = allocateModelContext({ location: { path: "large.ts", startLine: 25, endLine: 25 }, repository: [{ path: "large.ts", content: lines.join("\n") }] }, (value) => bytes(value) <= 20);
    expect(result.coverage).toMatchObject({ excerptPaths: ["large.ts"], omittedPaths: [] });
    expect(result.input).toMatchObject({ repository: [{ content: "25: important", excerpted: true, lineNumbers: "original_source" }] });
  });

  it("uses explicit planner references and retains an import neighbor before unrelated source", () => {
    const result = allocateModelContext({ canonicalIssues: [{ candidateId: "C1" }], repositoryContext: [{ ref: "a.ts", content: "unrelated" }, { ref: "z.ts", content: "import './y.js';" }, { ref: "y.ts", content: "helper" }] }, (value) => bytes(value) <= 22, ["z.ts"]);
    expect(result.coverage.fullPaths).toEqual(["z.ts", "y.ts"]);
    expect(result.coverage.omittedPaths).toEqual(["a.ts"]);
  });

  it("tells the model whether any source was left out", () => {
    const input = { decision: { candidateId: "C1" }, repository: [{ path: "a.ts", content: "short" }, { path: "z.ts", content: "danger" }] };
    const whole = allocateModelContext(input, (value) => bytes(value) <= 100);
    expect(whole.input).toMatchObject({ contextCoverage: { complete: true, note: "Every file in the run's repository scope is included in full.", fullPaths: ["a.ts", "z.ts"], omittedPaths: [] } });
    expect(whole.coverage).toEqual({ fullPaths: ["a.ts", "z.ts"], excerptPaths: [], omittedPaths: [] });
    expect(allocateModelContext(input, (value) => bytes(value) <= 6).input).toMatchObject({ contextCoverage: { complete: false, omittedPaths: ["z.ts"] } });
  });

  it("falls back, for a stage that has to be sent, on a smaller form and then on the rate for required input", () => {
    const within = (limit: number) => (value: unknown) => JSON.stringify(value).length <= limit;
    const whole = { decision: "d".repeat(60), repository: [{ path: "a.ts", content: "source" }] };
    const smaller = { decision: "d".repeat(10), repository: whole.repository };
    // As given: with its source, then without it.
    expect(allocateStageContext(whole, { smaller, fits: within(2000) })).toMatchObject({ reduced: false, admittedAsRequired: false, input: { decision: whole.decision, repository: whole.repository } });
    expect(allocateStageContext(whole, { smaller, fits: within(200) })).toMatchObject({ reduced: false, admittedAsRequired: false, input: { decision: whole.decision, repository: [] } });
    // The smaller form, at the usual size.
    expect(allocateStageContext(whole, { smaller, fits: within(150) })).toMatchObject({ reduced: true, admittedAsRequired: false, input: { decision: smaller.decision, repository: [] } });
    // Required input: admitted by the other measure, and it carries no optional source even where that would fit.
    expect(allocateStageContext(whole, { fits: within(150), admits: within(2000) })).toMatchObject({ reduced: false, admittedAsRequired: true, input: { decision: whole.decision, repository: [], contextCoverage: { complete: false, omittedPaths: ["a.ts"] } } });
    expect(allocateStageContext(whole, { smaller, fits: within(100), admits: within(150) })).toMatchObject({ reduced: true, admittedAsRequired: true, input: { decision: smaller.decision, repository: [] } });
    // With no fallback, or when none carries it, the stage is refused as before.
    expect(() => allocateStageContext(whole, { fits: within(150) })).toThrow("MODEL_REQUIRED_CONTEXT_LIMIT_EXCEEDED");
    expect(() => allocateStageContext(whole, { smaller, fits: within(100), admits: within(120) })).toThrow("MODEL_REQUIRED_CONTEXT_LIMIT_EXCEEDED");
  });

  it("fails rather than discarding required evidence or plan data", () => {
    expect(() => allocateModelContext({ canonicalIssues: ["required"], repository: [] }, () => false)).toThrow("MODEL_REQUIRED_CONTEXT_LIMIT_EXCEEDED");
    expect(withinStringBudget({ source: "x".repeat(1000) }, 100)).toBe(false);
    expect(withinStringBudget({ source: "small" }, 100)).toBe(true);
  });

  it("adds up what each source costs instead of measuring the whole input once per source", () => {
    // Observed live (P20 pilot): one measurement compiled the prompt, and a run made tens of thousands of them.
    const repository = Array.from({ length: 40 }, (_, index) => ({ path: `file-${String(index).padStart(2, "0")}.ts`, content: "x".repeat(100) }));
    const input = { decision: { path: "file-07.ts", startLine: 1, endLine: 1 }, repository };
    const size = (value: unknown) => JSON.stringify(value).length;
    let measurements = 0;
    const measure = (value: unknown) => { measurements += 1; return size(value); };
    const maximum = size({ ...input, repository: [] }) + 2_600;
    const fits = (value: unknown) => measure(value) <= maximum;
    const summed = allocateModelContext(input, fits, [], fits, { sizing: { measure, maximum, of: (source) => size(source) + 1 } });
    expect(measurements).toBeLessThanOrEqual(4);
    // The cited file comes first, and the result is what measuring every step would have chosen.
    const stepped = allocateModelContext(input, (value) => size(value) <= maximum);
    expect(summed.coverage.fullPaths[0]).toBe("file-07.ts");
    expect(summed.coverage.fullPaths.length).toBeGreaterThan(5);
    expect(size(summed.input)).toBeLessThanOrEqual(maximum);
    expect(Math.abs(summed.coverage.fullPaths.length - stepped.coverage.fullPaths.length)).toBeLessThanOrEqual(1);
  });

  it("gives sources back when the sum of their costs was short of the whole", () => {
    const repository = Array.from({ length: 10 }, (_, index) => ({ path: `file-${index}.ts`, content: "x".repeat(100) }));
    const size = (value: unknown) => JSON.stringify(value).length;
    const maximum = size({ repository: [] }) + 700;
    const fits = (value: unknown) => size(value) <= maximum;
    // Each source is counted at half its size, so the sum admits about twice what fits.
    const result = allocateModelContext({ repository }, fits, [], fits, { sizing: { measure: size, maximum, of: (source) => Math.ceil(size(source) / 2) } });
    expect(fits(result.input)).toBe(true);
    expect(result.coverage.fullPaths.length).toBeGreaterThan(0);
    expect(result.coverage.omittedPaths.length).toBeGreaterThan(0);
  });

  it("reads only the cited files when the stage asks for that scope", () => {
    // Observed live (P20 pilot): with the files of the cited files' modules added, a question read 47 of 57 files.
    const input = { finding: { path: "src/billing/charge.ts", startLine: 1, endLine: 1 }, repository: [
      { path: "src/billing/charge.ts", content: "import './tax.js';" }, { path: "src/billing/tax.ts", content: "helper" }, { path: "src/search/index.ts", content: "unrelated" }] };
    const everything = allocateModelContext(input, () => true);
    expect(everything.coverage.fullPaths).toHaveLength(3);
    const scoped = allocateModelContext(input, () => true, [], () => true, { scope: "cited" });
    expect(scoped.coverage).toEqual({ fullPaths: ["src/billing/charge.ts"], excerptPaths: [], omittedPaths: ["src/billing/tax.ts", "src/search/index.ts"] });
    expect(scoped.input).toMatchObject({ contextCoverage: { complete: false, omittedPaths: ["src/billing/tax.ts", "src/search/index.ts"] } });
    expect(scoped.citedPathsLeftOut).toEqual([]);
  });

  it("reads only the files a stage names, though its input lists the files of other work beside its own", () => {
    // A task expansion carries its neighbours' file lists; it reads its own task's files and its issues'.
    const input = { selectedTask: { likelyFiles: ["src/billing/charge.ts"] }, neighbours: [{ likelyFiles: ["src/search/index.ts"] }], location: { path: "src/billing/tax.ts", startLine: 1, endLine: 1 }, repository: [
      { path: "src/billing/charge.ts", content: "import './tax.js';" }, { path: "src/billing/tax.ts", content: "helper" }, { path: "src/search/index.ts", content: "unrelated" }] };
    expect(allocateModelContext(input, () => true, [], () => true, { scope: "cited" }).coverage.fullPaths).toHaveLength(3);
    const named = allocateModelContext(input, () => true, ["src/search/index.ts"], () => true, { scope: "cited", citedPaths: ["src/billing/charge.ts", "src/billing/tax.ts", "src/absent.ts"] });
    expect(named.coverage).toEqual({ fullPaths: ["src/billing/charge.ts", "src/billing/tax.ts"], excerptPaths: [], omittedPaths: ["src/search/index.ts"] });
    expect(named.citedPathsLeftOut).toEqual([]);
    // Without the scope the names change nothing: every file is read as far as it fits.
    expect(allocateModelContext(input, () => true, [], () => true, { citedPaths: ["src/billing/charge.ts"] }).coverage.fullPaths).toHaveLength(3);
  });

  it("names the cited files it could carry neither whole nor as an excerpt", () => {
    const input = { finding: { path: "a.ts", startLine: 1, endLine: 1 }, other: { path: "b.ts", startLine: 1, endLine: 1 }, repository: [{ path: "a.ts", content: "short" }, { path: "b.ts", content: "a line far too long to fit ".repeat(10) }] };
    const result = allocateModelContext(input, (value) => bytes(value) <= 10);
    expect(result.coverage.fullPaths).toEqual(["a.ts"]);
    expect(result.citedPathsLeftOut).toEqual(["b.ts"]);
    expect(allocateModelContext(input, () => true).citedPathsLeftOut).toEqual([]);
  });
});

it("backs off an underestimated source list with few exact checks and rejects oversized mandatory input", () => {
  const repository = Array.from({ length: 256 }, (_, index) => ({ path: String(index).padStart(3, "0"), content: "text" }));
  let calls = 0;
  const fits = (input: unknown) => { calls++; return (input as { repository: unknown[] }).repository.length <= 3; };
  const sizing = { measure: () => 0, maximum: 256, of: () => 1 };
  const result = allocateModelContext({ repository }, fits, ["110"], fits, { sizing });
  expect(result.coverage.fullPaths).toEqual(["110", "000", "001"]);
  expect(result.coverage.omittedPaths).toEqual(repository.map(file => file.path).filter(path => !["110", "000", "001"].includes(path)));
  expect(fits(result.input)).toBe(true);
  expect(calls).toBeLessThanOrEqual(14);
  expect(() => allocateModelContext({ repository: [], decision: "required" }, () => false, [], () => false, { sizing })).toThrow("MODEL_REQUIRED_CONTEXT_LIMIT_EXCEEDED");
});

it.each([-1, 0, 1])("matches the critic minimum at the exact boundary plus %i", delta => {
  const input = { plan: "mandatory", repository: [{ path: "a.ts", content: "large".repeat(50) }] };
  const measure = (value: unknown) => JSON.stringify(value).length;
  const minimum = minimumSourceContext(input, "repository", ["a.ts"]);
  const maximum = measure(minimum) + delta;
  const allocate = () => allocateSizedContext(input, { measure, maximum, of: measure });
  if (measure(minimum) > maximum) expect(allocate).toThrow("MODEL_REQUIRED_CONTEXT_LIMIT_EXCEEDED");
  else expect(allocate().input).toEqual(minimum);
});
