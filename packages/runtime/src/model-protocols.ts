import { ProtocolRegistry, type PinnedProtocol, type ProtocolControlPlane } from "@arbitra/protocols/registry.js";
import { bundledProtocolControlPlane } from "@arbitra/protocols/bundled.js";
import { assertProtocolId, hashProtocolBytes, parseSemver } from "@arbitra/protocols/versioning.js";
import type { RunStore } from "./run-store.js";
import { windowsOn } from "./source-window.js";

/** The versions an Audit uses for a protocol its run does not select. Every stage that predicts or pins an Audit's
 * protocols (the run itself, an incremental audit's reuse, a replay) reads this one map, or they disagree on what an
 * unselected protocol is. The critic asks only what code cannot check from 1.1.0 (October 14, 2026); discovery reads
 * beyond its unit from production-audit 2.0.0 (October 25, 2026), and refuses to resume a run pinned earlier; from 2.1.0
 * (November 1, 2026) it looks names up and is told its tool turns left, and a run pinned at 2.0.0 goes on as it was; from
 * 2.2.0 (December 11, 2026) its units are sized by what discovery writes, and a run pinned earlier keeps its units. A
 * verification question carries related source and a layout for caches from targeted-verification 1.1.0 (November 1,
 * 2026), and large cited files as windows from 1.2.0 (December 26, 2026); a run pinned earlier asks as it did. Every question a plan leaves open carries a suggested answer from planner
 * 1.1.0 (November 21, 2026); a run pinned at 1.0.0 is sent the schema it was always sent. */
export const AUDIT_PROTOCOL_DEFAULTS: Readonly<Record<string, string>> = Object.freeze({ "plan-critic": "1.1.0", planner: "1.1.0", "production-audit": "2.2.1", "variant-search": "1.0.1", "targeted-verification": "1.2.0" });

/** From this version of targeted-verification, questions share a call only over cited files that strongly overlap, a
 * claim a grouped reply leaves without a valid answer is asked again alone, and a large cited file may be sent as a
 * window (December 11, 2026). */
export const VERIFICATION_GROUPS_FROM = "1.2.0";

/**
 * `AUDIT_PROTOCOL_DEFAULTS` for one run's configuration. Windows of large cited files are on by default and questions
 * that share a call are not, and either is asked under `VERIFICATION_GROUPS_FROM`, the protocol that says how such a
 * question is read. A run with both off (`verification.sourceWindow: "off"`, `verification.maxQuestionsPerCall` unset or
 * 1) asks its questions under 1.1.0, byte for byte as before either existed. As any default, it chooses only for a run
 * that has no pin and selects no version itself.
 */
export function auditProtocolDefaults(config: { readonly verification: Readonly<Record<string, unknown>> }): Readonly<Record<string, string>> {
  const perCall = config.verification["maxQuestionsPerCall"];
  const bothOff = !(typeof perCall === "number" && perCall > 1) && !windowsOn(config.verification);
  return bothOff ? Object.freeze({ ...AUDIT_PROTOCOL_DEFAULTS, "targeted-verification": "1.1.0" }) : AUDIT_PROTOCOL_DEFAULTS;
}

/** The same for a Feature run. Its exploration and reviews record what no file settles apart from what they could not
 * read, and may read more of a large project, from 1.1.0 (November 30, 2026), and are told that line numbers and masked
 * values are not limitations from 1.2.0 (the same day). A reviewer's precision of a requirement it accepts goes to the plan
 * instead of blocking, from feature-review 1.3.0 (December 1, 2026). A run pinned earlier goes on as it was. */
export const FEATURE_PROTOCOL_DEFAULTS: Readonly<Record<string, string>> = Object.freeze({ "feature-exploration": "1.2.0", "feature-review": "1.3.0" });

/**
 * Pins trusted bytes once per run. Restarts and replays read the recorded content. `selections` are the run's own
 * choices (`config.protocols`); `defaults` are the caller's versions for a protocol the run does not select, and
 * 1.0.0 is the default of every other.
 */
export class ModelProtocols {
  private readonly pending = new Map<string, Promise<PinnedProtocol>>();
  private readonly registry: ProtocolRegistry;

  constructor(private readonly store: RunStore, private readonly selections: Readonly<Record<string, unknown>>, controlPlane: ProtocolControlPlane = bundledProtocolControlPlane(), private readonly defaults: Readonly<Record<string, string>> = {}) {
    this.registry = new ProtocolRegistry(controlPlane);
  }

  resolve(id: string): Promise<PinnedProtocol> {
    assertProtocolId(id);
    const prior = this.pending.get(id);
    if (prior !== undefined) return prior;
    const pending = this.pin(id);
    this.pending.set(id, pending);
    void pending.catch(() => { this.pending.delete(id); });
    return pending;
  }

  private async pin(id: string): Promise<PinnedProtocol> {
    const alias = id === "production-audit" ? "audit" : id === "targeted-verification" ? "verification" : id;
    const explicit = (Object.hasOwn(this.selections, id) ? this.selections[id] : undefined) ?? (Object.hasOwn(this.selections, alias) ? this.selections[alias] : undefined);
    const selected = explicit ?? (Object.hasOwn(this.defaults, id) ? this.defaults[id] : undefined) ?? "1.0.0";
    if (typeof selected !== "string") throw new Error(`INVALID_PROTOCOL_SELECTION:${id}`);
    parseSemver(selected);
    const kind = `model-protocol-${id}`;
    const existing = (await this.store.listArtifacts()).find((artifact) => artifact.kind === kind);
    if (existing !== undefined) {
      const stored = JSON.parse((await this.store.readArtifact(existing.artifactId)).content) as PinnedProtocol;
      // A version the run selected must be the one it pinned. A default only chooses for a run that has no pin: a run
      // that pinned an earlier default keeps it on a later build (the audit critic's default moved to 1.1.0
      // under runs pinned at 1.0.0, and their resume failed here). The pinned bytes are checked either way.
      const version = explicit === undefined && typeof stored.protocolVersion === "string" ? stored.protocolVersion : selected;
      if (stored.protocolId !== id || stored.protocolVersion !== version || typeof stored.content !== "string"
        || hashProtocolBytes(new TextEncoder().encode(stored.content)) !== stored.protocolHash) throw new Error(`INVALID_STORED_PROTOCOL:${id}`);
      // Re-validate metadata and trust classification through the production registry.
      return new ProtocolRegistry({ async read() { return { protocolBytes: new TextEncoder().encode(stored.content), metadataBytes: new TextEncoder().encode(JSON.stringify(stored.metadata)), source: stored.source, sourceRevision: stored.sourceRevision }; }, async listVersions() { return [version]; } }).resolve(id, version);
    }
    const protocol = await this.registry.resolve(id, selected);
    await this.store.publish(kind, protocol);
    return protocol;
  }
}
