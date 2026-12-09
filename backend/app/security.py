import secrets

from cryptography.fernet import Fernet
from fastapi import Header, HTTPException, status

from app.config import settings


def _fernet() -> Fernet:
    if not settings.encryption_key:
        raise RuntimeError(
            "ENCRYPTION_KEY is not set. Generate one with: "
            "python -c \"from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())\""
        )
    return Fernet(settings.encryption_key.encode())


def encrypt(secret: str | None) -> str | None:
    if not secret:
        return None
    return _fernet().encrypt(secret.encode()).decode()


def decrypt(secret: str | None) -> str | None:
    if not secret:
        return None
    return _fernet().decrypt(secret.encode()).decode()


async def require_api_key(x_api_key: str | None = Header(default=None)) -> None:
    """Simple shared-secret auth for the single-user MVP. Replace with OAuth2/JWT for multi-user SaaS.

    The default dev key is allowed implicitly in debug mode so the dashboard works
    out of the box. Set a real API_KEY and DEBUG=false to enforce it.
    """
    if settings.debug and settings.api_key == "dev-key-change-me":
        return
    if not x_api_key or not secrets.compare_digest(x_api_key, settings.api_key):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid or missing X-API-Key"
        )
