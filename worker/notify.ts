import { getSetting, logEvent, setSetting } from "./db";
import { sendToAdmin } from "./telegram";
import type { Env } from "./types";

/**
 * Trade notifications for Telegram.
 *
 * Every message is built here from one shape so the entry, exit and manual
 * cards look the same and carry the same fields. Which kinds are sent is
 * decided by the `notify_*` settings (Settings page → «Уведомления»); all are
 * on by default. Sending never throws — a Telegram outage must not break a
 * trade that has already been written to D1.
 *
 * A bot entry is ONE card («Сделка одобрена ИИ · куплено»): in this engine the
 * AI verdict, the risk check and the order happen in the same cycle, so a
 * separate "approved" and "bought" message would only be a duplicate.
 */

export type NotifyKind = "approved" | "sell" | "manual" | "errors" | "autoselect" | "alerts";

const SETTING_KEY: Record<NotifyKind, string> = {
  approved: "notify_approved",
  sell: "notify_sell",
  manual: "notify_manual",
  errors: "notify_errors",
  autoselect: "notify_autoselect",
};

export const NOTIFY_KINDS: NotifyKind[] = ["approved", "sell", "manual", "errors", "autoselect", "alerts"];

export const NOTIFY_LABELS: Record<NotifyKind, { title: string; description: string }> = {
  approved: { title: "Покупка бота", description: "ИИ одобрил сделку и бот открыл позицию: вход, количество, стоп, тейк, уверенность." },
  sell: { title: "Продажа", description: "Позиция закрыта: цена входа и выхода, PnL, комиссии, причина." },
  manual: { title: "Ручные сделки", description: "Покупки и продажи, сделанные вручную из «Портфеля»." },
  errors: { title: "Ошибки и отказы", description: "Ордер не прошёл, лимит позиций, источники данных недоступны." },
  autoselect: { title: "Автоподбор монет", description: "Ежедневный пересмотр состава бота: какие монеты добавлены, какие убраны и почему." },
  alerts: { title: "Важные события", description: "Пробои уровней по открытым позициям: ожидание подтверждения, ложный пробой, аварийный выход." },
};

export async function notifyEnabled(env: Env, kind: NotifyKind): Promise<boolean> {
  const value = await getSetting(env.DB, SETTING_KEY[kind], "1");
  return value !== "0";
}

export async function notifySettings(env: Env): Promise<Record<NotifyKind, boolean>> {
  const out = {} as Record<NotifyKind, boolean>;
  for (const kind of NOTIFY_KINDS) out[kind] = await notifyEnabled(env, kind);
  return out;
}

export async function setNotifySetting(env: Env, kind: NotifyKind, enabled: boolean): Promise<void> {
  await setSetting(env.DB, SETTING_KEY[kind], enabled ? "1" : "0");
}

/** Send when the kind is enabled; failures are logged, never thrown. */
export async function notify(env: Env, kind: NotifyKind, text: string, botId?: number | null): Promise<boolean> {
  try {
    if (!(await notifyEnabled(env, kind))) return false;
    await sendToAdmin(env, text);
    return true;
  } catch (error) {
    await logEvent(env, "warning", `Telegram: не удалось отправить уведомление (${error instanceof Error ? error.message : error})`, botId ?? null);
    return false;
  }
}

// --- Formatting helpers ------------------------------------------------------

export function fmtPrice(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  if (value >= 1000) return value.toFixed(2);
  if (value >= 1) return value.toFixed(4);
  return value.toPrecision(4);
}

export function fmtAmount(value: number): string {
  if (!Number.isFinite(value)) return "—";
  return value >= 100 ? value.toFixed(2) : value >= 1 ? value.toFixed(4) : value.toFixed(6);
}

export function fmtMoney(value: number, sign = false): string {
  if (!Number.isFinite(value)) return "—";
  const prefix = sign ? (value >= 0 ? "+" : "−") : value < 0 ? "−" : "";
  return `${prefix}${Math.abs(value).toFixed(2)} USDT`;
}

export function fmtPct(value: number, sign = true): string {
  if (!Number.isFinite(value)) return "—";
  const prefix = sign ? (value >= 0 ? "+" : "−") : "";
  return `${prefix}${Math.abs(value).toFixed(2)}%`;
}

function modeTag(dryRun: boolean): string {
  return dryRun ? "🧪 демо" : "💰 реальная";
}

function botLine(botName: string | null | undefined): string {
  return botName ? `🤖 Бот: <b>${esc(botName)}</b>` : "✋ Вручную";
}

function esc(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// --- Messages ----------------------------------------------------------------

export interface ApprovedTrade {
  botName: string;
  symbol: string;
  entry: number;
  stopLoss: number | null;
  takeProfit: number | null;
  /** AdaptiveTrend: the trailing stop replaces the fixed target. */
  trailingStop?: number | null;
  amount: number;
  cost: number;
  confidence: number;
  aiConfidence?: number | null;
  reason: string;
  dryRun: boolean;
  tradeId?: number | null;
  addedToPosition?: boolean;
}

export function approvedMessage(t: ApprovedTrade): string {
  const risk = t.stopLoss ? ((t.entry - t.stopLoss) / t.entry) * 100 : null;
  const reward = t.takeProfit ? ((t.takeProfit - t.entry) / t.entry) * 100 : null;
  const rr = risk && reward && risk > 0 ? reward / risk : null;
  const targetLine =
    t.takeProfit || !t.trailingStop
      ? `🎯 Тейк: ${fmtPrice(t.takeProfit)}${reward !== null ? ` (${fmtPct(reward)})` : ""}\n`
      : `📈 Трейлинг-стоп: ${fmtPrice(t.trailingStop)} — тянется за ценой, фиксированного тейка нет\n`;
  return (
    `✅ <b>Сделка одобрена ИИ · ${t.addedToPosition ? "докуплено" : "куплено"}</b> ${esc(t.symbol)}\n` +
    `${botLine(t.botName)}\n` +
    `Вход: <b>${fmtPrice(t.entry)}</b>\n` +
    `Кол-во: ${fmtAmount(t.amount)} · Сумма: ${fmtMoney(t.cost)}\n` +
    `🛡 Стоп: ${fmtPrice(t.stopLoss)}${risk !== null ? ` (${fmtPct(-risk)})` : ""}\n` +
    targetLine +
    (rr !== null ? `R:R 1:${rr.toFixed(2)}\n` : "") +
    `Уверенность: ${(t.confidence * 100).toFixed(0)}%` +
    (t.aiConfidence !== null && t.aiConfidence !== undefined ? ` · ИИ ${(t.aiConfidence * 100).toFixed(0)}%` : "") +
    `\nПричина: ${esc(t.reason).slice(0, 220)}\n` +
    `Режим: ${modeTag(t.dryRun)}${t.tradeId ? ` · сделка #${t.tradeId}` : ""}`
  );
}

export interface BoughtTrade {
  botName: string | null;
  symbol: string;
  amount: number;
  price: number;
  cost: number;
  fee: number;
  stopLoss: number | null;
  takeProfit: number | null;
  dryRun: boolean;
  tradeId: number;
  addedToPosition?: boolean;
}

export function buyMessage(t: BoughtTrade): string {
  return (
    `🟢 <b>${t.addedToPosition ? "Докуплено" : "Куплено"}</b> · ${esc(t.symbol)}\n` +
    `${botLine(t.botName)}\n` +
    `Цена: <b>${fmtPrice(t.price)}</b>\n` +
    `Кол-во: ${fmtAmount(t.amount)} · Сумма: ${fmtMoney(t.cost)}\n` +
    (t.fee > 0 ? `Комиссия: ${fmtMoney(t.fee)}\n` : "") +
    `🛡 Стоп: ${fmtPrice(t.stopLoss)}\n` +
    `🎯 Тейк: ${fmtPrice(t.takeProfit)}\n` +
    `Режим: ${modeTag(t.dryRun)} · сделка #${t.tradeId}`
  );
}

export interface SoldTrade {
  botName: string | null;
  symbol: string;
  amount: number;
  entryPrice: number;
  exitPrice: number;
  grossPnl: number;
  fees: number;
  netPnl: number;
  reason: string;
  dryRun: boolean;
  tradeId: number;
  openedAt?: string | null;
  manual?: boolean;
}

export function sellMessage(t: SoldTrade): string {
  const pct = t.entryPrice > 0 ? ((t.exitPrice - t.entryPrice) / t.entryPrice) * 100 : NaN;
  const won = t.netPnl >= 0;
  let duration = "";
  if (t.openedAt) {
    const ms = Date.now() - Date.parse(t.openedAt.replace(" ", "T") + "Z");
    if (Number.isFinite(ms) && ms > 0) {
      const minutes = Math.round(ms / 60_000);
      duration = minutes >= 120 ? `${Math.floor(minutes / 60)} ч ${minutes % 60} мин` : `${minutes} мин`;
    }
  }
  return (
    `${won ? "🟢" : "🔴"} <b>Продано</b> · ${esc(t.symbol)} ${won ? "✅ прибыль" : "❌ убыток"}\n` +
    `${t.manual ? "✋ Вручную" : botLine(t.botName)}\n` +
    `Вход: ${fmtPrice(t.entryPrice)} → Выход: <b>${fmtPrice(t.exitPrice)}</b> (${fmtPct(pct)})\n` +
    `Кол-во: ${fmtAmount(t.amount)}\n` +
    `PnL: <b>${fmtMoney(t.netPnl, true)}</b> (валовый ${fmtMoney(t.grossPnl, true)}, комиссии ${fmtMoney(t.fees)})\n` +
    `Причина: ${esc(t.reason).slice(0, 220)}\n` +
    (duration ? `В позиции: ${duration}\n` : "") +
    `Режим: ${modeTag(t.dryRun)} · сделка #${t.tradeId}`
  );
}

export interface PendingOrder {
  symbol: string;
  amount: number;
  price: number;
  cost: number;
  dryRun: boolean;
}

export function pendingOrderMessage(t: PendingOrder): string {
  return (
    `⏳ <b>Лимитная покупка выставлена</b> · ${esc(t.symbol)}\n` +
    `✋ Вручную\n` +
    `Цена входа: <b>${fmtPrice(t.price)}</b>\n` +
    `Кол-во: ${fmtAmount(t.amount)} · Сумма: ${fmtMoney(t.cost)}\n` +
    `Ордер исполнится, когда рынок дойдёт до этой цены.\n` +
    `Режим: ${modeTag(t.dryRun)}`
  );
}

export interface TradeError {
  botName: string | null;
  symbol: string;
  stage: "buy" | "sell" | "signal";
  message: string;
}

export function tradeErrorMessage(t: TradeError): string {
  const stage = t.stage === "buy" ? "покупка" : t.stage === "sell" ? "продажа" : "сигнал";
  return (
    `⚠️ <b>Ошибка сделки</b> · ${esc(t.symbol)} (${stage})\n` +
    `${botLine(t.botName)}\n` +
    `${esc(t.message).slice(0, 400)}`
  );
}
