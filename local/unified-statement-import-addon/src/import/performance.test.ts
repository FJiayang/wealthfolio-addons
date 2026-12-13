import { it, expect } from "vitest";
import { account, activity, csvRow, HEADER } from "../test-fixtures";
import { parseStatementSync } from "../parsers";
import { mappingKey } from "./account-matching";
import { previewEvaluator } from "./preview-cache";
import { indexHistoricalActivities, previewSignature, buildPreview, rowKey, type PreviewRow } from "./ledger";
import { investmentSignature, legKey } from "./investments";

function median(run: () => PreviewRow[]) {
  const samples = Array.from({ length: 5 }, () => {
    const t = performance.now();
    const result = run();
    const elapsed = performance.now() - t;
    expect(result.length).toBeGreaterThan(0);
    return Math.round(elapsed);
  });
  return samples.sort((a, b) => a - b)[2];
}
it.skipIf(!process.env.STATEMENT_BENCH)(
  "固定规模预览基准",
  () => {
    const accounts = [account(), account("fund", "SECURITIES")];
    const fund = parseStatementSync(
      new TextEncoder().encode(
        "date,symbol,quantity,activityType,unitPrice,currency,fee,tax,amount,account,comment\n2026-01-03,000032,10,BUY,9.9,CNY,1,0,100,fund,合成基金；用户买入；订单号：202601010001",
      ),
      "fund.csv",
    ).rows[0];
    const funds = Array.from({ length: 1200 }, (_, i) => {
      const r = structuredClone(fund);
      r.rowId = "fund" + i;
      r.source.recordId = r.source.investment!.orderId = String(202601010000 + i);
      return r;
    });
    const legs = fund.source.investment!.legs;
    const fundAssets = { [legKey(legs[0])]: { id: "asset-000032", symbol: "000032" } };
    const decisions = Object.fromEntries(
      funds.map((row) => [
        rowKey(row),
        { fundAssets, fundChecked: investmentSignature(legs, "fund", fundAssets) },
      ]),
    );
    const mapping = { [mappingKey(fund.source)]: "fund" };
    const history = buildPreview(funds, accounts, [], mapping, decisions).map((e, i) => ({
      ...activity(e.create!, String(i)),
      assetId: "asset-000032",
      quantity: "10",
      unitPrice: "9.9",
      fee: "1",
      tax: "0",
    }));
    const repeat = () => buildPreview(funds, accounts, history, mapping, decisions);
    expect(repeat().every((e) => e.status === "duplicate")).toBe(true);
    console.log("基金重导 ms", median(repeat));
    const template = parseStatementSync(new TextEncoder().encode([HEADER, csvRow()].join("\n")), "sample.csv")
      .rows[0];
    const records = Array.from({ length: 15000 }, (_, i) => ({
      ...template,
      rowId: String(i),
      source: {
        ...template.source,
        recordId: String(i),
        amount: String(1 + Math.floor(i / 2)),
        system: i % 2 ? "cmb" : i % 4 ? "alipay" : "wechat",
        paymentMethod: "招商银行(1234)",
      },
    }));
    const mappings = Object.fromEntries(records.slice(0, 4).map((r) => [mappingKey(r.source), "cash"]));
    const batch = records.slice(10000);
    const saved = buildPreview(records.slice(0, 10000), accounts, [], mappings, {}).map((e, i) =>
      activity(e.create!, String(i)),
    );
    const mixed = () => buildPreview(batch, accounts, saved, mappings, {});
    expect(mixed().filter((e) => e.association)).toHaveLength(5000);
    console.log("混合预览 ms", median(mixed));
    const fast = previewEvaluator(batch, accounts, saved, mappings, [], {
      history: indexHistoricalActivities(saved),
    });
    fast({});
    const change = { "10001": { excluded: true } };
    expect(
      previewSignature(fast(change)) ===
        previewSignature(buildPreview(batch, accounts, saved, mappings, change)),
    ).toBe(true);
    console.log(
      "增量编辑 ms",
      median(() => fast({ "10001": { excluded: true } })),
    );
    console.log(
      "单行编辑全算 ms",
      median(() => buildPreview(batch, accounts, saved, mappings, { "10001": { excluded: true } })),
    );
  },
  60000,
);
