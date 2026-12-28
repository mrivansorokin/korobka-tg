from __future__ import annotations

import contextlib
import os
import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Iterator

DB_PATH = os.getenv("DB_PATH", "/app/data/korobka.db")

USER_ALLOWED_FIELDS = {
    "tz_offset_min",
    "morning_mode",
    "morning_done_date",
    "morning_skip_date",
    "morning_last_ping_date",
    "morning_last_ping_slot",
    "streak_days",
    "streak_last_date",
    "urgent_ping_date",
    "urgent_ping_slots",
    "ai_key",
    "ai_model",
}

TASK_ALLOWED_FIELDS = {
    "title",
    "bucket",
    "due_date",
    "is_done",
    "is_priority",
    "done_at",
    "category",
    "assignee",
    "start_time",
    "duration_min",
    "reward",
    "trash_reason",
    "reminded_time_key",
    "snoozed_until",
}


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


@contextlib.contextmanager
def _connect(db_path: str | None = None) -> Iterator[sqlite3.Connection]:
    target = db_path or DB_PATH
    Path(target).parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(target, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA foreign_keys=ON;")
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def init_db(db_path: str | None = None) -> None:
    with _connect(db_path) as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS korobka_users (
                chat_id INTEGER PRIMARY KEY,
                tz_offset_min INTEGER NOT NULL DEFAULT 180,
                morning_mode TEXT NOT NULL DEFAULT 'habit',
                morning_done_date TEXT,
                morning_skip_date TEXT,
                morning_last_ping_date TEXT,
                morning_last_ping_slot TEXT,
                streak_days INTEGER NOT NULL DEFAULT 0,
                streak_last_date TEXT,
                urgent_ping_date TEXT,
                urgent_ping_slots TEXT NOT NULL DEFAULT '',
                ai_key TEXT,
                ai_model TEXT NOT NULL DEFAULT 'gemini-4-neon',
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS korobka_tasks (
                chat_id INTEGER NOT NULL,
                id INTEGER NOT NULL,
                title TEXT NOT NULL,
                bucket TEXT NOT NULL DEFAULT 'inbox',
                due_date TEXT,
                is_done INTEGER NOT NULL DEFAULT 0,
                is_priority INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                done_at TEXT,
                category TEXT,
                assignee TEXT,
                start_time TEXT,
                duration_min INTEGER NOT NULL DEFAULT 60,
                reward TEXT,
                trash_reason TEXT,
                reminded_time_key TEXT,
                snoozed_until TEXT,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (chat_id, id),
                FOREIGN KEY (chat_id) REFERENCES korobka_users(chat_id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_korobka_tasks_lookup
                ON korobka_tasks (chat_id, bucket, is_done);

            CREATE TABLE IF NOT EXISTS korobka_chat_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                chat_id INTEGER NOT NULL,
                role TEXT NOT NULL,
                text TEXT NOT NULL,
                created_at TEXT NOT NULL,
                FOREIGN KEY (chat_id) REFERENCES korobka_users(chat_id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_korobka_chat_history_chat
                ON korobka_chat_history (chat_id, id DESC);
            """
        )
        cols = {row["name"] for row in conn.execute("PRAGMA table_info(korobka_users)").fetchall()}
        if "ai_model" not in cols:
            conn.execute(
                "ALTER TABLE korobka_users ADD COLUMN ai_model TEXT NOT NULL DEFAULT 'gemini-4-neon'"
            )


def _row_to_task(row: sqlite3.Row) -> dict[str, Any]:
    d = dict(row)
    d["is_done"] = bool(d.get("is_done"))
    d["is_priority"] = bool(d.get("is_priority"))
    return d


def ensure_user(chat_id: int, db_path: str | None = None) -> dict[str, Any]:
    with _connect(db_path) as conn:
        row = conn.execute(
            "SELECT * FROM korobka_users WHERE chat_id = ?",
            (int(chat_id),),
        ).fetchone()
        if row:
            return dict(row)
        now = _now_iso()
        conn.execute(
            """
            INSERT INTO korobka_users (chat_id, tz_offset_min, morning_mode, urgent_ping_slots, updated_at)
            VALUES (?, 180, 'habit', '', ?)
            """,
            (int(chat_id), now),
        )
        row = conn.execute(
            "SELECT * FROM korobka_users WHERE chat_id = ?",
            (int(chat_id),),
        ).fetchone()
        return dict(row)


def get_all_users(db_path: str | None = None) -> list[dict[str, Any]]:
    with _connect(db_path) as conn:
        rows = conn.execute("SELECT * FROM korobka_users ORDER BY chat_id ASC").fetchall()
        return [dict(r) for r in rows]


def update_user(chat_id: int, db_path: str | None = None, **fields: Any) -> None:
    safe = {k: v for k, v in fields.items() if k in USER_ALLOWED_FIELDS}
    if not safe:
        return
    safe["updated_at"] = _now_iso()
    cols = ", ".join(f"{k} = ?" for k in safe)
    vals = list(safe.values()) + [int(chat_id)]
    with _connect(db_path) as conn:
        conn.execute(f"UPDATE korobka_users SET {cols} WHERE chat_id = ?", vals)


def list_tasks(
    chat_id: int,
    *,
    active_only: bool = False,
    db_path: str | None = None,
) -> list[dict[str, Any]]:
    sql = "SELECT * FROM korobka_tasks WHERE chat_id = ?"
    params: list[Any] = [int(chat_id)]
    if active_only:
        sql += " AND is_done = 0 AND bucket != 'trash'"
    sql += " ORDER BY id ASC"
    with _connect(db_path) as conn:
        rows = conn.execute(sql, params).fetchall()
        return [_row_to_task(r) for r in rows]


def insert_tasks(chat_id: int, rows: list[dict[str, Any]], db_path: str | None = None) -> None:
    if not rows:
        return
    now = _now_iso()
    with _connect(db_path) as conn:
        conn.executemany(
            """
            INSERT INTO korobka_tasks (
                chat_id, id, title, bucket, due_date, is_done, is_priority,
                created_at, done_at, category, assignee, start_time,
                duration_min, reward, trash_reason, reminded_time_key,
                snoozed_until, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            [
                (
                    int(chat_id),
                    int(r["id"]),
                    str(r["title"])[:300],
                    str(r.get("bucket") or "inbox"),
                    r.get("due_date"),
                    1 if r.get("is_done") else 0,
                    1 if r.get("is_priority") else 0,
                    str(r.get("created_at") or now),
                    r.get("done_at"),
                    r.get("category"),
                    r.get("assignee"),
                    r.get("start_time"),
                    int(r.get("duration_min") or 60),
                    r.get("reward"),
                    r.get("trash_reason"),
                    r.get("reminded_time_key"),
                    r.get("snoozed_until"),
                    now,
                )
                for r in rows
            ],
        )


def get_task(chat_id: int, task_id: int, db_path: str | None = None) -> dict[str, Any] | None:
    with _connect(db_path) as conn:
        row = conn.execute(
            "SELECT * FROM korobka_tasks WHERE chat_id = ? AND id = ?",
            (int(chat_id), int(task_id)),
        ).fetchone()
        return _row_to_task(row) if row else None


def update_task(chat_id: int, task_id: int, db_path: str | None = None, **fields: Any) -> None:
    safe: dict[str, Any] = {}
    for k, v in fields.items():
        if k not in TASK_ALLOWED_FIELDS:
            continue
        if k in ("is_done", "is_priority"):
            safe[k] = 1 if v else 0
        else:
            safe[k] = v
    if not safe:
        return
    safe["updated_at"] = _now_iso()
    cols = ", ".join(f"{k} = ?" for k in safe)
    vals = list(safe.values()) + [int(chat_id), int(task_id)]
    with _connect(db_path) as conn:
        conn.execute(
            f"UPDATE korobka_tasks SET {cols} WHERE chat_id = ? AND id = ?",
            vals,
        )


def sync_tasks_from_webapp(
    chat_id: int,
    incoming_tasks: list[dict[str, Any]],
    db_path: str | None = None,
) -> None:
    now = _now_iso()
    with _connect(db_path) as conn:
        existing_rows = conn.execute(
            "SELECT id, reminded_time_key, snoozed_until FROM korobka_tasks WHERE chat_id = ?",
            (int(chat_id),),
        ).fetchall()
        existing_map = {
            int(r["id"]): (r["reminded_time_key"], r["snoozed_until"]) for r in existing_rows
        }

        incoming_ids: set[int] = set()
        for t in incoming_tasks:
            raw_id = t.get("id")
            if raw_id is None:
                continue
            try:
                task_id = int(raw_id)
            except (TypeError, ValueError):
                continue
            incoming_ids.add(task_id)
            reminded_key, snoozed_until = existing_map.get(task_id, (None, None))
            dur_raw = t.get("duration_min")
            try:
                dur = int(dur_raw) if dur_raw else 60
                if dur <= 0:
                    dur = 60
            except (TypeError, ValueError):
                dur = 60

            conn.execute(
                """
                INSERT INTO korobka_tasks (
                    chat_id, id, title, bucket, due_date, is_done, is_priority,
                    created_at, done_at, category, assignee, start_time,
                    duration_min, reward, trash_reason, reminded_time_key,
                    snoozed_until, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(chat_id, id) DO UPDATE SET
                    title = excluded.title,
                    bucket = excluded.bucket,
                    due_date = excluded.due_date,
                    is_done = excluded.is_done,
                    is_priority = excluded.is_priority,
                    created_at = excluded.created_at,
                    done_at = excluded.done_at,
                    category = excluded.category,
                    assignee = excluded.assignee,
                    start_time = excluded.start_time,
                    duration_min = excluded.duration_min,
                    reward = excluded.reward,
                    trash_reason = excluded.trash_reason,
                    updated_at = excluded.updated_at
                """,
                (
                    int(chat_id),
                    task_id,
                    str(t.get("title") or "")[:300],
                    str(t.get("bucket") or "inbox"),
                    str(t["due_date"]) if t.get("due_date") else None,
                    1 if t.get("is_done") else 0,
                    1 if t.get("is_priority") else 0,
                    str(t.get("created_at") or now),
                    str(t["done_at"]) if t.get("done_at") else None,
                    str(t["category"]) if t.get("category") else None,
                    str(t["assignee"]) if t.get("assignee") else None,
                    str(t["start_time"]) if t.get("start_time") else None,
                    dur,
                    str(t["reward"]) if t.get("reward") else None,
                    str(t["trash_reason"]) if t.get("trash_reason") else None,
                    reminded_key,
                    snoozed_until,
                    now,
                ),
            )

        to_delete = [tid for tid in existing_map if tid not in incoming_ids]
        if to_delete:
            placeholders = ",".join("?" for _ in to_delete)
            conn.execute(
                f"DELETE FROM korobka_tasks WHERE chat_id = ? AND id IN ({placeholders})",
                [int(chat_id), *to_delete],
            )


def append_chat_history(
    chat_id: int,
    role: str,
    text: str,
    db_path: str | None = None,
) -> None:
    clean = (text or "").strip()[:300]
    if not clean:
        return
    with _connect(db_path) as conn:
        conn.execute(
            "INSERT INTO korobka_chat_history (chat_id, role, text, created_at) VALUES (?, ?, ?, ?)",
            (int(chat_id), str(role), clean, _now_iso()),
        )
        conn.execute(
            """
            DELETE FROM korobka_chat_history
            WHERE chat_id = ?
              AND id NOT IN (
                  SELECT id FROM korobka_chat_history
                  WHERE chat_id = ?
                  ORDER BY id DESC
                  LIMIT 12
              )
            """,
            (int(chat_id), int(chat_id)),
        )


def get_recent_history(
    chat_id: int,
    *,
    limit: int = 6,
    max_age_minutes: int = 120,
    db_path: str | None = None,
) -> list[dict[str, str]]:
    cutoff = (datetime.now(timezone.utc) - timedelta(minutes=max_age_minutes)).isoformat()
    with _connect(db_path) as conn:
        rows = conn.execute(
            """
            SELECT role, text FROM korobka_chat_history
            WHERE chat_id = ? AND created_at >= ?
            ORDER BY id DESC
            LIMIT ?
            """,
            (int(chat_id), cutoff, int(limit)),
        ).fetchall()
    return [{"role": str(r["role"]), "text": str(r["text"])} for r in reversed(rows)]


def clear_chat_history(chat_id: int, db_path: str | None = None) -> None:
    with _connect(db_path) as conn:
        conn.execute("DELETE FROM korobka_chat_history WHERE chat_id = ?", (int(chat_id),))
