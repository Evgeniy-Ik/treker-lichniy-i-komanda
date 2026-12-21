"""
Точка авторизации.

Сейчас (v2.0): пользователь определяется по cookie-сессии Flask.
Пароли хранятся только как хеши (werkzeug.security). Открытые пароли в коде/БД
не хранятся. Проверка доступа выполняется на сервере при каждом запросе.
"""
from __future__ import annotations

import sqlite3

from flask import session
from werkzeug.security import check_password_hash

DEFAULT_USER_ID = 1


def current_user_id(conn: sqlite3.Connection | None = None) -> int | None:
    """ID текущего пользователя из сессии. None — если не вошёл."""
    uid = session.get("user_id")
    if uid is None:
        return None
    try:
        return int(uid)
    except (TypeError, ValueError):
        return None


def get_current_user(conn: sqlite3.Connection) -> sqlite3.Row | None:
    """Текущий пользователь из БД.

    Возвращает запись только для активного пользователя. Отключённый или
    отсутствующий пользователь считается не вошедшим.
    """
    uid = current_user_id(conn)
    if uid is None:
        return None
    row = conn.execute(
        """SELECT id, username, display_name, role, is_active, created_at
           FROM users
           WHERE id = ? AND is_active = 1""",
        (uid,),
    ).fetchone()
    return row


def login_user(user_row: sqlite3.Row) -> None:
    """Запомнить пользователя в сессии (вход)."""
    session.clear()
    session["user_id"] = int(user_row["id"])
    session.permanent = True


def logout_user() -> None:
    """Сбросить сессию (выход)."""
    session.clear()


def verify_password(user_row: sqlite3.Row | None, password: str) -> bool:
    """Проверка пароля по хешу. Пустой хеш/пароль — отказ."""
    if user_row is None or not password:
        return False
    pw_hash = user_row["password_hash"]
    if not pw_hash:
        return False
    return check_password_hash(pw_hash, password)


def is_admin(user_row: sqlite3.Row | None) -> bool:
    return bool(user_row is not None and user_row["role"] == "admin")


def ensure_user(conn: sqlite3.Connection) -> int:
    """Гарантировать наличие базового пользователя (совместимость)."""
    conn.execute(
        """INSERT OR IGNORE INTO users (id, username, display_name, role, is_active)
           VALUES (?, 'local', 'Администратор', 'admin', 1)""",
        (DEFAULT_USER_ID,),
    )
    return DEFAULT_USER_ID


def user_role(conn: sqlite3.Connection) -> str:
    """Роль текущего пользователя (для проверок на сервере)."""
    user = get_current_user(conn)
    return user["role"] if user else ""
