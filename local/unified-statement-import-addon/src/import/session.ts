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
  updated?: number;
  categorized?: number;
  outcome: "changed" | "empty" | "success" | "partial" | "uncertain";
  preview: PreviewRow[];
  message: string;
  created: number;
  unconfirmed?: number;
}

// The confirmation view and the actual write must use the same mutations.
// 只提交 ready 行的新增；关联更新（updates）仅由已就绪关联/认领产生，始终全部保留，
// 避免当 preview[0] 为跳过/待确认行时丢失历史记录更新。
export function pendingMutations(preview: PreviewRow[]) {
  const ready = preview.filter((entry) => entry.status === "ready");
  const seenUpdateIds = new Set<string>();
  const updates = preview.flatMap((entry) =>
    (entry.updates ?? []).filter((update) => {
      if (seenUpdateIds.has(update.id)) return false;
      seenUpdateIds.add(update.id);
      return true;
    }),
  );
  return {
    creates: ready.flatMap((entry) => entry.creates ?? (entry.create ? [entry.create] : [])),
    updates,
  };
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
      const [accounts, activities] = await Promise.all([
        host.accounts.getAll(),
        host.activities.getAll(),
      ]);
      const preview = buildPreview(rows, accounts, activities, mappings, decisions, rules, { ...options, history: undefined });
      if (previewSignature(preview) !== previewSignature(reviewed))
        return {
          outcome: "changed",
          preview,
          created: 0,
          message: "已有账目或账户状态发生变化，预览已刷新，请重新确认。",
        };
      const { creates, updates } = pendingMutations(preview);
      const unconfirmed = preview.filter((entry) => entry.status === "error" || entry.status === "review").length;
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
      if (response.errors.length || response.created.length !== creates.length || response.updated.length !== updates.length)
        return {
          outcome: "partial",
          preview: refreshed,
          created: response.created.length,
          updated: response.updated.length,
          message: `保存未完整完成：已确认新增 ${response.created.length} 笔，错误 ${response.errors.length} 条。请核对刷新后的预览；已有账目不会被覆盖。`,
        };
      let categorized: number | undefined;
      if (host.spending && (response.created.length > 0 || response.updated.length > 0)) {
        try {
          if (await host.spending.isEnabled()) {
            // 若策略 A 为既有银行流水补全了三方商户/分类备注，允许重跑规则覆盖旧的规则分类（人工分类永远保留）。
            const enrichedExistingBank = updates.some((item) => item.comment !== undefined);
            categorized = await host.spending.rerunRules(!enrichedExistingBank);
          }
        } catch {
          // 自动分类为尽力而为，不影响已保存账目。
        }
      }
      return {
        outcome: "success",
        preview: refreshed,
        created: response.created.length,
        updated: response.updated.length,
        categorized,
        unconfirmed,
        message: `已新增 ${response.created.length} 笔${response.updated.length ? `，更新关联 ${response.updated.length} 笔` : ""}${categorized ? `，系统规则自动分类 ${categorized} 笔` : ""}。${unconfirmed ? `${unconfirmed} 笔待确认记录` : "重复、排除及未确认记录"}未提交，可返回预览继续处理。`,
      };
    } finally {
      busy = false;
    }
  };
}
