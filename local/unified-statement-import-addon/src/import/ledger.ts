import type { Account, Activity, ActivityCreate, ActivityUpdate, AssetResolutionInput } from "@wealthfolio/addon-sdk";
import type { DraftLeg } from "../ant-fund/import-model";
import { legacyOrder, addFundingCounterpart, applyInvestmentLinks, fundPreview, investmentCashKind, isInvestmentCash, investmentTreatment, type InvestmentTreatment, type ImportOptions, type InvestmentLink } from "./investments";
import { applyAssociations, type Association } from "./associations";
import { normalizeAmount } from "../parsers/csv";
import {
  entryActivityTypes,
  type EntryKind,
  type StatementRow,
  type StatementSource,
} from "../parsers/types";
import { getStatementParser } from "../parsers";
import { decimal, compare } from "../parsers/decimal";
import { applyRules, type ImportRule } from "./rules";
import { resolveAccount, type Mappings } from "./account-matching";
import { classifyWalletSource, findTrackedWalletAccount, walletSkipReason } from "./wallet";
import type { SkippedReason } from "./buckets";
export type { Mappings } from "./account-matching";

export const METADATA_KEY = "unifiedStatementImport";
export const MAPPING_KEY = "payment-account-mappings-v1";
export const MAPPING_V2_KEY = "payment-account-mappings-v2";
export type ExistingActivity = Pick<Activity, "id" | "metadata"> &
  Partial<
    Pick<
      Activity,
      "accountId" | "activityType" | "activityTypeOverride" | "amount" | "currency" | "activityDate" |
      "isUserModified" | "status" | "needsReview" | "assetId" | "quantity" | "unitPrice" | "fee" | "tax" | "notes" | "sourceGroupId"
    >
  > & { assetSymbol?: string; comment?: string | null; subtype?: string | null; date?: string | Date };
export function activityDate(activity: ExistingActivity): string {
  return activity.activityDate ?? (activity.date instanceof Date ? activity.date.toISOString() : activity.date ?? "");
}
export interface RowDecision {
  group?: import("./reconciliation").GroupDecision;
  identityNewFor?: string;
  // D14：投顾调仓默认跳过，用户显式选择后才导入。
  includeRebalance?: boolean;
  investmentTreatment?: InvestmentTreatment;
  fundLegs?: DraftLeg[];
  fundAssets?: Record<string, AssetResolutionInput>;
  fundChecked?: string;
  fundError?: string;
  investmentAccountId?: string;
  investmentPeerKey?: string;
  noInvestmentLink?: boolean;
  cancelledAssociations?: string[];
  feeConfirmed?: boolean;
  feeAccountId?: string;
  feeAmount?: string;
  accountId?: string;
  kind?: EntryKind;
  amount?: string;
  confirmed?: boolean;
  excluded?: boolean;
}
export type Decisions = Record<string, RowDecision>;
export const rowKey = (row: StatementRow): string => row.rowId ?? String(row.source.lineNumber);
export type PreviewStatus = "ready" | "duplicate" | "excluded" | "review" | "error";
export interface PreviewRow {
  groups?: import("./reconciliation").TransactionGroup[];
  repair?: import("./repair").Repair;
  matchedSource?: string;
  identityConflict?: { signature: string; historicalCount: number; incomingCount: number; files: string[] };
  investmentLink?: InvestmentLink;
  association?: Association;
  updates?: ActivityUpdate[];
  row: StatementRow;
  accountId: string;
  kind?: EntryKind;
  amount: string;
  status: PreviewStatus;
  reason: string;
  // 未导入原因分类，供“未导入”清单分组；重复/格式错误由 buckets 兜底归类。
  skip?: SkippedReason;
  create?: ActivityCreate;
  creates?: ActivityCreate[];
  existingIds?: string[];
}

export function restoreMappings(value: string | null, accounts: Account[]): Mappings {
  if (!value) return {};
  const parsed: unknown = JSON.parse(value);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("账户映射配置格式不正确，请重置映射。");
  const available = new Set(accounts.map((account) => account.id));
  return Object.fromEntries(
    Object.entries(parsed).filter(([, id]) => typeof id === "string" && available.has(id)),
  );
}

export function sourceKey(
  source: Pick<StatementSource, "system" | "recordId" | "sourceAccount">,
): string {
  return JSON.stringify(
    source.sourceAccount && (!["alipay", "wechat", "jd", "mt", "ant-fund", "tiantian-fund"].includes(source.system) ||
      source.recordId.startsWith("composite:") || source.recordId.startsWith("composite-occ:"))
      ? [source.system, source.sourceAccount, source.recordId]
      : [source.system, source.recordId],
  );
}

export function sourceFingerprint(source: StatementSource): string {
  return JSON.stringify([
    source.date,
    source.amount,
    source.currency,
    source.direction,
    source.paymentMethod,
    source.status,
    source.merchantOrderId,
    source.merchant,
    source.description,
    source.fee,
    source.balance,
    source.peerAccount,
    source.signedAmount,
  ]);
}

export function sourcesConflict(left: StatementSource, right: StatementSource): boolean {
  if (left.investment && right.investment) {
    const content = (source: StatementSource) => JSON.stringify(source.investment!.legs
      .map((leg) => [leg.activityType, leg.code, leg.date, decimal(leg.amount || "0"), decimal(leg.quantity || "0"), decimal(leg.fee || "0"), decimal(leg.tax || "0")])
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
    return content(left) !== content(right);
  }
  if (
    left.variantId === right.variantId ||
    (!left.variantId && right.variantId === "alipay-detail-csv") ||
    (!right.variantId && left.variantId === "alipay-detail-csv")
  )
    return sourceFingerprint(left) !== sourceFingerprint(right);
  const fields = [
    "date",
    "amount",
    "currency",
    "direction",
    "paymentMethod",
    "status",
    "merchantOrderId",
    "merchant",
    "description",
    "fee",
    "signedAmount",
  ] as const;
  return fields.some((field) =>
    Boolean(left[field] && right[field] && left[field] !== right[field]),
  );
}

const parsedSourcesCache = new WeakMap<object, StatementSource[]>();

export function readSources(activity: ExistingActivity): StatementSource[] {
  const metadata = activity.metadata?.[METADATA_KEY];
  if (metadata === undefined) return [];
  if (metadata && typeof metadata === "object") {
    const cached = parsedSourcesCache.get(metadata);
    if (cached) return cached;
  }
  if (
    !metadata ||
    typeof metadata !== "object" ||
    !("version" in metadata) ||
    metadata.version !== 1 ||
    !("sources" in metadata) ||
    !Array.isArray(metadata.sources)
  )
    throw new Error("已有账目包含不兼容的导入来源信息，已停止检测；请先检查该插件版本。");
  const sources: StatementSource[] = [];
  for (const source of metadata.sources) {
    if (
      !source ||
      typeof source !== "object" ||
      [
        "system",
        "recordId",
        "date",
        "amount",
        "currency",
        "direction",
        "paymentMethod",
        "status",
        "merchantOrderId",
        "merchant",
        "description",
      ].some((key) => typeof source[key] !== "string") ||
      [
        "variantId",
        "platform",
        "sourceAccount",
        "sheetName",
        "balance",
        "peerAccount",
        "txType",
        "relatedId",
        "fee",
        "datePrecision",
        "signedAmount",
        "transactionAmount",
        "transactionCurrency",
        "compositeBaseId",
        "compositeDocumentDigest",
        "statementDigest",
      ].some((key) => source[key] !== undefined && typeof source[key] !== "string") ||
      (source.statementDigest !== undefined && !/^[a-f0-9]{64}$/.test(source.statementDigest)) ||
      ["pageNumber", "pageLineNumber"].some((key) => source[key] !== undefined && (!Number.isInteger(source[key]) || Number(source[key]) < 1)) ||
      (source.compositeOccurrence !== undefined && (!Number.isInteger(source.compositeOccurrence) || Number(source.compositeOccurrence) < 1)) ||
      (source.compositeBaseId !== undefined && (!source.compositeIdentity || !/^composite:[a-f0-9]{64}$/.test(source.compositeBaseId) ||
        !/^[a-f0-9]{64}$/.test(source.compositeDocumentDigest ?? "") || !source.compositeOccurrence ||
        (source.statementDigest !== undefined && source.statementDigest !== source.compositeDocumentDigest) ||
        source.recordId !== `composite-occ:${source.compositeBaseId.slice(10)}:${source.compositeDocumentDigest}:${source.compositeOccurrence}`)) ||
      (source.recordId.startsWith("composite-occ:") && source.compositeBaseId === undefined) ||
      (source.compositeBaseId === undefined && (source.compositeDocumentDigest !== undefined || source.compositeOccurrence !== undefined)) ||
      (source.compositeIdentity !== undefined && typeof source.compositeIdentity !== "boolean")
    )
      throw new Error("已有账目的导入来源信息不完整，已停止检测。");
    if (source.investment !== undefined) {
      const investment = source.investment;
      if (!investment || typeof investment.orderId !== "string" || typeof investment.purpose !== "string" ||
        !Array.isArray(investment.legs) || investment.legs.some((leg: Record<string, unknown>) =>
          !leg || ["code", "date", "activityType", "amount", "quantity", "fee"].some((field) => typeof leg[field] !== "string")))
        throw new Error("已有基金来源信息不完整，已停止检测。");
    }
    sources.push(source as StatementSource);
  }
  parsedSourcesCache.set(metadata as object, sources);
  return sources;
}

function baseCompositeKey(source: StatementSource): string {
  return source.compositeIdentity
    ? JSON.stringify([source.system, source.sourceAccount ?? "", source.compositeBaseId ?? source.recordId])
    : "";
}

export type HistoryIndex = ReturnType<typeof indexHistoricalActivities>;
export function indexHistoricalActivities(activities: ExistingActivity[]) {
  const legacy = new Map<string, ExistingActivity[]>();
  const byAmount = new Map<string,ExistingActivity[]>();
  const existing = new Map<string, { id: string; source: StatementSource; component: string; activity: ExistingActivity }[]>();
  const historicalGroups = new Map<string, Map<string, StatementSource>>();
  for (const activity of activities) {
    if (!activity.metadata?.[METADATA_KEY]) {
      const order = legacyOrder(activity);
      if (order) legacy.set(order, [...(legacy.get(order) ?? []), activity]);
    }
    const stored=activity.metadata?.[METADATA_KEY] as {association?:{originalAmount?:string};booking?:{amount?:string}}|undefined;
    const amount=stored?.association?.originalAmount ?? stored?.booking?.amount;
    if(amount) {
      const bucket=decimal(amount);
      if(!byAmount.has(bucket)) byAmount.set(bucket,[]);
      byAmount.get(bucket)!.push(activity);
    }
    for (const source of readSources(activity)) {
      const key = sourceKey(source);
      const metadata = activity.metadata?.[METADATA_KEY] as { booking?: { component?: string } };
      const component = metadata.booking?.component ?? "main";
      if (!["main", "fee", "counterpart"].includes(component) && !/^trade:(BUY|SELL|DIVIDEND):\d{6}$/.test(component))
        throw new Error("已有账目的导入组成部分不兼容。");
      existing.set(key, [...(existing.get(key) ?? []), { id: activity.id, source, component, activity }]);
      if (source.compositeIdentity && ["main", "counterpart"].includes(component)) {
        const group = historicalGroups.get(baseCompositeKey(source)) ?? new Map<string, StatementSource>();
        group.set(key, source);
        historicalGroups.set(baseCompositeKey(source), group);
      }
    }
  }
  return { existing, historicalGroups, legacy, byAmount };
}

export function buildPreview(
  rows: StatementRow[],
  accounts: Account[],
  activities: ExistingActivity[],
  mappings: Mappings,
  decisions: Decisions,
  rules: ImportRule[] = [],
  options: ImportOptions = {},
): PreviewRow[] {
  const matchesByRow = new Map(rows.map(row=>[rowKey(row),row.error ? undefined : applyRules(row.source,rules)]));
  if (rules.length) {
    decisions={...decisions};
    for (const row of rows) {
      const key=rowKey(row), rule=matchesByRow.get(key), prior=decisions[key];
      if(!rule || rule.ignored || row.source.investment || classifyWalletSource(row.source)) continue;
      if(rule.action || rule.investmentAccountId) decisions[key]={
        ...prior,
        kind:prior?.kind ?? (rule.action==="transfer" || row.transfer ? undefined:rule.action),
        investmentTreatment:prior?.investmentTreatment ?? (!prior?.kind ? rule.action : undefined),
        investmentAccountId:prior?.investmentAccountId ?? rule.investmentAccountId,
      };
    }
  }
  const investmentHint = (row: StatementRow) => isInvestmentCash(row) ||
    (!row.source.investment && !row.walletRule && decisions[rowKey(row)]?.investmentTreatment==="transfer");
  rows = rows.map((row) => {
    // 钱包类资金：收益发放记为收入；划转若用户已单独建账户跟踪（如余额宝/招商银行理财/零钱通）则保留为转账/投资资金，否则默认不入账。
    const wallet = classifyWalletSource(row.source);
    if (wallet && !row.error && row.parseStatus !== "fatal") {
      if (wallet.class === "income")
        return { ...row, walletRule: wallet.rule, kind: "income" as const, transfer: false,
          defaultExcluded: false, unsupportedReason: undefined,
          parseStatus: row.parseStatus === "hardSkip" ? row.parseStatus : "ok" as const,
          skipReason: walletSkipReason(wallet) };
      const trackedWallet = findTrackedWalletAccount(wallet.kind, accounts);
      if (!trackedWallet) {
        return { ...row, walletRule: wallet.rule, investmentCandidate: false, transfer: false,
          defaultExcluded: true, unsupportedReason: undefined,
          parseStatus: row.parseStatus === "hardSkip" ? row.parseStatus : "softSkip" as const,
          skipReason: walletSkipReason(wallet) };
      }
      if (wallet.kind === "zhaozhaobao" && trackedWallet.accountType === "SECURITIES" && options.recognizeInvestments) {
        const treatment = investmentTreatment(row, decisions[rowKey(row)] ?? {}) ?? "transfer";
        return { ...row, walletRule: wallet.rule, investmentCandidate: true,
          defaultExcluded: false, unsupportedReason: undefined,
          parseStatus: row.parseStatus === "hardSkip" ? row.parseStatus : "ok" as const,
          transfer: treatment === "transfer",
          kind: treatment === "transfer" ? investmentCashKind(row) : treatment };
      }
      const desc = `${row.source.txType ?? ""} ${row.source.description}`;
      const walletKind = row.kind === "transferIn" || row.kind === "transferOut"
        ? row.kind
        : /转出/.test(desc) && !/转入/.test(desc)
          ? "transferIn"
          : /转入/.test(desc)
            ? "transferOut"
            : investmentCashKind(row);
      return { ...row, walletRule: wallet.rule, investmentCandidate: false, transfer: true,
        kind: walletKind, defaultExcluded: false, unsupportedReason: undefined,
        parseStatus: row.parseStatus === "hardSkip" ? row.parseStatus : "ok" as const,
        reviewReason: row.reviewReason || `检测到独立账户“${trackedWallet.name}”，请确认转账方向与实际账户` };
    }
    // 投资关键词只打标签；开关关闭时按普通收支处理，不再排除整行。
    if (!options.recognizeInvestments || !investmentHint(row) || row.error || row.excluded || row.parseStatus === "fatal" || row.parseStatus === "hardSkip") return row;
    const treatment = investmentTreatment(row, decisions[rowKey(row)] ?? {});
    const canRestore = Boolean(treatment && !row.unsupportedReason);
    return { ...row, investmentCandidate: true,
      defaultExcluded: canRestore ? false : row.defaultExcluded,
      parseStatus: canRestore && row.parseStatus === "softSkip" ? "ok" as const : row.parseStatus,
      transfer: treatment === "transfer" ? true : treatment ? false : row.transfer,
      kind: treatment === "transfer" ? investmentCashKind(row) : treatment ?? undefined };
  });
  const accountsById = new Map(accounts.map((account) => [account.id, account]));
  const index = options.history ?? indexHistoricalActivities(activities);
  const { existing, historicalGroups } = index;
  const baseKey = baseCompositeKey;
  // A previously resolved one-row excerpt must keep the occurrence identity on
  // re-import, even though that excerpt does not itself contain a collision.
  rows = rows.map((row) => {
    const source = row.source;
    if (!source.compositeIdentity || source.compositeBaseId || !source.statementDigest || !source.recordId.startsWith("composite:")) return row;
    const history = historicalGroups.get(baseKey(source));
    const prior = [...(history?.values() ?? [])].find((stored) => stored.compositeDocumentDigest === source.statementDigest && stored.compositeOccurrence === 1);
    if (!prior && !decisions[rowKey(row)]?.identityNewFor) return row;
    return { ...row, source: { ...source, compositeBaseId: source.recordId, compositeDocumentDigest: source.statementDigest,
      compositeOccurrence: 1, recordId: `composite-occ:${source.recordId.slice(10)}:${source.statementDigest}:1` } };
  });
  const batch = new Map<string, StatementSource[]>();
  const incomingGroups = new Map<string, StatementRow[]>();
  for (const { source } of rows) {
    if (source.recordId) {
      const key = sourceKey(source);
      batch.set(key, [...(batch.get(key) ?? []), source]);
    }
  }
  for (const row of rows) if (row.source.compositeIdentity) {
    const key = baseKey(row.source);
    incomingGroups.set(key, [...(incomingGroups.get(key) ?? []), row]);
  }
  const seen = new Set<string>();
  const preview = rows.map((row) => {
    const { source } = row;
    const decision = decisions[rowKey(row)] ?? {};
    const rule = matchesByRow.get(rowKey(row)) ?? {accountId:undefined,ignored:false,matched:[]};
    const accountId =
      decision.accountId ??
      resolveAccount(source.paymentMethod, accounts, mappings, source, rule.accountId).accountId;
    const kind = row.investmentCandidate && investmentTreatment(row, decision) !== "transfer"
      ? row.kind : decision.kind ?? row.kind;
    let amount = decision.amount ?? source.amount;
    const result = (
      status: PreviewStatus,
      reason: string,
      create?: ActivityCreate,
      skip?: SkippedReason,
    ): PreviewRow => ({ row, accountId, kind, amount, status, reason, create, ...(skip ? { skip } : {}) });
    const hardSkip = row.parseStatus === "hardSkip" || row.excluded;
    // 显式人工排除优先于默认硬跳过。
    if (decision.excluded) return result("excluded", "用户排除", undefined, "user");
    // 已关闭/已撤销流水默认不入账，但可人工恢复；恢复后仍需确认。
    if (hardSkip && decision.excluded !== false)
      return result("excluded", `${source.status || "交易关闭"}，未导入`, undefined, "closed");
    if (row.walletRule && row.defaultExcluded && decision.excluded !== false)
      return result("excluded", row.skipReason ?? "钱包内部划转，默认不入账", undefined, "wallet");
    if (
      !options.recognizeInvestments &&
      investmentHint(row) &&
      !row.error &&
      row.parseStatus !== "fatal" &&
      decision.excluded !== false
    )
      return result(
        "excluded",
        "疑似投资相关流水，当前未开启“识别投资交易流水”，默认不按普通收支导入；可开启开关按投资处理",
        undefined,
        "investment-off",
      );
    if (row.investmentCandidate && !investmentTreatment(row, decision))
      return result("review", "疑似投资相关流水，请选择处理方式");
    if (
      (row.parseStatus ? row.parseStatus === "softSkip" : row.defaultExcluded) &&
      decision.excluded !== false
    )
      return result("excluded", row.skipReason ?? "不计收支，默认跳过个人记账", undefined,
        row.walletRule ? "wallet" : row.transfer ? "transfer-default" : "neutral");
    if (rule.ignored && decision.excluded !== false)
      return result("excluded", `规则忽略：${rule.matched.join("、")}`, undefined, "rule");
    if (source.investment) {
      // D14：投顾调仓属于货币基金份额互换，默认跳过；可在“未导入”清单中恢复。
      if (/调仓/.test(source.investment.purpose) && decision.includeRebalance !== true)
        return result("excluded", "投顾调仓（货币基金份额互换），默认不导入；恢复后可按转换明细核对", undefined, "rebalance");
      if (batch.get(sourceKey(source))?.some((other) => sourcesConflict(source, other)))
        return result("error", "同批基金订单来源内容冲突，请核对");
      if (seen.has(sourceKey(source))) return result("duplicate", "本批次已有相同基金订单");
      const investment = fundPreview(row, accountId, accounts, activities, decision, index);
      if (investment.status === "ready") seen.add(sourceKey(source));
      return investment;
    }
    if (row.parseStatus === "fatal" || row.error)
      return result("error", row.error ?? "来源行格式错误，请修正原文件或明确跳过");
    if (row.unsupportedReason) return result("review", row.unsupportedReason);
    if (row.identityReason) return result("review", row.identityReason);
    if (!source.recordId) return result("review", "缺少交易订单号，请排除并核实原始账单");
    const key = sourceKey(source);
    const matches = existing.get(key) ?? [];
    if (
      ["main", "fee", "counterpart"].some(
        (component) =>
          new Set(matches.filter((match) => match.component === component).map(({ id }) => id))
            .size > 1,
      )
    )
      return result("review", "同一订单已关联多笔账目，请先核对");
    if (
      batch.get(key)?.some((other) => sourcesConflict(other, source)) ||
      matches.some(({ source: stored }) => sourcesConflict(stored, source))
    )
      return result("error", "来源订单内容冲突，不会覆盖已有账目");
    if (
      source.compositeIdentity &&
      rows.some(
        (other) =>
          other !== row &&
          sourceKey(other.source) === key &&
          (other.rowId ? JSON.parse(other.rowId)[0] : other.source.fileName) ===
            (row.rowId ? JSON.parse(row.rowId)[0] : source.fileName),
      )
    )
      return result("review", "复合身份存在多笔相同流水，请补充稳定参考号或跳过");
    if (source.compositeIdentity) {
      const group = incomingGroups.get(baseKey(source)) ?? [];
      const history = historicalGroups.get(baseKey(source)) ?? new Map<string, StatementSource>();
      const digest = source.compositeDocumentDigest ?? source.statementDigest;
      const sameDocument = (other: StatementSource) => !!digest &&
        digest === (other.compositeDocumentDigest ?? other.statementDigest);
      const fileId = row.rowId ? JSON.parse(row.rowId)[0] : source.fileName;
      const otherRows = group.filter((other) => !other.excluded && !decisions[rowKey(other)]?.excluded &&
        (other.rowId ? JSON.parse(other.rowId)[0] : other.source.fileName) !== fileId && !sameDocument(other.source));
      const foreignHistory = [...history.entries()].filter(([, stored]) => !sameDocument(stored));
      const multiple = !!source.compositeBaseId || group.some((item) => !!item.source.compositeBaseId) ||
        [...history.values()].some((item) => !!item.compositeBaseId) || (!!digest && (foreignHistory.length > 0 || otherRows.length > 0));
      const exactOccurrence = matches.some(({ source: stored, component }) => (component === "main" || component === "counterpart") &&
        (!!source.compositeBaseId || sameDocument(stored)));
      if (multiple && !exactOccurrence && (foreignHistory.length || otherRows.length)) {
        const signature = JSON.stringify([baseKey(source), [...foreignHistory.map(([id]) => id)].sort(),
          otherRows.map((other) => [other.source.compositeDocumentDigest ?? other.source.statementDigest ?? other.source.fileName,
            rowKey(other)]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))]);
        if (decision.identityNewFor !== signature) return { ...result("review", "不同账单含有相同内容的多笔流水，无法确定是否已入账"),
          identityConflict: { signature, historicalCount: foreignHistory.length, incomingCount: otherRows.length,
            files: [...new Set([...foreignHistory.map(([, stored]) => stored.fileName), ...otherRows.map((other) => other.source.fileName)])] } };
      }
    }
    const hasMain = matches.some((match) => match.component === "main");
    const hasFee = matches.some((match) => match.component === "fee");
    const hasCounterpart = matches.some((match) => match.component === "counterpart");
    const investmentFunding = row.investmentCandidate && investmentTreatment(row, decision) === "transfer";
    const repairFunding = !!source.compositeBaseId && investmentFunding && hasMain !== hasCounterpart;
    const hasSourceFee = source.fee !== undefined && compare(source.fee, "0") > 0;
    if (hasMain && investmentFunding && !hasCounterpart && !repairFunding)
      return result("review", "已有投资资金转账缺少对侧，请先核对历史流水");
    if (hasMain && (!hasSourceFee || hasFee) && !repairFunding)
      return {
        ...result("duplicate", "此订单已经导入，保留现有账目", undefined, "duplicate"),
        existingIds: matches.map((match) => match.id),
      };
    if (seen.has(key)) return result("duplicate", "本批次已有相同订单", undefined, "duplicate");
    // Only claim a batch key when a row can actually be submitted.
    if (!kind) return result("review", "请选择收入、支出或退款");
    const account = accountsById.get(accountId);
    if (!account) return result("review", "请选择账户");
    try {
      amount = source.system === "alipay" ? normalizeAmount(amount) : decimal(amount);
      if (compare(amount, "0") < 0) throw new Error("确认金额不能为负数");
    } catch {
      return result("error", "确认金额格式不正确");
    }
    if (amount === "0.00") return result("review", "零金额记录不提交");
    if (hardSkip && !decision.confirmed)
      return result("review", "交易已关闭或已撤销，确认无误后才会导入");
    if (!options.recognizeInvestments && investmentHint(row) && !decision.confirmed)
      return result("review", "疑似投资流水，若确需按普通收支导入请核对确认，或开启“识别投资交易流水”");
    if (row.reviewReason && !decision.confirmed) return result("review", row.reviewReason);
    // Investment funding has its direction and both accounts configured in the
    // mapping step. Ordinary transfers still require a separate confirmation.
    const mappedInvestmentTransfer = row.investmentCandidate && investmentTreatment(row, decision) === "transfer";
    if (
      (row.transfer || kind === "transferIn" || kind === "transferOut") &&
      ((!decision.confirmed && !mappedInvestmentTransfer) || !["transferIn", "transferOut"].includes(kind))
    )
      return result("review", "请确认转账方向及实际账户，不得作为普通收支导入");
    if (hasSourceFee && (!decision.feeConfirmed || !accountsById.has(decision.feeAccountId ?? "")))
      return result("review", "请确认主流水金额、手续费金额及实际扣费账户");
    const comment = [
      source.merchant,
      source.description,
      source.remark,
      source.category.trim() && getStatementParser(source.system).categoryLabel
        ? `${getStatementParser(source.system).categoryLabel}：${source.category.trim()}`
        : "",
      `${getStatementParser(source.system).recordIdLabel}：${source.recordId}`,
    ]
      .filter(Boolean)
      .join(" · ");
    const create: ActivityCreate = {
      accountId,
      activityType: entryActivityTypes[kind],
      ...(kind === "refund" ? { subtype: "REFUND" } : {}),
      activityDate: source.date,
      amount,
      currency: source.currency,
      status: "POSTED",
      comment,
      metadata: {
        [METADATA_KEY]: {
          version: 1,
          sources: [source],
          booking: {
            kind,
            amount,
            accountId,
            component: "main",
            confirmed: Boolean(decision.confirmed),
            comment,
          },
        },
      },
    };
    const creates = hasMain ? [] : [create];
    if (hasSourceFee && !hasFee) {
      let fee: string;
      try {
        fee = decimal(decision.feeAmount ?? source.fee!);
      } catch {
        return result("error", "手续费金额格式不正确");
      }
      if (compare(fee, "0") <= 0) return result("error", "手续费必须大于零");
      creates.push({
        ...create,
        accountId: decision.feeAccountId!,
        activityType: "FEE",
        subtype: undefined,
        amount: fee,
        comment: `${create.comment} · 手续费`,
        metadata: {
          [METADATA_KEY]: {
            version: 1,
            sources: [source],
            booking: { component: "fee", amount: fee, accountId: decision.feeAccountId },
          },
        },
      });
    }
    seen.add(key);
    return {
      ...result("ready", "已就绪", repairFunding ? create : creates[0]),
      creates,
      existingIds: matches.map((match) => match.id),
    };
  });
  // 基金文件本身即表达投资意图；银行行只有开启识别时才生成投资资金转账。
  if (options.recognizeInvestments || preview.some((entry) => entry.row.source.investment)) {
    for (const entry of preview)
      if (entry.row.investmentCandidate && investmentTreatment(entry.row, decisions[rowKey(entry.row)] ?? {}) === "transfer")
        addFundingCounterpart(
          entry,
          decisions[rowKey(entry.row)] ?? {},
          accounts,
          entry.row.source.compositeBaseId
            ? (existing.get(sourceKey(entry.row.source)) ?? [])
                .filter((match) => ["main", "counterpart"].includes(match.component))
                .map((match) => match.activity)
            : [],
          options.investmentMappings,
        );
    return applyInvestmentLinks(applyAssociations(preview, activities, decisions), activities, decisions);
  }
  return applyAssociations(preview, activities, decisions);
}

export function previewSignature(preview: PreviewRow[]): string {
  return JSON.stringify(
    preview.map(({ row, accountId, status, reason, create, creates, updates, groups, repair, matchedSource }) => [
      rowKey(row),
      accountId,
      status,
      reason, groups, repair, matchedSource,
      create,
      creates,
      updates,
    ]),
  );
}
