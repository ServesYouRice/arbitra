import type { ReactElement } from "react";
import { missedWords, roughly } from "@arbitra/runtime/missed-estimate.js";
import type { ConfirmedYield } from "../../views/evaluation/api.js";

/**
 * How many real issues the finders probably missed (packages/runtime/src/missed-estimate.ts): a bar of what was
 * confirmed beside what was probably missed, then the number and how far to trust it. A run it cannot be worked out for
 * says why. Nothing for scripted detectors.
 */
export function Missed({ confirmed }: { readonly confirmed: ConfirmedYield | null }): ReactElement | null {
  const estimate = confirmed?.missed ?? null;
  if (confirmed === null || estimate === null) return null;
  const { headline, note } = missedWords(estimate, confirmed.confirmed);
  return <section aria-labelledby="missed-title" className="summary-section">
    <h2 className="panel-title" id="missed-title">How much did we miss?</h2>
    <div className="missed">
      <p className="missed__headline">{headline}</p>
      {estimate.status !== "estimated" || estimate.missed === 0 ? null : <div className="missed__bar">
        <span className="missed__part" data-part="found" style={{ flexGrow: confirmed.confirmed }}>{confirmed.confirmed.toLocaleString("en")} confirmed</span>
        <span className="missed__part" data-part="missed" style={{ flexGrow: estimate.missed }}>about {roughly(estimate.missed)} missed</span>
      </div>}
      <p className="note">{note}</p>
      {estimate.status !== "estimated" ? null : <details className="disclosure"><summary>What can make it wrong</summary>
        <p className="note">Issues below the plan's severity bar are not checked, so they are not counted here either. An issue listed twice counts as two, which makes the number too high.</p>
      </details>}
    </div>
  </section>;
}
