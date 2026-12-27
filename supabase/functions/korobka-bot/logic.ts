export type MorningMode = "habit" | "gentle" | "urgent_only";

export interface LocalDateParts {
  isoDate: string;
  yesterdayIso: string;
  tomorrowIso: string;
  hour: number;
  minute: number;
  hhmm: string;
}

export interface KorobkaUserRow {
  chat_id: number;
  tz_offset_min: number;
  morning_mode: MorningMode;
  morning_done_date: string | null;
  morning_skip_date: string | null;
  morning_last_ping_date: string | null;
  morning_last_ping_slot: string | null;
  streak_days: number;
  streak_last_date: string | null;
  urgent_ping_date: string | null;
  urgent_ping_slots: string;
  ai_key?: string | null;
}

export interface KorobkaTaskRow {
  chat_id?: number;
  id: number;
  title: string;
  bucket: string;
  due_date: string | null;
  is_done: boolean;
  is_priority: boolean;
  created_at: string;
  done_at: string | null;
  category: string | null;
  assignee: string | null;
  start_time: string | null;
  duration_min: number;
  reward: string | null;
  trash_reason: string | null;
  reminded_time_key?: string | null;
  snoozed_until?: string | null;
}

export interface ParsedTaskCandidate {
  title: string;
  bucket: "inbox" | "today" | "soon" | "week" | "date";
  due_date: string | null;
  is_priority: boolean;
  start_time: string | null;
  duration_min: number;
}

function toIsoDate(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function getLocalDateParts(nowUtc: Date, tzOffsetMin = 180): LocalDateParts {
  const shiftedMs = nowUtc.getTime() + tzOffsetMin * 60_000;
  const shifted = new Date(shiftedMs);
  const yesterday = new Date(shiftedMs - 86_400_000);
  const tomorrow = new Date(shiftedMs + 86_400_000);
  const hour = shifted.getUTCHours();
  const minute = shifted.getUTCMinutes();
  return {
    isoDate: toIsoDate(shifted),
    yesterdayIso: toIsoDate(yesterday),
    tomorrowIso: toIsoDate(tomorrow),
    hour,
    minute,
    hhmm: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
  };
}

export function parseTimeToMinutes(hhmm: string | null | undefined): number | null {
  if (!hhmm || !hhmm.includes(":")) return null;
  const [hStr, mStr] = hhmm.split(":");
  const h = Number(hStr);
  const m = Number(mStr);
  if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || h > 23 || m < 0 || m > 59) {
    return null;
  }
  return h * 60 + m;
}

const FILLER_PREFIX_RE = /^(?:ну|короче|блин|типа|слушай|кстати|значит|так|итак|ещё|еще|плюс|а также|мне надо|мне нужно|надо бы|нужно бы|надо|нужно|не забыть|пожалуйста|сделать)\s+/i;
const PRIORITY_RE = /(?:срочно|важно|обязательно|приоритет|в первую очередь|не забыть|кровь из носу|критично|горит|!$)/i;
const SPLIT_CONNECTORS_RE = /\n+|;+|\s+(?:и ещё|и еще|а ещё|а еще|ещё надо|еще надо|а также|плюс)\s+/i;

function extractTimeFromClause(raw: string): { startTime: string | null; cleaned: string } {
  let cleaned = raw;

  if (/до\s+обеда/i.test(cleaned)) {
    cleaned = cleaned.replace(/\bдо\s+обеда\b/gi, "").trim();
    return { startTime: "12:00", cleaned };
  }
  if (/в\s+обед/i.test(cleaned)) {
    cleaned = cleaned.replace(/\bв\s+обед\b/gi, "").trim();
    return { startTime: "13:00", cleaned };
  }

  const timeRe = /(?:^|\s)(?:в|к|до)\s*(\d{1,2})(?::(\d{2}))?(?:\s*(ч(?:ас(?:а|ов)?)?|утра|дня|вечера))?(?=$|\s|[.,!])/i;
  const match = cleaned.match(timeRe);
  if (!match) {
    return { startTime: null, cleaned };
  }

  let hour = Number(match[1]);
  const minute = match[2] ? Number(match[2]) : 0;
  const suffix = (match[3] || "").toLowerCase();

  // Avoid treating plain small numbers without colon/unit as time when ambiguous (e.g. "к 2-3 дням")
  const hasColon = Boolean(match[2]);
  if (!hasColon && !suffix && (hour < 7 || hour > 23)) {
    return { startTime: null, cleaned };
  }
  if (hour > 23 || minute > 59) {
    return { startTime: null, cleaned };
  }
  if (suffix === "вечера" && hour >= 1 && hour < 12) {
    hour += 12;
  } else if (suffix === "дня" && hour >= 1 && hour <= 6) {
    hour += 12;
  }

  const startTime = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  return { startTime, cleaned };
}

function cleanRussianTitle(raw: string): string {
  let s = raw.trim().replace(/^[-•*\d.)]+\s*/, "").trim();
  for (let i = 0; i < 4; i++) {
    const next = s.replace(FILLER_PREFIX_RE, "").trim();
    if (next === s) break;
    s = next;
  }
  s = s.replace(/\s+/g, " ").replace(/[.,;:]+$/, "").trim();
  if (!s) return "";
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function parseRussianTasksFallback(
  rawText: string,
  options: { isMorningWindow: boolean; todayIso: string; tomorrowIso: string }
): ParsedTaskCandidate[] {
  const { isMorningWindow, todayIso, tomorrowIso } = options;
  const parts = rawText
    .split(SPLIT_CONNECTORS_RE)
    .map((p) => p.trim())
    .filter(Boolean);

  const results: ParsedTaskCandidate[] = [];
  const seen = new Set<string>();

  for (const part of parts) {
    const isPriority = PRIORITY_RE.test(part);
    const { startTime, cleaned } = extractTimeFromClause(part);

    const lower = part.toLowerCase();
    let bucket: ParsedTaskCandidate["bucket"] = "inbox";
    let dueDate: string | null = null;

    if (/(?:^|\s)завтра(?=$|\s|[.,!;:])/.test(lower)) {
      bucket = "soon";
      dueDate = tomorrowIso;
    } else if (/послезавтра|2[\s–-]+3\s*дня|пару\s*дней/.test(lower)) {
      bucket = "soon";
      dueDate = null;
    } else if (/на\s+(?:этой\s+)?неделе|эту\s+неделю/.test(lower)) {
      bucket = "week";
      dueDate = null;
    } else if (
      /(?:^|\s)(?:сегодня|утром|дн[её]м|вечером)(?=$|\s|[.,!;:])/.test(lower) ||
      startTime !== null ||
      isPriority ||
      isMorningWindow
    ) {
      bucket = "today";
      dueDate = todayIso;
    }

    const title = cleanRussianTitle(cleaned.replace(/!+$/, ""));
    if (!title) continue;

    const dedupeKey = title.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    results.push({
      title: title.slice(0, 280),
      bucket,
      due_date: dueDate,
      is_priority: isPriority,
      start_time: bucket === "today" ? startTime : null,
      duration_min: 30,
    });
  }

  return results;
}

const MORNING_COPY: Record<string, string> = {
  "07:00":
    "🌅 Доброе утро! Пока голова свежая — просто надиктуй сюда 1 голосовое (или напиши текстом), что сегодня крутится в голове. Я сам разберу это в чёткие дела, и больше утром не побеспокою.",
  "07:30":
    "☀️ Мягкое напоминание (07:30): если уже проснулся — скинь мысли одним голосовым прямо в этот чат. 20 секунд, и голова свободна на весь день.",
  "08:00":
    "☕ 08:00 — короткий чек-ин. Хватит даже одной главной мысли на сегодня. Надиктуй её сюда — и я зафиксирую серию утра!",
  "08:30":
    "✨ 08:30 — последнее утреннее касание. Если сегодня хочется без задач, просто нажми «Выходной сегодня», и я замолчу до завтра.",
};

export function decideMorningAction(
  user: KorobkaUserRow,
  localParts: LocalDateParts
): { slot: string; text: string } | null {
  const { isoDate, hour, minute } = localParts;

  // Hard quiet-hours wall: never disturb before 07:00 or from 21:00 onward
  if (hour < 7 || hour >= 21) return null;
  if (user.morning_done_date === isoDate) return null;
  if (user.morning_skip_date === isoDate) return null;
  if (user.morning_mode === "urgent_only") return null;

  let slot: string | null = null;
  if (hour === 7 && minute >= 0 && minute <= 19) slot = "07:00";
  else if (hour === 7 && minute >= 25 && minute <= 49) slot = "07:30";
  else if (hour === 8 && minute >= 0 && minute <= 19) slot = "08:00";
  else if (hour === 8 && minute >= 25 && minute <= 49) slot = "08:30";

  if (!slot) return null;
  if (user.morning_mode === "gentle" && slot !== "07:30") return null;
  if (user.morning_last_ping_date === isoDate && user.morning_last_ping_slot === slot) {
    return null;
  }

  return {
    slot,
    text: MORNING_COPY[slot],
  };
}

export function decideDaytimeReminders(
  user: KorobkaUserRow,
  tasks: KorobkaTaskRow[],
  nowUtc: Date,
  localParts: LocalDateParts
): {
  snoozedTasks: KorobkaTaskRow[];
  timedTasks: KorobkaTaskRow[];
  urgentSlot: string | null;
  urgentTasks: KorobkaTaskRow[];
} {
  const empty = { snoozedTasks: [], timedTasks: [], urgentSlot: null, urgentTasks: [] };
  const { isoDate, hour, minute } = localParts;

  // Hard daytime boundary: 09:00 through 20:35 local time
  if (hour < 9 || hour >= 21 || (hour === 20 && minute > 35)) {
    return empty;
  }

  const nowMs = nowUtc.getTime();
  const nowMin = hour * 60 + minute;

  const activeTasks = tasks.filter((t) => !t.is_done && t.bucket !== "trash");

  const snoozedTasks = activeTasks.filter((t) => {
    if (!t.snoozed_until) return false;
    const ms = Date.parse(t.snoozed_until);
    return Number.isFinite(ms) && ms <= nowMs;
  });

  const timedTasks = activeTasks.filter((t) => {
    if (t.bucket !== "today" || !t.start_time) return false;
    const key = `${isoDate}@${t.start_time}`;
    if (t.reminded_time_key === key) return false;
    const startMin = parseTimeToMinutes(t.start_time);
    if (startMin === null) return false;
    const diff = startMin - nowMin;
    return diff >= 0 && diff <= 16;
  });

  let urgentSlot: string | null = null;
  if (hour === 13 && minute >= 0 && minute <= 19) urgentSlot = "13:00";
  else if (hour === 17 && minute >= 25 && minute <= 49) urgentSlot = "17:30";

  let urgentTasks: KorobkaTaskRow[] = [];
  if (urgentSlot) {
    const sentSlots =
      user.urgent_ping_date === isoDate
        ? new Set(user.urgent_ping_slots.split(",").filter(Boolean))
        : new Set<string>();
    if (!sentSlots.has(urgentSlot)) {
      urgentTasks = activeTasks.filter(
        (t) => t.bucket === "today" && t.is_priority && !t.start_time
      );
    } else {
      urgentSlot = null;
    }
  }

  return { snoozedTasks, timedTasks, urgentSlot, urgentTasks };
}

export function computeNextStreak(
  user: Pick<KorobkaUserRow, "streak_days" | "streak_last_date">,
  todayIso: string,
  yesterdayIso: string
): { streak_days: number; streak_last_date: string } {
  if (user.streak_last_date === todayIso) {
    return {
      streak_days: Math.max(1, Number(user.streak_days) || 1),
      streak_last_date: todayIso,
    };
  }
  if (user.streak_last_date === yesterdayIso) {
    return {
      streak_days: (Number(user.streak_days) || 0) + 1,
      streak_last_date: todayIso,
    };
  }
  return {
    streak_days: 1,
    streak_last_date: todayIso,
  };
}

export function rolloverTaskRows(tasks: KorobkaTaskRow[], todayIso: string): KorobkaTaskRow[] {
  const changed: KorobkaTaskRow[] = [];
  for (const t of tasks) {
    if (t.is_done || t.bucket === "trash") continue;
    if (t.bucket === "today" && t.due_date && t.due_date < todayIso) {
      t.due_date = todayIso;
      changed.push(t);
    } else if (
      (t.bucket === "tomorrow" || t.bucket === "soon" || t.bucket === "date") &&
      t.due_date &&
      t.due_date <= todayIso
    ) {
      t.bucket = "today";
      t.due_date = todayIso;
      changed.push(t);
    }
  }
  return changed;
}
