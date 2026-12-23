"use client";

import { useEffect, useMemo, useState } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  CandlestickChart,
  ListOrdered,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Trash2,
  Wallet,
  X,
} from "lucide-react";
import { api, errorMessage } from "@/lib/api";
import type { Overview, Position, Trade, SignalRow, EventRow, ExchangeAccount, ManualTradePayload, ManualTradeResult, TradingModeState, Ticker, PerformanceReport } from "@/lib/types";
import { cn, formatAmount, formatDate, formatPrice, formatUsd, statusLabel } from "@/lib/utils";
import { Badge, StatusBadge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Card, CardHeader } from "@/components/ui/Card";
import { formatPct, pnlClass, signedUsd } from "@/components/ClosedTrades";
import { SignalsList } from "@/components/SignalsList";
import { EmptyState } from "@/components/ui/EmptyState";
import { Modal } from "@/components/ui/Modal";
import { Notice } from "@/components/ui/Notice";
import { PageHeader } from "@/components/ui/PageHeader";
import { SelectField, TextareaField, TextField } from "@/components/ui/Form";
import { Switch } from "@/components/ui/Switch";
import { PriceChart } from "@/components/PriceChart";
export default function PortfolioPage() {
  const [positions, setPositions] = useState<Position[]>([]);
  const [trades, setTrades] = useState<Trade[]>([]);
  const [signals, setSignals] = useState<SignalRow[]>([]);
  const [events, setEvents] = useState<EventRow[]>([]);
  const [exchanges, setExchanges] = useState<ExchangeAccount[]>([]);
  const [tradingEnabled, setTradingEnabled] = useState(true);
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState(false);
  const [notice, setNotice] = useState<{ tone: "success" | "danger" | "warning"; text: string } | null>(null);
  const [manualOpen, setManualOpen] = useState(false);
  const [manualBusy, setManualBusy] = useState(false);
  const [manualError, setManualError] = useState("");
  const [manualResult, setManualResult] = useState("");
  const [manualForm, setManualForm] = useState({
    exchange_account_id: 0,
    symbol: "BTC/USDT",
    side: "buy" as "buy" | "sell",
    quote_amount: 100,
    base_amount: "",
    price: "",
    order_type: "market" as "market" | "limit",
    stop_loss: "",
    take_profit: "",
    reason: "",
  });
  const [tickers, setTickers] = useState<Ticker[]>([]);
  const [chartPositionId, setChartPositionId] = useState<number | null>(null);
  const [closingId, setClosingId] = useState<number | null>(null);
  const [levelsFor, setLevelsFor] = useState<Position | null>(null);
  const [levelsForm, setLevelsForm] = useState({ stop_loss: "", take_profit: "" });
  const [levelsBusy, setLevelsBusy] = useState(false);
  const [levelsError, setLevelsError] = useState("");
  const [resetBusy, setResetBusy] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [wipeBusy, setWipeBusy] = useState(false);
  const [confirmWipe, setConfirmWipe] = useState(false);
  const [wipeText, setWipeText] = useState("");
  const [pnlResetAt, setPnlResetAt] = useState<string | null>(null);
  const [pnlResetTradeId, setPnlResetTradeId] = useState(0);
  const [performance, setPerformance] = useState<PerformanceReport | null>(null);

  // Latest prices for the open positions (one ticker pull, matched by symbol).
  const currentPrices = useMemo(() => {
    const map: Record<string, number> = {};
    for (const ticker of tickers) map[ticker.symbol] = ticker.price;
    return map;
  }, [tickers]);

  async function loadTickers() {
    try {
      const data = await api.listTickers("bybit", "USDT");
      setTickers(data);
    } catch (error) {
      console.error("Не удалось загрузить монеты:", error);
    }
  }

  useEffect(() => {
    void loadTickers();
    const interval = setInterval(() => void loadTickers(), 60_000);
    return () => clearInterval(interval);
  }, []);

  async function load() {
    setLoading(true);
    try {
      const [pos, tr, sig, ev, settings, ex, overview, perf] = await Promise.all([
        api.listPositions(),
        api.listTrades(),
        api.listSignals(),
        api.listEvents(),
        api.getSettings(),
        api.listExchanges(),
        api.overview(),
        api.performance({ since_reset: true }).catch(() => null),
      ]);
      // Only open positions belong in the «Открытые позиции» block: closed
      // rows keep amount = 0 and the close route rejects them with 404.
      const openPositions = pos.filter((p) => p.status === "open" && p.amount > 0);
      setPositions(openPositions);
      setChartPositionId((current) =>
        current !== null && openPositions.some((p) => p.id === current) ? current : openPositions[0]?.id ?? null,
      );
      setTrades(tr);
      setSignals(sig);
      setEvents(ev);
      setExchanges(ex);
      setTradingEnabled(settings.trading_enabled !== "0");
      setPnlResetTradeId(Number(overview.pnl_reset?.trade_id ?? 0) || 0);
      setPnlResetAt(overview.pnl_reset?.at || null);
      setPerformance(perf);
    } catch (error) {
      setNotice({ tone: "danger", text: `Не удалось загрузить данные: ${errorMessage(error)}` });
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function toggleTrading(value: boolean) {
    setTradingEnabled(value);
    try {
      await api.setSettings({ trading_enabled: value ? "1" : "0" });
      setNotice({
        tone: value ? "success" : "warning",
        text: value ? "Торговля включена." : "Торговля выключена (kill switch).",
      });
    } catch (error) {
      setTradingEnabled(!value);
      setNotice({ tone: "danger", text: errorMessage(error) });
    }
  }

  async function submitManual() {
    if (!manualForm.exchange_account_id) {
      setManualError("Выберите биржевой аккаунт");
      return;
    }
    if (manualForm.side === "buy" && !(Number(manualForm.quote_amount) >= 5)) {
      setManualError("Минимальная сумма покупки — 5 USDT");
      return;
    }
    setManualBusy(true);
    setManualError("");
    setManualResult("");
    try {
      const result = await api.manualTrade({
        exchange_account_id: manualForm.exchange_account_id,
        symbol: manualForm.symbol,
        side: manualForm.side,
        quote_amount: manualForm.side === "buy" ? Number(manualForm.quote_amount) || undefined : undefined,
        base_amount: manualForm.side === "sell" ? Number(manualForm.base_amount) || undefined : undefined,
        price: manualForm.price ? Number(manualForm.price) : null,
        order_type: manualForm.order_type,
        stop_loss: manualForm.stop_loss ? Number(manualForm.stop_loss) : null,
        take_profit: manualForm.take_profit ? Number(manualForm.take_profit) : null,
        reason: manualForm.reason || undefined,
      });
      setManualResult(
        `OK · режим ${result.mode} · ${result.symbol} · ${result.side === "buy" ? "покупка" : "продажа"} · ${result.amount} по цене ${result.price}`,
      );
      setManualOpen(false);
      await load();
    } catch (error) {
      setManualError(errorMessage(error));
    } finally {
      setManualBusy(false);
    }
  }

  async function runEngine() {
    setRunning(true);
    try {
      const result = await api.runEngine();
      setNotice({
        tone: result.errors.length ? "warning" : "success",
        text: `Цикл выполнен: ботов ${result.bots}, просканировано ${result.scanned}, сигналов ${result.signals}, сделок ${result.trades}${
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

  async function closePosition(id: number) {
    const position = positions.find((p) => p.id === id);
    const label = position ? `${position.symbol} (${formatAmount(position.amount)})` : `#${id}`;
    if (!window.confirm(`Закрыть позицию ${label} по рыночной цене?`)) return;
    setClosingId(id);
    try {
      const result = await api.closePosition(id);
      setNotice({
        tone: result.net_pnl >= 0 ? "success" : "warning",
        text: `Позиция ${result.symbol} закрыта: ${formatAmount(result.amount)} по ${formatPrice(result.price)} · PnL ${signedUsd(result.net_pnl)} (с комиссиями)`,
      });
      if (chartPositionId === id) setChartPositionId(null);
      await load();
    } catch (error) {
      setNotice({ tone: "danger", text: `Не удалось закрыть позицию: ${errorMessage(error)}` });
    } finally {
      setClosingId(null);
    }
  }

  function openLevels(position: Position) {
    setLevelsFor(position);
    setLevelsForm({
      stop_loss: position.stop_loss ? String(position.stop_loss) : "",
      take_profit: position.take_profit ? String(position.take_profit) : "",
    });
    setLevelsError("");
  }

  async function saveLevels() {
    if (!levelsFor) return;
    const stop = Number(levelsForm.stop_loss);
    const target = Number(levelsForm.take_profit);
    if (!(stop > 0) || !(target > 0)) {
      setLevelsError("Укажите и стоп-лосс, и тейк-профит — позиция не должна оставаться без защиты");
      return;
    }
    if (!(stop < levelsFor.avg_price)) {
      setLevelsError(`Стоп-лосс должен быть ниже цены входа (${formatPrice(levelsFor.avg_price)})`);
      return;
    }
    if (!(target > levelsFor.avg_price)) {
      setLevelsError(`Тейк-профит должен быть выше цены входа (${formatPrice(levelsFor.avg_price)})`);
      return;
    }
    setLevelsBusy(true);
    setLevelsError("");
    try {
      await api.updatePositionLevels(levelsFor.id, { stop_loss: stop, take_profit: target });
      setNotice({ tone: "success", text: `Уровни ${levelsFor.symbol} обновлены: стоп ${formatPrice(stop)}, тейк ${formatPrice(target)}` });
      setLevelsFor(null);
      await load();
    } catch (error) {
      setLevelsError(errorMessage(error));
    } finally {
      setLevelsBusy(false);
    }
  }

  async function resetPnl() {
    setResetBusy(true);
    try {
      await api.resetPnl();
      setNotice({
        tone: "success",
        text: "Счётчик PnL сброшен. Сделки остались в истории, но в KPI больше не учитываются.",
      });
      setConfirmReset(false);
      await load();
    } catch (error) {
      setNotice({ tone: "danger", text: `Не удалось сбросить PnL: ${errorMessage(error)}` });
    } finally {
      setResetBusy(false);
    }
  }

  // Full wipe of the trading ledger: every trade, position, signal, review,
  // lesson and event goes; strategies, bots, accounts and settings stay.
  async function wipeAll() {
    setWipeBusy(true);
    try {
      const result = await api.resetAllStats();
      const removed = result.removed ?? {};
      setNotice({
        tone: "success",
        text: `Статистика очищена: сделок ${removed.trades ?? 0}, позиций ${removed.positions ?? 0}, сигналов ${removed.signals ?? 0}, событий ${removed.events ?? 0}, разборов ${removed.trade_reviews ?? 0}, журнал автоулучшений ${removed.strategy_improvements ?? 0}. Стратегии, боты, биржи и настройки на месте.`,
      });
      setConfirmWipe(false);
      setWipeText("");
      await load();
    } catch (error) {
      setNotice({ tone: "danger", text: `Не удалось очистить статистику: ${errorMessage(error)}` });
    } finally {
      setWipeBusy(false);
    }
  }

  // Realised PnL honours the last reset: sells booked before it are history only.
  const closed = trades.filter(
    (trade) => trade.pnl !== null && trade.pnl !== undefined && trade.id > pnlResetTradeId,
  );
  const pnl = closed.reduce((sum, trade) => sum + Number(trade.net_pnl ?? trade.pnl ?? 0), 0);
  const wins = closed.filter((trade) => Number(trade.net_pnl ?? trade.pnl) > 0).length;
  const winRate = closed.length ? (wins / closed.length) * 100 : 0;

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Портфель"
        title="Позиции, сделки и журнал"
        description="Что бот держит сейчас, что уже закрыл и что происходило в системе."
        actions={
          <>
            <Button variant="secondary" icon={<RefreshCw size={16} />} onClick={() => void load()}>
              Обновить
            </Button>
            <Button variant="secondary" icon={<Plus size={16} />} onClick={() => setManualOpen(true)}>
              Ручная сделка
            </Button>
            <Button variant="primary" icon={<Play size={16} />} loading={running} onClick={() => void runEngine()}>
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

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Card className="p-5">
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="text-[11px] uppercase tracking-wider text-muted">Реализованный PnL</p>
              <p className={cn("mt-2 text-2xl font-semibold", pnl >= 0 ? "text-emerald-300" : "text-red-300")}>
                {formatUsd(pnl)}
              </p>
              <p className="mt-1 text-[11px] text-muted">
                {closed.length} закрытых сделок
                {pnlResetAt ? ` · сброшен ${formatDate(pnlResetAt)}` : ""}
              </p>
            </div>
            <Button
              variant="ghost"
              size="sm"
              icon={<RotateCcw size={13} />}
              onClick={() => setConfirmReset(true)}
              title="Обнулить счётчик PnL (сделки останутся в истории)"
            >
              Сбросить
            </Button>
            <Button
              variant="ghost"
              size="sm"
              icon={<Trash2 size={13} />}
              onClick={() => {
                setWipeText("");
                setConfirmWipe(true);
              }}
              title="Удалить все сделки, позиции, сигналы и события (стратегии и боты останутся)"
              className="text-red-300 hover:text-red-200"
            >
              Очистить всё
            </Button>
          </div>
        </Card>
        <Card className="p-5">
          <p className="text-[11px] uppercase tracking-wider text-muted">Винрейт</p>
          <p className="mt-2 text-2xl font-semibold text-white">{winRate.toFixed(0)}%</p>
          <p className="mt-1 text-[11px] text-muted">{wins} прибыльных</p>
        </Card>
        <Card className="p-5">
          <p className="text-[11px] uppercase tracking-wider text-muted">Открытые позиции</p>
          <p className="mt-2 text-2xl font-semibold text-white">{positions.length}</p>
          <p className="mt-1 text-[11px] text-muted">всего сигналов: {signals.length}</p>
        </Card>
        <Card className="p-5">
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="text-[11px] uppercase tracking-wider text-muted">Торговля</p>
              <p className={cn("mt-2 text-sm font-semibold", tradingEnabled ? "text-emerald-300" : "text-red-300")}>
                {tradingEnabled ? "Включена" : "Выключена"}
              </p>
              <p className="mt-1 text-[11px] text-muted">Kill switch</p>
            </div>
            <Switch checked={tradingEnabled} onChange={(value) => void toggleTrading(value)} label="Торговля" />
          </div>
        </Card>
      </div>

      <Card>
        <CardHeader
          title="Демо-отчёт с комиссиями"
          description="Честная оценка после сброса: комиссии и проскальзывание уже в цене, цель — 30+ сделок и PF ≥ 1.3"
          icon={<Activity size={16} />}
        />
        {!performance ? (
          <p className="px-5 py-6 text-xs text-muted">Загрузка…</p>
        ) : (
          <div className="space-y-4 p-5">
            <div
              className={cn(
                "rounded-lg border px-3 py-2 text-xs",
                performance.target.passed
                  ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-200"
                  : performance.target.status === "enough"
                    ? "border-amber-500/30 bg-amber-500/10 text-amber-200"
                    : "border-line/70 bg-panel-2/40 text-slate-300",
              )}
            >
              {performance.target.passed ? (
                <>✓ Цель демо-этапа выполнена: {performance.trades} сделок, PF {performance.profit_factor?.toFixed(2) ?? "—"}, чистый PnL {signedUsd(performance.net_pnl)}.</>
              ) : performance.target.status === "enough" ? (
                <>Выборка {performance.trades} сделок есть, но цель не выполнена: нужны чистый PnL &gt; 0 и PF ≥ {performance.target.pf_target} (сейчас PF {performance.profit_factor?.toFixed(2) ?? "—"}, net {signedUsd(performance.net_pnl)}).</>
              ) : (
                <>Сбор выборки: {performance.trades} из {performance.target.min_trades} минимум / {performance.target.target_trades} цель. Не повышаем риск и не включаем реал раньше срока.</>
              )}
            </div>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6">
              <Metric label="Чистый PnL" value={signedUsd(performance.net_pnl)} tone={pnlClass(performance.net_pnl)} />
              <Metric label="Валовый PnL" value={signedUsd(performance.gross_pnl)} tone={pnlClass(performance.gross_pnl)} />
              <Metric label="Комиссии" value={formatUsd(performance.fees)} />
              <Metric
                label="Profit Factor"
                value={performance.profit_factor === null ? "—" : performance.profit_factor.toFixed(2)}
                tone={performance.profit_factor !== null && performance.profit_factor >= performance.target.pf_target ? "text-emerald-300" : undefined}
              />
              <Metric label="Винрейт" value={`${performance.win_rate.toFixed(1)}%`} hint={`${performance.wins} побед / ${performance.losses} убытков`} />
              <Metric label="Матожидание" value={signedUsd(performance.expectancy)} tone={pnlClass(performance.expectancy)} hint="на сделку" />
              <Metric label="Средняя прибыль" value={formatUsd(performance.avg_win)} tone="text-emerald-300" />
              <Metric label="Средний убыток" value={formatUsd(performance.avg_loss)} tone="text-red-300" />
              <Metric label="Средняя сделка" value={formatPct(performance.avg_trade_pct)} />
              <Metric
                label="Макс. просадка"
                value={formatUsd(performance.max_drawdown_usdt)}
                hint={`${performance.max_drawdown_pct.toFixed(2)}% от ${formatUsd(performance.balance_basis)}`}
                tone="text-amber-300"
              />
              <Metric
                label="Загрузка капитала"
                value={performance.utilization_pct === null ? "—" : `${performance.utilization_pct.toFixed(1)}%`}
                hint={`средняя позиция ${formatUsd(performance.avg_exposure_usdt)}`}
              />
              <Metric
                label="Средняя длительность"
                value={performance.avg_duration_hours === null ? "—" : `${performance.avg_duration_hours.toFixed(1)} ч`}
                hint={`объём ${formatUsd(performance.volume)}`}
              />
            </div>
            <p className="text-[11px] text-muted">
              Модель: комиссия {performance.model.fee_pct_per_side}% за сторону, проскальзывание {performance.model.slippage_pct_per_side}% на входе/выходе (taker), maker-вход в демо исполняется в {performance.model.maker_entry_fill_pct}% случаев. Факт. комиссии/объём: {performance.fee_pct_volume}%.
            </p>
          </div>
        )}
      </Card>

      <Card>
        <CardHeader
          title="Открытые позиции"
          description="Что бот держит прямо сейчас: количество, сумма в USDT, защита и результат"
          icon={<Wallet size={16} />}
        />
        {loading ? (
          <p className="px-5 py-6 text-xs text-muted">Загрузка…</p>
        ) : positions.length === 0 ? (
          <EmptyState title="Позиций нет" description="Бот ещё ничего не купил." icon={<Wallet size={20} />} />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[980px] text-left text-xs">
              <thead className="bg-panel-2/50 text-[10px] uppercase tracking-wider text-muted">
                <tr>
                  <th className="px-5 py-3 font-medium">Символ</th>
                  <th className="px-5 py-3 font-medium">PnL</th>
                  <th className="px-5 py-3 font-medium">Сумма (вход)</th>
                  <th className="px-5 py-3 font-medium">Цена входа</th>
                  <th className="px-5 py-3 font-medium">Стоп</th>
                  <th className="px-5 py-3 font-medium">Тейк</th>
                  <th className="px-5 py-3 font-medium">Кол-во</th>
                  <th className="px-5 py-3 font-medium">Цена сейчас</th>
                  <th className="px-5 py-3 font-medium">Сумма (сейчас)</th>
                  <th className="px-5 py-3 font-medium text-right">Действия</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line/70">
                {positions.map((position) => {
                  const current = currentPrices[position.symbol] ?? null;
                  const cost = position.amount * position.avg_price;
                  const value = current !== null ? position.amount * current : null;
                  const unrealized = value !== null ? value - cost : null;
                  const unrealizedPct =
                    unrealized !== null && cost > 0 ? (unrealized / cost) * 100 : null;
                  const busy = closingId === position.id;
                  return (
                    <tr key={position.id} className="hover:bg-white/[0.02]">
                      <td className="px-5 py-3.5">
                        <p className="font-medium text-slate-100">{position.symbol}</p>
                        <p className="text-[10px] text-muted">
                          {position.bot_id ? `Бот #${position.bot_id}` : "Вручную"} · {position.exchange_name || position.exchange || "—"}
                        </p>
                      </td>
                      <td className={cn("px-5 py-3.5 tabular-nums", pnlClass(unrealized))}>
                        {unrealized !== null ? (
                          <>
                            <p>{signedUsd(unrealized)}</p>
                            <p className="text-[10px] opacity-80">{formatPct(unrealizedPct)}</p>
                          </>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className="px-5 py-3.5 text-slate-200 tabular-nums">{formatUsd(cost)}</td>
                      <td className="px-5 py-3.5 text-slate-300 tabular-nums">{formatPrice(position.avg_price)}</td>
                      <td className="px-5 py-3.5 text-red-300 tabular-nums">
                        {position.stop_loss ? (
                          <>
                            <p>{formatPrice(position.stop_loss)}</p>
                            <p className="text-[10px] opacity-80">
                              −{(((position.avg_price - position.stop_loss) / position.avg_price) * 100).toFixed(2)}%
                            </p>
                          </>
                        ) : (
                          <Badge tone="danger">нет</Badge>
                        )}
                      </td>
                      <td className="px-5 py-3.5 text-emerald-300 tabular-nums">
                        {position.take_profit ? (
                          <>
                            <p>{formatPrice(position.take_profit)}</p>
                            <p className="text-[10px] opacity-80">
                              +{(((position.take_profit - position.avg_price) / position.avg_price) * 100).toFixed(2)}%
                            </p>
                          </>
                        ) : position.trailing_stop ? (
                          <>
                            <p>{formatPrice(position.trailing_stop)}</p>
                            <p className="text-[10px] opacity-80">трейлинг-стоп</p>
                          </>
                        ) : (
                          <Badge tone="warning">нет</Badge>
                        )}
                      </td>
                      <td className="px-5 py-3.5 text-slate-300 tabular-nums">{formatAmount(position.amount)}</td>
                      <td className="px-5 py-3.5 text-slate-300 tabular-nums">
                        {current !== null ? formatPrice(current) : "—"}
                      </td>
                      <td className="px-5 py-3.5 text-slate-200 tabular-nums">
                        {value !== null ? formatUsd(value) : "—"}
                      </td>
                      <td className="px-5 py-3.5">
                        <div className="flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              setChartPositionId(position.id);
                              document
                                .getElementById("position-chart")
                                ?.scrollIntoView({ behavior: "smooth", block: "start" });
                            }}
                            className={cn(
                              "inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] transition-colors",
                              chartPositionId === position.id
                                ? "border-accent/40 bg-accent/10 text-accent"
                                : "border-line text-muted hover:border-[#3b4b63] hover:text-white",
                            )}
                            title="Показать график"
                          >
                            <CandlestickChart size={12} />
                          </button>
                          <button
                            type="button"
                            onClick={() => openLevels(position)}
                            className="inline-flex items-center gap-1 rounded-md border border-line px-2 py-1 text-[11px] text-muted transition-colors hover:border-[#3b4b63] hover:text-white"
                            title="Изменить стоп-лосс и тейк-профит"
                          >
                            <SlidersHorizontal size={12} />
                            Уровни
                          </button>
                          <Button
                            variant="danger"
                            size="sm"
                            icon={<X size={12} />}
                            loading={busy}
                            onClick={() => void closePosition(position.id)}
                          >
                            Закрыть
                          </Button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card>
        <CardHeader title="Сделки" description="Последние 200 операций" icon={<ListOrdered size={16} />} />
        {trades.length === 0 ? (
          <EmptyState title="Сделок пока нет" description="Здесь появятся покупки и продажи." icon={<ListOrdered size={20} />} />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[820px] text-left text-xs">
              <thead className="bg-panel-2/50 text-[10px] uppercase tracking-wider text-muted">
                <tr>
                  <th className="px-5 py-3 font-medium">Дата</th>
                  <th className="px-5 py-3 font-medium">Символ</th>
                  <th className="px-5 py-3 font-medium">PnL</th>
                  <th className="px-5 py-3 font-medium">Сторона</th>
                  <th className="px-5 py-3 font-medium">Кол-во</th>
                  <th className="px-5 py-3 font-medium">Цена</th>
                  <th className="px-5 py-3 font-medium">Режим</th>
                  <th className="px-5 py-3 font-medium">Бот</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line/70">
                {trades.map((trade) => (
                  <tr key={trade.id} className="hover:bg-white/[0.02]">
                    <td className="whitespace-nowrap px-5 py-3 text-muted">{formatDate(trade.created_at)}</td>
                    <td className="px-5 py-3 font-medium text-slate-100">{trade.symbol}</td>
                    <td className={cn("px-5 py-3", Number(trade.pnl || 0) >= 0 ? "text-emerald-300" : "text-red-300")}>
                      {trade.pnl === null || trade.pnl === undefined ? "—" : formatUsd(Number(trade.pnl))}
                    </td>
                    <td className="px-5 py-3">
                      <span className={cn("inline-flex items-center gap-1", trade.side === "buy" ? "text-emerald-300" : "text-red-300")}>
                        {trade.side === "buy" ? <ArrowUpRight size={13} /> : <ArrowDownRight size={13} />}
                        {statusLabel(trade.side)}
                      </span>
                    </td>
                    <td className="px-5 py-3 text-slate-300">{formatAmount(trade.amount)}</td>
                    <td className="px-5 py-3 text-slate-300">{formatPrice(trade.price)}</td>
                    <td className="px-5 py-3">
                      <Badge tone={trade.mode === "live" ? "success" : "info"}>{statusLabel(trade.mode || "dry")}</Badge>
                    </td>
                    <td className="px-5 py-3 text-muted">{trade.bot_name || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card id="position-chart">
        <CardHeader
          title="График позиции"
          description="Реальные свечи с биржи: вход, стоп-лосс, тейк-профит и текущая цена"
          icon={<CandlestickChart size={16} />}
          action={
            positions.length > 1 ? (
              <select
                value={chartPositionId ?? ""}
                onChange={(e) => setChartPositionId(Number(e.target.value) || null)}
                className="h-8 rounded-lg border border-line bg-panel-2 px-2 text-xs text-slate-200 outline-none focus:border-accent/60"
              >
                {positions.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.symbol}
                  </option>
                ))}
              </select>
            ) : null
          }
        />
        {positions.length === 0 ? (
          <EmptyState title="Позиций нет" description="График появится, когда бот откроет позицию." icon={<CandlestickChart size={20} />} />
        ) : chartPositionId ? (
          <div className="px-5 py-4">
            <PriceChart source={{ kind: "position", id: chartPositionId }} height={340} refreshMs={30_000} />
          </div>
        ) : null}
      </Card>

      <div className="grid gap-5 xl:grid-cols-2">
        <Card>
          <CardHeader title="Сигналы" description="Что нашёл движок и что решил ИИ" icon={<Activity size={16} />} />
          {signals.length === 0 ? (
            <EmptyState title="Сигналов нет" description="Движок ещё не находил сетапов." icon={<Activity size={20} />} />
          ) : (
            <SignalsList signals={signals.slice(0, 20)} />
          )}
        </Card>

        <Card>
          <CardHeader title="Журнал событий" description="Ошибки и действия системы" icon={<AlertTriangle size={16} />} />
          {events.length === 0 ? (
            <EmptyState title="Событий нет" icon={<AlertTriangle size={20} />} />
          ) : (
            <ul className="divide-y divide-line/70">
              {events.slice(0, 25).map((event) => (
                <li key={event.id} className="flex items-start gap-3 px-5 py-3">
                  <span
                    className={cn(
                      "mt-1 h-1.5 w-1.5 shrink-0 rounded-full",
                      event.level === "error" ? "bg-red-400" : event.level === "warning" ? "bg-amber-400" : "bg-emerald-400",
                    )}
                  />
                  <div className="min-w-0">
                    <p className="text-xs text-slate-300">{event.message}</p>
                    <p className="mt-0.5 text-[10px] text-muted">{formatDate(event.created_at)}</p>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      {levelsFor ? (
        <Modal
          open={Boolean(levelsFor)}
          onClose={() => setLevelsFor(null)}
          title={`Уровни защиты · ${levelsFor.symbol}`}
          description={`Цена входа ${formatPrice(levelsFor.avg_price)}. Стоп и тейк обязательны — движок закроет позицию, когда свеча коснётся уровня.`}
          footer={
            <>
              <Button variant="secondary" onClick={() => setLevelsFor(null)}>
                Отмена
              </Button>
              <Button variant="primary" loading={levelsBusy} onClick={() => void saveLevels()}>
                Сохранить
              </Button>
            </>
          }
        >
          <div className="space-y-4">
            {levelsError ? <Notice tone="danger">{levelsError}</Notice> : null}
            <div className="grid gap-4 sm:grid-cols-2">
              <TextField
                label="Стоп-лосс"
                type="number"
                min={0}
                step="any"
                value={levelsForm.stop_loss}
                onChange={(event) => setLevelsForm((current) => ({ ...current, stop_loss: event.target.value }))}
                hint={
                  currentPrices[levelsFor.symbol]
                    ? `Сейчас ${formatPrice(currentPrices[levelsFor.symbol])}`
                    : undefined
                }
              />
              <TextField
                label="Тейк-профит"
                type="number"
                min={0}
                step="any"
                value={levelsForm.take_profit}
                onChange={(event) => setLevelsForm((current) => ({ ...current, take_profit: event.target.value }))}
              />
            </div>
            <div className="flex flex-wrap gap-2">
              {[1, 2, 3, 5].map((pct) => (
                <button
                  key={pct}
                  type="button"
                  onClick={() =>
                    setLevelsForm((current) => ({
                      ...current,
                      stop_loss: String(+(levelsFor.avg_price * (1 - pct / 100)).toFixed(6)),
                    }))
                  }
                  className="rounded-md border border-line px-2 py-1 text-[11px] text-muted transition-colors hover:border-red-400/40 hover:text-red-300"
                >
                  Стоп −{pct}%
                </button>
              ))}
              {[2, 4, 6, 10].map((pct) => (
                <button
                  key={pct}
                  type="button"
                  onClick={() =>
                    setLevelsForm((current) => ({
                      ...current,
                      take_profit: String(+(levelsFor.avg_price * (1 + pct / 100)).toFixed(6)),
                    }))
                  }
                  className="rounded-md border border-line px-2 py-1 text-[11px] text-muted transition-colors hover:border-emerald-400/40 hover:text-emerald-300"
                >
                  Тейк +{pct}%
                </button>
              ))}
            </div>
          </div>
        </Modal>
      ) : null}

      {confirmReset ? (
        <Modal
          open={confirmReset}
          onClose={() => setConfirmReset(false)}
          title="Сбросить счётчик PnL?"
          description="Все уже закрытые сделки перестанут учитываться в KPI «Реализованный PnL» и в винрейте. Сами сделки, комиссии и история останутся без изменений."
          footer={
            <>
              <Button variant="secondary" onClick={() => setConfirmReset(false)}>
                Отмена
              </Button>
              <Button variant="danger" loading={resetBusy} onClick={() => void resetPnl()}>
                Сбросить
              </Button>
            </>
          }
        >
          <p className="text-xs text-muted">
            Сейчас учтено: {closed.length} сделок на {formatUsd(pnl)}. После сброса счёт пойдёт с нуля.
          </p>
        </Modal>
      ) : null}

      {confirmWipe ? (
        <Modal
          open={confirmWipe}
          onClose={() => {
            setConfirmWipe(false);
            setWipeText("");
          }}
          title="Очистить всю статистику?"
          description="Будут удалены ВСЕ данные торговли и аналитики: сделки, позиции, сигналы, события, разборы сделок, уроки, предложения и версии стратегий, анализы ботов, журнал автоулучшений и история переключений стратегий. Счётчик PnL обнулится, нумерация сделок начнётся с #1. Стратегии, боты, биржевые аккаунты, настройки и кэш свечей останутся."
          footer={
            <>
              <Button
                variant="secondary"
                onClick={() => {
                  setConfirmWipe(false);
                  setWipeText("");
                }}
              >
                Отмена
              </Button>
              <Button
                variant="danger"
                loading={wipeBusy}
                disabled={wipeText.trim().toUpperCase() !== "СБРОС"}
                onClick={() => void wipeAll()}
              >
                Удалить всё
              </Button>
            </>
          }
        >
          <div className="space-y-3 text-xs text-muted">
            <p>
              Сейчас в базе: {trades.length} сделок, {positions.length} открытых позиций, {signals.length} сигналов, {events.length} событий.
            </p>
            {positions.length > 0 ? (
              <p className="rounded-lg border border-amber-400/30 bg-amber-400/10 px-3 py-2 text-amber-200">
                Есть открытые позиции — сначала закройте их, иначе сброс будет отклонён.
              </p>
            ) : null}
            <label className="block">
              <span className="mb-1 block text-[11px] uppercase tracking-wider">Введите СБРОС для подтверждения</span>
              <input
                value={wipeText}
                onChange={(event) => setWipeText(event.target.value)}
                placeholder="СБРОС"
                autoComplete="off"
                className="w-full rounded-lg border border-line bg-white/[0.03] px-3 py-2 text-sm text-white outline-none focus:border-red-400/60"
              />
            </label>
          </div>
        </Modal>
      ) : null}

      {manualOpen ? (
        <Modal
          open={manualOpen}
          onClose={() => setManualOpen(false)}
          title="Ручная сделка"
          description="Открыть или закрыть позицию вручную. В режиме «Демо» ордера не отправляются."
          footer={
            <>
              <Button variant="secondary" onClick={() => setManualOpen(false)}>
                Закрыть
              </Button>
              <Button variant="primary" loading={manualBusy} onClick={() => void submitManual()}>
                {manualForm.side === "buy" ? "Купить" : "Продать"}
              </Button>
            </>
          }
        >
          <div className="space-y-4">
            {manualError ? <Notice tone="danger">{manualError}</Notice> : null}
            {manualResult ? <Notice tone="success">{manualResult}</Notice> : null}

            <SelectField
              label="Биржевой аккаунт"
              value={String(manualForm.exchange_account_id)}
              onChange={(event) =>
                setManualForm((current) => ({ ...current, exchange_account_id: Number(event.target.value) }))
              }
              options={exchanges.map((account) => ({
                value: String(account.id),
                label: `${account.name} · ${account.exchange}`,
              }))}
            />

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="relative">
                <SelectField
                  label="Символ"
                  value={manualForm.symbol}
                  onChange={(event) => setManualForm((current) => ({ ...current, symbol: event.target.value }))}
                  options={tickers.map((ticker) => ({
                    value: ticker.symbol,
                    label: `${ticker.symbol} @ ${formatPrice(ticker.price)}`,
                  }))}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="absolute right-2 top-9"
                  onClick={() => {
                    const ticker = tickers.find(t => t.symbol === manualForm.symbol);
                    if (ticker) setManualForm((current) => ({ ...current, price: String(ticker.price) }));
                  }}
                >
                  <RefreshCw size={14} />
                </Button>
              </div>
              <SelectField
                label="Сторона"
                value={manualForm.side}
                onChange={(event) =>
                  setManualForm((current) => ({ ...current, side: event.target.value as "buy" | "sell" }))
                }
                options={[
                  { value: "buy", label: "Покупка" },
                  { value: "sell", label: "Продажа" },
                ]}
              />
            </div>

            {manualForm.side === "buy" ? (
              <>
                <div className="grid gap-4 sm:grid-cols-2">
                  <TextField
                    label="Сумма (USDT)"
                    type="number"
                    min={5}
                    value={manualForm.quote_amount}
                    onChange={(event) =>
                      setManualForm((current) => ({ ...current, quote_amount: Number(event.target.value) }))
                    }
                    hint="Минимум 5 USDT. В демо списывать нечего."
                  />
                  <SelectField
                    label="Тип ордера"
                    value={manualForm.order_type || "market"}
                    onChange={(event) =>
                      setManualForm((current) => ({ ...current, order_type: event.target.value as "market" | "limit" }))
                    }
                    options={[
                      { value: "market", label: "Рыночный (сейчас)" },
                      { value: "limit", label: "Лимитный (по цене)" },
                    ]}
                  />
                </div>
                {manualForm.order_type === "limit" ? (
                  <TextField
                    label="Цена входа (USDT)"
                    type="number"
                    step="any"
                    value={manualForm.price || ""}
                    onChange={(event) =>
                      setManualForm((current) => ({ ...current, price: event.target.value }))
                    }
                    placeholder="Текущая цена"
                    hint="Ордер исполнится, когда рынок дойдёт до этой цены"
                  />
                ) : null}
              </>
            ) : (
              <div className="grid gap-4 sm:grid-cols-2">
                <TextField
                  label="Количество базового актива"
                  type="number"
                  min={0}
                  step="any"
                  value={manualForm.base_amount}
                  onChange={(event) =>
                    setManualForm((current) => ({ ...current, base_amount: event.target.value }))
                  }
                  hint="Например, 0.001 для BTC. В демо можно указать любое число."
                />
                <SelectField
                  label="Тип ордера"
                  value={manualForm.order_type || "market"}
                  onChange={(event) =>
                    setManualForm((current) => ({ ...current, order_type: event.target.value as "market" | "limit" }))
                  }
                  options={[
                    { value: "market", label: "Рыночный (сейчас)" },
                    { value: "limit", label: "Лимитный (по цене)" },
                  ]}
                />
              </div>
            )}

            {manualForm.side === "sell" && manualForm.order_type === "limit" ? (
              <TextField
                label="Цена выхода (USDT)"
                type="number"
                step="any"
                value={manualForm.price || ""}
                onChange={(event) =>
                  setManualForm((current) => ({ ...current, price: event.target.value }))
                }
                placeholder="Текущая цена"
                hint="Ордер исполнится, когда рынок дойдёт до этой цены"
              />
            ) : null}

            <div className="grid gap-4 sm:grid-cols-2">
              <TextField
                label="Стоп-лосс"
                type="number"
                min={0}
                step="any"
                value={manualForm.stop_loss}
                onChange={(event) =>
                  setManualForm((current) => ({ ...current, stop_loss: event.target.value }))
                }
                placeholder="не задан"
              />
              <TextField
                label="Тейк-профит"
                type="number"
                min={0}
                step="any"
                value={manualForm.take_profit}
                onChange={(event) =>
                  setManualForm((current) => ({ ...current, take_profit: event.target.value }))
                }
                placeholder="не задан"
              />
            </div>

            <TextareaField
              label="Причина"
              value={manualForm.reason}
              onChange={(event) => setManualForm((current) => ({ ...current, reason: event.target.value }))}
              placeholder="Например, ручная проверка"
            />
          </div>
        </Modal>
      ) : null}
    </div>
  );
}


function Metric({
  label,
  value,
  hint,
  tone,
}: {
  label: string;
  value: string;
  hint?: string;
  tone?: string;
}) {
  return (
    <div className="rounded-lg border border-line/70 bg-panel-2/40 px-3 py-2">
      <p className="text-[10px] uppercase tracking-wider text-muted">{label}</p>
      <p className={cn("mt-0.5 text-sm font-semibold tabular-nums", tone ?? "text-slate-200")}>{value}</p>
      {hint ? <p className="mt-0.5 text-[10px] text-muted">{hint}</p> : null}
    </div>
  );
}
