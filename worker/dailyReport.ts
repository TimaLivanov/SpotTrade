import { getSetting, logEvent, setSetting } from "./db";
import { glmBudgetState } from "./glmBudget";
import { glmReviewStats } from "./glmReview";
import { shadowTradeStats } from "./shadow";
import type { Env } from "./types";

/**
 * Daily Telegram monitoring report (Stage 1, item 7).
 *
 * Built from D1 only: no exchange requests, no AI calls. The scheduled cron
 * (`0 18 * * *` UTC = 21:00 MSK) sends it once per day; the same builder is
 * exposed via /daily and POST /api/v1/monitor/daily/send for a manual test.
 */

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export interface DailyReportOptions {
  now?: number;
  /** Hours without a new entry before the bot is flagged (default 24). */
  idleHours?: number;
}

export interface DailyReportResult {
  text: string;
  anomalies: string[];
  bots: number;
  generated_at: string;
}

function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function dbUtcMs(value: unknown): number | null {
  if (typeof value !== "string" || !value) return null;
  const text = value.trim();
  const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(text) ? text : `${text.replace(" ", "T")}Z`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function signed(value: number, digits = 2): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return "—";
  return `${n >= 0 ? "+" : ""}${n.toFixed(digits)}`;
}

function pct(value: number | null | undefined, digits = 2): string {
  if (value == null || !Number.isFinite(Number(value))) return "—";
  return `${signed(Number(value), digits)}%`;
}

/** UTC timestamp → Moscow time (UTC+3) without relying on Intl time zones. */
function mskTime(ms: number | null, withDate = true): string {
  if (ms == null || !Number.isFinite(ms)) return "—";
  const d = new Date(ms + 3 * HOUR_MS);
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mi = String(d.getUTCMinutes()).padStart(2, "0");
  return withDate ? `${dd}.${mm} ${hh}:${mi}` : `${hh}:${mi}`;
}

async function dryRunBalanceOf(env: Env, bot: { strategy_id: number | null; config: string | null }): Promise<number> {
  try {
    let raw = bot.config;
    if (bot.strategy_id) {
      const row = await env.DB.prepare("SELECT params FROM strategies WHERE id = ?")
        .bind(bot.strategy_id)
        .first<{ params: string }>();
      if (row?.params) raw = row.params;
    }
    if (!raw) return 1000;
    const parsed = JSON.parse(raw) as { risk?: { dryRunBalance?: number } };
    const configured = Number(parsed.risk?.dryRunBalance);
    return configured > 0 ? configured : 1000;
  } catch {
    return 1000;
  }
}

interface BotDaily {
  id: number;
  name: string;
  status: string;
  pnl24: number;
  closed24: number;
  wins24: number;
  losses24: number;
  entries24: number;
  openPositions: number;
  netAll: number;
  drawdownPct: number;
  maxDrawdownPct: number;
  drawdownUsdt: number;
  lastEntryMs: number | null;
  idleHours: number | null;
  errorCount: number;
  errorExamples: string[];
  lastError: string | null;
}

async function collectBotDaily(env: Env, bot: any, now: number, idleLimitHours: number): Promise<BotDaily> {
  const botId = Number(bot.id);
  const base = await dryRunBalanceOf(env, bot);

  // Closed round-trips for this bot (same ownership rule as botStats).
  const { results: sells } = await env.DB.prepare(
    `SELECT s.id, COALESCE(s.net_pnl, s.pnl, 0) AS net,
            s.closed_at, s.created_at, s.reason
       FROM trades s
       LEFT JOIN trades eb ON eb.id = s.entry_trade_id
      WHERE s.side = 'sell' AND COALESCE(eb.bot_id, s.bot_id) = ?
      ORDER BY s.id`,
  )
    .bind(botId)
    .all<any>();
  const cutoff = now - DAY_MS;
  let pnl24 = 0;
  let closed24 = 0;
  let wins24 = 0;
  let losses24 = 0;
  let netAll = 0;
  let equity = base;
  let peak = base;
  let maxDrawdownPct = 0;
  let maxDrawdownUsdt = 0;
  for (const row of sells || []) {
    const net = Number(row.net) || 0;
    netAll += net;
    equity += net;
    if (equity > peak) peak = equity;
    const ddUsdt = Math.max(0, peak - equity);
    const ddPct = peak > 0 ? (ddUsdt / peak) * 100 : 0;
    if (ddUsdt > maxDrawdownUsdt) maxDrawdownUsdt = ddUsdt;
    if (ddPct > maxDrawdownPct) maxDrawdownPct = ddPct;
    const closedMs = dbUtcMs(row.closed_at || row.created_at);
    if (closedMs !== null && closedMs >= cutoff) {
      closed24 += 1;
      pnl24 += net;
      if (net > 0) wins24 += 1;
      else if (net < 0) losses24 += 1;
    }
  }
  const drawdownUsdt = Math.max(0, peak - equity);
  const drawdownPct = peak > 0 ? (drawdownUsdt / peak) * 100 : 0;

  const entries = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM trades WHERE bot_id = ? AND side = 'buy' AND created_at >= datetime('now', '-24 hours')",
  )
    .bind(botId)
    .first<{ n: number }>();
  const open = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM positions WHERE bot_id = ? AND status = 'open' AND amount > 0",
  )
    .bind(botId)
    .first<{ n: number }>();
  const lastEntry = await env.DB.prepare(
    "SELECT MAX(created_at) AS ts FROM trades WHERE bot_id = ? AND side = 'buy'",
  )
    .bind(botId)
    .first<{ ts: string | null }>();
  const lastEntryMs = dbUtcMs(lastEntry?.ts) ?? dbUtcMs(bot.created_at);
  const idleHours = lastEntryMs === null ? null : Math.max(0, (now - lastEntryMs) / HOUR_MS);

  // Exchange / execution errors over the last 24h. Event text is matched by
  // keywords because the event log is the single history of failed requests
  // and failed orders; order_executions adds explicit error rows.
  const { results: errorRows } = await env.DB.prepare(
    `SELECT message, created_at
       FROM events
      WHERE created_at >= datetime('now', '-24 hours')
        AND level IN ('warning', 'error')
        AND (bot_id = ? OR bot_id IS NULL)
        AND (
          message LIKE '%Не удалось%' OR message LIKE '%ошибк%' OR
          message LIKE '%Bybit%' OR message LIKE '%OKX%' OR message LIKE '%Binance%' OR
          message LIKE '%лимитк%' OR message LIKE '%ордер%' OR message LIKE '%заявк%' OR
          message LIKE '%исполн%' OR message LIKE '%API%'
        )
      ORDER BY id DESC LIMIT 50`,
  )
    .bind(botId)
    .all<any>();
  const execErrors = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM order_executions WHERE bot_id = ? AND status = 'error' AND created_at >= datetime('now', '-24 hours')",
  )
    .bind(botId)
    .first<{ n: number }>();
  const eventErrors = (errorRows || []).length;
  const errorExamples = (errorRows || []).slice(0, 2).map((row) => {
    const ts = mskTime(dbUtcMs(row.created_at), false);
    return `${ts} ${String(row.message || "").slice(0, 140)}`;
  });

  return {
    id: botId,
    name: String(bot.name || `Бот #${botId}`),
    status: String(bot.status || ""),
    pnl24,
    closed24,
    wins24,
    losses24,
    entries24: Number(entries?.n || 0),
    openPositions: Number(open?.n || 0),
    netAll,
    drawdownPct,
    maxDrawdownPct,
    drawdownUsdt,
    lastEntryMs,
    idleHours,
    errorCount: eventErrors + Number(execErrors?.n || 0),
    errorExamples,
    lastError: bot.last_error ? String(bot.last_error).slice(0, 180) : null,
  };
}

export async function buildDailyReport(env: Env, options: DailyReportOptions = {}): Promise<DailyReportResult> {
  const now = options.now ?? Date.now();
  const idleSetting = Number(await getSetting(env.DB, "monitor_idle_hours", "24").catch(() => "24"));
  const idleHours = options.idleHours ?? (Number.isFinite(idleSetting) && idleSetting > 0 ? idleSetting : 24);

  const { results: botRows } = await env.DB.prepare(
    "SELECT id, name, status, strategy_id, config, created_at, last_run, last_error FROM bots WHERE archived_at IS NULL ORDER BY id",
  ).all<any>();
  const bots: BotDaily[] = [];
  for (const row of botRows || []) {
    bots.push(await collectBotDaily(env, row, now, idleHours));
  }

  const shadow = await shadowTradeStats(env).catch(() => null);
  const { results: shadowRows } = await env.DB.prepare(
    "SELECT status, exit_reason, net_pnl_pct, pnl_usdt, created_at, closed_at FROM shadow_trades",
  ).all<any>();
  let shadowNew24 = 0;
  let shadowClosed24 = 0;
  let shadowPnl24 = 0;
  let shadowWins24 = 0;
  let shadowLosses24 = 0;
  for (const row of shadowRows || []) {
    const createdMs = dbUtcMs(row.created_at);
    if (createdMs !== null && createdMs >= now - DAY_MS) shadowNew24 += 1;
    const closedMs = dbUtcMs(row.closed_at);
    if (closedMs !== null && closedMs >= now - DAY_MS) {
      shadowClosed24 += 1;
      shadowPnl24 += Number(row.pnl_usdt || 0);
      if (Number(row.net_pnl_pct) > 0) shadowWins24 += 1;
      else if (Number(row.net_pnl_pct) <= 0) shadowLosses24 += 1;
    }
  }

  const glm = await glmBudgetState(env).catch(() => null);
  const glmAll = await glmReviewStats(env).catch(() => null);
  const { results: glm24Rows } = await env.DB.prepare(
    `SELECT glm_action, missed_profit_pct, avoided_loss_pct, hypothetical_pnl_pct
       FROM glm_signal_reviews
      WHERE glm_action IS NOT NULL
        AND COALESCE(reviewed_at, created_at) >= datetime('now', '-24 hours')`,
  ).all<any>();
  const glm24 = glm24Rows || [];
  const glm24Held = glm24.filter((r) => r.glm_action === "hold");
  const glm24Approved = glm24.filter((r) => r.glm_action === "buy");
  const missed24 = glm24Held
    .map((r) => (r.missed_profit_pct == null ? null : Number(r.missed_profit_pct)))
    .filter((v): v is number => v != null && Number.isFinite(v));
  const avoided24 = glm24Held
    .map((r) => (r.avoided_loss_pct == null ? null : Number(r.avoided_loss_pct)))
    .filter((v): v is number => v != null && Number.isFinite(v));
  const avg = (values: number[]) =>
    values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;

  const anomalies: string[] = [];
  for (const b of bots) {
    if (b.status !== "running") {
      anomalies.push(`⏸ #${b.id} не запущен (статус ${b.status || "—"})`);
    }
    if (b.status === "running" && b.idleHours !== null && b.idleHours > idleHours) {
      const last = b.lastEntryMs === null ? "входов не было" : `последний вход ${mskTime(b.lastEntryMs)} МСК`;
      anomalies.push(`⏰ #${b.id}: нет входов ${b.idleHours.toFixed(1)} ч (порог ${idleHours} ч, ${last})`);
    }
    if (b.errorCount > 0) {
      anomalies.push(
        `⚠️ #${b.id}: ошибок биржи/исполнения за 24ч — ${b.errorCount}` +
          (b.errorExamples.length ? ` (${b.errorExamples[0]})` : ""),
      );
    }
    if (b.lastError) {
      anomalies.push(`⚠️ #${b.id} last_error: ${b.lastError}`);
    }
  }
  if (glm?.blocked) {
    anomalies.push(`🛑 GLM: ${glm.blocked_reason || "проверки остановлены"}`);
  }
  if (!bots.length) anomalies.push("— активных ботов нет");

  const lines: string[] = [];
  lines.push(`📊 <b>Ежедневная сводка Spot Trader AI</b>`);
  lines.push(`🕘 ${mskTime(now)} МСК · период: последние 24 часа`);
  lines.push("");
  lines.push(`<b>Боты</b>`);
  if (!bots.length) {
    lines.push("— активных ботов нет");
  } else {
    for (const b of bots) {
      const statusIcon = b.status === "running" ? "🟢" : "⚪️";
      lines.push(
        `${statusIcon} <b>#${b.id} ${escapeHtml(b.name)}</b> (${escapeHtml(b.status)})`,
      );
      lines.push(
        `  PnL 24ч: <b>${signed(b.pnl24)} USDT</b>, сделок ${b.closed24} (W${b.wins24}/L${b.losses24}), ` +
          `входов ${b.entries24}, открыто ${b.openPositions}`,
      );
      lines.push(
        `  Просадка: ${b.drawdownPct.toFixed(2)}% (${round2(b.drawdownUsdt).toFixed(2)} USDT), ` +
          `макс. ${b.maxDrawdownPct.toFixed(2)}%, всего PnL ${signed(b.netAll)} USDT`,
      );
    }
  }
  lines.push("");
  lines.push(`<b>Теневые сделки (отклонённые сигналы)</b>`);
  if (shadow && shadow.total) {
    lines.push(
      `Всего: ${shadow.total} (открыто ${shadow.open}, закрыто ${shadow.closed}), ` +
        `WR ${shadow.winrate == null ? "—" : `${shadow.winrate}%`}, ` +
        `PnL ${shadow.total_pnl_usdt == null ? "—" : `${signed(shadow.total_pnl_usdt)} USDT`} ` +
        `(на 100 USDT входа; TP ${shadow.tp}/SL ${shadow.sl}/таймаут ${shadow.timeout})`,
    );
  } else {
    lines.push("Всего: 0");
  }
  lines.push(
    `За 24ч: новых ${shadowNew24}, закрыто ${shadowClosed24} (W${shadowWins24}/L${shadowLosses24}), ` +
      `PnL ${signed(shadowPnl24)} USDT`,
  );
  lines.push("");
  lines.push(`<b>GLM: разбор спорных сигналов</b>`);
  lines.push(
    `За 24ч: разобрано ${glm24.length}, отклонено ${glm24Held.length}, одобрено ${glm24Approved.length}; ` +
      `упущенная прибыль ср. ${pct(avg(missed24))} / макс. ${pct(missed24.length ? Math.max(...missed24) : null)}, ` +
      `предотвращённый убыток ср. ${pct(avg(avoided24))}`,
  );
  if (glmAll && glmAll.total) {
    lines.push(
      `Всего: разобрано ${glmAll.total}, отклонено ${glmAll.held}, одобрено ${glmAll.approved}; ` +
        `упущенная прибыль ср. ${pct(glmAll.held_missed_profit_avg)} / макс. ${pct(glmAll.held_missed_profit_max)}, ` +
        `предотвращённый убыток ср. ${pct(glmAll.held_avoided_loss_avg)}`,
    );
  } else {
    lines.push("Всего: 0");
  }
  lines.push("");
  lines.push(`<b>Бюджет GLM</b>`);
  if (glm) {
    lines.push(
      `День: ${glm.cost_rub.toFixed(2)} / ${glm.day_budget_rub.toFixed(2)} ₽ ` +
        `(осталось ${glm.day_remaining_rub.toFixed(2)} ₽, ${Math.round(glm.day_pct * 100)}%)`,
    );
    lines.push(
      `Месяц: ${glm.month_cost_rub.toFixed(2)} / ${glm.monthly_budget_rub.toFixed(2)} ₽ ` +
        `(осталось ${glm.month_remaining_rub.toFixed(2)} ₽, резерв ${glm.reserve_rub.toFixed(2)} ₽, ${Math.round(glm.month_pct * 100)}%)`,
    );
    lines.push(
      `Запросы сегодня: разборы ${glm.signal_reviews_used}/${glm.signal_reviews_limit}, ` +
        `улучшения ${glm.improvements_used}/${glm.improvements_limit}` +
        (glm.blocked ? ` · 🛑 ${escapeHtml(glm.blocked_reason || "остановлены")}` : ""),
    );
  } else {
    lines.push("— счётчик недоступен");
  }
  lines.push("");
  lines.push(`<b>Аномалии</b>`);
  const realAnomalies = anomalies.filter((a) => !a.startsWith("—"));
  if (realAnomalies.length) {
    for (const a of anomalies) lines.push(`• ${escapeHtml(a)}`);
  } else {
    lines.push("✅ аномалий нет");
  }

  return { text: lines.join("\n"), anomalies, bots: bots.length, generated_at: new Date(now).toISOString() };
}

async function sendAdminMessage(env: Env, text: string): Promise<void> {
  if (!env.TELEGRAM_BOT_TOKEN) throw new Error("TELEGRAM_BOT_TOKEN не задан");
  const chatId = await getSetting(env.DB, "admin_chat_id", "");
  if (!chatId) throw new Error("Чат не привязан: отправьте /start боту в Telegram");
  const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    }),
  });
  if (!response.ok) {
    let detail = `HTTP ${response.status}`;
    try {
      const data = (await response.json()) as { description?: string; error_code?: number };
      if (data?.description) detail = `${data.error_code ?? response.status}: ${data.description}`;
    } catch {
      // keep status code
    }
    throw new Error(`Telegram ${detail}`);
  }
}

export async function sendDailyReport(
  env: Env,
  options: DailyReportOptions & { markSent?: boolean } = {},
): Promise<{ sent: boolean; error?: string; result: DailyReportResult }> {
  const result = await buildDailyReport(env, options);
  try {
    await sendAdminMessage(env, result.text);
    if (options.markSent) {
      await setSetting(env.DB, "daily_report_last_sent", new Date().toISOString());
    }
    await logEvent(env, "info", `Ежедневная сводка отправлена в Telegram (ботов ${result.bots}, аномалий ${result.anomalies.length})`, null);
    return { sent: true, result };
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    await logEvent(env, "warning", `Ежедневная сводка не отправлена: ${message}`.slice(0, 500), null);
    return { sent: false, error: message, result };
  }
}
