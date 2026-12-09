"use client";

import { useState, useEffect } from "react";
import { Bot, BrainCircuit, Radio, Sparkles, WandSparkles, RefreshCw } from "lucide-react";
import { api, errorMessage } from "@/lib/api";
import type { AnalyzeResponse, ParsedSignal, SignalRow, Ticker } from "@/lib/types";
import { formatPrice } from "@/lib/utils";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Card, CardHeader } from "@/components/ui/Card";
import { EmptyState } from "@/components/ui/EmptyState";
import { Notice } from "@/components/ui/Notice";
import { PageHeader } from "@/components/ui/PageHeader";
import { SelectField, TextareaField, TextField } from "@/components/ui/Form";
import { SignalsTable } from "@/components/SignalsList";

const exampleSignal = `📈 BTC/USDT (LONG)
Вход: 67 850 - 68 200
TP1: 69 500 | TP2: 71 000 | TP3: 74 500
SL: 66 400
Таймфрейм: 4H
Примечание: только спот, без плеча`;

const TIMEFRAMES = [
  { value: "15m", label: "15 минут" },
  { value: "1h", label: "1 час" },
  { value: "4h", label: "4 часа" },
  { value: "1d", label: "1 день" },
];

export default function SignalsPage() {
  const [text, setText] = useState(exampleSignal);
  const [parsed, setParsed] = useState<ParsedSignal | null>(null);
  const [parsing, setParsing] = useState(false);
  const [error, setError] = useState("");

  const [symbol, setSymbol] = useState("");
  const [timeframe, setTimeframe] = useState("1h");
  const [analysis, setAnalysis] = useState<AnalyzeResponse | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [tickers, setTickers] = useState<Ticker[]>([]);
  const [botSignals, setBotSignals] = useState<SignalRow[] | null>(null);

  async function loadBotSignals() {
    try {
      setBotSignals(await api.listSignals());
    } catch (error) {
      console.error("Не удалось загрузить сигналы ботов:", error);
    }
  }

  async function loadTickers() {
    try {
      const data = await api.listTickers("bybit", "USDT");
      setTickers(data.slice(0, 50));
    } catch (error) {
      console.error("Не удалось загрузить монеты:", error);
    }
  }

  useEffect(() => {
    void loadTickers();
    void loadBotSignals();
    const interval = setInterval(() => {
      void loadTickers();
      void loadBotSignals();
    }, 60_000);
    return () => clearInterval(interval);
  }, []);

  function findSymbol(tickerSymbol: string): string | undefined {
    return tickers.find(t => t.symbol === tickerSymbol)?.symbol;
  }

  async function parse() {
    setParsing(true);
    setError("");
    try {
      setParsed(await api.parseSignal(text));
    } catch (err) {
      setError(errorMessage(err));
      setParsed(null);
    } finally {
      setParsing(false);
    }
  }

  async function analyze() {
    setAnalyzing(true);
    setError("");
    try {
      const targetSymbol = findSymbol(symbol) || symbol;
      setAnalysis(await api.aiAnalyze({ symbol: targetSymbol, timeframe }));
    } catch (err) {
      setError(errorMessage(err));
      setAnalysis(null);
    } finally {
      setAnalyzing(false);
    }
  }

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Инструменты"
        title="Разбор сигналов"
        description="Вставь текст сигнала из Telegram — разберём вход, стоп и тейки. Или попроси ИИ оценить пару."
      />

      {error ? <Notice tone="danger">{error}</Notice> : null}

      <div className="grid gap-5 xl:grid-cols-2">
        <Card>
          <CardHeader
            title="Парсер сигнала"
            description="Понимает форматы Cornix и обычный текст"
            icon={<Radio size={16} />}
            action={
              <Button size="sm" variant="primary" icon={<WandSparkles size={14} />} loading={parsing} onClick={() => void parse()}>
                Разобрать
              </Button>
            }
          />
          <div className="space-y-4 px-5 py-5">
            <TextareaField
              label="Текст сигнала"
              rows={9}
              value={text}
              onChange={(event) => setText(event.target.value)}
              hint="Пример: BINANCE:BTCUSDT LONG ENTRY 67000 SL 66000 TP1 69000"
            />
            {parsed ? (
              <div className="rounded-xl border border-line bg-panel-2/50 p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone="info">{String(parsed.symbol ?? "—")}</Badge>
                  <Badge tone={parsed.side === "buy" ? "success" : parsed.side === "sell" ? "danger" : "neutral"}>
                    {parsed.side === "buy" ? "Покупка" : parsed.side === "sell" ? "Продажа" : "Нейтрально"}
                  </Badge>
                  <Badge tone="neutral">уверенность {String(parsed.confidence ?? "—")}</Badge>
                </div>
                <dl className="mt-4 grid grid-cols-3 gap-3 text-xs">
                  <div>
                    <dt className="text-muted">Вход</dt>
                    <dd className="mt-1 font-medium text-slate-100">
                      {parsed.entry ? formatPrice(Number(parsed.entry)) : "—"}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-muted">Стоп</dt>
                    <dd className="mt-1 font-medium text-red-300">
                      {parsed.stop_loss ? formatPrice(Number(parsed.stop_loss)) : "—"}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-muted">Тейк</dt>
                    <dd className="mt-1 font-medium text-emerald-300">
                      {parsed.take_profit ? formatPrice(Number(parsed.take_profit)) : "—"}
                    </dd>
                  </div>
                </dl>
              </div>
            ) : (
              <p className="text-xs text-muted">Нажми «Разобрать», чтобы увидеть результат.</p>
            )}
          </div>
        </Card>

        <Card>
          <CardHeader
            title="ИИ-анализ пары"
            description="Технические индикаторы + вердикт Groq"
            icon={<BrainCircuit size={16} />}
            action={
              <Button size="sm" variant="primary" icon={<Sparkles size={14} />} loading={analyzing} onClick={() => void analyze()}>
                Проанализировать
              </Button>
            }
          />
          <div className="space-y-4 px-5 py-5">
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="relative">
                <SelectField
                  label="Символ"
                  value={symbol}
                  onChange={(event) => setSymbol(event.target.value)}
                  options={tickers.map((ticker) => ({
                    value: ticker.symbol,
                    label: `${ticker.symbol} @ ${formatPrice(ticker.price)}`,
                  }))}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="absolute right-2 top-9"
                  onClick={() => {
                    const ticker = tickers.find(t => t.symbol === symbol);
                    if (ticker) {
                      const targetSymbol = findSymbol(symbol) || symbol;
                      setSymbol(targetSymbol);
                    }
                  }}
                >
                  <RefreshCw size={14} />
                </Button>
              </div>
              <SelectField
                label="Таймфрейм"
                value={timeframe}
                onChange={(event) => setTimeframe(event.target.value)}
                options={TIMEFRAMES}
              />
            </div>
            {analysis ? (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={analysis.ai.action === "buy" ? "success" : analysis.ai.action === "sell" ? "danger" : "neutral"}>
                    {analysis.ai.action === "buy" ? "Покупка" : analysis.ai.action === "sell" ? "Продажа" : "Удержание"}
                  </Badge>
                  <Badge tone="info">{analysis.symbol}</Badge>
                  <span className="text-xs text-muted">цена {formatPrice(analysis.price)}</span>
                  <span className="text-xs text-muted">
                    совпадение {(analysis.technical.score * 100).toFixed(0)}%
                  </span>
                </div>
                <ul className="space-y-1.5">
                  {analysis.technical.reasons.map((reason) => (
                    <li key={reason} className="text-xs text-slate-300">
                      {reason}
                    </li>
                  ))}
                </ul>
                <Notice tone={analysis.ai.action === "buy" ? "success" : analysis.ai.action === "sell" ? "danger" : "info"}>
                  <b>ИИ:</b> {analysis.ai.reason || "нет комментария"} · уверенность{" "}
                  {(analysis.ai.confidence * 100).toFixed(0)}%
                </Notice>
              </div>
            ) : (
              <p className="text-xs text-muted">
                Выбери пару и таймфрейм — покажем значения EMA, RSI, объёма и что думает ИИ.
              </p>
            )}
          </div>
        </Card>
      </div>

      <Card>
        <CardHeader
          title="Сигналы ботов"
          description="Что нашли стратегии, что решил ИИ и почему сигнал исполнен или отклонён"
          icon={<Bot size={16} />}
          action={
            <Button size="sm" variant="ghost" icon={<RefreshCw size={14} />} onClick={() => void loadBotSignals()}>
              Обновить
            </Button>
          }
        />
        {botSignals === null ? (
          <p className="px-5 py-5 text-xs text-muted">Загрузка…</p>
        ) : botSignals.length === 0 ? (
          <EmptyState
            title="Сигналов пока нет"
            description="Запущенные боты проверяют рынок каждую минуту. Сетап появится здесь, как только индикаторы сойдутся."
            icon={<Bot size={20} />}
          />
        ) : (
          <SignalsTable signals={botSignals} />
        )}
      </Card>

      <Notice tone="info">
        Парсер только извлекает данные из текста. Чтобы сигнал стал сделкой, он должен прийти в
        запущенного бота или быть подтверждён стратегией и риск-менеджером.
      </Notice>
    </div>
  );
}
