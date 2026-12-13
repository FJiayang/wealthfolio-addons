import { useState } from "react";
import { Badge, Button, Checkbox, Input } from "@wealthfolio/ui";
import type { Account } from "@wealthfolio/addon-sdk";
import type { Decisions, PreviewRow } from "../import/ledger";
import type { Evidence, TransactionGroup } from "../import/reconciliation";
import { add } from "../parsers/decimal";
import { getStatementParser } from "../parsers";
import type { Repair } from "../import/repair";

export function availableRecommendations(groups: TransactionGroup[]) {
  const uses = new Map<string, number>();
  for (const g of groups) for (const c of g.candidates) uses.set(c.key, (uses.get(c.key) ?? 0) + 1);
  return groups.filter((g) => g.recommended && uses.get(g.recommended) === 1);
}
function totals(rows: { currency: string; amount: string }[]) {
  const amounts = new Map<string, string>();
  for (const { currency, amount } of rows) amounts.set(currency, add(amounts.get(currency) ?? "0", amount));
  return [...amounts].map(([currency, amount]) => currency + " " + amount).join(" · ");
}

export function MatchReview({
  preview,
  accounts,
  busy,
  decisions,
  onDecide,
  onRepair,
}: {
  preview: PreviewRow[];
  accounts: Account[];
  busy: boolean;
  decisions: Decisions;
  onDecide: (changes: Decisions) => void;
  onRepair: (repairs: Repair[]) => void;
}) {
  const groups = [...new Map(preview.flatMap((e) => e.groups ?? []).map((g) => [g.id, g])).values()].filter(
    (g) => !decisions[g.id]?.group || decisions[g.id].group?.action === "pair",
  );
  const repairs = preview.flatMap((e) => (e.repair ? [e.repair] : []));
  const [selected, setSelected] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const [confirm, setConfirm] = useState<"recommend" | "repair">();
  const [undo, setUndo] = useState<Decisions[]>([]);
  const names = new Map(accounts.map((a) => [a.id, a.name]));
  const label = (e: Evidence) =>
    [
      e.historical ? "已入账" : "本次",
      getStatementParser(e.source.system).displayName,
      names.get(e.accountId),
      e.source.paymentMethod,
      e.source.originalTime,
      e.source.merchant,
      e.source.description,
      e.source.currency + " " + e.amount,
      e.source.fileName,
    ]
      .filter(Boolean)
      .join(" · ");
  const filtered = groups.filter(
    (g) => !query || [g.subject, ...g.candidates].some((c) => label(c).includes(query)),
  );
  const last = Math.max(0, Math.ceil(filtered.length / 10) - 1),
    current = Math.min(last, page);
  const visible = filtered.slice(current * 10, current * 10 + 10);
  const pick = (ids: string[], checked: boolean) => {
    setConfirm(undefined);
    setSelected((prev) =>
      checked ? [...new Set([...prev, ...ids])] : prev.filter((id) => !ids.includes(id)),
    );
  };
  const picked = groups.filter((g) => selected.includes(g.id));
  const recommended = availableRecommendations(groups).filter((g) => selected.includes(g.id));
  const safe = repairs.filter((r) => !r.blocked && selected.includes(r.id));
  const apply = (items: TransactionGroup[], action: "independent" | "skip" | "pair", peer?: string) => {
    const changes: Decisions = {};
    const previous: Decisions = {};
    for (const g of items) {
      previous[g.id] = decisions[g.id] ?? {};
      changes[g.id] = { group: action === "pair" ? { action, peer: peer ?? g.recommended! } : { action } };
    }
    setUndo([...undo, previous]);
    onDecide(changes);
    setSelected([]);
    setConfirm(undefined);
  };
  if (!groups.length && !repairs.length && !undo.length && !Object.values(decisions).some((d) => d.group))
    return null;
  return (
    <section className="space-y-3 rounded-lg border p-4 text-sm" aria-label="交易组核对">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-medium">关联核对</h3>
        <Badge variant="secondary">{groups.length} 组待确认</Badge>
        {undo.length > 0 && (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => {
              onDecide(undo.at(-1)!);
              setUndo(undo.slice(0, -1));
              setConfirm(undefined);
            }}
          >
            撤销上次操作
          </Button>
        )}
        {Object.values(decisions).some((d) => d.group) && (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => {
              onDecide(
                Object.fromEntries(
                  Object.keys(decisions)
                    .filter((k) => decisions[k].group)
                    .map((k) => [k, {}]),
                ),
              );
              setUndo([]);
              setConfirm(undefined);
            }}
          >
            重置本次关联选择
          </Button>
        )}
      </div>
      {!!groups.length && (
        <>
          <Input
            value={query}
            aria-label="筛选交易组"
            placeholder="搜索商户、账户、时间或来源"
            onChange={(e) => {
              setQuery(e.target.value);
              setPage(0);
              setConfirm(undefined);
            }}
          />
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-2">
              <Checkbox
                disabled={busy}
                checked={!!visible.length && visible.every((g) => selected.includes(g.id))}
                onCheckedChange={(v) =>
                  pick(
                    visible.map((g) => g.id),
                    v === true,
                  )
                }
              />
              本页全选
            </label>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() =>
                pick(
                  filtered.map((g) => g.id),
                  true,
                )
              }
            >
              选择全部筛选结果（{filtered.length}）
            </Button>
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => pick(selected, false)}>
              清空选择
            </Button>
            <Button size="sm" disabled={busy || !recommended.length} onClick={() => setConfirm("recommend")}>
              接受推荐（{recommended.length}）
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy || !picked.length}
              onClick={() => apply(picked, "independent")}
            >
              独立记账（{picked.length}）
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy || !picked.length}
              onClick={() => apply(picked, "skip")}
            >
              暂不处理
            </Button>
          </div>
          {confirm === "recommend" && (
            <div className="bg-muted space-y-2 rounded-md p-3">
              <p>
                {recommended.length} 组 ·{" "}
                {totals(
                  recommended.map((g) => ({ amount: g.subject.amount, currency: g.subject.source.currency })),
                )}{" "}
                · {[...new Set(recommended.map((g) => names.get(g.subject.accountId)))].join("、")}
              </p>
              <p>已排除 {picked.length - recommended.length} 组无明确推荐或候选冲突的记录。</p>
              <Button
                size="sm"
                disabled={busy || !recommended.length}
                onClick={() => apply(recommended, "pair")}
              >
                确认接受推荐
              </Button>
            </div>
          )}
          {visible.map((g) => (
            <div key={g.id} className="flex items-start gap-3 border-t pt-3">
              <Checkbox
                aria-label={"选择交易组 " + label(g.subject)}
                disabled={busy}
                checked={selected.includes(g.id)}
                onCheckedChange={(v) => pick([g.id], v === true)}
              />
              <details className="min-w-0 flex-1 space-y-2 break-words" open={visible.length === 1}>
                <summary className="cursor-pointer">
                  {label(g.subject)} · {g.candidates.length} 个候选
                </summary>
                {g.candidates.map((c) => (
                  <div className="flex flex-wrap items-center gap-2 rounded-md border p-3" key={c.key}>
                    <div className="min-w-0 flex-1">
                      <p>{label(c)}</p>
                      <p className="text-muted-foreground text-xs">{c.reason}</p>
                    </div>
                    {g.recommended === c.key && <Badge variant="secondary">推荐</Badge>}
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      onClick={() => apply([g], "pair", c.key)}
                    >
                      选择此笔
                    </Button>
                  </div>
                ))}
                <Button variant="ghost" size="sm" disabled={busy} onClick={() => apply([g], "independent")}>
                  不关联，独立记账
                </Button>
                <Button variant="ghost" size="sm" disabled={busy} onClick={() => apply([g], "skip")}>
                  暂不处理
                </Button>
              </details>
            </div>
          ))}
          {last > 0 && (
            <div className="flex items-center gap-2">
              <Button variant="outline" size="sm" disabled={!current} onClick={() => setPage(current - 1)}>
                上一页
              </Button>
              {current + 1} / {last + 1}
              <Button
                variant="outline"
                size="sm"
                disabled={current === last}
                onClick={() => setPage(current + 1)}
              >
                下一页
              </Button>
            </div>
          )}
        </>
      )}
      {!!repairs.length && (
        <>
          <h3 className="font-medium">历史支出修正 · 单独保存</h3>
          <p>原扣款改为投资转出，补齐投资账户转入，移出消费统计。已有买卖保留。</p>
          {repairs.map((r) => (
            <label key={r.id} className="flex items-center gap-2 border-t py-2">
              <Checkbox
                disabled={busy || !!r.blocked}
                checked={selected.includes(r.id)}
                onCheckedChange={(v) => pick([r.id], v === true)}
              />
              {r.before.notes} · {names.get(r.update.accountId)} 支出 {r.before.amount} → 转入{" "}
              {names.get(r.create.accountId)} {r.create.currency} {String(r.create.amount)} {r.blocked}
            </label>
          ))}
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() =>
              pick(
                repairs.filter((r) => !r.blocked).map((r) => r.id),
                true,
              )
            }
          >
            选择全部可修正记录
          </Button>
          {confirm === "repair" ? (
            <div className="space-y-2 rounded-md border p-3">
              <p>
                立即修正 {safe.length} 笔 ·{" "}
                {totals(safe.map((r) => ({ currency: r.update.currency!, amount: String(r.before.amount) })))}
                。保存后无法通过撤销选择恢复。
              </p>
              <Button
                disabled={busy || !safe.length}
                onClick={() => {
                  setConfirm(undefined);
                  setSelected([]);
                  onRepair(safe);
                }}
              >
                确认并保存历史修正
              </Button>
              <Button variant="ghost" onClick={() => setConfirm(undefined)}>
                取消
              </Button>
            </div>
          ) : (
            <Button variant="outline" disabled={busy || !safe.length} onClick={() => setConfirm("repair")}>
              核对修正差异（{safe.length}）
            </Button>
          )}
        </>
      )}
    </section>
  );
}
