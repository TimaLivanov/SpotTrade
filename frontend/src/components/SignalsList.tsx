"use client";

import { Bot } from "lucide-react";
import type { SignalRow } from "@/lib/types";
import { cn, formatDate, formatPrice, statusLabel } from "@/lib/utils";
import { Badge, StatusBadge } from "@/components/ui/Badge";

/**
 * Bot signals, shared by the overview, the portfolio and the Signals page.
 *
 * Every row answers three questions at a glance: which bot produced the setup,
 * what the indicators saw, and — separately — what happened to it (the AI's
 * verdict, a risk rule, an order error, or the trade it became). Before this
 * the three were glued into one `reason` string and a rejected signal looked
 * identical to an executed one.
 */

function aiTone(action: string | null | undefined): "success" | "danger" | "neutral" {
  if (action === "buy") return "success";
  if (action === "sell") return "danger";
  return "neutral";
}

/** The model's verdict as a compact badge, e.g. «ИИ: удержание 60 %». */
export function AiVerdictBadge({ signal }: { signal: SignalRow }) {
  if (!signal.ai_action) return <span className="text-[11px] text-muted">—</span>;
  const pct = signal.ai_confidence != null ? ` ${Math.round(signal.ai_confidence * 100)} %` : "";
  return (
    <Badge tone={aiTone(signal.ai_action)} className="whitespace-nowrap">
      ИИ: {statusLabel(signal.ai_action)}
      {pct}
    </Badge>
  );
}

/**
 * Why the signal ended where it did. Falls back to the AI's own explanation
 * for rows written before the `decision` column existed.
 */
export function signalDecision(signal: SignalRow): string {
  if (signal.decision) return signal.decision;
  if (signal.status === "executed") return "Сделка открыта";
  if (signal.status === "signal_only") return "Режим «только сигнал»: сделка не открывается";
  if (signal.ai_reason) return `ИИ: ${statusLabel(signal.ai_action ?? "hold")} — ${signal.ai_reason}`;
  return "—";
}

function decisionClass(status: string): string {
  if (status === "rejected" || status === "error") return "text-red-300/90";
  if (status === "executed") return "text-emerald-300/90";
  return "text-muted";
}

function BotName({ name }: { name: string | null | undefined }) {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-slate-200">
      <Bot size={12} className="text-muted" />
      {name || "бот удалён"}
    </span>
  );
}

/** Indicator conditions, split into separate chips instead of one long line. */
function ReasonChips({ reason }: { reason: string | null }) {
  const parts = (reason || "").split(";").map((part) => part.trim()).filter(Boolean);
  if (!parts.length) return <span className="text-[11px] text-muted">—</span>;
  return (
    <div className="flex flex-wrap gap-1">
      {parts.map((part) => (
        <span key={part} className="rounded-md border border-line bg-white/[0.03] px-1.5 py-0.5 text-[10px] text-slate-300">
          {part}
        </span>
      ))}
    </div>
  );
}

/** Table form — overview and Signals page. */
export function SignalsTable({ signals, showDate = true }: { signals: SignalRow[]; showDate?: boolean }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[860px] text-left text-xs">
        <thead className="bg-panel-2/50 text-[10px] uppercase tracking-wider text-muted">
          <tr>
            {showDate ? <th className="px-5 py-3 font-medium">Дата</th> : null}
            <th className="px-5 py-3 font-medium">Бот</th>
            <th className="px-5 py-3 font-medium">Символ</th>
            <th className="px-5 py-3 font-medium">Вход / SL / TP</th>
            <th className="px-5 py-3 font-medium">Что увидели индикаторы</th>
            <th className="px-5 py-3 font-medium">Вердикт ИИ</th>
            <th className="px-5 py-3 font-medium">Статус</th>
            <th className="px-5 py-3 font-medium">Причина</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-line/70">
          {signals.map((signal) => (
            <tr key={signal.id} className="align-top hover:bg-white/[0.02]">
              {showDate ? (
                <td className="whitespace-nowrap px-5 py-3 text-muted">{formatDate(signal.created_at)}</td>
              ) : null}
              <td className="px-5 py-3">
                <BotName name={signal.bot_name} />
              </td>
              <td className="px-5 py-3">
                <span className="font-medium text-slate-100">{signal.symbol}</span>
                <span className="ml-1.5 text-muted">{statusLabel(signal.side)}</span>
              </td>
              <td className="whitespace-nowrap px-5 py-3 text-slate-300">
                <div>{signal.entry ? formatPrice(signal.entry) : "—"}</div>
                <div className="text-[10px] text-muted">
                  <span className="text-red-300/80">{signal.stop_loss ? formatPrice(signal.stop_loss) : "—"}</span>
                  {" / "}
                  <span className="text-emerald-300/80">{signal.take_profit ? formatPrice(signal.take_profit) : "—"}</span>
                </div>
              </td>
              <td className="max-w-[260px] px-5 py-3">
                <ReasonChips reason={signal.reason} />
                {signal.confidence ? (
                  <p className="mt-1 text-[10px] text-muted">уверенность {(signal.confidence * 100).toFixed(0)} %</p>
                ) : null}
              </td>
              <td className="px-5 py-3">
                <AiVerdictBadge signal={signal} />
              </td>
              <td className="px-5 py-3">
                <StatusBadge status={signal.status} />
              </td>
              <td className={cn("max-w-[320px] px-5 py-3 text-[11px] leading-relaxed", decisionClass(signal.status))}>
                {signalDecision(signal)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Compact list form — portfolio sidebar. */
export function SignalsList({ signals }: { signals: SignalRow[] }) {
  return (
    <ul className="divide-y divide-line/70">
      {signals.map((signal) => (
        <li key={signal.id} className="px-5 py-3">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-xs font-medium text-slate-100">
                {signal.symbol} · {statusLabel(signal.side)} · {signal.entry ? formatPrice(signal.entry) : "—"}
              </p>
              <p className="mt-0.5 text-[11px] text-muted">
                <BotName name={signal.bot_name} />
                <span className="mx-1.5">·</span>
                {formatDate(signal.created_at)}
              </p>
            </div>
            <div className="flex shrink-0 flex-col items-end gap-1">
              <StatusBadge status={signal.status} />
              <AiVerdictBadge signal={signal} />
            </div>
          </div>
          <div className="mt-2">
            <ReasonChips reason={signal.reason} />
          </div>
          <p className={cn("mt-1.5 text-[11px] leading-relaxed", decisionClass(signal.status))}>{signalDecision(signal)}</p>
        </li>
      ))}
    </ul>
  );
}
