"""Local admin password (instructor mode).

The app is single-machine and offline: this keeps trainees out of the authoring/answers screens, it is not
a network security boundary. Only a salted PBKDF2 hash is stored (``app_settings``); session tokens live in
memory and expire, so a restart logs the instructor out.
"""

from __future__ import annotations

import hashlib
import hmac
import secrets
import time

from sqlalchemy.orm import Session

from app.models import orm

KEY = "admin_password"
ITERATIONS = 240_000
TOKEN_TTL_S = 8 * 3600
MIN_LENGTH = 4

_tokens: dict[str, float] = {}


class AuthError(ValueError):
    def __init__(self, code: str, message: str, status: int = 401):
        super().__init__(message)
        self.code, self.message, self.status = code, message, status


def _hash(password: str, salt: bytes, iterations: int = ITERATIONS) -> str:
    return hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations).hex()


def hash_secret(password: str) -> dict:
    """A salted PBKDF2 hash of a password (exam passwords use it too; the password itself is never stored)."""
    salt = secrets.token_bytes(16)
    return {"algo": "pbkdf2_sha256", "iterations": ITERATIONS, "salt": salt.hex(), "hash": _hash(password, salt)}


def verify_secret(stored: dict | None, password: str) -> bool:
    if not stored:
        return False
    return hmac.compare_digest(_hash(password, bytes.fromhex(stored["salt"]), int(stored["iterations"])), stored["hash"])


def is_configured(session: Session) -> bool:
    return session.get(orm.AppSetting, KEY) is not None


def _check_strength(password: str) -> None:
    if len(password) < MIN_LENGTH:
        raise AuthError("weak_password", f"הסיסמה חייבת לכלול לפחות {MIN_LENGTH} תווים", 422)


def _store(session: Session, password: str) -> None:
    salt = secrets.token_bytes(16)
    value = {"algo": "pbkdf2_sha256", "iterations": ITERATIONS, "salt": salt.hex(), "hash": _hash(password, salt)}
    row = session.get(orm.AppSetting, KEY)
    if row is None:
        session.add(orm.AppSetting(key=KEY, value=value))
    else:
        row.value = value
    session.commit()


def _verify(session: Session, password: str) -> bool:
    row = session.get(orm.AppSetting, KEY)
    if row is None:
        return False
    v = row.value
    return hmac.compare_digest(_hash(password, bytes.fromhex(v["salt"]), int(v["iterations"])), v["hash"])


def _issue() -> str:
    token = secrets.token_hex(24)
    _tokens[token] = time.monotonic() + TOKEN_TTL_S
    return token


def setup(session: Session, password: str) -> str:
    if is_configured(session):
        raise AuthError("already_configured", "כבר הוגדרה סיסמת מדריך", 409)
    _check_strength(password)
    _store(session, password)
    return _issue()


def login(session: Session, password: str) -> str:
    if not is_configured(session):
        raise AuthError("not_configured", "טרם הוגדרה סיסמת מדריך", 409)
    if not _verify(session, password):
        raise AuthError("wrong_password", "סיסמה שגויה")
    return _issue()


def change(session: Session, current: str, new: str) -> None:
    if not _verify(session, current):
        raise AuthError("wrong_password", "הסיסמה הנוכחית שגויה")
    _check_strength(new)
    _store(session, new)
    _tokens.clear()


def logout(token: str | None) -> None:
    if token:
        _tokens.pop(token, None)


def valid(token: str | None) -> bool:
    if not token:
        return False
    exp = _tokens.get(token)
    if exp is None:
        return False
    if exp < time.monotonic():
        _tokens.pop(token, None)
        return False
    return True
