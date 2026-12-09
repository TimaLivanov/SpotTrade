"use client";

import { Fragment, useCallback, useEffect, useState, type ReactNode } from "react";
import { CandlestickChart, ChevronDown, RefreshCw, X } from "lucide-react";
import { api, errorMessage } from "@/lib/api";
import type { ClosedTrade, ClosedTradesResponse } from "@/lib/types";
import { cn, formatAmount, formatDate, formatPrice, formatUsd, statusLabel } from "@/lib/utils";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { EmptyState } from "@/components/ui/EmptyState";
import { Modal } from "@/components/ui/Modal";
import { PriceChart } from "@/components/PriceChart";
import { TradeReviewPanel } from "@/components/TradeReviewPanel";

export type ModeFilter = "all" | "demo" | "live";

const PAGE = 100;

export function pnlClass(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "text-muted";
  return value >= 0 ? "text-emerald-300" : "text-red-300";
}

export function signedUsd(value: number): string {
  return `${value > 0 ? "+" : ""}${formatUsd(value)}`;
}

export function formatPct(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `${value > 0 ? "+" : ""}${value.toFixed(2)}%`;
}

export function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return "—";
  const total = Math.max(0, Math.round(seconds));
  if (total < 60) return `${total} сек`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes} мин`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} ч ${minutes % 60} мин`;
  const days = Math.floor(hours / 24);
  return `${days} д ${hours % 24} ч`;
}

function Detail({ label, value, className }: { label: string; value: ReactNode; className?: string }) {
  return (
    <div className={className}>
      <p className="text-[10px] uppercase tracking-wider text-muted">{label}</p>
      <div className="mt-0.5 break-words text-xs text-slate-200">{value}</div>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <p className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-accent">{title}</p>
      <div className="grid gap-x-4 gap-y-3 sm:grid-cols-2 lg:grid-cols-4">{children}</div>
    </div>
  );
}

/** Full breakdown of one closed round-trip. Reused in the Overview modal, the trade list and (later) the AI page. */
export function TradeDetailCard({ trade }: { trade: ClosedTrade }) {
  const [showChart, setShowChart] = useState(false);
  const net = trade.net ?? trade.net_pnl ?? trade.pnl ?? 0;
  const gross = trade.gross_pnl ?? trade.pnl ?? 0;
  const fees = trade.total_fees ?? (trade.sell_fee ?? 0) + (trade.entry_fee ?? 0);
  const modeLabel = trade.mode === "live" ? "реальный" : trade.mode === "dry" ? "демо" : "—";

  return (
    <div className="space-y-5 rounded-xl border border-line/70 bg-[#0b111b] p-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-semibold text-white">{trade.symbol}</span>
        <Badge tone={trade.mode === "live" ? "success" : "warning"}>{modeLabel}</Badge>
        {trade.bot_name ? <Badge>{trade.bot_name}</Badge> : <Badge>вручную</Badge>}
        {trade.exchange_name || trade.exchange ? (
          <Badge tone="info">{trade.exchange_name || trade.exchange}</Badge>
        ) : null}
        <span className={cn("ml-auto text-sm font-semibold tabular-nums", pnlClass(net))}>
          {signedUsd(net)} · {formatPct(trade.pnl_pct)}
        </span>
      </div>

      <Section title="Покупка">
        <Detail label="Дата" value={trade.opened_at ? formatDate(trade.opened_at) : "—"} />
        <Detail label="Цена" value={trade.buy_price ? formatPrice(trade.buy_price) : "—"} />
        <Detail label="Количество" value={formatAmount(trade.buy_amount ?? trade.amount)} />
        <Detail label="Сумма" value={trade.buy_cost !== null ? formatUsd(trade.buy_cost) : "—"} />
        <Detail label="Комиссия" value={formatUsd(trade.buy_fee ?? trade.entry_fee ?? 0)} />
        <Detail label="Ордер" value={<span className="font-mono text-[11px]">{trade.entry_order_id || "—"}</span>} />
        <Detail
          label="Причина входа"
          value={trade.entry_reason || "—"}
          className="sm:col-span-2"
        />
      </Section>

      <Section title="Продажа">
        <Detail label="Дата" value={formatDate(trade.closed_at)} />
        <Detail label="Цена" value={formatPrice(trade.sell_price)} />
        <Detail label="Количество" value={formatAmount(trade.amount)} />
        <Detail label="Сумма" value={trade.sell_proceeds !== null ? formatUsd(trade.sell_proceeds) : "—"} />
        <Detail label="Комиссия" value={formatUsd(trade.sell_fee ?? 0)} />
        <Detail label="Ордер" value={<span className="font-mono text-[11px]">{trade.order_id || "—"}</span>} />
        <Detail label="Причина выхода" value={trade.reason || "—"} className="sm:col-span-2" />
      </Section>

      <Section title="Результат">
        <Detail label="Валовый PnL" value={<span className={pnlClass(gross)}>{signedUsd(gross)}</span>} />
        <Detail label="Комиссии всего" value={formatUsd(fees)} />
        <Detail label="Чистая прибыль" value={<span className={cn("font-semibold", pnlClass(net))}>{signedUsd(net)}</span>} />
        <Detail label="PnL %" value={<span className={pnlClass(net)}>{formatPct(trade.pnl_pct)}</span>} />
        <Detail label="Длительность" value={formatDuration(trade.duration_sec)} />
        <Detail label="Стоп-лосс" value={trade.stop_loss ? formatPrice(trade.stop_loss) : "—"} />
        <Detail label="Тейк-профит" value={trade.take_profit ? formatPrice(trade.take_profit) : "—"} />
        <Detail label="Режим" value={modeLabel} />
      </Section>

      <div className="space-y-2">
        <button
          type="button"
          onClick={() => setShowChart((value) => !value)}
          className="inline-flex items-center gap-1.5 text-xs font-medium text-accent hover:underline"
        >
          <CandlestickChart size={14} />
          {showChart ? "Скрыть график" : "Показать график сделки"}
        </button>
        {showChart ? (
          <PriceChart
            source={{ kind: "trade", id: trade.id }}
            height={300}
            refreshMs={0}
            showToolbar
          />
        ) : null}
      </div>

      <TradeReviewPanel
        tradeId={trade.id}
        symbol={trade.symbol}
        initialReview={
          trade.review_id
            ? { id: trade.review_id, score: trade.review_score, verdict: trade.review_verdict }
            : null
        }
      />
    </div>
  );
}

const FILTERS: Array<{ key: ModeFilter; label: string }> = [
  { key: "all", label: "Все" },
  { key: "demo", label: "Демо" },
  { key: "live", label: "Реальные" },
];

export function ClosedTradesTable({
  active = true,
  initialMode = "all",
  symbol = null,
  onClearSymbol,
  sinceReset = false,
  limit = PAGE,
}: {
  active?: boolean;
  initialMode?: ModeFilter;
  /** Restrict the table to one pair (used by the per-coin tops on the Overview). */
  symbol?: string | null;
  onClearSymbol?: () => void;
  /** Only trades after the last PnL reset, so the list matches the KPI card. */
  sinceReset?: boolean;
  limit?: number;
}) {
  const [mode, setMode] = useState<ModeFilter>(initialMode);
  const [items, setItems] = useState<ClosedTrade[]>([]);
  const [totals, setTotals] = useState<ClosedTradesResponse["totals"] | null>(null);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<number | null>(null);

  const load = useCallback(
    async (offset: number, replace: boolean) => {
      setLoading(true);
      setError(null);
      try {
        const response = await api.listClosedTrades({
          mode: mode === "all" ? undefined : mode,
          symbol: symbol || undefined,
          since_reset: sinceReset,
          limit,
          offset,
        });
        setItems((previous) => (replace ? response.items : [...previous, ...response.items]));
        setTotals(response.totals);
        setTotal(response.total);
      } catch (cause) {
        setError(errorMessage(cause));
      } finally {
        setLoading(false);
      }
    },
    [mode, symbol, sinceReset, limit],
  );

  useEffect(() => {
    if (!active) return;
    setExpanded(null);
    void load(0, true);
  }, [active, load]);

  const columns = 15;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg border border-line bg-[#0b111b] p-1">
            {FILTERS.map((filter) => (
              <button
                key={filter.key}
                type="button"
                onClick={() => setMode(filter.key)}
                className={cn(
                  "rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
                  mode === filter.key ? "bg-accent text-[#04120d]" : "text-muted hover:text-white",
                )}
              >
                {filter.label}
              </button>
            ))}
          </div>
          {symbol ? (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-accent/40 bg-accent/10 px-2.5 py-1 text-[11px] text-accent">
              {symbol}
              {onClearSymbol ? (
                <button
                  type="button"
                  onClick={onClearSymbol}
                  className="opacity-70 hover:opacity-100"
                  aria-label="Показать все монеты"
                  title="Показать все монеты"
                >
                  <X size={11} />
                </button>
              ) : null}
            </span>
          ) : null}
        </div>
        <Button
          variant="ghost"
          size="sm"
          icon={<RefreshCw size={14} className={loading ? "animate-spin" : undefined} />}
          onClick={() => void load(0, true)}
          disabled={loading}
        >
          Обновить
        </Button>
      </div>

      {totals ? (
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
          <div className="rounded-lg border border-line/70 bg-panel-2/40 px-3 py-2">
            <p className="text-[10px] uppercase tracking-wider text-muted">Сделок</p>
            <p className="mt-0.5 text-sm font-semibold text-white">
              {total}
              <span className="ml-2 text-[11px] font-normal text-muted">
                +{totals.wins} / −{totals.losses}
              </span>
            </p>
          </div>
          <div className="rounded-lg border border-line/70 bg-panel-2/40 px-3 py-2">
            <p className="text-[10px] uppercase tracking-wider text-muted">Валовый PnL</p>
            <p className={cn("mt-0.5 text-sm font-semibold tabular-nums", pnlClass(totals.gross))}>
              {signedUsd(totals.gross)}
            </p>
          </div>
          <div className="rounded-lg border border-line/70 bg-panel-2/40 px-3 py-2">
            <p className="text-[10px] uppercase tracking-wider text-muted">Комиссии</p>
            <p className="mt-0.5 text-sm font-semibold tabular-nums text-slate-200">{formatUsd(totals.fees)}</p>
          </div>
          <div className="rounded-lg border border-line/70 bg-panel-2/40 px-3 py-2">
            <p className="text-[10px] uppercase tracking-wider text-muted">Чистая прибыль</p>
            <p className={cn("mt-0.5 text-sm font-semibold tabular-nums", pnlClass(totals.net))}>
              {signedUsd(totals.net)}
            </p>
          </div>
          <div className="rounded-lg border border-line/70 bg-panel-2/40 px-3 py-2">
            <p className="text-[10px] uppercase tracking-wider text-muted">Винрейт</p>
            <p className="mt-0.5 text-sm font-semibold text-white">
              {totals.wins + totals.losses
                ? `${((totals.wins / (totals.wins + totals.losses)) * 100).toFixed(0)}%`
                : "—"}
            </p>
          </div>
        </div>
      ) : null}

      {error ? <p className="text-xs text-danger">{error}</p> : null}

      {!loading && items.length === 0 ? (
        <EmptyState
          title="Закрытых сделок нет"
          description="Когда бот или вы закроете позицию, она появится здесь с полной раскладкой."
        />
      ) : (
        <div className="overflow-x-auto rounded-xl border border-line/70">
          <table className="w-full min-w-[1180px] text-left text-xs">
            <thead className="bg-panel-2/50 text-[10px] uppercase tracking-wider text-muted">
              <tr>
                <th className="px-3 py-2.5 font-medium">Символ</th>
                <th className="px-3 py-2.5 font-medium">Открыта</th>
                <th className="px-3 py-2.5 font-medium">Закрыта</th>
                <th className="px-3 py-2.5 text-right font-medium">Кол-во</th>
                <th className="px-3 py-2.5 text-right font-medium">Покупка</th>
                <th className="px-3 py-2.5 text-right font-medium">Сумма покупки</th>
                <th className="px-3 py-2.5 text-right font-medium">Продажа</th>
                <th className="px-3 py-2.5 text-right font-medium">Сумма продажи</th>
                <th className="px-3 py-2.5 text-right font-medium">PnL</th>
                <th className="px-3 py-2.5 text-right font-medium">Комиссии</th>
                <th className="px-3 py-2.5 text-right font-medium">Чистыми</th>
                <th className="px-3 py-2.5 text-right font-medium">%</th>
                <th className="px-3 py-2.5 font-medium">Причина</th>
                <th className="px-3 py-2.5 font-medium">Режим</th>
                <th className="px-3 py-2.5" />
              </tr>
            </thead>
            <tbody className="divide-y divide-line/70">
              {items.map((trade) => {
                const net = trade.net ?? trade.net_pnl ?? trade.pnl ?? 0;
                const isOpen = expanded === trade.id;
                return (
                  <Fragment key={trade.id}>
                    <tr
                      onClick={() => setExpanded(isOpen ? null : trade.id)}
                      className={cn(
                        "cursor-pointer transition-colors hover:bg-white/[0.03]",
                        isOpen && "bg-white/[0.03]",
                      )}
                    >
                      <td className="whitespace-nowrap px-3 py-2.5 font-medium text-slate-100">
                        {trade.symbol}
                        {trade.bot_name ? (
                          <span className="ml-1.5 text-[10px] font-normal text-muted">{trade.bot_name}</span>
                        ) : null}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-muted">
                        {trade.opened_at ? formatDate(trade.opened_at) : "—"}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-muted">{formatDate(trade.closed_at)}</td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-right tabular-nums text-slate-300">
                        {formatAmount(trade.amount)}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-right tabular-nums text-slate-300">
                        {trade.buy_price ? formatPrice(trade.buy_price) : "—"}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-right tabular-nums text-slate-300">
                        {trade.buy_cost !== null ? formatUsd(trade.buy_cost) : "—"}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-right tabular-nums text-slate-300">
                        {formatPrice(trade.sell_price)}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-right tabular-nums text-slate-300">
                        {trade.sell_proceeds !== null ? formatUsd(trade.sell_proceeds) : "—"}
                      </td>
                      <td className={cn("whitespace-nowrap px-3 py-2.5 text-right tabular-nums", pnlClass(trade.gross_pnl ?? trade.pnl))}>
                        {signedUsd(trade.gross_pnl ?? trade.pnl ?? 0)}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-right tabular-nums text-slate-300">
                        {formatUsd(trade.total_fees ?? 0)}
                      </td>
                      <td className={cn("whitespace-nowrap px-3 py-2.5 text-right font-semibold tabular-nums", pnlClass(net))}>
                        {signedUsd(net)}
                      </td>
                      <td className={cn("whitespace-nowrap px-3 py-2.5 text-right tabular-nums", pnlClass(net))}>
                        {formatPct(trade.pnl_pct)}
                      </td>
                      <td className="max-w-[220px] truncate px-3 py-2.5 text-muted" title={trade.reason || ""}>
                        {trade.reason || "—"}
                      </td>
                      <td className="px-3 py-2.5">
                        <Badge tone={trade.mode === "live" ? "success" : "warning"}>
                          {trade.mode === "live" ? "реал" : trade.mode === "dry" ? "демо" : statusLabel(trade.mode || "—")}
                        </Badge>
                      </td>
                      <td className="px-2 py-2.5 text-muted">
                        <ChevronDown size={14} className={cn("transition-transform", isOpen && "rotate-180")} />
                      </td>
                    </tr>
                    {isOpen ? (
                      <tr className="bg-panel-2/20">
                        <td colSpan={columns} className="px-3 py-3">
                          <TradeDetailCard trade={trade} />
                        </td>
                      </tr>
                    ) : null}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {items.length < total ? (
        <div className="flex justify-center">
          <Button variant="secondary" size="sm" loading={loading} onClick={() => void load(items.length, false)}>
            Показать ещё ({total - items.length})
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function ClosedTradesModal({
  open,
  onClose,
  initialMode = "all",
  initialSymbol = null,
  sinceReset = false,
}: {
  open: boolean;
  onClose: () => void;
  initialMode?: ModeFilter;
  /** Pre-filter the table to one pair; the chip inside lets the user widen it again. */
  initialSymbol?: string | null;
  sinceReset?: boolean;
}) {
  const [symbol, setSymbol] = useState<string | null>(initialSymbol);

  // A new coin clicked on the Overview must re-filter an already-open modal.
  useEffect(() => {
    setSymbol(initialSymbol);
  }, [initialSymbol, open]);

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Закрытые сделки"
      description="Каждая продажа связана со своей покупкой: суммы, цены, комиссии и чистый результат. Нажмите на строку, чтобы раскрыть детали."
      width="max-w-6xl"
    >
      <ClosedTradesTable
        active={open}
        initialMode={initialMode}
        symbol={symbol}
        onClearSymbol={() => setSymbol(null)}
        sinceReset={sinceReset}
      />
    </Modal>
  );
}
