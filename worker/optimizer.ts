import { isAdaptiveEngine } from "./profiles";
import { groqChat, parseJsonObject } from "./ai";
import { applyChanges, TUNABLE, tunableList, validateChanges, type SuggestionChange } from "./lessons";
import type { Env, StrategyConfig } from "./types";
import type { BacktestReport } from "./backtest";

/**
 * Self-improving strategies.
 *
 * The loop is driven by the client, one step per request, because a single
 * worker invocation only has CPU for one 4-coin replay:
 *
 *   start → [client runs the baseline] → report(0)
 *        → propose → [client runs the proposed params] → report(1) → …
 *
 * Every attempt is scored the same way so the "best" version is well defined,
 * and the AI sees the whole history plus a code-written diagnosis before it
 * picks the next change. Only whitelisted parameters (TUNABLE) can move, each
 * inside its bounds, so the model can tune the strategy but not rewrite it.
 */

export interface OptimizeSettings {
  strategy_name: string;
  symbols: string[];
  days: number;
  balance: number;
  use4h: boolean;
  max_iterations: number;
  min_trades: number;
}

export interface OptimizeAttempt {
  iteration: number;
  rationale: string;
  changes: SuggestionChange[];
  params: StrategyConfig;
  stats: BacktestReport["stats"];
  per_symbol: Array<{ symbol: string; trades: number; win_rate: number; net_pnl_pct: number; max_drawdown_pct: number }>;
  exit_kinds: Record<"stop" | "target" | "indicator" | "end", number>;
  score: number;
  target_met: boolean;
  created_at: string;
}

export interface OptimizeSession {
  id: number;
  strategy_id: number;
  status: "running" | "done" | "stopped" | "applied";
  settings: OptimizeSettings;
  attempts: OptimizeAttempt[];
  best_iteration: number | null;
  applied_iteration: number | null;
  pending: { iteration: number; params: StrategyConfig; changes: SuggestionChange[]; rationale: string } | null;
  created_at: string;
  updated_at: string;
}

export const OPTIMIZE_DEFAULTS = { max_iterations: 8, min_trades: 20 };
export const OPTIMIZE_LIMITS = { max_iterations: 15, symbols: 20 };

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

const round = (v: number, d = 2) => Math.round(v * 10 ** d) / 10 ** d;

/**
 * One number to rank attempts by.
 *
 * A run with enough trades is judged on risk-adjusted result: net PnL in % of
 * the deposit minus a quarter of its drawdown (a smooth −10 % beats a jagged
 * −10 %). A run with too few trades to mean anything cannot be judged on PnL,
 * so it is scored below every real run: −100, plus a little for each trade it
 * did make and for a smaller loss, so "6 trades, −2 %" still beats "0 trades".
 */
export function scoreStats(stats: BacktestReport["stats"], minTrades: number): number {
  if (stats.trades < minTrades) {
    return round(-100 + 2 * stats.trades + stats.net_pnl_pct);
  }
  return round(stats.net_pnl_pct - 0.25 * stats.max_drawdown_pct);
}

export function targetMet(stats: BacktestReport["stats"], minTrades: number): boolean {
  return (
    stats.trades >= minTrades &&
    stats.net_pnl_pct > 0 &&
    (stats.profit_factor ?? 0) >= 1.2 &&
    stats.max_drawdown_pct < 25
  );
}

export function exitKinds(trades: Array<{ exit_kind: string }>): OptimizeAttempt["exit_kinds"] {
  const out = { stop: 0, target: 0, indicator: 0, end: 0 };
  for (const t of trades) {
    if (t.exit_kind in out) out[t.exit_kind as keyof typeof out] += 1;
  }
  return out;
}

export function compactPerSymbol(reports: Array<{ symbol: string; stats: BacktestReport["stats"] }>): OptimizeAttempt["per_symbol"] {
  return reports.map((r) => ({
    symbol: r.symbol,
    trades: r.stats.trades,
    win_rate: r.stats.win_rate,
    net_pnl_pct: r.stats.net_pnl_pct,
    max_drawdown_pct: r.stats.max_drawdown_pct,
  }));
}

// ---------------------------------------------------------------------------
// Diagnosis: what the numbers say, in words the model can act on
// ---------------------------------------------------------------------------

const fmtPct = (v: number) => `${v >= 0 ? "+" : ""}${v.toFixed(1)} %`;

export function diagnose(attempt: OptimizeAttempt, settings: OptimizeSettings): string[] {
  const out: string[] = [];
  const s = attempt.stats;
  if (!s.trades) {
    out.push("Сделок нет вообще: условия входа невыполнимы или противоречат друг другу. Смягчи вход (entry.minScore ↓, entry.requireAll = 0) или ослабь пороги индикаторов.");
    return out;
  }
  const perDay = s.trades / Math.max(1, settings.days);
  const requireAll = !!attempt.params.entry?.requireAll;
  const minScore = Number(attempt.params.entry?.minScore ?? 0);
  if (perDay > 2) {
    out.push(
      `Очень много входов: ${perDay.toFixed(1)} в день. Условия входа слишком мягкие — подними entry.minScore (сейчас ${minScore}; шаг 0.1 ≈ вдвое меньше сделок). entry.requireAll не включай: он оставляет лишь несколько сделок за весь период.`,
    );
  } else if (s.trades < settings.min_trades) {
    if (requireAll) {
      out.push(
        `Сделок всего ${s.trades}: entry.requireAll = 1 требует одновременного совпадения ВСЕХ условий, и minScore при этом игнорируется. Выключи requireAll (0) и вместо этого подними entry.minScore до 0.7–0.9.`,
      );
    } else {
      out.push(`Очень мало входов: ${s.trades} за ${settings.days} дней. Условия слишком жёсткие — снизь entry.minScore (сейчас ${minScore}) или ослабь пороги индикаторов.`);
    }
  }

  const k = attempt.exit_kinds;
  const share = (n: number) => Math.round((100 * n) / s.trades);
  const stopShare = share(k.stop);
  const targetShare = share(k.target);
  const indicatorShare = share(k.indicator);
  out.push(`Выходы: стоп ${stopShare} %, тейк ${targetShare} %, индикатор ${indicatorShare} %, конец периода ${share(k.end)} %. Средняя сделка ${s.avg_bars} ч.`);
  if (stopShare >= 55) {
    out.push("Стоп срабатывает чаще половины сделок — стоп слишком узкий для шума 1h: подними indicators.atr.slMult или ужесточи вход, чтобы не покупать в середине движения.");
  }
  if (indicatorShare >= 40) {
    out.push("Индикаторный выход закрывает много сделок и может резать прибыль: попробуй exit.emaCrossDown = 0 или подними indicators.rsi.exitAbove.");
  }

  const avgWin = s.avg_win_pct;
  const avgLoss = Math.abs(s.avg_loss_pct);
  if (avgWin > 0 && avgLoss > 0) {
    const breakeven = (avgLoss / (avgWin + avgLoss)) * 100;
    out.push(
      `Средний выигрыш ${fmtPct(avgWin)}, средний проигрыш −${avgLoss.toFixed(1)} % (фактический R:R ${(avgWin / avgLoss).toFixed(2)}); безубыточный винрейт ${breakeven.toFixed(0)} %, фактический ${s.win_rate.toFixed(1)} %.`,
    );
    if (s.win_rate < breakeven) {
      out.push(
        `Винрейт ниже безубыточного на ${(breakeven - s.win_rate).toFixed(0)} п.п. Варианты: indicators.atr.tpMult ↑ (цели дальше), indicators.atr.slMult ↓ (стоп ближе — но см. пункт про стоп), или строже вход, чтобы отсечь слабые сетапы.`,
      );
    }
  }
  if (s.max_drawdown_pct > 25) {
    out.push(`Просадка ${s.max_drawdown_pct.toFixed(0)} % — слишком большая: снизь risk.riskPerTradePct или risk.maxPositionQuotePct.`);
  }

  const bySymbol = attempt.per_symbol.filter((p) => p.trades > 0);
  if (bySymbol.length >= 2) {
    const best = bySymbol.reduce((x, y) => (y.net_pnl_pct > x.net_pnl_pct ? y : x));
    const worst = bySymbol.reduce((x, y) => (y.net_pnl_pct < x.net_pnl_pct ? y : x));
    const losers = bySymbol.filter((p) => p.net_pnl_pct < 0).length;
    out.push(
      `По монетам: лучшая ${best.symbol} (${fmtPct(best.net_pnl_pct)}), худшая ${worst.symbol} (${fmtPct(worst.net_pnl_pct)}); убыточны ${losers} из ${bySymbol.length}. ` +
        (losers === bySymbol.length ? "Минус на всех монетах — проблема в логике входа/выхода, а не в выборе монет." : ""),
    );
  }
  return out;
}

// ---------------------------------------------------------------------------
// The AI step
// ---------------------------------------------------------------------------

const SYSTEM_PROMPT = `Ты — квант-аналитик. Улучшаешь параметры спот-стратегии (только long, вход 1h, фильтр направления 4h, стоп и тейк по ATR) по итогам бэктеста на исторических часовых свечах.

Правила:
1. Меняй только параметры из списка; значения вне диапазона обрезаются. Булевы параметры: 1 = да, 0 = нет.
2. За одну итерацию — от 1 до 4 изменений, небольшими шагами: так видно, что именно сработало. Не ставь значения на границы диапазонов без явной причины. Изменения предлагаются относительно лучшей версии (её параметры — в списке выше).
3. Цель: чистый PnL > 0 %, профит-фактор ≥ 1.2, сделок не меньше минимума, просадка < 25 %. Винрейт сам по себе не цель: 30 % прибыльных при средней прибыли втрое больше среднего убытка — прибыльная стратегия; 60 % при убытке вдвое больше прибыли — убыточная.
4. Опирайся на диагностику: много сделок и низкий винрейт → ужесточить вход; стоп срабатывает чаще половины → шире стоп или строже вход; тейк достигается редко, а средний выигрыш мал → цель дальше или отключить индикаторный выход; мало сделок → смягчить условия.
5. Вход: entry.minScore — доля условий, которые должны совпасть (0.5 ≈ почти каждый час, 0.65 ≈ пара сделок в день, 0.8+ ≈ несколько в неделю). entry.requireAll = 1 требует ВСЕХ условий сразу и почти всегда даёт лишь несколько сделок за период — используй minScore 0.7–0.9 вместо requireAll.
6. Если три последние итерации не улучшили оценку — смени направление (вернись к параметрам лучшей версии и меняй другие параметры) либо заверши подбор: "stop": true.
7. Не подгоняй под историю: не предлагай комбинации, которые оставят меньше минимума сделок. Не повторяй наборы изменений, которые уже пробовали и они провалились.

Ответ — строго JSON:
{"analysis": "2–4 предложения: что показала последняя итерация и почему предлагаешь именно это", "changes": [{"path": "...", "to": число, "reason": "коротко"}], "stop": false}`;

/**
 * Parameters the optimizer may touch for this config: only what is switched on
 * and actually changes the replay. Position sizing (risk.*) is the user's
 * risk preference, not strategy edge — and scaling it scales PnL and drawdown
 * together, which would let the model "improve" the score by betting less.
 */
export function relevantTunables(config: StrategyConfig): Array<{ path: string; label: string; value: number; min: number; max: number; boolean: boolean }> {
  const ind = config.indicators;
  // AdaptiveTrend has its own parameter set; the classic indicator switches
  // are meaningless for it and must not be offered to the model.
  if (isAdaptiveEngine(config)) {
    return tunableList(config)
      .filter((t) => t.path.startsWith("indicators.adaptive."))
      .map((t) => ({ ...t, boolean: !!TUNABLE[t.path]?.boolean }));
  }
  const active: Record<string, boolean> = {
    ema: ind.ema.enabled,
    rsi: ind.rsi.enabled,
    macd: ind.macd.enabled,
    bb: ind.bb.enabled,
    volume: ind.volume.enabled,
    trend: ind.trend.enabled,
    atr: ind.atr.enabled,
  };
  return tunableList(config)
    .filter((t) => {
      if (t.path.startsWith("risk.") || t.path === "ai.minConfidence") return false; // not simulated / not edge
      if (ind.atr.enabled && (t.path === "exit.stopLossPct" || t.path === "exit.takeProfitPct")) return false; // ATR wins
      const m = t.path.match(/^indicators\.(\w+)\./);
      if (!m) return true;
      if (!active[m[1]]) return false;
      if (t.path === "indicators.atr.breakoutThreshold") return ind.atr.breakout;
      if (t.path === "indicators.volume.spikeThreshold") return ind.volume.spike;
      return true;
    })
    .map((t) => ({ ...t, boolean: !!TUNABLE[t.path]?.boolean }));
}

function describeIndicators(config: StrategyConfig): string {
  const i = config.indicators;
  if (isAdaptiveEngine(config)) {
    const a = i.adaptive;
    const parts = [
      `AdaptiveTrend: момент 4h за ${a.lookback} бар(а) > ${a.entryThreshold} %`,
      `трейлинг-стоп ${a.atrMult}×ATR(${a.atrPeriod}) 4h, без тейк-профита`,
    ];
    if (a.initialStopMult > 0) parts.push(`жёсткий стоп ${a.initialStopMult}×ATR`);
    if (a.rsDays > 0) parts.push(`отн. сила к BTC за ${a.rsDays} дн. ≥ ${a.rsMin}×`);
    if (a.regimeDays > 0) parts.push(a.btcGate === false ? "фильтры BTC отключены (эксперимент)" : `режим BTC ${a.regimeDays} дн. (бык > ${a.regimeBullPct} %, медведь < −${a.regimeBearPct} %, размер в медведе ×${a.bearSizeFactor})`);
    if (a.coinMomentumDays > 0) parts.push(`монета сама в плюсе за ${a.coinMomentumDays} дн.`);
    if (a.momentumExit !== 0) parts.push(`выход при моменте < ${a.momentumExit} %`);
    return parts.join("; ");
  }
  const parts: string[] = [];
  if (i.ema.enabled) parts.push(`EMA ${i.ema.fast}/${i.ema.slow}`);
  if (i.rsi.enabled) parts.push(`RSI ${i.rsi.period} (вход ${i.rsi.buyMin}–${i.rsi.buyMax}, выход > ${i.rsi.exitAbove})`);
  if (i.macd.enabled) parts.push(`MACD ${i.macd.fast}/${i.macd.slow}/${i.macd.signal}`);
  if (i.bb.enabled) parts.push(`Bollinger ${i.bb.period}×${i.bb.stdDev}σ`);
  if (i.volume.enabled) parts.push(`объём ≥ ×${i.volume.minRatio}${i.volume.spike ? `, всплеск ×${i.volume.spikeThreshold}` : ""}`);
  if (i.trend.enabled) parts.push(`тренд ${i.trend.periods.join("/")} порог ${i.trend.threshold}`);
  if (i.atr.enabled) parts.push(`ATR ${i.atr.period} (стоп ×${i.atr.slMult}, тейк ×${i.atr.tpMult}${i.atr.breakout ? `, пробой ×${i.atr.breakoutThreshold}` : ""})`);
  parts.push(`вход: ${config.entry.requireAll ? "все условия" : `совпадение ≥ ${Math.round(config.entry.minScore * 100)} %`}`);
  parts.push(`выход: ${config.exit.emaCrossDown ? "кросс EMA вниз" : "без индикаторного выхода"}`);
  return parts.join("; ");
}

function fmtChange(c: SuggestionChange): string {
  const spec = TUNABLE[c.path];
  if (spec?.boolean) return `${spec.label}: ${Number(c.from) ? "да" : "нет"} → ${Number(c.to) ? "да" : "нет"}`;
  return `${spec?.label ?? c.path}: ${c.from} → ${c.to}`;
}

function buildUserPrompt(session: OptimizeSession, current: OptimizeAttempt, tunables: ReturnType<typeof relevantTunables>): string {
  const st = session.settings;
  const lines: string[] = [];
  lines.push(`Стратегия: ${st.strategy_name}`);
  lines.push(`Индикаторы и правила: ${describeIndicators(current.params)}`);
  lines.push(
    `Бэктест: ${st.days} дней, ${st.symbols.length} монет (${st.symbols.join(", ")}), депозит ${st.balance} USDT, фильтр 4h ${st.use4h ? "включён" : "выключен"}, комиссия 0.1 % за сторону, без ИИ. Минимум сделок: ${st.min_trades}.`,
  );
  lines.push("");
  lines.push(`Текущие параметры лучшей версии (итерация ${current.iteration}):`);
  for (const t of tunables) {
    const value = t.boolean ? (t.value ? "1 (да)" : "0 (нет)") : String(t.value);
    lines.push(`- ${t.path} = ${value} — ${t.label} [${t.min}…${t.max}]`);
  }
  lines.push("");
  lines.push(`История попыток (оценка: если сделок ≥ ${st.min_trades} — PnL % − 0.25 × просадка %; если меньше — −100 + 2 × сделки + PnL %, т.е. всегда хуже любого полноценного прогона; чем выше, тем лучше):`);
  const attempts = session.attempts;
  attempts.forEach((a, idx) => {
    const s = a.stats;
    const head = a.iteration === 0 ? "исходная" : a.changes.map(fmtChange).join("; ");
    const best = a.iteration === session.best_iteration ? " ← лучшая" : "";
    const entry = `вход: minScore ${a.params.entry?.minScore}, все условия ${a.params.entry?.requireAll ? "да" : "нет"}`;
    lines.push(
      `#${a.iteration} (${head}; ${entry}): сделок ${s.trades}, прибыльных ${s.win_rate.toFixed(1)} %, PnL ${fmtPct(s.net_pnl_pct)}, PF ${s.profit_factor ?? "—"}, просадка ${s.max_drawdown_pct.toFixed(1)} %, ср. выигрыш ${fmtPct(s.avg_win_pct)}, ср. проигрыш ${s.avg_loss_pct.toFixed(1)} % → оценка ${a.score}${best}`,
    );
    // Only the two most recent thoughts: older ones cost tokens and add nothing.
    if (a.iteration > 0 && a.rationale && idx >= attempts.length - 2) lines.push(`   мысль ИИ: ${a.rationale.slice(0, 200)}`);
  });
  lines.push("");
  lines.push("Диагностика последней итерации:");
  for (const line of diagnose(session.attempts[session.attempts.length - 1], st)) lines.push(`- ${line}`);
  lines.push("");
  lines.push(`Предложи итерацию #${session.attempts.length}.`);
  return lines.join("\n");
}

export interface Proposal {
  iteration: number;
  params: StrategyConfig;
  changes: SuggestionChange[];
  rationale: string;
  stop: boolean;
}

/** Ask the model for the next parameter set, starting from the best attempt so far. */
export async function proposeNext(env: Env, session: OptimizeSession): Promise<Proposal> {
  const current = bestAttempt(session);
  if (!current) throw new Error("Сначала нужен исходный прогон (итерация 0)");
  const tunables = relevantTunables(current.params);
  const reply = await groqChat(
    env,
    [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: buildUserPrompt(session, current, tunables) },
    ],
    { json: true, temperature: 0.4, maxTokens: 1400 },
  );
  const parsed = parseJsonObject<{ analysis?: string; changes?: unknown; stop?: boolean }>(reply);
  if (!parsed) throw new Error("ИИ вернул нечитаемый ответ");
  const rationale = String(parsed.analysis || "").trim().slice(0, 600);
  const changes = validateChanges(current.params, parsed.changes)
    .filter((c) => !TUNABLE[c.path]?.options)
    .map((c) => ({ ...c, boolean: !!TUNABLE[c.path]?.boolean }));
  const stop = !!parsed.stop;
  if (!changes.length && !stop) {
    throw new Error(rationale ? `ИИ не предложил допустимых изменений: ${rationale.slice(0, 200)}` : "ИИ не предложил допустимых изменений");
  }
  return {
    iteration: session.attempts.length,
    params: applyChanges(current.params, changes),
    changes,
    rationale,
    stop,
  };
}

/** The highest-scoring attempt so far (recomputed from scores, never trusted from storage). */
export function bestAttempt(session: OptimizeSession): OptimizeAttempt | null {
  if (!session.attempts.length) return null;
  return session.attempts.reduce((x, y) => (y.score > x.score ? y : x));
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

const parse = <T>(text: unknown, fallback: T): T => {
  if (typeof text !== "string" || !text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
};

function rowToSession(row: any): OptimizeSession {
  return {
    id: row.id,
    strategy_id: row.strategy_id,
    status: ["running", "done", "stopped", "applied"].includes(row.status) ? row.status : "running",
    settings: parse<OptimizeSettings>(row.settings, {
      strategy_name: "",
      symbols: [],
      days: 90,
      balance: 1000,
      use4h: true,
      max_iterations: OPTIMIZE_DEFAULTS.max_iterations,
      min_trades: OPTIMIZE_DEFAULTS.min_trades,
    }),
    attempts: parse<OptimizeAttempt[]>(row.attempts, []),
    best_iteration: row.best_iteration ?? null,
    applied_iteration: row.applied_iteration ?? null,
    pending: parse(row.pending, null),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export async function createSession(env: Env, strategyId: number, settings: OptimizeSettings): Promise<OptimizeSession> {
  const row = await env.DB.prepare(
    "INSERT INTO backtest_optimizations (strategy_id, status, settings) VALUES (?, 'running', ?) RETURNING *",
  )
    .bind(strategyId, JSON.stringify(settings))
    .first<any>();
  return rowToSession(row);
}

export async function loadSession(env: Env, id: number): Promise<OptimizeSession | null> {
  const row = await env.DB.prepare("SELECT * FROM backtest_optimizations WHERE id = ?").bind(id).first<any>();
  return row ? rowToSession(row) : null;
}

export async function saveSession(env: Env, session: OptimizeSession): Promise<void> {
  await env.DB.prepare(
    "UPDATE backtest_optimizations SET status = ?, attempts = ?, best_iteration = ?, applied_iteration = ?, pending = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
  )
    .bind(
      session.status,
      JSON.stringify(session.attempts),
      session.best_iteration,
      session.applied_iteration,
      session.pending ? JSON.stringify(session.pending) : null,
      session.id,
    )
    .run();
}

export async function listSessions(env: Env, strategyId: number, limit = 10): Promise<
  Array<{ id: number; status: string; attempts: number; best_iteration: number | null; best_score: number | null; created_at: string; updated_at: string }>
> {
  const { results } = await env.DB.prepare(
    "SELECT id, status, attempts, best_iteration, created_at, updated_at FROM backtest_optimizations WHERE strategy_id = ? ORDER BY id DESC LIMIT ?",
  )
    .bind(strategyId, limit)
    .all<any>();
  return results.map((row) => {
    const attempts = parse<OptimizeAttempt[]>(row.attempts, []);
    const best = row.best_iteration !== null ? attempts.find((a) => a.iteration === row.best_iteration) : null;
    return {
      id: row.id,
      status: row.status,
      attempts: attempts.length,
      best_iteration: row.best_iteration ?? null,
      best_score: best ? best.score : null,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  });
}

/** What the client sees: attempts without their full params, plus the best one with params. */
export function publicSession(session: OptimizeSession) {
  const best = bestAttempt(session);
  return {
    ...session,
    pending: undefined,
    attempts: session.attempts.map(({ params: _params, ...rest }) => rest),
    best: best ? { ...best, changes: best.changes.map((c) => ({ ...c, boolean: !!TUNABLE[c.path]?.boolean })) } : null,
  };
}
