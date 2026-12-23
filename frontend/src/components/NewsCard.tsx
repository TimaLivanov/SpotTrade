"use client";

import { useCallback, useEffect, useState } from "react";
import { ExternalLink, Newspaper, RefreshCw, ShieldAlert } from "lucide-react";
import { api, errorMessage } from "@/lib/api";
import type { NewsDirection, NewsEvent, NewsImpact, NewsResponse, NewsSentiment } from "@/lib/types";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/Badge";
import { Card, CardHeader } from "@/components/ui/Card";
import { EmptyState } from "@/components/ui/EmptyState";

const IMPACT: Record<NewsImpact, { label: string; tone: "danger" | "warning" | "neutral" }> = {
  high: { label: "высокое", tone: "danger" },
  medium: { label: "среднее", tone: "warning" },
  low: { label: "низкое", tone: "neutral" },
};

const DIRECTION: Record<NewsDirection, { label: string; className: string }> = {
  bullish: { label: "поддержка", className: "text-emerald-300" },
  bearish: { label: "риск", className: "text-red-300" },
  neutral: { label: "нейтрально", className: "text-muted" },
};

const SENTIMENT: Record<NewsSentiment, { label: string; tone: "success" | "warning" | "danger" }> = {
  positive: { label: "позитивный", tone: "success" },
  neutral: { label: "нейтральный", tone: "warning" },
  negative: { label: "негативный", tone: "danger" },
};

function formatNewsTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  return new Intl.DateTimeFormat("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "Europe/Moscow",
  }).format(new Date(ms));
}

function riskTone(risk: number): "success" | "warning" | "danger" {
  if (risk >= 0.7) return "danger";
  if (risk >= 0.4) return "warning";
  return "success";
}

/**
 * Cached news background. The same digest the entry AI sees is shown here with
 * a plain-language effect for every headline. It is context, not a forecast.
 */
export function NewsCard({ refreshMs = 300_000 }: { refreshMs?: number }) {
  const [data, setData] = useState<NewsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const next = await api.news();
      setData(next);
      setError(null);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), refreshMs);
    return () => window.clearInterval(timer);
  }, [load, refreshMs]);

  async function refresh() {
    setRefreshing(true);
    try {
      await api.refreshNews();
      await load();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setRefreshing(false);
    }
  }

  const digest = data?.digest ?? null;
  const events: NewsEvent[] = digest?.events ?? [];
  const analysisError = data?.analysis_error || null;

  return (
    <Card>
      <CardHeader
        title="Новостной фон"
        description="Сводка бесплатных источников · обновляется не чаще раза в час · время московское"
        icon={<Newspaper size={16} />}
        action={
          <button
            type="button"
            onClick={() => void refresh()}
            disabled={refreshing}
            className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-panel-2 px-2.5 py-1.5 text-[11px] text-muted transition-colors hover:border-accent/50 hover:text-white disabled:opacity-50"
          >
            <RefreshCw size={12} className={cn(refreshing && "animate-spin")} />
            {refreshing ? "Обновление…" : "Обновить ленты"}
          </button>
        }
      />

      {loading ? (
        <p className="px-5 py-6 text-xs text-muted">Загрузка…</p>
      ) : error && !data ? (
        <p className="px-5 py-6 text-xs text-red-300">{error}</p>
      ) : !digest ? (
        <EmptyState
          title="Новостной фон ещё не собран"
          description="Первый обзор появится после ближайшего обновления лент."
          icon={<Newspaper size={20} />}
        />
      ) : (
        <div className="space-y-4 p-5">
          {error || analysisError ? (
            <p className="rounded-lg border border-amber-400/30 bg-amber-400/10 px-3 py-2 text-[11px] leading-relaxed text-amber-200">
              {error || `Сводка не обновилась: ${analysisError}`}
            </p>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={SENTIMENT[digest.sentiment].tone} dot>
              Фон: {SENTIMENT[digest.sentiment].label}
            </Badge>
            <Badge tone={riskTone(digest.risk)}>
              <ShieldAlert size={12} />
              Риск {digest.risk.toFixed(2)} / 1.00
            </Badge>
            <span className="text-[11px] text-muted">
              обновлено {formatNewsTime(digest.at)} МСК
            </span>
          </div>

          {digest.summary ? (
            <p className="text-sm leading-relaxed text-slate-200">{digest.summary}</p>
          ) : null}

          {events.length ? (
            <div className="divide-y divide-line/70 rounded-xl border border-line/80">
              {events.map((event) => (
                <article key={event.id} className="space-y-1.5 px-4 py-3">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge tone={IMPACT[event.impact].tone}>{IMPACT[event.impact].label} влияние</Badge>
                    <span className={cn("text-[11px] font-medium", DIRECTION[event.direction].className)}>
                      {DIRECTION[event.direction].label}
                    </span>
                    <span className="text-[11px] text-muted">
                      {event.assets.length ? event.assets.join(", ") : "MARKET"}
                    </span>
                  </div>
                  <p className="text-sm font-medium leading-snug text-slate-100" title={event.title}>
                    {event.title_ru || event.title}
                  </p>
                  {event.effect ? (
                    <p className="text-xs leading-relaxed text-slate-300">
                      <span className="text-muted">На что влияет: </span>
                      {event.effect}
                    </p>
                  ) : null}
                  <p className="flex flex-wrap items-center gap-2 text-[11px] text-muted">
                    <span>{event.source}</span>
                    <span>·</span>
                    <span>{formatNewsTime(event.published_at)} МСК</span>
                    <a
                      href={`https://www.google.com/search?q=${encodeURIComponent(event.title)}`}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 text-accent hover:underline"
                    >
                      найти <ExternalLink size={10} />
                    </a>
                  </p>
                </article>
              ))}
            </div>
          ) : null}

          <p className="text-[11px] leading-relaxed text-muted">
            Это контекст и риск-фон, а не прогноз цены. Бот использует сводку только как дополнительный
            фильтр при входе; выходы, стопы и размер позиции она не меняет.
          </p>
        </div>
      )}
    </Card>
  );
}
