import { aiChat } from "./ai";
import { getSetting, logEvent, setSetting } from "./db";
import { fetchBalance, fetchCandles, fetchPrice, noteSubrequests } from "./exchanges";
import { evaluateEntry } from "./strategy";
import { aggregateCandles, ENTRY_TIMEFRAME, higherTrend, TREND_TIMEFRAME } from "./timeframes";
import type { Env, ExchangeAccount } from "./types";
import { mergeConfig } from "./types";
import {
  applyImprovementSwitch,
  rejectImprovement,
  rollbackSwitch,
  type ImprovementView,
  type SwitchEvaluationItem,
  type SwitchProgressItem,
} from "./improvements";
import { learningOverview } from "./learning";
import { formatGlmBudget, glmBudgetState } from "./glmBudget";
import { glmReviewStats, type GlmReviewStats } from "./glmReview";
import { shadowTradeStats } from "./shadow";
import { buildDailyReport } from "./dailyReport";
import { executionStats } from "./executionStats";
import type { ClosedTradeStats, MarketSlices, SliceStat } from "./learning";

export async function tgSend(
  env: Env,
  chatId: string | number,
  text: string,
  markup?: object,
): Promise<boolean> {
  try {
    await tgSendStrict(env, chatId, text, markup);
    return true;
  } catch {
    return false;
  }
}

/**
 * Same as tgSend, but a failed delivery throws with Telegram's own description
 * ("chat not found", "bot was blocked by the user", …). Notifications use this
 * so a dead chat id ends up in the event log instead of vanishing silently.
 */
export async function tgSendStrict(
  env: Env,
  chatId: string | number,
  text: string,
  markup?: object,
): Promise<void> {
  if (!env.TELEGRAM_BOT_TOKEN) throw new Error("TELEGRAM_BOT_TOKEN не задан");
  if (!chatId) throw new Error("chat_id пуст");
  noteSubrequests(1);
  const response = await fetch(
    `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: text.slice(0, 4000),
        parse_mode: "HTML",
        disable_web_page_preview: true,
        ...(markup ? { reply_markup: markup } : {}),
      }),
    },
  );
  if (response.ok) return;
  let detail = `HTTP ${response.status}`;
  try {
    const data = (await response.json()) as { description?: string; error_code?: number };
    if (data?.description) detail = `${data.error_code ?? response.status}: ${data.description}`;
  } catch {
    // non-JSON body — keep the status code
  }
  throw new Error(`Telegram ${detail}`);
}

export async function sendToAdmin(env: Env, text: string, markup?: object): Promise<void> {
  const chatId = await getSetting(env.DB, "admin_chat_id", "");
  if (!chatId) throw new Error("Чат не привязан: отправьте боту команду /start в Telegram");
  await tgSendStrict(env, chatId, text, markup);
}

/** Telegram card for an automatic improvement: applied automatically or awaiting a manual decision. */
export async function sendImprovementProposal(env: Env, improvement: ImprovementView): Promise<boolean> {
  const changesText = improvement.changes.length
    ? improvement.changes
        .slice(0, 5)
        .map(
          (change) =>
            `• ${escapeHtml(change.label)}: ${escapeHtml(String(change.from))} → <b>${escapeHtml(String(change.to))}</b>` +
            (change.reason ? ` — ${escapeHtml(change.reason).slice(0, 180)}` : ""),
        )
        .join("\n")
    : "—";
  const applied = improvement.status === "switched";
  let switchId: number | null = null;
  if (applied) {
    const row = await env.DB.prepare(
      "SELECT id FROM bot_strategy_switches WHERE improvement_id = ? AND source = 'auto_improvement' ORDER BY id DESC LIMIT 1",
    )
      .bind(improvement.id)
      .first<{ id: number }>();
    switchId = row?.id == null ? null : Number(row.id);
  }
  const header = applied
    ? `🧠 <b>Автоулучшение применено автоматически</b>`
    : `🧠 <b>Автоулучшение стратегии</b>`;
  const decisionNote = applied
    ? `Бот сразу переключён на улучшенную стратегию. Открытые позиции сохраняют свои правила выхода (exit_config). ` +
      `После ${10} закрытых сделок ИИ оценит результат: лучше — прежняя стратегия скроется, хуже — авто-откат.`
    : improvement.open_positions > 0
      ? `Открыто позиций: ${improvement.open_positions} — они продолжат торговаться по своим правилам выхода (exit_config).`
      : "Переключение произойдёт после вашего подтверждения.";
  const text =
    `${header}\n` +
    `Бот: <b>${escapeHtml(improvement.bot_name || `#${improvement.bot_id}`)}</b>\n` +
    `Стратегия: ${escapeHtml(improvement.source_strategy_name || `#${improvement.source_strategy_id}`)} → ` +
    `<b>${escapeHtml(improvement.clone_strategy_name || "улучшенная копия")}</b>\n` +
    `Закрыто с прошлого разбора: ${improvement.closed_since}, убыточных: ${improvement.losses_since}\n\n` +
    (improvement.summary ? `${escapeHtml(improvement.summary)}\n\n` : "") +
    `<b>Изменения параметров:</b>\n${changesText}\n\n` +
    `${decisionNote}`;
  const keyboard = applied
    ? switchId
      ? {
          inline_keyboard: [
            [{ text: "↩️ Вернуть прежнюю стратегию", callback_data: `impr:rollback:${switchId}` }],
          ],
        }
      : undefined
    : {
        inline_keyboard: [
          [
            { text: "✅ Переключить бота", callback_data: `impr:switch:${improvement.id}` },
            { text: "❌ Отклонить", callback_data: `impr:reject:${improvement.id}` },
          ],
        ],
      };
  try {
    await sendToAdmin(env, text, keyboard);
    return true;
  } catch (error) {
    await logEvent(
      env,
      "warning",
      `Telegram: не удалось отправить предложение автоулучшения #${improvement.id} (${error instanceof Error ? error.message : error})`,
      improvement.bot_id,
    );
    return false;
  }
}

function gateForecastText(gate: unknown): string {
  const g = gate as any;
  if (!g) return "бэктест не выполнялся";
  if (g.lessons_only) return "числовые параметры не менялись → проверка только по урокам и сделкам испытания";
  const periods = g.periods;
  if (periods?.A?.candidate && periods?.B?.candidate) {
    const part = (period: any) =>
      `PF ${Number(period.before?.profit_factor ?? 0).toFixed(2)}→${Number(period.candidate?.profit_factor ?? 0).toFixed(2)}, ` +
      `net ${Number(period.before?.net_pnl ?? 0).toFixed(1)}→${Number(period.candidate?.net_pnl ?? 0).toFixed(1)}`;
    const stress = g.stress?.candidate
      ? `, стресс комиссий net ${Number(g.stress.candidate.net_pnl ?? 0).toFixed(1)} / PF ${Number(g.stress.candidate.profit_factor ?? 0).toFixed(2)}`
      : "";
    return (
      `бэктест A/B (${Array.isArray(g.symbols) ? g.symbols.length : 0} монет, ${Number(g.thresholds?.days ?? 90)} дн.): ` +
      `A ${part(periods.A)}; B ${part(periods.B)}${stress}`
    );
  }
  return String(g.reason || "нет данных бэктеста").slice(0, 500);
}

/** Aligned «до / после» table for Telegram (HTML <pre> is monospace). */
export function formatBeforeAfterTable(before: ClosedTradeStats, after: ClosedTradeStats): string {
  const signed = (n: number, digits = 2) => `${n >= 0 ? "+" : ""}${n.toFixed(digits)}`;
  const line = (label: string, a: string, b: string, delta: string) =>
    `${label.padEnd(14)} ${a.padStart(8)} ${b.padStart(8)} ${delta.padStart(8)}`;
  const lines = [
    line("метрика", "до", "после", "Δ"),
    line("Сделок", String(before.count), String(after.count), signed(after.count - before.count, 0)),
    line("Net USDT", before.total.toFixed(2), after.total.toFixed(2), signed(after.total - before.total)),
    line("WinRate %", before.win_rate_pct.toFixed(1), after.win_rate_pct.toFixed(1), signed(after.win_rate_pct - before.win_rate_pct, 1)),
    line("PF", before.profit_factor.toFixed(2), after.profit_factor.toFixed(2), signed(after.profit_factor - before.profit_factor)),
    line("Средняя", before.avg.toFixed(2), after.avg.toFixed(2), signed(after.avg - before.avg)),
    line("Max DD %", before.max_drawdown_pct.toFixed(1), after.max_drawdown_pct.toFixed(1), signed(after.max_drawdown_pct - before.max_drawdown_pct, 1)),
    line("Худш. серия", String(before.max_losing_streak), String(after.max_losing_streak), signed(after.max_losing_streak - before.max_losing_streak, 0)),
    line("Комиссии", before.fees.toFixed(2), after.fees.toFixed(2), signed(after.fees - before.fees)),
  ];
  return `<pre>${lines.join("\n")}</pre>`;
}

/** Weakest actionable slices of the old strategy (enough trades to trust). */
export function formatWeakSlices(slices: MarketSlices | undefined, limit = 3): string {
  if (!slices) return "";
  const dims: Array<[string, SliceStat[]]> = [
    ["Время выхода", slices.by_exit_hour_msk],
    ["Удержание", slices.by_holding],
    ["Причина выхода", slices.by_exit_reason],
    ["Монета", slices.by_symbol],
    ["Режим BTC", slices.by_btc_regime],
    ["Тренд 4h", slices.by_trend4h],
  ];
  const rows = dims
    .flatMap(([label, list]) => list.filter((s) => s.actionable).map((s) => ({ label, ...s })))
    .sort((a, b) => a.net - b.net)
    .slice(0, limit);
  if (!rows.length) {
    return `Срезов с выборкой ≥ ${slices.min_slice_trades} сделок пока нет — выводы по условиям рынка не делаются.`;
  }
  return rows
    .map(
      (s) =>
        `• ${escapeHtml(s.label)} «${escapeHtml(s.key)}»: ${s.trades} сделок, net ${s.net.toFixed(2)}, ` +
        `WR ${s.win_rate_pct.toFixed(1)}%, PF ${s.profit_factor.toFixed(2)}`,
    )
    .join("\n");
}

function trialResultMarkup(improvementId: number | null, text: string): string {
  return (
    `<b>Критерий подтверждения (объявлен заранее):</b>\n` +
    `${escapeHtml(text)}\n` +
    `Минимум 10 закрытых сделок (или срок 14 дней): net > 0, средняя сделка лучше прежней, ` +
    `PF ≥ 1.0 и не хуже прежнего, просадка и худшая серия убытков не хуже. ` +
    `Если условия не выполнены — автоматический откат на прежнюю стратегию.` +
    (improvementId ? "" : "")
  );
}

/** Telegram card when an automatic trial starts on the improved clone. */
export async function sendLearningTrialStarted(env: Env, improvement: ImprovementView): Promise<boolean> {
  const switchRow = await env.DB.prepare(
    "SELECT id FROM bot_strategy_switches WHERE improvement_id = ? AND source = 'auto_improvement' ORDER BY id DESC LIMIT 1",
  )
    .bind(improvement.id)
    .first<{ id: number }>();
  const switchId = switchRow?.id == null ? null : Number(switchRow.id);
  const changesText = improvement.changes.length
    ? improvement.changes
        .slice(0, 6)
        .map(
          (change) =>
            `• ${escapeHtml(change.label)}: ${escapeHtml(String(change.from))} → <b>${escapeHtml(String(change.to))}</b>` +
            (change.reason ? ` — ${escapeHtml(change.reason).slice(0, 160)}` : ""),
        )
        .join("\n")
    : `— только уроки ИИ${improvement.lesson_ids.length ? ` (${improvement.lesson_ids.length} шт.)` : ""}`;
  const decision = improvement.provider === "routerai" || !improvement.provider ? "GLM-5.3 (RouterAI)" : String(improvement.provider);
  const text =
    `🧪 <b>Старт испытания улучшения</b>\n` +
    `Бот: <b>${escapeHtml(improvement.bot_name || `#${improvement.bot_id}`)}</b>\n` +
    `Стратегия: ${escapeHtml(improvement.source_strategy_name || `#${improvement.source_strategy_id}`)} → ` +
    `<b>${escapeHtml(improvement.clone_strategy_name || "улучшенная копия")}</b>\n` +
    `Кто решил: <b>${escapeHtml(decision)}</b> — финальное решение по улучшению; Groq только предлагает и одобряет живые входы\n` +
    `Закрыто с прошлого разбора: ${improvement.closed_since}, убыточных: ${improvement.losses_since}\n\n` +
    `<b>Что изменено:</b>\n${changesText}\n\n` +
    `<b>Зачем:</b> ${escapeHtml((improvement.summary || "улучшение параметров по фактам закрытых сделок").slice(0, 900))}\n\n` +
    `<b>Как повлияет:</b> ${escapeHtml(gateForecastText(improvement.gate))}\n` +
    `Ожидание: выше качество входов и меньше убыточных серий; решение подтверждается или откатывается на испытании.\n\n` +
    `<b>Полезная информация:</b> уроков принято ${improvement.lesson_ids.length}; ` +
    `критерий отката — ${escapeHtml(improvement.trial_until ? `до ${improvement.trial_until} UTC` : "срок 14 дней")}, ` +
    `минимум 10 закрытых сделок.\n\n` +
    trialResultMarkup(improvement.id, improvement.trial_until ? `до ${improvement.trial_until} UTC` : "срок 14 дней") +
    (switchId ? `\n\nИспытание №${switchId} можно отменить кнопкой ниже.` : "");
  try {
    await sendToAdmin(
      env,
      text,
      switchId
        ? {
            inline_keyboard: [[{ text: "↩️ Отменить сейчас (откат)", callback_data: `impr:rollback:${switchId}` }]],
          }
        : undefined,
    );
    return true;
  } catch (error) {
    await logEvent(
      env,
      "warning",
      `Telegram: не удалось отправить старт испытания #${improvement.id} (${error instanceof Error ? error.message : error})`,
      improvement.bot_id,
    );
    return false;
  }
}

/** Telegram card with an intermediate trial status (task delivered once). */
export async function sendLearningProgress(env: Env, item: SwitchProgressItem): Promise<boolean> {
  const text =
    `⏳ <b>Промежуточный статус испытания</b>\n` +
    `Бот: <b>${escapeHtml(item.bot_name)}</b>` +
    (item.improvement_id ? ` · улучшение #${item.improvement_id}` : "") +
    `\nЗакрыто сделок: <b>${item.after.count}/${item.min_trades}</b>\n` +
    `\n<b>До / сейчас:</b>\n${formatBeforeAfterTable(item.before, item.after)}\n` +
    (item.trial_until ? `\nСрок испытания до: ${item.trial_until} UTC` : "") +
    `\n\nОценка — после ${item.min_trades} закрытых сделок или по истечении срока; решение примет детерминированный код.`;
  try {
    await sendToAdmin(env, text);
    return true;
  } catch (error) {
    await logEvent(
      env,
      "warning",
      `Telegram: не удалось отправить промежуточный статус #${item.switch_id} (${error instanceof Error ? error.message : error})`,
      null,
    );
    return false;
  }
}

/** Final Telegram card: trial confirmed / rolled back automatically. */
export async function sendLearningTrialResult(env: Env, item: SwitchEvaluationItem): Promise<boolean> {
  const kept = item.verdict === "kept";
  const checks = item.criteria?.checks?.length
    ? item.criteria.checks
        .map((check: { name: string; ok: boolean; detail: string }) => `${check.ok ? "✅" : "❌"} ${escapeHtml(check.name)}: ${escapeHtml(check.detail)}`)
        .join("\n")
    : "";
  const text =
    (kept
      ? `✅ <b>Автоулучшение подтверждено окончательно</b>\n`
      : `↩️ <b>Автоулучшение не подтвердилось — выполнен авто-откат</b>\n`) +
    `Бот: <b>${escapeHtml(item.bot_name)}</b>` +
    (item.improvement_id ? ` · улучшение #${item.improvement_id}` : "") +
    `\nПрежняя стратегия: #${item.source_strategy_id}; улучшенная: #${item.clone_strategy_id}\n\n` +
    `<b>Отчёт «до / после»:</b>\n${formatBeforeAfterTable(item.before, item.after)}\n\n` +
    (item.before_slices
      ? `<b>Слабые места прежней стратегии (срезы ≥ ${item.before_slices.min_slice_trades} сделок):</b>\n` +
        `${formatWeakSlices(item.before_slices)}\n\n`
      : "") +
    `<b>Факты испытания:</b>\n${escapeHtml(item.reason)}\n\n` +
    (checks ? `<b>Проверка критериев:</b>\n${checks}\n\n` : "") +
    (kept
      ? `Прежняя стратегия скрыта в архив; улучшенная оставлена в работе.`
      : `Выполнен автоматический откат: бот возвращён на прежнюю стратегию, улучшенная копия скрыта в архив.`);
  try {
    await sendToAdmin(env, text);
    if (item.improvement_id) {
      await env.DB.prepare(
        "UPDATE strategy_improvements SET notified_result_at = CURRENT_TIMESTAMP WHERE id = ?",
      )
        .bind(item.improvement_id)
        .run()
        .catch(() => undefined);
    }
    return true;
  } catch (error) {
    await logEvent(
      env,
      "warning",
      `Telegram: не удалось отправить итог испытания #${item.switch_id} (${error instanceof Error ? error.message : error})`,
      null,
    );
    return false;
  }
}

async function learningText(env: Env): Promise<string> {
  const overview = await learningOverview(env, { limit: 10 });
  const statusLine = Object.entries(overview.summary || {})
    .map(([status, count]) => `${status}: ${count}`)
    .join(", ");
  const activeLessons = overview.lessons.filter((lesson) => lesson.status === "active");
  const lessonsText = activeLessons.length
    ? activeLessons
        .slice(0, 6)
        .map((lesson) => {
          const impact = lesson.impact
            ? ` — заблокировано ${lesson.impact.blocked}, предотвращено убытков ${lesson.impact.prevented_loss}, упущено прибыли ${lesson.impact.missed_profit}`
            : "";
          return `• #${lesson.id}${lesson.strategy_id ? ` (стр. #${lesson.strategy_id})` : ""} ${escapeHtml(lesson.text.slice(0, 160))}${impact}`;
        })
        .join("\n")
    : "— активных уроков нет";
  const improvementsText = overview.improvements.length
    ? overview.improvements
        .slice(0, 6)
        .map((item: any) => {
          const evaluation = item.evaluation?.reason ? ` — ${escapeHtml(String(item.evaluation.reason).slice(0, 160))}` : "";
          return `• #${item.id} бот #${item.bot_id}: ${escapeHtml(item.status)}${evaluation}`;
        })
        .join("\n")
    : "— пока нет";
  const journalText = overview.journal.length
    ? overview.journal
        .slice(0, 6)
        .map((row) => `• ${row.created_at} ${escapeHtml(row.kind)}: ${escapeHtml(row.title.slice(0, 140))}`)
        .join("\n")
    : "— журнал пуст";
  return (
    `🧠 <b>Обучение и самоулучшение</b>\n` +
    `Улучшения: ${escapeHtml(statusLine || "нет данных")}\n\n` +
    `<b>Активные уроки (${activeLessons.length}):</b>\n${lessonsText}\n\n` +
    `<b>Последние улучшения:</b>\n${improvementsText}\n\n` +
    `<b>Журнал обучения:</b>\n${journalText}`
  );
}

async function glmText(env: Env): Promise<string> {
  const budget = await glmBudgetState(env).catch(() => null);
  const stats = await glmReviewStats(env).catch(() => null);
  const fmt = (v: number | null) => (v == null ? "—" : `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`);
  const lines = [
    "🤖 <b>GLM-5.3</b>",
    budget ? escapeHtml(formatGlmBudget(budget)) : "Счётчик недоступен",
    budget && budget.blocked
      ? `🛑 ${escapeHtml(budget.blocked_reason || "GLM-проверки остановлены, пополните RouterAI")}`
      : budget && budget.low
        ? `⚠️ Запросов GLM осталось мало: разборы сигналов ${budget.signal_reviews_remaining}, улучшения ${budget.improvements_remaining}.`
        : null,
  ].filter(Boolean);
  if (stats) {
    lines.push(
      "",
      `<b>Спорные сигналы (всего ${stats.total}, оценено ${stats.evaluated}):</b>`,
      `Одобрил бы: ${stats.approved} · 1ч ${fmt(stats.approved_avg_1h)} · 4ч ${fmt(stats.approved_avg_4h)} · 24ч ${fmt(stats.approved_avg_24h)}`,
      `Отклонил бы: ${stats.held} · 1ч ${fmt(stats.held_avg_1h)} · 4ч ${fmt(stats.held_avg_4h)} · 24ч ${fmt(stats.held_avg_24h)}`,
      `Упущенная прибыль (отклонил): ср. ${fmt(stats.held_missed_profit_avg)} · макс. ${fmt(stats.held_missed_profit_max)} · избежал просадки ${fmt(stats.held_avoided_loss_avg)}`,
      `Упущенная прибыль (одобрил, но не вошли): ср. ${fmt(stats.approved_missed_profit_avg)} · макс. ${fmt(stats.approved_missed_profit_max)}`,
      `Гипотетический вход со стопом/тейком: ср. ${fmt(stats.hypothetical_avg_pct)} · TP первым ${stats.tp_first} / SL первым ${stats.sl_first} / без касания ${stats.neither} / оба ${stats.both}`,
    );
  }
  return lines.join("\n");
}

export async function sendGlmReviewReport(
  env: Env,
  summary: {
    collected: number;
    reviewed: number;
    evaluated: number;
    requests: number;
    skipped_budget: number;
    failed: number;
    stats: GlmReviewStats;
  },
): Promise<boolean> {
  if (!summary.reviewed && !summary.evaluated) return false;
  try {
    const fmt = (v: number | null) => (v == null ? "—" : `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`);
    const budget = await glmBudgetState(env).catch(() => null);
    const text =
      `🤖 <b>GLM: фоновый разбор спорных сигналов (пакетами 5–10)</b>\n` +
      `Новых к разбору: ${summary.collected}, GLM проверил: ${summary.reviewed} (запросов: ${summary.requests}), оценено по цене: ${summary.evaluated}` +
      (summary.skipped_budget ? `, отложено из-за лимита: ${summary.skipped_budget}` : "") +
      `\n\n<b>Итоги (${summary.stats.total}, оценено ${summary.stats.evaluated}):</b>\n` +
      `Одобрил бы (${summary.stats.approved}): 1ч ${fmt(summary.stats.approved_avg_1h)}, 4ч ${fmt(summary.stats.approved_avg_4h)}, 24ч ${fmt(summary.stats.approved_avg_24h)}\n` +
      `Отклонил бы (${summary.stats.held}): 1ч ${fmt(summary.stats.held_avg_1h)}, 4ч ${fmt(summary.stats.held_avg_4h)}, 24ч ${fmt(summary.stats.held_avg_24h)}\n` +
      `Упущенная прибыль (GLM отклонил): ср. ${fmt(summary.stats.held_missed_profit_avg)}, макс. ${fmt(summary.stats.held_missed_profit_max)}, избежал просадки ${fmt(summary.stats.held_avoided_loss_avg)}\n` +
      `Упущенная прибыль (GLM одобрил, но не вошли): ср. ${fmt(summary.stats.approved_missed_profit_avg)}, макс. ${fmt(summary.stats.approved_missed_profit_max)}\n` +
      `Гипотетический вход (стоп/тейк): ср. ${fmt(summary.stats.hypothetical_avg_pct)} · TP первым ${summary.stats.tp_first} / SL первым ${summary.stats.sl_first} / без касания ${summary.stats.neither} / оба ${summary.stats.both}` +
      (budget ? `\n\n${escapeHtml(formatGlmBudget(budget))}` : "");
    await sendToAdmin(env, text);
    return true;
  } catch {
    return false;
  }
}

async function answerCallback(env: Env, id: string, text: string): Promise<void> {
  if (!env.TELEGRAM_BOT_TOKEN) return;
  try {
    await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/answerCallbackQuery`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ callback_query_id: id, text: text.slice(0, 200) }),
    });
  } catch {
    // ignore
  }
}

const mainKeyboard = {
  inline_keyboard: [
    [
      { text: "📊 Статус", callback_data: "status" },
      { text: "💼 Позиции", callback_data: "positions" },
    ],
    [
      { text: "🤖 Боты", callback_data: "bots" },
      { text: "📈 Сделки", callback_data: "trades" },
    ],
    [
      { text: "🧠 Обучение", callback_data: "learning" },
    ],
    [
      { text: "▶️ Запустить всех", callback_data: "start_all" },
      { text: "⏹ Остановить всех", callback_data: "stop_all" },
    ],
    [
      { text: "🛑 Kill switch", callback_data: "kill" },
      { text: "✅ Включить торговлю", callback_data: "resume" },
    ],
  ],
};

export async function handleUpdate(env: Env, update: any): Promise<void> {
  if (update.message?.text) {
    const chatId = String(update.message.chat.id);
    await handleCommand(env, chatId, String(update.message.text).trim());
    return;
  }
  if (update.callback_query) {
    const cb = update.callback_query;
    const chatId = String(cb.message?.chat?.id ?? "");
    const data = String(cb.data || "");
    if (data.startsWith("impr:")) {
      await handleImprovementCallback(env, chatId, data, cb.id);
      return;
    }
    await answerCallback(env, cb.id, "Готово");
    await handleCallback(env, chatId, data);
  }
}

async function handleImprovementCallback(
  env: Env,
  chatId: string,
  data: string,
  callbackId: string,
): Promise<void> {
  const match = data.match(/^impr:(switch|reject|rollback):(\d+)$/);
  if (!match) {
    await answerCallback(env, callbackId, "Неизвестная команда");
    return;
  }
  const action = match[1];
  const id = Number(match[2]);
  try {
    if (action === "switch") {
      const { switch: switched } = await applyImprovementSwitch(env, id);
      await answerCallback(env, callbackId, "Бот переключён");
      await tgSend(
        env,
        chatId,
        `✅ Бот «${escapeHtml(switched.bot_name || String(switched.bot_id))}» переключён на улучшенную стратегию ` +
          `«${escapeHtml(switched.to_strategy_name || `#${switched.to_strategy_id}`)}». Прежняя стратегия сохранена.\n\n` +
          `Если понадобится — вернуть можно одной кнопкой ниже.`,
        {
          inline_keyboard: [
            [{ text: "↩️ Вернуть прежнюю стратегию", callback_data: `impr:rollback:${switched.id}` }],
          ],
        },
      );
      return;
    }
    if (action === "reject") {
      const rejected = await rejectImprovement(env, id);
      await answerCallback(env, callbackId, "Отклонено");
      await tgSend(
        env,
        chatId,
        `❌ Предложение автоулучшения для бота «${escapeHtml(rejected.bot_name || String(rejected.bot_id))}» отклонено.`,
      );
      return;
    }
    const { switch: rolledBack } = await rollbackSwitch(env, id);
    await answerCallback(env, callbackId, "Стратегия возвращена");
    await tgSend(
      env,
      chatId,
      `↩️ Бот «${escapeHtml(rolledBack.bot_name || String(rolledBack.bot_id))}» возвращён на прежнюю стратегию ` +
        `«${escapeHtml(rolledBack.to_strategy_name || `#${rolledBack.to_strategy_id}`)}».`,
    );
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    await answerCallback(env, callbackId, "Не получилось");
    await tgSend(env, chatId, `⚠️ ${escapeHtml(message)}`);
  }
}

async function handleCallback(env: Env, chatId: string, data: string): Promise<void> {
  if (data === "status") return tgSend(env, chatId, await statusText(env), mainKeyboard);
  if (data === "positions") return tgSend(env, chatId, await positionsText(env));
  if (data === "trades") return tgSend(env, chatId, await tradesText(env));
  if (data === "bots") return tgSend(env, chatId, await botsText(env), mainKeyboard);
  if (data === "learning") return tgSend(env, chatId, await learningText(env), mainKeyboard);
  if (data === "start_all") {
    await env.DB.prepare("UPDATE bots SET status = 'running', updated_at = CURRENT_TIMESTAMP").run();
    await setSetting(env.DB, "trading_enabled", "1");
    return tgSend(env, chatId, "▶️ Все боты запущены, торговля включена.", mainKeyboard);
  }
  if (data === "stop_all") {
    await env.DB.prepare("UPDATE bots SET status = 'stopped', updated_at = CURRENT_TIMESTAMP").run();
    return tgSend(env, chatId, "⏹ Все боты остановлены.", mainKeyboard);
  }
  if (data === "kill") {
    await setSetting(env.DB, "trading_enabled", "0");
    await env.DB.prepare("UPDATE bots SET status = 'stopped', updated_at = CURRENT_TIMESTAMP").run();
    await logEvent(env, "warning", "Kill switch activated from Telegram");
    return tgSend(env, chatId, "🛑 Kill switch: торговля выключена, боты остановлены.", mainKeyboard);
  }
  if (data === "resume") {
    await setSetting(env.DB, "trading_enabled", "1");
    return tgSend(env, chatId, "✅ Торговля включена.", mainKeyboard);
  }
}

async function handleCommand(env: Env, chatId: string, text: string): Promise<void> {
  const [rawCommand, ...rest] = text.split(/\s+/);
  const command = rawCommand.toLowerCase().replace(/@.*$/, "");
  const argument = rest.join(" ").trim();

  if (command === "/start" || command === "/menu" || command === "/help") {
    await setSetting(env.DB, "admin_chat_id", chatId);
    const help =
      "👋 <b>Spot Trader AI</b> — спотовый торговый бот.\n\n" +
      "Команды:\n" +
      "/status — состояние системы\n" +
      "/bots — список ботов\n" +
      "/start_bot &lt;id&gt; — запустить бота\n" +
      "/stop_bot &lt;id&gt; — остановить бота\n" +
      "/positions — открытые позиции\n" +
      "/fix_take_profit — установить TP для позиций без него\n" +
      "/trades — последние сделки\n" +
      "/signal &lt;текст&gt; — разобрать сигнал\n" +
      "/ask &lt;вопрос&gt; — ИИ-аналитик\n" +
      "/learning — обучение: уроки, улучшения, журнал\n" +
      "/glm — остаток запросов GLM и спорные сигналы\n" +
      "/daily — ежедневная сводка мониторинга\n" +
      "/kill — выключить торговлю\n" +
      "/resume — включить торговлю\n\n" +
      "Этот чат привязан для уведомлений.";
    return tgSend(env, chatId, help, mainKeyboard);
  }

  if (command === "/status") return tgSend(env, chatId, await statusText(env), mainKeyboard);
  if (command === "/bots") return tgSend(env, chatId, await botsText(env), mainKeyboard);
  if (command === "/positions") return tgSend(env, chatId, await positionsText(env));
  if (command === "/fix_take_profit") return tgSend(env, chatId, await fixTakeProfitText(env));
  if (command === "/trades") return tgSend(env, chatId, await tradesText(env));
  if (command === "/learning") return tgSend(env, chatId, await learningText(env), mainKeyboard);
  if (command === "/glm") return tgSend(env, chatId, await glmText(env), mainKeyboard);
  if (command === "/daily") return tgSend(env, chatId, (await buildDailyReport(env)).text, mainKeyboard);

  if (command === "/start_bot" || command === "/stop_bot") {
    const running = command === "/start_bot";
    if (!argument || argument === "all") {
      await env.DB.prepare(
        "UPDATE bots SET status = ?, updated_at = CURRENT_TIMESTAMP",
      )
        .bind(running ? "running" : "stopped")
        .run();
      if (running) await setSetting(env.DB, "trading_enabled", "1");
      return tgSend(
        env,
        chatId,
        running ? "▶️ Все боты запущены." : "⏹ Все боты остановлены.",
        mainKeyboard,
      );
    }
    const id = Number(argument);
    const bot = await env.DB.prepare("SELECT id, name FROM bots WHERE id = ?").bind(id).first<any>();
    if (!bot) return tgSend(env, chatId, `Бот #${argument} не найден.`);
    await env.DB.prepare("UPDATE bots SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
      .bind(running ? "running" : "stopped", id)
      .run();
    if (running) await setSetting(env.DB, "trading_enabled", "1");
    return tgSend(
      env,
      chatId,
      running ? `▶️ Бот «${bot.name}» запущен.` : `⏹ Бот «${bot.name}» остановлен.`,
    );
  }

  if (command === "/kill") {
    await setSetting(env.DB, "trading_enabled", "0");
    await env.DB.prepare("UPDATE bots SET status = 'stopped', updated_at = CURRENT_TIMESTAMP").run();
    await logEvent(env, "warning", "Kill switch activated from Telegram");
    return tgSend(env, chatId, "🛑 Kill switch: торговля выключена.", mainKeyboard);
  }

  if (command === "/resume") {
    await setSetting(env.DB, "trading_enabled", "1");
    return tgSend(env, chatId, "✅ Торговля включена.", mainKeyboard);
  }

  if (command === "/signal") {
    if (!argument) return tgSend(env, chatId, "Использование: /signal BTC/USDT LONG ENTRY 67000 SL 66000 TP 69000");
    return tgSend(env, chatId, await signalText(env, argument));
  }

  if (command === "/ask") {
    if (!argument) return tgSend(env, chatId, "Использование: /ask <вопрос по рынку или стратегии>");
    try {
      const context = await contextText(env);
      const answer = await aiChat(env, argument, context);
      return tgSend(env, chatId, `🤖 ${escapeHtml(answer).slice(0, 3500)}`);
    } catch (error) {
      return tgSend(env, chatId, `Ошибка ИИ: ${escapeHtml(String(error))}`);
    }
  }

  return tgSend(env, chatId, "Неизвестная команда. Нажми /help", mainKeyboard);
}

async function statusText(env: Env): Promise<string> {
  const bots = await env.DB.prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN status='running' THEN 1 ELSE 0 END) AS running FROM bots").first<any>();
  const pos = await env.DB.prepare("SELECT COUNT(*) AS n FROM positions WHERE status='open' AND amount > 0").first<any>();
  const trades = await env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(pnl),0) AS pnl FROM trades").first<any>();
  const enabled = (await getSetting(env.DB, "trading_enabled", "1")) !== "0";
  const signals = await env.DB.prepare("SELECT COUNT(*) AS n FROM signals").first<any>();
  const glm = await glmBudgetState(env).catch(() => null);
  const shadow = await shadowTradeStats(env).catch(() => null);
  const exec = await executionStats(env).catch(() => null);
  const execLine = exec && (exec.live_entry_attempts > 0 || exec.live_tp_limit_attempts > 0 || exec.dry_entry_attempts > 0)
    ? `\nИсполнение: лимит-вход live ${exec.live_entry_fill_rate == null ? "—" : `${exec.live_entry_fill_rate}%`} (${exec.live_entry_attempts}), ` +
      `тейк-лимит live ${exec.live_tp_limit_fill_rate == null ? "—" : `${exec.live_tp_limit_fill_rate}%`} (${exec.live_tp_limit_attempts}), ` +
      `фолбэк в маркет: ${exec.live_tp_fallbacks}`
    : "";
  const shadowLine =
    shadow && shadow.total
      ? `\nТеневые сделки (отклонённые сигналы): закрыто ${shadow.closed}, открыто ${shadow.open}, ` +
        (shadow.winrate == null ? "WR —" : `WR ${shadow.winrate}%`) +
        (shadow.avg_pnl_pct == null ? "" : `, ср. ${shadow.avg_pnl_pct >= 0 ? "+" : ""}${shadow.avg_pnl_pct}%`) +
        (shadow.total_pnl_usdt == null ? "" : `, итог ${shadow.total_pnl_usdt >= 0 ? "+" : ""}${shadow.total_pnl_usdt} USDT на 100 USDT входа`) +
        ` (TP ${shadow.tp} / SL ${shadow.sl} / таймаут ${shadow.timeout})`
      : "";
  return (
    "📊 <b>Статус системы</b>\n" +
    `Торговля: ${enabled ? "✅ включена" : "🛑 выключена"}\n` +
    `Ботов: ${bots?.total ?? 0} (запущено: ${bots?.running ?? 0})\n` +
    `Открытых позиций: ${pos?.n ?? 0}\n` +
    `Сигналов: ${signals?.n ?? 0}\n` +
    `Сделок: ${trades?.n ?? 0}, PnL: ${Number(trades?.pnl ?? 0).toFixed(2)} USDT` +
    shadowLine +
    execLine +
    (glm ? `\n${escapeHtml(formatGlmBudget(glm))}` : "")
  );
}

async function botsText(env: Env): Promise<string> {
  const { results } = await env.DB.prepare("SELECT id, name, mode, status FROM bots WHERE archived_at IS NULL ORDER BY id").all<any>();
  if (!results.length) return "Ботов пока нет. Создай их в веб-интерфейсе.";
  const lines = results.map(
    (b) =>
      `${b.status === "running" ? "🟢" : "⚪️"} #${b.id} ${escapeHtml(b.name)} — ${b.mode}, ${b.status}`,
  );
  return `🤖 <b>Боты</b>\n${lines.join("\n")}\n\n/start_bot &lt;id&gt; · /stop_bot &lt;id&gt;`;
}

async function positionsText(env: Env): Promise<string> {
  const { results } = await env.DB.prepare(
    "SELECT symbol, amount, avg_price, stop_loss, take_profit FROM positions WHERE status='open' AND amount > 0 ORDER BY id DESC LIMIT 20",
  ).all<any>();
  if (!results.length) return "💼 Открытых позиций нет.";
  const lines = results.map(
    (p) =>
      `• <b>${escapeHtml(p.symbol)}</b>: ${Number(p.amount).toFixed(6)} @ ${Number(p.avg_price).toFixed(2)}` +
      (p.stop_loss ? `, SL ${Number(p.stop_loss).toFixed(2)}` : "") +
      (p.take_profit ? `, TP ${Number(p.take_profit).toFixed(2)}` : ""),
  );
  return `💼 <b>Позиции</b>\n${lines.join("\n")}`;
}

async function fixTakeProfitText(env: Env): Promise<string> {
  try {
    // Получаем все открытые позиции
    const positionsResult = await env.DB.prepare(
      "SELECT id, symbol, amount, avg_price, stop_loss, take_profit FROM positions WHERE status='open' AND amount > 0"
    ).all<any>();
    
    const totalPositions = positionsResult.results.length;
    const positionsWithoutTP = positionsResult.results.filter(p => !p.take_profit);
    
    if (!positionsWithoutTP.length) {
      return `✅ Все ${totalPositions} открытых позиций уже имеют take-profit!`;
    }
    
    let message = `🔧 Установка take-profit для ${positionsWithoutTP.length} позиций:\n\n`;
    
    // Устанавливаем take-profit для каждой позиции без него
    for (const pos of positionsWithoutTP) {
      // Рассчитываем простой take-profit на основе stop-loss
      const risk = pos.avg_price - pos.stop_loss;
      const target = pos.avg_price + risk * 3; // 3:1 Risk/Reward
      
      // Обновляем позицию
      await env.DB.prepare(
        "UPDATE positions SET take_profit = ? WHERE id = ?"
      ).bind(target, pos.id).run();
      
      message += `• <b>${escapeHtml(pos.symbol)}</b>: TP ${target.toFixed(2)} (риск ${risk.toFixed(2)})\n`;
    }
    
    message += `\n✅ Успешно установлено take-profit для ${positionsWithoutTP.length} позиций!`;
    return message;
    
  } catch (error) {
    console.error("Ошибка при установке take-profit:", error);
    return "❌ Ошибка при установке take-profit. Попробуйте позже.";
  }
}

async function tradesText(env: Env): Promise<string> {
  const { results } = await env.DB.prepare(
    "SELECT symbol, side, amount, price, pnl, mode, created_at FROM trades ORDER BY id DESC LIMIT 10",
  ).all<any>();
  if (!results.length) return "📈 Сделок пока нет.";
  const lines = results.map(
    (t) =>
      `${t.side === "buy" ? "🟢" : "🔴"} ${escapeHtml(t.symbol)} ${t.side} ${Number(t.amount).toFixed(6)} @ ${Number(t.price).toFixed(2)}` +
      (t.pnl !== null ? ` (PnL ${Number(t.pnl).toFixed(2)})` : "") +
      ` · ${t.mode || "dry"}`,
  );
  return `📈 <b>Последние сделки</b>\n${lines.join("\n")}`;
}

async function signalText(env: Env, raw: string): Promise<string> {
  const upper = raw.toUpperCase();
  const match = upper.match(/([A-Z0-9]{2,12})[\/\-]?(USDT|USDC|BUSD|BTC|ETH)/);
  const symbol = match ? `${match[1]}/${match[2]}` : "BTC/USDT";
  const side = /SHORT|SELL/.test(upper) ? "продажа" : "покупка";
  const entry = num(upper, /ENTRY\s*:?\s*([\d.]+)/) ?? num(upper, /@\s*([\d.]+)/);
  const stop = num(upper, /(?:SL|STOP)\s*:?\s*([\d.]+)/);
  const tp = num(upper, /(?:TP\d?|TARGET)\s*:?\s*([\d.]+)/);

  let analysis = "";
  try {
    const candles = await fetchCandles(env, "bybit", symbol, ENTRY_TIMEFRAME, 300);
    const config = mergeConfig({});
    const trend = candles.length >= 120 ? higherTrend(aggregateCandles(candles, TREND_TIMEFRAME)) : null;
    const evaluation = await evaluateEntry(symbol, candles, config, trend, env);
    analysis =
      "\n\n📐 Техническая картина:\n" +
      evaluation.reasons.map((r) => `• ${escapeHtml(r)}`).join("\n") +
      `\nЦена сейчас: ${candles[candles.length - 1].close}`;
  } catch {
    analysis = "\n\n(не удалось загрузить свечи для анализа)";
  }

  return (
    `📊 <b>Разбор сигнала</b>\n` +
    `Символ: <b>${escapeHtml(symbol)}</b>\n` +
    `Сторона: ${side}\n` +
    `Вход: ${entry ?? "—"}\n` +
    `Стоп: ${stop ?? "—"}\n` +
    `Тейк: ${tp ?? "—"}` +
    analysis
  );
}

async function contextText(env: Env): Promise<string> {
  const pos = await env.DB.prepare(
    "SELECT symbol, amount, avg_price, stop_loss, take_profit FROM positions WHERE status='open' AND amount > 0 LIMIT 20",
  ).all<any>();
  const trades = await env.DB.prepare(
    "SELECT symbol, side, price, pnl, created_at FROM trades ORDER BY id DESC LIMIT 10",
  ).all<any>();
  const bots = await env.DB.prepare("SELECT name, mode, status FROM bots").all<any>();
  const enabled = (await getSetting(env.DB, "trading_enabled", "1")) !== "0";
  return JSON.stringify({
    trading_enabled: enabled,
    bots: bots.results,
    open_positions: pos.results,
    recent_trades: trades.results,
  });
}

function num(text: string, pattern: RegExp): number | null {
  const match = text.match(pattern);
  return match ? Number(match[1]) : null;
}

export function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function formatSignalMessage(
  botName: string,
  symbol: string,
  signal: { side: string; entry: number; stop_loss: number | null; take_profit: number | null; confidence: number; reason: string },
  verdict?: { action: string; confidence: number; reason: string },
): string {
  return (
    `📡 <b>${escapeHtml(botName)}</b> · ${escapeHtml(symbol)}\n` +
    `Сигнал: <b>${signal.side === "buy" ? "покупка" : "продажа"}</b>\n` +
    `Цена: ${signal.entry.toFixed(4)}\n` +
    `Стоп: ${signal.stop_loss ? signal.stop_loss.toFixed(4) : "—"} · Тейк: ${signal.take_profit ? signal.take_profit.toFixed(4) : "—"}\n` +
    `Уверенность: ${(signal.confidence * 100).toFixed(0)}%\n` +
    `Причина: ${escapeHtml(signal.reason).slice(0, 300)}` +
    (verdict
      ? `\n\n🤖 ИИ: ${verdict.action} (${(verdict.confidence * 100).toFixed(0)}%) — ${escapeHtml(verdict.reason).slice(0, 250)}`
      : "")
  );
}
