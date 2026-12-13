import type { ActivityCreate, ActivityUpdate } from "@wealthfolio/addon-sdk";
import type { StatementSource } from "../parsers/types";
import {
  METADATA_KEY,
  activityDate,
  readSources,
  sourceKey,
  type ExistingActivity,
  type PreviewRow,
} from "./ledger";
import type { ImportHost } from "./session";
import { linkConfirmedTransfer, type TransferHost } from "./transfers";
import { compare } from "../parsers/decimal";

export interface Repair {
  id: string;
  before: ExistingActivity;
  update: ActivityUpdate;
  create: ActivityCreate;
  blocked?: string;
}
type RepairHost = ImportHost["activities"] & TransferHost;
type Marker = {
  repairOf?: string;
  booking?: { component?: string; comment?: string };
  association?: unknown;
};
const meta = (a: ExistingActivity) => a.metadata?.[METADATA_KEY] as Marker | undefined;

export function proposeRepair(
  entry: PreviewRow,
  before: ExistingActivity,
  bank: StatementSource,
  changed: boolean,
) {
  const [out, incoming] = entry.creates ?? [];
  const source = entry.row.source;
  const original = meta(before);
  const unsafe =
    changed ||
    before.isUserModified ||
    before.needsReview ||
    before.activityTypeOverride ||
    before.status !== "POSTED" ||
    before.activityType !== "WITHDRAWAL" ||
    before.sourceGroupId ||
    original?.association ||
    before.assetId ||
    before.subtype ||
    [before.tax, before.fee, before.quantity].some((n) => n != null && compare(String(n), "0") !== 0) ||
    original?.booking?.comment !== (before.notes ?? before.comment) ||
    readSources(before).length !== 1 ||
    before.accountId !== entry.accountId ||
    before.currency !== source.currency ||
    compare(bank.amount, entry.amount) !== 0;
  entry.status = "review";
  entry.creates = [];
  delete entry.create;
  entry.reason = "历史扣款需核对，未重复创建投资转账";
  if (!out || out.activityType !== "TRANSFER_OUT" || incoming?.activityType !== "TRANSFER_IN") return;
  const id = JSON.stringify([before.id, sourceKey(source), incoming.accountId, entry.amount]);
  const metadata = (leg: ActivityCreate) => {
    const v = (leg.metadata as Record<string, Marker>)[METADATA_KEY];
    return {
      flow: { is_external: false },
      [METADATA_KEY]: { ...v, repairOf: before.id, sources: [source, bank] },
    };
  };
  const { sourceGroupId: _group, ...peer } = incoming;
  entry.repair = {
    id,
    before,
    blocked: unsafe ? "历史记录已修改或存在其他关联，请在主系统核对" : undefined,
    update: {
      id: before.id,
      accountId: entry.accountId,
      activityDate: activityDate(before),
      currency: source.currency,
      activityType: "TRANSFER_OUT",
      metadata: metadata(out),
    },
    create: { ...peer, activityDate: activityDate(before), metadata: metadata(incoming) },
  };
}

export function pendingPairs(activities: ExistingActivity[]) {
  const byId = new Map(activities.map((a) => [a.id, a]));
  return activities.flatMap((peer) => {
    const m = meta(peer);
    if (!m?.repairOf || m.booking?.component !== "counterpart") return [];
    const main = byId.get(m.repairOf);
    if (
      !main ||
      meta(main)?.repairOf !== main.id ||
      (main.sourceGroupId && main.sourceGroupId === peer.sourceGroupId)
    )
      return [];
    return [{ out: main.id, incoming: peer.id }];
  });
}

export async function finishRepair(host: RepairHost, out: string, incoming: string) {
  const activities = await host.getAll();
  const main = activities.find((a) => a.id === out),
    peer = activities.find((a) => a.id === incoming);
  if (
    !main ||
    !peer ||
    meta(main)?.repairOf !== out ||
    meta(peer)?.repairOf !== out ||
    main.activityType !== "TRANSFER_OUT" ||
    peer.activityType !== "TRANSFER_IN" ||
    main.activityTypeOverride ||
    peer.activityTypeOverride ||
    main.currency !== peer.currency ||
    main.accountId === peer.accountId ||
    main.amount == null ||
    peer.amount == null ||
    compare(String(main.amount), String(peer.amount)) !== 0 ||
    !readSources(main).some((s) => readSources(peer).some((p) => sourceKey(p) === sourceKey(s)))
  )
    throw new Error("实际转账与确认计划不符，请核对历史记录。");
  await linkConfirmedTransfer(host, out, incoming);
  const pair = await host.getTransferPair(out);
  if (pair?.transferIn.id !== incoming || pair.transferOut.id !== out)
    throw new Error("转账配对尚未确认，请刷新后只重试配对。");
}

export async function executeRepairs(host: RepairHost, repairs: Repair[]) {
  if (
    !repairs.length ||
    repairs.some((r) => r.blocked) ||
    new Set(repairs.map((r) => r.before.id)).size !== repairs.length ||
    !host.linkTransfer ||
    !host.getTransferPair
  )
    throw new Error("历史修正条件不满足。");
  for (const r of repairs) if (await host.getTransferPair(r.before.id)) throw new Error("历史扣款已有配对。");
  const current = await host.getAll();
  for (const r of repairs) {
    const source = readSources({ id: "", metadata: r.create.metadata as Record<string, unknown> })[0];
    if (
      JSON.stringify(current.find((a) => a.id === r.before.id)) !== JSON.stringify(r.before) ||
      current.some(
        (a) =>
          meta(a)?.repairOf === r.before.id || readSources(a).some((s) => sourceKey(s) === sourceKey(source)),
      )
    )
      throw new Error("账目已变化，请刷新后核对。");
  }
  // Only write once. A missing response may mean both legs are already persisted.
  const result = await host.saveMany({
    updates: repairs.map((r) => r.update),
    creates: repairs.map((r) => r.create),
  });
  if (
    result.errors.length ||
    result.created.length !== repairs.length ||
    result.updated.length !== repairs.length
  )
    throw new Error("未确认修正结果，请刷新核对。");
  const saved = await host.getAll();
  for (const r of repairs) {
    const peers = saved.filter(
      (a) => meta(a)?.repairOf === r.before.id && meta(a)?.booking?.component === "counterpart",
    );
    if (peers.length !== 1) throw new Error("请核对实际转入记录。");
    await finishRepair(host, r.before.id, peers[0].id);
  }
}
