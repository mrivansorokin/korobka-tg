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
  editingTaskId: null,
  deferredIds: [],
  priorityTaskId: null,
  completingId: null,
  scheduleDraft: { taskId: null, duration: 60, reward: PLEASANT_REWARDS[0] },
  delegateTaskId: null,
  calendarTaskId: null,
};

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

async function addTask(title) {
  const clean = title.trim();
  if (!clean) return;
  haptic("medium");
  state.tasks.push(
    normalizeTask({
      id: nextId(),
      title: clean,
      bucket: "inbox",
      created_at: new Date().toISOString(),
    })
  );
  render();
  persistTasks();
  showToast("В коробке");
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

  if (bucket === "inbox") {
    task.start_time = null;
  }

  state.deferredIds = state.deferredIds.filter((id) => id !== taskId);
  if (state.priorityTaskId === taskId) state.priorityTaskId = null;
  state.triageStep = 1;
  state.animateCardEntry = true;

  let msg = `→ ${bucket === "date" ? formatDateRu(resolvedDue) : BUCKET_LABELS[bucket]}`;
  if (bucket === "trash") {
    msg = opts.trash_reason === "long_term" ? "Долгий срок — вычеркнуто" : "Убрано: не важно";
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

function openRewardModal(task) {
  const prize = task.reward || randomReward();
  document.getElementById("reward-modal-task").textContent = task.title;
  document.getElementById("reward-modal-prize").textContent = prize;
  document.getElementById("reward-modal").classList.remove("hidden");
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

function addToHomeScreen() {
  haptic("light");
  if (typeof tg?.addToHomeScreen === "function") {
    tg.addToHomeScreen();
  } else {
    showToast("Нажми ⋯ сверху справа → «На экран „Домой“»");
  }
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
  if (actionType === "pick-inbox") {
    actionsHtml = `<button class="task-row-action" data-action="pick-inbox" data-id="${task.id}">Разобрать</button>`;
  } else if (actionType === "soon") {
    actionsHtml = `
      <button class="task-row-action" data-step="schedule-today" data-id="${task.id}">На сегодня</button>
      <button class="task-row-action" data-action="open-cal" data-id="${task.id}" title="В календарь">📅</button>
    `;
  } else if (actionType === "week") {
    actionsHtml = `
      <button class="task-row-action" data-step="schedule-today" data-id="${task.id}">На сегодня</button>
      <button class="task-row-action" data-action="to-inbox" data-id="${task.id}" title="Вернуть в коробку">↩</button>
    `;
  } else if (actionType === "postponed") {
    actionsHtml = `
      <button class="task-row-action" data-step="schedule-today" data-id="${task.id}">На сегодня</button>
      <button class="task-row-action" data-triage="long_term" data-id="${task.id}">Вычеркнуть</button>
    `;
  } else if (actionType === "delegated") {
    actionsHtml = `
      <button class="task-row-action" data-action="share-delegated" data-id="${task.id}" title="Напомнить в ТГ">📤</button>
      <button class="task-row-action" data-action="to-inbox" data-id="${task.id}">↩</button>
    `;
  } else if (actionType === "to-inbox" && task.bucket !== "inbox") {
    actionsHtml = `<button class="task-row-action" data-action="to-inbox" data-id="${task.id}">В коробку</button>`;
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

  const stepHeader =
    state.triageStep === 2
      ? `
        <div class="triage-step-head">
          <div class="triage-meta"><span class="num">02</span>ТОЛЬКО Я · КОГДА ДЕЛАЕМ?</div>
          <button class="back-step-btn" data-step="back">← Назад</button>
        </div>
      `
      : `<div class="triage-meta"><span class="num">01</span>КАТЕГОРИЯ ДЕЛА</div>`;

  const stepButtons =
    state.triageStep === 1
      ? `
        <div class="triage-stack">
          <button class="btn btn-orange full-width" data-step="only-me">Важно · могу сделать только я</button>
          <button class="btn btn-cream full-width" data-step="delegate" data-id="${current.id}">Важно · сделает кто-то другой</button>
          <div class="triage-row-2">
            <button class="btn btn-dark" data-triage="postponed" data-id="${current.id}">Можно перенести</button>
            <button class="btn btn-dark" data-triage="not_important" data-id="${current.id}">Не важно</button>
          </div>
        </div>
      `
      : `
        <div class="triage-stack">
          <button class="btn btn-orange full-width" data-step="schedule-today" data-id="${current.id}">Сделать сегодня</button>
          <div class="triage-row-2">
            <button class="btn btn-dark" data-triage="soon" data-id="${current.id}">В 2–3 дня</button>
            <button class="btn btn-dark" data-triage="week" data-id="${current.id}">На этой неделе</button>
          </div>
          <button class="btn btn-trash full-width" data-triage="long_term" data-id="${current.id}">Недели или месяцы — вычеркнуть</button>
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

  return `
    <div class="day-header">
      <div class="section-label">Сегодня (${activeToday.length})</div>
      <button class="btn btn-orange btn-xs" id="auto-intervals-btn">⚡ По интервалам</button>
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
                  customSub = t.trash_reason === "long_term" ? "Недели / месяцы" : "Не важно";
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

// Voice Input (only show button when Web Speech API is actually supported)
const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
const micBtn = document.getElementById("mic-btn");
const captureInput = document.getElementById("capture-input");

if (!SpeechRec) {
  micBtn.classList.add("hidden");
  captureInput.classList.add("no-mic");
} else {
  let recognition = null;
  let isRecording = false;
  micBtn.addEventListener("click", () => {
    if (isRecording && recognition) {
      recognition.stop();
      return;
    }
    recognition = new SpeechRec();
    recognition.lang = "ru-RU";
    recognition.interimResults = true;
    recognition.continuous = false;
    const baseText = captureInput.value ? captureInput.value.trim() + " " : "";

    recognition.onstart = () => {
      isRecording = true;
      micBtn.classList.add("recording");
      haptic("light");
    };
    recognition.onresult = (event) => {
      let transcript = "";
      for (let i = 0; i < event.results.length; i++) {
        transcript += event.results[i][0].transcript;
      }
      captureInput.value = baseText + transcript;
    };
    recognition.onerror = () => {
      isRecording = false;
      micBtn.classList.remove("recording");
      captureInput.focus();
    };
    recognition.onend = () => {
      isRecording = false;
      micBtn.classList.remove("recording");
      captureInput.focus();
    };
    try {
      recognition.start();
    } catch (_) {
      isRecording = false;
      micBtn.classList.remove("recording");
    }
  });
}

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
    addToHomeScreen();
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

document.getElementById("profile-btn").addEventListener("click", () => {
  addToHomeScreen();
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
document.getElementById("reward-close-btn").addEventListener("click", () => {
  document.getElementById("reward-modal").classList.add("hidden");
});

document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  state.scheduleDraft.taskId = null;
  state.delegateTaskId = null;
  state.calendarTaskId = null;
  ["schedule-modal", "delegate-modal", "calendar-modal", "reward-modal"].forEach((id) => {
    document.getElementById(id).classList.add("hidden");
  });
});

if (localStorage.getItem("korobka_theme") === "light") {
  document.body.classList.add("light");
}
syncThemeUI();

loadTasksFromStore()
  .then((tasks) => {
    state.tasks = tasks;
    render();
  })
  .catch((err) => {
    console.error(err);
    showToast("Ошибка загрузки");
  });
