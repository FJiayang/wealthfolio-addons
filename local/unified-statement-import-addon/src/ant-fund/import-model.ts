import Decimal from "decimal.js";
import type { OpenActivityImportRequest } from "@wealthfolio/addon-sdk";
import { compact, StatementError, type StatementRow } from "./statement";

export interface DraftLeg {
  activityType: "BUY" | "SELL" | "DIVIDEND";
  code: string;
  name: string;
  date: string;
  amount: string;
  quantity: string;
  fee: string;
  tax?: string;
  unitPrice?: string;
  subtype?: string;
}
export interface DraftRow {
  source: StatementRow;
  legs: DraftLeg[];
  excluded: boolean;
}
function isCalendarDate(value: string) {
  const date = new Date(`${value}T00:00:00Z`);
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(date.getTime()) &&
    date.toISOString().slice(0, 10) === value
  );
}

export function confirmationDate(value: string) {
  const match = /^(\d{4})\/(\d{2})\/(\d{2})(?:\d{2}:\d{2})?$/.exec(compact(value));
  if (!match) return "";
  const date = `${match[1]}-${match[2]}-${match[3]}`;
  return isCalendarDate(date) ? date : "";
}

function field(value: string) {
  const clean = compact(value);
  return clean === "/" ? "" : clean;
}

export function createDrafts(rows: StatementRow[]): DraftRow[] {
  return rows.map((source) => {
    const c = source.cells.map(compact);
    const type = c[2];
    let activityType: DraftLeg["activityType"] | undefined;
    if (["用户买入", "定投买入"].includes(type)) activityType = "BUY";
    if (["用户卖出", "定投卖出"].includes(type)) activityType = "SELL";
    if (type === "机构分红") activityType = "DIVIDEND";
    if (["调仓", "用户跨TA转换"].includes(type)) {
      if (field(c[6]) && new Decimal(field(c[6])).gt(0) && !field(c[7])) activityType = "BUY";
      else if (
        field(c[7]) &&
        new Decimal(field(c[7])).gt(0) &&
        (!field(c[6]) || new Decimal(field(c[6])).isZero())
      )
        activityType = "SELL";
    }
    const leg: DraftLeg = {
      activityType: activityType ?? "BUY",
      code: c[5],
      name: c[3],
      date: c[11] ? confirmationDate(c[11]) : "",
      amount:
        type === "机构分红" && field(c[8]) && new Decimal(field(c[8])).isZero() ? "" : field(c[8]),
      quantity: field(c[9]),
      fee: field(c[10]),
    };
    return { source, excluded: false, legs: activityType ? [leg] : [] };
  });
}

function decimal(value: string) {
  if (!/^\d+(?:\.\d+)?$/.test(value)) throw new StatementError("number");
  return new Decimal(value);
}

export function isCashDividend(leg: DraftLeg): boolean {
  return leg.activityType === "DIVIDEND" && leg.subtype === "CASH";
}

export function unitPrice(leg: DraftLeg) {
  if (isCashDividend(leg)) {
    const amount = decimal(leg.amount);
    const charges = decimal(leg.fee).plus(decimal(leg.tax ?? "0"));
    if (!amount.gt(0) || !charges.isZero()) throw new StatementError("amount");
    return undefined;
  }
  const amount = decimal(leg.amount),
    quantity = decimal(leg.quantity),
    fee = decimal(leg.fee);
  if (!amount.gt(0) || !quantity.gt(0)) throw new StatementError("amount");
  const charges = fee.plus(decimal(leg.tax ?? "0"));
  const gross =
    leg.activityType === "BUY"
      ? amount.minus(charges)
      : leg.activityType === "SELL"
        ? amount.plus(charges)
        : amount;
  if (!gross.gt(0) || (leg.activityType === "DIVIDEND" && !charges.isZero()))
    throw new StatementError("amount");
  if (leg.unitPrice) {
    const price = decimal(leg.unitPrice);
    if (!price.gt(0) || !price.mul(quantity).minus(gross).abs().lte("0.02"))
      throw new StatementError("amount");
    return price.toString();
  }
  return gross.div(quantity).toDecimalPlaces(12).toString();
}

export function toImportRequest(
  drafts: DraftRow[],
  accountId: string,
  sourceLabel: string,
): OpenActivityImportRequest {
  if (!accountId) throw new StatementError("pending");
  if (!drafts.some((draft) => !draft.excluded)) throw new StatementError("empty");
  return {
    sourceLabel,
    accountId,
    rows: drafts.flatMap((draft) => {
      if (!draft.excluded && !draft.legs.length)
        throw new StatementError("pending", String(draft.source.line));
      return (draft.legs.length ? draft.legs : [undefined]).map((leg) => {
        if (
          leg &&
          !draft.excluded &&
          (!/^\d{6}$/.test(leg.code) || !["BUY", "SELL", "DIVIDEND"].includes(leg.activityType))
        )
          throw new StatementError("asset", String(draft.source.line));
        if (leg && !draft.excluded && !isCalendarDate(leg.date))
          throw new StatementError("date", String(draft.source.line));
        const price = leg && !draft.excluded ? unitPrice(leg) : undefined;
        return {
          sourceLine: draft.source.line,
          rawRow: draft.source.cells,
          excluded: draft.excluded,
          activity: {
            accountId,
            currency: "CNY",
            activityType: leg?.activityType ?? "BUY",
            symbol: leg?.code,
            symbolName: leg?.name,
            date: leg?.date ? leg.date + "T00:00:00Z" : "",
            amount: leg?.amount,
            quantity: leg && isCashDividend(leg) ? undefined : leg?.quantity,
            fee: leg?.fee,
            tax: leg?.tax,
            unitPrice: price,
            subtype: leg && isCashDividend(leg) ? undefined : (leg?.subtype ?? (leg?.activityType === "DIVIDEND" ? "DRIP" : undefined)),
            instrumentType: "EQUITY",
            isDraft: true,
            isValid: false,
            comment: "Ant Fund order:" + compact(draft.source.cells[0]),
          },
        };
      });
    }),
  };
}
