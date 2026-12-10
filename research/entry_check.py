"""Local pre-check of the AdaptiveTrend entry filters (research, no worker).

Reads OKX public candles from this machine (allowed: research goes straight to
the venue, never through the worker's request budget) and prints, for each
coin, the same numbers the engine will look at on the next 4h close:
4h trend, 4h momentum ROC(22), relative strength vs BTC over 15 days and the
coin's own 7-day return.
"""
import json
import os
import ssl
import sys
import urllib.request

PROXY = os.environ.get("HTTPS_PROXY") or "http://127.0.0.1:8900"
# The local proxy terminates TLS with its own certificate; this research script
# only reads public candles, so verification is switched off for it.
CTX = ssl._create_unverified_context()  # noqa: SLF001
OPENER = urllib.request.build_opener(
    urllib.request.ProxyHandler({"http": PROXY, "https": PROXY}),
    urllib.request.HTTPSHandler(context=CTX),
)

LOOKBACK = 22
RS_DAYS = 15
RS_MIN = 1.0
COIN_MOMENTUM_DAYS = 7


def candles(inst, bar, limit=300):
    url = f"https://www.okx.com/api/v5/market/candles?instId={inst}&bar={bar}&limit={limit}"
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with OPENER.open(req, timeout=20) as r:
        data = json.load(r)
    if data.get("code") != "0":
        raise RuntimeError(data)
    rows = list(reversed(data["data"]))
    return [
        {
            "ts": int(x[0]),
            "open": float(x[1]),
            "high": float(x[2]),
            "low": float(x[3]),
            "close": float(x[4]),
            "volume": float(x[5]),
        }
        for x in rows
    ]


def ema(values, period):
    out = [None] * len(values)
    if not values:
        return out
    k = 2 / (period + 1)
    acc = values[0]
    out[0] = acc
    for i in range(1, len(values)):
        acc = values[i] * k + acc * (1 - k)
        out[i] = acc
    return out


def atr_ema(bars, period=14):
    tr = []
    for i, c in enumerate(bars):
        if i == 0:
            tr.append(c["high"] - c["low"])
        else:
            pc = bars[i - 1]["close"]
            tr.append(max(c["high"] - c["low"], abs(c["high"] - pc), abs(c["low"] - pc)))
    return ema(tr, period)


def sma(values, period):
    if len(values) < period:
        return None
    return sum(values[-period:]) / period


def trend4h(bars):
    if len(bars) < 27:
        return None, None
    closes = [b["close"] for b in bars]
    fast = sma(closes, 12)
    slow = sma(closes, 26)
    price = closes[-1]
    spread = (fast - slow) / slow * 100
    atr = atr_ema(bars, 14)[-1]
    atr_pct = (atr / price) * 100 if atr and price else 0.6
    band = min(1.5, max(0.15, 0.5 * atr_pct))
    trend = "up" if spread > band else "down" if spread < -band else "flat"
    return trend, round(spread, 2)


def roc(values, n):
    if len(values) <= n:
        return None
    base = values[-1 - n]
    return (values[-1] - base) / base * 100 if base > 0 else None


def rs(asset, bench, n):
    if len(asset) <= n or len(bench) <= n:
        return None
    a0, a1 = asset[-1 - n], asset[-1]
    b0, b1 = bench[-1 - n], bench[-1]
    return (a1 / a0) / (b1 / b0)


def completed_daily(bars):
    # Drop the day still forming, like the engine's closedCloses().
    return [b["close"] for b in bars[:-1]]


def main(symbols):
    btc4h = candles("BTC-USDT", "4H", 300)[:-1]
    btc_daily = completed_daily(candles("BTC-USDT", "1D", 90))
    print(f"BTC 4h trend: {trend4h(btc4h)}  (gate is OFF for this strategy)")
    print(f"{'coin':10} {'4h trend':>14} {'ROC22':>8} {'RS15':>7} {'7d':>8}  verdict")
    for sym in symbols:
        inst = sym.replace("/", "-")
        try:
            h4 = candles(inst, "4H", 300)[:-1]
            daily = completed_daily(candles(inst, "1D", 90))
        except Exception as exc:  # noqa: BLE001 - research script
            print(f"{sym:10} {'ERR':>14}  {exc}")
            continue
        trend, spread = trend4h(h4)
        mom = roc([b["close"] for b in h4], LOOKBACK)
        r = rs(daily, btc_daily, RS_DAYS)
        own7 = roc(daily, COIN_MOMENTUM_DAYS)
        fails = []
        if trend == "down":
            fails.append("4h вниз")
        if mom is None or mom <= 0:
            fails.append("момент ≤0")
        if r is None or r < RS_MIN:
            fails.append("слабее BTC")
        if own7 is None or own7 <= 0:
            fails.append("7д ≤0")
        verdict = "ПРОЙДЁТ (при прочих равных)" if not fails else "нет: " + ", ".join(fails)
        print(
            f"{sym:10} {str(trend)+' '+str(spread):>14} "
            f"{(f'{mom:7.2f}' if mom is not None else '   n/a'):>8} "
            f"{(f'{r:6.2f}' if r is not None else '  n/a'):>7} "
            f"{(f'{own7:7.1f}' if own7 is not None else '    n/a'):>8}  {verdict}"
        )


if __name__ == "__main__":
    main(sys.argv[1:] or ["ETH/USDT", "SOL/USDT", "BTC/USDT"])
