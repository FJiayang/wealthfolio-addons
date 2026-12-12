import { add } from "../parsers/decimal";
import type { PreviewRow } from "./ledger";

// 用户层三桶模型（方案 6.2 / 11.2）：内部 5 种状态只在这里折叠成用户语言。
export type UserBucket = "ready" | "attention" | "skipped";
export type SkippedReason =
  | "duplicate"
  | "closed"
  | "investment-off"
  | "rule"
  | "transfer-default"
  | "neutral"
  | "wallet"
  | "rebalance"
  | "user"
  | "error";

export const skipLabels: Record<SkippedReason, string> = {
  duplicate: "已导入（重复）",
  closed: "交易已关闭",
  "investment-off": "疑似投资（未开启投资识别）",
  rule: "规则忽略",
  "transfer-default": "转账默认跳过",
  neutral: "不计收支",
  wallet: "钱包类划转",
  rebalance: "投顾调仓（默认跳过）",
  user: "人工排除",
  error: "无法导入的格式错误",
};

export const bucketLabels: Record<UserBucket, string> = {
  ready: "将导入",
  attention: "需要你确认",
  skipped: "未导入",
};

export function bucketOf(entry: PreviewRow): UserBucket {
  if (entry.status === "ready") return "ready";
  if (entry.status === "excluded" || entry.status === "duplicate") return "skipped";
  if (entry.status === "review") return "attention";
  // 可修复的错误（如人工金额格式）仍需用户处理；解析级致命错误不可导入。
  return entry.row.parseStatus === "fatal" || entry.row.error ? "skipped" : "attention";
}

export function skipReasonOf(entry: PreviewRow): SkippedReason | undefined {
  if (bucketOf(entry) !== "skipped") return undefined;
  return entry.skip ?? (entry.status === "duplicate" ? "duplicate" : entry.status === "excluded" ? "neutral" : "error");
}

export interface CurrencyTotal {
  currency: string;
  amount: string;
}

export interface SkipGroup {
  reason: SkippedReason;
  label: string;
  entries: PreviewRow[];
  count: number;
  amount: string;
  currency: string;
  totals: CurrencyTotal[];
  restorable: boolean;
}

export function skippedEntries(preview: PreviewRow[]): PreviewRow[] {
  return preview.filter((entry) => bucketOf(entry) === "skipped");
}

export function groupSkipped(preview: PreviewRow[]): SkipGroup[] {
  const groups = new Map<SkippedReason, PreviewRow[]>();
  for (const entry of skippedEntries(preview)) {
    const reason = skipReasonOf(entry)!;
    if (!groups.has(reason)) groups.set(reason, []);
    groups.get(reason)!.push(entry);
  }
  return [...groups].map(([reason, entries]) => {
    const byCurrency = new Map<string, string>();
    for (const entry of entries) {
      const currency = entry.row.source.currency || "CNY";
      const prev = byCurrency.get(currency) ?? "0";
      try {
        byCurrency.set(currency, add(prev, entry.amount || "0"));
      } catch {
        byCurrency.set(currency, prev);
      }
    }
    const totals = [...byCurrency.entries()].map(([currency, amount]) => ({ currency, amount }));
    const first = totals[0] ?? { currency: "CNY", amount: "0" };
    return {
      reason,
      label: skipLabels[reason],
      entries,
      count: entries.length,
      amount: first.amount,
      currency: first.currency,
      totals,
      restorable: reason !== "duplicate" && reason !== "error",
    };
  });
}

export function bucketCounts(preview: PreviewRow[]): Record<UserBucket, number> {
  return {
    ready: preview.filter((entry) => bucketOf(entry) === "ready").length,
    attention: preview.filter((entry) => bucketOf(entry) === "attention").length,
    skipped: skippedEntries(preview).length,
  };
}
