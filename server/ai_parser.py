from __future__ import annotations

import base64
import json
import logging
import os
import re
from typing import Any

import httpx

from logic import is_smalltalk_only, parse_russian_tasks_fallback

logger = logging.getLogger("korobka.ai")

PRIMARY_MODEL = "gemini-4-neon"
FALLBACK_MODEL = "gemini-helium"
AVAILABLE_MODELS = (PRIMARY_MODEL, FALLBACK_MODEL)
INTERACTIONS_URL = "https://generativelanguage.googleapis.com/v1/interactions"
API_REVISION = "2026-05-20"
DEFAULT_PROXY_URL = os.getenv("GEMINI_PROXY_URL", "").strip()


def _make_client(timeout: float, use_proxy: bool = True) -> httpx.AsyncClient:
    proxy = DEFAULT_PROXY_URL if (use_proxy and DEFAULT_PROXY_URL) else None
    return httpx.AsyncClient(proxy=proxy, timeout=timeout)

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


def _extract_interactions_text(payload: dict[str, Any]) -> str:
    if payload.get("output_text"):
        return str(payload["output_text"])
    chunks: list[str] = []
    if isinstance(payload.get("steps"), list):
        for step in payload["steps"]:
            if not isinstance(step, dict):
                continue
            for c in step.get("content") or []:
                if isinstance(c, dict) and c.get("type") == "text" and c.get("text"):
                    chunks.append(str(c["text"]))
    return "".join(chunks)


def _parse_ai_json_response(
    raw_out: str,
    *,
    is_morning_window: bool,
    today_iso: str,
    tomorrow_iso: str,
) -> tuple[list[dict[str, Any]], str | None]:
    cleaned = re.sub(r"```(?:json)?|```", "", raw_out, flags=re.IGNORECASE).strip()
    parsed: Any
    try:
        parsed = json.loads(cleaned)
    except json.JSONDecodeError:
        obj_match = re.search(r"\{.*\}", cleaned, flags=re.DOTALL)
        arr_match = re.search(r"\[.*\]", cleaned, flags=re.DOTALL)
        if obj_match:
            parsed = json.loads(obj_match.group(0))
        elif arr_match:
            parsed = json.loads(arr_match.group(0))
        else:
            raise

    smart_reply: str | None = None
    if isinstance(parsed, dict):
        reply_val = parsed.get("reply")
        if isinstance(reply_val, str) and reply_val.strip():
            smart_reply = reply_val.strip()[:500]
        raw_tasks = parsed.get("tasks") or []
    else:
        raw_tasks = parsed

    tasks = _sanitize_candidates(
        raw_tasks,
        is_morning_window=is_morning_window,
        today_iso=today_iso,
        tomorrow_iso=tomorrow_iso,
    )
    return tasks, smart_reply


async def _call_gemini_interactions(
    client: httpx.AsyncClient,
    api_key: str,
    model: str,
    input_blocks: Any,
    *,
    system_instruction: str | None = None,
    max_output_tokens: int = 550,
) -> tuple[str | None, str]:
    thinking_level = "low" if model == PRIMARY_MODEL else "minimal"
    body: dict[str, Any] = {
        "model": model,
        "input": input_blocks,
        "store": False,
        "generation_config": {
            "thinking_level": thinking_level,
            "max_output_tokens": max_output_tokens,
        },
    }
    if system_instruction:
        body["system_instruction"] = system_instruction

    resp = await client.post(
        INTERACTIONS_URL,
        headers={
            "Content-Type": "application/json",
            "x-goog-api-key": api_key,
            "Api-Revision": API_REVISION,
        },
        json=body,
    )
    if resp.status_code == 200:
        data = resp.json()
        text = _extract_interactions_text(data).strip()
        usage = data.get("usage") or {}
        if usage:
            logger.info(
                "Gemini (%s) tokens: in=%s out=%s thought=%s total=%s",
                model,
                usage.get("total_input_tokens"),
                usage.get("total_output_tokens"),
                usage.get("total_thought_tokens"),
                usage.get("total_tokens"),
            )
        return text, ""
    err_detail = f"HTTP {resp.status_code}"
    try:
        err_body = resp.json()
        msg = (err_body.get("error") or {}).get("message")
        if msg:
            err_detail = f"HTTP {resp.status_code}: {str(msg)[:160]}"
    except Exception:
        pass
    logger.warning("Gemini Interactions (%s) failed: %s", model, err_detail)
    return None, err_detail


BUCKET_ORDER = {"today": 0, "soon": 1, "tomorrow": 1, "date": 2, "week": 3, "inbox": 4, "delegated": 5}

ASSISTANT_SYSTEM_INSTRUCTION = (
    "Ты спокойный, чёткий и доброжелательный личный ассистент по задачам, календарю, приоритетам и фокусу "
    "в приложении «Коробка».\n"
    "РАЗРЕШЁННЫЕ ТЕМЫ ТОЛЬКО: планирование дня и недели, расписание, время и длительность задач, "
    "расстановка приоритетов, разбиение сложных дел, борьба с перегрузом и прокрастинацией, "
    "контроль выполнения, привычка утренней разгрузки, делегирование и работа с Коробкой.\n"
    "ЖЁСТКОЕ ОГРАНИЧЕНИЕ НА ОФФТОП: на любые посторонние темы (новости, политика, рецепты, код, история, "
    "отношения, сочинения, фильмы, общие энциклопедические вопросы не про дела и календарь) ставь "
    "\"off_topic\": true, оставляй все массивы действий пустыми [] и вежливо верни к делу в 1–2 коротких "
    "предложениях (например: «Я ассистент только по делам, календарю и планированию — в посторонние темы не ухожу, "
    "чтобы беречь твой фокус и токены. Чем помочь по задачам?»).\n"
    "КРАТКОСТЬ: reply всегда лаконичный (1–4 коротких предложения), без воды, лекций и простыней.\n"
    "ФОРМАТ ОТВЕТА — ТОЛЬКО валидный JSON-объект без markdown:\n"
    '{"off_topic":false,"reply":"короткий ответ или null",'
    '"add":[{"title":"Позвонить Артуру","bucket":"today|soon|week|inbox","is_priority":true,"start_time":"HH:MM","duration_min":30,"due_date_offset":0}],'
    '"complete":[],'
    '"update":[{"id":123,"start_time":"16:00","bucket":"today","due_date_offset":0,"is_priority":true,"duration_min":30,"title":"..."}],'
    '"delete":[]}\n'
    "ПРАВИЛА ДЕЙСТВИЙ:\n"
    "- Новые дела клади в \"add\" (чёткое действие 2–8 слов, без слов-паразитов «ну/короче/надо бы»).\n"
    "- \"complete\", \"update\", \"delete\" используй ТОЛЬКО с точными id из списка текущих дел ниже.\n"
    "- «срочно/важно/обязательно/не забыть» -> is_priority: true, bucket: \"today\".\n"
    "- Конкретное время («до обеда»=12:00, «в обед»=13:00, «в 7 вечера»=19:00) -> start_time: \"HH:MM\", bucket: \"today\".\n"
    "- duration_min выбирай из 15, 30, 45, 60, 90.\n"
    "- «завтра» -> bucket: \"soon\", due_date_offset: 1; «через 2–3 дня» -> bucket: \"soon\", due_date_offset: 2; «на неделе» -> bucket: \"week\".\n"
    "- Если пользователь просто спрашивает совет по плану дня, просит расставить приоритеты или обсуждает планирование — ответь в \"reply\", а массивы действий оставь пустыми."
)


def format_tasks_context(tasks: list[dict[str, Any]], today_iso: str, streak_days: int = 0) -> str:
    done_today = sum(
        1 for t in tasks if t.get("is_done") and str(t.get("done_at") or "").startswith(today_iso)
    )
    active = [t for t in tasks if not t.get("is_done") and t.get("bucket") != "trash"]
    inbox_count = sum(1 for t in active if t.get("bucket") == "inbox")
    active.sort(
        key=lambda t: (
            BUCKET_ORDER.get(str(t.get("bucket") or "inbox"), 9),
            0 if t.get("is_priority") else 1,
            t.get("start_time") or "99:99",
        )
    )
    lines = [
        f"Сводка: активных={len(active)}, в коробке={inbox_count}, закрыто сегодня={done_today}, серия утра={streak_days} дн."
    ]
    for t in active[:25]:
        flags = []
        if t.get("is_priority"):
            flags.append("🔥")
        if t.get("start_time"):
            flags.append(str(t["start_time"]))
        elif t.get("due_date") and t.get("bucket") != "today":
            flags.append(str(t["due_date"]))
        dur = t.get("duration_min") or 30
        meta = " | ".join(flags) if flags else f"{dur}m"
        title = str(t.get("title") or "")[:90]
        lines.append(f"[id={t['id']}] {t.get('bucket') or 'inbox'} | {meta} | {title}")
    if len(active) > 25:
        lines.append(f"...и ещё {len(active) - 25} дел")
    return "\n".join(lines)


def _sanitize_int_ids(raw: Any) -> list[int]:
    if not isinstance(raw, list):
        return []
    out: list[int] = []
    seen: set[int] = set()
    for item in raw:
        try:
            val = int(item)
        except (TypeError, ValueError):
            continue
        if val > 0 and val not in seen:
            seen.add(val)
            out.append(val)
    return out


def _sanitize_updates(raw: Any, *, today_iso: str, tomorrow_iso: str) -> list[dict[str, Any]]:
    if not isinstance(raw, list):
        return []
    out: list[dict[str, Any]] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        try:
            task_id = int(item.get("id"))
        except (TypeError, ValueError):
            continue
        if task_id <= 0:
            continue
        upd: dict[str, Any] = {"id": task_id}
        if isinstance(item.get("title"), str) and item["title"].strip():
            title = item["title"].strip()[:280]
            upd["title"] = title[0].upper() + title[1:]
        if isinstance(item.get("bucket"), str) and item["bucket"] in ALLOWED_BUCKETS:
            upd["bucket"] = item["bucket"]
            if upd["bucket"] == "today":
                upd["due_date"] = today_iso
            elif upd["bucket"] == "soon" and str(item.get("due_date_offset")) == "1":
                upd["due_date"] = tomorrow_iso
            elif upd["bucket"] in ("inbox", "week"):
                upd["due_date"] = None
        if isinstance(item.get("due_date"), str) and ISO_RE.match(item["due_date"]):
            upd["due_date"] = item["due_date"]
        if "is_priority" in item and isinstance(item["is_priority"], bool):
            upd["is_priority"] = item["is_priority"]
        if "start_time" in item:
            st = item["start_time"]
            if st is None or st == "":
                upd["start_time"] = None
            elif isinstance(st, str) and HHMM_RE.match(st):
                upd["start_time"] = st
        if "duration_min" in item:
            try:
                dur = int(item["duration_min"])
                if 10 <= dur <= 240:
                    upd["duration_min"] = dur
            except (TypeError, ValueError):
                pass
        if len(upd) > 1:
            out.append(upd)
    return out


def _parse_assistant_json(
    raw_out: str,
    *,
    is_morning_window: bool,
    today_iso: str,
    tomorrow_iso: str,
) -> dict[str, Any]:
    cleaned = re.sub(r"```(?:json)?|```", "", raw_out, flags=re.IGNORECASE).strip()
    try:
        parsed = json.loads(cleaned)
    except json.JSONDecodeError:
        obj_match = re.search(r"\{.*\}", cleaned, flags=re.DOTALL)
        if not obj_match:
            raise
        parsed = json.loads(obj_match.group(0))

    if isinstance(parsed, list):
        return {
            "off_topic": False,
            "reply": None,
            "add": _sanitize_candidates(
                parsed,
                is_morning_window=is_morning_window,
                today_iso=today_iso,
                tomorrow_iso=tomorrow_iso,
            ),
            "complete": [],
            "update": [],
            "delete": [],
        }

    off_topic = bool(parsed.get("off_topic"))
    reply_raw = parsed.get("reply")
    reply = reply_raw.strip()[:700] if isinstance(reply_raw, str) and reply_raw.strip() else None

    if off_topic:
        return {
            "off_topic": True,
            "reply": reply
            or "Я ассистент только по делам, календарю и планированию — в посторонние темы не ухожу, чтобы беречь твой фокус и токены. Чем помочь по задачам?",
            "add": [],
            "complete": [],
            "update": [],
            "delete": [],
        }

    raw_add = parsed.get("add")
    if raw_add is None:
        raw_add = parsed.get("tasks") or []

    return {
        "off_topic": False,
        "reply": reply,
        "add": _sanitize_candidates(
            raw_add,
            is_morning_window=is_morning_window,
            today_iso=today_iso,
            tomorrow_iso=tomorrow_iso,
        ),
        "complete": _sanitize_int_ids(parsed.get("complete")),
        "update": _sanitize_updates(parsed.get("update"), today_iso=today_iso, tomorrow_iso=tomorrow_iso),
        "delete": _sanitize_int_ids(parsed.get("delete")),
    }


async def run_planning_assistant(
    *,
    api_key: str,
    text: str | None = None,
    audio_bytes: bytes | None = None,
    audio_mime: str = "audio/ogg",
    tasks: list[dict[str, Any]],
    history: list[dict[str, str]],
    today_iso: str,
    tomorrow_iso: str,
    local_hhmm: str,
    is_morning_window: bool,
    streak_days: int = 0,
    preferred_model: str = PRIMARY_MODEL,
) -> dict[str, Any]:
    key = (api_key or "").strip()
    clipped_text = (text or "").strip()[:1500] if text else None

    fallback_res = lambda tasks_list, reply_txt=None: {
        "off_topic": False,
        "reply": reply_txt,
        "add": tasks_list,
        "complete": [],
        "update": [],
        "delete": [],
        "used_ai": False,
        "model": "fallback",
    }

    if not key:
        if clipped_text:
            if is_smalltalk_only(clipped_text):
                return fallback_res(
                    [],
                    "Привет! Надиктуй голосовое или напиши, что в голове — помогу разобрать и спланировать день.",
                )
            return fallback_res(
                parse_russian_tasks_fallback(
                    clipped_text,
                    is_morning_window=is_morning_window,
                    today_iso=today_iso,
                    tomorrow_iso=tomorrow_iso,
                )
            )
        return fallback_res([])

    # Groq Whisper path for voice messages
    if key.startswith("gsk_") and audio_bytes:
        async with _make_client(40.0, use_proxy=False) as client:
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
                    transcript = str(resp.json().get("text") or "").strip()[:1500]
                    if transcript and not is_smalltalk_only(transcript):
                        res = fallback_res(
                            parse_russian_tasks_fallback(
                                transcript,
                                is_morning_window=is_morning_window,
                                today_iso=today_iso,
                                tomorrow_iso=tomorrow_iso,
                            )
                        )
                        res["used_ai"] = True
                        res["model"] = "groq-whisper"
                        return res
            except Exception as exc:
                logger.warning("Groq transcription failed: %s", exc)
        return fallback_res([])

    ctx_lines = [
        f"Сейчас: {today_iso} {local_hhmm} МСК (завтра {tomorrow_iso}).",
        f"Окно дня: {'утро (новые дела без даты -> today)' if is_morning_window else 'обычное время (новые дела без даты -> inbox)'}.",
        "",
        "Текущие дела пользователя:",
        format_tasks_context(tasks, today_iso, streak_days),
    ]
    if history:
        ctx_lines.append("")
        ctx_lines.append("Недавний контекст диалога (коротко):")
        for h in history[-6:]:
            who = "Пользователь" if h.get("role") == "user" else "Ассистент"
            ctx_lines.append(f"{who}: {str(h.get('text') or '')[:260]}")
    if clipped_text:
        ctx_lines.append("")
        ctx_lines.append(f"Новое сообщение пользователя:\n{clipped_text}")
    else:
        ctx_lines.append("")
        ctx_lines.append("Новое сообщение пользователя: см. голосовое сообщение ниже.")

    input_blocks: list[dict[str, Any]] = [{"type": "text", "text": "\n".join(ctx_lines)}]
    if audio_bytes:
        b64_audio = base64.b64encode(audio_bytes).decode("ascii")
        input_blocks.append({"type": "audio", "data": b64_audio, "mime_type": audio_mime})

    models_to_try = [preferred_model if preferred_model in AVAILABLE_MODELS else PRIMARY_MODEL]
    for m in AVAILABLE_MODELS:
        if m not in models_to_try:
            models_to_try.append(m)

    async with _make_client(40.0, use_proxy=True) as client:
        for model in models_to_try:
            try:
                raw_out, _err = await _call_gemini_interactions(
                    client,
                    key,
                    model,
                    input_blocks,
                    system_instruction=ASSISTANT_SYSTEM_INSTRUCTION,
                    max_output_tokens=550,
                )
                if not raw_out:
                    continue
                parsed = _parse_assistant_json(
                    raw_out,
                    is_morning_window=is_morning_window,
                    today_iso=today_iso,
                    tomorrow_iso=tomorrow_iso,
                )
                parsed["used_ai"] = True
                parsed["model"] = model
                return parsed
            except Exception as exc:
                logger.warning("Assistant (%s) error: %s", model, exc)

    if clipped_text:
        if is_smalltalk_only(clipped_text):
            return fallback_res(
                [],
                "Привет! Надиктуй голосовое или напиши, что в голове — помогу разобрать и спланировать день.",
            )
        return fallback_res(
            parse_russian_tasks_fallback(
                clipped_text,
                is_morning_window=is_morning_window,
                today_iso=today_iso,
                tomorrow_iso=tomorrow_iso,
            )
        )
    return fallback_res([])


async def verify_gemini_key(
    api_key: str,
    preferred_model: str = PRIMARY_MODEL,
) -> tuple[bool, str, str]:
    key = (api_key or "").strip()
    if not key:
        return False, "", "Пустой ключ"

    if key.startswith("gsk_"):
        async with _make_client(20.0, use_proxy=False) as client:
            try:
                resp = await client.get(
                    "https://api.groq.com/openai/v1/models",
                    headers={"Authorization": f"Bearer {key}"},
                )
                if resp.status_code == 200:
                    return True, "groq-whisper", ""
                return False, "", f"Groq HTTP {resp.status_code}"
            except Exception as exc:
                return False, "", str(exc)[:120]

    async with _make_client(20.0, use_proxy=True) as client:
        models_to_try = [preferred_model if preferred_model in AVAILABLE_MODELS else PRIMARY_MODEL]
        for m in AVAILABLE_MODELS:
            if m not in models_to_try:
                models_to_try.append(m)

        last_err = ""
        for model in models_to_try:
            try:
                out, err = await _call_gemini_interactions(
                    client, key, model, "Ответь одним словом: ОК"
                )
                if out is not None:
                    return True, model, ""
                last_err = err
            except Exception as exc:
                last_err = str(exc)[:120]
        return False, "", last_err or "Неизвестная ошибка"


async def extract_tasks_with_ai(
    *,
    api_key: str,
    text: str | None = None,
    audio_bytes: bytes | None = None,
    audio_mime: str = "audio/ogg",
    today_iso: str,
    tomorrow_iso: str,
    is_morning_window: bool,
    preferred_model: str = PRIMARY_MODEL,
) -> tuple[list[dict[str, Any]], bool, str, str | None]:
    key = (api_key or "").strip()
    if not key:
        if text:
            if is_smalltalk_only(text):
                return (
                    [],
                    False,
                    "fallback",
                    "Привет! Надиктуй голосовое или напиши дела — я сам аккуратно разберу их в Коробку.",
                )
            return (
                parse_russian_tasks_fallback(
                    text,
                    is_morning_window=is_morning_window,
                    today_iso=today_iso,
                    tomorrow_iso=tomorrow_iso,
                ),
                False,
                "fallback",
                None,
            )
        return [], False, "none", None

    # Groq Whisper path for voice messages
    if key.startswith("gsk_") and audio_bytes:
        async with _make_client(40.0, use_proxy=False) as client:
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
                        if is_smalltalk_only(transcript):
                            return (
                                [],
                                True,
                                "groq-whisper",
                                "Привет! Надиктуй задачи, и я сразу сложу их в Коробку.",
                            )
                        return (
                            parse_russian_tasks_fallback(
                                transcript,
                                is_morning_window=is_morning_window,
                                today_iso=today_iso,
                                tomorrow_iso=tomorrow_iso,
                            ),
                            True,
                            "groq-whisper",
                            None,
                        )
            except Exception as exc:
                logger.warning("Groq transcription failed: %s", exc)
        return [], False, "groq-whisper", None

    async with _make_client(40.0, use_proxy=True) as client:

        window_note = (
            "утро (дела по умолчанию относи к today)"
            if is_morning_window
            else "обычное время (без явной даты — inbox)"
        )
        prompt = (
            f"Ты умный, спокойный и лаконичный личный помощник в планировщике «Коробка».\n"
            f"Сегодня {today_iso}, завтра {tomorrow_iso}. Сейчас {window_note}.\n"
            "Проанализируй сообщение пользователя (текст или голосовую запись на русском).\n"
            "Верни ТОЛЬКО валидный JSON-объект без markdown:\n"
            '{"reply":"короткий тёплый ответ на русском или null","tasks":['
            '{"title":"Позвонить Артуру","bucket":"today|soon|week|inbox",'
            '"is_priority":true,"start_time":"HH:MM","duration_min":30,"due_date_offset":0}]}\n'
            "Правила:\n"
            "- Если это просто приветствие, тест или болтовня без конкретных дел "
            "(например «привет», «тест», «как дела», «спасибо») — верни \"tasks\": [] "
            "и дружелюбный короткий ответ в \"reply\" (например: \"Привет! Надиктуй или напиши дела — разберу.\").\n"
            "- Если есть дела: убери слова-паразиты («ну», «короче», «типа», «надо бы»), "
            "разбей поток мыслей на отдельные чёткие действия (глагол + суть, максимум 6–8 слов).\n"
            "- «срочно/важно/обязательно/не забыть/критично» -> is_priority: true, bucket: \"today\".\n"
            "- Если названо конкретное время (в том числе «до обеда»=12:00, «в обед»=13:00, «в 7 вечера»=19:00) "
            "-> start_time: \"HH:MM\", bucket: \"today\".\n"
            "- duration_min выбирай из 15, 30, 45, 60, 90 (по смыслу дела; по умолчанию 30).\n"
            "- «завтра» -> bucket: \"soon\", due_date_offset: 1.\n"
            "- «послезавтра / через 2–3 дня» -> bucket: \"soon\", due_date_offset: 2.\n"
            "- «на неделе / на этой неделе» -> bucket: \"week\".\n"
            "- Если тишина или неразборчиво -> {\"reply\": \"Не расслышал — попробуй ещё раз.\", \"tasks\": []}."
        )
        if text:
            prompt += f"\n\nТекст пользователя:\n{text}"

        input_blocks: list[dict[str, Any]] = [{"type": "text", "text": prompt}]
        if audio_bytes:
            b64_audio = base64.b64encode(audio_bytes).decode("ascii")
            input_blocks.append(
                {"type": "audio", "data": b64_audio, "mime_type": audio_mime}
            )

        models_to_try = [preferred_model if preferred_model in AVAILABLE_MODELS else PRIMARY_MODEL]
        for m in AVAILABLE_MODELS:
            if m not in models_to_try:
                models_to_try.append(m)

        for model in models_to_try:
            try:
                raw_out, _err = await _call_gemini_interactions(client, key, model, input_blocks)
                if not raw_out:
                    continue
                tasks, smart_reply = _parse_ai_json_response(
                    raw_out,
                    is_morning_window=is_morning_window,
                    today_iso=today_iso,
                    tomorrow_iso=tomorrow_iso,
                )
                logger.info("AI parsed %d tasks via %s", len(tasks), model)
                return tasks, True, model, smart_reply
            except Exception as exc:
                logger.warning("Gemini model %s parse/call error: %s", model, exc)

    if text:
        if is_smalltalk_only(text):
            return (
                [],
                False,
                "fallback",
                "Привет! Надиктуй голосовое или напиши дела — я сам аккуратно разберу их в Коробку.",
            )
        return (
            parse_russian_tasks_fallback(
                text,
                is_morning_window=is_morning_window,
                today_iso=today_iso,
                tomorrow_iso=tomorrow_iso,
            ),
            False,
            "fallback",
            None,
        )
    return [], False, "none", None
