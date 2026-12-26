/** The dollars a run has recorded for its API profiles (the `model-routes` artifact), as a dollar limit reads them. */
export interface DollarRecord {
  readonly spentUsd?: Readonly<Record<string, number>>;
  readonly uncertainUsd?: Readonly<Record<string, number>>;
  readonly reservedUsd?: Readonly<Record<string, number>>;
}

/** What a dollar limit counts for `profile`: what it has spent, may have been charged, and holds for calls in progress. */
export function committedUsd(record: DollarRecord, profile: string): number {
  return (record.spentUsd?.[profile] ?? 0) + (record.uncertainUsd?.[profile] ?? 0) + (record.reservedUsd?.[profile] ?? 0);
}

/** What is left of `profile`'s dollar limit for its next call: what the runtime admits a call by (model-routes.ts), and what the run page shows. */
export function leftUsd(record: DollarRecord, profile: string, limitUsd: number): number {
  return Math.max(0, limitUsd - committedUsd(record, profile));
}
