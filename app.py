"""
Личный трекер задач — сервер.

Отдаёт веб-приложение (static/) и REST-API (/api/*).
Запуск:  python app.py     (доступен по адресу вида http://<ip-компьютера>:5000
                             с телефона в той же сети — данные на сервере).

Доступ: cookie-сессия Flask и роли на доску (owner/editor/viewer).
Перед каждым запросом к данным проверяется текущий пользователь, а права —
на уровне доски через require_board()/require_column()/require_card().
"""
from __future__ import annotations

import re
import sqlite3
from datetime import datetime, timedelta

import auth
import db
from flask import Flask, jsonify, redirect, request, send_from_directory, session
from werkzeug.security import generate_password_hash

app = Flask(__name__, static_folder="static", static_url_path="/static")
app.secret_key = db.get_or_create_secret_key()
app.config.update(
    SESSION_COOKIE_HTTPONLY=True,
    SESSION_COOKIE_SAMESITE="Lax",
    PERMANENT_SESSION_LIFETIME=timedelta(days=30),
)

# Инициализация БД на уровне импорта: при запуске через gunicorn (app:app)
# блок __main__ не выполняется, а схема должна существовать. init_db()
# идемпотентна — на существующей базе только досоздаёт недостающее.
db.init_db()

MAX_NAME = 120          # максимальная длина названий
MAX_TEXT = 5000         # максимальная длина описания
MAX_REASON = 500        # максимальная длина пояснения к переносу срока
DUE_AT_FORMAT = "%Y-%m-%dT%H:%M"


# --------------------------------------------------------------------------
# Вспомогательные ответы
# --------------------------------------------------------------------------
def ok(data, status=200):
    return jsonify(data), status


def bad(msg: str, status: int = 400):
    return jsonify({"error": msg}), status


def unauthorized(msg: str = "Требуется вход"):
    return bad(msg, 401)


def forbidden(msg: str = "Недостаточно прав"):
    return bad(msg, 403)


def clean_name(raw) -> str:
    """Нормализация названия: обрезка пробелов + проверка непустоты."""
    if not isinstance(raw, str):
        raise ValueError("Название должно быть текстом")
    name = raw.strip()
    if not name:
        raise ValueError("Название не может быть пустым")
    if len(name) > MAX_NAME:
        raise ValueError(f"Слишком длинное название (максимум {MAX_NAME} символов)")
    return name


def board_dict(row: sqlite3.Row, my_role: str | None = None) -> dict:
    data = {
        "id": row["id"],
        "name": row["name"],
        "color": row["color"],
        "position": row["position"],
        "task_count": row["task_count"] if "task_count" in row.keys() else 0,
        "updated_at": row["updated_at"],
    }
    role = my_role if my_role is not None else (row["my_role"] if "my_role" in row.keys() else None)
    if role is not None:
        data["my_role"] = role
    return data


def user_dict(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "username": row["username"],
        "display_name": row["display_name"] or row["username"],
        "role": row["role"],
        "is_active": bool(row["is_active"]),
    }


def require_user(conn):
    """Текущий активный пользователь или None (для ответов 401)."""
    return auth.get_current_user(conn)


def require_user_id(conn):
    user = require_user(conn)
    return None if user is None else int(user["id"])


def require_admin(conn):
    user = require_user(conn)
    if user is None:
        return None, unauthorized()
    if not auth.is_admin(user):
        return None, forbidden()
    return user, None


def get_board_role(conn, board_id: int, user_id: int):
    row = conn.execute(
        "SELECT role FROM board_members WHERE board_id = ? AND user_id = ?",
        (board_id, user_id),
    ).fetchone()
    return row["role"] if row else None


def can_edit_board(role: str | None) -> bool:
    return role in ("owner", "editor")


def can_manage_board(role: str | None) -> bool:
    return role == "owner"


def require_board(conn, board_id: int, *, write: bool = False, manage: bool = False):
    """Проверка доступа к доске. Возвращает (board, role, error)."""
    uid = require_user_id(conn)
    if uid is None:
        return None, None, unauthorized()
    board = conn.execute("SELECT * FROM boards WHERE id = ?", (board_id,)).fetchone()
    if board is None:
        return None, None, bad("Доска не найдена", 404)
    role = get_board_role(conn, board_id, uid)
    if role is None:
        # Не раскрываем существование чужой доски.
        return None, None, bad("Доска не найдена", 404)
    if manage and not can_manage_board(role):
        return None, None, forbidden()
    if write and not can_edit_board(role):
        return None, None, forbidden()
    return board, role, None


def require_column(conn, column_id: int, *, write: bool = False):
    """Проверка доступа к колонке через её доску."""
    uid = require_user_id(conn)
    if uid is None:
        return None, None, unauthorized()
    col = conn.execute("SELECT * FROM board_columns WHERE id = ?", (column_id,)).fetchone()
    if col is None:
        return None, None, bad("Колонка не найдена", 404)
    role = get_board_role(conn, col["board_id"], uid)
    if role is None:
        return None, None, bad("Колонка не найдена", 404)
    if write and not can_edit_board(role):
        return None, None, forbidden()
    return col, role, None


def require_card(conn, card_id: int, *, write: bool = False):
    """Проверка доступа к карточке через её доску."""
    uid = require_user_id(conn)
    if uid is None:
        return None, None, unauthorized()
    card = conn.execute("SELECT * FROM cards WHERE id = ?", (card_id,)).fetchone()
    if card is None:
        return None, None, bad("Задача не найдена", 404)
    role = get_board_role(conn, card["board_id"], uid)
    if role is None:
        return None, None, bad("Задача не найдена", 404)
    if write and not can_edit_board(role):
        return None, None, forbidden()
    return card, role, None


def get_board_or_404(conn, board_id: int):
    """Совместимость: доска доступна текущему участнику (любая роль)."""
    board, _role, _err = require_board(conn, board_id)
    return board


# --------------------------------------------------------------------------
# Защита: пока не вошёл — API отвечает 401, страницы ведут на вход
# --------------------------------------------------------------------------
PUBLIC_API = {("POST", "/api/login"), ("GET", "/api/me")}


@app.before_request
def require_login():
    path = request.path
    if path.startswith("/static/"):
        return None
    if (request.method, path) in PUBLIC_API:
        return None
    if path == "/":
        return None
    with db.get_db() as conn:
        user = auth.get_current_user(conn)
    if user is not None:
        return None
    if path.startswith("/api/"):
        return unauthorized()
    return redirect("/")


# --------------------------------------------------------------------------
# Статика
# --------------------------------------------------------------------------
@app.get("/")
def index():
    return send_from_directory("static", "index.html")


# --------------------------------------------------------------------------
# Авторизация
# --------------------------------------------------------------------------
@app.post("/api/login")
def login():
    body = request.get_json(silent=True) or {}
    username = (body.get("username") or "").strip()
    password = body.get("password") or ""
    if not isinstance(username, str):
        username = ""
    if not isinstance(password, str):
        password = ""

    with db.get_db() as conn:
        row = conn.execute("SELECT * FROM users WHERE username = ?", (username,)).fetchone()
        # Одна и та же ошибка — чтобы не раскрывать, что именно неверно.
        if row is None or not row["is_active"] or not auth.verify_password(row, password):
            return bad("Неверное имя или пароль", 401)
        auth.login_user(row)
        user = auth.get_current_user(conn)
        return ok({"user": user_dict(user)})


@app.post("/api/logout")
def logout():
    auth.logout_user()
    return ok({"ok": True})


@app.get("/api/me")
def me():
    with db.get_db() as conn:
        user = auth.get_current_user(conn)
        if user is None:
            return unauthorized()
        return ok({"user": user_dict(user)})


# --------------------------------------------------------------------------
# Пользователи (только администратор)
# --------------------------------------------------------------------------
@app.get("/api/users")
def list_users():
    with db.get_db() as conn:
        admin, err = require_admin(conn)
        if err:
            return err
        rows = conn.execute(
            """SELECT id, username, display_name, role, is_active, created_at
               FROM users ORDER BY id"""
        ).fetchall()
        return ok({"users": [user_dict(r) for r in rows]})


@app.post("/api/users")
def create_user():
    body = request.get_json(silent=True) or {}
    username = (body.get("username") or "").strip()
    display_name = (body.get("display_name") or "").strip() or username
    password = body.get("password") or ""

    if not username:
        return bad("Укажите имя пользователя")
    if len(username) > 60 or len(display_name) > 80:
        return bad("Слишком длинное имя")
    if not isinstance(password, str) or len(password.strip()) < 4:
        return bad("Пароль должен быть не короче 4 символов")
    if len(password) > 200:
        return bad("Слишком длинный пароль")

    with db.get_db() as conn:
        admin, err = require_admin(conn)
        if err:
            return err
        count = conn.execute("SELECT COUNT(*) AS n FROM users").fetchone()["n"]
        if count >= 5:
            return bad("Можно создать не больше 5 пользователей")
        exists = conn.execute("SELECT 1 FROM users WHERE username = ?", (username,)).fetchone()
        if exists:
            return bad("Пользователь с таким именем уже есть")
        cur = conn.execute(
            """INSERT INTO users (username, display_name, password_hash, role, is_active)
               VALUES (?, ?, ?, 'user', 1)""",
            (username, display_name, generate_password_hash(password)),
        )
        row = conn.execute(
            """SELECT id, username, display_name, role, is_active, created_at
               FROM users WHERE id = ?""",
            (cur.lastrowid,),
        ).fetchone()
        return ok({"user": user_dict(row)}, 201)


@app.patch("/api/users/<int:user_id>")
def update_user(user_id: int):
    body = request.get_json(silent=True) or {}
    with db.get_db() as conn:
        admin, err = require_admin(conn)
        if err:
            return err
        row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
        if row is None:
            return bad("Пользователь не найден", 404)

        sets, args = [], []
        if "display_name" in body:
            display_name = (body.get("display_name") or "").strip()
            if not display_name:
                return bad("Укажите отображаемое имя")
            if len(display_name) > 80:
                return bad("Слишком длинное имя")
            sets.append("display_name = ?")
            args.append(display_name)

        if "password" in body:
            password = body.get("password") or ""
            if not isinstance(password, str) or len(password.strip()) < 4:
                return bad("Пароль должен быть не короче 4 символов")
            if len(password) > 200:
                return bad("Слишком длинный пароль")
            sets.append("password_hash = ?")
            args.append(generate_password_hash(password))

        if "is_active" in body:
            active = bool(body.get("is_active"))
            # Админ не может отключить сам себя, иначе потеряет доступ.
            if not active and int(row["id"]) == int(admin["id"]):
                return bad("Нельзя отключить самого себя")
            sets.append("is_active = ?")
            args.append(1 if active else 0)

        if not sets:
            return bad("Нечего изменять")

        args.append(user_id)
        conn.execute(f"UPDATE users SET {', '.join(sets)} WHERE id = ?", args)
        updated = conn.execute(
            """SELECT id, username, display_name, role, is_active, created_at
               FROM users WHERE id = ?""",
            (user_id,),
        ).fetchone()
        return ok({"user": user_dict(updated)})


# --------------------------------------------------------------------------
# Участники доски (только владелец)
# --------------------------------------------------------------------------
def member_dict(row) -> dict:
    return {
        "user_id": row["user_id"],
        "username": row["username"],
        "display_name": row["display_name"] or row["username"],
        "role": row["role"],
    }


def log_action(conn, board_id: int, user_id: int | None, action: str, object_name: str) -> None:
    """Записать событие в журнал доски и оставить только последние 200 записей."""
    conn.execute(
        """INSERT INTO board_log (board_id, user_id, action, object_name)
           VALUES (?, ?, ?, ?)""",
        (board_id, user_id, action, object_name),
    )
    conn.execute(
        """DELETE FROM board_log
           WHERE board_id = ?
             AND id NOT IN (
               SELECT id FROM board_log
               WHERE board_id = ?
               ORDER BY id DESC
               LIMIT 200
             )""",
        (board_id, board_id),
    )


@app.get("/api/boards/<int:board_id>/members")
def list_board_members(board_id: int):
    with db.get_db() as conn:
        board, role, err = require_board(conn, board_id, manage=True)
        if err:
            return err
        rows = conn.execute(
            """SELECT bm.user_id, bm.role, u.username, u.display_name
               FROM board_members bm
               JOIN users u ON u.id = bm.user_id
               WHERE bm.board_id = ?
               ORDER BY CASE bm.role WHEN 'owner' THEN 0 WHEN 'editor' THEN 1 ELSE 2 END,
                        u.display_name, u.username""",
            (board_id,),
        ).fetchall()
        return ok({"members": [member_dict(r) for r in rows]})


@app.get("/api/boards/<int:board_id>/member-candidates")
def board_member_candidates(board_id: int):
    with db.get_db() as conn:
        board, role, err = require_board(conn, board_id, manage=True)
        if err:
            return err
        rows = conn.execute(
            """SELECT u.id, u.username, u.display_name,
                      bm.role AS board_role
               FROM users u
               LEFT JOIN board_members bm ON bm.user_id = u.id AND bm.board_id = ?
               WHERE u.is_active = 1
               ORDER BY u.display_name, u.username""",
            (board_id,),
        ).fetchall()
        return ok({"users": [
            {
                "id": r["id"],
                "username": r["username"],
                "display_name": r["display_name"] or r["username"],
                "board_role": r["board_role"],
            }
            for r in rows
        ]})


@app.post("/api/boards/<int:board_id>/members")
def add_board_member(board_id: int):
    body = request.get_json(silent=True) or {}
    try:
        user_id = int(body.get("user_id"))
    except (TypeError, ValueError):
        return bad("Некорректный пользователь")
    role = (body.get("role") or "viewer").strip()
    if role not in ("editor", "viewer"):
        return bad("Роль должна быть редактором или наблюдателем")

    with db.get_db() as conn:
        board, _role, err = require_board(conn, board_id, manage=True)
        if err:
            return err
        user = conn.execute(
            "SELECT id, username, display_name, is_active FROM users WHERE id = ?",
            (user_id,),
        ).fetchone()
        if user is None or not user["is_active"]:
            return bad("Пользователь не найден", 404)
        exists = conn.execute(
            "SELECT role FROM board_members WHERE board_id = ? AND user_id = ?",
            (board_id, user_id),
        ).fetchone()
        if exists:
            return bad("Пользователь уже является участником доски")
        conn.execute(
            "INSERT INTO board_members (board_id, user_id, role) VALUES (?, ?, ?)",
            (board_id, user_id, role),
        )
        log_action(conn, board_id, auth.current_user_id(), "добавил участника",
                   (user["display_name"] or user["username"]))
        row = conn.execute(
            """SELECT bm.user_id, bm.role, u.username, u.display_name
               FROM board_members bm JOIN users u ON u.id = bm.user_id
               WHERE bm.board_id = ? AND bm.user_id = ?""",
            (board_id, user_id),
        ).fetchone()
        return ok({"member": member_dict(row)}, 201)


@app.patch("/api/boards/<int:board_id>/members/<int:user_id>")
def update_board_member(board_id: int, user_id: int):
    body = request.get_json(silent=True) or {}
    new_role = (body.get("role") or "").strip()
    if new_role not in ("editor", "viewer"):
        return bad("Роль должна быть редактором или наблюдателем")

    with db.get_db() as conn:
        board, _role, err = require_board(conn, board_id, manage=True)
        if err:
            return err
        member = conn.execute(
            """SELECT bm.role, u.display_name, u.username
               FROM board_members bm JOIN users u ON u.id = bm.user_id
               WHERE bm.board_id = ? AND bm.user_id = ?""",
            (board_id, user_id),
        ).fetchone()
        if member is None:
            return bad("Участник не найден", 404)
        if member["role"] == "owner":
            return bad("Нельзя изменить роль владельца")
        conn.execute(
            "UPDATE board_members SET role = ? WHERE board_id = ? AND user_id = ?",
            (new_role, board_id, user_id),
        )
        name = member["display_name"] or member["username"]
        role_label = "редактор" if new_role == "editor" else "наблюдатель"
        log_action(conn, board_id, auth.current_user_id(), "изменил роль участника", f"{name} → {role_label}")
        row = conn.execute(
            """SELECT bm.user_id, bm.role, u.username, u.display_name
               FROM board_members bm JOIN users u ON u.id = bm.user_id
               WHERE bm.board_id = ? AND bm.user_id = ?""",
            (board_id, user_id),
        ).fetchone()
        return ok({"member": member_dict(row)})


@app.delete("/api/boards/<int:board_id>/members/<int:user_id>")
def remove_board_member(board_id: int, user_id: int):
    with db.get_db() as conn:
        board, _role, err = require_board(conn, board_id, manage=True)
        if err:
            return err
        member = conn.execute(
            """SELECT bm.role, u.display_name, u.username
               FROM board_members bm JOIN users u ON u.id = bm.user_id
               WHERE bm.board_id = ? AND bm.user_id = ?""",
            (board_id, user_id),
        ).fetchone()
        if member is None:
            return bad("Участник не найден", 404)
        if member["role"] == "owner":
            return bad("Нельзя удалить владельца доски")
        name = member["display_name"] or member["username"]
        assigned = conn.execute(
            "SELECT id, title FROM cards WHERE board_id = ? AND assignee_id = ?",
            (board_id, user_id),
        ).fetchall()
        if assigned:
            conn.execute(
                "UPDATE cards SET assignee_id = NULL, updated_at = datetime('now') WHERE board_id = ? AND assignee_id = ?",
                (board_id, user_id),
            )
            for card in assigned:
                log_action(conn, board_id, auth.current_user_id(), "снял исполнителя с", f"задачи «{card['title']}»")
        conn.execute(
            "DELETE FROM board_members WHERE board_id = ? AND user_id = ?",
            (board_id, user_id),
        )
        log_action(conn, board_id, auth.current_user_id(), "удалил участника", name)
        return "", 204

# --------------------------------------------------------------------------
# Журнал доски
# --------------------------------------------------------------------------
@app.get("/api/boards/<int:board_id>/log")
def read_board_log(board_id: int):
    with db.get_db() as conn:
        board, role, err = require_board(conn, board_id)
        if err:
            return err
        rows = conn.execute(
            """SELECT l.id, l.user_id, l.action, l.object_name, l.created_at,
                      u.display_name, u.username
               FROM board_log l
               LEFT JOIN users u ON u.id = l.user_id
               WHERE l.board_id = ?
               ORDER BY l.id DESC
               LIMIT 200""",
            (board_id,),
        ).fetchall()
        items = []
        for r in rows:
            user_name = (r["display_name"] or r["username"] or "Пользователь")
            items.append({
                "id": r["id"],
                "user_id": r["user_id"],
                "user_name": user_name,
                "action": r["action"],
                "object_name": r["object_name"],
                "created_at": r["created_at"],
            })
        return ok({"board": {"id": board["id"], "name": board["name"]}, "items": items})


# --------------------------------------------------------------------------
# Доски
# --------------------------------------------------------------------------
@app.get("/api/boards")
def list_boards():
    with db.get_db() as conn:
        uid = require_user_id(conn)
        if uid is None:
            return unauthorized()
        rows = conn.execute(
            """SELECT b.*, bm.role AS my_role,
                      (SELECT COUNT(*) FROM cards c WHERE c.board_id = b.id) AS task_count
               FROM boards b
               JOIN board_members bm ON bm.board_id = b.id AND bm.user_id = ?
               ORDER BY b.position, b.id""",
            (uid,),
        ).fetchall()
        return ok({"boards": [board_dict(r) for r in rows]})


@app.post("/api/boards")
def create_board():
    body = request.get_json(silent=True) or {}
    try:
        name = clean_name(body.get("name"))
    except ValueError as exc:
        return bad(str(exc))

    with db.get_db() as conn:
        uid = require_user_id(conn)
        if uid is None:
            return unauthorized()
        # Цвет подбирается по кругу: карточки досок в макете зелёные/кремовые/голубые.
        n = conn.execute(
            """SELECT COUNT(*) AS n FROM boards b
               JOIN board_members bm ON bm.board_id = b.id AND bm.user_id = ?""",
            (uid,),
        ).fetchone()["n"]
        color = db.BOARD_COLORS[n % len(db.BOARD_COLORS)]
        pos = conn.execute(
            """SELECT COALESCE(MAX(b.position), 0) + 10 AS p FROM boards b
               JOIN board_members bm ON bm.board_id = b.id AND bm.user_id = ?""",
            (uid,),
        ).fetchone()["p"]
        cur = conn.execute(
            "INSERT INTO boards (user_id, name, color, position) VALUES (?, ?, ?, ?)",
            (uid, name, color, pos),
        )
        board_id = cur.lastrowid
        conn.execute(
            "INSERT OR IGNORE INTO board_members (board_id, user_id, role) VALUES (?, ?, 'owner')",
            (board_id, uid),
        )
        row = conn.execute(
            """SELECT b.*, 0 AS task_count FROM boards b WHERE b.id = ?""", (board_id,)
        ).fetchone()
        return ok(board_dict(row, "owner"), 201)


@app.patch("/api/boards/<int:board_id>")
def update_board(board_id: int):
    body = request.get_json(silent=True) or {}
    with db.get_db() as conn:
        board, role, err = require_board(conn, board_id, manage=True)
        if err:
            return err

        sets, args = [], []
        new_name = None
        if "name" in body:
            try:
                new_name = clean_name(body["name"])
                sets.append("name = ?")
                args.append(new_name)
            except ValueError as exc:
                return bad(str(exc))
        if "color" in body:
            color = body["color"]
            if color not in db.BOARD_COLORS:
                return bad("Недопустимый цвет доски")
            sets.append("color = ?")
            args.append(color)
        if "position" in body:
            try:
                sets.append("position = ?")
                args.append(float(body["position"]))
            except (TypeError, ValueError):
                return bad("Некорректная позиция")

        if not sets:
            return bad("Нечего обновлять")

        sets.append("updated_at = datetime('now')")
        args.append(board_id)
        conn.execute(f"UPDATE boards SET {', '.join(sets)} WHERE id = ?", args)
        if new_name is not None and new_name != board["name"]:
            log_action(conn, board_id, auth.current_user_id(), "переименовал", f"доску «{new_name}»")
        row = conn.execute(
            """SELECT b.*, (SELECT COUNT(*) FROM cards c WHERE c.board_id = b.id) AS task_count
               FROM boards b WHERE b.id = ?""",
            (board_id,),
        ).fetchone()
        return ok(board_dict(row, role))

@app.delete("/api/boards/<int:board_id>")
def delete_board(board_id: int):
    with db.get_db() as conn:
        board, role, err = require_board(conn, board_id, manage=True)
        if err:
            return err
        # Колонки, карточки и связи участников удаляются каскадом (ON DELETE CASCADE).
        conn.execute("DELETE FROM boards WHERE id = ?", (board_id,))
        return "", 204


# --------------------------------------------------------------------------
# Вспомогательное для колонок и карточек
# --------------------------------------------------------------------------
def column_dict(row: sqlite3.Row, cards: list[dict]) -> dict:
    return {
        "id": row["id"],
        "board_id": row["board_id"],
        "name": row["name"],
        "position": row["position"],
        "cards": cards,
    }


def card_dict(row: sqlite3.Row) -> dict:
    data = {
        "id": row["id"],
        "board_id": row["board_id"],
        "column_id": row["column_id"],
        "title": row["title"],
        "description": row["description"],
        "due_date": row["due_date"],          # устаревшее, оставлено для совместимости
        "due_at": row["due_at"] if "due_at" in row.keys() else None,
        "due_status": due_status(row["due_at"] if "due_at" in row.keys() else None),
        "priority": row["priority"],
        "position": row["position"],
        "updated_at": row["updated_at"],
    }
    if "assignee_id" in row.keys():
        data["assignee_id"] = row["assignee_id"]
    if "assignee_name" in row.keys():
        data["assignee_name"] = row["assignee_name"]
    if "pending_request_id" in row.keys():
        data["has_pending_request"] = row["pending_request_id"] is not None
    return data


def get_column_or_404(conn, column_id: int):
    col, _role, _err = require_column(conn, column_id)
    return col


def get_card_or_404(conn, card_id: int):
    card, _role, _err = require_card(conn, card_id)
    return card


def reindex(conn, table: str, ids: list[int]) -> None:
    """Перенумеровать элементы по порядку (шаг позиции 10 — запас для вставок).

    Позиции пересчитываются целиком, поэтому после любого перетаскивания
    порядок в БД всегда совпадает с порядком на экране.
    """
    for i, item_id in enumerate(ids):
        conn.execute(f"UPDATE {table} SET position = ? WHERE id = ?", ((i + 1) * 10, item_id))


def ordered_ids(conn, table: str, where: str, args: tuple) -> list[int]:
    return [
        r["id"]
        for r in conn.execute(
            f"SELECT id FROM {table} WHERE {where} ORDER BY position, id", args
        ).fetchall()
    ]


def parse_due_at(raw):
    """Срок: 'YYYY-MM-DDTHH:MM' (локальное время), пусто/null → None.

    'YYYY-MM-DD' принимается для совместимости и превращается в 18:00.
    Часы и минуты проверяются по календарю (0–23 / 0–59).
    """
    if raw is None or raw == "":
        return None
    if not isinstance(raw, str):
        raise ValueError("Срок должен быть датой и временем")
    value = raw.strip()

    only_date = re.fullmatch(r"(\d{4})-(\d{2})-(\d{2})", value)
    if only_date:
        try:
            datetime(*(int(p) for p in only_date.groups()))
        except ValueError:
            raise ValueError("Некорректная дата срока")
        return f"{value}T18:00"

    full = re.fullmatch(r"(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})", value)
    if not full:
        raise ValueError("Срок должен быть в формате ГГГГ-ММ-ДДTЧЧ:ММ")
    try:
        datetime(*(int(p) for p in full.groups()))
    except ValueError:
        raise ValueError("Некорректные дата или время срока")
    return value


def due_status(due_at, now=None) -> str:
    """Статус срока по времени сервера: none/ok/warn/urgent/overdue."""
    if not due_at:
        return "none"
    try:
        due = datetime.strptime(due_at, DUE_AT_FORMAT)
    except (TypeError, ValueError):
        return "none"
    now = now or datetime.now()
    left = due - now
    if left.total_seconds() < 0:
        return "overdue"
    if left < timedelta(hours=1):
        return "urgent"
    if left < timedelta(hours=24):
        return "warn"
    return "ok"


def fmt_due_at(due_at) -> str:
    """Срок для журнала: '28.12.2026 18:00'."""
    if not due_at:
        return "без срока"
    try:
        return datetime.strptime(due_at, DUE_AT_FORMAT).strftime("%d.%m.%Y %H:%M")
    except (TypeError, ValueError):
        return str(due_at)


def extension_request_dict(row: sqlite3.Row) -> dict:
    data = {
        "id": row["id"],
        "card_id": row["card_id"],
        "board_id": row["board_id"],
        "old_due_at": row["old_due_at"],
        "new_due_at": row["new_due_at"],
        "reason": row["reason"],
        "status": row["status"],
        "created_at": row["created_at"],
        "decided_at": row["decided_at"],
        "requested_by": row["requested_by"],
    }
    if "card_title" in row.keys():
        data["card_title"] = row["card_title"]
    if "board_name" in row.keys():
        data["board_name"] = row["board_name"]
    if "requester_name" in row.keys():
        data["requester_name"] = row["requester_name"]
    return data


# --------------------------------------------------------------------------
# Доска: чтение целиком (доска + колонки + карточки)
# --------------------------------------------------------------------------
@app.get("/api/boards/<int:board_id>")
def read_board(board_id: int):
    with db.get_db() as conn:
        board, role, err = require_board(conn, board_id)
        if err:
            return err

        columns = conn.execute(
            "SELECT * FROM board_columns WHERE board_id = ? ORDER BY position, id",
            (board_id,),
        ).fetchall()

        result = []
        for col in columns:
            cards = conn.execute(
                """SELECT c.*, u.display_name AS assignee_name,
                          (SELECT er.id FROM extension_requests er
                            WHERE er.card_id = c.id AND er.status = 'pending'
                            ORDER BY er.id DESC LIMIT 1) AS pending_request_id
                   FROM cards c
                   LEFT JOIN users u ON u.id = c.assignee_id
                   WHERE c.column_id = ?
                   ORDER BY c.position, c.id""",
                (col["id"],),
            ).fetchall()
            result.append(column_dict(col, [card_dict(c) for c in cards]))

        counts = conn.execute(
            "SELECT COUNT(*) AS n FROM cards WHERE board_id = ?", (board_id,)
        ).fetchone()["n"]

        data = board_dict(board, role)
        data["task_count"] = counts
        return ok({"board": data, "columns": result})


# --------------------------------------------------------------------------
# Колонки
# --------------------------------------------------------------------------
@app.post("/api/boards/<int:board_id>/columns")
def create_column(board_id: int):
    body = request.get_json(silent=True) or {}
    try:
        name = clean_name(body.get("name"))
    except ValueError as exc:
        return bad(str(exc))

    with db.get_db() as conn:
        board, role, err = require_board(conn, board_id, write=True)
        if err:
            return err
        pos = conn.execute(
            "SELECT COALESCE(MAX(position), 0) + 10 AS p FROM board_columns WHERE board_id = ?",
            (board_id,),
        ).fetchone()["p"]
        cur = conn.execute(
            "INSERT INTO board_columns (board_id, name, position) VALUES (?, ?, ?)",
            (board_id, name, pos),
        )
        log_action(conn, board_id, auth.current_user_id(), "создал", f"колонку «{name}»")
        row = conn.execute(
            "SELECT * FROM board_columns WHERE id = ?", (cur.lastrowid,)
        ).fetchone()
        return ok(column_dict(row, []), 201)


@app.patch("/api/columns/<int:column_id>")
def update_column(column_id: int):
    body = request.get_json(silent=True) or {}
    with db.get_db() as conn:
        column, role, err = require_column(conn, column_id, write=True)
        if err:
            return err

        if "name" in body:
            try:
                name = clean_name(body["name"])
            except ValueError as exc:
                return bad(str(exc))
            if name != column["name"]:
                conn.execute(
                    "UPDATE board_columns SET name = ?, updated_at = datetime('now') WHERE id = ?",
                    (name, column_id),
                )
                log_action(conn, column["board_id"], auth.current_user_id(), "переименовал", f"колонку «{name}»")

        row = conn.execute(
            "SELECT * FROM board_columns WHERE id = ?", (column_id,)
        ).fetchone()
        cards = conn.execute(
            "SELECT * FROM cards WHERE column_id = ? ORDER BY position, id", (column_id,)
        ).fetchall()
        return ok(column_dict(row, [card_dict(c) for c in cards]))


@app.delete("/api/columns/<int:column_id>")
def delete_column(column_id: int):
    with db.get_db() as conn:
        column, role, err = require_column(conn, column_id, write=True)
        if err:
            return err
        log_action(conn, column["board_id"], auth.current_user_id(), "удалил", f"колонку «{column['name']}»")
        conn.execute("DELETE FROM board_columns WHERE id = ?", (column_id,))
        return "", 204


@app.post("/api/boards/<int:board_id>/move-column")
def move_column(board_id: int):
    """Перестановка колонок: сервер пересчитывает позиции всех колонок доски."""
    body = request.get_json(silent=True) or {}
    try:
        column_id = int(body.get("column_id"))
        to_index = int(body.get("to_index", 0))
    except (TypeError, ValueError):
        return bad("Некорректные параметры перестановки")

    with db.get_db() as conn:
        board, role, err = require_board(conn, board_id, write=True)
        if err:
            return err
        column, _r, err2 = require_column(conn, column_id, write=True)
        if err2:
            return err2
        if column["board_id"] != board_id:
            return bad("Колонка не принадлежит этой доске", 400)

        ids = ordered_ids(conn, "board_columns", "board_id = ?", (board_id,))
        if column_id not in ids:
            return bad("Колонка не принадлежит этой доске", 400)
        old_index = ids.index(column_id)
        ids.remove(column_id)
        to_index = max(0, min(to_index, len(ids)))
        ids.insert(to_index, column_id)
        reindex(conn, "board_columns", ids)
        if old_index != to_index:
            log_action(conn, board_id, auth.current_user_id(), "переместил", f"колонку «{column['name']}»")
        return ok({"order": ids})

@app.get("/api/cards/<int:card_id>")
def read_card(card_id: int):
    """Карточка + все колонки её доски (нужны для формы: поле «Колонка»)."""
    with db.get_db() as conn:
        card, role, err = require_card(conn, card_id)
        if err:
            return err
        card_row = conn.execute(
            """SELECT c.*, u.display_name AS assignee_name,
                      (SELECT er.id FROM extension_requests er
                        WHERE er.card_id = c.id AND er.status = 'pending'
                        ORDER BY er.id DESC LIMIT 1) AS pending_request_id
               FROM cards c
               LEFT JOIN users u ON u.id = c.assignee_id
               WHERE c.id = ?""",
            (card_id,),
        ).fetchone()
        columns = conn.execute(
            "SELECT * FROM board_columns WHERE board_id = ? ORDER BY position, id",
            (card["board_id"],),
        ).fetchall()
        members = conn.execute(
            """SELECT u.id, u.display_name, u.username
               FROM board_members bm
               JOIN users u ON u.id = bm.user_id
               WHERE bm.board_id = ? AND u.is_active = 1
               ORDER BY u.display_name, u.username""",
            (card["board_id"],),
        ).fetchall()
        data = card_dict(card_row)
        data["board_role"] = role
        pending_row = conn.execute(
            """SELECT id FROM extension_requests
               WHERE card_id = ? AND status = 'pending'
               ORDER BY id DESC LIMIT 1""",
            (card_id,),
        ).fetchone()
        data["pending_request"] = (
            extension_request_dict(load_extension_request(conn, pending_row["id"]))
            if pending_row is not None else None
        )
        return ok({
            "card": data,
            "columns": [column_dict(c, []) for c in columns],
            "members": [
                {"id": m["id"], "display_name": m["display_name"] or m["username"]}
                for m in members
            ],
        })


@app.post("/api/columns/<int:column_id>/cards")
def create_card(column_id: int):
    body = request.get_json(silent=True) or {}
    try:
        title = clean_name(body.get("title"))
    except ValueError as exc:
        return bad(str(exc))

    with db.get_db() as conn:
        column, role, err = require_column(conn, column_id, write=True)
        if err:
            return err
        board_id = column["board_id"]
        pos = conn.execute(
            "SELECT COALESCE(MAX(position), 0) + 10 AS p FROM cards WHERE column_id = ?",
            (column_id,),
        ).fetchone()["p"]
        cur = conn.execute(
            """INSERT INTO cards (board_id, column_id, title, position)
               VALUES (?, ?, ?, ?)""",
            (board_id, column_id, title, pos),
        )
        log_action(conn, board_id, auth.current_user_id(), "создал", f"задачу «{title}»")
        row = conn.execute("SELECT * FROM cards WHERE id = ?", (cur.lastrowid,)).fetchone()
        return ok(card_dict(row), 201)


@app.patch("/api/cards/<int:card_id>")
def update_card(card_id: int):
    body = request.get_json(silent=True) or {}
    with db.get_db() as conn:
        card, role, err = require_card(conn, card_id, write=True)
        if err:
            return err

        sets, args = [], []
        changed = []  # для журнала (без описания)
        old_title = card["title"]
        new_title = None
        move_to_column_name = None
        assignee_changed = False
        new_assignee_name = None

        if "title" in body:
            try:
                new_title = clean_name(body["title"])
                sets.append("title = ?")
                args.append(new_title)
            except ValueError as exc:
                return bad(str(exc))
        if "description" in body:
            desc = body["description"]
            if not isinstance(desc, str) or len(desc) > MAX_TEXT:
                return bad(f"Описание слишком длинное (максимум {MAX_TEXT} символов)")
            if desc != (card["description"] or ""):
                sets.append("description = ?")
                args.append(desc)
                # описание намеренно не логируем, чтобы не засорять журнал автосохранением
        # Срок (этап 5): due_at — основной, due_date — совместимость со старым API.
        if "due_at" in body or "due_date" in body:
            if not can_manage_board(role):
                return forbidden("Срок может изменить только владелец доски")
            raw_due = body["due_at"] if "due_at" in body else body["due_date"]
            try:
                new_due_at = parse_due_at(raw_due)
            except ValueError as exc:
                return bad(str(exc))
            if new_due_at != card["due_at"]:
                sets.append("due_at = ?")
                args.append(new_due_at)
                # Старое поле держим синхронным, чтобы не сломать совместимость.
                sets.append("due_date = ?")
                args.append(new_due_at[:10] if new_due_at else None)
                changed.append("срок")
        if "priority" in body:
            if body["priority"] not in db.PRIORITIES:
                return bad("Неизвестный приоритет")
            if body["priority"] != card["priority"]:
                sets.append("priority = ?")
                args.append(body["priority"])
                changed.append("приоритет")
        if "column_id" in body:
            try:
                target = int(body["column_id"])
            except (TypeError, ValueError):
                return bad("Некорректная колонка")
            target_col, _r, err2 = require_column(conn, target, write=True)
            if err2:
                return err2
            if target_col["board_id"] != card["board_id"]:
                return bad("Колонка принадлежит другой доске", 400)
            if target != card["column_id"]:
                sets.append("column_id = ?")
                args.append(target)
                # Переход в другую колонку: встаём в её конец, чтобы позиция
                # не «пересечься» с чужими карточками при сортировке.
                pos = conn.execute(
                    "SELECT COALESCE(MAX(position), 0) + 10 AS p FROM cards WHERE column_id = ?",
                    (target,),
                ).fetchone()["p"]
                sets.append("position = ?")
                args.append(pos)
                move_to_column_name = target_col["name"]

        if "assignee_id" in body:
            raw = body.get("assignee_id")
            if raw in (None, "", 0, "0"):
                assignee_id = None
            else:
                try:
                    assignee_id = int(raw)
                except (TypeError, ValueError):
                    return bad("Некорректный исполнитель")
            if assignee_id is not None:
                member = conn.execute(
                    """SELECT u.display_name, u.username FROM board_members bm
                       JOIN users u ON u.id = bm.user_id
                       WHERE bm.board_id = ? AND bm.user_id = ? AND u.is_active = 1""",
                    (card["board_id"], assignee_id),
                ).fetchone()
                if member is None:
                    return bad("Исполнитель должен быть участником доски")
                new_assignee_name = member["display_name"] or member["username"]
            else:
                new_assignee_name = None
            if assignee_id != card["assignee_id"]:
                sets.append("assignee_id = ?")
                args.append(assignee_id)
                assignee_changed = True

        if sets:
            sets.append("updated_at = datetime('now')")
            args.append(card_id)
            conn.execute(f"UPDATE cards SET {', '.join(sets)} WHERE id = ?", args)

            uid = auth.current_user_id()
            final_title = new_title if new_title is not None else old_title
            if new_title is not None and new_title != old_title:
                log_action(conn, card["board_id"], uid, "переименовал", f"задачу «{final_title}»")
            if move_to_column_name is not None:
                log_action(conn, card["board_id"], uid, "переместил", f"задачу «{final_title}» в колонку «{move_to_column_name}»")
            if assignee_changed:
                if new_assignee_name:
                    log_action(conn, card["board_id"], uid, "назначил", f"задачу «{final_title}» → {new_assignee_name}")
                else:
                    log_action(conn, card["board_id"], uid, "снял исполнителя с", f"задачи «{final_title}»")
            if changed:
                log_action(conn, card["board_id"], uid, "изменил", f"задачу «{final_title}» ({', '.join(changed)})")

        row = conn.execute(
            """SELECT c.*, u.display_name AS assignee_name
               FROM cards c
               LEFT JOIN users u ON u.id = c.assignee_id
               WHERE c.id = ?""",
            (card_id,),
        ).fetchone()
        return ok(card_dict(row))


@app.delete("/api/cards/<int:card_id>")
def delete_card(card_id: int):
    with db.get_db() as conn:
        card, role, err = require_card(conn, card_id, write=True)
        if err:
            return err
        log_action(conn, card["board_id"], auth.current_user_id(), "удалил", f"задачу «{card['title']}»")
        conn.execute("DELETE FROM cards WHERE id = ?", (card_id,))
        return "", 204

@app.post("/api/boards/<int:board_id>/move")
def move_card(board_id: int):
    """Перетаскивание карточки: колонка + номер позиции в ней.

    Сервер в одном запросе обе затронутые колонки (откуда ушла и куда
    пришла) и перенумеровывает их — порядок на сервере всегда осмысленный.
    """
    body = request.get_json(silent=True) or {}
    try:
        card_id = int(body.get("card_id"))
        to_column = int(body.get("to_column"))
        to_index = int(body.get("to_index", 0))
    except (TypeError, ValueError):
        return bad("Некорректные параметры перетаскивания")

    with db.get_db() as conn:
        card, role, err = require_card(conn, card_id, write=True)
        if err:
            return err
        if card["board_id"] != board_id:
            return bad("Задача не принадлежит этой доске", 400)
        to_col, _r, err2 = require_column(conn, to_column, write=True)
        if err2:
            return err2
        if to_col["board_id"] != board_id:
            return bad("Колонка принадлежит другой доске", 400)

        from_column = card["column_id"]

        if from_column != to_column:
            source_ids = ordered_ids(conn, "cards", "column_id = ?", (from_column,))
            if card_id in source_ids:
                source_ids.remove(card_id)
                reindex(conn, "cards", source_ids)
            conn.execute(
                "UPDATE cards SET column_id = ?, updated_at = datetime('now') WHERE id = ?",
                (to_column, card_id),
            )

        target_ids = [i for i in ordered_ids(conn, "cards", "column_id = ?", (to_column,)) if i != card_id]
        to_index = max(0, min(to_index, len(target_ids)))
        target_ids.insert(to_index, card_id)
        reindex(conn, "cards", target_ids)

        # Логируем только факт перемещения в другую колонку (не промежуточные движения).
        if from_column != to_column:
            log_action(conn, board_id, auth.current_user_id(), "переместил",
                       f"задачу «{card['title']}» в колонку «{to_col['name']}»")

        return ok({
            "column_id": to_column,
            "order": target_ids,
            "source_column_id": from_column,
        })

# --------------------------------------------------------------------------
# Перенос срока: запросы участников и решения владельца (этап 5)
# --------------------------------------------------------------------------
def load_extension_request(conn, request_id: int):
    return conn.execute(
        """SELECT er.*, c.title AS card_title, b.name AS board_name,
                  COALESCE(u.display_name, u.username) AS requester_name
           FROM extension_requests er
           JOIN cards c ON c.id = er.card_id
           JOIN boards b ON b.id = er.board_id
           LEFT JOIN users u ON u.id = er.requested_by
           WHERE er.id = ?""",
        (request_id,),
    ).fetchone()


@app.post("/api/cards/<int:card_id>/extend-request")
def create_extension_request(card_id: int):
    body = request.get_json(silent=True) or {}
    with db.get_db() as conn:
        card, role, err = require_card(conn, card_id)
        if err:
            return err
        if can_manage_board(role):
            return forbidden("Владелец доски меняет срок сам, запрос не нужен")

        raw_due = body.get("new_due_at", body.get("due_at"))
        try:
            new_due_at = parse_due_at(raw_due)
        except ValueError as exc:
            return bad(str(exc))
        if new_due_at is None:
            return bad("Укажите новый срок")
        if datetime.strptime(new_due_at, DUE_AT_FORMAT) <= datetime.now():
            return bad("Новый срок должен быть в будущем")
        # Перенос — это именно продление: он не может сократить текущий срок.
        if card["due_at"] and new_due_at <= card["due_at"]:
            return bad("Новый срок должен быть позже текущего срока задачи")

        reason = body.get("reason")
        if not isinstance(reason, str):
            return bad("Пояснение обязательно")
        reason = reason.strip()
        if not reason:
            return bad("Пояснение обязательно")
        if len(reason) > MAX_REASON:
            return bad(f"Пояснение слишком длинное (максимум {MAX_REASON} символов)")

        pending = conn.execute(
            "SELECT id FROM extension_requests WHERE card_id = ? AND status = 'pending'",
            (card_id,),
        ).fetchone()
        if pending is not None:
            return bad("Запрос уже отправлен, ждите решения", 409)

        uid = auth.current_user_id()
        cur = conn.execute(
            """INSERT INTO extension_requests
               (card_id, board_id, requested_by, old_due_at, new_due_at, reason)
               VALUES (?, ?, ?, ?, ?, ?)""",
            (card_id, card["board_id"], uid, card["due_at"], new_due_at, reason),
        )
        log_action(
            conn, card["board_id"], uid, "запросил перенос",
            f"задачи «{card['title']}» на {fmt_due_at(new_due_at)} (пояснение: {reason})",
        )
        row = load_extension_request(conn, cur.lastrowid)
        return ok(extension_request_dict(row), 201)


@app.post("/api/extension-requests/<int:request_id>/decide")
def decide_extension_request(request_id: int):
    body = request.get_json(silent=True) or {}
    decision = body.get("decision")
    if decision not in ("approve", "reject"):
        return bad("Неизвестное решение")

    with db.get_db() as conn:
        req = load_extension_request(conn, request_id)
        if req is None:
            return bad("Запрос не найден", 404)
        _board, _role, err = require_board(conn, req["board_id"], manage=True)
        if err:
            return err
        if req["status"] != "pending":
            return bad("Запрос уже рассмотрен", 409)

        uid = auth.current_user_id()
        requester = req["requester_name"] or "участник"
        if decision == "approve":
            current = conn.execute(
                "SELECT due_at FROM cards WHERE id = ?", (req["card_id"],)
            ).fetchone()
            # Пока запрос ждал решения, срок могли продлить вручную.
            if current["due_at"] and req["new_due_at"] <= current["due_at"]:
                return bad(
                    "Срок задачи уже не раньше запрошенного — запрос устарел",
                    409,
                )
            conn.execute(
                """UPDATE cards
                   SET due_at = ?, due_date = ?, updated_at = datetime('now')
                   WHERE id = ?""",
                (req["new_due_at"], req["new_due_at"][:10], req["card_id"]),
            )
            conn.execute(
                """UPDATE extension_requests
                   SET status = 'approved', decided_by = ?, decided_at = datetime('now')
                   WHERE id = ?""",
                (uid, request_id),
            )
            log_action(
                conn, req["board_id"], uid, "продлил срок",
                f"задачи «{req['card_title']}» до {fmt_due_at(req['new_due_at'])} (по запросу {requester})",
            )
        else:
            conn.execute(
                """UPDATE extension_requests
                   SET status = 'rejected', decided_by = ?, decided_at = datetime('now')
                   WHERE id = ?""",
                (uid, request_id),
            )
            log_action(
                conn, req["board_id"], uid, "отклонил",
                f"запрос на перенос задачи «{req['card_title']}»",
            )

        row = load_extension_request(conn, request_id)
        return ok(extension_request_dict(row))


@app.get("/api/me/extension-requests")
def my_extension_requests():
    with db.get_db() as conn:
        uid = require_user_id(conn)
        if uid is None:
            return unauthorized()
        rows = conn.execute(
            """SELECT er.*, c.title AS card_title, b.name AS board_name,
                      COALESCE(u.display_name, u.username) AS requester_name
               FROM extension_requests er
               JOIN cards c  ON c.id = er.card_id
               JOIN boards b ON b.id = er.board_id
               JOIN board_members bm
                    ON bm.board_id = er.board_id AND bm.user_id = ? AND bm.role = 'owner'
               LEFT JOIN users u ON u.id = er.requested_by
               WHERE er.status = 'pending'
               ORDER BY er.created_at, er.id""",
            (uid,),
        ).fetchall()
        return ok({"requests": [extension_request_dict(r) for r in rows]})


# --------------------------------------------------------------------------
# Сводка исполнителя (этап 5): ближайшие сроки и ожидающие решения
# --------------------------------------------------------------------------
@app.get("/api/me/summary")
def my_summary():
    with db.get_db() as conn:
        uid = require_user_id(conn)
        if uid is None:
            return unauthorized()

        rows = conn.execute(
            """SELECT c.id AS card_id, c.board_id, c.title, c.due_at,
                      b.name AS board_name,
                      (SELECT COUNT(*) FROM extension_requests er
                        WHERE er.card_id = c.id AND er.status = 'pending') AS pending_count
               FROM cards c
               JOIN boards b ON b.id = c.board_id
               WHERE c.assignee_id = ?
                 AND c.due_at IS NOT NULL AND c.due_at <> ''
               ORDER BY c.due_at, c.id""",
            (uid,),
        ).fetchall()

        now = datetime.now()
        cards = []
        for r in rows:
            status = due_status(r["due_at"], now)
            if status in ("warn", "urgent", "overdue"):
                cards.append({
                    "card_id": r["card_id"],
                    "board_id": r["board_id"],
                    "title": r["title"],
                    "board_name": r["board_name"],
                    "due_at": r["due_at"],
                    "due_status": status,
                    "has_pending_request": r["pending_count"] > 0,
                })

        pending = conn.execute(
            """SELECT COUNT(*) AS n
               FROM extension_requests er
               JOIN board_members bm
                    ON bm.board_id = er.board_id AND bm.user_id = ? AND bm.role = 'owner'
               WHERE er.status = 'pending'""",
            (uid,),
        ).fetchone()["n"]

        return ok({"cards": cards, "pending_requests": pending})


# --------------------------------------------------------------------------
# Ошибки → JSON (иначе браузер получит HTML-страницу Flask)
# --------------------------------------------------------------------------
@app.errorhandler(404)
def not_found(_e):
    return bad("Не найдено", 404)


@app.errorhandler(405)
def method_not_allowed(_e):
    return bad("Метод не поддерживается", 405)


@app.errorhandler(Exception)
def internal_error(exc):
    app.logger.exception(exc)
    return bad("Внутренняя ошибка сервера", 500)


if __name__ == "__main__":
    db.init_db()
    import socket

    def lan_ip() -> str:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            s.connect(("8.8.8.8", 80))
            return s.getsockname()[0]
        except OSError:
            return "127.0.0.1"
        finally:
            s.close()

    print(f"Локально:   http://127.0.0.1:5000")
    print(f"С телефона: http://{lan_ip()}:5000")
    # host=0.0.0.0 — чтобы телефон в той же сети видел сервер (данные на сервере).
    app.run(host="0.0.0.0", port=5000, debug=False, threaded=True)