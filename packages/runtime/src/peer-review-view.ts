import type { ReviewRng } from "@arbitra/workflow/nodes/peer-review/round.js";
import type { AuditFinding } from "./auditors.js";
import { peerClaims, type ConsensusCandidate } from "@arbitra/workflow/consensus/engine.js";

type Stance = "support" | "counter";

function payloadKey(entry: { readonly id: string; readonly text: unknown; readonly locationIds: unknown }): string {
  return JSON.stringify([entry.id, entry.text, entry.locationIds]);
}

/** Anonymous transport view. The reverse map stays outside the model's context. */
export function peerReviewView(candidateIds: readonly string[], findings: Readonly<Record<string, readonly AuditFinding[]>>, reviewerId: string, rng: ReviewRng, board?: Readonly<Record<string, ConsensusCandidate>>) {
  const evidenceStances = new Map<string, Map<string, Set<Stance>>>();
  const evidenceIds = new Map<string, string>();
  const findingIds = new Map<string, string>();
  const locationIdsByAlias = new Map<string, string>();
  const authorOf = (finding: AuditFinding) => finding.sourceFindingId.split("/", 1)[0] ?? "";
  const authors = rng.shuffle([...new Set(candidateIds.flatMap((id) => (findings[id] ?? []).map(authorOf)).filter((author) => author !== reviewerId))]);
  const labels = new Map(authors.map((author, index) => [author, `Peer ${index + 1}`]));
  const views = candidateIds.flatMap((candidateId) => {
    const current = board?.[candidateId];
    if (current !== undefined && peerClaims(current, reviewerId).length === 0) return [];
    const stances = new Map<string, Set<Stance>>();
    evidenceStances.set(candidateId, stances);
    const byPayload = new Map<string, Stance[]>();
    // Include even the reviewer's own additions for validation, outside the anonymous context.
    for (const [stance, entries] of [["support", current?.evidence], ["counter", current?.counterEvidence]] as const) {
      for (const entry of entries ?? []) {
        if (typeof entry !== "object" || entry === null || !("id" in entry) || typeof entry.id !== "string") continue;
        const known = stances.get(entry.id) ?? new Set<Stance>();
        known.add(stance);
        stances.set(entry.id, known);
        if ("text" in entry && "locationIds" in entry) {
          const key = payloadKey({ id: entry.id, text: entry.text, locationIds: entry.locationIds });
          const matches = byPayload.get(key) ?? [];
          matches.push(stance);
          byPayload.set(key, matches);
        }
      }
    }
    const peers = rng.shuffle([...(findings[candidateId] ?? [])].filter(({ sourceFindingId }) => !sourceFindingId.startsWith(`${reviewerId}/`)));
    const lead = peers[0];
    if (lead === undefined) return [];
    // One saved quotation can occur in both collections, as one source or as separate additions.
    const remaining = new Map<string, number>();
    for (const peer of peers) for (const entry of peer.evidence) {
      const key = payloadKey(entry);
      remaining.set(key, (remaining.get(key) ?? 0) + 1);
    }
    const sources = peers.map((finding, index) => {
      const prefix = `${candidateId}/source-${index + 1}`;
      findingIds.set(prefix, finding.sourceFindingId);
      const locations = finding.locations.map((location, locationIndex) => ({ ...location, id: `${prefix}/location-${locationIndex + 1}` }));
      for (const [locationIndex, location] of finding.locations.entries()) {
        const alias = locations[locationIndex]?.id;
        if (alias !== undefined) locationIdsByAlias.set(alias, location.id);
      }
      const locationIds = new Map(finding.locations.map(({ id }, locationIndex) => [id, locations[locationIndex]?.id]));
      const evidence = finding.evidence.flatMap((entry) => {
        const key = payloadKey(entry);
        const left = (remaining.get(key) ?? 1) - 1;
        remaining.set(key, left);
        const matches = byPayload.get(key);
        if (matches === undefined || matches.length === 0) return [{ entry, stance: stances.get(entry.id)?.has("counter") ? "counter" : "support" }];
        // Keep separate aliases for distinct stances without multiplying repeated identical additions.
        const selected = left === 0 ? new Set(matches) : new Set([matches.pop() ?? "support"]);
        return [...selected].map((stance) => ({ entry, stance }));
      }).map(({ entry, stance }, evidenceIndex) => {
        const id = `${prefix}/evidence-${evidenceIndex + 1}`;
        evidenceIds.set(id, entry.id);
        return { id, text: entry.text, stance, locationIds: entry.locationIds.map((locationId) => {
          const alias = locationIds.get(locationId);
          if (alias === undefined) throw new Error("PEER_EVIDENCE_LOCATION_ABSENT");
          return alias;
        }) };
      });
      // Do not spread the finding: model-authored extensions and original IDs can
      // reveal its author, and the review does not need that provenance.
      return { findingRef: prefix, label: labels.get(authorOf(finding)), title: finding.title, problem: finding.problem, recommendedFix: finding.recommendedFix, locations, evidence };
    });
    return [{ candidateId, claim: current?.claim ?? { title: lead.title, description: lead.problem }, severity: current?.severity ?? lead.severity, blocker: current?.blocker ?? lead.productionBlocker, sources }];
  });
  return { candidates: Object.fromEntries(views.map((view) => [view.candidateId, view])), evidenceIds, findingIds, locationIds: locationIdsByAlias, ...(board === undefined ? {} : { evidenceStances }) };
}
