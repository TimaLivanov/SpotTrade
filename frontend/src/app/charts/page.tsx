"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { CandlestickChart, Search } from "lucide-react";
import { api } from "@/lib/api";
import type { ChartResponse, ClosedTrade, Position, Ticker } from "@/lib/types";
import { Card, CardHeader } from "@/components/ui/Card";
import { PageHeader } from "@/components/ui/PageHeader";
import { EmptyState } from "@/components/ui/EmptyState";
import { SelectField, TextField } from "@/components/ui/Form";
import { PriceChart, type Timeframe } from "@/components/PriceChart";
import { formatPrice } from "@/lib/utils";
import { cn, formatAmount, formatDate, formatUsd } from "@/lib/utils";

type Mode = "positions" | "trades" | "symbol";

const MODES: Array<{ key: Mode; label: string }> = [
  { key: "positions", label: "Открытые позиции" },
  { key: "trades", label: "Закрытые сделки" },
  { key: "symbol", label: "Любая монета" },
];

export default function ChartsPage() {
  const [mode, setMode] = useState<Mode>("positions");
  const [positions, setPositions] = useState<Position[]>([]);
  const [trades, setTrades] = useState<ClosedTrade[]>([]);
  const [tickers, setTickers] = useState<Ticker[]>([]);
  const [positionId, setPositionId] = useState<number | null>(null);
  const [tradeId, setTradeId] = useState<number | null>(null);
  const [symbol, setSymbol] = useState("BTC/USDT");
  const [symbolInput, setSymbolInput] = useState("BTC/USDT");
  const [timeframe, setTimeframe] = useState<Timeframe>("1h");
  const [payload, setPayload] = useState<ChartResponse | null>(null);
  const [listError, setListError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    // Deep link from the dashboard's market pulse: /charts/?symbol=ALGO%2FUSDT
    const requested = new URLSearchParams(window.location.search).get("symbol");
    if (requested) {
      const normalized = normalizeSymbol(requested);
      if (normalized) {
        setMode("symbol");
        setSymbol(normalized);
        setSymbolInput(normalized);
      }
    }
    (async () => {
      try {
        const [pos, closed, tick] = await Promise.all([
          api.listPositions(),
          api.listClosedTrades({ limit: 100 }),
          api.listTickers("bybit", "USDT"),
        ]);
        if (cancelled) return;
        const openPositions = pos.filter((p) => p.status === "open");
        setPositions(openPositions);
        setTrades(closed.items);
        setTickers(tick);
        setPositionId((current) =>
          openPositions.some((p) => p.id === current) ? current : openPositions[0]?.id ?? null,
        );
        if (closed.items.length) setTradeId((current) => current ?? closed.items[0].id);
      } catch (error) {
        if (!cancelled) setListError(error instanceof Error ? error.message : "Не удалось загрузить списки");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const onLoad = useCallback((data: ChartResponse) => setPayload(data), []);

  const selectedPosition = useMemo(
    () => positions.find((p) => p.id === positionId) ?? null,
    [positions, positionId],
  );
  const selectedTrade = useMemo(() => trades.find((t) => t.id === tradeId) ?? null, [trades, tradeId]);

  const source = useMemo(() => {
    if (mode === "positions" && positionId) return { kind: "position" as const, id: positionId };
    if (mode === "trades" && tradeId) return { kind: "trade" as const, id: tradeId };
    return { kind: "symbol" as const, symbol };
  }, [mode, positionId, tradeId, symbol]);

  const hasSource =
    (mode === "positions" && positionId !== null) ||
    (mode === "trades" && tradeId !== null) ||
    mode === "symbol";

  const tickerOptions = useMemo(
    () =>
      tickers.slice(0, 150).map((t) => ({
        value: t.symbol,
        label: `${t.symbol} · ${formatPrice(t.price)}`,
      })),
    [tickers],
  );

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Графики"
        title="Свечной график"
        description="Реальные свечи с биржи. Для позиций и сделок отмечены вход, выход, стоп-лосс и тейк-профит."
      />

      <Card>
        <div className="flex flex-wrap items-end gap-4 px-5 py-4">
          <div className="flex rounded-lg border border-line bg-[#0b111b] p-0.5">
            {MODES.map((item) => (
              <button
                key={item.key}
                type="button"
                onClick={() => {
                  setMode(item.key);
                  setPayload(null);
                }}
                className={cn(
                  "rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
                  mode === item.key ? "bg-accent/15 text-accent" : "text-muted hover:text-white",
                )}
              >
                {item.label}
              </button>
            ))}
          </div>

          {mode === "positions" ? (
            <div className="min-w-[260px] flex-1">
              <SelectField
                label="Позиция"
                value={positionId ? String(positionId) : ""}
                onChange={(e) => {
                  setPositionId(Number(e.target.value) || null);
                  setPayload(null);
                }}
                options={positions.map((p) => ({
                  value: String(p.id),
                  label: `${p.symbol} · ${formatAmount(p.amount)} · вход ${formatPrice(p.avg_price)}`,
                }))}
              />
            </div>
          ) : null}

          {mode === "trades" ? (
            <div className="min-w-[260px] flex-1">
              <SelectField
                label="Сделка"
                value={tradeId ? String(tradeId) : ""}
                onChange={(e) => {
                  setTradeId(Number(e.target.value) || null);
                  setPayload(null);
                }}
                options={trades.map((t) => ({
                  value: String(t.id),
                  label: `#${t.id} ${t.symbol} · ${formatDate(t.closed_at)} · ${signed(t.net ?? t.net_pnl ?? t.pnl ?? 0)}`,
                }))}
              />
            </div>
          ) : null}

          {mode === "symbol" ? (
            <form
              className="flex min-w-[260px] flex-1 items-end gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                const next = normalizeSymbol(symbolInput);
                if (next) {
                  setSymbol(next);
                  setPayload(null);
                }
              }}
            >
              <div className="flex-1">
                <TextField
                  label="Пара"
                  value={symbolInput}
                  onChange={(e) => setSymbolInput(e.target.value)}
                  placeholder="SOL/USDT"
                  list="chart-symbols"
                />
                <datalist id="chart-symbols">
                  {tickerOptions.map((o) => (
                    <option key={o.value} value={o.value} />
                  ))}
                </datalist>
              </div>
              <button
                type="submit"
                className="mb-px inline-flex h-10 items-center gap-2 rounded-lg border border-line bg-panel-2 px-3 text-sm text-slate-200 hover:border-[#3b4b63] hover:bg-[#1a2433]"
              >
                <Search size={14} />
                Показать
              </button>
            </form>
          ) : null}
        </div>
      </Card>

      {listError ? (
        <Card>
          <EmptyState title="Не удалось загрузить списки" description={listError} />
        </Card>
      ) : null}

      {!hasSource ? (
        <Card>
          <EmptyState
            title={mode === "positions" ? "Нет открытых позиций" : "Нет закрытых сделок"}
            description="Выберите режим «Любая монета», чтобы посмотреть график любой пары."
            icon={<CandlestickChart size={20} />}
          />
        </Card>
      ) : (
        <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_320px]">
          <Card>
            <div className="px-5 py-4">
              <PriceChart
                source={source}
                timeframe={timeframe}
                onTimeframeChange={setTimeframe}
                height={420}
                refreshMs={30_000}
                onLoad={onLoad}
              />
            </div>
          </Card>

          <DetailsPanel
            mode={mode}
            payload={payload}
            position={selectedPosition}
            trade={selectedTrade}
            symbol={symbol}
          />
        </div>
      )}
    </div>
  );
}

function DetailsPanel({
  mode,
  payload,
  position,
  trade,
  symbol,
}: {
  mode: Mode;
  payload: ChartResponse | null;
  position: Position | null;
  trade: ClosedTrade | null;
  symbol: string;
}) {
  const markers = payload?.markers;
  // Levels are known from the position/trade row before the candles arrive, so
  // the panel never claims "не задан" while the chart is still loading.
  const stopLevel = markers?.stop_loss ?? position?.stop_loss ?? trade?.stop_loss ?? null;
  const targetLevel = markers?.take_profit ?? position?.take_profit ?? trade?.take_profit ?? null;
  const levelsKnown = Boolean(markers) || Boolean(position) || Boolean(trade);
  const levelText = (level: number | null) => (level ? formatPrice(level) : levelsKnown ? "не задан" : "—");
  const entry =
    mode === "positions"
      ? markers?.entry?.price ?? position?.avg_price ?? null
      : mode === "trades"
        ? markers?.entry?.price ?? trade?.buy_price ?? null
        : null;
  const current = mode === "positions" ? markers?.current ?? null : null;
  const exit = mode === "trades" ? markers?.exit?.price ?? trade?.sell_price ?? null : null;
  const title =
    mode === "symbol"
      ? payload?.symbol ?? symbol
      : payload?.symbol ?? position?.symbol ?? trade?.symbol ?? "—";

  return (
    <Card className="h-fit">
      <CardHeader
        title={title}
        description={
          mode === "positions" ? "Открытая позиция" : mode === "trades" ? "Закрытая сделка" : "Рыночные данные"
        }
      />
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 px-5 py-4 text-sm">
        {mode === "positions" ? (
          <Field label="Вход" value={entry ? formatPrice(entry) : "—"} tone="text-[#5b9cff]" />
        ) : null}
        {mode === "trades" ? (
          <>
            <Field label="Вход" value={entry ? formatPrice(entry) : "—"} tone="text-[#5b9cff]" />
            <Field label="Выход" value={exit ? formatPrice(exit) : "—"} tone="text-[#f5b14c]" />
          </>
        ) : null}
        {mode === "positions" ? <Field label="Сейчас" value={current ? formatPrice(current) : "—"} /> : null}
        {mode !== "symbol" ? (
          <>
            <Field
              label="Стоп-лосс"
              value={levelText(stopLevel)}
              tone={stopLevel ? "text-red-300" : "text-muted"}
            />
            <Field
              label="Тейк-профит"
              value={levelText(targetLevel)}
              tone={targetLevel ? "text-emerald-300" : "text-muted"}
            />
          </>
        ) : null}

        {mode === "positions" && position ? (
          <>
            <Field label="Количество" value={formatAmount(position.amount)} />
            <Field
              label="Нереализ. PnL"
              value={current && entry ? signed((current - entry) * position.amount) : "—"}
              tone={current && entry ? pnlTone((current - entry) * position.amount) : undefined}
            />
            <Field label="Открыта" value={position.opened_at ? formatDate(position.opened_at) : "—"} />
            <Field
              label="Изменение"
              value={current && entry ? pct(current, entry) : "—"}
              tone={current && entry ? pnlTone(current - entry) : undefined}
            />
          </>
        ) : null}

        {mode === "trades" && trade ? (
          <>
            <Field label="Количество" value={formatAmount(trade.amount)} />
            <Field
              label="Чистая прибыль"
              value={signed(trade.net ?? trade.net_pnl ?? trade.pnl ?? 0)}
              tone={pnlTone(trade.net ?? trade.net_pnl ?? trade.pnl ?? 0)}
            />
            <Field label="Открыта" value={trade.opened_at ? formatDate(trade.opened_at) : "—"} />
            <Field label="Закрыта" value={formatDate(trade.closed_at)} />
            <Field label="Комиссии" value={formatUsd(trade.total_fees ?? 0)} />
            <Field label="Причина выхода" value={trade.reason || "—"} />
          </>
        ) : null}

        {mode === "symbol" && payload ? (
          <>
            <Field label="Биржа" value={payload.exchange} />
            <Field label="Таймфрейм" value={payload.timeframe} />
            <Field label="Свечей" value={String(payload.candles.length)} />
            <Field
              label="Последняя"
              value={payload.candles.length ? formatPrice(payload.candles[payload.candles.length - 1].close) : "—"}
            />
          </>
        ) : null}
      </dl>
    </Card>
  );
}

function Field({ label, value, tone }: { label: string; value: string; tone?: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] uppercase tracking-wide text-muted">{label}</dt>
      <dd className={cn("mt-0.5 truncate font-medium tabular-nums text-slate-100", tone)}>{value}</dd>
    </div>
  );
}

function signed(value: number): string {
  return `${value >= 0 ? "+" : "−"}${formatUsd(Math.abs(value))}`;
}

function pnlTone(value: number): string {
  return value >= 0 ? "text-emerald-300" : "text-red-300";
}

function pct(current: number, base: number): string {
  const value = ((current - base) / base) * 100;
  return `${value >= 0 ? "+" : ""}${value.toFixed(2)}%`;
}

function normalizeSymbol(raw: string): string | null {
  const text = raw.trim().toUpperCase().replace(/[-_]/g, "/");
  if (!text) return null;
  if (text.includes("/")) return text;
  for (const quote of ["USDT", "USDC", "USD", "BTC", "ETH"]) {
    if (text.endsWith(quote) && text.length > quote.length) {
      return `${text.slice(0, -quote.length)}/${quote}`;
    }
  }
  return `${text}/USDT`;
}
