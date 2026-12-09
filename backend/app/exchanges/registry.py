from __future__ import annotations

from app.db.models import ExchangeAccount
from app.exchanges.gateway import SpotGateway
from app.security import decrypt

_gateways: dict[tuple[int, str], SpotGateway] = {}


async def get_gateway(account: ExchangeAccount, dry_run: bool | None = None) -> SpotGateway:
    """Build (and cache) a spot-only gateway from an encrypted account row."""
    key = (account.id, str(account.updated_at) if hasattr(account, "updated_at") else "")
    cached = _gateways.get(key)
    if cached is not None:
        return cached

    gateway = SpotGateway(
        exchange_id=account.exchange,
        api_key=decrypt(account.api_key_enc) or "",
        api_secret=decrypt(account.api_secret_enc) or "",
        password=decrypt(account.passphrase_enc),
        is_testnet=account.is_testnet,
        dry_run=dry_run,
    )
    await gateway.connect()
    _gateways.clear()
    _gateways[key] = gateway
    return gateway


def invalidate(account_id: int) -> None:
    for key in list(_gateways):
        if key[0] == account_id:
            _gateways.pop(key, None)
