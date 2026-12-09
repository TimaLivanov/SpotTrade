from functools import lru_cache

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env", env_file_encoding="utf-8", extra="ignore", case_sensitive=False
    )

    app_name: str = "Spot Trader"
    debug: bool = True
    api_key: str = "dev-key-change-me"
    database_url: str = "sqlite+aiosqlite:///./trader.db"
    encryption_key: str = ""

    dry_run: bool = True
    allowed_exchanges: str = "binance,bybit,okx"

    scan_interval_seconds: int = 60
    symbols: str = "BTC/USDT,ETH/USDT"
    default_risk_per_trade_pct: float = 1.0
    max_open_trades: int = 5
    max_position_quote_pct: float = 20.0
    min_confidence: float = 0.6
    daily_loss_limit_pct: float = 5.0

    openai_api_key: str = ""
    openai_base_url: str = "https://api.openai.com/v1"
    openai_model: str = "gpt-4o-mini"
    ai_analysis_timeout_seconds: int = 20

    bot_token: str = ""
    api_base_url: str = "http://localhost:8000/api/v1"

    @field_validator("allowed_exchanges", "symbols")
    @classmethod
    def _strip_spaces(cls, value: str) -> str:
        return value.replace(" ", "")

    @property
    def exchange_list(self) -> list[str]:
        return [x for x in self.allowed_exchanges.split(",") if x]

    @property
    def symbol_list(self) -> list[str]:
        return [x for x in self.symbols.split(",") if x]

    @property
    def is_spot_only(self) -> bool:
        """Hard guarantee: the app never uses margin or derivatives endpoints."""
        return True


@lru_cache
def get_settings() -> Settings:
    return Settings()


settings = get_settings()
