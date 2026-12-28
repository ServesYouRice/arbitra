import { HELPER_TRANSPORTS, type HelperModel } from "@arbitra/runtime/run-helper.js";
import type { FastifyInstance } from "fastify";
import type { ShortSummaries } from "@arbitra/runtime/short-summaries.js";

/**
 * The short summary's sentences on request, a route of the local app: the Summary asks for them for a finished Audit
 * whose sentences were not written by themselves (a scripted run, a run on other vendors than the helper's model, an
 * older run), or failed. It answers 202 once the writing has started and its event is recorded; the sentences arrive
 * as the run's `short-summary` artifact, which the artifact routes serve. A run that is not a finished Audit is
 * refused (409, through the error handler, from `ShortSummaryRefused`), and so is one whose sentences are being
 * written now.
 */
export function registerShortSummaryRoutes(app: FastifyInstance, summaries: ShortSummaries): void {
  app.post<{ Params: { runId: string }; Body: { recipient?: Partial<HelperModel> } }>("/helper/runs/:runId/short-summary", async (request, reply) => {
    const { transport, modelId } = request.body?.recipient ?? {};
    if (typeof transport !== "string" || !HELPER_TRANSPORTS.has(transport) || typeof modelId !== "string" || !/^[^\s\0]{1,200}$/u.test(modelId)) {
      return reply.code(400).send({ message: "SHORT_SUMMARY_RECIPIENT_REQUIRED" });
    }
    const result = await summaries.ask(request.params.runId, { transport, modelId });
    return reply.code(202).send(result);
  });
}
