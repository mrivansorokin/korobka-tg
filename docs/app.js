const tg = window.Telegram?.WebApp;
if (tg) {
  tg.ready();
  tg.expand();
}

const hasCloudStorage = Boolean(tg?.CloudStorage && tg?.isVersionAtLeast?.("6.9"));
const CHUNK_SIZE = 1500;

const PLEASANT_REWARDS = [
  "☕ Выпить кофе или чай",
  "🍫 Скушать что-то вкусное",
  "😌 Полежать/посидеть с закрытыми глазами",
  "🚶 Прогуляться на свежем воздухе",
  "🛁 Принять ванну или тёплый душ",
  "🎬 Посмотреть мультик",
];

const QUICK_TIMES = ["09:30", "11:00", "13:00", "15:00", "17:00", "19:00"];
const QUICK_DURATIONS = [30, 45, 60, 90];

const storage = {
  get(key) {
    if (hasCloudStorage) {
      return new Promise((resolve, reject) => {
        tg.CloudStorage.getItem(key, (err, val) => (err ? reject(err) : resolve(val || "")));
      });
    }
    return Promise.resolve(localStorage.getItem(key) || "");
  },
  set(key, val) {
    if (hasCloudStorage) {
      return new Promise((resolve, reject) => {
        tg.CloudStorage.setItem(key, val, (err) => (err ? reject(err) : resolve()));
      });
    }
    localStorage.setItem(key, val);
    return Promise.resolve();
  },
  remove(key) {
    if (hasCloudStorage) {
      return new Promise((resolve, reject) => {
        tg.CloudStorage.removeItem(key, (err) => (err ? reject(err) : resolve()));
      });
    }
    localStorage.removeItem(key);
    return Promise.resolve();
  },
};

const BACKUP_KEY = "korobka_backup_v1";
let saveChain = Promise.resolve();
let lastChunkCount = 0;

function getLocalIsoDate(offsetDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function normalizeTask(t) {
  return {
    id: t.id,
    title: t.title || "",
    bucket: t.bucket || "inbox",
    due_date: t.due_date ?? null,
    is_done: Boolean(t.is_done),
    created_at: t.created_at || new Date().toISOString(),
    done_at: t.done_at ?? null,
    category: t.category ?? null,
    assignee: t.assignee ?? null,
    start_time: t.start_time ?? null,
    duration_min: Number(t.duration_min) || 60,
    reward: t.reward ?? null,
    trash_reason: t.trash_reason ?? null,
    media_url: t.media_url ?? null,
    media_type: t.media_type ?? null,
    media_thumb: t.media_thumb ?? null,
    expires_at: t.expires_at ?? null,
  };
}

function randomReward(exclude = null) {
  const pool = PLEASANT_REWARDS.filter((r) => r !== exclude);
  const list = pool.length ? pool : PLEASANT_REWARDS;
  return list[Math.floor(Math.random() * list.length)];
}

function rolloverTasks(tasks) {
  const todayIso = getLocalIsoDate(0);
  let changed = false;
  for (const t of tasks) {
    if (t.is_done) continue;
    if (t.bucket === "today" && t.due_date && t.due_date < todayIso) {
      t.due_date = todayIso;
      if (!t.reward) t.reward = randomReward();
      changed = true;
    } else if (
      (t.bucket === "tomorrow" || t.bucket === "soon" || t.bucket === "date") &&
      t.due_date &&
      t.due_date <= todayIso
    ) {
      t.bucket = "today";
      t.due_date = todayIso;
      if (!t.reward) t.reward = randomReward();
      changed = true;
    } else if (t.bucket === "watch_week" && t.expires_at && t.expires_at < todayIso) {
      t.bucket = "trash";
      t.trash_reason = "expired_media";
      changed = true;
    }
  }
  return changed;
}

async function loadTasksFromStore() {
  try {
    const metaRaw = await storage.get("korobka_meta");
    if (!metaRaw) {
      const backupRaw = localStorage.getItem(BACKUP_KEY);
      if (backupRaw) {
        const restored = JSON.parse(backupRaw).map(normalizeTask);
        if (rolloverTasks(restored)) persistTasks();
        return restored;
      }
      const todayIso = getLocalIsoDate(0);
      const now = new Date().toISOString();
      const seeded = [
        normalizeTask({ id: 1, title: "встреча с Артуром", bucket: "inbox", created_at: now }),
        normalizeTask({ id: 2, title: "заказать кофе в зернах", bucket: "inbox", created_at: now }),
        normalizeTask({ id: 3, title: "разобрать почту и счета", bucket: "inbox", created_at: now }),
        normalizeTask({
          id: 4,
          title: "созвон по проекту",
          bucket: "today",
          category: "only_me",
          due_date: todayIso,
          start_time: "10:00",
          duration_min: 60,
          reward: PLEASANT_REWARDS[0],
          created_at: now,
        }),
        normalizeTask({
          id: 5,
          title: "купить подарок на выходные",
          bucket: "week",
          category: "only_me",
          created_at: now,
        }),
      ];
      await saveTasksToStore(seeded);
      return seeded;
    }
    const meta = JSON.parse(metaRaw);
    lastChunkCount = Number(meta.chunks) || 0;
    const chunks = [];
    for (let i = 0; i < lastChunkCount; i++) {
      chunks.push(await storage.get(`korobka_c_${i}`));
    }
    const raw = chunks.join("");
    const tasks = (raw ? JSON.parse(raw) : []).map(normalizeTask);
    if (rolloverTasks(tasks)) {
      persistTasks();
    }
    try {
      localStorage.setItem(BACKUP_KEY, JSON.stringify(tasks));
    } catch (_) {}
    return tasks;
  } catch (err) {
    console.error("Cloud load failed, trying local backup:", err);
    const backupRaw = localStorage.getItem(BACKUP_KEY);
    if (backupRaw) {
      const tasks = JSON.parse(backupRaw).map(normalizeTask);
      if (rolloverTasks(tasks)) persistTasks();
      return tasks;
    }
    throw err;
  }
}

function saveTasksToStore(tasks) {
  const json = JSON.stringify(tasks);
  try {
    localStorage.setItem(BACKUP_KEY, json);
  } catch (_) {}

  saveChain = saveChain
    .catch(() => {})
    .then(async () => {
      const count = Math.max(1, Math.ceil(json.length / CHUNK_SIZE));
      for (let i = 0; i < count; i++) {
        await storage.set(`korobka_c_${i}`, json.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE));
      }
      await storage.set("korobka_meta", JSON.stringify({ chunks: count, v: 1 }));
      for (let i = count; i < lastChunkCount; i++) {
        await storage.remove(`korobka_c_${i}`).catch(() => {});
      }
      lastChunkCount = count;
    });
  return saveChain;
}

function persistTasks() {
  saveTasksToStore(state.tasks).catch((err) => {
    console.error("Save error:", err);
    showToast("Сохранено локально (проблема с сетью)");
  });
}

const state = {
  tab: "inbox",
  inboxView: "card", // "card" | "list"
  triageStep: 1, // 1 = 4 categories, 2 = only-me horizon
  lastCardId: null,
  animateCardEntry: true,
  statsFilter: "done_today", // "done_today" | "done_total" | "delegated" | "inbox" | "trash"
  tasks: [],
  user: { first_name: tg?.initDataUnsafe?.user?.first_name || "Друг" },
  aiKey: localStorage.getItem("korobka_ai_key_local") || "",
  lastRewardPrize: PLEASANT_REWARDS[0],
  editingTaskId: null,
  deferredIds: [],
  priorityTaskId: null,
  completingId: null,
  scheduleDraft: { taskId: null, duration: 60, reward: PLEASANT_REWARDS[0] },
  delegateTaskId: null,
  calendarTaskId: null,
};

const APP_PUBLIC_URL = "https://mrivansorokin.github.io/korobka-tg/";
const TIMER_KEY = "korobka_timer_v1";
const AI_KEY_LOCAL = "korobka_ai_key_local";
let timerInterval = null;

const TAB_TITLES = {
  home: "ГЛАВНЫЙ",
  week: "НЕДЕЛЯ",
  day: "ДЕНЬ",
  inbox: "ИНБОКС",
  stats: "ИТОГ",
};

const BUCKET_LABELS = {
  inbox: "В коробке",
  today: "Сегодня",
  soon: "2–3 дня",
  tomorrow: "Завтра",
  week: "На этой неделе",
  watch_week: "Посмотреть (7 дн.)",
  next_week: "Следующая неделя",
  postponed: "Можно перенести",
  delegated: "Поручено",
  date: "На дату",
  trash: "Вычеркнуто",
};

const CHECK_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>`;

function haptic(type = "light") {
  try {
    tg?.HapticFeedback?.impactOccurred(type);
  } catch (_) {}
}

function hapticSelect() {
  try {
    tg?.HapticFeedback?.selectionChanged?.();
  } catch (_) {}
}

function getStats() {
  const todayPrefix = getLocalIsoDate(0);
  const active = state.tasks.filter((t) => t.bucket !== "trash");
  return {
    inbox_count: active.filter((t) => t.bucket === "inbox" && !t.is_done).length,
    active_count: active.filter((t) => !t.is_done).length,
    done_today: state.tasks.filter((t) => t.is_done && (t.done_at || "").startsWith(todayPrefix)).length,
    done_total: state.tasks.filter((t) => t.is_done).length,
    delegated_count: active.filter((t) => t.bucket === "delegated" && !t.is_done).length,
    trashed_count: state.tasks.filter((t) => t.bucket === "trash").length,
  };
}

function showToast(msg, onUndo = null) {
  const el = document.getElementById("toast");
  el.innerHTML = "";
  const span = document.createElement("span");
  span.textContent = msg;
  el.appendChild(span);

  if (onUndo) {
    const btn = document.createElement("button");
    btn.className = "toast-undo";
    btn.textContent = "Отменить";
    btn.addEventListener("click", async () => {
      clearTimeout(showToast._timer);
      el.classList.add("hidden");
      await onUndo();
    });
    el.appendChild(btn);
  }

  el.classList.remove("hidden");
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => el.classList.add("hidden"), onUndo ? 3500 : 2100);
}

function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str;
  return div.innerHTML;
}

function formatDateRu(iso) {
  if (!iso) return "";
  const [y, m, d] = iso.split("-");
  return `${d}.${m}.${y}`;
}

function parseTimeToMinutes(hhmm) {
  if (!hhmm || !hhmm.includes(":")) return null;
  const [h, m] = hhmm.split(":").map(Number);
  if (Number.isNaN(h) || Number.isNaN(m)) return null;
  return h * 60 + m;
}

function minutesToHHMM(totalMin) {
  const clamped = ((totalMin % 1440) + 1440) % 1440;
  const h = String(Math.floor(clamped / 60)).padStart(2, "0");
  const m = String(clamped % 60).padStart(2, "0");
  return `${h}:${m}`;
}

function addMinutesToTime(hhmm, mins) {
  const base = parseTimeToMinutes(hhmm);
  if (base === null) return "";
  return minutesToHHMM(base + mins);
}

function nextSuggestedStartTime() {
  const todayScheduled = state.tasks.filter(
    (t) => t.bucket === "today" && !t.is_done && t.start_time
  );
  if (todayScheduled.length > 0) {
    let maxEnd = 0;
    for (const t of todayScheduled) {
      const startMin = parseTimeToMinutes(t.start_time);
      if (startMin !== null) {
        maxEnd = Math.max(maxEnd, startMin + (t.duration_min || 60));
      }
    }
    const candidate = maxEnd + 20;
    if (candidate <= 21 * 60 + 30) {
      return minutesToHHMM(candidate);
    }
  }
  const now = new Date();
  const rounded = Math.ceil((now.getHours() * 60 + now.getMinutes() + 10) / 30) * 30;
  if (rounded < 9 * 60 || rounded > 21 * 60 + 30) {
    return "09:30";
  }
  return minutesToHHMM(rounded);
}

async function distributeTodayIntervals() {
  const activeToday = state.tasks.filter((t) => t.bucket === "today" && !t.is_done);
  if (activeToday.length === 0) {
    showToast("На сегодня пока нет активных дел");
    return;
  }

  activeToday.sort((a, b) => {
    if (a.start_time && b.start_time) return a.start_time.localeCompare(b.start_time);
    if (a.start_time) return -1;
    if (b.start_time) return 1;
    return a.id - b.id;
  });

  const now = new Date();
  const nowRounded = Math.ceil((now.getHours() * 60 + now.getMinutes()) / 30) * 30;
  let cursor = Math.max(9 * 60 + 30, nowRounded);
  if (cursor > 19 * 60) cursor = 9 * 60 + 30;

  let rewardIdx = 0;
  for (let i = 0; i < activeToday.length; i++) {
    const t = activeToday[i];
    const dur = t.duration_min || 60;
    t.start_time = minutesToHHMM(cursor);
    t.duration_min = dur;
    if (!t.reward) {
      t.reward = PLEASANT_REWARDS[rewardIdx % PLEASANT_REWARDS.length];
      rewardIdx++;
    }
    cursor += dur + 20; // 20-minute pleasant offline break between intervals
  }

  persistTasks();
  haptic("medium");
  showToast("Распределено с перерывами на отдых");
  render();
}

function syncThemeUI() {
  const isLight = document.body.classList.contains("light");
  const btn = document.getElementById("theme-toggle");
  btn.innerHTML = isLight
    ? `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"></path></svg>`
    : `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"></circle><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"></path></svg>`;
  try {
    const bg = isLight ? "#f3f1ee" : "#121318";
    tg?.setHeaderColor?.(bg);
    tg?.setBackgroundColor?.(bg);
  } catch (_) {}
}

function nextId() {
  return state.tasks.reduce((max, t) => Math.max(max, t.id || 0), 0) + 1;
}

function sortActiveFirst(list) {
  return [...list].sort((a, b) => Number(a.is_done) - Number(b.is_done));
}

function parseInputItem(rawItem) {
  const text = String(rawItem || "").trim();
  const match = text.match(/https?:\/\/[^\s]+/i);
  if (!match) {
    return {
      title: text,
      media_url: null,
      media_type: null,
      media_thumb: null,
      hasCustomTitle: true,
    };
  }

  const url = match[0];
  const note = text.replace(url, "").replace(/\s+/g, " ").trim();
  let media_type = "link";
  let media_thumb = null;
  let defaultTitle = "Сохранённая ссылка";

  const ytMatch = url.match(
    /(?:youtube\.com\/(?:watch\?v=|shorts\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{6,})/i
  );
  if (ytMatch) {
    media_type = "youtube";
    media_thumb = `https://i.ytimg.com/vi/${ytMatch[1]}/hqdefault.jpg`;
    defaultTitle = "Видео YouTube";
  } else if (/instagram\.com\/(?:reel|reels|p|tv)\//i.test(url)) {
    media_type = "instagram";
    defaultTitle = "Instagram Reels";
  } else if (/tiktok\.com\//i.test(url)) {
    media_type = "tiktok";
    defaultTitle = "Видео TikTok";
  } else if (/(?:t\.me|telegram\.me)\//i.test(url)) {
    media_type = "telegram";
    defaultTitle = "Пост в Telegram";
  } else {
    try {
      const host = new URL(url).hostname.replace(/^www\./, "");
      defaultTitle = `Ссылка · ${host}`;
    } catch (_) {}
  }

  return {
    title: note || defaultTitle,
    media_url: url,
    media_type,
    media_thumb,
    hasCustomTitle: Boolean(note),
  };
}

function mediaBadgeLabel(mediaType) {
  if (mediaType === "youtube") return "🎬 YouTube";
  if (mediaType === "instagram") return "📸 Reels / Insta";
  if (mediaType === "tiktok") return "🎵 TikTok";
  if (mediaType === "telegram") return "✈️ Telegram";
  return "🔗 Ссылка";
}

function openMediaUrl(url) {
  if (!url) return;
  haptic("light");
  if (/^https?:\/\/(?:t\.me|telegram\.me)\//i.test(url) && tg?.openTelegramLink) {
    tg.openTelegramLink(url);
  } else if (tg?.openLink) {
    tg.openLink(url);
  } else {
    window.open(url, "_blank");
  }
}

async function enrichYoutubeTitle(taskId, url) {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    const resp = await fetch(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`,
      { signal: ctrl.signal }
    );
    clearTimeout(timer);
    if (!resp.ok) return;
    const data = await resp.json();
    const task = state.tasks.find((t) => t.id === taskId);
    if (task && data?.title && task.title === "Видео YouTube") {
      task.title = String(data.title).trim();
      render();
      persistTasks();
    }
  } catch (_) {}
}

async function addTask(rawInput) {
  const parts = String(rawInput || "")
    .split(/\n+|;\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return;

  haptic("medium");
  const nowIso = new Date().toISOString();
  let idCounter = nextId();
  const toEnrich = [];

  for (const part of parts) {
    const parsed = parseInputItem(part);
    if (!parsed.title) continue;
    const task = normalizeTask({
      id: idCounter++,
      title: parsed.title,
      bucket: "inbox",
      media_url: parsed.media_url,
      media_type: parsed.media_type,
      media_thumb: parsed.media_thumb,
      created_at: nowIso,
    });
    state.tasks.push(task);
    if (task.media_type === "youtube" && !parsed.hasCustomTitle && task.media_url) {
      toEnrich.push({ id: task.id, url: task.media_url });
    }
  }

  render();
  persistTasks();
  showToast(parts.length === 1 ? "В коробке" : `Добавлено в коробку: ${parts.length}`);

  for (const item of toEnrich) {
    enrichYoutubeTitle(item.id, item.url);
  }
}

async function triageTask(taskId, bucket, opts = {}, allowUndo = true) {
  haptic("light");
  const task = state.tasks.find((t) => t.id === taskId);
  if (!task) return;

  const snapshot = { ...task };

  let resolvedDue = opts.due_date !== undefined ? opts.due_date : null;
  if (bucket === "today") resolvedDue = getLocalIsoDate(0);
  else if (bucket === "soon") resolvedDue = getLocalIsoDate(2);
  else if (bucket === "tomorrow") resolvedDue = getLocalIsoDate(1);
  else if (bucket !== "date") resolvedDue = null;

  task.bucket = bucket;
  task.due_date = resolvedDue;
  if (opts.category !== undefined) task.category = opts.category;
  if (opts.trash_reason !== undefined) task.trash_reason = opts.trash_reason;
  else if (bucket !== "trash") task.trash_reason = null;

  if (opts.assignee !== undefined) task.assignee = opts.assignee;
  if (opts.start_time !== undefined) task.start_time = opts.start_time;
  if (opts.duration_min !== undefined) task.duration_min = opts.duration_min;
  if (opts.reward !== undefined) task.reward = opts.reward;
  if (opts.expires_at !== undefined) task.expires_at = opts.expires_at;
  else if (bucket !== "watch_week") task.expires_at = null;

  if (bucket === "inbox") {
    task.start_time = null;
  }

  state.deferredIds = state.deferredIds.filter((id) => id !== taskId);
  if (state.priorityTaskId === taskId) state.priorityTaskId = null;
  state.triageStep = 1;
  state.animateCardEntry = true;

  let msg = `→ ${bucket === "date" ? formatDateRu(resolvedDue) : BUCKET_LABELS[bucket]}`;
  if (bucket === "trash") {
    if (opts.trash_reason === "long_term") msg = "Долгий срок — вычеркнуто";
    else if (opts.trash_reason === "media_junk") msg = "Хлам убран";
    else msg = "Убрано: не важно";
  } else if (bucket === "watch_week") {
    msg = "На 7 дней (потом сгорит само)";
  } else if (bucket === "delegated") {
    msg = task.assignee ? `→ Поручено: ${task.assignee}` : "→ Поручено другому";
  }

  const undoFn =
    allowUndo && snapshot.bucket !== bucket
      ? () => {
          Object.assign(task, snapshot);
          state.animateCardEntry = true;
          render();
          persistTasks();
        }
      : null;

  render();
  persistTasks();
  showToast(msg, undoFn);
}

function deferTask(taskId) {
  haptic("light");
  if (state.priorityTaskId === taskId) state.priorityTaskId = null;
  state.deferredIds = state.deferredIds.filter((id) => id !== taskId);
  state.deferredIds.push(taskId);
  state.triageStep = 1;
  state.animateCardEntry = true;
  showToast("Отложено в конец коробки");
  render();
}

function saveTitle(taskId, newTitle) {
  const clean = newTitle.trim();
  state.editingTaskId = null;
  const task = state.tasks.find((t) => t.id === taskId);
  const changed = Boolean(task && clean && task.title !== clean);
  if (changed) {
    task.title = clean;
  }
  state.animateCardEntry = false;
  render();
  if (changed) persistTasks();
}

function spawnConfetti() {
  const stage = document.getElementById("confetti-stage");
  if (!stage) return;
  stage.innerHTML = "";
  const colors = ["#ea5825", "#ff8a5b", "#f7efe8", "#ffd166"];
  for (let i = 0; i < 16; i++) {
    const piece = document.createElement("span");
    piece.className = "confetti-piece";
    piece.style.left = `${6 + Math.random() * 88}%`;
    piece.style.background = colors[i % colors.length];
    piece.style.animationDelay = `${(Math.random() * 0.2).toFixed(2)}s`;
    stage.appendChild(piece);
  }
  setTimeout(() => {
    stage.innerHTML = "";
  }, 900);
}

function openRewardModal(task) {
  const prize = task.reward || randomReward();
  state.lastRewardPrize = prize;
  document.getElementById("reward-modal-task").textContent = task.title;
  document.getElementById("reward-modal-prize").textContent = prize;
  document.getElementById("reward-modal").classList.remove("hidden");
  spawnConfetti();
}

function toggleDone(taskId, fromInboxCard = false) {
  haptic("medium");
  const task = state.tasks.find((t) => t.id === taskId);
  if (!task) return;

  if (fromInboxCard && !task.is_done) {
    state.completingId = taskId;
    state.animateCardEntry = false;
    render();
    setTimeout(() => {
      state.completingId = null;
      task.is_done = true;
      task.done_at = `${getLocalIsoDate(0)}T${new Date().toTimeString().slice(0, 8)}`;
      state.animateCardEntry = true;
      render();
      persistTasks();
      showToast("Выполнено", () => {
        task.is_done = false;
        task.done_at = null;
        state.animateCardEntry = true;
        render();
        persistTasks();
      });
    }, 280);
    return;
  }

  const wasDone = task.is_done;
  task.is_done = !task.is_done;
  task.done_at = task.is_done ? `${getLocalIsoDate(0)}T${new Date().toTimeString().slice(0, 8)}` : null;
  render();
  persistTasks();

  if (!wasDone && task.is_done && task.bucket === "today") {
    try {
      tg?.HapticFeedback?.notificationOccurred?.("success");
    } catch (_) {}
    openRewardModal(task);
  }
}

function openHomeScreenModal() {
  haptic("light");
  if (typeof tg?.addToHomeScreen === "function") {
    try {
      tg.addToHomeScreen();
    } catch (_) {}
  }
  document.getElementById("homescreen-modal").classList.remove("hidden");
}

try {
  tg?.onEvent?.("homeScreenAdded", () => {
    document.getElementById("homescreen-modal").classList.add("hidden");
    showToast("Иконка добавлена на экран Домой!");
  });
} catch (_) {}

/* Live Focus & 20-Min Break Timer */
function playSoftChime() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const notes = [523.25, 659.25];
    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      const t0 = ctx.currentTime + idx * 0.16;
      gain.gain.setValueAtTime(0.001, t0);
      gain.gain.exponentialRampToValueAtTime(0.12, t0 + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.35);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t0);
      osc.stop(t0 + 0.38);
    });
  } catch (_) {}
}

function getSavedTimer() {
  try {
    const raw = localStorage.getItem(TIMER_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (_) {
    return null;
  }
}

function clearTimerStorage() {
  try {
    localStorage.removeItem(TIMER_KEY);
  } catch (_) {}
  if (timerInterval) {
    clearInterval(timerInterval);
    timerInterval = null;
  }
  document.getElementById("focus-bar").classList.add("hidden");
}

function tickTimer() {
  const t = getSavedTimer();
  const bar = document.getElementById("focus-bar");
  if (!t) {
    clearTimerStorage();
    return;
  }
  const leftMs = t.endAt - Date.now();
  if (leftMs <= 0) {
    clearTimerStorage();
    try {
      tg?.HapticFeedback?.notificationOccurred?.("success");
    } catch (_) {}
    playSoftChime();
    showToast(
      t.mode === "break"
        ? "Перерыв окончен — можно к следующей задаче!"
        : `Время интервала вышло: ${t.title}`
    );
    return;
  }

  const totalSec = Math.ceil(leftMs / 1000);
  const mm = String(Math.floor(totalSec / 60)).padStart(2, "0");
  const ss = String(totalSec % 60).padStart(2, "0");
  const pct = Math.max(0, Math.min(100, ((t.totalMs - leftMs) / t.totalMs) * 100));

  bar.classList.remove("hidden");
  bar.classList.toggle("break-mode", t.mode === "break");
  document.getElementById("focus-bar-tag").textContent = t.mode === "break" ? "ОТДЫХ" : "ФОКУС";
  document.getElementById("focus-bar-title").textContent = t.title;
  document.getElementById("focus-bar-clock").textContent = `${mm}:${ss}`;
  document.getElementById("focus-bar-fill").style.width = `${pct.toFixed(1)}%`;
}

function startTimer({ mode, minutes, title, taskId = null }) {
  const totalMs = Math.max(1, minutes) * 60 * 1000;
  const payload = {
    mode,
    title,
    taskId,
    totalMs,
    endAt: Date.now() + totalMs,
  };
  try {
    localStorage.setItem(TIMER_KEY, JSON.stringify(payload));
  } catch (_) {}
  if (timerInterval) clearInterval(timerInterval);
  tickTimer();
  timerInterval = setInterval(tickTimer, 1000);
  haptic("medium");
}

function shareDelegatedTask(task) {
  const who = task.assignee ? `${task.assignee}, ` : "";
  const text = `${who}привет! Можешь взять в работу задачу: «${task.title}»?`;
  const url = `https://t.me/share/url?url=${encodeURIComponent("https://t.me/myboxplaner_bot")}&text=${encodeURIComponent(text)}`;
  if (tg?.openTelegramLink) {
    tg.openTelegramLink(url);
  } else {
    window.open(url, "_blank");
  }
}

/* Schedule Modal */
function renderScheduleChips(selectedTime, selectedDuration, selectedReward) {
  document.getElementById("sched-time-chips").innerHTML = QUICK_TIMES.map(
    (t) => `<button type="button" class="chip ${selectedTime === t ? "active" : ""}" data-sched-time="${t}">${t}</button>`
  ).join("");

  document.getElementById("sched-duration-chips").innerHTML = QUICK_DURATIONS.map(
    (d) => `<button type="button" class="chip ${selectedDuration === d ? "active" : ""}" data-sched-dur="${d}">${d}м</button>`
  ).join("");

  document.getElementById("sched-reward-chips").innerHTML = PLEASANT_REWARDS.map(
    (r) => `<button type="button" class="chip ${selectedReward === r ? "active" : ""}" data-sched-reward="${escapeHtml(r)}">${escapeHtml(r)}</button>`
  ).join("");
}

function openScheduleModal(taskId, defaultToday = true) {
  const task = state.tasks.find((t) => t.id === taskId);
  if (!task) return;

  const dateVal = defaultToday ? getLocalIsoDate(0) : task.due_date || getLocalIsoDate(0);
  const timeVal = task.start_time || nextSuggestedStartTime();
  const durVal = task.duration_min || 60;
  const rewardVal = task.reward || randomReward();

  state.scheduleDraft = { taskId, duration: durVal, reward: rewardVal };
  document.getElementById("sched-task-title").textContent = task.title;
  document.getElementById("sched-date-input").value = dateVal;
  document.getElementById("sched-time-input").value = timeVal;
  document.getElementById("sched-reward-input").value = rewardVal;

  renderScheduleChips(timeVal, durVal, rewardVal);
  document.getElementById("schedule-modal").classList.remove("hidden");
}

async function commitScheduleModal(andOpenCalendar = false) {
  const taskId = state.scheduleDraft.taskId;
  if (!taskId) return null;

  const dateVal = document.getElementById("sched-date-input").value || getLocalIsoDate(0);
  const timeVal = document.getElementById("sched-time-input").value || null;
  const rewardText = document.getElementById("sched-reward-input").value.trim() || state.scheduleDraft.reward;
  const todayIso = getLocalIsoDate(0);
  const targetBucket = dateVal === todayIso ? "today" : "date";

  document.getElementById("schedule-modal").classList.add("hidden");
  state.scheduleDraft.taskId = null;

  await triageTask(taskId, targetBucket, {
    category: "only_me",
    due_date: dateVal,
    start_time: timeVal,
    duration_min: state.scheduleDraft.duration || 60,
    reward: rewardText,
  });

  if (andOpenCalendar) {
    openCalendarModal(taskId);
  }
  return taskId;
}

/* Delegate Modal */
function openDelegateModal(taskId) {
  const task = state.tasks.find((t) => t.id === taskId);
  if (!task) return;
  state.delegateTaskId = taskId;
  document.getElementById("delegate-task-title").textContent = task.title;
  document.getElementById("delegate-who-input").value = task.assignee || "";
  document.getElementById("delegate-modal").classList.remove("hidden");
  setTimeout(() => document.getElementById("delegate-who-input").focus(), 50);
}

async function commitDelegateModal(andShare = false) {
  const taskId = state.delegateTaskId;
  if (!taskId) return;
  const who = document.getElementById("delegate-who-input").value.trim();
  document.getElementById("delegate-modal").classList.add("hidden");
  state.delegateTaskId = null;

  await triageTask(taskId, "delegated", {
    category: "delegate",
    assignee: who || null,
  });

  if (andShare) {
    const task = state.tasks.find((t) => t.id === taskId);
    if (task) shareDelegatedTask(task);
  }
}

/* Calendar Export Modal */
function buildCalendarTimes(task) {
  const isoDate = task.due_date || getLocalIsoDate(0);
  const startHHMM = task.start_time || nextSuggestedStartTime() || "10:00";
  const dur = task.duration_min || 60;
  const endHHMM = addMinutesToTime(startHHMM, dur);

  const ymd = isoDate.replace(/-/g, "");
  const startCompact = `${ymd}T${startHHMM.replace(":", "")}00`;
  const endCompact = `${ymd}T${endHHMM.replace(":", "")}00`;
  return { isoDate, startHHMM, endHHMM, dur, startCompact, endCompact };
}

function openCalendarModal(taskId) {
  const task = state.tasks.find((t) => t.id === taskId);
  if (!task) return;
  state.calendarTaskId = taskId;
  const info = buildCalendarTimes(task);
  document.getElementById("cal-task-title").textContent = task.title;
  document.getElementById("cal-task-when").textContent =
    `${formatDateRu(info.isoDate)} · ${info.startHHMM} – ${info.endHHMM} (${info.dur} мин)`;
  document.getElementById("calendar-modal").classList.remove("hidden");
}

function exportIcs(task) {
  const info = buildCalendarTimes(task);
  const esc = (s) => String(s || "").replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/,/g, "\\,").replace(/;/g, "\\;");
  const desc = task.reward
    ? `После дела отдых (без соцсетей): ${task.reward}`
    : "Запланировано в Коробке";

  const ics = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Korobka//Telegram Mini App//RU",
    "BEGIN:VEVENT",
    `UID:korobka-${task.id}-${Date.now()}@korobka`,
    `DTSTAMP:${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}Z`,
    `DTSTART:${info.startCompact}`,
    `DTEND:${info.endCompact}`,
    `SUMMARY:${esc(task.title)}`,
    `DESCRIPTION:${esc(desc)}`,
    "BEGIN:VALARM",
    "TRIGGER:-PT10M",
    "ACTION:DISPLAY",
    `DESCRIPTION:${esc(task.title)}`,
    "END:VALARM",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

  const blob = new Blob([ics], { type: "text/calendar;charset=utf-8" });
  const file = new File([blob], "korobka-task.ics", { type: "text/calendar" });

  if (navigator.canShare?.({ files: [file] })) {
    navigator.share({ files: [file], title: task.title }).catch(() => {});
    return;
  }

  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "korobka-task.ics";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
  showToast("Файл .ics скачан для Календаря");
}

function openGoogleCalendar(task) {
  const info = buildCalendarTimes(task);
  const desc = task.reward
    ? `После дела отдых (без соцсетей): ${task.reward}`
    : "Запланировано в Коробке";
  const url =
    `https://calendar.google.com/calendar/render?action=TEMPLATE` +
    `&text=${encodeURIComponent(task.title)}` +
    `&dates=${info.startCompact}/${info.endCompact}` +
    `&details=${encodeURIComponent(desc)}`;
  if (tg?.openLink) {
    tg.openLink(url);
  } else {
    window.open(url, "_blank");
  }
}

function getOrderedInbox() {
  const raw = state.tasks.filter((t) => t.bucket === "inbox" && !t.is_done);
  const orderMap = new Map(state.deferredIds.map((id, idx) => [id, idx + 1]));
  return [...raw].sort((a, b) => {
    if (state.priorityTaskId === a.id) return -1;
    if (state.priorityTaskId === b.id) return 1;
    return (orderMap.get(a.id) || 0) - (orderMap.get(b.id) || 0);
  });
}

function renderTaskRow(task, options = {}) {
  const { showSub = true, actionType = "to-inbox", customSub = null } = options;
  const sub =
    customSub !== null
      ? customSub
      : task.due_date
        ? formatDateRu(task.due_date)
        : BUCKET_LABELS[task.bucket] || "";

  let actionsHtml = "";
  const openBtn = task.media_url
    ? `<button class="task-row-action" data-action="open-media" data-id="${task.id}" title="Открыть ссылку">↗</button>`
    : "";

  if (actionType === "pick-inbox") {
    actionsHtml = `${openBtn}<button class="task-row-action" data-action="pick-inbox" data-id="${task.id}">Разобрать</button>`;
  } else if (actionType === "watch_week") {
    actionsHtml = `
      ${openBtn}
      <button class="task-row-action" data-media-triage="watch-today" data-id="${task.id}">На сегодня</button>
      <button class="task-row-action" data-media-triage="media-junk" data-id="${task.id}" title="Убрать хлам">🗑</button>
    `;
  } else if (actionType === "soon") {
    actionsHtml = `
      ${openBtn}
      <button class="task-row-action" data-step="schedule-today" data-id="${task.id}">На сегодня</button>
      <button class="task-row-action" data-action="open-cal" data-id="${task.id}" title="В календарь">📅</button>
    `;
  } else if (actionType === "week") {
    actionsHtml = `
      ${openBtn}
      <button class="task-row-action" data-step="schedule-today" data-id="${task.id}">На сегодня</button>
      <button class="task-row-action" data-action="to-inbox" data-id="${task.id}" title="Вернуть в коробку">↩</button>
    `;
  } else if (actionType === "postponed") {
    actionsHtml = `
      ${openBtn}
      <button class="task-row-action" data-step="schedule-today" data-id="${task.id}">На сегодня</button>
      <button class="task-row-action" data-triage="long_term" data-id="${task.id}">Вычеркнуть</button>
    `;
  } else if (actionType === "delegated") {
    actionsHtml = `
      ${openBtn}
      <button class="task-row-action" data-action="share-delegated" data-id="${task.id}" title="Напомнить в ТГ">📤</button>
      <button class="task-row-action" data-action="to-inbox" data-id="${task.id}">↩</button>
    `;
  } else if (actionType === "to-inbox") {
    actionsHtml = `${openBtn}${
      task.bucket !== "inbox"
        ? `<button class="task-row-action" data-action="to-inbox" data-id="${task.id}">В коробку</button>`
        : ""
    }`;
  }

  return `
    <div class="task-row ${task.is_done ? "done" : ""}" data-id="${task.id}">
      <button class="task-row-check" data-action="toggle" data-id="${task.id}" aria-label="Готово">
        ${CHECK_SVG}
      </button>
      <div class="task-row-body">
        <div class="task-row-title">${escapeHtml(task.title)}</div>
        ${showSub && sub ? `<div class="task-row-sub">${escapeHtml(sub)}</div>` : ""}
      </div>
      ${actionsHtml}
    </div>
  `;
}

function renderInbox() {
  const inbox = getOrderedInbox();
  if (inbox.length === 0) {
    state.lastCardId = null;
    state.triageStep = 1;
    return `
      <div class="inbox-stage">
        <div class="empty-card">
          <h2 class="empty-title">коробка пуста<span class="dot">.</span></h2>
          <p class="empty-sub">Все дела разобраны. Накидай новые мысли в строку снизу.</p>
        </div>
      </div>
    `;
  }

  const current = inbox[0];
  const cardChanged = state.lastCardId !== current.id;
  if (cardChanged) {
    state.lastCardId = current.id;
    state.triageStep = 1;
    state.animateCardEntry = true;
  }
  const cardClass = state.animateCardEntry ? "triage-card card-enter" : "triage-card";
  state.animateCardEntry = false;

  const toolbar = `
    <div class="inbox-toolbar">
      <div class="mode-switch">
        <button class="mode-btn ${state.inboxView === "card" ? "active" : ""}" data-inbox-view="card">Разбор</button>
        <button class="mode-btn ${state.inboxView === "list" ? "active" : ""}" data-inbox-view="list">Список (${inbox.length})</button>
      </div>
      ${
        state.inboxView === "card" && inbox.length > 1
          ? `<button class="skip-link" data-action="defer" data-id="${current.id}">Пропустить →</button>`
          : ""
      }
    </div>
  `;

  if (state.inboxView === "list") {
    return `
      ${toolbar}
      <div class="task-list">
        ${inbox.map((t) => renderTaskRow(t, { showSub: false, actionType: "pick-inbox" })).join("")}
      </div>
    `;
  }

  const isEditing = state.editingTaskId === current.id;
  const isChecked = state.completingId === current.id;
  const isMedia = Boolean(current.media_url);

  const mediaPreviewHtml = isMedia
    ? `
      <div class="media-preview">
        ${
          current.media_thumb
            ? `<div class="media-thumb-wrap" data-action="open-media" data-id="${current.id}">
                 <img class="media-thumb" src="${escapeHtml(current.media_thumb)}" alt="" onerror="this.parentElement.style.display='none'" />
               </div>`
            : ""
        }
        <div class="media-bar">
          <span class="media-tag">${mediaBadgeLabel(current.media_type)}</span>
          <button type="button" class="media-open-btn" data-action="open-media" data-id="${current.id}">↗ Открыть</button>
        </div>
      </div>
    `
    : "";

  const stepHeader =
    state.triageStep === 2
      ? `
        <div class="triage-step-head">
          <div class="triage-meta"><span class="num">02</span>ТОЛЬКО Я · КОГДА ДЕЛАЕМ?</div>
          <button class="back-step-btn" data-step="back">← Назад</button>
        </div>
      `
      : isMedia
        ? `<div class="triage-meta"><span class="num">01</span>СОХРАНЁНКА · АНТИ-ХЛАМ</div>`
        : `<div class="triage-meta"><span class="num">01</span>КАТЕГОРИЯ ДЕЛА</div>`;

  const stepButtons =
    state.triageStep === 2
      ? `
        <div class="triage-stack">
          <button class="btn btn-orange full-width" data-step="schedule-today" data-id="${current.id}">Сделать сегодня</button>
          <div class="triage-row-2">
            <button class="btn btn-dark" data-triage="soon" data-id="${current.id}">В 2–3 дня</button>
            <button class="btn btn-dark" data-triage="week" data-id="${current.id}">На этой неделе</button>
          </div>
          <button class="btn btn-trash full-width" data-triage="long_term" data-id="${current.id}">Недели или месяцы — вычеркнуть</button>
        </div>
      `
      : isMedia
        ? `
          <div class="triage-stack">
            <button class="btn btn-orange full-width" data-media-triage="watch-today" data-id="${current.id}">🎬 Посмотреть сегодня (слот 20 мин)</button>
            <button class="btn btn-cream full-width" data-media-triage="watch-week" data-id="${current.id}">⏳ На неделю (сгорит через 7 дней)</button>
            <div class="triage-row-2">
              <button class="btn btn-dark" data-step="only-me">📌 Внедрить как дело</button>
              <button class="btn btn-dark" data-media-triage="media-junk" data-id="${current.id}">🗑 Хлам</button>
            </div>
          </div>
        `
        : `
          <div class="triage-stack">
            <button class="btn btn-orange full-width" data-step="only-me">Важно · могу сделать только я</button>
            <button class="btn btn-cream full-width" data-step="delegate" data-id="${current.id}">Важно · сделает кто-то другой</button>
            <div class="triage-row-2">
              <button class="btn btn-dark" data-triage="postponed" data-id="${current.id}">Можно перенести</button>
              <button class="btn btn-dark" data-triage="not_important" data-id="${current.id}">Не важно</button>
            </div>
          </div>
        `;

  return `
    ${toolbar}
    <div class="inbox-stage">
      <div class="${cardClass}" id="triage-card" data-id="${current.id}">
        <div class="triage-badge">
          <div class="triage-badge-count">${inbox.length}</div>
          <div class="triage-badge-label">РАЗБИРАЕМ</div>
        </div>
        <div class="step-anim">
          ${stepHeader}
        </div>
        <div class="triage-head">
          ${
            isEditing
              ? `<input type="text" class="triage-title-input" id="edit-title-input" value="${escapeHtml(current.title)}" maxlength="300" />`
              : `<h1 class="triage-title" data-action="edit-title" data-id="${current.id}" title="Нажми, чтобы изменить">${escapeHtml(current.title)}<span class="dot">.</span></h1>`
          }
          <button class="circle-check ${isChecked ? "checked" : ""}" data-action="toggle-card" data-id="${current.id}" title="Отметить выполненным">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="20 6 9 17 4 12"></polyline>
            </svg>
          </button>
        </div>
        ${mediaPreviewHtml}
        <div class="step-anim">
          ${stepButtons}
        </div>
      </div>
    </div>
  `;
}

function renderHome() {
  const today = sortActiveFirst(state.tasks.filter((t) => t.bucket === "today")).sort((a, b) => {
    if (a.is_done !== b.is_done) return Number(a.is_done) - Number(b.is_done);
    return (a.start_time || "99:99").localeCompare(b.start_time || "99:99");
  });
  const activeToday = today.filter((t) => !t.is_done);
  const stats = getStats();
  const hideHs = localStorage.getItem("korobka_hide_hs") === "1";

  const nextScheduled = activeToday.find((t) => t.start_time);
  const nextHtml = nextScheduled
    ? `
      <div class="mindful-note" style="margin-top:0;">
        <strong>Ближайший интервал:</strong> ${nextScheduled.start_time} – ${addMinutesToTime(nextScheduled.start_time, nextScheduled.duration_min || 60)} · ${escapeHtml(nextScheduled.title)}
        ${nextScheduled.reward ? `<br/>После: ${escapeHtml(nextScheduled.reward)}` : ""}
      </div>
    `
    : "";

  return `
    <div class="home-hero">
      <div>
        <div class="triage-meta" style="margin-bottom:4px;">В КОРОБКЕ</div>
        <div style="font-size:22px;font-weight:800;">${stats.inbox_count} дел ждут разбора</div>
      </div>
      <div class="home-actions">
        <button class="btn btn-orange" id="go-inbox-btn">Разобрать</button>
      </div>
    </div>
    ${
      hideHs
        ? ""
        : `
      <div class="shortcut-banner">
        <span>Вынести «Коробку» на экран iPhone</span>
        <div class="shortcut-banner-actions">
          <button class="btn btn-dark" id="home-screen-btn">На экран</button>
          <button class="shortcut-dismiss" id="dismiss-hs-btn" aria-label="Скрыть">×</button>
        </div>
      </div>
    `
    }
    ${nextHtml}
    <div class="section-label">На сегодня (${activeToday.length})${stats.delegated_count ? ` · Поручено: ${stats.delegated_count}` : ""}</div>
    <div class="task-list">
      ${
        today.length
          ? today
              .map((t) =>
                renderTaskRow(t, {
                  showSub: Boolean(t.start_time || t.reward),
                  customSub: [
                    t.start_time ? `${t.start_time}–${addMinutesToTime(t.start_time, t.duration_min || 60)}` : "",
                    t.reward || "",
                  ]
                    .filter(Boolean)
                    .join(" · "),
                })
              )
              .join("")
          : `<div class="empty-card" style="padding:20px;"><p class="empty-sub">На сегодня пока свободно.</p></div>`
      }
    </div>
  `;
}

function renderTimelineCard(task) {
  const intervalLabel = task.start_time
    ? `${task.start_time} – ${addMinutesToTime(task.start_time, task.duration_min || 60)}`
    : "+ Время";
  const rewardLabel = task.reward || "Выбрать поощрение";

  return `
    <div class="timeline-card ${task.is_done ? "done" : ""}" data-id="${task.id}">
      <div class="timeline-top">
        <button class="time-pill ${task.start_time ? "" : "empty"}" data-action="edit-schedule" data-id="${task.id}">
          ${intervalLabel}
        </button>
        <div class="timeline-actions">
          ${
            task.media_url
              ? `<button class="task-row-action" data-action="open-media" data-id="${task.id}" title="Открыть видео / ссылку">↗</button>`
              : ""
          }
          ${
            !task.is_done
              ? `<button class="task-row-action" data-action="start-focus" data-id="${task.id}" title="Запустить таймер фокуса">▶</button>`
              : ""
          }
          <button class="task-row-action" data-action="open-cal" data-id="${task.id}" title="Добавить в календарь">📅</button>
          <button class="task-row-action" data-action="to-inbox" data-id="${task.id}" title="Вернуть в коробку">↩</button>
        </div>
      </div>
      <div class="timeline-main">
        <button class="task-row-check" data-action="toggle" data-id="${task.id}" aria-label="Готово">
          ${CHECK_SVG}
        </button>
        <div class="task-row-body">
          <div class="task-row-title">${escapeHtml(task.title)}</div>
        </div>
      </div>
      <div class="timeline-foot">
        <button class="reward-pill" data-action="edit-schedule" data-id="${task.id}">
          🎁 ${escapeHtml(rewardLabel)}
        </button>
      </div>
    </div>
  `;
}

function renderBreakCard(task, index) {
  const startBreak = task.start_time
    ? addMinutesToTime(task.start_time, task.duration_min || 60)
    : null;
  const endBreak = startBreak ? addMinutesToTime(startBreak, 20) : null;
  const breakWindow = startBreak ? `${startBreak} – ${endBreak} · Пауза 20 мин` : "Приятный перерыв · 20 мин";
  const activity = task.reward || PLEASANT_REWARDS[index % PLEASANT_REWARDS.length];

  return `
    <div class="break-card">
      <div class="break-card-info">
        <div class="break-card-time">${breakWindow}</div>
        <div class="break-card-activity">${escapeHtml(activity)}</div>
        <div class="break-card-sub">📵 Без соцсетей и новостей — разгружаем мозги</div>
      </div>
      <button class="break-cycle-btn" data-action="cycle-reward" data-id="${task.id}" title="Сменить приятное дело">↻</button>
    </div>
  `;
}

function renderDay() {
  const todayAll = state.tasks.filter((t) => t.bucket === "today");
  const activeToday = todayAll
    .filter((t) => !t.is_done)
    .sort((a, b) => (a.start_time || "99:99").localeCompare(b.start_time || "99:99"));
  const doneToday = todayAll.filter((t) => t.is_done);

  const soon = sortActiveFirst(
    state.tasks.filter((t) => t.bucket === "soon" || t.bucket === "tomorrow")
  );
  const delegated = sortActiveFirst(state.tasks.filter((t) => t.bucket === "delegated"));

  const timelineParts = [];
  activeToday.forEach((t, idx) => {
    timelineParts.push(renderTimelineCard(t));
    if (idx < activeToday.length - 1) {
      timelineParts.push(renderBreakCard(t, idx));
    }
  });
  doneToday.forEach((t) => timelineParts.push(renderTimelineCard(t)));

  const totalMin = activeToday.reduce((sum, t) => sum + (t.duration_min || 60), 0);
  const hrs = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  const loadLabel = `${hrs ? `${hrs} ч ` : ""}${mins || !hrs ? `${mins} мин` : ""}`.trim();
  const loadPct = Math.min(100, Math.round((totalMin / 360) * 100));
  const isOverload = totalMin > 360;

  return `
    <div class="day-header">
      <div class="section-label">Сегодня (${activeToday.length})</div>
      <button class="btn btn-orange btn-xs" id="auto-intervals-btn">⚡ По интервалам</button>
    </div>
    <div class="load-meter">
      <div class="load-meter-top">
        <span>${isOverload ? "⚠️ Перегруз (> 6 ч) — перенеси 1–2 дела" : "Бюджет сил: <strong>" + loadLabel + "</strong> из 6 ч"}</span>
        <span>${loadPct}%</span>
      </div>
      <div class="load-meter-track"><div class="load-meter-fill ${isOverload ? "overload" : ""}" style="width:${loadPct}%"></div></div>
    </div>
    <div class="mindful-note">📵 Между интервалами — приятное дело без соцсетей. За каждую задачу — поощрение.</div>
    <div class="timeline-list">
      ${
        timelineParts.length
          ? timelineParts.join("")
          : `<div class="empty-card" style="padding:18px;"><p class="empty-sub">На сегодня дел нет.</p></div>`
      }
    </div>

    <div class="section-label" style="margin-top:20px;">В ближайшие 2–3 дня (${soon.filter((t) => !t.is_done).length})</div>
    <div class="task-list">
      ${
        soon.length
          ? soon.map((t) => renderTaskRow(t, { showSub: true, actionType: "soon" })).join("")
          : `<div class="empty-card" style="padding:18px;"><p class="empty-sub">На ближайшие 2–3 дня пусто.</p></div>`
      }
    </div>

    <div class="section-label" style="margin-top:20px;">Важно · поручено другим (${delegated.filter((t) => !t.is_done).length})</div>
    <div class="task-list">
      ${
        delegated.length
          ? delegated
              .map((t) =>
                renderTaskRow(t, {
                  showSub: true,
                  customSub: t.assignee ? `👤 ${t.assignee}` : "👤 Поручено",
                  actionType: "delegated",
                })
              )
              .join("")
          : `<div class="empty-card" style="padding:18px;"><p class="empty-sub">Порученных задач пока нет.</p></div>`
      }
    </div>
  `;
}

function renderWeek() {
  const week = sortActiveFirst(
    state.tasks.filter((t) => t.bucket === "week" || t.bucket === "next_week")
  );
  const watchWeek = sortActiveFirst(state.tasks.filter((t) => t.bucket === "watch_week"));
  const postponed = sortActiveFirst(state.tasks.filter((t) => t.bucket === "postponed"));
  const dated = sortActiveFirst(
    state.tasks
      .filter((t) => t.bucket === "date")
      .sort((a, b) => (a.due_date || "").localeCompare(b.due_date || ""))
  );

  return `
    <div class="section-label">На этой неделе (только я) (${week.filter((t) => !t.is_done).length})</div>
    <div class="task-list">
      ${
        week.length
          ? week.map((t) => renderTaskRow(t, { showSub: false, actionType: "week" })).join("")
          : `<div class="empty-card" style="padding:18px;"><p class="empty-sub">На неделю пока ничего не вынесено.</p></div>`
      }
    </div>

    <div class="section-label" style="margin-top:20px;">🎬 Посмотреть · сгорит через 7 дней (${watchWeek.filter((t) => !t.is_done).length})</div>
    <div class="task-list">
      ${
        watchWeek.length
          ? watchWeek
              .map((t) => {
                const daysLeft = t.expires_at
                  ? Math.max(0, Math.ceil((new Date(`${t.expires_at}T23:59:59`) - new Date()) / 86400000))
                  : 7;
                return renderTaskRow(t, {
                  showSub: true,
                  customSub: `${mediaBadgeLabel(t.media_type)} · осталось ${daysLeft} дн.`,
                  actionType: "watch_week",
                });
              })
              .join("")
          : `<div class="empty-card" style="padding:18px;"><p class="empty-sub">Сохранённых видео пока нет — не копится хлам.</p></div>`
      }
    </div>

    <div class="section-label" style="margin-top:20px;">Можно перенести (${postponed.filter((t) => !t.is_done).length})</div>
    <div class="task-list">
      ${
        postponed.length
          ? postponed.map((t) => renderTaskRow(t, { showSub: false, actionType: "postponed" })).join("")
          : `<div class="empty-card" style="padding:18px;"><p class="empty-sub">Перенесённых дел нет.</p></div>`
      }
    </div>

    <div class="section-label" style="margin-top:20px;">На конкретную дату (${dated.filter((t) => !t.is_done).length})</div>
    <div class="task-list">
      ${
        dated.length
          ? dated.map((t) => renderTaskRow(t, { showSub: true })).join("")
          : `<div class="empty-card" style="padding:18px;"><p class="empty-sub">Дел с точной датой пока нет.</p></div>`
      }
    </div>
  `;
}

function renderStats() {
  const s = getStats();
  const todayPrefix = getLocalIsoDate(0);

  let listTitle = "";
  let filtered = [];
  if (state.statsFilter === "done_today") {
    listTitle = "Сделано сегодня";
    filtered = state.tasks.filter((t) => t.is_done && (t.done_at || "").startsWith(todayPrefix));
  } else if (state.statsFilter === "done_total") {
    listTitle = "Все выполненные дела";
    filtered = state.tasks.filter((t) => t.is_done);
  } else if (state.statsFilter === "delegated") {
    listTitle = "Поручено другим";
    filtered = state.tasks.filter((t) => t.bucket === "delegated" && !t.is_done);
  } else if (state.statsFilter === "inbox") {
    listTitle = "В коробке";
    filtered = state.tasks.filter((t) => t.bucket === "inbox" && !t.is_done);
  } else if (state.statsFilter === "trash") {
    listTitle = "Вычеркнуто";
    filtered = state.tasks.filter((t) => t.bucket === "trash");
  }

  return `
    <div class="stats-grid">
      <button class="stat-card clickable ${state.statsFilter === "done_today" ? "active" : ""}" data-stats-filter="done_today">
        <div class="stat-val accent">${s.done_today}</div>
        <div class="stat-label">Сделано сегодня</div>
      </button>
      <button class="stat-card clickable ${state.statsFilter === "delegated" ? "active" : ""}" data-stats-filter="delegated">
        <div class="stat-val">${s.delegated_count}</div>
        <div class="stat-label">Поручено другим</div>
      </button>
      <button class="stat-card clickable ${state.statsFilter === "inbox" ? "active" : ""}" data-stats-filter="inbox">
        <div class="stat-val">${s.inbox_count}</div>
        <div class="stat-label">В коробке</div>
      </button>
      <button class="stat-card clickable ${state.statsFilter === "trash" ? "active" : ""}" data-stats-filter="trash">
        <div class="stat-val">${s.trashed_count}</div>
        <div class="stat-label">Вычеркнуто</div>
      </button>
    </div>

    <button class="stats-extra-pill ${state.statsFilter === "done_total" ? "active" : ""}" data-stats-filter="done_total">
      Всего выполнено за всё время: <strong>${s.done_total}</strong>
    </button>

    <div class="section-label" style="margin-top:18px;">${listTitle} (${filtered.length})</div>
    <div class="task-list">
      ${
        filtered.length
          ? filtered
              .slice()
              .reverse()
              .map((t) => {
                let customSub = null;
                if (t.bucket === "trash") {
                  if (t.trash_reason === "long_term") customSub = "Недели / месяцы";
                  else if (t.trash_reason === "media_junk") customSub = "Хлам из сохранёнок";
                  else if (t.trash_reason === "expired_media") customSub = "Сгорело за 7 дней";
                  else customSub = "Не важно";
                } else if (t.bucket === "delegated") {
                  customSub = t.assignee ? `👤 ${t.assignee}` : "👤 Поручено";
                }
                return renderTaskRow(t, { showSub: true, customSub, actionType: "to-inbox" });
              })
              .join("")
          : `<div class="empty-card" style="padding:18px;"><p class="empty-sub">Здесь пока пусто.</p></div>`
      }
    </div>
  `;
}

function render() {
  document.getElementById("topbar-title").textContent = TAB_TITLES[state.tab];

  document.querySelectorAll(".nav-item").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === state.tab);
  });

  const badge = document.getElementById("inbox-nav-badge");
  const inboxCount = getStats().inbox_count;
  if (inboxCount > 0) {
    badge.textContent = inboxCount > 99 ? "99+" : String(inboxCount);
    badge.classList.remove("hidden");
  } else {
    badge.classList.add("hidden");
  }

  const main = document.getElementById("main-content");
  if (state.tab === "inbox") {
    main.innerHTML = renderInbox();
    if (state.editingTaskId) {
      const inp = document.getElementById("edit-title-input");
      if (inp) {
        inp.focus();
        inp.setSelectionRange(inp.value.length, inp.value.length);
        inp.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter") {
            ev.preventDefault();
            saveTitle(state.editingTaskId, inp.value);
          } else if (ev.key === "Escape") {
            state.editingTaskId = null;
            render();
          }
        });
        inp.addEventListener("blur", () => saveTitle(state.editingTaskId, inp.value));
      }
    }
  } else if (state.tab === "home") main.innerHTML = renderHome();
  else if (state.tab === "day") main.innerHTML = renderDay();
  else if (state.tab === "week") main.innerHTML = renderWeek();
  else if (state.tab === "stats") main.innerHTML = renderStats();
}

// Voice Input: AI Brain-Dump (Gemini / Groq) + Web Speech API + Modal Setup
const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
const micBtn = document.getElementById("mic-btn");
const captureInput = document.getElementById("capture-input");
const defaultPlaceholder = captureInput.placeholder;

function syncVoiceBadge() {
  document.getElementById("voice-cfg-btn").classList.toggle("has-dot", Boolean(state.aiKey));
}

function openVoiceModal() {
  document.getElementById("voice-key-input").value = state.aiKey || "";
  document.getElementById("voice-key-status").textContent = state.aiKey
    ? "✅ Ключ подключён! Нажми на микрофон внизу, наговори дела и нажми ещё раз — ИИ сам разобьёт их на карточки."
    : "Совет: при обычной диктовке с микрофона клавиатуры iPhone разделяй дела знаком «;» — они тоже добавятся отдельными карточками.";
  document.getElementById("voice-modal").classList.remove("hidden");
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const res = String(reader.result || "");
      const idx = res.indexOf(",");
      resolve(idx >= 0 ? res.slice(idx + 1) : res);
    };
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

async function transcribeWithAI(blob) {
  const key = state.aiKey.trim();
  if (key.startsWith("gsk_")) {
    const ext = (blob.type || "").includes("mp4") ? "m4a" : "webm";
    const fd = new FormData();
    fd.append("file", blob, `voice.${ext}`);
    fd.append("model", "whisper-large-v3-turbo");
    fd.append("language", "ru");
    const resp = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}` },
      body: fd,
    });
    if (!resp.ok) throw new Error(`Groq HTTP ${resp.status}`);
    const data = await resp.json();
    const txt = (data.text || "").trim();
    return txt ? [txt] : [];
  }

  const b64 = await blobToBase64(blob);
  const baseMime = (blob.type || "audio/mp4").split(";")[0] || "audio/mp4";
  const prompt =
    'Расшифруй русскую речь пользователя и выдели из неё отдельные задачи/дела. ' +
    'Верни ТОЛЬКО валидный JSON-массив строк на русском языке без markdown, например ["позвонить Артуру", "купить кофе"]. ' +
    'Если сказана одна мысль — верни массив из одного элемента. Если тишина — верни [].';

  let rawText = "";
  const interResp = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": key,
      "Api-Revision": "2026-05-20",
    },
    body: JSON.stringify({
      model: "gemini-4-hydrogen",
      input: [
        { type: "text", text: prompt },
        { type: "audio", data: b64, mime_type: baseMime },
      ],
    }),
  });

  if (interResp.ok) {
    const d = await interResp.json();
    if (d.output_text) {
      rawText = d.output_text;
    } else if (Array.isArray(d.steps)) {
      for (const s of d.steps) {
        for (const c of s.content || []) {
          if (c.type === "text" && c.text) rawText += c.text;
        }
      }
    }
  } else {
    const gcResp = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(key)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                { text: prompt },
                { inline_data: { mime_type: baseMime, data: b64 } },
              ],
            },
          ],
        }),
      }
    );
    if (!gcResp.ok) throw new Error(`Gemini HTTP ${gcResp.status}`);
    const gcData = await gcResp.json();
    rawText = gcData.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
  }

  const cleaned = rawText.replace(/```json|```/gi, "").trim();
  const parsed = JSON.parse(cleaned);
  return Array.isArray(parsed) ? parsed.map((s) => String(s).trim()).filter(Boolean) : [];
}

let mediaRecorder = null;
let mediaStream = null;
let recTimer = null;
let recSec = 0;
let speechRec = null;
let speechActive = false;

function stopMediaTracks() {
  if (recTimer) {
    clearInterval(recTimer);
    recTimer = null;
  }
  if (mediaStream) {
    mediaStream.getTracks().forEach((tr) => tr.stop());
    mediaStream = null;
  }
}

micBtn.addEventListener("click", async () => {
  if (mediaRecorder && mediaRecorder.state === "recording") {
    mediaRecorder.stop();
    return;
  }

  if (state.aiKey) {
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
      showToast("Запись аудио не поддерживается этим экраном");
      return;
    }
    try {
      mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeType = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", ""].find(
        (t) => !t || window.MediaRecorder.isTypeSupported?.(t)
      );
      const chunks = [];
      mediaRecorder = mimeType ? new MediaRecorder(mediaStream, { mimeType }) : new MediaRecorder(mediaStream);

      mediaRecorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) chunks.push(ev.data);
      };

      mediaRecorder.onstop = async () => {
        stopMediaTracks();
        micBtn.classList.remove("recording");
        micBtn.classList.add("busy");
        captureInput.placeholder = "✨ Распознаю и разбираю на задачи...";
        try {
          const blob = new Blob(chunks, { type: mediaRecorder.mimeType || "audio/mp4" });
          const tasks = await transcribeWithAI(blob);
          if (tasks.length > 0) {
            await addTask(tasks.join("\n"));
          } else {
            showToast("Речь не распознана — попробуй ещё раз");
          }
        } catch (err) {
          console.error("AI Voice error:", err);
          showToast("Ошибка распознавания — проверь ключ в настройках");
        } finally {
          micBtn.classList.remove("busy");
          captureInput.placeholder = defaultPlaceholder;
          mediaRecorder = null;
        }
      };

      recSec = 0;
      micBtn.classList.add("recording");
      captureInput.placeholder = "🎙 Запись 0:00 — нажми ещё раз, чтобы отправить";
      recTimer = setInterval(() => {
        recSec++;
        const m = Math.floor(recSec / 60);
        const s = String(recSec % 60).padStart(2, "0");
        captureInput.placeholder = `🎙 Запись ${m}:${s} — нажми ещё раз, чтобы отправить`;
      }, 1000);
      haptic("medium");
      mediaRecorder.start();
    } catch (err) {
      stopMediaTracks();
      micBtn.classList.remove("recording");
      captureInput.placeholder = defaultPlaceholder;
      showToast("Нет доступа к микрофону");
    }
    return;
  }

  if (SpeechRec) {
    if (speechActive && speechRec) {
      speechRec.stop();
      return;
    }
    speechRec = new SpeechRec();
    speechRec.lang = "ru-RU";
    speechRec.interimResults = true;
    speechRec.continuous = false;
    const baseText = captureInput.value ? captureInput.value.trim() + " " : "";

    speechRec.onstart = () => {
      speechActive = true;
      micBtn.classList.add("recording");
      haptic("light");
    };
    speechRec.onresult = (event) => {
      let transcript = "";
      for (let i = 0; i < event.results.length; i++) {
        transcript += event.results[i][0].transcript;
      }
      captureInput.value = baseText + transcript;
    };
    speechRec.onerror = () => {
      speechActive = false;
      micBtn.classList.remove("recording");
      captureInput.focus();
    };
    speechRec.onend = () => {
      speechActive = false;
      micBtn.classList.remove("recording");
      captureInput.focus();
    };
    try {
      speechRec.start();
    } catch (_) {
      speechActive = false;
      micBtn.classList.remove("recording");
    }
    return;
  }

  openVoiceModal();
});

document.getElementById("main-content").addEventListener("click", async (e) => {
  const viewBtn = e.target.closest("[data-inbox-view]");
  if (viewBtn) {
    hapticSelect();
    state.inboxView = viewBtn.dataset.inboxView;
    state.animateCardEntry = true;
    render();
    return;
  }

  const statsBtn = e.target.closest("[data-stats-filter]");
  if (statsBtn) {
    hapticSelect();
    state.statsFilter = statsBtn.dataset.statsFilter;
    render();
    return;
  }

  const stepBtn = e.target.closest("[data-step]");
  if (stepBtn) {
    const step = stepBtn.dataset.step;
    const id = Number(stepBtn.dataset.id);
    haptic("light");
    if (step === "only-me") {
      state.triageStep = 2;
      state.animateCardEntry = false;
      render();
    } else if (step === "back") {
      state.triageStep = 1;
      state.animateCardEntry = false;
      render();
    } else if (step === "delegate") {
      openDelegateModal(id);
    } else if (step === "schedule-today") {
      openScheduleModal(id, true);
    }
    return;
  }

  const mediaBtn = e.target.closest("[data-media-triage]");
  if (mediaBtn) {
    const id = Number(mediaBtn.dataset.id);
    const kind = mediaBtn.dataset.mediaTriage;
    if (kind === "watch-today") {
      await triageTask(id, "today", {
        category: "only_me",
        start_time: nextSuggestedStartTime(),
        duration_min: 20,
        reward: "😌 Закрыть глаза на 5 мин без экрана",
      });
    } else if (kind === "watch-week") {
      await triageTask(id, "watch_week", { expires_at: getLocalIsoDate(7) });
    } else if (kind === "media-junk") {
      await triageTask(id, "trash", { category: "not_important", trash_reason: "media_junk" });
    }
    return;
  }

  const triageBtn = e.target.closest("[data-triage]");
  if (triageBtn) {
    const id = Number(triageBtn.dataset.id);
    const kind = triageBtn.dataset.triage;
    if (kind === "postponed") {
      await triageTask(id, "postponed", { category: "postpone" });
    } else if (kind === "not_important") {
      await triageTask(id, "trash", { category: "not_important", trash_reason: "not_important" });
    } else if (kind === "long_term") {
      await triageTask(id, "trash", { category: "only_me", trash_reason: "long_term" });
    } else if (kind === "soon") {
      await triageTask(id, "soon", { category: "only_me" });
    } else if (kind === "week") {
      await triageTask(id, "week", { category: "only_me" });
    }
    return;
  }

  const actionBtn = e.target.closest("[data-action]");
  if (actionBtn) {
    const id = Number(actionBtn.dataset.id);
    const act = actionBtn.dataset.action;
    if (act === "toggle") await toggleDone(id, false);
    if (act === "toggle-card") await toggleDone(id, true);
    if (act === "to-inbox") await triageTask(id, "inbox");
    if (act === "defer") deferTask(id);
    if (act === "pick-inbox") {
      state.priorityTaskId = id;
      state.triageStep = 1;
      state.inboxView = "card";
      render();
    }
    if (act === "edit-title") {
      state.editingTaskId = id;
      render();
    }
    if (act === "edit-schedule") {
      openScheduleModal(id, false);
    }
    if (act === "start-focus") {
      const task = state.tasks.find((t) => t.id === id);
      if (task) {
        startTimer({
          mode: "focus",
          minutes: task.duration_min || 60,
          title: task.title,
          taskId: task.id,
        });
      }
    }
    if (act === "open-media") {
      const task = state.tasks.find((t) => t.id === id);
      if (task?.media_url) openMediaUrl(task.media_url);
    }
    if (act === "open-cal") {
      openCalendarModal(id);
    }
    if (act === "share-delegated") {
      const task = state.tasks.find((t) => t.id === id);
      if (task) shareDelegatedTask(task);
    }
    if (act === "cycle-reward") {
      const task = state.tasks.find((t) => t.id === id);
      if (task) {
        task.reward = randomReward(task.reward);
        hapticSelect();
        render();
        persistTasks();
      }
    }
    return;
  }

  if (e.target.closest("#go-inbox-btn")) {
    state.tab = "inbox";
    state.inboxView = "card";
    render();
  }

  if (e.target.closest("#home-screen-btn")) {
    openHomeScreenModal();
  }

  if (e.target.closest("#dismiss-hs-btn")) {
    localStorage.setItem("korobka_hide_hs", "1");
    render();
  }

  if (e.target.closest("#auto-intervals-btn")) {
    await distributeTodayIntervals();
  }
});

document.querySelector(".bottom-nav").addEventListener("click", (e) => {
  const btn = e.target.closest(".nav-item");
  if (!btn) return;
  hapticSelect();
  state.editingTaskId = null;
  state.tab = btn.dataset.tab;
  if (state.tab === "inbox") state.animateCardEntry = true;
  render();
});

document.getElementById("capture-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const title = captureInput.value;
  if (!title.trim()) {
    captureInput.focus();
    return;
  }
  captureInput.value = "";
  await addTask(title);
  captureInput.focus();
});

document.getElementById("theme-toggle").addEventListener("click", () => {
  document.body.classList.toggle("light");
  localStorage.setItem("korobka_theme", document.body.classList.contains("light") ? "light" : "dark");
  syncThemeUI();
});

document.getElementById("voice-cfg-btn").addEventListener("click", () => {
  haptic("light");
  openVoiceModal();
});

document.getElementById("install-top-btn").addEventListener("click", () => {
  openHomeScreenModal();
});

/* Focus Bar Controls */
document.getElementById("focus-done-btn").addEventListener("click", () => {
  const t = getSavedTimer();
  clearTimerStorage();
  if (t?.mode === "focus" && t.taskId) {
    const task = state.tasks.find((item) => item.id === t.taskId);
    if (task && !task.is_done) {
      toggleDone(task.id, false);
    }
  } else {
    showToast("Отдых завершён, можно к делам!");
  }
});

document.getElementById("focus-stop-btn").addEventListener("click", () => {
  haptic("light");
  clearTimerStorage();
});

/* Schedule Modal Events */
document.getElementById("schedule-modal").addEventListener("click", (e) => {
  if (e.target.id === "schedule-modal") {
    state.scheduleDraft.taskId = null;
    document.getElementById("schedule-modal").classList.add("hidden");
    return;
  }
  const timeChip = e.target.closest("[data-sched-time]");
  if (timeChip) {
    hapticSelect();
    const val = timeChip.dataset.schedTime;
    document.getElementById("sched-time-input").value = val;
    renderScheduleChips(val, state.scheduleDraft.duration, state.scheduleDraft.reward);
    return;
  }
  const durChip = e.target.closest("[data-sched-dur]");
  if (durChip) {
    hapticSelect();
    state.scheduleDraft.duration = Number(durChip.dataset.schedDur);
    renderScheduleChips(
      document.getElementById("sched-time-input").value,
      state.scheduleDraft.duration,
      state.scheduleDraft.reward
    );
    return;
  }
  const rewardChip = e.target.closest("[data-sched-reward]");
  if (rewardChip) {
    hapticSelect();
    state.scheduleDraft.reward = rewardChip.dataset.schedReward;
    document.getElementById("sched-reward-input").value = state.scheduleDraft.reward;
    renderScheduleChips(
      document.getElementById("sched-time-input").value,
      state.scheduleDraft.duration,
      state.scheduleDraft.reward
    );
  }
});

document.getElementById("sched-time-input").addEventListener("input", (e) => {
  renderScheduleChips(
    e.target.value,
    state.scheduleDraft.duration,
    document.getElementById("sched-reward-input").value.trim()
  );
});

document.getElementById("sched-reward-input").addEventListener("input", (e) => {
  state.scheduleDraft.reward = e.target.value;
  renderScheduleChips(
    document.getElementById("sched-time-input").value,
    state.scheduleDraft.duration,
    e.target.value.trim()
  );
});

document.getElementById("sched-cancel-btn").addEventListener("click", () => {
  state.scheduleDraft.taskId = null;
  document.getElementById("schedule-modal").classList.add("hidden");
});
document.getElementById("sched-save-btn").addEventListener("click", () => commitScheduleModal(false));
document.getElementById("sched-cal-btn").addEventListener("click", () => commitScheduleModal(true));

/* Delegate Modal Events */
document.getElementById("delegate-modal").addEventListener("click", (e) => {
  if (e.target.id === "delegate-modal") {
    state.delegateTaskId = null;
    document.getElementById("delegate-modal").classList.add("hidden");
  }
});
document.getElementById("delegate-who-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    commitDelegateModal(false);
  }
});
document.getElementById("delegate-cancel-btn").addEventListener("click", () => {
  state.delegateTaskId = null;
  document.getElementById("delegate-modal").classList.add("hidden");
});
document.getElementById("delegate-save-btn").addEventListener("click", () => commitDelegateModal(false));
document.getElementById("delegate-share-btn").addEventListener("click", () => commitDelegateModal(true));

/* Calendar Modal Events */
document.getElementById("calendar-modal").addEventListener("click", (e) => {
  if (e.target.id === "calendar-modal") {
    state.calendarTaskId = null;
    document.getElementById("calendar-modal").classList.add("hidden");
  }
});
document.getElementById("cal-ics-btn").addEventListener("click", () => {
  const task = state.tasks.find((t) => t.id === state.calendarTaskId);
  if (task) exportIcs(task);
});
document.getElementById("cal-google-btn").addEventListener("click", () => {
  const task = state.tasks.find((t) => t.id === state.calendarTaskId);
  if (task) openGoogleCalendar(task);
});
document.getElementById("cal-close-btn").addEventListener("click", () => {
  state.calendarTaskId = null;
  document.getElementById("calendar-modal").classList.add("hidden");
});

/* Reward Modal Events */
document.getElementById("reward-modal").addEventListener("click", (e) => {
  if (e.target.id === "reward-modal") {
    document.getElementById("reward-modal").classList.add("hidden");
  }
});
document.getElementById("reward-start-break-btn").addEventListener("click", () => {
  document.getElementById("reward-modal").classList.add("hidden");
  startTimer({
    mode: "break",
    minutes: 20,
    title: state.lastRewardPrize || "Отдых без соцсетей",
    taskId: null,
  });
});

document.getElementById("reward-close-btn").addEventListener("click", () => {
  document.getElementById("reward-modal").classList.add("hidden");
});

/* Home Screen Modal Events */
document.getElementById("homescreen-modal").addEventListener("click", (e) => {
  if (e.target.id === "homescreen-modal") {
    document.getElementById("homescreen-modal").classList.add("hidden");
  }
});
document.getElementById("hs-copy-url-btn").addEventListener("click", async () => {
  haptic("light");
  try {
    await navigator.clipboard.writeText(APP_PUBLIC_URL);
    showToast("Ссылка скопирована!");
  } catch (_) {
    showToast(APP_PUBLIC_URL);
  }
});
document.getElementById("hs-open-botfather-btn").addEventListener("click", () => {
  const url = "https://t.me/BotFather";
  if (tg?.openTelegramLink) tg.openTelegramLink(url);
  else window.open(url, "_blank");
});
document.getElementById("hs-open-safari-btn").addEventListener("click", () => {
  if (tg?.openLink) tg.openLink(APP_PUBLIC_URL);
  else window.open(APP_PUBLIC_URL, "_blank");
});
document.getElementById("hs-close-btn").addEventListener("click", () => {
  document.getElementById("homescreen-modal").classList.add("hidden");
});

/* Voice Modal Events */
document.getElementById("voice-modal").addEventListener("click", (e) => {
  if (e.target.id === "voice-modal") {
    document.getElementById("voice-modal").classList.add("hidden");
  }
});
document.getElementById("voice-get-key-btn").addEventListener("click", () => {
  const url = "https://aistudio.google.com/apikey";
  if (tg?.openLink) tg.openLink(url);
  else window.open(url, "_blank");
});
document.getElementById("voice-cancel-btn").addEventListener("click", () => {
  document.getElementById("voice-modal").classList.add("hidden");
});
document.getElementById("voice-save-btn").addEventListener("click", () => {
  const val = document.getElementById("voice-key-input").value.trim();
  state.aiKey = val;
  try {
    localStorage.setItem(AI_KEY_LOCAL, val);
  } catch (_) {}
  storage.set("korobka_ai_key", val).catch(() => {});
  syncVoiceBadge();
  document.getElementById("voice-modal").classList.add("hidden");
  showToast(val ? "Умный голосовой ввод включён!" : "Ключ очищен");
});
document.getElementById("voice-clear-btn").addEventListener("click", () => {
  state.aiKey = "";
  document.getElementById("voice-key-input").value = "";
  try {
    localStorage.removeItem(AI_KEY_LOCAL);
  } catch (_) {}
  storage.set("korobka_ai_key", "").catch(() => {});
  syncVoiceBadge();
  document.getElementById("voice-modal").classList.add("hidden");
  showToast("Ключ удалён");
});

document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  state.scheduleDraft.taskId = null;
  state.delegateTaskId = null;
  state.calendarTaskId = null;
  ["schedule-modal", "delegate-modal", "calendar-modal", "reward-modal", "homescreen-modal", "voice-modal"].forEach((id) => {
    document.getElementById(id).classList.add("hidden");
  });
});

if (localStorage.getItem("korobka_theme") === "light") {
  document.body.classList.add("light");
}
syncThemeUI();
syncVoiceBadge();

if (getSavedTimer()) {
  tickTimer();
  timerInterval = setInterval(tickTimer, 1000);
}

storage
  .get("korobka_ai_key")
  .then((k) => {
    if (k) {
      state.aiKey = k;
      try {
        localStorage.setItem(AI_KEY_LOCAL, k);
      } catch (_) {}
      syncVoiceBadge();
    }
  })
  .catch(() => {});

loadTasksFromStore()
  .then((tasks) => {
    state.tasks = tasks;
    render();
  })
  .catch((err) => {
    console.error(err);
    showToast("Ошибка загрузки");
  });
