import type { StatementSource } from "../parsers/types";
import type { Decisions, PreviewRow } from "./ledger";
import { normalizeInstrument } from "./account-matching";
import { getStatementParser } from "../parsers";

export interface Evidence {
  key: string;
  source: StatementSource;
  accountId: string;
  amount: string;
  historical: boolean;
}
export interface MatchCandidate extends Evidence {
  reason: string;
  strength: number;
}
export interface TransactionGroup {
  id: string;
  kind: "payment" | "trade";
  subject: Evidence;
  candidates: MatchCandidate[];
  recommended?: string;
}
export type GroupDecision = { action: "independent" | "skip" } | { action: "pair"; peer: string };

export function businessDay(source: StatementSource) {
  const match = /^(\d{4})[-/]?(\d{2})[-/]?(\d{2})/.exec(source.originalTime);
  if (match) return match.slice(1).join("-");
  return new Date(Date.parse(source.date) + 8 * 3600000).toISOString().slice(0, 10);
}

const channels: Record<string, RegExp> = {
  alipay: /支付宝|ALIPAY/i,
  wechat: /微信|财付通|WECHAT/i,
  jd: /京东/,
  mt: /美团/,
};
const merchant = (s: string) =>
  s
    .normalize("NFKC")
    .replace(/[\s\p{P}]/gu, "")
    .toLowerCase();
export function evidence(payment: StatementSource, bank: StatementSource) {
  const text = [bank.merchant, bank.description, bank.txType].join(" ");
  const channel = channels[payment.system]?.test(text);
  const p = normalizeInstrument(payment.paymentMethod).suffix;
  const b =
    normalizeInstrument(bank.sourceAccount || bank.accountHint || "").suffix ??
    normalizeInstrument(bank.paymentMethod).suffix;
  const pName = merchant(payment.merchant),
    bName = merchant(bank.merchant);
  const same =
    !!pName &&
    !!bName &&
    (pName === bName ||
      (Math.min(pName.length, bName.length) >= 3 && (pName.includes(bName) || bName.includes(pName))));
  const generic = /^(支付宝|微信支付|财付通|京东支付|美团支付|快捷支付|网联|银联|消费|未知|无)*$/.test(bName);
  const conflict =
    (p && b && p !== b) ||
    Object.entries(channels).some(([id, re]) => id !== payment.system && re.test(text)) ||
    (pName && !generic && !same && !bName.replace(/支付宝|财付通|微信支付|快捷支付/g, "").includes(pName));
  if (conflict) return { strength: 0, reason: "商户、卡号或支付渠道冲突，需核实" };
  const ids = (s: StatementSource) =>
    [s.merchantOrderId, s.relatedId, s.recordId].filter(
      (id): id is string => !!id && /^[a-zA-Z0-9_-]{8,}$/.test(id) && /\d{5}/.test(id),
    );
  if (ids(payment).some((id) => ids(bank).includes(id))) return { strength: 4, reason: "跨渠道订单号一致" };
  const extra = getStatementParser(bank.system).capabilities?.evidence?.(bank, payment);
  const precise = bank.datePrecision !== "date" && payment.datePrecision !== "date";
  if (channel || same || extra)
    return {
      strength: precise ? 3 : 2,
      reason: extra ?? (precise ? "时间接近，" : "仅同日，") + (channel ? "支付渠道一致" : "商户一致"),
    };
  return { strength: 1, reason: "同额，缺少渠道或商户证据" };
}

export function matchGroup(
  kind: TransactionGroup["kind"],
  subject: Evidence,
  candidates: MatchCandidate[],
): TransactionGroup {
  const sorted = [...candidates].sort((a, b) => b.strength - a.strength || a.key.localeCompare(b.key));
  const id =
    "group:" +
    JSON.stringify([
      kind,
      subject.key,
      subject.accountId,
      subject.amount,
      sorted.map((c) => [c.key, c.strength]),
    ]);
  const best = sorted[0];
  return {
    id,
    kind,
    subject,
    candidates: sorted,
    recommended: best?.strength >= 2 && best.strength !== sorted[1]?.strength ? best.key : undefined,
  };
}

export function hold(entry: PreviewRow, group: TransactionGroup, decisions: Decisions, reason: string) {
  entry.groups ??= [];
  entry.groups.push(group);
  const skip = decisions[group.id]?.group?.action === "skip";
  entry.status = skip ? "excluded" : "review";
  entry.skip = skip ? "user" : undefined;
  entry.reason = skip ? "本组暂不处理" : reason;
  entry.creates = [];
  delete entry.create;
  delete entry.updates;
}
