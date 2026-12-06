import { describe, expect, it } from "vitest";
import { account, csvRow, HEADER } from "../test-fixtures";
import { parseStatement, parseStatementSync } from "../parsers";
import { mappingKey } from "./account-matching";
import { buildPreview, rowKey } from "./ledger";
import { classifyWalletSource } from "./wallet";

const accounts = [account(), account("fund", "SECURITIES")];
const options = { recognizeInvestments: true };

function alipay(description: string, direction = "不计收支") {
  return parseStatementSync(
    new TextEncoder().encode([HEADER, csvRow({ direction, description, method: "余额宝" })].join("\n")),
    "synthetic.csv",
  ).rows[0];
}

async function cmb(lines: string[]) {
  return (await parseStatement(
    new TextEncoder().encode(["记账日期,货币,交易金额,联机余额,交易摘要,对手信息", ...lines].join("\n")),
    "synthetic-bank.csv",
    { sourceAccount: "synthetic-card" },
  )).rows;
}

describe("钱包类白名单", () => {
  it.each([
    ["朝朝宝转出", "transfer"],
    ["朝朝宝转入", "transfer"],
    ["余额宝-单次转入", "transfer"],
    ["余额宝-自动转入", "transfer"],
    ["基金快速赎回", "transfer"],
    ["货基快赎", "transfer"],
    ["理财快赎", "transfer"],
    ["余额宝-某货币基金-收益发放", "income"],
  ])("%s 命中白名单 %s", (description, expected) => {
    expect(classifyWalletSource({ description, merchant: "", paymentMethod: "" })?.class).toBe(expected);
  });
  it.each(["申购 民生理财", "赎回 招银理财", "基金申购", "普通消费"])("%s 不属于钱包白名单", (description) => {
    expect(classifyWalletSource({ description, merchant: "", paymentMethod: "" })).toBeUndefined();
  });
  it("朝朝宝划转默认不入账、不是投资候选，可恢复为普通收支", async () => {
    const rows = await cmb(["2025-01-01,CNY,100.00,100.00,朝朝宝转出,虚构理财"]);
    const row = rows[0];
    expect(classifyWalletSource(row.source)?.rule).toBe("朝朝宝划转");
    const mappings = { [mappingKey(row.source)]: "cash" };
    const [entry] = buildPreview(rows, accounts, [], mappings, {}, [], options);
    expect(entry).toMatchObject({ status: "excluded", skip: "wallet" });
    expect(entry.reason).toContain("钱包内部划转");
    expect(entry.reason).toContain("朝朝宝划转");
    expect(entry.row.investmentCandidate).toBeFalsy();
    const restored = buildPreview(rows, accounts, [], mappings, { [rowKey(row)]: { excluded: false } }, [], options)[0];
    expect(restored.status).toBe("ready");
    expect(restored.create?.activityType).toBe("DEPOSIT");
  });
  it("余额宝收益发放记为收入，不再默认跳过", () => {
    const row = alipay("余额宝-某货币基金-收益发放");
    const [entry] = buildPreview([row], accounts, [], { 余额宝: "cash" }, {}, [], options);
    expect(entry).toMatchObject({ status: "ready", kind: "income" });
    expect(entry.create?.activityType).toBe("DEPOSIT");
  });
  it("余额宝转入转出仍是钱包划转，不进入需要确认", () => {
    const row = alipay("余额宝-自动转入");
    const [entry] = buildPreview([row], accounts, [], { 余额宝: "cash" }, {}, [], options);
    expect(entry).toMatchObject({ status: "excluded", skip: "wallet" });
  });
  it("非朝朝宝银行理财仍按投资处理，快赎之外的申购不被钱包吞掉", async () => {
    const rows = await cmb(["2025-01-01,CNY,-100.00,0.00,申购,民生理财有限责任公司"]);
    const mappings = { [mappingKey(rows[0].source)]: "cash" };
    const [off] = buildPreview(rows, accounts, [], mappings, {});
    expect(off.status).not.toBe("excluded");
    const [on] = buildPreview(rows, accounts, [], mappings, {}, [], options);
    expect(on.row.investmentCandidate).toBe(true);
  });
});
