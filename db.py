"""
Слой данных: схема, подключение и начальное заполнение SQLite.

Почему SQLite: приложение однофайловое, сервис БД не нужен, а данные должны
храниться на сервере и переживать перезагрузку. Всё состояние — один файл
data/tracker.db (режим WAL: параллельное чтение и запись с разных устройств).

Пользователи и доступ (v2.0):
  * users хранит логин, отображаемое имя, хеш пароля, роль и признак is_active;
  * board_members задаёт роль пользователя на конкретной доске
    (owner / editor / viewer);
  * у досок остаётся user_id создателя, а колонки и карточки привязаны к доске,
    поэтому доступ проверяется на уровне доски.
"""
from __future__ import annotations

import secrets
import sqlite3
from contextlib import contextmanager
from pathlib import Path

from werkzeug.security import generate_password_hash

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
DB_PATH = DATA_DIR / "tracker.db"
SECRET_KEY_PATH = DATA_DIR / "secret.key"

# Цвета карточек досок и колонок — сняты с макета.
BOARD_COLORS = ["#D9ECDB", "#FDECC8", "#EEF1F6"]
COLUMN_COLORS = ["#D9ECDB", "#FDECC8", "#E3E3E0"]
PRIORITIES = ("low", "medium", "high")

SCHEMA = """
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY,
    username      TEXT    NOT NULL UNIQUE,
    display_name  TEXT    NOT NULL DEFAULT '',
    password_hash TEXT,
    role          TEXT    NOT NULL DEFAULT 'user',
    is_active     INTEGER NOT NULL DEFAULT 1,
    created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS boards (
    id         INTEGER PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name       TEXT    NOT NULL,
    color      TEXT    NOT NULL,
    position   REAL    NOT NULL,
    created_at TEXT    NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_boards_user ON boards(user_id, position);

-- Участники доски: роль назначается на конкретную доску (v2.0).
CREATE TABLE IF NOT EXISTS board_members (
    board_id  INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    user_id   INTEGER NOT NULL REFERENCES users(id)  ON DELETE CASCADE,
    role      TEXT    NOT NULL DEFAULT 'viewer',  -- owner | editor | viewer
    added_at  TEXT    NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (board_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_board_members_user ON board_members(user_id, board_id);

-- Название таблицы board_columns, а не columns: columns — ключевое слово SQL.
CREATE TABLE IF NOT EXISTS board_columns (
    id         INTEGER PRIMARY KEY,
    board_id   INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    name       TEXT    NOT NULL,
    position   REAL    NOT NULL,
    created_at TEXT    NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_columns_board ON board_columns(board_id, position);

CREATE TABLE IF NOT EXISTS cards (
    id          INTEGER PRIMARY KEY,
    board_id    INTEGER NOT NULL REFERENCES boards(id)   ON DELETE CASCADE,
    column_id   INTEGER NOT NULL REFERENCES board_columns(id) ON DELETE CASCADE,
    title       TEXT    NOT NULL,
    description TEXT    NOT NULL DEFAULT '',
    due_date    TEXT,                       -- устаревшее: ISO 'YYYY-MM-DD' (совместимость)
    due_at      TEXT,                       -- локальные дата и время 'YYYY-MM-DDTHH:MM'
    priority    TEXT    NOT NULL DEFAULT 'medium',
    position    REAL    NOT NULL,
    assignee_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
    updated_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_cards_column ON cards(column_id, position);
CREATE INDEX IF NOT EXISTS idx_cards_board  ON cards(board_id);

-- Журнал действий по доске (v2.0, этап 3): кто / что / с чем / когда.
CREATE TABLE IF NOT EXISTS board_log (
    id          INTEGER PRIMARY KEY,
    board_id    INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
    action      TEXT    NOT NULL,
    object_name TEXT    NOT NULL DEFAULT '',
    created_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_board_log_board ON board_log(board_id, id DESC);

-- Запросы на перенос срока (этап 5): оформить может участник, решает владелец.
CREATE TABLE IF NOT EXISTS extension_requests (
    id           INTEGER PRIMARY KEY,
    card_id      INTEGER NOT NULL REFERENCES cards(id)  ON DELETE CASCADE,
    board_id     INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    requested_by INTEGER NOT NULL REFERENCES users(id),
    old_due_at   TEXT,
    new_due_at   TEXT    NOT NULL,
    reason       TEXT    NOT NULL DEFAULT '',
    status       TEXT    NOT NULL DEFAULT 'pending',  -- pending | approved | rejected
    decided_by   INTEGER REFERENCES users(id),
    created_at   TEXT    NOT NULL DEFAULT (datetime('now')),
    decided_at   TEXT
);

CREATE INDEX IF NOT EXISTS idx_ext_requests_board ON extension_requests(board_id, status);
"""


def get_or_create_secret_key() -> str:
    """Секретный ключ для подписи сессий (cookie).

    Генерируется один раз и хранится в файле data/secret.key, а не в коде.
    Если файла нет — создаём каталог data/ и записываем новый случайный ключ.
    """
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    if SECRET_KEY_PATH.exists():
        key = SECRET_KEY_PATH.read_text(encoding="utf-8").strip()
        if key:
            return key
    key = secrets.token_hex(32)
    SECRET_KEY_PATH.write_text(key, encoding="utf-8")
    return key


@contextmanager
def get_db():
    """Соединение с БД: коммит в конце, откат при ошибке, закрытие всегда."""
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA journal_mode = WAL")
    try:
        yield conn
        conn.commit()
    except BaseException:
        conn.rollback()
        raise
    finally:
        conn.close()


def _has_column(conn: sqlite3.Connection, table: str, column: str) -> bool:
    rows = conn.execute(f"PRAGMA table_info({table})").fetchall()
    return any(r["name"] == column for r in rows)


def _ensure_column(conn: sqlite3.Connection, table: str, column: str, ddl: str) -> None:
    """Добавить колонку, только если её ещё нет (аддитивная миграция)."""
    if not _has_column(conn, table, column):
        conn.execute(f"ALTER TABLE {table} ADD COLUMN {ddl}")


def _migrate(conn: sqlite3.Connection) -> None:
    """Аддитивная миграция существующей БД без пересоздания данных."""
    # Новые поля пользователя (v2.0: вход, роли, отключение).
    _ensure_column(conn, "users", "display_name", "display_name TEXT NOT NULL DEFAULT ''")
    _ensure_column(conn, "users", "password_hash", "password_hash TEXT")
    _ensure_column(conn, "users", "is_active", "is_active INTEGER NOT NULL DEFAULT 1")

    # Исполнитель на карточке (назначается из участников доски, этап 2+).
    _ensure_column(conn, "cards", "assignee_id", "assignee_id INTEGER REFERENCES users(id) ON DELETE SET NULL")

    # Срок с временем (этап 5). Старое due_date остаётся для совместимости.
    _ensure_column(conn, "cards", "due_at", "due_at TEXT")
    # Перенос старых дат: 18:00 локального времени. Уже заполненный due_at не трогаем.
    conn.execute(
        """UPDATE cards
           SET due_at = due_date || 'T18:00'
           WHERE (due_at IS NULL OR due_at = '')
             AND due_date IS NOT NULL AND due_date <> ''"""
    )

    # Существующий local (id=1) становится первым администратором.
    # Пароль задаётся только если его ещё нет — чтобы не затирать при повторном запуске.
    row = conn.execute("SELECT * FROM users WHERE id = 1").fetchone()
    if row is not None:
        if not row["display_name"]:
            conn.execute("UPDATE users SET display_name = ? WHERE id = 1", ("Администратор",))
        if row["role"] != "admin":
            conn.execute("UPDATE users SET role = 'admin' WHERE id = 1")
        # is_active мог быть NULL только теоретически; приводим к 1.
        if row["is_active"] is None or row["is_active"] == "":
            conn.execute("UPDATE users SET is_active = 1 WHERE id = 1")
        if not row["password_hash"]:
            conn.execute(
                "UPDATE users SET password_hash = ? WHERE id = 1",
                (generate_password_hash("admin"),),
            )

    # Перенос существующих досок в модель участников (v2.0, без потери данных):
    # создатель доски (boards.user_id) становится владельцем.
    conn.execute(
        """
        INSERT OR IGNORE INTO board_members (board_id, user_id, role)
        SELECT id, user_id, 'owner' FROM boards
        """
    )


def init_db() -> None:
    """Создать схему, базового пользователя и демо-данные (только при пустой БД)."""
    with get_db() as conn:
        conn.executescript(SCHEMA)
        _migrate(conn)

        # Базовый пользователь для свежей БД (администратор). Для существующей БД
        # запись уже есть — INSERT OR IGNORE её не тронет, а _migrate() обновит поля.
        conn.execute(
            """INSERT OR IGNORE INTO users (id, username, display_name, password_hash, role, is_active)
               VALUES (1, 'local', 'Администратор', ?, 'admin', 1)""",
            (generate_password_hash("admin"),),
        )

        if conn.execute("SELECT COUNT(*) AS n FROM boards").fetchone()["n"] == 0:
            _seed_demo(conn)


# --------------------------------------------------------------------------
# Демо-данные: показывают приложение в виде макета сразу после первого запуска.
# Удаляются обычным удалением досок — больше ничего не подставляется.
# --------------------------------------------------------------------------
def _seed_demo(conn: sqlite3.Connection) -> None:
    demo = [
        ("Дом и быт", BOARD_COLORS[0], [
            ("Сделать", [
                ("Купить стиральную машину", "Посмотреть отзывы, замерить нишу", None, "medium"),
                ("Поменять лампочку в коридоре", "", None, "low"),
                ("Выбрать шторы в гостиную", "", "2026-12-28", "low"),
            ]),
            ("В работе", [
                ("Оформить страховку квартиры", "Полис продлевается в декабре", "2026-12-22", "medium"),
            ]),
            ("Готово", [
                ("Записать кота к ветеринару", "", None, "low"),
            ]),
        ]),
        ("Учёба", BOARD_COLORS[1], [
            ("Бэклог", [
                ("Пройти курс по SQL", "Осталось 4 модуля", "2026-12-30", "medium"),
                ("Перечитать конспект по статистике", "", None, "low"),
            ]),
            ("Учу сейчас", [
                ("Домашнее задание № 5", "Сдать до пятницы", "2026-12-11", "high"),
                ("Разобраться с индексами", "", None, "medium"),
            ]),
            ("Сдано", [
                ("Доклад по теме «Нормализация»", "", None, "low"),
            ]),
        ]),
        ("Ремонт", BOARD_COLORS[2], [
            ("Придумать", [
                ("Выбрать плитку для ванной", "Замер — вторник 10:00.", "2026-12-15", "high"),
                ("Смета на электрику", "Две точки под мойкой, одна у зеркала.", "2026-12-20", "medium"),
            ]),
            ("В работе", [
                ("Заказать окна",
                 "Замер — вторник 10:00.\nМонтаж — после стяжки.\nПредоплата 30%.",
                 "2026-12-18", "high"),
                ("Разобрать антресоль", "", None, "low"),
            ]),
            ("Готово", [
                ("Согласовать проект", "Смета подписана, работы начнутся в январе.", None, "low"),
            ]),
        ]),
    ]

    for b_pos, (b_name, b_color, columns) in enumerate(demo):
        cur = conn.execute(
            "INSERT INTO boards (user_id, name, color, position) VALUES (1, ?, ?, ?)",
            (b_name, b_color, (b_pos + 1) * 10),
        )
        board_id = cur.lastrowid
        for c_pos, (c_name, cards) in enumerate(columns):
            cur = conn.execute(
                "INSERT INTO board_columns (board_id, name, position) VALUES (?, ?, ?)",
                (board_id, c_name, (c_pos + 1) * 10),
            )
            column_id = cur.lastrowid
            for t_pos, (title, description, due, priority) in enumerate(cards):
                conn.execute(
                    """INSERT INTO cards
                       (board_id, column_id, title, description, due_date, due_at, priority, position)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                    (
                        board_id, column_id, title, description, due,
                        (due + "T18:00") if due else None,
                        priority, (t_pos + 1) * 10,
                    ),
                )
