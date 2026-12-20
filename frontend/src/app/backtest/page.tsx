"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Archive, ArchiveRestore, BarChart3, Download, FlaskConical, Lock, Play, RefreshCw, ShieldCheck, ShieldOff, TrendingDown, TrendingUp } from "lucide-react";
import { ApiError, api, errorMessage } from "@/lib/api";
import type { BacktestResult, BacktestStats, BacktestTrade, MarketPulseLeader, Strategy, StrategyConfig, TopCoin } from "@/lib/types";
import { cn, formatCompact, formatPrice, formatUsd } from "@/lib/utils";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Card, CardHeader } from "@/components/ui/Card";
import { EmptyState } from "@/components/ui/EmptyState";
import { Notice } from "@/components/ui/Notice";
import { PageHeader } from "@/components/ui/PageHeader";
import { SelectField, TextField } from "@/components/ui/Form";
import { SymbolPicker } from "@/components/SymbolPicker";
import { OptimizerPanel } from "@/components/OptimizerPanel";

const PERIODS = [
  { value: "30", label: "30 дней" },
  { value: "60", label: "60 дней" },
  { value: "90", label: "90 дней" },
  { value: "180", label: "180 дней" },
];

const EXIT_LABELS: Record<BacktestTrade["exit_kind"], string> = {
  stop: "Стоп",
  target: "Тейк",
  indicator: "Индикатор",
  end: "Конец периода",
};

/** AdaptiveTrend closes by the trailing stop, not a target: say so in the badge. */
function exitLabel(t: BacktestTrade): string {
  if (t.exit_kind === "stop" && t.trailing_stop && t.exit_reason.toLowerCase().includes("трейлинг")) return "Трейлинг";
  return EXIT_LABELS[t.exit_kind];
}

function pct(value: number, digits = 1): string {
  return `${value >= 0 ? "+" : ""}${value.toFixed(digits)} %`;
}

function tsToDate(ts: number): string {
  return new Date(ts).toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit" });
}

function tsToDateTime(ts: number): string {
  return new Date(ts).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}

/** Coins per worker call. Three leaves CPU headroom; bigger chunks are split on failure. */
const CHUNK = 3;

/**
 * Coins per worker call for this run. AdaptiveTrend replays 4h aggregation and
 * a BTC benchmark on top of the classic indicator set, and a long period
 * multiplies the bars: three coins then hit the worker's CPU limit, and the
 * answer comes back without CORS headers — on a phone that surfaces as
 * «Не удаётся связаться с API (load failed)». One coin per call for adaptive
 * and two for long classic runs stays inside the budget.
 */
function chunkSizeFor(adaptive: boolean, days: number): number {
  if (adaptive) return days > 30 ? 1 : 2;
  return days > 60 ? 2 : CHUNK;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Split coins into `size`-sized groups, as even as possible (10 → 3+3+2+2). */
function balancedChunks<T>(items: T[], size: number): T[][] {
  if (items.length <= size) return [items];
  const groups = Math.ceil(items.length / size);
  const base = Math.floor(items.length / groups);
  const extra = items.length % groups;
  const out: T[][] = [];
  let at = 0;
  for (let g = 0; g < groups; g += 1) {
    const take = base + (g < extra ? 1 : 0);
    out.push(items.slice(at, at + take));
    at += take;
  }
  return out;
}

/**
 * Merge chunked runs into one report. Each chunk was sized off the same
 * starting balance, so the merged equity line replays every closed trade in
 * exit order through a single balance — the drawdown is the portfolio's, not
 * the sum of the chunks'.
 */
function mergeResults(parts: BacktestResult[], start: number): BacktestResult {
  const first = parts[0];
  const trades = parts.flatMap((p) => p.trades).sort((a, b) => a.entry_ts - b.entry_ts);
  const byExit = trades.slice().sort((a, b) => a.exit_ts - b.exit_ts);
  const wins = byExit.filter((t) => t.net_pnl > 0);
  const losses = byExit.filter((t) => t.net_pnl <= 0);
  const grossWin = wins.reduce((s, t) => s + t.net_pnl, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.net_pnl, 0));
  const netTotal = byExit.reduce((s, t) => s + t.net_pnl, 0);
  const feesTotal = byExit.reduce((s, t) => s + t.fees, 0);
  const avg = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0);
  const round = (v: number, d = 2) => Math.round(v * 10 ** d) / 10 ** d;

  let equity = start;
  let peak = equity;
  let maxDrawdown = 0;
  const curve: Array<{ ts: number; equity: number }> = [];
  for (const t of byExit) {
    equity += t.net_pnl;
    if (equity > peak) peak = equity;
    const dd = peak > 0 ? ((peak - equity) / peak) * 100 : 0;
    if (dd > maxDrawdown) maxDrawdown = dd;
    curve.push({ ts: t.exit_ts, equity: round(equity) });
  }

  return {
    ...first,
    balance: start,
    symbols: parts.flatMap((p) => p.symbols),
    missing: parts.flatMap((p) => p.missing),
    short: parts.flatMap((p) => p.short),
    stats: {
      symbols: parts.reduce((s, p) => s + p.symbols.length, 0),
      days: first.stats.days ?? first.days,
      trades: byExit.length,
      wins: wins.length,
      losses: losses.length,
      win_rate: byExit.length ? round((wins.length / byExit.length) * 100, 1) : 0,
      gross_pnl: round(byExit.reduce((s, t) => s + t.pnl, 0)),
      fees: round(feesTotal),
      net_pnl: round(netTotal),
      net_pnl_pct: round((netTotal / start) * 100),
      max_drawdown_pct: round(maxDrawdown),
      avg_bars: Math.round(avg(byExit.map((t) => t.bars))),
      avg_win_pct: round(avg(wins.map((t) => t.pnl_pct))),
      avg_loss_pct: round(avg(losses.map((t) => t.pnl_pct))),
      profit_factor: grossLoss > 0 ? round(grossWin / grossLoss) : null,
      blocked_by_4h: parts.reduce((s, p) => s + p.stats.blocked_by_4h, 0),
      setups: parts.reduce((s, p) => s + p.stats.setups, 0),
    },
    equity_curve: curve,
    per_symbol: parts.flatMap((p) => p.per_symbol),
    trades,
  };
}

export default function BacktestPage() {
  const [strategies, setStrategies] = useState<Strategy[]>([]);
  const [strategyId, setStrategyId] = useState("");
  const [days, setDays] = useState("90");
  const [balance, setBalance] = useState("1000");
  const [use4h, setUse4h] = useState(true);
  const [symbols, setSymbols] = useState<string[]>([]);
  const [pickerActive, setPickerActive] = useState(true);
  const [topVolumeCoins, setTopVolumeCoins] = useState<TopCoin[]>([]);
  const [topGrowthCoins, setTopGrowthCoins] = useState<TopCoin[]>([]);
  const [strongLeaders, setStrongLeaders] = useState<MarketPulseLeader[]>([]);

  const [loading, setLoading] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number; symbol: string; bars: number; need: number } | null>(null);
  const [error, setError] = useState("");
  const [loadFailed, setLoadFailed] = useState<string[]>([]);
  const [replayFailed, setReplayFailed] = useState<string[]>([]);
  const [result, setResult] = useState<BacktestResult | null>(null);
  const [showTrades, setShowTrades] = useState(false);
  const [togglingDraft, setTogglingDraft] = useState(false);

  // Long multi-coin replays on a phone get killed when the screen locks. The
  // Wake Lock API keeps it awake while a run is in progress; unsupported
  // browsers just ignore it.
  useEffect(() => {
    if (!loading) return;
    let sentinel: { release: () => Promise<void> } | null = null;
    const wakeLock = (navigator as unknown as { wakeLock?: { request: (type: string) => Promise<{ release: () => Promise<void> }> } }).wakeLock;
    if (wakeLock) {
      wakeLock.request("screen").then((lock) => {
        sentinel = lock;
      }).catch(() => undefined);
    }
    return () => {
      void sentinel?.release().catch(() => undefined);
    };
  }, [loading]);

  useEffect(() => {
    api
      .listStrategies()
      .then((rows) => {
        setStrategies(rows);
        if (rows.length) setStrategyId((current) => current || String(rows[0].id));
      })
      .catch((cause) => setError(errorMessage(cause)));

    api.symbolTop("bybit", "USDT", 60)
      .then((response) => {
        const coins = response.coins ?? [];
        setTopVolumeCoins(coins);
        setTopGrowthCoins([...coins].sort((a, b) => b.change24h - a.change24h).slice(0, 30));
      })
      .catch(() => undefined);

    api.marketPulse(15, 30)
      .then((pulse) => setStrongLeaders(pulse.leaders ?? []))
      .catch(() => undefined);
  }, []);

  const selected = useMemo(() => strategies.find((s) => String(s.id) === strategyId) ?? null, [strategies, strategyId]);
  // AdaptiveTrend decides on the 4h bar itself; the engine's 4h gate is not a
  // user option for it (the backtest shows it as a fixed "on").
  const isAdaptive = Boolean(selected && ["adaptive", "profile", "style"].includes(selected.kind ?? ""));

  /** Park a strategy in drafts or bring it back; bots only trade active ones. */
  async function toggleDraft(strategy: Strategy, active: boolean) {
    setTogglingDraft(true);
    setError("");
    try {
      const updated = await api.updateStrategy(strategy.id, { is_active: active });
      setStrategies((rows) => rows.map((s) => (s.id === updated.id ? { ...s, ...updated } : s)));
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setTogglingDraft(false);
    }
  }

  /** The optimizer replaced the strategy's parameters: keep the local copy in step. */
  function onStrategyApplied(updated: Strategy) {
    setStrategies((rows) => rows.map((s) => (s.id === updated.id ? { ...s, ...updated } : s)));
  }

  /** Download history one symbol per call until every symbol has enough bars. */
  const loadHistory = useCallback(async (list: string[], periodDays: number) => {
    const need = Math.ceil(periodDays * 24) + 120;
    const failed: string[] = [];
    for (let i = 0; i < list.length; i += 1) {
      const symbol = list[i];
      let bars = 0;
      try {
        for (let attempt = 0; attempt < 6; attempt += 1) {
          setProgress({ done: i, total: list.length, symbol, bars, need });
          const res = await api.backtestLoad(symbol, periodDays);
          bars = res.bars;
          if (res.complete || res.cached) break;
          if (!res.added) break; // the venue gave nothing new this round: stop asking
        }
      } catch (cause) {
        // One coin failing (rate limit, unknown pair) must not sink the whole
        // run: skip it and let the report list what was left out.
        failed.push(symbol);
      }
      if (bars < 150 && !failed.includes(symbol)) failed.push(symbol);
    }
    setProgress({ done: list.length, total: list.length, symbol: "", bars: 0, need });
    return failed;
  }, []);

  /**
   * Replay the strategy over the already-loaded history, in CPU-sized chunks.
   * A 90-day replay is 2160 bars × ~10 indicators per coin and the worker's
   * CPU budget per request is small, so the run is split into chunks and
   * merged here. The deposit is split between the chunks too: every coin then
   * trades a share of one real account instead of a full copy of it, and the
   * merged PnL is what the whole deposit would have done. The optimizer passes
   * `override` to replay a proposed parameter set without saving it.
   */
  const runReplay = useCallback(
    async (usable: string[], override?: StrategyConfig): Promise<BacktestResult> => {
      const deposit = Number(balance) || 1000;
      const chunks = balancedChunks(usable, chunkSizeFor(isAdaptive, Number(days)));
      const share = deposit / chunks.length;
      const parts: BacktestResult[] = [];
      let done = 0;
      const failed: string[] = [];
      for (const chunk of chunks) {
        setProgress({ done, total: usable.length, symbol: chunk.join(", "), bars: 0, need: 0 });
        try {
          parts.push(await runChunk(chunk, share, override));
        } catch {
          // One heavy coin / dropped phone connection must not cancel the
          // whole report: skip the chunk and tell the user which coins failed.
          failed.push(...chunk);
        }
        done += chunk.length;
      }
      setReplayFailed(failed);
      setProgress(null);
      if (!parts.length) {
        throw new Error("Ни один кусок не прогнался: связь с API оборвалась. Попробуйте ещё раз.");
      }
      return parts.length === 1 ? parts[0] : mergeResults(parts, deposit);
    },
    // runChunk only closes over the same inputs; it is defined below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [strategyId, days, balance, use4h, isAdaptive],
  );

  /**
   * One worker call. When the worker runs out of CPU it answers 503 without
   * CORS headers, which the browser surfaces as a plain network failure, so
   * both cases are treated the same: split the chunk in half and replay each
   * half with its share of the balance (fewer symbols per call = less CPU).
   * A single coin cannot be split, so it is retried with backoff (2.5 s, 5 s,
   * 8 s) before the error is reported as real.
   */
  const runChunk = useCallback(
    async (chunk: string[], share: number, override?: StrategyConfig): Promise<BacktestResult> => {
      const call = () =>
        api.backtestRun({
          strategy_id: Number(strategyId),
          symbols: chunk,
          days: Number(days),
          balance: share,
          // AdaptiveTrend's 4h rule is part of the strategy, not an option:
          // the request always carries the gate on, whatever the toggle says.
          use4h: isAdaptive ? true : use4h,
          ...(override ? { config_override: override } : {}),
        });
      try {
        return await call();
      } catch (cause) {
        const transient = cause instanceof ApiError && (cause.status === undefined || cause.status >= 500);
        if (!transient) throw cause;
        if (chunk.length > 1) {
          const mid = Math.ceil(chunk.length / 2);
          const first = chunk.slice(0, mid);
          const second = chunk.slice(mid);
          setProgress({ done: 0, total: chunk.length, symbol: `${chunk.join(", ")} — по частям`, bars: 0, need: 0 });
          const a = await runChunk(first, (share * mid) / chunk.length, override);
          const b = await runChunk(second, (share * (chunk.length - mid)) / chunk.length, override);
          return mergeResults([a, b], share);
        }
        let last: unknown = cause;
        for (const wait of [2500, 5000, 8000]) {
          await sleep(wait);
          try {
            return await call();
          } catch (retryCause) {
            last = retryCause;
            const again = retryCause instanceof ApiError && (retryCause.status === undefined || retryCause.status >= 500);
            if (!again) throw retryCause;
          }
        }
        throw last;
      }
    },
    [strategyId, days, use4h, isAdaptive],
  );

  /** Download what is missing and return the symbols that can be replayed. */
  const ensureHistory = useCallback(async (): Promise<string[]> => {
    const failed = await loadHistory(symbols, Number(days));
    setProgress(null);
    setLoadFailed(failed);
    return symbols.filter((s) => !failed.includes(s));
  }, [loadHistory, symbols, days]);

  async function run() {
    if (!strategyId) {
      setError("Выберите стратегию");
      return;
    }
    if (!symbols.length) {
      setError("Выберите хотя бы одну монету");
      return;
    }
    setError("");
    setResult(null);
    setLoadFailed([]);
    setReplayFailed([]);
    setLoading(true);
    try {
      const usable = await ensureHistory();
      if (!usable.length) {
        setError("Не удалось загрузить историю ни по одной монете. Биржа ограничивает запросы — подождите минуту и попробуйте снова.");
        return;
      }
      setResult(await runReplay(usable));
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setLoading(false);
      setProgress(null);
    }
  }

  const stats = result?.stats ?? null;

  return (
    <div>
      <PageHeader
        eyebrow="Проверка стратегии"
        title="Бэктест"
        description="Прогон стратегии по историческим часовым свечам тем же кодом, что торгует вживую: вход на 1h, фильтр направления 4h, стоп и тейк по ATR. Без ИИ — только техника."
        actions={
          <Button variant="primary" icon={<Play size={15} />} disabled={loading || !symbols.length} onClick={() => void run()}>
            {loading ? "Считаю…" : "Запустить"}
          </Button>
        }
      />

      <div className="grid gap-4 lg:grid-cols-[360px_minmax(0,1fr)]">
        <div className="space-y-4">
          <Card>
            <CardHeader title="Параметры" icon={<FlaskConical size={16} />} />
            <div className="space-y-4 px-5 py-4">
              <SelectField
                label="Стратегия"
                value={strategyId}
                onChange={(event) => setStrategyId(event.target.value)}
                options={
                  strategies.length
                    ? strategies.map((s) => ({ value: String(s.id), label: s.is_active ? s.name : `${s.name} · черновик` }))
                    : [{ value: "", label: "Стратегий нет — все удалены как нерабочие" }]
                }
                hint={selected?.description || undefined}
              />
              {selected && !selected.is_active ? (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-400/25 bg-amber-400/10 px-3 py-2.5">
                  <span className="text-[11px] leading-snug text-amber-200">
                    Стратегия в черновике: боты с ней не торгуют. Здесь её можно проверять и улучшать.
                  </span>
                  <Button size="sm" variant="secondary" icon={<ArchiveRestore size={13} />} loading={togglingDraft} onClick={() => void toggleDraft(selected, true)}>
                    Вернуть в работу
                  </Button>
                </div>
              ) : selected ? (
                <div className="flex justify-end">
                  <Button size="sm" variant="ghost" icon={<Archive size={13} />} loading={togglingDraft} onClick={() => void toggleDraft(selected, false)}>
                    Убрать в черновик
                  </Button>
                </div>
              ) : null}
              <div className="grid grid-cols-2 gap-3">
                <SelectField label="Период" value={days} onChange={(event) => setDays(event.target.value)} options={PERIODS} />
                <TextField
                  label="Депозит, USDT"
                  type="number"
                  min={100}
                  step={100}
                  value={balance}
                  onChange={(event) => setBalance(event.target.value)}
                />
              </div>
              {isAdaptive ? (
                // AdaptiveTrend carries its own 4h rule (the paper decides on
                // the 4h bar), so the engine gate is not a knob here: shown as
                // a fixed "on" so the card still says what is in force.
                <div
                  className="flex w-full items-start gap-3 rounded-lg border border-accent/50 bg-accent/10 px-3 py-2.5 text-left"
                  title="AdaptiveTrend решает на закрытии 4h-бара и сам проверяет направление 4h — фильтр всегда включён и не настраивается"
                >
                  <ShieldCheck size={16} className="mt-0.5 shrink-0 text-accent" />
                  <span>
                    <span className="flex items-center gap-2 text-sm text-slate-100">
                      Фильтр 4h включён
                      <Lock size={11} className="text-muted" />
                    </span>
                    <span className="block text-[11px] leading-snug text-muted">
                      AdaptiveTrend решает на закрытии 4h-бара и сам проверяет его направление — покупки при 4h-тренде вниз запрещены всегда.
                    </span>
                  </span>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setUse4h((v) => !v)}
                  className={cn(
                    "flex w-full items-start gap-3 rounded-lg border px-3 py-2.5 text-left transition-colors",
                    use4h ? "border-accent/50 bg-accent/10" : "border-line bg-[#0b111b] hover:border-line/80",
                  )}
                >
                  {use4h ? <ShieldCheck size={16} className="mt-0.5 shrink-0 text-accent" /> : <ShieldOff size={16} className="mt-0.5 shrink-0 text-muted" />}
                  <span>
                    <span className="block text-sm text-slate-100">Фильтр 4h {use4h ? "включён" : "выключен"}</span>
                    <span className="block text-[11px] leading-snug text-muted">
                      {use4h
                        ? "Покупки запрещены, когда 4h-тренд направлен вниз — как в живой торговле."
                        : "Только 1h-сетапы, без фильтра направления. Для сравнения: видно, что даёт 4h."}
                    </span>
                  </span>
                </button>
              )}
            </div>
          </Card>

          <Card>
            <CardHeader title="Монеты" description="История докачивается с биржи один раз и сохраняется." icon={<Download size={16} />} />
            <div className="px-5 py-4 space-y-3">
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="secondary" disabled={loading || !topVolumeCoins.length} onClick={() => setSymbols(topVolumeCoins.slice(0, 10).map((coin) => coin.symbol))}>
                  Топ 10 оборота
                </Button>
                <Button size="sm" variant="secondary" disabled={loading || !topVolumeCoins.length} onClick={() => setSymbols(topVolumeCoins.slice(0, 20).map((coin) => coin.symbol))}>
                  Топ 20 оборота
                </Button>
                <Button size="sm" variant="secondary" disabled={loading || !topGrowthCoins.length} onClick={() => setSymbols(topGrowthCoins.slice(0, 10).map((coin) => coin.symbol))}>
                  Топ 10 роста
                </Button>
                <Button size="sm" variant="secondary" disabled={loading || !topGrowthCoins.length} onClick={() => setSymbols(topGrowthCoins.slice(0, 20).map((coin) => coin.symbol))}>
                  Топ 20 роста
                </Button>
                <Button size="sm" variant="secondary" disabled={loading || !strongLeaders.length} onClick={() => setSymbols(strongLeaders.slice(0, 20).map((coin) => coin.symbol))}>
                  Топ 20 силы к BTC
                </Button>
                <Button size="sm" variant="ghost" disabled={loading || !symbols.length} onClick={() => setSymbols([])}>
                  Очистить
                </Button>
              </div>
              <SymbolPicker value={symbols} onChange={setSymbols} exchange="bybit" active={pickerActive && !loading} />
            </div>
          </Card>
        </div>

        <div className="space-y-4">
          {error ? <Notice tone="danger">{error}</Notice> : null}
          {replayFailed.length ? (
            <Notice tone="warning">
              Не прогнаны монеты: {replayFailed.join(", ")}. Отчёт построен по остальным; связь с API
              оборвалась на этих кусках — можно повторить позже.
            </Notice>
          ) : null}

          {progress ? (
            <Card>
              <div className="px-5 py-4">
                <div className="flex items-center justify-between text-xs text-muted">
                  <span>
                    {progress.need > 0
                      ? `Загрузка истории ${progress.done + 1} / ${progress.total}${progress.symbol ? ` · ${progress.symbol}` : ""}`
                      : `Прогон стратегии ${progress.done + 1}–${Math.min(progress.total, progress.done + 4)} / ${progress.total} монет`}
                  </span>
                  <span>{progress.need > 0 ? `${progress.bars} / ${progress.need} баров` : ""}</span>
                </div>
                <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-white/5">
                  <div
                    className="h-full rounded-full bg-accent transition-all"
                    style={{
                      width: `${Math.min(100, progress.need > 0 ? (progress.need ? (progress.bars / progress.need) * 100 : 0) : (progress.done / Math.max(1, progress.total)) * 100)}%`,
                    }}
                  />
                </div>
              </div>
            </Card>
          ) : null}

          {loading && !progress ? (
            <Card>
              <div className="flex items-center gap-3 px-5 py-6 text-sm text-muted">
                <RefreshCw size={16} className="animate-spin" />
                Прогоняю стратегию по истории…
              </div>
            </Card>
          ) : null}

          {!loading && !result && !error ? (
            <Card>
              <EmptyState
                icon={<BarChart3 size={22} />}
                title={strategies.length ? "Выберите стратегию и монеты, затем «Запустить»" : "Стратегий пока нет"}
                description={
                  strategies.length
                    ? "Отчёт покажет сделки, процент прибыльных, чистый PnL с комиссиями, просадку и то, сколько входов отсёк фильтр 4h."
                    : "Все стратегии удалены как нерабочие. Как только появится новая — её можно будет проверить здесь на истории."
                }
              />
            </Card>
          ) : null}

          {result && stats ? (
            <>
              <Card>
                <CardHeader
                  title={`${result.label} · ${result.days} дней · ${result.symbols.length} монет`}
                  description={`Депозит ${formatUsd(result.balance)}${result.symbols.length > 4 ? " (разделён между монетами)" : ""} · комиссия ${result.fee_pct} % + проскальзывание ${result.slippage_pct ?? 0.05} % за сторону · ${result.use4h ? "с фильтром 4h" : "без фильтра 4h"}`}
                  icon={<BarChart3 size={16} />}
                  action={
                    <Badge tone={stats.net_pnl >= 0 ? "success" : "danger"}>
                      {stats.net_pnl >= 0 ? <TrendingUp size={12} /> : <TrendingDown size={12} />}
                      {pct(stats.net_pnl_pct)}
                    </Badge>
                  }
                />
                <div className="grid grid-cols-2 gap-px bg-line/60 sm:grid-cols-4">
                  <Kpi label="Чистый PnL" value={formatUsd(stats.net_pnl)} tone={stats.net_pnl >= 0 ? "good" : "bad"} />
                  <Kpi label="Сделок" value={String(stats.trades)} hint={`${stats.wins} в плюс / ${stats.losses} в минус`} />
                  <Kpi label="Прибыльных" value={`${stats.win_rate.toFixed(1)} %`} />
                  <Kpi label="Макс. просадка" value={`−${stats.max_drawdown_pct.toFixed(1)} %`} tone={stats.max_drawdown_pct > 15 ? "bad" : undefined} />
                  <Kpi label="Профит-фактор" value={stats.profit_factor === null ? "—" : stats.profit_factor.toFixed(2)} hint="прибыль / убыток" />
                  <Kpi label="Комиссии" value={formatUsd(stats.fees)} />
                  <Kpi label="Средняя сделка" value={`${stats.avg_bars} ч`} hint={`+${stats.avg_win_pct.toFixed(1)} % / ${stats.avg_loss_pct.toFixed(1)} %`} />
                  <Kpi label="Сетапов" value={String(stats.setups)} hint={isAdaptive ? "4h-правило внутри стратегии" : result.use4h ? `≈${stats.blocked_by_4h} отсёк 4h` : "без фильтра 4h"} />
                </div>
              </Card>

              {result.equity_curve.length > 1 ? <EquityChart points={result.equity_curve} start={result.balance} /> : null}

              {result.missing.length || result.short.length || loadFailed.length || result.skipped?.length ? (
                <Notice tone="warning">
                  {loadFailed.length ? `Не удалось загрузить историю: ${loadFailed.join(", ")} — эти монеты не участвовали. ` : ""}
                  {result.missing.length ? `Нет истории: ${result.missing.join(", ")}. ` : ""}
                  {result.short.length ? `Мало истории: ${result.short.join(", ")}. ` : ""}
                  {result.skipped?.length
                    ? `Пропущены: ${result.skipped.map((item) => `${item.symbol} (${item.reason})`).join("; ")}.`
                    : ""}
                </Notice>
              ) : null}

              <Card>
                <CardHeader title="По монетам" />
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[640px] text-left text-xs">
                    <thead className="bg-panel-2/50 text-[10px] uppercase tracking-wider text-muted">
                      <tr>
                        <th className="px-5 py-3 font-medium">Монета</th>
                        <th className="px-5 py-3 font-medium">Сделок</th>
                        <th className="px-5 py-3 font-medium">Прибыльных</th>
                        <th className="px-5 py-3 font-medium">Чистый PnL</th>
                        <th className="px-5 py-3 font-medium">Просадка</th>
                        <th className="px-5 py-3 font-medium">Отсёк 4h</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line/70">
                      {result.per_symbol
                        .slice()
                        .sort((a, b) => b.stats.net_pnl - a.stats.net_pnl)
                        .map((row) => (
                          <tr key={row.symbol} className="hover:bg-white/[0.02]">
                            <td className="px-5 py-3 font-medium text-slate-100">{row.symbol}</td>
                            <td className="px-5 py-3 text-slate-300">{row.stats.trades}</td>
                            <td className="px-5 py-3 text-slate-300">{row.stats.trades ? `${row.stats.win_rate.toFixed(0)} %` : "—"}</td>
                            <td className={cn("px-5 py-3 font-medium", row.stats.net_pnl >= 0 ? "text-success" : "text-danger")}>
                              {row.stats.trades ? `${pct(row.stats.net_pnl_pct)} · ${formatUsd(row.stats.net_pnl)}` : "—"}
                            </td>
                            <td className="px-5 py-3 text-slate-300">{row.stats.trades ? `−${row.stats.max_drawdown_pct.toFixed(1)} %` : "—"}</td>
                            <td className="px-5 py-3 text-muted">{row.stats.blocked_by_4h}</td>
                          </tr>
                        ))}
                    </tbody>
                  </table>
                </div>
              </Card>

              <Card>
                <CardHeader
                  title={`Сделки (${result.trades.length})`}
                  action={
                    <Button size="sm" variant="ghost" onClick={() => setShowTrades((v) => !v)}>
                      {showTrades ? "Скрыть" : "Показать"}
                    </Button>
                  }
                />
                {showTrades ? (
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[900px] text-left text-xs">
                      <thead className="bg-panel-2/50 text-[10px] uppercase tracking-wider text-muted">
                        <tr>
                          <th className="px-5 py-3 font-medium">Монета</th>
                          <th className="px-5 py-3 font-medium">Вход</th>
                          <th className="px-5 py-3 font-medium">Выход</th>
                          <th className="px-5 py-3 font-medium">Цена вход → выход</th>
                          <th className="px-5 py-3 font-medium">Причина выхода</th>
                          <th className="px-5 py-3 font-medium">Длит.</th>
                          <th className="px-5 py-3 text-right font-medium">PnL</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-line/70">
                        {result.trades.map((t, index) => (
                          <tr key={`${t.symbol}-${t.entry_ts}-${index}`} className="hover:bg-white/[0.02]">
                            <td className="px-5 py-3 font-medium text-slate-100">{t.symbol}</td>
                            <td className="px-5 py-3 text-slate-300">{tsToDateTime(t.entry_ts)}</td>
                            <td className="px-5 py-3 text-slate-300">{tsToDateTime(t.exit_ts)}</td>
                            <td className="px-5 py-3 text-slate-300">
                              {formatPrice(t.entry_price)} → {formatPrice(t.exit_price)}
                            </td>
                            <td className="px-5 py-3">
                              <Badge tone={t.exit_kind === "target" ? "success" : t.exit_kind === "stop" ? "danger" : "neutral"}>
                                {exitLabel(t)}
                              </Badge>
                            </td>
                            <td className="px-5 py-3 text-muted">{t.bars} ч</td>
                            <td className={cn("px-5 py-3 text-right font-medium", t.net_pnl >= 0 ? "text-success" : "text-danger")}>
                              {pct(t.pnl_pct)} · {formatUsd(t.net_pnl)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : null}
              </Card>
            </>
          ) : null}

          {selected ? (
            <OptimizerPanel
              strategyId={selected.id}
              symbols={symbols}
              days={Number(days)}
              balance={Number(balance) || 1000}
              use4h={use4h}
              ensureHistory={ensureHistory}
              runReplay={runReplay}
              onApplied={onStrategyApplied}
              disabled={loading}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}

function Kpi({ label, value, hint, tone }: { label: string; value: string; hint?: string; tone?: "good" | "bad" }) {
  return (
    <div className="bg-panel px-5 py-4">
      <p className="text-[10px] uppercase tracking-wider text-muted">{label}</p>
      <p className={cn("mt-1 text-lg font-semibold", tone === "good" ? "text-success" : tone === "bad" ? "text-danger" : "text-slate-100")}>{value}</p>
      {hint ? <p className="mt-0.5 text-[11px] text-muted">{hint}</p> : null}
    </div>
  );
}

/** Equity over time as a plain SVG line — no chart library needed for one series. */
function EquityChart({ points, start }: { points: Array<{ ts: number; equity: number }>; start: number }) {
  const width = 800;
  const height = 160;
  const pad = 4;
  const values = points.map((p) => p.equity);
  const min = Math.min(start, ...values);
  const max = Math.max(start, ...values);
  const span = max - min || 1;
  const x = (i: number) => pad + (i / Math.max(1, points.length - 1)) * (width - pad * 2);
  const y = (v: number) => pad + (1 - (v - min) / span) * (height - pad * 2);
  const path = points.map((p, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(p.equity).toFixed(1)}`).join(" ");
  const last = values[values.length - 1];
  const up = last >= start;
  const baseline = y(start);
  return (
    <Card>
      <CardHeader
        title="Капитал"
        description={`${formatUsd(start)} → ${formatUsd(last)} · ${tsToDate(points[0].ts)} — ${tsToDate(points[points.length - 1].ts)}`}
        action={
          <span className={cn("text-sm font-semibold", up ? "text-success" : "text-danger")}>{pct(((last - start) / start) * 100)}</span>
        }
      />
      <div className="px-5 py-4">
        <svg viewBox={`0 0 ${width} ${height}`} className="h-40 w-full" preserveAspectRatio="none" role="img" aria-label="Кривая капитала">
          <line x1={pad} x2={width - pad} y1={baseline} y2={baseline} stroke="currentColor" className="text-line" strokeDasharray="4 4" />
          <path d={path} fill="none" stroke="currentColor" strokeWidth={1.8} className={up ? "text-success" : "text-danger"} />
        </svg>
        <div className="mt-1 flex justify-between text-[10px] text-muted">
          <span>мин {formatCompact(min)}</span>
          <span>макс {formatCompact(max)}</span>
        </div>
      </div>
    </Card>
  );
}
