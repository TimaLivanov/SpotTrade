# Spot Trader

Spot-only платформа для криптоторговли в духе Cornix: **signal-бот**, **копи-трейдинг** и встроенный **Strategy Engine с ИИ-анализом**. Никаких фьючерсов, плечей и маржинальных позиций — это гарантировано на уровне шлюза биржи.

> ⚠️ **Не инвестиционный совет.** Код предназначен для обучения и прототипирования. По умолчанию включён `DRY_RUN=true` — реальные ордера не отправляются.

## Что внутри

| Компонент | Технологии | Назначение |
|---|---|---|
| Backend API | FastAPI, SQLAlchemy 2.0, SQLite/PostgreSQL | Управление аккаунтами, ботами, стратегиями, сделками |
| Strategy Engine | pandas + кастомные стратегии | EMA/RSI/ATR тренд-фоллоу и **AI Analyst** (OpenAI-совместимый API) |
| Risk Manager | собственная логика | Лимит на сделку, макс. число позиций, дневной лимит убытка, отбор Confidence |
| Exchange Gateway | CCXT async (Binance / Bybit / OKX) | Единый слой спот-торговли, жёсткая проверка `market['spot']` |
| Copy Trading | CCXT `fetchMyTrades` | Копирование спот-сделок лидера с дедупликацией по ID |
| Telegram bot | aiogram 3 | `/start`, `/status`, `/trades`, `/positions`, `/signal`, кнопки start/stop |
| Dashboard | Next.js 15, TypeScript, Tailwind v4 | Кривая доходности, боты, биржи, стратегии, разбор сигналов |

## Архитектура

```
Telegram ──HTTP──┐
Web dashboard ──┼──> FastAPI ──> Strategy Engine ──> Risk Manager ──> SpotGateway (CCXT)
Scheduler ───────┘        │             │                  │
                          └── DB ◄───────┴──────────────────┘
                                  (accounts / bots / signals / trades / positions / logs)
```

**Принципы безопасности:**
- `SpotGateway.require_spot()` отклоняет любой рынок без флага `spot` и контракты.
- В конфиг CCXT передаётся `defaultType: 'spot'`; параметры `leverage`, `margin` и position-mode никогда не передаются.
- Сигналы с `Leverage/10x` отклоняются Risk Manager.
- API-ключи и секреты шифруются Fernet (`ENCRYPTION_KEY`), в API они никогда не возвращаются.
- `DRY_RUN=true` по умолчанию; в dry-run ордера симулируются, но вся логика и БД работают как в реале.

## Быстрый старт

### 1. Backend

```bash
cd backend
python -m venv .venv && source .venv/bin/activate
pip install -e .
cp .env.example .env
# ОБЯЗАТЕЛЬНО сгенерируйте ключ шифрования:
python -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"
# вставьте результат в ENCRYPTION_KEY в .env
uvicorn app.main:app --reload
```

API доступно на `http://localhost:8000`, Swagger UI — `/docs`. При первом запуске создаётся `trader.db` и три встроенные стратегии.

### 2. Frontend

```bash
cd frontend
npm install
echo "NEXT_PUBLIC_API_URL=http://localhost:8000/api/v1" > .env.local
npm run dev
```

Дашборд: `http://localhost:3000`.

### 3. Telegram bot

```bash
# в backend/.env: BOT_TOKEN=..., API_BASE_URL=http://localhost:8000/api/v1
cd backend
python run_telegram.py
```

### 4. Через Docker

```bash
cp backend/.env.example backend/.env   # и заполните ENCRYPTION_KEY
docker compose up --build
```

## Типовой сценарий

1. `POST /api/v1/exchanges` — добавить Binance/Bybit/OKX спот-аккаунт (можно testnet).
2. `POST /api/v1/bots` — создать бота (`mode: signal`, `copy` или `ai`) с символами `["BTC/USDT"]`.
3. `POST /api/v1/bots/{id}/start`.
4. `POST /api/v1/signals` с текстом из Telegram-канала — для signal-бота.
5. Для AI-ботаStrategy Engine сам сканирует рынок каждые `SCAN_INTERVAL_SECONDS` секунд.
6. Смотреть сделки: `GET /api/v1/trades`, позиции: `GET /api/v1/positions`, события: `GET /api/v1/logs`.

Пример сигнала:

```
BINANCE:BTCUSDT LONG
ENTRY 67000
SL 66000
TP1 69000 TP2 70000
```

## Ограничения MVP (важно знать)

- **Копи-трейдинг** работает через read-only API-ключи лидера и опрос `fetchMyTrades`. Публичные API «ведущих трейдеров» бирж закрыты, поэтому для реального копи-трейдинга нужен либо ключ лидера, либо его signal-фид. Масштабирование позиции — фиксированная сумма `copy_amount_quote`.
- **AI Analyst** — совещательный: он выдаёт JSON-сигнал, а финальное решение принимает Risk Manager. При отсутствии `OPENAI_API_KEY` стратегия возвращает `hold`.
- **Авторизация** — один общий `X-API-Key`. В debug-режиме с ключом по умолчанию запросы принимаются без заголовка. Для multi-user SaaS нужны OAuth2/JWT и изоляция данных по пользователям.
- Всё состояние позиций хранится локально в БД; сверка с биржей (reconciliation) и работа с уже открытыми вручную позициями пока не реализованы.
- Стратегии не оптимизированы под реальную доходность — это каркас, который нужно тестировать на исторических данных и testnet.

## Roadmap

1. Бэктестинг стратегий на исторических OHLCV + отчёт по метрикам (Sharpe, drawdown).
2. Reconciliation позиций с биржей, обработка частично исполненных ордеров, стоп-/тейк-профит ордера на бирже.
3. Multi-user аккаунты, тарификация, webhook-подписки на сигналы.
4. Расширение ИИ: новостной фильтр, sentiment, калибровка confidence по истории сделок.
5. Подключение BigQuery/TimescaleDB для аналитики и сохранения всех тиков.

## Тесты

```bash
cd backend
pip install -e '.[dev]'
pytest -q
```
