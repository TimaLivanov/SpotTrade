from __future__ import annotations

import uuid
from typing import Any

import ccxt.async_support as ccxt

from app.config import settings


class SpotOnlyError(ValueError):
    """Raised if anything tries to use a non-spot market or leverage."""


class SpotGateway:
    """Unified CCXT gateway with hard spot-only enforcement and dry-run support."""

    def __init__(
        self,
        exchange_id: str,
        api_key: str,
        api_secret: str,
        password: str | None = None,
        is_testnet: bool = False,
        dry_run: bool | None = None,
    ) -> None:
        if exchange_id not in settings.exchange_list:
            raise SpotOnlyError(f"Exchange {exchange_id!r} is not allowed")

        exchange_class = getattr(ccxt, exchange_id, None)
        if exchange_class is None:
            raise SpotOnlyError(f"CCXT has no exchange {exchange_id!r}")

        config: dict[str, Any] = {
            "apiKey": api_key,
            "secret": api_secret,
            "enableRateLimit": True,
            "timeout": 20_000,
            # Never allow the client to switch to futures/margin by default.
            "options": {"defaultType": "spot"},
        }
        if password:
            config["password"] = password

        self.client = exchange_class(config)
        if is_testnet:
            try:
                self.client.set_sandbox_mode(True)
            except Exception:
                # Some exchanges have no sandbox; fail closed rather than trading live.
                raise SpotOnlyError(f"{exchange_id} does not support sandbox/testnet mode")
        self.exchange_id = exchange_id
        self.dry_run = settings.dry_run if dry_run is None else dry_run
        self.markets: dict[str, Any] = {}
        self._free_quote = 0.0

    async def connect(self) -> "SpotGateway":
        self.markets = await self.client.load_markets()
        return self

    def require_spot(self, symbol: str) -> dict[str, Any]:
        market = self.markets.get(symbol) or (self.client.markets or {}).get(symbol)
        if market is None:
            raise SpotOnlyError(f"Unknown symbol {symbol!r} on {self.exchange_id}")
        if not market.get("spot") or market.get("contract"):
            raise SpotOnlyError(f"{symbol} is not a spot market — derivatives are disabled")
        return market

    async def ticker_price(self, symbol: str) -> float:
        self.require_spot(symbol)
        ticker = await self.client.fetch_ticker(symbol)
        price = ticker.get("last") or ticker.get("close") or ticker.get("bid")
        if not price:
            raise RuntimeError(f"No price available for {symbol}")
        return float(price)

    async def fetch_ohlcv(
        self, symbol: str, timeframe: str = "1h", limit: int = 200
    ) -> list[list[Any]]:
        self.require_spot(symbol)
        candles = await self.client.fetch_ohlcv(symbol, timeframe=timeframe, limit=limit)
        return [list(c) for c in candles]

    async def fetch_balance(self) -> dict[str, Any]:
        return await self.client.fetch_balance()

    async def refresh_balance(self, quote: str = "USDT") -> float:
        balance = await self.fetch_balance()
        self._free_quote = float((balance.get(quote) or {}).get("free") or 0.0)
        return self._free_quote

    @property
    def free_quote(self) -> float:
        """Free quote balance, populated by refresh_balance()."""
        return self._free_quote

    async def create_market_buy(self, symbol: str, quote_amount: float) -> dict[str, Any]:
        """Buy `quote_amount` worth of base asset at market price. Spot only."""
        market = self.require_spot(symbol)
        if quote_amount <= 0:
            raise ValueError("quote_amount must be positive")
        price = await self.ticker_price(symbol)
        amount = float(self.client.amount_to_precision(symbol, quote_amount / price))
        min_amount = float((market.get("limits") or {}).get("amount", {}).get("min") or 0)
        if amount < min_amount:
            raise ValueError(f"{symbol} minimum order amount is {min_amount}, got {amount}")

        if self.dry_run:
            return self._dry_order(symbol, "buy", amount, price, quote_amount)

        # CCXT maps this to the correct spot semantics on every supported exchange.
        # No leverage, no margin, no position params are ever passed.
        return await self.client.create_market_buy_order(symbol, quote_amount)

    async def create_market_sell(self, symbol: str, base_amount: float) -> dict[str, Any]:
        """Sell `base_amount` of the base asset at market price. Spot only."""
        market = self.require_spot(symbol)
        if base_amount <= 0:
            raise ValueError("base_amount must be positive")
        amount = float(self.client.amount_to_precision(symbol, base_amount))
        min_amount = float((market.get("limits") or {}).get("amount", {}).get("min") or 0)
        if amount < min_amount:
            raise ValueError(f"{symbol} minimum order amount is {min_amount}, got {amount}")

        if self.dry_run:
            price = await self.ticker_price(symbol)
            return self._dry_order(symbol, "sell", amount, price, amount * price)

        return await self.client.create_market_sell_order(symbol, amount)

    async def fetch_recent_trades(self, symbol: str, limit: int = 50) -> list[dict[str, Any]]:
        self.require_spot(symbol)
        return await self.client.fetch_my_trades(symbol, limit=limit)

    async def fetch_open_orders(self, symbol: str | None = None) -> list[dict[str, Any]]:
        if symbol:
            self.require_spot(symbol)
        return await self.client.fetch_open_orders(symbol)

    async def cancel_order(self, order_id: str, symbol: str) -> dict[str, Any]:
        self.require_spot(symbol)
        return await self.client.cancel_order(order_id, symbol)

    async def close(self) -> None:
        await self.client.close()

    @staticmethod
    def _dry_order(
        symbol: str, side: str, amount: float, price: float, cost: float
    ) -> dict[str, Any]:
        return {
            "id": f"dry-{uuid.uuid4().hex[:12]}",
            "symbol": symbol,
            "side": side,
            "type": "market",
            "amount": amount,
            "price": price,
            "cost": cost,
            "status": "filled",
            "info": {"dry_run": True},
        }
