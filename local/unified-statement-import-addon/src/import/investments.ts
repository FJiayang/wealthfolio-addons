import { hold, matchGroup, businessDay } from "./reconciliation";
import { statementParsers } from "../parsers";
import type { Account, ActivityCreate, ActivityUpdate, AssetResolutionInput } from "@wealthfolio/addon-sdk";
import type { DraftLeg } from "../ant-fund/import-model";
import { isCashDividend, toImportRequest, unitPrice } from "../ant-fund/import-model";
import { compare, decimal } from "../parsers/decimal";
import type { StatementRow, StatementSource } from "../parsers/types";
import { indexHistoricalActivities, type HistoryIndex, METADATA_KEY, activityDate, readSources, rowKey, sourceKey, sourcesConflict, type Decisions, type ExistingActivity, type PreviewRow, type RowDecision } from "./ledger";
import { classifyWalletSource } from "./wallet";

export const INVESTMENT_MAPPING_KEY = "investment-account-mappings-v1";
export interface ImportOptions {
  history?: HistoryIndex;
  recognizeInvestments?: boolean;
  investmentMappings?: Record<string, string>;
}
export interface InvestmentLink {
  role: "trade" | "funding";
  investmentAccountId: string;
  peerKey?: string;
  ignoredPeers?: string[];
  noLink?: boolean;
}
interface Value {
  version: 1;
  sources: StatementSource[];
  booking: { component: string; kind: string; amount: string; accountId: string; quantity?: string; fee?: string; tax?: string; date?: string; asset?: AssetResolutionInput; unitPrice?: string };
  investment?: InvestmentLink;
}
export const legKey = (leg: DraftLeg) => `${leg.activityType}:${leg.code}`;
const value = (activity: { metadata?: unknown }): Value => (activity.metadata as Record<string, Value>)[METADATA_KEY];
const day = (date: string) => date.slice(0, 10).replaceAll("/", "-");
// 机构识别：基金侧平台标识来自文件（StatementSource.platform），银行侧对手为
// 基金销售/管理/理财/证券公司时给出规范化的机构键，不再一律判为 undefined。
// 已知平台使用稳定键；其余基金/券商公司按公司名兜底，便于同名机构两侧相等。
const institutionAliases: [RegExp, string][] = [
  [/蚂蚁[^\s]*基金|支付宝基金/, "ant-fund"],
  [/天天基金/, "tiantian"],
  [/招银理财|朝朝宝/, "cmb-wealth"],
];
export function investmentInstitution(source: StatementSource): string | undefined {
  const extension = statementParsers.find(p=>p.id===source.system)?.capabilities?.institution?.(source);
  if (extension) return extension;
  const text = `${source.platform ?? ""} ${source.merchant} ${source.description} ${source.txType ?? ""}`;
  for (const [pattern, key] of institutionAliases) if (pattern.test(text)) return key;
  const company = /基金销售|基金管理|理财有限|理财股份|证券/.test(text);
  if (!company) return undefined;
  return `fund:${(source.platform || source.merchant || source.description).normalize("NFKC").trim()}`;
}
export function isBrokerageFunding(source: StatementSource): boolean {
  if (source.investment) return false;
  const capabilities = statementParsers.find(p=>p.id===source.system)?.capabilities;
  if (capabilities?.kind==="broker" && capabilities.matchTradeAmount!==true) return true;
  const text = `${source.merchant} ${source.description} ${source.txType ?? ""}`;
  return /证券|银证转账|三方存管|存管银行/.test(text);
}
export function investmentMappingKey(source: StatementSource): string {
  const inst = investmentInstitution(source) ?? source.merchant.normalize("NFKC").trim();
  return JSON.stringify([source.system, inst, source.currency]);
}
export function resolveInvestmentAccountId(
  source: StatementSource,
  decision: RowDecision,
  accounts: Account[],
  savedMappings: Record<string, string> = {},
  cashAccountId = "",
): string {
  const securities = accounts.filter(
    (account) =>
      account.accountType === "SECURITIES" &&
      account.trackingMode === "TRANSACTIONS" &&
      account.currency === source.currency &&
      account.id !== cashAccountId,
  );
  if (decision.investmentAccountId !== undefined) return decision.investmentAccountId;
  const saved = savedMappings[investmentMappingKey(source)];
  if (saved && securities.some((account) => account.id === saved)) return saved;
  const inst = investmentInstitution(source);
  const nameMatches = securities.filter((account) => {
    const name = account.name.normalize("NFKC").trim();
    if (inst === "ant-fund") return /蚂蚁基金|支付宝基金/.test(name);
    if (inst === "tiantian") return /天天基金/.test(name);
    if (inst === "cmb-wealth") return /招商银行理财|招银理财|朝朝宝/.test(name);
    if (inst?.startsWith("fund:")) {
      const target = inst.slice(5);
      return name.length >= 2 && (target.includes(name) || name.includes(target));
    }
    return false;
  });
  return nameMatches.length === 1 ? nameMatches[0].id : "";
}
export function isInvestmentCash(row: StatementRow): boolean {
  // 钱包白名单优先：未单独建账户的朝朝宝、余额宝划转及货基快赎不是投资候选。
  if (row.walletRule || classifyWalletSource(row.source)) return false;
  return !row.source.investment && /基金|理财|证券|申购|赎回|银证转账/.test(`${row.source.txType ?? ""} ${row.source.description} ${row.source.merchant}`);
}
export type InvestmentTreatment = "transfer" | "income" | "expense";
export function investmentTreatment(row: StatementRow, decision: RowDecision): InvestmentTreatment | undefined {
  if (decision.investmentTreatment) return decision.investmentTreatment;
  if (row.investmentCandidate && row.walletRule === "朝朝宝划转") return "transfer";
  if (row.walletRule || classifyWalletSource(row.source)) return undefined;
  const text = `${row.source.txType ?? ""} ${row.source.description}`;
  if (/收益|分红|利息|管理费|手续费|服务费|税费|费用/.test(text)) return undefined;
  if (isBrokerageFunding(row.source)) return "transfer";
  return /申购|赎回|买入|卖出/.test(text) ? "transfer" : undefined;
}
export function investmentCashKind(row: StatementRow): "transferIn" | "transferOut" | undefined {
  if (row.kind === "income" || row.kind === "transferIn" || row.source.direction === "收入") return "transferIn";
  if (row.kind === "expense" || row.kind === "transferOut" || row.source.direction === "支出") return "transferOut";
  const text = `${row.source.txType ?? ""} ${row.source.description}`;
  if (/朝朝宝\s*转出/.test(text)) return "transferIn";
  if (/朝朝宝\s*转入/.test(text)) return "transferOut";
  if (/赎回|卖出|转回|转出/.test(text)) return "transferIn";
  if (/申购|买入|购买|转入/.test(text)) return "transferOut";
  return undefined;
}
export function investmentSignature(legs: DraftLeg[], accountId: string, assets: RowDecision["fundAssets"]) {
  return JSON.stringify([accountId, legs, assets]);
}
export function fundRequest(row: StatementRow, legs: DraftLeg[], accountId: string) {
  return toImportRequest([{ source: { line: row.source.lineNumber, pages: [], cells: [row.source.recordId] },
    legs, excluded: false }], accountId, row.source.fileName).rows.map(({ activity }) => activity);
}
function sameTrade(activity: ExistingActivity, leg: DraftLeg, accountId: string, currency: string) {
  return activity.accountId === accountId && (activity.activityTypeOverride ?? activity.activityType) === leg.activityType &&
    activity.currency === currency && day(activityDate(activity)) === leg.date &&
    activity.amount != null && compare(String(activity.amount), leg.amount) === 0 &&
    activity.quantity != null && compare(String(activity.quantity), leg.quantity) === 0 &&
    compare(String(activity.fee ?? "0"), leg.fee) === 0 && compare(String(activity.tax ?? "0"), leg.tax ?? "0") === 0;
}
export function legacyOrder(activity: ExistingActivity) {
  return /(?:Ant Fund order\s*[:：]|订单号\s*[:：])\s*(\d+)/i.exec(activity.notes ?? activity.comment ?? "")?.[1];
}

export function fundPreview(row: StatementRow, accountId: string, accounts: Account[], activities: ExistingActivity[], decision: RowDecision, index = indexHistoricalActivities(activities)): PreviewRow {
  const transaction = row.source.investment!;
  const legs = decision.fundLegs ?? transaction.legs;
  const result = (status: PreviewRow["status"], reason: string, creates: ActivityCreate[] = [], updates: ActivityUpdate[] = []): PreviewRow =>
    ({ row, accountId, kind: "investment", amount: legs[0]?.amount || "0", status, reason, creates, create: creates[0], updates });
  if (decision.excluded || row.excluded) return result("excluded", "用户排除");
  if (row.error || row.identityReason || !transaction.orderId) return result("error", row.error ?? row.identityReason ?? "基金订单号缺失");
  const account = accounts.find((account) => account.id === accountId);
  if (!account || account.accountType !== "SECURITIES" || account.trackingMode !== "TRANSACTIONS" || account.currency !== "CNY")
    return result("review", "请选择使用交易流水跟踪的人民币投资账户");
  try { fundRequest(row, legs, accountId); }
  catch { return result("review", "请补齐基金方向、代码、确认日期、最终金额、份额及费用；分红须提供实际再投资金额"); }
  if (new Set(legs.map(legKey)).size !== legs.length) return result("error", "同一基金订单存在相同代码及方向的多笔明细，请核对完整来源");
  const creates: ActivityCreate[] = [], updates: ActivityUpdate[] = [];
  for (const leg of legs) {
    const component = `trade:${legKey(leg)}`;
    const stored = (index.existing.get(sourceKey(row.source)) ?? []).filter(m => m.component === component).map(m => m.activity);
    if (stored.length > 1) return result("error", "基金订单已对应多笔活动，请核对");
    if (stored.some((activity) => readSources(activity).some((source) => sourceKey(source) === sourceKey(row.source) && sourcesConflict(source, row.source))))
      return result("error", "基金订单来源内容冲突，不覆盖已有交易");
    if (stored.length) continue;
    const prior = index.legacy.get(transaction.orderId) ?? [];
    const legacy = prior.filter((activity) =>
      sameTrade(activity, leg, accountId, "CNY") &&
      (activity.assetId === decision.fundAssets?.[legKey(leg)]?.id || activity.assetSymbol === leg.code));
    if (!legacy.length && prior.some((activity) => (activity.activityTypeOverride ?? activity.activityType) === leg.activityType))
      return result("review", "旧基金订单的账户、资产或经济字段与来源不一致，请人工核对或跳过；不会重复创建");
    if (legacy.length > 1) return result("review", "发现多笔旧基金交易，请先核对历史重复");
    const asset = decision.fundAssets?.[legKey(leg)];
    const cashDiv = isCashDividend(leg);
    const booking: Value["booking"] = { component, kind: "investment", amount: leg.amount, accountId,
      quantity: cashDiv ? undefined : leg.quantity, fee: leg.fee, tax: leg.tax ?? "0", date: leg.date + "T00:00:00Z", unitPrice: unitPrice(leg), asset };
    const metadata: Value = { version: 1, sources: [row.source], booking,
      investment: { role: "trade", investmentAccountId: accountId, noLink: decision.noInvestmentLink } };
    if (legacy.length) {
      updates.push({ id: legacy[0].id, accountId, activityType: leg.activityType, activityDate: activityDate(legacy[0]),
        currency: "CNY", metadata: { [METADATA_KEY]: metadata } });
      continue;
    }
    if (!asset || decision.fundChecked !== investmentSignature(legs, accountId, decision.fundAssets))
      return result("review", decision.fundError || "请完成基金资产识别并核对");
    const orderTag = row.source.system === "ant-fund"
      ? `Ant Fund order:${transaction.orderId}`
      : `${row.source.platform || "基金"}编号：${transaction.orderId}`;
    creates.push({ accountId, activityType: leg.activityType,
      subtype: cashDiv ? undefined : (leg.subtype ?? (leg.activityType === "DIVIDEND" ? "DRIP" : undefined)),
      activityDate: booking.date!, asset, quantity: cashDiv ? undefined : leg.quantity, unitPrice: booking.unitPrice,
      amount: leg.amount, fee: leg.fee, tax: leg.tax ?? "0", currency: "CNY", status: "POSTED",
      comment: `${leg.name} · ${orderTag} · ${legKey(leg)}`,
      metadata: { [METADATA_KEY]: metadata } });
  }
  return result(creates.length || updates.length ? "ready" : "duplicate",
    creates.length ? "投资交易已就绪；未匹配资金侧时可先导入" : updates.length ? "认领旧基金交易来源，不修改金额或份额" : "基金订单已导入，保留现有交易", creates, updates);
}

export function addFundingCounterpart(
  entry: PreviewRow,
  decision: RowDecision,
  accounts: Account[],
  saved: ExistingActivity[] = [],
  investmentMappings: Record<string, string> = {},
) {
  if (entry.status !== "ready" || !entry.create) return;
  const targetAccountId = resolveInvestmentAccountId(entry.row.source, decision, accounts, investmentMappings, entry.accountId);
  const investmentAccount = accounts.find((account) => account.id === targetAccountId);
  if (!investmentAccount || investmentAccount.accountType !== "SECURITIES" || investmentAccount.trackingMode !== "TRANSACTIONS" ||
    investmentAccount.id === entry.accountId || investmentAccount.currency !== entry.row.source.currency) {
    entry.status = "review"; entry.reason = "请确认资金转账对应的投资账户"; delete entry.create; entry.creates = []; return;
  }
  const main = entry.create;
  // 券商银证转账（如广发证券）为 1 对 N 资金户划转，默认不要求与单笔买卖等额配对。
  const brokerage = isBrokerageFunding(entry.row.source);
  const link: InvestmentLink = {
    role: "funding",
    investmentAccountId: investmentAccount.id,
    noLink: decision.noInvestmentLink ?? (brokerage || entry.row.walletRule === "朝朝宝划转" ? true : undefined),
  };
  const group = `unified-investment:${sourceKey(entry.row.source)}`;
  main.sourceGroupId = group;
  main.metadata = { flow: { is_external: false }, [METADATA_KEY]: { ...value(main), investment: link } };
  const peerType = main.activityType === "TRANSFER_OUT" ? "TRANSFER_IN" : "TRANSFER_OUT";
  const peer: ActivityCreate = { ...main, accountId: investmentAccount.id, activityType: peerType,
    comment: `${main.comment} · 投资账户资金转账`,
    metadata: { flow: { is_external: false }, [METADATA_KEY]: { ...value(main),
      booking: { ...value(main).booking, component: "counterpart", accountId: investmentAccount.id,
        kind: peerType === "TRANSFER_IN" ? "transferIn" : "transferOut" } } } };
  entry.creates = [main, peer, ...(entry.creates ?? []).filter((create) => create !== main)];
  if (saved.length) {
    const valid = saved.every((activity) => {
      const metadata = value(activity);
      const expected = metadata?.booking?.component === "main" ? main : metadata?.booking?.component === "counterpart" ? peer : undefined;
      if (!expected || activity.sourceGroupId !== group || activity.accountId !== expected.accountId ||
          (activity.activityTypeOverride ?? activity.activityType) !== expected.activityType || activity.currency !== expected.currency ||
          !activityDate(activity) || new Date(activityDate(activity)).getTime() !== new Date(expected.activityDate).getTime() || activity.amount == null ||
          metadata.investment?.role !== "funding" || metadata.investment.investmentAccountId !== investmentAccount.id) return false;
      try { return compare(String(activity.amount), String(expected.amount)) === 0 &&
        compare(metadata.booking.amount, String(expected.amount)) === 0 && metadata.booking.accountId === expected.accountId &&
        metadata.booking.kind === value(expected).booking.kind; }
      catch { return false; }
    });
    if (!valid) {
      entry.status = "review"; entry.reason = "已保存的投资转账与本次配置不一致，请先核对历史流水";
      delete entry.create; entry.creates = []; return;
    }
    const components = new Set(saved.map((activity) => value(activity).booking.component));
    entry.creates = entry.creates.filter((create) => !components.has(value(create).booking.component));
    const savedValue = value(saved[0]);
    for (const create of entry.creates) if (["main", "counterpart"].includes(value(create).booking.component))
      create.metadata = { ...(create.metadata as Record<string, unknown>), [METADATA_KEY]: {
        ...value(create), sources: structuredClone(savedValue.sources), investment: structuredClone(savedValue.investment),
      } };
    entry.create = entry.creates[0];
  }
  entry.reason = saved.length ? "将补齐已保存资金转账缺失的一侧" : "资金转账已就绪；未匹配基金交易时可先导入";
}

export interface InvestmentNode {
  key: string;
  source: StatementSource;
  metadata: Value;
  activity?: ExistingActivity;
  create?: ActivityCreate;
  entry?: PreviewRow;
  legacy?: boolean;
  changed?: boolean;
}
function unchanged(node: InvestmentNode): boolean {
  if (node.changed) return false;
  const activity = node.activity;
  if (!activity) return true;
  const booking = node.metadata.booking;
  return activity.accountId === booking.accountId && activity.amount != null && compare(String(activity.amount), booking.amount) === 0 &&
    day(activityDate(activity)) === day(booking.date ?? node.source.date) &&
    activity.currency === node.source.currency &&
    (activity.activityTypeOverride ?? activity.activityType) === (booking.kind === "investment" ? booking.component.split(":")[1] : booking.kind === "transferIn" ? "TRANSFER_IN" : "TRANSFER_OUT") &&
    (booking.kind !== "investment" || ((booking.quantity === undefined ? (activity.quantity == null || compare(String(activity.quantity), "0") === 0) : (activity.quantity != null && compare(String(activity.quantity), booking.quantity) === 0)) &&
      compare(String(activity.fee ?? "0"), booking.fee ?? "0") === 0 &&
      compare(String(activity.tax ?? "0"), booking.tax ?? "0") === 0 &&
      (booking.unitPrice === undefined || (activity.unitPrice != null && compare(String(activity.unitPrice), booking.unitPrice) === 0)) &&
      (booking.asset?.id ? activity.assetId === booking.asset.id : activity.assetSymbol === booking.component.split(":")[2])));
}
export function investmentNodes(activities: ExistingActivity[], preview: PreviewRow[] = []): InvestmentNode[] {
  const nodes: InvestmentNode[] = [];
  const index = indexHistoricalActivities(activities);
  const entries = new Map(preview.map(e => [sourceKey(e.row.source), e]));
  for (const activity of activities) {
    const sources = readSources(activity);
    if (!sources.length) {
      const orderId = legacyOrder(activity);
      if (!orderId || !["BUY", "SELL"].includes(activity.activityType ?? "") || !/^\d{6}$/.test(activity.assetSymbol ?? "") ||
        !activity.accountId || activity.currency !== "CNY" || !activity.amount || !activity.quantity) continue;
      const leg: DraftLeg = { activityType: activity.activityType as DraftLeg["activityType"], code: activity.assetSymbol!,
        name: activity.assetSymbol!, date: day(activityDate(activity)), amount: String(activity.amount), quantity: String(activity.quantity),
        fee: String(activity.fee ?? "0"), tax: String(activity.tax ?? "0"), unitPrice: activity.unitPrice == null ? undefined : String(activity.unitPrice) };
      const conversion = (index.legacy.get(orderId)?.length ?? 0) > 1;
      const source: StatementSource = { system: "ant-fund", recordId: orderId, merchantOrderId: orderId,
        accountHint: "", fileName: "已保存基金交易（待人工确认来源）", lineNumber: 0,
        originalTime: leg.date, date: activityDate(activity), amount: leg.amount, currency: "CNY", paymentMethod: "",
        status: "已保存", direction: "投资", category: "", merchant: "蚂蚁基金", description: "历史基金交易", remark: "",
        investment: { orderId, purpose: conversion ? "基金转换" : "历史基金交易", legs: [leg] } };
      const component = `trade:${legKey(leg)}`;
      const metadata: Value = { version: 1, sources: [source], booking: { component, kind: "investment",
        accountId: activity.accountId, amount: leg.amount, quantity: leg.quantity, fee: leg.fee, tax: leg.tax,
        unitPrice: leg.unitPrice, date: activityDate(activity), asset: { id: activity.assetId, symbol: leg.code } },
        investment: { role: "trade", investmentAccountId: activity.accountId } };
      nodes.push({ key: JSON.stringify([sourceKey(source), component]), source, metadata, activity, legacy: true });
      continue;
    }
    const metadata = value(activity);
    if (!metadata.investment || metadata.booking.component === "counterpart") continue;
    if (!["trade", "funding"].includes(metadata.investment.role) || typeof metadata.investment.investmentAccountId !== "string")
      throw new Error("投资关联来源不完整，请核对已有活动");
    nodes.push({ key: JSON.stringify([sourceKey(sources[0]), metadata.booking.component]), source: sources[0], metadata: structuredClone(metadata), activity,
      entry: sources.map(source => entries.get(sourceKey(source))).find(Boolean) });
    if (metadata.investment.role === "funding") {
      const counterpart = index.existing.get(sourceKey(sources[0]))?.find(m => m.component === "counterpart")?.activity;
      nodes[nodes.length - 1].changed = !counterpart ||
        counterpart.accountId !== metadata.investment.investmentAccountId || counterpart.currency !== activity.currency ||
        counterpart.amount == null || activity.amount == null || compare(String(counterpart.amount), String(activity.amount)) !== 0 ||
        !activity.sourceGroupId || counterpart.sourceGroupId !== activity.sourceGroupId ||
        (counterpart.activityTypeOverride ?? counterpart.activityType) !== (metadata.booking.kind === "transferOut" ? "TRANSFER_IN" : "TRANSFER_OUT");
    }
  }
  for (const entry of preview) for (const create of entry.creates ?? []) {
    const metadata = value(create);
    if (!metadata?.investment || metadata.booking.component === "counterpart") continue;
    nodes.push({ key: JSON.stringify([sourceKey(entry.row.source), metadata.booking.component]), source: entry.row.source,
      metadata: structuredClone(metadata), create, entry });
  }
  return nodes;
}
function ordinaryTrade(node: InvestmentNode) {
  const transaction = node.source.investment;
  return node.metadata.investment?.role === "trade" && transaction?.legs.length === 1 &&
    !/转换|调仓/.test(transaction.purpose) && ["BUY", "SELL"].includes(node.metadata.booking.component.split(":")[1]);
}
export function investmentCandidates(node: InvestmentNode, nodes: InvestmentNode[], strict = true) {
  const link = node.metadata.investment!;
  return nodes.filter((peer) => {
    const other = peer.metadata.investment!;
    if (peer.key === node.key || other.role === link.role || other.noLink || other.peerKey ||
      link.ignoredPeers?.includes(peer.key) || other.ignoredPeers?.includes(node.key) || !unchanged(node) || !unchanged(peer) ||
      link.investmentAccountId !== other.investmentAccountId || node.source.currency !== peer.source.currency ||
      compare(node.metadata.booking.amount, peer.metadata.booking.amount) !== 0) return false;
    const trade = link.role === "trade" ? node : peer;
    const funding = link.role === "funding" ? node : peer;
    if (!ordinaryTrade(trade)) return false;
    const buy = trade.metadata.booking.component.split(":")[1] === "BUY";
    if ((funding.metadata.booking.kind === "transferOut") !== buy) return false;
    if (!strict) return true;
    if (node.legacy || peer.legacy || !investmentInstitution(funding.source) ||
      investmentInstitution(funding.source) !== investmentInstitution(trade.source)) return false;
    const tradeDay = trade.source.investment?.applicationDate ?? day(trade.metadata.booking.date ?? trade.source.date);
    const delta = (new Date(tradeDay).getTime() - new Date(businessDay(funding.source)).getTime()) / 86_400_000;
    return trade.source.investment?.applicationDate && buy ? delta === 0 : buy ? delta >= 0 && delta <= 7 : delta <= 0 && delta >= -7;
  });
}

function patch(node: InvestmentNode): ActivityUpdate {
  const activity = node.activity!;
  return { id: activity.id, accountId: activity.accountId!, activityType: activity.activityType!,
    activityDate: activityDate(activity), currency: activity.currency!, metadata: { [METADATA_KEY]: node.metadata } };
}
export function applyInvestmentLinks(preview: PreviewRow[], activities: ExistingActivity[], decisions: Decisions): PreviewRow[] {
  if (!preview.length) return preview;
  const updates = new Map<string, ActivityUpdate>(preview.flatMap((entry) => entry.updates ?? []).map((update) => [update.id, update]));
  const projected = activities.map((activity) => updates.has(activity.id)
    ? { ...activity, metadata: { ...activity.metadata, ...(updates.get(activity.id)!.metadata as Record<string, unknown>) } } : activity);
  const nodes = investmentNodes(projected, preview);
  const owners = new Map<string,PreviewRow>();
  for (const entry of preview) for (const update of entry.updates ?? []) owners.set(update.id,entry);
  const counterparts = new Map(projected.filter(a=>readSources(a).length && value(a).booking.component==="counterpart")
    .map(a=>[sourceKey(readSources(a)[0]),a]));
  let owner: PreviewRow;
  const write = (node: InvestmentNode) => {
    if (node.create) node.create.metadata = { ...(node.create.metadata as Record<string, unknown>), [METADATA_KEY]: node.metadata };
    else if (node.activity) { updates.set(node.activity.id, patch(node)); owners.set(node.activity.id,owner); }
    if (node.metadata.investment?.role === "funding") {
      const key = sourceKey(node.source);
      for (const create of node.entry?.creates ?? []) {
        if (value(create)?.booking.component === "counterpart" && value(create).sources.some((source) => sourceKey(source) === key))
          Object.assign(value(create), { investment: structuredClone(node.metadata.investment), sources: node.metadata.sources });
      }
      const activity = counterparts.get(key);
      if (activity) {
        owners.set(activity.id,owner);
        updates.set(activity.id,patch({...node,activity,metadata:{...value(activity),sources:node.metadata.sources,investment:node.metadata.investment}}));
      }
    }
  };
  const pools = new Map<string, InvestmentNode[]>();
  const poolKey = (node: InvestmentNode, role=node.metadata.investment!.role) => JSON.stringify([node.metadata.investment!.investmentAccountId, node.source.currency, decimal(node.metadata.booking.amount), role]);
  for (const node of nodes) {
    const key = poolKey(node);
    if (!pools.has(key)) pools.set(key, []);
    pools.get(key)!.push(node);
  }
  const choices = new Map(nodes.filter((node) => !node.metadata.investment!.peerKey && !node.metadata.investment!.noLink)
    .map((node) => [node.key, investmentCandidates(node, pools.get(poolKey(node,node.metadata.investment!.role==="trade"?"funding":"trade")) ?? [])]));
  const describe = (n:InvestmentNode) => ({key:n.key,source:n.source,amount:n.metadata.booking.amount,
    accountId:n.metadata.booking.accountId,historical:!!n.activity});
  const nodesByManual = new Map<string,InvestmentNode>();
  for(const trade of nodes) {
    const key=trade.entry && decisions[rowKey(trade.entry.row)]?.investmentPeerKey;
    if(key && trade.metadata.investment?.role==="trade" && investmentCandidates(trade,nodes,false).some(n=>n.key===key))
      nodesByManual.set(key,trade);
  }
  const matches = nodes.flatMap(node=>{
    if (node.metadata.investment?.role!=="funding" || node.metadata.investment.peerKey || node.metadata.investment.noLink) return [];
    const candidates = choices.get(node.key) ?? [];
    const decision = node.entry && decisions[rowKey(node.entry.row)];
    const manual = decision?.investmentPeerKey
      ? investmentCandidates(node,nodes,false).find(n=>n.key===decision.investmentPeerKey)
      : nodesByManual.get(node.key);
    if (!manual && !candidates.length) return [];
    if (!node.entry && !manual?.entry && !candidates.some(n=>n.entry)) return [];
    const group = matchGroup("trade",describe(node),candidates.map(peer=>({...describe(peer),strength:1,reason:"同机构、同金额，请确认对应买卖"})));
    const action = decisions[group.id]?.group;
    const selected = manual ?? (action?.action==="pair" ? candidates.find(c=>c.key===action.peer) :
      !action && candidates.length===1 && choices.get(candidates[0].key)?.length===1 ? candidates[0] : undefined);
    return [{node,candidates,group,action,selected}];
  });
  const taken = new Map<string,number>();
  for (const {selected} of matches) if (selected) taken.set(selected.key,(taken.get(selected.key)??0)+1);
  for (const {node,candidates,group,action,selected} of matches) {
    if (action?.action==="independent") {
      if(node.create) node.metadata.investment!.noLink=true;
      continue;
    }
    if(!selected || taken.get(selected.key)!>1) {
      for(const n of [node,...candidates.filter(c=>taken.get(c.key)!==1)]) {
        if(n.entry && !n.activity) hold(n.entry,group,decisions,"多笔投资候选，请选择对应买卖或独立记账");
      }
      continue;
    }
    const peer=selected;
    const target = node.entry ?? peer.entry;
    if (!target || !["ready","duplicate"].includes(target.status) || peer.metadata.investment!.peerKey) continue;
    owner=target;
    node.metadata.investment!.peerKey = peer.key; peer.metadata.investment!.peerKey = node.key;
    write(node); write(peer);
  }
  const blocked = new Map(preview.filter(e=>e.groups?.length && e.status!=="ready").map(e=>[sourceKey(e.row.source),e]));
  for (const entry of preview) if(entry.matchedSource) {
    const primary=blocked.get(entry.matchedSource);
    if(primary) for(const g of primary.groups!) hold(entry,g,decisions,primary.reason);
  }
  const byEntry = new Map(nodes.map(node => [node.entry, node]));
  for (const entry of preview) {
    const node = byEntry.get(entry);
    if (!node) continue;
    entry.investmentLink = node.metadata.investment;
    if (node.metadata.investment?.peerKey) entry.reason += "；已关联投资资金与买卖";
    else if (!node.metadata.investment?.noLink) entry.reason += "；资金与买卖待关联";
  }
  if (updates.size) {
    for (const entry of preview) entry.updates = [];
    for(const [id,patch] of updates) {
      const entry=owners.get(id);
      if(!entry) continue;
      if(entry.status==="duplicate") { entry.status="ready";entry.reason="更新投资来源及关联关系"; }
      if(entry.status==="ready") (entry.updates ??= []).push(patch);
    }
  }
  return preview;
}

export function cancelInvestmentLink(activities: ExistingActivity[], key: string): ActivityUpdate[] {
  const nodes = investmentNodes(activities);
  const node = nodes.find((node) => node.key === key);
  if (!node?.metadata.investment?.peerKey) throw new Error("投资关联已经变化，请刷新核对");
  const peer = nodes.find((peer) => peer.key === node.metadata.investment!.peerKey);
  if (!peer || peer.metadata.investment?.peerKey !== key) throw new Error("投资关联另一侧缺失或已修改，请先核对");
  const updates: ActivityUpdate[] = [];
  for (const current of [node, peer]) {
    const link = current.metadata.investment!;
    link.ignoredPeers = [...new Set([...(link.ignoredPeers ?? []), link.peerKey!])];
    delete link.peerKey;
    updates.push(patch(current));
    if (link.role === "funding") for (const activity of activities) {
      if (readSources(activity).some((source) => sourceKey(source) === sourceKey(current.source)) && value(activity).booking.component === "counterpart")
        updates.push(patch({ ...current, activity, metadata: { ...value(activity), investment: link } }));
    }
  }
  return updates;
}

export function linkSavedInvestment(activities: ExistingActivity[], key: string, peerKey: string): ActivityUpdate[] {
  const nodes = investmentNodes(activities);
  const node = nodes.find((node) => node.key === key);
  const peer = node && investmentCandidates(node, nodes, false).find((peer) => peer.key === peerKey);
  if (!node || !peer || node.metadata.investment?.peerKey || node.metadata.investment?.noLink)
    throw new Error("候选金额、账户、状态或关联已变化，请刷新核对");
  const updates: ActivityUpdate[] = [];
  for (const current of [node, peer]) {
    current.metadata.investment!.peerKey = current === node ? peer.key : node.key;
    updates.push(patch(current));
    if (current.metadata.investment!.role === "funding") for (const activity of activities) {
      if (readSources(activity).some((source) => sourceKey(source) === sourceKey(current.source)) && value(activity).booking.component === "counterpart")
        updates.push(patch({ ...current, activity, metadata: { ...value(activity), investment: current.metadata.investment } }));
    }
  }
  return updates;
}
