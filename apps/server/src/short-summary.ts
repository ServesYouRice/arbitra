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
  app.post<{ Params: { runId: string } }>("/helper/runs/:runId/short-summary", async (request, reply) => await reply.code(202).send(await summaries.ask(request.params.runId)));
}
