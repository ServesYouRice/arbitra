import { describe, expect, it } from "vitest";
import { GeminiBatchDriver } from "../../src/batch/gemini-batch.js";
import { OpenAiBatchDriver } from "../../src/batch/openai-batch.js";
import { BatchRequestError } from "../../src/batch/contract.js";
import { BatchItemCancelledError, BatchItemFailedError, BatchLane, BatchSubmissionUncertainError, type BatchItemRecord, type BatchSubmissionRecord } from "../../src/batch/lane.js";
import { environment, item, settings, until } from "./fixtures.js";
import { AnthropicBatchDriver } from "../../src/batch/anthropic-batch.js";
import { TransportError } from "../../src/transport-contract.js";

const charged = (state: Awaited<ReturnType<ReturnType<typeof environment>["budget"]>>) => state.reservations.map((reservation) => ({
  activityId: reservation.activityId, estimated: reservation.estimatedTokens, usage: reservation.usage,
}));

describe("batch lane", () => {
  it("groups concurrent items and preserves item and trace identity for out-of-order, partial and failed results", async () => {
    const env = environment();
    const lane = env.lane();
    let polls = 0;
    env.driver.onStatus = async () => ({ ended: ++polls >= 2, providerStatus: polls >= 2 ? "ended" : "in_progress", jobFailure: null });
    env.driver.onResults = async () => {
      const [a, b, c] = env.driver.submits[0]?.items ?? [];
      if (a === undefined || b === undefined || c === undefined) throw new Error("FIXTURE");
      // Reverse order, one errored, one missing, plus an unknown line that must not be delivered.
      return [
        { customId: "a1-unknown", outcome: "succeeded" as const, body: { text: "stray" }, error: null },
        { customId: b.customId, outcome: "errored" as const, body: null, error: { code: "invalid_request_error", message: "bad item" } },
        { customId: a.customId, outcome: "succeeded" as const, body: { text: "answer-a", usage: { inputTokens: 5, outputTokens: 7, cacheReadTokens: null, cacheWriteTokens: null } }, error: null },
      ];
    };
    const results = await Promise.allSettled([lane.execute(item("audit/a")), lane.execute(item("audit/b")), lane.execute(item("audit/c"))]);

    expect(env.driver.submits).toHaveLength(1);
    expect(env.driver.submits[0]?.items).toHaveLength(3);
    const [a, b, c] = results;
    expect(a).toMatchObject({ status: "fulfilled", value: { response: { text: "answer-a" }, provenance: {
      lane: "batch", traceId: "trace-audit/a", itemId: BatchLane.itemIdFor("audit/a"), providerJobId: "job-1", late: false,
      capability: { status: "declared_unverified" },
    } } });
    expect(b).toMatchObject({ status: "rejected", reason: { code: "invalid_request_error" } });
    expect(c).toMatchObject({ status: "rejected", reason: { code: "BATCH_RESULT_MISSING" } });
    expect(env.traces.map(({ activityId, outcome, errorCode }) => ({ activityId, outcome, errorCode }))).toEqual(expect.arrayContaining([
      { activityId: "audit/a", outcome: "completed", errorCode: null },
      { activityId: "audit/b", outcome: "failed", errorCode: "invalid_request_error" },
      { activityId: "audit/c", outcome: "failed", errorCode: "BATCH_RESULT_MISSING" },
    ]));
    // Worst case reserved before submission; unknown spend stays charged at the estimate, never zero.
    expect(charged(await env.budget())).toEqual([
      { activityId: "audit/a", estimated: 100, usage: { inputTokens: 5, outputTokens: 7, cacheReadTokens: null, cacheWriteTokens: null } },
      { activityId: "audit/b", estimated: 100, usage: null },
      { activityId: "audit/c", estimated: 100, usage: null },
    ]);
    const submission = (await lane.submissions())[0];
    expect(submission).toMatchObject({ state: "ended", providerJobId: "job-1", anomalies: ["unmatched:a1-unknown"], capabilityStatus: "declared_unverified" });

    // Restart: the completed item is reused, and a missing result is never resubmitted automatically.
    const restarted = env.lane();
    await expect(restarted.execute(item("audit/a"))).resolves.toMatchObject({ response: { text: "answer-a" } });
    await expect(restarted.execute(item("audit/c"))).rejects.toMatchObject({ code: "BATCH_RESULT_MISSING" });
    await expect(restarted.execute(item("audit/a", { fingerprint: "changed" }))).rejects.toThrow("BATCH_ITEM_INPUT_CHANGED");
    expect(env.driver.submits).toHaveLength(1);
  });

  it("fails an item stopped at the output ceiling as a non-retryable output limit, not a malformed result", async () => {
    const env = environment();
    const parse = env.driver.parse.bind(env.driver);
    env.driver.parse = (body, request) => {
      if ((body as { text?: string }).text === "truncated") throw new TransportError("OUTPUT_LIMIT", "MODEL_OUTPUT_LIMIT_REACHED: provider stopped at maximumOutputTokens", false);
      return parse(body, request);
    };
    env.driver.onResults = async () => (env.driver.submits[0]?.items ?? []).map(({ customId }) => ({ customId, outcome: "succeeded" as const, body: { text: "truncated" }, error: null }));
    await expect(env.lane().execute(item("audit/cut"))).rejects.toMatchObject({ name: "BatchItemFailedError", code: "OUTPUT_LIMIT", retryable: false });
    expect(env.traces.map(({ activityId, errorCode }) => ({ activityId, errorCode }))).toContainEqual({ activityId: "audit/cut", errorCode: "OUTPUT_LIMIT" });
    // A real driver maps the provider's ceiling stop the same way.
    const anthropic = new AnthropicBatchDriver({ endpoint: "https://batch.example/v1", apiKeyEnv: "KEY" });
    expect(() => anthropic.parse({ content: [{ type: "text", text: "{\"ok\":" }], stop_reason: "max_tokens", usage: {} }, { modelId: "m", messages: [], maximumOutputTokens: 1, responseSchema: { type: "object" } })).toThrow("MODEL_OUTPUT_LIMIT_REACHED");
  });

  it("splits submissions at the configured item limit", async () => {
    const env = environment();
    const lane = env.lane();
    const limited = { ...settings, maximumItemsPerSubmission: 2 };
    env.driver.onResults = async (jobId) => env.driver.succeedAll(Number(jobId.slice(4)) - 1);
    await Promise.all(["x/1", "x/2", "x/3"].map((id) => lane.execute(item(id, { settings: limited }))));
    expect(env.driver.submits.map(({ items }) => items.length).sort()).toEqual([1, 2]);
  });

  it("persists a lost acknowledgment as uncertain, never resubmits it, and reconciles by submission key after restart", async () => {
    const env = environment();
    env.driver.onSubmit = async () => { throw new BatchRequestError("NETWORK", "socket hang up", "unknown", true); };
    await expect(env.lane().execute(item("audit/a"))).rejects.toBeInstanceOf(BatchSubmissionUncertainError);
    const [submission] = await env.lane().submissions();
    expect(submission).toMatchObject({ state: "uncertain", providerJobId: null, reconciliation: { attempts: 1, lastResult: "not_found" } });

    // Restart while the listing still does not show the job: still uncertain, still one submission.
    await expect(env.lane().execute(item("audit/a"))).rejects.toMatchObject({ code: "BATCH_SUBMISSION_UNCERTAIN", submissionKey: submission?.key });
    expect(env.driver.submits).toHaveLength(1);

    // The provider listing now shows the job under our key.
    env.driver.onFind = async (key) => key === submission?.key ? { kind: "found", providerJobId: "job-found" } : { kind: "not_found" };
    env.driver.onResults = async () => env.driver.succeedAll(0);
    await expect(env.lane().execute(item("audit/a"))).resolves.toMatchObject({ provenance: { providerJobId: "job-found", submissionKey: submission?.key } });
    expect(env.driver.submits).toHaveLength(1);
    expect(env.driver.finds).toEqual([submission?.key, submission?.key, submission?.key]);
  });

  it("requires an operator decision when the provider cannot reconcile, and transfers the reservation of unsent work", async () => {
    const env = environment();
    env.driver.onSubmit = async () => { throw new BatchRequestError("HTTP", "Provider HTTP 502", "unknown", true); };
    env.driver.onFind = async () => ({ kind: "unsupported", reason: "no client key" });
    const error = await env.lane().execute(item("audit/a")).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BatchSubmissionUncertainError);
    const submissionId = (error as BatchSubmissionUncertainError).submissionId;
    const [view] = await env.lane().view();
    expect(view).toMatchObject({ id: submissionId, state: "uncertain", resolvable: true, reconciliationSupport: "metadata_listing", error: { code: "HTTP" },
      reconciliation: { lastResult: "unsupported:no client key" }, items: [{ activityId: "audit/a", traceId: "trace-audit/a", attempt: 1, state: "queued", estimatedTokens: 100, usage: null }] });
    await expect(env.lane().resolveUncertain(submissionId, view?.version ?? "", { decision: "not_submitted" }, "")).rejects.toThrow("BATCH_RESOLUTION_ACTOR_REQUIRED");
    await env.lane().resolveUncertain(submissionId, view?.version ?? "", { decision: "not_submitted" }, "operator@example");
    await expect(env.lane().resolveUncertain(submissionId, view?.version ?? "", { decision: "not_submitted" }, "operator@example")).rejects.toThrow(`BATCH_SUBMISSION_NOT_UNCERTAIN:${submissionId}:abandoned`);
    env.driver.onSubmit = async () => ({ providerJobId: "job-2" });
    env.driver.onResults = async () => env.driver.succeedAll(1);
    await expect(env.lane().execute(item("audit/a"))).resolves.toMatchObject({ provenance: { attempt: 2, providerJobId: "job-2" } });
    expect(env.driver.submits).toHaveLength(2);
    const state = await env.budget();
    expect(state.reservations).toHaveLength(1);
    const record = await env.lane().item("audit/a");
    expect(record?.attempts.map(({ state: attemptState, reservationTransferred }) => ({ attemptState, reservationTransferred }))).toEqual([
      { attemptState: "not_submitted", reservationTransferred: true }, { attemptState: "succeeded", reservationTransferred: false },
    ]);
    const submissions = await env.lane().submissions();
    expect(submissions.find(({ id }) => id === submissionId)).toMatchObject({ state: "abandoned", resolution: { kind: "not_submitted", by: "operator@example" } });
  });

  it("binds an operator-found job only against the current version after checking it exists, and never twice", async () => {
    const env = environment();
    env.driver.onSubmit = async (input) => { if (input.items.some(({ request }) => request.messages[0]?.content === "question audit/a")) throw new BatchRequestError("TIMEOUT", "timed out", "unknown", true); return { providerJobId: "job-other" }; };
    const error = await env.lane().execute(item("audit/a")).catch((caught: unknown) => caught) as BatchSubmissionUncertainError;
    await env.lane().execute(item("audit/b"));
    const view = (await env.lane().view()).find(({ id }) => id === error.submissionId);
    const version = view?.version ?? "";
    expect(view).toMatchObject({ resolvable: true, providerJobId: null, resolution: null });
    // The operator inspected an older version: a later reconciliation attempt makes the decision stale.
    await env.lane().reconcile();
    await expect(env.lane().resolveUncertain(error.submissionId, version, { decision: "provider_job", providerJobId: "job-found" }, "operator")).rejects.toThrow(`BATCH_SUBMISSION_VERSION_STALE:${error.submissionId}`);
    const current = (await env.lane().view()).find(({ id }) => id === error.submissionId)?.version ?? "";
    await expect(env.lane().resolveUncertain(error.submissionId, current, { decision: "provider_job", providerJobId: "job-other" }, "operator")).rejects.toThrow(/^BATCH_PROVIDER_JOB_ALREADY_BOUND:job-other:/u);
    await expect(env.lane().resolveUncertain(error.submissionId, current, { decision: "provider_job", providerJobId: "bad id" }, "operator")).rejects.toThrow("INVALID_PROVIDER_JOB_ID");
    env.driver.onStatus = async (jobId) => { if (jobId === "job-typo") throw new BatchRequestError("HTTP", "Provider HTTP 404", "no", false); return { ended: false, providerStatus: "in_progress", jobFailure: null }; };
    await expect(env.lane().resolveUncertain(error.submissionId, current, { decision: "provider_job", providerJobId: "job-typo" }, "operator")).rejects.toThrow(/^BATCH_PROVIDER_JOB_UNVERIFIED:job-typo: /u);
    const bound = await env.lane().resolveUncertain(error.submissionId, current, { decision: "provider_job", providerJobId: "job-found" }, "operator");
    expect(bound).toMatchObject({ state: "submitted", providerJobId: "job-found", providerStatus: "in_progress", resolution: { kind: "provider_job", by: "operator", version: current, providerJobId: "job-found" } });
    await expect(env.lane().resolveUncertain(error.submissionId, BatchLane.versionOf(bound), { decision: "abandon" }, "operator")).rejects.toThrow("BATCH_SUBMISSION_NOT_UNCERTAIN");

    // Collected normally on the next execution; the item keeps its identity and is never resubmitted.
    env.driver.onStatus = async () => ({ ended: true, providerStatus: "ended", jobFailure: null });
    env.driver.onResults = async (jobId) => jobId === "job-found" ? [{ customId: env.driver.submits[0]?.items[0]?.customId ?? "", outcome: "succeeded", body: { text: "found" }, error: null }] : [];
    await expect(env.lane().execute(item("audit/a"))).resolves.toMatchObject({ response: { text: "found" }, provenance: { traceId: "trace-audit/a", attempt: 1, providerJobId: "job-found" } });
    expect(env.driver.submits).toHaveLength(2);
  });

  it("abandons an uncertain submission's items as failed with their spend left unknown", async () => {
    const env = environment();
    env.driver.onSubmit = async () => { throw new BatchRequestError("HTTP", "Provider HTTP 503", "unknown", true); };
    const error = await env.lane().execute(item("audit/a")).catch((caught: unknown) => caught) as BatchSubmissionUncertainError;
    const before = charged(await env.budget());
    const [view] = await env.lane().view();
    await env.lane().resolveUncertain(error.submissionId, view?.version ?? "", { decision: "abandon" }, "operator");
    expect(charged(await env.budget())).toEqual(before);
    expect(before).toEqual([{ activityId: "audit/a", estimated: 100, usage: null }]);
    env.driver.onSubmit = async () => ({ providerJobId: "never" });
    await expect(env.lane().execute(item("audit/a"))).rejects.toMatchObject({ code: "BATCH_ABANDONED_BY_OPERATOR", retryable: false });
    expect(env.driver.submits).toHaveLength(1);
    expect(await env.lane().view()).toMatchObject([{ state: "abandoned", resolvable: false, resolution: { kind: "abandoned", by: "operator" }, items: [{ state: "errored", usage: null, error: { code: "BATCH_ABANDONED_BY_OPERATOR" } }] }]);
    expect(charged(await env.budget())).toEqual(before);
  });

  it("treats a crash while sending as uncertain and a crash while prepared as provably unsent", async () => {
    const env = environment();
    const hang = new Promise<never>(() => undefined);
    env.driver.onSubmit = async () => hang;
    void env.lane().execute(item("audit/sending")).catch(() => undefined);
    await until(() => env.driver.submits.length === 1);
    // Process dies here. The persisted state says "sending".
    const [sending] = [...env.backend.values.entries()].filter(([key]) => key.startsWith("submission/")).map(([, value]) => value as BatchSubmissionRecord);
    expect(sending?.state).toBe("sending");
    env.driver.onSubmit = async () => ({ providerJobId: "never" });
    await expect(env.lane().execute(item("audit/sending"))).rejects.toBeInstanceOf(BatchSubmissionUncertainError);
    expect(env.driver.submits).toHaveLength(1);

    // A prepared submission never left the process: it is abandoned and the item is sent once.
    const prepared: BatchSubmissionRecord = { ...(sending as BatchSubmissionRecord), id: "prepared-1", key: "arbitra-prepared-1", state: "prepared", members: [] };
    const itemId = BatchLane.itemIdFor("audit/prepared");
    await env.backend.save("submission/prepared-1", { ...prepared, members: [{ itemId, customId: `a1-${itemId}` }] });
    const reservation = await env.lane().item("audit/prepared");
    expect(reservation).toBeNull();
    const record: BatchItemRecord = { schemaVersion: 1, itemId, activityId: "audit/prepared", traceId: "trace-audit/prepared", fingerprint: "fingerprint-audit/prepared",
      endpointId: "endpoint", providerId: "provider", modelId: "model", attempts: [{ attempt: 1, customId: `a1-${itemId}`, reservationId: null, estimatedTokens: 100,
        reservationTransferred: false, submissionId: "prepared-1", state: "queued", cancelRequested: false, late: false, body: null, error: null, usage: null }] };
    await env.backend.save(`item/${itemId}`, record);
    env.driver.onResults = async () => env.driver.succeedAll();
    await expect(env.lane().execute(item("audit/prepared"))).resolves.toMatchObject({ response: { text: `answer:a1-${itemId}` } });
    expect(env.driver.submits).toHaveLength(2);
    expect((await env.backend.load("submission/prepared-1") as BatchSubmissionRecord).state).toBe("abandoned");
  });

  it("cancels the provider job when every item is cancelled and retains late results without resubmitting", async () => {
    const env = environment();
    env.driver.onStatus = async () => ({ ended: false, providerStatus: "in_progress", jobFailure: null });
    const controllers = [new AbortController(), new AbortController()];
    const lane = env.lane();
    const running = ["audit/a", "audit/b"].map((id, index) => lane.execute(item(id, { signal: controllers[index]?.signal ?? new AbortController().signal })));
    await until(() => env.driver.statusCalls > 0);
    controllers[0]?.abort();
    await expect(running[0]).rejects.toBeInstanceOf(BatchItemCancelledError);
    expect(env.driver.cancels).toEqual([]);
    controllers[1]?.abort();
    await expect(running[1]).rejects.toBeInstanceOf(BatchItemCancelledError);
    await until(() => env.driver.cancels.length === 1);
    expect(env.driver.cancels).toEqual(["job-1"]);

    // The provider finished one item before honouring the cancellation.
    const [a, b] = env.driver.submits[0]?.items ?? [];
    env.driver.onStatus = async () => ({ ended: true, providerStatus: "ended", jobFailure: null });
    env.driver.onResults = async () => [
      { customId: a?.customId ?? "", outcome: "succeeded", body: { text: "late", usage: { inputTokens: 3, outputTokens: 4, cacheReadTokens: null, cacheWriteTokens: null } }, error: null },
      { customId: b?.customId ?? "", outcome: "cancelled", body: null, error: { code: "canceled", message: "cancelled" } },
    ];
    await expect(env.lane().reconcile()).resolves.toMatchObject({ ended: [expect.any(String)], uncertain: [], pending: [] });
    const late = await env.lane().item("audit/a");
    expect(late?.attempts[0]).toMatchObject({ state: "succeeded", late: true, cancelRequested: true });
    expect(charged(await env.budget())).toEqual([
      { activityId: "audit/a", estimated: 100, usage: { inputTokens: 3, outputTokens: 4, cacheReadTokens: null, cacheWriteTokens: null } },
      { activityId: "audit/b", estimated: 100, usage: null },
    ]);
    // Resuming reuses the late result; the cancelled item gets one new attempt.
    await expect(env.lane().execute(item("audit/a"))).resolves.toMatchObject({ response: { text: "late" }, provenance: { late: true } });
    env.driver.onResults = async () => env.driver.succeedAll(1);
    await expect(env.lane().execute(item("audit/b"))).resolves.toMatchObject({ provenance: { attempt: 2 } });
    expect(env.driver.submits).toHaveLength(2);
    expect(env.driver.submits[1]?.items).toHaveLength(1);
  });

  it("stops waiting at the deadline, requests cancellation and keeps the job for later collection", async () => {
    const env = environment();
    env.driver.onStatus = async () => ({ ended: false, providerStatus: "in_progress", jobFailure: null });
    const error = await env.lane().execute(item("audit/a", { settings: { ...settings, maximumWaitMs: 2_500 } })).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BatchItemFailedError);
    expect(error).toMatchObject({ code: "BATCH_DEADLINE_EXCEEDED", retryable: true });
    expect(env.driver.cancels).toEqual(["job-1"]);
    expect(env.timer.sleeps).toEqual([1_000, 1_000, 500]);
    const [submission] = await env.lane().submissions();
    expect(submission).toMatchObject({ state: "submitted", cancelReason: "deadline", providerStatus: "in_progress" });
    // Re-invocation attaches to the same job instead of submitting again.
    env.driver.onStatus = async () => ({ ended: true, providerStatus: "ended", jobFailure: null });
    await expect(env.lane().execute(item("audit/a"))).resolves.toMatchObject({ provenance: { late: true, providerJobId: "job-1" } });
    expect(env.driver.submits).toHaveLength(1);
  });

  it("reserves the worst case before submission and suspends without submitting when the budget cannot cover it", async () => {
    const env = environment(150);
    await expect(env.lane().execute(item("audit/a", { estimatedTokens: 200 }))).rejects.toMatchObject({ state: "SUSPENDED_BUDGET" });
    expect(env.driver.submits).toEqual([]);
  });

  it("marks a definitely rejected submission as not submitted and resubmits it without double-charging", async () => {
    const env = environment();
    env.driver.onSubmit = async () => { throw new BatchRequestError("RATE_LIMIT", "Provider rate limit", "no", true); };
    await expect(env.lane().execute(item("audit/a"))).rejects.toMatchObject({ code: "BATCH_SUBMISSION_REJECTED_RATE_LIMIT", retryable: true });
    expect(env.driver.finds).toEqual([]);
    env.driver.onSubmit = async () => ({ providerJobId: "job-ok" });
    env.driver.onResults = async () => env.driver.succeedAll(1);
    await expect(env.lane().execute(item("audit/a"))).resolves.toMatchObject({ provenance: { providerJobId: "job-ok" } });
    expect((await env.budget()).reservations).toHaveLength(1);
  });

  it("allows a bounded new attempt only after provider-confirmed expiry, and fails whole-job failures explicitly", async () => {
    const env = environment();
    env.driver.onResults = async () => (env.driver.submits.at(-1)?.items ?? []).map(({ customId }) => ({ customId, outcome: "expired" as const, body: null, error: { code: "expired", message: "expired" } }));
    await expect(env.lane().execute(item("audit/a"))).rejects.toMatchObject({ code: "BATCH_ITEM_EXPIRED", retryable: true });
    await expect(env.lane().execute(item("audit/a"))).rejects.toMatchObject({ code: "BATCH_ITEM_EXPIRED" });
    await expect(env.lane().execute(item("audit/a"))).rejects.toMatchObject({ code: "BATCH_ATTEMPTS_EXHAUSTED" });
    expect(env.driver.submits).toHaveLength(2);

    env.driver.onStatus = async () => ({ ended: true, providerStatus: "failed", jobFailure: { code: "invalid_file", message: "validation failed" } });
    env.driver.onResults = async () => [];
    await expect(env.lane().execute(item("audit/b"))).rejects.toMatchObject({ code: "invalid_file" });
  });

  it("rejects interactive-shaped requests", async () => {
    const env = environment();
    const request = { modelId: "model", messages: [], maximumOutputTokens: 10, tools: [{ name: "read", description: "read", inputSchema: {} }] };
    await expect(env.lane().execute(item("audit/a", { request }))).rejects.toThrow("BATCH_LANE_REQUIRES_SINGLE_SHOT_REQUEST");
    await expect(env.lane().execute(item("audit/a", { estimatedTokens: 5 }))).rejects.toThrow("OUTPUT_RESERVE_MISSING_FROM_ESTIMATE");
  });
});

it("reconciles an unreadable creation acknowledgement after restart without a second creation", async () => {
  const env = environment();
  let creations = 0;
  const driver = new OpenAiBatchDriver({ endpoint: "https://batch.example/", apiKeyEnv: "TEST_KEY" }, {
    credential: () => "fixture",
    client: { async send({ url }) {
      if (url.endsWith("/files")) return { status: 200, headers: {}, body: { id: "file-in" } };
      creations++;
      return { status: 200, headers: {}, body: null };
    } },
  });
  env.driver.onSubmit = (input) => driver.submit(input, new AbortController().signal);
  await expect(env.lane().execute(item("audit/a"))).rejects.toBeInstanceOf(BatchSubmissionUncertainError);
  env.driver.onFind = async () => ({ kind: "found", providerJobId: "found" });
  env.driver.onResults = async () => env.driver.succeedAll(0);
  await expect(env.lane().execute(item("audit/a"))).resolves.toMatchObject({ provenance: { providerJobId: "found" } });
  expect(creations).toBe(1);
});

describe("submission attempt ownership", () => {
  async function interrupted() {
    const env = environment();
    const save = env.backend.save.bind(env.backend);
    const second = BatchLane.itemIdFor("audit/b");
    env.backend.save = async (key, value) => {
      if (key === "item/" + second && (value as BatchItemRecord).attempts[0]?.submissionId) throw new Error("interrupted link");
      await save(key, value);
    };
    const firstLane = env.lane();
    const results = await Promise.allSettled(["audit/a", "audit/b"].map((id) => firstLane.execute(item(id))));
    expect(results.map(({ status }) => status)).toEqual(["rejected", "rejected"]);
    env.backend.save = save;
    const [old] = await env.lane().submissions();
    if (!old || old.state !== "prepared") throw new Error("expected partial preparation");
    expect((await env.lane().item("audit/a"))?.attempts[0]?.submissionId).toBe(old.id);
    expect((await env.lane().item("audit/b"))?.attempts[0]?.submissionId).toBeNull();
    env.driver.onSubmit = async () => { throw new BatchRequestError("NETWORK", "lost reply", "unknown", true); };
    await expect(env.lane().execute(item("audit/b"))).rejects.toBeInstanceOf(BatchSubmissionUncertainError);
    const before = await env.lane().item("audit/b");
    expect(before?.attempts[0]?.submissionId).toEqual(expect.any(String));
    expect(before?.attempts[0]?.submissionId).not.toBe(old.id);
    return { env, old, before };
  }

  it("releases only owned links after interrupted preparation", async () => {
    const { env, before } = await interrupted();
    await env.lane().reconcile();
    expect(await env.lane().item("audit/b")).toEqual(before);
    expect((await env.lane().item("audit/a"))?.attempts[0]?.submissionId).toBeNull();
    await expect(env.lane().execute(item("audit/b"))).rejects.toBeInstanceOf(BatchSubmissionUncertainError);
    expect(env.driver.submits).toHaveLength(1);
    env.driver.onSubmit = async () => ({ providerJobId: "job-a" });
    await expect(env.lane().execute(item("audit/a"))).resolves.toMatchObject({ provenance: { providerJobId: "job-a" } });
    expect(env.driver.submits.flatMap(({ items }) => items).filter(({ customId }) => customId === before?.attempts[0]?.customId)).toHaveLength(1);
  });

  it.each(["not_submitted", "abandon", "provider_job"] as const)("ignores a foreign attempt during %s resolution and collection", async (decision) => {
    const { env, old, before } = await interrupted();
    const stale: BatchSubmissionRecord = { ...old, state: "uncertain" };
    await env.backend.save("submission/" + stale.id, stale);
    await env.lane().resolveUncertain(stale.id, BatchLane.versionOf(stale),
      decision === "provider_job" ? { decision, providerJobId: "job-old" } : { decision }, "operator");
    if (decision === "provider_job") await env.lane().reconcile();
    expect(await env.lane().item("audit/b")).toEqual(before);
    expect(env.driver.submits).toHaveLength(1);
  });
});

describe("batch acknowledgement recovery", () => {
  it.each([1, 2, 3])("resumes two members after interruption at acknowledgement save %i", async (stop) => {
    const env = environment();
    const save = env.backend.save.bind(env.backend);
    const keys: string[] = [];
    env.backend.save = async (key, value) => {
      if (env.driver.submits.length > 0) {
        keys.push(key);
        if (keys.length === stop) throw new Error("save interrupted");
      }
      await save(key, value);
    };
    const lane = env.lane();
    const ids = ["audit/a", "audit/b"];
    const results = await Promise.allSettled(ids.map((id) => lane.execute(item(id))));
    expect(results.map(({ status }) => status)).toEqual(["rejected", "rejected"]);
    env.backend.save = save;
    expect(keys[0]).toMatch(/^submission\//u);
    const [submission] = await env.lane().submissions();
    if (stop > 1) expect(submission).toMatchObject({ state: "submitted", providerJobId: "job-1", deadlineAt: expect.any(Number) });
    env.driver.onFind = async () => ({ kind: "found", providerJobId: "job-1" });
    const restarted = env.lane();
    for (const id of ids) await expect(restarted.execute(item(id))).resolves.toMatchObject({ provenance: { providerJobId: "job-1" } });
    expect(env.driver.submits).toHaveLength(1);
    expect(env.driver.finds).toHaveLength(stop === 1 ? 1 : 0);
    expect((await env.budget()).reservations).toHaveLength(2);
  });

  async function legacy(state: "sending" | "uncertain") {
    const env = environment();
    env.driver.onSubmit = async () => { throw new BatchRequestError("NETWORK", "lost reply", "unknown", true); };
    await expect(env.lane().execute(item("audit/a"))).rejects.toBeInstanceOf(BatchSubmissionUncertainError);
    const [current] = await env.lane().submissions();
    const record = await env.lane().item("audit/a");
    if (!current || !record) throw new Error("missing fixture");
    const submission = { ...current, state };
    await env.backend.save("submission/" + current.id, submission);
    await env.backend.save("item/" + record.itemId, { ...record, attempts: record.attempts.map((attempt) => ({ ...attempt, state: "submitted" })) });
    return { env, submission };
  }

  it.each(["sending", "uncertain"] as const)("reconciles older submitted attempts under %s", async (state) => {
    const { env } = await legacy(state);
    env.driver.onFind = async () => ({ kind: "found", providerJobId: "job-known" });
    await expect(env.lane().execute(item("audit/a"))).resolves.toMatchObject({ provenance: { providerJobId: "job-known" } });
    expect(env.driver.submits).toHaveLength(1);
  });

  it.each(["not_submitted", "abandon"] as const)("applies %s to owned legacy submitted attempts", async (decision) => {
    const { env, submission } = await legacy("uncertain");
    await env.lane().resolveUncertain(submission.id, BatchLane.versionOf(submission), { decision }, "operator");
    expect((await env.lane().item("audit/a"))?.attempts[0]?.state).toBe(decision === "abandon" ? "errored" : "not_submitted");
    expect(env.driver.submits).toHaveLength(1);
    expect((await env.budget()).reservations).toHaveLength(1);
  });
});

it("retains the Gemini job and members when result retrieval is malformed", async () => {
  const env = environment();
  const driver = new GeminiBatchDriver({ endpoint: "https://gemini.example/", apiKeyEnv: "TEST_KEY" }, {
    credential: () => "fixture", client: { async send() { return { status: 200, headers: {}, body: { done: true, response: {} } }; } },
  });
  env.driver.onResults = () => driver.results("batches/test", new AbortController().signal);
  await expect(env.lane().execute(item("audit/a"))).rejects.toMatchObject({ code: "BATCH_POLL_FAILED" });
  expect(await env.lane().view()).toMatchObject([{ state: "submitted", items: [{ state: "submitted" }] }]);
  env.driver.onResults = async () => env.driver.succeedAll();
  await expect(env.lane().execute(item("audit/a"))).resolves.toMatchObject({ provenance: { providerJobId: "job-1" } });
  expect(env.driver.submits).toHaveLength(1);
});

describe("terminal jobs without item lines", () => {
  for (const terminalOutcome of ["completed", "cancelled", "expired"] as const) {
    it.each([false, true])(terminalOutcome + " handles absent lines (partial %s)", async (partial) => {
      const env = environment();
      env.driver.onStatus = async () => ({ ended: true, terminalOutcome, providerStatus: "fixture", jobFailure: null });
      env.driver.onResults = async () => partial ? env.driver.succeedAll().slice(0, 1) : [];
      const lane = env.lane();
      const ids = ["audit/a", "audit/b"];
      await Promise.allSettled(ids.map((id) => lane.execute(item(id))));
      const expected = terminalOutcome === "completed" ? "missing" : terminalOutcome;
      const states = await Promise.all(ids.map(async (id) => (await lane.item(id))?.attempts[0]?.state));
      expect(states).toEqual([partial ? "succeeded" : expected, expected]);
      expect((await env.budget()).reservations.every((entry) => !entry.settlement)).toBe(true);
      env.driver.onResults = async () => env.driver.succeedAll();
      const retry = env.lane().execute(item("audit/b"));
      if (expected === "missing") {
        await expect(retry).rejects.toMatchObject({ code: "BATCH_RESULT_MISSING" });
        expect(env.driver.submits).toHaveLength(1);
      } else {
        await expect(retry).resolves.toMatchObject({ provenance: { attempt: 2 } });
        expect(env.driver.submits).toHaveLength(2);
      }
    });
  }
});

describe("batch submission attempt limit", () => {
  const limited = () => item("audit/a", { settings: { ...settings, maximumAttempts: 1 } });

  it("records each refusal without looping or exhausting the limit", async () => {
    const env = environment();
    env.driver.onSubmit = async () => { throw new BatchRequestError("AUTH", "denied", "no", false); };
    for (let i = 1; i <= 3; i++) {
      await expect(env.lane().execute(limited())).rejects.toMatchObject({ code: "BATCH_SUBMISSION_REJECTED_AUTH" });
      expect(env.driver.submits).toHaveLength(i);
    }
    env.driver.onSubmit = async () => ({ providerJobId: "fixed" });
    await expect(env.lane().execute(limited())).resolves.toMatchObject({ provenance: { attempt: 4 } });
    const attempts = (await env.lane().item("audit/a"))?.attempts ?? [];
    expect(attempts.map(({ attempt }) => attempt)).toEqual([1, 2, 3, 4]);
    expect(new Set(attempts.map(({ customId }) => customId)).size).toBe(4);
    expect((await env.budget()).reservations).toHaveLength(1);
  });

  it("does not count a cancellation during collection", async () => {
    const env = environment();
    const controller = new AbortController();
    const lane = env.lane();
    const waiting = lane.execute(item("audit/a", { settings: { ...settings, maximumAttempts: 1, collectWindowMs: 500 }, signal: controller.signal }));
    await until(() => env.backend.values.has("item/" + BatchLane.itemIdFor("audit/a")));
    controller.abort();
    await expect(waiting).rejects.toBeInstanceOf(BatchItemCancelledError);
    await env.timer.sleep(500); // Close the cancelled group on the manual clock.
    await expect(lane.execute(limited())).resolves.toMatchObject({ provenance: { attempt: 2 } });
    expect(env.driver.submits).toHaveLength(1);
  });

  it("excludes an operator-confirmed unsent attempt but counts the subsequent expiry", async () => {
    const env = environment();
    env.driver.onSubmit = async () => { throw new BatchRequestError("NETWORK", "lost", "unknown", true); };
    await expect(env.lane().execute(limited())).rejects.toBeInstanceOf(BatchSubmissionUncertainError);
    const [view] = await env.lane().view();
    if (!view) throw new Error("missing submission");
    await env.lane().resolveUncertain(view.id, view.version, { decision: "not_submitted" }, "operator");
    env.driver.onSubmit = async () => ({ providerJobId: "expired" });
    env.driver.onStatus = async () => ({ ended: true, terminalOutcome: "expired", providerStatus: "expired", jobFailure: null });
    env.driver.onResults = async () => [];
    await expect(env.lane().execute(limited())).rejects.toMatchObject({ code: "BATCH_ITEM_EXPIRED" });
    await expect(env.lane().execute(limited())).rejects.toMatchObject({ code: "BATCH_ATTEMPTS_EXHAUSTED" });
    expect(env.driver.submits).toHaveLength(2);
  });
});

describe("batch submission policy", () => {
  for (const reverse of [false, true]) {
    it.each([{ collectWindowMs: 50 }, { maximumItemsPerSubmission: 2 }, { pollIntervalMs: 123 }, { maximumWaitMs: 4567 }])(
      "isolates %j (reverse " + reverse + ")", async (difference) => {
        const env = environment();
        const lane = env.lane();
        env.driver.onResults = async (jobId) => env.driver.succeedAll(Number(jobId.slice(4)) - 1);
        const policies = [settings, { ...settings, ...difference }];
        if (reverse) policies.reverse();
        const done = Promise.all(policies.map((policy, i) => lane.execute(item("audit/" + i, { settings: policy }))));
        await until(() => env.backend.values.has("item/" + BatchLane.itemIdFor("audit/1")));
        await env.timer.sleep(50);
        await done;
        expect(env.driver.submits.map(({ items }) => items.length)).toEqual([1, 1]);
        const submissions = await lane.submissions();
        for (const [i, policy] of policies.entries()) {
          const owner = submissions.find(({ members }) => members[0]?.itemId === BatchLane.itemIdFor("audit/" + i));
          expect(owner).toMatchObject({ pollIntervalMs: policy.pollIntervalMs, maximumWaitMs: policy.maximumWaitMs });
          expect(owner?.deadlineAt).toBe((owner?.submittedAt ?? 0) + policy.maximumWaitMs);
        }
      });
  }

  it("shares a submission across different per-item attempt limits", async () => {
    const env = environment();
    const lane = env.lane();
    await Promise.all([1, 3].map((maximumAttempts) => lane.execute(item("audit/" + maximumAttempts, { settings: { ...settings, maximumAttempts } }))));
    expect(env.driver.submits).toHaveLength(1);
    expect(env.driver.submits[0]?.items).toHaveLength(2);
  });

  it("flushes the immediate group while another waits and is cancelled", async () => {
    const env = environment();
    const lane = env.lane();
    const controller = new AbortController();
    const waiting = lane.execute(item("audit/wait", { signal: controller.signal, settings: { ...settings, collectWindowMs: 500 } }));
    const immediate = lane.execute(item("audit/now", { settings: { ...settings, maximumItemsPerSubmission: 1 } }));
    await until(() => env.backend.values.has("item/" + BatchLane.itemIdFor("audit/now")));
    controller.abort();
    await expect(waiting).rejects.toBeInstanceOf(BatchItemCancelledError);
    await until(() => env.driver.submits.length === 1);
    await immediate;
    await env.timer.sleep(500);
    expect(env.driver.submits).toHaveLength(1);
    expect(env.driver.submits[0]?.items).toHaveLength(1);
  });
});

describe("batch polling deadline", () => {
  it.each([90_000, 20_000])("bounds polling sleeps to %i ms even after a failed poll", async (maximumWaitMs) => {
    const env = environment();
    const start = env.timer.now;
    const polls: number[] = [];
    env.driver.onStatus = async () => {
      polls.push(env.timer.now - start);
      if (polls.length === (maximumWaitMs > 60_000 ? 2 : 1)) throw new Error("temporary");
      return { ended: false, providerStatus: "running", jobFailure: null };
    };
    const activity = () => item("audit/a", { settings: { ...settings, pollIntervalMs: 60_000, maximumWaitMs } });
    await expect(env.lane().execute(activity())).rejects.toMatchObject({ code: "BATCH_DEADLINE_EXCEEDED" });
    expect(env.timer.now - start).toBe(maximumWaitMs);
    expect(polls).toEqual(maximumWaitMs > 60_000 ? [0, 60_000, 90_000] : [0, 20_000]);
    expect(env.driver.cancels).toEqual(["job-1"]);
    env.timer.now += 100;
    const count = polls.length;
    await expect(env.lane().execute(activity())).rejects.toMatchObject({ code: "BATCH_DEADLINE_EXCEEDED" });
    expect(polls).toHaveLength(count + 1);
    expect(env.driver.submits).toHaveLength(1);
  });

  it("finishes the last sleep after an early wake and collects at the deadline", async () => {
    const env = environment();
    const start = env.timer.now;
    const sleep = env.timer.sleep.bind(env.timer);
    env.timer.sleep = async (ms) => sleep(env.timer.sleeps.length === 0 ? ms - 1 : ms);
    env.driver.onStatus = async () => ({ ended: env.timer.now - start >= 500, providerStatus: "fixture", jobFailure: null });
    await env.lane().execute(item("audit/a", { settings: { ...settings, maximumWaitMs: 500 } }));
    expect(env.timer.sleeps).toEqual([499, 1]);
    expect(env.driver.statusCalls).toBe(2);
    expect(env.driver.cancels).toEqual([]);
  });
});

it("uses fresh upload and creation timers and reconciles a timed out creation only once", async () => {
  const env = environment();
  let creations = 0;
  const driver = new OpenAiBatchDriver({ endpoint: "https://batch.example/", apiKeyEnv: "TEST_KEY" }, {
    credential: () => "fixture", client: { async send({ url }) {
      if (url.endsWith("/files")) {
        await env.timer.sleep(4_900);
        return { status: 200, headers: {}, body: { id: "file" } };
      }
      creations++;
      await env.timer.sleep(5_100);
      return { status: 200, headers: {}, body: { id: "late" } };
    } },
  });
  Object.assign(env.driver, { submit: driver.submit.bind(driver) });
  await expect(env.lane().execute(item("audit/a"))).rejects.toBeInstanceOf(BatchSubmissionUncertainError);
  await expect(env.lane().execute(item("audit/a"))).rejects.toBeInstanceOf(BatchSubmissionUncertainError);
  expect(creations).toBe(1);
  expect(env.driver.finds).toHaveLength(2);
});

it("allows a slow upload and creation that each finish before the request timeout", async () => {
  const env = environment();
  const driver = new OpenAiBatchDriver({ endpoint: "https://batch.example/", apiKeyEnv: "TEST_KEY" }, {
    credential: () => "fixture", client: { async send({ url }) {
      await env.timer.sleep(4_900);
      return { status: 200, headers: {}, body: { id: url.endsWith("/files") ? "file" : "job" } };
    } },
  });
  Object.assign(env.driver, { submit: driver.submit.bind(driver) });
  env.driver.onResults = async () => [{ customId: (await env.lane().item("audit/a"))?.attempts[0]?.customId ?? "", outcome: "succeeded", body: { text: "ok" }, error: null }];
  await expect(env.lane().execute(item("audit/a"))).resolves.toMatchObject({ provenance: { providerJobId: "job" } });
  expect(env.driver.finds).toEqual([]);
});

describe("durable batch cancellation", () => {
  const activity = () => item("audit/retry", { settings: { ...settings, maximumWaitMs: 500 } });
  const running = async () => ({ ended: false, providerStatus: "running", jobFailure: null });
  it.each(["resume", "reconcile"])("retries a failed cancellation once on %s", async (mode) => {
    const env = environment();
    env.driver.onStatus = running;
    env.driver.cancel = async (id) => {
      env.driver.cancels.push(id);
      if (env.driver.cancels.length === 1) throw new Error("offline");
    };
    const failure = await env.lane().execute(activity()).catch((error: unknown) => error);
    const [intent] = await env.lane().submissions();
    expect(intent?.error?.code).toBe("BATCH_CANCEL_FAILED");
    env.timer.now += 50;
    const lane = env.lane();
    if (mode === "resume") await expect(lane.execute(activity())).rejects.toMatchObject({ message: expect.stringContaining("cancellation requested") });
    else await Promise.all([lane.reconcile(), lane.reconcile()]);
    await env.lane().reconcile();
    expect(env.driver.cancels).toEqual(["job-1", "job-1"]);
    expect(failure).toMatchObject({ code: "BATCH_DEADLINE_EXCEEDED", message: expect.stringMatching(/cancellation failed.*will be retried/u) });
    expect((await lane.submissions())[0]).toMatchObject({ cancelRequestedAt: intent?.cancelRequestedAt, cancelReason: "deadline", cancelAcknowledgedAt: env.timer.now, error: null });
    expect(env.driver.submits).toHaveLength(1);
  });

  it.each([true, false])("recovers an interrupted intent after polling (ended %s)", async (ended) => {
    const env = environment();
    env.driver.onStatus = running;
    await expect(env.lane().execute(activity())).rejects.toMatchObject({ code: "BATCH_DEADLINE_EXCEEDED" });
    const [record] = await env.lane().submissions();
    if (!record) throw new Error("missing record");
    const stored = { ...record, cancelReason: "all_items_cancelled" };
    Reflect.deleteProperty(stored, "cancelAcknowledgedAt");
    await env.backend.save("submission/" + record.id, stored);
    env.driver.cancels.length = 0;
    env.driver.onStatus = async () => ({ ended, providerStatus: ended ? "ended" : "running", jobFailure: null });
    const result = await env.lane().reconcile();
    expect(ended ? result.ended : result.pending).toEqual([record.id]);
    expect(env.driver.cancels).toEqual(ended ? [] : ["job-1"]);
    expect((await env.lane().submissions())[0]?.cancelReason).toBe("all_items_cancelled");
  });
});

it("does not retry cancellation during reconciliation while a resumed waiter is collecting", async () => {
  const env = environment();
  const activity = () => item("audit/live", { settings: { ...settings, maximumWaitMs: 500 } });
  const running = { ended: false, providerStatus: "running", jobFailure: null };
  env.driver.onStatus = async () => running;
  env.driver.cancel = async (id) => { env.driver.cancels.push(id); throw new Error("offline"); };
  await expect(env.lane().execute(activity())).rejects.toMatchObject({ code: "BATCH_DEADLINE_EXCEEDED" });
  let resume!: () => void;
  const blocked = new Promise<void>((resolve) => { resume = resolve; });
  let waiting = false;
  env.driver.onStatus = async () => {
    if (waiting) return running;
    waiting = true;
    await blocked;
    return { ended: true, providerStatus: "ended", jobFailure: null };
  };
  const lane = env.lane();
  const result = lane.execute(activity());
  await until(() => waiting);
  await lane.reconcile();
  resume();
  await expect(result).resolves.toMatchObject({ provenance: { providerJobId: "job-1" } });
  expect(env.driver.cancels).toEqual(["job-1"]);
});

it("persists deadline lateness through reconciliation, inspection and delivery without an item abort", async () => {
  const env = environment();
  env.driver.onStatus = async () => ({ ended: false, providerStatus: "running", jobFailure: null });
  await expect(env.lane().execute(item("audit/a", { settings: { ...settings, maximumWaitMs: 500 } })))
    .rejects.toMatchObject({ code: "BATCH_DEADLINE_EXCEEDED" });
  env.driver.onStatus = async () => ({ ended: true, providerStatus: "ended", jobFailure: null });
  await env.lane().reconcile();
  const expected = { state: "succeeded", late: true, cancelRequested: false };
  expect((await env.lane().item("audit/a"))?.attempts[0]).toMatchObject(expected);
  expect((await env.lane().view())[0]?.items[0]).toMatchObject(expected);
  await expect(env.lane().execute(item("audit/a"))).resolves.toMatchObject({ provenance: { late: true } });
  expect(env.driver.submits).toHaveLength(1);
});

describe("batch reservation release", () => {
  it("releases only explicit cancelled and expired items and admits a single fresh retry", async () => {
    const env = environment(600);
    const lane = env.lane();
    const ids = ["cancelled", "expired", "errored", "inferred", "success", "missing"];
    env.driver.onResults = async () => {
      expect((await env.budget()).reservations).toHaveLength(6);
      return (env.driver.submits[0]?.items ?? []).slice(0, 5).map(({ customId }, index) => ({
        customId, outcome: (["cancelled", "expired", "errored", "cancelled", "succeeded"] as const)[index] ?? "errored",
        inferredFromJob: index === 3, error: null, body: index === 4 ? { text: "done" } : null,
      }));
    };
    await Promise.allSettled(ids.map((id) => lane.execute(item(id))));
    const total = async () => (await env.budget()).reservations.reduce((sum, entry) => sum + (entry.settlement ? 0 : entry.estimatedTokens), 0);
    expect(await total()).toBe(400);
    expect((await env.budget()).reservations.filter((entry) => entry.settlement).map((entry) => entry.activityId)).toEqual(["cancelled", "expired"]);
    env.driver.onResults = async () => env.driver.succeedAll().map((result) => ({ ...result, body: { text: "retry" } }));
    await expect(env.lane().execute(item("expired"))).resolves.toMatchObject({ provenance: { attempt: 2 } });
    expect(await total()).toBe(500);
    expect((await env.budget()).reservations).toHaveLength(7);
  });

  it("replays release after interruption before the item save", async () => {
    const env = environment(100);
    env.driver.onStatus = async () => ({ ended: false, providerStatus: "running", jobFailure: null });
    await expect(env.lane().execute(item("audit/a", { settings: { ...settings, maximumWaitMs: 500 } }))).rejects.toMatchObject({ code: "BATCH_DEADLINE_EXCEEDED" });
    env.driver.onStatus = async () => ({ ended: true, providerStatus: "ended", jobFailure: null });
    env.driver.onResults = async () => env.driver.succeedAll().map(({ customId }) => ({ customId, outcome: "expired", body: null, error: null }));
    const save = env.backend.save.bind(env.backend);
    env.backend.save = async (key, value) => {
      if (key.startsWith("item/")) throw new Error("interrupted");
      await save(key, value);
    };
    expect((await env.lane().reconcile()).pending).toHaveLength(1);
    const before = await env.budget();
    expect(before.reservations[0]?.settlement?.kind).toBe("released");
    env.backend.save = save;
    expect((await env.lane().reconcile()).ended).toHaveLength(1);
    expect(await env.budget()).toEqual(before);
  });
});

it("keeps the reservation when a cancellation conflicts with another line for the same item", async () => {
  const env = environment();
  env.driver.onResults = async () => {
    const [success] = env.driver.succeedAll();
    if (!success) throw new Error("missing item");
    return [{ customId: success.customId, outcome: "cancelled", error: null, body: null }, success];
  };
  await expect(env.lane().execute(item("audit/conflict"))).rejects.toMatchObject({ code: "BATCH_ITEM_CANCELLED" });
  expect((await env.budget()).reservations[0]?.settlement).toBeUndefined();
  expect((await env.lane().submissions())[0]?.anomalies).toEqual([expect.stringMatching(/^duplicate:/u)]);
});

it("isolates a failed Responses result from a completed sibling", async () => {
  const env = environment();
  const driver = new OpenAiBatchDriver({ endpoint: "https://fixture.invalid/", apiKeyEnv: "TEST" });
  env.driver.parse = driver.parse.bind(driver);
  env.driver.onResults = async () => (env.driver.submits[0]?.items ?? []).map(({ customId }, index) => ({
    customId, outcome: "succeeded" as const, error: null,
    body: { body: index === 0 ? { status: "failed", output: [] } : { status: "completed", output_text: "ok" } },
  }));
  const lane = env.lane();
  const results = await Promise.allSettled([lane.execute(item("audit/a")), lane.execute(item("audit/b"))]);
  expect(env.driver.submits).toHaveLength(1);
  expect(results[0]).toMatchObject({ status: "rejected" });
  expect(results[1]).toMatchObject({ status: "fulfilled", value: { response: { text: "ok" } } });
});

async function uncertainItem() {
  const env = environment();
  env.driver.onSubmit = async () => { throw new BatchRequestError("NETWORK", "lost reply", "unknown", true); };
  await expect(env.lane().execute(item("same"))).rejects.toBeInstanceOf(BatchSubmissionUncertainError);
  const [submission] = await env.lane().submissions();
  if (!submission) throw new Error("missing submission");
  const bind = () => env.lane().resolveUncertain(submission.id, BatchLane.versionOf(submission), { decision: "provider_job", providerJobId: "selected" }, "operator");
  return { env, submission, bind };
}

it.each(["namespace", "fingerprint"])("never delivers another request's response after binding without metadata: %s", async (difference) => {
  const other = environment();
  const lane = new BatchLane({ namespace: difference === "namespace" ? "run-2" : "run-1", driver: () => other.driver,
    backend: other.backend, timer: other.timer, requestTimeoutMs: 5000, budget: { reserve: async () => ({ allowed: true }), recordActual: async () => {} } });
  await lane.execute(item("same", difference === "fingerprint" ? { fingerprint: "other" } : {}));
  const { env, bind } = await uncertainItem();
  env.driver.onStatus = async () => ({ submissionKey: null, ended: true, providerStatus: "ended", jobFailure: null });
  env.driver.onResults = async () => other.driver.succeedAll();
  await bind();
  await expect(env.lane().execute(item("same"))).rejects.toThrow(/BATCH_RESULT_MISSING|No result line/u);
  const foreign = other.driver.submits[0]?.items[0]?.customId;
  expect(foreign).toMatch(/^a1-[a-f0-9]{40}$/u);
  expect((await env.lane().submissions())[0]?.anomalies).toEqual(["unmatched:" + foreign]);
  expect(env.driver.submits).toHaveLength(1);
});

it("refuses a mismatched submission key without writing or releasing the reservation", async () => {
  const { env, bind } = await uncertainItem();
  const before = structuredClone(env.backend.values);
  const budget = await env.budget();
  let submissionKey = "other";
  env.driver.onStatus = async () => ({ submissionKey, ended: false, providerStatus: "running", jobFailure: null });
  await expect(bind()).rejects.toThrow("BATCH_PROVIDER_JOB_KEY_MISMATCH");
  expect(env.backend.values).toEqual(before);
  submissionKey = env.driver.submits[0]?.submissionKey ?? "";
  await expect(bind()).resolves.toMatchObject({ providerJobId: "selected" });
  expect(await env.budget()).toEqual(budget);
  expect(env.driver.submits).toHaveLength(1);
});

it.each([100, 150])("recovers a committed reservation after an item write fails, retry estimate %i", async (estimatedTokens) => {
  const env = environment();
  const save = env.backend.save.bind(env.backend);
  env.backend.save = async (key, value) => {
    if (key.startsWith("item/")) throw new Error("item write failed");
    await save(key, value);
  };
  await expect(env.lane().execute(item("retry"))).rejects.toThrow("item write failed");
  expect(env.driver.submits).toHaveLength(0);
  expect((await env.budget()).reservations).toMatchObject([{ estimatedTokens: 100, usage: null }]);
  env.backend.save = save;
  await env.lane().execute(item("retry", { estimatedTokens, fingerprint: "revised" }));
  expect(env.driver.submits).toHaveLength(1);
  const { reservations } = await env.budget();
  expect(reservations).toHaveLength(1);
  expect(reservations[0]).toMatchObject({ id: "reservation-1", estimatedTokens, usage: { inputTokens: 5, outputTokens: 7 } });
});
