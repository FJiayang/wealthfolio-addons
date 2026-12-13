import { describe, expect, it } from "vitest";
import type { Activity, ActivityBulkMutationRequest, ActivityCreate } from "@wealthfolio/addon-sdk";
import { account, activity, csvRow, HEADER } from "../test-fixtures";
import { parseStatement, parseStatementSync } from "../parsers";
import type { StatementRow } from "../parsers/types";
import { buildPreview, rowKey, type Decisions, type ExistingActivity } from "./ledger";
import { cancelInvestmentLink, investmentNodes, investmentSignature, investmentTreatment, isInvestmentCash, legKey, linkSavedInvestment } from "./investments";
import { createSubmitter } from "./session";
import { mappingKey } from "./account-matching";

const accounts = [account(), account("fund", "SECURITIES")];
const options = { recognizeInvestments: true };
function fund(id = "202601010001"): StatementRow {
  const csv = ["date,symbol,quantity,activityType,unitPrice,currency,fee,tax,amount,account,comment",
    `2026-01-03,000032,10,BUY,9.9,CNY,1,0,100,fund,合成基金；用户买入；订单号：${id}`].join("\n");
  const row = parseStatementSync(new TextEncoder().encode(csv), "synthetic-fund.csv").rows[0];
  row.rowId = "fund-" + id;
  return row;
}
function bank(id = "bank-1"): StatementRow {
  const row = parseStatementSync(new TextEncoder().encode([HEADER, csvRow()].join("\n")), "synthetic-bank.csv").rows[0];
  row.rowId = id;
  Object.assign(row.source, { system: "cmb", sourceAccount: "synthetic-card", recordId: id,
    amount: "100", currency: "CNY", originalTime: "2026-01-01", date: "2025-12-31T16:00:00Z",
    datePrecision: "date", direction: "支出", merchant: "蚂蚁基金销售有限公司", description: "基金申购",
    paymentMethod: "cash", fee: undefined });
  return row;
}
function decisions(rows: StatementRow[]): Decisions {
  return Object.fromEntries(rows.map((row) => {
    const legs = row.source.investment?.legs;
    const assets = legs ? Object.fromEntries(legs.map((leg) => [legKey(leg), { id: "asset-" + leg.code, symbol: leg.code }])) : undefined;
    return [rowKey(row), legs ? { fundAssets: assets, fundChecked: investmentSignature(legs, "fund", assets) }
      : { confirmed: true, investmentAccountId: "fund" }];
  }));
}
function preview(rows: StatementRow[], stored: ExistingActivity[] = [], changes = decisions(rows)) {
  return buildPreview(rows, accounts, stored, Object.fromEntries(rows.map((row) => [mappingKey(row.source), row.source.investment ? "fund" : "cash"])), changes, [], options);
}
function saved(create: ActivityCreate, id: string): Activity & { assetSymbol?: string } {
  return { ...activity(create, id), assetId: create.asset?.id, assetSymbol: create.asset?.symbol,
    quantity: create.quantity == null ? null : String(create.quantity), unitPrice: create.unitPrice == null ? null : String(create.unitPrice),
    fee: String(create.fee ?? "0"), tax: String(create.tax ?? "0"), sourceGroupId: create.sourceGroupId };
}
function host() {
  const stored: (Activity & { assetSymbol?: string })[] = [];
  const api = { accounts: { getAll: async () => accounts }, activities: { getAll: async () => [...stored],
    saveMany: async ({ creates = [], updates = [] }: ActivityBulkMutationRequest) => {
      const created = creates.map((create, index) => saved(create, "saved-" + (stored.length + index)));
      const updated = updates.map((update) => {
        const index = stored.findIndex((activity) => activity.id === update.id);
        stored[index] = { ...stored[index], ...update, metadata: { ...stored[index].metadata, ...(update.metadata as Record<string, unknown>) } } as Activity;
        return stored[index];
      });
      stored.push(...created);
      return { created, updated, errors: [], deleted: [], createdMappings: [] };
    } } };
  return { stored, api, submit: createSubmitter(api) };
}

describe("投资资金及基金交易", () => {
  it("映射完成的投资转账无需重复确认，异常和普通转账仍需核对", () => {
    const row = bank();
    const choice = { [rowKey(row)]: { investmentAccountId: "fund" } };
    expect(preview([row], [], choice)[0]).toMatchObject({ status: "ready" });
    expect(preview([row], [], choice)[0].creates).toHaveLength(2);
    row.reviewReason = "交易状态需要确认";
    expect(preview([row], [], choice)[0]).toMatchObject({ status: "review", reason: row.reviewReason });
    delete row.reviewReason;
    row.source.description = "普通转账";
    row.source.merchant = "虚构对方";
    row.transfer = true;
    row.kind = "transferOut";
    expect(preview([row], [], choice)[0]).toMatchObject({ status: "review", reason: "请确认转账方向及实际账户，不得作为普通收支导入" });
  });
  it.each(["朝朝宝转出", "朝朝宝转入"])("招商 %s 属于钱包划转，默认不入账且不是投资候选", (description) => {
    const row = bank();
    Object.assign(row.source, { description, merchant: "虚构商户" });
    expect(isInvestmentCash(row)).toBe(false);
    expect(investmentTreatment(row, {})).toBeUndefined();
    const entry = preview([row])[0];
    expect(entry).toMatchObject({ status: "excluded", skip: "wallet" });
    expect(entry.reason).toContain("钱包内部划转");
    expect(entry.creates).toBeUndefined();
  });
  it("朝朝宝转出收益同样归入钱包划转，非朝朝宝理财仍是投资候选", () => {
    const row = bank();
    Object.assign(row.source, { description: "朝朝宝转出收益", merchant: "虚构商户" });
    expect(investmentTreatment(row, {})).toBeUndefined();
    expect(preview([row])[0]).toMatchObject({ status: "excluded", skip: "wallet" });
    row.source.description = "申购";
    row.source.merchant = "民生理财有限责任公司";
    expect(isInvestmentCash(row)).toBe(true);
    expect(investmentTreatment(row, {})).toBe("transfer");
  });
  it.each(["理财收益发放", "基金现金分红", "证券账户管理费", "基金商品消费"])("%s 仅作为候选，不自动生成转账", (description) => {
    const row = bank();
    row.source.description = description;
    const initial = preview([row])[0];
    expect(initial.status).toBe("review");
    expect(initial.creates).toBeUndefined();
    const choice = decisions([row]);
    choice[rowKey(row)] = { ...choice[rowKey(row)], investmentTreatment: "expense" };
    const ordinary = preview([row], [], choice)[0];
    expect(ordinary.status).toBe("ready");
    expect(ordinary.creates?.map((create) => create.activityType)).toEqual(["WITHDRAWAL"]);
    expect(ordinary.creates?.[0].accountId).toBe("cash");
  });
  it("保留投资候选的异常状态、独立不支持原因及硬错误", () => {
    const row = bank();
    row.reviewReason = "交易状态需要确认";
    const choice = decisions([row]);
    choice[rowKey(row)].confirmed = false;
    expect(preview([row], [], choice)[0]).toMatchObject({ status: "review", reason: "交易状态需要确认" });
    choice[rowKey(row)].confirmed = true;
    row.unsupportedReason = "无法确认手续费金额，请核实原文件后重新导入";
    expect(preview([row], [], choice)[0]).toMatchObject({ status: "review", reason: row.unsupportedReason });
    row.unsupportedReason = undefined;
    row.identityReason = "缺少来源账户标识";
    expect(preview([row], [], choice)[0]).toMatchObject({ status: "review", reason: row.identityReason });
    row.identityReason = undefined;
    row.error = "金额错误"; row.parseStatus = "fatal";
    expect(preview([row], [], choice)[0]).toMatchObject({ status: "error", reason: "金额错误" });
    row.error = undefined; row.excluded = true; row.source.status = "交易关闭";
    expect(preview([row], [], choice)[0]).toMatchObject({ status: "excluded", reason: "交易关闭，未导入", skip: "closed" });
  });
  it("方向未知的投资资金必须选择方向，投资账户不能与资金账户相同", () => {
    const row = bank();
    row.source.description = "基金资金"; row.source.direction = ""; row.kind = undefined;
    const choice = decisions([row]);
    choice[rowKey(row)].investmentTreatment = "transfer";
    expect(preview([row], [], choice)[0]).toMatchObject({ status: "review" });
    choice[rowKey(row)].kind = "transferOut";
    choice[rowKey(row)].investmentAccountId = "cash";
    expect(preview([row], [], choice)[0]).toMatchObject({ status: "review", reason: "请确认资金转账对应的投资账户" });
  });
  it("基金文件本身即表达投资意图，与识别开关无关", () => {
    const row = fund();
    const [entry] = buildPreview([row], accounts, [], {}, {});
    expect(entry.status).not.toBe("excluded");
    expect(entry.reason).not.toContain("勾选‘识别投资交易流水’");
    expect(entry.status).toBe("review");
  });
  it("关闭开关时银行疑似投资行默认跳过（绝不误记为普通消费），开启后立即生成资金转账", async () => {
    const document = await parseStatement(new TextEncoder().encode([
      "记账日期,货币,交易金额,联机余额,交易摘要,对手信息",
      "2025-01-01,CNY,-100.00,900.00,基金申购,虚构理财有限责任公司",
      "2025-01-02,CNY,50.00,950.00,基金赎回,虚构基金公司",
    ].join("\n")), "synthetic-bank.csv", { sourceAccount: "synthetic-card" });
    const rows = document.rows;
    // 解析层不丢弃行，以便随时开启开关无需重新上传。
    expect(rows[0].parseStatus).toBe("ok");
    const mappings = Object.fromEntries(rows.map((row) => [mappingKey(row.source), "cash"]));
    // 开关关闭时：默认归入未导入（investment-off），绝不会 ready 成普通支出/收入！
    const whenOff = buildPreview(rows, accounts, [], mappings, {});
    expect(whenOff.map((entry) => [entry.status, entry.skip, entry.create])).toEqual([
      ["excluded", "investment-off", undefined],
      ["excluded", "investment-off", undefined],
    ]);
    // 即便人工恢复，仍必须显式确认才会按普通收支入账。
    const restoredUnconfirmed = buildPreview(rows, accounts, [], mappings, {
      [rowKey(rows[0])]: { excluded: false },
    });
    expect(restoredUnconfirmed[0].status).toBe("review");
    const restoredConfirmed = buildPreview(rows, accounts, [], mappings, {
      [rowKey(rows[0])]: { excluded: false, confirmed: true },
    });
    expect(restoredConfirmed[0]).toMatchObject({ status: "ready" });
    expect(restoredConfirmed[0].create?.activityType).toBe("WITHDRAWAL");
    // 开启开关后立即生成双边投资资金转账。
    expect(buildPreview(rows, accounts, [], mappings, decisions(rows), [], options).map((entry) => [entry.status, entry.create?.activityType])).toEqual([
      ["ready", "TRANSFER_OUT"], ["ready", "TRANSFER_IN"],
    ]);
    rows[0].error = "金额格式错误";
    rows[0].parseStatus = "fatal";
    expect(buildPreview([rows[0]], accounts, [], mappings, {})[0]).toMatchObject({ status: "error", reason: "金额格式错误" });
  });
  it("支付宝基金流水关闭时默认归入疑似投资未导入，恢复后需确认才按普通收支入账；已关闭交易优先", () => {
    const row = parseStatementSync(new TextEncoder().encode([HEADER, csvRow({ direction: "不计收支", description: "基金申购" })].join("\n")), "synthetic.csv").rows[0];
    expect(buildPreview([row], accounts, [], {}, {})[0]).toMatchObject({ status: "excluded", skip: "investment-off" });
    const restored = { [rowKey(row)]: { excluded: false, accountId: "cash", kind: "expense" as const } };
    expect(buildPreview([row], accounts, [], {}, restored)[0]).toMatchObject({ status: "review", kind: "expense" });
    const confirmed = { [rowKey(row)]: { excluded: false, accountId: "cash", kind: "expense" as const, confirmed: true } };
    expect(buildPreview([row], accounts, [], {}, confirmed)[0]).toMatchObject({ status: "ready", kind: "expense" });
    row.excluded = true;
    row.source.status = "交易关闭";
    expect(buildPreview([row], accounts, [], {}, restored)[0]).toMatchObject({ status: "review", reason: "交易已关闭或已撤销，确认无误后才会导入" });
  });
  it("银行资金转账双边与基金买入分别记账，手续费只计算一次", () => {
    const rows = [bank(), fund()], entries = preview(rows);
    expect(entries.every((entry) => entry.status === "ready")).toBe(true);
    const creates = entries.flatMap((entry) => entry.creates ?? []);
    expect(creates.map((create) => [create.accountId, create.activityType, create.amount])).toEqual([
      ["cash", "TRANSFER_OUT", "100.00"], ["fund", "TRANSFER_IN", "100.00"], ["fund", "BUY", "100"],
    ]);
    expect(creates[0].sourceGroupId).toBe(creates[1].sourceGroupId);
    expect(creates[2]).toMatchObject({ fee: "1", quantity: "10", unitPrice: "9.9" });
    expect(entries.every((entry) => entry.investmentLink?.peerKey)).toBe(true);
    expect(preview(rows)).toEqual(entries);
  });
  it.each([false, true])("任意顺序跨次导入并重复导入：基金先导=%s", async (fundFirst) => {
    const rows = [bank(), fund()], mock = host();
    const order = fundFirst ? [rows[1], rows[0]] : rows;
    for (const row of order) {
      const mappings = { [mappingKey(row.source)]: row.source.investment ? "fund" : "cash" };
      const reviewed = preview([row], mock.stored);
      expect((await mock.submit([row], mappings, decisions([row]), reviewed, [], options)).outcome).toBe("success");
    }
    expect(mock.stored).toHaveLength(3);
    expect(investmentNodes(mock.stored).every((node) => node.metadata.investment?.peerKey)).toBe(true);
    expect(preview(rows, mock.stored).every((entry) => entry.status === "duplicate")).toBe(true);
  });
  it("没有对侧文件仍可先导入，银行侧必须确认投资账户", () => {
    expect(preview([bank()])[0].creates).toHaveLength(2);
    expect(preview([fund()])[0].creates).toHaveLength(1);
    const row = bank(), choice = decisions([row]);
    choice[rowKey(row)].investmentAccountId = "";
    expect(preview([row], [], choice)[0].status).toBe("review");
  });
  it.each([false, true])("银行和支付渠道的同一投资扣款仅生成一组转账，支付先导=%s", async (paymentFirst) => {
    const bankRow = bank(), payment = bank("payment-1");
    Object.assign(payment.source, { system: "alipay", sourceAccount: undefined, paymentMethod: "招商银行(1234)" });
    const rows = paymentFirst ? [payment, bankRow] : [bankRow, payment];
    expect(preview(rows).flatMap((entry) => entry.creates ?? [])).toHaveLength(2);
    const mock = host();
    for (const row of rows) {
      expect((await mock.submit([row], { [mappingKey(row.source)]: "cash" }, decisions([row]), preview([row], mock.stored), [], options)).outcome).toBe("success");
    }
    expect(mock.stored).toHaveLength(2);
    expect(preview(rows, mock.stored).every((entry) => entry.status === "duplicate")).toBe(true);
  });
  it("同批基金订单冲突不能被重复标识掩盖", () => {
    const rows = [fund(), fund()];
    rows[1].source.investment!.legs[0].quantity = "11";
    expect(preview(rows).every((entry) => entry.status === "error")).toBe(true);
  });
  it("资金转账的投资账户侧被人工修改后不自动关联", () => {
    const row = bank(), stored = preview([row])[0].creates!.map((create, index) => saved(create, String(index)));
    stored[1].accountId = "other";
    expect(preview([fund()], stored)[0].investmentLink?.peerKey).toBeUndefined();
  });
  it("已保存资金允许人工关联旧基金活动，不自动改动历史金额", () => {
    const row = fund(), legacy = saved(preview([row])[0].create!, "legacy-manual");
    delete legacy.metadata; legacy.notes = "Ant Fund order:" + row.source.recordId;
    const stored = preview([bank()])[0].creates!.map((create, index) => saved(create, String(index)));
    stored.push(legacy);
    const nodes = investmentNodes(stored), funding = nodes.find((node) => node.metadata.investment?.role === "funding")!;
    const trade = nodes.find((node) => node.legacy)!;
    expect(preview([bank()], stored)[0].investmentLink?.peerKey).toBeUndefined();
    const updates = linkSavedInvestment(stored, funding.key, trade.key);
    expect(updates).toHaveLength(3);
    expect(updates.every((update) => update.amount === undefined && update.quantity === undefined)).toBe(true);
  });
  it("相同金额多候选、不同机构和人工改动都不自动关联", () => {
    const rows = [bank(), fund(), fund("202601010002")];
    expect(preview(rows).every((entry) => !entry.investmentLink?.peerKey)).toBe(true);
    rows.pop(); rows[0].source.merchant = "上海天天基金销售有限公司";
    expect(preview(rows).every((entry) => !entry.investmentLink?.peerKey)).toBe(true);
    rows[0].source.merchant = "蚂蚁基金";
    const existing = saved(preview([rows[1]])[0].create!, "modified");
    existing.quantity = "11";
    expect(preview([rows[0]], [existing])[0].investmentLink?.peerKey).toBeUndefined();
  });
  it("确认时间窗口包含第7天，不包含第8天", () => {
    const rows = [bank(), fund()];
    rows[1].source.investment!.legs[0].date = "2026-01-08"; rows[1].source.date = "2026-01-08T00:00:00Z";
    expect(preview(rows)[0].investmentLink?.peerKey).toBeTruthy();
    rows[1].source.investment!.legs[0].date = "2026-01-09"; rows[1].source.date = "2026-01-09T00:00:00Z";
    expect(preview(rows)[0].investmentLink?.peerKey).toBeUndefined();
  });
  it("赎回先产生投资账户现金，再转回银行卡", () => {
    const rows = [bank(), fund()];
    Object.assign(rows[0].source, { direction: "收入", originalTime: "2026-01-04", date: "2026-01-03T16:00:00Z" });
    Object.assign(rows[1].source.investment!.legs[0], { activityType: "SELL", amount: "100", unitPrice: "10.1" });
    const entries = preview(rows);
    expect(entries.flatMap((entry) => entry.creates ?? []).map((create) => create.activityType)).toEqual(["TRANSFER_IN", "TRANSFER_OUT", "SELL"]);
    expect(entries[0].investmentLink?.peerKey).toBeTruthy();
  });
  it("转换同订单保留双边，不关联银行卡", () => {
    const rows = [bank(), fund()];
    const transaction = rows[1].source.investment!;
    transaction.purpose = "基金转换";
    transaction.legs.push({ ...transaction.legs[0], code: "000033", activityType: "SELL", unitPrice: "10.1" });
    const entries = preview(rows);
    expect(entries[1].creates).toHaveLength(2);
    expect(entries[0].investmentLink?.peerKey).toBeUndefined();
  });
  it("历史旧基金活动只补来源，不修改经济字段", () => {
    const row = fund();
    const legacy = saved(preview([row])[0].create!, "legacy");
    delete legacy.metadata; legacy.notes = "Ant Fund order:" + row.source.recordId;
    const entry = preview([row], [legacy])[0];
    expect(entry.creates).toHaveLength(0);
    expect(entry.updates).toHaveLength(1);
    expect(entry.updates![0]).not.toHaveProperty("amount");
    expect(entry.updates![0]).not.toHaveProperty("quantity");
  });
  it("旧基金金额被修改时不认作新订单再次创建", () => {
    const row = fund(), legacy = saved(preview([row])[0].create!, "legacy-edited");
    delete legacy.metadata; legacy.notes = "Ant Fund order:" + row.source.recordId; legacy.amount = "101";
    expect(preview([row], [legacy])[0]).toMatchObject({ status: "review", creates: [] });
  });
  it("实际 SDK 的 date/comment 字段也能跨次匹配", () => {
    const row = fund(), trade = saved(preview([row])[0].create!, "sdk");
    const details = { ...trade, date: trade.activityDate, comment: trade.notes, activityDate: undefined, notes: undefined };
    expect(preview([bank()], [details])[0].investmentLink?.peerKey).toBeTruthy();
  });
  it("取消只移除业务关联，保留转账和买卖，并防止再次自动关联", () => {
    const rows = [bank(), fund()], stored = preview(rows).flatMap((entry) => entry.creates ?? []).map((create, index) => saved(create, String(index)));
    const node = investmentNodes(stored)[0];
    const updates = cancelInvestmentLink(stored, node.key);
    expect(updates).toHaveLength(3);
    for (const update of updates) {
      expect(update).not.toHaveProperty("amount");
      const current = stored.find((activity) => activity.id === update.id)!;
      current.metadata = { ...current.metadata, ...(update.metadata as Record<string, unknown>) };
    }
    expect(preview(rows, stored).every((entry) => !entry.investmentLink?.peerKey)).toBe(true);
  });
});

it("银行快捷支付继承支付宝投资凭据，关闭投资识别时两边一起跳过", () => {
  const cash = bank(), payment = bank("ali-buy");
  Object.assign(cash.source, { merchant: "支付宝", description: "快捷支付", datePrecision: "datetime" });
  Object.assign(payment.source, { system: "alipay", paymentMethod: "招商银行(1234)", datePrecision: "datetime" });
  const rows = [cash, payment];
  expect(preview(rows).flatMap(e => e.creates ?? []).map(c=>c.activityType).sort()).toEqual(["TRANSFER_IN","TRANSFER_OUT"]);
  expect(buildPreview(rows,accounts,[],Object.fromEntries(rows.map(r=>[mappingKey(r.source),"cash"])),{}).every(e=>e.skip==="investment-off")).toBe(true);
});

import {executeRepairs, pendingPairs, finishRepair} from "./repair";
import type { TransferHost } from "./transfers";
function repairHost() {
  const h=host();
  const api = {
    ...h.api.activities,
    saveMany: async (req: ActivityBulkMutationRequest) => {
      for(const patch of req.updates ?? []) expect(patch.sourceGroupId).toBeUndefined();
      return h.api.activities.saveMany(req);
    },
    getTransferPair: async (id:string) => {
      const group=h.stored.find(a=>a.id===id)?.sourceGroupId;
      if(!group) return null;
      const pair=h.stored.filter(a=>a.sourceGroupId===group);
      return {transferOut:pair.find(a=>a.activityType==="TRANSFER_OUT"),transferIn:pair.find(a=>a.activityType==="TRANSFER_IN")};
    },
    linkTransfer: async (a:string,b:string)=>{
      const pair=h.stored.filter(r=>[a,b].includes(r.id));
      pair.forEach(r=>r.sourceGroupId="paired");
      return pair;
    }
  } as typeof h.api.activities & TransferHost;
  return {...h,api};
}
function shortcut() {
  const cash=bank(),pay=bank("ali");
  Object.assign(cash.source,{merchant:"支付宝",description:"快捷支付",datePrecision:"datetime"});
  Object.assign(pay.source,{system:"alipay",paymentMethod:"招商银行(1234)",datePrecision:"datetime"});
  return [fund(),cash,pay];
}
it.each(["012","021","102","120","201","210"])("三份凭据同批、分批与重导 %s",async order=>{
  const rows=shortcut(), h=repairHost();
  expect(preview([...order].map(i=>rows[Number(i)])).flatMap(e=>e.creates??[])).toHaveLength(3);
  for(const i of order) {
    const row=rows[Number(i)], batch=[row];
    let plan=preview(batch,h.stored);
    if(plan[0].repair) {
      await executeRepairs(h.api,[plan[0].repair]);
      plan=preview(batch,h.stored);
    }
    if(plan[0].status==="ready") await h.submit(batch,{[mappingKey(row.source)]:i==="0"?"fund":"cash"},decisions(batch),plan,[],options);
  }
  expect(h.stored.map(a=>a.activityType).sort()).toEqual(["BUY","TRANSFER_IN","TRANSFER_OUT"]);
  expect(investmentNodes(h.stored).every(n=>n.metadata.investment?.peerKey)).toBe(true);
  expect(preview(rows,h.stored).every(e=>e.status==="duplicate")).toBe(true);
});
it("修正不覆盖人工编辑，配对失败重试时不重新创建活动", async()=>{
  const [,cash,pay]=shortcut(), h=repairHost();
  const first=saved(preview([cash])[0].create!,"original");
  h.stored.push(first);
  expect(preview([pay],[{...first,isUserModified:true}])[0].repair?.blocked).toBeTruthy();
  const proposal=preview([pay],h.stored)[0].repair!;
  await expect(executeRepairs({...h.api,linkTransfer:async()=>{throw Error("offline")}},[proposal])).rejects.toThrow();
  const [pending]=pendingPairs(h.stored);
  expect(h.stored).toHaveLength(2);
  await finishRepair(h.api,pending.out,pending.incoming);
  expect(pendingPairs(h.stored)).toHaveLength(0);
  await expect(executeRepairs(h.api,[proposal])).rejects.toThrow();
  expect(h.stored).toHaveLength(2);
});

it("规则可指定资金划转及投资账户，保持投资关闭保护",()=>{
  const cash=shortcut()[1], map={[mappingKey(cash.source)]:"cash"};
  const rules=[{id:"fund",name:"基金划转",enabled:true,priority:1,ignore:false,conditions:[],matchMode:"all" as const,action:"transfer" as const,investmentAccountId:"fund"}];
  expect(buildPreview([cash],accounts,[],map,{},rules)[0].skip).toBe("investment-off");
  expect(buildPreview([cash],accounts,[],map,{},rules,options)[0].creates?.map(c=>c.accountId)).toEqual(["cash","fund"]);
});
