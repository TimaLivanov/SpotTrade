"use client";

import { useState } from "react";
import { Pin, RefreshCw, Wand2 } from "lucide-react";
import { api, errorMessage } from "@/lib/api";
import type { AutoSelectResult, Bot } from "@/lib/types";
import { cn, formatDate } from "@/lib/utils";

interface Props {
  /** The bot being edited; null while creating (no composition yet). */
  bot: Bot | null;
  /** Called after a manual review so the page can refresh its copy of the bot. */
  onReviewed: (result: AutoSelectResult) => void;
}

function rsText(value: number | null | undefined): string {
  return value === null || value === undefined ? "—" : `${value.toFixed(2)}×`;
}

/**
 * Read-only view of what a bot with auto-select currently trades: every coin
 * with its strength to BTC and rank, the last review's additions / removals,
 * and a button to run the review now. The list itself is never edited by hand —
 * that is the point of auto-select.
 */
export function AutoSelectComposition({ bot, onReviewed }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const result = bot?.auto_select_result ?? null;
  const botSymbols = Array.isArray(bot?.symbols) ? bot.symbols : [];
  const resultAdded = Array.isArray(result?.added) ? result.added : [];
  const resultRemoved = Array.isArray(result?.removed) ? result.removed : [];
  const resultComposition = Array.isArray(result?.composition) ? result.composition : [];
  const composition = resultComposition.length
    ? resultComposition
    : botSymbols.map((symbol) => ({ symbol, rs: null, reason: "" }));

  async function reviewNow() {
    if (!bot) return;
    setBusy(true);
    setError(null);
    try {
      onReviewed(await api.botAutoSelect(bot.id));
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rounded-xl border border-line/70 bg-[#0b111b]">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line/70 px-3 py-2">
        <p className="flex items-center gap-1.5 text-[11px] text-muted">
          <Wand2 size={12} className="text-accent" />
          {bot?.symbols?.length ? (
            <>
              Текущий состав: <span className="font-semibold text-white">{bot.symbols.length}</span> монет
              {bot.auto_select_at ? <span className="ml-1">· пересмотр {formatDate(bot.auto_select_at)}</span> : null}
              {result ? <span className="ml-1">· окно {result.window_days} дн., пул {result.pool}</span> : null}
            </>
          ) : bot ? (
            "Пересмотра ещё не было"
          ) : (
            "Состав будет подобран при сохранении"
          )}
        </p>
        {bot ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => void reviewNow()}
            className="inline-flex items-center gap-1 rounded-md border border-line bg-panel px-2 py-1 text-[11px] text-slate-200 transition-colors hover:border-accent/40 hover:text-accent disabled:opacity-40"
          >
            <RefreshCw size={12} className={busy ? "animate-spin" : ""} />
            Пересмотреть сейчас
          </button>
        ) : null}
      </div>

      {error ? <p className="px-3 pt-2 text-[11px] text-danger">{error}</p> : null}

      {composition.length ? (
        <ul className="grid max-h-56 gap-px overflow-y-auto p-1 sm:grid-cols-2">
          {composition.map((coin) => {
            const held = coin.reason.startsWith("удержана");
            return (
              <li
                key={coin.symbol}
                className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs text-slate-200"
                title={coin.reason}
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  {held ? <Pin size={11} className="shrink-0 text-amber-300" /> : null}
                  <span className="truncate font-medium">{coin.symbol}</span>
                </span>
                <span className="flex shrink-0 items-center gap-2 text-[10px] tabular-nums text-muted">
                  <span className={cn(coin.rs !== null && coin.rs >= 1 ? "text-emerald-300" : "")}>{rsText(coin.rs)}</span>
                  <span>{coin.reason.replace(/^ранг /, "#").replace(/ из \d+$/, "")}</span>
                </span>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="px-3 py-3 text-[11px] text-muted">
          {bot ? "Нажми «Пересмотреть сейчас», чтобы подобрать монеты по силе к BTC." : "Монеты появятся здесь после первого подбора."}
        </p>
      )}

      {result && (resultAdded.length || resultRemoved.length) ? (
        <div className="space-y-1 border-t border-line/70 px-3 py-2 text-[11px]">
          {resultAdded.length ? (
            <p className="text-emerald-300">
              + Добавлены: {resultAdded.map((c) => `${c.symbol} ${rsText(c.rs)}`).join(", ")}
            </p>
          ) : null}
          {resultRemoved.length ? (
            <p className="text-red-300">
              − Убраны: {resultRemoved.map((c) => `${c.symbol} ${rsText(c.rs)} (${c.reason})`).join(", ")}
            </p>
          ) : null}
        </div>
      ) : result?.note ? (
        <p className="border-t border-line/70 px-3 py-2 text-[11px] text-muted">{result.note}.</p>
      ) : null}
    </div>
  );
}
