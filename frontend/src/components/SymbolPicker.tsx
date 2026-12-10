"use client";

import { useEffect, useMemo, useState } from "react";
import { Check, Plus, Search, X } from "lucide-react";
import { api, errorMessage } from "@/lib/api";
import type { TopCoin } from "@/lib/types";
import { cn, formatCompact, formatPrice } from "@/lib/utils";

/** "btc-usdt" / "BTCUSDT" → "BTC/USDT" (the venue check on save has the final word). */
const BLOCKED_BASES = new Set([
  "USDT", "USDC", "DAI", "TUSD", "FDUSD", "USDE", "USDD", "PYUSD", "BUSD", "USDP", "GUSD",
  "FRAX", "LUSD", "SUSD", "EURC", "EURT", "EURS", "USTC", "USDS", "USD1", "RLUSD", "XAUT", "PAXG",
  "WBTC", "WETH", "WBNB", "STETH", "WSTETH", "WBETH", "CBETH", "RETH", "METH", "STSOL", "JITOSOL", "MSOL",
]);

function canonical(raw: string, quote: string): string {
  const s = raw.trim().toUpperCase().replace("-", "/");
  if (s.includes("/")) return s;
  return s.endsWith(quote) && s.length > quote.length ? `${s.slice(0, -quote.length)}/${quote}` : `${s}/${quote}`;
}

interface SymbolPickerProps {
  value: string[];
  onChange: (symbols: string[]) => void;
  exchange?: string;
  quote?: string;
  active?: boolean;
}

/**
 * Manual coin picker: the venue's most liquid spot coins (by 24h turnover) as a
 * searchable checklist, plus a free-text field for any other pair the venue
 * lists. No presets — a bot that should pick coins itself uses auto-select.
 */
export function SymbolPicker({ value, onChange, exchange = "bybit", quote = "USDT", active = true }: SymbolPickerProps) {
  const [coins, setCoins] = useState<TopCoin[]>([]);
  const [meta, setMeta] = useState<{ source?: string; pairs_total?: number } | null>(null);
  // Which venue the cached list belongs to; a change of exchange must reload it.
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [manual, setManual] = useState("");
  const [manualError, setManualError] = useState<string | null>(null);
  const cacheKey = `${exchange}|${quote}`;

  useEffect(() => {
    if (!active || loadedFor === cacheKey) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    api
      .symbolTop(exchange, quote, 60)
      .then((response) => {
        if (cancelled) return;
        setCoins(response.coins ?? []);
        setMeta({ source: response.source, pairs_total: response.pairs_total });
        setLoadedFor(cacheKey);
      })
      .catch((cause) => {
        if (!cancelled) setError(errorMessage(cause));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [active, cacheKey, loadedFor, exchange, quote]);

  const selected = useMemo(() => new Set(value), [value]);

  function toggle(symbol: string) {
    if (selected.has(symbol)) onChange(value.filter((item) => item !== symbol));
    else onChange([...value, symbol]);
  }

  function addManual() {
    const raw = manual.trim().toUpperCase();
    if (!raw) return;
    const symbol = canonical(raw, quote);
    if (!/^[A-Z0-9]+\/[A-Z0-9]+$/.test(symbol)) {
      setManualError("Формат: BTC или BTC/USDT");
      return;
    }
    const base = symbol.split("/")[0];
    if (BLOCKED_BASES.has(base)) {
      setManualError("Стейблы, wrapped и производные монеты торговать нельзя");
      return;
    }
    if (selected.has(symbol)) {
      setManualError("Уже в списке");
      return;
    }
    onChange([...value, symbol]);
    setManual("");
    setManualError(null);
  }

  const visible = useMemo(() => {
    const needle = query.trim().toUpperCase();
    if (!needle) return coins;
    return coins.filter((coin) => coin.symbol.includes(needle));
  }, [coins, query]);

  const extra = value.filter((symbol) => !coins.some((coin) => coin.symbol === symbol));

  return (
    <div className="space-y-3">
      <div className="rounded-xl border border-line/70 bg-[#0b111b]">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line/70 px-3 py-2">
          <p className="text-[11px] text-muted">
            Выбрано: <span className="font-semibold text-white">{value.length}</span>
            {coins.length ? <span className="ml-2">· топ-{coins.length} по обороту за 24 ч</span> : null}
          </p>
          <div className="flex items-center gap-2">
            <label className="flex items-center gap-1.5 rounded-md border border-line bg-panel px-2 py-1 text-[11px] text-muted focus-within:border-accent/60">
              <Search size={12} />
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Поиск"
                className="w-24 bg-transparent text-slate-100 outline-none placeholder:text-[#5d6a7e]"
              />
            </label>
            <div className="flex items-center gap-1">
              <input
                value={manual}
                onChange={(event) => {
                  setManual(event.target.value);
                  setManualError(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    addManual();
                  }
                }}
                placeholder="Своя монета"
                className="w-28 rounded-md border border-line bg-panel px-2 py-1 text-[11px] text-slate-100 outline-none placeholder:text-[#5d6a7e] focus:border-accent/60"
              />
              <button
                type="button"
                onClick={addManual}
                disabled={!manual.trim()}
                className="inline-flex items-center gap-1 rounded-md border border-line bg-panel px-2 py-1 text-[11px] text-slate-200 transition-colors hover:border-accent/40 hover:text-accent disabled:opacity-40"
              >
                <Plus size={12} />
                Добавить
              </button>
            </div>
          </div>
        </div>
        {manualError ? <p className="px-3 pt-2 text-[11px] text-danger">{manualError}</p> : null}
        {loading ? <p className="px-3 py-4 text-[11px] text-muted">Загружаю список монет с биржи…</p> : null}
        {error ? <p className="px-3 py-4 text-[11px] text-danger">Не удалось загрузить список: {error}</p> : null}
        {!loading && !error && coins.length ? (
          <ul className="grid max-h-56 gap-px overflow-y-auto p-1 sm:grid-cols-2">
            {visible.map((coin) => {
              const checked = selected.has(coin.symbol);
              return (
                <li key={coin.symbol}>
                  <button
                    type="button"
                    onClick={() => toggle(coin.symbol)}
                    className={cn(
                      "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors",
                      checked ? "bg-accent/10 text-white" : "text-slate-300 hover:bg-white/5",
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <span
                        className={cn(
                          "flex h-4 w-4 shrink-0 items-center justify-center rounded border",
                          checked ? "border-accent bg-accent text-[#04120d]" : "border-line",
                        )}
                      >
                        {checked ? <Check size={11} strokeWidth={3} /> : null}
                      </span>
                      <span className="truncate font-medium">{coin.symbol}</span>
                    </span>
                    <span className="flex shrink-0 items-center gap-2 text-[10px] tabular-nums text-muted">
                      <span>{formatPrice(coin.price)}</span>
                      <span className={coin.change24h >= 0 ? "text-emerald-300" : "text-red-300"}>
                        {coin.change24h >= 0 ? "+" : ""}
                        {coin.change24h.toFixed(1)}%
                      </span>
                      <span title="Объём за 24 ч">{formatCompact(coin.volumeQuote24h)}</span>
                    </span>
                  </button>
                </li>
              );
            })}
            {!visible.length ? <li className="col-span-full px-3 py-3 text-[11px] text-muted">Ничего не найдено — добавь монету вручную выше.</li> : null}
          </ul>
        ) : null}
        {extra.length ? (
          <div className="flex flex-wrap gap-1 border-t border-line/70 px-3 py-2">
            {extra.map((symbol) => (
              <span
                key={symbol}
                className="inline-flex items-center gap-1 rounded-full border border-line bg-panel-2 px-2 py-0.5 text-[10px] text-slate-200"
              >
                {symbol}
                <button type="button" onClick={() => toggle(symbol)} aria-label={`Убрать ${symbol}`}>
                  <X size={10} />
                </button>
              </span>
            ))}
          </div>
        ) : null}
      </div>

      <p className="text-[11px] leading-relaxed text-muted">
        Отметь монеты из списка или добавь свою тикером — при сохранении проверяется, что пара есть на бирже.
        {meta?.source ? (
          <>
            {" "}
            Список пар: <span className="text-slate-300">{meta.source.toUpperCase()}</span>
            {meta.pairs_total ? ` (${meta.pairs_total} спот-пар)` : ""}, без стейблкоинов и деривативов.
          </>
        ) : null}
      </p>
    </div>
  );
}
