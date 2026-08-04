'use strict';

// ---------- constants ----------
const TIER_COLORS = { A: '#e74c3c', B: '#f39c12', C: '#3498db' };
const STAGES = {
  new:     { label: 'Новый',      color: null },      // marker keeps tier color
  visited: { label: 'Посещён',    color: '#95a5a6' },
  contact: { label: 'Контакт',    color: '#9b59b6' },
  talks:   { label: 'Переговоры', color: '#f1c40f' },
  client:  { label: 'Клиент',     color: '#2ecc71' },
  lost:    { label: 'Отказ',      color: '#34495e' },
};
const $ = (sel) => document.querySelector(sel);

// ---------- auth + api ----------
let TOKEN = localStorage.getItem('gopay-leads-token') || '';

async function api(path, opts = {}) {
  opts.headers = Object.assign({ Authorization: 'Bearer ' + TOKEN }, opts.headers);
  const res = await fetch('/api' + path, opts);
  if (res.status === 401) { showLogin(); throw new Error('unauthorized'); }
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'HTTP ' + res.status);
  return res.json();
}

function showLogin() { $('#login').classList.remove('hidden'); }

$('#login-btn').onclick = async () => {
  TOKEN = $('#login-token').value.trim();
  try {
    await api('/state');
    localStorage.setItem('gopay-leads-token', TOKEN);
    location.reload();
  } catch (e) {
    $('#login-err').textContent = 'Неверный токен';
  }
};
$('#btn-logout').onclick = () => { localStorage.removeItem('gopay-leads-token'); location.reload(); };

// ---------- data ----------
let allData = [];            // base + custom leads
let states = {};             // lead_id -> {stage, contacts, note, updated_at}
let myLocation = null;

const stateOf = (id) => states[id] || { stage: 'new', contacts: [], note: '' };
const stageOf = (id) => stateOf(id).stage;

// offline-tolerant save: replay queue in localStorage, flushed on regain
// ponytail: state PUTs only (small, idempotent); recordings get a manual retry button instead
const QKEY = 'gopay-leads-putq';
async function saveState(id, patch) {
  const s = Object.assign({}, stateOf(id), patch);
  states[id] = s;
  try {
    await api('/leads/' + encodeURIComponent(id) + '/state', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch),
    });
  } catch (e) {
    if (e.message === 'unauthorized') return;
    const q = JSON.parse(localStorage.getItem(QKEY) || '[]');
    q.push({ id, patch });
    localStorage.setItem(QKEY, JSON.stringify(q));
    toast('Нет сети — сохраню позже');
  }
}
async function flushQueue() {
  const q = JSON.parse(localStorage.getItem(QKEY) || '[]');
  if (!q.length) return;
  localStorage.removeItem(QKEY);
  for (const item of q) await saveState(item.id, item.patch);
  toast('Отложенные изменения сохранены');
}
window.addEventListener('online', flushQueue);

// ---------- map ----------
const map = L.map('map', { zoomControl: false }).setView([42.875, 74.59], 13);
L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { attribution: '© OpenStreetMap', maxZoom: 19 }).addTo(map);
const cluster = L.markerClusterGroup({ maxClusterRadius: 40, spiderfyOnMaxZoom: true });
map.addLayer(cluster);
let myMarker = null, myCircle = null;

function markerColor(d) {
  return STAGES[stageOf(d.id)].color || TIER_COLORS[d.tier] || '#3498db';
}

function updateMap() {
  cluster.clearLayers();
  const visible = getFiltered();
  for (const d of visible) {
    const mk = L.circleMarker([d.lat, d.lon], {
      radius: 8, color: '#fff', weight: 1.5, fillColor: markerColor(d), fillOpacity: 0.92,
    });
    mk.on('click', () => openCard(d.id));
    cluster.addLayer(mk);
  }
  renderSummary(visible);
  if (!$('#listview').classList.contains('hidden')) renderList();
}

function renderSummary(visible) {
  const el = $('#summary');
  if (!visible.length) {                      // never leave a blank map without a way out
    el.innerHTML = 'Под фильтры ничего не подходит · <b style="color:#16a34a">сбросить</b>';
    el.onclick = resetFilters;
    return;
  }
  el.onclick = () => { openPanel('listview'); renderList(); };
  const counts = {};
  for (const d of visible) counts[stageOf(d.id)] = (counts[stageOf(d.id)] || 0) + 1;
  const parts = Object.entries(STAGES)
    .filter(([k]) => counts[k])
    .map(([k, s]) => `${s.label}: ${counts[k]}`);
  el.textContent = `${visible.length} объектов · ` + (parts.join(' · ') || '');
}

// ---------- filters ----------
const filters = {
  tiers: new Set(['A', 'B', 'C']),
  stages: new Set(Object.keys(STAGES)),
  cats: new Set(),
  q: '',
};

function getFiltered() {
  const q = filters.q.toLowerCase().trim();
  return allData.filter((d) =>
    filters.tiers.has(d.tier) &&
    filters.stages.has(stageOf(d.id)) &&
    filters.cats.has(d.cat) &&
    (!q || (d.name + ' ' + (d.addr || '') + ' ' + (d.org || '')).toLowerCase().includes(q))
  );
}

// Every filter starts on, so a plain toggle made tapping "Tier A" HIDE tier A — the opposite
// of what you mean when you tap it. Tapping while everything is on isolates instead, and the
// last one can't be switched off into a blank map.
function toggleFilter(set, key, all) {
  if (set.size === all.length) { set.clear(); set.add(key); }
  else if (!set.has(key)) set.add(key);
  else { set.delete(key); if (!set.size) all.forEach((k) => set.add(k)); }
}

function chip(label, color, on, cb) {
  const b = document.createElement('button');
  b.className = 'chip' + (on ? ' on' : '');
  b.style.color = on ? color : '';
  b.innerHTML = `<span>${label}</span>`;
  b.onclick = () => { cb(b); };
  return b;
}

function renderFilters() {
  const TIERS = ['A', 'B', 'C'];
  const ft = $('#f-tiers'); ft.innerHTML = '';
  for (const t of TIERS) {
    ft.append(chip('Tier ' + t, TIER_COLORS[t], filters.tiers.has(t), () => {
      toggleFilter(filters.tiers, t, TIERS);
      renderFilters(); updateMap();
    }));
  }
  const stageKeys = Object.keys(STAGES);
  const fs = $('#f-stages'); fs.innerHTML = '';
  for (const [k, s] of Object.entries(STAGES)) {
    fs.append(chip(s.label, s.color || '#556', filters.stages.has(k), () => {
      toggleFilter(filters.stages, k, stageKeys);
      renderFilters(); updateMap();
    }));
  }
  const fc = $('#f-cats'); fc.innerHTML = '';
  const cats = [...new Set(allData.map((d) => d.cat))].sort((a, b) => a.localeCompare(b, 'ru'));
  $('#f-cats-count').textContent = `${filters.cats.size}/${cats.length}`;
  for (const c of cats) {
    const b = chip(c, '#16a34a', filters.cats.has(c), () => {
      toggleFilter(filters.cats, c, cats);
      renderFilters(); updateMap();
    });
    b.style.margin = '3px';
    fc.append(b);
  }
}

function resetFilters() {
  filters.tiers = new Set(['A', 'B', 'C']);
  filters.stages = new Set(Object.keys(STAGES));
  filters.cats = new Set(allData.map((d) => d.cat));
  filters.q = '';
  $('#search').value = '';
  renderFilters(); updateMap();
}
$('#cats-all').onclick = () => { allData.forEach((d) => filters.cats.add(d.cat)); renderFilters(); updateMap(); };
$('#cats-none').onclick = () => { filters.cats.clear(); renderFilters(); updateMap(); };
$('#search').oninput = (e) => { filters.q = e.target.value; updateMap(); };

// ---------- geo ----------
function distMeters(aLat, aLon, bLat, bLon) {
  const R = 6371000, toRad = Math.PI / 180;
  const dLat = (bLat - aLat) * toRad, dLon = (bLon - aLon) * toRad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * toRad) * Math.cos(bLat * toRad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
const distOf = (d) => (myLocation ? distMeters(myLocation.lat, myLocation.lon, d.lat, d.lon) : null);
const fmtDist = (m) => (m == null ? '' : m < 1000 ? Math.round(m) + ' м' : (m / 1000).toFixed(1) + ' км');

function locate(cb) {
  if (!navigator.geolocation) return toast('Геолокация недоступна');
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      myLocation = { lat: pos.coords.latitude, lon: pos.coords.longitude };
      if (myMarker) { myMarker.remove(); myCircle.remove(); }
      myMarker = L.circleMarker([myLocation.lat, myLocation.lon], { radius: 7, color: '#fff', weight: 2, fillColor: '#1d4ed8', fillOpacity: 1 }).addTo(map);
      myCircle = L.circle([myLocation.lat, myLocation.lon], { radius: pos.coords.accuracy, weight: 1, opacity: 0.3, fillOpacity: 0.08 }).addTo(map);
      cb && cb();
    },
    () => toast('Не удалось определить местоположение'),
    { enableHighAccuracy: true, timeout: 10000 }
  );
}
$('#fab-locate').onclick = () => locate(() => map.setView([myLocation.lat, myLocation.lon], 16));

// ---------- panels ----------
function openPanel(id) { $('#' + id).classList.remove('hidden'); }
function closePanel(id) { $('#' + id).classList.add('hidden'); }

// Drag a sheet or panel down to dismiss. Content scrolls as usual until it sits at the top —
// only then does a downward pull start the dismiss, so scrolling and closing never fight.
// Touch only: on desktop these are side panels with a close button.
function enableSwipeDismiss(el, scroller, close) {
  let y0 = 0, dy = 0, height = 0, active = false, moved = false;
  const shift = (px) => { el.style.transform = px ? `translateY(${px}px)` : ''; };

  el.addEventListener('touchstart', (e) => {
    active = false;
    if (e.touches.length !== 1) return;
    if (scroller && scroller.contains(e.target) && scroller.scrollTop > 0) return;
    active = true; moved = false; dy = 0;
    y0 = e.touches[0].clientY;
    height = el.getBoundingClientRect().height;
    el.style.transition = 'none';
  }, { passive: true });

  el.addEventListener('touchmove', (e) => {
    if (!active) return;
    dy = e.touches[0].clientY - y0;
    if (dy <= 0) { if (!moved) active = false; return; }   // upward — let the content scroll
    if (!moved && dy < 8) return;                          // below this a tap is still a tap
    moved = true;
    if (e.cancelable) e.preventDefault();
    shift(dy);
  }, { passive: false });

  const release = () => {
    if (!active) return;
    active = false;
    el.style.transition = 'transform .2s ease-out';
    if (moved && dy > Math.min(height * 0.3, 140)) {
      shift(height);
      setTimeout(() => { close(); shift(0); }, 180);
    } else shift(0);
  };
  el.addEventListener('touchend', release);
  el.addEventListener('touchcancel', release);
}

for (const [id, sel] of [['card', '#card-body'], ['addlead', '#addlead .panel-body'],
                         ['drawer', '#drawer .panel-body'], ['listview', '#list-body']]) {
  enableSwipeDismiss($('#' + id), $(sel), () => closePanel(id));
}
document.addEventListener('click', (e) => {
  const c = e.target.closest('[data-close]');
  if (c) closePanel(c.dataset.close);
});
$('#btn-filters').onclick = () => openPanel('drawer');
$('#btn-list').onclick = () => { openPanel('listview'); renderList(); };

// ---------- list view ----------
let listMode = 'nearest';
document.querySelectorAll('[data-lmode]').forEach((b) => {
  b.onclick = () => {
    listMode = b.dataset.lmode;
    document.querySelectorAll('[data-lmode]').forEach((x) => x.classList.toggle('on', x === b));
    if (listMode === 'nearest' && !myLocation) { locate(renderList); return; }
    renderList();
  };
});

function renderList() {
  const body = $('#list-body');
  let data = getFiltered();
  if (listMode === 'nearest') {
    if (!myLocation) { body.innerHTML = '<p class="muted">Определяю местоположение…</p>'; locate(renderList); return; }
    data = data.map((d) => [distOf(d), d]).sort((a, b) => a[0] - b[0]).slice(0, 60).map((x) => x[1]);
  } else {
    data = data.slice().sort((a, b) => a.name.localeCompare(b.name, 'ru')).slice(0, 400);
  }
  body.innerHTML = '';
  for (const d of data) {
    const li = document.createElement('div');
    li.className = 'lead-li';
    li.innerHTML = `<span class="dot" style="background:${markerColor(d)}"></span>
      <span><span class="nm">${esc(d.name)}</span><br><span class="muted">${esc(d.cat)} · ${esc(d.addr || '')}</span></span>
      <span class="dist">${fmtDist(distOf(d))}</span>`;
    li.onclick = () => { closePanel('listview'); map.setView([d.lat, d.lon], 17); openCard(d.id); };
    body.append(li);
  }
  if (!data.length) body.innerHTML = '<p class="muted">Пусто — проверь фильтры.</p>';
}

// ---------- lead card ----------
const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const phoneHref = (p) => 'tel:' + String(p).replace(/[^+\d]/g, '');
const waHref = (p) => 'https://wa.me/' + String(p).replace(/[^\d]/g, '');
let currentId = null;

function openCard(id) {
  currentId = id;
  const d = allData.find((x) => x.id === id);
  if (!d) return;
  const s = stateOf(id);
  const body = $('#card-body');
  body.innerHTML = `
    <button class="iconbtn close card-close" data-close="card">✕</button>
    <div class="lead-title">${esc(d.name)}</div>
    <div class="muted">
      <span class="badge" style="background:${TIER_COLORS[d.tier]}">${d.tier}</span>
      ${esc(d.cat)} · ${esc(d.addr || '')} ${myLocation ? '· ' + fmtDist(distOf(d)) : ''}
    </div>
    <div class="actions">
      ${d.phone ? `<a href="${phoneHref(d.phone)}">📞 Позвонить</a>` : ''}
      ${d.wa ? `<a class="wa" href="${waHref(d.wa)}" target="_blank">💬 WhatsApp</a>` : ''}
      ${d.link ? `<a href="${esc(d.link)}" target="_blank">2ГИС</a>` : ''}
      ${d.ig ? `<a href="${esc(d.ig)}" target="_blank">IG</a>` : ''}
    </div>
    <div class="stages" id="stage-row"></div>
    <button id="rec-btn">🎙 Записать разговор</button>
    <div id="rec-status"></div>
    <div id="contacts-block"></div>
    <textarea id="note" rows="2" placeholder="Заметка…">${esc(s.note)}</textarea>
    <div class="timeline" id="timeline"><p class="muted">История загружается…</p></div>`;
  openPanel('card');

  renderStageRow();
  renderContacts();
  $('#note').onblur = () => {
    const v = $('#note').value;
    if (v !== stateOf(id).note) saveState(id, { note: v });
  };
  bindRecorder(id);
  loadTimeline(id);
}

function renderStageRow() {
  const row = $('#stage-row');
  if (!row) return;
  row.innerHTML = '';
  const cur = stageOf(currentId);
  for (const [k, s] of Object.entries(STAGES)) {
    const b = document.createElement('button');
    b.textContent = s.label;
    if (k === cur) { b.classList.add('on'); b.style.background = s.color || '#556'; }
    b.onclick = () => { saveState(currentId, { stage: k }); renderStageRow(); updateMap(); };
    row.append(b);
  }
}

function renderContacts() {
  const el = $('#contacts-block');
  if (!el) return;
  const s = stateOf(currentId);
  el.innerHTML = (s.contacts || [])
    .map((c, i) => `<div class="contact-row">
        <span class="who"><b>${esc(c.name)}</b> <span class="muted">${esc(c.role || '')}</span></span>
        ${c.phone ? `<a href="${phoneHref(c.phone)}">📞</a><a href="${waHref(c.phone)}">💬</a>` : ''}
        <button class="iconbtn close" data-delc="${i}">✕</button>
      </div>`)
    .join('') +
    `<button class="chip" id="add-contact" style="margin-top:8px">+ контакт</button>
     <div id="contact-form" class="hidden">
       <input id="c-name" placeholder="Имя *"><div class="row2">
       <input id="c-role" placeholder="Роль (владелец, админ…)"><input id="c-phone" placeholder="Телефон" inputmode="tel"></div>
       <button class="primary" id="c-save">Добавить</button>
     </div>`;
  el.querySelectorAll('[data-delc]').forEach((b) => {
    b.onclick = () => {
      const contacts = stateOf(currentId).contacts.slice();
      contacts.splice(+b.dataset.delc, 1);
      saveState(currentId, { contacts });
      renderContacts();
    };
  });
  el.querySelector('#add-contact').onclick = () => el.querySelector('#contact-form').classList.toggle('hidden');
  el.querySelector('#c-save').onclick = () => {
    const name = el.querySelector('#c-name').value.trim();
    if (!name) return;
    const contacts = (stateOf(currentId).contacts || []).concat([{
      name, role: el.querySelector('#c-role').value.trim(), phone: el.querySelector('#c-phone').value.trim(),
    }]);
    saveState(currentId, { contacts });
    api('/leads/' + encodeURIComponent(currentId) + '/events', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'contact', name }),
    }).catch(() => {});
    renderContacts();
  };
}

// ---------- timeline ----------
const fmtTs = (ts) => new Date(ts).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

async function loadTimeline(id) {
  try {
    const { events } = await api('/leads/' + encodeURIComponent(id) + '/events');
    renderTimeline(events);
  } catch (e) {
    if ($('#timeline')) $('#timeline').innerHTML = '<p class="muted">История недоступна (нет сети)</p>';
  }
}

function renderTimeline(events) {
  const el = $('#timeline');
  if (!el) return;
  if (!events.length) { el.innerHTML = '<p class="muted">Истории пока нет</p>'; return; }
  el.innerHTML = '<hr><b>История</b>' + events.map((ev) => {
    let inner = '';
    if (ev.type === 'stage') inner = `Стадия: ${STAGES[ev.from]?.label || ev.from} → <b>${STAGES[ev.to]?.label || ev.to}</b>`;
    else if (ev.type === 'contact') inner = `Добавлен контакт: <b>${esc(ev.name)}</b>`;
    else if (ev.type === 'created') inner = 'Объект добавлен вручную';
    else if (ev.type === 'note') inner = esc(ev.text);
    else if (ev.type === 'recording') inner = recHtml(ev);
    else inner = esc(ev.type);
    return `<div class="tl-item"><time>${fmtTs(ev.ts)}</time>${inner}</div>`;
  }).join('');
  el.querySelectorAll('.apply-stage').forEach((b) => {
    b.onclick = () => {
      saveState(currentId, { stage: b.dataset.stage });
      renderStageRow(); updateMap();
      b.remove();
      toast('Стадия: ' + STAGES[b.dataset.stage].label);
    };
  });
}

function recHtml(ev) {
  if (ev.processing) return `<div class="tl-rec">🎙 <b>Запись</b> — 🧠 расшифровка идёт…</div>`;
  const kp = (ev.key_points || []).map((p) => `<li>${esc(p)}</li>`).join('');
  const cts = (ev.contacts || []).filter((c) => c.name).map((c) => `${esc(c.name)} ${esc(c.role || '')} ${esc(c.phone || '')}`).join(', ');
  const stageBtn = ev.suggested_stage && ev.suggested_stage !== stageOf(currentId)
    ? `<button class="apply-stage" data-stage="${ev.suggested_stage}">→ ${STAGES[ev.suggested_stage].label}</button>` : '';
  return `<div class="tl-rec">🎙 <b>Запись</b> ${ev.size ? '(' + Math.round(ev.size / 1024) + ' КБ)' : ''}
    <div>${esc(ev.summary || '')}</div>
    ${kp ? `<ul>${kp}</ul>` : ''}
    ${cts ? `<div class="muted">Контакты: ${cts}</div>` : ''}
    ${ev.next_step ? `<div>➡️ ${esc(ev.next_step)}</div>` : ''}
    ${stageBtn}
    ${ev.transcript ? `<details><summary class="muted">Транскрипт</summary><p>${esc(ev.transcript)}</p></details>` : ''}
    ${ev.r2_key ? `<audio controls preload="none" src="/api/recordings/${encodeURIComponent(ev.r2_key)}?t=${encodeURIComponent(TOKEN)}"></audio>` : ''}
  </div>`;
}

// ---------- recording ----------
let recorder = null, recChunks = [], recTimer = null, wakeLock = null;

function bindRecorder(leadId) {
  const btn = $('#rec-btn');
  btn.onclick = async () => {
    if (recorder && recorder.state === 'recording') { recorder.stop(); return; }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus'
        : MediaRecorder.isTypeSupported('audio/mp4') ? 'audio/mp4' : '';
      recorder = new MediaRecorder(stream, mime ? { mimeType: mime, audioBitsPerSecond: 48000 } : undefined);
      recChunks = [];
      recorder.ondataavailable = (e) => e.data.size && recChunks.push(e.data);
      recorder.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        clearInterval(recTimer);
        wakeLock?.release().catch(() => {}); wakeLock = null;
        btn.classList.remove('recording');
        btn.textContent = '🎙 Записать разговор';
        uploadRecording(leadId, new Blob(recChunks, { type: recorder.mimeType || 'audio/mp4' }));
      };
      recorder.start(1000);
      // ponytail: screen must stay on — iOS Safari suspends MediaRecorder when locked
      try { wakeLock = await navigator.wakeLock?.request('screen'); } catch (e) {}
      const t0 = Date.now();
      btn.classList.add('recording');
      recTimer = setInterval(() => {
        const s = Math.floor((Date.now() - t0) / 1000);
        btn.textContent = `⏹ Стоп · ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')} (экран не гасить)`;
      }, 500);
    } catch (e) {
      toast('Нет доступа к микрофону');
    }
  };
}

async function uploadRecording(leadId, blob, isRetry) {
  const status = $('#rec-status');
  if (status) status.innerHTML = '<p class="muted">⏳ Загружаю запись…</p>';
  try {
    const res = await fetch('/api/leads/' + encodeURIComponent(leadId) + '/recordings', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': blob.type || 'audio/mp4' },
      body: blob,
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const { event } = await res.json();
    if (status) status.innerHTML = '<p class="muted">🧠 Расшифровка идёт — можно закрыть карточку</p>';
    toast('Запись сохранена, расшифровываю');
    if (currentId === leadId) loadTimeline(leadId);
    pollTranscript(leadId, event.id);
  } catch (e) {
    if (status) {
      status.innerHTML = '<p class="muted">⚠️ Не удалось загрузить запись. </p>';
      const b = document.createElement('button');
      b.className = 'chip';
      b.textContent = 'Повторить загрузку';
      b.onclick = () => uploadRecording(leadId, blob, true);
      status.append(b);
    }
  }
}

async function pollTranscript(leadId, eventId) {
  for (let i = 0; i < 40; i++) {                    // ~5 min at 8s
    await new Promise((r) => setTimeout(r, 8000));
    try {
      const { events } = await api('/leads/' + encodeURIComponent(leadId) + '/events');
      const ev = events.find((e) => e.id === eventId);
      if (!ev || ev.processing) continue;
      if (currentId === leadId) { renderTimeline(events); $('#rec-status').innerHTML = ''; }
      toast('Расшифровка готова: ' + (allData.find((d) => d.id === leadId)?.name || ''));
      return;
    } catch (e) { /* offline — keep polling */ }
  }
}

// ---------- add lead ----------
let addMarker = null;
$('#fab-add').onclick = () => {
  const open = () => {
    const at = myLocation || map.getCenter() && { lat: map.getCenter().lat, lon: map.getCenter().lng };
    if (addMarker) addMarker.remove();
    addMarker = L.marker([at.lat, at.lon], { draggable: true }).addTo(map);
    map.setView([at.lat, at.lon], 17);
    const cats = [...new Set(allData.map((d) => d.cat))].sort((a, b) => a.localeCompare(b, 'ru'));
    $('#al-cat').innerHTML = cats.map((c) => `<option>${esc(c)}</option>`).join('') + '<option value="другое">другое</option>';
    openPanel('addlead');
  };
  myLocation ? open() : locate(open);
};

$('#al-save').onclick = async () => {
  const name = $('#al-name').value.trim();
  if (!name) return toast('Нужно название');
  const pos = addMarker.getLatLng();
  $('#al-save').disabled = true;
  try {
    const { lead } = await api('/leads', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name, cat: $('#al-cat').value, tier: $('#al-tier').value,
        lat: pos.lat, lon: pos.lng, addr: $('#al-addr').value.trim(),
        phone: $('#al-phone').value.trim(), wa: $('#al-wa').value.trim(),
      }),
    });
    allData.push(lead);
    filters.cats.add(lead.cat);
    addMarker.remove(); addMarker = null;
    ['al-name', 'al-addr', 'al-phone', 'al-wa'].forEach((i) => ($('#' + i).value = ''));
    closePanel('addlead');
    updateMap();
    openCard(lead.id);
  } catch (e) {
    toast('Ошибка: ' + e.message);
  } finally {
    $('#al-save').disabled = false;
  }
};

// ---------- import old localStorage export ----------
$('#btn-import').onclick = () => $('#import-file').click();
$('#import-file').onchange = async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const payload = JSON.parse(await file.text());
    const old = payload.states || payload;
    // old keys: 2gis link URL, or "lat|lon|name|addr" for linkless rows
    const byLink = {}, byCombo = {};
    for (const d of allData) {
      if (d.link) byLink[d.link] = d.id;
      byCombo[[d.lat, d.lon, d.name, d.addr].join('|')] = d.id;
    }
    const mapped = {};
    let missed = 0;
    for (const [k, v] of Object.entries(old)) {
      const id = byLink[k] || byCombo[k];
      if (!id) { missed++; continue; }
      mapped[id] = { stage: v.visited ? 'visited' : 'new', note: v.comment || '', updatedAt: v.updatedAt };
    }
    const { imported } = await api('/import', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ states: mapped }),
    });
    toast(`Импортировано: ${imported}${missed ? ', не найдено: ' + missed : ''}`);
    await loadState();
    updateMap();
  } catch (err) {
    toast('Ошибка импорта: ' + err.message);
  }
  e.target.value = '';
};

// ---------- export csv ----------
$('#btn-export').onclick = () => {
  const cell = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  const rows = [['tier', 'category', 'name', 'address', 'phone', 'whatsapp', 'stage', 'note', 'contacts', '2gis']];
  for (const d of allData) {
    const s = stateOf(d.id);
    rows.push([d.tier, d.cat, d.name, d.addr, d.phone, d.wa, STAGES[s.stage].label, s.note,
      (s.contacts || []).map((c) => `${c.name} ${c.role || ''} ${c.phone || ''}`).join('; '), d.link]);
  }
  const blob = new Blob([rows.map((r) => r.map(cell).join(',')).join('\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'gopay-leads.csv';
  a.click();
  URL.revokeObjectURL(a.href);
};

// ---------- toast ----------
let toastTimer = null;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), 3000);
}

// ---------- boot ----------
async function loadState() {
  const { states: st, custom } = await api('/state');
  states = st;
  const baseIds = new Set(allData.filter((d) => !d.manual).map((d) => d.id));
  allData = allData.filter((d) => !d.manual).concat(custom.filter((c) => !baseIds.has(c.id)));
}

(async function boot() {
  const base = await (await fetch('leads.json')).json();
  allData = base;
  try {
    await loadState();
  } catch (e) {
    if (e.message !== 'unauthorized') toast('Сервер недоступен — только просмотр');
  }
  for (const d of allData) filters.cats.add(d.cat);
  renderFilters();
  updateMap();
  locate(() => updateMap());
  flushQueue();
})();
