import { HelperCallError, HelperCalls, helperEndpointProvider, helperProvider } from "./helper-calls.js";
import type { HelperModel } from "./run-helper.js";
import type { InvocationTrace } from "@arbitra/providers/runtime.js";
import { RunStore, runsDirectoryOf } from "./run-store.js";
import { providerExecutionSchema } from "@arbitra/schemas/provider-execution.js";
import { parseShortSummary, rankIssues, SHORT_SUMMARY_KIND, SHORT_SUMMARY_PROTOCOL, SHORT_SUMMARY_SCHEMA, shortSummaryInput, type IssueSentences, type ShortSummaryRecord, type SummaryIssue, type SummaryPlace } from "./short-summary.js";

/**
 * Writes the short summary of a finished Audit (`short-summary.ts` ranks and checks): the issues to worry about first,
 * ranked by code, and one call of the run helper's model for their two sentences each, kept as the run's
 * `short-summary` artifact. The Summary shows the ranked titles at once from the run's issues, and the sentences once
 * this record has them.
 *
 * It runs in the server, after the run, never inside it: a run's outcome, gate and resume do not wait on it or depend on
 * it, and a call that fails or a reply that is refused is recorded as such while the titles stand.
 *
 * - When a model Audit completes, it is written once, by itself, if the helper's model is of a vendor the run already
 *   sent the project to. Otherwise (a run on other vendors only, a scripted run) the person asks for it on the Summary,
 *   which names the model first: a run on one vendor is a choice of who receives the code, and the helper does not
 *   widen it on its own.
 * - The person can ask again, after a failure, for an older run, or for another model.
 *
 * Each step is an event on the run (`short_summary`: writing, then written, failed or nothing to describe), so an
 * open Summary picks up the sentences without a reload.
 */

/** What the writer needs of the orchestrator (`Orchestrator` gives it). */
export interface SummaryOrchestrator {
  readonly stateDirectory: string;
  status(runId: string): Promise<{ readonly state: string }>;
}

/** A request the writer refuses: no such run, not a finished Audit, or one being written now. */
export class ShortSummaryRefused extends Error {
  constructor(readonly statusCode: 404 | 409, message: string) { super(message); this.name = "ShortSummaryRefused"; }
}

export interface ShortSummariesOptions {
  readonly orchestrator: SummaryOrchestrator;
  /** The helper's model calls; `new HelperCalls(stateDirectory)` by default. */
  readonly calls?: HelperCalls;
  readonly now?: () => number;
}

/** Includes the model's reasoning as well as the six sentences, as verification's output reserve does. */
const MAXIMUM_OUTPUT_TOKENS = 16_000;

/** The run's records the short summary reads. */
interface SummarySource {
  readonly issueSetId: string;
  readonly issues: readonly SummaryIssue[];
  readonly places: (issue: SummaryIssue) => readonly SummaryPlace[];
  /** Each finder's vendor, from its model profile. */
  readonly vendors: Readonly<Record<string, string>>;
}

export class ShortSummaries {
  readonly #orchestrator: SummaryOrchestrator;
  readonly #calls: HelperCalls;
  readonly #now: () => number;
  readonly #runs: string;
  readonly #controller = new AbortController();
  /** The runs whose summary is being written now, and when each finishes. */
  readonly #writing = new Map<string, Promise<ShortSummaryRecord>>();

  constructor(options: ShortSummariesOptions) {
    this.#orchestrator = options.orchestrator;
    this.#calls = options.calls ?? new HelperCalls(options.orchestrator.stateDirectory);
    this.#now = options.now ?? (() => Date.now());
    this.#runs = runsDirectoryOf(options.orchestrator.stateDirectory);
  }

  /**
   * A run has completed: its summary is written now if it is a model Audit with no summary yet, and the helper's
   * model is of a vendor the run sent the project to. Never throws: a run's completion does not wait on its summary.
   */
  async completed(runId: string): Promise<void> {
    try {
      const store = this.#store(runId);
      if ((await store.listArtifacts()).some(({ kind }) => kind === SHORT_SUMMARY_KIND)) return;
      const source = await this.#source(runId);
      if (source === null) return;
      const model = await this.#calls.model();
      if (!await this.#usedVendor(store, helperProvider(model))) return;
      await this.#begin(runId, "completed", source, model);
    } catch { /* the summary waits for the person to ask */ }
  }

  /**
   * A person asked for the summary. Returns once the writing has started and its event is recorded, so the page that
   * asked sees it; refuses a run that is not a finished Audit, or one whose summary is being written now.
   */
  async ask(runId: string, recipient: HelperModel): Promise<{ readonly status: "writing" }> {
    if (this.#writing.has(runId)) throw new ShortSummaryRefused(409, "SHORT_SUMMARY_BEING_WRITTEN: the sentences for this run are being written now");
    let state: string;
    try { ({ state } = await this.#orchestrator.status(runId)); }
    catch { throw new ShortSummaryRefused(404, `RUN_ABSENT:${runId}`); }
    if (state !== "COMPLETED") throw new ShortSummaryRefused(409, `SHORT_SUMMARY_RUN_NOT_DONE: the run is ${state}; the sentences are written for a finished Audit`);
    const source = await this.#source(runId);
    if (source === null) throw new ShortSummaryRefused(409, "SHORT_SUMMARY_NO_ISSUES: the run recorded no issues to describe");
    const model = await this.#calls.model();
    if (model.transport !== recipient.transport || model.modelId !== recipient.modelId) {
      throw new ShortSummaryRefused(409, "SHORT_SUMMARY_RECIPIENT_CHANGED: check the current helper model before asking again");
    }
    await this.#begin(runId, "asked", source, model);
    return { status: "writing" };
  }

  /** Settles once the summary being written for the run, if any, is recorded (for tests and shutdown). */
  async idle(runId: string): Promise<ShortSummaryRecord | null> { return await this.#writing.get(runId)?.catch(() => null) ?? null; }

  /** Stops new writes, cancels the model calls and drains their terminal records before the server closes. */
  async close(): Promise<void> {
    this.#controller.abort();
    await Promise.all(this.#writing.values());
  }

  /**
   * Only an official destination and evidence of a response establish prior use. The trace's transportId is the
   * endpoint ID, not the transport name; providerId is an arbitrary scheduling label. Released attempts and failures
   * without measured input prove nothing. Skip unreadable artifacts individually; no evidence leaves it to ask().
   */
  async #usedVendor(store: RunStore, vendor: string): Promise<boolean> {
    const execution = providerExecutionSchema.safeParse((await store.loadContext()).modelConfiguration?.workflow["modelExecution"]);
    if (!execution.success) return false;
    const endpoints = new Map(execution.data.endpoints.map((endpoint) => [endpoint.id, endpoint]));
    const artifacts = (await store.listArtifacts()).filter(({ kind }) => kind.startsWith("model-activity-") && kind.endsWith("-trace"));
    for (const { ref } of artifacts) {
      try {
        const trace = await store.artifacts.get<{ readonly attempts?: readonly InvocationTrace[] }>(ref);
        if (Array.isArray(trace.attempts) && trace.attempts.some((attempt) => {
          const endpoint = endpoints.get(attempt.transportId);
          return endpoint !== undefined && helperEndpointProvider(endpoint) === vendor && attempt.released === undefined
            && (attempt.outcome === "completed" || (attempt.usage?.inputTokens ?? 0) > 0);
        })) return true;
      } catch { /* this artifact proves nothing; another may establish prior use */ }
    }
    return false;
  }

  async #begin(runId: string, trigger: ShortSummaryRecord["trigger"], source: SummarySource, model: HelperModel): Promise<void> {
    if (this.#controller.signal.aborted) throw new ShortSummaryRefused(409, "SHORT_SUMMARY_CLOSED: the server is stopping");
    if (this.#writing.has(runId)) return;
    const store = this.#store(runId);
    const places = rankIssues(source.issues, (finder) => source.vendors[finder] ?? finder);
    const base = { schemaVersion: 1 as const, issueSetId: source.issueSetId, places, trigger };
    let resolve: (record: ShortSummaryRecord) => void = () => undefined;
    this.#writing.set(runId, new Promise<ShortSummaryRecord>((done) => { resolve = done; }));
    try { await store.appendEvent({ t: "short_summary", runId, status: "writing" }, "expensive"); }
    catch (error) { this.#writing.delete(runId); resolve({ ...base, at: this.#iso(), outcome: { status: "failed", code: "SHORT_SUMMARY_NOT_RECORDED", detail: String(error) } }); throw error; }
    void (async () => {
      const record = await this.#write(base, source, model);
      let status = record.outcome.status;
      try { await store.publish(SHORT_SUMMARY_KIND, record); }
      catch { status = "failed"; /* the terminal event still lets an open page offer a retry */ }
      try { await store.appendEvent({ t: "short_summary", runId, status }, "expensive"); }
      catch { /* if both records fail, the page's writing deadline allows a retry */ }
      return record;
    })().then((record) => { this.#writing.delete(runId); resolve(record); });
  }

  /** The ranked issues' sentences, or why there are none. Never throws. */
  async #write(base: Pick<ShortSummaryRecord, "schemaVersion" | "issueSetId" | "places" | "trigger">, source: SummarySource, selectedModel: HelperModel): Promise<ShortSummaryRecord> {
    if (base.places.length === 0) return Object.freeze({ ...base, at: this.#iso(), outcome: { status: "nothing_to_describe" as const } });
    const ids = base.places.map(({ candidateId }) => candidateId);
    try {
      const answer = await this.#calls.ask<readonly IssueSentences[]>({
        model: selectedModel, signal: this.#controller.signal, purpose: `short-summary/${source.issueSetId}`, protocol: SHORT_SUMMARY_PROTOCOL, responseSchema: SHORT_SUMMARY_SCHEMA, maximumOutputTokens: MAXIMUM_OUTPUT_TOKENS,
        input: shortSummaryInput(base.places, source.issues, source.places), parse: (value) => parseShortSummary(value, ids),
      });
      return Object.freeze({ ...base, at: this.#iso(), outcome: { status: "written" as const, sentences: answer.value }, model: answer.model, protocol: answer.protocol, usage: answer.usage });
    } catch (error) {
      const failed = error instanceof HelperCallError ? error : null;
      const model = failed?.model ?? selectedModel;
      return Object.freeze({ ...base, at: this.#iso(), outcome: { status: "failed" as const, code: failed?.code ?? "SHORT_SUMMARY_FAILED", detail: (error instanceof Error ? error.message : String(error)).slice(0, 600) },
        model, ...(failed === null ? {} : { usage: failed.usage }) });
    }
  }

  /** A completed Audit's issues, their places and each finder's vendor; null for a run with no issue set. */
  async #source(runId: string): Promise<SummarySource | null> {
    const { state } = await this.#orchestrator.status(runId);
    if (state !== "COMPLETED") return null;
    const store = this.#store(runId);
    const artifacts = await store.listArtifacts();
    const issueSet = artifacts.find(({ kind }) => kind === "canonical-issues");
    if (issueSet === undefined) return null;
    const set = JSON.parse((await store.readArtifact(issueSet.artifactId)).content) as { readonly issues?: readonly SummaryIssue[] };
    const findings = artifacts.find(({ kind }) => kind === "source-findings");
    const located = findings === undefined ? [] : JSON.parse((await store.readArtifact(findings.artifactId)).content) as readonly { readonly sourceFindingId: string; readonly locations?: readonly SummaryPlace[] }[];
    const byFinding = new Map(located.map(({ sourceFindingId, locations }) => [sourceFindingId, locations ?? []]));
    const models = (await store.loadContext().catch(() => null))?.modelConfiguration?.models ?? {};
    const vendors = Object.fromEntries(Object.entries(models).map(([alias, profile]) => [alias, (profile as { readonly provider?: string }).provider ?? alias]));
    return { issueSetId: issueSet.artifactId, issues: set.issues ?? [], places: (issue) => issue.sourceFindingIds.flatMap((id) => byFinding.get(id) ?? []), vendors };
  }

  #store(runId: string): RunStore { return new RunStore(this.#runs, runId); }
  #iso(): string { return new Date(this.#now()).toISOString(); }
}
