import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Activity, ActivityBulkMutationRequest } from "@wealthfolio/addon-sdk";
import { it } from "vitest";
import { parseStatement } from "./parsers";
import { cleanAmount } from "./parsers/decimal";
import { buildPreview, rowKey } from "./import/ledger";
import { mappingKey } from "./import/account-matching";
import { investmentCashKind, investmentSignature, investmentTreatment, isInvestmentCash, legKey } from "./import/investments";
import { createSubmitter } from "./import/session";
import { account, activity } from "./test-fixtures";

it.skipIf(!process.env.STATEMENT_TIANTIAN_PDF)("本地天天基金 PDF：自动识别、解析、模拟提交与重导", async () => {
  const path = process.env.STATEMENT_TIANTIAN_PDF!;
  const pdfRoot = dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
  const document = await parseStatement(new Uint8Array(readFileSync(path)), "local-tiantian.pdf", {
    password: process.env.STATEMENT_TIANTIAN_PASSWORD || undefined,
    assets: {
      getBlob: async (asset) => new Blob([readFileSync(join(pdfRoot, asset.replace(/^dist\/assets\/pdf\//, "")))]),
    },
  });
  assert(document.parserId === "tiantian-fund", "未自动识别为天天基金");
  assert(document.rows.length > 0, "未解析出明细");
  assert(document.rows.every((row) => !row.error), "包含解析错误");
  const ttAccount = { ...account("tt-sec", "SECURITIES"), name: "天天基金" };
  const accounts = [account(), ttAccount];
  const decisions = Object.fromEntries(
    document.rows
      .filter((row) => row.source.investment?.legs.length)
      .map((row) => {
        const legs = row.source.investment!.legs;
        const fundAssets = Object.fromEntries(
          legs.map((leg) => [legKey(leg), { id: "local-tt-" + leg.code, symbol: leg.code, quoteMode: "MANUAL" as const }]),
        );
        return [rowKey(row), { fundAssets, fundChecked: investmentSignature(legs, ttAccount.id, fundAssets) }];
      }),
  );
  const stored: Activity[] = [];
  const host = {
    accounts: { getAll: async () => accounts },
    activities: {
      getAll: async () => [...stored],
      saveMany: async ({ creates = [] }: ActivityBulkMutationRequest) => {
        const created = creates.map((create, index) => ({
          ...activity(create, `tt-${stored.length + index}`),
          assetId: create.asset?.id,
          quantity: create.quantity == null ? null : String(create.quantity),
          unitPrice: create.unitPrice == null ? null : String(create.unitPrice),
          fee: String(create.fee ?? "0"),
          tax: String(create.tax ?? "0"),
        }));
        stored.push(...created);
        return { created, updated: [], deleted: [], createdMappings: [], errors: [] };
      },
    },
  };
  const reviewed = buildPreview(document.rows, accounts, stored, {}, decisions, [], { recognizeInvestments: true });
  const bad = reviewed.filter((entry) => ["error", "review"].includes(entry.status));
  assert(bad.length === 0, `仍有未就绪行：${bad.map((e) => `${e.row.source.lineNumber}:${e.reason}`).join("；")}`);
  const submit = createSubmitter(host);
  const result = await submit(document.rows, {}, decisions, reviewed, [], { recognizeInvestments: true });
  assert(result.outcome === "success" && result.created > 0, "模拟保存失败");
  const repeated = buildPreview(document.rows, accounts, stored, {}, decisions, [], { recognizeInvestments: true });
  assert(repeated.every((entry) => entry.status === "duplicate" || entry.status === "excluded"), "重导未全部查重或跳过");
}, 30_000);

it.skipIf(!process.env.STATEMENT_COMPOSITE_PDF)("本地 PDF：余额链流水模拟导入及重导", async () => {
  const pdfRoot = dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
  const document = await parseStatement(new Uint8Array(readFileSync(process.env.STATEMENT_COMPOSITE_PDF!)), "local.pdf", {
    sourceAccount: "local-demo-source", assets: { getBlob: async (path) => new Blob([readFileSync(join(pdfRoot, path.replace(/^dist\/assets\/pdf\//, "")))]) },
  });
  const rows = document.rows.filter((row) => row.source.compositeBaseId && isInvestmentCash(row));
  assert(rows.length > 1, "样本没有可用余额链的投资资金流水");
  const accounts = [account(), account("fund", "SECURITIES")];
  const mappings = Object.fromEntries(rows.map((row) => [mappingKey(row.source), "cash"]));
  const decisions = Object.fromEntries(rows.map((row) => [rowKey(row), { investmentTreatment: "transfer" as const, investmentAccountId: "fund", confirmed: true }]));
  const options = { recognizeInvestments: true };
  const before = buildPreview(rows, accounts, [], mappings, decisions, [], options);
  assert(before.every((entry) => entry.status === "ready" && entry.creates?.length === 2), "资金流水未形成独立的双边转账");
  const stored: Activity[] = [];
  const host = { accounts: { getAll: async () => accounts }, activities: { getAll: async () => stored,
    saveMany: async ({ creates = [] }: ActivityBulkMutationRequest) => {
      const created = creates.map((create, index) => ({ ...activity(create, `demo-${index}`), sourceGroupId: create.sourceGroupId }));
      stored.push(...created);
      return { created, updated: [], deleted: [], createdMappings: [], errors: [] };
    } } };
  const result = await createSubmitter(host)(rows, mappings, decisions, before, [], options);
  assert(result.outcome === "success" && result.created === rows.length * 2, "模拟保存未完成");
  assert(buildPreview(rows, accounts, stored, mappings, decisions, [], options).every((entry) => entry.status === "duplicate"), "重导未全部查重");
}, 30_000);

it.skipIf(!process.env.STATEMENT_CMB_PDF)("本地招商 PDF：朝朝宝资金方向及双边活动", async () => {
  const path = process.env.STATEMENT_CMB_PDF!;
  const pdfRoot = dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
  const document = await parseStatement(new Uint8Array(readFileSync(path)), "local-cmb.pdf", {
    sourceAccount: "local-demo-source", assets: {
      getBlob: async (asset) => new Blob([readFileSync(join(pdfRoot, asset.replace(/^dist\/assets\/pdf\//, "")))]),
    },
  });
  const rows = document.rows.filter((row) => /朝朝宝\s*转出/.test(row.source.description));
  assert(rows.length > 0, "样本中未找到朝朝宝转出流水");
  for (const row of rows) {
    assert(isInvestmentCash(row), "朝朝宝转出应识别为投资资金候选");
    assert(investmentTreatment(row, {}) === "transfer", "朝朝宝转出应建议投资资金转账");
    assert(investmentCashKind(row) === "transferIn", "朝朝宝转出应作为银行卡转入");
    const choices = { [rowKey(row)]: { confirmed: true, investmentAccountId: "fund" } };
    const preview = buildPreview([row], [account(), account("fund", "SECURITIES")], [],
      { [mappingKey(row.source)]: "cash" }, choices, [], { recognizeInvestments: true })[0];
    assert(preview.status === "ready", "朝朝宝资金流水未就绪");
    assert(preview.creates?.length === 2 && preview.creates[0].activityType === "TRANSFER_IN" &&
      preview.creates[1].activityType === "TRANSFER_OUT", "朝朝宝转出双边方向不正确");
  }
});

// Real statements and expectations stay local; never snapshot their contents.
it.skipIf(process.env.STATEMENT_DEMO_TESTS !== "1")("本地真实流水：解析、模拟提交与重复导入", async () => {
  const directory = process.env.STATEMENT_DEMO_DIRECTORY ?? fileURLToPath(new URL("../../../docs/demo/", import.meta.url));
  const files = readdirSync(directory).filter((name) => /支付宝|招商|微信/.test(name) && /\.(pdf|csv|xlsx?)$/i.test(name));
  assert(files.some((name) => /招商.*\.pdf$/i.test(name)), "缺少本地招商 PDF");
  assert(files.some((name) => /微信.*\.xlsx$/i.test(name)), "缺少本地微信 XLSX");
  const pdfRoot = dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
  for (const name of files) {
    const path = join(directory, name);
    const bytes = new Uint8Array(readFileSync(path));
    const document = await parseStatement(bytes, name, { sourceAccount: "local-demo-source", assets: {
      getBlob: async (path) => new Blob([readFileSync(join(pdfRoot, path.replace(/^dist\/assets\/pdf\//, "")))]),
    } });
    assert(document.rows.length > 0, "未解析出明细");
    assert(document.rows.every((row) => !row.error), "真实流水包含解析错误");
    if (/\.pdf$/i.test(name)) {
      const text = execFileSync("pdftotext", ["-layout", path, "-"], { encoding: "utf8" });
      const reference = [...text.matchAll(/^(\d{4}-\d{2}-\d{2})\s+([A-Z]{3})\s+([+-]?[\d,]+\.\d{2})\s+([\d,]+\.\d{2})/gm)];
      assert(reference.length > 0 && reference.length === document.rows.length, "PDF 明细笔数与独立文字提取不一致");
      document.rows.forEach(({ source }, index) => {
        assert(source.originalTime === reference[index][1], "PDF 交易日期不一致");
        assert(source.currency === reference[index][2], "PDF 币种不一致");
        assert(source.signedAmount === cleanAmount(reference[index][3]), "PDF 交易金额不一致");
        assert(source.balance === cleanAmount(reference[index][4]), "PDF 余额不一致");
        assert(source.pageNumber && source.sourceAccount && source.recordId, "PDF 缺少页码或稳定来源身份");
      });
      // Check complete text independently of PDF.js, including tightly packed multiline rows.
      const compact = (value: string) => value.normalize("NFKC").replace(/\s/g, "");
      let index = 0;
      for (const page of text.split("\f")) {
        const header = page.split("\n").find((line) => line.includes("交易摘要") && line.includes("对手信息"));
        if (!header) continue;
        const descriptionStart = header.indexOf("交易摘要") - 2;
        const merchantStart = header.indexOf("对手信息") - 2;
        for (const block of page.split(/\n\s*\n/).filter((block) => /^\d{4}-\d{2}-\d{2}\s+[A-Z]{3}\s/m.test(block))) {
          const lines = block.split("\n");
          const dates = lines.flatMap((line, index) => /^\d{4}-\d{2}-\d{2}\s+[A-Z]{3}\s/.test(line) ? [index] : []);
          dates.forEach((date, row) => {
            const start = row ? Math.floor((dates[row - 1] + date) / 2) + 1 : 0;
            const end = row + 1 < dates.length ? Math.floor((date + dates[row + 1]) / 2) + 1 : lines.length;
            const text = lines.slice(start, end);
            const source = document.rows[index++].source;
            assert(compact(source.description) === compact(text.map((line) => line.slice(descriptionStart, merchantStart)).join("")), `PDF 第 ${index} 笔完整交易摘要不一致`);
            assert(compact(source.merchant) === compact(text.map((line) => line.slice(merchantStart)).join("")), `PDF 第 ${index} 笔完整对手信息不一致`);
          });
        }
      }
      assert(index === document.rows.length, "PDF 完整字段核对笔数不一致");
    }
    const accounts = [account(), account("fund", "SECURITIES")];
    const mappings = Object.fromEntries(document.rows.map((row) => [mappingKey(row.source), row.source.investment ? "fund" : "cash"]));
    const decisions = Object.fromEntries(document.rows.map((row) => {
      const legs = row.source.investment?.legs;
      const fundAssets = legs ? Object.fromEntries(legs.map((leg) => [legKey(leg), { id: "local-demo-" + leg.code, symbol: leg.code, quoteMode: "MANUAL" as const }])) : undefined;
      return [rowKey(row), { confirmed: true, investmentAccountId: "fund",
        ...(legs ? { fundAssets, fundChecked: investmentSignature(legs, "fund", fundAssets) } : {}),
        ...(!row.kind || row.identityReason || (isInvestmentCash(row) && !investmentTreatment(row, {})) ? { excluded: true } : {}),
      }];
    }));
    const stored: Activity[] = [];
    const host = {
      accounts: { getAll: async () => accounts },
      activities: { getAll: async () => [...stored], saveMany: async ({ creates = [], updates = [] }: ActivityBulkMutationRequest) => {
        const created = creates.map((create, index) => ({ ...activity(create, `local-demo-${stored.length + index}`),
          assetId: create.asset?.id, quantity: create.quantity == null ? null : String(create.quantity),
          unitPrice: create.unitPrice == null ? null : String(create.unitPrice), fee: String(create.fee ?? "0"), tax: String(create.tax ?? "0"),
          sourceGroupId: create.sourceGroupId,
        }));
        stored.push(...created);
        assert(updates.length === 0, "独立文件不应修改其他来源");
        return { created, updated: [], deleted: [], createdMappings: [], errors: [] };
      } },
    };
    const options = { recognizeInvestments: true };
    const reviewed = buildPreview(document.rows, accounts, stored, mappings, decisions, [], options);
    assert(reviewed.every((entry) => !["error", "review"].includes(entry.status)), "真实流水审核未通过");
    assert(reviewed.some((entry) => entry.status === "ready"), "真实流水没有可模拟导入的明细");
    const submit = createSubmitter(host);
    assert((await submit(document.rows, mappings, decisions, reviewed, [], options)).outcome === "success", "真实流水模拟保存失败");
    const repeated = buildPreview(document.rows, accounts, stored, mappings, decisions, [], options);
    assert((await submit(document.rows, mappings, decisions, repeated, [], options)).outcome === "empty", "重复导入再次写入了账目");
  }
});
