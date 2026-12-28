from __future__ import annotations

import asyncio
import base64
import contextlib
import io
import logging
import os
import random
import time
from datetime import datetime, timedelta, timezone
from typing import Any

from aiogram import Bot, Dispatcher, F
from aiogram.enums import ChatAction
from aiogram.filters import Command, CommandStart
from aiogram.types import (
    BotCommand,
    CallbackQuery,
    InlineKeyboardButton,
    InlineKeyboardMarkup,
    MenuButtonWebApp,
    Message,
    WebAppInfo,
)
from dotenv import load_dotenv
from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware

import ai_parser
import logic
import storage

load_dotenv()

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("korobka.app")

BOT_TOKEN = os.getenv("BOT_TOKEN", "").strip()
MINI_APP_URL = os.getenv("MINI_APP_URL", "https://mrivansorokin.github.io/korobka-tg/").strip()
DEFAULT_CHAT_ID = int(os.getenv("DEFAULT_CHAT_ID", "0") or 0)
DEFAULT_GEMINI_KEY = os.getenv("GEMINI_API_KEY", "").strip()

PLEASANT_REWARDS = [
    "☕ Выпить кофе или чай",
    "🍫 Скушать что-то вкусное",
    "😌 Полежать/посидеть с закрытыми глазами",
    "🚶 Прогуляться на свежем воздухе",
    "🛁 Принять ванну или тёплый душ",
    "🎬 Посмотреть мультик",
]

MODE_LABELS = {
    "habit": "Привычка (07:00, 07:30, 08:00, 08:30)",
    "gentle": "Мягкий (только 07:30)",
    "urgent_only": "Только срочные днём",
}

MODEL_LABELS = {
    "gemini-4-neon": "🚀 Топовая — Gemini 4 Neon (макс. ум и точность)",
    "gemini-helium": "⚡ Быстрая — Gemini Helium (лёгкая и экономная)",
}

_bot: Bot | None = None
_polling_task: asyncio.Task[Any] | None = None
_scheduler_task: asyncio.Task[Any] | None = None


def _webapp_btn(text: str = "📦 Открыть Коробку") -> InlineKeyboardButton:
    return InlineKeyboardButton(text=text, web_app=WebAppInfo(url=MINI_APP_URL))


def _mode_keyboard(active: str) -> InlineKeyboardMarkup:
    def label(mode: str, txt: str) -> str:
        return f"✓ {txt}" if active == mode else txt

    return InlineKeyboardMarkup(
        inline_keyboard=[
            [InlineKeyboardButton(text=label("habit", "Привычка: 07:00, 07:30, 08:00, 08:30"), callback_data="mode:habit")],
            [InlineKeyboardButton(text=label("gentle", "Мягкий: только 07:30"), callback_data="mode:gentle")],
            [InlineKeyboardButton(text=label("urgent_only", "Только срочные днём"), callback_data="mode:urgent_only")],
            [_webapp_btn()],
        ]
    )


def _model_keyboard(active: str) -> InlineKeyboardMarkup:
    def label(model: str, txt: str) -> str:
        return f"✓ {txt}" if active == model else txt

    return InlineKeyboardMarkup(
        inline_keyboard=[
            [InlineKeyboardButton(text=label("gemini-4-neon", "🚀 Gemini 4 Neon (топовая)"), callback_data="model:gemini-4-neon")],
            [InlineKeyboardButton(text=label("gemini-helium", "⚡ Gemini Helium (быстрая)"), callback_data="model:gemini-helium")],
            [_webapp_btn()],
        ]
    )


def _format_task_line(t: dict[str, Any], idx: int | None = None) -> str:
    prefix = f"{idx + 1}. " if idx is not None else "• "
    prio = "🔥 " if t.get("is_priority") else ""
    tm = f" ({t['start_time']})" if t.get("start_time") else ""
    bucket = t.get("bucket")
    tag = (
        " — завтра/2–3 дня"
        if bucket == "soon"
        else " — на неделе"
        if bucket == "week"
        else " — в коробке"
        if bucket == "inbox"
        else ""
    )
    return f"{prefix}{prio}{t['title']}{tm}{tag}"


def _save_captured_tasks(
    chat_id: int,
    user: dict[str, Any],
    candidates: list[dict[str, Any]],
    now_utc: datetime,
) -> tuple[list[dict[str, Any]], int, bool]:
    local = logic.get_local_date_parts(now_utc, int(user.get("tz_offset_min") or 180))
    base_id = int(time.time() * 1000) * 100 + random.randint(0, 89)
    now_iso = now_utc.isoformat()

    rows: list[dict[str, Any]] = []
    for i, c in enumerate(candidates):
        rows.append(
            {
                "id": base_id + i,
                "title": c["title"],
                "bucket": c["bucket"],
                "due_date": c.get("due_date"),
                "is_done": False,
                "is_priority": bool(c.get("is_priority")),
                "created_at": now_iso,
                "done_at": None,
                "category": None if c["bucket"] == "inbox" else "only_me",
                "assignee": None,
                "start_time": c.get("start_time"),
                "duration_min": int(c.get("duration_min") or 30),
                "reward": random.choice(PLEASANT_REWARDS) if c["bucket"] == "today" else None,
                "trash_reason": None,
                "reminded_time_key": None,
                "snoozed_until": None,
            }
        )

    storage.insert_tasks(chat_id, rows)

    morning_just_closed = (
        user.get("morning_done_date") != local["iso_date"] and 5 <= local["hour"] < 14
    )
    streak_days = int(user.get("streak_days") or 0)
    if morning_just_closed:
        streak_days, streak_last = logic.compute_next_streak(
            user, local["iso_date"], local["yesterday_iso"]
        )
        storage.update_user(
            chat_id,
            morning_done_date=local["iso_date"],
            streak_days=streak_days,
            streak_last_date=streak_last,
        )

    return rows, streak_days, morning_just_closed


async def _reply_with_saved(
    message: Message,
    saved: list[dict[str, Any]],
    streak_days: int,
    morning_just_closed: bool,
) -> None:
    lines = "\n".join(_format_task_line(t, i) for i, t in enumerate(saved))
    if morning_just_closed:
        header = f"✅ Голова свободна! Записал ({len(saved)}). 🔥 Серия утра: {streak_days} дн."
        footer = "\n\nУтренние напоминания на сегодня выключил — хорошего дня!"
    else:
        header = f"✅ Записал ({len(saved)}):"
        footer = ""

    kb_rows: list[list[InlineKeyboardButton]] = []
    if len(saved) == 1:
        t0 = saved[0]
        kb_rows.append(
            [
                InlineKeyboardButton(text="✅ Сделал", callback_data=f"done:{t0['id']}"),
                InlineKeyboardButton(
                    text="Снять 🔥" if t0.get("is_priority") else "🔥 Важно",
                    callback_data=f"prio:{t0['id']}",
                ),
                InlineKeyboardButton(text="🗑", callback_data=f"del:{t0['id']}"),
            ]
        )
    else:
        kb_rows.append(
            [
                InlineKeyboardButton(text=f"✅ {i + 1}", callback_data=f"done:{t['id']}")
                for i, t in enumerate(saved[:4])
            ]
        )
    kb_rows.append([_webapp_btn()])

    await message.answer(
        f"{header}\n\n{lines}{footer}",
        reply_markup=InlineKeyboardMarkup(inline_keyboard=kb_rows),
    )


def _create_dispatcher() -> Dispatcher:
    dp = Dispatcher()

    @dp.message(CommandStart())
    @dp.message(Command("help"))
    async def cmd_start(message: Message) -> None:
        storage.ensure_user(message.chat.id)
        await message.answer(
            "Привет! Я твой личный ассистент по делам, календарю и планированию в «Коробке».\n\n"
            "🎙 Просто надиктуй голосовое или напиши в чат:\n"
            "• Накидай мысли — сам соберу чёткие задачи\n"
            "• Спроси совет по дню («с чего начать?», «как разгрузить план?»)\n"
            "• Управляй делами словами («перенеси звонок на 16:00», «Ивану уже позвонил, закрывай»)\n\n"
            "🎯 Держу фокус только на задачах и планировании — в посторонние темы не ухожу и не жгу токены.\n"
            "🌅 Утром (07:00, 07:30, 08:00, 08:30 МСК) мягко напомню разгрузить голову. Ночью (21:00–06:59) — тишина.\n\n"
            "Команды:\n"
            "/today — дела на сегодня\n"
            "/clear — сбросить контекст диалога\n"
            "/mode — режим утренних напоминаний\n"
            "/model — выбор модели ИИ\n"
            "/key — подключить/проверить ключ Gemini",
            reply_markup=InlineKeyboardMarkup(inline_keyboard=[[_webapp_btn()]]),
        )

    @dp.message(Command("clear"))
    async def cmd_clear(message: Message) -> None:
        storage.ensure_user(message.chat.id)
        storage.clear_chat_history(message.chat.id)
        await message.answer("🧹 Память диалога очищена. Дела в Коробке на месте!")

    @dp.message(Command("mode"))
    async def cmd_mode(message: Message) -> None:
        user = storage.ensure_user(message.chat.id)
        mode = str(user.get("morning_mode") or "habit")
        await message.answer(
            f"⚙️ Сейчас: {MODE_LABELS.get(mode, mode)}\n\nВыбери комфортный ритм:",
            reply_markup=_mode_keyboard(mode),
        )

    @dp.message(Command("model"))
    async def cmd_model(message: Message) -> None:
        user = storage.ensure_user(message.chat.id)
        active = str(user.get("ai_model") or ai_parser.PRIMARY_MODEL)
        await message.answer(
            f"🧠 Модель сейчас: {MODEL_LABELS.get(active, active)}\n\nВыбери модель для разбора голосовых и текста:",
            reply_markup=_model_keyboard(active),
        )

    @dp.message(Command("key"))
    async def cmd_key(message: Message) -> None:
        user = storage.ensure_user(message.chat.id)
        parts = (message.text or "").split(maxsplit=1)
        arg = parts[1].strip() if len(parts) > 1 else ""
        if not arg:
            has_key = bool(user.get("ai_key") or DEFAULT_GEMINI_KEY)
            active = str(user.get("ai_model") or ai_parser.PRIMARY_MODEL)
            status_line = f"Сейчас ключ подключён (модель: `{active}`).\n\n" if has_key else ""
            await message.answer(
                f"{status_line}Чтобы подключить или обновить ключ, отправь:\n"
                "`/key ТВОЙ_КЛЮЧ_GEMINI`\n\n"
                "Ключ сразу проверится и удалится из чата для безопасности.",
                parse_mode="Markdown",
                reply_markup=InlineKeyboardMarkup(
                    inline_keyboard=[
                        [InlineKeyboardButton(text="🔑 Google AI Studio", url="https://aistudio.google.com/apikey")]
                    ]
                ),
            )
            return
        with contextlib.suppress(Exception):
            await message.delete()
        wait_msg = await message.answer("⏳ Проверяю ключ на флагманской модели...")
        preferred = str(user.get("ai_model") or ai_parser.PRIMARY_MODEL)
        ok, active_model, err = await ai_parser.verify_gemini_key(arg, preferred)
        if ok:
            updates: dict[str, Any] = {"ai_key": arg}
            if active_model in MODEL_LABELS:
                updates["ai_model"] = active_model
            storage.update_user(message.chat.id, **updates)
            await wait_msg.edit_text(
                f"✅ Ключ проверен и сохранён!\n"
                f"Активна модель: {MODEL_LABELS.get(active_model, active_model)}\n\n"
                f"Можешь прямо сейчас надиктовать голосовое или написать задачи в этот чат!"
            )
        else:
            await wait_msg.edit_text(
                f"❌ Ключ не прошёл проверку ({err}).\n"
                f"Старый ключ не тронул. Проверь, что скопировал ключ полностью без пробелов."
            )

    @dp.message(Command("today"))
    async def cmd_today(message: Message) -> None:
        user = storage.ensure_user(message.chat.id)
        local = logic.get_local_date_parts(datetime.now(timezone.utc), int(user.get("tz_offset_min") or 180))
        all_tasks = storage.list_tasks(message.chat.id, active_only=True)
        for r in logic.rollover_tasks(all_tasks, local["iso_date"]):
            storage.update_task(message.chat.id, r["id"], bucket=r["bucket"], due_date=r["due_date"])
        today_list = sorted(
            [t for t in all_tasks if t.get("bucket") == "today"],
            key=lambda x: x.get("start_time") or "99:99",
        )
        if not today_list:
            await message.answer(
                "На сегодня чисто. Надиктуй или напиши, если что-то крутится в голове!",
                reply_markup=InlineKeyboardMarkup(inline_keyboard=[[_webapp_btn()]]),
            )
            return
        body = "\n".join(_format_task_line(t, i) for i, t in enumerate(today_list))
        done_row = [
            InlineKeyboardButton(text=f"✅ {i + 1}", callback_data=f"done:{t['id']}")
            for i, t in enumerate(today_list[:3])
        ]
        await message.answer(
            f"📌 Сегодня ({len(today_list)}):\n\n{body}",
            reply_markup=InlineKeyboardMarkup(inline_keyboard=[done_row, [_webapp_btn()]]),
        )

    async def _process_assistant_turn(
        message: Message,
        bot: Bot,
        *,
        raw_text: str | None = None,
        audio_bytes: bytes | None = None,
        audio_mime: str = "audio/ogg",
    ) -> None:
        chat_id = message.chat.id
        user = storage.ensure_user(chat_id)
        api_key = (user.get("ai_key") or DEFAULT_GEMINI_KEY or "").strip()
        if audio_bytes and not api_key:
            await message.answer(
                "🎙 Чтобы я расшифровывал голосовые прямо в чате, подключи ключ Gemini через `/key ТВОЙ_КЛЮЧ`.",
                parse_mode="Markdown",
                reply_markup=InlineKeyboardMarkup(inline_keyboard=[[_webapp_btn()]]),
            )
            return

        with contextlib.suppress(Exception):
            await bot.send_chat_action(chat_id, ChatAction.TYPING)

        now_utc = datetime.now(timezone.utc)
        local = logic.get_local_date_parts(now_utc, int(user.get("tz_offset_min") or 180))
        all_tasks = storage.list_tasks(chat_id)
        for r in logic.rollover_tasks(all_tasks, local["iso_date"]):
            storage.update_task(chat_id, r["id"], bucket=r["bucket"], due_date=r["due_date"])

        history = storage.get_recent_history(chat_id, limit=6, max_age_minutes=120)
        res = await ai_parser.run_planning_assistant(
            api_key=api_key,
            text=raw_text,
            audio_bytes=audio_bytes,
            audio_mime=audio_mime,
            tasks=all_tasks,
            history=history,
            today_iso=local["iso_date"],
            tomorrow_iso=local["tomorrow_iso"],
            local_hhmm=local["hhmm"],
            is_morning_window=5 <= local["hour"] < 12,
            streak_days=int(user.get("streak_days") or 0),
            preferred_model=str(user.get("ai_model") or ai_parser.PRIMARY_MODEL),
        )

        if res.get("off_topic"):
            await message.answer(
                res.get("reply")
                or "Я ассистент только по делам, календарю и планированию. Чем помочь по задачам?"
            )
            return

        existing_by_id = {int(t["id"]): t for t in all_tasks}
        added_rows: list[dict[str, Any]] = []
        streak_days = int(user.get("streak_days") or 0)
        morning_closed = False

        if res.get("add"):
            added_rows, streak_days, morning_closed = _save_captured_tasks(
                chat_id, user, res["add"], now_utc
            )

        completed_titles: list[str] = []
        for tid in res.get("complete") or []:
            task = existing_by_id.get(int(tid))
            if task and not task.get("is_done"):
                storage.update_task(
                    chat_id,
                    int(tid),
                    is_done=True,
                    done_at=f"{local['iso_date']}T{local['hhmm']}:00",
                    snoozed_until=None,
                )
                completed_titles.append(str(task["title"]))

        updated_lines: list[str] = []
        for upd in res.get("update") or []:
            tid = int(upd["id"])
            task = existing_by_id.get(tid)
            if not task:
                continue
            fields: dict[str, Any] = {k: v for k, v in upd.items() if k != "id"}
            if "start_time" in fields and fields["start_time"] != task.get("start_time"):
                fields["reminded_time_key"] = None
            storage.update_task(chat_id, tid, **fields)
            notes: list[str] = []
            if "start_time" in fields:
                notes.append(fields["start_time"] or "без времени")
            if "bucket" in fields:
                notes.append(
                    {"today": "сегодня", "soon": "2–3 дня/завтра", "week": "неделя", "inbox": "коробка"}.get(
                        fields["bucket"], fields["bucket"]
                    )
                )
            if "is_priority" in fields:
                notes.append("🔥 важно" if fields["is_priority"] else "обычный")
            title_shown = fields.get("title") or task["title"]
            suffix = f" ({', '.join(notes)})" if notes else ""
            updated_lines.append(f"✏️ {title_shown}{suffix}")

        deleted_titles: list[str] = []
        for tid in res.get("delete") or []:
            task = existing_by_id.get(int(tid))
            if task and task.get("bucket") != "trash":
                storage.update_task(chat_id, int(tid), bucket="trash", trash_reason="not_important")
                deleted_titles.append(str(task["title"]))

        sections: list[str] = []
        reply_text = (res.get("reply") or "").strip()
        if reply_text:
            sections.append(reply_text)
        if added_rows:
            head = (
                f"✅ Записал ({len(added_rows)}). 🔥 Серия утра: {streak_days} дн."
                if morning_closed
                else f"📥 Записал ({len(added_rows)}):"
            )
            sections.append(head + "\n" + "\n".join(_format_task_line(t, i) for i, t in enumerate(added_rows)))
            if morning_closed:
                sections.append("Утренние напоминания на сегодня выключил.")
        if completed_titles:
            sections.append("✅ Выполнено:\n" + "\n".join(f"• {t}" for t in completed_titles))
        if updated_lines:
            sections.append("\n".join(updated_lines))
        if deleted_titles:
            sections.append("🗑 Убрано:\n" + "\n".join(f"• {t}" for t in deleted_titles))

        if not sections:
            await message.answer("Не разобрал конкретное дело — напиши или надиктуй чуть конкретнее.")
            return

        kb_rows: list[list[InlineKeyboardButton]] = []
        if len(added_rows) == 1:
            t0 = added_rows[0]
            kb_rows.append(
                [
                    InlineKeyboardButton(text="✅ Сделал", callback_data=f"done:{t0['id']}"),
                    InlineKeyboardButton(
                        text="Снять 🔥" if t0.get("is_priority") else "🔥 Важно",
                        callback_data=f"prio:{t0['id']}",
                    ),
                    InlineKeyboardButton(text="🗑", callback_data=f"del:{t0['id']}"),
                ]
            )
        elif len(added_rows) > 1:
            kb_rows.append(
                [
                    InlineKeyboardButton(text=f"✅ {i + 1}", callback_data=f"done:{t['id']}")
                    for i, t in enumerate(added_rows[:4])
                ]
            )
        kb_rows.append([_webapp_btn()])

        final_text = "\n\n".join(sections)
        await message.answer(
            final_text,
            reply_markup=InlineKeyboardMarkup(inline_keyboard=kb_rows),
        )

        storage.append_chat_history(chat_id, "user", raw_text or "[голосовое сообщение]")
        storage.append_chat_history(chat_id, "assistant", reply_text or final_text[:280])

    @dp.message(F.voice | F.audio)
    async def handle_voice(message: Message, bot: Bot) -> None:
        file_id = message.voice.file_id if message.voice else message.audio.file_id
        mime = (
            (message.voice.mime_type if message.voice else message.audio.mime_type)
            or "audio/ogg"
        )
        buf = io.BytesIO()
        await bot.download(file_id, destination=buf)
        await _process_assistant_turn(
            message,
            bot,
            audio_bytes=buf.getvalue(),
            audio_mime=mime,
        )

    @dp.message((F.text & ~F.text.startswith("/")) | F.caption)
    async def handle_text(message: Message, bot: Bot) -> None:
        raw_text = (message.text or message.caption or "").strip()
        if not raw_text:
            return
        await _process_assistant_turn(message, bot, raw_text=raw_text)

    @dp.callback_query()
    async def handle_callback(cb: CallbackQuery) -> None:
        if not cb.message:
            return
        chat_id = cb.message.chat.id
        data = cb.data or ""
        user = storage.ensure_user(chat_id)
        now_utc = datetime.now(timezone.utc)
        local = logic.get_local_date_parts(now_utc, int(user.get("tz_offset_min") or 180))

        if data == "skip_today":
            storage.update_user(chat_id, morning_skip_date=local["iso_date"])
            await cb.answer("Хорошо, до завтра!")
            with contextlib.suppress(Exception):
                await cb.message.edit_text("👌 Понял, сегодня выходной от утренних напоминаний. Спокойного дня!")
            return

        if data.startswith("mode:"):
            mode = data.split(":", 1)[1]
            if mode in MODE_LABELS:
                storage.update_user(chat_id, morning_mode=mode)
                await cb.answer("Режим обновлён!")
                with contextlib.suppress(Exception):
                    await cb.message.edit_text(
                        f"⚙️ Сейчас: {MODE_LABELS[mode]}\n\nВыбери комфортный ритм:",
                        reply_markup=_mode_keyboard(mode),
                    )
            return

        if data.startswith("model:"):
            model = data.split(":", 1)[1]
            if model in MODEL_LABELS:
                storage.update_user(chat_id, ai_model=model)
                await cb.answer("Модель переключена!")
                with contextlib.suppress(Exception):
                    await cb.message.edit_text(
                        f"🧠 Модель сейчас: {MODEL_LABELS[model]}\n\nВыбери модель для разбора голосовых и текста:",
                        reply_markup=_model_keyboard(model),
                    )
            return

        if ":" not in data:
            return
        action, raw_id = data.split(":", 1)
        try:
            task_id = int(raw_id)
        except ValueError:
            return

        if action == "done":
            storage.update_task(
                chat_id,
                task_id,
                is_done=True,
                done_at=f"{local['iso_date']}T{local['hhmm']}:00",
                snoozed_until=None,
            )
            await cb.answer("Поздравляем, вы выполнили очередное дело!")
            with contextlib.suppress(Exception):
                await cb.message.edit_reply_markup(
                    reply_markup=InlineKeyboardMarkup(inline_keyboard=[[_webapp_btn()]])
                )
        elif action == "snooze":
            until = (now_utc + timedelta(hours=1)).isoformat()
            storage.update_task(chat_id, task_id, snoozed_until=until)
            await cb.answer("⏰ Напомню через 1 час")
        elif action == "tomorrow":
            storage.update_task(
                chat_id,
                task_id,
                bucket="soon",
                due_date=local["tomorrow_iso"],
                start_time=None,
                snoozed_until=None,
                reminded_time_key=None,
            )
            await cb.answer("➡️ Перенесено на завтра")
        elif action == "prio":
            task = storage.get_task(chat_id, task_id)
            nxt = not bool(task and task.get("is_priority"))
            storage.update_task(chat_id, task_id, is_priority=nxt)
            await cb.answer("🔥 Отмечено важным" if nxt else "Приоритет снят")
        elif action == "del":
            storage.update_task(chat_id, task_id, bucket="trash", trash_reason="not_important")
            await cb.answer("🗑 Убрано в вычеркнутые")

    return dp


async def _run_scheduler_tick(bot: Bot) -> None:
    now_utc = datetime.now(timezone.utc)
    for user in storage.get_all_users():
        chat_id = int(user["chat_id"])
        local = logic.get_local_date_parts(now_utc, int(user.get("tz_offset_min") or 180))
        tasks = storage.list_tasks(chat_id, active_only=True)

        for r in logic.rollover_tasks(tasks, local["iso_date"]):
            storage.update_task(chat_id, r["id"], bucket=r["bucket"], due_date=r["due_date"])

        morning = logic.decide_morning_action(user, local)
        if morning:
            try:
                await bot.send_message(
                    chat_id,
                    morning["text"],
                    reply_markup=InlineKeyboardMarkup(
                        inline_keyboard=[
                            [
                                InlineKeyboardButton(text="😴 Выходной сегодня", callback_data="skip_today"),
                                _webapp_btn("📦 Коробка"),
                            ]
                        ]
                    ),
                )
                storage.update_user(
                    chat_id,
                    morning_last_ping_date=local["iso_date"],
                    morning_last_ping_slot=morning["slot"],
                )
                logger.info("Sent morning ping %s to %s", morning["slot"], chat_id)
            except Exception as exc:
                logger.error("Failed morning ping to %s: %s", chat_id, exc)

        day = logic.decide_daytime_reminders(user, tasks, now_utc, local)

        for t in day["snoozed_tasks"]:
            try:
                await bot.send_message(
                    chat_id,
                    f"⏰ Напоминание: {'🔥 ' if t.get('is_priority') else ''}{t['title']}",
                    reply_markup=InlineKeyboardMarkup(
                        inline_keyboard=[
                            [
                                InlineKeyboardButton(text="✅ Сделал", callback_data=f"done:{t['id']}"),
                                InlineKeyboardButton(text="⏰ +1 час", callback_data=f"snooze:{t['id']}"),
                                InlineKeyboardButton(text="➡️ На завтра", callback_data=f"tomorrow:{t['id']}"),
                            ]
                        ]
                    ),
                )
                storage.update_task(chat_id, t["id"], snoozed_until=None)
            except Exception as exc:
                logger.error("Failed snoozed reminder for task %s: %s", t["id"], exc)

        for t in day["timed_tasks"]:
            key = f"{local['iso_date']}@{t['start_time']}"
            try:
                await bot.send_message(
                    chat_id,
                    f"⏱ Скоро ({t['start_time']}): {'🔥 ' if t.get('is_priority') else ''}{t['title']}",
                    reply_markup=InlineKeyboardMarkup(
                        inline_keyboard=[
                            [
                                InlineKeyboardButton(text="✅ Сделал", callback_data=f"done:{t['id']}"),
                                InlineKeyboardButton(text="⏰ +1 час", callback_data=f"snooze:{t['id']}"),
                                InlineKeyboardButton(text="➡️ На завтра", callback_data=f"tomorrow:{t['id']}"),
                            ]
                        ]
                    ),
                )
                storage.update_task(chat_id, t["id"], reminded_time_key=key)
            except Exception as exc:
                logger.error("Failed timed reminder for task %s: %s", t["id"], exc)

        urgent_slot = day["urgent_slot"]
        urgent_tasks = day["urgent_tasks"]
        if urgent_slot and urgent_tasks:
            lines = "\n".join(f"{i + 1}. 🔥 {t['title']}" for i, t in enumerate(urgent_tasks))
            done_row = [
                InlineKeyboardButton(text=f"✅ {i + 1}", callback_data=f"done:{t['id']}")
                for i, t in enumerate(urgent_tasks[:3])
            ]
            try:
                await bot.send_message(
                    chat_id,
                    f"🔥 Важные дела на сегодня:\n\n{lines}",
                    reply_markup=InlineKeyboardMarkup(inline_keyboard=[done_row, [_webapp_btn()]]),
                )
                existing_slots = (
                    {s for s in (user.get("urgent_ping_slots") or "").split(",") if s}
                    if user.get("urgent_ping_date") == local["iso_date"]
                    else set()
                )
                existing_slots.add(urgent_slot)
                storage.update_user(
                    chat_id,
                    urgent_ping_date=local["iso_date"],
                    urgent_ping_slots=",".join(sorted(existing_slots)),
                )
            except Exception as exc:
                logger.error("Failed urgent check-in %s to %s: %s", urgent_slot, chat_id, exc)


async def _scheduler_loop(bot: Bot) -> None:
    logger.info("Exact MSK scheduler started (tick=30s)")
    while True:
        try:
            await _run_scheduler_tick(bot)
        except Exception as exc:
            logger.exception("Scheduler tick error: %s", exc)
        await asyncio.sleep(30)


@contextlib.asynccontextmanager
async def lifespan(_app: FastAPI):
    global _bot, _polling_task, _scheduler_task
    storage.init_db()
    if DEFAULT_CHAT_ID > 0:
        storage.ensure_user(DEFAULT_CHAT_ID)
        logger.info("Ensured default user chat_id=%s", DEFAULT_CHAT_ID)

    if BOT_TOKEN:
        _bot = Bot(token=BOT_TOKEN)
        dp = _create_dispatcher()
        with contextlib.suppress(Exception):
            await _bot.delete_webhook(drop_pending_updates=False)
        with contextlib.suppress(Exception):
            await _bot.set_chat_menu_button(
                menu_button=MenuButtonWebApp(text="Коробка", web_app=WebAppInfo(url=MINI_APP_URL))
            )
        with contextlib.suppress(Exception):
            await _bot.set_my_commands(
                [
                    BotCommand(command="today", description="Дела на сегодня"),
                    BotCommand(command="clear", description="Очистить контекст диалога"),
                    BotCommand(command="mode", description="Режим утренних напоминаний"),
                    BotCommand(command="model", description="Выбор модели ИИ"),
                    BotCommand(command="key", description="Ключ Gemini для голосовых"),
                    BotCommand(command="start", description="О боте"),
                ]
            )
        _polling_task = asyncio.create_task(dp.start_polling(_bot, handle_signals=False))
        _scheduler_task = asyncio.create_task(_scheduler_loop(_bot))
        logger.info("Korobka Telegram bot polling started")
    else:
        logger.warning("BOT_TOKEN is empty; running API only")

    try:
        yield
    finally:
        for task in (_scheduler_task, _polling_task):
            if task:
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await task
        if _bot:
            await _bot.session.close()


app = FastAPI(title="Korobka 2.0 Bot & Sync API", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["content-type", "x-telegram-init-data"],
)


def _require_tg_user(init_data: str | None) -> int:
    chat_id = logic.verify_telegram_init_data(init_data or "", BOT_TOKEN)
    if not chat_id:
        raise HTTPException(status_code=401, detail="Invalid Telegram initData")
    return chat_id


@app.get("/health")
@app.get("/korobka-api/health")
async def health():
    return {
        "ok": True,
        "polling": bool(_polling_task and not _polling_task.done()),
        "scheduler": bool(_scheduler_task and not _scheduler_task.done()),
    }


@app.get("/korobka-api/api/state")
async def api_state(x_telegram_init_data: str | None = Header(default=None)):
    chat_id = _require_tg_user(x_telegram_init_data)
    user = storage.ensure_user(chat_id)
    local = logic.get_local_date_parts(datetime.now(timezone.utc), int(user.get("tz_offset_min") or 180))
    tasks = storage.list_tasks(chat_id)
    for r in logic.rollover_tasks(tasks, local["iso_date"]):
        storage.update_task(chat_id, r["id"], bucket=r["bucket"], due_date=r["due_date"])
    return {
        "tasks": tasks,
        "user": {
            "streak_days": int(user.get("streak_days") or 0),
            "morning_done_today": user.get("morning_done_date") == local["iso_date"],
            "morning_mode": user.get("morning_mode") or "habit",
            "has_ai_key": bool(user.get("ai_key") or DEFAULT_GEMINI_KEY),
        },
    }


@app.post("/korobka-api/api/voice")
async def api_voice(
    request: Request,
    x_telegram_init_data: str | None = Header(default=None),
):
    chat_id = _require_tg_user(x_telegram_init_data)
    user = storage.ensure_user(chat_id)
    api_key = (user.get("ai_key") or DEFAULT_GEMINI_KEY or "").strip()
    if not api_key:
        raise HTTPException(status_code=400, detail="No AI key configured")

    body = await request.json()
    audio_b64 = str(body.get("audio_b64") or "").strip()
    if not audio_b64:
        raise HTTPException(status_code=400, detail="audio_b64 is required")
    audio_mime = str(body.get("mime_type") or "audio/mp4").split(";")[0].strip() or "audio/mp4"
    try:
        audio_bytes = base64.b64decode(audio_b64)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Invalid base64 audio: {exc}")

    now_utc = datetime.now(timezone.utc)
    local = logic.get_local_date_parts(now_utc, int(user.get("tz_offset_min") or 180))
    candidates, used_ai, model_used, smart_reply = await ai_parser.extract_tasks_with_ai(
        api_key=api_key,
        audio_bytes=audio_bytes,
        audio_mime=audio_mime,
        today_iso=local["iso_date"],
        tomorrow_iso=local["tomorrow_iso"],
        is_morning_window=5 <= local["hour"] < 12,
        preferred_model=str(user.get("ai_model") or ai_parser.PRIMARY_MODEL),
    )
    return {
        "ok": True,
        "used_ai": used_ai,
        "model": model_used,
        "reply": smart_reply,
        "tasks": candidates,
    }


@app.post("/korobka-api/api/sync")
async def api_sync(
    request: Request,
    x_telegram_init_data: str | None = Header(default=None),
):
    chat_id = _require_tg_user(x_telegram_init_data)
    user = storage.ensure_user(chat_id)
    body = await request.json()

    if isinstance(body.get("ai_key"), str):
        storage.update_user(chat_id, ai_key=body["ai_key"].strip() or None)

    if isinstance(body.get("tasks"), list):
        storage.sync_tasks_from_webapp(chat_id, body["tasks"])

    user = storage.ensure_user(chat_id)
    local = logic.get_local_date_parts(datetime.now(timezone.utc), int(user.get("tz_offset_min") or 180))
    return {
        "ok": True,
        "user": {
            "streak_days": int(user.get("streak_days") or 0),
            "morning_done_today": user.get("morning_done_date") == local["iso_date"],
            "morning_mode": user.get("morning_mode") or "habit",
            "has_ai_key": bool(user.get("ai_key") or DEFAULT_GEMINI_KEY),
        },
    }
