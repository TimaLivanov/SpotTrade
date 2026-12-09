from __future__ import annotations

import asyncio
import html
import logging
import os
from typing import Any
from urllib.parse import quote

import httpx
from aiogram import Bot, Dispatcher, F, Router
from aiogram.enums import ParseMode
from aiogram.exceptions import TelegramBadRequest
from aiogram.filters import Command, CommandStart
from aiogram.types import BotCommand, CallbackQuery, InlineKeyboardMarkup, Message
from aiogram.utils.keyboard import InlineKeyboardBuilder

logger = logging.getLogger(__name__)

DEFAULT_API_BASE_URL = "http://localhost:8000/api/v1"
BACKEND_UNAVAILABLE = "Бэкенд недоступен. Попробуйте позже."

ACTIVE_STATUSES = frozenset({"active", "running", "started", "enabled", "work", "on"})
HEALTHY_STATUSES = frozenset({"ok", "healthy", "up", "alive", "available"})

STATUS_EMOJI = {
    "active": "🟢",
    "running": "🟢",
    "started": "🟢",
    "enabled": "🟢",
    "stopped": "🔴",
    "inactive": "🔴",
    "disabled": "⚪",
    "paused": "🟡",
    "error": "🟠",
    "failed": "🟠",
}

SIDE_LABELS = {
    "buy": "Покупка",
    "long": "Покупка",
    "sell": "Продажа",
    "short": "Продажа",
}

TRADE_STATUS_LABELS = {
    "new": "Новая",
    "pending": "Ожидает",
    "open": "Открыта",
    "filled": "Исполнена",
    "closed": "Закрыта",
    "cancelled": "Отменена",
    "canceled": "Отменена",
    "failed": "Ошибка",
}

COMMANDS: tuple[BotCommand, ...] = (
    BotCommand(command="start", description="Главное меню"),
    BotCommand(command="menu", description="Открыть меню"),
    BotCommand(command="status", description="Статус бэкенда и ботов"),
    BotCommand(command="trades", description="Последние сделки"),
    BotCommand(command="positions", description="Открытые позиции"),
    BotCommand(command="signal", description="Разобрать сигнал"),
    BotCommand(command="exchanges", description="Подключённые биржи"),
    BotCommand(command="help", description="Список команд"),
)

WELCOME_LINES = (
    "👋 Привет! Я бот для управления спотовой торговлей.",
    "Здесь можно посмотреть статус ботов, сделки и позиции.",
    "Выберите действие в меню ниже.",
)

HELP_LINES = (
    "❓ Список команд:",
    "/start — приветствие и главное меню",
    "/menu — открыть главное меню",
    "/status — состояние бэкенда и список ботов",
    "/trades — последние 10 сделок",
    "/positions — текущие позиции",
    "/signal <текст> — разобрать торговый сигнал",
    "/exchanges — подключённые биржи",
    "/help — показать эту справку",
    "",
    "Кнопки в меню работают так же, как команды.",
)


class _ApiClient:
    """Минимальный HTTP-клиент бэкенда: при ошибке возвращает None."""

    def __init__(self, base_url: str) -> None:
        self._base_url = base_url.rstrip("/")
        self._client = httpx.AsyncClient(
            timeout=httpx.Timeout(10.0, connect=5.0),
            headers={"Accept": "application/json"},
        )

    async def aclose(self) -> None:
        await self._client.aclose()

    def _url(self, path: str) -> str:
        return f"{self._base_url}/{path.lstrip('/')}"

    async def _request(self, method: str, path: str, **kwargs: Any) -> Any | None:
        url = self._url(path)
        try:
            response = await self._client.request(method, url, **kwargs)
        except httpx.HTTPError as exc:
            logger.warning("Ошибка соединения с бэкендом %s %s: %s", method, url, exc)
            return None

        if not response.is_success:
            logger.warning("Бэкенд ответил %s на запрос %s %s", response.status_code, method, url)
            return None

        if not response.content:
            return True

        try:
            return response.json()
        except ValueError as exc:
            logger.warning("Не удалось разобрать JSON от %s: %s", url, exc)
            return None

    async def health(self) -> Any | None:
        return await self._request("GET", "health")

    async def bots(self) -> Any | None:
        return await self._request("GET", "bots")

    async def start_bot(self, bot_id: str) -> Any | None:
        return await self._request("POST", f"bots/{quote(bot_id, safe='')}/start")

    async def stop_bot(self, bot_id: str) -> Any | None:
        return await self._request("POST", f"bots/{quote(bot_id, safe='')}/stop")

    async def trades(self, limit: int = 10) -> Any | None:
        return await self._request("GET", "trades", params={"limit": limit})

    async def positions(self) -> Any | None:
        return await self._request("GET", "positions")

    async def parse_signal(self, text: str) -> Any | None:
        return await self._request("POST", "signals/parse", json={"text": text})

    async def exchanges(self) -> Any | None:
        return await self._request("GET", "exchanges")


def _esc(value: Any) -> str:
    if value is None:
        return "—"
    text = str(value)
    return html.escape(text) if text else "—"


def _num(value: Any) -> str:
    if value is None:
        return "—"
    try:
        number = float(value)
    except (TypeError, ValueError):
        return _esc(value)
    text = f"{number:.8f}".rstrip("0").rstrip(".")
    return text or "0"


def _status_emoji(status: Any) -> str:
    return STATUS_EMOJI.get(str(status or "").strip().lower(), "⚪")


def _is_active(status: Any) -> bool:
    return str(status or "").strip().lower() in ACTIVE_STATUSES


def _extract_argument(text: str) -> str:
    parts = text.strip().split(maxsplit=1)
    return parts[1].strip() if len(parts) > 1 else ""


def _join_lines(lines: list[str] | tuple[str, ...], limit: int = 4000) -> str:
    result = "\n".join(lines)
    return result if len(result) <= limit else result[: limit - 1] + "…"


def _main_keyboard() -> InlineKeyboardMarkup:
    builder = InlineKeyboardBuilder()
    builder.button(text="📊 Статус", callback_data="menu:status")
    builder.button(text="📈 Сделки", callback_data="menu:trades")
    builder.button(text="💼 Позиции", callback_data="menu:positions")
    builder.button(text="🏦 Биржи", callback_data="menu:exchanges")
    builder.button(text="❓ Помощь", callback_data="menu:help")
    builder.button(text="🔄 Меню", callback_data="menu:open")
    builder.adjust(2)
    return builder.as_markup()


def _back_keyboard() -> InlineKeyboardMarkup:
    builder = InlineKeyboardBuilder()
    builder.button(text="🔙 Меню", callback_data="menu:open")
    return builder.as_markup()


def _status_keyboard(bots: Any) -> InlineKeyboardMarkup:
    builder = InlineKeyboardBuilder()
    if isinstance(bots, list):
        for entry in bots:
            if not isinstance(entry, dict):
                continue
            bot_id = str(entry.get("id") or "")
            if not bot_id:
                continue
            action = "stop" if _is_active(entry.get("status")) else "start"
            callback_data = f"bot:{action}:{bot_id}"
            if len(callback_data.encode("utf-8")) > 64:
                continue
            name = str(entry.get("name") or f"Бот {bot_id}")
            if len(name) > 36:
                name = name[:35] + "…"
            prefix = "⏹ " if action == "stop" else "▶️ "
            builder.button(text=prefix + name, callback_data=callback_data)
    builder.button(text="🔄 Обновить", callback_data="menu:status")
    builder.button(text="🔙 Меню", callback_data="menu:open")
    builder.adjust(1)
    return builder.as_markup()


def _health_line(health: Any) -> str:
    if isinstance(health, dict):
        status = health.get("status")
        if status is not None:
            emoji = "🟢" if str(status).strip().lower() in HEALTHY_STATUSES else "🟡"
            return f"{emoji} Бэкенд: {_esc(status)}"
    return "🟢 Бэкенд: доступен"


def _format_bots(bots: Any) -> list[str]:
    if not isinstance(bots, list):
        return ["⚠️ Не удалось получить список ботов."]
    if not bots:
        return ["Ботов пока нет."]

    lines = [f"🤖 Ботов: {len(bots)}"]
    for entry in bots:
        if not isinstance(entry, dict):
            lines.append("• Некорректные данные бота")
            continue
        bot_id = entry.get("id")
        name = _esc(entry.get("name") or f"Бот {bot_id}")
        status_raw = entry.get("status")
        status = _esc(status_raw)
        mode = _esc(entry.get("mode"))
        symbols = entry.get("symbols")
        if isinstance(symbols, (list, tuple, set)):
            symbols_text = ", ".join(_esc(item) for item in symbols) if symbols else "—"
        else:
            symbols_text = _esc(symbols)
        lines.append(f"{_status_emoji(status_raw)} <b>{name}</b> · ID: <code>{_esc(bot_id)}</code>")
        lines.append(f"   Статус: {status} · Режим: {mode}")
        lines.append(f"   Символы: {symbols_text}")
    return lines


def _format_trades(trades: Any) -> list[str]:
    if not isinstance(trades, list):
        return ["⚠️ Не удалось получить сделки."]
    if not trades:
        return ["Сделок пока нет."]

    lines = [f"📈 Последние сделки ({len(trades)}):"]
    for index, trade in enumerate(trades, start=1):
        if not isinstance(trade, dict):
            lines.append(f"{index}. Некорректные данные сделки")
            continue
        side_raw = trade.get("side")
        side_key = str(side_raw or "").strip().lower()
        side = SIDE_LABELS.get(side_key, _esc(side_raw))
        status_raw = trade.get("status")
        status_key = str(status_raw or "").strip().lower()
        status = TRADE_STATUS_LABELS.get(status_key, _esc(status_raw))
        lines.append(f"{index}. <b>{_esc(trade.get('symbol'))}</b> · {side} · №{_esc(trade.get('id'))}")
        lines.append(f"   Кол-во: {_num(trade.get('amount'))} · Цена: {_num(trade.get('price'))} · Статус: {status}")
        lines.append(f"   Дата: {_esc(trade.get('created_at'))}")
    return lines


def _format_positions(positions: Any) -> list[str]:
    if not isinstance(positions, list):
        return ["⚠️ Не удалось получить позиции."]
    if not positions:
        return ["Открытых позиций нет."]

    lines = [f"💼 Позиции ({len(positions)}):"]
    for entry in positions:
        if not isinstance(entry, dict):
            lines.append("• Некорректные данные позиции")
            continue
        account_id = entry.get("exchange_account_id")
        account = f"счёт №{_esc(account_id)}" if account_id is not None else "счёт не указан"
        lines.append(
            f"• <b>{_esc(entry.get('symbol'))}</b>: {_num(entry.get('amount'))} "
            f"по средней цене {_num(entry.get('avg_price'))} · {account}"
        )
    return lines


def _format_exchanges(exchanges: Any) -> list[str]:
    if not isinstance(exchanges, list):
        return ["⚠️ Не удалось получить список бирж."]
    if not exchanges:
        return ["Подключённых бирж нет."]

    lines = [f"🏦 Биржи ({len(exchanges)}):"]
    for entry in exchanges:
        if not isinstance(entry, dict):
            lines.append("• Некорректные данные биржи")
            continue
        emoji = "🟢" if entry.get("is_active") else "🔴"
        lines.append(
            f"{emoji} <b>{_esc(entry.get('name'))}</b> · {_esc(entry.get('exchange'))} "
            f"· ID: <code>{_esc(entry.get('id'))}</code>"
        )
    return lines


def _format_scalar(value: Any) -> str:
    if value is None:
        return "—"
    if isinstance(value, bool):
        return "да" if value else "нет"
    return _esc(value)


def _format_value(value: Any, indent: int = 0, depth: int = 0) -> list[str]:
    prefix = "   " * indent
    if depth >= 5:
        return [prefix + "…"]

    if isinstance(value, dict):
        if not value:
            return [prefix + "{}"]
        lines: list[str] = []
        for key, item in value.items():
            label = prefix + "<b>" + _esc(key) + "</b>"
            if isinstance(item, (dict, list)):
                lines.append(label + ":")
                lines.extend(_format_value(item, indent + 1, depth + 1))
            else:
                lines.append(f"{label}: {_format_scalar(item)}")
        return lines

    if isinstance(value, list):
        if not value:
            return [prefix + "[]"]
        lines = []
        for index, item in enumerate(value, start=1):
            if isinstance(item, (dict, list)):
                lines.append(f"{prefix}{index}.")
                lines.extend(_format_value(item, indent + 1, depth + 1))
            else:
                lines.append(f"{prefix}{index}. {_format_scalar(item)}")
        return lines

    return [prefix + _format_scalar(value)]


def _format_signal(result: Any, fallback_text: str) -> list[str]:
    lines = ["🔎 Результат разбора сигнала:"]
    if not isinstance(result, dict):
        lines.append("Бэкенд вернул неожиданный формат ответа.")
    else:
        lines.append(f"Исходный текст: {_esc(result.get('raw') or fallback_text)}")
        parsed = result.get("parsed")
        if parsed is None:
            lines.append("Сигнал не распознан. Проверьте формат и попробуйте снова.")
        else:
            lines.append("<b>Распознанные данные:</b>")
            lines.extend(_format_value(parsed))

    lines.append("")
    lines.append("ℹ️ Для запуска бота по сигналу используйте веб-панель.")
    return lines


async def create_bot(
    token: str,
    api_base_url: str = DEFAULT_API_BASE_URL,
) -> tuple[Bot, Dispatcher]:
    """Создать Bot/Dispatcher, зарегистрировать хендлеры и HTTP-клиент бэкенда."""
    bot = Bot(token=token)
    dp = Dispatcher()
    api = _ApiClient(api_base_url)
    dp["api"] = api
    router = Router()

    async def send(
        message: Message,
        lines: list[str] | tuple[str, ...],
        keyboard: InlineKeyboardMarkup | None = None,
    ) -> None:
        await message.answer(
            _join_lines(lines),
            parse_mode=ParseMode.HTML,
            reply_markup=keyboard,
        )

    async def edit_or_send(
        message: Message,
        lines: list[str] | tuple[str, ...],
        keyboard: InlineKeyboardMarkup | None = None,
    ) -> None:
        text = _join_lines(lines)
        try:
            await message.edit_text(text, parse_mode=ParseMode.HTML, reply_markup=keyboard)
        except TelegramBadRequest:
            await message.answer(text, parse_mode=ParseMode.HTML, reply_markup=keyboard)

    async def status_view() -> tuple[list[str], InlineKeyboardMarkup] | None:
        health = await api.health()
        if health is None:
            return None
        bots = await api.bots()
        if bots is None:
            return None
        lines = [_health_line(health), ""]
        lines.extend(_format_bots(bots))
        return lines, _status_keyboard(bots)

    @router.message(CommandStart())
    async def command_start(message: Message) -> None:
        await send(message, WELCOME_LINES, _main_keyboard())

    @router.message(Command("menu"))
    async def command_menu(message: Message) -> None:
        await send(message, WELCOME_LINES, _main_keyboard())

    @router.message(Command("help"))
    async def command_help(message: Message) -> None:
        await send(message, HELP_LINES, _back_keyboard())

    @router.message(Command("status"))
    async def command_status(message: Message) -> None:
        view = await status_view()
        if view is None:
            await send(message, [BACKEND_UNAVAILABLE], _main_keyboard())
            return
        lines, keyboard = view
        await send(message, lines, keyboard)

    @router.message(Command("trades"))
    async def command_trades(message: Message) -> None:
        trades = await api.trades(limit=10)
        if trades is None:
            await send(message, [BACKEND_UNAVAILABLE], _main_keyboard())
            return
        await send(message, _format_trades(trades), _back_keyboard())

    @router.message(Command("positions"))
    async def command_positions(message: Message) -> None:
        positions = await api.positions()
        if positions is None:
            await send(message, [BACKEND_UNAVAILABLE], _main_keyboard())
            return
        await send(message, _format_positions(positions), _back_keyboard())

    @router.message(Command("exchanges"))
    async def command_exchanges(message: Message) -> None:
        exchanges = await api.exchanges()
        if exchanges is None:
            await send(message, [BACKEND_UNAVAILABLE], _main_keyboard())
            return
        await send(message, _format_exchanges(exchanges), _back_keyboard())

    @router.message(Command("signal"))
    async def command_signal(message: Message) -> None:
        text = _extract_argument(message.text or "")
        if not text:
            await send(
                message,
                [
                    "Использование: /signal <текст сигнала>",
                    "Пример: /signal BTC/USDT long 42000",
                ],
                _back_keyboard(),
            )
            return
        result = await api.parse_signal(text)
        if result is None:
            await send(message, [BACKEND_UNAVAILABLE], _main_keyboard())
            return
        await send(message, _format_signal(result, text), _back_keyboard())

    @router.callback_query(F.data == "menu:open")
    async def callback_menu(callback: CallbackQuery) -> None:
        await callback.answer()
        if isinstance(callback.message, Message):
            await edit_or_send(callback.message, WELCOME_LINES, _main_keyboard())

    @router.callback_query(F.data == "menu:help")
    async def callback_help(callback: CallbackQuery) -> None:
        await callback.answer()
        if isinstance(callback.message, Message):
            await edit_or_send(callback.message, HELP_LINES, _back_keyboard())

    @router.callback_query(F.data == "menu:status")
    async def callback_status(callback: CallbackQuery) -> None:
        await callback.answer()
        if not isinstance(callback.message, Message):
            return
        view = await status_view()
        if view is None:
            await callback.message.answer(BACKEND_UNAVAILABLE, reply_markup=_main_keyboard())
            return
        lines, keyboard = view
        await edit_or_send(callback.message, lines, keyboard)

    @router.callback_query(F.data == "menu:trades")
    async def callback_trades(callback: CallbackQuery) -> None:
        await callback.answer()
        if not isinstance(callback.message, Message):
            return
        trades = await api.trades(limit=10)
        if trades is None:
            await callback.message.answer(BACKEND_UNAVAILABLE, reply_markup=_main_keyboard())
            return
        await edit_or_send(callback.message, _format_trades(trades), _back_keyboard())

    @router.callback_query(F.data == "menu:positions")
    async def callback_positions(callback: CallbackQuery) -> None:
        await callback.answer()
        if not isinstance(callback.message, Message):
            return
        positions = await api.positions()
        if positions is None:
            await callback.message.answer(BACKEND_UNAVAILABLE, reply_markup=_main_keyboard())
            return
        await edit_or_send(callback.message, _format_positions(positions), _back_keyboard())

    @router.callback_query(F.data == "menu:exchanges")
    async def callback_exchanges(callback: CallbackQuery) -> None:
        await callback.answer()
        if not isinstance(callback.message, Message):
            return
        exchanges = await api.exchanges()
        if exchanges is None:
            await callback.message.answer(BACKEND_UNAVAILABLE, reply_markup=_main_keyboard())
            return
        await edit_or_send(callback.message, _format_exchanges(exchanges), _back_keyboard())

    @router.callback_query(F.data.startswith("bot:"))
    async def callback_bot_action(callback: CallbackQuery) -> None:
        parts = (callback.data or "").split(":", 2)
        if len(parts) != 3 or parts[1] not in {"start", "stop"} or not parts[2]:
            await callback.answer("Некорректная команда бота.", show_alert=True)
            return

        action, bot_id = parts[1], parts[2]
        await callback.answer("Запрос отправлен...")
        result = await api.start_bot(bot_id) if action == "start" else await api.stop_bot(bot_id)
        if not isinstance(callback.message, Message):
            return
        if result is None:
            await callback.message.answer(BACKEND_UNAVAILABLE, reply_markup=_main_keyboard())
            return

        success_text = "✅ Бот запущен" if action == "start" else "⏹ Бот остановлен"
        view = await status_view()
        if view is None:
            await callback.message.answer(BACKEND_UNAVAILABLE, reply_markup=_main_keyboard())
            return
        lines, keyboard = view
        await edit_or_send(callback.message, [success_text, ""] + lines, keyboard)

    @router.callback_query()
    async def callback_unknown(callback: CallbackQuery) -> None:
        await callback.answer("Команда не распознана.")

    async def on_startup() -> None:
        await bot.set_bot_commands(commands=list(COMMANDS))
        logger.info("Команды Telegram-бота установлены")

    async def on_shutdown() -> None:
        await api.aclose()

    dp.startup.register(on_startup)
    dp.shutdown.register(on_shutdown)
    dp.include_router(router)
    return bot, dp


async def run_polling(
    token: str,
    api_base_url: str = DEFAULT_API_BASE_URL,
) -> None:
    """Создать бота и запустить long polling до остановки процесса."""
    bot, dp = await create_bot(token, api_base_url)
    try:
        await dp.start_polling(bot, allowed_updates=dp.resolve_used_update_types())
    finally:
        await bot.session.close()


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(levelname)s: %(name)s: %(message)s")
    _token = os.environ.get("BOT_TOKEN")
    if not _token:
        raise SystemExit("Укажите токен бота в переменной окружения BOT_TOKEN")
    asyncio.run(
        run_polling(
            _token,
            os.environ.get("API_BASE_URL", DEFAULT_API_BASE_URL),
        )
    )
