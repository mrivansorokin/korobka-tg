from __future__ import annotations

import hashlib
import hmac
import json
import re
from datetime import datetime, timedelta, timezone
from typing import Any
from urllib.parse import parse_qsl

FILLER_PREFIX_RE = re.compile(
    r"^(?:ну|короче|блин|типа|слушай|кстати|значит|так|итак|ещё|еще|плюс|а также|"
    r"мне надо|мне нужно|надо бы|нужно бы|надо|нужно|не забыть|пожалуйста|сделать)\s+",
    re.IGNORECASE,
)
PRIORITY_RE = re.compile(
    r"(?:срочно|важно|обязательно|приоритет|в первую очередь|не забыть|кровь из носу|критично|горит|!$)",
    re.IGNORECASE,
)
SPLIT_CONNECTORS_RE = re.compile(
    r"\n+|;+|\s+(?:и ещё|и еще|а ещё|а еще|ещё надо|еще надо|а также|плюс)\s+",
    re.IGNORECASE,
)
TIME_RE = re.compile(
    r"(?:^|\s)(?:в|к|до)\s*(\d{1,2})(?::(\d{2}))?(?:\s*(ч(?:ас(?:а|ов)?)?|утра|дня|вечера))?(?=$|\s|[.,!])",
    re.IGNORECASE,
)
TOMORROW_RE = re.compile(r"(?:^|\s)завтра(?=$|\s|[.,!;:])", re.IGNORECASE)
SOON_RE = re.compile(r"послезавтра|2[\s–-]+3\s*дня|пару\s*дней", re.IGNORECASE)
WEEK_RE = re.compile(r"на\s+(?:этой\s+)?неделе|эту\s+неделю", re.IGNORECASE)
TODAY_RE = re.compile(r"(?:^|\s)(?:сегодня|утром|дн[её]м|вечером)(?=$|\s|[.,!;:])", re.IGNORECASE)
SMALLTALK_RE = re.compile(
    r"^(?:привет|приветик|здравствуй(?:те)?|доброе\s+утро|добрый\s+(?:день|вечер)|"
    r"салют|хай|йо|тест(?:ирую)?|проверка|как\s+дела|что\s+умеешь|спасибо|благодарю|"
    r"ок(?:ей)?|понял|понятно|хорошо|ладно|пока|hi|hello|test)[\s!.?,]*$",
    re.IGNORECASE,
)


def is_smalltalk_only(text: str) -> bool:
    return bool(SMALLTALK_RE.match((text or "").strip()))

MORNING_COPY: dict[str, str] = {
    "07:00": (
        "🌅 Доброе утро! Пока голова свежая — просто надиктуй сюда 1 голосовое "
        "(или напиши текстом), что сегодня крутится в голове. Я сам разберу это "
        "в чёткие дела, и больше утром не побеспокою."
    ),
    "07:30": (
        "☀️ Мягкое напоминание (07:30): если уже проснулся — скинь мысли одним голосовым "
        "прямо в этот чат. 20 секунд, и голова свободна на весь день."
    ),
    "08:00": (
        "☕ 08:00 — короткий чек-ин. Хватит даже одной главной мысли на сегодня. "
        "Надиктуй её сюда — и я зафиксирую серию утра!"
    ),
    "08:30": (
        "✨ 08:30 — последнее утреннее касание. Если сегодня хочется без задач, "
        "просто нажми «Выходной сегодня», и я замолчу до завтра."
    ),
}


def get_local_date_parts(now_utc: datetime, tz_offset_min: int = 180) -> dict[str, Any]:
    if now_utc.tzinfo is None:
        now_utc = now_utc.replace(tzinfo=timezone.utc)
    shifted = now_utc.astimezone(timezone(timedelta(minutes=tz_offset_min)))
    yesterday = shifted - timedelta(days=1)
    tomorrow = shifted + timedelta(days=1)
    return {
        "iso_date": shifted.strftime("%Y-%m-%d"),
        "yesterday_iso": yesterday.strftime("%Y-%m-%d"),
        "tomorrow_iso": tomorrow.strftime("%Y-%m-%d"),
        "hour": shifted.hour,
        "minute": shifted.minute,
        "hhmm": shifted.strftime("%H:%M"),
    }


def parse_time_to_minutes(hhmm: str | None) -> int | None:
    if not hhmm or ":" not in hhmm:
        return None
    parts = hhmm.split(":", 1)
    if not (parts[0].isdigit() and parts[1].isdigit()):
        return None
    h, m = int(parts[0]), int(parts[1])
    if 0 <= h <= 23 and 0 <= m <= 59:
        return h * 60 + m
    return None


def _extract_time_from_clause(raw: str) -> tuple[str | None, str]:
    cleaned = raw
    if re.search(r"до\s+обеда", cleaned, re.IGNORECASE):
        cleaned = re.sub(r"\s*до\s+обеда\s*", " ", cleaned, flags=re.IGNORECASE).strip()
        return "12:00", cleaned
    if re.search(r"в\s+обед", cleaned, re.IGNORECASE):
        cleaned = re.sub(r"\s*в\s+обед\s*", " ", cleaned, flags=re.IGNORECASE).strip()
        return "13:00", cleaned

    match = TIME_RE.search(cleaned)
    if not match:
        return None, cleaned

    hour = int(match.group(1))
    minute = int(match.group(2)) if match.group(2) else 0
    suffix = (match.group(3) or "").lower()
    has_colon = bool(match.group(2))

    if not has_colon and not suffix and (hour < 7 or hour > 23):
        return None, cleaned
    if hour > 23 or minute > 59:
        return None, cleaned
    if suffix == "вечера" and 1 <= hour < 12:
        hour += 12
    elif suffix == "дня" and 1 <= hour <= 6:
        hour += 12

    return f"{hour:02d}:{minute:02d}", cleaned


def _clean_russian_title(raw: str) -> str:
    s = re.sub(r"^[-•*\d.)]+\s*", "", raw.strip()).strip()
    for _ in range(4):
        nxt = FILLER_PREFIX_RE.sub("", s).strip()
        if nxt == s:
            break
        s = nxt
    s = re.sub(r"\s+", " ", s).rstrip(".,;:").strip()
    if not s:
        return ""
    return s[0].upper() + s[1:]


def parse_russian_tasks_fallback(
    raw_text: str,
    *,
    is_morning_window: bool,
    today_iso: str,
    tomorrow_iso: str,
) -> list[dict[str, Any]]:
    if is_smalltalk_only(raw_text):
        return []
    parts = [p.strip() for p in SPLIT_CONNECTORS_RE.split(raw_text or "") if p.strip()]
    results: list[dict[str, Any]] = []
    seen: set[str] = set()

    for part in parts:
        is_priority = bool(PRIORITY_RE.search(part))
        start_time, cleaned = _extract_time_from_clause(part)
        lower = part.lower()

        bucket = "inbox"
        due_date: str | None = None

        if TOMORROW_RE.search(lower):
            bucket = "soon"
            due_date = tomorrow_iso
        elif SOON_RE.search(lower):
            bucket = "soon"
            due_date = None
        elif WEEK_RE.search(lower):
            bucket = "week"
            due_date = None
        elif TODAY_RE.search(lower) or start_time is not None or is_priority or is_morning_window:
            bucket = "today"
            due_date = today_iso

        title = _clean_russian_title(re.sub(r"!+$", "", cleaned))
        if not title:
            continue

        key = title.lower()
        if key in seen:
            continue
        seen.add(key)

        results.append(
            {
                "title": title[:280],
                "bucket": bucket,
                "due_date": due_date,
                "is_priority": is_priority,
                "start_time": start_time if bucket == "today" else None,
                "duration_min": 30,
            }
        )

    return results


def decide_morning_action(user: dict[str, Any], local: dict[str, Any]) -> dict[str, str] | None:
    hour = int(local["hour"])
    minute = int(local["minute"])
    iso_date = str(local["iso_date"])

    # Hard quiet-hours wall: never disturb before 07:00 or from 21:00 onward
    if hour < 7 or hour >= 21:
        return None
    if user.get("morning_done_date") == iso_date:
        return None
    if user.get("morning_skip_date") == iso_date:
        return None
    if user.get("morning_mode") == "urgent_only":
        return None

    slot: str | None = None
    if hour == 7 and 0 <= minute <= 19:
        slot = "07:00"
    elif hour == 7 and 30 <= minute <= 49:
        slot = "07:30"
    elif hour == 8 and 0 <= minute <= 19:
        slot = "08:00"
    elif hour == 8 and 30 <= minute <= 49:
        slot = "08:30"

    if not slot:
        return None
    if user.get("morning_mode") == "gentle" and slot != "07:30":
        return None
    if user.get("morning_last_ping_date") == iso_date and user.get("morning_last_ping_slot") == slot:
        return None

    return {"slot": slot, "text": MORNING_COPY[slot]}


def decide_daytime_reminders(
    user: dict[str, Any],
    tasks: list[dict[str, Any]],
    now_utc: datetime,
    local: dict[str, Any],
) -> dict[str, Any]:
    empty: dict[str, Any] = {
        "snoozed_tasks": [],
        "timed_tasks": [],
        "urgent_slot": None,
        "urgent_tasks": [],
    }
    hour = int(local["hour"])
    minute = int(local["minute"])
    iso_date = str(local["iso_date"])

    # Hard daytime window: 09:00 through 20:35 local time
    if hour < 9 or hour >= 21 or (hour == 20 and minute > 35):
        return empty

    if now_utc.tzinfo is None:
        now_utc = now_utc.replace(tzinfo=timezone.utc)
    now_min = hour * 60 + minute
    active = [t for t in tasks if not t.get("is_done") and t.get("bucket") != "trash"]

    snoozed_tasks: list[dict[str, Any]] = []
    for t in active:
        raw_snooze = t.get("snoozed_until")
        if not raw_snooze:
            continue
        try:
            dt = datetime.fromisoformat(str(raw_snooze).replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            if dt <= now_utc:
                snoozed_tasks.append(t)
        except ValueError:
            continue

    timed_tasks: list[dict[str, Any]] = []
    for t in active:
        if t.get("bucket") != "today" or not t.get("start_time"):
            continue
        key = f"{iso_date}@{t['start_time']}"
        if t.get("reminded_time_key") == key:
            continue
        start_min = parse_time_to_minutes(str(t["start_time"]))
        if start_min is None:
            continue
        diff = start_min - now_min
        if 0 <= diff <= 16:
            timed_tasks.append(t)

    urgent_slot: str | None = None
    if hour == 13 and 0 <= minute <= 19:
        urgent_slot = "13:00"
    elif hour == 17 and 30 <= minute <= 49:
        urgent_slot = "17:30"

    urgent_tasks: list[dict[str, Any]] = []
    if urgent_slot:
        sent_raw = user.get("urgent_ping_slots") or ""
        sent_slots = (
            {s for s in sent_raw.split(",") if s}
            if user.get("urgent_ping_date") == iso_date
            else set()
        )
        if urgent_slot not in sent_slots:
            urgent_tasks = [
                t
                for t in active
                if t.get("bucket") == "today" and t.get("is_priority") and not t.get("start_time")
            ]
        else:
            urgent_slot = None

    return {
        "snoozed_tasks": snoozed_tasks,
        "timed_tasks": timed_tasks,
        "urgent_slot": urgent_slot,
        "urgent_tasks": urgent_tasks,
    }


def compute_next_streak(
    user: dict[str, Any],
    today_iso: str,
    yesterday_iso: str,
) -> tuple[int, str]:
    last_date = user.get("streak_last_date")
    days = int(user.get("streak_days") or 0)
    if last_date == today_iso:
        return max(1, days), today_iso
    if last_date == yesterday_iso:
        return days + 1, today_iso
    return 1, today_iso


def rollover_tasks(tasks: list[dict[str, Any]], today_iso: str) -> list[dict[str, Any]]:
    changed: list[dict[str, Any]] = []
    for t in tasks:
        if t.get("is_done") or t.get("bucket") == "trash":
            continue
        due = t.get("due_date")
        if t.get("bucket") == "today" and due and due < today_iso:
            t["due_date"] = today_iso
            changed.append(t)
        elif t.get("bucket") in ("tomorrow", "soon", "date") and due and due <= today_iso:
            t["bucket"] = "today"
            t["due_date"] = today_iso
            changed.append(t)
    return changed


def verify_telegram_init_data(init_data: str, bot_token: str) -> int | None:
    if not init_data or not bot_token:
        return None
    pairs = dict(parse_qsl(init_data, keep_blank_values=True))
    received_hash = pairs.pop("hash", None)
    if not received_hash:
        return None

    data_check_string = "\n".join(f"{k}={v}" for k, v in sorted(pairs.items()))
    secret_key = hmac.new(b"WebAppData", bot_token.encode("utf-8"), hashlib.sha256).digest()
    computed = hmac.new(secret_key, data_check_string.encode("utf-8"), hashlib.sha256).hexdigest()

    if not hmac.compare_digest(computed, received_hash.lower()):
        return None

    raw_user = pairs.get("user")
    if not raw_user:
        return None
    try:
        user_obj = json.loads(raw_user)
        user_id = int(user_obj.get("id"))
        return user_id if user_id > 0 else None
    except (TypeError, ValueError, json.JSONDecodeError):
        return None
