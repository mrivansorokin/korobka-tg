from __future__ import annotations

import base64
import json
import logging
import re
from typing import Any

import httpx

from logic import parse_russian_tasks_fallback

logger = logging.getLogger("korobka.ai")

ALLOWED_BUCKETS = {"inbox", "today", "soon", "week", "date"}
HHMM_RE = re.compile(r"^\d{2}:\d{2}$")
ISO_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def _sanitize_candidates(
    raw: Any,
    *,
    is_morning_window: bool,
    today_iso: str,
    tomorrow_iso: str,
) -> list[dict[str, Any]]:
    if not isinstance(raw, list):
        return []
    out: list[dict[str, Any]] = []
    for item in raw:
        if isinstance(item, str):
            title = item.strip()[:280]
            if not title:
                continue
            out.append(
                {
                    "title": title[0].upper() + title[1:],
                    "bucket": "today" if is_morning_window else "inbox",
                    "due_date": today_iso if is_morning_window else None,
                    "is_priority": False,
                    "start_time": None,
                    "duration_min": 30,
                }
            )
            continue
        if not isinstance(item, dict):
            continue
        raw_title = str(item.get("title") or "").strip()[:280]
        if not raw_title:
            continue
        bucket = str(item.get("bucket") or "inbox")
        if bucket not in ALLOWED_BUCKETS:
            bucket = "today" if is_morning_window else "inbox"

        due_date: str | None = None
        if bucket == "today":
            due_date = today_iso
        elif bucket == "soon" and str(item.get("due_date_offset")) == "1":
            due_date = tomorrow_iso
        elif isinstance(item.get("due_date"), str) and ISO_RE.match(item["due_date"]):
            due_date = item["due_date"]

        start_time = (
            item["start_time"]
            if isinstance(item.get("start_time"), str) and HHMM_RE.match(item["start_time"])
            else None
        )
        if start_time and bucket == "inbox":
            bucket = "today"
            due_date = today_iso

        try:
            dur = int(item.get("duration_min") or 30)
            if not (10 <= dur <= 240):
                dur = 30
        except (TypeError, ValueError):
            dur = 30

        out.append(
            {
                "title": raw_title[0].upper() + raw_title[1:],
                "bucket": bucket,
                "due_date": due_date,
                "is_priority": bool(item.get("is_priority")),
                "start_time": start_time if bucket == "today" else None,
                "duration_min": dur,
            }
        )
    return out


async def extract_tasks_with_ai(
    *,
    api_key: str,
    text: str | None = None,
    audio_bytes: bytes | None = None,
    audio_mime: str = "audio/ogg",
    today_iso: str,
    tomorrow_iso: str,
    is_morning_window: bool,
) -> tuple[list[dict[str, Any]], bool]:
    key = (api_key or "").strip()
    if not key:
        if text:
            return (
                parse_russian_tasks_fallback(
                    text,
                    is_morning_window=is_morning_window,
                    today_iso=today_iso,
                    tomorrow_iso=tomorrow_iso,
                ),
                False,
            )
        return [], False

    async with httpx.AsyncClient(timeout=35.0) as client:
        # Groq Whisper path for voice messages
        if key.startswith("gsk_") and audio_bytes:
            try:
                files = {"file": ("voice.ogg", audio_bytes, audio_mime)}
                data = {"model": "whisper-large-v3-turbo", "language": "ru"}
                resp = await client.post(
                    "https://api.groq.com/openai/v1/audio/transcriptions",
                    headers={"Authorization": f"Bearer {key}"},
                    files=files,
                    data=data,
                )
                if resp.status_code == 200:
                    transcript = str(resp.json().get("text") or "").strip()
                    if transcript:
                        return (
                            parse_russian_tasks_fallback(
                                transcript,
                                is_morning_window=is_morning_window,
                                today_iso=today_iso,
                                tomorrow_iso=tomorrow_iso,
                            ),
                            True,
                        )
            except Exception as exc:
                logger.warning("Groq transcription failed: %s", exc)
            return [], False

        window_note = (
            "утро (дела по умолчанию относи к today)"
            if is_morning_window
            else "обычное время (без явной даты — inbox)"
        )
        prompt = (
            f"Сегодня {today_iso}, завтра {tomorrow_iso}. Сейчас {window_note}.\n"
            "Выдели из сообщения пользователя отдельные, короткие и чётко сформулированные задачи "
            "на русском языке (убери слова-паразиты «ну», «короче», «надо бы», сформулируй как понятное "
            "действие, максимум 6–8 слов).\n"
            "Верни ТОЛЬКО валидный JSON-массив объектов без markdown:\n"
            '[{"title":"Позвонить Артуру","bucket":"today|soon|week|inbox",'
            '"is_priority":true,"start_time":"HH:MM","duration_min":30,"due_date_offset":0}]\n'
            "Правила:\n"
            '- "срочно/важно/обязательно/не забыть" -> is_priority: true, bucket: "today".\n'
            '- Если названо конкретное время -> start_time: "HH:MM", bucket: "today".\n'
            '- "завтра" -> bucket: "soon", due_date_offset: 1.\n'
            '- "на неделе" -> bucket: "week".\n'
            "- Если тишина или бессмыслица -> верни []."
        )
        if text:
            prompt += f"\n\nТекст пользователя:\n{text}"

        b64_audio = base64.b64encode(audio_bytes).decode("ascii") if audio_bytes else None
        raw_out = ""

        try:
            input_blocks: list[dict[str, Any]] = [{"type": "text", "text": prompt}]
            if b64_audio:
                input_blocks.append(
                    {"type": "audio", "data": b64_audio, "mime_type": audio_mime}
                )
            inter_resp = await client.post(
                "https://generativelanguage.googleapis.com/v1beta/interactions",
                headers={
                    "Content-Type": "application/json",
                    "x-goog-api-key": key,
                    "Api-Revision": "2026-05-20",
                },
                json={"model": "gemini-4-hydrogen", "input": input_blocks},
            )
            if inter_resp.status_code == 200:
                payload = inter_resp.json()
                if payload.get("output_text"):
                    raw_out = str(payload["output_text"])
                elif isinstance(payload.get("steps"), list):
                    for step in payload["steps"]:
                        for c in step.get("content") or []:
                            if c.get("type") == "text" and c.get("text"):
                                raw_out += str(c["text"])
            else:
                parts: list[dict[str, Any]] = [{"text": prompt}]
                if b64_audio:
                    parts.append(
                        {"inline_data": {"mime_type": audio_mime, "data": b64_audio}}
                    )
                gc_resp = await client.post(
                    "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
                    params={"key": key},
                    json={"contents": [{"parts": parts}]},
                )
                if gc_resp.status_code == 200:
                    gc_data = gc_resp.json()
                    cands = gc_data.get("candidates") or []
                    if cands:
                        raw_out = "".join(
                            str(p.get("text") or "")
                            for p in (cands[0].get("content") or {}).get("parts") or []
                        )
                else:
                    logger.warning("Gemini fallback HTTP %s: %s", gc_resp.status_code, gc_resp.text[:200])

            if raw_out:
                cleaned = re.sub(r"```json|```", "", raw_out, flags=re.IGNORECASE).strip()
                parsed = json.loads(cleaned)
                tasks = _sanitize_candidates(
                    parsed,
                    is_morning_window=is_morning_window,
                    today_iso=today_iso,
                    tomorrow_iso=tomorrow_iso,
                )
                if tasks:
                    return tasks, True
        except Exception as exc:
            logger.warning("Gemini extraction failed: %s", exc)

    if text:
        return (
            parse_russian_tasks_fallback(
                text,
                is_morning_window=is_morning_window,
                today_iso=today_iso,
                tomorrow_iso=tomorrow_iso,
            ),
            False,
        )
    return [], False
