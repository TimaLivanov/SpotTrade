import pytest

from app.exchanges.gateway import SpotGateway, SpotOnlyError


def _gateway() -> SpotGateway:
    gw = SpotGateway("binance", "key", "secret", dry_run=True)
    gw.markets = {
        "BTC/USDT": {"symbol": "BTC/USDT", "spot": True, "contract": False},
        "BTC/USDT:USDT": {"symbol": "BTC/USDT:USDT", "spot": False, "contract": True},
    }
    return gw


def test_spot_market_allowed():
    assert _gateway().require_spot("BTC/USDT")["spot"] is True


def test_perp_market_rejected():
    with pytest.raises(SpotOnlyError):
        _gateway().require_spot("BTC/USDT:USDT")


def test_unknown_market_rejected():
    with pytest.raises(SpotOnlyError):
        _gateway().require_spot("FAKE/USDT")


def test_dry_run_by_default():
    assert _gateway().dry_run is True
