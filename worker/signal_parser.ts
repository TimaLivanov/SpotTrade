/**
 * Telegram-style signal parser.
 *
 * Port of `backend/app/signals/parser.py` — the worker was missing the
 * `/api/v1/signals/parse` route the «Сигналы» page uses, so the «Разобрать»
 * button always got a 404. The formats are the usual ones:
 *
 *     BINANCE:BTCUSDT LONG
 *     ENTRY 67000
 *     SL 66000
 *     TP1 69000 TP2 70000
 *
 *     #ETHUSDT BUY @ 3200 SL 3100 TP 3400
 *     {"symbol": "BTC/USDT", "side": "buy", "entry": 67000, "sl": 66000, "tp": [69000]}
 *
 * A leverage signal is parsed but flagged: spot-only trading cannot use it.
 */

export interface ParsedSignal {
  symbol: string | null;
  side: "buy" | "sell" | null;
  entry: number | null;
  stop_loss: number | null;
  take_profits: number[];
  confidence: number;
  leverage_detected: boolean;
  warnings: string[];
  valid: boolean;
}

const SIDE_WORDS: Record<string, "buy" | "sell"> = {
  LONG: "buy",
  BUY: "buy",
  B: "buy",
  SHORT: "sell",
  SELL: "sell",
  S: "sell",
};

const SYMBOL_PATTERNS = [
  /(?:[A-Z0-9]+:)?([A-Z]{2,15}\/(?:USDT|BUSD|USD|USDC))/,
  /(?:[A-Z0-9]+:)?#?([A-Z]{2,15}(?:USDT|BUSD|USDC))\b/,
];

const LABEL_RE =
  /\b(ENTRY|ENTER|IN|PRICE|SL|STOP\s*LOSS|STOPLOSS|TP\d*|TAKE\s*PROFIT\d*|TP)\b\s*[:=@]?\s*([0-9]+(?:\.[0-9]+)?)/g;
const NUMBER_RE = /(?<![A-Z0-9])([0-9]+(?:\.[0-9]+)?)(?![A-Z0-9])/g;
// «LEVERAGE 20x» and the bare «20X» form.
const LEVERAGE_RE = /\b(?:LEVERAGE|LEV|LEV\.?)\s*[:=]?\s*(\d{1,3})\s*X?\b|\b(\d{1,3})X\b/;

function normalize(text: string): string {
  let cleaned = text.toUpperCase().replace(/,/g, ".");
  cleaned = cleaned.replace(/🟢/g, " LONG ").replace(/🔴/g, " SHORT ");
  cleaned = cleaned.replace(/📈/g, " LONG ").replace(/📉/g, " SHORT ");
  return cleaned.replace(/\s+/g, " ").trim();
}

function findSymbol(text: string): string | null {
  for (const pattern of SYMBOL_PATTERNS) {
    const match = pattern.exec(text);
    if (!match) continue;
    let symbol = match[1];
    if (!symbol.includes("/") && /(USDT|BUSD|USDC)$/.test(symbol)) {
      symbol = `${symbol.slice(0, -4)}/${symbol.slice(-4)}`;
    }
    return symbol;
  }
  return null;
}

function findSide(text: string): "buy" | "sell" | null {
  const tokens = text.match(/[A-Z]+/g) || [];
  for (const token of tokens) {
    if (SIDE_WORDS[token]) return SIDE_WORDS[token];
  }
  return null;
}

function num(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseJsonSignal(text: string): ParsedSignal | null {
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;

  const rawSide = String(data.side ?? data.action ?? "").toLowerCase();
  const side = ["buy", "long", "b"].includes(rawSide)
    ? "buy"
    : ["sell", "short", "s"].includes(rawSide)
      ? "sell"
      : null;
  const entry = num(data.entry ?? data.price);
  const stopLoss = num(data.sl ?? data.stop_loss);
  const rawTp = data.tp ?? data.take_profit ?? [];
  const tpList = Array.isArray(rawTp) ? rawTp : [rawTp];
  const takeProfits = tpList.map(num).filter((v: number | null): v is number => v !== null);
  const leverage = num(data.leverage);
  const leverageDetected = leverage !== null && leverage !== 1;
  const warnings: string[] = [];
  if (leverageDetected) warnings.push("Leverage detected — spot mode ignores leverage");
  const symbol = data.symbol ? String(data.symbol).toUpperCase() : null;
  return {
    symbol,
    side,
    entry,
    stop_loss: stopLoss,
    take_profits: takeProfits,
    confidence: num(data.confidence) ?? 0,
    leverage_detected: leverageDetected,
    warnings,
    valid: Boolean(symbol && side && entry),
  };
}

export function parseSignal(text: string): ParsedSignal {
  const source = String(text || "");
  if (source.trimStart().startsWith("{")) {
    const parsedJson = parseJsonSignal(source);
    if (parsedJson) return parsedJson;
  }

  const normalized = normalize(source);
  let working = normalized;
  const symbol = findSymbol(normalized);
  if (symbol) working = working.replace(symbol, " ");

  const side = findSide(working);
  const warnings: string[] = [];

  const leverageMatch = LEVERAGE_RE.exec(normalized);
  const leverageDetected = Boolean(leverageMatch);
  if (leverageDetected) warnings.push("Leverage detected — spot-only mode will ignore it");

  const labeled: { entry: number[]; sl: number[]; tp: number[] } = { entry: [], sl: [], tp: [] };
  let match: RegExpExecArray | null;
  LABEL_RE.lastIndex = 0;
  while ((match = LABEL_RE.exec(working)) !== null) {
    const value = Number(match[2]);
    if (!Number.isFinite(value)) continue;
    const label = match[1].replace(/\s+/g, "");
    if (["ENTRY", "ENTER", "IN", "PRICE"].includes(label)) labeled.entry.push(value);
    else if (["SL", "STOPLOSS"].includes(label)) labeled.sl.push(value);
    else if (label.startsWith("TP") || label.startsWith("TAKEPROFIT")) labeled.tp.push(value);
  }

  let entry: number | null = labeled.entry[0] ?? null;
  let stopLoss: number | null = labeled.sl[0] ?? null;
  let takeProfits: number[] = labeled.tp;

  if (entry === null || stopLoss === null || !takeProfits.length) {
    let numbers = ((working.match(NUMBER_RE) || []) as string[]).map(Number).filter(Number.isFinite);
    if (leverageMatch) {
      const leverageValue = Number(leverageMatch[1] || leverageMatch[2]);
      numbers = numbers.filter((n) => n !== leverageValue);
    }
    if (entry === null && numbers.length) entry = numbers.shift() ?? null;
    if (stopLoss === null && numbers.length) stopLoss = numbers.shift() ?? null;
    if (!takeProfits.length) takeProfits = numbers.slice(0, 3);
  }

  if (side === "sell") warnings.push("SELL/SHORT signal: spot mode can only sell an existing position");

  let confidence = 0;
  if (entry) {
    confidence = 0.4;
    if (stopLoss) {
      confidence = 0.6;
      if (takeProfits.length) confidence = 0.8;
    }
  }

  return {
    symbol,
    side,
    entry,
    stop_loss: stopLoss,
    take_profits: takeProfits,
    confidence,
    leverage_detected: leverageDetected,
    warnings,
    valid: Boolean(symbol && side && entry && !leverageDetected),
  };
}
