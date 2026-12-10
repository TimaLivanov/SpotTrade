"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Activity, ArrowDownRight, ArrowUpRight, ChevronRight, Gauge, Minus, TrendingUp } from "lucide-react";
import { api, errorMessage } from "@/lib/api";
import type { MarketPulse, MarketPulseLeader, MarketRegime, PulseWindow } from "@/lib/types";
import { cn, formatCompact, formatPrice } from "@/lib/utils";
import { Card, CardHeader } from "@/components/ui/Card";
import { EmptyState } from "@/components/ui/EmptyState";

const WINDOWS: Array<{ days: PulseWindow; label: string }> = [
  { days: 7, label: "7 дней" },
  { days: 15, label: "15 дней" },
  { days: 30, label: "30 дней" },
];

const REGIME: Record<MarketRegime, { label: string; tone: string; hint: string }> = {
  bull: {
    label: "Бычий",
    tone: "border-emerald-400/25 bg-emerald-400/10 text-emerald-300",
    hint: "боты работают с полным размером позиции",
  },
  sideways: {
    label: "Боковик",
    tone: "border-amber-400/25 bg-amber-400/10 text-amber-300",
    hint: "боты работают с полным размером позиции",
  },
  bear: {
    label: "Медвежий",
    tone: "border-red-400/25 bg-red-400/10 text-red-300",
    hint: "AdaptiveTrend лонги не открывает",
  },
};

const TREND4H: Record<"up" | "down" | "flat", { label: string; className: string }> = {
  up: { label: "вверх", className: "text-emerald-300" },
  down: { label: "вниз", className: "text-red-300" },
  flat: { label: "боком", className: "text-amber-300" },
};

function signedPct(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `${value > 0 ? "+" : ""}${value.toFixed(digits)}%`;
}

function pctClass(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value) || value === 0) return "text-muted";
  return value > 0 ? "text-emerald-300" : "text-red-300";
}

function updatedAgo(iso: string, now: number): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const sec = Math.max(0, Math.round((now - ms) / 1000));
  if (sec < 60) return "только что";
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} мин назад`;
  return `${Math.round(min / 60)} ч назад`;
}

/**
 * "Обстановка на рынке": BTC standing (price, regime, 4h direction) and the
 * strongest liquid coins against BTC over a selectable window. The numbers
 * come from the same daily closes the bots trade on, so the regime badge here
 * is exactly the one that lets AdaptiveTrend open longs or keeps it out.
 */
export function MarketPulseCard({ refreshMs = 60_000 }: { refreshMs?: number }) {
  const [windowDays, setWindowDays] = useState<PulseWindow>(15);
  const [data, setData] = useState<MarketPulse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const pulse = await api.marketPulse(windowDays, 4);
        if (cancelled) return;
        setData(pulse);
        setError(null);
        setNow(Date.now());
      } catch (cause) {
        if (!cancelled) setError(errorMessage(cause));
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void load();
    const timer = setInterval(() => void load(), refreshMs);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [windowDays, refreshMs]);

  const btc = data?.btc;
  const regime = btc?.regime ? REGIME[btc.regime] : null;
  const trend = btc?.trend4h ? TREND4H[btc.trend4h] : null;
  const windowLabel = WINDOWS.find((w) => w.days === windowDays)?.label ?? `${windowDays} дней`;

  return (
    <Card>
      <CardHeader
        title="Обстановка на рынке"
        description="Биткоин и самые сильные монеты относительно него — по тем же дневным закрытиям, по которым торгуют боты"
        icon={<Gauge size={16} />}
        action={
          <div className="flex rounded-lg border border-line bg-[#0b111b] p-0.5" role="group" aria-label="Период">
            {WINDOWS.map((item) => (
              <button
                key={item.days}
                type="button"
                onClick={() => setWindowDays(item.days)}
                aria-pressed={windowDays === item.days}
                className={cn(
                  "rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
                  windowDays === item.days ? "bg-accent/15 text-accent" : "text-muted hover:text-white",
                )}
              >
                {item.label}
              </button>
            ))}
          </div>
        }
      />

      {error && !data ? (
        <EmptyState
          title="Не удалось получить обстановку на рынке"
          description={error}
          icon={<Gauge size={20} />}
        />
      ) : (
        <div className="grid gap-0 lg:grid-cols-[minmax(0,340px)_minmax(0,1fr)]">
          {/* BTC */}
          <div className="border-b border-line/70 p-5 lg:border-b-0 lg:border-r">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-[11px] font-medium uppercase tracking-wider text-muted">Bitcoin · BTC/USDT</p>
                <p className="mt-1.5 text-[28px] font-semibold leading-none tracking-tight text-white tabular-nums">
                  {btc ? `$${formatPrice(btc.price)}` : "—"}
                </p>
              </div>
              {btc ? (
                <span
                  className={cn(
                    "inline-flex items-center gap-1 rounded-full border px-2 py-1 text-[11px] font-medium tabular-nums",
                    btc.change24h > 0
                      ? "border-emerald-400/25 bg-emerald-400/10 text-emerald-300"
                      : btc.change24h < 0
                        ? "border-red-400/25 bg-red-400/10 text-red-300"
                        : "border-line bg-white/5 text-muted",
                  )}
                >
                  {btc.change24h > 0 ? <ArrowUpRight size={12} /> : btc.change24h < 0 ? <ArrowDownRight size={12} /> : <Minus size={12} />}
                  24ч {signedPct(btc.change24h, 2)}
                </span>
              ) : null}
            </div>

            <dl className="mt-4 space-y-2.5 text-xs">
              <div className="flex items-center justify-between gap-3">
                <dt className="text-muted">За {windowLabel}</dt>
                <dd className={cn("font-semibold tabular-nums", pctClass(btc?.window_return_pct))}>
                  {signedPct(btc?.window_return_pct)}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-3">
                <dt className="text-muted">Направление 4h</dt>
                <dd className={cn("font-medium", trend?.className ?? "text-muted")}>{trend?.label ?? "—"}</dd>
              </div>
              <div className="flex items-start justify-between gap-3">
                <dt className="text-muted">
                  Режим BTC
                  {btc?.regime_days ? <span className="block text-[10px] text-muted/80">за {btc.regime_days} дн.</span> : null}
                </dt>
                <dd className="text-right">
                  {regime ? (
                    <>
                      <span className={cn("inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium", regime.tone)}>
                        <span className="h-1.5 w-1.5 rounded-full bg-current" />
                        {regime.label}
                        {btc?.regime_return_pct !== null && btc?.regime_return_pct !== undefined ? (
                          <span className="tabular-nums opacity-80">{signedPct(btc.regime_return_pct)}</span>
                        ) : null}
                      </span>
                      <span className="mt-1 block text-[10px] text-muted">{regime.hint}</span>
                    </>
                  ) : (
                    <span className="text-muted">—</span>
                  )}
                </dd>
              </div>
            </dl>

            <Link
              href="/charts/?symbol=BTC%2FUSDT"
              className="mt-4 inline-flex items-center gap-1 text-[11px] text-accent hover:underline"
            >
              График BTC <ChevronRight size={12} />
            </Link>
          </div>

          {/* Leaders */}
          <div className="min-w-0">
            <div className="flex items-center justify-between gap-3 px-5 pt-4 text-[11px] font-medium uppercase tracking-wider text-muted">
              <span className="inline-flex items-center gap-1.5">
                <TrendingUp size={13} className="text-accent" />4 сильнейшие монеты за {windowLabel}
              </span>
              <span className="normal-case tracking-normal">сила к BTC</span>
            </div>
            {loading && !data ? (
              <p className="px-5 py-6 text-xs text-muted">Загрузка…</p>
            ) : !data?.leaders.length ? (
              <EmptyState
                title="Нет данных по монетам"
                description={data?.note ?? "Попробуйте обновить страницу через минуту."}
                icon={<Activity size={20} />}
              />
            ) : (
              <ul className="mt-2 divide-y divide-line/70">
                {data.leaders.map((coin) => (
                  <LeaderRow key={coin.symbol} coin={coin} />
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      {data ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line/70 px-5 py-2.5 text-[11px] text-muted">
          <span>
            Обновлено {updatedAgo(data.updated_at, now)} · пул {data.pool} ликвидных монет · сильнее BTC:{" "}
            <span className={cn("font-medium", data.stronger_total > 0 ? "text-emerald-300" : "text-red-300")}>
              {data.stronger_total} из {data.ranked}
            </span>{" "}
            · {String(data.source || "snapshot").toUpperCase()}
          </span>
          {data.stale ? (
            <span className="text-amber-300">{data.note ?? "Показаны последние сохранённые данные"}</span>
          ) : error ? (
            <span className="text-amber-300">Не обновилось: {error}</span>
          ) : null}
        </div>
      ) : null}
    </Card>
  );
}

function LeaderRow({ coin }: { coin: MarketPulseLeader }) {
  return (
    <li>
      <Link
        href={`/charts/?symbol=${encodeURIComponent(coin.symbol)}`}
        className="flex items-center justify-between gap-3 px-5 py-3 transition-colors hover:bg-white/[0.03]"
        title={`Открыть график ${coin.symbol}`}
      >
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-accent/10 text-[11px] font-semibold text-accent">
            {coin.rank}
          </span>
          <div className="min-w-0">
            <p className="text-sm font-medium text-slate-100">{coin.base}</p>
            <p className="mt-0.5 truncate text-[11px] text-muted tabular-nums">
              ${formatPrice(coin.price)} · 24ч{" "}
              <span className={pctClass(coin.change24h)}>{signedPct(coin.change24h, 1)}</span> · оборот{" "}
              {formatCompact(coin.volume24h)}
            </p>
          </div>
        </div>
        <div className="shrink-0 text-right">
          <p className={cn("text-sm font-semibold tabular-nums", coin.stronger ? "text-emerald-300" : "text-red-300")}>
            {coin.rs !== null ? `${coin.rs.toFixed(2)}×` : "—"}
          </p>
          <p className={cn("mt-0.5 text-[10px] tabular-nums", pctClass(coin.return_pct))}>
            {signedPct(coin.return_pct)} за период
          </p>
        </div>
      </Link>
    </li>
  );
}
