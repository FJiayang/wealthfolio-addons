import type { Account } from "@wealthfolio/addon-sdk";
import { decimal } from "../parsers/decimal";
import type { StatementRow } from "../parsers/types";
import type { ImportOptions } from "./investments";
import {
  buildPreview,
  rowKey,
  sourceKey,
  type Decisions,
  type ExistingActivity,
  type Mappings,
  type PreviewRow,
} from "./ledger";
import type { ImportRule } from "./rules";

// UI-only cache. The submitter always checks an independent full snapshot.
// A plain account/confirmation edit cannot affect a different amount bucket.
// Composite identities, investment legs and edited amounts cross that boundary.
export function previewEvaluator(
  rows: StatementRow[],
  accounts: Account[],
  activities: ExistingActivity[],
  mappings: Mappings,
  rules: ImportRule[],
  options: ImportOptions,
) {
  const index = new Map<string, number>();
  const sources = new Set<string>();
  const buckets = new Map<string, number[]>();
  const keys: string[] = [];
  const simple =
    !options.recognizeInvestments &&
    rows.every((row, i) => {
      const key = sourceKey(row.source);
      if (
        row.error ||
        row.source.investment ||
        row.source.compositeIdentity ||
        !row.source.recordId ||
        sources.has(key) ||
        index.has(rowKey(row)) ||
        options.history?.existing.has(key)
      )
        return false;
      index.set(rowKey(row), i);
      sources.add(key);
      try {
        keys[i] = decimal(row.source.amount);
      } catch {
        return false;
      }
      if (!buckets.has(keys[i])) buckets.set(keys[i], []);
      buckets.get(keys[i])!.push(i);
      return true;
    });
  let last: { decisions: Decisions; preview: PreviewRow[] } | undefined;
  return (decisions: Decisions) => {
    const previous = last;
    const compute = (batch: StatementRow[]) =>
      buildPreview(batch, accounts, activities, mappings, decisions, rules, options);
    if (simple && previous && options.history) {
      const dirty = new Set<number>();
      let safe = true;
      for (const id of new Set([...Object.keys(previous.decisions), ...Object.keys(decisions)])) {
        const before = previous.decisions[id],
          after = decisions[id];
        if (
          before?.amount !== undefined ||
          after?.amount !== undefined ||
          before?.cancelledAssociations ||
          after?.cancelledAssociations
        ) {
          safe = false;
          break;
        }
        if (before === after) continue;
        const i = index.get(id);
        if (i === undefined) {
          safe = false;
          break;
        }
        for (const member of buckets.get(keys[i])!) dirty.add(member);
      }
      if (safe && dirty.size < rows.length / 2) {
        const positions = [...dirty].sort((a, b) => a - b);
        const preview = previous.preview.slice();
        if (positions.length) {
          const amounts = new Set(positions.map((i) => keys[i]));
          const relevant = [...amounts].flatMap((amount) => options.history!.byAmount.get(amount) ?? []);
          buildPreview(
            positions.map((i) => rows[i]),
            accounts,
            relevant,
            mappings,
            decisions,
            rules,
            options,
          ).forEach((entry, i) => (preview[positions[i]] = entry));
        }
        last = { decisions, preview };
        return preview;
      }
    }
    const preview = compute(rows);
    last = { decisions, preview };
    return preview;
  };
}
