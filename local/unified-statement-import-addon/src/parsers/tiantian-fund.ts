import Decimal from "decimal.js";
import type { DraftLeg } from "../ant-fund/import-model";
import { openPdf, type PdfPage, type PdfWord } from "./pdf";
import type { CsvRecord, StatementDocument, StatementParser, StatementRow } from "./types";
import type { ParseOptions } from "./index";

const TRADE_HEADERS = ["确认日期", "基金代码", "基金简称", "业务类型", "确认状态", "确认份额", "确认金额", "手续费", "确认净值", "关联银行卡"] as const;
const DIVIDEND_HEADERS = ["确认日期", "基金代码", "基金简称", "分红方式", "分红金额", "分红再投份额", "确认净值"] as const;

const compact = (text: string) => text.normalize("NFKC").replace(/\s/g, "");
const isDate = (text: string) => /^\d{4}-\d{2}-\d{2}$/.test(text.trim());
const cleanNum = (text: string) => {
  const s = text.normalize("NFKC").replace(/[,，\s]/g, "");
  return /^\d+(?:\.\d+)?$/.test(s) ? s : "";
};

interface Layout {
  columns: { name: string; x: number; width: number }[];
  boundaries: number[];
  bottom: number;
}

function groupLines(words: PdfWord[]) {
  const result: { y: number; words: PdfWord[] }[] = [];
  for (const word of [...words].sort((a, b) => a.y - b.y || a.x - b.x)) {
    const last = result.at(-1);
    if (last && Math.abs(last.y - word.y) < 3) last.words.push(word);
    else result.push({ y: word.y, words: [word] });
  }
  return result.map((line) => ({ ...line, words: line.words.sort((a, b) => a.x - b.x) }));
}

function detectLayout(words: PdfWord[], expected: readonly string[]): Layout | undefined {
  const matched = expected.map((name) => {
    const word = words.find((item) => compact(item.text) === name);
    return word ? { name, x: word.x, width: word.width, y: word.y } : undefined;
  });
  if (matched.some((item) => !item)) return undefined;
  const sorted = (matched as { name: string; x: number; width: number; y: number }[]).sort((a, b) => a.x - b.x);
  const boundaries = sorted.map((col, i) =>
    i === 0 ? 0 : (sorted[i - 1].x + sorted[i - 1].width + col.x) / 2,
  );
  return {
    columns: sorted.map(({ name, x, width }) => ({ name, x, width })),
    boundaries,
    bottom: Math.max(...sorted.map((col) => col.y)),
  };
}

function splitCells(words: PdfWord[], layout: Layout): string[] {
  const cells = layout.columns.map(() => "");
  for (const word of words) {
    const center = word.x + word.width / 2;
    let index = layout.boundaries.length - 1;
    while (index > 0 && center < layout.boundaries[index]) index--;
    cells[index] += word.text.trim();
  }
  return cells;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function isTiantianFundPdfText(text: string): boolean {
  const normalized = compact(text);
  return normalized.includes("天天基金对账单") || normalized.includes("上海天天基金销售有限公司");
}

function mapTradeActivity(purpose: string): { activityType?: DraftLeg["activityType"]; skip?: boolean } {
  if (/跨分账户份额转卡|份额转卡/.test(purpose)) return { skip: true };
  if (/买基金|定时定额|定投|申购|认购|转换-?转入|转换份额调增|转入/.test(purpose)) return { activityType: "BUY" };
  if (/卖基金|赎回|转换-?转出|转出/.test(purpose)) return { activityType: "SELL" };
  return {};
}

function validNavForLeg(amount: string, quantity: string, fee: string, nav: string, activityType: DraftLeg["activityType"]): string | undefined {
  if (!nav || !amount || !quantity) return undefined;
  try {
    const a = new Decimal(amount), q = new Decimal(quantity), f = new Decimal(fee || "0"), p = new Decimal(nav);
    if (!a.gt(0) || !q.gt(0) || !p.gt(0)) return undefined;
    const gross = activityType === "BUY" ? a.minus(f) : activityType === "SELL" ? a.plus(f) : a;
    if (!gross.gt(0)) return undefined;
    return p.mul(q).minus(gross).abs().lte("0.02") ? nav : undefined;
  } catch {
    return undefined;
  }
}

export async function parseTiantianFundPages(
  pages: PdfPage[],
  fileName: string,
  fileId: string,
): Promise<StatementDocument> {
  const allText = pages.flatMap((page) => page.words.map((word) => word.text)).join(" ");
  if (!isTiantianFundPdfText(allText)) throw new Error("未识别到天天基金对账单格式，请核对文件。");

  type Section = "" | "holdings" | "advisor-holdings" | "trades" | "advisor-trades" | "dividends" | "footer";
  let section: Section = "";
  let tradeLayout: Layout | undefined;
  let dividendLayout: Layout | undefined;

  const extracted: {
    section: "trades" | "dividends";
    cells: string[];
    pageNumber: number;
    lineNumber: number;
  }[] = [];
  const rawRecords: CsvRecord[] = [{ lineNumber: 0, cells: [...TRADE_HEADERS] }];
  let serial = 1;

  for (const page of pages) {
    const pageLines = groupLines(page.words);
    // Walk lines on this page to split by section transitions.
    const segments: { section: Section; layout?: Layout; lines: typeof pageLines }[] = [];
    let currentLines: typeof pageLines = [];
    const flushSegment = () => {
      if (currentLines.length && (section === "trades" || section === "dividends")) {
        const layout = section === "trades" ? tradeLayout : dividendLayout;
        if (layout) segments.push({ section, layout, lines: currentLines });
      }
      currentLines = [];
    };

    for (const line of pageLines) {
      const text = compact(line.words.map((word) => word.text).join(""));
      if (/^第\d+页\/共\d+页$/.test(text) || /^提示[:：]/.test(text)) continue;
      if (text.startsWith("历史持仓明细")) { flushSegment(); section = "holdings"; continue; }
      if (text.startsWith("历史投顾持仓明细")) { flushSegment(); section = "advisor-holdings"; continue; }
      if (text.startsWith("历史交易明细")) { flushSegment(); section = "trades"; continue; }
      if (text.startsWith("历史投顾交易明细")) { flushSegment(); section = "advisor-trades"; continue; }
      if (text.startsWith("历史分红明细")) { flushSegment(); section = "dividends"; continue; }
      if (text.startsWith("友情提示") || text.includes("上海天天基金销售有限公司")) {
        flushSegment(); section = "footer"; continue;
      }

      if (section === "trades") {
        const detected = detectLayout(line.words, TRADE_HEADERS);
        if (detected) { tradeLayout = detected; continue; }
        if (tradeLayout) currentLines.push(line);
      } else if (section === "dividends") {
        const detected = detectLayout(line.words, DIVIDEND_HEADERS);
        if (detected) { dividendLayout = detected; continue; }
        if (dividendLayout) currentLines.push(line);
      }
    }
    flushSegment();

    for (const seg of segments) {
      const layout = seg.layout!;
      const anchors: { y: number; index: number }[] = [];
      for (let i = 0; i < seg.lines.length; i++) {
        const cells = splitCells(seg.lines[i].words, layout);
        if (isDate(cells[0]) && /^\d{6}$/.test(cells[1])) {
          anchors.push({ y: seg.lines[i].y, index: i });
        }
      }
      if (!anchors.length) continue;
      const buckets: string[][] = anchors.map(() => layout.columns.map(() => ""));
      for (const line of seg.lines) {
        if (line.y < anchors[0].y - 14 || line.y > anchors.at(-1)!.y + 14) continue;
        let nearest = 0;
        for (let k = 1; k < anchors.length; k++) {
          if (Math.abs(anchors[k].y - line.y) < Math.abs(anchors[nearest].y - line.y)) nearest = k;
        }
        const cells = splitCells(line.words, layout);
        cells.forEach((cell, colIndex) => {
          if (cell) buckets[nearest][colIndex] += cell;
        });
      }
      for (const cells of buckets) {
        const lineNumber = serial++;
        rawRecords.push({ lineNumber, cells, pageNumber: page.number });
        extracted.push({ section: seg.section as "trades" | "dividends", cells, pageNumber: page.number, lineNumber });
      }
    }
  }

  if (!extracted.length) {
    throw new Error("天天基金 PDF 中未找到历史交易明细或历史分红明细；请确认已勾选交易明细导出。");
  }

  const occurrenceCount = new Map<string, number>();
  const rows: StatementRow[] = [];

  for (const item of extracted) {
    const baseKey = JSON.stringify([item.section, ...item.cells]);
    const occ = (occurrenceCount.get(baseKey) ?? 0) + 1;
    occurrenceCount.set(baseKey, occ);
    const hash = await sha256Hex(baseKey);
    const orderId = `ttfund:${hash.slice(0, 24)}${occ > 1 ? `:${occ}` : ""}`;

    if (item.section === "trades") {
      const [date, code, name, purpose, status, rawShares, rawAmount, rawFee, rawNav, bankCard] = item.cells;
      const quantity = cleanNum(rawShares);
      const amount = cleanNum(rawAmount);
      const fee = cleanNum(rawFee) || "0";
      const nav = cleanNum(rawNav);
      const mapped = mapTradeActivity(purpose);
      const failedStatus = /失败|撤单|撤销|作废/.test(status);
      const reviewReason = !failedStatus && status && status !== "成功"
        ? `确认状态为“${status}”，请核对`
        : !mapped.skip && !mapped.activityType
          ? `未知天天基金业务类型“${purpose}”，请核对或跳过`
          : undefined;

      const legs: DraftLeg[] = mapped.activityType
        ? [{
            activityType: mapped.activityType,
            code,
            name,
            date,
            amount,
            quantity,
            fee,
            tax: "0",
            unitPrice: validNavForLeg(amount, quantity, fee, nav, mapped.activityType),
          }]
        : [];

      rows.push({
        rowId: JSON.stringify([fileId, "PDF", item.lineNumber]),
        kind: "investment",
        excluded: failedStatus,
        defaultExcluded: Boolean(mapped.skip),
        parseStatus: failedStatus ? "hardSkip" : mapped.skip ? "softSkip" : "ok",
        skipReason: mapped.skip ? "天天基金跨卡份额转移，不影响持仓与资金" : undefined,
        reviewReason,
        source: {
          system: "tiantian-fund",
          platform: "天天基金",
          recordId: orderId,
          merchantOrderId: orderId,
          accountHint: "天天基金",
          paymentMethod: "天天基金",
          fileName,
          sheetName: "PDF",
          lineNumber: item.lineNumber,
          pageNumber: item.pageNumber,
          originalTime: date,
          date: `${date}T00:00:00Z`,
          datePrecision: "date",
          amount: amount || "0",
          currency: "CNY",
          status: status || "成功",
          direction: "投资",
          category: "",
          merchant: "天天基金",
          description: `${purpose} · ${name}(${code})`,
          remark: bankCard ? `关联银行卡：${bankCard}` : "",
          investment: {
            orderId,
            purpose,
            legs,
          },
        },
      });
    } else {
      const [date, code, name, divMode, rawCashAmount, rawDripShares, rawNav] = item.cells;
      const isDrip = /红利再投|再投资/.test(divMode);
      const isCash = /现金分红/.test(divMode);
      const cashAmount = cleanNum(rawCashAmount);
      const dripShares = cleanNum(rawDripShares);
      const nav = cleanNum(rawNav);

      let leg: DraftLeg | undefined;
      if (isDrip && dripShares) {
        let dripAmount = cashAmount;
        if (!dripAmount && nav) {
          try {
            dripAmount = new Decimal(dripShares).mul(nav).toDecimalPlaces(2).toString();
          } catch {
            dripAmount = "";
          }
        }
        leg = {
          activityType: "DIVIDEND",
          subtype: "DRIP",
          code,
          name,
          date,
          amount: dripAmount,
          quantity: dripShares,
          fee: "0",
          tax: "0",
          unitPrice: validNavForLeg(dripAmount, dripShares, "0", nav, "DIVIDEND"),
        };
      } else if (isCash && cashAmount) {
        leg = {
          activityType: "DIVIDEND",
          subtype: "CASH",
          code,
          name,
          date,
          amount: cashAmount,
          quantity: "0",
          fee: "0",
          tax: "0",
        };
      }

      rows.push({
        rowId: JSON.stringify([fileId, "PDF", item.lineNumber]),
        kind: "investment",
        excluded: false,
        parseStatus: "ok",
        reviewReason: leg ? undefined : `分红明细“${divMode}”缺少金额或份额，请核对`,
        source: {
          system: "tiantian-fund",
          platform: "天天基金",
          recordId: orderId,
          merchantOrderId: orderId,
          accountHint: "天天基金",
          paymentMethod: "天天基金",
          fileName,
          sheetName: "PDF",
          lineNumber: item.lineNumber,
          pageNumber: item.pageNumber,
          originalTime: date,
          date: `${date}T00:00:00Z`,
          datePrecision: "date",
          amount: leg?.amount || cashAmount || "0",
          currency: "CNY",
          status: "已确认",
          direction: "投资",
          category: "",
          merchant: "天天基金",
          description: `${divMode} · ${name}(${code})`,
          remark: "",
          investment: {
            orderId,
            purpose: divMode,
            legs: leg ? [leg] : [],
          },
        },
      });
    }
  }

  return {
    parserId: "tiantian-fund",
    fileId,
    fileName,
    rows,
    sheets: ["PDF"],
    rawPreview: [{ name: "PDF", records: rawRecords }],
  };
}

export async function parseTiantianFundPdf(
  bytes: Uint8Array,
  fileName: string,
  options: ParseOptions = {},
): Promise<StatementDocument> {
  const doc = await openPdf(bytes, options);
  try {
    const pages: PdfPage[] = [];
    for (let number = 1; number <= doc.numPages; number++) {
      const page = await doc.getPage(number);
      const content = await page.getTextContent();
      const height = page.getViewport({ scale: 1 }).height;
      pages.push({
        number,
        words: content.items.flatMap((item) =>
          "str" in item && item.str.trim()
            ? [{ text: item.str, x: item.transform[4], y: height - item.transform[5], width: item.width }]
            : [],
        ),
      });
    }
    if (!pages.some((page) => page.words.length)) throw new Error("扫描件暂不支持，请导出文字型 PDF。");
    return parseTiantianFundPages(pages, fileName, options.fileId ?? crypto.randomUUID());
  } finally {
    await doc.destroy();
  }
}

export const tiantianFundParser: StatementParser = {
  id: "tiantian-fund",
  displayName: "天天基金",
  formats: ["pdf"],
  uploadLabel: "上传天天基金对账单 PDF",
  fileHint: "天天基金对账单文字型 PDF（支持加密 PDF 密码解锁）",
  fieldMappingHint: "确认日期映射为投资日期；确认金额映射为最终收付金额；支持买基金、定投、卖基金、超级转换及现金/再投分红。",
  mappingHint: (count) => `已读取 ${count} 条天天基金明细。请选择实际持有基金的证券账户（如“天天基金”）。`,
  recordIdLabel: "天天基金编号",
  previewColumns: [
    { field: "originalTime", label: "确认日期" },
    { field: "description", label: "业务与基金" },
    { field: "amount", label: "确认金额" },
    { field: "status", label: "确认状态" },
  ],
  matches: () => false,
  parse() {
    throw new Error("天天基金对账单请直接上传文字型 PDF 文件。");
  },
};
