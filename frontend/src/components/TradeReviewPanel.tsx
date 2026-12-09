"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, BrainCircuit, CheckCircle2, RefreshCw, Sparkles, Wrench } from "lucide-react";
import { api, errorMessage } from "@/lib/api";
import { parseReviewExtras, type TradeReview, type TradeReviewContext } from "@/lib/types";
import { cn, formatDate } from "@/lib/utils";
import { Button } from "@/components/ui/Button";

const VERDICT: Record<string, { label: string; className: string }> = {
  good: { label: "Хорошая сделка", className: "border-emerald-500/30 bg-emerald-500/10 text-emerald-300" },
  mixed: { label: "Спорная сделка", className: "border-amber-500/30 bg-amber-500/10 text-amber-300" },
  bad: { label: "Плохая сделка", className: "border-red-500/30 bg-red-500/10 text-red-300" },
};

function scoreTone(score: number | null): string {
  if (score === null) return "text-muted";
  if (score >= 7) return "text-emerald-300";
  if (score >= 5) return "text-amber-300";
  return "text-red-300";
}

function ListBlock({
  title,
  items,
  icon,
  tone,
}: {
  title: string;
  items: string[];
  icon: React.ReactNode;
  tone: string;
}) {
  if (!items.length) return null;
  return (
    <div>
      <p className={cn("mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide", tone)}>
        {icon}
        {title}
      </p>
      <ul className="space-y-1 text-xs leading-relaxed text-slate-300">
        {items.map((item, index) => (
          <li key={index} className="flex gap-2">
            <span className={cn("mt-[7px] h-1 w-1 shrink-0 rounded-full", tone.replace("text-", "bg-"))} />
            <span>{item}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function TradeReviewPanel({
  tradeId,
  symbol,
  initialReview,
  compact = false,
  onReview,
}: {
  tradeId: number;
  symbol?: string;
  /** Review already loaded by the parent (e.g. from the closed-trades list). */
  initialReview?: { id: number; score: number | null; verdict: string | null } | null;
  compact?: boolean;
  onReview?: (review: TradeReview) => void;
}) {
  const [review, setReview] = useState<TradeReview | null>(null);
  const [context, setContext] = useState<TradeReviewContext | null>(null);
  const [loading, setLoading] = useState(false);
  const [checking, setChecking] = useState(!initialReview);
  const [error, setError] = useState<string | null>(null);

  // Load a stored review on mount so the card shows it without a model call.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await api.tradeReview(tradeId);
        if (cancelled) return;
        if (response.review) {
          setReview(response.review);
          onReview?.(response.review);
        }
      } catch {
        // a missing review is not an error
      } finally {
        if (!cancelled) setChecking(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tradeId]);

  const run = useCallback(
    async (force: boolean) => {
      setLoading(true);
      setError(null);
      try {
        const response = await api.analyzeTrade(tradeId, force);
        setReview(response.review);
        setContext(response.context);
        onReview?.(response.review);
      } catch (cause) {
        setError(errorMessage(cause));
      } finally {
        setLoading(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tradeId],
  );

  const extras = parseReviewExtras(review?.raw);
  const verdict = review?.verdict ? VERDICT[review.verdict] ?? VERDICT.mixed : null;
  const candlesMissing = context ? context.candles_count === 0 : false;

  return (
    <div className={cn("rounded-lg border border-line/60 bg-panel-2/40", compact ? "p-3" : "px-4 py-3")}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs">
          <BrainCircuit size={14} className="text-accent" />
          <span className="font-medium text-slate-200">Разбор сделки ИИ</span>
          {symbol ? <span className="text-muted">· {symbol}</span> : null}
        </div>
        {review ? (
          <Button
            size="sm"
            variant="ghost"
            icon={<RefreshCw size={13} className={loading ? "animate-spin" : ""} />}
            loading={loading}
            onClick={() => void run(true)}
          >
            Обновить разбор
          </Button>
        ) : (
          <Button
            size="sm"
            variant="primary"
            icon={<Sparkles size={13} />}
            loading={loading}
            disabled={checking}
            onClick={() => void run(false)}
          >
            {loading ? "ИИ анализирует…" : "Проанализировать"}
          </Button>
        )}
      </div>

      {error ? (
        <p className="mt-2 flex items-start gap-1.5 text-xs text-red-300">
          <AlertTriangle size={13} className="mt-0.5 shrink-0" />
          {error}
        </p>
      ) : null}

      {!review && !loading && !error ? (
        <p className="mt-2 text-xs text-muted">
          ИИ разберёт вход, выход, стоп-лосс и тейк-профит, индикаторы на момент входа, путь цены и комиссии — и
          скажет, в чём ошибка и что исправить в стратегии.
        </p>
      ) : null}

      {loading && !review ? (
        <p className="mt-2 text-xs text-muted">Собираю данные сделки и свечи, спрашиваю модель…</p>
      ) : null}

      {review ? (
        <div className="mt-3 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            {verdict ? (
              <span className={cn("rounded-full border px-2 py-0.5 text-[11px] font-medium", verdict.className)}>
                {verdict.label}
              </span>
            ) : null}
            <span className={cn("text-sm font-semibold tabular-nums", scoreTone(review.score))}>
              Оценка {review.score ?? "—"}/10
            </span>
            <span className="ml-auto text-[11px] text-muted">
              {review.model ? `${review.model} · ` : ""}
              {formatDate(review.created_at)}
            </span>
          </div>

          {review.summary ? <p className="text-xs leading-relaxed text-slate-200">{review.summary}</p> : null}

          {candlesMissing ? (
            <p className="flex items-start gap-1.5 rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1.5 text-[11px] text-amber-200">
              <AlertTriangle size={12} className="mt-0.5 shrink-0" />
              Свечи по паре на момент разбора получить не удалось — выводы по индикаторам и пути цены могут
              отсутствовать. Попробуйте «Обновить разбор» через минуту.
            </p>
          ) : null}

          <div className="grid gap-3 sm:grid-cols-2">
            <ListBlock
              title="Что правильно"
              items={extras.what_went_right ?? []}
              icon={<CheckCircle2 size={12} />}
              tone="text-emerald-300"
            />
            <ListBlock
              title="Ошибки"
              items={review.mistakes}
              icon={<AlertTriangle size={12} />}
              tone="text-red-300"
            />
          </div>

          <ListBlock
            title="Что исправить"
            items={review.fixes}
            icon={<Wrench size={12} />}
            tone="text-[#5b9cff]"
          />

          {extras.entry_quality || extras.exit_quality || extras.risk_quality ? (
            <dl className="grid gap-2 text-xs sm:grid-cols-3">
              {extras.entry_quality ? (
                <div className="rounded-md border border-line/50 bg-[#0b111b] px-2.5 py-2">
                  <dt className="text-[11px] uppercase tracking-wide text-muted">Вход</dt>
                  <dd className="mt-1 leading-relaxed text-slate-300">{extras.entry_quality}</dd>
                </div>
              ) : null}
              {extras.exit_quality ? (
                <div className="rounded-md border border-line/50 bg-[#0b111b] px-2.5 py-2">
                  <dt className="text-[11px] uppercase tracking-wide text-muted">Выход</dt>
                  <dd className="mt-1 leading-relaxed text-slate-300">{extras.exit_quality}</dd>
                </div>
              ) : null}
              {extras.risk_quality ? (
                <div className="rounded-md border border-line/50 bg-[#0b111b] px-2.5 py-2">
                  <dt className="text-[11px] uppercase tracking-wide text-muted">Риск</dt>
                  <dd className="mt-1 leading-relaxed text-slate-300">{extras.risk_quality}</dd>
                </div>
              ) : null}
            </dl>
          ) : null}

          {context ? (
            <details className="text-[11px] text-muted">
              <summary className="cursor-pointer select-none hover:text-slate-300">
                Данные, которые видел ИИ ({context.candles_count} свечей · {context.timeframe})
              </summary>
              <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md bg-[#0b111b] p-2 text-[10px] leading-snug text-slate-400">
                {JSON.stringify(
                  {
                    trade: context.trade,
                    entry_signal: context.entry_signal,
                    indicators_at_entry: context.indicators_at_entry,
                    excursions: context.excursions,
                    strategy: context.strategy,
                    candles_note: context.candles_note || undefined,
                  },
                  null,
                  2,
                )}
              </pre>
            </details>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
