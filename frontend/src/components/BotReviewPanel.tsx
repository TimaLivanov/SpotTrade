"use client";

import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  BrainCircuit,
  Check,
  CheckCircle2,
  GraduationCap,
  Lightbulb,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import { api, errorMessage } from "@/lib/api";
import {
  NotEnoughTradesError,
  type Bot,
  type BotAnalysis,
  type BotAnalysisResult,
  type BotAnalysisState,
  type BotStats,
  type Lesson,
  type LessonStatus,
  type Suggestion,
} from "@/lib/types";
import { cn, formatDate, formatPrice } from "@/lib/utils";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Card, CardHeader } from "@/components/ui/Card";
import { Notice } from "@/components/ui/Notice";

const VERDICT: Record<string, { label: string; className: string }> = {
  keep: { label: "Стратегию можно оставить", className: "border-emerald-500/30 bg-emerald-500/10 text-emerald-300" },
  tune: { label: "Нужна настройка", className: "border-amber-500/30 bg-amber-500/10 text-amber-300" },
  rework: { label: "Стратегию нужно переделать", className: "border-red-500/30 bg-red-500/10 text-red-300" },
};

const SEVERITY: Record<string, { label: string; tone: "danger" | "warning" | "neutral" }> = {
  high: { label: "серьёзно", tone: "danger" },
  medium: { label: "заметно", tone: "warning" },
  low: { label: "слабо", tone: "neutral" },
};

const LESSON_STATUS: Record<LessonStatus, { label: string; tone: "success" | "warning" | "neutral" }> = {
  active: { label: "действует", tone: "success" },
  proposed: { label: "предложен", tone: "warning" },
  disabled: { label: "выключен", tone: "neutral" },
};

function fmtNet(value: number): string {
  return `${value >= 0 ? "+" : "−"}${Math.abs(value).toFixed(2)}`;
}

function StatsStrip({ stats }: { stats: BotStats }) {
  const items: Array<{ label: string; value: string; tone?: string }> = [
    { label: "Закрыто", value: String(stats.closed) },
    {
      label: "Винрейт",
      value: stats.win_rate_pct === null ? "—" : `${stats.win_rate_pct}%`,
    },
    {
      label: "Итог",
      value: `${fmtNet(stats.net_total)} USDT`,
      tone: stats.net_total >= 0 ? "text-emerald-300" : "text-red-300",
    },
    { label: "Убытков", value: String(stats.losses), tone: stats.losses ? "text-red-300" : undefined },
    {
      label: "Средний убыток",
      value: stats.avg_loss === null ? "—" : `${fmtNet(stats.avg_loss)} USDT`,
    },
    {
      label: "В позиции, мин",
      value: stats.avg_duration_min === null ? "—" : String(stats.avg_duration_min),
    },
  ];
  return (
    <dl className="grid grid-cols-3 gap-2 sm:grid-cols-6">
      {items.map((item) => (
        <div key={item.label} className="rounded-md border border-line/50 bg-[#0b111b] px-2.5 py-2">
          <dt className="text-[10px] uppercase tracking-wide text-muted">{item.label}</dt>
          <dd className={cn("mt-0.5 text-sm font-semibold tabular-nums text-slate-100", item.tone)}>{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function LessonRow({
  lesson,
  busy,
  onStatus,
  onDelete,
}: {
  lesson: Lesson;
  busy: boolean;
  onStatus: (lesson: Lesson, status: LessonStatus) => void;
  onDelete: (lesson: Lesson) => void;
}) {
  const meta = LESSON_STATUS[lesson.status];
  const tradeIds = lesson.evidence?.trade_ids ?? [];
  return (
    <li className="flex items-start gap-3 rounded-lg border border-line/60 bg-[#0b111b] px-3 py-2.5">
      <div className="min-w-0 flex-1">
        <p className={cn("text-xs leading-relaxed", lesson.status === "disabled" ? "text-muted line-through" : "text-slate-200")}>
          {lesson.text}
        </p>
        <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[10px] text-muted">
          <Badge tone={meta.tone}>{meta.label}</Badge>
          <span>{lesson.source === "manual" ? "вручную" : "из разбора ИИ"}</span>
          {tradeIds.length ? <span>· сделки {tradeIds.map((id) => `#${id}`).join(", ")}</span> : null}
          <span>· {formatDate(lesson.created_at)}</span>
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {lesson.status === "active" ? (
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => onStatus(lesson, "disabled")}>
            Выключить
          </Button>
        ) : (
          <Button
            size="sm"
            variant="secondary"
            icon={<Check size={13} />}
            disabled={busy}
            onClick={() => onStatus(lesson, "active")}
          >
            Включить
          </Button>
        )}
        <button
          type="button"
          aria-label="Удалить урок"
          title="Удалить урок"
          disabled={busy}
          onClick={() => onDelete(lesson)}
          className="rounded-lg border border-line p-1.5 text-muted transition-colors hover:border-red-400/40 hover:text-red-300 disabled:opacity-50"
        >
          <Trash2 size={13} />
        </button>
      </div>
    </li>
  );
}

function SuggestionCard({
  suggestion,
  busy,
  onApply,
  onReject,
}: {
  suggestion: Suggestion;
  busy: boolean;
  onApply: (suggestion: Suggestion) => void;
  onReject: (suggestion: Suggestion) => void;
}) {
  const open = suggestion.status === "proposed";
  return (
    <div className="rounded-lg border border-line/60 bg-[#0b111b] px-3 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-[#5b9cff]">
          <Wrench size={12} />
          Предложение ИИ · {formatDate(suggestion.created_at)}
        </p>
        {open ? (
          <div className="flex items-center gap-1.5">
            <Button size="sm" variant="primary" icon={<Check size={13} />} disabled={busy} onClick={() => onApply(suggestion)}>
              Применить
            </Button>
            <Button size="sm" variant="ghost" icon={<X size={13} />} disabled={busy} onClick={() => onReject(suggestion)}>
              Отклонить
            </Button>
          </div>
        ) : (
          <Badge
            tone={
              suggestion.status === "applied" ? "success" : suggestion.status === "rejected" ? "danger" : "neutral"
            }
          >
            {suggestion.status === "applied"
              ? "применено"
              : suggestion.status === "rejected"
                ? "отклонено"
                : "заменено новым"}
          </Badge>
        )}
      </div>
      <ul className="mt-2 space-y-2">
        {suggestion.changes.map((change) => (
          <li key={change.path} className="text-xs">
            <div className="flex flex-wrap items-baseline gap-x-2">
              <span className="font-medium text-slate-100">{change.label}</span>
              <span className="tabular-nums text-muted">
                {change.from} → <span className="font-semibold text-accent">{change.to}</span>
              </span>
            </div>
            {change.reason ? <p className="mt-0.5 leading-relaxed text-slate-400">{change.reason}</p> : null}
            {change.trade_ids.length ? (
              <p className="mt-0.5 text-[10px] text-muted">
                По сделкам {change.trade_ids.map((id) => `#${id}`).join(", ")}
              </p>
            ) : null}
          </li>
        ))}
      </ul>
      {open && !suggestion.strategy_id ? (
        <p className="mt-2 text-[11px] text-amber-200">
          У бота нет стратегии — прикрепите её на странице «Боты», чтобы применить параметры.
        </p>
      ) : null}
    </div>
  );
}

/**
 * "Разобрать бота": one AI call over the bot's last losing trades that turns
 * repeated mistakes into lessons (rules the AI entry filter checks) and a
 * proposal of parameter changes the user applies by hand.
 */
export function BotReviewPanel({ bots }: { bots: Bot[] }) {
  const [botId, setBotId] = useState<number | null>(null);
  const [state, setState] = useState<BotAnalysisState | null>(null);
  const [loading, setLoading] = useState(false);
  const [analyzing, setAnalyzing] = useState(false);
  const [busyLesson, setBusyLesson] = useState(false);
  const [busySuggestion, setBusySuggestion] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const [lastResult, setLastResult] = useState<BotAnalysisResult["trades_used"] | null>(null);
  const [newLesson, setNewLesson] = useState("");

  useEffect(() => {
    if (botId === null && bots.length) setBotId(bots[0].id);
  }, [bots, botId]);

  const loadState = useCallback(async (id: number) => {
    setLoading(true);
    setError(null);
    try {
      setState(await api.botAnalysisState(id));
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (botId !== null) void loadState(botId);
  }, [botId, loadState]);

  const bot = bots.find((item) => item.id === botId) ?? null;

  async function analyze() {
    if (botId === null) return;
    setAnalyzing(true);
    setError(null);
    setHint(null);
    try {
      const result = await api.analyzeBot(botId);
      setLastResult(result.trades_used);
      setState(await api.botAnalysisState(botId));
    } catch (cause) {
      if (cause instanceof NotEnoughTradesError) setHint(cause.message);
      else setError(errorMessage(cause));
    } finally {
      setAnalyzing(false);
    }
  }

  async function changeLesson(lesson: Lesson, status: LessonStatus) {
    setBusyLesson(true);
    setError(null);
    try {
      await api.updateLesson(lesson.id, { status });
      if (botId !== null) setState(await api.botAnalysisState(botId));
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusyLesson(false);
    }
  }

  async function removeLesson(lesson: Lesson) {
    if (!window.confirm("Удалить урок?")) return;
    setBusyLesson(true);
    setError(null);
    try {
      await api.deleteLesson(lesson.id);
      if (botId !== null) setState(await api.botAnalysisState(botId));
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusyLesson(false);
    }
  }

  async function addManualLesson() {
    if (botId === null || newLesson.trim().length < 8) return;
    setBusyLesson(true);
    setError(null);
    try {
      await api.addLesson(botId, newLesson.trim());
      setNewLesson("");
      setState(await api.botAnalysisState(botId));
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusyLesson(false);
    }
  }

  async function applySuggestion(suggestion: Suggestion) {
    if (!window.confirm("Применить предложенные параметры к стратегии бота? Вернуть их можно будет следующим предложением ИИ.")) {
      return;
    }
    setBusySuggestion(true);
    setError(null);
    try {
      await api.applySuggestion(suggestion.id);
      if (botId !== null) setState(await api.botAnalysisState(botId));
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusySuggestion(false);
    }
  }

  async function rejectSuggestion(suggestion: Suggestion) {
    setBusySuggestion(true);
    setError(null);
    try {
      await api.rejectSuggestion(suggestion.id);
      if (botId !== null) setState(await api.botAnalysisState(botId));
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusySuggestion(false);
    }
  }

  const analysis: BotAnalysis | null = state?.analysis ?? null;
  const verdict = analysis?.verdict ? VERDICT[analysis.verdict] ?? VERDICT.tune : null;
  const minClosed = state?.min_closed_trades ?? 10;
  const minLosers = state?.min_losing_trades ?? 3;
  const closed = state?.closed_trades_total ?? 0;
  const losers = state?.losing_trades_total ?? 0;
  const canAnalyze = Boolean(state?.can_analyze);
  const lessons = state?.lessons ?? [];
  const suggestions = state?.suggestions ?? [];

  return (
    <Card className="overflow-hidden">
      <CardHeader
        title="Разбор бота"
        description={`ИИ изучает последние убыточные сделки бота (нужно минимум ${minClosed} закрытых сделок и ${minLosers} убыточные), находит повторяющиеся ошибки и превращает их в уроки и предложения по параметрам.`}
        icon={<GraduationCap size={16} />}
        action={
          <Button
            variant="primary"
            size="sm"
            icon={<Sparkles size={14} />}
            loading={analyzing}
            disabled={!canAnalyze || loading}
            onClick={() => void analyze()}
          >
            {analyzing ? "ИИ разбирает…" : "Разобрать бота"}
          </Button>
        }
      />
      <div className="space-y-4 px-5 py-4">
        <label className="block text-xs text-muted">
          Бот
          <select
            value={botId ?? ""}
            onChange={(event) => {
              setBotId(event.target.value ? Number(event.target.value) : null);
              setLastResult(null);
              setHint(null);
            }}
            disabled={bots.length === 0}
            className="mt-1.5 w-full rounded-lg border border-line bg-[#0b111b] px-3 py-2.5 text-sm text-slate-100 outline-none transition-colors focus:border-accent/70 focus:ring-2 focus:ring-accent/15 disabled:opacity-60"
          >
            {bots.length === 0 ? <option value="">Ботов пока нет</option> : null}
            {bots.map((item) => (
              <option key={item.id} value={item.id}>
                {`${item.name} · ${Array.isArray(item.symbols) ? item.symbols.length : 0} монет · ${item.status === "running" ? "работает" : "остановлен"}`}
              </option>
            ))}
          </select>
        </label>

        {error ? <Notice tone="danger">{error}</Notice> : null}
        {hint ? (
          <Notice tone="warning">
            <span className="flex items-start gap-1.5">
              <AlertTriangle size={14} className="mt-0.5 shrink-0" />
              {hint}
            </span>
          </Notice>
        ) : null}

        {loading && !state ? <p className="text-xs text-muted">Загружаю статистику бота…</p> : null}

        {state ? (
          <>
            <StatsStrip stats={state.stats} />

            {!canAnalyze ? (
              <p className="text-xs text-muted">
                {closed < minClosed
                  ? `Для разбора нужно минимум ${minClosed} закрытых сделок, у бота ${closed}. Осталось ${minClosed - closed}.`
                  : `Для разбора нужно минимум ${minLosers} убыточные сделки, у бота ${losers}. Осталось ${minLosers - losers}.`}
              </p>
            ) : (
              <p className="text-xs text-muted">
                Будут разобраны последние {Math.min(losers, 5)} убыточных сделок из {losers}:{" "}
                {state.losing_trades
                  .slice(0, 5)
                  .map((t) => `#${t.id} ${t.symbol} ${fmtNet(t.net)}`)
                  .join(", ")}
                .
              </p>
            )}

            {lastResult ? (
              <p className="flex items-start gap-1.5 text-[11px] text-emerald-300">
                <CheckCircle2 size={12} className="mt-0.5 shrink-0" />
                Разбор готов: {lastResult.length} сделок ({lastResult.map((t) => `#${t.id} ${t.symbol}`).join(", ")}).
              </p>
            ) : null}

            {analysis ? (
              <div className="space-y-3 rounded-lg border border-line/60 bg-panel-2/40 px-4 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  {verdict ? (
                    <span className={cn("rounded-full border px-2 py-0.5 text-[11px] font-medium", verdict.className)}>
                      {verdict.label}
                    </span>
                  ) : null}
                  <span className="text-[11px] text-muted">
                    {analysis.trades_analyzed.length} сделок · {analysis.model ?? "ИИ"} · {formatDate(analysis.created_at)}
                  </span>
                </div>
                {analysis.summary ? <p className="text-xs leading-relaxed text-slate-200">{analysis.summary}</p> : null}
                {analysis.patterns.length ? (
                  <div>
                    <p className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-red-300">
                      <AlertTriangle size={12} />
                      Повторяющиеся ошибки
                    </p>
                    <ul className="space-y-1.5 text-xs leading-relaxed text-slate-300">
                      {analysis.patterns.map((pattern, index) => {
                        const severity = SEVERITY[pattern.severity] ?? SEVERITY.medium;
                        return (
                          <li key={index} className="flex gap-2">
                            <span className="mt-[7px] h-1 w-1 shrink-0 rounded-full bg-red-300" />
                            <span>
                              {pattern.pattern}
                              {pattern.trade_ids.length ? (
                                <span className="text-muted"> ({pattern.trade_ids.map((id) => `#${id}`).join(", ")})</span>
                              ) : null}{" "}
                              <Badge tone={severity.tone}>{severity.label}</Badge>
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ) : null}
              </div>
            ) : null}

            {suggestions.length ? (
              <div className="space-y-2">
                <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted">
                  <Lightbulb size={12} />
                  Предложения по параметрам
                </p>
                {suggestions.slice(0, 3).map((suggestion) => (
                  <SuggestionCard
                    key={suggestion.id}
                    suggestion={suggestion}
                    busy={busySuggestion}
                    onApply={(item) => void applySuggestion(item)}
                    onReject={(item) => void rejectSuggestion(item)}
                  />
                ))}
              </div>
            ) : null}

            <div className="space-y-2">
              <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted">
                <BrainCircuit size={12} />
                Уроки ({state.active_lessons.length} действует)
              </p>
              <p className="text-[11px] text-muted">
                Включённые уроки ИИ-фильтр проверяет перед каждым входом этого бота. Если сетап нарушает урок — входа не
                будет, а в сигнале появится пометка «урок №N».
                {bot?.strategy_id ? " Уроки привязаны к стратегии и действуют на все её боты." : ""}
              </p>
              {lessons.length ? (
                <ul className="space-y-2">
                  {lessons.map((lesson) => (
                    <LessonRow
                      key={lesson.id}
                      lesson={lesson}
                      busy={busyLesson}
                      onStatus={(item, status) => void changeLesson(item, status)}
                      onDelete={(item) => void removeLesson(item)}
                    />
                  ))}
                </ul>
              ) : (
                <p className="text-xs text-muted">Уроков пока нет — они появятся после разбора бота, или добавьте свой.</p>
              )}
              <div className="flex gap-2">
                <input
                  value={newLesson}
                  onChange={(event) => setNewLesson(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") void addManualLesson();
                  }}
                  placeholder="Свой урок, например: не входить, если RSI выше 70"
                  maxLength={240}
                  className="h-9 min-w-0 flex-1 rounded-lg border border-line bg-[#0b111b] px-3 text-xs text-slate-100 outline-none transition-colors placeholder:text-muted/70 focus:border-accent/70 focus:ring-2 focus:ring-accent/15"
                />
                <Button
                  size="sm"
                  variant="secondary"
                  icon={<Plus size={14} />}
                  disabled={busyLesson || newLesson.trim().length < 8}
                  onClick={() => void addManualLesson()}
                >
                  Добавить
                </Button>
              </div>
            </div>

            {state.stats.closed > 0 && Object.keys(state.stats.exit_reasons).length ? (
              <details className="text-[11px] text-muted">
                <summary className="cursor-pointer select-none hover:text-slate-300">Причины выходов и результат по монетам</summary>
                <div className="mt-2 grid gap-3 sm:grid-cols-2">
                  <ul className="space-y-1">
                    {Object.entries(state.stats.exit_reasons)
                      .sort((a, b) => b[1] - a[1])
                      .map(([reason, count]) => (
                        <li key={reason} className="flex justify-between gap-2">
                          <span className="truncate">{reason}</span>
                          <span className="tabular-nums text-slate-300">{count}</span>
                        </li>
                      ))}
                  </ul>
                  <ul className="space-y-1">
                    {Object.entries(state.stats.symbols)
                      .sort((a, b) => a[1].net - b[1].net)
                      .map(([symbol, row]) => (
                        <li key={symbol} className="flex justify-between gap-2">
                          <span>{symbol}</span>
                          <span className={cn("tabular-nums", row.net >= 0 ? "text-emerald-300" : "text-red-300")}>
                            {fmtNet(row.net)} · {row.trades} сд.
                          </span>
                        </li>
                      ))}
                  </ul>
                </div>
              </details>
            ) : null}

            <div className="flex justify-end">
              <Button size="sm" variant="ghost" icon={<RefreshCw size={13} />} loading={loading} onClick={() => botId !== null && void loadState(botId)}>
                Обновить
              </Button>
            </div>
          </>
        ) : null}
      </div>
    </Card>
  );
}
