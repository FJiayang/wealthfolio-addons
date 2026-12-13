import { businessDay, evidence, hold, matchGroup } from "./reconciliation";
import { investmentInstitution, type InvestmentLink } from "./investments";
import { proposeRepair } from "./repair";
import type { ActivityCreate, ActivityUpdate } from "@wealthfolio/addon-sdk";
import { getStatementParser } from "../parsers";
import { profiles } from "../parsers/profiles";
import { compare, decimal } from "../parsers/decimal";
import type { StatementSource } from "../parsers/types";
import {
  METADATA_KEY,
  activityDate,
  readSources,
  rowKey,
  sourceKey,
  type Decisions,
  type ExistingActivity,
  type PreviewRow,
} from "./ledger";

export interface Association {
  peerSourceKey: string;
  role: "payment" | "bank";
  originalAmount: string;
  originalBankComment?: string;
}
interface ImportMetadata {
  version: 1;
  sources: StatementSource[];
  booking: {
    component: string;
    kind?: string;
    amount: string;
    accountId: string;
    confirmed?: boolean;
    comment?: string;
  };
  investment?: InvestmentLink;
  association?: Association;
  cancelledAssociations?: string[];
}
interface Node {
  key: string;
  source: StatementSource;
  metadata: ImportMetadata;
  accountId: string;
  amount: string;
  activity?: ExistingActivity;
  create?: ActivityCreate;
  entry?: PreviewRow;
  comment?: string;
  protected?: boolean;
}
const paymentSystems = new Set(["alipay", "wechat", "jd", "mt"]);

function paymentSemanticSegments(source: StatementSource): string[] {
  const categoryLabel = getStatementParser(source.system).categoryLabel;
  return [
    source.merchant.trim(),
    source.description.trim(),
    source.category.trim() && categoryLabel ? `${categoryLabel}：${source.category.trim()}` : "",
  ].filter(Boolean);
}

export function enrichBankComment(bankComment: string, paymentSource: StatementSource): string {
  const existing = bankComment
    .split(" · ")
    .map((part) => part.trim())
    .filter(Boolean);
  const existingSet = new Set(existing);
  const additions = paymentSemanticSegments(paymentSource).filter((part) => !existingSet.has(part));
  return [...additions, ...existing].join(" · ");
}

function bankCommentUntouched(
  activity: ExistingActivity,
  source: StatementSource,
  value: ImportMetadata,
): boolean {
  const current = (activity.notes ?? activity.comment ?? "").trim();
  if (!current) return true;
  if (value.booking.comment !== undefined) return current === value.booking.comment.trim();
  return Boolean(source.recordId && current.includes(source.recordId));
}

function metadata(activity: Pick<ExistingActivity, "metadata">): ImportMetadata {
  const value = activity.metadata?.[METADATA_KEY] as ImportMetadata;
  const association = value?.association;
  if (
    association !== undefined &&
    (!association ||
      typeof association.peerSourceKey !== "string" ||
      !["payment", "bank"].includes(association.role) ||
      typeof association.originalAmount !== "string" ||
      compare(association.originalAmount, "0") <= 0 ||
      (association.originalBankComment !== undefined && typeof association.originalBankComment !== "string"))
  )
    throw new Error("已有账目的关联信息不完整，请核对后再导入。");
  if (
    value?.cancelledAssociations !== undefined &&
    (!Array.isArray(value.cancelledAssociations) ||
      value.cancelledAssociations.some((key) => typeof key !== "string"))
  )
    throw new Error("已有账目的取消关联信息不完整，请核对后再导入。");
  return value;
}

function update(
  activity: ExistingActivity,
  value: ImportMetadata,
  amount = String(activity.amount),
  comment?: string,
): ActivityUpdate {
  if (!activity.accountId || !activity.activityType || !activityDate(activity) || !activity.currency)
    throw new Error("已有账目缺少更新所需的账户、日期或币种，请刷新核对。");
  return {
    id: activity.id,
    accountId: activity.accountId,
    activityType: activity.activityType,
    activityDate: activityDate(activity),
    currency: activity.currency,
    amount,
    ...(comment !== undefined ? { comment } : {}),
    metadata: { [METADATA_KEY]: value },
  };
}

function unchanged(activity: ExistingActivity, source: StatementSource, value: ImportMetadata) {
  return (
    value?.booking?.component === "main" &&
    value.booking.kind === "expense" &&
    activity.accountId === value.booking.accountId &&
    (activity.activityTypeOverride ?? activity.activityType) === "WITHDRAWAL" &&
    activity.currency === source.currency &&
    activity.amount != null &&
    compare(String(activity.amount), value.booking.amount) === 0 &&
    new Date(activityDate(activity)).getTime() === new Date(source.date).getTime()
  );
}

function eligible(node: Node) {
  const source = node.source;
  if (compare(node.amount, "0") <= 0 || (node.source.fee && compare(node.source.fee, "0") > 0)) return false;
  if (
    node.entry?.skip === "investment-off" ||
    (node.entry?.row.investmentCandidate && node.entry.status === "review")
  )
    return true;
  if (node.metadata.investment?.role === "funding") return true;
  if (node.entry && !["ready", "duplicate"].includes(node.entry.status)) return false;
  if (
    node.metadata.booking.kind !== "expense" ||
    (source.fee && compare(source.fee, "0") > 0) ||
    /转账|还款|充值|提现|退款|退货|理财|基金|证券|申购|赎回|TRANSFER|REFUND|REVERSAL/i.test(
      `${source.txType ?? ""} ${source.description} ${source.status}`,
    )
  )
    return false;
  if (paymentSystems.has(source.system))
    return (
      /银行|信用卡|储蓄卡|借记卡|贷记卡|HSBC|BMO|\bTD\b|VISA|MASTERCARD/i.test(source.paymentMethod) &&
      !/余额|零钱|花呗|白条|信用购|亲属卡/.test(source.paymentMethod)
    );
  return profiles.some((profile) => profile.bank && profile.channel === source.system);
}

function matches(payment: Node, bank: Node) {
  if (
    payment.accountId !== bank.accountId ||
    payment.source.currency !== bank.source.currency ||
    compare(payment.amount, bank.amount) !== 0 ||
    payment.metadata.cancelledAssociations?.includes(bank.key) ||
    bank.metadata.cancelledAssociations?.includes(payment.key)
  )
    return false;
  if (payment.source.datePrecision === "date" || bank.source.datePrecision === "date")
    return businessDay(payment.source) === businessDay(bank.source);
  return Math.abs(new Date(payment.source.date).getTime() - new Date(bank.source.date).getTime()) <= 300_000;
}

export function applyAssociations(
  preview: PreviewRow[],
  activities: ExistingActivity[],
  decisions: Decisions,
): PreviewRow[] {
  if (!preview.length) return preview;
  const counterparts = new Map(
    activities
      .filter((a) => a.sourceGroupId && metadata(a)?.booking?.component === "counterpart")
      .map((a) => [a.sourceGroupId, a]),
  );
  const entries = new Map(preview.map((entry) => [sourceKey(entry.row.source), entry]));
  const nodes = new Map<string, Node>();
  const collisions = new Set<string>();
  const owners = new Map<string, PreviewRow>();
  const updates = new Map<string, ActivityUpdate>();
  const add = (node: Node) => {
    if (nodes.has(node.key)) collisions.add(node.key);
    else nodes.set(node.key, node);
  };
  for (const activity of activities) {
    const sources = readSources(activity);
    if (sources.length !== 1) continue;
    const value = metadata(activity);
    if (!value || value.booking.component !== "main") continue;
    const funding = value.investment?.role === "funding";
    if (!funding && value.booking.kind !== "expense") continue;
    const protectedActivity = funding
      ? activity.isUserModified === true ||
        activity.accountId !== value.booking.accountId ||
        !activity.sourceGroupId ||
        activity.amount == null ||
        compare(String(activity.amount), value.booking.amount) !== 0 ||
        activity.currency !== sources[0].currency ||
        (activity.activityTypeOverride ?? activity.activityType) !==
          (value.booking.kind === "transferIn" ? "TRANSFER_IN" : "TRANSFER_OUT")
      : activity.isUserModified === true || !unchanged(activity, sources[0], value);
    const key = sourceKey(sources[0]);
    add({
      key,
      source: sources[0],
      metadata: structuredClone(value),
      accountId: value.booking.accountId!,
      protected: protectedActivity,
      amount: value.association?.originalAmount ?? value.booking.amount,
      activity,
      entry: entries.get(key),
    });
  }
  for (const entry of preview) {
    const create =
      entry.creates?.find(
        (create) =>
          (create.metadata as Record<string, ImportMetadata>)?.[METADATA_KEY]?.booking.component === "main",
      ) ?? entry.create;
    if (
      (entry.skip === "investment-off" || (entry.row.investmentCandidate && entry.status === "review")) &&
      entry.accountId &&
      !entry.row.error
    ) {
      const source = entry.row.source,
        key = sourceKey(source);
      if (!nodes.has(key))
        add({
          key,
          source,
          entry,
          accountId: entry.accountId,
          amount: source.amount,
          metadata: {
            version: 1,
            sources: [source],
            booking: { component: "main", accountId: entry.accountId, amount: source.amount },
          },
        });
    }
    if (entry.status !== "ready" || !create || entry.row.unsupportedReason) continue;
    const value = (create.metadata as Record<string, ImportMetadata>)[METADATA_KEY];
    if (!value || value.booking.component !== "main" || (entry.row.transfer && !value.investment)) continue;
    const key = sourceKey(entry.row.source);
    if (nodes.get(key)?.activity) continue;
    add({
      key,
      source: entry.row.source,
      metadata: structuredClone(value),
      accountId: entry.accountId,
      amount: entry.amount,
      create,
      entry,
    });
  }
  for (const key of collisions) nodes.delete(key);
  const write = (node: Node) => {
    if (node.create) {
      node.create.amount = node.metadata.booking.amount;
      if (node.comment !== undefined) node.create.comment = node.comment;
      node.create.metadata = { [METADATA_KEY]: node.metadata };
      node.entry!.amount = node.metadata.booking.amount;
    } else if (node.activity) {
      updates.set(
        node.activity.id,
        update(node.activity, node.metadata, node.metadata.booking.amount, node.comment),
      );
    }
  };
  const cancel = (node: Node, peerKey: string) => {
    if (
      node.metadata.cancelledAssociations?.includes(peerKey) &&
      node.metadata.association?.peerSourceKey !== peerKey
    )
      return;
    node.metadata.cancelledAssociations = [
      ...new Set([...(node.metadata.cancelledAssociations ?? []), peerKey]),
    ];
    if (node.metadata.association?.peerSourceKey === peerKey) {
      node.metadata.booking.amount = node.metadata.association.originalAmount;
      if (
        node.metadata.association.role === "bank" &&
        node.metadata.association.originalBankComment !== undefined &&
        (!node.activity || bankCommentUntouched(node.activity, node.source, node.metadata))
      ) {
        node.comment = node.metadata.association.originalBankComment;
        node.metadata.booking.comment = node.comment;
      }
      delete node.metadata.association;
    }
    write(node);
  };
  for (const node of nodes.values()) {
    for (const peerKey of node.entry
      ? (decisions[rowKey(node.entry.row)]?.cancelledAssociations ?? [])
      : []) {
      cancel(node, peerKey);
      const peer = nodes.get(peerKey);
      if (peer) cancel(peer, node.key);
      if (node.entry) {
        if (node.activity) owners.set(node.activity.id, node.entry);
        if (peer?.activity) owners.set(peer.activity.id, node.entry);
      }
    }
  }
  const decorate = (node: Node) => {
    if (!node.entry || !node.metadata.association) return;
    node.entry.association = node.metadata.association;
    node.entry.amount = node.metadata.booking.amount;
    const peer = nodes.get(node.metadata.association.peerSourceKey);
    if (!peer || peer.metadata.association?.peerSourceKey !== node.key) {
      node.entry.reason = "关联流水已修改或不存在，请在已关联记录中核对";
      return;
    }
    node.entry.reason =
      node.metadata.association.role === "payment"
        ? "已自动关联银行扣款，此条记账金额为零，原始金额保留"
        : "已自动关联三方支付明细，保留实际扣款";
  };
  const candidates = [...nodes.values()].filter((node) => !node.metadata.association && eligible(node));
  const payments = candidates.filter((node) => paymentSystems.has(node.source.system));
  const banks = candidates.filter((node) => !paymentSystems.has(node.source.system));
  const amountKey = (node: Node) =>
    JSON.stringify([node.accountId, node.source.currency, decimal(node.amount)]);
  const banksByAmount = new Map<string, Node[]>();
  for (const bank of banks) {
    const key = amountKey(bank);
    if (!banksByAmount.has(key)) banksByAmount.set(key, []);
    banksByAmount.get(key)!.push(bank);
  }
  const choices = new Map(
    payments.map((payment) => [
      payment.key,
      (banksByAmount.get(amountKey(payment)) ?? []).filter(
        (bank) => (payment.entry || bank.entry) && matches(payment, bank),
      ),
    ]),
  );
  const uses = new Map<string, number>();
  for (const peers of choices.values())
    for (const bank of peers) uses.set(bank.key, (uses.get(bank.key) ?? 0) + 1);
  const describe = (node: Node) => ({
    key: node.key,
    source: node.source,
    amount: node.amount,
    accountId: node.accountId,
    historical: !!node.activity,
  });
  const pairs = payments.flatMap((payment) => {
    const peers = choices.get(payment.key)!;
    if (!peers.length) return [];
    const group = matchGroup(
      "payment",
      describe(payment),
      peers.map((bank) => ({
        ...describe(bank),
        ...evidence(payment.source, bank.source),
      })),
    );
    const decision = decisions[group.id]?.group;
    const first = peers[0];
    const institution = investmentInstitution(payment.source);
    const explicitFunding =
      institution &&
      institution === investmentInstitution(first.source) &&
      payment.metadata.investment &&
      first.metadata.investment;
    const auto =
      peers.length === 1 &&
      uses.get(first.key) === 1 &&
      (group.candidates[0].strength >= 3 || (explicitFunding && group.candidates[0].strength >= 2));
    const selected =
      decision?.action === "pair"
        ? peers.find((b) => b.key === decision.peer)
        : !decision && auto
          ? first
          : undefined;
    return [{ payment, peers, group, decision, selected }];
  });
  const taken = new Set<string>();
  const conflicts = new Set<string>();
  for (const { selected } of pairs)
    if (selected) {
      if (taken.has(selected.key)) conflicts.add(selected.key);
      taken.add(selected.key);
    }
  for (const { payment, peers, group, decision, selected } of pairs) {
    if (decision?.action === "independent") {
      for (const bank of peers) {
        cancel(payment, bank.key);
        cancel(bank, payment.key);
        const owner = payment.entry ?? bank.entry;
        if (owner && payment.activity) owners.set(payment.activity.id, owner);
        if (owner && bank.activity) owners.set(bank.activity.id, owner);
      }
      continue;
    }
    if (!selected || conflicts.has(selected.key)) {
      const remaining = peers.filter((b) => !taken.has(b.key) || conflicts.has(b.key));
      if (!remaining.length) continue;
      for (const n of [payment, ...remaining])
        if (n.entry && !n.activity && n.entry.skip !== "investment-off")
          hold(
            n.entry,
            group,
            decisions,
            peers.length > 1 || peers.some((b) => uses.get(b.key)! > 1)
              ? "多笔同额流水，请选择对应扣款"
              : group.candidates[0].reason,
          );
      continue;
    }
    const bank = selected;
    const owner = payment.create ? payment.entry : (bank.entry ?? payment.entry);
    if (!owner) continue;
    if (payment.entry?.skip === "investment-off" || bank.entry?.skip === "investment-off") {
      for (const n of [payment, bank])
        if (n.entry && !n.activity)
          Object.assign(n.entry, {
            status: "excluded",
            skip: "investment-off",
            reason: "关联投资凭据，投资识别关闭",
            creates: [],
            create: undefined,
          });
      continue;
    }
    if ([payment, bank].some((n) => n.entry?.status === "review" && n.entry.row.investmentCandidate)) {
      for (const n of [payment, bank])
        if (n.entry && !n.activity && n.entry.status === "ready")
          hold(n.entry, group, decisions, "对应投资资金尚未确认，请先补齐账户及方向");
      continue;
    }
    if (payment.metadata.investment || bank.metadata.investment) {
      const primary =
        payment.metadata.investment && (!bank.metadata.investment || payment.activity) ? payment : bank;
      const extra = primary === payment ? bank : payment;
      const a = investmentInstitution(primary.source),
        b = investmentInstitution(extra.source);
      const incompatible =
        extra.metadata.investment &&
        (extra.metadata.booking.kind !== primary.metadata.booking.kind ||
          extra.metadata.investment.investmentAccountId !==
            primary.metadata.investment!.investmentAccountId ||
          (a && b && a !== b));
      if (
        incompatible ||
        primary.protected ||
        (primary.metadata.booking.kind === "transferIn" && !extra.metadata.investment)
      ) {
        for (const n of [payment, bank])
          if (n.entry && !n.activity)
            hold(n.entry, group, decisions, "资金方向、机构、账户或历史数据冲突，请独立核对");
        continue;
      }
      if (extra.activity) {
        if (primary.entry && !primary.activity)
          proposeRepair(primary.entry, extra.activity, extra.source, !!extra.protected);
        continue;
      }
      const entry = extra.entry!;
      const sources = [...primary.metadata.sources, extra.source];
      if (primary.activity) {
        const peer = counterparts.get(primary.activity.sourceGroupId!);
        if (
          !peer ||
          peer.accountId !== primary.metadata.investment!.investmentAccountId ||
          peer.currency !== primary.source.currency ||
          peer.amount == null ||
          compare(String(peer.amount), primary.amount) !== 0 ||
          (peer.activityTypeOverride ?? peer.activityType) !==
            (primary.metadata.booking.kind === "transferIn" ? "TRANSFER_OUT" : "TRANSFER_IN") ||
          !readSources(peer).some((s) => sourceKey(s) === primary.key)
        ) {
          hold(entry, group, decisions, "历史投资转账对侧异常，请先核对");
          continue;
        }
        for (const activity of [primary.activity, peer]) {
          const patch = update(activity, { ...metadata(activity), sources });
          delete patch.amount;
          updates.set(activity.id, patch);
          owners.set(activity.id, entry);
        }
      } else {
        for (const create of primary.entry!.creates ?? []) {
          const meta = (create.metadata as Record<string, ImportMetadata>)[METADATA_KEY];
          if (meta.investment) meta.sources = sources;
        }
      }
      entry.matchedSource = primary.key;
      entry.creates = [];
      delete entry.create;
      entry.reason = "补充投资资金凭据，不重复生成转账";
      continue;
    }
    if (payment.protected || bank.protected) {
      for (const n of [payment, bank])
        if (n.entry && !n.activity) hold(n.entry, group, decisions, "历史记录已修改，不能自动关联");
      continue;
    }
    if (payment.activity) owners.set(payment.activity.id, owner);
    if (bank.activity) owners.set(bank.activity.id, owner);
    payment.metadata.association = {
      peerSourceKey: bank.key,
      role: "payment",
      originalAmount: payment.amount,
    };
    const bankOriginalComment = bank.create
      ? (bank.create.comment ?? "")
      : (bank.activity?.notes ?? bank.activity?.comment ?? "");
    const shouldEnrichBank = bank.create
      ? true
      : Boolean(bank.activity && bankCommentUntouched(bank.activity, bank.source, bank.metadata));
    bank.metadata.association = {
      peerSourceKey: payment.key,
      role: "bank",
      originalAmount: bank.amount,
      ...(shouldEnrichBank ? { originalBankComment: bankOriginalComment } : {}),
    };
    if (shouldEnrichBank) {
      const enriched = enrichBankComment(bankOriginalComment, payment.source);
      if (enriched !== bankOriginalComment) {
        bank.comment = enriched;
        bank.metadata.booking.comment = enriched;
      }
    }
    payment.metadata.booking.amount = "0.00";
    write(payment);
    write(bank);
  }
  for (const node of nodes.values()) decorate(node);
  for (const [id, patch] of updates) {
    const owner = owners.get(id);
    if (!owner) continue;
    if (owner.status === "duplicate") {
      owner.status = "ready";
      owner.reason = "更新已保存流水的关联关系";
    }
    if (owner.status === "ready") (owner.updates ??= []).push(patch);
  }
  return preview;
}

export function savedAssociations(activities: ExistingActivity[]) {
  const sourcesById = new Map(activities.map((activity) => [activity.id, readSources(activity)]));
  const bySource = new Map<string, ExistingActivity>();
  for (const activity of activities)
    for (const source of sourcesById.get(activity.id)!) bySource.set(sourceKey(source), activity);
  return activities.flatMap((activity) => {
    const sources = sourcesById.get(activity.id)!;
    if (!sources.length) return [];
    const value = metadata(activity);
    if (value.association?.role !== "payment") return [];
    const peer = bySource.get(value.association.peerSourceKey);
    return [
      {
        activity,
        source: sources[0],
        association: value.association,
        peer,
        changed:
          !unchanged(activity, sources[0], value) ||
          !peer ||
          metadata(peer).association?.peerSourceKey !== sourceKey(sources[0]) ||
          !unchanged(peer, sourcesById.get(peer.id)![0], metadata(peer)),
      },
    ];
  });
}

export function cancelSavedAssociation(activities: ExistingActivity[], paymentId: string): ActivityUpdate[] {
  const payment = activities.find((activity) => activity.id === paymentId);
  if (!payment) throw new Error("关联记录已不存在，请刷新核对。");
  const value = metadata(payment);
  if (!value.association || value.association.role !== "payment")
    throw new Error("此关联已变化，请刷新核对。");
  const paymentKey = sourceKey(readSources(payment)[0]);
  const bankKey = value.association.peerSourceKey;
  const bank = activities.find((activity) =>
    readSources(activity).some((source) => sourceKey(source) === bankKey),
  );
  return [payment, ...(bank ? [bank] : [])].map((activity) => {
    const next = structuredClone(metadata(activity));
    const association = next.association;
    if (!association || association.peerSourceKey !== (activity.id === paymentId ? bankKey : paymentKey))
      throw new Error("双方关联不一致，请核对来源记录。");
    const amount =
      association.role === "payment" &&
      unchanged(activity, readSources(activity)[0], next) &&
      compare(String(activity.amount), "0") === 0
        ? association.originalAmount
        : decimal(String(activity.amount));
    next.booking.amount = amount;
    let comment: string | undefined;
    if (
      association.role === "bank" &&
      association.originalBankComment !== undefined &&
      bankCommentUntouched(activity, readSources(activity)[0], next)
    ) {
      comment = association.originalBankComment;
      next.booking.comment = comment;
    }
    next.cancelledAssociations = [
      ...new Set([...(next.cancelledAssociations ?? []), association.peerSourceKey]),
    ];
    delete next.association;
    return update(activity, next, amount, comment);
  });
}
