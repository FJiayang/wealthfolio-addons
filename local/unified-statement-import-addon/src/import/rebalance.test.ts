import { describe, expect, it } from "vitest";
import { parseStatementSync } from "../parsers";
import { account } from "../test-fixtures";
import { groupSkipped } from "./buckets";
import { buildPreview, rowKey } from "./ledger";
import { restoreSkippedEntries } from "../pages/statement-skipped-groups";

const accounts = [account("fund", "SECURITIES")];

function rebalanceRow() {
  const csv = ["date,symbol,quantity,activityType,unitPrice,currency,fee,tax,amount,account,comment",
    "2026-01-03,000032,10,BUY,9.9,CNY,1,0,100,fund,合成货币基金；调仓；订单号：202601010009"].join("\n");
  const row = parseStatementSync(new TextEncoder().encode(csv), "synthetic-rebalance.csv").rows[0];
  row.rowId = "rebalance-1";
  return row;
}

describe("投顾调仓（D14）", () => {
  it("调仓订单默认跳过，进入未导入分组且不参与资金匹配", () => {
    const row = rebalanceRow();
    expect(row.source.investment?.purpose).toBe("调仓");
    const preview = buildPreview([row], accounts, [], { fund: "fund" }, {}, [], { recognizeInvestments: true });
    expect(preview[0]).toMatchObject({ status: "excluded", skip: "rebalance" });
    expect(preview[0].reason).toContain("投顾调仓");
    expect(preview[0].creates).toBeUndefined();
    const [group] = groupSkipped(preview);
    expect(group).toMatchObject({ reason: "rebalance", count: 1, restorable: true });
  });
  it("用户在未导入清单恢复后才进入资产核对流程", () => {
    const row = rebalanceRow();
    const decisions = restoreSkippedEntries("rebalance", buildPreview([row], accounts, [], { fund: "fund" }, {}, [], { recognizeInvestments: true }));
    expect(decisions[rowKey(row)]).toEqual({ excluded: false, includeRebalance: true });
    const preview = buildPreview([row], accounts, [], { fund: "fund" }, decisions, [], { recognizeInvestments: true });
    // 恢复后仍需基金资产识别，不直接放行。
    expect(preview[0].status).toBe("review");
    expect(preview[0].reason).toContain("基金资产");
  });
  it("普通买入不受调仓规则影响", () => {
    const row = rebalanceRow();
    row.source.investment!.purpose = "用户买入";
    const preview = buildPreview([row], accounts, [], { fund: "fund" }, {}, [], { recognizeInvestments: true });
    expect(preview[0].status).toBe("review");
    expect(preview[0].skip).toBeUndefined();
  });
});
