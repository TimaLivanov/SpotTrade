from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field


class ORMModel(BaseModel):
    model_config = ConfigDict(from_attributes=True)


class ExchangeAccountCreate(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    exchange: str
    api_key: str = Field(min_length=1)
    api_secret: str = Field(min_length=1)
    passphrase: str | None = None
    is_testnet: bool = False


class ExchangeAccountOut(ORMModel):
    id: int
    name: str
    exchange: str
    is_testnet: bool
    is_active: bool
    created_at: datetime


class BotCreate(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    mode: str = Field(pattern="^(signal|copy|ai)$")
    exchange_account_id: int
    symbols: list[str] = Field(default_factory=list)
    strategy_id: int | None = None
    leader_id: int | None = None
    config: dict = Field(default_factory=dict)


class BotOut(ORMModel):
    id: int
    name: str
    mode: str
    status: str
    exchange_account_id: int
    symbols: list[str]
    strategy_id: int | None
    leader_id: int | None
    config: dict
    created_at: datetime


class StrategyCreate(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    kind: str = Field(pattern="^(ta|ai|manual)$")
    description: str = ""
    params: dict = Field(default_factory=dict)
    is_active: bool = True


class StrategyOut(ORMModel):
    id: int
    name: str
    kind: str
    description: str
    params: dict
    is_active: bool


class CopyLeaderCreate(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    exchange: str
    api_key: str
    api_secret: str
    passphrase: str | None = None
    copy_amount_quote: float = Field(default=100.0, gt=0)
    max_positions: int = Field(default=5, ge=1)


class CopyLeaderOut(ORMModel):
    id: int
    name: str
    exchange: str
    is_active: bool
    copy_amount_quote: float
    max_positions: int


class ParsedSignal(BaseModel):
    symbol: str | None = None
    side: str | None = None  # buy | sell | hold
    entry: float | None = None
    stop_loss: float | None = None
    take_profits: list[float] = Field(default_factory=list)
    confidence: float = 0.0
    leverage_detected: bool = False
    warnings: list[str] = Field(default_factory=list)
    valid: bool = False


class SignalParseRequest(BaseModel):
    text: str = Field(min_length=1)


class SignalCreate(BaseModel):
    text: str | None = None
    bot_id: int | None = None
    source: str = "manual"
    parsed: dict | None = None


class SignalOut(ORMModel):
    id: int
    bot_id: int | None
    source: str
    raw_text: str | None
    parsed: dict | None
    status: str
    error: str | None
    created_at: datetime


class TradeOut(ORMModel):
    id: int
    bot_id: int | None
    symbol: str
    side: str
    amount: float
    price: float
    status: str
    is_dry_run: bool
    pnl: float | None
    reason: str | None
    created_at: datetime


class PositionOut(ORMModel):
    id: int
    exchange_account_id: int
    bot_id: int | None
    symbol: str
    amount: float
    avg_price: float
    updated_at: datetime


class EventLogOut(ORMModel):
    id: int
    level: str
    message: str
    bot_id: int | None
    created_at: datetime


class PortfolioSummary(BaseModel):
    dry_run: bool
    open_positions: int
    total_trades: int
    winning_trades: int
    realized_pnl: float
    win_rate: float
    bot_count: int
    running_bots: int


class HealthOut(BaseModel):
    status: str
    app: str
    spot_only: bool
    dry_run: bool
    exchanges: list[str]
