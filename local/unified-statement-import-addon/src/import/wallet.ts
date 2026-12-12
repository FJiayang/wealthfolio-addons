import type { Account } from "@wealthfolio/addon-sdk";
import type { StatementSource } from "../parsers/types";

// 钱包类资金白名单：
// - 收益发放（余额宝/零钱通收益）记为收入；
// - 划转类（朝朝宝/余额宝/零钱通）若用户未单独建账户跟踪，默认不入账；
//   若用户已在主程序单独建了对应账户（如“支付宝-余额宝”“招商银行理财”“零钱通”），
//   则保留为可入账转账/投资资金，不再静默吞掉。
// - 货币基金快赎 / 待清算电子汇差属于在途清算，默认不入账但可恢复。
export type WalletClass = "transfer" | "income";
export type WalletKind = "yuebao" | "zhaozhaobao" | "lingqiantong" | "fast-redeem";
export interface WalletHit {
  class: WalletClass;
  kind: WalletKind;
  rule: string;
}

const rules: { pattern: RegExp; class: WalletClass; kind: WalletKind; rule: string }[] = [
  { pattern: /余额宝[^\s，,；;]*(?:收益发放|收益)/, class: "income", kind: "yuebao", rule: "余额宝收益发放" },
  { pattern: /零钱通[^\s，,；;]*(?:收益发放|收益)/, class: "income", kind: "lingqiantong", rule: "零钱通收益发放" },
  { pattern: /朝朝宝\s*(?:转入|转出)/, class: "transfer", kind: "zhaozhaobao", rule: "朝朝宝划转" },
  { pattern: /余额宝[^\s，,；;]*(?:转入|转出)|余额宝-\S*(?:自动转入|自动转出|单次转入|转出到余额)/, class: "transfer", kind: "yuebao", rule: "余额宝划转" },
  { pattern: /转入零钱通|零钱通转出/, class: "transfer", kind: "lingqiantong", rule: "零钱通划转" },
  { pattern: /快速赎回|快赎|待清算电子汇差/, class: "transfer", kind: "fast-redeem", rule: "货币基金快赎" },
];

export function classifyWalletSource(
  source: Pick<StatementSource, "txType" | "description" | "merchant" | "paymentMethod">,
): WalletHit | undefined {
  const text = `${source.txType ?? ""} ${source.description} ${source.merchant}`;
  return rules.find(({ pattern }) => pattern.test(text));
}

export function findTrackedWalletAccount(kind: WalletKind, accounts: Account[]): Account | undefined {
  if (kind === "yuebao") return accounts.find((account) => /余额宝/.test(account.name));
  if (kind === "zhaozhaobao") return accounts.find((account) => /朝朝宝|招商银行理财|招银理财/.test(account.name));
  if (kind === "lingqiantong") return accounts.find((account) => /零钱通/.test(account.name));
  return undefined;
}

export const walletSkipReason = (hit: WalletHit) =>
  hit.class === "transfer"
    ? `钱包内部划转（${hit.rule}），默认不入账`
    : `钱包收益（${hit.rule}）`;
