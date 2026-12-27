import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  computeNextStreak,
  decideDaytimeReminders,
  decideMorningAction,
  getLocalDateParts,
  parseRussianTasksFallback,
  rolloverTaskRows,
  type KorobkaTaskRow,
  type KorobkaUserRow,
  type MorningMode,
  type ParsedTaskCandidate,
} from "./logic.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const BOT_TOKEN = Deno.env.get("BOT_TOKEN") || "";
const WEBHOOK_SECRET = Deno.env.get("WEBHOOK_SECRET") || "";
const CRON_SECRET = Deno.env.get("CRON_SECRET") || "";
const DEFAULT_GEMINI_KEY = Deno.env.get("GEMINI_API_KEY") || "";
const MINI_APP_URL = Deno.env.get("MINI_APP_URL") || "https://mrivansorokin.github.io/korobka-tg/";

const PLEASANT_REWARDS = [
  "☕ Выпить кофе или чай",
  "🍫 Скушать что-то вкусное",
  "😌 Полежать/посидеть с закрытыми глазами",
  "🚶 Прогуляться на свежем воздухе",
  "🛁 Принять ванну или тёплый душ",
  "🎬 Посмотреть мультик",
];

const MODE_LABELS: Record<MorningMode, string> = {
  habit: "Привычка (07:00, 07:30, 08:00, 08:30)",
  gentle: "Мягкий (только 07:30)",
  urgent_only: "Только срочные днём",
};

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-telegram-init-data, x-cron-secret",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

const db = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false },
});

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json; charset=utf-8" },
  });
}

function randomReward(): string {
  return PLEASANT_REWARDS[Math.floor(Math.random() * PLEASANT_REWARDS.length)];
}

async function tgCall(method: string, payload: Record<string, unknown>) {
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    console.error(`Telegram ${method} failed:`, res.status, data);
  }
  return data;
}

async function downloadTelegramFile(fileId: string): Promise<{ bytes: Uint8Array; mime: string }> {
  const info = await tgCall("getFile", { file_id: fileId });
  const filePath = info?.result?.file_path;
  if (!filePath) throw new Error("Failed to get Telegram file path");
  const resp = await fetch(`https://api.telegram.org/file/bot${BOT_TOKEN}/${filePath}`);
  if (!resp.ok) throw new Error(`File download HTTP ${resp.status}`);
  const bytes = new Uint8Array(await resp.arrayBuffer());
  const mime = filePath.endsWith(".ogg") || filePath.endsWith(".oga")
    ? "audio/ogg"
    : filePath.endsWith(".mp3")
      ? "audio/mp3"
      : filePath.endsWith(".m4a")
        ? "audio/mp4"
        : "audio/ogg";
  return { bytes, mime };
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function hmacSha256Raw(key: ArrayBuffer | Uint8Array, data: string): Promise<ArrayBuffer> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(data));
}

function toHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function verifyTelegramInitData(initData: string): Promise<number | null> {
  if (!initData || !BOT_TOKEN) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");

  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");

  const secretKey = await hmacSha256Raw(new TextEncoder().encode("WebAppData"), BOT_TOKEN);
  const computed = toHex(await hmacSha256Raw(secretKey, dataCheckString));
  if (computed !== hash.toLowerCase()) return null;

  const userJson = params.get("user");
  if (!userJson) return null;
  try {
    const user = JSON.parse(userJson);
    const id = Number(user?.id);
    return Number.isFinite(id) && id > 0 ? id : null;
  } catch {
    return null;
  }
}

async function ensureUser(chatId: number): Promise<KorobkaUserRow> {
  const { data } = await db
    .from("korobka_users")
    .select("*")
    .eq("chat_id", chatId)
    .maybeSingle();

  if (data) return data as KorobkaUserRow;

  const fresh: KorobkaUserRow = {
    chat_id: chatId,
    tz_offset_min: 180,
    morning_mode: "habit",
    morning_done_date: null,
    morning_skip_date: null,
    morning_last_ping_date: null,
    morning_last_ping_slot: null,
    streak_days: 0,
    streak_last_date: null,
    urgent_ping_date: null,
    urgent_ping_slots: "",
    ai_key: null,
  };
  await db.from("korobka_users").insert(fresh);
  return fresh;
}

function sanitizeCandidates(
  raw: unknown,
  opts: { isMorningWindow: boolean; todayIso: string; tomorrowIso: string }
): ParsedTaskCandidate[] {
  if (!Array.isArray(raw)) return [];
  const allowedBuckets = new Set(["inbox", "today", "soon", "week", "date"]);
  const out: ParsedTaskCandidate[] = [];

  for (const item of raw) {
    if (typeof item === "string") {
      const title = item.trim().slice(0, 280);
      if (!title) continue;
      out.push({
        title: title.charAt(0).toUpperCase() + title.slice(1),
        bucket: opts.isMorningWindow ? "today" : "inbox",
        due_date: opts.isMorningWindow ? opts.todayIso : null,
        is_priority: false,
        start_time: null,
        duration_min: 30,
      });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const rawTitle = String(obj.title || "").trim().slice(0, 280);
    if (!rawTitle) continue;
    let bucket = String(obj.bucket || "inbox");
    if (!allowedBuckets.has(bucket)) bucket = opts.isMorningWindow ? "today" : "inbox";

    let dueDate: string | null = null;
    if (bucket === "today") dueDate = opts.todayIso;
    else if (bucket === "soon" && Number(obj.due_date_offset) === 1) dueDate = opts.tomorrowIso;
    else if (typeof obj.due_date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(obj.due_date)) {
      dueDate = obj.due_date;
    }

    const startTime =
      typeof obj.start_time === "string" && /^\d{2}:\d{2}$/.test(obj.start_time)
        ? obj.start_time
        : null;
    if (startTime && bucket === "inbox") {
      bucket = "today";
      dueDate = opts.todayIso;
    }

    const durRaw = Number(obj.duration_min);
    const durationMin = Number.isFinite(durRaw) && durRaw >= 10 && durRaw <= 240 ? Math.round(durRaw) : 30;

    out.push({
      title: rawTitle.charAt(0).toUpperCase() + rawTitle.slice(1),
      bucket: bucket as ParsedTaskCandidate["bucket"],
      due_date: dueDate,
      is_priority: Boolean(obj.is_priority),
      start_time: bucket === "today" ? startTime : null,
      duration_min: durationMin,
    });
  }
  return out;
}

async function extractTasksWithAI(params: {
  apiKey: string;
  text?: string;
  audioBytes?: Uint8Array;
  audioMime?: string;
  todayIso: string;
  tomorrowIso: string;
  isMorningWindow: boolean;
}): Promise<{ tasks: ParsedTaskCandidate[]; usedAI: boolean; transcript?: string }> {
  const { apiKey, text, audioBytes, audioMime, todayIso, tomorrowIso, isMorningWindow } = params;
  const fallbackOpts = { isMorningWindow, todayIso, tomorrowIso };

  if (!apiKey) {
    if (text) return { tasks: parseRussianTasksFallback(text, fallbackOpts), usedAI: false };
    return { tasks: [], usedAI: false };
  }

  // Groq Whisper path for voice when user provided gsk_ key
  if (apiKey.startsWith("gsk_") && audioBytes) {
    try {
      const fd = new FormData();
      const blob = new Blob([audioBytes], { type: audioMime || "audio/ogg" });
      fd.append("file", blob, "voice.ogg");
      fd.append("model", "whisper-large-v3-turbo");
      fd.append("language", "ru");
      const resp = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}` },
        body: fd,
      });
      if (resp.ok) {
        const d = await resp.json();
        const transcript = String(d.text || "").trim();
        if (transcript) {
          return {
            tasks: parseRussianTasksFallback(transcript, fallbackOpts),
            usedAI: true,
            transcript,
          };
        }
      }
    } catch (e) {
      console.error("Groq whisper failed:", e);
    }
    return { tasks: [], usedAI: false };
  }

  const prompt =
    `Сегодня ${todayIso}, завтра ${tomorrowIso}. ` +
    `Сейчас ${isMorningWindow ? "утро (дела по умолчанию относи к today)" : "обычное время (без явной даты — inbox)"}.\n` +
    `Выдели из сообщения пользователя отдельные, короткие и чётко сформулированные задачи на русском языке ` +
    `(убери слова-паразиты «ну», «короче», «надо бы», сформулируй как понятное действие в инфинитиве, максимум 6–8 слов).\n` +
    `Верни ТОЛЬКО валидный JSON-массив объектов без markdown:\n` +
    `[{"title":"Позвонить Артуру","bucket":"today|soon|week|inbox","is_priority":true|false,"start_time":"HH:MM"|null,"duration_min":30,"due_date_offset":0|1|2|null}]\n` +
    `Правила:\n` +
    `- "срочно/важно/обязательно/не забыть" -> is_priority: true, bucket: "today".\n` +
    `- Если названо конкретное время -> start_time: "HH:MM", bucket: "today".\n` +
    `- "завтра" -> bucket: "soon", due_date_offset: 1.\n` +
    `- "на неделе" -> bucket: "week".\n` +
    `- Если тишина или бессмыслица -> верни [].` +
    (text ? `\n\nТекст пользователя:\n${text}` : "");

  const inputBlocks: Record<string, unknown>[] = [{ type: "text", text: prompt }];
  if (audioBytes) {
    inputBlocks.push({
      type: "audio",
      data: bytesToBase64(audioBytes),
      mime_type: audioMime || "audio/ogg",
    });
  }

  try {
    let rawOut = "";
    const interResp = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
        "Api-Revision": "2026-05-20",
      },
      body: JSON.stringify({
        model: "gemini-4-hydrogen",
        input: inputBlocks,
      }),
    });

    if (interResp.ok) {
      const d = await interResp.json();
      if (d.output_text) {
        rawOut = String(d.output_text);
      } else if (Array.isArray(d.steps)) {
        for (const s of d.steps) {
          for (const c of s.content || []) {
            if (c.type === "text" && c.text) rawOut += String(c.text);
          }
        }
      }
    } else {
      const parts: Record<string, unknown>[] = [{ text: prompt }];
      if (audioBytes) {
        parts.push({
          inline_data: { mime_type: audioMime || "audio/ogg", data: bytesToBase64(audioBytes) },
        });
      }
      const gcResp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ contents: [{ parts }] }),
        }
      );
      if (gcResp.ok) {
        const gcData = await gcResp.json();
        rawOut =
          gcData.candidates?.[0]?.content?.parts?.map((p: { text?: string }) => p.text || "").join("") || "";
      }
    }

    if (rawOut) {
      const cleaned = rawOut.replace(/```json|```/gi, "").trim();
      const parsed = JSON.parse(cleaned);
      const tasks = sanitizeCandidates(parsed, fallbackOpts);
      if (tasks.length > 0) return { tasks, usedAI: true };
    }
  } catch (e) {
    console.error("Gemini extraction error:", e);
  }

  if (text) return { tasks: parseRussianTasksFallback(text, fallbackOpts), usedAI: false };
  return { tasks: [], usedAI: false };
}

function makeTaskIdBase(): number {
  return Date.now() * 100 + Math.floor(Math.random() * 90);
}

function formatTaskLine(t: { title: string; is_priority: boolean; start_time: string | null; bucket: string }, idx?: number): string {
  const prefix = idx !== undefined ? `${idx + 1}. ` : "• ";
  const prio = t.is_priority ? "🔥 " : "";
  const time = t.start_time ? ` (${t.start_time})` : "";
  const bucketTag =
    t.bucket === "soon"
      ? " — завтра/2–3 дня"
      : t.bucket === "week"
        ? " — на неделе"
        : t.bucket === "inbox"
          ? " — в коробке"
          : "";
  return `${prefix}${prio}${t.title}${time}${bucketTag}`;
}

function modeKeyboard(active: MorningMode) {
  const mark = (m: MorningMode, label: string) => (active === m ? `✓ ${label}` : label);
  return {
    inline_keyboard: [
      [{ text: mark("habit", "Привычка: 07:00, 07:30, 08:00, 08:30"), callback_data: "mode:habit" }],
      [{ text: mark("gentle", "Мягкий: только 07:30"), callback_data: "mode:gentle" }],
      [{ text: mark("urgent_only", "Только срочные днём"), callback_data: "mode:urgent_only" }],
      [{ text: "📦 Открыть Коробку", web_app: { url: MINI_APP_URL } }],
    ],
  };
}

async function saveCapturedTasks(
  chatId: number,
  user: KorobkaUserRow,
  candidates: ParsedTaskCandidate[],
  nowUtc: Date
): Promise<{ saved: KorobkaTaskRow[]; streakDays: number; morningJustClosed: boolean }> {
  const local = getLocalDateParts(nowUtc, user.tz_offset_min);
  const baseId = makeTaskIdBase();
  const rows: KorobkaTaskRow[] = candidates.map((c, i) => ({
    chat_id: chatId,
    id: baseId + i,
    title: c.title,
    bucket: c.bucket,
    due_date: c.due_date,
    is_done: false,
    is_priority: c.is_priority,
    created_at: nowUtc.toISOString(),
    done_at: null,
    category: c.bucket === "inbox" ? null : "only_me",
    assignee: null,
    start_time: c.start_time,
    duration_min: c.duration_min || 30,
    reward: c.bucket === "today" ? randomReward() : null,
    trash_reason: null,
    reminded_time_key: null,
    snoozed_until: null,
  }));

  const { error } = await db.from("korobka_tasks").insert(rows);
  if (error) throw error;

  const morningJustClosed = user.morning_done_date !== local.isoDate && local.hour >= 5 && local.hour < 14;
  let streakDays = user.streak_days;

  if (morningJustClosed) {
    const nextStreak = computeNextStreak(user, local.isoDate, local.yesterdayIso);
    streakDays = nextStreak.streak_days;
    await db
      .from("korobka_users")
      .update({
        morning_done_date: local.isoDate,
        streak_days: nextStreak.streak_days,
        streak_last_date: nextStreak.streak_last_date,
        updated_at: nowUtc.toISOString(),
      })
      .eq("chat_id", chatId);
  }

  return { saved: rows, streakDays, morningJustClosed };
}

async function handleTelegramMessage(msg: Record<string, unknown>) {
  const chat = msg.chat as { id?: number } | undefined;
  const chatId = Number(chat?.id);
  if (!chatId) return;

  const user = await ensureUser(chatId);
  const nowUtc = new Date();
  const local = getLocalDateParts(nowUtc, user.tz_offset_min);
  const isMorningWindow = local.hour >= 5 && local.hour < 12;

  const text = String(msg.text || msg.caption || "").trim();

  if (text.startsWith("/")) {
    const [cmd, ...rest] = text.split(/\s+/);
    const arg = rest.join(" ").trim();

    if (cmd === "/start" || cmd === "/help") {
      await tgCall("sendMessage", {
        chat_id: chatId,
        text:
          "Привет! Теперь в Коробку не нужно заходить, чтобы записать мысли.\n\n" +
          "🎙 Просто надиктуй голосовое или напиши текст прямо в этот чат — я сам аккуратно разберу всё в задачи.\n" +
          "🌅 Утром (07:00, 07:30, 08:00, 08:30 МСК) мягко напомню разгрузить голову. Как только ответишь — замолкаю до завтра.\n" +
          "🌙 Ночью (21:00–06:59) — полная тишина.\n\n" +
          "Команды:\n" +
          "/today — дела на сегодня\n" +
          "/mode — режим утренних напоминаний\n" +
          "/key — подключить ключ Gemini/Groq для голосовых",
        reply_markup: {
          inline_keyboard: [[{ text: "📦 Открыть Коробку", web_app: { url: MINI_APP_URL } }]],
        },
      });
      return;
    }

    if (cmd === "/mode") {
      await tgCall("sendMessage", {
        chat_id: chatId,
        text: `⚙️ Сейчас: ${MODE_LABELS[user.morning_mode]}\n\nВыбери комфортный ритм:`,
        reply_markup: modeKeyboard(user.morning_mode),
      });
      return;
    }

    if (cmd === "/key") {
      if (!arg) {
        await tgCall("sendMessage", {
          chat_id: chatId,
          text:
            "Чтобы бот понимал голосовые прямо в чате, отправь:\n" +
            "`/key ТВОЙ_КЛЮЧ_GEMINI`\n\n" +
            "Бесплатный ключ можно получить в Google AI Studio (кнопка ниже).",
          parse_mode: "Markdown",
          reply_markup: {
            inline_keyboard: [[{ text: "🔑 Получить ключ Gemini", url: "https://aistudio.google.com/apikey" }]],
          },
        });
        return;
      }
      await db
        .from("korobka_users")
        .update({ ai_key: arg, updated_at: nowUtc.toISOString() })
        .eq("chat_id", chatId);
      await tgCall("sendMessage", {
        chat_id: chatId,
        text: "✅ Ключ сохранён! Теперь можешь просто надиктовать голосовое прямо сюда.",
      });
      return;
    }

    if (cmd === "/today") {
      const { data: rows } = await db
        .from("korobka_tasks")
        .select("*")
        .eq("chat_id", chatId)
        .eq("bucket", "today")
        .eq("is_done", false)
        .order("start_time", { ascending: true, nullsFirst: false });

      const list = (rows || []) as KorobkaTaskRow[];
      if (list.length === 0) {
        await tgCall("sendMessage", {
          chat_id: chatId,
          text: "На сегодня чисто. Надиктуй или напиши, если что-то крутится в голове!",
          reply_markup: {
            inline_keyboard: [[{ text: "📦 Открыть Коробку", web_app: { url: MINI_APP_URL } }]],
          },
        });
        return;
      }

      const body = list.map((t, i) => formatTaskLine(t, i)).join("\n");
      const doneRow = list.slice(0, 3).map((t, i) => ({
        text: `✅ ${i + 1}`,
        callback_data: `done:${t.id}`,
      }));
      await tgCall("sendMessage", {
        chat_id: chatId,
        text: `📌 Сегодня (${list.length}):\n\n${body}`,
        reply_markup: {
          inline_keyboard: [doneRow, [{ text: "📦 Открыть Коробку", web_app: { url: MINI_APP_URL } }]],
        },
      });
      return;
    }
  }

  const apiKey = (user.ai_key || DEFAULT_GEMINI_KEY || "").trim();
  const voice = (msg.voice || msg.audio) as { file_id?: string } | undefined;

  let extracted: { tasks: ParsedTaskCandidate[]; usedAI: boolean; transcript?: string };

  if (voice?.file_id) {
    if (!apiKey) {
      await tgCall("sendMessage", {
        chat_id: chatId,
        text:
          "🎙 Чтобы я расшифровывал голосовые прямо в чате, подключи бесплатный ключ Gemini:\n" +
          "1. Получи ключ по кнопке ниже\n" +
          "2. Отправь мне: `/key ТВОЙ_КЛЮЧ`\n\n" +
          "А текстовые дела я уже умею разбирать прямо сейчас!",
        parse_mode: "Markdown",
        reply_markup: {
          inline_keyboard: [[{ text: "🔑 Получить ключ Gemini", url: "https://aistudio.google.com/apikey" }]],
        },
      });
      return;
    }

    const { bytes, mime } = await downloadTelegramFile(voice.file_id);
    extracted = await extractTasksWithAI({
      apiKey,
      audioBytes: bytes,
      audioMime: mime,
      todayIso: local.isoDate,
      tomorrowIso: local.tomorrowIso,
      isMorningWindow,
    });
  } else if (text) {
    extracted = await extractTasksWithAI({
      apiKey,
      text,
      todayIso: local.isoDate,
      tomorrowIso: local.tomorrowIso,
      isMorningWindow,
    });
  } else {
    return;
  }

  if (extracted.tasks.length === 0) {
    await tgCall("sendMessage", {
      chat_id: chatId,
      text: "Не разобрал конкретное дело — попробуй ещё раз одним коротким предложением или голосовым.",
    });
    return;
  }

  const { saved, streakDays, morningJustClosed } = await saveCapturedTasks(
    chatId,
    user,
    extracted.tasks,
    nowUtc
  );

  const lines = saved.map((t, i) => formatTaskLine(t, i)).join("\n");
  const header = morningJustClosed
    ? `✅ Голова свободна! Записал (${saved.length}). 🔥 Серия утра: ${streakDays} дн.`
    : `✅ Записал (${saved.length}):`;
  const footer = morningJustClosed
    ? "\n\nУтренние напоминания на сегодня выключил — хорошего дня!"
    : "";

  const keyboardRows: { text: string; callback_data?: string; web_app?: { url: string } }[][] = [];
  if (saved.length === 1) {
    keyboardRows.push([
      { text: "✅ Сделал", callback_data: `done:${saved[0].id}` },
      { text: saved[0].is_priority ? "Снять 🔥" : "🔥 Важно", callback_data: `prio:${saved[0].id}` },
      { text: "🗑", callback_data: `del:${saved[0].id}` },
    ]);
  } else {
    keyboardRows.push(
      saved.slice(0, 4).map((t, i) => ({
        text: `✅ ${i + 1}`,
        callback_data: `done:${t.id}`,
      }))
    );
  }
  keyboardRows.push([{ text: "📦 Открыть Коробку", web_app: { url: MINI_APP_URL } }]);

  await tgCall("sendMessage", {
    chat_id: chatId,
    text: `${header}\n\n${lines}${footer}`,
    reply_markup: { inline_keyboard: keyboardRows },
  });
}

async function handleCallbackQuery(cb: Record<string, unknown>) {
  const cbId = String(cb.id || "");
  const data = String(cb.data || "");
  const msg = cb.message as { chat?: { id?: number }; message_id?: number } | undefined;
  const chatId = Number(msg?.chat?.id);
  const messageId = Number(msg?.message_id);
  if (!chatId) return;

  const user = await ensureUser(chatId);
  const nowUtc = new Date();
  const local = getLocalDateParts(nowUtc, user.tz_offset_min);

  const answer = (text: string) => tgCall("answerCallbackQuery", { callback_query_id: cbId, text });

  if (data === "skip_today") {
    await db
      .from("korobka_users")
      .update({ morning_skip_date: local.isoDate, updated_at: nowUtc.toISOString() })
      .eq("chat_id", chatId);
    await answer("Хорошо, до завтра!");
    if (messageId) {
      await tgCall("editMessageText", {
        chat_id: chatId,
        message_id: messageId,
        text: "👌 Понял, сегодня выходной от утренних напоминаний. Спокойного дня!",
      });
    }
    return;
  }

  if (data.startsWith("mode:")) {
    const mode = data.slice(5) as MorningMode;
    if (mode === "habit" || mode === "gentle" || mode === "urgent_only") {
      await db
        .from("korobka_users")
        .update({ morning_mode: mode, updated_at: nowUtc.toISOString() })
        .eq("chat_id", chatId);
      await answer("Режим обновлён!");
      if (messageId) {
        await tgCall("editMessageText", {
          chat_id: chatId,
          message_id: messageId,
          text: `⚙️ Сейчас: ${MODE_LABELS[mode]}\n\nВыбери комфортный ритм:`,
          reply_markup: modeKeyboard(mode),
        });
      }
    }
    return;
  }

  const [action, rawId] = data.split(":");
  const taskId = Number(rawId);
  if (!Number.isFinite(taskId)) return;

  if (action === "done") {
    await db
      .from("korobka_tasks")
      .update({
        is_done: true,
        done_at: `${local.isoDate}T${local.hhmm}:00`,
        snoozed_until: null,
        updated_at: nowUtc.toISOString(),
      })
      .eq("chat_id", chatId)
      .eq("id", taskId);
    await answer("Поздравляем, вы выполнили очередное дело!");
    if (messageId) {
      await tgCall("editMessageReplyMarkup", {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: {
          inline_keyboard: [[{ text: "📦 Открыть Коробку", web_app: { url: MINI_APP_URL } }]],
        },
      });
    }
    return;
  }

  if (action === "snooze") {
    const until = new Date(nowUtc.getTime() + 60 * 60_000).toISOString();
    await db
      .from("korobka_tasks")
      .update({ snoozed_until: until, updated_at: nowUtc.toISOString() })
      .eq("chat_id", chatId)
      .eq("id", taskId);
    await answer("⏰ Напомню через 1 час");
    return;
  }

  if (action === "tomorrow") {
    await db
      .from("korobka_tasks")
      .update({
        bucket: "soon",
        due_date: local.tomorrowIso,
        start_time: null,
        snoozed_until: null,
        reminded_time_key: null,
        updated_at: nowUtc.toISOString(),
      })
      .eq("chat_id", chatId)
      .eq("id", taskId);
    await answer("➡️ Перенесено на завтра");
    return;
  }

  if (action === "prio") {
    const { data: row } = await db
      .from("korobka_tasks")
      .select("is_priority")
      .eq("chat_id", chatId)
      .eq("id", taskId)
      .maybeSingle();
    const next = !row?.is_priority;
    await db
      .from("korobka_tasks")
      .update({ is_priority: next, updated_at: nowUtc.toISOString() })
      .eq("chat_id", chatId)
      .eq("id", taskId);
    await answer(next ? "🔥 Отмечено важным" : "Приоритет снят");
    return;
  }

  if (action === "del") {
    await db
      .from("korobka_tasks")
      .update({ bucket: "trash", trash_reason: "not_important", updated_at: nowUtc.toISOString() })
      .eq("chat_id", chatId)
      .eq("id", taskId);
    await answer("🗑 Убрано в вычеркнутые");
  }
}

async function handleCron(): Promise<Response> {
  const nowUtc = new Date();
  const { data: users } = await db.from("korobka_users").select("*");
  let sentCount = 0;

  for (const user of (users || []) as KorobkaUserRow[]) {
    const local = getLocalDateParts(nowUtc, user.tz_offset_min);

    const { data: taskData } = await db
      .from("korobka_tasks")
      .select("*")
      .eq("chat_id", user.chat_id)
      .eq("is_done", false)
      .neq("bucket", "trash");

    const tasks = (taskData || []) as KorobkaTaskRow[];
    const rolled = rolloverTaskRows(tasks, local.isoDate);
    for (const r of rolled) {
      await db
        .from("korobka_tasks")
        .update({ bucket: r.bucket, due_date: r.due_date, updated_at: nowUtc.toISOString() })
        .eq("chat_id", user.chat_id)
        .eq("id", r.id);
    }

    // 1. Morning Habit Engine (07:00, 07:30, 08:00, 08:30 local time)
    const morning = decideMorningAction(user, local);
    if (morning) {
      await tgCall("sendMessage", {
        chat_id: user.chat_id,
        text: morning.text,
        reply_markup: {
          inline_keyboard: [
            [
              { text: "😴 Выходной сегодня", callback_data: "skip_today" },
              { text: "📦 Коробка", web_app: { url: MINI_APP_URL } },
            ],
          ],
        },
      });
      await db
        .from("korobka_users")
        .update({
          morning_last_ping_date: local.isoDate,
          morning_last_ping_slot: morning.slot,
          updated_at: nowUtc.toISOString(),
        })
        .eq("chat_id", user.chat_id);
      sentCount++;
    }

    // 2. Daytime Urgent & Timed Task Reminders (09:00–20:35 local time)
    const day = decideDaytimeReminders(user, tasks, nowUtc, local);

    for (const t of day.snoozedTasks) {
      await tgCall("sendMessage", {
        chat_id: user.chat_id,
        text: `⏰ Напоминание: ${t.is_priority ? "🔥 " : ""}${t.title}`,
        reply_markup: {
          inline_keyboard: [
            [
              { text: "✅ Сделал", callback_data: `done:${t.id}` },
              { text: "⏰ +1 час", callback_data: `snooze:${t.id}` },
              { text: "➡️ На завтра", callback_data: `tomorrow:${t.id}` },
            ],
          ],
        },
      });
      await db
        .from("korobka_tasks")
        .update({ snoozed_until: null, updated_at: nowUtc.toISOString() })
        .eq("chat_id", user.chat_id)
        .eq("id", t.id);
      sentCount++;
    }

    for (const t of day.timedTasks) {
      const key = `${local.isoDate}@${t.start_time}`;
      await tgCall("sendMessage", {
        chat_id: user.chat_id,
        text: `⏱ Скоро (${t.start_time}): ${t.is_priority ? "🔥 " : ""}${t.title}`,
        reply_markup: {
          inline_keyboard: [
            [
              { text: "✅ Сделал", callback_data: `done:${t.id}` },
              { text: "⏰ +1 час", callback_data: `snooze:${t.id}` },
              { text: "➡️ На завтра", callback_data: `tomorrow:${t.id}` },
            ],
          ],
        },
      });
      await db
        .from("korobka_tasks")
        .update({ reminded_time_key: key, updated_at: nowUtc.toISOString() })
        .eq("chat_id", user.chat_id)
        .eq("id", t.id);
      sentCount++;
    }

    if (day.urgentSlot && day.urgentTasks.length > 0) {
      const list = day.urgentTasks.map((t, i) => `${i + 1}. 🔥 ${t.title}`).join("\n");
      const doneRow = day.urgentTasks.slice(0, 3).map((t, i) => ({
        text: `✅ ${i + 1}`,
        callback_data: `done:${t.id}`,
      }));
      await tgCall("sendMessage", {
        chat_id: user.chat_id,
        text: `🔥 Важные дела на сегодня:\n\n${list}`,
        reply_markup: {
          inline_keyboard: [doneRow, [{ text: "📦 Открыть Коробку", web_app: { url: MINI_APP_URL } }]],
        },
      });
      const existingSlots =
        user.urgent_ping_date === local.isoDate
          ? new Set(user.urgent_ping_slots.split(",").filter(Boolean))
          : new Set<string>();
      existingSlots.add(day.urgentSlot);
      await db
        .from("korobka_users")
        .update({
          urgent_ping_date: local.isoDate,
          urgent_ping_slots: [...existingSlots].join(","),
          updated_at: nowUtc.toISOString(),
        })
        .eq("chat_id", user.chat_id);
      sentCount++;
    }
  }

  return jsonResp({ ok: true, sent: sentCount, users: (users || []).length });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const url = new URL(req.url);
  const path = url.pathname;

  try {
    if (path.endsWith("/health")) {
      return jsonResp({ ok: true });
    }

    if (path.endsWith("/cron")) {
      const secret = req.headers.get("x-cron-secret") || url.searchParams.get("secret") || "";
      if (!CRON_SECRET || secret !== CRON_SECRET) {
        return jsonResp({ error: "Unauthorized" }, 401);
      }
      return await handleCron();
    }

    if (path.endsWith("/telegram") && req.method === "POST") {
      if (WEBHOOK_SECRET) {
        const hdr = req.headers.get("x-telegram-bot-api-secret-token") || "";
        if (hdr !== WEBHOOK_SECRET) return jsonResp({ error: "Forbidden" }, 403);
      }
      const update = await req.json();
      if (update.message) {
        await handleTelegramMessage(update.message);
      } else if (update.callback_query) {
        await handleCallbackQuery(update.callback_query);
      }
      return jsonResp({ ok: true });
    }

    if (path.endsWith("/api/state") && req.method === "GET") {
      const chatId = await verifyTelegramInitData(req.headers.get("x-telegram-init-data") || "");
      if (!chatId) return jsonResp({ error: "Invalid initData" }, 401);

      const user = await ensureUser(chatId);
      const local = getLocalDateParts(new Date(), user.tz_offset_min);
      const { data: taskRows } = await db
        .from("korobka_tasks")
        .select("*")
        .eq("chat_id", chatId)
        .order("id", { ascending: true });

      const tasks = (taskRows || []) as KorobkaTaskRow[];
      const rolled = rolloverTaskRows(tasks, local.isoDate);
      for (const r of rolled) {
        await db
          .from("korobka_tasks")
          .update({ bucket: r.bucket, due_date: r.due_date, updated_at: new Date().toISOString() })
          .eq("chat_id", chatId)
          .eq("id", r.id);
      }

      return jsonResp({
        tasks,
        user: {
          streak_days: user.streak_days,
          morning_done_today: user.morning_done_date === local.isoDate,
          morning_mode: user.morning_mode,
          has_ai_key: Boolean(user.ai_key),
        },
      });
    }

    if (path.endsWith("/api/sync") && req.method === "POST") {
      const chatId = await verifyTelegramInitData(req.headers.get("x-telegram-init-data") || "");
      if (!chatId) return jsonResp({ error: "Invalid initData" }, 401);

      const user = await ensureUser(chatId);
      const body = await req.json();
      const nowIso = new Date().toISOString();

      if (typeof body.ai_key === "string") {
        await db
          .from("korobka_users")
          .update({ ai_key: body.ai_key.trim() || null, updated_at: nowIso })
          .eq("chat_id", chatId);
      }

      if (Array.isArray(body.tasks)) {
        const { data: existingRows } = await db
          .from("korobka_tasks")
          .select("id, reminded_time_key, snoozed_until")
          .eq("chat_id", chatId);

        const existingMap = new Map<number, { reminded_time_key: string | null; snoozed_until: string | null }>();
        for (const row of existingRows || []) {
          existingMap.set(Number(row.id), {
            reminded_time_key: row.reminded_time_key || null,
            snoozed_until: row.snoozed_until || null,
          });
        }

        const incomingIds = new Set<number>();
        const upserts = body.tasks
          .filter((t: Record<string, unknown>) => Number.isFinite(Number(t.id)))
          .map((t: Record<string, unknown>) => {
            const id = Number(t.id);
            incomingIds.add(id);
            const prev = existingMap.get(id);
            return {
              chat_id: chatId,
              id,
              title: String(t.title || "").slice(0, 300),
              bucket: String(t.bucket || "inbox"),
              due_date: t.due_date ? String(t.due_date) : null,
              is_done: Boolean(t.is_done),
              is_priority: Boolean(t.is_priority),
              created_at: String(t.created_at || nowIso),
              done_at: t.done_at ? String(t.done_at) : null,
              category: t.category ? String(t.category) : null,
              assignee: t.assignee ? String(t.assignee) : null,
              start_time: t.start_time ? String(t.start_time) : null,
              duration_min: Number(t.duration_min) > 0 ? Number(t.duration_min) : 60,
              reward: t.reward ? String(t.reward) : null,
              trash_reason: t.trash_reason ? String(t.trash_reason) : null,
              reminded_time_key: prev?.reminded_time_key || null,
              snoozed_until: prev?.snoozed_until || null,
              updated_at: nowIso,
            };
          });

        if (upserts.length > 0) {
          await db.from("korobka_tasks").upsert(upserts, { onConflict: "chat_id,id" });
        }

        const toDelete = [...existingMap.keys()].filter((id) => !incomingIds.has(id));
        if (toDelete.length > 0) {
          await db.from("korobka_tasks").delete().eq("chat_id", chatId).in("id", toDelete);
        }
      }

      const local = getLocalDateParts(new Date(), user.tz_offset_min);
      return jsonResp({
        ok: true,
        user: {
          streak_days: user.streak_days,
          morning_done_today: user.morning_done_date === local.isoDate,
          morning_mode: user.morning_mode,
        },
      });
    }

    return jsonResp({ error: "Not Found" }, 404);
  } catch (err) {
    console.error("Unhandled error:", err);
    return jsonResp({ error: String(err) }, 500);
  }
});
