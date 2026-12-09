"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ColorType,
  CrosshairMode,
  LineStyle,
  createChart,
  type CandlestickData,
  type AutoscaleInfo,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
} from "lightweight-charts";
import { CandlestickChart, RefreshCw } from "lucide-react";
import { api, errorMessage } from "@/lib/api";
import type { ChartResponse } from "@/lib/types";
import { cn, formatPrice } from "@/lib/utils";
import { Button } from "@/components/ui/Button";
import { EmptyState } from "@/components/ui/EmptyState";

export type Timeframe = "5m" | "15m" | "1h" | "4h" | "1d";

export const TIMEFRAMES: Array<{ key: Timeframe; label: string }> = [
  { key: "5m", label: "5м" },
  { key: "15m", label: "15м" },
  { key: "1h", label: "1ч" },
  { key: "4h", label: "4ч" },
  { key: "1d", label: "1д" },
];

const COLORS = {
  background: "#0b111b",
  text: "#8b98ab",
  grid: "#1b2535",
  border: "#223047",
  up: "#37d6a6",
  down: "#f0616d",
  entry: "#5b9cff",
  stop: "#f0616d",
  target: "#37d6a6",
  trailing: "#f5b14c",
  current: "#e2e8f0",
  exit: "#f5b14c",
};

export interface PriceChartProps {
  /** Where to load data from: an open position, a closed trade or a bare symbol. */
  source:
    | { kind: "position"; id: number }
    | { kind: "trade"; id: number }
    | { kind: "symbol"; symbol: string; exchange?: string };
  timeframe?: Timeframe;
  onTimeframeChange?: (timeframe: Timeframe) => void;
  height?: number;
  /** Re-fetch interval in ms; 0 disables polling. */
  refreshMs?: number;
  showToolbar?: boolean;
  className?: string;
  /** Called with the loaded payload so the parent can show summary numbers. */
  onLoad?: (data: ChartResponse) => void;
}

function toCandle(c: { ts: number; open: number; high: number; low: number; close: number }): CandlestickData {
  return {
    time: Math.floor(c.ts / 1000) as UTCTimestamp,
    open: c.open,
    high: c.high,
    low: c.low,
    close: c.close,
  };
}

export function PriceChart({
  source,
  timeframe: timeframeProp,
  onTimeframeChange,
  height = 360,
  refreshMs = 30_000,
  showToolbar = true,
  className,
  onLoad,
}: PriceChartProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const linesRef = useRef<IPriceLine[]>([]);
  const onLoadRef = useRef(onLoad);
  onLoadRef.current = onLoad;
  // Guards against a slow response from a previous source overwriting the
  // current one (e.g. switching position → trade while the first fetch is in flight).
  const requestSeq = useRef(0);

  const [innerTimeframe, setInnerTimeframe] = useState<Timeframe>(timeframeProp ?? "1h");
  const timeframe = timeframeProp ?? innerTimeframe;
  const [data, setData] = useState<ChartResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);

  const sourceKey =
    source.kind === "symbol"
      ? `symbol:${source.exchange ?? "bybit"}:${source.symbol}`
      : `${source.kind}:${source.id}`;

  const load = useCallback(
    async (silent = false) => {
      const seq = ++requestSeq.current;
      if (!silent) setLoading(true);
      setError(null);
      try {
        let response: ChartResponse;
        if (source.kind === "position") response = await api.positionChart(source.id, timeframe);
        else if (source.kind === "trade") response = await api.tradeChart(source.id, timeframe);
        else response = await api.candles(source.symbol, timeframe, 300, source.exchange);
        if (seq !== requestSeq.current) return; // a newer request superseded this one
        setData(response);
        setUpdatedAt(new Date());
        onLoadRef.current?.(response);
      } catch (cause) {
        if (seq !== requestSeq.current) return;
        setError(errorMessage(cause));
      } finally {
        if (seq === requestSeq.current && !silent) setLoading(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sourceKey, timeframe],
  );

  const requestKey = `${sourceKey}|${timeframe}`;

  // Reset state synchronously when the source or timeframe changes (derived-state
  // pattern) so the chart never renders a frame of the previous coin's bars.
  const [renderedKey, setRenderedKey] = useState(requestKey);
  if (renderedKey !== requestKey) {
    setRenderedKey(requestKey);
    setData(null);
    setError(null);
    setLoading(true);
  }

  // Set when a fresh chart is created; consumed by the data effect so new data is
  // fitted once, while silent refreshes keep the user's zoom and scroll position.
  const needsFitRef = useRef(false);

  useEffect(() => {
    void load();
    if (!refreshMs) return;
    const id = window.setInterval(() => void load(true), refreshMs);
    return () => window.clearInterval(id);
  }, [load, refreshMs]);

  // Create the chart once; resize with the container.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const chart = createChart(container, {
      width: container.clientWidth,
      height,
      autoSize: false,
      layout: {
        background: { type: ColorType.Solid, color: COLORS.background },
        textColor: COLORS.text,
        fontFamily: "inherit",
        fontSize: 11,
        attributionLogo: false,
      },
      grid: {
        vertLines: { color: COLORS.grid },
        horzLines: { color: COLORS.grid },
      },
      rightPriceScale: {
        borderColor: COLORS.border,
        scaleMargins: { top: 0.12, bottom: 0.12 },
      },
      timeScale: {
        borderColor: COLORS.border,
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 4,
        barSpacing: 9,
      },
      crosshair: { mode: CrosshairMode.Normal },
      localization: {
        locale: "ru-RU",
        priceFormatter: (price: number) => formatPrice(price),
      },
      handleScroll: true,
      handleScale: true,
    });
    const series = chart.addCandlestickSeries({
      upColor: COLORS.up,
      downColor: COLORS.down,
      borderUpColor: COLORS.up,
      borderDownColor: COLORS.down,
      wickUpColor: COLORS.up,
      wickDownColor: COLORS.down,
      priceFormat: { type: "price", precision: 6, minMove: 0.000001 },
    });
    chartRef.current = chart;
    seriesRef.current = series;
    needsFitRef.current = true;

    const observer = new ResizeObserver(() => {
      chart.applyOptions({ width: container.clientWidth });
    });
    observer.observe(container);

    return () => {
      observer.disconnect();
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
      linesRef.current = [];
    };
  }, [height, requestKey]);

  // Push candles + markers + level lines whenever data changes.
  useEffect(() => {
    const chart = chartRef.current;
    const series = seriesRef.current;
    if (!chart || !series || !data) return;

    const candles = data.candles.map(toCandle);
    const m = data.markers ?? {};

    // Autoscale follows the visible bars (so zooming in works) and is only
    // widened by the entry/SL/TP/current levels so they never fall off the chart.
    // Installed BEFORE setData: the series recalculates its price range on
    // setData, and a provider set afterwards would leave the old coin's range.
    const levels = [m.entry?.price, m.stop_loss, m.trailing_stop, m.take_profit, source.kind !== "trade" ? m.current : undefined].filter(
      (v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0,
    );
    series.applyOptions({
      autoscaleInfoProvider: (original: () => AutoscaleInfo | null) => {
        const base = original();
        if (!base || !base.priceRange) return base;
        let lo = base.priceRange.minValue;
        let hi = base.priceRange.maxValue;
        for (const level of levels) {
          if (level < lo) lo = level;
          if (level > hi) hi = level;
        }
        return { ...base, priceRange: { minValue: lo, maxValue: hi } };
      },
    });

    series.setData(candles);

    for (const line of linesRef.current) series.removePriceLine(line);
    linesRef.current = [];

    const markers: SeriesMarker<Time>[] = [];

    const addLevel = (price: number | null | undefined, color: string, title: string, style = LineStyle.Dashed) => {
      if (!price || !Number.isFinite(price)) return;
      linesRef.current.push(
        series.createPriceLine({
          price,
          color,
          lineWidth: 1,
          lineStyle: style,
          axisLabelVisible: true,
          title,
        }),
      );
    };

    if (m.entry?.time && m.entry.price) {
      markers.push({
        time: m.entry.time as UTCTimestamp,
        position: "belowBar",
        color: COLORS.entry,
        shape: "arrowUp",
        text: `Вход ${formatPrice(m.entry.price)}`,
      });
    }
    if (m.exit?.time && m.exit.price) {
      markers.push({
        time: m.exit.time as UTCTimestamp,
        position: "aboveBar",
        color: COLORS.exit,
        shape: "arrowDown",
        text: `Выход ${formatPrice(m.exit.price)}`,
      });
    }
    markers.sort((a, b) => Number(a.time) - Number(b.time));
    series.setMarkers(markers);

    addLevel(m.entry?.price, COLORS.entry, "Вход", LineStyle.Solid);
    addLevel(m.stop_loss, COLORS.stop, "SL");
    addLevel(m.take_profit, COLORS.target, "TP");
    addLevel(m.trailing_stop, COLORS.trailing, "Трейлинг");
    if (m.current && source.kind !== "trade") addLevel(m.current, COLORS.current, "Сейчас", LineStyle.Dotted);

    if (needsFitRef.current) {
      needsFitRef.current = false;
      chart.timeScale().fitContent();
    }
  }, [data, source.kind]);

  const summary = useMemo(() => {
    if (!data) return null;
    const last = data.candles[data.candles.length - 1];
    const first = data.candles[0];
    if (!last || !first) return null;
    // For positions/trades the header % is measured from the entry price, so it
    // matches the "Изменение" figure in the details panel; for a bare symbol it
    // is the change across the visible range.
    const base =
      source.kind !== "symbol" && data.markers?.entry?.price ? data.markers.entry.price : first.open;
    const change = base ? ((last.close - base) / base) * 100 : 0;
    return { last: last.close, change };
  }, [data, source.kind]);

  function setTimeframe(next: Timeframe) {
    if (timeframeProp === undefined) setInnerTimeframe(next);
    onTimeframeChange?.(next);
  }

  const title =
    source.kind === "symbol" ? source.symbol : data?.symbol ?? (source.kind === "position" ? "Позиция" : "Сделка");

  return (
    <div className={cn("flex flex-col gap-3", className)}>
      {showToolbar ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <CandlestickChart size={16} className="text-accent" />
            <span className="text-sm font-semibold text-white">{title}</span>
            {summary ? (
              <span className={cn("text-xs tabular-nums", summary.change >= 0 ? "text-emerald-300" : "text-red-300")}>
                {formatPrice(summary.last)} · {summary.change >= 0 ? "+" : ""}
                {summary.change.toFixed(2)}%
              </span>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            <div className="flex rounded-lg border border-line bg-[#0b111b] p-0.5">
              {TIMEFRAMES.map((tf) => (
                <button
                  key={tf.key}
                  type="button"
                  onClick={() => setTimeframe(tf.key)}
                  className={cn(
                    "rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors",
                    timeframe === tf.key ? "bg-accent/15 text-accent" : "text-muted hover:text-white",
                  )}
                >
                  {tf.label}
                </button>
              ))}
            </div>
            <Button
              size="sm"
              variant="ghost"
              icon={<RefreshCw size={13} className={loading ? "animate-spin" : ""} />}
              onClick={() => void load()}
              aria-label="Обновить график"
            />
          </div>
        </div>
      ) : null}

      <div className="relative overflow-hidden rounded-xl border border-line/70 bg-[#0b111b]">
        <div ref={containerRef} style={{ height }} className="w-full" />
        {error && data ? (
          <div className="absolute left-3 top-3 rounded-md border border-danger/40 bg-[#0b111b]/90 px-2 py-1 text-[11px] text-red-300">
            Не удалось обновить: {error}
          </div>
        ) : null}
        {loading && !data ? (
          <div className="absolute inset-0 flex items-center justify-center bg-[#0b111b]/80 text-xs text-muted">
            Загружаю свечи с биржи…
          </div>
        ) : null}
        {error && !data ? (
          <div className="absolute inset-0 flex items-center justify-center p-4">
            <EmptyState
              title="Не удалось загрузить график"
              description={error}
              action={
                <Button size="sm" onClick={() => void load()}>
                  Повторить
                </Button>
              }
            />
          </div>
        ) : null}
        {data && data.candles.length === 0 ? (
          <div className="absolute inset-0 flex items-center justify-center text-xs text-muted">
            Нет свечей за этот период
          </div>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted">
        <div className="flex flex-wrap gap-3">
          {source.kind !== "symbol" ? <Legend color={COLORS.entry} label="Вход" /> : null}
          {data?.markers?.stop_loss ? <Legend color={COLORS.stop} label="Стоп-лосс" /> : null}
          {data?.markers?.take_profit ? <Legend color={COLORS.target} label="Тейк-профит" /> : null}
          {data?.markers?.trailing_stop ? <Legend color={COLORS.trailing} label="Трейлинг-стоп" /> : null}
          {data?.markers?.exit ? <Legend color={COLORS.exit} label="Выход" /> : null}
          {data?.markers?.current && source.kind !== "trade" ? <Legend color={COLORS.current} label="Текущая цена" /> : null}
        </div>
        <span>
          {data ? `${data.exchange} · ${data.timeframe} · ${data.candles.length} свечей` : ""}
          {updatedAt ? ` · ${updatedAt.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}` : ""}
        </span>
      </div>
    </div>
  );
}

function Legend({ color, label }: { color: string; label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className="inline-block h-0.5 w-4 rounded" style={{ background: color }} />
      {label}
    </span>
  );
}
