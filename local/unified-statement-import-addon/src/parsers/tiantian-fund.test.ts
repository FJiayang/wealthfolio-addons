import { describe, expect, it } from "vitest";
import { account } from "../test-fixtures";
import { buildPreview, rowKey } from "../import/ledger";
import { investmentSignature } from "../import/investments";
import { parseTiantianFundPages, isTiantianFundPdfText } from "./tiantian-fund";
import type { PdfPage, PdfWord } from "./pdf";

function lineWords(y: number, cols: [number, string][]): PdfWord[] {
  return cols.map(([x, text]) => ({ text, x, y, width: text.length * 8 }));
}

function syntheticPages(): PdfPage[] {
  const tradeHeader = lineWords(120, [
    [50, "确认日期"], [99, "基金代码"], [156, "基金简称"], [224, "业务类型"],
    [272, "确认状态"], [310, "确认份额"], [349, "确认金额"], [391, "手续费"],
    [436, "确认净值"], [499, "关联银行卡"],
  ]);
  const divHeader = lineWords(160, [
    [55, "确认日期"], [112, "基金代码"], [191, "基金简称"], [282, "分红方式"],
    [349, "分红金额"], [420, "分红再投份额"], [508, "确认净值"],
  ]);
  return [
    {
      number: 1,
      words: [
        ...lineWords(40, [[36, "天天基金对账单（2026年1月-2026年12月）"]]),
        ...lineWords(60, [[36, "历史持仓明细(截止至2026-12-12)"]]),
        ...lineWords(80, [[46, "000001"], [108, "虚构持仓基金"], [361, "100.00"]]),
        ...lineWords(100, [[36, "历史交易明细(2026-01-01~2026-12-12)"]]),
        ...tradeHeader,
        // Wrapped multi-line 业务类型 (超级转换份额 + 调增)
        ...lineWords(136, [[216, "超级转换份额"]]),
        ...lineWords(140, [
          [46, "2026-11-10"], [103, "004078"], [146, "虚构货币B"], [280, "成功"],
          [316, "66.21"], [355, "66.21"], [395, "0.00"], [440, "1.0000"], [489, "招商银行|1234"],
        ]),
        ...lineWords(144, [[232, "调增"]]),
        // 定时定额投资 (BUY)
        ...lineWords(160, [
          [46, "2026-10-20"], [103, "000218"], [140, "虚构黄金联接A"], [216, "定时定额投资"],
          [280, "成功"], [316, "15.39"], [355, "50.00"], [395, "0.03"], [440, "3.2472"], [489, "招商银行|1234"],
        ]),
        // Same-day duplicate 定时定额投资 -> should get distinct occurrence suffix
        ...lineWords(180, [
          [46, "2026-10-20"], [103, "000218"], [140, "虚构黄金联接A"], [216, "定时定额投资"],
          [280, "成功"], [316, "15.39"], [355, "50.00"], [395, "0.03"], [440, "3.2472"], [489, "招商银行|1234"],
        ]),
        // Wrapped multi-line fund name + 卖基金 (SELL)
        ...lineWords(196, [[136, "虚构商品(QDII-"]]),
        ...lineWords(200, [
          [46, "2026-10-29"], [103, "160216"], [228, "卖基金"], [280, "成功"],
          [312, "3538.44"], [351, "2108.93"], [393, "10.60"], [440, "0.5990"], [489, "招商银行|1234"],
        ]),
        ...lineWords(204, [[162, "LOF)A"]]),
        ...lineWords(780, [[495, "第1页"], [523, "/ 共2页"]]),
      ],
    },
    {
      number: 2,
      words: [
        // Continuation of trades without repeating header: 跨分账户份额转卡 -> softSkip
        ...lineWords(56, [[216, "跨分账户份额"]]),
        ...lineWords(60, [
          [46, "2026-09-09"], [103, "019172"], [142, "虚构指数A"], [280, "成功"],
          [312, "100.00"], [351, "150.00"], [395, "0.00"], [440, "1.5000"], [489, "招商银行|1234"],
        ]),
        ...lineWords(64, [[232, "转卡"]]),
        ...lineWords(140, [[36, "历史分红明细(2026-01-01~2026-12-12)"]]),
        ...divHeader,
        // 红利再投资 (DRIP)
        ...lineWords(180, [
          [51, "2026-11-23"], [116, "004078"], [173, "虚构货币B"], [278, "红利再投资"],
          [361, "--"], [436, "0.57"], [512, "1.0000"],
        ]),
        // 现金分红 (CASH dividend)
        ...lineWords(200, [
          [51, "2026-11-10"], [116, "003268"], [173, "虚构纯债A"], [282, "现金分红"],
          [353, "167.20"], [440, "--"], [512, "1.0674"],
        ]),
        ...lineWords(260, [[36, "友情提示:"]]),
        ...lineWords(280, [[439, "上海天天基金销售有限公司"]]),
        ...lineWords(780, [[495, "第2页"], [523, "/ 共2页"]]),
      ],
    },
  ];
}

describe("天天基金 PDF 解析器", () => {
  it("识别标题并提取交易、跨页续行、转换、跨卡跳过与两类分红", async () => {
    expect(isTiantianFundPdfText("天天基金对账单（2026年）")).toBe(true);
    const doc = await parseTiantianFundPages(syntheticPages(), "ttfund-synthetic.pdf", "f1");
    expect(doc.parserId).toBe("tiantian-fund");
    expect(doc.rows).toHaveLength(7);

    // 1. Wrapped 超级转换份额调增 -> BUY
    expect(doc.rows[0].source.investment?.purpose).toBe("超级转换份额调增");
    expect(doc.rows[0].source.investment?.legs[0]).toMatchObject({
      activityType: "BUY",
      code: "004078",
      amount: "66.21",
      quantity: "66.21",
    });

    // 2 & 3. Same-day duplicate 定时定额投资 -> distinct deterministic IDs
    expect(doc.rows[1].source.recordId).not.toBe(doc.rows[2].source.recordId);
    expect(doc.rows[2].source.recordId.endsWith(":2")).toBe(true);
    expect(doc.rows[1].source.investment?.legs[0]).toMatchObject({
      activityType: "BUY",
      code: "000218",
      amount: "50.00",
      quantity: "15.39",
      fee: "0.03",
    });

    // 4. Wrapped fund name + 卖基金 -> SELL
    expect(doc.rows[3].source.investment?.legs[0]).toMatchObject({
      activityType: "SELL",
      code: "160216",
      name: "虚构商品(QDII-LOF)A",
      amount: "2108.93",
      quantity: "3538.44",
      fee: "10.60",
    });

    // 5. 跨分账户份额转卡 -> softSkip
    expect(doc.rows[4]).toMatchObject({
      parseStatus: "softSkip",
      defaultExcluded: true,
    });

    // 6. 红利再投资 -> DIVIDEND DRIP with computed amount
    expect(doc.rows[5].source.investment?.legs[0]).toMatchObject({
      activityType: "DIVIDEND",
      subtype: "DRIP",
      code: "004078",
      quantity: "0.57",
      amount: "0.57",
    });

    // 7. 现金分红 -> DIVIDEND CASH
    expect(doc.rows[6].source.investment?.legs[0]).toMatchObject({
      activityType: "DIVIDEND",
      subtype: "CASH",
      code: "003268",
      amount: "167.20",
      quantity: "0",
    });
  });

  it("自动匹配同名天天基金证券账户，支持现金分红与红利再投预览", async () => {
    const doc = await parseTiantianFundPages(syntheticPages(), "ttfund-synthetic.pdf", "f1");
    const ttAccount = { ...account("tt-sec", "SECURITIES"), name: "天天基金" };
    const decisions = Object.fromEntries(
      doc.rows
        .filter((row) => row.source.investment?.legs.length)
        .map((row) => {
          const legs = row.source.investment!.legs;
          const assets = Object.fromEntries(
            legs.map((leg) => [
              `${leg.activityType}:${leg.code}`,
              { symbol: leg.code, name: leg.name, quoteMode: "MANUAL" as const, quoteCcy: "CNY", instrumentType: "EQUITY" },
            ]),
          );
          return [
            rowKey(row),
            { fundAssets: assets, fundChecked: investmentSignature(legs, ttAccount.id, assets) },
          ];
        }),
    );

    const preview = buildPreview(doc.rows, [ttAccount], [], {}, decisions, [], { recognizeInvestments: true });
    // 自动匹配到“天天基金”账户
    expect(preview[1].accountId).toBe(ttAccount.id);
    expect(preview[1].status).toBe("ready");
    expect(preview[4].status).toBe("excluded");
    // 红利再投资 -> DRIP with quantity
    expect(preview[5].status).toBe("ready");
    expect(preview[5].create).toMatchObject({ activityType: "DIVIDEND", subtype: "DRIP", quantity: "0.57", amount: "0.57" });
    // 现金分红 -> DIVIDEND without DRIP subtype and without quantity
    expect(preview[6].status).toBe("ready");
    expect(preview[6].create).toMatchObject({ activityType: "DIVIDEND", amount: "167.20" });
    expect(preview[6].create?.subtype).toBeUndefined();
    expect(preview[6].create?.quantity).toBeUndefined();
  });
});
