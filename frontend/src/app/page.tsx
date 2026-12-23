"use client";

import { useState, useEffect, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  Activity,
  ArrowDownRight,
  ArrowUpRight,
  Bot,
  BrainCircuit,
  ChevronRight,
  CircleDollarSign,
  Play,
  RefreshCw,
  TrendingDown,
  TrendingUp,
  Trophy,
  Wallet,
  type LucideIcon,
} from "lucide-react";
import { api, errorMessage } from "@/lib/api";
import type { CoinStats, CoinStatsResponse, Overview } from "@/lib/types";
import { cn, formatAmount, formatDate, formatPrice, formatUsd, statusLabel } from "@/lib/utils";
import { Badge, StatusBadge } from "@/components/ui/Badge";
import { ClosedTradesModal, formatPct, pnlClass, signedUsd } from "@/components/ClosedTrades";
import { SignalsTable } from "@/components/SignalsList";
import { MarketPulseCard } from "@/components/MarketPulse";
import { NewsCard } from "@/components/NewsCard";
import { PriceTicker } from "@/components/PriceTicker";
import { Button } from "@/components/ui/Button";
import { Card, CardHeader } from "@/components/ui/Card";
import { EmptyState } from "@/components/ui/EmptyState";
import { Notice } from "@/components/ui/Notice";
import { PageHeader } from "@/components/ui/PageHeader";

function KpiCard({
  label,
  value,
  hint,
  icon: Icon,
  tone = "default",
  onClick,
}: {
  label: string;
  value: string;
  hint: string;
  icon: LucideIcon;
  tone?: "default" | "positive" | "negative";
  onClick?: () => void;
}) {
  const interactive = Boolean(onClick);
  return (
    <Card
      className={cn(
        "p-5",
        interactive && "cursor-pointer transition-colors hover:border-accent/50 hover:bg-panel-2/40 focus-within:border-accent/50",
      )}
    >
      <div
        className="flex items-start justify-between gap-3 outline-none"
        role={interactive ? "button" : undefined}
        tabIndex={interactive ? 0 : undefined}
        onClick={onClick}
        onKeyDown={
          interactive
            ? (event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  onClick?.();
                }
              }
            : undefined
        }
      >
        <div className="min-w-0">
          <p className="text-[11px] font-medium uppercase tracking-wider text-muted">{label}</p>
          <p
            className={cn(
              "mt-2 truncate text-2xl font-semibold tracking-tight",
              tone === "positive" ? "text-emerald-300" : tone === "negative" ? "text-red-300" : "text-white",
            )}
          >
            {value}
          </p>
          <p className="mt-1 text-[11px] text-muted">{hint}</p>
        </div>
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-line bg-panel-2 text-accent">
          <Icon size={17} />
        </span>
      </div>
    </Card>
  );
}

function CoinTopCard({
  title,
  description,
  icon,
  tone,
  coins,
  total,
  loading,
  emptyText,
  onOpenAll,
  onPick,
}: {
  title: string;
  description: string;
  icon: ReactNode;
  tone: "positive" | "negative";
  coins: CoinStats[] | null;
  total: number;
  loading: boolean;
  emptyText: string;
  onOpenAll: () => void;
  onPick: (symbol: string) => void;
}) {
  const sum = coins?.reduce((acc, coin) => acc + coin.net_pnl, 0) ?? 0;
  return (
    <Card>
      <CardHeader
        title={title}
        description={description}
        icon={icon}
        action={
          <button
            type="button"
            onClick={onOpenAll}
            className="inline-flex items-center gap-1 text-[11px] text-accent hover:underline"
          >
            Все сделки <ChevronRight size={12} />
          </button>
        }
      />
      {loading ? (
        <p className="px-5 py-6 text-xs text-muted">Загрузка…</p>
      ) : !coins || coins.length === 0 ? (
        <EmptyState
          title={tone === "positive" ? "Пока без прибыли" : "Пока без убытков"}
          description={emptyText}
          icon={tone === "positive" ? <Trophy size={20} /> : <TrendingDown size={20} />}
        />
      ) : (
        <>
          <ul className="divide-y divide-line/70">
            {coins.map((coin, index) => (
              <li key={coin.symbol}>
                <button
                  type="button"
                  onClick={() => onPick(coin.symbol)}
                  className="flex w-full items-center justify-between gap-3 px-5 py-3 text-left transition-colors hover:bg-white/[0.03]"
                  title={`Открыть сделки ${coin.symbol}`}
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <span
                      className={cn(
                        "flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[11px] font-semibold",
                        tone === "positive" ? "bg-emerald-400/10 text-emerald-300" : "bg-red-400/10 text-red-300",
                      )}
                    >
                      {index + 1}
                    </span>
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-slate-100">{coin.symbol}</p>
                      <p className="mt-0.5 text-[11px] text-muted">
                        {coin.trades} {pluralTrades(coin.trades)} · винрейт {coin.win_rate.toFixed(0)}%
                        {coin.avg_pnl_pct !== null ? ` · в среднем ${formatPct(coin.avg_pnl_pct)}` : ""}
                      </p>
                    </div>
                  </div>
                  <div className="shrink-0 text-right">
                    <p className={cn("text-sm font-semibold tabular-nums", pnlClass(coin.net_pnl))}>
                      {signedUsd(coin.net_pnl)}
                    </p>
                    <p className="mt-0.5 text-[10px] text-muted">
                      комиссии {formatUsd(coin.fees)}
                    </p>
                  </div>
                </button>
              </li>
            ))}
          </ul>
          <div className="flex items-center justify-between border-t border-line/70 px-5 py-2.5 text-[11px] text-muted">
            <span>
              Показано {coins.length} из {total}
            </span>
            <span className={cn("font-medium tabular-nums", pnlClass(sum))}>Итого {signedUsd(sum)}</span>
          </div>
        </>
      )}
    </Card>
  );
}

function pluralTrades(n: number): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return "сделка";
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return "сделки";
  return "сделок";
}

export default function DashboardPage() {
  const router = useRouter();
  const [data, setData] = useState<Overview | null>(null);
  const [prices, setPrices] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<{ tone: "success" | "danger" | "warning"; text: string } | null>(null);
  const [running, setRunning] = useState(false);
  const [tradesOpen, setTradesOpen] = useState(false);
  /** Coin filter for the closed-trades modal (set when a top-list row is clicked). */
  const [tradesSymbol, setTradesSymbol] = useState<string | null>(null);
  const [coinStats, setCoinStats] = useState<CoinStatsResponse | null>(null);

  async function load() {
    try {
      const [overview, stats, tickers] = await Promise.all([
        api.overview(),
        api.coinStats({ since_reset: true, limit: 7 }).catch(() => null),
        api.listTickers("bybit", "USDT").catch(() => null),
      ]);
      setData(overview);
      setCoinStats(stats);
      if (tickers) {
        const map: Record<string, number> = {};
        for (const ticker of tickers) map[ticker.symbol] = ticker.price;
        setPrices(map);
      }
    } catch (error) {
      setNotice({ tone: "danger", text: `Не удалось получить данные: ${errorMessage(error)}` });
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 30_000);
    return () => clearInterval(timer);
  }, []);

  async function runCycle() {
    setRunning(true);
    try {
      const result = await api.runEngine();
      setNotice({
        tone: result.errors.length ? "warning" : "success",
        text: `Цикл выполнен: сигналов ${result.signals}, сделок ${result.trades}${
          result.errors.length ? `. Ошибки: ${result.errors.join("; ")}` : ""
        }`,
      });
      await load();
    } catch (error) {
      setNotice({ tone: "danger", text: errorMessage(error) });
    } finally {
      setRunning(false);
    }
  }

  const winRate =
    data && data.trades.total
      ? (data.trades.wins / Math.max(1, data.trades.total)) * 100
      : 0;

  // Live unrealised PnL of open positions: current price from tickers vs entry.
  const openCount = data?.open_positions.length ?? 0;
  let pricedPositions = 0;
  let unrealizedPnl = 0;
  for (const position of data?.open_positions ?? []) {
    const price = prices[position.symbol];
    if (!price) continue;
    pricedPositions += 1;
    unrealizedPnl += (price - position.avg_price) * position.amount;
  }
  const unrealizedValue =
    openCount === 0
      ? formatUsd(0)
      : pricedPositions > 0
        ? formatUsd(unrealizedPnl)
        : "—";

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Обзор"
        title="Спотовый терминал"
        description="Боты, позиции, сделки и сигналы в одном месте. Только спот — без плеча и фьючерсов."
        actions={
          <>
            <Button variant="secondary" icon={<RefreshCw size={16} />} onClick={() => void load()}>
              Обновить
            </Button>
            <Button variant="primary" icon={<Play size={16} />} loading={running} onClick={() => void runCycle()}>
              Прогнать цикл
            </Button>
          </>
        }
      />

      {notice ? (
        <Notice tone={notice.tone}>
          <span className="flex items-center justify-between gap-4">
            {notice.text}
            <button type="button" onClick={() => setNotice(null)} className="opacity-60 hover:opacity-100">
              Скрыть
            </button>
          </span>
        </Notice>
      ) : null}

      {data ? (
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={data.trading_enabled ? "success" : "danger"} dot>
            {data.trading_enabled ? "Торговля включена" : "Торговля выключена"}
          </Badge>
          <Badge tone={data.dry_run ? "warning" : "success"} dot>
            {data.dry_run ? "DRY_RUN: демо-режим" : "DRY_RUN: реальные ордера"}
          </Badge>
          <Badge tone="info" dot>
            ИИ: Groq
          </Badge>
        </div>
      ) : null}

      <ClosedTradesModal
        open={tradesOpen}
        onClose={() => setTradesOpen(false)}
        initialSymbol={tradesSymbol}
        sinceReset
      />

      {/* What the market looks like right now: BTC + the strongest coins. */}
      <MarketPulseCard />

      {/* Cached free-source news background: context, not a price forecast. */}
      <NewsCard />

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <KpiCard
          label="Нереализованный PnL"
          value={data ? unrealizedValue : "—"}
          hint={
            data
              ? openCount === 0
                ? "открытых позиций нет"
                : `${openCount} откр. позиций · нажмите, чтобы открыть`
              : "загрузка"
          }
          icon={CircleDollarSign}
          tone={unrealizedPnl < 0 ? "negative" : "positive"}
          onClick={() => router.push("/portfolio")}
        />
        <KpiCard
          label="Винрейт"
          value={data ? `${winRate.toFixed(0)}%` : "—"}
          hint={data ? `${data.trades.wins} прибыльных` : "загрузка"}
          icon={TrendingUp}
        />
        <KpiCard
          label="Боты"
          value={data ? `${data.bots.running}/${data.bots.total}` : "—"}
          hint="запущено / всего"
          icon={Bot}
        />
        <KpiCard
          label="Позиции"
          value={data ? String(data.positions) : "—"}
          hint={data ? `сигналов: ${data.signals}` : "загрузка"}
          icon={Wallet}
        />
      </div>

      {/* Where the money is made and lost: closed trades grouped by coin. */}
      <details className="group rounded-2xl border border-line bg-panel">
        <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-5 py-4 [&::-webkit-details-marker]:hidden">
          <div>
            <h2 className="text-sm font-semibold tracking-tight text-slate-100">Прибыльные и убыточные монеты</h2>
            <p className="mt-0.5 text-xs text-muted">Топ монет по чистой прибыли и убытку закрытых сделок</p>
          </div>
          <span className="text-[11px] text-accent group-open:hidden">Показать</span>
          <span className="hidden text-[11px] text-muted group-open:inline">Свернуть</span>
        </summary>
        <div className="grid gap-5 border-t border-line/80 p-4 xl:grid-cols-2">
          <CoinTopCard
            title="Самые прибыльные монеты"
            description="Топ монет по чистой прибыли закрытых сделок"
            icon={<Trophy size={16} />}
            tone="positive"
            coins={coinStats?.top_profitable ?? null}
            total={coinStats?.profitable_total ?? 0}
            loading={loading && !coinStats}
            emptyText="Прибыльных монет пока нет — закройте сделку в плюс, и она появится здесь."
            onOpenAll={() => {
              setTradesSymbol(null);
              setTradesOpen(true);
            }}
            onPick={(symbol) => {
              setTradesSymbol(symbol);
              setTradesOpen(true);
            }}
          />
          <CoinTopCard
            title="Самые убыточные монеты"
            description="Топ монет по чистому убытку закрытых сделок"
            icon={<TrendingDown size={16} />}
            tone="negative"
            coins={coinStats?.top_losing ?? null}
            total={coinStats?.losing_total ?? 0}
            loading={loading && !coinStats}
            emptyText="Убыточных монет нет — так держать."
            onOpenAll={() => {
              setTradesSymbol(null);
              setTradesOpen(true);
            }}
            onPick={(symbol) => {
              setTradesSymbol(symbol);
              setTradesOpen(true);
            }}
          />
        </div>
      </details>

      <div className="grid gap-5 xl:grid-cols-2">
        <Card>
          <CardHeader
            title="Открытые позиции"
            description="Что бот держит сейчас"
            icon={<Wallet size={16} />}
            action={
              <Link href="/portfolio" className="text-[11px] text-accent hover:underline">
                Все позиции
              </Link>
            }
          />
          {loading ? (
            <p className="px-5 py-6 text-xs text-muted">Загрузка…</p>
          ) : !data?.open_positions.length ? (
            <EmptyState
              title="Позиций нет"
              description="Как только бот найдёт сетап, позиция появится здесь."
              icon={<Wallet size={20} />}
            />
          ) : (
            <ul className="divide-y divide-line/70">
              {data.open_positions.slice(0, 3).map((position) => (
                <li key={position.id} className="flex items-center justify-between gap-3 px-5 py-3.5">
                  <div>
                    <p className="text-sm font-medium text-slate-100">{position.symbol}</p>
                    <p className="mt-0.5 text-[11px] text-muted">
                      {formatAmount(position.amount)} @ {formatPrice(position.avg_price)}
                    </p>
                  </div>
                  <div className="text-right text-[11px]">
                    <p className="text-red-300">SL: {position.stop_loss ? formatPrice(position.stop_loss) : "—"}</p>
                    <p className="text-emerald-300">TP: {position.take_profit ? formatPrice(position.take_profit) : "—"}</p>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card>
          <CardHeader
            title="Последние сделки"
            description="Покупки и продажи"
            icon={<Activity size={16} />}
            action={
              <Link href="/portfolio" className="text-[11px] text-accent hover:underline">
                Вся история
              </Link>
            }
          />
          {!data?.recent_trades.length ? (
            <EmptyState title="Сделок пока нет" description="Запусти бота, чтобы он начал искать сетапы." icon={<Activity size={20} />} />
          ) : (
            <ul className="divide-y divide-line/70">
              {data.recent_trades.slice(0, 3).map((trade) => (
                <li key={trade.id} className="flex items-center justify-between gap-3 px-5 py-3.5">
                  <div className="flex items-center gap-2.5">
                    <span
                      className={cn(
                        "flex h-7 w-7 items-center justify-center rounded-lg border",
                        trade.side === "buy"
                          ? "border-emerald-400/30 bg-emerald-400/10 text-emerald-300"
                          : "border-red-400/30 bg-red-400/10 text-red-300",
                      )}
                    >
                      {trade.side === "buy" ? <ArrowUpRight size={13} /> : <ArrowDownRight size={13} />}
                    </span>
                    <div>
                      <p className="text-sm font-medium text-slate-100">{trade.symbol}</p>
                      <p className="mt-0.5 text-[11px] text-muted">
                        {statusLabel(trade.side)} · {formatAmount(trade.amount)} @ {formatPrice(trade.price)}
                      </p>
                    </div>
                  </div>
                  <div className="text-right">
                    <p className={cn("text-xs", Number(trade.pnl || 0) >= 0 ? "text-emerald-300" : "text-red-300")}>
                      {trade.pnl === null || trade.pnl === undefined ? "—" : formatUsd(Number(trade.pnl))}
                    </p>
                    <p className="mt-0.5 text-[10px] text-muted">{formatDate(trade.created_at)}</p>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      <details className="group rounded-2xl border border-line bg-panel">
        <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-5 py-4 [&::-webkit-details-marker]:hidden">
          <div>
            <h2 className="text-sm font-semibold tracking-tight text-slate-100">Последние сигналы</h2>
            <p className="mt-0.5 text-xs text-muted">
              Что нашёл движок и как отреагировал ИИ
              {data?.recent_signals.length ? ` · ${data.recent_signals.length}` : ""}
            </p>
          </div>
          <span className="flex items-center gap-3">
            <Link href="/ai" className="text-[11px] text-accent hover:underline">
              Разбор сигналов
            </Link>
            <span className="text-[11px] text-muted group-open:hidden">Показать</span>
            <span className="hidden text-[11px] text-muted group-open:inline">Свернуть</span>
          </span>
        </summary>
        <div className="border-t border-line/80">
          {!data?.recent_signals.length ? (
            <EmptyState
              title="Сигналов пока нет"
              description="Движок проверяет рынок каждую минуту по расписанию."
              icon={<BrainCircuit size={20} />}
            />
          ) : (
            <SignalsTable signals={data.recent_signals} />
          )}
        </div>
      </details>
    </div>
  );
}