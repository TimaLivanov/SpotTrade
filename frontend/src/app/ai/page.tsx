"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { BrainCircuit, Send, Sparkles, Trash2, User } from "lucide-react";
import { api, errorMessage } from "@/lib/api";
import type { Bot, ClosedTrade } from "@/lib/types";
import { BotReviewPanel } from "@/components/BotReviewPanel";
import { SignalTools } from "@/components/SignalTools";
import { cn, formatDate, formatPrice } from "@/lib/utils";
import { Button } from "@/components/ui/Button";
import { Card, CardHeader } from "@/components/ui/Card";
import { Notice } from "@/components/ui/Notice";
import { PageHeader } from "@/components/ui/PageHeader";
import { TradeReviewPanel } from "@/components/TradeReviewPanel";

interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

const SUGGESTIONS = [
  "Что сейчас с BTC и ETH?",
  "Какие монеты растут сегодня?",
  "Объясни, как работает RSI",
  "Что с SOL/USDT?",
  "Какой объём у монет?",
];

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function renderMarkdown(text: string): string {
  const escaped = escapeHtml(text);
  const lines = escaped.split("\n");
  const html: string[] = [];
  let inList = false;

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    const listMatch = line.match(/^\s*[-*]\s+(.*)$/);
    if (listMatch) {
      if (!inList) {
        html.push('<ul class="my-2 list-disc space-y-1 pl-5">');
        inList = true;
      }
      html.push(`<li>${inline(listMatch[1])}</li>`);
      continue;
    }
    if (inList) {
      html.push("</ul>");
      inList = false;
    }
    if (/^###\s+/.test(line)) {
      html.push(`<p class="mt-3 mb-1 font-semibold text-white">${inline(line.replace(/^###\s+/, ""))}</p>`);
    } else if (/^##\s+/.test(line)) {
      html.push(`<p class="mt-3 mb-1 font-semibold text-white">${inline(line.replace(/^##\s+/, ""))}</p>`);
    } else if (line.trim() === "") {
      html.push('<div class="h-2"></div>');
    } else {
      html.push(`<p>${inline(line)}</p>`);
    }
  }
  if (inList) html.push("</ul>");
  return html.join("");
}

function inline(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*/g, '<strong class="text-white">$1</strong>')
    .replace(/`(.+?)`/g, '<code class="rounded bg-white/10 px-1 py-0.5 text-[11px]">$1</code>');
}

export default function AiPage() {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const bottomRef = useRef<HTMLDivElement | null>(null);

  // --- Bot review picker ---
  const [bots, setBots] = useState<Bot[]>([]);
  useEffect(() => {
    let cancelled = false;
    api
      .listBots()
      .then((rows) => {
        if (!cancelled) setBots(rows);
      })
      .catch(() => {
        // The review panel shows its own error state.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // --- Trade review picker ---
  const [trades, setTrades] = useState<ClosedTrade[]>([]);
  const [tradesLoading, setTradesLoading] = useState(true);
  const [tradesError, setTradesError] = useState("");
  const [selectedTradeId, setSelectedTradeId] = useState<number | null>(null);

  const loadTrades = useCallback(async () => {
    setTradesLoading(true);
    setTradesError("");
    try {
      const response = await api.listClosedTrades({ limit: 100 });
      setTrades(response.items);
      setSelectedTradeId((current) =>
        current !== null && response.items.some((item) => item.id === current) ? current : null,
      );
    } catch (err) {
      setTradesError(errorMessage(err));
    } finally {
      setTradesLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadTrades();
  }, [loadTrades]);

  const selectedTrade = trades.find((trade) => trade.id === selectedTradeId) ?? null;

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, loading]);

  async function send(question?: string) {
    const text = (question ?? input).trim();
    if (!text || loading) return;
    setError("");
    setInput("");
    setMessages((current) => [...current, { role: "user", content: text }]);
    setLoading(true);
    try {
      const response = await api.aiChat(text);
      setMessages((current) => [...current, { role: "assistant", content: response.answer }]);
    } catch (err) {
      setError(errorMessage(err));
      setMessages((current) => [
        ...current,
        { role: "assistant", content: `Не удалось получить ответ: ${errorMessage(err)}` },
      ]);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="ИИ"
        title="ИИ-аналитик"
        description="Задай вопрос по рынку, стратегии или рискам. ИИ видит твои позиции, сделки и ботов."
        actions={
          messages.length ? (
            <Button
              variant="ghost"
              icon={<Trash2 size={15} />}
              onClick={() => {
                setMessages([]);
                setError("");
              }}
            >
              Очистить
            </Button>
          ) : null
        }
      />

      {error ? <Notice tone="danger">{error}</Notice> : null}

      <BotReviewPanel bots={bots} />

      <SignalTools />

      <Card className="overflow-hidden">
        <CardHeader
          title="Анализ сделки"
          description="Выберите закрытую сделку — ИИ разберёт вход, выход, стоп-лосс, индикаторы и скажет, в чём ошибка и что исправить."
          icon={<Sparkles size={16} />}
          action={
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void loadTrades()}
              loading={tradesLoading}
            >
              Обновить список
            </Button>
          }
        />
        <div className="space-y-3 px-5 py-4">
          {tradesError ? <Notice tone="danger">{tradesError}</Notice> : null}
          <label className="block text-xs text-muted">
            Закрытая сделка
            <select
              value={selectedTradeId ?? ""}
              onChange={(event) => setSelectedTradeId(event.target.value ? Number(event.target.value) : null)}
              disabled={tradesLoading || trades.length === 0}
              className="mt-1.5 w-full rounded-lg border border-line bg-[#0b111b] px-3 py-2.5 text-sm text-slate-100 outline-none transition-colors focus:border-accent/70 focus:ring-2 focus:ring-accent/15 disabled:opacity-60"
            >
              <option value="">
                {tradesLoading
                  ? "Загружаю сделки…"
                  : trades.length === 0
                    ? "Закрытых сделок пока нет"
                    : "— выберите сделку —"}
              </option>
              {trades.map((trade) => {
                const net = trade.net ?? trade.net_pnl ?? trade.pnl ?? 0;
                const sign = net >= 0 ? "+" : "−";
                const reviewed = trade.review_id ? " · разбор есть" : "";
                return (
                  <option key={trade.id} value={trade.id}>
                    {`#${trade.id} ${trade.symbol} · ${formatDate(trade.closed_at)} · ${sign}${Math.abs(net).toFixed(2)} USDT${reviewed}`}
                  </option>
                );
              })}
            </select>
          </label>

          {selectedTrade ? (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted">
              <span>
                Вход {selectedTrade.buy_price ? formatPrice(selectedTrade.buy_price) : "—"} → выход{" "}
                {formatPrice(selectedTrade.sell_price)}
              </span>
              <span>SL {selectedTrade.stop_loss ? formatPrice(selectedTrade.stop_loss) : "—"}</span>
              <span>TP {selectedTrade.take_profit ? formatPrice(selectedTrade.take_profit) : "—"}</span>
              <span>{selectedTrade.bot_name ?? "вручную"}</span>
              <span>{selectedTrade.entry_reason ?? ""}</span>
            </div>
          ) : null}

          {selectedTrade ? (
            <TradeReviewPanel
              key={selectedTrade.id}
              tradeId={selectedTrade.id}
              symbol={selectedTrade.symbol}
              initialReview={
                selectedTrade.review_id
                  ? {
                      id: selectedTrade.review_id,
                      score: selectedTrade.review_score,
                      verdict: selectedTrade.review_verdict,
                    }
                  : null
              }
              onReview={() => void loadTrades()}
            />
          ) : null}
        </div>
      </Card>

      <Card className="overflow-hidden">
        <CardHeader
          title="Диалог"
          description="Только спот: без плеча, маржи и фьючерсов."
          icon={<BrainCircuit size={16} />}
        />
        <div className="flex h-[52vh] min-h-[320px] flex-col gap-4 overflow-y-auto px-5 py-5">
          {messages.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-4 text-center">
              <span className="flex h-12 w-12 items-center justify-center rounded-2xl border border-accent/30 bg-accent/10 text-accent">
                <Sparkles size={22} />
              </span>
              <div>
                <p className="text-sm font-medium text-slate-200">Спроси что угодно о рынке</p>
                <p className="mt-1 text-xs text-muted">
                  Например: «стоит ли входить в ETH сейчас?» или «объясни ATR».
                </p>
              </div>
              <div className="flex flex-wrap justify-center gap-2">
                {SUGGESTIONS.map((suggestion) => (
                  <button
                    key={suggestion}
                    type="button"
                    onClick={() => void send(suggestion)}
                    className="rounded-full border border-line bg-panel-2 px-3 py-1.5 text-[11px] text-slate-300 transition-colors hover:border-accent/40 hover:text-white"
                  >
                    {suggestion}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            messages.map((message, index) => (
              <div
                key={index}
                className={cn("flex gap-3", message.role === "user" ? "justify-end" : "justify-start")}
              >
                {message.role === "assistant" ? (
                  <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-accent/30 bg-accent/10 text-accent">
                    <BrainCircuit size={15} />
                  </span>
                ) : null}
                <div
                  className={cn(
                    "max-w-[85%] rounded-2xl px-4 py-3 text-xs leading-relaxed",
                    message.role === "user"
                      ? "bg-accent/15 text-slate-100"
                      : "border border-line bg-panel-2/60 text-slate-300",
                  )}
                >
                  {message.role === "assistant" ? (
                    <div
                      className="space-y-1 [&_p]:leading-relaxed"
                      dangerouslySetInnerHTML={{ __html: renderMarkdown(message.content) }}
                    />
                  ) : (
                    message.content
                  )}
                </div>
                {message.role === "user" ? (
                  <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-line bg-panel-2 text-muted">
                    <User size={15} />
                  </span>
                ) : null}
              </div>
            ))
          )}
          {loading ? (
            <div className="flex items-center gap-2 text-xs text-muted">
              <span className="h-3 w-3 animate-spin rounded-full border-2 border-accent border-t-transparent" />
              ИИ думает…
            </div>
          ) : null}
          <div ref={bottomRef} />
        </div>

        <div className="border-t border-line bg-panel-2/30 px-5 py-4">
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void send();
            }}
            className="flex items-end gap-2"
          >
            <textarea
              value={input}
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  void send();
                }
              }}
              rows={1}
              placeholder="Напиши вопрос… (Enter — отправить, Shift+Enter — новая строка)"
              className="max-h-32 min-h-10 w-full resize-y rounded-lg border border-line bg-[#0b111b] px-3 py-2.5 text-sm text-slate-100 outline-none transition-colors placeholder:text-[#5d6a7e] focus:border-accent/70 focus:ring-2 focus:ring-accent/15"
            />
            <Button type="submit" variant="primary" icon={<Send size={15} />} loading={loading}>
              Отправить
            </Button>
          </form>
        </div>
      </Card>

      <Notice tone="info">
        ИИ не даёт гарантий доходности и не заменяет риск-менеджмент. Все решения об ордерах
        проходят через лимиты стратегии.
      </Notice>
    </div>
  );
}
