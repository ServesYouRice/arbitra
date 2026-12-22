import type { RunOwner } from "../../api/runs.js";
import { formatTime } from "../../app/format.js";

/**
 * Who owns a run this page cannot resume, and why Resume is missing: another arbitra process works on it (run-lease.ts in
 * the runtime). One on this computer is named by its process; one on another computer, over a shared folder, by that
 * computer's name, since this one cannot tell whether it still runs.
 */
export function ownerWords(owner: RunOwner): string {
  const who = owner.computer === "this" ? `another arbitra on this computer (process ${owner.pid})` : `arbitra on ${owner.host} (process ${owner.pid})`;
  const since = owner.since === "" ? "" : ` since ${formatTime(owner.since)}`;
  const after = owner.computer === "this" ? "Resume shows here once that process ends." : "Resume shows here once that computer's arbitra lets go of it. If that computer crashed or will not come back, use Take over at the top of the page.";
  return `This run is open in ${who}${since}, so it is read here, not resumed. ${after}`;
}
