from app.signals.parser import parse_signal


def test_telegram_long_signal():
    text = """BINANCE:BTCUSDT LONG
ENTRY 67000
SL 66000
TP1 69000 TP2 70000"""
    parsed = parse_signal(text)
    assert parsed.valid is True
    assert parsed.symbol == "BTC/USDT"
    assert parsed.side == "buy"
    assert parsed.entry == 67000
    assert parsed.stop_loss == 66000
    assert parsed.take_profits == [69000, 70000]
    assert parsed.confidence >= 0.8


def test_leverage_is_flagged():
    parsed = parse_signal("#ETHUSDT LONG 10x entry 3200 sl 3100 tp 3400")
    assert parsed.leverage_detected is True
    assert parsed.valid is False
    assert any("Leverage" in w for w in parsed.warnings)


def test_json_signal():
    text = '{"symbol":"SOL/USDT","action":"buy","entry":150,"sl":145,"tp":[160]}'
    parsed = parse_signal(text)
    assert parsed.valid is True
    assert parsed.symbol == "SOL/USDT"
    assert parsed.take_profits == [160.0]


def test_short_signal_warning():
    parsed = parse_signal("SHORT BTCUSDT ENTRY 60000 SL 62000 TP 56000")
    assert parsed.side == "sell"
    assert parsed.valid is True
    assert any("spot" in w.lower() for w in parsed.warnings)
