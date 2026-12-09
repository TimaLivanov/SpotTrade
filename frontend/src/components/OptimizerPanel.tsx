"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { BrainCircuit, CheckCircle2, OctagonX, RotateCcw, Sparkles, Trophy } from "lucide-react";
import { ApiError, api } from "@/lib/api";
import type { BacktestResult, OptimizeAttempt, OptimizeChange, OptimizeSession, Strategy, StrategyConfig } from "@/lib/types";
import { cn, formatUsd } from "@/lib/utils";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Card, CardHeader } from "@/components/ui/Card";
import { Notice } from "@/components/ui/Notice";

const ITERATION_OPTIONS = [
  { value: "3", label: "3 итерации" },
  { value: "5", label: "5 итераций" },
  { value: "8", label: "8 итераций" },
  { value: "12", label: "12 итераций" },
];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function pct(value: number, digits = 1): string {
  return `${value >= 0 ? "+" : ""}${value.toFixed(digits)} %`;
}

export function changeText(change: OptimizeChange): string {
  if (change.boolean) return `${change.label}: ${Number(change.from) ? "да" : "нет"} → ${Number(change.to) ? "да" : "нет"}`;
  return `${change.label}: ${change.from} → ${change.to}`;
}

function exitKinds(trades: BacktestResult["trades"]): OptimizeAttempt["exit_kinds"] {
  const out = { stop: 0, target: 0, indicator: 0, end: 0 };
  for (const t of trades) {
    if (t.exit_kind in out) out[t.exit_kind] += 1;
  }
  return out;
}

function perSymbol(result: BacktestResult): OptimizeAttempt["per_symbol"] {
  return result.per_symbol.map((row) => ({
    symbol: row.symbol,
    trades: row.stats.trades,
    win_rate: row.stats.win_rate,
    net_pnl_pct: row.stats.net_pnl_pct,
    max_drawdown_pct: row.stats.max_drawdown_pct,
  }));
}

interface OptimizerPanelProps {
  strategyId: number;
  symbols: string[];
  days: number;
  balance: number;
  use4h: boolean;
  /** Make sure the history is loaded; returns the symbols that can be replayed. */
  ensureHistory: () => Promise<string[]>;
  /** Replay the strategy over the loaded history, optionally with other parameters. */
  runReplay: (usable: string[], override?: StrategyConfig) => Promise<BacktestResult>;
  onApplied: (strategy: Strategy) => void;
  disabled?: boolean;
}

/**
 * Self-improvement loop. The worker owns the session, the scoring and the AI;
 * this component drives it one step per request (a single worker call only has
 * CPU for one replay) and shows every attempt next to the baseline.
 */
export function OptimizerPanel({ strategyId, symbols, days, balance, use4h, ensureHistory, runReplay, onApplied, disabled }: OptimizerPanelProps) {
  const [maxIterations, setMaxIterations] = useState("5");
  const [session, setSession] = useState<OptimizeSession | null>(null);
  const [running, setRunning] = useState(false);
  const [step, setStep] = useState("");
  const [error, setError] = useState("");
  const [applying, setApplying] = useState(false);
  const [appliedNote, setAppliedNote] = useState("");
  /** An unfinished session for this strategy that can be picked up again. */
  const [resumable, setResumable] = useState<{ id: number; attempts: number } | null>(null);
  const stopRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    api
      .optimizeSessions(strategyId)
      .then(({ sessions }) => {
        if (cancelled) return;
        const open = sessions.find((s) => (s.status === "running" || s.status === "stopped") && s.attempts > 0);
        setResumable(open ? { id: open.id, attempts: open.attempts } : null);
      })
      .catch(() => {
        /* the list is a convenience; its failure must not block the panel */
      });
    return () => {
      cancelled = true;
    };
  }, [strategyId]);

  const report = useCallback(
    (sessionId: number, iteration: number, result: BacktestResult) =>
      api.optimizeReport({
        session_id: sessionId,
        iteration,
        stats: result.stats,
        per_symbol: perSymbol(result),
        exit_kinds: exitKinds(result.trades),
      }),
    [],
  );

  /**
   * A dropped connection (Cloudflare resets one now and then) is worth a second
   * try; an HTTP error is a real answer and is rethrown as is.
   */
  const withRetry = useCallback(async <T,>(fn: () => Promise<T>, tries = 3): Promise<T> => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await fn();
      } catch (cause) {
        const network = cause instanceof ApiError && cause.status === undefined;
        if (!network || attempt >= tries) throw cause;
        setStep(`Связь прервалась — повторяю (${attempt} / ${tries - 1})…`);
        await sleep(3000);
      }
    }
  }, []);

  /** Ask the AI for the next parameter set, waiting out Groq's per-minute token cap. */
  const propose = useCallback(
    async (sessionId: number) => {
      for (let attempt = 0; attempt < 6; attempt += 1) {
        try {
          return await withRetry(() => api.optimizePropose(sessionId));
        } catch (cause) {
          if (cause instanceof ApiError && cause.status === 429) {
            const wait = Math.min(60, Number(cause.body?.retry_after) || 15);
            setStep(`ИИ временно ограничил запросы — жду ${wait} с…`);
            await sleep(wait * 1000);
            continue;
          }
          throw cause;
        }
      }
      throw new Error("ИИ не отвечает: слишком много запросов. Попробуйте через минуту.");
    },
    [withRetry],
  );

  /** Iterate from wherever the session is until the target, the limit or a stop request. */
  const runLoop = useCallback(
    async (initial: OptimizeSession, usable: string[]) => {
      let current = initial;
      for (let i = current.attempts.length; i <= current.settings.max_iterations; i += 1) {
        if (stopRef.current) {
          const stopped = await withRetry(() => api.optimizeStop(current.id));
          setSession(stopped.session);
          return;
        }
        setStep(`ИИ анализирует и предлагает #${i}…`);
        const proposal = await propose(current.id);
        if (proposal.stop) break;

        setStep(`Прогон #${i}: ${proposal.changes.map(changeText).join("; ")}`);
        const result = await runReplay(usable, proposal.params);
        const reported = await withRetry(() => report(current.id, i, result));
        current = reported.session;
        setSession(current);
        if (reported.target_met) break;
      }
    },
    [propose, report, runReplay, withRetry],
  );

  async function start() {
    if (!symbols.length) {
      setError("Выберите хотя бы одну монету");
      return;
    }
    setError("");
    setAppliedNote("");
    setSession(null);
    setResumable(null);
    stopRef.current = false;
    setRunning(true);
    try {
      setStep("Проверяю историю…");
      const usable = await ensureHistory();
      if (!usable.length) throw new Error("Нет истории ни по одной монете");

      setStep("Создаю сессию…");
      const { session: created } = await withRetry(() =>
        api.optimizeStart({
          strategy_id: strategyId,
          symbols: usable,
          days,
          balance,
          use4h,
          max_iterations: Number(maxIterations),
        }),
      );
      setSession(created);

      setStep("Прогон исходной версии (#0)…");
      const baseline = await runReplay(usable);
      const reported = await withRetry(() => report(created.id, 0, baseline));
      setSession(reported.session);
      await runLoop(reported.session, usable);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Ошибка авто-улучшения");
    } finally {
      setRunning(false);
      setStep("");
    }
  }

  /** Pick up a session that was interrupted (closed tab, dropped connection). */
  async function resume(sessionId: number) {
    setError("");
    setAppliedNote("");
    stopRef.current = false;
    setRunning(true);
    try {
      setStep("Загружаю сессию…");
      const { session: loaded } = await withRetry(() => api.optimizeGet(sessionId));
      setSession(loaded);
      setStep("Проверяю историю…");
      const usable = await ensureHistory();
      if (!usable.length) throw new Error("Нет истории ни по одной монете");
      setResumable(null);
      await runLoop(loaded, usable);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Не удалось продолжить сессию");
    } finally {
      setRunning(false);
      setStep("");
    }
  }

  function stop() {
    stopRef.current = true;
    setStep("Останавливаю после текущего шага…");
  }

  async function apply() {
    if (!session?.best) return;
    setApplying(true);
    setError("");
    try {
      const res = await withRetry(() => api.optimizeApply(session.id, session.best!.iteration));
      setAppliedNote(res.note);
      setSession({ ...session, status: "applied", applied_iteration: session.best.iteration });
      onApplied(res.strategy);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Не удалось применить");
    } finally {
      setApplying(false);
    }
  }

  const baseline = session?.attempts.find((a) => a.iteration === 0) ?? null;
  const best = session?.best ?? null;
  const finished = Boolean(session) && !running && (session?.attempts.length ?? 0) > 1;
  const canApply = finished && best && best.iteration > 0 && session?.status !== "applied";
  const targetReached = Boolean(best?.target_met);

  return (
    <Card>
      <CardHeader
        title="Авто-улучшение с ИИ"
        description="ИИ смотрит на результат прогона, меняет 1–4 параметра входа и выхода, прогоняет снова — и так до цели или лимита итераций. Лучшая версия применяется в стратегию одной кнопкой."
        icon={<BrainCircuit size={16} />}
        action={
          <div className="flex items-center gap-2">
            <select
              value={maxIterations}
              onChange={(event) => setMaxIterations(event.target.value)}
              disabled={running}
              aria-label="Число итераций"
              className="h-10 w-36 rounded-lg border border-line bg-[#0b111b] px-3 text-sm text-slate-100 outline-none transition-colors focus:border-accent/70 focus:ring-2 focus:ring-accent/15 disabled:opacity-50"
            >
              {ITERATION_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
            {running ? (
              <Button variant="danger" icon={<OctagonX size={15} />} onClick={stop}>
                Остановить
              </Button>
            ) : (
              <Button variant="primary" icon={<Sparkles size={15} />} disabled={disabled || !symbols.length} onClick={() => void start()}>
                Улучшить с ИИ
              </Button>
            )}
          </div>
        }
      />

      <div className="space-y-4 px-5 py-4">
        <p className="text-[11px] leading-snug text-muted">
          Цель: чистый PnL &gt; 0, профит-фактор ≥ 1.2, не менее 20 сделок, просадка &lt; 25 %. Оценка = PnL % − ¼ × просадка; прогон с меньшим числом сделок всегда хуже.
          ИИ меняет только параметры из белого списка (вход, индикаторы, стоп/тейк) в заданных границах — размер позиции и саму логику он не трогает.
        </p>

        {resumable && !running ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-blue-400/25 bg-blue-400/10 px-3 py-2.5">
            <span className="text-[11px] leading-snug text-blue-200">
              Есть незавершённая сессия #{resumable.id} ({resumable.attempts} {resumable.attempts === 1 ? "прогон" : "прогона"}). Можно продолжить с того места, где она прервалась.
            </span>
            <Button size="sm" variant="secondary" icon={<RotateCcw size={13} />} onClick={() => void resume(resumable.id)}>
              Продолжить #{resumable.id}
            </Button>
          </div>
        ) : null}

        {running && step ? (
          <div className="flex items-center gap-3 rounded-lg border border-line bg-[#0b111b] px-3 py-2.5 text-sm text-slate-200">
            <span className="h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-accent border-t-transparent" />
            <span className="truncate">{step}</span>
          </div>
        ) : null}

        {error ? <Notice tone="danger">{error}</Notice> : null}
        {appliedNote ? <Notice tone="success">Применено в стратегию: {appliedNote}. Черновик можно вернуть в работу.</Notice> : null}

        {session && session.attempts.length ? (
          <div className="overflow-x-auto rounded-lg border border-line">
            <table className="w-full min-w-[760px] text-left text-xs">
              <thead className="bg-panel-2/50 text-[10px] uppercase tracking-wider text-muted">
                <tr>
                  <th className="px-4 py-2.5 font-medium">#</th>
                  <th className="px-4 py-2.5 font-medium">Изменения</th>
                  <th className="px-4 py-2.5 font-medium">Сделок</th>
                  <th className="px-4 py-2.5 font-medium">Прибыльных</th>
                  <th className="px-4 py-2.5 font-medium">PnL</th>
                  <th className="px-4 py-2.5 font-medium">PF</th>
                  <th className="px-4 py-2.5 font-medium">Просадка</th>
                  <th className="px-4 py-2.5 font-medium">Оценка</th>
                  <th className="px-4 py-2.5 font-medium" />
                </tr>
              </thead>
              <tbody className="divide-y divide-line/70">
                {session.attempts.map((a) => {
                  const isBest = a.iteration === session.best_iteration;
                  return (
                    <tr key={a.iteration} className={cn("hover:bg-white/[0.02]", isBest && "bg-accent/[0.06]")}>
                      <td className="px-4 py-2.5 font-medium text-slate-100">{a.iteration}</td>
                      <td className="max-w-[320px] px-4 py-2.5 text-slate-300">
                        {a.iteration === 0 ? (
                          <span className="text-muted">исходные параметры</span>
                        ) : (
                          <span className="block truncate" title={a.changes.map(changeText).join("\n")}>
                            {a.changes.map(changeText).join("; ")}
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-2.5 text-slate-300">{a.stats.trades}</td>
                      <td className="px-4 py-2.5 text-slate-300">{a.stats.trades ? `${a.stats.win_rate.toFixed(1)} %` : "—"}</td>
                      <td className={cn("px-4 py-2.5 font-medium", a.stats.net_pnl >= 0 ? "text-success" : "text-danger")}>{pct(a.stats.net_pnl_pct)}</td>
                      <td className="px-4 py-2.5 text-slate-300">{a.stats.profit_factor === null ? "—" : a.stats.profit_factor.toFixed(2)}</td>
                      <td className="px-4 py-2.5 text-slate-300">{a.stats.trades ? `−${a.stats.max_drawdown_pct.toFixed(1)} %` : "—"}</td>
                      <td className="px-4 py-2.5 font-medium text-slate-100">{a.score}</td>
                      <td className="px-4 py-2.5">
                        <div className="flex justify-end gap-1.5">
                          {a.target_met ? <Badge tone="success">цель</Badge> : null}
                          {isBest ? (
                            <Badge tone="info">
                              <Trophy size={10} /> лучшая
                            </Badge>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : null}

        {finished && baseline && best ? (
          <div className="rounded-lg border border-line bg-[#0b111b] p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm font-medium text-slate-100">
                {targetReached ? "Цель достигнута" : best.iteration === 0 ? "ИИ не нашёл варианта лучше исходного" : `Лучшая версия — итерация #${best.iteration}`}
              </p>
              {session?.status === "applied" ? <Badge tone="success">применена #{session.applied_iteration}</Badge> : null}
            </div>
            {best.iteration > 0 ? (
              <>
                <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-5">
                  <Compare label="Сделок" before={String(baseline.stats.trades)} after={String(best.stats.trades)} />
                  <Compare label="Прибыльных" before={`${baseline.stats.win_rate.toFixed(1)} %`} after={`${best.stats.win_rate.toFixed(1)} %`} />
                  <Compare label="Чистый PnL" before={pct(baseline.stats.net_pnl_pct)} after={pct(best.stats.net_pnl_pct)} better={best.stats.net_pnl_pct > baseline.stats.net_pnl_pct} />
                  <Compare
                    label="Профит-фактор"
                    before={baseline.stats.profit_factor === null ? "—" : baseline.stats.profit_factor.toFixed(2)}
                    after={best.stats.profit_factor === null ? "—" : best.stats.profit_factor.toFixed(2)}
                    better={(best.stats.profit_factor ?? 0) > (baseline.stats.profit_factor ?? 0)}
                  />
                  <Compare label="Просадка" before={`−${baseline.stats.max_drawdown_pct.toFixed(1)} %`} after={`−${best.stats.max_drawdown_pct.toFixed(1)} %`} better={best.stats.max_drawdown_pct < baseline.stats.max_drawdown_pct} />
                </div>
                <div className="mt-3">
                  <p className="text-[10px] uppercase tracking-wider text-muted">Что меняется</p>
                  <ul className="mt-1 space-y-1 text-xs text-slate-200">
                    {best.changes.map((c) => (
                      <li key={c.path} className="flex flex-wrap gap-x-2">
                        <span className="font-medium">{changeText(c)}</span>
                        {c.reason ? <span className="text-muted">— {c.reason}</span> : null}
                      </li>
                    ))}
                  </ul>
                </div>
                {best.rationale ? <p className="mt-3 text-xs leading-relaxed text-muted">ИИ: {best.rationale}</p> : null}
              </>
            ) : (
              <p className="mt-2 text-xs text-muted">
                Все предложенные варианты оказались хуже исходного. Настройкой параметров эту стратегию не спасти — её нужно переделать (другие условия входа), а не настраивать.
              </p>
            )}
            {canApply ? (
              <div className="mt-4 flex flex-wrap items-center gap-3">
                <Button variant="primary" icon={<CheckCircle2 size={15} />} loading={applying} onClick={() => void apply()}>
                  Применить лучшую версию в стратегию
                </Button>
                <span className="text-[11px] text-muted">
                  Параметры стратегии заменятся, предыдущая версия сохранится в истории (можно откатить). Боты с этой стратегией начнут торговать по-новому.
                </span>
              </div>
            ) : null}
            {finished && !targetReached && best.iteration > 0 ? (
              <p className="mt-3 text-[11px] text-muted">
                Прибыльности достичь не удалось, но лучшая версия лучше исходной на {formatUsd(((best.stats.net_pnl_pct - baseline.stats.net_pnl_pct) / 100) * balance)} по PnL за {days} дней.
                Можно применить её и запустить улучшение ещё раз — ИИ продолжит с новой точки.
              </p>
            ) : null}
          </div>
        ) : null}
      </div>
    </Card>
  );
}

function Compare({ label, before, after, better }: { label: string; before: string; after: string; better?: boolean }) {
  return (
    <div>
      <p className="text-[10px] uppercase tracking-wider text-muted">{label}</p>
      <p className="mt-0.5 text-xs text-slate-400">{before}</p>
      <p className={cn("text-sm font-semibold", better === undefined ? "text-slate-100" : better ? "text-success" : "text-danger")}>→ {after}</p>
    </div>
  );
}
