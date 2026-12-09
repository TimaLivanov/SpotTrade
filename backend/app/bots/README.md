# Telegram bot module (aiogram 3.x)

Self-contained Telegram bot for the spot-trading backend. It talks to the backend
only over HTTP (`httpx`); it does not import database models or application services.

## Requirements

- Python 3.12+
- `aiogram>=3.0`
- `httpx>=0.27`

```bash
pip install "aiogram>=3" "httpx>=0.27"
```

## Configuration

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `BOT_TOKEN` | yes | — | Bot token from [@BotFather](https://t.me/BotFather) |
| `API_BASE_URL` | no | `http://localhost:8000/api/v1` | Base URL of the backend REST API |

## Run directly

```bash
export BOT_TOKEN="123456:ABC-DEF..."
export API_BASE_URL="http://localhost:8000/api/v1"   # optional
python -m app.bots.telegram
```

## Run from application code

```python
import asyncio
import os

from app.bots import run_polling


async def main() -> None:
    await run_polling(
        os.environ["BOT_TOKEN"],
        os.getenv("API_BASE_URL", "http://localhost:8000/api/v1"),
    )


asyncio.run(main())
```

`create_bot(token, api_base_url)` returns `(Bot, Dispatcher)` with all handlers
registered, so you can embed the bot into an existing lifecycle instead:

```python
from app.bots import create_bot

bot, dp = await create_bot(token, api_base_url)
await dp.start_polling(bot)
```

Bot commands are registered on startup with `set_bot_commands`. The HTTP client is
created per `create_bot` call, stored in `dp["api"]`, and closed on dispatcher shutdown.

## Commands

- `/start`, `/menu` — main inline keyboard
- `/status` — backend health and bot list with start/stop buttons
- `/trades` — last 10 trades
- `/positions` — current positions
- `/signal <text>` — parse a trading signal via `POST /signals/parse`
- `/exchanges` — connected exchanges
- `/help` — command list

If the backend cannot be reached, the bot replies with `Бэкенд недоступен`.
