const tg = window.Telegram?.WebApp;
if (tg) {
  tg.ready();
  tg.expand();
}

const hasCloudStorage = Boolean(tg?.CloudStorage && tg?.isVersionAtLeast?.("6.9"));
const CHUNK_SIZE = 3200;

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
};

function getLocalIsoDate(offsetDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function rolloverTasks(tasks) {
  const todayIso = getLocalIsoDate(0);
  let changed = false;
  for (const t of tasks) {
    if (t.is_done) continue;
    if (t.bucket === "today" && t.due_date && t.due_date < todayIso) {
      t.due_date = todayIso;
      changed = true;
    } else if (t.bucket === "tomorrow" && t.due_date && t.due_date <= todayIso) {
      t.bucket = "today";
      t.due_date = todayIso;
      changed = true;
    }
  }
  return changed;
}

async function loadTasksFromStore() {
  const metaRaw = await storage.get("korobka_meta");
  if (!metaRaw) {
    const todayIso = getLocalIsoDate(0);
    const now = new Date().toISOString();
    const seeded = [
      { id: 1, title: "встреча с Артуром", bucket: "inbox", due_date: null, is_done: false, created_at: now, done_at: null },
      { id: 2, title: "заказать кофе в зернах", bucket: "inbox", due_date: null, is_done: false, created_at: now, done_at: null },
      { id: 3, title: "разобрать почту и счета", bucket: "inbox", due_date: null, is_done: false, created_at: now, done_at: null },
      { id: 4, title: "созвон по проекту", bucket: "today", due_date: todayIso, is_done: false, created_at: now, done_at: null },
      { id: 5, title: "купить подарок на выходные", bucket: "week", due_date: null, is_done: false, created_at: now, done_at: null },
    ];
    await saveTasksToStore(seeded);
    return seeded;
  }
  const meta = JSON.parse(metaRaw);
  const chunks = [];
  for (let i = 0; i < meta.chunks; i++) {
    chunks.push(await storage.get(`korobka_c_${i}`));
  }
  const raw = chunks.join("");
  const tasks = raw ? JSON.parse(raw) : [];
  if (rolloverTasks(tasks)) {
    await saveTasksToStore(tasks);
  }
  return tasks;
}

async function saveTasksToStore(tasks) {
  const json = JSON.stringify(tasks);
  const count = Math.max(1, Math.ceil(json.length / CHUNK_SIZE));
  for (let i = 0; i < count; i++) {
    await storage.set(`korobka_c_${i}`, json.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE));
  }
  await storage.set("korobka_meta", JSON.stringify({ chunks: count, v: 1 }));
}

const state = {
  tab: "inbox",
  inboxView: "card", // "card" | "list"
  statsFilter: "done_today", // "done_today" | "done_total" | "inbox" | "trash"
  tasks: [],
  user: { first_name: tg?.initDataUnsafe?.user?.first_name || "Друг" },
  pendingDateTaskId: null,
  editingTaskId: null,
  deferredIds: [],
  priorityTaskId: null,
  completingId: null,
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
  tomorrow: "Завтра",
  week: "Эта неделя",
  next_week: "Следующая неделя",
  date: "На дату",
  trash: "Не надо",
};

const CHECK_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>`;

function haptic(type = "light") {
  try {
    tg?.HapticFeedback?.impactOccurred(type);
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
  state.tasks.push({
    id: nextId(),
    title: clean,
    bucket: "inbox",
    due_date: null,
    is_done: false,
    created_at: new Date().toISOString(),
    done_at: null,
  });
  await saveTasksToStore(state.tasks);
  showToast("В коробке");
  render();
}

async function triageTask(taskId, bucket, dueDate = null, allowUndo = true) {
  haptic("light");
  const task = state.tasks.find((t) => t.id === taskId);
  if (!task) return;

  const prevBucket = task.bucket;
  const prevDue = task.due_date;

  let resolvedDue = dueDate;
  if (bucket === "today") resolvedDue = getLocalIsoDate(0);
  else if (bucket === "tomorrow") resolvedDue = getLocalIsoDate(1);
  else if (bucket !== "date") resolvedDue = null;

  task.bucket = bucket;
  task.due_date = resolvedDue;
  state.deferredIds = state.deferredIds.filter((id) => id !== taskId);
  if (state.priorityTaskId === taskId) state.priorityTaskId = null;
  await saveTasksToStore(state.tasks);

  const msg =
    bucket === "trash"
      ? "Убрано в ненужное"
      : `→ ${bucket === "date" ? formatDateRu(resolvedDue) : BUCKET_LABELS[bucket]}`;

  const undoFn =
    allowUndo && prevBucket !== bucket
      ? async () => {
          task.bucket = prevBucket;
          task.due_date = prevDue;
          await saveTasksToStore(state.tasks);
          render();
        }
      : null;

  showToast(msg, undoFn);
  render();
}

function deferTask(taskId) {
  haptic("light");
  if (state.priorityTaskId === taskId) state.priorityTaskId = null;
  state.deferredIds = state.deferredIds.filter((id) => id !== taskId);
  state.deferredIds.push(taskId);
  showToast("Отложено в конец коробки");
  render();
}

async function saveTitle(taskId, newTitle) {
  const clean = newTitle.trim();
  state.editingTaskId = null;
  const task = state.tasks.find((t) => t.id === taskId);
  if (task && clean && task.title !== clean) {
    task.title = clean;
    await saveTasksToStore(state.tasks);
  }
  render();
}

async function toggleDone(taskId, fromInboxCard = false) {
  haptic("medium");
  const task = state.tasks.find((t) => t.id === taskId);
  if (!task) return;

  if (fromInboxCard && !task.is_done) {
    state.completingId = taskId;
    render();
    setTimeout(async () => {
      state.completingId = null;
      task.is_done = true;
      task.done_at = `${getLocalIsoDate(0)}T${new Date().toTimeString().slice(0, 8)}`;
      await saveTasksToStore(state.tasks);
      showToast("Выполнено", async () => {
        task.is_done = false;
        task.done_at = null;
        await saveTasksToStore(state.tasks);
        render();
      });
      render();
    }, 300);
    return;
  }

  task.is_done = !task.is_done;
  task.done_at = task.is_done ? `${getLocalIsoDate(0)}T${new Date().toTimeString().slice(0, 8)}` : null;
  await saveTasksToStore(state.tasks);
  render();
}

function addToHomeScreen() {
  haptic("light");
  if (typeof tg?.addToHomeScreen === "function") {
    tg.addToHomeScreen();
  } else {
    showToast("Нажми ⋯ сверху справа → «На экран „Домой“»");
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
  const { showSub = true, actionType = "to-inbox" } = options;
  const sub =
    task.due_date ? formatDateRu(task.due_date) : BUCKET_LABELS[task.bucket] || "";

  let actionBtn = "";
  if (actionType === "pick-inbox") {
    actionBtn = `<button class="task-row-action" data-action="pick-inbox" data-id="${task.id}">Разобрать</button>`;
  } else if (actionType === "to-inbox" && task.bucket !== "inbox") {
    actionBtn = `<button class="task-row-action" data-action="to-inbox" data-id="${task.id}">В коробку</button>`;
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
      ${actionBtn}
    </div>
  `;
}

function renderInbox() {
  const inbox = getOrderedInbox();
  if (inbox.length === 0) {
    return `
      <div class="inbox-stage">
        <div class="empty-card">
          <h2 class="empty-title">коробка пуста<span class="dot">.</span></h2>
          <p class="empty-sub">Все дела разобраны. Накидай новые мысли в строку снизу.</p>
        </div>
      </div>
    `;
  }

  const toolbar = `
    <div class="inbox-toolbar">
      <div class="mode-switch">
        <button class="mode-btn ${state.inboxView === "card" ? "active" : ""}" data-inbox-view="card">Разбор</button>
        <button class="mode-btn ${state.inboxView === "list" ? "active" : ""}" data-inbox-view="list">Список (${inbox.length})</button>
      </div>
      ${
        state.inboxView === "card" && inbox.length > 1
          ? `<button class="skip-link" data-action="defer" data-id="${inbox[0].id}">Пропустить →</button>`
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

  const current = inbox[0];
  const isEditing = state.editingTaskId === current.id;
  const isChecked = state.completingId === current.id;

  return `
    ${toolbar}
    <div class="inbox-stage">
      <div class="triage-card" id="triage-card" data-id="${current.id}">
        <div class="triage-badge">
          <div class="triage-badge-count">${inbox.length}</div>
          <div class="triage-badge-label">РАЗБИРАЕМ</div>
        </div>
        <div class="triage-meta"><span class="num">01</span>МЫСЛЬ БЕЗ ДАТЫ</div>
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
        <div class="triage-grid">
          <button class="btn btn-orange" data-triage="today" data-id="${current.id}">На сегодня</button>
          <button class="btn btn-dark" data-triage="tomorrow" data-id="${current.id}">На завтра</button>
          <button class="btn btn-dark" data-triage="week" data-id="${current.id}">На эту неделю</button>
          <button class="btn btn-cream" data-triage="date" data-id="${current.id}">На конкретный день</button>
          <button class="btn btn-trash" data-triage="trash" data-id="${current.id}">Вообще не надо</button>
        </div>
      </div>
    </div>
  `;
}

function renderHome() {
  const today = sortActiveFirst(state.tasks.filter((t) => t.bucket === "today"));
  const activeTodayCount = today.filter((t) => !t.is_done).length;
  const inboxCount = getStats().inbox_count;
  return `
    <div class="home-hero">
      <div>
        <div class="triage-meta" style="margin-bottom:4px;">В КОРОБКЕ</div>
        <div style="font-size:22px;font-weight:800;">${inboxCount} дел ждут разбора</div>
      </div>
      <div class="home-actions">
        <button class="btn btn-orange" id="go-inbox-btn">Разобрать</button>
      </div>
    </div>
    <div class="shortcut-banner">
      <span>Вынести «Коробку» на экран iPhone</span>
      <button class="btn btn-dark" id="home-screen-btn">На экран</button>
    </div>
    <div class="section-label">На сегодня (${activeTodayCount})</div>
    <div class="task-list">
      ${
        today.length
          ? today.map((t) => renderTaskRow(t, { showSub: false })).join("")
          : `<div class="empty-card" style="padding:20px;"><p class="empty-sub">На сегодня пока свободно.</p></div>`
      }
    </div>
  `;
}

function renderDay() {
  const today = sortActiveFirst(state.tasks.filter((t) => t.bucket === "today"));
  const tomorrow = sortActiveFirst(state.tasks.filter((t) => t.bucket === "tomorrow"));
  return `
    <div class="section-label">Сегодня (${today.filter((t) => !t.is_done).length})</div>
    <div class="task-list">
      ${
        today.length
          ? today.map((t) => renderTaskRow(t, { showSub: false })).join("")
          : `<div class="empty-card" style="padding:18px;"><p class="empty-sub">На сегодня дел нет.</p></div>`
      }
    </div>
    <div class="section-label" style="margin-top:20px;">Завтра (${tomorrow.filter((t) => !t.is_done).length})</div>
    <div class="task-list">
      ${
        tomorrow.length
          ? tomorrow.map((t) => renderTaskRow(t, { showSub: false })).join("")
          : `<div class="empty-card" style="padding:18px;"><p class="empty-sub">На завтра дел нет.</p></div>`
      }
    </div>
  `;
}

function renderWeek() {
  const week = sortActiveFirst(state.tasks.filter((t) => t.bucket === "week" || t.bucket === "next_week"));
  const dated = sortActiveFirst(
    state.tasks
      .filter((t) => t.bucket === "date")
      .sort((a, b) => (a.due_date || "").localeCompare(b.due_date || ""))
  );
  return `
    <div class="section-label">На этой неделе (${week.filter((t) => !t.is_done).length})</div>
    <div class="task-list">
      ${
        week.length
          ? week.map((t) => renderTaskRow(t, { showSub: false })).join("")
          : `<div class="empty-card" style="padding:18px;"><p class="empty-sub">На неделю пока ничего не вынесено.</p></div>`
      }
    </div>
    <div class="section-label" style="margin-top:20px;">По конкретным дням (${dated.filter((t) => !t.is_done).length})</div>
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
  } else if (state.statsFilter === "inbox") {
    listTitle = "В коробке";
    filtered = state.tasks.filter((t) => t.bucket === "inbox" && !t.is_done);
  } else if (state.statsFilter === "trash") {
    listTitle = "Отмечено ненужным";
    filtered = state.tasks.filter((t) => t.bucket === "trash");
  }

  return `
    <div class="stats-grid">
      <button class="stat-card clickable ${state.statsFilter === "done_today" ? "active" : ""}" data-stats-filter="done_today">
        <div class="stat-val accent">${s.done_today}</div>
        <div class="stat-label">Сделано сегодня</div>
      </button>
      <button class="stat-card clickable ${state.statsFilter === "done_total" ? "active" : ""}" data-stats-filter="done_total">
        <div class="stat-val">${s.done_total}</div>
        <div class="stat-label">Всего выполнено</div>
      </button>
      <button class="stat-card clickable ${state.statsFilter === "inbox" ? "active" : ""}" data-stats-filter="inbox">
        <div class="stat-val">${s.inbox_count}</div>
        <div class="stat-label">В коробке</div>
      </button>
      <button class="stat-card clickable ${state.statsFilter === "trash" ? "active" : ""}" data-stats-filter="trash">
        <div class="stat-val">${s.trashed_count}</div>
        <div class="stat-label">Отмечено ненужным</div>
      </button>
    </div>

    <div class="section-label" style="margin-top:18px;">${listTitle} (${filtered.length})</div>
    <div class="task-list">
      ${
        filtered.length
          ? filtered
              .slice()
              .reverse()
              .map((t) => renderTaskRow(t, { showSub: true, actionType: "to-inbox" }))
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

document.getElementById("main-content").addEventListener("click", (e) => {
  const viewBtn = e.target.closest("[data-inbox-view]");
  if (viewBtn) {
    haptic("light");
    state.inboxView = viewBtn.dataset.inboxView;
    render();
    return;
  }

  const statsBtn = e.target.closest("[data-stats-filter]");
  if (statsBtn) {
    haptic("light");
    state.statsFilter = statsBtn.dataset.statsFilter;
    render();
    return;
  }

  const triageBtn = e.target.closest("[data-triage]");
  if (triageBtn) {
    const id = Number(triageBtn.dataset.id);
    const bucket = triageBtn.dataset.triage;
    if (bucket === "date") {
      const task = state.tasks.find((t) => t.id === id);
      state.pendingDateTaskId = id;
      document.getElementById("date-modal-task").textContent = task ? task.title : "";
      const picker = document.getElementById("date-picker-input");
      picker.value = getLocalIsoDate(0);
      document.getElementById("date-modal").classList.remove("hidden");
      return;
    }
    triageTask(id, bucket);
    return;
  }

  const actionBtn = e.target.closest("[data-action]");
  if (actionBtn) {
    const id = Number(actionBtn.dataset.id);
    const act = actionBtn.dataset.action;
    if (act === "toggle") toggleDone(id, false);
    if (act === "toggle-card") toggleDone(id, true);
    if (act === "to-inbox") triageTask(id, "inbox");
    if (act === "defer") deferTask(id);
    if (act === "pick-inbox") {
      state.priorityTaskId = id;
      state.inboxView = "card";
      render();
    }
    if (act === "edit-title") {
      state.editingTaskId = id;
      render();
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
});

document.querySelector(".bottom-nav").addEventListener("click", (e) => {
  const btn = e.target.closest(".nav-item");
  if (!btn) return;
  haptic("light");
  state.editingTaskId = null;
  state.tab = btn.dataset.tab;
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

document.getElementById("date-cancel-btn").addEventListener("click", () => {
  state.pendingDateTaskId = null;
  document.getElementById("date-modal").classList.add("hidden");
});

document.getElementById("date-confirm-btn").addEventListener("click", async () => {
  const dateVal = document.getElementById("date-picker-input").value;
  if (!dateVal || !state.pendingDateTaskId) return;
  const id = state.pendingDateTaskId;
  state.pendingDateTaskId = null;
  document.getElementById("date-modal").classList.add("hidden");
  await triageTask(id, "date", dateVal);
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
