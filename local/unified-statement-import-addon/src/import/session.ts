import type {
  Account,
  ActivityBulkMutationRequest,
  ActivityBulkMutationResult,
} from "@wealthfolio/addon-sdk";
import type { StatementRow } from "../parsers/types";
import type { ImportRule } from "./rules";
import type { ImportOptions } from "./investments";
import {
  buildPreview,
  sourceKey,
  previewSignature,
  type Decisions,
  type ExistingActivity,
  type Mappings,
  type PreviewRow,
} from "./ledger";

export interface ImportHost {
  accounts: { getAll(): Promise<Account[]> };
  activities: {
    getAll(): Promise<ExistingActivity[]>;
    saveMany(request: ActivityBulkMutationRequest): Promise<ActivityBulkMutationResult>;
  };
  spending?: {
    isEnabled(): Promise<boolean>;
    rerunRules(onlyUncategorized?: boolean): Promise<number>;
  };
}
export interface Submission {
  classification?: "disabled" | "success" | "failed";
  enriched?: boolean;
  linked?: number;
  skipped?: number;
  updated?: number;
  categorized?: number;
  outcome: "changed" | "empty" | "success" | "partial" | "uncertain";
  preview: PreviewRow[];
  message: string;
  created: number;
  unconfirmed?: number;
}

export type BookingPlan = Required<Pick<ActivityBulkMutationRequest, "creates" | "updates">>;
export function pendingMutations(preview: PreviewRow[]): BookingPlan {
  const ready = preview.filter((e) => e.status === "ready");
  const updates = new Map<string, BookingPlan["updates"][number]>();
  for (const entry of ready)
    for (const patch of entry.updates ?? []) {
      const previous = updates.get(patch.id);
      if (previous) {
        for (const key of Object.keys(previous) as (keyof typeof previous)[]) {
          if (patch[key] !== undefined && JSON.stringify(previous[key]) !== JSON.stringify(patch[key]))
            throw new Error("同一历史活动有冲突的变更，请重新核对。");
        }
      }
      updates.set(patch.id, { ...previous, ...patch });
    }
  return {
    creates: ready.flatMap((e) => e.creates ?? (e.create ? [e.create] : [])),
    updates: [...updates.values()],
  };
}

export async function classify(spending: ImportHost["spending"]) {
  try {
    if (!spending || !(await spending.isEnabled())) return { classification: "disabled" as const };
    return { classification: "success" as const, categorized: await spending.rerunRules(true) };
  } catch {
    return { classification: "failed" as const };
  }
}

export function createSubmitter(host: ImportHost) {
  let busy = false;
  return async (
    rows: StatementRow[],
    mappings: Mappings,
    decisions: Decisions,
    reviewed: PreviewRow[],
    rules: ImportRule[] = [],
    options: ImportOptions = {},
  ): Promise<Submission> => {
    if (busy) throw new Error("正在提交，请勿重复操作。");
    busy = true;
    try {
      const [accounts, activities] = await Promise.all([host.accounts.getAll(), host.activities.getAll()]);
      const preview = buildPreview(rows, accounts, activities, mappings, decisions, rules, {
        ...options,
        history: undefined,
      });
      if (previewSignature(preview) !== previewSignature(reviewed))
        return {
          outcome: "changed",
          preview,
          created: 0,
          message: "已有账目或账户状态发生变化，预览已刷新，请重新确认。",
        };
      const { creates, updates } = pendingMutations(preview);
      const unconfirmed = preview.filter(
        (entry) => entry.status === "error" || entry.status === "review",
      ).length;
      if (!creates.length && !updates.length)
        return { outcome: "empty", preview, created: 0, message: "没有可导入的记录。" };
      let response: ActivityBulkMutationResult;
      try {
        response = await host.activities.saveMany({ creates, ...(updates.length ? { updates } : {}) });
      } catch {
        // Never retry a write before recovering its result from persisted source identities.
        const recovered = buildPreview(
          rows,
          accounts,
          await host.activities.getAll(),
          mappings,
          decisions,
          rules,
          { ...options, history: undefined },
        );
        return {
          outcome: "uncertain",
          unconfirmed: creates.length + updates.length,
          preview: recovered,
          created: 0,
          message: "提交未收到成功响应，已重新读取来源记录。请核对重复及待导入行，再决定是否重试。",
        };
      }
      const refreshed = buildPreview(
        rows,
        accounts,
        await host.activities.getAll(),
        mappings,
        decisions,
        rules,
        { ...options, history: undefined },
      );
      if (
        response.errors.length ||
        response.created.length !== creates.length ||
        response.updated.length !== updates.length
      )
        return {
          outcome: "partial",
          preview: refreshed,
          created: response.created.length,
          updated: response.updated.length,
          message: `保存未完整完成：已确认新增 ${response.created.length} 笔，错误 ${response.errors.length} 条。请核对刷新后的预览；已有账目不会被覆盖。`,
        };
      const classification = await classify(host.spending);
      const linked = new Set<string>();
      for (const entry of preview)
        if (entry.status === "ready") {
          const key = sourceKey(entry.row.source);
          if (entry.association) linked.add(JSON.stringify([key, entry.association.peerSourceKey].sort()));
          if (entry.matchedSource) linked.add(JSON.stringify([key, entry.matchedSource].sort()));
          if (entry.investmentLink?.peerKey)
            linked.add(
              "trade:" +
                (entry.investmentLink.role === "funding"
                  ? entry.investmentLink.peerKey
                  : JSON.stringify([
                      key,
                      (entry.create?.metadata as Record<string, { booking: { component: string } }>)
                        ?.unifiedStatementImport?.booking.component,
                    ])),
            );
        }
      return {
        outcome: "success",
        preview: refreshed,
        created: response.created.length,
        updated: response.updated.length,
        ...classification,
        enriched: updates.some((u) => u.comment !== undefined),
        linked: linked.size,
        skipped: preview.filter((e) => e.status === "duplicate" || e.status === "excluded").length,
        unconfirmed,
        message: `已新增 ${response.created.length} 笔${response.updated.length ? `，更新关联 ${response.updated.length} 笔` : ""}。${unconfirmed ? `${unconfirmed} 笔待确认记录` : "重复、排除及未确认记录"}未提交，可返回预览继续处理。`,
      };
    } finally {
      busy = false;
    }
  };
}
