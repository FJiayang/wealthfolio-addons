import { describe, expect, it } from "vitest";
import { parseStatementSync } from "../parsers";
import { account, csvRow, HEADER } from "../test-fixtures";
import { bucketCounts, bucketOf, groupSkipped, skipLabels, skippedEntries } from "./buckets";
import { buildPreview } from "./ledger";

const cash = account();
const mapping = { 账户余额: "cash" };
const rows = (...lines: string[]) =>
  parseStatementSync(new TextEncoder().encode([HEADER, ...lines].join("\n")), "fictional.csv").rows;

describe("用户层三桶模型", () => {
  it("未导入各原因分组之和等于总行数减将导入与待确认行数", () => {
    const parsed = rows(
      csvRow({ id: "ok-1" }),
      csvRow({ id: "ok-2", status: "未知状态" }),
      csvRow({ id: "closed", status: "交易关闭" }),
      csvRow({ id: "neutral", direction: "不计收支", method: "因公付" }),
    );
    const preview = buildPreview(parsed, [cash], [], mapping, {});
    const counts = bucketCounts(preview);
    expect(counts.ready + counts.attention + counts.skipped).toBe(parsed.length);
    expect(counts.ready).toBe(1);
    expect(counts.attention).toBe(1);
    expect(counts.skipped).toBe(2);
    const groups = groupSkipped(preview);
    expect(groups.reduce((sum, group) => sum + group.count, 0)).toBe(counts.skipped);
    expect(groups.map((group) => group.reason).sort()).toEqual(["closed", "neutral"]);
  });
  it("重复记录归入未导入且不可恢复", () => {
    const parsed = rows(csvRow(), csvRow());
    const preview = buildPreview(parsed, [cash], [], mapping, {});
    const groups = groupSkipped(preview);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ reason: "duplicate", label: skipLabels.duplicate, count: 1, restorable: false });
    expect(groups[0].amount).toBe("12.30");
  });
  it("规则忽略与人工排除分组可恢复", () => {
    const parsed = rows(csvRow({ id: "rule" }), csvRow({ id: "manual" }));
    const preview = buildPreview(parsed, [cash], [], mapping, { 3: { excluded: true } }, [
      { id: "r1", name: "忽略测试商户", enabled: true, priority: 1, matchMode: "any",
        conditions: [{ field: "merchant", operator: "contains", value: "虚构商户" }], ignore: true },
    ]);
    const groups = groupSkipped(preview);
    expect(groups.map((group) => group.reason).sort()).toEqual(["rule", "user"]);
    expect(groups[0].restorable).toBe(true);
    expect(bucketOf(preview[0])).toBe("skipped");
  });
  it("可修复的金额格式错误属于需要确认，解析致命错误属于未导入", () => {
    const parsed = rows(csvRow());
    const [fixable] = buildPreview(parsed, [cash], [], mapping, { 2: { amount: "bad" } });
    expect(bucketOf(fixable)).toBe("attention");
    parsed[0].error = "金额格式不正确";
    parsed[0].parseStatus = "fatal";
    const [fatal] = buildPreview(parsed, [cash], [], mapping, {});
    expect(bucketOf(fatal)).toBe("skipped");
    expect(skippedEntries([fatal])).toHaveLength(1);
  });

  it("多币种未导入分组按币种分别汇总，不直接混加不同币种金额", () => {
    const parsed = rows(
      csvRow({ id: "cny-1", amount: "100.00", status: "交易关闭" }),
      csvRow({ id: "usd-1", amount: "20.00", status: "交易关闭" }),
    );
    parsed[1].source.currency = "USD";
    const preview = buildPreview(parsed, [cash], [], mapping, {});
    const groups = groupSkipped(preview);
    expect(groups).toHaveLength(1);
    expect(groups[0].totals).toEqual([
      { currency: "CNY", amount: "100.00" },
      { currency: "USD", amount: "20.00" },
    ]);
  });
});
