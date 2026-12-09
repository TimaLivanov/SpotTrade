"""Telegram-style signal parser.

Supports common formats such as:

    BINANCE:BTCUSDT LONG
    ENTRY 67000
    SL 66000
    TP1 69000 TP2 70000

    #ETHUSDT BUY @ 3200 SL 3100 TP 3400
    {"symbol": "BTC/USDT", "side": "buy", "entry": 67000, "sl": 66000, "tp": [69000]}

Leverage signals are parsed but flagged: spot-only trading cannot use leverage.
"""

from __future__ import annotations

import json
import re

from app.schemas import ParsedSignal

_SIDE_WORDS = {
    "LONG": "buy",
    "BUY": "buy",
    "B": "buy",
    "SHORT": "sell",
    "SELL": "sell",
    "S": "sell",
}
_SYMBOL_PATTERNS = [
    re.compile(r"(?:[A-Z0-9]+:)?([A-Z]{2,15}/(?:USDT|BUSD|USD|USDC))"),
    re.compile(r"(?:[A-Z0-9]+:)?#?([A-Z]{2,15}(?:USDT|BUSD|USDC))\b"),
]
_LABEL_RE = re.compile(
    r"\b(ENTRY|ENTER|IN|PRICE|SL|STOP\s*LOSS|STOPLOSS|TP\d*|TAKE\s*PROFIT\d*|TP)\b"
    r"\s*[:=@]?\s*([0-9]+(?:\.[0-9]+)?)"
)
_NUMBER_RE = re.compile(r"(?<![A-Z0-9])([0-9]+(?:\.[0-9]+)?)(?![A-Z0-9])")
_LEVERAGE_RE = re.compile(r"\b(?:LEVERAGE|LEV|LEV\.?)\s*[:=]?\s*(\d{1,3})\s*X?\b|\b(\d{1,3})X\b")


def _normalize(text: str) -> str:
    cleaned = text.upper().replace(",", ".")
    cleaned = cleaned.replace("🟢", " LONG ").replace("🔴", " SHORT ")
    cleaned = cleaned.replace("📈", " LONG ").replace("📉", " SHORT ")
    return re.sub(r"\s+", " ", cleaned).strip()


def _find_symbol(text: str) -> str | None:
    for pattern in _SYMBOL_PATTERNS:
        match = pattern.search(text)
        if match:
            symbol = match.group(1)
            if symbol.endswith(("USDT", "BUSD", "USDC")) and "/" not in symbol:
                symbol = f"{symbol[:-4]}/{symbol[-4:]}"
            return symbol
    return None


def _find_side(text: str) -> str | None:
    for token in re.findall(r"[A-Z]+", text):
        if token in _SIDE_WORDS:
            return _SIDE_WORDS[token]
    return None


def _parse_json(text: str) -> ParsedSignal | None:
    try:
        data = json.loads(text)
    except (ValueError, TypeError):
        return None
    if not isinstance(data, dict):
        return None

    raw_side = str(data.get("side") or data.get("action") or "").lower()
    side = "buy" if raw_side in {"buy", "long", "b"} else "sell" if raw_side in {"sell", "short", "s"} else None
    entry = data.get("entry") or data.get("price")
    sl = data.get("sl") or data.get("stop_loss")
    tp = data.get("tp") or data.get("take_profit") or []
    if isinstance(tp, (int, float)):
        tp = [tp]
    warnings: list[str] = []
    if data.get("leverage") and float(data["leverage"]) != 1:
        warnings.append("Leverage detected — spot mode ignores leverage")
    parsed = ParsedSignal(
        symbol=str(data["symbol"]).upper() if data.get("symbol") else None,
        side=side,
        entry=float(entry) if entry else None,
        stop_loss=float(sl) if sl else None,
        take_profits=[float(x) for x in tp] if isinstance(tp, list) else [],
        confidence=float(data.get("confidence") or 0.0),
        leverage_detected=bool(data.get("leverage") and float(data["leverage"]) != 1),
        warnings=warnings,
    )
    parsed.valid = bool(parsed.symbol and parsed.side and parsed.entry)
    return parsed


def parse_signal(text: str) -> ParsedSignal:
    if text.lstrip().startswith("{"):
        parsed_json = _parse_json(text)
        if parsed_json is not None:
            return parsed_json

    normalized = _normalize(text)
    working = normalized
    symbol = _find_symbol(normalized)
    if symbol:
        working = working.replace(symbol, " ")

    side = _find_side(working)
    warnings: list[str] = []

    leverage_match = _LEVERAGE_RE.search(normalized)
    leverage_detected = bool(leverage_match)
    if leverage_detected:
        warnings.append("Leverage detected — spot-only mode will ignore it")

    labeled: dict[str, list[float]] = {"entry": [], "sl": [], "tp": []}
    for label, value in _LABEL_RE.findall(working):
        number = float(value)
        label_key = re.sub(r"\s+", "", label)
        if label_key in {"ENTRY", "ENTER", "IN", "PRICE"}:
            labeled["entry"].append(number)
        elif label_key in {"SL", "STOPLOSS"}:
            labeled["sl"].append(number)
        elif label_key.startswith("TP") or label_key.startswith("TAKEPROFIT"):
            labeled["tp"].append(number)

    entry = labeled["entry"][0] if labeled["entry"] else None
    stop_loss = labeled["sl"][0] if labeled["sl"] else None
    take_profits = labeled["tp"]

    if entry is None or stop_loss is None or not take_profits:
        numbers = [float(n) for n in _NUMBER_RE.findall(working)]
        if leverage_match:
            leverage_value = leverage_match.group(1) or leverage_match.group(2)
            numbers = [n for n in numbers if n != float(leverage_value)]
        if entry is None and numbers:
            entry = numbers.pop(0)
        if stop_loss is None and numbers:
            stop_loss = numbers.pop(0)
        if not take_profits:
            take_profits = numbers[:3]

    if side == "sell":
        warnings.append("SELL/SHORT signal: spot mode can only sell an existing position")

    confidence = 0.0
    if entry:
        confidence = 0.4
        if stop_loss:
            confidence = 0.6
            if take_profits:
                confidence = 0.8

    parsed = ParsedSignal(
        symbol=symbol,
        side=side,
        entry=entry,
        stop_loss=stop_loss,
        take_profits=take_profits,
        confidence=confidence,
        leverage_detected=leverage_detected,
        warnings=warnings,
        valid=bool(symbol and side and entry and not leverage_detected),
    )
    return parsed
