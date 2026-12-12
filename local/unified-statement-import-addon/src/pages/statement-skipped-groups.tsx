import {
  Badge,
  Button,
  useAmountFormatting,
  useNumberFormatting,
} from "@wealthfolio/ui";
import { groupSkipped, type SkippedReason } from "../import/buckets";
import { rowKey, type PreviewRow } from "../import/ledger";
import { StatementMappingDetails } from "./statement-mapping-details";

// 未导入清单：任何不导入的记录都在这里可见、可解释、可恢复（P0-3）。
export function StatementSkippedGroups({
  preview,
  accounts,
  busy,
  excludedSheets = 0,
  onRestore,
  onEnableInvestments,
}: {
  preview: PreviewRow[];
  accounts: { value: string; label: string }[];
  busy?: boolean;
  // 未勾选工作表排除的行数（这些行没有进入预览，仅计数展示）。
  excludedSheets?: number;
  onRestore(reason: SkippedReason, entries: PreviewRow[]): void;
  onEnableInvestments?: () => void;
}) {
  const { formatAmount } = useAmountFormatting();
  const { formatDecimal } = useNumberFormatting();
  const n = (value: number) => formatDecimal(value, { maximumFractionDigits: 0 });
  const groups = groupSkipped(preview);
  if (!groups.length && !excludedSheets) return null;
  return (
    <div className="space-y-3" aria-label="未导入清单">
      <h4 className="text-muted-foreground text-xs font-medium tracking-wider">
        未导入 · {n(groups.reduce((sum, group) => sum + group.count, 0) + excludedSheets)} 笔（不会写入）
      </h4>
      {groups.map((group) => (
        <div key={group.reason} className="rounded-lg border p-3">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary">{group.label}</Badge>
            <span className="text-sm">
              {n(group.count)} 笔 ·{" "}
              {group.totals
                .map((total) => `${formatAmount(total.amount, total.currency, false)} ${total.currency}`)
                .join(" + ")}
            </span>
            {group.reason === "investment-off" && onEnableInvestments && (
              <Button
                size="sm"
                disabled={busy}
                onClick={onEnableInvestments}
              >
                开启投资识别
              </Button>
            )}
            {group.restorable && (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => onRestore(group.reason, group.entries)}
              >
                {group.reason === "investment-off" ? "按普通收支恢复本组" : "恢复导入本组"}
              </Button>
            )}
          </div>
          {group.reason === "investment-off" && (
            <p className="text-muted-foreground mt-2 text-sm">
              检测到基金、理财或证券相关流水，为避免误计入普通消费默认未导入。点击“开启投资识别”可立即按投资资金转账处理，无需重新上传文件；若确为普通消费，可恢复并核对确认。
            </p>
          )}
          {group.reason === "closed" && (
            <p className="text-muted-foreground mt-2 text-sm">
              账单显示交易已关闭或已撤销。恢复后需逐笔核对确认，核实无误才会导入。
            </p>
          )}
          {group.reason === "wallet" && (
            <p className="text-muted-foreground mt-2 text-sm">
              朝朝宝、余额宝及货币基金快赎属于钱包内部划转，默认不录入投资资产；确需入账可恢复。
            </p>
          )}
          {group.reason === "duplicate" && (
            <p className="text-muted-foreground mt-2 text-sm">已有相同来源记录，保留现有账目，不重复导入。</p>
          )}
          <StatementMappingDetails
            entries={group.entries}
            label={group.label}
            open={false}
            accounts={accounts}
          />
        </div>
      ))}
      {excludedSheets > 0 && (
        <p className="text-muted-foreground text-sm">
          另有 {n(excludedSheets)} 行来自未勾选的工作表；在上传步骤勾选对应工作表即可纳入。
        </p>
      )}
    </div>
  );
}

export function restoreSkippedEntries(
  reason: SkippedReason,
  entries: PreviewRow[],
): Record<string, { excluded: boolean; includeRebalance?: boolean }> {
  if (reason === "duplicate" || reason === "error") return {};
  // 调仓行不是"默认排除"，需要显式的导入意图，而不是取消排除。
  if (reason === "rebalance")
    return Object.fromEntries(
      entries.map((entry) => [rowKey(entry.row), { excluded: false, includeRebalance: true }]),
    );
  return Object.fromEntries(
    entries.map((entry) => [rowKey(entry.row), { excluded: false }]),
  );
}
