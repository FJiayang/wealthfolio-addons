import type { StatementSource } from "../parsers/types";

// 钱包类资金是封闭白名单（方案 D6/D7/D8/D12）：朝朝宝、余额宝及货币基金快赎
// 属于钱包内部划转，默认不入账、不作为投资候选；余额宝收益发放记为收入。
// 白名单之外的“理财/申购/赎回”（如民生理财、招银理财净值型产品）仍按投资处理。
export type WalletClass = "transfer" | "income";
export interface WalletHit {
  class: WalletClass;
  rule: string;
}

const rules: { pattern: RegExp; class: WalletClass; rule: string }[] = [
  { pattern: /余额宝[^\s，,；;]*(?:收益发放|收益)/, class: "income", rule: "余额宝收益发放" },
  { pattern: /朝朝宝\s*(?:转入|转出)/, class: "transfer", rule: "朝朝宝划转" },
  { pattern: /余额宝[^\s，,；;]*(?:转入|转出)|余额宝-\S*(?:自动转入|自动转出|单次转入|转出到余额)/, class: "transfer", rule: "余额宝划转" },
  { pattern: /快速赎回|快赎|待清算电子汇差/, class: "transfer", rule: "货币基金快赎" },
];

export function classifyWalletSource(source: Pick<StatementSource, "txType" | "description" | "merchant" | "paymentMethod">): WalletHit | undefined {
  const text = `${source.txType ?? ""} ${source.description} ${source.merchant} ${source.paymentMethod}`;
  return rules.find(({ pattern }) => pattern.test(text));
}

export const walletSkipReason = (hit: WalletHit) =>
  hit.class === "transfer"
    ? `钱包内部划转（${hit.rule}），默认不入账`
    : `钱包收益（${hit.rule}）`;
