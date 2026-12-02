'use strict';

// All data lives in localStorage on this device. Clearing site data erases it, hence the JSON export.
const KEY = 'babytrack:v1';
const state = JSON.parse(localStorage.getItem(KEY) || '{"name":null,"entries":[]}');
// state.timer is null (idle), {start} (running) or {start, end} (ended, awaiting review).
// It is persisted so a reload or closed tab does not lose a running session.
// Pushes to a paired device when connected (sync.js is loaded after this file).
const save = () => {
  localStorage.setItem(KEY, JSON.stringify(state));
  if (typeof Sync !== 'undefined') Sync.push();
};
// Last write wins, so the timer can be shared. Compared across devices, so clock skew can matter.
const setTimer = (timer) => { state.timer = timer; state.timerAt = Date.now(); };
const $ = (id) => document.getElementById(id);

const pad = (n) => String(n).padStart(2, '0');
const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const inputValue = (d) => `${dayKey(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
const fmtMin = (m) => `${Math.floor(m / 60)}h ${m % 60}m`;
const fmtTime = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

// Milk counts on its timestamp's day; sleep on the day it ends.
const entryDay = (e) => dayKey(new Date(e.type === 'sleep' ? e.end : e.ts));

function totalsByDay() {
  const days = {};
  for (const e of state.entries.filter((e) => !e.deleted)) {
    const d = (days[entryDay(e)] ||= { milk: 0, sleep: 0 });
    if (e.type === 'milk') d.milk += e.ml;
    else d.sleep += Math.round((e.end - e.start) / 60000);
  }
  return days;
}

function render() {
  const days = totalsByDay();
  const today = dayKey(new Date());
  const t = days[today] || { milk: 0, sleep: 0 };
  $('greeting').textContent = `Hi ${state.name}`;
  $('t-milk').textContent = t.milk;
  $('t-sleep').textContent = fmtMin(t.sleep);

  const todays = state.entries.filter((e) => !e.deleted && entryDay(e) === today)
    .sort((a, b) => (b.ts || b.end) - (a.ts || a.end));
  $('entries').replaceChildren(...todays.map((e) => row(
    e.type === 'milk' ? `${fmtTime(e.ts)} · ${e.ml} ml` : `${fmtTime(e.start)}–${fmtTime(e.end)} · ${fmtMin(Math.round((e.end - e.start) / 60000))} sleep`,
    e.id)));

  $('days').replaceChildren(...Object.keys(days).sort().reverse().map((k) => {
    const li = document.createElement('li');
    li.textContent = `${k}: ${days[k].milk} ml · ${fmtMin(days[k].sleep)}`;
    return li;
  }));
  renderTrend(days);
}

function row(text, id) {
  const li = document.createElement('li');
  const span = document.createElement('span');
  span.textContent = text;
  const del = document.createElement('button');
  del.textContent = '✕';
  del.setAttribute('aria-label', 'Delete');
  del.onclick = () => {
    // Tombstone instead of removal, otherwise a paired device would sync the entry back.
    state.entries.find((e) => e.id === id).deleted = Date.now();
    save(); render();
  };
  li.append(span, del);
  return li;
}

function renderTrend(days) {
  const metric = $('trend-metric').value;
  const n = Number($('trend-range').value);
  const pts = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(); d.setDate(d.getDate() - i);
    const t = days[dayKey(d)];
    pts.push({ label: `${d.getDate()}/${d.getMonth() + 1}`, v: t ? (metric === 'milk' ? t.milk : t.sleep / 60) : 0 });
  }
  const W = 340, H = 200, L = 34, B = 24, T = 12, R = 8;
  const max = Math.max(...pts.map((p) => p.v), 1);
  const x = (i) => L + (i + 0.5) * ((W - L - R) / n);
  const y = (v) => T + (H - T - B) * (1 - v / max);
  const bw = Math.max(2, (W - L - R) / n - 3);
  const unit = metric === 'milk' ? '' : 'h';
  let svg = `<text x="2" y="${T + 3}">${Math.round(max * 10) / 10}${unit}</text><text x="2" y="${H - B}">0</text>`;
  pts.forEach((p, i) => {
    svg += `<rect x="${x(i) - bw / 2}" y="${y(p.v)}" width="${bw}" height="${H - B - y(p.v)}" rx="2" fill="#facc15"/>`;
    if (n <= 14 || i % 5 === 0) svg += `<text x="${x(i)}" y="${H - 8}" text-anchor="middle">${p.label}</text>`;
  });
  svg += `<polyline fill="none" stroke="#ca8a04" stroke-width="2" points="${pts.map((p, i) => `${x(i)},${y(p.v)}`).join(' ')}"/>`;
  $('chart').innerHTML = svg; // built only from numbers and our own date labels
  const logged = pts.filter((p) => p.v > 0);
  const avg = logged.length ? logged.reduce((s, p) => s + p.v, 0) / logged.length : 0;
  $('trend-avg').textContent = `Average on logged days: ${Math.round(avg * 10) / 10}${metric === 'milk' ? ' ml' : ' h'}`;
}

function addEntry(entry) {
  state.entries.push({ id: crypto.randomUUID(), ...entry });
  save(); render();
}

function resetTimes() {
  const now = new Date();
  $('milk-time').value = inputValue(now);
  $('sleep-end').value = inputValue(now);
  $('sleep-start').value = inputValue(new Date(now - 3600000));
}

let tick = null;
const fmtClock = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 3600)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
};

function renderTimer() {
  const t = state.timer;
  $('timer-idle').hidden = !!t;
  $('timer-running').hidden = !t || !!t.end;
  $('timer-review').hidden = !t || !t.end;
  clearInterval(tick);
  if (t && !t.end) {
    const update = () => { $('timer-elapsed').textContent = fmtClock(Date.now() - t.start); };
    $('timer-since').textContent = `Started ${fmtTime(t.start)}`;
    update();
    tick = setInterval(update, 1000);
  }
  if (t && t.end) {
    $('review-start').value = inputValue(new Date(t.start));
    $('review-end').value = inputValue(new Date(t.end));
  }
}

function showTab(name) {
  for (const t of ['today', 'days', 'trend', 'sync']) $(`tab-${t}`).hidden = t !== name;
  document.querySelectorAll('nav button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
}

function start() {
  $('version').textContent = `Version ${APP_VERSION}`;
  $('welcome').hidden = !!state.name;
  $('app').hidden = !state.name;
  if (state.name) { resetTimes(); render(); renderTimer(); }
}

$('name-form').onsubmit = (e) => {
  e.preventDefault();
  state.name = $('name-input').value.trim();
  save(); start();
};
$('milk-form').onsubmit = (e) => {
  e.preventDefault();
  addEntry({ type: 'milk', ml: Number($('milk-ml').value), ts: new Date($('milk-time').value).getTime() });
  $('milk-ml').value = ''; resetTimes();
};
$('sleep-form').onsubmit = (e) => {
  e.preventDefault();
  const s = new Date($('sleep-start').value).getTime();
  const en = new Date($('sleep-end').value).getTime();
  if (en <= s) return alert('End must be after start.');
  addEntry({ type: 'sleep', start: s, end: en });
  resetTimes();
};
$('timer-start').onclick = () => { setTimer({ start: Date.now() }); save(); renderTimer(); };
$('timer-end').onclick = () => { setTimer({ ...state.timer, end: Date.now() }); save(); renderTimer(); };
$('timer-cancel').onclick = () => {
  if (!confirm('Cancel this sleep session? Nothing will be saved.')) return;
  setTimer(null); save(); renderTimer();
};
$('review-discard').onclick = () => {
  if (!confirm('Discard this sleep session? Nothing will be saved.')) return;
  setTimer(null); save(); renderTimer();
};
$('timer-review').onsubmit = (e) => {
  e.preventDefault();
  const s = new Date($('review-start').value).getTime();
  const en = new Date($('review-end').value).getTime();
  if (en <= s) return alert('End must be after start.');
  setTimer(null);
  addEntry({ type: 'sleep', start: s, end: en });
  renderTimer();
};
document.querySelectorAll('.quick button').forEach((b) => b.onclick = () => { $('milk-ml').value = b.dataset.ml; });
document.querySelectorAll('nav button').forEach((b) => b.onclick = () => showTab(b.dataset.tab));
$('trend-metric').onchange = $('trend-range').onchange = render;
$('export').onclick = () => {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' }));
  a.download = `babytrack-${dayKey(new Date())}.json`;
  a.click();
};

const WIPE_PHRASE = 'WIPE';
const wipeConfirmed = () => $('wipe-phrase').value.trim() === WIPE_PHRASE;
$('wipe-phrase').oninput = () => { $('wipe-button').disabled = !wipeConfirmed(); };
$('wipe-button').onclick = () => {
  if (!wipeConfirmed()) return; // the disabled flag is a convenience; this check is the guard
  // Disconnect first, otherwise a paired device's next message would write its data straight back.
  if (typeof Sync !== 'undefined') Sync.disconnect();
  localStorage.removeItem(KEY);
  location.reload();
};

start();
if ('serviceWorker' in navigator) {
  // An installed PWA is usually resumed from suspension rather than reloaded, so no navigation triggers
  // the browser's own update check. Ask for one every time the app comes back to the foreground.
  const hadController = !!navigator.serviceWorker.controller;
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    // Reload onto the new files. Skipped on first install, when there is nothing stale to replace.
    // Data is in localStorage; the cost is losing a half-typed form.
    if (!hadController || reloading) return;
    reloading = true;
    location.reload();
  });
  // updateViaCache 'none': sw.js imports version.js, and by default imported scripts may come from the HTTP
  // cache (GitHub Pages sends max-age=600), which hides a new version for up to 10 minutes.
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then((reg) => {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') reg.update();
    });
  }).catch((err) => console.warn('[SW] registration failed', err));
}
