"""Run the Telegram bot as a separate process: python run_telegram.py"""

import asyncio

from app.bots import run_polling
from app.config import settings


async def main() -> None:
    if not settings.bot_token:
        raise SystemExit("BOT_TOKEN is not set (see .env.example)")
    await run_polling(settings.bot_token, settings.api_base_url)


if __name__ == "__main__":
    asyncio.run(main())
