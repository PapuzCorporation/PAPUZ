/* PAPUZ — клиент */
import * as K from './crypto.js?v=273';
import * as M from './media.js?v=260';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const state = {
  me: null,
  stats: null,
  priv: null,             // CryptoKey (ECDH P-256, extractable)
  chatKeys: new Map(),    // chatId -> CryptoKey
  chatKeyPromises: new Map(), // chatId -> Promise<CryptoKey|null>
  plain: new Map(),       // messageId -> расшифрованный текст
  preview: new Map(),     // chatId -> текст последнего сообщения
  blobs: new Map(),       // mediaId -> objectURL
  rawBlobs: new Map(),    // mediaId -> Blob (нужен для MediaSource)
  members: new Map(),     // chatId -> участники группы
  chats: [],
  activeId: null,
  peers: new Map(),
  presenceSnapshot: new Map(), // userId -> последний известный статус
  peerSheetId: null,
  peerSheetUser: null,    // профиль участника, открытый из списка группы
  route: null,            // внешняя ссылка /ник: профиль или канал
  messages: new Map(),
  notify: null,           // привязка Telegram и общие настройки уведомлений
  notifyCode: null,       // выданный одноразовый код, пока бот не привязан
  notifyPoll: null,
  ws: null,
  wsRetry: 0,
  typingTimers: new Map(),
};

/* --------------------------------------------------------- быстрый старт */

const ASSET_V = '273';
const BOOT_CACHE_KEY = 'papuz-boot-v1';
const LAST_CHAT_KEY = 'papuz-last-chat-v1';

function readBootCache() {
  try {
    const raw = localStorage.getItem(BOOT_CACHE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}
function writeBootCache(data) {
  if (!data?.user?.id) return;
  try {
    localStorage.setItem(BOOT_CACHE_KEY, JSON.stringify({
      uid: data.user.id,
      user: data.user,
      stats: data.stats || null,
      storage: data.storage || null,
      chats: Array.isArray(data.chats) ? data.chats.slice(0, 60) : [],
      notifications: data.notifications || null,
      stickers: data.stickers || null,
      snow: data.snow || null,
      at: Date.now(),
    }));
  } catch {}
}
function clearBootCache() {
  try {
    localStorage.removeItem(BOOT_CACHE_KEY);
    localStorage.removeItem(LAST_CHAT_KEY);
  } catch {}
}
function readLastChatId() {
  try {
    const n = Number(localStorage.getItem(LAST_CHAT_KEY) || 0);
    return Number.isInteger(n) && n > 0 ? n : 0;
  } catch { return 0; }
}
function saveLastChatId(chatId) {
  try { localStorage.setItem(LAST_CHAT_KEY, String(chatId)); } catch {}
}

const initialBootCache = readBootCache();
const initialLastChatId = readLastChatId();
const initialBootFetch = fetch(
  initialLastChatId ? `/api/boot?chat=${initialLastChatId}` : '/api/boot',
  { credentials: 'same-origin', cache: 'no-store' },
).then((r) => (r.ok ? r.json() : null)).catch(() => null);

/* ------------------------------------------------------------- утилиты */

function toast(text, ms = 2600) {
  const el = $('#toast');
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove('show'), ms);
}

async function api(path, opts = {}) {
  const { skipAuthRedirect = false, ...rest } = opts;
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: rest.body && !(rest.body instanceof Blob) ? { 'content-type': 'application/json' } : {},
    ...rest,
  });
  if (res.status === 401) {
    const uid = state.me?.id;
    state.me = null;
    if (uid) clearPrivLocal(uid);
    clearBootCache();
    if (!skipAuthRedirect) showAuth();
    const err = new Error('unauthorized');
    const left = res.headers.get('x-attempts-remaining');
    if (left !== null) err.remaining = Number(left);
    throw err;
  }
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
  const remaining = res.headers.get('x-attempts-remaining');
  if (!res.ok) {
    const err = new Error(data?.error || 'Ошибка сети');
    err.status = res.status;
    if (remaining !== null) err.remaining = Number(remaining);
    throw err;
  }
  return data;
}

const pad = (n) => (n < 10 ? '0' + n : String(n));
function hhmm(ts) {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
const MONTHS_RU = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
let _dayToday = 0;
let _dayYest = 0;
let _dayNext = 0;
function dayLabel(ts) {
  const n = Date.now();
  if (n >= _dayNext) {
    const t = new Date(n);
    t.setHours(0, 0, 0, 0);
    _dayToday = t.getTime();
    _dayYest = _dayToday - 864e5;
    _dayNext = _dayToday + 864e5;
  }
  if (ts >= _dayToday && ts < _dayNext) return 'Сегодня';
  if (ts >= _dayYest && ts < _dayToday) return 'Вчера';
  const d = new Date(ts);
  return `${d.getDate()} ${MONTHS_RU[d.getMonth()]}`;
}
function regDate(ts) {
  const d = new Date(Number(ts));
  if (!Number.isFinite(d.getTime()) || d.getTime() <= 0) return '';
  return `${d.getDate()} ${MONTHS_RU[d.getMonth()]} ${d.getFullYear()}`;
}
function relTime(ts) {
  const diff = Date.now() - ts;
  if (diff < 60e3) return 'только что';
  if (diff < 3600e3) return `${Math.floor(diff / 60e3)} мин назад`;
  if (diff < 864e5) return `${Math.floor(diff / 3600e3)} ч назад`;
  return new Date(ts).toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' });
}
function avatarEl(node, user, sizeClass = 'av-sm') {
  const ch = (user?.displayName || user?.username || '?').trim()[0] || '?';
  const key = `u|${sizeClass}|${user?.avatar || ''}|${user?.avatar ? '' : ch}`;
  if (node.dataset.avKey === key && node.firstChild) return;
  node.dataset.avKey = key;
  node.className = `av ${sizeClass}`;
  if (user?.avatar) {
    const img = document.createElement('img');
    img.src = user.avatar;
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    node.replaceChildren(img);
  } else {
    const span = document.createElement('span');
    span.className = 'av-fallback';
    span.textContent = ch;
    node.replaceChildren(span);
  }
}
function plural(n, one, few, many) {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return few;
  return many;
}

function initials(name) {
  const parts = String(name || '').trim().split(/\s+/).slice(0, 2);
  return parts.map((p) => p[0] || '').join('') || '#';
}

function groupAvatar(node, chat, sizeClass = 'av-md') {
  const init = initials(chat?.title);
  const key = `g|${sizeClass}|${chat?.avatar || ''}|${chat?.avatar ? '' : init}`;
  if (node.dataset.avKey === key && node.firstChild) return;
  node.dataset.avKey = key;
  node.className = `av grp ${sizeClass}`;
  if (chat?.avatar) {
    const img = document.createElement('img');
    img.src = chat.avatar;
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    node.replaceChildren(img);
  } else {
    const span = document.createElement('span');
    span.className = 'av-fallback';
    span.textContent = init;
    node.replaceChildren(span);
  }
}

function peerStatusText(peer) {
  if (!peer) return 'не в сети';
  if (peer.online) return 'в сети';
  return peer.lastSeen ? `был(а) ${relTime(peer.lastSeen)}` : 'не в сети';
}

function applyPresence(peer, data) {
  peer.online = !!data.online;
  if (!data.online) peer.lastSeen = Number(data.lastSeen) || 0;
}

/* снимок presence может прийти раньше, чем загрузятся чаты: запоминаем его */
function rememberPresence(userId, data) {
  if (!Number.isInteger(userId)) return;
  const prev = state.presenceSnapshot.get(userId);
  state.presenceSnapshot.set(userId, {
    online: !!data.online,
    lastSeen: Number(data.lastSeen) || prev?.lastSeen || 0,
  });
}

/* накладываем запомненный presence на уже загруженные чаты */
function applyStoredPresence() {
  for (const [, peer] of state.peers) {
    const s = state.presenceSnapshot.get(peer.id);
    if (s) applyPresence(peer, s);
  }
  const peer = state.peers.get(state.activeId);
  if (peer) {
    setPeerStatus(peer);
    if (!$('#sheet-peer').hidden) setPeerSheetStatus(peer);
  }
  const shown = state.peerSheetUser;
  const s = shown && state.presenceSnapshot.get(shown.id);
  if (s) {
    applyPresence(shown, s);
    setPeerSheetStatus(shown);
  }
}

/* собеседник сменил имя или аватар — обновляем без перезагрузки */
function applyProfile(u) {
  if (!u || !Number.isInteger(u.id)) return;
  let changed = false;
  for (const [, p] of state.peers) {
    if (p.id !== u.id) continue;
    p.displayName = u.displayName;
    p.username = u.username;
    p.bio = u.bio;
    p.avatar = u.avatar;
    changed = true;
  }
  for (const c of state.chats) {
    if (c.type !== 'dm' || c.peer?.id !== u.id) continue;
    c.peer.displayName = u.displayName;
    c.peer.username = u.username;
    c.peer.bio = u.bio;
    c.peer.avatar = u.avatar;
    c.title = u.displayName || u.username;
    changed = true;
  }
  const active = state.chats.find((c) => c.id === state.activeId);
  if (active?.type === 'dm' && active.peer?.id === u.id) {
    avatarEl($('#peer-avatar'), active.peer, 'av-sm');
    setEmojiText($('#peer-name'), active.peer.displayName || active.peer.username);
  }
  const sheetPeer = state.peerSheetId ? state.peers.get(state.peerSheetId) : null;
  if (sheetPeer?.id === u.id) paintPeerSheet(sheetPeer);
  const shown = state.peerSheetUser;
  if (shown && shown.id === u.id) {
    shown.displayName = u.displayName;
    shown.username = u.username;
    shown.bio = u.bio;
    shown.avatar = u.avatar;
    if (!$('#sheet-peer').hidden) paintPeerSheet(shown);
  }
  if (changed) scheduleRenderChats();
}

/* точка присутствия в списке чатов */
function presenceBadge(peer) {
  if (!peer) return null;
  const dot = document.createElement('span');
  dot.className = 'presence-dot ' + (peer.online ? 'on' : 'off');
  dot.title = peer.online ? 'В сети' : (peer.lastSeen ? `Был(а) ${relTime(peer.lastSeen)}` : 'Не в сети');
  dot.setAttribute('aria-label', dot.title);
  return dot;
}

/* --------------------------------------------------------------- темы */

const THEME_KEY = 'papuz-theme';
const THEME_COLORS = {
  dark: '#05080a', black: '#000000', light: '#f2f6f0', copper: '#0e0906',
  neon: '#07050d', ocean: '#040b12', sakura: '#fbf4f7', simple: '#101010',
};
const THEME_NAMES = {
  dark: 'Тёмная', black: 'Глубокий чёрный', light: 'Белая', copper: 'Медь',
  neon: 'Неон', ocean: 'Океан', sakura: 'Сакура', simple: 'Пепел',
};
const THEMES = Object.keys(THEME_COLORS);

/* режим снега: включается поверх любой темы, состояние приходит с сервера.
   Личный переключатель только скрывает снег на этом устройстве — он не
   трогает snow.json и не выключает снег у других людей. */
let SNOW_ENABLED = false;
const SNOW_PREF_KEY = 'papuz-snow';
let snowPref = true;
try { snowPref = localStorage.getItem(SNOW_PREF_KEY) !== 'off'; } catch { /* приватный режим */ }

let snowBuilt = false;
let snowCanvas = null;
let snowCtx = null;
let snowFlakes = [];
let snowLightMode = false;
let snowRaf = 0;
let snowTimer = 0;
let snowLastTs = 0;
let snowW = 0;
let snowH = 0;
const snowReducedMQ = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
const SNOW_ALPHAS = [0.28, 0.48, 0.68];

function syncSnowSize(force = false) {
  if (!snowCanvas) return;
  const w = Math.max(1, Math.round(window.innerWidth || document.documentElement.clientWidth || 360));
  const winH = Math.max(1, Math.round(window.innerHeight || document.documentElement.clientHeight || 640));
  const h = Math.max(winH, Math.round(fullViewportH || 0));
  if (!force && w === snowW && h < snowH && (kbVisible || stickerAnim || stickerRevealH || kbClosing)) return;
  if (!force && w === snowW && h === snowH && snowCanvas.width === w && snowCanvas.height === h) return;
  snowW = w;
  snowH = h;
  snowCanvas.width = w;
  snowCanvas.height = h;
  snowCanvas.style.height = h + 'px';
}

function ensureSnow() {
  if (snowBuilt && snowCanvas && snowCanvas.isConnected) return;
  const layer = document.querySelector('.snow');
  if (!layer) return;
  snowCanvas = document.createElement('canvas');
  snowCanvas.className = 'snow-canvas';
  layer.replaceChildren(snowCanvas);
  snowCtx = snowCanvas.getContext('2d');
  snowCanvas.addEventListener('contextlost', (e) => {
    e.preventDefault();
    if (snowRaf) { cancelAnimationFrame(snowRaf); snowRaf = 0; }
    if (snowTimer) { clearTimeout(snowTimer); snowTimer = 0; }
  });
  snowCanvas.addEventListener('contextrestored', () => {
    snowCtx = snowCanvas.getContext('2d');
    syncSnowSize(true);
    syncSnowLoop();
  });
  syncSnowSize(true);
  if (!snowFlakes.length) {
    for (let i = 0; i < 32; i++) {
      const near = Math.random() < 0.2;
      const size = near ? (3.4 + Math.random() * 2.2) : (1.2 + Math.random() * 2.2);
      const fallDur = near ? (8 + Math.random() * 6) : (12 + Math.random() * 14);
      const drift = Math.random() * 90 - 45;
      const swayDur = 2.6 + Math.random() * 3.8;
      const alpha = near ? (0.2 + Math.random() * 0.2) : (0.3 + Math.random() * 0.45);
      const alphaIdx = alpha < 0.36 ? 0 : alpha < 0.56 ? 1 : 2;
      snowFlakes.push({
        xFrac: Math.random(),
        x: (snowW || 360) * Math.random(),
        yNorm: Math.random(),
        r: size * 0.5,
        vy: 1.24 / fallDur,
        vx: drift / fallDur,
        swayFreq: Math.PI / swayDur,
        phase: Math.random() * Math.PI * 2,
        alphaIdx,
      });
    }
  }
  if (!snowBuilt) {
    window.addEventListener('resize', () => {
      const prevW = snowW || 1;
      syncSnowSize();
      const ratio = snowW / prevW;
      for (const f of snowFlakes) f.x *= ratio;
    }, { passive: true });
    window.addEventListener('focus', syncSnowLoop, { passive: true });
    window.addEventListener('pageshow', syncSnowLoop, { passive: true });
    document.addEventListener('resume', syncSnowLoop, { passive: true });
  }
  snowBuilt = true;
}

let snowLightboxEl = null;
let snowCropEl = null;
let snowMobileSheets = null;
function initSnowDomCache() {
  if (!snowLightboxEl) snowLightboxEl = $('#lightbox');
  if (!snowCropEl) snowCropEl = $('#sticker-crop');
  if (!snowMobileSheets) {
    snowMobileSheets = [$('#sheet'), $('#sheet-peer'), $('#sheet-group'), $('#sheet-new')].filter(Boolean);
  }
}

function hasOpaqueMobileSheetOpen() {
  if (window.innerWidth > 860 || !snowMobileSheets) return false;
  for (let i = 0; i < snowMobileSheets.length; i++) {
    if (!snowMobileSheets[i].hidden) return true;
  }
  return false;
}

function isSnowActive() {
  if (!SNOW_ENABLED || !snowPref) return false;
  if (document.documentElement.dataset.screen !== 'app' || document.hidden) return false;
  if (snowReducedMQ && snowReducedMQ.matches) return false;
  if (callActive) return false;
  initSnowDomCache();
  if (snowLightboxEl && !snowLightboxEl.hidden) return false;
  if (snowCropEl && !snowCropEl.hidden) return false;
  if (hasOpaqueMobileSheetOpen()) return false;
  return true;
}

function queueSnowStep() {
  if (snowTimer || snowRaf) return;
  snowTimer = setTimeout(() => {
    snowTimer = 0;
    if (!snowRaf && isSnowActive()) snowRaf = requestAnimationFrame(stepSnow);
  }, 28);
}

function stepSnow(ts) {
  snowRaf = 0;
  if (!isSnowActive() || !snowCtx || !snowCanvas) return;
  const dt = snowLastTs ? Math.min(0.08, Math.max(0.001, (ts - snowLastTs) / 1000)) : 0.033;
  snowLastTs = ts;
  const tSec = ts * 0.001;
  const ctx = snowCtx;
  const w = snowW;
  const h = snowH;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = snowLightMode ? '#bcd8e6' : '#f4fbff';

  for (let a = 0; a < 3; a++) {
    ctx.globalAlpha = SNOW_ALPHAS[a];
    ctx.beginPath();
    for (let i = 0; i < snowFlakes.length; i++) {
      const f = snowFlakes[i];
      if (f.alphaIdx !== a) continue;
      f.yNorm += f.vy * dt;
      if (f.yNorm > 1.12) {
        f.yNorm = -0.12;
        f.x = f.xFrac * w;
      } else {
        f.x += f.vx * dt;
        if (f.x < -20) f.x += w + 40;
        else if (f.x > w + 20) f.x -= w + 40;
      }
      const x = f.x + Math.sin(tSec * f.swayFreq + f.phase) * 7;
      const y = f.yNorm * h;
      ctx.moveTo(x + f.r, y);
      ctx.arc(x, y, f.r, 0, Math.PI * 2);
    }
    ctx.fill();
  }
  ctx.globalAlpha = 1;
  queueSnowStep();
}

function syncSnowLoop() {
  const th = document.documentElement.dataset.theme;
  snowLightMode = th === 'light' || th === 'sakura';
  if (!isSnowActive()) {
    if (snowRaf) { cancelAnimationFrame(snowRaf); snowRaf = 0; }
    if (snowTimer) { clearTimeout(snowTimer); snowTimer = 0; }
    snowLastTs = 0;
    if (!SNOW_ENABLED || !snowPref) {
      if (snowCtx && snowW && snowH) snowCtx.clearRect(0, 0, snowW, snowH);
      if (snowCanvas && (snowCanvas.width || snowCanvas.height)) {
        snowW = 0;
        snowH = 0;
        snowCanvas.width = 0;
        snowCanvas.height = 0;
      }
    }
    return;
  }
  ensureSnow();
  syncSnowSize();
  if (!snowCtx && snowCanvas) snowCtx = snowCanvas.getContext('2d');
  if (!snowRaf && !snowTimer) {
    snowLastTs = 0;
    snowRaf = requestAnimationFrame(stepSnow);
  }
}

if (snowReducedMQ?.addEventListener) {
  snowReducedMQ.addEventListener('change', syncSnowLoop);
} else if (snowReducedMQ?.addListener) {
  snowReducedMQ.addListener(syncSnowLoop);
}

const DESIGN_KEY = 'papuz-design';
let legacyDesign = (() => {
  try { return localStorage.getItem(DESIGN_KEY) === 'legacy'; } catch { return false; }
})();

function applyDesign() {
  if (legacyDesign) {
    document.documentElement.dataset.design = 'legacy';
  } else {
    delete document.documentElement.dataset.design;
  }
  const row = $('#design-row');
  if (row) row.setAttribute('aria-checked', String(legacyDesign));
  setSwitch($('#design-switch'), legacyDesign);
}

function applySnow() {
  const on = SNOW_ENABLED && snowPref;
  document.documentElement.dataset.snow = on ? 'on' : 'off';
  document.documentElement.dataset.ny = SNOW_ENABLED ? 'on' : 'off';
  try { localStorage.setItem('papuz-ny', SNOW_ENABLED ? '1' : '0'); } catch {}
  syncSnowLoop();
  const row = $('#snow-row');
  if (row) {
    row.setAttribute('aria-checked', String(snowPref));
    row.classList.toggle('is-off', !snowPref);
  }
  setSwitch($('#snow-switch'), snowPref);
}

function applySnowData(data) {
  if (data && typeof data.snow === 'boolean') {
    SNOW_ENABLED = data.snow === true;
  }
  applySnow();
}

/* снег включают из бота: читаем настройку адреса, без кэша */
async function loadSnow() {
  try {
    const res = await fetch(`/snow.json?t=${Date.now()}`, { cache: 'no-store' });
    if (res.ok) applySnowData(await res.json());
    else applySnow();
  } catch { applySnow(); }
}

/* объявление с сайта: одно и то же не показываем дважды */
const ANNOUNCE_KEY = 'papuz-announce';
let announceId = '';

function closeAnnounce(markSeen = true) {
  const box = $('#announce');
  if (!box || box.hidden) return;
  box.hidden = true;
  if (markSeen && announceId) {
    try { localStorage.setItem(ANNOUNCE_KEY, announceId); } catch { /* приватный режим */ }
  }
  announceId = '';
  const anySheet = $$('.sheet').some((sheet) => !sheet.hidden);
  document.body.style.overflow = anySheet ? 'hidden' : '';
}

function showAnnounceData(data) {
  if (document.documentElement.dataset.route) return;
  const id = data && data.id != null ? String(data.id) : '';
  const text = data && typeof data.text === 'string' ? data.text.trim() : '';
  if (!id || !text) return;
  try {
    if (localStorage.getItem(ANNOUNCE_KEY) === id) return;
  } catch { /* приватный режим: показываем */ }

  announceId = id;
  const txtEl = $('#announce-text');
  txtEl.textContent = text;
  if (EMOJI_QUICK_RE.test(text)) paintEmoji(txtEl);
  $('#announce').hidden = false;
  document.body.style.overflow = 'hidden';
  $('#announce-ok').focus({ preventScroll: true });
}

let lastAnnounceFetch = 0;
async function loadAnnounce(force = false) {
  if (document.documentElement.dataset.route) return;
  const t = Date.now();
  if (!force && lastAnnounceFetch && t - lastAnnounceFetch < 300_000) return;
  lastAnnounceFetch = t;
  try {
    const res = await fetch(`/announce.json?t=${t}`, { cache: 'no-store' });
    if (!res.ok) return;
    showAnnounceData(await res.json());
  } catch {}
}

$('#announce-ok').addEventListener('click', () => closeAnnounce(true));
$('#announce').addEventListener('click', (e) => {
  if (e.target.closest('[data-announce-close]')) closeAnnounce(true);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#announce').hidden) closeAnnounce(true);
});

/* Напоминание про уведомления: только тем, у кого Telegram не привязан.
   Показываем не чаще раза в 3 дня; крестик откладывает на неделю,
   «Давай» — на месяц и сразу открывает настройки уведомлений. */
const NUDGE_KEY = 'papuz-tg-nudge';
const NUDGE_EVERY = 3 * 864e5;
const NUDGE_SNOOZE = 7 * 864e5;
const NUDGE_OPENED = 30 * 864e5;
let nudgeTimer = null;

function nudgeState() {
  try { return JSON.parse(localStorage.getItem(NUDGE_KEY) || 'null') || {}; }
  catch { return {}; }
}

function nudgeAllowed() {
  if (!state.me || !state.notify) return false;
  if (state.notify.telegram?.active) return false;
  const s = nudgeState();
  if (!s.at) return true;
  const gap = s.opened ? NUDGE_OPENED : s.dismissed ? NUDGE_SNOOZE : NUDGE_EVERY;
  return Date.now() - Number(s.at) >= gap;
}

function closeNotifyNudge(mark = true, opened = false) {
  const box = $('#tg-nudge');
  if (!box || box.hidden) return;
  box.hidden = true;
  if (mark) {
    try {
      localStorage.setItem(NUDGE_KEY, JSON.stringify({
        at: Date.now(),
        ...(opened ? { opened: true } : { dismissed: true }),
      }));
    } catch { /* приватный режим */ }
  }
  const anySheet = $$('.sheet').some((sheet) => !sheet.hidden);
  document.body.style.overflow = anySheet ? 'hidden' : '';
}

function openNotifyNudge() {
  const box = $('#tg-nudge');
  if (!box || !box.hidden) return;
  box.hidden = false;
  document.body.style.overflow = 'hidden';
  $('#nudge-go').focus({ preventScroll: true });
}

function tryNotifyNudge() {
  nudgeTimer = null;
  if (!nudgeAllowed() || document.hidden) return;
  if (!$('#announce').hidden) return;
  if ($$('.sheet').some((sheet) => !sheet.hidden)) return;
  if (!$('#call').hidden) return;
  if (!$('#rec').hidden) return;
  openNotifyNudge();
}

function scheduleNotifyNudge() {
  clearTimeout(nudgeTimer);
  nudgeTimer = null;
  if (!$('#tg-nudge').hidden || !nudgeAllowed()) return;
  nudgeTimer = setTimeout(tryNotifyNudge, 15000);
}

$('#nudge-close').addEventListener('click', () => closeNotifyNudge(true, false));
$('#nudge-go').addEventListener('click', () => {
  closeNotifyNudge(true, true);
  openProfile();
  setSettingsView('notifications');
});
$('#tg-nudge').addEventListener('click', (e) => {
  if (e.target.closest('[data-nudge-close]')) closeNotifyNudge(true, false);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#tg-nudge').hidden) closeNotifyNudge(true, false);
});

document.addEventListener('visibilitychange', () => {
  syncSnowLoop();
  if (document.hidden) {
    pauseFeedVideos();
    return;
  }
  resumeVisibleCircles();
  
  loadAnnounce();
  if (state.me) scheduleNotifyNudge();
  /* вкладку могли заморозить в фоне — поднимаем звонковый сокет заново */
  if (state.me) connectCallWs();
});

let onThemeVisual = null;
function paintTheme(theme) {
  document.documentElement.dataset.theme = theme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', THEME_COLORS[theme] || THEME_COLORS.dark);
  for (const btn of $$('[data-theme-set]')) {
    const on = btn.dataset.themeSet === theme;
    btn.classList.toggle('is-active', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
  const sub = $('#set-theme-sub');
  if (sub) sub.textContent = THEME_NAMES[theme] || THEME_NAMES.dark;
  syncSnowLoop();
  if (onThemeVisual) onThemeVisual();
}

function applyTheme(theme, persist = true, sync = persist) {
  if (!THEMES.includes(theme)) theme = 'dark';
  if (persist) {
    try { localStorage.setItem(THEME_KEY, theme); } catch { /* приватный режим */ }
  }
  paintTheme(theme);
  if (sync && state.me) saveAccountPrefsSoon();
}

$$('[data-theme-set]').forEach((btn) => {
  btn.addEventListener('click', () => applyTheme(btn.dataset.themeSet));
});

/* тема поменялась в другой вкладке — подхватываем без перезагрузки */
window.addEventListener('storage', (e) => {
  if (e.key === THEME_KEY && THEMES.includes(e.newValue)) applyTheme(e.newValue, false);
  if (e.key === SNOW_PREF_KEY) {
    snowPref = e.newValue !== 'off';
    applySnow();
  }
  if (e.key === DESIGN_KEY) {
    legacyDesign = e.newValue === 'legacy';
    applyDesign();
  }
});

/* снег только для себя: значение живёт в localStorage, сервер не трогаем */
$('#design-row')?.addEventListener('click', () => {
  legacyDesign = !legacyDesign;
  try { localStorage.setItem(DESIGN_KEY, legacyDesign ? 'legacy' : 'modern'); } catch { /* приватный режим */ }
  applyDesign();
});
applyDesign();

$('#snow-row').addEventListener('click', () => {
  snowPref = !snowPref;
  try { localStorage.setItem(SNOW_PREF_KEY, snowPref ? 'on' : 'off'); } catch { /* приватный режим */ }
  applySnow();
  if (state.me) saveAccountPrefsSoon();
});

paintTheme(THEMES.includes(document.documentElement.dataset.theme)
  ? document.documentElement.dataset.theme
  : 'dark');

/* -------------------------------------------------------------- обои */

const WALL_KEY = 'papuz-wallpaper';
const WALL_TONE_KEY = 'papuz-wall-tone';
const WALLPAPERS = ['cosmos', 'games', 'nature', 'music', 'food', 'animals', 'travel', 'party'];
const WALL_TONES = ['light', 'dark', 'theme', 'colorful'];
const WALL_NAMES = {
  cosmos: 'Космос', games: 'Игры', nature: 'Природа', music: 'Музыка',
  food: 'Еда', animals: 'Звери', travel: 'Поездки', party: 'Праздник',
};
/* старые узоры из первой версии — мягко переводим на новые */
const WALL_LEGACY = {
  dots: 'cosmos', waves: 'nature', grid: 'games', diag: 'music',
  rings: 'food', plaid: 'travel', zigzag: 'party', aurora: 'cosmos',
};
const WALL_TONE_NAMES = {
  light: 'Светлая', dark: 'Тёмная', theme: 'Как тема', colorful: 'Разноцветная',
};

let wallPattern = 'cosmos';
let wallTone = 'theme';
let lastWallPattern = 'cosmos';

function readWallpaper() {
  let pattern = 'cosmos';
  let tone = 'theme';
  try {
    let p = localStorage.getItem(WALL_KEY);
    const t = localStorage.getItem(WALL_TONE_KEY);
    if (WALL_LEGACY[p]) p = WALL_LEGACY[p];
    if (p === 'none') pattern = 'none';
    else if (WALLPAPERS.includes(p)) pattern = p;
    if (WALL_TONES.includes(t)) tone = t;
  } catch { /* приватный режим */ }
  return { pattern, tone };
}

/* спрайт узоров весит больше половины index.html: грузим его только
   когда обои действительно включены, а не на каждом открытии сайта */
const WALL_SPRITE_URL = `/walls.svg?v=${ASSET_V}`;
let wallDefsPromise = null;
let wallIconsXml = '';
const wallGroups = new Map();
const wallTileCache = new Map();
let activeWallKey = '';
let wallRenderSeq = 0;

function canvasToBlob(canvas) {
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
}

function ensureWallDefs() {
  if (wallDefsPromise) return wallDefsPromise;
  wallDefsPromise = fetch(WALL_SPRITE_URL, { credentials: 'same-origin' })
    .then((r) => (r.ok ? r.text() : Promise.reject(new Error('walls'))))
    .then((text) => {
      const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
      const ser = new XMLSerializer();
      const iconChunks = [];
      for (const el of doc.querySelectorAll('defs > [id^="wp-i-"]')) {
        iconChunks.push(ser.serializeToString(el));
      }
      wallIconsXml = iconChunks.join('');
      for (const g of doc.querySelectorAll('[id^="wp-t-"]')) {
        const name = g.id.slice(5);
        wallGroups.set(name, g.innerHTML);
      }
      return true;
    })
    .catch(() => {
      wallDefsPromise = null;
      return false;
    });
  return wallDefsPromise;
}

async function renderWallBitmap(pattern, stroke, strokeWidth) {
  const ready = await ensureWallDefs();
  if (!ready || !wallGroups.has(pattern)) return null;
  const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="520" height="520" viewBox="0 0 520 520">` +
    `<defs>${wallIconsXml}</defs>` +
    `<g fill="none" stroke="${stroke}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round">${wallGroups.get(pattern)}</g>` +
    `</svg>`;
  const svgUrl = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
  const tc = document.createElement('canvas');
  const wrap = document.createElement('canvas');
  const bc = document.createElement('canvas');
  try {
    const img = await new Promise((resolve, reject) => {
      const im = new Image();
      im.onload = () => resolve(im);
      im.onerror = () => reject(new Error('wall-img'));
      im.src = svgUrl;
    });
    const sz = Math.round(520 * dpr);
    tc.width = sz;
    tc.height = sz;
    const tctx = tc.getContext('2d');
    if (tctx) tctx.drawImage(img, 0, 0, sz, sz);

    const bsz = 130;
    wrap.width = bsz * 3;
    wrap.height = bsz * 3;
    const wctx = wrap.getContext('2d');
    if (wctx) {
      for (let gy = 0; gy < 3; gy++) {
        for (let gx = 0; gx < 3; gx++) {
          wctx.drawImage(img, gx * bsz, gy * bsz, bsz, bsz);
        }
      }
    }
    bc.width = bsz;
    bc.height = bsz;
    const bctx = bc.getContext('2d');
    if (bctx) {
      if ('filter' in bctx) bctx.filter = 'blur(5px)';
      bctx.drawImage(wrap, -bsz, -bsz);
    }

    const [tileBlob, blurBlob] = await Promise.all([canvasToBlob(tc), canvasToBlob(bc)]);
    if (!tileBlob) return null;
    return {
      tileUrl: URL.createObjectURL(tileBlob),
      blurUrl: blurBlob ? URL.createObjectURL(blurBlob) : '',
    };
  } finally {
    tc.width = tc.height = 0;
    wrap.width = wrap.height = 0;
    bc.width = bc.height = 0;
    URL.revokeObjectURL(svgUrl);
  }
}

function setWallCacheEntry(key, entry) {
  if (wallTileCache.has(key)) wallTileCache.delete(key);
  wallTileCache.set(key, entry);
  while (wallTileCache.size > 4) {
    const oldestKey = wallTileCache.keys().next().value;
    if (oldestKey === activeWallKey) break;
    const old = wallTileCache.get(oldestKey);
    wallTileCache.delete(oldestKey);
    if (old?.tileUrl) URL.revokeObjectURL(old.tileUrl);
    if (old?.blurUrl) URL.revokeObjectURL(old.blurUrl);
  }
}

function syncWallTile() {
  const root = document.documentElement;
  if (wallPattern === 'none') {
    activeWallKey = '';
    root.style.removeProperty('--wp-tile');
    root.style.removeProperty('--wp-blur-tile');
    return;
  }
  const cs = getComputedStyle(root);
  const stroke = cs.getPropertyValue('--wp-line').trim() || '#e2e9f4';
  const strokeWidth = parseFloat(cs.getPropertyValue('--wp-line-width')) || 1.6;
  const key = `${wallPattern}|${stroke}|${strokeWidth}`;
  const hit = wallTileCache.get(key);
  if (hit) {
    activeWallKey = key;
    root.style.setProperty('--wp-tile', `url("${hit.tileUrl}")`);
    if (hit.blurUrl) root.style.setProperty('--wp-blur-tile', `url("${hit.blurUrl}")`);
    else root.style.removeProperty('--wp-blur-tile');
    return;
  }
  const seq = ++wallRenderSeq;
  const targetPattern = wallPattern;
  renderWallBitmap(targetPattern, stroke, strokeWidth).then((entry) => {
    if (!entry) return;
    setWallCacheEntry(key, entry);
    if (seq !== wallRenderSeq || wallPattern !== targetPattern) return;
    activeWallKey = key;
    root.style.setProperty('--wp-tile', `url("${entry.tileUrl}")`);
    if (entry.blurUrl) root.style.setProperty('--wp-blur-tile', `url("${entry.blurUrl}")`);
    else root.style.removeProperty('--wp-blur-tile');
  }).catch(() => {});
}

onThemeVisual = () => syncWallTile();

function paintWallpaper() {
  const html = document.documentElement;
  if (wallPattern === 'none') delete html.dataset.wallpaper;
  else html.dataset.wallpaper = wallPattern;
  html.dataset.wallTone = wallTone;

  for (const btn of $$('[data-wall-set]')) {
    const on = wallPattern !== 'none' && btn.dataset.wallSet === wallPattern;
    btn.classList.toggle('is-active', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
  for (const btn of $$('.wall-tone[data-wall-tone]')) {
    const on = btn.dataset.wallTone === wallTone;
    btn.classList.toggle('is-active', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
  const off = $('#wall-off');
  if (off) off.hidden = wallPattern === 'none';
  const status = $('#wall-status');
  if (status) {
    status.textContent = wallPattern === 'none'
      ? 'Без обоев'
      : `${WALL_NAMES[wallPattern] || 'Узор'} · ${WALL_TONE_NAMES[wallTone] || ''}`;
  }
  const hint = $('#wall-hint');
  if (hint) {
    hint.textContent = wallPattern === 'none'
      ? 'Выбери узор — обои появятся в переписке.'
      : 'Обои меняют только фон чата. Пузыри и текст остаются как в теме.';
  }
  syncWallTile();
}

function applyWallpaper(pattern, tone = wallTone, persist = true, sync = persist) {
  if (pattern !== 'none' && !WALLPAPERS.includes(pattern)) pattern = 'none';
  if (!WALL_TONES.includes(tone)) tone = 'theme';
  if (pattern !== 'none') lastWallPattern = pattern;
  wallPattern = pattern;
  wallTone = tone;
  if (persist) {
    try {
      localStorage.setItem(WALL_KEY, pattern);
      localStorage.setItem(WALL_TONE_KEY, tone);
    } catch { /* приватный режим */ }
  }
  paintWallpaper();
  if (sync && state.me) saveAccountPrefsSoon();
}

let prefsSaveTimer = 0;
function currentAppearancePrefs() {
  const th = document.documentElement.dataset.theme;
  return {
    theme: THEMES.includes(th) ? th : 'dark',
    wallpaper: wallPattern === 'none' || WALLPAPERS.includes(wallPattern) ? wallPattern : 'cosmos',
    wallTone: WALL_TONES.includes(wallTone) ? wallTone : 'theme',
    snow: snowPref ? 'on' : 'off',
    recentReacts: recentReacts.slice(),
  };
}

function saveAccountPrefsNow() {
  clearTimeout(prefsSaveTimer);
  prefsSaveTimer = 0;
  if (!state.me) return;
  api('/api/me/prefs', {
    method: 'PATCH',
    body: JSON.stringify(currentAppearancePrefs()),
  }).catch(() => {});
}

function saveAccountPrefsSoon() {
  if (!state.me) return;
  clearTimeout(prefsSaveTimer);
  prefsSaveTimer = setTimeout(saveAccountPrefsNow, 250);
}

function applyAccountPrefs(prefs, { syncIfEmpty = false } = {}) {
  if (!prefs || typeof prefs !== 'object') return;
  const hasAny = Boolean(prefs.theme || prefs.wallpaper || prefs.wallTone || prefs.snow || (Array.isArray(prefs.recentReacts) && prefs.recentReacts.length));
  if (!hasAny) {
    if (syncIfEmpty && state.me) saveAccountPrefsNow();
    return;
  }
  if (prefs.theme && THEMES.includes(prefs.theme)) {
    applyTheme(prefs.theme, true, false);
  }
  if (prefs.wallpaper || prefs.wallTone) {
    const nextWp = prefs.wallpaper && (prefs.wallpaper === 'none' || WALLPAPERS.includes(prefs.wallpaper))
      ? prefs.wallpaper
      : wallPattern;
    const nextTone = prefs.wallTone && WALL_TONES.includes(prefs.wallTone)
      ? prefs.wallTone
      : wallTone;
    applyWallpaper(nextWp, nextTone, true, false);
  }
  if (prefs.snow === 'on' || prefs.snow === 'off') {
    snowPref = prefs.snow !== 'off';
    try { localStorage.setItem(SNOW_PREF_KEY, snowPref ? 'on' : 'off'); } catch { /* приватный режим */ }
    applySnow();
  }
  if (Array.isArray(prefs.recentReacts)) {
    setRecentReacts(prefs.recentReacts, { persist: true, sync: false });
  }
}

{
  const saved = readWallpaper();
  wallPattern = saved.pattern;
  wallTone = saved.tone;
  if (wallPattern !== 'none') lastWallPattern = wallPattern;
  paintWallpaper();
}

$$('[data-wall-set]').forEach((btn) => {
  btn.addEventListener('click', () => applyWallpaper(btn.dataset.wallSet));
});

$$('.wall-tone[data-wall-tone]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const pattern = wallPattern === 'none' ? lastWallPattern : wallPattern;
    applyWallpaper(pattern, btn.dataset.wallTone);
  });
});

const wallOff = $('#wall-off');
if (wallOff) wallOff.addEventListener('click', () => applyWallpaper('none'));

/* обои поменяли в другой вкладке — подхватываем */
window.addEventListener('storage', (e) => {
  if (e.key !== WALL_KEY && e.key !== WALL_TONE_KEY) return;
  const saved = readWallpaper();
  wallPattern = saved.pattern;
  wallTone = saved.tone;
  if (wallPattern !== 'none') {
    lastWallPattern = wallPattern;
    ensureWallDefs();
  }
  paintWallpaper();
});

/* --------------------------------------------------------------- ключи */

const STORE = (id) => `papuz.priv.${id}`;

/* Приватный ключ держим в IndexedDB как non-extractable CryptoKey:
   из localStorage его могли забрать любой XSS или расширение. */
const KEY_DB = 'papuz-keys';
const KEY_STORE = 'priv';

function keyDb() {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) return reject(new Error('no indexedDB'));
    const req = indexedDB.open(KEY_DB, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(KEY_STORE)) req.result.createObjectStore(KEY_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('indexedDB'));
  });
}

async function idbGet(id) {
  const db = await keyDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(KEY_STORE, 'readonly');
    const req = tx.objectStore(KEY_STORE).get(String(id));
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error || new Error('indexedDB'));
    tx.oncomplete = () => db.close();
  });
}

async function idbPut(id, key) {
  const db = await keyDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(KEY_STORE, 'readwrite');
    tx.objectStore(KEY_STORE).put(key, String(id));
    tx.oncomplete = () => { db.close(); resolve(); };
    tx.onerror = () => { db.close(); reject(tx.error || new Error('indexedDB')); };
  });
}

async function clearPrivLocal(id) {
  if (!id) return;
  try { localStorage.removeItem(STORE(id)); } catch { /* ignore */ }
  try {
    const db = await keyDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(KEY_STORE, 'readwrite');
      tx.objectStore(KEY_STORE).delete(String(id));
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error || new Error('indexedDB')); };
    });
  } catch { /* ignore */ }
}

async function importPrivate(bytes, extractable = false) {
  return crypto.subtle.importKey(
    'pkcs8', bytes, { name: 'ECDH', namedCurve: 'P-256' }, extractable, ['deriveBits']
  );
}

async function savePriv(key) {
  try {
    const pkcs8 = await crypto.subtle.exportKey('pkcs8', key);
    const nonexp = await importPrivate(pkcs8, false);
    await idbPut(state.me.id, nonexp);
    localStorage.removeItem(STORE(state.me.id));
  } catch {
    /* старые браузеры без IndexedDB: остаётся прежний путь */
    try {
      const pkcs8 = await crypto.subtle.exportKey('pkcs8', key);
      localStorage.setItem(STORE(state.me.id), btoa(String.fromCharCode(...new Uint8Array(pkcs8))));
    } catch { /* ключ не экспортируется — переживём */ }
  }
}

async function loadPriv(id) {
  try {
    const stored = await idbGet(id);
    if (stored) return stored;
  } catch { /* нет IndexedDB — пробуем localStorage */ }
  const raw = localStorage.getItem(STORE(id));
  if (!raw) return null;
  try {
    const bytes = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0));
    const key = await importPrivate(bytes, false);
    /* миграция: стираем сырой pkcs8 из localStorage только после записи в IndexedDB */
    let migrated = false;
    try { await idbPut(id, key); migrated = true; } catch { /* останется прежний путь */ }
    if (migrated) localStorage.removeItem(STORE(id));
    return key;
  } catch {
    return null;
  }
}

const FINGERPRINT_CACHE = new Map();
async function fingerprint(pubB64) {
  if (!pubB64) return '—';
  if (FINGERPRINT_CACHE.has(pubB64)) return FINGERPRINT_CACHE.get(pubB64);
  const bytes = Uint8Array.from(atob(pubB64.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  const fp = [...new Uint8Array(hash).slice(0, 8)]
    .map((b) => b.toString(16).padStart(2, '0')).join('')
    .replace(/(.{4})/g, '$1 ').trim();
  FINGERPRINT_CACHE.set(pubB64, fp);
  return fp;
}

function getChatKey(chatId) {
  if (state.chatKeys.has(chatId)) return Promise.resolve(state.chatKeys.get(chatId));
  const inflight = state.chatKeyPromises.get(chatId);
  if (inflight) return inflight;
  const peer = state.peers.get(chatId);
  if (!peer?.pubKey || !state.priv || !state.me) return Promise.resolve(null);
  const p = K.deriveChatKey(state.priv, peer.pubKey, state.me.id, peer.id)
    .then((key) => { state.chatKeys.set(chatId, key); return key; })
    .catch(() => null)
    .finally(() => state.chatKeyPromises.delete(chatId));
  state.chatKeyPromises.set(chatId, p);
  return p;
}

/* ключ кэша расшифровки — чат + сообщение, чтобы тексты не переезжали между чатами */
function plainKey(chatId, id) {
  return `${chatId}:${id}`;
}

function rememberPlain(cacheKey, text) {
  if (state.plain.has(cacheKey)) state.plain.delete(cacheKey);
  state.plain.set(cacheKey, text);
  while (state.plain.size > 2500) {
    const oldest = state.plain.keys().next().value;
    state.plain.delete(oldest);
  }
}

async function plainOf(chatId, m) {
  if (!K.isEncrypted(m.body)) return m.body;
  const cacheKey = plainKey(chatId, m.id);
  if (state.plain.has(cacheKey)) return state.plain.get(cacheKey);
  const chatKey = await getChatKey(chatId);
  let text;
  if (!chatKey) text = '🔒 нет ключа для этого чата';
  else {
    const t = await K.decryptText(chatKey, m.body);
    text = t === null ? '🔒 не удалось расшифровать' : t;
  }
  rememberPlain(cacheKey, text);
  return text;
}

/* ---------------------------------------------------------------- вход */

let authMode = 'login';

function hideBoot() {
  $('#boot')?.remove();
}

function showAuth() {
  hideBoot();
  if (state.route) closeRouteSheets();
  clearReply();
  $('#msg-ctx')?.setAttribute('hidden', '');
  document.documentElement.dataset.screen = 'auth';
  syncSnowLoop();
  $('#app').hidden = true;
  $('#auth').hidden = false;
  $('#auth-form').reset();
  $('#auth-error').classList.remove('show');
  setAuthAttempts(null);
  clearTimeout(nudgeTimer);
  nudgeTimer = null;
  closeNotifyNudge(false);
  resetCalls();
  if (state.ws) { state.ws.close(); state.ws = null; }
  ensureStickerThumbs();
}

function showApp({ bootData = null, fromCache = false } = {}) {
  hideBoot();
  document.documentElement.dataset.screen = 'app';
  syncSnowLoop();
  $('#auth').hidden = true;
  $('#app').hidden = false;
  avatarEl($('#me-avatar'), state.me, 'av-sm');
  $('#me-online').classList.add('on');
  fillProfile();
  initReadQueue();
  if (fromCache) {
    if (state.chats.length) {
      renderChats();
      if (state.priv) decryptPreviews();
    }
    prefetchStickersSoon({ fetchNetwork: false });
    return;
  }
  if (bootData) {
    if (bootData.notifications) {
      applyNotificationsData(bootData.notifications);
      scheduleNotifyNudge();
    } else {
      loadNotifications().then((n) => { if (n) scheduleNotifyNudge(); });
    }
    if (Array.isArray(bootData.chats)) {
      applyChatsData(bootData.chats);
    } else {
      loadChats().catch(() => {});
    }
    if (bootData.stickers?.packs) {
      applyStickersData(bootData.stickers.packs);
      prefetchStickersSoon({ fetchNetwork: false });
    } else {
      prefetchStickersSoon();
    }
    if (bootData.activeChatId && Array.isArray(bootData.activeMessages)) {
      const cid = Number(bootData.activeChatId);
      const merged = mergeMessages(cid, bootData.activeMessages);
      state.messages.set(cid, merged);
      Promise.all(merged.map((m) => plainOf(cid, m))).catch(() => {});
    }
    prefetchTopChats();
  } else {
    if (!state.stats) refreshStats().then(fillProfile);
    loadNotifications().then((n) => { if (n) scheduleNotifyNudge(); });
    loadChats().catch(() => {});
    prefetchStickersSoon();
  }
  connectWs();
  connectCallWs();
}

/* ------------------------------------------------------ внешние ссылки /ник
   /sinok открывает тот же профиль, что и @sinok, но снаружи — как страницу.
   Внутри сайта такие ссылки перехватываются и работают как упоминание. */

const ROUTE_RESERVED = new Set([
  'api', 'app', 'assets', 'uploads', 'media', 'login', 'register', 'settings',
  'theme-init', 'sw', 'manifest', 'favicon', 'robots', 'sitemap', 'announce',
  'maint', 'stage', 'snow', 'og-image', 'icon', 'apple-touch-icon', 'crypto',
  'twemoji', 'emoji', 'fonts', 'index', 'client', 'pack',
]);

function routeNick() {
  let path = location.pathname;
  try { path = decodeURIComponent(path); } catch { /* оставляем как есть */ }
  const m = path.match(/^\/([a-z0-9_]{3,20})\/?$/i);
  if (!m) return null;
  const name = m[1].toLowerCase();
  return ROUTE_RESERVED.has(name) ? null : name;
}

/* ------------------------------------------------ ссылки на наборы
   stickerpack.papuz.ru/1 снаружи превращается в papuz.ru/pack/1, а внутри
   сайта такая ссылка открывает экран набора, как нажатие на стикер. */

function packRouteRef() {
  const host = String(location.hostname || '').toLowerCase();
  if (host === 'stickerpack.papuz.ru') {
    const m = location.pathname.match(/^\/([a-z0-9_-]{1,40})\/?$/i);
    if (m) return m[1].toLowerCase();
  }
  let path = location.pathname;
  try { path = decodeURIComponent(path); } catch { /* оставляем как есть */ }
  const m = path.match(/^\/pack\/([a-z0-9_-]{1,40})\/?$/i);
  return m ? m[1].toLowerCase() : null;
}

function packByRef(ref) {
  const key = String(ref || '').toLowerCase();
  if (!key) return null;
  return stickerPacks.find((p) => String(p.id) === key || String(p.slug).toLowerCase() === key) || null;
}

function openPackByRef(ref) {
  const pack = packByRef(ref);
  if (!pack) return false;
  openStickerPack(pack.slug);
  return true;
}

/* наборы приходят с сервера не сразу: если в кэше его ещё нет, ждём
   список и пробуем второй раз */
async function openPackRoute(ref) {
  if (!ref) return false;
  if (openPackByRef(ref)) return true;
  try { await loadStickerPanel(); } catch { /* ниже скажем, что не нашли */ }
  if (openPackByRef(ref)) return true;
  toast('Набор не найден');
  return false;
}

function startPackAuth(ref) {
  if (ref) sessionStorage.setItem('papuz:pack', ref);
}

async function resumePackAfterAuth() {
  const stored = sessionStorage.getItem('papuz:pack');
  sessionStorage.removeItem('papuz:pack');
  const ref = packRouteRef() || stored;
  if (!ref) return false;
  return openPackRoute(ref);
}

async function publicRouteInfo(nick) {
  const res = await fetch(`/api/public/resolve?u=${encodeURIComponent(nick)}`, {
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { accept: 'application/json' },
  });
  if (res.status === 404) return null;
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || 'Ошибка сети');
  return data;
}

function closeRouteSheets() {
  state.route = null;
  delete document.documentElement.dataset.route;
  delete document.documentElement.dataset.routeGuest;
  sheetOpen(peerSheet, false);
  sheetOpen(groupSheet, false);
  groupChatId = null;
}

function clearRoute() {
  if (!state.route) return;
  closeRouteSheets();
  history.replaceState({}, '', '/');
}

function startRouteAuth() {
  const nick = state.route?.nick || routeNick();
  if (nick) sessionStorage.setItem('papuz:route', nick);
  showAuth();
}

function resumeRouteAfterAuth() {
  const stored = sessionStorage.getItem('papuz:route');
  sessionStorage.removeItem('papuz:route');
  const nick = routeNick() || stored;
  if (!nick) return;
  if (!routeNick()) history.replaceState({}, '', '/' + nick);
  openRoute(nick);
}

function paintRoutePeer(route) {
  const btn = $('#p-chat');
  const self = !!route.viewer?.self;
  btn.hidden = false;
  btn.disabled = self;
  btn.textContent = self ? 'Это ты' : 'Написать';
}

function paintRouteChannel(route) {
  const c = route.chat;
  groupChatId = c.id;
  groupAvatar($('#g-avatar'), c, 'av-xl');
  setEmojiText($('#g-name'), c.title);
  const since = regDate(c.createdAt);
  if (since) $('#g-name').dataset.since = since;
  else delete $('#g-name').dataset.since;
  const subs = `${c.members} ${plural(c.members, 'подписчик', 'подписчика', 'подписчиков')}`;
  const gSub = $('#g-sub');
  gSub.textContent = '';
  if (c.username) {
    const nick = document.createElement('span');
    nick.className = 'nick-copy';
    nick.textContent = '@' + c.username;
    gSub.append(nick, document.createTextNode(` · ${subs}`));
  } else {
    gSub.textContent = subs;
  }
  setEmojiText($('#g-about'), c.about || '');
  $('#g-about').hidden = !c.about;
  $('#g-form').hidden = true;
  $('#g-members-section').hidden = true;
  $('#g-danger').hidden = true;
  $('#g-confirm').hidden = true;
  $('#g-avatar-edit').hidden = true;
  $('#g-add-btn').hidden = true;
  $('#g-add-wrap').hidden = true;

  const joined = !!route.chat.joined;
  const authed = !!route.viewer?.authed;
  const isOwner = route.viewer?.role === 'owner';
  const leave = $('#g-leave');
  leave.hidden = false;
  leave.disabled = false;
  leave.classList.remove('primary');
  leave.classList.remove('danger-ghost');
  if (isOwner) {
    leave.textContent = 'Открыть канал';
    leave.classList.add('primary');
  } else if (joined) {
    leave.textContent = 'Покинуть канал';
    leave.classList.add('danger-ghost');
  } else {
    leave.textContent = 'Подписаться';
    leave.classList.add('primary');
  }
  const open = $('#g-open');
  open.hidden = !(authed && joined && !isOwner);
  sheetOpen(groupSheet, true);
}

async function openRoute(nick) {
  const name = String(nick || '').replace(/^@+/, '').toLowerCase();
  if (!/^[a-z0-9_]{3,20}$/.test(name)) return false;
  if (!$('#announce').hidden) closeAnnounce(false);
  let info;
  try {
    info = await publicRouteInfo(name);
  } catch (err) {
    toast(err.message);
    return false;
  }
  if (!info) return false;

  if (!$('#sheet').hidden) closeSheet();
  if (!$('#sheet-new').hidden) closeNewSheet();
  state.route = {
    nick: name,
    type: info.type,
    user: info.user || null,
    chat: info.chat || null,
    viewer: info.viewer || { authed: !!state.me },
  };
  document.documentElement.dataset.route = info.type;
  document.documentElement.dataset.routeGuest = state.route.viewer.authed ? '0' : '1';

  if (!state.route.viewer.authed) {
    hideBoot();
    document.documentElement.dataset.screen = 'route';
    $('#auth').hidden = true;
    $('#app').hidden = true;
  }

  if (info.type === 'user') {
    state.peerSheetId = null;
    state.peerSheetUser = info.user;
    paintPeerSheet(info.user);
    paintRoutePeer(state.route);
    sheetOpen(groupSheet, false);
    sheetOpen(peerSheet, true);
  } else {
    paintRouteChannel(state.route);
    sheetOpen(peerSheet, false);
    sheetOpen(groupSheet, true);
  }
  return true;
}

async function openRouteChannelChat() {
  const route = state.route;
  if (!route || route.type !== 'channel') return;
  if (!route.viewer?.authed) return startRouteAuth();
  if (!route.chat.joined) return toast('Сначала подпишитесь на канал');
  const id = route.chat.id;
  const username = route.chat.username;
  closeGroupSheet();
  if (state.chats.some((c) => c.id === id)) return openChat(id);
  if (username) return openChannelByUsername(username);
}

async function routeChannelAction() {
  const route = state.route;
  if (!route || route.type !== 'channel') return;
  if (!route.viewer?.authed) return startRouteAuth();
  if (route.viewer.role === 'owner') return openRouteChannelChat();
  const btn = $('#g-leave');
  if (btn.disabled) return;
  btn.disabled = true;
  const joined = !!route.chat.joined;
  const oldLabel = btn.textContent;
  btn.textContent = joined ? 'Выхожу…' : 'Подписываюсь…';
  try {
    if (joined) {
      await api(`/api/chats/${route.chat.id}/leave`, { method: 'POST' });
      const id = route.chat.id;
      route.chat.joined = false;
      route.chat.members = Math.max(0, Number(route.chat.members || 1) - 1);
      route.viewer.joined = false;
      route.viewer.role = null;
      state.chats = state.chats.filter((c) => c.id !== id);
      state.messages.delete(id);
      scheduleRenderChats();
      if (state.activeId === id) {
        $('.shell').classList.remove('chat-open');
        state.activeId = null;
        $('#chat-body').hidden = true;
        $('#chat-empty').hidden = false;
      }
      toast('Вы вышли из канала');
    } else {
      const { chat } = await api('/api/chats/join', {
        method: 'POST',
        body: JSON.stringify({ username: route.chat.username }),
      });
      route.chat.joined = true;
      route.chat.members = Number(chat.members) || Number(route.chat.members || 0) + 1;
      route.viewer.joined = true;
      route.viewer.role = chat.role || 'member';
      if (!state.chats.some((c) => c.id === chat.id)) state.chats.unshift(chat);
      scheduleRenderChats();
      toast('Вы подписались на канал');
    }
    paintRouteChannel(route);
  } catch (err) {
    toast(err.message);
    btn.textContent = oldLabel;
  } finally {
    btn.disabled = false;
  }
}

$$('.tab').forEach((tab) => tab.addEventListener('click', () => setAuthMode(tab.dataset.mode)));

function setAuthMode(mode) {
  authMode = mode;
  $$('.tab').forEach((t) => t.classList.toggle('is-active', t.dataset.mode === mode));
  $('.tabs').dataset.mode = mode;
  $('.field-pass2').hidden = mode !== 'register';
  $('#auth-submit span').textContent = mode === 'register' ? 'Создать аккаунт' : 'Войти';
  $('#f-password').autocomplete = mode === 'register' ? 'new-password' : 'current-password';
  $('#auth-hint').textContent = mode === 'register'
    ? 'Пароль от 8 символов. Из него выводится ключ шифрования — потеряешь пароль, потеряешь историю.'
    : 'С возвращением. Пароль расшифрует твои ключи на этом устройстве.';
  $('#auth-error').classList.remove('show');
  setAuthAttempts(null);
}

/* остаток попыток показываем только когда их 3 и меньше */
function setAuthAttempts(remaining) {
  const el = $('#auth-attempts');
  if (!el) return;
  if (remaining === null || remaining === undefined || Number(remaining) > 3) {
    el.hidden = true;
    el.classList.remove('show');
    el.textContent = '';
    return;
  }
  const n = Math.max(0, Number(remaining) || 0);
  el.textContent = n > 0
    ? `Осталось попыток: ${n}`
    : 'Попытки закончились. Попробуй позже.';
  el.hidden = false;
  el.classList.add('show');
}

$('#f-eye').addEventListener('click', () => {
  const inp = $('#f-password');
  inp.type = inp.type === 'password' ? 'text' : 'password';
});

$('#auth-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('#auth-submit');
  const err = $('#auth-error');
  err.classList.remove('show');
  btn.disabled = true;
  const label = btn.firstElementChild;
  const restore = authMode === 'register' ? 'Создать аккаунт' : 'Войти';
  if (!window.isSecureContext || !crypto?.subtle) {
    err.textContent = 'Шифрование работает только по защищённому адресу. Открой https://papuz.ru';
    err.classList.add('show');
    btn.disabled = false;
    return;
  }
  label.textContent = authMode === 'register' ? 'Создаю ключи…' : 'Открываю ключи…';

  const password = $('#f-password').value;
  try {
    let authData = null;
    if (authMode === 'register') {
      if ($('#f-password2').value !== password) {
        err.textContent = 'Пароли не совпадают';
        err.classList.add('show');
        return;
      }
      const pair = await K.createIdentity();
      const wrapped = await K.wrapIdentity(pair, password);
      const data = await api('/api/register', {
        method: 'POST',
        body: JSON.stringify({
          username: $('#f-username').value,
          password,
          website: $('#f-website').value,
          ...wrapped,
        }),
      });
      authData = data;
      state.me = data.user;
      state.priv = pair.privateKey;
      await savePriv(pair.privateKey);
    } else {
      const data = await api('/api/login', {
        method: 'POST',
        skipAuthRedirect: true,
        body: JSON.stringify({ username: $('#f-username').value, password }),
      });
      authData = data;
      state.me = data.user;
      if (data.keys) {
        state.priv = await K.unwrapIdentity(data.keys.encPriv, data.keys.kdfSalt, data.keys.kdfIter, password);
        await savePriv(state.priv);
      } else {
        // аккаунт из ранней версии — создаём ключи
        const pair = await K.createIdentity();
        const wrapped = await K.wrapIdentity(pair, password);
        await api('/api/me/keys', { method: 'POST', body: JSON.stringify(wrapped) });
        state.me.pubKey = wrapped.pubKey;
        state.priv = pair.privateKey;
        await savePriv(pair.privateKey);
      }
    }
    applyAccountPrefs(authData?.prefs, { syncIfEmpty: true });
    showApp();
    resumeRouteAfterAuth();
    resumePackAfterAuth();
  } catch (e2) {
    if (e2.remaining !== undefined) setAuthAttempts(e2.remaining);
    err.textContent = e2.message === 'unauthorized'
      ? 'Неверный ник или пароль'
      : (e2.name === 'OperationError' || /decrypt/i.test(e2.message)
          ? 'Пароль не подошёл к ключам шифрования'
          : e2.message);
    err.classList.add('show');
    $('.auth-card').animate(
      [{ transform: 'translateX(0)' }, { transform: 'translateX(-7px)' }, { transform: 'translateX(7px)' }, { transform: 'translateX(0)' }],
      { duration: 300, easing: 'ease-in-out' }
    );
  } finally {
    btn.disabled = false;
    label.textContent = restore;
  }
});

/* --------------------------------------------------------------- чаты */

/* несколько обновлений могут идти одновременно (например, пачка сообщений
   после реконнекта): применяем только самый свежий ответ, иначе старый
   счётчик непрочитанных перетрёт новый */
let loadChatsSeq = 0;

function applyChatsData(chats) {
  if (!Array.isArray(chats)) return;
  const previews = state.chats.filter((c) => c.preview);
  const known = new Map(state.chats.map((c) => [c.id, c]));
  state.chats = chats;
  for (const c of state.chats) {
    const prev = known.get(c.id);
    const prevLast = Number(prev?.lastMessage?.id) || 0;
    const cleared = Number(prev?.clearedId) || 0;
    if (prev && prevLast > (Number(c.lastMessage?.id) || 0) && prevLast > cleared) {
      c.lastMessage = prev.lastMessage;
      c.unread = prev.unread;
    }
    if (prev && Number(prev.peerRead) > Number(c.peerRead)) c.peerRead = prev.peerRead;
    if (prev?.clearedId) c.clearedId = prev.clearedId;
  }
  for (const p of previews) {
    if (!chats.some((c) => c.id === p.id)) state.chats.unshift(p);
  }
  for (const c of chats) if (c.peer) state.peers.set(c.id, c.peer);
  applyStoredPresence();
  scheduleRenderChats();
  if (state.activeId) updateTicks(state.activeId);
  if (state.activeId) markRead(state.activeId);
  flushAllReads();
  decryptPreviews();
  refreshActiveHeader();
  if (state.me) {
    writeBootCache({
      user: state.me,
      stats: state.stats,
      storage: state.storage,
      chats: state.chats,
      notifications: state.notify,
      stickers: stickersFetched ? { packs: stickerPacks } : null,
      snow: { snow: SNOW_ENABLED },
    });
  }
}

let wallPrevsWarmed = false;
function warmWallPrevs() {
  if (wallPrevsWarmed) return;
  wallPrevsWarmed = true;
  for (const name of WALLPAPERS) {
    const img = new Image();
    img.decoding = 'async';
    img.src = `/wallprev/${name}.png`;
  }
}

let topPrefetchDone = false;
function prefetchTopChats() {
  if (topPrefetchDone || !state.me) return;
  topPrefetchDone = true;
  const top = state.chats.filter((c) => !c.preview && !state.messages.has(c.id)).slice(0, 2);
  if (!top.length) return;
  const run = async () => {
    for (const c of top) {
      if (!state.me || state.messages.has(c.id)) continue;
      try {
        await loadChatMessages(c.id);
        const list = state.messages.get(c.id) || [];
        await Promise.all(list.slice(-30).map((m) => plainOf(c.id, m)));
      } catch {}
      await new Promise((r) => setTimeout(r, 120));
    }
    warmWallPrevs();
  };
  if (window.requestIdleCallback) requestIdleCallback(() => { run(); }, { timeout: 900 });
  else setTimeout(run, 250);
}

async function loadChats() {
  const seq = ++loadChatsSeq;
  const { chats } = await api('/api/chats');
  if (seq !== loadChatsSeq) return;
  applyChatsData(chats);
  prefetchTopChats();
}

function refreshActiveHeader() {
  const id = state.activeId;
  if (!id) return;
  const chat = state.chats.find((c) => c.id === id);
  if (!chat) {
    $('.shell').classList.remove('chat-open');
    state.activeId = null;
    $('#chat-body').hidden = true;
    $('#chat-empty').hidden = false;
    scheduleRenderChats();
    return;
  }
  syncChatNotify();
  if (chat.type === 'dm') {
    const peer = state.peers.get(chat.id) || chat.peer;
    if (peer) {
      avatarEl($('#peer-avatar'), peer, 'av-sm');
      setEmojiText($('#peer-name'), peer.displayName || peer.username);
      setPeerStatus(peer);
    }
    applyComposerMode(chat);
    return;
  }
  setEmojiText($('#peer-name'), chat.title);
  groupAvatar($('#peer-avatar'), chat, 'av-sm');
  updateGroupStatus(chat);
  applyComposerMode(chat);
}

const MEDIA_LABEL = { photo: 'Фото', video: 'Видео', voice: 'Голосовое', circle: 'Кружок', file: 'Файл' };

/* авторство всегда считаем по senderId — не доверяем полю mine из ответа или сокета */
function normalizeMessage(m) {
  if (m && state.me && Number.isInteger(m.senderId)) m.mine = m.senderId === state.me.id;
  return m;
}

function isMine(m) {
  return !!(state.me && m && m.senderId === state.me.id);
}

/* @упоминания: ник человека или канала становится кликабельным */
/* @ник, papuz.ru/ник и ссылки на наборы стикеров — один и тот же
   переход: внутри сайта страница не перезагружается */
const TEXT_REF_RE = /(^|[^\w@/])(?:@([a-z0-9_]{3,20})(?![a-z0-9_])|(?:(?:(?:https?:\/\/)?(?:www\.)?stickerpack\.papuz\.ru)\/([a-z0-9_-]{1,40})(?![a-z0-9_-]))|(?:(?:(?:https?:\/\/)?(?:www\.|dev\.)?papuz\.ru)\/pack\/([a-z0-9_-]{1,40})(?![a-z0-9_-]))|(?:(?:(?:https?:\/\/)?(?:www\.|dev\.)?papuz\.ru)\/)([a-z0-9_]{3,20})(?![a-z0-9_]))/gi;

function fillMentions(node, text) {
  if (!text) {
    if (node.textContent) node.textContent = '';
    return;
  }
  if (text.indexOf('@') < 0 && text.indexOf('papuz.ru') < 0) {
    node.textContent = text;
    return;
  }
  node.textContent = '';
  let last = 0;
  TEXT_REF_RE.lastIndex = 0;
  let m;
  while ((m = TEXT_REF_RE.exec(text))) {
    const start = m.index + m[1].length;
    if (start > last) node.append(document.createTextNode(text.slice(last, start)));
    const shown = m[0].slice(m[1].length);
    if (m[2]) {
      const name = m[2].toLowerCase();
      const ref = document.createElement('span');
      ref.className = 'mention';
      ref.dataset.username = name;
      ref.textContent = '@' + m[2];
      node.append(ref);
    } else if (m[3] || m[4]) {
      const ref = (m[3] || m[4]).toLowerCase();
      const a = document.createElement('a');
      a.className = 'mention pack-link';
      a.href = `/pack/${ref}`;
      a.dataset.packRef = ref;
      a.textContent = shown;
      node.append(a);
    } else {
      const name = m[5].toLowerCase();
      const a = document.createElement('a');
      a.className = 'mention nick-link';
      a.href = '/' + name;
      a.dataset.username = name;
      a.textContent = shown;
      node.append(a);
    }
    last = start + shown.length;
  }
  if (last < text.length) node.append(document.createTextNode(text.slice(last)));
}

/* служебные сообщения о составе — в каналах их не показываем */
function isChannelMemberNotice(m) {
  if (m?.kind !== 'system') return false;
  const body = m.body || '';
  return /(^|\s)добавил(а)?(\s|$)/.test(body)
    || body.endsWith(' больше не в чате')
    || body.endsWith(' из чата');
}

/* слить пачку сообщений с кэшем по id: ничего не теряем и не дублируем */
function mergeMessages(chatId, incoming) {
  const byId = new Map();
  for (const m of incoming) byId.set(m.id, normalizeMessage(m));
  for (const m of state.messages.get(chatId) || []) {
    if (!byId.has(m.id)) byId.set(m.id, m);
  }
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

async function decryptPreviews() {
  const label = MEDIA_LABEL;
  const pending = state.chats.filter((c) => c.lastMessage && !state.preview.has(c.id));
  if (!pending.length) return;
  let changed = false;
  await Promise.all(pending.map(async (c) => {
    if (state.preview.has(c.id)) return;
    if (c.lastMessage.media) {
      state.preview.set(c.id, label[c.lastMessage.media] || 'Вложение');
      changed = true;
      return;
    }
    if (!c.lastMessage.body) return;
    const msgId = c.lastMessage.id;
    const raw = await plainOf(c.id, msgId ? { id: msgId, body: c.lastMessage.body } : { id: `p${c.id}`, body: c.lastMessage.body });
    state.preview.set(c.id, msgPreviewText(raw) || 'Ответ');
    changed = true;
  }));
  if (changed) scheduleRenderChats();
}

let chatsFrame = 0;

/* presence и профили приходят пачкой — рисуем не чаще одного раза за кадр */
function scheduleRenderChats() {
  if (chatsFrame) return;
  chatsFrame = requestAnimationFrame(() => {
    chatsFrame = 0;
    renderChats();
  });
}

function makeChatItem(c) {
  const btn = document.createElement('button');
  btn.className = 'chat-item is-new';
  btn.dataset.chat = String(c.id);

  const avWrap = document.createElement('span');
  avWrap.className = 'chat-av';
  const av = document.createElement('span');
  avWrap.append(av);

  const body = document.createElement('div');
  body.className = 'chat-item-body';

  const top = document.createElement('div');
  top.className = 'chat-item-top';
  const name = document.createElement('span');
  name.className = 'chat-item-name';
  const time = document.createElement('span');
  time.className = 'chat-item-time';
  top.append(name, time);

  const bottom = document.createElement('div');
  bottom.className = 'chat-item-bottom';
  const last = document.createElement('div');
  last.className = 'chat-item-last';
  /* бейдж всегда в разметке: показываем его классом, без пересборки пункта */
  const badge = document.createElement('span');
  badge.className = 'badge';
  badge.hidden = true;
  bottom.append(last, badge);
  body.append(top, bottom);
  btn.append(avWrap, body);

  btn._ui = { av, avWrap, name, time, last, badge, avKey: '' };
  btn.addEventListener('click', () => openChat(c.id));
  return btn;
}

function paintChatPresence(avWrap, peer) {
  let badge = avWrap.querySelector('.presence-dot');
  if (!peer) { badge?.remove(); return; }
  const nextTitle = peer.online ? 'В сети' : (peer.lastSeen ? `Был(а) ${relTime(peer.lastSeen)}` : 'Не в сети');
  if (!badge) {
    badge = presenceBadge(peer);
    if (badge) avWrap.append(badge);
    return;
  }
  const on = !!peer.online;
  if (badge.classList.contains('on') !== on) {
    badge.classList.toggle('on', on);
    badge.classList.toggle('off', !on);
  }
  if (badge.title !== nextTitle) {
    badge.title = nextTitle;
    badge.setAttribute('aria-label', nextTitle);
  }
}

function paintChatLast(last, c, dmPeer) {
  last.textContent = '';
  last.style.color = '';
  if (!c.lastMessage) {
    const tag = c.type === 'group' ? `${c.members} участн.` : c.type === 'channel' ? `${c.members} подписч.` : (dmPeer?.online ? 'в сети' : 'нет сообщений');
    last.textContent = tag;
    last.style.color = c.type === 'dm' && dmPeer?.online ? 'var(--mint)' : '';
    return;
  }
  if (c.lastMessage.kind === 'system') {
    if (c.type === 'channel' && isChannelMemberNotice(c.lastMessage)) {
      last.textContent = `${c.members} ${plural(c.members, 'подписчик', 'подписчика', 'подписчиков')}`;
    } else {
      setEmojiText(last, c.lastMessage.body);
    }
    return;
  }
  if (c.lastMessage.kind === 'sticker') {
    last.textContent = c.lastMessage.mine ? 'ты: Стикер' : 'Стикер';
    return;
  }
  let who = '';
  if (c.type !== 'channel') {
    if (c.lastMessage.mine) who = 'ты: ';
    else if (c.type === 'group') who = `${c.lastMessage.senderName}: `;
  }
  const t = document.createElement('span');
  const cached = state.preview.get(c.id);
  setEmojiText(t, cached || (c.lastMessage.media ? 'Вложение' : 'зашифрованное сообщение'));
  if (who) {
    const p = document.createElement('b');
    setEmojiText(p, who);
    last.append(p);
  }
  /* в личных чатах видно, прочитал ли собеседник последнее сообщение:
     одна галочка — отправлено, две — прочитано */
  if (c.type === 'dm' && c.lastMessage.mine) {
    last.append(ticksEl((c.peerRead || 0) >= c.lastMessage.id));
  }
  last.append(t);
}

function paintChatItem(btn, c, i, dmPeer) {
  const ui = btn._ui;
  const isAct = c.id === state.activeId;
  if (btn._act !== isAct) {
    btn._act = isAct;
    btn.classList.toggle('is-active', isAct);
  }
  const ci = i < 8 ? i : 8;
  if (btn._ci !== ci) {
    btn._ci = ci;
    btn.style.setProperty('--i', String(ci));
  }

  const avKey = c.type === 'dm'
    ? `d|${dmPeer?.avatar || ''}|${dmPeer?.displayName || dmPeer?.username || c.title || ''}`
    : `g|${c.avatar || ''}|${c.title || ''}`;
  const lm = c.lastMessage;
  /* presence и сокет дёргают список часто: если у пункта ничего не
     изменилось, не трогаем его DOM и не пересобираем предпросмотр */
  const sig = [
    c.id === state.activeId ? 1 : 0, c.type, c.title || '', c.avatar || '', c.members || 0,
    Number(c.unread) || 0, state.preview.get(c.id) || '', avKey,
    Number(c.peerRead) || 0,
    lm ? `${lm.id}|${lm.at}|${lm.kind || ''}|${lm.mine ? 1 : 0}|${lm.senderName || ''}|${lm.media || ''}|${lm.kind === 'system' ? (lm.body || '') : ''}` : '',
    dmPeer ? `${dmPeer.online ? 1 : 0}|${dmPeer.lastSeen || 0}|${dmPeer.displayName || ''}|${dmPeer.username || ''}` : '',
  ].join('\u0001');
  if (btn._sig === sig) return;
  btn._sig = sig;

  if (ui.avKey !== avKey) {
    ui.avKey = avKey;
    if (c.type === 'dm') avatarEl(ui.av, dmPeer || { displayName: c.title }, 'av-md');
    else groupAvatar(ui.av, c, 'av-md');
  }
  paintChatPresence(ui.avWrap, c.type === 'dm' ? dmPeer : null);

  setEmojiText(ui.name, c.type === 'dm' ? (dmPeer?.displayName || c.title || 'Чат') : c.title);
  ui.time.textContent = c.lastMessage ? hhmm(c.lastMessage.at) : '';
  paintChatLast(ui.last, c, dmPeer);

  const unread = Number(c.unread) || 0;
  btn.classList.toggle('has-unread', unread > 0);
  if (unread > 0) {
    const text = unread > 99 ? '99+' : String(unread);
    if (ui.badge.hidden || ui.badge.textContent !== text) {
      ui.badge.textContent = text;
      ui.badge.title = `непрочитанных: ${unread}`;
      ui.badge.hidden = false;
      ui.badge.classList.remove('pop');
      requestAnimationFrame(() => { if (!ui.badge.hidden) ui.badge.classList.add('pop'); });
    }
  } else if (!ui.badge.hidden) {
    ui.badge.hidden = true;
    ui.badge.classList.remove('pop');
  }
}

function renderChats() {
  const list = $('#chat-list');
  if (!list) return;
  /* предпросмотр канала без подписки в списке чатов не показываем */
  const visible = state.chats.filter((c) => !c.preview);

  if (!visible.length) {
    const empty = list.querySelector('#empty-list') || buildEmpty();
    if (list.childElementCount !== 1 || list.firstElementChild !== empty) {
      list.replaceChildren(empty);
    }
    return;
  }

  const known = new Map();
  for (const el of list.children) {
    if (el.dataset.chat) known.set(el.dataset.chat, el);
  }

  const nodes = visible.map((c, i) => {
    const key = String(c.id);
    let btn = known.get(key);
    if (!btn) btn = makeChatItem(c);
    known.delete(key);
    paintChatItem(btn, c, i, c.type === 'dm' ? (state.peers.get(c.id) || c.peer) : null);
    return btn;
  });

  /* список тот же — не дёргаем DOM зря */
  const same = list.childElementCount === nodes.length
    && nodes.every((node, i) => list.children[i] === node);
  if (same) return;

  const scrollTop = list.scrollTop;
  let next = list.firstElementChild;
  for (const node of nodes) {
    if (node === next) { next = next.nextElementSibling; continue; }
    list.insertBefore(node, next);
  }
  while (next) {
    const after = next.nextElementSibling;
    next.remove();
    next = after;
  }
  if (list.scrollTop !== scrollTop) list.scrollTop = scrollTop;
}

$('#chat-list').addEventListener('animationend', (e) => {
  if (e.animationName === 'itemIn') e.target.classList.remove('is-new');
});

/* короткое появление списка — только когда возвращаемся из чата или настроек */
function replayChatsIntro() {
  const list = $('#chat-list');
  const items = list ? [...list.querySelectorAll('.chat-item')] : [];
  if (!items.length) return;
  items.forEach((el, i) => {
    el.classList.remove('is-new');
    el.style.setProperty('--i', String(i));
  });
  void list.offsetWidth;
  items.forEach((el) => el.classList.add('is-new'));
}

function buildEmpty() {
  const d = document.createElement('div');
  d.className = 'empty-list';
  d.id = 'empty-list';
  d.innerHTML = '<div class="empty-glyph">◍</div><p class="empty-title">Пока тихо</p><p class="empty-text">Найди человека по нику — и начните первое «привет».</p>';
  return d;
}

/* --------------------------------------------------------------- чат */

/* нижняя часть чата: обычный ввод, запрет писать в канале или подписка */
let lastComposerModeKey = '';
function applyComposerMode(chat) {
  if (!chat) return;
  const preview = !!chat.preview;
  const channelMember = chat.type === 'channel' && chat.role === 'member';
  const modeKey = preview ? 'p' : channelMember ? 'c' : 'w';
  if (modeKey === lastComposerModeKey) {
    fitInput();
    return;
  }
  lastComposerModeKey = modeKey;
  const readOnly = preview || channelMember;
  $('#composer').hidden = preview;
  $('#ch-sub').hidden = !preview;
  $('#msg-input').disabled = readOnly;
  $('#btn-attach').hidden = readOnly;
  $('#btn-peer').hidden = preview;
  $('#btn-chat-more').hidden = preview;
  if (preview) $('#msg-input').placeholder = 'Вы не подписаны на канал';
  else if (channelMember) $('#msg-input').placeholder = 'В канале пишут только админы';
  else $('#msg-input').placeholder = 'Сообщение…';
  fitInput();
}

/* «печатает…»: точки занимают своё место над композером, а не поверх сообщения */
function setTyping(on) {
  const el = $('#typing');
  const list = $('#messages');
  const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
  el.hidden = !on;
  el.classList.toggle('on', on);
  $('#chat-body').classList.toggle('typing-on', on);
  if (on && nearBottom) requestAnimationFrame(() => { list.scrollTop = list.scrollHeight; });
}

/* убираем «печатает…» вместе с его таймером: при смене чата, обрыве связи
   и выходе — иначе индикатор остаётся висеть навсегда */
function clearTyping() {
  clearTimeout(state.typingTimers.get('show'));
  state.typingTimers.delete('show');
  setTyping(false);
}

/* высота нижней панели: лента заканчивается над композером, поэтому
   сообщения не выглядывают из-под стекла. Замеряем панель сразу после
   показа чата, до прокрутки вниз. */
let lastComposerH = -1;
function syncComposerHeight() {
  if ($('#chat-body')?.hidden) return lastComposerH;
  const bar = [$('#composer'), $('#ch-sub')].find((el) => el && !el.hidden);
  const h = bar ? Math.round(bar.getBoundingClientRect().height) : 0;
  if (h !== lastComposerH) {
    lastComposerH = h;
    $('#chat-body').style.setProperty('--composer-h', h + 'px');
  }
  return h;
}

/* лента держится за низ, когда меняется высота окна, панели ввода или
   адресной строки. Если человек читает историю выше, вниз не тянем. */
let messagesAtBottom = true;

{
  const list = $('#messages');
  const bars = [$('#composer'), $('#ch-sub')].filter(Boolean);
  let raf = 0;
  let lastListH = 0;
  const measure = () => {
    if ($('#chat-body')?.hidden) return;
    const prevH = lastComposerH;
    const nextH = syncComposerHeight();
    const curListH = list.clientHeight;
    if (!messagesAtBottom || (nextH === prevH && curListH === lastListH)) {
      lastListH = curListH;
      return;
    }
    lastListH = curListH;
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => { list.scrollTop = list.scrollHeight; });
  };
  const ro = new ResizeObserver(measure);
  const mo = new MutationObserver(measure);
  for (const el of bars) {
    ro.observe(el);
    mo.observe(el, { attributes: true, attributeFilter: ['hidden'] });
  }
  /* высота ленты меняется, когда браузер показывает/прячет адресную
     строку или клавиатуру: внизу не должно оставаться недокрутки */
  ro.observe(list);
  window.addEventListener('resize', () => { cachedInputW = 0; }, { passive: true });
  measure();
}

/* сообщения чата грузим заранее: по касанию пункта списка и перед показом
   самого чата. Одна и та же загрузка не запускается дважды. */
const chatPrefetch = new Map();
let openSeq = 0;
let openingChatId = null;

const chatSyncAt = new Map();
function syncChatDelta(chatId, { force = false } = {}) {
  const list = state.messages.get(chatId);
  if (!list || !list.length) return Promise.resolve();
  const nowMs = Date.now();
  if (!force && nowMs - (chatSyncAt.get(chatId) || 0) < 2500) return Promise.resolve();
  chatSyncAt.set(chatId, nowMs);
  const lastId = list[list.length - 1].id;
  return api(`/api/chats/${chatId}/messages?after=${lastId}`).then(async ({ messages }) => {
    if (!messages?.length) return;
    const before = state.messages.get(chatId) || [];
    const merged = mergeMessages(chatId, messages);
    if (merged.length === before.length) return;
    state.messages.set(chatId, merged);
    if (state.activeId === chatId && openingChatId !== chatId) {
      const wrap = $('#messages');
      const nearBottom = wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight < 80;
      await renderMessages(chatId, { keepScroll: !nearBottom });
    }
  }).catch(() => {});
}

function loadChatMessages(chatId) {
  if (state.messages.has(chatId)) {
    syncChatDelta(chatId);
    return Promise.resolve();
  }
  const pending = chatPrefetch.get(chatId);
  if (pending) return pending;
  const p = api(`/api/chats/${chatId}/messages`)
    .then(({ messages }) => {
      chatSyncAt.set(chatId, Date.now());
      state.messages.set(chatId, mergeMessages(chatId, messages));
    })
    .finally(() => chatPrefetch.delete(chatId));
  chatPrefetch.set(chatId, p);
  return p;
}

$('#chat-list').addEventListener('pointerdown', (e) => {
  const item = e.target.closest('.chat-item[data-chat]');
  if (!item) return;
  loadChatMessages(Number(item.dataset.chat)).catch(() => {});
}, { passive: true });

async function openChat(chatId) {
  const seq = ++openSeq;
  const prevActive = state.activeId;
  state.activeId = chatId;
  saveLastChatId(chatId);
  openingChatId = chatId;
  closeChatMore();
  closeStickers();
  clearReply();

  const chat = state.chats.find((c) => c.id === chatId);
  const peer = state.peers.get(chatId) || chat?.peer || null;
  const isGroup = chat && chat.type !== 'dm';

  /* на телефоне старый чат уезжает сразу: пока новый не готов, показываем
     список, а не чужую переписку и не пустые обои */
  if (prevActive && prevActive !== chatId && window.innerWidth <= 860) {
    $('.shell').classList.remove('chat-open');
  }
  /* при переходе в другой чат старый «печатает…» не должен висеть */
  clearTyping();

  if (isGroup) {
    groupAvatar($('#peer-avatar'), chat, 'av-sm');
    setEmojiText($('#peer-name'), chat.title);
    $('#chat-lock').style.display = 'none';
    updateGroupStatus(chat);
    if (!chat.preview) {
      loadMembers(chatId).then(() => {
        if (state.activeId === chatId) updateGroupStatus(chat);
      }).catch(() => {});
    }
  } else if (peer) {
    avatarEl($('#peer-avatar'), peer, 'av-sm');
    setEmojiText($('#peer-name'), peer.displayName || peer.username);
    setPeerStatus(peer);
    $('#chat-lock').style.display = '';
    $('#chat-lock').classList.toggle('off', !peer.pubKey);
    $('#chat-lock').title = peer.pubKey ? 'Сквозное шифрование включено' : 'У собеседника нет ключей';
  }
  applyComposerMode(chat);
  syncChatNotify();

  scheduleRenderChats();

  /* чат показываем только после того, как сообщения загружены и расшифрованы:
     так нет ни пустых обоев, ни старых сообщений другого чата */
  try {
    if (state.messages.has(chatId)) syncChatDelta(chatId);
    else await loadChatMessages(chatId);
  } catch {
    if (openingChatId === chatId) openingChatId = null;
    if (seq === openSeq && state.activeId === chatId) toast('Не удалось загрузить сообщения');
    return;
  }
  if (seq !== openSeq || state.activeId !== chatId) {
    if (openingChatId === chatId) openingChatId = null;
    return;
  }

  const shown = await renderMessages(chatId, { reveal: true });
  if (openingChatId === chatId) openingChatId = null;
  if (shown && seq === openSeq && state.activeId === chatId && !chat?.preview) markRead(chatId);
}

function updateGroupStatus(chat) {
  const el = $('#peer-status');
  el.classList.remove('on');
  const subs = chat.type === 'channel'
    ? `${chat.members} ${plural(chat.members, 'подписчик', 'подписчика', 'подписчиков')}`
    : `${chat.members} ${plural(chat.members, 'участник', 'участника', 'участников')}`;
  const canEdit = chat.role === 'owner' || chat.role === 'admin';
  if (chat.type === 'channel' && chat.username) el.textContent = `@${chat.username} · ${subs}`;
  else if (chat.type === 'channel' && canEdit) el.textContent = `${subs} · задать юзернейм`;
  else el.textContent = subs;
}

async function loadMembers(chatId) {
  const { chat, members } = await api(`/api/chats/${chatId}/info`);
  state.members.set(chatId, members);
  const local = state.chats.find((c) => c.id === chatId);
  if (local) Object.assign(local, chat);
  if (state.activeId === chatId) updateGroupStatus(chat);
  return { chat, members };
}

function setPeerStatus(peer) {
  const el = $('#peer-status');
  const next = peerStatusText(peer);
  if (el.textContent !== next) el.textContent = next;
  const on = !!peer.online;
  if (el.classList.contains('on') !== on) el.classList.toggle('on', on);
}

function setPeerSheetStatus(peer) {
  const el = $('#p-status');
  if (!el) return;
  el.textContent = peerStatusText(peer);
  const pill = el.closest('.status-pill');
  if (!pill) return;
  pill.classList.toggle('off', !peer.online);
}

/* --------------------------------------------------------- медиа в чате */

const MEDIA_CACHE_MAX_ITEMS = 24;
const MEDIA_CACHE_MAX_BYTES = 32 * 1024 * 1024;
let activeLightboxMediaId = 0;

const lazyIO = new IntersectionObserver((entries) => {
  for (const en of entries) {
    if (!en.isIntersecting) continue;
    lazyIO.unobserve(en.target);
    en.target.__load?.();
  }
}, { root: null, rootMargin: '200px 0px' });

const mediaVisIO = new IntersectionObserver((entries) => {
  for (const en of entries) {
    const el = en.target;
    const v = el.__video;
    if (!v) continue;
    if (!en.isIntersecting) {
      if (player.circle?.v !== v && document.fullscreenElement !== el && !v.paused) {
        try { v.pause(); } catch {}
      }
    } else if (el.classList.contains('media-circle') && el.dataset.ready === '1' && !document.hidden && state.activeId && !$('#chat-body')?.hidden && !player.circle) {
      if (v.paused) v.play().catch(() => {});
    }
  }
}, { root: $('#messages'), threshold: 0.02 });

function touchMediaCache(id) {
  if (!state.blobs.has(id)) return;
  const url = state.blobs.get(id);
  state.blobs.delete(id);
  state.blobs.set(id, url);
  if (state.rawBlobs.has(id)) {
    const rb = state.rawBlobs.get(id);
    state.rawBlobs.delete(id);
    state.rawBlobs.set(id, rb);
  }
}

function evictMediaCache() {
  if (state.blobs.size <= MEDIA_CACHE_MAX_ITEMS) {
    let bytes = 0;
    for (const b of state.rawBlobs.values()) bytes += b?.size || 0;
    if (bytes <= MEDIA_CACHE_MAX_BYTES) return;
  }
  const activeUrls = new Set();
  const listEl = $('#messages');
  if (listEl && !$('#chat-body')?.hidden) {
    for (const node of listEl.querySelectorAll('[data-blob-url]')) {
      if (node.dataset.blobUrl) activeUrls.add(node.dataset.blobUrl);
    }
  }
  let totalBytes = 0;
  for (const b of state.rawBlobs.values()) totalBytes += b?.size || 0;

  for (const [id, url] of [...state.blobs.entries()]) {
    if (state.blobs.size <= MEDIA_CACHE_MAX_ITEMS && totalBytes <= MEDIA_CACHE_MAX_BYTES) break;
    if (id === player.item?.media?.id || id === player.circle?.media?.id || id === activeLightboxMediaId) continue;
    if (activeUrls.has(url)) continue;
    const rb = state.rawBlobs.get(id);
    if (rb) totalBytes -= rb.size || 0;
    state.rawBlobs.delete(id);
    state.blobs.delete(id);
    try { URL.revokeObjectURL(url); } catch {}
  }
}

function pauseFeedVideos({ release = false } = {}) {
  const wrap = $('#messages');
  if (!wrap) return;
  for (const v of wrap.querySelectorAll('video')) {
    if (player.circle?.v === v) continue;
    if (document.fullscreenElement && document.fullscreenElement.contains(v)) continue;
    try { v.pause(); } catch {}
    if (release) {
      try {
        v.removeAttribute('src');
        v.removeAttribute('poster');
        v.load?.();
      } catch {}
    }
  }
}

function resumeVisibleCircles() {
  if (document.hidden || !state.activeId || $('#chat-body')?.hidden || player.circle) return;
  const wrap = $('#messages');
  if (!wrap) return;
  const lr = wrap.getBoundingClientRect();
  for (const box of wrap.querySelectorAll('.media-circle[data-ready="1"]')) {
    const v = box.__video;
    if (!v || !v.paused) continue;
    const r = box.getBoundingClientRect();
    if (r.bottom >= lr.top && r.top <= lr.bottom) v.play().catch(() => {});
  }
}

async function mediaBlob(chatId, media) {
  const res = await fetch(`/api/media/${media.id}`, { credentials: 'same-origin' });
  if (!res.ok) throw new Error('Файл недоступен');
  let blob = await res.blob();
  if (media.enc) {
    const key = await getChatKey(chatId);
    if (!key) throw new Error('Нет ключа шифрования');
    blob = await M.decryptBlob(key, blob, media.mime);
  } else if (blob.type !== media.mime) {
    blob = new Blob([blob], { type: media.mime });
  }
  return blob;
}

async function mediaURL(chatId, media) {
  if (state.blobs.has(media.id)) {
    touchMediaCache(media.id);
    return state.blobs.get(media.id);
  }
  const blob = await mediaBlob(chatId, media);
  if (media.kind === 'circle' || media.kind === 'voice' || /webm/i.test(media.mime || '')) {
    state.rawBlobs.set(media.id, blob);
  }
  const url = URL.createObjectURL(blob);
  state.blobs.set(media.id, url);
  evictMediaCache();
  return url;
}

/* Firefox пишет webm с «неизвестным» размером сегмента — Chrome такой файл
   напрямую не проигрывает (ошибка сети на первой секунде). Если родной плеер
   не справился, перезагружаем тот же файл через MediaSource: он читает такой
   контейнер нормально и заодно знает длительность. */
function mseType(blob) {
  const t = blob?.type || '';
  if (!/webm/i.test(t)) return '';
  return /video/i.test(t) ? 'video/webm; codecs="vp8, opus"' : 'audio/webm; codecs="opus"';
}

async function playThroughMse(el, blob, type) {
  if (!window.MediaSource || !MediaSource.isTypeSupported(type)) return false;
  try {
    const ms = new MediaSource();
    el.src = URL.createObjectURL(ms);
    await new Promise((resolve, reject) => {
      ms.addEventListener('sourceopen', resolve, { once: true });
      setTimeout(() => reject(new Error('sourceopen')), 5000);
    });
    const sb = ms.addSourceBuffer(type);
    const data = await blob.arrayBuffer();
    await new Promise((resolve, reject) => {
      sb.addEventListener('updateend', resolve, { once: true });
      sb.addEventListener('error', () => reject(new Error('append')), { once: true });
      try { sb.appendBuffer(data); } catch (err) { reject(err); }
    });
    if (ms.readyState === 'open') ms.endOfStream();
    return true;
  } catch {
    return false;
  }
}

async function attachMedia(el, chatId, media, { autoplay = false } = {}) {
  const url = await mediaURL(chatId, media);
  const blob = state.rawBlobs.get(media.id);
  el.__mse = false;
  el.src = url;
  if (autoplay) el.play().catch(() => {});
  const type = mseType(blob);
  if (!type) return;
  const onError = async () => {
    el.removeEventListener('error', onError);
    if (el.__mse) return;
    el.__mse = true;
    const at = el.currentTime;
    if (!(await playThroughMse(el, blob, type))) return;
    try { if (at > 0.1) el.currentTime = at; } catch { /* поток ещё не готов */ }
    el.play().catch(() => {});
    if (el === player.audio) syncPlayer();
  };
  el.addEventListener('error', onError);
}

function mediaPlaceholder(text, cls = 'media-file') {
  const row = document.createElement('div');
  row.className = cls;
  const ico = document.createElement('div');
  ico.className = cls === 'media-file' ? 'f-ico' : 'ph';
  if (cls === 'media-file') ico.textContent = '!';
  const body = document.createElement('div');
  body.className = cls === 'media-file' ? 'f-body' : '';
  const name = document.createElement('div');
  name.className = cls === 'media-file' ? 'f-name' : 'a-time';
  name.textContent = text;
  body.append(name);
  row.append(ico, body);
  return row;
}

/* ------------------------------------------------------------ иконки */

const SVGNS = 'http://www.w3.org/2000/svg';
const ICONS = {
  play: { fill: ['M6.8 5.4c0-1.1 1.2-1.7 2.1-1.1l8.3 6.6c.7.6.7 1.6 0 2.2l-8.3 6.6c-.9.7-2.1 0-2.1-1.1V5.4Z'] },
  pause: { fill: ['M8.2 4.6h2.9c.5 0 .9.4.9.9v13c0 .5-.4.9-.9.9H8.2a.9.9 0 0 1-.9-.9v-13c0-.5.4-.9.9-.9Zm5.7 0h2.9c.5 0 .9.4.9.9v13c0 .5-.4.9-.9.9h-2.9a.9.9 0 0 1-.9-.9v-13c0-.5.4-.9.9-.9Z'] },
  send: { stroke: ['M19.6 4.4 13.2 22.8 9.5 14.5 1.2 10.8Z', 'M19.6 4.4 9.5 14.5'] },
  mic: { fill: ['M12 3.2a2.95 2.95 0 0 0-2.95 2.95v5.6a2.95 2.95 0 0 0 5.9 0v-5.6A2.95 2.95 0 0 0 12 3.2Z'], stroke: ['M6.2 11.4a5.8 5.8 0 0 0 11.6 0', 'M12 17.2v3.3', 'M8.9 20.5h6.2'] },
  attach: { stroke: ['M16.6 7.6 9.2 15a3.3 3.3 0 0 0 4.6 4.6l6.3-6.3a5.4 5.4 0 0 0-7.7-7.6L6 12.1'] },
  photo: { stroke: ['M5.6 4.4h12.8a1.8 1.8 0 0 1 1.8 1.8v11.6a1.8 1.8 0 0 1-1.8 1.8H5.6a1.8 1.8 0 0 1-1.8-1.8V6.2a1.8 1.8 0 0 1 1.8-1.8Z', 'M3.9 16.4 8.7 11.6l3.4 3.4 2.4-2.4 4.8 4.8', 'M15.4 8.6h.01'] },
  video: { stroke: ['M3.6 8.4A2.4 2.4 0 0 1 6 6h7a2.4 2.4 0 0 1 2.4 2.4v7.2A2.4 2.4 0 0 1 13 18H6a2.4 2.4 0 0 1-2.4-2.4Z', 'M15.4 11l4.2-2.5c.6-.3 1.4 0 1.4.8v5.4c0 .8-.8 1.1-1.4.8L15.4 13Z'] },
  file: { stroke: ['M7.2 3.6h6l4.2 4.2V20a.8.8 0 0 1-.8.8H7.2a.8.8 0 0 1-.8-.8V4.4a.8.8 0 0 1 .8-.8Z', 'M13.2 3.6v4.6h4.4'] },
  circle: { stroke: ['M12 3.7a8.3 8.3 0 1 0 0 16.6 8.3 8.3 0 0 0 0-16.6Z', 'M10.2 9.4v5.2l4.3-2.6Z'] },
  trash: { stroke: ['M5.4 7.2h13.2', 'M9.7 7.2V5.5a1.3 1.3 0 0 1 1.3-1.3h2a1.3 1.3 0 0 1 1.3 1.3v1.7', 'M7 7.2l.8 11.4a1.3 1.3 0 0 0 1.3 1.2h5.8a1.3 1.3 0 0 0 1.3-1.2L17 7.2', 'M10.4 10.7v5.6M13.6 10.7v5.6'] },
  close: { stroke: ['M6.4 6.4 17.6 17.6M17.6 6.4 6.4 17.6'] },
  flip: { stroke: ['M4.4 9.8A7.9 7.9 0 0 1 18.4 8', 'M19.6 14.2A7.9 7.9 0 0 1 5.6 16', 'M4.4 5.6v4.2h4.2', 'M19.6 18.4v-4.2h-4.2'] },
  dots: { stroke: ['M12 6.1h.01', 'M12 12h.01', 'M12 17.9h.01'], wide: true },
  note: { stroke: ['M9.3 17.2V7l7.4-1.5v9.9', 'M9.3 17.2a2.3 2.3 0 1 1-4.6 0 2.3 2.3 0 0 1 4.6 0Z', 'M16.7 15.4a2.3 2.3 0 1 1-4.6 0 2.3 2.3 0 0 1 4.6 0Z'] },
  download: { stroke: ['M12 4v10m0 0 3.6-3.6M12 14l-3.6-3.6M5 16v2.5A1.5 1.5 0 0 0 6.5 20h11a1.5 1.5 0 0 0 1.5-1.5V16'] },
  expand: { stroke: ['M4.5 9.5v-4a1 1 0 0 1 1-1h4M19.5 9.5v-4a1 1 0 0 0-1-1h-4M4.5 14.5v4a1 1 0 0 0 1 1h4M19.5 14.5v4a1 1 0 0 1-1 1h-4'] },
  sound: { stroke: ['M4.5 10v4h2.8l3.9 3.2V6.8L7.3 10H4.5Z', 'M15.7 8.8a4.4 4.4 0 0 1 0 6.4'] },
  mute: { stroke: ['M4.5 10v4h2.8l3.9 3.2V6.8L7.3 10H4.5Z', 'M15.5 10l4 4m0-4-4 4'] },
  check: { stroke: ['M4 12.6 8 16.6 15.4 7.4'] },
  checks: { stroke: ['M3.2 12.6 7.2 16.6 14.6 7.4', 'M11 12.6l4 4L22.4 7.4'] },
  star: { fillRule: 'evenodd', fill: ['M12 2L14.82 8.12L21.51 8.91L16.57 13.48L17.88 20.09L12 16.8L6.12 20.09L7.43 13.48L2.49 8.91L9.18 8.12ZM12 6.8L13.47 9.98L16.95 10.39L14.38 12.77L15.06 16.21L12 14.5L8.94 16.21L9.62 12.77L7.05 10.39L10.53 9.98Z'] },
  starFill: { fill: ['M12 2L14.82 8.12L21.51 8.91L16.57 13.48L17.88 20.09L12 16.8L6.12 20.09L7.43 13.48L2.49 8.91L9.18 8.12Z'] },
  clock: { stroke: ['M12 3.7a8.3 8.3 0 1 0 0 16.6 8.3 8.3 0 0 0 0-16.6Z', 'M12 7.7v4.5l2.9 1.8'] },
  smile: { stroke: ['M12 3.7a8.3 8.3 0 1 0 0 16.6 8.3 8.3 0 0 0 0-16.6Z', 'M9 10h.01', 'M15 10h.01', 'M8.6 13.5a4.2 4.2 0 0 0 6.8 0'] },
  reply: { stroke: ['M9 14 4 9l5-5', 'M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5 5.5 5.5 0 0 1-5.5 5.5H11'] },
  copy: { stroke: ['M9 9h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2Z', 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1'] },
  down: { stroke: ['M6 9.5 12 15.5l6-6'] },
  eye: { stroke: ['M2.2 12s3.6-5.8 9.8-5.8 9.8 5.8 9.8 5.8-3.6 5.8-9.8 5.8S2.2 12 2.2 12Z', 'M12 9.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 1 0 0-5Z'] },
};

const ICON_CACHE = new Map();
function icon(name, cls = '') {
  let tpl = ICON_CACHE.get(name);
  if (!tpl) {
    const spec = ICONS[name] || { stroke: [] };
    tpl = document.createElementNS(SVGNS, 'svg');
    tpl.setAttribute('viewBox', '0 0 24 24');
    tpl.setAttribute('class', 'ico');
    tpl.setAttribute('aria-hidden', 'true');
    tpl.setAttribute('fill', 'none');
    for (const d of spec.fill || []) {
      const p = document.createElementNS(SVGNS, 'path');
      p.setAttribute('d', d);
      p.setAttribute('fill', 'currentColor');
      if (spec.fillRule) p.setAttribute('fill-rule', spec.fillRule);
      tpl.append(p);
    }
    for (const d of spec.stroke || []) {
      const p = document.createElementNS(SVGNS, 'path');
      p.setAttribute('d', d);
      p.setAttribute('fill', 'none');
      p.setAttribute('stroke', 'currentColor');
      p.setAttribute('stroke-width', name === 'checks' ? '1.9' : spec.wide ? '2.6' : '1.7');
      p.setAttribute('stroke-linecap', 'round');
      p.setAttribute('stroke-linejoin', 'round');
      tpl.append(p);
    }
    ICON_CACHE.set(name, tpl);
  }
  const svg = tpl.cloneNode(true);
  if (cls) svg.setAttribute('class', `ico ${cls}`);
  return svg;
}

function setIcon(btn, name) {
  if (btn.dataset.icon === name) return;
  btn.dataset.icon = name;
  btn.replaceChildren(icon(name));
}

function setBusy(btn) {
  delete btn.dataset.icon;
  btn.replaceChildren();
  btn.classList.add('busy');
}

/* --------------------------------------------------------- изображения */

function imageNode(chatId, media, onOpen, grid = false) {
  const box = document.createElement('div');
  box.className = 'media-img has-ph';
  if (grid && media.width && media.height) box.style.aspectRatio = '1 / 1';
  const ph = document.createElement('div');
  ph.className = 'ph';
  const img = document.createElement('img');
  img.alt = '';
  img.loading = 'lazy';
  img.decoding = 'async';
  img.addEventListener('load', () => { ph.remove(); box.classList.remove('has-ph'); img.classList.add('on'); });
  box.append(ph, img);
  box.__load = async () => {
    try {
      const u = await mediaURL(chatId, media);
      img.dataset.blobUrl = u;
      img.src = u;
    } catch {
      ph.remove();
      box.classList.remove('has-ph');
      box.append(mediaPlaceholder('Фото не открылось'));
    }
  };
  lazyIO.observe(box);
  box.addEventListener('click', () => onOpen?.(chatId, media));
  return box;
}

/* ------------------------------------------------------------- видео */

function videoNode(chatId, media) {
  const box = document.createElement('div');
  box.className = 'media-video';
  box.style.aspectRatio = media.width && media.height
    ? `${Math.min(media.width / media.height, 1.9)}`
    : '16 / 9';

  const v = document.createElement('video');
  v.playsInline = true;
  v.preload = 'metadata';
  v.setAttribute('playsinline', '');
  box.__video = v;
  mediaVisIO.observe(box);

  const big = document.createElement('button');
  big.type = 'button';
  big.className = 'v-big';
  big.setAttribute('aria-label', 'Смотреть');
  big.append(icon('play'));

  const ctl = document.createElement('div');
  ctl.className = 'v-ctl';
  const track = document.createElement('div');
  track.className = 'v-track';
  const fill = document.createElement('i');
  track.append(fill);
  const time = document.createElement('span');
  time.className = 'v-time';
  time.textContent = M.clock(media.duration || 0);
  const mute = document.createElement('button');
  mute.type = 'button';
  mute.className = 'v-btn';
  mute.setAttribute('aria-label', 'Звук');
  mute.append(icon('sound'));
  const full = document.createElement('button');
  full.type = 'button';
  full.className = 'v-btn';
  full.setAttribute('aria-label', 'Во весь экран');
  full.append(icon('expand'));
  ctl.append(track, time, mute, full);

  box.append(v, big, ctl);

  /* первый кадр в постер — иначе Chrome рисует в углу свой значок «видео» */
  let posterDone = false;
  const grabPoster = () => {
    if (posterDone || !v.videoWidth) return;
    posterDone = true;
    const cv = document.createElement('canvas');
    try {
      const w = Math.min(360, v.videoWidth);
      const h = Math.round((w * v.videoHeight) / v.videoWidth);
      cv.width = w;
      cv.height = h;
      cv.getContext('2d').drawImage(v, 0, 0, w, h);
      v.setAttribute('poster', cv.toDataURL('image/jpeg', 0.72));
    } catch { /* ignore */ } finally {
      cv.width = cv.height = 0;
    }
  };
  v.addEventListener('loadeddata', () => { box.classList.add('ready'); grabPoster(); });
  v.addEventListener('seeked', grabPoster);
  v.addEventListener('error', () => {
    box.replaceWith(mediaPlaceholder('Видео не открылось'));
  });

  let ready = false;
  let lastP = -1;
  let lastTimeTxt = '';
  let lastPlaying = null;
  const sync = () => {
    const d = v.duration || media.duration || 0;
    const p = d ? Math.min(1, v.currentTime / d) : 0;
    const qp = Math.round(p * 1000) / 1000;
    if (qp !== lastP) {
      lastP = qp;
      fill.style.transform = `scaleX(${qp})`;
    }
    const label = v.currentTime > 0.05
      ? `${M.clock(v.currentTime)} / ${M.clock(d)}`
      : M.clock(d);
    if (label !== lastTimeTxt) {
      lastTimeTxt = label;
      time.textContent = label;
    }
    const playing = !v.paused;
    if (playing !== lastPlaying) {
      lastPlaying = playing;
      box.classList.toggle('playing', playing);
      setIcon(big, playing ? 'pause' : 'play');
    }
  };

  const toggle = () => {
    if (v.paused) { v.preload = 'auto'; v.play().catch(() => {}); }
    else v.pause();
  };

  big.addEventListener('click', toggle);
  v.addEventListener('click', toggle);
  v.addEventListener('play', sync);
  v.addEventListener('pause', sync);
  v.addEventListener('timeupdate', sync);
  v.addEventListener('loadedmetadata', () => {
    ready = true;
    sync();
    try { v.currentTime = Math.min(0.04, (v.duration || 1) / 2); } catch { /* ignore */ }
  });
  v.addEventListener('ended', () => { v.currentTime = 0; sync(); });

  track.addEventListener('click', (e) => {
    e.stopPropagation();
    const d = v.duration || media.duration || 0;
    if (!d) return;
    const r = track.getBoundingClientRect();
    v.currentTime = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * d;
  });
  mute.addEventListener('click', (e) => {
    e.stopPropagation();
    v.muted = !v.muted;
    setIcon(mute, v.muted ? 'mute' : 'sound');
  });
  full.addEventListener('click', (e) => {
    e.stopPropagation();
    if (document.fullscreenElement) document.exitFullscreen?.();
    else box.requestFullscreen?.().catch(() => {});
  });

  box.__load = async () => {
    try {
      const u = media.enc ? await mediaURL(chatId, media) : `/api/media/${media.id}`;
      if (media.enc) v.dataset.blobUrl = u;
      v.src = u;
      v.load();
    } catch {
      box.replaceWith(mediaPlaceholder('Видео не открылось'));
    }
  };
  lazyIO.observe(box);
  sync();
  return box;
}

/* ------------------------------------------------------------- плеер */

const player = { audio: null, item: null, circle: null, hooks: null, seq: 0 };
/* пока идёт звонок, музыка, голосовые и кружки не открываются:
   иначе они лезут в микрофон и в звук разговора */
let callActive = false;

function callBlocks(what) {
  if (!callActive) return false;
  toast(what);
  return true;
}

function audioEl() {
  if (player.audio) return player.audio;
  const a = new Audio();
  a.preload = 'auto';
  a.addEventListener('timeupdate', () => syncPlayer());
  a.addEventListener('durationchange', () => syncPlayer());
  a.addEventListener('play', () => { syncPlayer(); startPlayerLoop(); });
  a.addEventListener('pause', () => { stopPlayerLoop(); syncPlayer(); });
  a.addEventListener('ended', () => { stopPlayerLoop(); if (!player.circle) stopPlayer(); });
  player.audio = a;
  return a;
}

function knownDur(media) {
  const d = Number(media?.duration);
  return Number.isFinite(d) && d > 0 ? d : 0;
}

function playerTime() {
  if (player.circle) {
    const v = player.circle.v;
    const own = Number(v.duration);
    return {
      time: v.currentTime,
      dur: Number.isFinite(own) && own > 0 ? own : knownDur(player.circle.media),
      paused: v.paused,
    };
  }
  if (player.item && player.audio) {
    const a = player.audio;
    const own = Number(a.duration);
    return {
      time: a.currentTime,
      dur: Number.isFinite(own) && own > 0 ? own : knownDur(player.item.media),
      paused: a.paused,
    };
  }
  return null;
}

/* timeupdate приходит всего несколько раз в секунду — пока играет,
   двигаем прогресс каждый кадр, чтобы полоска не дёргалась */
let playerRaf = 0;
function playerLoop() {
  playerRaf = 0;
  const st = playerTime();
  if (!st || st.paused) return;
  syncPlayer();
  playerRaf = requestAnimationFrame(playerLoop);
}
function startPlayerLoop() {
  if (!playerRaf) playerRaf = requestAnimationFrame(playerLoop);
}
function stopPlayerLoop() {
  if (playerRaf) cancelAnimationFrame(playerRaf);
  playerRaf = 0;
}

const pFillEl = $('#p-fill');
const pToggleEl = $('#p-toggle');
const audSheetEl = $('#aud');
const audFillEl = $('#aud-fill');
const audKnobEl = $('#aud-knob');
const audCurEl = $('#aud-cur');
const audDurEl = $('#aud-dur');
const audBigEl = $('#aud-big');

function syncPlayer() {
  const st = playerTime();
  if (!st) return;
  const ratio = st.dur ? Math.min(1, Math.max(0, st.time / st.dur)) : 0;
  if (pFillEl) pFillEl.style.transform = `scaleX(${ratio})`;
  if (pToggleEl) setIcon(pToggleEl, st.paused ? 'play' : 'pause');
  player.hooks?.tick?.(st);
  if (audSheetEl && !audSheetEl.hidden) syncSheet(st);
}

function toggleCurrent() {
  if (player.circle) {
    const v = player.circle.v;
    if (v.paused) v.play().catch(() => {});
    else v.pause();
    return;
  }
  if (!player.item) return;
  const a = audioEl();
  if (a.paused) a.play().catch(() => {});
  else a.pause();
}

function stopPlayer() {
  stopPlayerLoop();
  const hooks = player.hooks;
  const c = player.circle;
  if (c) {
    c.v.pause();
    try { c.v.currentTime = 0; } catch { /* ignore */ }
    c.v.muted = true;
    c.v.loop = true;
    c.box.classList.remove('full', 'playing', 'paused');
    c.prog?.setAttribute('stroke-dashoffset', '305.4');
    player.circle = null;
    c.v.play().catch(() => {});
  }
  player.audio?.pause();
  player.item = null;
  player.hooks = null;
  $('#player').hidden = true;
  closeSheet();
  hooks?.reset?.();
}

async function playAudio({ chatId, media, title, sub, message, hooks }) {
  if (callBlocks('Во время звонка музыка и голосовые недоступны')) return;
  const key = `${chatId}:${media.id}`;
  const a = audioEl();
  if (player.item?.key === key) {
    if (a.paused) a.play().catch(() => {});
    else a.pause();
    return;
  }
  stopPlayer();
  const token = ++player.seq;
  try {
    await attachMedia(a, chatId, media);
  } catch {
    hooks?.reset?.();
    return toast('Не удалось включить');
  }
  if (player.seq !== token) return;
  player.item = { key, chatId, media, title, sub, message };
  player.hooks = hooks || null;
  a.muted = false;
  $('#p-title').textContent = title;
  $('#player').hidden = false;
  a.play().catch(() => {});
  syncPlayer();
  startPlayerLoop();
}

function playCircle({ chatId, media, box, v, prog }) {
  if (callBlocks('Во время звонка кружки недоступны')) return;
  if (player.circle?.v === v) {
    if (v.paused) v.play().catch(() => {});
    else v.pause();
    return;
  }
  stopPlayer();
  player.circle = { chatId, media, box, v, prog };
  player.hooks = {
    tick: ({ time, dur }) => {
      prog?.setAttribute('stroke-dashoffset', String(305.4 * (1 - (dur ? Math.min(1, time / dur) : 0))));
      box.classList.toggle('playing', !v.paused);
      box.classList.toggle('paused', v.paused);
    },
  };
  v.muted = false;
  v.loop = false;
  try { v.currentTime = 0; } catch { /* ignore */ }
  box.classList.add('full');
  $('#p-title').textContent = 'Кружок';
  $('#player').hidden = false;
  v.play().catch(() => {});
  syncPlayer();
  startPlayerLoop();
}

/* ---- верхняя плашка ---- */

$('#p-toggle').addEventListener('click', toggleCurrent);
$('#p-close').addEventListener('click', stopPlayer);
$('#p-open').addEventListener('click', () => {
  if (player.circle) {
    player.circle.box.scrollIntoView({ block: 'center', behavior: 'smooth' });
    return;
  }
  if (player.item) openSheet();
});

/* ---- нижняя шторка ---- */

function sheetFillMeta() {
  const it = player.item;
  if (!it) return;
  $('#aud-title').textContent = it.title;
  $('#aud-sub').textContent = it.sub || '';
  $('#aud-cover').replaceChildren(icon(it.media.kind === 'voice' ? 'mic' : 'note'));
  $('#aud-download').hidden = false;
}

function openSheet() {
  if (!player.item) return;
  sheetFillMeta();
  syncSheet(playerTime() || { time: 0, dur: 0, paused: true });
  $('#aud').hidden = false;
  $('#aud-menu').hidden = true;
}

function closeSheet() {
  $('#aud').hidden = true;
  $('#aud-menu').hidden = true;
}

function syncSheet(st) {
  const p = st.dur ? Math.min(1, st.time / st.dur) : 0;
  if (audFillEl) audFillEl.style.width = `${p * 100}%`;
  if (audKnobEl) audKnobEl.style.left = `${p * 100}%`;
  const curTxt = M.clock(st.time);
  const durTxt = M.clock(st.dur);
  if (audCurEl && audCurEl.textContent !== curTxt) audCurEl.textContent = curTxt;
  if (audDurEl && audDurEl.textContent !== durTxt) audDurEl.textContent = durTxt;
  if (audBigEl) setIcon(audBigEl, st.paused ? 'play' : 'pause');
}

function seekTo(clientX) {
  const r = $('#aud-bar').getBoundingClientRect();
  const p = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
  const st = playerTime();
  const target = p * (st?.dur || 0);
  try {
    if (player.circle) player.circle.v.currentTime = target;
    else if (player.item) audioEl().currentTime = target;
  } catch { /* поток без длительности не перематывается */ }
  syncPlayer();
}

$('#aud-backdrop').addEventListener('click', closeSheet);
$('#aud-big').addEventListener('click', toggleCurrent);
$('#aud-more').addEventListener('click', (e) => {
  e.stopPropagation();
  $('#aud-menu').hidden = !$('#aud-menu').hidden;
});
$('#aud-close').addEventListener('click', () => {
  closeSheet();
  stopPlayer();
});
const MIME_EXT = {
  'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a', 'audio/mpeg': 'mp3',
  'video/webm': 'webm', 'video/mp4': 'mp4', 'video/quicktime': 'mov',
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif'
};

function mediaFileName(m) {
  const ext = MIME_EXT[String(m.mime || '').split(';')[0]] || 'bin';
  const base = String(m.name || '').trim();
  if (base && /\.[a-z0-9]{2,5}$/i.test(base)) return base;
  const label = m.kind === 'voice' ? 'Голосовое' : m.kind === 'circle' ? 'Кружок' : 'Файл';
  return `${base || `${label} ${m.id}`}.${ext}`;
}

$('#aud-download').addEventListener('click', async () => {
  const it = player.item;
  if (!it) return;
  $('#aud-menu').hidden = true;
  try {
    const blob = await mediaBlob(it.chatId, it.media);
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = mediaFileName(it.media);
    a.rel = 'noopener';
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 15000);
  } catch (err) {
    toast(err?.message || 'Не удалось скачать');
  }
});
let seeking = false;
$('#aud-bar').addEventListener('pointerdown', (e) => {
  seeking = true;
  $('#aud-bar').setPointerCapture?.(e.pointerId);
  seekTo(e.clientX);
});
$('#aud-bar').addEventListener('pointermove', (e) => { if (seeking) seekTo(e.clientX); });
$('#aud-bar').addEventListener('pointerup', () => { seeking = false; });
$('#aud-bar').addEventListener('pointercancel', () => { seeking = false; });

/* --------------------------------------------------------- подписи */

const MONTHS = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];

function stampFull(at) {
  const d = new Date(at || Date.now());
  return `${d.getDate()} ${MONTHS[d.getMonth()]}. в ${hhmm(at || Date.now())}`;
}

function senderLabel(chatId, msg) {
  if (!msg || msg.mine || msg.senderId === state.me?.id) return 'Вы';
  const chat = state.chats.find((c) => c.id === chatId);
  if (chat?.type === 'dm') return chat.peer?.name || chat.name || 'Собеседник';
  return msg.senderName || 'Участник';
}

function subtitle(chatId, msg) {
  if (!msg) return '';
  return `${senderLabel(chatId, msg)} · ${stampFull(msg.at)}`;
}

function extOf(name) {
  return (String(name || '').split('.').pop() || '').toLowerCase().slice(0, 5);
}

const AUDIO_EXT = new Set(['mp3', 'wav', 'm4a', 'ogg', 'flac', 'aac', 'opus', 'oga', 'weba', 'amr']);
function isAudio(media) {
  return String(media.mime || '').startsWith('audio/') || AUDIO_EXT.has(extOf(media.name));
}

/* ------------------------------------------------------------ кружок */

function circleNode(chatId, media, msg) {
  const box = document.createElement('div');
  box.className = 'media-circle';

  const v = document.createElement('video');
  v.playsInline = true;
  v.muted = true;
  v.loop = true;
  v.preload = 'metadata';
  v.setAttribute('playsinline', '');
  box.__video = v;
  mediaVisIO.observe(box);

  const ring = document.createElementNS(SVGNS, 'svg');
  ring.setAttribute('viewBox', '0 0 100 100');
  ring.setAttribute('class', 'c-ring');
  const track = document.createElementNS(SVGNS, 'circle');
  track.setAttribute('cx', '50');
  track.setAttribute('cy', '50');
  track.setAttribute('r', '48.6');
  track.setAttribute('fill', 'none');
  track.setAttribute('stroke', 'currentColor');
  track.setAttribute('stroke-width', '0.6');
  track.setAttribute('opacity', '.16');
  const prog = document.createElementNS(SVGNS, 'circle');
  prog.setAttribute('cx', '50');
  prog.setAttribute('cy', '50');
  prog.setAttribute('r', '48.6');
  prog.setAttribute('fill', 'none');
  prog.setAttribute('stroke', 'currentColor');
  prog.setAttribute('stroke-width', '0.9');
  prog.setAttribute('stroke-linecap', 'round');
  prog.setAttribute('stroke-dasharray', '305.4');
  prog.setAttribute('stroke-dashoffset', '305.4');
  prog.setAttribute('transform', 'rotate(-90 50 50)');
  prog.setAttribute('class', 'c-prog');
  ring.append(track, prog);

  const badge = document.createElement('span');
  badge.className = 'c-badge';
  badge.textContent = M.clock(media.duration || 0);
  badge.append(icon('sound', 'c-mute'));

  const tap = document.createElement('button');
  tap.type = 'button';
  tap.className = 'c-tap';
  tap.setAttribute('aria-label', 'Кружок');
  tap.append(icon('play', 'c-hint'));

  box.append(v, ring, badge, tap);

  tap.addEventListener('click', () => playCircle({ chatId, media, box, v, prog }));
  v.addEventListener('click', () => playCircle({ chatId, media, box, v, prog }));
  v.addEventListener('timeupdate', () => { if (player.circle?.v === v) syncPlayer(); });
  v.addEventListener('play', () => {
    if (player.circle?.v !== v) return;
    syncPlayer();
    startPlayerLoop();
  });
  v.addEventListener('pause', () => {
    if (player.circle?.v !== v) return;
    stopPlayerLoop();
    syncPlayer();
  });
  v.addEventListener('ended', () => {
    if (player.circle?.v !== v) return;
    stopPlayerLoop();
    player.circle = null;
    player.hooks = null;
    $('#player').hidden = true;
    closeSheet();
    box.classList.remove('full', 'playing', 'paused');
    prog.setAttribute('stroke-dashoffset', '305.4');
    v.muted = true;
    v.loop = true;
    try { v.currentTime = 0; } catch { /* ignore */ }
    v.play().catch(() => {});
  });

  box.__load = async () => {
    try {
      await attachMedia(v, chatId, media, { autoplay: !document.hidden });
      if (v.src?.startsWith('blob:')) v.dataset.blobUrl = v.src;
      box.dataset.ready = '1';
    } catch {
      box.replaceWith(mediaPlaceholder('Кружок не открылся'));
    }
  };
  lazyIO.observe(box);
  return box;
}

/* ----------------------------------------------------------- голосовое */

function voiceNode(chatId, media, msg) {
  const row = document.createElement('div');
  row.className = 'media-audio';

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'a-play';
  btn.setAttribute('aria-label', 'Слушать');
  btn.append(icon('play'));

  const body = document.createElement('div');
  body.className = 'a-body';

  const wave = document.createElement('div');
  wave.className = 'a-wave';
  const base = document.createElement('div');
  base.className = 'a-wave-bars';
  const seed = (media.id * 2654435761) % 97;
  for (let i = 0; i < 30; i++) {
    const bar = document.createElement('i');
    bar.style.height = `${4 + ((seed + i * 37) % 15)}px`;
    base.append(bar);
  }
  const fill = document.createElement('div');
  fill.className = 'a-wave-fill';
  fill.append(base.cloneNode(true));
  wave.append(base, fill);

  const meta = document.createElement('div');
  meta.className = 'a-meta';
  const time = document.createElement('span');
  time.className = 'a-time';
  time.textContent = M.clock(media.duration || 0);
  meta.append(time);

  body.append(wave, meta);
  row.append(btn, body);

  const paint = (p) => {
    const cut = `${Math.max(0, Math.min(1, p)) * 100}%`;
    const clip = `inset(0 calc(100% - ${cut}) 0 0)`;
    fill.style.clipPath = clip;
    fill.style.webkitClipPath = clip;
  };

  const hooks = {
    tick: ({ time: cur, dur, paused }) => {
      const d = dur || media.duration || 0;
      row.classList.remove('busy');
      row.classList.add('active');
      paint(d ? Math.min(1, cur / d) : 0);
      const label = `${M.clock(cur)} · ${M.clock(d)}`;
      if (time.textContent !== label) time.textContent = label;
      setIcon(btn, paused ? 'play' : 'pause');
    },
    reset: () => {
      row.classList.remove('busy', 'active');
      setIcon(btn, 'play');
      paint(0);
      time.textContent = M.clock(media.duration || 0);
    },
  };

  btn.addEventListener('click', () => {
    if (callBlocks('Во время звонка музыка и голосовые недоступны')) return;
    if (player.item?.key !== `${chatId}:${media.id}`) row.classList.add('busy');
    playAudio({ chatId, media, title: 'Голосовое сообщение', sub: subtitle(chatId, msg), message: msg, hooks });
  });

  wave.addEventListener('click', (e) => {
    if (player.item?.key !== `${chatId}:${media.id}`) return;
    const a = audioEl();
    if (!a.duration) return;
    const r = wave.getBoundingClientRect();
    a.currentTime = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * a.duration;
  });
  return row;
}

/* ---------------------------------------------------------------- файл */

const EXT_CLASS = {
  pdf: 'pdf', doc: 'doc', docx: 'doc', txt: 'doc', rtf: 'doc',
  xls: 'xls', xlsx: 'xls', csv: 'xls',
  zip: 'zip', rar: 'zip', '7z': 'zip', gz: 'zip', tar: 'zip',
  mp3: 'audio', wav: 'audio', m4a: 'audio', ogg: 'audio', flac: 'audio',
  mp4: 'video', mov: 'video', mkv: 'video', webm: 'video',
};

function fileCard(media, ext) {
  const ico = document.createElement('span');
  ico.className = 'f-ico ' + (EXT_CLASS[ext] || 'bin');
  ico.textContent = ext || 'file';

  const body = document.createElement('span');
  body.className = 'f-body';
  const nm = document.createElement('span');
  nm.className = 'f-name';
  nm.textContent = media.name || 'файл';
  const sz = document.createElement('span');
  sz.className = 'f-size';
  sz.textContent = M.humanSize(media.size);
  body.append(nm, sz);
  return { ico, body };
}

const MUSIC_EXT_RE = /\.(mp3|wav|m4a|ogg|flac|aac|opus|oga|weba|amr)$/i;

function musicNode(media, chatId, msg) {
  const name = media.name || 'Аудио';
  const ext = extOf(name);
  const base = name.replace(MUSIC_EXT_RE, '') || name;
  const fmt = (AUDIO_EXT.has(ext) ? ext : 'audio').toUpperCase();

  const card = document.createElement('button');
  card.type = 'button';
  card.className = 'media-music';

  const btn = document.createElement('span');
  btn.className = 'm-play';
  btn.append(icon('play'));

  const body = document.createElement('span');
  body.className = 'm-body';
  const nm = document.createElement('span');
  nm.className = 'm-name';
  nm.textContent = base;
  const info = document.createElement('span');
  info.className = 'm-info';
  const sub = document.createElement('span');
  sub.className = 'm-sub';
  sub.textContent = `${fmt} · ${M.humanSize(media.size)}`;
  const time = document.createElement('span');
  time.className = 'm-time';
  info.append(sub, time);
  const bar = document.createElement('span');
  bar.className = 'm-bar';
  const fill = document.createElement('i');
  bar.append(fill);
  body.append(nm, info, bar);
  card.append(btn, body);

  const hooks = {
    tick: ({ time: at, dur, paused }) => {
      card.classList.add('active');
      setIcon(btn, paused ? 'play' : 'pause');
      const p = dur > 0 ? Math.min(1, Math.max(0, at / dur)) : 0;
      fill.style.transform = `scaleX(${p})`;
      time.textContent = dur > 0 ? `${M.clock(at)} / ${M.clock(dur)}` : '';
    },
    reset: () => {
      card.classList.remove('active');
      setIcon(btn, 'play');
      fill.style.transform = 'scaleX(0)';
      time.textContent = '';
    },
  };
  card.addEventListener('click', () => {
    playAudio({ chatId, media, title: name, sub: subtitle(chatId, msg), message: msg, hooks });
  });
  return card;
}

function fileNode(media, chatId, msg) {
  const name = media.name || 'файл';
  const ext = extOf(name);

  if (isAudio(media)) return musicNode(media, chatId, msg);

  const a = document.createElement('a');
  a.className = 'media-file';
  a.href = `/api/media/${media.id}`;
  a.setAttribute('download', name);
  a.rel = 'noopener';
  const { ico, body } = fileCard(media, ext);
  const dl = document.createElement('span');
  dl.className = 'f-dl';
  dl.append(icon('download'));
  a.append(ico, body, dl);
  return a;
}

function mediaBlock(chatId, media, caption, msg) {
  const items = media.filter((m) => m.kind !== 'preview');
  const wrap = document.createElement('div');
  wrap.className = 'media-stack';
  const photos = items.filter((m) => m.kind === 'photo');
  const rest = items.filter((m) => m.kind !== 'photo');

  if (photos.length) {
    const grid = document.createElement('div');
    grid.className = 'media-grid' + (photos.length === 1 ? ' one' : '');
    for (const p of photos) grid.append(imageNode(chatId, p, openLightbox, photos.length > 1));
    wrap.append(grid);
  }
  for (const m of rest) {
    if (m.kind === 'voice') wrap.append(voiceNode(chatId, m, msg));
    else if (m.kind === 'circle') wrap.append(circleNode(chatId, m, msg));
    else if (m.kind === 'video') wrap.append(videoNode(chatId, m));
    else if (m.kind === 'file') wrap.append(fileNode(m, chatId, msg));
  }
  if (caption) {
    const cap = document.createElement('div');
    cap.className = 'cap';
    fillMentions(cap, caption);
    if (EMOJI_QUICK_RE.test(caption)) paintEmoji(cap);
    wrap.append(cap);
  }
  return wrap;
}

function openLightbox(chatId, media) {
  activeLightboxMediaId = media?.id || 0;
  const box = $('#lightbox');
  const img = $('#lb-img');
  const video = $('#lb-video');
  img.hidden = true;
  video.hidden = true;
  video.pause?.();
  video.removeAttribute('src');
  box.hidden = false;
  document.body.style.overflow = 'hidden';
  syncSnowLoop();
  mediaURL(chatId, media).then((url) => {
    if (activeLightboxMediaId !== (media?.id || 0)) return;
    if (media.kind === 'photo') {
      img.src = url;
      img.hidden = false;
    } else {
      video.src = media.enc ? url : `/api/media/${media.id}`;
      video.hidden = false;
      video.play().catch(() => {});
    }
  }).catch(() => toast('Не удалось открыть файл'));
}

function closeLightbox() {
  activeLightboxMediaId = 0;
  const box = $('#lightbox');
  box.hidden = true;
  $('#lb-img').removeAttribute('src');
  const v = $('#lb-video');
  v.pause();
  v.removeAttribute('src');
  $('#lb-img').hidden = true;
  v.hidden = true;
  document.body.style.overflow = '';
  syncSnowLoop();
}

$('#lb-close').addEventListener('click', closeLightbox);
$('#lightbox').addEventListener('click', (e) => { if (e.target.id === 'lightbox') closeLightbox(); });

/* ------------------------------------------------- отметки о прочтении */

let TICKS_TPL_0 = null;
let TICKS_TPL_1 = null;
function makeTicksTpl(read) {
  const s = document.createElement('span');
  s.className = 'ticks' + (read ? ' read' : '');
  s.title = read ? 'прочитано' : 'отправлено';
  const svg = document.createElementNS(SVGNS, 'svg');
  svg.setAttribute('viewBox', '0 0 26 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  for (const [cls, d] of [['t1', 'M3 12.5 7 16.5 15 7'], ['t2', 'M11.5 13 15.5 17 24 6.5']]) {
    const p = document.createElementNS(SVGNS, 'path');
    p.setAttribute('class', cls);
    p.setAttribute('d', d);
    svg.append(p);
  }
  s.append(svg);
  return s;
}
function ticksEl(read) {
  if (read) return (TICKS_TPL_1 || (TICKS_TPL_1 = makeTicksTpl(true))).cloneNode(true);
  return (TICKS_TPL_0 || (TICKS_TPL_0 = makeTicksTpl(false))).cloneNode(true);
}

/* форму видно по одному id, даже если сам набор уже удалён:
   rd_ — свои круглые, tg_ — всё, что пришло из Telegram */
function isRoundSticker(id) {
  const value = String(id || '');
  /* свои круглые помечаем rd_; всё, что пришло из Telegram, — круглое
     по умолчанию, включая уже отправленные стикеры */
  return value.startsWith('rd_') || value.startsWith('tg_');
}

/* стикер: id лежит в теле сообщения, картинка — статикой */
function stickerNode(id) {
  const img = document.createElement('img');
  img.className = 'sticker-img';
  if (isRoundSticker(id)) img.classList.add('is-round');
  img.dataset.sticker = id;
  img.src = `/stickers/${encodeURIComponent(id)}.webp`;
  img.alt = 'Стикер';
  img.draggable = false;
  img.decoding = 'async';
  return img;
}

function formatViews(n) {
  const v = Math.max(0, Number(n) || 0);
  if (v < 1000) return String(v);
  if (v < 1_000_000) return (v / 1000).toFixed(v < 10_000 ? 1 : 0).replace(/\.0$/, '') + 'K';
  return (v / 1_000_000).toFixed(1).replace(/\.0$/, '') + 'M';
}

function messageMeta(chatId, m, chat = state.chats.find((c) => c.id === chatId)) {
  const meta = document.createElement('span');
  meta.className = 'meta';
  if (chat?.type === 'channel') {
    const vw = document.createElement('span');
    vw.className = 'views';
    const vc = document.createElement('span');
    vc.className = 'vc';
    vc.textContent = formatViews(m.views ?? 1);
    vw.append(icon('eye'), vc);
    meta.append(vw);
  }
  const t = document.createElement('span');
  t.className = 'time';
  t.textContent = hhmm(m.at);
  meta.append(t);
  if (isMine(m) && chat?.type === 'dm') meta.append(ticksEl((chat.peerRead || 0) >= m.id));
  return meta;
}

function updateTicks(chatId) {
  if (chatId !== state.activeId) return;
  const chat = state.chats.find((c) => c.id === chatId);
  const read = chat?.peerRead || 0;
  for (const el of $$('#messages .msg.mine')) {
    const t = el.querySelector('.meta .ticks');
    if (!t) continue;
    const ok = Number(el.dataset.id || 0) <= read;
    t.classList.toggle('read', ok);
    t.title = ok ? 'прочитано' : 'отправлено';
  }
}

/* каждый новый рендер отменяет предыдущий: старый чат не может дописаться в открытый */
let renderSeq = 0;
let renderActiveChatId = null;

/* собирает узлы сообщений в отдельный фрагмент: пока он готовится,
   старое содержимое остаётся на экране и лента не пустеет */
const REPLY_MARK = '\u2063PAPUZ_REPLY:';
const REPLY_END = '\u2063';
let replyTarget = null;

function packReply(r, body) {
  if (!r) return body;
  const meta = JSON.stringify({
    id: Number(r.id),
    author: String(r.author || '').slice(0, 64),
    text: String(r.text || '').slice(0, 140),
  });
  return `${REPLY_MARK}${meta}${REPLY_END}${body ? '\n' + body : ''}`;
}

function unpackReply(raw) {
  if (typeof raw !== 'string' || !raw.startsWith(REPLY_MARK)) {
    return { reply: null, text: raw || '' };
  }
  const end = raw.indexOf(REPLY_END, REPLY_MARK.length);
  if (end < 0) return { reply: null, text: raw };
  try {
    const meta = JSON.parse(raw.slice(REPLY_MARK.length, end));
    let rest = raw.slice(end + 1);
    if (rest.startsWith('\n')) rest = rest.slice(1);
    return { reply: meta && typeof meta === 'object' ? meta : null, text: rest };
  } catch {
    return { reply: null, text: raw };
  }
}

function msgPreviewText(raw) {
  return unpackReply(raw).text;
}

function replyAuthorOf(chatId, m, chat = state.chats.find((c) => c.id === chatId)) {
  if (!chat) return m?.senderName || 'Сообщение';
  if (chat.type === 'channel') return chat.title || 'Канал';
  if (isMine(m)) return state.me?.displayName || state.me?.username || 'Вы';
  if (chat.type === 'dm') {
    const peer = state.peers.get(chatId) || chat.peer;
    return peer?.displayName || peer?.username || chat.title || 'Собеседник';
  }
  const list = state.members.get(chatId) || [];
  const sender = list.find((x) => x.id === m.senderId);
  return sender?.displayName || sender?.username || m.senderName || 'Участник';
}

function replySnippetOf(m, rawText) {
  if (!m) return 'Сообщение';
  if (m.kind === 'sticker') return 'Стикер';
  const clean = unpackReply(rawText).text.replace(/\s+/g, ' ').trim();
  if (clean) return clean.slice(0, 140);
  const media = m.media || [];
  if (media.length) return MEDIA_LABEL[media[0].kind] || 'Вложение';
  return 'Сообщение';
}

function replyQuoteNode(reply) {
  const q = document.createElement('button');
  q.type = 'button';
  q.className = 'msg-reply';
  q.dataset.replyId = String(reply.id || '');
  const a = document.createElement('span');
  a.className = 'msg-reply-author';
  setEmojiText(a, reply.author || 'Сообщение');
  const t = document.createElement('span');
  t.className = 'msg-reply-text';
  setEmojiText(t, reply.text || 'Сообщение');
  q.append(a, t);
  return q;
}

function setReply(target) {
  replyTarget = target || null;
  const bar = $('#reply-bar');
  const body = $('#chat-body');
  if (!bar || !body) return;
  if (!replyTarget) {
    bar.hidden = true;
    body.classList.remove('reply-open');
    return;
  }
  setEmojiText($('#reply-author'), replyTarget.author || 'Сообщение');
  setEmojiText($('#reply-text'), replyTarget.text || 'Сообщение');
  bar.hidden = false;
  body.classList.add('reply-open');
}

function clearReply() {
  if (replyTarget || !$('#reply-bar')?.hidden) setReply(null);
}

function activateReplyById(msgId) {
  const chatId = state.activeId;
  if (!chatId || !msgId) return;
  const list = state.messages.get(chatId) || [];
  const m = list.find((x) => x.id === msgId);
  if (!m) return;
  const raw = m.kind === 'sticker' ? '' : (state.plain.get(plainKey(chatId, m.id)) ?? (K.isEncrypted(m.body) ? '' : m.body));
  setReply({
    id: m.id,
    author: replyAuthorOf(chatId, m),
    text: replySnippetOf(m, raw),
  });
}

const REACTIONS = [
  '❤️','👍','👎','🔥','🥰','👏','😁','🤔','🤯','😱','🤬','😢','🎉',
  '🤩','🤮','💩','🙏','👌','🕊️','🤡','🥱','🥴','😍','🐳','❤️‍🔥','🌚',
  '🌭','💯','🤣','⚡','🍌','🏆','💔','🤨','😐','🍓','🍾','💋','🖕',
  '😈','😴','😭','🤓','👻','👨‍💻','👀','🎃','🙈',
];

const RECENT_REACTS_KEY = 'papuz:recent-reacts';
const REACTION_SET = new Set(REACTIONS);
let ctxReactsDirty = true;

function normalizeRecentReacts(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !REACTION_SET.has(item) || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function readRecentReacts() {
  try {
    const raw = localStorage.getItem(RECENT_REACTS_KEY);
    return raw ? normalizeRecentReacts(JSON.parse(raw)) : [];
  } catch {
    return [];
  }
}

let recentReacts = readRecentReacts();

function setRecentReacts(raw, { persist = true, sync = false } = {}) {
  const next = normalizeRecentReacts(raw);
  if (next.length === recentReacts.length && next.every((e, i) => e === recentReacts[i])) return;
  recentReacts = next;
  ctxReactsDirty = true;
  if (persist) {
    try { localStorage.setItem(RECENT_REACTS_KEY, JSON.stringify(recentReacts)); } catch { /* приватный режим */ }
  }
  if (sync && state.me) saveAccountPrefsSoon();
}

function bumpRecentReaction(emoji) {
  if (!REACTION_SET.has(emoji)) return;
  const next = [emoji, ...recentReacts.filter((e) => e !== emoji)];
  setRecentReacts(next, { persist: true, sync: true });
}

function orderedReactions() {
  if (!recentReacts.length) return REACTIONS;
  const recentSet = new Set(recentReacts);
  return [...recentReacts, ...REACTIONS.filter((e) => !recentSet.has(e))];
}

function reactionNodes(chatId, m) {
  const list = Array.isArray(m?.reactions) ? m.reactions : [];
  if (!list.length) return null;
  const wrap = document.createElement('div');
  wrap.className = 'msg-reacts';
  for (const r of list) {
    if (!r || !r.emoji || !r.count) continue;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `msg-react${r.me ? ' is-me' : ''}`;
    b.dataset.emoji = r.emoji;
    const em = document.createElement('span');
    em.className = 're';
    em.textContent = r.emoji;
    paintEmoji(em);
    const cnt = document.createElement('span');
    cnt.textContent = String(r.count);
    b.append(em, cnt);
    wrap.append(b);
  }
  return wrap.childElementCount ? wrap : null;
}

function buildMessageFoot(chatId, m, chat) {
  const foot = document.createElement('div');
  foot.className = 'msg-foot';
  const reacts = reactionNodes(chatId, m);
  if (reacts) foot.append(reacts);
  foot.append(messageMeta(chatId, m, chat));
  return foot;
}

function updateMessageViewsDOM(chatId, viewsMap) {
  if (!viewsMap || chatId !== state.activeId) return;
  const list = state.messages.get(chatId) || [];
  const byId = new Map();
  for (const m of list) byId.set(m.id, m);
  const els = new Map();
  for (const el of $$('#messages .msg[data-id]')) els.set(Number(el.dataset.id), el);
  for (const [k, count] of Object.entries(viewsMap)) {
    const id = Number(k);
    const cnt = Number(count) || 0;
    const m = byId.get(id);
    if (m) m.views = cnt;
    const vc = els.get(id)?.querySelector('.views .vc');
    if (vc) vc.textContent = formatViews(cnt);
  }
}

const channelViewedSent = new Set();
const channelViewQueue = new Map();
let channelViewTimer = 0;

function flushChannelViews() {
  channelViewTimer = 0;
  for (const [chatId, set] of channelViewQueue) {
    const ids = [...set].slice(0, 50);
    set.clear();
    if (!ids.length) continue;
    api(`/api/chats/${chatId}/views`, {
      method: 'POST',
      body: JSON.stringify({ ids }),
    }).then((res) => {
      if (res?.views) updateMessageViewsDOM(chatId, res.views);
    }).catch(() => {});
  }
}

function queueChannelView(chatId, msgId) {
  if (!chatId || !msgId || !state.me) return;
  const k = `${chatId}:${msgId}`;
  if (channelViewedSent.has(k)) return;
  channelViewedSent.add(k);
  let set = channelViewQueue.get(chatId);
  if (!set) {
    set = new Set();
    channelViewQueue.set(chatId, set);
  }
  set.add(msgId);
  if (!channelViewTimer) channelViewTimer = setTimeout(flushChannelViews, 280);
}

const channelViewIO = new IntersectionObserver((entries) => {
  const chatId = state.activeId;
  if (!chatId) return;
  const chat = state.chats.find((c) => c.id === chatId);
  if (chat?.type !== 'channel') return;
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    channelViewIO.unobserve(e.target);
    const id = Number(e.target.dataset.id || 0);
    if (id) queueChannelView(chatId, id);
  }
}, { root: $('#messages'), threshold: 0.2 });

function updateMessageReactionsDOM(chatId, msgId) {
  if (chatId !== state.activeId) return;
  const list = state.messages.get(chatId) || [];
  const m = list.find((x) => x.id === msgId);
  if (!m) return;
  const wrap = $('#messages');
  const el = [...$$('#messages .msg[data-id]')].find((n) => Number(n.dataset.id) === msgId);
  if (!el || !wrap) return;
  const prevH = wrap.scrollHeight;
  const atBottom = messagesAtBottom || (wrap.scrollTop + wrap.clientHeight >= prevH - 60);
  const foot = el.querySelector('.msg-foot') || el;
  const old = foot.querySelector('.msg-reacts');
  const next = reactionNodes(chatId, m);
  if (old && next) old.replaceWith(next);
  else if (old) old.remove();
  else if (next) {
    const meta = foot.querySelector('.meta');
    if (meta) foot.insertBefore(next, meta);
    else foot.append(next);
  }
  if (atBottom) wrap.scrollTop = wrap.scrollHeight;
}

async function toggleReaction(chatId, msgId, emoji) {
  if (!chatId || !msgId || !emoji) return;
  try {
    const res = await api(`/api/chats/${chatId}/messages/${msgId}/react`, {
      method: 'POST',
      body: JSON.stringify({ emoji }),
    });
    const list = state.messages.get(chatId) || [];
    const m = list.find((x) => x.id === msgId);
    if (m && Array.isArray(res.reactions)) {
      m.reactions = res.reactions;
      updateMessageReactionsDOM(chatId, msgId);
      if (res.reactions.some((r) => r && r.emoji === emoji && r.me)) {
        bumpRecentReaction(emoji);
      }
    }
  } catch (err) {
    toast(err.message || 'Не удалось поставить реакцию');
  }
}

function removeMessageById(chatId, msgId) {
  const list = state.messages.get(chatId);
  if (list) {
    const next = list.filter((x) => x.id !== msgId);
    state.messages.set(chatId, next);
    const chat = state.chats.find((c) => c.id === chatId);
    if (chat?.lastMessage?.id === msgId) {
      const last = next[next.length - 1];
      if (last) {
        chat.lastMessage = {
          id: last.id,
          body: last.body,
          at: last.at,
          mine: isMine(last),
          kind: last.kind,
          media: last.media?.[0]?.kind || null,
        };
      } else {
        chat.lastMessage = null;
      }
      state.preview.delete(chatId);
      decryptPreviews();
      scheduleRenderChats();
    }
  }
  if (chatId === state.activeId) {
    const el = [...$$('#messages .msg[data-id]')].find((n) => Number(n.dataset.id) === msgId);
    if (el) el.remove();
    if (replyTarget?.id === msgId) clearReply();
  }
}

async function deleteOwnMessage(chatId, msgId) {
  if (!chatId || !msgId) return;
  try {
    await api(`/api/chats/${chatId}/messages/${msgId}`, { method: 'DELETE' });
    removeMessageById(chatId, msgId);
    navigator.vibrate?.(10);
  } catch (err) {
    toast(err.message || 'Не удалось удалить сообщение');
  }
}

function messageNodes(chatId, list, texts, isChannelChat, seed = {}, animate = true) {
  const frag = document.createDocumentFragment();
  const chat = state.chats.find((c) => c.id === chatId);
  let lastDay = seed.lastDay || '';
  let lastSender = seed.lastSender ?? null;
  let lastTs = seed.lastTs || 0;

  list.forEach((m, idx) => {
    if (isChannelChat && isChannelMemberNotice(m)) { lastSender = null; return; }
    const day = dayLabel(m.at);
    if (day !== lastDay) {
      const d = document.createElement('div');
      d.className = 'msg-day';
      d.textContent = day;
      frag.append(d);
      lastDay = day;
      lastSender = null;
    }
    if (m.kind === 'system') {
      const sys = document.createElement('div');
      sys.className = 'msg-system';
      setEmojiText(sys, texts[idx] || m.body);
      frag.append(sys);
      lastSender = null;
      return;
    }
    const el = document.createElement('div');
    const mine = !isChannelChat && isMine(m);
    const same = !isChannelChat && lastSender === m.senderId && m.at - lastTs < 5 * 60e3;
    el.className = `msg ${mine ? 'mine' : 'them'}${same ? ' same' : ''}${animate ? '' : ' no-anim'}`;
    el.dataset.id = String(m.id);
    if (!mine) addSenderName(el, chatId, m, chat);
    const media = m.media || [];
    const { reply, text: cleanTxt } = unpackReply(texts[idx]);
    if (reply) el.append(replyQuoteNode(reply));
    if (m.kind === 'sticker' && !media.length) {
      el.classList.add('sticker-msg');
      el.append(stickerNode(m.body));
    } else if (media.length) {
      el.classList.add('has-media');
      if (!reply && media.length === 1 && media[0].kind === 'circle' && !cleanTxt) el.classList.add('solo-circle');
      if (!reply && !cleanTxt && media.every((x) => x.kind === 'photo' || x.kind === 'video')) el.classList.add('solo-media');
      el.append(mediaBlock(chatId, media, cleanTxt, m));
    } else {
      const t = document.createElement('span');
      t.className = 'txt';
      fillMentions(t, cleanTxt);
      if (EMOJI_QUICK_RE.test(cleanTxt)) paintEmoji(t);
      el.append(t);
    }
    el.append(buildMessageFoot(chatId, m, chat));
    if (isChannelChat) channelViewIO.observe(el);
    frag.append(el);

    lastSender = m.senderId;
    lastTs = m.at;
  });
  return { frag, lastDay, lastSender, lastTs };
}

function cachedTextsIfReady(chatId, list) {
  const out = new Array(list.length);
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    if (!K.isEncrypted(m.body)) {
      out[i] = m.body;
    } else {
      const hit = state.plain.get(plainKey(chatId, m.id));
      if (hit === undefined) return null;
      out[i] = hit;
    }
  }
  return out;
}

async function renderMessages(chatId, { keepScroll = false, reveal = false } = {}) {
  const token = ++renderSeq;
  if (chatId !== state.activeId) return false;
  const wrap = $('#messages');
  let list = [...(state.messages.get(chatId) || [])];
  if (reveal && !keepScroll && list.length > 70) {
    list = list.slice(-70);
    state.messages.set(chatId, list);
    noMoreHistory.delete(chatId);
  }
  const isChannelChat = state.chats.find((c) => c.id === chatId)?.type === 'channel';
  renderActiveChatId = chatId;
  const twoPhase = reveal && !keepScroll && list.length > 26;
  const immediate = twoPhase ? list.slice(-24) : list;
  const deferred = twoPhase ? list.slice(0, -24) : null;

  let texts = cachedTextsIfReady(chatId, immediate);
  if (!texts) {
    try {
      texts = await Promise.all(immediate.map((m) => plainOf(chatId, m)));
    } catch {
      if (token === renderSeq) renderActiveChatId = null;
      return false;
    }
  }
  if (token !== renderSeq || chatId !== state.activeId) {
    if (token === renderSeq) renderActiveChatId = null;
    return false;
  }
  /* пока расшифровывали, прилетело новое сообщение — перерисовываем с ним */
  const current = state.messages.get(chatId) || [];
  if (current.length !== list.length || current.some((m, i) => m.id !== list[i].id)) {
    return renderMessages(chatId, { keepScroll, reveal });
  }

  const prevHeight = keepScroll ? wrap.scrollHeight : 0;
  const prevTop = keepScroll ? wrap.scrollTop : 0;
  const { frag } = messageNodes(chatId, immediate, texts, isChannelChat, {}, false);

  if (reveal) {
    $('#chat-empty').hidden = true;
    $('#chat-body').hidden = false;
    $('.shell').classList.add('chat-open');
    fitInput();
    syncComposerHeight();
  }

  if (!keepScroll) pauseFeedVideos({ release: true });
  wrap.replaceChildren(frag);

  if (keepScroll) {
    wrap.scrollTop = prevTop + (wrap.scrollHeight - prevHeight);
    messagesAtBottom = wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight <= 48;
  } else {
    messagesAtBottom = true;
    const initSh = wrap.scrollHeight;
    wrap.scrollTop = initSh;
    requestAnimationFrame(() => {
      if (token !== renderSeq || chatId !== state.activeId || !messagesAtBottom) return;
      const sh = wrap.scrollHeight;
      if (sh !== initSh) wrap.scrollTop = sh;
    });
  }
  lastHistoryTop = wrap.scrollTop;
  renderActiveChatId = null;

  if (deferred && deferred.length) {
    setTimeout(async () => {
      if (token !== renderSeq || chatId !== state.activeId) return;
      let defTexts = cachedTextsIfReady(chatId, deferred);
      if (!defTexts) {
        try {
          defTexts = await Promise.all(deferred.map((m) => plainOf(chatId, m)));
        } catch { return; }
      }
      if (token !== renderSeq || chatId !== state.activeId) return;
      const beforeH = wrap.scrollHeight;
      const beforeTop = wrap.scrollTop;
      const topLabel = wrap.firstElementChild?.classList.contains('msg-day') ? wrap.firstElementChild : null;
      const firstIm = immediate[0];
      const firstImEl = firstIm ? wrap.querySelector('.msg[data-id]') : null;
      const dayAtTop = firstIm ? dayLabel(firstIm.at) : '';
      const { frag: olderFrag, lastDay, lastSender, lastTs } = messageNodes(chatId, deferred, defTexts, isChannelChat, {}, false);
      if (topLabel && dayAtTop && dayAtTop === lastDay) topLabel.remove();
      wrap.prepend(olderFrag);
      if (firstImEl && firstIm && !isChannelChat) {
        firstImEl.classList.toggle('same',
          lastSender === firstIm.senderId && firstIm.at - lastTs < 5 * 60e3);
      }
      if (messagesAtBottom) wrap.scrollTop = wrap.scrollHeight;
      else wrap.scrollTop = beforeTop + (wrap.scrollHeight - beforeH);
      lastHistoryTop = wrap.scrollTop;
    }, 0);
  }
  return true;
}

/* подгрузка истории при прокрутке вверх: старые сообщения вставляем
   сверху, не перерисовывая всю ленту, и удерживаем позицию */
let loadingOlder = false;
let lastHistoryTop = 0;
const noMoreHistory = new Set();

let messagesScrollRaf = 0;
$('#messages').addEventListener('scroll', () => {
  /* прокрутка приходит чаще кадров: разбираем её один раз за кадр */
  if (messagesScrollRaf) return;
  messagesScrollRaf = requestAnimationFrame(() => {
    messagesScrollRaf = 0;
    onMessagesScroll();
  });
}, { passive: true });

async function onMessagesScroll() {
  const wrap = $('#messages');
  /* запоминаем, держится ли лента за низ: от этого зависит поведение
     при изменении высоты окна и композера */
  messagesAtBottom = wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight <= 48;
  if (loadingOlder) return;
  const top = wrap.scrollTop;
  /* у самого верха пробуем снова даже без движения: так подгрузка
     повторяется после обрыва связи. Дальше — только при движении вверх,
     чтобы прыжок ленты вниз при открытии не считался прокруткой */
  const up = top < lastHistoryTop - 2;
  lastHistoryTop = top;
  if (!up && top > 90) return;
  /* начинаем заранее, за экран до верха: при быстром броске история
     успевает прийти и не «подгружается» на глазах */
  if (wrap.scrollHeight - wrap.clientHeight < 120) return;
  if (top > Math.max(90, wrap.clientHeight * 1.5)) return;
  const chatId = state.activeId;
  if (!chatId || noMoreHistory.has(chatId) || renderActiveChatId === chatId) return;
  /* лента ещё не нарисована — историю подхватит обычный рендер */
  if (!wrap.querySelector('.msg')) return;
  const list = state.messages.get(chatId);
  if (!list?.length) return;
  loadingOlder = true;
  try {
    const { messages } = await api(`/api/chats/${chatId}/messages?before=${list[0].id}`);
    if (!messages.length) {
      noMoreHistory.add(chatId);
      return;
    }
    if (chatId !== state.activeId) return;
    const incoming = messages.map(normalizeMessage).sort((a, b) => a.id - b.id);
    const texts = await Promise.all(incoming.map((m) => plainOf(chatId, m)));
    if (chatId !== state.activeId || renderActiveChatId === chatId) return;
    const isChannelChat = state.chats.find((c) => c.id === chatId)?.type === 'channel';

    const prevHeight = wrap.scrollHeight;
    const prevTop = wrap.scrollTop;
    const topLabel = wrap.firstElementChild?.classList.contains('msg-day') ? wrap.firstElementChild : null;
    const oldFirst = wrap.querySelector('.msg[data-id]');
    const oldFirstId = oldFirst ? Number(oldFirst.dataset.id) : 0;
    const oldFirstMsg = oldFirstId
      ? (state.messages.get(chatId) || []).find((m) => m.id === oldFirstId)
      : null;
    const dayAtTop = oldFirstMsg ? dayLabel(oldFirstMsg.at) : '';

    state.messages.set(chatId, mergeMessages(chatId, incoming));
    /* старые сообщения появляются сразу, без анимации: иначе при быстрой
       прокрутке видно, как они «проявляются» */
    const { frag, lastDay, lastSender, lastTs } = messageNodes(chatId, incoming, texts, isChannelChat, {}, false);
    /* если старые и текущие сообщения одного дня, плашка дня уже стоит
       на стыке — вторую не добавляем */
    if (topLabel && dayAtTop && dayAtTop === lastDay) topLabel.remove();
    wrap.prepend(frag);

    if (oldFirst && oldFirstMsg && !isChannelChat) {
      oldFirst.classList.toggle('same',
        lastSender === oldFirstMsg.senderId && oldFirstMsg.at - lastTs < 5 * 60e3);
    }
    wrap.scrollTop = prevTop + (wrap.scrollHeight - prevHeight);
    lastHistoryTop = wrap.scrollTop;
  } catch { /* не критично */ } finally {
    loadingOlder = false;
  }
}

function addSenderName(el, chatId, m, chat = state.chats.find((c) => c.id === chatId)) {
  if (!chat || chat.type === 'dm' || chat.type === 'channel') return;
  const list = state.members.get(chatId) || [];
  const sender = list.find((x) => x.id === m.senderId);
  const name = sender?.displayName || sender?.username || m.senderName;
  if (!name) return;
  const s = document.createElement('span');
  s.className = 'msg-sender';
  setEmojiText(s, name);
  el.append(s);
}

async function appendMessage(chatId, m) {
  normalizeMessage(m);
  let list = state.messages.get(chatId);
  if (!list) {
    list = [];
    state.messages.set(chatId, list);
  }
  if (list.some((x) => x.id === m.id)) return;
  const prev = list[list.length - 1];
  list.push(m);
  const chat = state.chats.find((c) => c.id === chatId);
  const isChannelChat = chat?.type === 'channel';
  if (isChannelChat && isChannelMemberNotice(m)) return;
  const text = await plainOf(chatId, m);
  const { reply, text: cleanTxt } = unpackReply(text);
  if (m.kind === 'sticker') state.preview.set(chatId, 'Стикер');
  else if (cleanTxt) state.preview.set(chatId, cleanTxt);
  const media = m.media || [];
  if (media.length && !cleanTxt) state.preview.set(chatId, MEDIA_LABEL[media[0].kind] || 'Вложение');
  else if (!media.length && reply && !cleanTxt) state.preview.set(chatId, 'Ответ');
  if (chatId !== state.activeId) return;
  /* пришло сообщение — собеседник уже не печатает */
  clearTyping();
  /* чат сейчас открывается — ленту целиком соберёт renderMessages */
  if (openingChatId === chatId) return;
  /* сейчас идёт полный рендер этого чата — он сам подхватит новое сообщение */
  if (renderActiveChatId === chatId) return;

  const wrap = $('#messages');
  const nearBottom = wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight < 120;
  /* новый день — новая плашка: без полного рендера она сама не появится */
  const prevDay = prev ? dayLabel(prev.at) : '';
  const day = dayLabel(m.at);
  const newDay = day !== prevDay;
  if (newDay) {
    const d = document.createElement('div');
    d.className = 'msg-day';
    d.textContent = day;
    wrap.append(d);
  }
  if (m.kind === 'system') {
    const sys = document.createElement('div');
    sys.className = 'msg-system';
    setEmojiText(sys, m.body);
    wrap.append(sys);
    requestAnimationFrame(() => {
      if (chatId === state.activeId) wrap.scrollTop = wrap.scrollHeight;
    });
    return;
  }
  const el = document.createElement('div');
  const mine = !isChannelChat && isMine(m);
  const grouped = !isChannelChat && !newDay && prev && prev.senderId === m.senderId && m.at - prev.at < 5 * 60e3;
  el.className = `msg ${mine ? 'mine' : 'them'}${grouped ? ' same' : ''}`;
  el.dataset.id = String(m.id);
  if (!mine) addSenderName(el, chatId, m, chat);
  if (reply) el.append(replyQuoteNode(reply));
  if (m.kind === 'sticker' && !media.length) {
    el.classList.add('sticker-msg');
    el.append(stickerNode(m.body));
  } else if (media.length) {
    el.classList.add('has-media');
    if (!reply && media.length === 1 && media[0].kind === 'circle' && !cleanTxt) el.classList.add('solo-circle');
    if (!reply && !cleanTxt && media.every((x) => x.kind === 'photo' || x.kind === 'video')) el.classList.add('solo-media');
    el.append(mediaBlock(chatId, media, cleanTxt, m));
  } else {
    const t = document.createElement('span');
    t.className = 'txt';
    fillMentions(t, cleanTxt);
    if (EMOJI_QUICK_RE.test(cleanTxt)) paintEmoji(t);
    el.append(t);
  }
  el.append(buildMessageFoot(chatId, m, chat));
  if (isChannelChat) channelViewIO.observe(el);
  wrap.append(el);
  if (nearBottom || mine) {
    requestAnimationFrame(() => {
      if (chatId === state.activeId) wrap.scrollTop = wrap.scrollHeight;
    });
  }
}

/* Подтверждение прочтения — не «выстрелил и забыл»: держим цель по каждому
   чату и досылаем, пока сервер не ответил. Иначе при обрыве связи отметка
   теряется и у собеседника сообщение так и остаётся непрочитанным. */
const READ_QUEUE_KEY = 'papuz-read-queue';
const readQueue = new Map();
let readQueueUser = null;

function readEntry(chatId) {
  let r = readQueue.get(chatId);
  if (!r) {
    r = { want: 0, ack: 0, attempts: 0, sending: false, timer: 0 };
    readQueue.set(chatId, r);
  }
  return r;
}

/* подтверждение могло обогнать список: после успешного read просим свежий
   счётчик непрочитанных, но не чаще одного раза за полсекунды */
let readReconcileTimer = 0;

function scheduleReadReconcile() {
  clearTimeout(readReconcileTimer);
  readReconcileTimer = setTimeout(() => {
    readReconcileTimer = 0;
    if (state.me) loadChats().catch(() => {});
  }, 400);
}

function saveReadQueue() {
  if (!state.me) return;
  const out = {};
  for (const [chatId, r] of readQueue) {
    if (r.want > r.ack) out[chatId] = r.want;
  }
  try {
    const key = `${READ_QUEUE_KEY}:${state.me.id}`;
    if (Object.keys(out).length) localStorage.setItem(key, JSON.stringify(out));
    else localStorage.removeItem(key);
  } catch { /* приватный режим */ }
}

/* после перезагрузки или смены аккаунта не теряем неподтверждённые отметки */
function initReadQueue() {
  const uid = state.me?.id || null;
  if (readQueueUser === uid) return;
  readQueueUser = uid;
  for (const r of readQueue.values()) clearTimeout(r.timer);
  readQueue.clear();
  if (!uid) return;
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(`${READ_QUEUE_KEY}:${uid}`) || 'null'); } catch { /* приватный режим */ }
  if (!saved || typeof saved !== 'object') return;
  for (const [chatId, raw] of Object.entries(saved)) {
    const id = Number(raw) || 0;
    if (id > 0) readEntry(chatId).want = id;
  }
}

async function flushRead(chatId) {
  const r = readQueue.get(chatId);
  if (!r || r.sending || r.want <= r.ack) return;
  if (r.timer) { clearTimeout(r.timer); r.timer = 0; }
  const wantUid = state.me?.id;
  const target = r.want;
  r.sending = true;
  let error = null;
  try {
    await api(`/api/chats/${chatId}/read`, { method: 'POST', body: JSON.stringify({ id: target }) });
  } catch (e) {
    error = e;
  }
  r.sending = false;
  /* пока запрос летел, могли выйти или сменить аккаунт */
  if (!state.me || state.me.id !== wantUid || readQueue.get(chatId) !== r) return;
  if (!error) {
    r.ack = Math.max(r.ack, target);
    r.attempts = 0;
    saveReadQueue();
    /* пока подтверждение летело, локальный счётчик мог разойтись с сервером */
    scheduleReadReconcile();
    if (r.want > r.ack) flushRead(chatId);
    return;
  }
  /* чат удалён или доступ отозван — повторять бессмысленно */
  if ([400, 403, 404].includes(error.status)) {
    readQueue.delete(chatId);
    saveReadQueue();
    return;
  }
  r.attempts += 1;
  const wait = Math.min(30000, 1200 * 2 ** Math.min(r.attempts - 1, 5)) + Math.floor(Math.random() * 400);
  r.timer = setTimeout(() => { r.timer = 0; flushRead(chatId); }, wait);
}

function flushAllReads(force = false) {
  initReadQueue();
  for (const [chatId, r] of readQueue) {
    if (r.sending || r.want <= r.ack) continue;
    if (r.timer && !force) continue;
    if (r.timer) { clearTimeout(r.timer); r.timer = 0; }
    flushRead(chatId);
  }
}

function queueRead(chatId, id) {
  const target = Number(id) || 0;
  if (!chatId || target <= 0) return;
  const chat = state.chats.find((c) => c.id === chatId);
  /* предпросмотр канала без подписки не отмечаем прочитанным */
  if (chat?.preview) return;
  const r = readEntry(chatId);
  if (target > r.want) r.want = target;
  saveReadQueue();
  flushRead(chatId);
}

function markRead(chatId) {
  if (chatId !== state.activeId || document.hidden) return;
  const chat = state.chats.find((c) => c.id === chatId);
  if (chat?.preview) return;
  const list = state.messages.get(chatId);
  const last = list?.[list.length - 1];
  if (!last) return;
  queueRead(chatId, last.id);
  if (chat && chat.unread) { chat.unread = 0; scheduleRenderChats(); }
}

window.addEventListener('online', () => {
  flushAllReads(true);
  if (state.activeId) markRead(state.activeId);
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden || !state.me) return;
  flushAllReads(true);
  if (state.activeId) markRead(state.activeId);
});
/* страховка на случай, если таймер в фоне заснул */
setInterval(() => { if (!document.hidden && state.me) flushAllReads(); }, 20000);

/* --------------------------------------------------------------- отправка */

const input = $('#msg-input');
const sendBtn = $('#btn-send');

/* Кнопка отправки не должна забирать фокус у поля: на телефоне это
   сразу опускает клавиатуру. В ТГ после отправки она остаётся. */
sendBtn.addEventListener('mousedown', (e) => e.preventDefault());

/* Высота поля ввода: одна строка — 38px, дальше растёт до 132px.
   Если композер скрыт (смена чата, канал без прав, превью канала),
   Firefox отдаёт scrollHeight = 0 — раньше это зажимало поле в тонкую
   прокручиваемую полоску. Поэтому сначала проверяем, что элемент
   реально разложен, и никогда не опускаемся ниже одной строки. */
let lastInputH = 0;
let lastInputOv = '';
let lastInputLen = -1;
let lastInputVal = null;
let cachedInputW = 0;
let cachedInputFont = '';
const fitMeasureCanvas = document.createElement('canvas');
const fitMeasureCtx = fitMeasureCanvas.getContext('2d');
const chatBodyEl = $('#chat-body');
const composerEl = $('#composer');

function syncInputMeasureCache() {
  if (!input || chatBodyEl?.hidden) return;
  cachedInputW = input.clientWidth;
  if (fitMeasureCtx) {
    const cs = getComputedStyle(input);
    cachedInputFont = cs.font || `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    fitMeasureCtx.font = cachedInputFont;
  }
}

function fitInput() {
  const val = input.value;
  if (chatBodyEl?.hidden || composerEl?.hidden || input.disabled) {
    if (lastInputH !== 38) { input.style.height = '38px'; lastInputH = 38; }
    if (lastInputOv !== 'hidden') { input.style.overflowY = 'hidden'; lastInputOv = 'hidden'; }
    lastInputLen = -1;
    lastInputVal = null;
    cachedInputW = 0;
    return;
  }
  if (!val) {
    if (lastInputH !== 38) { input.style.height = '38px'; lastInputH = 38; }
    if (lastInputOv !== 'hidden') { input.style.overflowY = 'hidden'; lastInputOv = 'hidden'; }
    lastInputLen = 0;
    lastInputVal = '';
    return;
  }
  if (val === lastInputVal && lastInputH > 0) return;
  lastInputVal = val;
  const curH = lastInputH || 38;
  const grewOnly = lastInputLen >= 0 && val.length >= lastInputLen;
  lastInputLen = val.length;
  if (curH === 38 && val.indexOf('\n') < 0) {
    if (!cachedInputW) syncInputMeasureCache();
    if (cachedInputW > 40 && fitMeasureCtx && fitMeasureCtx.measureText(val).width <= cachedInputW - 14) {
      return;
    }
  }
  if (!input.offsetParent) return;
  if (grewOnly && curH === 38 && input.scrollHeight <= 38) return;
  if (grewOnly && curH > 38 && curH < 132 && input.scrollHeight <= curH) return;
  if (grewOnly && curH >= 132 && input.scrollHeight >= 132) return;
  input.style.height = 'auto';
  const h = Math.max(38, input.scrollHeight);
  const nextH = Math.min(h, 132);
  const nextOv = h > 120 ? 'auto' : 'hidden';
  input.style.height = nextH + 'px';
  lastInputH = nextH;
  if (lastInputOv !== nextOv) { input.style.overflowY = nextOv; lastInputOv = nextOv; }
}

let lastSendState = '';
function syncSend() {
  const has = input.value.trim().length > 0;
  const mode = has ? 'send' : `mic:${recKind}`;
  if (mode === lastSendState) return;
  lastSendState = mode;
  sendBtn.dataset.mode = has ? 'send' : 'mic';
  sendBtn.classList.toggle('is-mic', !has);
  sendBtn.classList.toggle('is-circle', !has && recKind === 'circle');
  if (has) {
    sendBtn.setAttribute('aria-label', 'Отправить');
    sendBtn.title = 'Отправить';
    setIcon(sendBtn, 'send');
  } else {
    paintMic();
  }
}

/* пустой композер: кнопка справа — голосовое или кружок.
   короткое касание переключает режим, долгое — начинает запись */
let recKind = localStorage.getItem('papuz-rec-kind') === 'circle' ? 'circle' : 'voice';
let recPressTimer = null;
let recPressLong = false;
let recPressMuteUntil = 0;

function paintMic() {
  const isCircle = recKind === 'circle';
  lastSendState = `mic:${recKind}`;
  setIcon(sendBtn, isCircle ? 'circle' : 'mic');
  sendBtn.setAttribute('aria-label', isCircle ? 'Записать кружок' : 'Записать голосовое');
  sendBtn.title = isCircle ? 'Кружок · удерживай, чтобы записать' : 'Голосовое · удерживай, чтобы записать';
}

function clearPressTimer() {
  if (recPressTimer) { clearTimeout(recPressTimer); recPressTimer = null; }
}

sendBtn.addEventListener('pointerdown', (e) => {
  if (input.value.trim().length || !state.activeId || recState) return;
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  recPressLong = false;
  recPressTimer = setTimeout(() => {
    recPressTimer = null;
    recPressLong = true;
    recPressMuteUntil = Date.now() + 900;
    navigator.vibrate?.(12);
    startRecording(recKind);
  }, 380);
});

sendBtn.addEventListener('pointerup', clearPressTimer);
sendBtn.addEventListener('pointerleave', clearPressTimer);
sendBtn.addEventListener('pointercancel', () => {
  clearPressTimer();
  recPressMuteUntil = Date.now() + 900;
});

sendBtn.addEventListener('click', (e) => {
  if (input.value.trim().length) return;
  e.preventDefault();
  if (!state.activeId) return;
  if (callBlocks('Во время звонка голосовые и кружки недоступны')) return;
  if (Date.now() < recPressMuteUntil) { recPressMuteUntil = 0; recPressLong = false; return; }
  recKind = recKind === 'voice' ? 'circle' : 'voice';
  try { localStorage.setItem('papuz-rec-kind', recKind); } catch { /* приватный режим */ }
  syncSend();
  navigator.vibrate?.(6);
  toast(recKind === 'circle' ? 'Режим: кружок' : 'Режим: голосовое');
});

$('#btn-attach').append(icon('attach'));
{
  const sOut = icon('star'); sOut.classList.add('ico-star-outline');
  const sFill = icon('starFill'); sFill.classList.add('ico-star-fill');
  $('#btn-star').append(sOut, sFill);
}
$('#reply-cancel')?.append(icon('close'));
$('#swipe-ico')?.append(icon('reply'));
$('#reply-cancel')?.addEventListener('click', clearReply);
input.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && replyTarget) {
    e.stopPropagation();
    clearReply();
  }
});

/* переход к исходному сообщению по клику на цитату + свайп для ответа */
(() => {
  const wrap = $('#messages');
  const scrollBox = wrap?.parentElement;
  const swipeIco = $('#swipe-ico');
  if (!wrap || !scrollBox) return;

  const ctxBack = $('#msg-ctx');
  const ctxCard = $('#msg-ctx-card');
  const ctxReacts = $('#msg-ctx-reacts');
  const ctxActions = $('.msg-ctx-actions', ctxCard);
  const ctxStrip = $('#msg-ctx-strip');
  const ctxGrid = $('#msg-ctx-grid');
  const ctxMore = $('#msg-ctx-more');
  const ctxReply = $('#ctx-reply');
  const ctxCopy = $('#ctx-copy');
  const ctxDel = $('#ctx-del');

  ctxMore?.append(icon('down'));
  ctxReply?.querySelector('.ctx-ico')?.append(icon('reply'));
  ctxCopy?.querySelector('.ctx-ico')?.append(icon('copy'));
  ctxDel?.querySelector('.ctx-ico')?.append(icon('trash'));

  let ctxTarget = null;
  function buildCtxReactions() {
    if (!ctxReactsDirty || !ctxStrip || !ctxGrid) return;
    const makeBtn = (emo) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'msg-ctx-emo';
      b.dataset.emoji = emo;
      b.textContent = emo;
      paintEmoji(b);
      return b;
    };
    const list = orderedReactions();
    ctxStrip.textContent = '';
    ctxGrid.textContent = '';
    for (const emo of list.slice(0, 7)) ctxStrip.append(makeBtn(emo));
    for (const emo of list) ctxGrid.append(makeBtn(emo));
    ctxReactsDirty = false;
  }

  /* если у сообщения нет ни ответа, ни копирования, ни удаления,
     панель действий не показываем: иначе под реакциями висит пустая полоска */
  function syncCtxActions() {
    if (!ctxActions) return;
    const any = [ctxReply, ctxCopy, ctxDel].some((b) => b && !b.hidden);
    ctxActions.hidden = !any;
  }

  function closeMsgCtx() {
    if (!ctxBack || ctxBack.hidden) return;
    ctxBack.classList.remove('on');
    setTimeout(() => {
      if (!ctxBack.classList.contains('on')) {
        ctxBack.hidden = true;
        if (ctxGrid) ctxGrid.hidden = true;
        if (ctxReacts) ctxReacts.hidden = false;
        syncCtxActions();
      }
    }, 150);
    ctxTarget = null;
  }

  function positionCtxCard(anchorRect) {
    if (!ctxCard) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const cardW = Math.min(308, vw - 24);
    const estH = 220;
    const left = Math.max(12, Math.min(vw - cardW - 12, anchorRect.left + anchorRect.width / 2 - cardW / 2));
    let top = anchorRect.top - estH - 8;
    if (top < 16) top = Math.min(vh - estH - 16, anchorRect.bottom + 8);
    top = Math.max(16, Math.min(vh - 180, top));
    ctxCard.style.left = Math.round(left) + 'px';
    ctxCard.style.top = Math.round(top) + 'px';
  }

  function openMsgCtx(el, anchorRect) {
    const chatId = state.activeId;
    const msgId = Number(el?.dataset?.id || 0);
    if (!chatId || !msgId || !ctxBack) return;
    const m = (state.messages.get(chatId) || []).find((x) => x.id === msgId);
    if (!m) return;

    buildCtxReactions();
    ctxTarget = { chatId, msgId, m };

    const myReact = (m.reactions || []).find((r) => r.me)?.emoji || '';
    for (const b of ctxBack.querySelectorAll('.msg-ctx-emo')) {
      b.classList.toggle('is-me', b.dataset.emoji === myReact);
    }
    if (ctxGrid) ctxGrid.hidden = true;
    if (ctxReacts) ctxReacts.hidden = false;
    ctxCard?.classList.toggle('is-right', isMine(m));

    const raw = m.kind === 'sticker' ? '' : (state.plain.get(plainKey(chatId, m.id)) ?? (K.isEncrypted(m.body) ? '' : m.body));
    const cleanTxt = m.kind === 'sticker' ? '' : unpackReply(raw).text.trim();

    if (ctxReply) ctxReply.hidden = Boolean(input.disabled);
    if (ctxCopy) ctxCopy.hidden = !cleanTxt;
    if (ctxDel) ctxDel.hidden = !isMine(m);
    syncCtxActions();

    positionCtxCard(anchorRect || el.getBoundingClientRect());
    ctxBack.hidden = false;
    requestAnimationFrame(() => ctxBack.classList.add('on'));
  }

  ctxMore?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!ctxGrid) return;
    if (ctxReacts) ctxReacts.hidden = true;
    if (ctxActions) ctxActions.hidden = true;
    ctxGrid.hidden = false;
    if (ctxCard) {
      const r = ctxCard.getBoundingClientRect();
      if (r.bottom > window.innerHeight - 12) {
        ctxCard.style.top = Math.max(12, window.innerHeight - r.height - 12) + 'px';
      }
    }
  });

  function collapseMsgCtxGrid() {
    if (!ctxGrid || ctxGrid.hidden) return false;
    ctxGrid.hidden = true;
    if (ctxReacts) ctxReacts.hidden = false;
    syncCtxActions();
    return true;
  }

  ctxBack?.addEventListener('click', (e) => {
    const emoBtn = e.target.closest('.msg-ctx-emo[data-emoji]');
    if (emoBtn && ctxTarget) {
      const { chatId, msgId } = ctxTarget;
      closeMsgCtx();
      toggleReaction(chatId, msgId, emoBtn.dataset.emoji);
      return;
    }
    if (!e.target.closest('#msg-ctx-card')) {
      if (!collapseMsgCtxGrid()) closeMsgCtx();
    }
  });

  ctxReply?.addEventListener('click', () => {
    if (!ctxTarget) return;
    const { msgId } = ctxTarget;
    closeMsgCtx();
    closeAttach();
    if (!$('#sticker-panel')?.hidden) closeStickers();
    activateReplyById(msgId);
    input.focus({ preventScroll: true });
  });

  ctxCopy?.addEventListener('click', async () => {
    if (!ctxTarget) return;
    const { chatId, m } = ctxTarget;
    const raw = state.plain.get(plainKey(chatId, m.id)) ?? (K.isEncrypted(m.body) ? '' : m.body);
    const cleanTxt = unpackReply(raw).text.trim();
    closeMsgCtx();
    if (!cleanTxt) return;
    try {
      await navigator.clipboard.writeText(cleanTxt);
      toast('Скопировано');
    } catch {
      toast('Не удалось скопировать');
    }
  });

  ctxDel?.addEventListener('click', () => {
    if (!ctxTarget) return;
    const { chatId, msgId } = ctxTarget;
    closeMsgCtx();
    deleteOwnMessage(chatId, msgId);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && ctxBack && !ctxBack.hidden) {
      if (!collapseMsgCtxGrid()) closeMsgCtx();
      return;
    }
    if (e.code !== 'KeyR' || e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
    if (!state.activeId || input.disabled || $('#chat-body')?.hidden) return;
    if (ctxBack && !ctxBack.hidden) return;
    const ae = document.activeElement;
    if (ae && (ae.tagName === 'TEXTAREA' || ae.tagName === 'INPUT' || ae.tagName === 'SELECT' || ae.isContentEditable)) return;
    const hovered = wrap.querySelector('.msg[data-id]:hover');
    if (!hovered) return;
    e.preventDefault();
    closeAttach();
    if (!$('#sticker-panel')?.hidden) closeStickers();
    activateReplyById(Number(hovered.dataset.id));
    input.focus({ preventScroll: true });
  });

  wrap.addEventListener('contextmenu', (e) => {
    const el = e.target.closest('.msg[data-id]');
    if (!el) return;
    e.preventDefault();
    openMsgCtx(el, { left: e.clientX, top: e.clientY, width: 1, height: 1, bottom: e.clientY });
  });

  wrap.addEventListener('click', (e) => {
    const rb = e.target.closest('.msg-react[data-emoji]');
    if (rb) {
      const msgNode = rb.closest('.msg[data-id]');
      const msgId = Number(msgNode?.dataset.id || 0);
      if (state.activeId && msgId) toggleReaction(state.activeId, msgId, rb.dataset.emoji);
      return;
    }
    const q = e.target.closest('.msg-reply[data-reply-id]');
    if (q) {
      const id = q.dataset.replyId;
      if (!id) return;
      const target = [...wrap.querySelectorAll('.msg[data-id]')].find((el) => el.dataset.id === id);
      if (!target) return toast('Сообщение выше в истории');
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      target.classList.remove('is-flash');
      void target.offsetWidth;
      target.classList.add('is-flash');
      setTimeout(() => target.classList.remove('is-flash'), 1400);
      return;
    }

    if (swipeJustEnded) return;
    if (e.target.closest('a, button, .mention, .msg-reply, .msg-react, .sticker-img, .media-img, .media-video, .media-file, .aud-bar, .aud-play, .aud-more, input, textarea, video, audio')) return;
    let el = e.target.closest('.msg[data-id]');
    if (!el && !e.target.closest('.msg-day, .msg-system')) {
      const cy = e.clientY;
      const nodes = wrap.children;
      let lo = 0, hi = nodes.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const n = nodes[mid];
        const r = n.getBoundingClientRect();
        if (cy < r.top) hi = mid - 1;
        else if (cy > r.bottom) lo = mid + 1;
        else {
          if (n.dataset?.id && n.classList.contains('msg')) el = n;
          break;
        }
      }
    }
    if (el) openMsgCtx(el);
  });



  let sx = 0;
  let sy = 0;
  let msgEl = null;
  let dir = 0;
  let mode = '';
  let ready = false;
  let icoBaseX = 0;
  let icoBaseY = 0;
  let swipeJustEnded = false;

  function resetSwipe(animateBack = false) {
    if (!msgEl) return;
    const el = msgEl;
    el.classList.remove('is-swiping');
    if (animateBack && mode === 'swipe') {
      el.classList.add('is-swipe-back');
      el.style.transform = 'translate3d(0,0,0)';
      setTimeout(() => {
        el.classList.remove('is-swipe-back');
        if (!el.classList.contains('is-swiping')) el.style.transform = '';
      }, 230);
    } else {
      el.style.transform = '';
    }
    if (swipeIco) {
      swipeIco.hidden = true;
      swipeIco.classList.remove('ready');
      swipeIco.style.opacity = '0';
    }
    msgEl = null;
    mode = '';
    ready = false;
  }

  wrap.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1 || !state.activeId || input.disabled) return;
    if (e.target.closest('button, a, input, textarea, .aud-bar, .aud-track, .msg-reply, .msg-react')) return;
    const el = e.target.closest('.msg[data-id]');
    if (!el) return;
    const t = e.touches[0];
    sx = t.clientX;
    sy = t.clientY;
    msgEl = el;
    dir = el.classList.contains('mine') ? -1 : 1;
    mode = '';
    ready = false;
  }, { passive: true });

  wrap.addEventListener('touchmove', (e) => {
    if (!msgEl || e.touches.length !== 1) return;
    if (mode === 'scroll') return;
    const t = e.touches[0];
    const dx = t.clientX - sx;
    const dy = t.clientY - sy;

    if (!mode) {
      if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx) * 1.1) {
        mode = 'scroll';
        return;
      }
      if (dx * dir > 10 && Math.abs(dx) > Math.abs(dy) * 1.2) {
        mode = 'swipe';
        msgEl.classList.remove('is-swipe-back');
        msgEl.classList.add('is-swiping');
        if (swipeIco) {
          const boxRect = scrollBox.getBoundingClientRect();
          const msgRect = msgEl.getBoundingClientRect();
          icoBaseY = Math.round(msgRect.top - boxRect.top + msgRect.height / 2 - 16);
          icoBaseX = dir > 0 ? 10 : Math.round(boxRect.width - 42);
          swipeIco.hidden = false;
          swipeIco.classList.remove('ready');
        }
      } else if (dx * dir < -12) {
        mode = 'scroll';
        return;
      } else {
        return;
      }
    }

    e.preventDefault();
    const raw = Math.max(0, dx * dir);
    const shift = raw <= 52 ? raw * 0.72 : 52 * 0.72 + (raw - 52) * 0.24;
    const clamped = Math.min(72, shift);
    msgEl.style.transform = `translate3d(${(dir * clamped).toFixed(1)}px,0,0)`;

    const nextReady = raw >= 48;
    if (nextReady !== ready) {
      ready = nextReady;
      if (swipeIco) swipeIco.classList.toggle('ready', ready);
      if (ready) navigator.vibrate?.(12);
    }
    if (swipeIco) {
      const p = Math.min(1, raw / 48);
      const sc = ready ? 1 : (0.72 + 0.28 * p);
      swipeIco.style.opacity = String(p.toFixed(2));
      swipeIco.style.transform = `translate3d(${icoBaseX}px,${icoBaseY}px,0) scale(${sc.toFixed(2)})`;
    }
  }, { passive: false });

  const onTouchEnd = (e) => {
    if (!msgEl) return;
    if (mode === 'swipe') {
      swipeJustEnded = true;
      setTimeout(() => { swipeJustEnded = false; }, 100);
    }
    const fire = e.type === 'touchend' && mode === 'swipe' && ready;
    const id = fire ? Number(msgEl.dataset.id) : 0;
    resetSwipe(true);
    if (fire && id) {
      closeAttach();
      if (!$('#sticker-panel')?.hidden) closeStickers();
      activateReplyById(id);
      input.focus({ preventScroll: true });
    }
  };

  wrap.addEventListener('touchend', onTouchEnd, { passive: true });
  wrap.addEventListener('touchcancel', onTouchEnd, { passive: true });
})();
$('#sp-close').append(icon('close'));
$('#sp-more').append(icon('dots'));
$('#p-toggle').append(icon('play'));
$('#p-close').append(icon('close'));
$('#rec-cancel').append(icon('trash'));
$('#rec-cancel2').append(icon('trash'));
$('#rec-flip').append(icon('flip'));
$('#aud-more').append(icon('dots'));
$('#aud-big').append(icon('pause'));
$$('#attach-menu [data-icon]').forEach((s) => s.append(icon(s.dataset.icon)));

syncSend();

input.addEventListener('input', () => {
  syncSend();
  fitInput();
  const chatId = state.activeId;
  if (chatId && state.ws?.readyState === 1) {
    const chat = state.chats.find((c) => c.id === chatId);
    if (chat?.type === 'channel') return;
    const key = `t:${chatId}`;
    if (!state.typingTimers.has(key)) {
      state.ws.send(JSON.stringify({ type: 'typing', chatId }));
      state.typingTimers.set(key, setTimeout(() => state.typingTimers.delete(key), 2500));
    }
  }
});

input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    $('#composer').requestSubmit();
  }
});

$('#composer').addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = input.value.trim();
  const chatId = state.activeId;
  if (!text || !chatId) return;

  /* клавиатура была открыта — после отправки оставляем её на месте */
  const keepKeyboard = kbVisible;
  const reply = replyTarget;
  const rawBody = reply ? packReply(reply, text) : text;
  input.value = '';
  clearReply();
  syncSend();
  fitInput();
  if (keepKeyboard && document.activeElement !== input) {
    input.focus({ preventScroll: true });
  }

  try {
    const key = await getChatKey(chatId);
    const payload = key ? await K.encryptText(key, rawBody) : rawBody;
    await deliver(chatId, payload, [], rawBody);
  } catch (err) {
    input.value = text;
    if (reply) setReply(reply);
    syncSend();
    fitInput();
    toast(err.message);
  }
});

/* общий путь для любого сообщения: текст + вложения */
async function deliver(chatId, payload, mediaIds, plainText = '') {
  if (!payload && mediaIds?.length && replyTarget && chatId === state.activeId) {
    const rawReply = packReply(replyTarget, '');
    clearReply();
    const key = await getChatKey(chatId);
    payload = key ? await K.encryptText(key, rawReply) : rawReply;
    plainText = rawReply;
  }
  const { message } = await api(`/api/chats/${chatId}/messages`, {
    method: 'POST',
    body: JSON.stringify({ body: payload, media: mediaIds }),
  });
  normalizeMessage(message);
  if (message.senderId !== state.me.id) {
    toast('В этой вкладке сменился аккаунт — обновляю…');
    setTimeout(() => location.reload(), 900);
    return message;
  }
  if (plainText) {
    state.plain.set(plainKey(chatId, message.id), plainText);
    const cleanPrev = msgPreviewText(plainText);
    if (cleanPrev) state.preview.set(chatId, cleanPrev);
    else if (message.media?.length) state.preview.set(chatId, MEDIA_LABEL[message.media[0].kind] || 'Вложение');
  } else if (message.media?.length) {
    state.preview.set(chatId, MEDIA_LABEL[message.media[0].kind] || 'Вложение');
  }
  await appendMessage(chatId, message);
  const chat = state.chats.find((c) => c.id === chatId);
  if (chat) {
    chat.lastMessage = { id: message.id, body: message.body, at: message.at, mine: true, media: message.media?.[0]?.kind || null };
  }
  state.chats = [chat, ...state.chats.filter((c) => c.id !== chatId)].filter(Boolean);
  scheduleRenderChats();
  return message;
}

/* ------------------------------------------------------ прикрепления */

const attachBtn = $('#btn-attach');
const attachMenu = $('#attach-menu');
const uploadsBox = $('#uploads');

attachBtn.addEventListener('click', () => {
  const open = attachMenu.hidden;
  if (open) closeStickers();
  attachMenu.hidden = !open;
  attachBtn.setAttribute('aria-expanded', String(open));
  setIcon(attachBtn, open ? 'close' : 'attach');
  attachBtn.setAttribute('aria-label', open ? 'Закрыть меню' : 'Прикрепить');
});

function closeAttach() {
  attachMenu.hidden = true;
  attachBtn.setAttribute('aria-expanded', 'false');
  setIcon(attachBtn, 'attach');
  attachBtn.setAttribute('aria-label', 'Прикрепить');
}

document.addEventListener('click', (e) => {
  if (!attachMenu.hidden && !attachMenu.contains(e.target) && e.target !== attachBtn && !attachBtn.contains(e.target)) closeAttach();
});

$$('#attach-menu button').forEach((b) => b.addEventListener('click', () => {
  closeAttach();
  const kind = b.dataset.attach;
  if (!state.activeId) return toast('Сначала выбери чат');
  if (kind === 'photo') $('#in-photo').click();
  else if (kind === 'video') $('#in-video').click();
  else if (kind === 'file') $('#in-file').click();
  else if (kind === 'voice') startRecording('voice');
  else if (kind === 'circle') startRecording('circle');
}));

/* --------------------------------------------------------------- стикеры */

const stickerBtn = $('#btn-star');
const stickerPanel = $('#sticker-panel');
const STICKER_CACHE_KEY = 'papuz-stickers-v2';
const STICKER_RECENT_KEY = 'papuz-stickers-recent-v1';
const STICKER_TAB_KEY = 'papuz-stickers-tab-v1';
const STICKER_RECENT_MAX = 16;
/* встроенный базовый набор: панель заполняется сразу, не дожидаясь сети */
const STICKER_FALLBACK = ['1', '2', '3', '4', '5', '6', '7', '8'];
const STICKER_BASE_PACK = {
  id: 0, slug: 'base', title: 'Базовый', shape: 'square', source: 'local',
  ownerId: 0, owner: '', mine: false, added: true, stickers: STICKER_FALLBACK.slice(),
};
let stickersReady = false;
let stickersFetched = false;
let stickersFetchedAt = 0;
let stickersRequest = null;
let stickerLoadedUser = 0;
/* раздел «Стикеры» в настройках: форма нового набора и выбранные файлы */
let stickerShape = 'square';
let stickerCreateFiles = [];
let stickerUploadTarget = 0;
let stickerUploadBusy = false;
let stickerPacks = [{ ...STICKER_BASE_PACK, stickers: STICKER_FALLBACK.slice() }];
let stickerPackBySticker = new Map(STICKER_FALLBACK.map((id) => [id, 'base']));
let stickerTab = '';
let stickerPackSlug = '';
let stickerPackBusy = false;

/* Подмена клавиатуры стикерами, как в ТГ: композер стоит на месте, а
   панель занимает ровно ту высоту, которую клавиатура уже освободила.
   Двигает её сама клавиатура (resizes-content), мы пересчитываем высоту
   на каждом кадре, поэтому нет ни прыжка, ни задержки. */
let stickerAnim = null;        // { anchor, target, closing }
let stickerRevealH = 0;        // каркас уже на всю высоту, пока клавиатура уезжает
let stickerRevealTimer = 0;
let stickerOpenToken = 0;      // отменяет отложенный blur, если панель уже закрыли
let stickerFromKeyboard = false;
let stickerTapKbTop = 0;
let stickerIdleTimer = 0;
let stickerSlideTimer = 0;

/* сторож: пока клавиатура двигается, окно меняется каждый кадр и таймер
   сбрасывается. Если движение застряло — доводим переход до конца. */
function bumpStickerIdle() {
  clearTimeout(stickerIdleTimer);
  stickerIdleTimer = setTimeout(() => {
    if (!stickerAnim) return;
    const body = $('#chat-body');
    if (!body) return;
    if (stickerAnim.closing) { finishStickerClose(); return; }
    const target = stickerAnim.target;
    stickerAnim = null;
    body.classList.remove('stickers-anchored');
    body.style.setProperty('--sticker-h', target + 'px');
    if (!lastComposerH) syncComposerHeight();
    pinMessagesBottom();
  }, 320);
}

/* Панель пришла из клавиатуры: она уже стоит в конечной позе, а каркас
   растянут на всю высоту. Пока клавиатура уезжает, стикеры нарисованы
   под ней — когда она исчезнет, чёрной полосы уже не будет. */
function releaseStickerReveal() {
  if (!stickerRevealH) return;
  stickerRevealH = 0;
  clearTimeout(stickerRevealTimer);
  $('#chat-body')?.classList.remove('stickers-anchored');
  document.documentElement.style.setProperty('--app-h', appViewportH() + 'px');
}

function scheduleStickerRevealRelease() {
  clearTimeout(stickerRevealTimer);
  stickerRevealTimer = setTimeout(() => {
    if (!stickerRevealH) return;
    /* событие resize могло потеряться — снимаем удержание, если окно
       уже вернулось на полную высоту */
    if (appViewportH() >= stickerRevealH - 4) releaseStickerReveal();
  }, 320);
}

function stickerTargetH() {
  if (kbStored) return kbStored;
  const appH = appViewportH();
  return Math.round(Math.min(Math.max(appH * 0.4, 260), 380));
}

function pinMessagesBottom() {
  if (!messagesAtBottom) return;
  const wrap = $('#messages');
  if (!wrap) return;
  /* без rAF: отложенная прокрутка отставала от роста панели на кадр,
     и лента у низа дёргалась вниз при переключении на стикеры */
  wrap.scrollTop = wrap.scrollHeight;
}

function applyStickerSwap() {
  if (!stickerAnim) return;
  const body = $('#chat-body');
  if (!body) return;
  const appH = appViewportH();

  /* возврат к клавиатуре: панель уже стоит на её месте, клавиатура
     поднимается поверх неё. Композер не двигаем, панель не сжимаем —
     когда клавиатура дошла до её верхней кромки, просто убираем панель. */
  if (stickerAnim.keep) {
    if (appH <= stickerAnim.anchor + 16) { finishStickerClose(); return; }
    bumpStickerIdle();
    return;
  }

  /* клавиатура снова поехала вверх, хотя панель ещё открывалась */
  if (!stickerAnim.closing && appH < stickerAnim.anchor) {
    stickerAnim.closing = true;
    stickerAnim.target = 0;
  }
  if (stickerAnim.closing && appH < stickerAnim.anchor) stickerAnim.anchor = appH;

  const gap = Math.max(0, Math.round(appH - stickerAnim.anchor));

  if (!stickerAnim.closing && gap >= stickerAnim.target - 1) {
    /* клавиатура уехала — панель заняла её место */
    const target = stickerAnim.target;
    stickerAnim = null;
    clearTimeout(stickerIdleTimer);
    body.classList.remove('stickers-anchored');
    body.style.setProperty('--sticker-h', target + 'px');
    syncComposerHeight();
    pinMessagesBottom();
    return;
  }
  if (stickerAnim.closing && gap <= 2) {
    /* 2 px запаса: высота панели, открытой без клавиатуры, может на
       пару пикселей отличаться от реальной высоты клавиатуры */
    finishStickerClose();
    return;
  }
  body.style.setProperty('--sticker-h', gap + 'px');
  if (!lastComposerH) syncComposerHeight();
  pinMessagesBottom();
  bumpStickerIdle();
}

function startStickerSwap(anchor, target, closing) {
  const body = $('#chat-body');
  if (!body) return;
  clearTimeout(stickerIdleTimer);
  stickerAnim = { anchor, target, closing };
  body.classList.add('stickers-anchored');
  body.classList.remove('stickers-slide');
  const appH = appViewportH();
  /* пока палец лежал на звезде, браузер уже мог снять фокус и клавиатура
     успела чуть уехать. Не обнуляем этот зазор, иначе композер на один
     кадр проваливается вниз вместе с окном. */
  let gap = Math.max(0, Math.round(appH - anchor));
  if (!closing) gap = Math.min(gap, target);
  body.style.setProperty('--sticker-h', gap + 'px');
  syncComposerHeight();
  pinMessagesBottom();
  if (!closing && gap >= target - 1) {
    /* клавиатура успела уехать до клика — панель сразу в конечной позе */
    stickerAnim = null;
    body.classList.remove('stickers-anchored');
    body.style.setProperty('--sticker-h', target + 'px');
    syncComposerHeight();
    pinMessagesBottom();
    return;
  }
  bumpStickerIdle();
}

function finishStickerClose() {
  clearTimeout(stickerIdleTimer);
  stickerOpenToken++;
  stickerAnim = null;
  stickerPanel.hidden = true;
  stickerBtn.setAttribute('aria-expanded', 'false');
  releaseStickerReveal();
  applyStickerLayout();
}

/* панель снизу: композер и лента поднимаются над её высотой */
function applyStickerLayout() {
  const body = $('#chat-body');
  if (!body) return;
  const wrap = $('#messages');
  const open = !stickerPanel.hidden;
  /* закрытие убирает отступ панели — если лента стояла у низа, браузер
     подрежет прокрутку на высоту панели, и низ «уедет». Возвращаем низ
     сразу, в том же задании, до события scroll. */
  const stick = messagesAtBottom;
  body.classList.toggle('stickers-open', open);
  if (!open) {
    clearTimeout(stickerIdleTimer);
    clearTimeout(stickerSlideTimer);
    stickerAnim = null;
    body.classList.remove('stickers-anchored', 'stickers-slide');
    body.style.removeProperty('--sticker-h');
  } else if (!stickerAnim) {
    /* высоту уже задал openStickers; здесь только страховка */
    if (!parseFloat(body.style.getPropertyValue('--sticker-h'))) {
      body.style.setProperty('--sticker-h', stickerTargetH() + 'px');
    }
  }
  syncComposerHeight();
  /* панель закрылась — если клавиатура уже стоит на месте, композер
     должен остаться на её верхней кромке, а не упасть под неё */
  updateKbLift(appViewportH(), isTextFieldFocused());
  if (wrap && !open && stick) {
    messagesAtBottom = true;
    wrap.scrollTop = wrap.scrollHeight;
  }
  if (wrap && (open || messagesAtBottom)) {
    requestAnimationFrame(() => {
      if (!stickerPanel.hidden || messagesAtBottom) wrap.scrollTop = wrap.scrollHeight;
    });
  }
}

function closeStickers() {
  if (!stickerPanel || stickerPanel.hidden) return;
  stickerOpenToken++;
  stickerFromKeyboard = false;
  stickerPanel.hidden = true;
  stickerBtn.setAttribute('aria-expanded', 'false');
  releaseStickerReveal();
  applyStickerLayout();
}

/* возвращаем клавиатуру: панель остаётся на месте, клавиатура поднимается
   поверх неё, а композер не двигается. Когда клавиатура дошла до верхней
   кромки панели, панель убираем — подмена без прыжка и без пустого кадра. */
function stickersToKeyboard() {
  if (!stickerPanel || stickerPanel.hidden) return;
  stickerOpenToken++;
  if (stickerAnim) return;
  const body = $('#chat-body');
  if (!body) return;
  const fullH = fullViewportH || appViewportH();
  const lift = parseFloat(body.style.getPropertyValue('--sticker-h')) || stickerTargetH();
  clearTimeout(stickerIdleTimer);
  stickerAnim = { anchor: Math.max(0, fullH - lift), target: 0, closing: true, keep: true };
  body.classList.add('stickers-anchored');
  body.classList.remove('stickers-slide');
  body.style.setProperty('--sticker-h', lift + 'px');
  if (!lastComposerH) syncComposerHeight();
  pinMessagesBottom();
  bumpStickerIdle();
}

/* клавиатура и стикеры не открываются вместе, как в ТГ: фокус в поле
   плавно убирает панель и возвращает клавиатуру */
$('#msg-input').addEventListener('focus', () => {
  if (!stickerPanel.hidden) stickersToKeyboard();
});

/* Последний удачный список наборов держим в localStorage: панель
   заполняется мгновенно, а свежий список догружается фоном. Наборы
   у каждого аккаунта свои (что добавлено), поэтому и кэш отдельный. */
function stickerCacheRead() {
  try {
    const raw = localStorage.getItem(stickerUserKey(STICKER_CACHE_KEY));
    if (!raw) return null;
    const data = JSON.parse(raw);
    const packs = normalizeStickerPacks(data?.packs);
    return packs.length ? packs : null;
  } catch { return null; }
}

function stickerCacheWrite() {
  try {
    localStorage.setItem(stickerUserKey(STICKER_CACHE_KEY), JSON.stringify({
      packs: stickerPacks.map((pack) => ({
        id: pack.id,
        slug: pack.slug,
        title: pack.title,
        shape: pack.shape,
        source: pack.source,
        ownerId: pack.ownerId,
        owner: pack.owner,
        mine: pack.mine,
        added: pack.added,
        stickers: pack.stickers,
      })),
    }));
  } catch {}
}

/* Недавние у каждого аккаунта свои: наборы стикеров общие, а история
   отправленного — нет. Ключ без залогиненного id не пишем. */
function stickerUserKey(base) {
  return `${base}:${state.me?.id || 0}`;
}

function stickerRecentsRead() {
  try {
    const raw = JSON.parse(localStorage.getItem(stickerUserKey(STICKER_RECENT_KEY)) || '[]');
    const list = Array.isArray(raw) ? raw.map(String).filter(Boolean) : [];
    return list.slice(0, STICKER_RECENT_MAX);
  } catch { return []; }
}

function stickerRecentsWrite(list) {
  try { localStorage.setItem(stickerUserKey(STICKER_RECENT_KEY), JSON.stringify(list)); } catch {}
}

function stickerRecentsRemember(id) {
  const sid = String(id || '');
  if (!sid) return;
  const next = [sid, ...stickerRecentsRead().filter((x) => x !== sid)].slice(0, STICKER_RECENT_MAX);
  stickerRecentsWrite(next);
  /* панель открыта на «Недавних» — только что отправленный встаёт первым */
  if (!stickerPanel.hidden && stickerTab === 'recent') renderStickerPane();
}

function stickerTabRead() {
  try {
    const tab = localStorage.getItem(stickerUserKey(STICKER_TAB_KEY));
    if (tab === 'base') return 'pack:base';
    return tab === 'recent' || (tab && tab.startsWith('pack:')) ? tab : '';
  } catch { return ''; }
}

function stickerTabWrite(tab) {
  try { localStorage.setItem(stickerUserKey(STICKER_TAB_KEY), tab); } catch {}
}

/* список с сервера может прийти с мусором или из старого кэша —
   оставляем только то, что можно нарисовать */
function normalizeStickerPacks(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const slug = String(item.slug || '').trim();
    const title = String(item.title || '').trim();
    const stickers = Array.isArray(item.stickers)
      ? item.stickers.map((x) => String(x || '').trim()).filter(Boolean)
      : [];
    if (!slug || !title || !stickers.length || seen.has(slug)) continue;
    seen.add(slug);
    out.push({
      id: Number(item.id) || 0,
      slug,
      title: title.slice(0, 60),
      shape: item.shape === 'round' ? 'round' : 'square',
      source: item.source === 'telegram' ? 'telegram' : 'local',
      ownerId: Number(item.ownerId) || 0,
      owner: String(item.owner || ''),
      mine: !!item.mine,
      added: !!item.added,
      stickers,
    });
  }
  return out;
}

/* один и тот же стикер из Telegram может лежать у нескольких наборов:
   сначала берём чужие, потом добавленные, затем свои — тап по стикеру
   должен открывать набор, который ближе самому пользователю */
function buildStickerPackMap() {
  const map = new Map();
  /* идём от чужих к своим: последний проход перекрывает предыдущие */
  const put = (pack) => {
    for (const id of pack.stickers) map.set(id, pack.slug);
  };
  stickerPacks.filter((p) => !p.added && !p.mine).forEach(put);
  stickerPacks.filter((p) => p.added && !p.mine).forEach(put);
  stickerPacks.filter((p) => p.mine).forEach(put);
  return map;
}

function applyStickersData(raw) {
  if (!stickerPacksApply(raw, { cache: true })) return false;
  stickersFetched = true;
  stickersFetchedAt = Date.now();
  ensureStickerTab();
  if (window.PAPUZ_STICKER_THUMBS || !stickerPanel.hidden) {
    renderStickerPane();
  } else {
    ensureStickerThumbs().then(() => {
      if (!stickersReady) renderStickerPane();
    });
  }
  renderStickerPack();
  return true;
}

function stickerPacksApply(raw, { cache = false } = {}) {
  const list = normalizeStickerPacks(raw);
  if (!list.length) return false;
  stickerPacks = list;
  stickerPackBySticker = buildStickerPackMap();
  if (cache) stickerCacheWrite();
  return true;
}

function addedStickerPacks() {
  return stickerPacks.filter((p) => p.added);
}

function stickerTabValid(tab) {
  if (tab === 'recent') return true;
  if (!tab || !tab.startsWith('pack:')) return false;
  const slug = tab.slice(5);
  return stickerPacks.some((p) => p.slug === slug && p.added);
}

function ensureStickerTab() {
  if (stickerTabValid(stickerTab)) return;
  const saved = stickerTabRead();
  if (stickerTabValid(saved)) {
    stickerTab = saved;
    return;
  }
  const first = addedStickerPacks()[0];
  stickerTab = stickerRecentsRead().length || !first ? 'recent' : `pack:${first.slug}`;
}

/* вкладки строятся из добавленных наборов: «Недавние» плюс по одной
   на набор, вместо двух зашитых кнопок */
let lastStickerTabsSig = '';
let lastStickerPaneSig = '';

function renderStickerTabs() {
  const row = $('#sticker-tabs');
  if (!row) return;
  const tabs = [{ key: 'recent', label: 'Недавние', icon: 'clock' }];
  for (const pack of addedStickerPacks()) {
    tabs.push({ key: `pack:${pack.slug}`, label: pack.title, thumb: pack.stickers[0] });
  }
  const sig = tabs.map((t) => `${t.key}:${t.thumb || t.icon}`).join('|');
  if (sig === lastStickerTabsSig && row.childElementCount === tabs.length) {
    for (const b of row.children) {
      const on = b.dataset.stickerTab === stickerTab;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    }
    return;
  }
  lastStickerTabsSig = sig;
  const frag = document.createDocumentFragment();
  for (const tab of tabs) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'sticker-tab';
    b.dataset.stickerTab = tab.key;
    b.setAttribute('role', 'tab');
    b.title = tab.label;
    b.setAttribute('aria-label', tab.label);
    if (tab.thumb) {
      const img = document.createElement('img');
      if (isRoundSticker(tab.thumb)) img.classList.add('is-round');
      img.dataset.stickerThumb = tab.thumb;
      img.decoding = 'async';
      img.src = stickerThumbSrc(tab.thumb);
      stickerImgFallback(img, tab.thumb);
      img.alt = '';
      img.draggable = false;
      b.append(img);
    } else {
      b.append(icon(tab.icon));
    }
    const on = tab.key === stickerTab;
    b.classList.toggle('is-active', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
    frag.append(b);
  }
  row.replaceChildren(frag);
}

let stickerThumbsPromise = null;
function upgradeStickerThumbsDom() {
  const map = window.PAPUZ_STICKER_THUMBS;
  if (!map) return;
  for (const img of document.querySelectorAll('img[data-sticker-thumb]')) {
    const id = img.dataset.stickerThumb;
    const dataUrl = map[id];
    if (dataUrl && img.src !== dataUrl) {
      img.src = dataUrl;
      img.decode?.().catch(() => {});
    }
  }
}
function ensureStickerThumbs() {
  if (window.PAPUZ_STICKER_THUMBS) return Promise.resolve(true);
  if (stickerThumbsPromise) return stickerThumbsPromise;
  stickerThumbsPromise = new Promise((resolve) => {
    const sc = document.createElement('script');
    sc.src = `/sticker-thumbs.js?v=${ASSET_V}`;
    sc.async = true;
    sc.onload = () => {
      upgradeStickerThumbsDom();
      resolve(true);
    };
    sc.onerror = () => resolve(false);
    document.head.append(sc);
  });
  return stickerThumbsPromise;
}

function stickerThumbSrc(id) {
  const map = window.PAPUZ_STICKER_THUMBS;
  if (map && map[id]) return map[id];
  if (/^[1-8]$/.test(String(id))) return `/stickers/${encodeURIComponent(id)}.webp`;
  return `/stickers/thumbs/${encodeURIComponent(id)}.webp`;
}

/* если для стикера ещё нет миниатюры, показываем полноразмерный файл */
function stickerImgFallback(img, id) {
  img.addEventListener('error', () => {
    if (img.dataset.fullTried) return;
    img.dataset.fullTried = '1';
    img.src = `/stickers/${encodeURIComponent(id)}.webp`;
  }, { once: true });
}

function stickerButton(id, cls = 'sticker-item') {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = cls;
  b.dataset.sticker = id;
  b.setAttribute('aria-label', `Стикер ${id}`);
  const img = document.createElement('img');
  if (isRoundSticker(id)) img.classList.add('is-round');
  img.dataset.stickerThumb = id;
  img.decoding = 'async';
  img.loading = 'lazy';
  img.src = stickerThumbSrc(id);
  stickerImgFallback(img, id);
  img.alt = '';
  img.draggable = false;
  b.append(img);
  return b;
}

function renderStickerPane() {
  const list = $('#sticker-list');
  if (!list) return;
  const pack = stickerTab.startsWith('pack:')
    ? stickerPacks.find((p) => p.slug === stickerTab.slice(5) && p.added)
    : null;
  const order = stickerTab === 'recent' ? stickerRecentsRead() : (pack?.stickers || []);
  const sig = `${stickerTab}|${order.join(',')}`;
  if (sig === lastStickerPaneSig && list.childElementCount > 0) {
    renderStickerTabs();
    stickersReady = true;
    return;
  }
  lastStickerPaneSig = sig;
  list.classList.toggle('is-empty', !order.length);
  if (!order.length) {
    const box = document.createElement('div');
    box.className = 'sticker-empty';
    box.append(icon(stickerTab === 'recent' ? 'clock' : 'smile'));
    const text = document.createElement('p');
    text.textContent = stickerTab === 'recent'
      ? 'Здесь появятся стикеры, которые ты отправишь'
      : 'В этом наборе пока нет стикеров';
    box.append(text);
    list.replaceChildren(box);
  } else {
    const frag = document.createDocumentFragment();
    for (const id of order) frag.append(stickerButton(id));
    list.replaceChildren(frag);
  }
  list.scrollTop = 0;
  renderStickerTabs();
  stickersReady = true;
}

function setStickerTab(tab) {
  if (!stickerTabValid(tab) || stickerTab === tab) return;
  stickerTab = tab;
  stickerTabWrite(tab);
  renderStickerPane();
}

function loadStickerPanel() {
  const uid = state.me?.id || 0;
  if (stickerLoadedUser !== uid) {
    /* сменился аккаунт: у каждого свои добавленные наборы и вкладка */
    stickerLoadedUser = uid;
    stickersReady = false;
    stickersFetched = false;
    stickersFetchedAt = 0;
    stickersRequest = null;
    stickerPacks = [{ ...STICKER_BASE_PACK, stickers: STICKER_FALLBACK.slice() }];
    stickerPackBySticker = new Map(STICKER_FALLBACK.map((id) => [id, 'base']));
    stickerTab = '';
    lastStickerTabsSig = '';
    lastStickerPaneSig = '';
    stickerPackSlug = '';
    stickerShape = 'square';
    stickerCreateFiles = [];
    stickerUploadTarget = 0;
    const sheet = $('#sticker-pack-sheet');
    if (sheet) sheet.hidden = true;
  }
  ensureStickerTab();
  if (!stickersReady) {
    /* кэш или встроенный набор — список появляется в том же кадре */
    const cached = stickerCacheRead();
    if (cached) stickerPacksApply(cached);
    ensureStickerTab();
    renderStickerPane();
  }
  if (stickersRequest) return stickersRequest;
  /* наборы могли появиться с другого устройства или из бота — раз в
     полминуты тихо перечитываем список, панель при этом не дёргается */
  if (stickersFetched && Date.now() - stickersFetchedAt < 30_000) return Promise.resolve();
  stickersRequest = (async () => {
    try {
      const res = await fetch('/api/stickers', { cache: 'no-store' });
      if (!res.ok) throw new Error('нет ответа');
      const data = await res.json();
      if (!stickerPacksApply(data?.packs, { cache: true })) throw new Error('пустой список');
      ensureStickerTab();
      renderStickerPane();
      renderStickerPack();
      stickersFetched = true;
      stickersFetchedAt = Date.now();
      if (!stickerPanel.hidden) applyStickerLayout();
    } catch {
      if (!stickersReady) {
        toast('Не удалось загрузить стикеры');
        closeStickers();
      }
    } finally {
      stickersRequest = null;
    }
  })();
  return stickersRequest;
}

/* принудительное обновление после создания, добавления или удаления:
   панель, экран набора и раздел настроек должны увидеть одно и то же */
async function refreshStickerPacks() {
  if (stickersRequest) await stickersRequest.catch(() => {});
  const res = await fetch('/api/stickers', { cache: 'no-store' });
  if (!res.ok) throw new Error('Не удалось загрузить стикеры');
  const data = await res.json();
  if (!stickerPacksApply(data?.packs, { cache: true })) return false;
  stickersReady = true;
  stickersFetched = true;
  stickersFetchedAt = Date.now();
  ensureStickerTab();
  renderStickerPane();
  renderStickerPack();
  updateStickerSettingsSub();
  renderStickerOwnList();
  return true;
}

async function sendSticker(id) {
  const chatId = state.activeId;
  if (!chatId) return toast('Сначала выбери чат');
  try {
    const { message } = await api(`/api/chats/${chatId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ body: id, kind: 'sticker' }),
    });
    normalizeMessage(message);
    state.preview.set(chatId, 'Стикер');
    await appendMessage(chatId, message);
    const chat = state.chats.find((c) => c.id === chatId);
    if (chat) {
      chat.lastMessage = {
        id: message.id, body: message.body, at: message.at,
        mine: true, kind: 'sticker', media: null,
      };
      state.chats = [chat, ...state.chats.filter((c) => c.id !== chatId)].filter(Boolean);
      scheduleRenderChats();
    }
    clearReply();
    stickerRecentsRemember(id);
    navigator.vibrate?.(8);
  } catch (err) {
    toast(err.message || 'Не удалось отправить стикер');
  }
}

/* ------------------------------------------------------ экран набора */

const packSheet = $('#sticker-pack-sheet');
const packGrid = $('#sp-grid');
const packAddBtn = $('#sp-add');
const packMoreBtn = $('#sp-more');
const packMenu = $('#sp-menu');
const packConfirm = $('#sp-confirm');
const packReport = $('#sp-report');
const packReportText = $('#sp-report-text');

function stickerPackCurrent() {
  return stickerPacks.find((p) => p.slug === stickerPackSlug) || null;
}

function stickerWord(n) {
  const abs = Math.abs(n) % 100;
  const last = abs % 10;
  if (abs > 10 && abs < 20) return 'стикеров';
  if (last === 1) return 'стикер';
  if (last >= 2 && last <= 4) return 'стикера';
  return 'стикеров';
}

function closePackMenu() {
  packMenu.hidden = true;
  packMoreBtn.setAttribute('aria-expanded', 'false');
}

/* ссылка, которой делятся: короткая, stickerpack.papuz.ru/<id> */
function packShareLink(pack) {
  return `https://stickerpack.papuz.ru/${pack.id || pack.slug}`;
}

async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* ниже запасной путь */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-1000px';
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch { return false; }
}

async function copyPackLink() {
  const pack = stickerPackCurrent();
  if (!pack) return;
  const link = packShareLink(pack);
  const ok = await copyText(link);
  toast(ok ? 'Ссылка скопирована' : link);
}

async function sendPackReport() {
  const pack = stickerPackCurrent();
  if (!pack || !pack.id) return;
  const comment = packReportText.value.trim();
  if (comment.length < 3) return toast('Напиши, что не так с набором');
  const btn = $('#sp-report-send');
  if (btn.disabled) return;
  btn.disabled = true;
  try {
    await api(`/api/stickers/packs/${pack.id}/report`, {
      method: 'POST',
      body: JSON.stringify({ comment }),
    });
    packReport.hidden = true;
    packReportText.value = '';
    toast('Жалоба отправлена');
  } catch (err) {
    toast(err.message || 'Не получилось отправить');
  } finally {
    btn.disabled = false;
  }
}

function renderStickerPack() {
  if (!stickerPackSlug) return;
  const pack = stickerPackCurrent();
  if (!pack) {
    closeStickerPack();
    return;
  }
  const count = pack.stickers.length;
  setEmojiText($('#sp-title'), pack.title);
  $('#sp-sub').textContent = [pack.owner ? `@${pack.owner}` : '', `${count} ${stickerWord(count)}`]
    .filter(Boolean).join(' · ');

  const thumb = $('#sp-thumb');
  const first = pack.stickers[0];
  if (first) {
    const img = document.createElement('img');
    if (isRoundSticker(first)) img.classList.add('is-round');
    img.src = stickerThumbSrc(first);
    stickerImgFallback(img, first);
    img.alt = '';
    img.draggable = false;
    thumb.replaceChildren(img);
  } else {
    thumb.replaceChildren();
  }

  /* три точки есть у всех: владелец правит набор, остальные могут
     скопировать ссылку и пожаловаться */
  packMoreBtn.hidden = false;
  const addStickers = $('#sp-add-stickers');
  if (addStickers) addStickers.hidden = !pack.mine;
  $('#sp-delete').hidden = !pack.mine || pack.slug === 'base';
  $('#sp-report-open').hidden = !!pack.mine || pack.slug === 'base';
  closePackMenu();
  packAddBtn.textContent = pack.added
    ? 'Убрать из моих'
    : `Добавить ${count} ${stickerWord(count)}`;
  packAddBtn.classList.toggle('is-added', pack.added);
  /* до первого ответа сервера у базового набора ещё нет id — кнопку
     не жмём, иначе уйдём в /packs/0 */
  packAddBtn.disabled = !pack.id;

  const frag = document.createDocumentFragment();
  for (const id of pack.stickers) frag.append(stickerButton(id, 'sp-item'));
  packGrid.replaceChildren(frag);
  packGrid.scrollTop = 0;
}

function openStickerPack(slug) {
  const pack = stickerPacks.find((p) => p.slug === slug);
  if (!pack) return;
  stickerPackSlug = slug;
  packConfirm.hidden = true;
  packReport.hidden = true;
  renderStickerPack();
  packSheet.hidden = false;
  document.documentElement.classList.add('pack-open');
}

function closeStickerPack() {
  if (!packSheet || packSheet.hidden) return;
  packSheet.hidden = true;
  stickerPackSlug = '';
  packConfirm.hidden = true;
  packReport.hidden = true;
  packReportText.value = '';
  closePackMenu();
  document.documentElement.classList.remove('pack-open');
}

/* стикер в чужом сообщении знает только свой id: ищем набор по составу,
   а если кэш старый — один раз перечитываем список с сервера */
async function openStickerPackBySticker(id) {
  const sid = String(id || '');
  if (!sid) return;
  let slug = stickerPackBySticker.get(sid);
  if (!slug) {
    stickersFetched = false;
    await loadStickerPanel().catch(() => {});
    slug = stickerPackBySticker.get(sid);
  }
  if (!slug) return toast('Набор этого стикера больше недоступен');
  openStickerPack(slug);
  if (!stickersFetched) loadStickerPanel();
}

function refreshStickerViews() {
  /* панель может быть закрыта, но её содержимое всё равно должно
     соответствовать вкладкам к следующему открытию */
  renderStickerPane();
}

async function toggleStickerPack() {
  const pack = stickerPackCurrent();
  if (!pack || !pack.id || stickerPackBusy) return;
  stickerPackBusy = true;
  packAddBtn.disabled = true;
  try {
    await api(`/api/stickers/packs/${pack.id}/${pack.added ? 'remove' : 'add'}`, { method: 'POST' });
    pack.added = !pack.added;
    stickerCacheWrite();
    ensureStickerTab();
    refreshStickerViews();
    renderStickerPack();
    toast(pack.added ? 'Набор добавлен' : 'Набор убран из моих');
  } catch (err) {
    toast(err.message || 'Не получилось');
  } finally {
    stickerPackBusy = false;
    const current = stickerPackCurrent();
    if (current) packAddBtn.disabled = false;
  }
}

async function deleteStickerPack() {
  const pack = stickerPackCurrent();
  if (!pack || !pack.mine || pack.slug === 'base') return;
  packConfirm.hidden = true;
  closePackMenu();
  try {
    await api(`/api/stickers/packs/${pack.id}`, { method: 'DELETE' });
    stickerPacks = stickerPacks.filter((p) => p.slug !== pack.slug);
    stickerPackBySticker = buildStickerPackMap();
    stickerCacheWrite();
    closeStickerPack();
    ensureStickerTab();
    refreshStickerViews();
    renderStickerSettings();
    toast('Набор удалён');
  } catch (err) {
    toast(err.message || 'Не получилось');
  }
}

packSheet.addEventListener('click', (e) => {
  if (e.target.closest('[data-pack-close]') || e.target.closest('#sp-close')) {
    closeStickerPack();
    return;
  }
  if (e.target.closest('#sp-more')) {
    const open = packMenu.hidden;
    packMenu.hidden = !open;
    packMoreBtn.setAttribute('aria-expanded', String(open));
    return;
  }
  if (e.target.closest('#sp-add-stickers')) {
    const pack = stickerPackCurrent();
    closePackMenu();
    if (pack) stickerPickFiles(pack.id);
    return;
  }
  if (e.target.closest('#sp-copy')) {
    closePackMenu();
    copyPackLink();
    return;
  }
  if (e.target.closest('#sp-report-open')) {
    closePackMenu();
    if (!stickerPackCurrent()) return;
    packReportText.value = '';
    packReport.hidden = false;
    packReportText.focus();
    return;
  }
  if (e.target.closest('#sp-report-cancel')) {
    packReport.hidden = true;
    return;
  }
  if (e.target.closest('#sp-report-send')) {
    sendPackReport();
    return;
  }
  if (e.target.closest('#sp-delete')) {
    const pack = stickerPackCurrent();
    if (!pack) return;
    closePackMenu();
    $('#sp-confirm-text').textContent = `Удалить набор «${pack.title}»? Стикеры в старых сообщениях останутся.`;
    packConfirm.hidden = false;
    return;
  }
  if (e.target.closest('#sp-confirm-cancel')) {
    packConfirm.hidden = true;
    return;
  }
  if (e.target.closest('#sp-confirm-ok')) {
    deleteStickerPack();
    return;
  }
  if (e.target.closest('#sp-add')) {
    toggleStickerPack();
    return;
  }
  const item = e.target.closest('#sp-grid [data-sticker]');
  if (item) {
    closeStickerPack();
    sendSticker(item.dataset.sticker);
  }
});

document.addEventListener('click', (e) => {
  if (packMenu.hidden) return;
  if (packMenu.contains(e.target) || packMoreBtn.contains(e.target)) return;
  closePackMenu();
});

/* ------------------------------------------------ стикеры в настройках */

function stickerPackWord(n) {
  const abs = Math.abs(n) % 100;
  const last = abs % 10;
  if (abs > 10 && abs < 20) return 'наборов';
  if (last === 1) return 'набор';
  if (last >= 2 && last <= 4) return 'набора';
  return 'наборов';
}

function stickerSettingsLinked() {
  return state.notify?.telegram?.active === true;
}

function stickerOwnPacks() {
  return stickerPacks.filter((p) => p.mine);
}

function updateStickerSettingsSub() {
  const sub = $('#set-stickers-sub');
  if (!sub) return;
  const n = stickerOwnPacks().length;
  sub.textContent = n ? `${n} ${stickerPackWord(n)}` : 'Свои наборы и импорт';
}

function syncStickerShapeButtons() {
  $$('[data-sticker-shape]').forEach((b) => {
    const on = b.dataset.stickerShape === stickerShape;
    b.classList.toggle('is-active', on);
    b.setAttribute('aria-pressed', String(on));
  });
}

function updateStickerCreateState() {
  const btn = $('#sticker-create-btn');
  if (!btn) return;
  const title = ($('#sticker-new-title')?.value || '').trim();
  const n = stickerCreateFiles.length;
  btn.disabled = stickerUploadBusy || !title || !n;
  const pick = $('#sticker-pick-btn');
  if (pick) pick.disabled = stickerUploadBusy;
  const label = $('#sticker-pick-sub');
  if (label) {
    label.textContent = n
      ? `Выбрано ${n} ${stickerWord(n)}`
      : 'Стикеры не выбраны';
  }
}

function renderStickerOwnList() {
  const list = $('#sticker-own-list');
  if (!list) return;
  const packs = stickerOwnPacks();
  if (!packs.length) {
    const box = document.createElement('div');
    box.className = 'sticker-own-empty';
    const title = document.createElement('p');
    title.className = 'sticker-own-empty-title';
    title.textContent = 'Пока нет своих наборов';
    const text = document.createElement('p');
    text.className = 'sticker-own-empty-text';
    text.textContent = stickerSettingsLinked()
      ? 'Создай набор с нуля или пришли боту стикер из Telegram.'
      : 'Создание станет доступно после привязки Telegram.';
    box.append(title, text);
    list.replaceChildren(box);
    return;
  }

  const frag = document.createDocumentFragment();
  for (const pack of packs) {
    const row = document.createElement('div');
    row.className = 'sticker-own-row';
    row.dataset.packId = String(pack.id);

    const thumb = document.createElement('span');
    thumb.className = 'sticker-own-thumb';
    const first = pack.stickers[0];
    if (first) {
      const img = document.createElement('img');
      if (isRoundSticker(first)) img.classList.add('is-round');
      img.src = stickerThumbSrc(first);
      stickerImgFallback(img, first);
      img.alt = '';
      img.draggable = false;
      thumb.append(img);
    }

    const body = document.createElement('span');
    body.className = 'sticker-own-body';
    const title = document.createElement('span');
    title.className = 'sticker-own-title';
    setEmojiText(title, pack.title);
    const sub = document.createElement('span');
    sub.className = 'sticker-own-sub';
    const count = pack.stickers.length;
    const kind = pack.source === 'telegram'
      ? 'из Telegram'
      : (pack.shape === 'round' ? 'закруглённые' : 'квадратные');
    sub.textContent = `${count} ${stickerWord(count)} · ${kind}`;
    body.append(title, sub);

    const actions = document.createElement('span');
    actions.className = 'sticker-own-actions';
    if (stickerSettingsLinked()) {
      const add = document.createElement('button');
      add.type = 'button';
      add.className = 'sticker-own-add';
      add.dataset.stickerPackAdd = String(pack.id);
      add.textContent = 'Добавить';
      actions.append(add);
    }
    if (pack.slug !== 'base') {
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'sticker-own-del';
      del.dataset.stickerPackDel = String(pack.id);
      del.setAttribute('aria-label', `Удалить набор «${pack.title}»`);
      del.title = 'Удалить набор';
      del.append(icon('trash'));
      actions.append(del);
    }

    row.append(thumb, body, actions);
    frag.append(row);
  }
  list.replaceChildren(frag);
}

function renderStickerSettings() {
  const linked = stickerSettingsLinked();
  const need = $('#sticker-need-tg');
  const create = $('#sticker-create-wrap');
  if (need) need.hidden = linked;
  if (create) create.hidden = !linked;
  syncStickerShapeButtons();
  updateStickerCreateState();
  updateStickerSettingsSub();
  renderStickerOwnList();
}

/* приводим любую картинку к квадрату 512×512 ещё на телефоне: сервер
   получает готовый стикер и не тратит трафик на огромные фото */
function stickerPrepareFile(file) {
  return new Promise((resolve, reject) => {
    if (!file || !file.size) { reject(new Error('Пустой файл')); return; }
    if (file.papuzCropped) { resolve(file); return; }
    if (file.size > 25 * 1024 * 1024) { reject(new Error('Файл слишком большой')); return; }
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      try {
        const S = 512;
        const canvas = document.createElement('canvas');
        canvas.width = S;
        canvas.height = S;
        const ctx = canvas.getContext('2d');
        const jpeg = /jpe?g/i.test(file.type) || /\.jpe?g$/i.test(file.name);
        if (jpeg) {
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 0, S, S);
        }
        const scale = Math.min(S / img.naturalWidth, S / img.naturalHeight);
        const w = Math.max(1, Math.round(img.naturalWidth * scale));
        const h = Math.max(1, Math.round(img.naturalHeight * scale));
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, Math.round((S - w) / 2), Math.round((S - h) / 2), w, h);
        canvas.toBlob((blob) => {
          URL.revokeObjectURL(url);
          if (!blob) reject(new Error('Не получилось подготовить стикер'));
          else resolve(blob);
        }, 'image/webp', 0.9);
      } catch (err) {
        URL.revokeObjectURL(url);
        reject(err);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Картинку не получилось открыть'));
    };
    img.src = url;
  });
}

function stickerPickFiles(target = 0) {
  if (stickerUploadBusy) return toast('Подожди, уже добавляю');
  if (!stickerSettingsLinked()) {
    /* привязку могли включить в соседней вкладке — обновим на будущее */
    loadNotifications({ quiet: true });
    return toast('Для создания стикеров включи уведомления через Telegram');
  }
  stickerUploadTarget = Number(target) || 0;
  const input = $('#sticker-files');
  if (!input) return;
  input.value = '';
  input.click();
}

async function stickerCreatePack() {
  if (stickerUploadBusy) return;
  const titleInput = $('#sticker-new-title');
  const title = (titleInput?.value || '').trim();
  if (!title) return toast('Введи название набора');
  if (!stickerCreateFiles.length) return toast('Выбери стикеры');
  if (!stickerSettingsLinked()) return toast('Для создания стикеров включи уведомления через Telegram');

  stickerUploadBusy = true;
  updateStickerCreateState();
  const files = stickerCreateFiles.slice();
  let packId = 0;
  let added = 0;
  let failed = 0;
  try {
    for (let i = 0; i < files.length; i++) {
      toast(`Готовлю стикер ${i + 1} из ${files.length}…`, 60_000);
      let blob;
      try {
        blob = await stickerPrepareFile(files[i]);
      } catch {
        failed += 1;
        continue;
      }
      if (!packId) {
        const data = await api(
          `/api/stickers/packs?title=${encodeURIComponent(title)}&shape=${encodeURIComponent(stickerShape)}`,
          { method: 'POST', body: blob }
        );
        packId = Number(data?.pack?.id) || 0;
        if (!packId) throw new Error('Не удалось создать набор');
        added = 1;
      } else {
        await api(`/api/stickers/packs/${packId}/items`, { method: 'POST', body: blob });
        added += 1;
      }
    }
    if (!added) throw new Error('Не получилось добавить ни одного стикера');
    stickerCreateFiles = [];
    if (titleInput) titleInput.value = '';
    stickerShape = 'square';
    syncStickerShapeButtons();
    await refreshStickerPacks();
    renderStickerSettings();
    toast(failed
      ? `Набор создан, но ${failed} ${stickerWord(failed)} не добавились`
      : 'Набор создан');
  } catch (err) {
    if (packId) {
      await refreshStickerPacks().catch(() => {});
      renderStickerSettings();
    }
    toast(err.message || 'Не получилось создать набор');
  } finally {
    stickerUploadBusy = false;
    updateStickerCreateState();
  }
}

async function stickerAddToPack(pack, files) {
  if (stickerUploadBusy) return toast('Подожди, уже добавляю');
  if (!stickerSettingsLinked()) return toast('Для создания стикеров включи уведомления через Telegram');
  stickerUploadBusy = true;
  updateStickerCreateState();
  let added = 0;
  let failed = 0;
  let full = false;
  try {
    for (let i = 0; i < files.length; i++) {
      toast(`Добавляю ${i + 1} из ${files.length}…`, 60_000);
      let blob;
      try {
        blob = await stickerPrepareFile(files[i]);
      } catch {
        failed += 1;
        continue;
      }
      try {
        await api(`/api/stickers/packs/${pack.id}/items`, { method: 'POST', body: blob });
        added += 1;
      } catch (err) {
        if (err.status === 400 && /слишком много/i.test(err.message)) {
          full = true;
          break;
        }
        failed += 1;
      }
    }
    await refreshStickerPacks();
    renderStickerSettings();
    if (added) toast(full ? `Добавлено ${added}. Набор заполнен` : `Добавлено: ${added}`);
    else if (full) toast('Набор заполнен — больше стикеров не добавить');
    else toast('Не получилось добавить стикеры');
  } catch (err) {
    toast(err.message || 'Не получилось добавить стикеры');
    await refreshStickerPacks().catch(() => {});
    renderStickerSettings();
  } finally {
    stickerUploadBusy = false;
    updateStickerCreateState();
  }
}

async function stickerDeleteOwn(pack) {
  try {
    await api(`/api/stickers/packs/${pack.id}`, { method: 'DELETE' });
    if (stickerPackSlug === pack.slug) closeStickerPack();
    stickerPacks = stickerPacks.filter((p) => p.slug !== pack.slug);
    stickerPackBySticker = buildStickerPackMap();
    stickerCacheWrite();
    ensureStickerTab();
    refreshStickerViews();
    renderStickerSettings();
    toast('Набор удалён');
  } catch (err) {
    toast(err.message || 'Не получилось');
  }
}

async function loadStickerSettings() {
  renderStickerSettings();
  try {
    if (stickersRequest) await stickersRequest.catch(() => {});
    await Promise.all([
      loadNotifications({ quiet: true }),
      refreshStickerPacks().catch(() => {}),
    ]);
  } catch {}
  renderStickerSettings();
}

let stickerDeleteTimer = 0;
$('#sticker-own-list')?.addEventListener('click', (e) => {
  const add = e.target.closest('[data-sticker-pack-add]');
  if (add) {
    const pack = stickerPacks.find((p) => p.id === Number(add.dataset.stickerPackAdd));
    if (pack) stickerPickFiles(pack.id);
    return;
  }
  const del = e.target.closest('[data-sticker-pack-del]');
  if (!del) return;
  const pack = stickerPacks.find((p) => p.id === Number(del.dataset.stickerPackDel));
  if (!pack) return;
  if (!del.classList.contains('is-armed')) {
    $$('.sticker-own-del.is-armed').forEach((b) => b.classList.remove('is-armed'));
    del.classList.add('is-armed');
    clearTimeout(stickerDeleteTimer);
    stickerDeleteTimer = setTimeout(() => del.classList.remove('is-armed'), 4000);
    toast('Нажми ещё раз, чтобы удалить набор');
    return;
  }
  clearTimeout(stickerDeleteTimer);
  del.classList.remove('is-armed');
  stickerDeleteOwn(pack);
});

$('#sticker-create-wrap')?.addEventListener('click', (e) => {
  const b = e.target.closest('[data-sticker-shape]');
  if (!b) return;
  stickerShape = b.dataset.stickerShape === 'round' ? 'round' : 'square';
  syncStickerShapeButtons();
});

$('#sticker-new-title')?.addEventListener('input', updateStickerCreateState);
$('#sticker-pick-btn')?.addEventListener('click', () => stickerPickFiles(0));
$('#sticker-create-btn')?.addEventListener('click', stickerCreatePack);
$('#sticker-refresh')?.addEventListener('click', async () => {
  try {
    await refreshStickerPacks();
    renderStickerSettings();
    toast('Обновлено');
  } catch (err) {
    toast(err.message || 'Не получилось обновить');
  }
});

/* ------------------------------------------- редактор квадрата для стикеров */

/* Загруженное фото обязательно проходит через квадратную рамку: двигаем
   пальцем, масштабируем щипком или ползунком. На выходе — 512×512 WebP,
   поэтому сервер уже не добавляет прозрачные поля. */
const STICKER_CROP_SIZE = 512;
const STICKER_CROP_MAX_ZOOM = 4;
let stickerCropSession = null;

function stickerCropLoad(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => resolve({ img, url });
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Картинку не получилось открыть'));
    };
    img.src = url;
  });
}

function stickerCropClamp(session) {
  const iw = session.img.naturalWidth * session.scale;
  const ih = session.img.naturalHeight * session.scale;
  session.x = Math.min(0, Math.max(session.frameW - iw, session.x));
  session.y = Math.min(0, Math.max(session.frameH - ih, session.y));
}

function stickerCropDraw(session = stickerCropSession) {
  if (!session) return;
  const canvas = $('#crop-canvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const { frameW, frameH, dpr } = session;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, frameW, frameH);
  ctx.fillStyle = '#080b0d';
  ctx.fillRect(0, 0, frameW, frameH);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(
    session.img,
    session.x,
    session.y,
    session.img.naturalWidth * session.scale,
    session.img.naturalHeight * session.scale,
  );
}

function stickerCropFit(session) {
  const frame = $('#crop-frame');
  const canvas = $('#crop-canvas');
  if (!frame || !canvas) return false;
  const rect = frame.getBoundingClientRect();
  const iw = session.img.naturalWidth;
  const ih = session.img.naturalHeight;
  if (!cropSizeOk(rect.width) || !cropSizeOk(rect.height) || !iw || !ih) return false;
  session.frameW = Math.round(rect.width);
  session.frameH = Math.round(rect.height);
  session.base = Math.max(session.frameW / iw, session.frameH / ih);
  session.zoom = 1;
  session.scale = session.base;
  session.x = (session.frameW - iw * session.base) / 2;
  session.y = (session.frameH - ih * session.base) / 2;
  session.dpr = Math.min(3, window.devicePixelRatio || 1);
  canvas.width = Math.round(session.frameW * session.dpr);
  canvas.height = Math.round(session.frameH * session.dpr);
  const range = $('#crop-range');
  if (range) range.value = '1';
  stickerCropDraw(session);
  return true;
}

function cropSizeOk(value) {
  return Number.isFinite(value) && value > 0;
}

function stickerCropZoomTo(next, anchorX, anchorY) {
  const session = stickerCropSession;
  if (!session) return;
  const zoom = Math.min(STICKER_CROP_MAX_ZOOM, Math.max(1, Number(next) || 1));
  if (Math.abs(zoom - session.zoom) < 0.001) return;
  const ix = (anchorX - session.x) / session.scale;
  const iy = (anchorY - session.y) / session.scale;
  session.zoom = zoom;
  session.scale = session.base * zoom;
  session.x = anchorX - ix * session.scale;
  session.y = anchorY - iy * session.scale;
  stickerCropClamp(session);
  const range = $('#crop-range');
  if (range) range.value = String(zoom);
  stickerCropDraw(session);
}

function stickerCropFinish(result) {
  const session = stickerCropSession;
  if (!session || session.busy) return;
  stickerCropSession = null;
  const layer = $('#sticker-crop');
  if (layer) layer.hidden = true;
  document.documentElement.classList.remove('crop-open');
  syncSnowLoop();
  URL.revokeObjectURL(session.url);
  session.resolve(result);
}

async function stickerCropCommit() {
  const session = stickerCropSession;
  if (!session || session.busy || !session.frameW || !session.frameH) return;
  session.busy = true;
  const done = $('#crop-done');
  if (done) done.disabled = true;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = STICKER_CROP_SIZE;
    canvas.height = STICKER_CROP_SIZE;
    const ctx = canvas.getContext('2d');
    const k = STICKER_CROP_SIZE / session.frameW;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(
      session.img,
      session.x * k,
      session.y * k,
      session.img.naturalWidth * session.scale * k,
      session.img.naturalHeight * session.scale * k,
    );
    const toBlob = (type) => new Promise((resolve) => canvas.toBlob(resolve, type, 0.92));
    let blob = await toBlob('image/webp');
    let ext = 'webp';
    if (!blob) {
      blob = await toBlob('image/png');
      ext = 'png';
    }
    if (!blob) throw new Error('Не получилось сохранить');
    const base = (session.file.name || 'sticker')
      .replace(/\.[^.]+$/, '')
      .replace(/[^\w.-]+/g, '_')
      .slice(0, 40) || 'sticker';
    const file = new File([blob], `${base}.${ext}`, { type: blob.type || `image/${ext}` });
    file.papuzCropped = true;
    /* снимаем busy перед закрытием: finish сам проверяет, что сессия ещё жива */
    session.busy = false;
    stickerCropFinish({ file });
  } catch {
    session.busy = false;
    if (done) done.disabled = false;
    toast('Не получилось обрезать фото');
  }
}

async function stickerCropOne(file, index, total) {
  let loaded;
  try {
    loaded = await stickerCropLoad(file);
  } catch {
    toast('Картинку не получилось открыть');
    return { skip: true };
  }
  if (!loaded.img.naturalWidth || !loaded.img.naturalHeight) {
    URL.revokeObjectURL(loaded.url);
    toast('Картинку не получилось открыть');
    return { skip: true };
  }

  const layer = $('#sticker-crop');
  const title = $('#crop-title');
  const sub = $('#crop-sub');
  const skip = $('#crop-skip');
  const done = $('#crop-done');
  if (!layer) {
    URL.revokeObjectURL(loaded.url);
    return { skip: true };
  }

  const session = {
    file,
    img: loaded.img,
    url: loaded.url,
    resolve: null,
    frameW: 0,
    frameH: 0,
    base: 1,
    zoom: 1,
    scale: 1,
    x: 0,
    y: 0,
    dpr: 1,
    busy: false,
  };
  const result = new Promise((resolve) => { session.resolve = resolve; });
  stickerCropSession = session;
  layer.hidden = false;
  document.documentElement.classList.add('crop-open');
  if (title) title.textContent = total > 1 ? `Стикер ${index + 1} из ${total}` : 'Стикер';
  if (sub) sub.textContent = 'Двигай и масштабируй';
  if (skip) skip.hidden = total < 2;
  /* до замера рамки холст ещё 300×150 — не даём нажать «Готово» раньше времени */
  if (done) done.disabled = true;
  const range = $('#crop-range');
  if (range) range.value = '1';

  /* ждём кадр, чтобы рамка уже была в нужном размере */
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  if (stickerCropSession !== session) return result;
  if (!stickerCropFit(session)) {
    stickerCropFinish({ cancel: true });
  } else if (done) {
    done.disabled = false;
  }
  return result;
}

async function stickerCropFiles(files) {
  if (stickerCropSession) stickerCropFinish({ cancel: true });
  const out = [];
  for (let i = 0; i < files.length; i++) {
    const res = await stickerCropOne(files[i], i, files.length);
    if (res?.cancel) return null;
    if (res?.file) out.push(res.file);
  }
  return out;
}

/* жесты: один палец — двигаем, два — масштабируем вокруг середины */
const cropFrameEl = $('#crop-frame');
if (cropFrameEl) {
  const pointers = new Map();
  let gesture = null;

  const pointOf = (event) => {
    const rect = cropFrameEl.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  };

  const resetGesture = () => {
    const session = stickerCropSession;
    if (!session) {
      gesture = null;
      return;
    }
    if (pointers.size === 1) {
      const p = [...pointers.values()][0];
      gesture = { type: 'pan', px: p.x, py: p.y, x: session.x, y: session.y };
    } else if (pointers.size >= 2) {
      const [a, b] = [...pointers.values()];
      gesture = {
        type: 'pinch',
        dist: Math.hypot(a.x - b.x, a.y - b.y),
        midX: (a.x + b.x) / 2,
        midY: (a.y + b.y) / 2,
        zoom: session.zoom,
        scale: session.scale,
        x: session.x,
        y: session.y,
      };
    } else {
      gesture = null;
    }
  };

  cropFrameEl.addEventListener('pointerdown', (event) => {
    if (!stickerCropSession) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    cropFrameEl.setPointerCapture?.(event.pointerId);
    pointers.set(event.pointerId, pointOf(event));
    resetGesture();
    event.preventDefault();
  });

  cropFrameEl.addEventListener('pointermove', (event) => {
    if (!pointers.has(event.pointerId)) return;
    const session = stickerCropSession;
    if (!session) return;
    pointers.set(event.pointerId, pointOf(event));

    if (pointers.size === 1 && gesture?.type === 'pan') {
      const p = [...pointers.values()][0];
      session.x = gesture.x + (p.x - gesture.px);
      session.y = gesture.y + (p.y - gesture.py);
      stickerCropClamp(session);
      stickerCropDraw(session);
    } else if (pointers.size >= 2 && gesture?.type === 'pinch' && gesture.dist > 0) {
      const [a, b] = [...pointers.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      const midX = (a.x + b.x) / 2;
      const midY = (a.y + b.y) / 2;
      const zoom = Math.min(STICKER_CROP_MAX_ZOOM, Math.max(1, gesture.zoom * (dist / gesture.dist)));
      const scale = session.base * zoom;
      const ix = (gesture.midX - gesture.x) / gesture.scale;
      const iy = (gesture.midY - gesture.y) / gesture.scale;
      session.zoom = zoom;
      session.scale = scale;
      session.x = midX - ix * scale;
      session.y = midY - iy * scale;
      stickerCropClamp(session);
      const range = $('#crop-range');
      if (range) range.value = String(zoom);
      stickerCropDraw(session);
    }
    event.preventDefault();
  });

  const endPointer = (event) => {
    if (!pointers.has(event.pointerId)) return;
    pointers.delete(event.pointerId);
    cropFrameEl.releasePointerCapture?.(event.pointerId);
    resetGesture();
  };
  cropFrameEl.addEventListener('pointerup', endPointer);
  cropFrameEl.addEventListener('pointercancel', endPointer);

  cropFrameEl.addEventListener('wheel', (event) => {
    if (!stickerCropSession) return;
    event.preventDefault();
    const p = pointOf(event);
    stickerCropZoomTo(stickerCropSession.zoom * Math.exp(-event.deltaY * 0.0015), p.x, p.y);
  }, { passive: false });
}

$('#crop-range')?.addEventListener('input', (event) => {
  const session = stickerCropSession;
  if (!session) return;
  stickerCropZoomTo(Number(event.currentTarget.value), session.frameW / 2, session.frameH / 2);
});

$('#crop-cancel')?.addEventListener('click', () => stickerCropFinish({ cancel: true }));
$('#crop-skip')?.addEventListener('click', () => stickerCropFinish({ skip: true }));
$('#crop-done')?.addEventListener('click', stickerCropCommit);

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && stickerCropSession) {
    stickerCropFinish({ cancel: true });
  }
});


$('#sticker-files')?.addEventListener('change', async (e) => {
  const input = e.currentTarget;
  const picked = [...(input.files || [])].filter((f) => (
    /^image\//i.test(f.type) || /\.(png|jpe?g|webp|gif|bmp|avif|heic|heif)$/i.test(f.name)
  ));
  input.value = '';
  if (!picked.length) return toast('Выбери картинки');
  const target = stickerUploadTarget;
  stickerUploadTarget = 0;
  const pack = target ? stickerPacks.find((p) => p.id === target) : null;
  if (target && !pack) return toast('Набор не найден');
  /* каждое фото проходит через квадратную рамку; отмена X прерывает всё */
  const files = await stickerCropFiles(picked);
  if (!files) return;
  if (!files.length) return toast('Ни один стикер не выбран');
  if (!target) {
    stickerCreateFiles = files;
    updateStickerCreateState();
    return;
  }
  stickerAddToPack(pack, files);
});

/* набор маленький — прогреваем сразу, как только показали приложение;
   из кэша панель заполняется синхронно, сеть только обновляет список */
function prefetchStickersSoon({ fetchNetwork = true } = {}) {
  const run = () => {
    ensureStickerThumbs();
    if (!fetchNetwork) {
      const cached = stickerCacheRead();
      if (cached) stickerPacksApply(cached);
      ensureStickerTab();
      return;
    }
    if (!stickersFetched && !stickersRequest) loadStickerPanel();
  };
  if (window.requestIdleCallback) requestIdleCallback(run, { timeout: 1200 });
  else setTimeout(run, 400);
}

/* не даём кнопке забрать фокус до click: иначе клавиатура начнёт
   уезжать ещё до того, как композер встанет на её верх, и на кадр
   провалится вниз. blur делаем сами в openStickers, уже после якоря. */
stickerBtn.addEventListener('mousedown', (e) => e.preventDefault());

/* запоминаем верх клавиатуры до blur — иначе к моменту click она уже
   начнёт уезжать и панель встанет не на её место */
stickerBtn.addEventListener('pointerdown', () => {
  stickerTapKbTop = kbVisible ? kbTopY : 0;
  setTimeout(() => { stickerTapKbTop = 0; }, 1200);
});

function openStickers(kbTop) {
  const body = $('#chat-body');
  if (!body) return;
  closeAttach();
  stickerFromKeyboard = kbTop > 0;
  const target = stickerFromKeyboard ? (kbSize || stickerTargetH()) : stickerTargetH();
  body.style.setProperty('--sticker-h', target + 'px');
  stickerPanel.hidden = false;
  stickerBtn.setAttribute('aria-expanded', 'true');
  body.classList.add('stickers-open');
  if (stickerFromKeyboard) {
    const fullH = Math.max(fullViewportH || 0, kbTop + target, appViewportH());
    stickerRevealH = fullH;
    body.classList.add('stickers-anchored');
    body.classList.remove('stickers-slide');
    document.documentElement.style.setProperty('--app-h', fullH + 'px');
    scheduleStickerRevealRelease();
  } else {
    body.classList.remove('stickers-anchored', 'stickers-slide');
    clearTimeout(stickerSlideTimer);
  }
  if (!lastComposerH) syncComposerHeight();
  pinMessagesBottom();
  $('#msg-input').blur();
}

stickerBtn.addEventListener('click', () => {
  if (!stickerPanel.hidden) {
    $('#msg-input').focus({ preventScroll: true });
    return;
  }
  const kbTop = stickerTapKbTop || (kbVisible ? kbTopY : 0);
  stickerTapKbTop = 0;
  if (!stickersReady) {
    /* встроенный набор рисуется сразу, манифест догружается фоном —
       панель не ждёт сеть ни кадра */
    loadStickerPanel();
    if (!stickersReady) return;
  }
  openStickers(kbTop);
  loadStickerPanel();
});

$('#sticker-list').addEventListener('click', (e) => {
  const b = e.target.closest('[data-sticker]');
  if (b) sendSticker(b.dataset.sticker);
});

$('#sticker-tabs').addEventListener('click', (e) => {
  const b = e.target.closest('[data-sticker-tab]');
  if (!b || !stickerPanel.contains(b)) return;
  if (b.dataset.stickerTab === stickerTab) return;
  setStickerTab(b.dataset.stickerTab);
  navigator.vibrate?.(4);
});

document.addEventListener('click', (e) => {
  if (stickerPanel.hidden) return;
  /* вкладки перерисовываются прямо в обработчике клика, поэтому к моменту
     всплытия до document нажатая кнопка уже не в дереве. Путь события
     помнит, что клик был внутри панели, — по нему и решаем. */
  const path = e.composedPath ? e.composedPath() : [];
  if (path.includes(stickerPanel) || path.includes(stickerBtn) || stickerBtn.contains(e.target)) return;
  /* тап по полю ввода: focus сам плавно вернёт клавиатуру на место
     панели. Если здесь ещё и закрыть панель, композер сначала уедет
     вниз, а уже потом поднимется вместе с клавиатурой. */
  if (e.target.closest('#msg-input, .c-field')) {
    $('#msg-input').focus();
    return;
  }
  closeStickers();
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!packSheet.hidden) {
    if (!packConfirm.hidden) { packConfirm.hidden = true; return; }
    if (!packMenu.hidden) { closePackMenu(); return; }
    closeStickerPack();
    return;
  }
  if (!stickerPanel.hidden) closeStickers();
});

function uploadRow(label) {
  uploadsBox.hidden = false;
  const row = document.createElement('div');
  row.className = 'upload';
  const text = document.createElement('span');
  text.textContent = label;
  text.style.whiteSpace = 'nowrap';
  text.style.overflow = 'hidden';
  text.style.textOverflow = 'ellipsis';
  const bar = document.createElement('span');
  bar.className = 'u-bar';
  const fill = document.createElement('i');
  bar.append(fill);
  row.append(text, bar);
  uploadsBox.append(row);
  let hideTimer = null;
  return {
    progress(p) { fill.style.transform = `scaleX(${Math.max(0, Math.min(1, p))})`; },
    label(t) { text.textContent = t; },
    done() {
      row.classList.add('done');
      fill.style.transform = 'scaleX(1)';
      hideTimer = setTimeout(() => { row.remove(); if (!uploadsBox.children.length) uploadsBox.hidden = true; }, 900);
    },
    fail(msg) {
      row.classList.add('err');
      text.textContent = msg;
      fill.style.transform = 'scaleX(0)';
      const t = hideTimer;
      if (t) clearTimeout(t);
      setTimeout(() => { row.remove(); if (!uploadsBox.children.length) uploadsBox.hidden = true; }, 4000);
    },
  };
}

async function ensureChatKey(chatId) {
  const chat = state.chats.find((c) => c.id === chatId);
  if (chat && chat.type !== 'dm') return null;
  const key = await getChatKey(chatId);
  if (!key) throw new Error('У собеседника нет ключа шифрования — медиа отправить нельзя');
  return key;
}

async function uploadPlain(chatId, blob, { kind, mime, w = 0, h = 0, dur = 0, row, name = '' }) {
  const res = await M.uploadBlob({
    chatId, kind, blob, mime, enc: false, w, h, dur, name,
    onProgress: (p) => row?.progress(p),
  });
  row?.progress(1);
  return res.media;
}

async function uploadEncrypted(chatId, key, blob, { kind, mime, w = 0, h = 0, dur = 0, row, name = '' }) {
  const packed = await M.encryptBlob(key, blob);
  const res = await M.uploadBlob({
    chatId, kind, blob: packed, mime, enc: true, w, h, dur, name,
    onProgress: (p) => row?.progress(p),
  });
  row?.progress(1);
  return res.media;
}

$('#in-photo').addEventListener('change', async (e) => {
  const files = [...(e.target.files || [])];
  e.target.value = '';
  if (files.length) await sendPhotos(files);
});

async function sendPhotos(files) {
  const chatId = state.activeId;
  if (!chatId) return;
  const picked = files.slice(0, M.LIMITS.photosPerMessage);
  if (files.length > picked.length) toast(`За раз можно ${M.LIMITS.photosPerMessage} фото`);
  let key;
  try { key = await ensureChatKey(chatId); } catch (err) { return toast(err.message); }

  const row = uploadRow(`Фото 0/${picked.length}`);
  const ids = [];
  try {
    for (let i = 0; i < picked.length; i++) {
      row.label(`Фото ${i + 1}/${picked.length}`);
      const { blob, width, height } = await M.compressImage(picked[i]);
      const media = key
        ? await uploadEncrypted(chatId, key, blob, { kind: 'photo', mime: 'image/jpeg', w: width, h: height, row })
        : await uploadPlain(chatId, blob, { kind: 'photo', mime: 'image/jpeg', w: width, h: height, row });
      ids.push(media.id);
    }
    row.done();
    await deliver(chatId, '', ids, picked.length === 1 ? 'Фото' : `${picked.length} фото`);
    state.preview.set(chatId, picked.length === 1 ? 'Фото' : `${picked.length} фото`);
  } catch (err) {
    row.fail(err.message);
    toast(err.message);
  }
}

/* видео: без перекодирования, только проверка лимитов */
$('#in-video').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  const chatId = state.activeId;
  if (!chatId) return;
  const row = uploadRow('Видео');
  try {
    if (file.size > M.LIMITS.videoBytes) throw new Error('Видео больше 150 МБ');
    const meta = await M.videoMeta(file);
    if (meta.duration > M.LIMITS.videoSeconds + 1) throw new Error('Видео длиннее 5 минут');
    if (meta.width > 1920 || meta.height > 1080) throw new Error('Максимум 1080p — пересними в Full HD');
    row.label('Запись на сервер…');
    const res = await M.uploadBlob({
      chatId, kind: 'video', blob: file, mime: file.type || 'video/mp4', enc: false,
      w: meta.width, h: meta.height, dur: meta.duration, name: file.name,
      onProgress: (p) => row.progress(p),
    });
    row.done();
    await deliver(chatId, '', [res.media.id]);
    state.preview.set(chatId, 'Видео');
    scheduleRenderChats();
  } catch (err) {
    row.fail(err.message);
    toast(err.message);
  }
});

/* файлы: до 5 штук, каждый до 1 ГБ, суммарно до 2 ГБ */
$('#in-file').addEventListener('change', async (e) => {
  const files = [...(e.target.files || [])];
  e.target.value = '';
  if (files.length) await sendFiles(files);
});

async function sendFiles(files) {
  const chatId = state.activeId;
  if (!chatId) return;
  const picked = files.slice(0, M.LIMITS.filesPerMessage);
  if (files.length > picked.length) toast('Не больше 5 файлов за раз');
  let total = 0;
  for (const f of picked) {
    if (f.size > M.LIMITS.fileBytes) return toast(`${f.name}: больше 1 ГБ`);
    total += f.size;
  }
  if (total > M.LIMITS.messageBytes) return toast('Суммарно больше 2 ГБ');

  const row = uploadRow(picked.length === 1 ? picked[0].name : `Файлы 0/${picked.length}`);
  const ids = [];
  try {
    for (let i = 0; i < picked.length; i++) {
      const f = picked[i];
      row.label(picked.length === 1 ? f.name : `Файл ${i + 1}/${picked.length}`);
      const res = await M.uploadBlob({
        chatId, kind: 'file', blob: f, name: f.name, mime: f.type || 'application/octet-stream',
        enc: false, onProgress: (p) => row.progress(p),
      });
      ids.push(res.media.id);
    }
    row.done();
    await deliver(chatId, '', ids);
    state.preview.set(chatId, picked.length === 1 ? picked[0].name : `${picked.length} файла`);
    scheduleRenderChats();
  } catch (err) {
    row.fail(err.message);
    toast(err.message);
  }
}

/* --------------------------------------------------------- запись медиа */

let recState = null;

function stopTracks(stream) {
  stream?.getTracks().forEach((t) => t.stop());
}

function pickMime(candidates) {
  for (const m of candidates) {
    if (window.MediaRecorder && MediaRecorder.isTypeSupported(m)) return m;
  }
  return '';
}

function recUI(show, kind) {
  const box = $('#rec');
  box.hidden = !show;
  box.classList.toggle('is-circle', !!show && kind === 'circle');
  document.body.style.overflow = show && kind === 'circle' ? 'hidden' : '';
  document.body.classList.toggle('rec-voice', !!show && kind !== 'circle');
}

function buildWave() {
  const box = $('#rec-wave');
  if (box.childElementCount) return;
  for (let i = 0; i < 36; i++) {
    const b = document.createElement('i');
    b.style.animationDelay = `-${(i * 173) % 900}ms`;
    b.style.animationDuration = `${760 + ((i * 271) % 520)}ms`;
    box.append(b);
  }
}

function cameraStream(facing) {
  return navigator.mediaDevices.getUserMedia({
    video: { facingMode: facing, width: { ideal: 1280 }, height: { ideal: 1280 } },
    audio: false,
  });
}

/* Голосовые пишем с шумодавом, но без «разговорного» тракта.
   На Android echoCancellation и autoGainControl переводят микрофон в
   телефонный режим: полоса режется до 8 кГц, звук становится как из
   рации. Один noiseSuppression полосу не режет (проверено на телефоне:
   спектр до 16 кГц), зато убирает фон. AGC не включаем — он клиппует. */
const VOICE_MIC = {
  echoCancellation: false,
  noiseSuppression: true,
  autoGainControl: false,
  channelCount: { ideal: 1 },
  sampleRate: { ideal: 48000 },
  voiceIsolation: false,
};

async function voiceMic() {
  const attempts = [
    { audio: VOICE_MIC },
    /* некоторые сборки Chrome применяют настройки только через exact */
    {
      audio: {
        echoCancellation: { exact: false },
        noiseSuppression: { exact: true },
        autoGainControl: { exact: false },
        sampleRate: { ideal: 48000 },
      },
    },
    { audio: { echoCancellation: false, noiseSuppression: true } },
  ];
  const wanted = (stream) => {
    const s = stream.getAudioTracks()[0]?.getSettings?.() || {};
    return s.noiseSuppression === true && !s.echoCancellation && !s.autoGainControl;
  };
  let fallback = null;
  for (const constraints of attempts) {
    let stream = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia(constraints);
    } catch { continue; }
    if (wanted(stream)) {
      fallback?.getTracks().forEach((t) => t.stop());
      return stream;
    }
    if (fallback) fallback.getTracks().forEach((t) => t.stop());
    fallback = stream;
  }
  /* нужную комбинацию не дали — пишем хоть какой-то микрофон */
  if (fallback) return fallback;
  return navigator.mediaDevices.getUserMedia({ audio: true });
}

async function startRecording(kind) {
  if (recState) return;
  if (callBlocks('Во время звонка запись недоступна')) return;
  const isCircle = kind === 'circle';
  let mic = null;
  let cam = null;
  try {
    mic = isCircle
      ? await navigator.mediaDevices.getUserMedia({ audio: true })
      : await voiceMic();
    if (isCircle) cam = await cameraStream('user');
  } catch {
    stopTracks(mic);
    stopTracks(cam);
    return toast(isCircle ? 'Нужен доступ к камере и микрофону' : 'Нет доступа к микрофону');
  }

  /* Firefox пишет только ogg/opus, Chrome — webm: перебираем всё, что умеет браузер */
  const mime = isCircle
    ? pickMime([
      'video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9,opus',
      'video/webm', 'video/ogg;codecs=opus', 'video/mp4',
    ])
    : pickMime([
      'audio/ogg;codecs=opus', 'audio/webm;codecs=opus', 'audio/ogg',
      'audio/webm', 'audio/mp4',
    ]);
  if (!mime) {
    stopTracks(mic);
    stopTracks(cam);
    return toast('Браузер не умеет записывать');
  }

  const st = {
    kind, mic, cam, mime, chunks: [], cancelled: false, facing: 'user',
    started: Date.now(), raf: 0, tick: 0, canFlip: false,
  };
  recState = st;

  const video = $('#rec-video');
  let stream = mic;

  if (isCircle) {
    const canvas = document.createElement('canvas');
    canvas.width = 720;
    canvas.height = 720;
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#0a1a13';
    ctx.fillRect(0, 0, 720, 720);

    video.hidden = false;
    video.muted = true;
    video.playsInline = true;
    video.srcObject = cam;
    video.play().catch(() => {});

    const draw = () => {
      st.raf = requestAnimationFrame(draw);
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      if (!vw || !vh) return;
      const side = Math.min(vw, vh);
      ctx.save();
      if (st.facing === 'user') {
        ctx.translate(720, 0);
        ctx.scale(-1, 1);
      }
      ctx.drawImage(video, (vw - side) / 2, (vh - side) / 2, side, side, 0, 0, 720, 720);
      ctx.restore();
    };
    draw();

    const cap = canvas.captureStream ? canvas.captureStream(30) : null;
    st.canFlip = Boolean(cap);
    stream = new MediaStream([
      ...(cap ? cap.getVideoTracks() : cam.getVideoTracks()),
      ...mic.getAudioTracks(),
    ]);
  } else {
    video.hidden = true;
  }

  let recorder = null;
  const opts = isCircle
    ? { mimeType: mime, videoBitsPerSecond: 1_400_000, audioBitsPerSecond: 64_000 }
    : { mimeType: mime, audioBitsPerSecond: 64_000 };
  try {
    recorder = new MediaRecorder(stream, opts);
  } catch {
    /* если браузер не принял mimeType — пробуем совсем без настроек */
    try {
      recorder = new MediaRecorder(stream);
    } catch {
      stopTracks(mic);
      stopTracks(cam);
      cancelAnimationFrame(st.raf);
      video.srcObject = null;
      recState = null;
      return toast('Браузер не умеет записывать');
    }
  }
  /* что реально пишет браузер — то и отправляем (Firefox может подменить mimeType) */
  st.mime = recorder.mimeType || mime;

  st.recorder = recorder;
  const limit = isCircle ? M.LIMITS.circleSeconds : M.LIMITS.voiceSeconds;

  buildWave();
  $('#rec-timer').textContent = '0:00';
  $('#rec-time2').textContent = '0:00';
  $('#rec-ring').style.setProperty('--p', '0');
  $('#rec-hint').textContent = 'Кружок · нажми, чтобы отправить';
  $('#rec-flip').hidden = !st.canFlip;
  recUI(true, kind);

  st.tick = setInterval(() => {
    const s = (Date.now() - st.started) / 1000;
    const txt = M.clock(s);
    $('#rec-timer').textContent = txt;
    $('#rec-time2').textContent = txt;
    $('#rec-ring').style.setProperty('--p', String(Math.min(100, (s / limit) * 100)));
    if (s >= limit) finishRecording(false);
  }, 200);

  recorder.addEventListener('dataavailable', (ev) => { if (ev.data.size) st.chunks.push(ev.data); });
  recorder.addEventListener('stop', async () => {
    clearInterval(st.tick);
    cancelAnimationFrame(st.raf);
    const duration = Math.min((Date.now() - st.started) / 1000, limit);
    stopTracks(mic);
    stopTracks(cam);
    video.srcObject = null;
    recUI(false, kind);
    if (recState === st) recState = null;
    if (st.cancelled || !st.chunks.length) return;

    const blob = new Blob(st.chunks, { type: st.mime });
    const chatId = state.activeId;
    if (!chatId) return;
    const row = uploadRow(isCircle ? 'Кружок' : 'Голосовое');
    try {
      const key = await ensureChatKey(chatId);
      const media = key
        ? await uploadEncrypted(chatId, key, blob, { kind, mime: st.mime.split(';')[0], dur: duration, w: isCircle ? 720 : 0, h: isCircle ? 720 : 0, row })
        : await uploadPlain(chatId, blob, { kind, mime: st.mime.split(';')[0], dur: duration, w: isCircle ? 720 : 0, h: isCircle ? 720 : 0, row });
      row.done();
      await deliver(chatId, '', [media.id]);
      state.preview.set(chatId, isCircle ? 'Кружок' : 'Голосовое');
      scheduleRenderChats();
    } catch (err) {
      row.fail(err.message);
      toast(err.message);
    }
  });

  recorder.start(1000);
}

async function flipCamera() {
  const st = recState;
  if (!st || st.kind !== 'circle' || !st.canFlip) return;
  const video = $('#rec-video');
  const want = st.facing === 'user' ? 'environment' : 'user';
  const prevFacing = st.facing;
  const prev = st.cam;
  st.cam = null;
  stopTracks(prev);
  video.srcObject = null;

  let next = null;
  try {
    next = await cameraStream(want);
  } catch {
    try { next = await cameraStream(prevFacing); } catch { /* камеры нет */ }
    if (recState === st) toast('Не удалось переключить камеру');
  }
  if (recState !== st) {
    stopTracks(next);
    return;
  }
  if (next) {
    st.cam = next;
    st.facing = want;
    video.srcObject = next;
    video.play().catch(() => {});
  }
}

function finishRecording(cancel) {
  if (!recState) return;
  if (cancel) recState.cancelled = true;
  try { recState.recorder.stop(); } catch { /* уже остановлен */ }
}

$('#rec-stop').append(icon('send'));
$('#rec-stop2').append(icon('send'));
$('#rec-stop').addEventListener('click', () => finishRecording(false));
$('#rec-stop2').addEventListener('click', () => finishRecording(false));
$('#rec-cancel').addEventListener('click', () => finishRecording(true));
$('#rec-cancel2').addEventListener('click', () => finishRecording(true));
$('#rec-flip').addEventListener('click', flipCamera);

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && recState) finishRecording(true);
});

$('#btn-back').addEventListener('click', () => {
  pauseFeedVideos({ release: false });
  $('.shell').classList.remove('chat-open');
  state.activeId = null;
  $('#chat-body').hidden = true;
  $('#chat-empty').hidden = false;
  scheduleRenderChats();
  setTimeout(() => {
    if (!state.activeId && $('#chat-body').hidden) {
      pauseFeedVideos({ release: true });
      $('#messages')?.replaceChildren();
      evictMediaCache();
    }
  }, 380);
});

/* --------------------------------------------------------------- поиск */

let searchTimer = null;
let resultsToken = 0;
const searchInput = $('#search');
const results = $('#results');
const sideEl = $('#side');
const chatListEl = $('#chat-list');
const searchBtn = $('#btn-search');
let searchOpenedAt = 0;

let searchFlipAnim = null;

function toggleSearchLayer(open) {
  if (!sideEl) return;
  if (document.documentElement.dataset.design === 'legacy') return;
  const wasOpen = sideEl.classList.contains('search-open');
  if (wasOpen === open) return;
  const st = chatListEl ? chatListEl.scrollTop : 0;
  let dy = 0;
  const anchor = chatListEl?.firstElementChild;
  if (anchor && st <= 2) {
    sideEl.classList.toggle('search-open', open);
    dy = open ? -56 : 56;
  } else {
    const beforeTop = anchor ? anchor.getBoundingClientRect().top : 0;
    sideEl.classList.toggle('search-open', open);
    dy = anchor ? beforeTop - anchor.getBoundingClientRect().top : 0;
  }
  if (anchor && Math.abs(dy) > 1 && chatListEl?.animate) {
    searchFlipAnim?.cancel();
    searchFlipAnim = chatListEl.animate(
      [{ transform: `translate3d(0,${dy}px,0)` }, { transform: 'translate3d(0,0,0)' }],
      { duration: 150, easing: 'cubic-bezier(.22,1,.36,1)' }
    );
    searchFlipAnim.onfinish = () => { searchFlipAnim = null; };
    searchFlipAnim.oncancel = () => { searchFlipAnim = null; };
  }
}

function openSearch({ focus = false } = {}) {
  if (!sideEl) return;
  searchOpenedAt = Date.now();
  toggleSearchLayer(true);
  if (focus) searchInput.focus({ preventScroll: true });
}

function closeSearch({ force = false } = {}) {
  if (!sideEl) return;
  if (!force && (searchInput.value.trim() || !results.hidden)) return;
  if (force) {
    clearTimeout(searchTimer);
    resultsToken++;
    if (searchInput.value) searchInput.value = '';
    if (!results.hidden) {
      results.hidden = true;
      results.textContent = '';
    }
  }
  toggleSearchLayer(false);
}

{
  let pullTrack = false;
  let pullX = 0;
  let pullY = 0;
  const onTouchStart = (e) => {
    if (e.touches.length !== 1 || !usersPage.hidden) { pullTrack = false; return; }
    if (chatListEl && chatListEl.scrollTop > 2 && !e.target.closest('.side-head')) {
      pullTrack = false;
      return;
    }
    pullTrack = true;
    pullX = e.touches[0].clientX;
    pullY = e.touches[0].clientY;
  };
  const onTouchMove = (e) => {
    if (!pullTrack || e.touches.length !== 1) return;
    const dx = e.touches[0].clientX - pullX;
    const dy = e.touches[0].clientY - pullY;
    if (Math.abs(dx) > 16 && Math.abs(dx) > Math.abs(dy)) {
      pullTrack = false;
      return;
    }
    if (!sideEl.classList.contains('search-open') && dy > 26 && (!chatListEl || chatListEl.scrollTop <= 2)) {
      openSearch({ focus: false });
      pullTrack = false;
    } else if (sideEl.classList.contains('search-open') && dy < -32 && !searchInput.value.trim() && document.activeElement !== searchInput) {
      closeSearch();
      pullTrack = false;
    }
  };
  const onTouchEnd = () => { pullTrack = false; };
  chatListEl?.addEventListener('touchstart', onTouchStart, { passive: true });
  chatListEl?.addEventListener('touchmove', onTouchMove, { passive: true });
  chatListEl?.addEventListener('touchend', onTouchEnd, { passive: true });
  $('.side-head')?.addEventListener('touchstart', onTouchStart, { passive: true });
  $('.side-head')?.addEventListener('touchmove', onTouchMove, { passive: true });
  $('.side-head')?.addEventListener('touchend', onTouchEnd, { passive: true });

  let wheelUp = 0;
  let wheelTimer = 0;
  const onWheel = (e) => {
    if (!usersPage.hidden) return;
    if (!sideEl.classList.contains('search-open')) {
      if (e.deltaY < 0 && (!chatListEl || chatListEl.scrollTop <= 0)) {
        wheelUp += -e.deltaY;
        clearTimeout(wheelTimer);
        wheelTimer = setTimeout(() => { wheelUp = 0; }, 220);
        if (wheelUp >= 36) {
          wheelUp = 0;
          openSearch({ focus: false });
        }
      }
    }
  };
  chatListEl?.addEventListener('wheel', onWheel, { passive: true });
  $('.side-head')?.addEventListener('wheel', onWheel, { passive: true });

  chatListEl?.addEventListener('scroll', () => {
    if (chatListEl.scrollTop > 220 && sideEl.classList.contains('search-open') && document.activeElement !== searchInput) {
      closeSearch();
    }
  }, { passive: true });
}

searchInput.addEventListener('input', () => {
  clearTimeout(searchTimer);
  const q = searchInput.value.trim();
  if (q.length < 2) { resultsToken++; results.hidden = true; results.innerHTML = ''; return; }
  searchTimer = setTimeout(() => runSearch(q), 240);
});

function resultRow(fillAvatar, title, nick, onPick) {
  const b = document.createElement('button');
  b.className = 'result';
  const av = document.createElement('span');
  fillAvatar(av);
  const meta = document.createElement('div');
  const n = document.createElement('div');
  n.className = 'result-name';
  setEmojiText(n, title);
  const k = document.createElement('div');
  k.className = 'result-nick';
  setEmojiText(k, nick);
  meta.append(n, k);
  b.append(av, meta);
  b.addEventListener('click', onPick);
  return b;
}

async function runSearch(q) {
  const token = ++resultsToken;
  try {
    const { users = [], channels = [] } = await api(`/api/users?q=${encodeURIComponent(q)}`);
    if (token !== resultsToken) return;
    results.innerHTML = '';
    if (!users.length && !channels.length) {
      const d = document.createElement('div');
      d.className = 'result-none';
      d.textContent = 'Никого не нашли';
      results.append(d);
    }
    for (const ch of channels) {
      const nick = `@${ch.username} · ${ch.members} ${plural(ch.members, 'подписчик', 'подписчика', 'подписчиков')}`;
      results.append(resultRow((av) => groupAvatar(av, ch, 'av-sm'), ch.title, nick, () => openChannelCard(ch)));
    }
    for (const u of users) {
      /* в поиске не показываем presence: это лишняя утечка */
      results.append(resultRow((av) => avatarEl(av, u, 'av-sm'), u.displayName, '@' + u.username, () => startChat(u)));
    }
    results.hidden = false;
  } catch (err) {
    if (token !== resultsToken) return;
    toast(err.message);
  }
}

/* отдельная страница со всеми людьми PAPUZ — кнопка с человечками */
const usersPage = $('#users-page');
const usersList = $('#users-list');

function closeUsersPage() {
  usersPage.hidden = true;
  usersList.innerHTML = '';
}

async function openUsersPage() {
  closeSearch({ force: true });
  usersPage.hidden = false;
  usersList.innerHTML = '<div class="result-none">Загружаю…</div>';
  try {
    const { users = [] } = await api('/api/users?all=1');
    if (usersPage.hidden) return;
    usersList.innerHTML = '';
    if (!users.length) {
      const d = document.createElement('div');
      d.className = 'result-none';
      d.textContent = 'Пока никого нет';
      usersList.append(d);
      return;
    }
    for (const u of users) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'user-row';
      const av = document.createElement('span');
      avatarEl(av, u, 'av-md');
      const body = document.createElement('div');
      body.className = 'user-row-body';
      const n = document.createElement('div');
      n.className = 'user-row-name';
      setEmojiText(n, u.displayName);
      const k = document.createElement('div');
      k.className = 'user-row-nick';
      k.textContent = '@' + u.username;
      body.append(n, k);
      const bio = (u.bio || '').trim();
      if (bio) {
        const d = document.createElement('div');
        d.className = 'user-row-bio';
        setEmojiText(d, bio);
        body.append(d);
      }
      b.append(av, body);
      b.addEventListener('click', () => {
        closeUsersPage();
        startChat(u);
      });
      usersList.append(b);
    }
  } catch (err) {
    if (usersPage.hidden) return;
    closeUsersPage();
    toast(err.message);
  }
}

async function startChat(user) {
  closeSearch({ force: true });
  try {
    const { chatId, peer } = await api('/api/chats', {
      method: 'POST',
      body: JSON.stringify({ userId: user.id }),
    });
    state.peers.set(chatId, peer);
    const existing = state.chats.find((c) => c.id === chatId);
    if (existing) existing.peer = peer;
    else state.chats.unshift({ id: chatId, type: 'dm', title: peer.displayName, peer, lastMessage: null, unread: 0 });
    state.messages.delete(chatId);
    scheduleRenderChats();
    await openChat(chatId);
    input.focus();
  } catch (err) {
    toast(err.message);
  }
}

document.addEventListener('click', (e) => {
  if (!results.hidden && !results.contains(e.target) && e.target !== searchInput) results.hidden = true;
  if (sideEl?.classList.contains('search-open') && Date.now() - searchOpenedAt > 250) {
    if (!e.target.closest('#search-slot') && !e.target.closest('#results') && !e.target.closest('#btn-search') && !searchInput.value.trim()) {
      closeSearch();
    }
  }
});

/* канал из поиска: подписанный открываем как обычно, незнакомый — без подписки */
async function openChannelCard(card) {
  if (!card || !card.id) return;
  closeSearch({ force: true });
  try {
    const known = state.chats.find((c) => c.id === card.id);
    if (known) {
      await openChat(known.id);
      return;
    }
    /* подписка могла появиться на другом устройстве — сверяемся со списком */
    if (card.joined) {
      await loadChats();
      const joined = state.chats.find((c) => c.id === card.id);
      if (joined) {
        await openChat(joined.id);
        return;
      }
    }
    const chat = {
      id: card.id,
      type: 'channel',
      title: card.title,
      username: card.username,
      avatar: card.avatar || null,
      about: card.about || '',
      members: card.members || 0,
      role: null,
      ownerId: null,
      peer: null,
      preview: true,
      lastMessage: null,
      unread: 0,
    };
    state.chats = [chat, ...state.chats.filter((c) => !c.preview && c.id !== chat.id)];
    await openChat(chat.id);
  } catch (err) {
    toast(err.message);
  }
}

/* канал по юзернейму: открываем предпросмотр, подписка — отдельной кнопкой */
async function openChannelByUsername(username) {
  closeSearch({ force: true });
  try {
    const name = String(username || '').replace(/^@+/, '').toLowerCase();
    const known = state.chats.find((c) => c.type === 'channel' && c.username === name);
    if (known) {
      await openChat(known.id);
      return;
    }
    const info = await api(`/api/resolve?u=${encodeURIComponent(name)}`);
    if (info.type !== 'channel') return toast('Канал не найден');
    await openChannelCard(info.chat);
  } catch (err) {
    toast(err.message);
  }
}

/* подписка из предпросмотра: только теперь канал попадает в список чатов */
$('#ch-sub-btn').addEventListener('click', async () => {
  const chat = state.chats.find((c) => c.id === state.activeId);
  if (!chat?.preview || !chat.username) return;
  const btn = $('#ch-sub-btn');
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Подписываюсь…';
  try {
    const { chat: joined } = await api('/api/chats/join', {
      method: 'POST',
      body: JSON.stringify({ username: chat.username }),
    });
    state.chats = [joined, ...state.chats.filter((c) => c.id !== chat.id)];
    scheduleRenderChats();
    refreshActiveHeader();
    toast('Вы подписались на канал');
  } catch (err) {
    toast(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
});

/* переход по @упоминанию: человек → личный чат, канал → канал */
async function openMention(username) {
  try {
    const info = await api(`/api/resolve?u=${encodeURIComponent(username)}`);
    if (info.type === 'user') {
      if (info.user.id === state.me.id) return toast('Это ты');
      await startChat(info.user);
      return;
    }
    if (info.type === 'channel') {
      await openChannelByUsername(info.chat.username || username);
    }
  } catch (err) {
    toast(err.message);
  }
}

/* ссылка на набор внутри сайта: открываем экран набора, а не страницу */
document.addEventListener('click', (e) => {
  const link = e.target.closest?.('.pack-link');
  if (!link) return;
  e.preventDefault();
  openPackRoute(link.dataset.packRef);
});

$('#messages').addEventListener('click', (e) => {
  if (e.target.closest?.('.pack-link')) return;
  const sticker = e.target.closest?.('.msg.sticker-msg .sticker-img');
  if (sticker) {
    e.preventDefault();
    closeStickers();
    openStickerPackBySticker(sticker.dataset.sticker);
    return;
  }
  const ref = e.target.closest?.('.mention');
  if (!ref) return;
  e.preventDefault();
  openMention(ref.dataset.username);
});

document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if (!$('#app').hidden) openSearch({ focus: true });
  }
  if (e.key === 'Escape') {
    if (!$('#lightbox').hidden) closeLightbox();
    else if (!attachMenu.hidden) closeAttach();
    else if (!newSheet.hidden) closeNewSheet();
    else if (!peerSheet.hidden) closePeerSheet();
    else if (!groupSheet.hidden) closeGroupSheet();
    else if (!usersPage.hidden) closeUsersPage();
    else if (sideEl?.classList.contains('search-open')) { searchInput.blur(); closeSearch({ force: true }); }
    else if (!results.hidden) results.hidden = true;
    else if (!$('#sheet').hidden) {
      const view = $('#set-views .set-view.is-active');
      if (view && view.dataset.view !== 'main') setSettingsView('main');
      else closeProfile();
    }
  }
});

searchBtn?.addEventListener('click', (e) => {
  e.stopPropagation();
  if (sideEl?.classList.contains('search-open')) {
    searchInput.blur();
    closeSearch({ force: true });
  } else {
    openSearch({ focus: true });
  }
});
$('#btn-new').addEventListener('click', () => openNewSheet());
$('#btn-new-2').addEventListener('click', () => openSearch({ focus: true }));

/* --------------------------------------------------- новые чаты */

const newSheet = $('#sheet-new');
const groupSheet = $('#sheet-group');
let newType = 'group';
let pickedUsers = new Map();

function sheetOpen(el, open) {
  el.hidden = !open;
  syncSnowLoop();
}

function openNewSheet() {
  newType = 'group';
  pickedUsers = new Map();
  $$('#gc-type button').forEach((b) => b.classList.toggle('is-active', b.dataset.type === 'group'));
  $('#gc-name').value = '';
  $('#gc-username').value = '';
  $('#gc-username-field').hidden = true;
  $('#gc-people-field').hidden = false;
  $('#gc-search').value = '';
  $('#gc-results').hidden = true;
  $('#gc-results').innerHTML = '';
  $('#gc-picked').innerHTML = '';
  $('#gc-hint').textContent = 'В группе пишут все участники.';
  sheetOpen(newSheet, true);
  setTimeout(() => $('#gc-name').focus(), 60);
}

function closeNewSheet() { sheetOpen(newSheet, false); }

$('#btn-group').addEventListener('click', (e) => {
  e.stopPropagation();
  if (usersPage.hidden) openUsersPage();
  else closeUsersPage();
});
$('#users-back').addEventListener('click', closeUsersPage);
$$('[data-close-new]').forEach((el) => el.addEventListener('click', closeNewSheet));

$$('#gc-type button').forEach((b) => b.addEventListener('click', () => {
  newType = b.dataset.type;
  $$('#gc-type button').forEach((x) => x.classList.toggle('is-active', x === b));
  $('#gc-username-field').hidden = newType !== 'channel';
  $('#gc-people-field').hidden = newType !== 'group';
  if (newType === 'channel') {
    /* в канал людей не добавляем: только подписка по юзернейму */
    pickedUsers = new Map();
    $('#gc-search').value = '';
    $('#gc-results').hidden = true;
    $('#gc-picked').innerHTML = '';
  }
  $('#gc-hint').textContent = newType === 'channel'
    ? 'В канале пишут только админы. Отправь @юзернейм друзьям — они подпишутся сами.'
    : 'В группе пишут все участники.';
}));

let gcTimer = null;
$('#gc-search').addEventListener('input', () => {
  clearTimeout(gcTimer);
  const q = $('#gc-search').value.trim();
  if (q.length < 2) { $('#gc-results').hidden = true; return; }
  gcTimer = setTimeout(() => searchForPicking(q, $('#gc-results'), (u) => addPicked(u)), 240);
});

async function searchForPicking(q, box, onPick, excludeIds = new Set()) {
  try {
    const { users } = await api(`/api/users?q=${encodeURIComponent(q)}`);
    box.innerHTML = '';
    const fresh = users.filter((u) => u.id !== state.me.id && !pickedUsers.has(u.id) && !excludeIds.has(u.id));
    if (!fresh.length) {
      const d = document.createElement('div');
      d.className = 'result-none';
      d.textContent = 'Никого не нашли';
      box.append(d);
    }
    for (const u of fresh) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'result';
      const av = document.createElement('span');
      avatarEl(av, u, 'av-sm');
      const meta = document.createElement('div');
      meta.className = 'result-name';
      meta.textContent = u.displayName;
      const nick = document.createElement('div');
      nick.className = 'result-nick';
      nick.textContent = '@' + u.username;
      const wrap = document.createElement('div');
      wrap.append(meta, nick);
      b.append(av, wrap);
      b.addEventListener('click', () => onPick(u));
      box.append(b);
    }
    box.hidden = false;
  } catch (err) {
    toast(err.message);
  }
}

function addPicked(u) {
  if (pickedUsers.has(u.id)) return;
  pickedUsers.set(u.id, u);
  $('#gc-results').hidden = true;
  $('#gc-search').value = '';
  renderPicked();
}

function renderPicked() {
  const box = $('#gc-picked');
  box.innerHTML = '';
  for (const u of pickedUsers.values()) {
    const chip = document.createElement('span');
    chip.className = 'chip';
    const name = document.createElement('span');
    setEmojiText(name, u.displayName);
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'chip-x';
    x.textContent = '✕';
    x.addEventListener('click', () => { pickedUsers.delete(u.id); renderPicked(); });
    chip.append(name, x);
    box.append(chip);
  }
}

$('#gc-create').addEventListener('click', async () => {
  const title = $('#gc-name').value.trim();
  if (title.length < 2) return toast('Название от 2 символов');
  let username = null;
  if (newType === 'channel') {
    username = $('#gc-username').value.trim().replace(/^@+/, '').toLowerCase();
    if (!/^[a-z0-9_]{3,20}$/.test(username)) {
      return toast('Юзернейм: 3–20 символов, латиница, цифры, _');
    }
  }
  const btn = $('#gc-create');
  btn.disabled = true;
  try {
    const memberIds = newType === 'group' ? [...pickedUsers.keys()] : [];
    const { chat } = await api('/api/groups', {
      method: 'POST',
      body: JSON.stringify({ title, type: newType, username, memberIds }),
    });
    closeNewSheet();
    pickedUsers = new Map();
    state.chats.unshift(chat);
    scheduleRenderChats();
    await openChat(chat.id);
  } catch (err) {
    toast(err.message);
  } finally {
    btn.disabled = false;
  }
});

/* ------------------------------------------------------ состав чата */

let groupChatId = null;

function paintGroupSheet(chat, members) {
  const isOwner = chat.role === 'owner';
  const noun = chat.type === 'channel' ? 'канал' : 'группу';
  const who = chat.type === 'channel' ? 'подписчиков' : 'участников';
  $('#g-danger').hidden = !isOwner;
  $('#g-confirm').hidden = true;
  $('#g-delete').hidden = false;
  $('#g-delete').textContent = chat.type === 'channel' ? 'Удалить канал' : 'Удалить группу';
  $('#g-leave').textContent = chat.type === 'channel' ? 'Покинуть канал' : 'Покинуть чат';
  $('#g-leave').hidden = false;
  $('#g-leave').disabled = false;
  $('#g-leave').classList.remove('primary');
  $('#g-leave').classList.add('danger-ghost');
  $('#g-open').hidden = true;
  $('#g-members-section').hidden = false;
  $('#g-confirm-text').textContent = `Удалить ${noun} навсегда? Все сообщения и файлы исчезнут у ${who}.`;
  groupAvatar($('#g-avatar'), chat, 'av-xl');
  const gName = $('#g-name');
  setEmojiText(gName, chat.title);
  const chanSince = chat.type === 'channel' ? regDate(chat.createdAt) : '';
  if (chanSince) gName.dataset.since = chanSince;
  else delete gName.dataset.since;
  const canEdit = chat.role === 'owner' || chat.role === 'admin';
  const count = chat.type === 'channel' ? Number(chat.members) || members.length : members.length;
  const subs = chat.type === 'channel'
    ? `${count} ${plural(count, 'подписчик', 'подписчика', 'подписчиков')}`
    : `${count} ${plural(count, 'участник', 'участника', 'участников')}`;
  const gSub = $('#g-sub');
  gSub.textContent = '';
  if (chat.type === 'channel' && chat.username) {
    const nick = document.createElement('span');
    nick.className = 'nick-copy';
    nick.textContent = '@' + chat.username;
    gSub.append(nick, document.createTextNode(` · ${subs}`));
  } else {
    gSub.textContent = chat.type === 'channel'
      ? (canEdit ? `юзернейм не задан · ${subs}` : subs)
      : subs;
  }
  setEmojiText($('#g-about'), chat.about || '');
  $('#g-about').hidden = !chat.about;
  $('#g-form').hidden = !canEdit;
  $('#g-username-field').hidden = chat.type !== 'channel';
  $('#g-username-input').value = chat.username ? '@' + chat.username : '';
  $('#g-title-input').value = chat.title;
  $('#g-about-input').value = chat.about || '';
  /* владелец и админ видят весь список; обычный подписчик — только владельца */
  const ownerOnly = chat.type === 'channel' && !canEdit;
  $('#g-members-section').classList.toggle('is-single', ownerOnly);
  $('#g-members-h').hidden = ownerOnly;
  $('#g-members-h').textContent = 'Участники';
  $('#g-avatar-edit').hidden = !canEdit;
  $('#g-avatar-file').value = '';
  const canAdd = canEdit && chat.type === 'group';
  $('#g-add-btn').hidden = !canAdd;
  $('#g-add-wrap').hidden = true;
  $('#g-add-search').value = '';
  $('#g-add-results').hidden = true;
  renderMembers(chat, members);
}

async function openGroupSheet(chatId) {
  if (state.route) clearRoute();
  groupChatId = chatId;
  const cachedChat = state.chats.find((c) => c.id === chatId);
  const cachedMembers = state.members.get(chatId) || [];
  if (cachedChat) {
    paintGroupSheet(cachedChat, cachedMembers);
    sheetOpen(groupSheet, true);
    loadMembers(chatId).then(({ chat, members }) => {
      if (groupChatId !== chatId || groupSheet.hidden) return;
      paintGroupSheet(chat, members);
    }).catch(() => {});
    return;
  }
  try {
    const { chat, members } = await loadMembers(chatId);
    if (groupChatId !== chatId) return;
    paintGroupSheet(chat, members);
    sheetOpen(groupSheet, true);
  } catch (err) {
    toast(err.message);
  }
}

function closeGroupSheet() {
  const wasRoute = state.route?.type === 'channel';
  sheetOpen(groupSheet, false);
  groupChatId = null;
  if (wasRoute) clearRoute();
}
$$('[data-close-group]').forEach((el) => el.addEventListener('click', closeGroupSheet));

function renderMembers(chat, members) {
  const box = $('#g-members');
  box.innerHTML = '';
  const myRole = chat.role;
  const owner = members.find((m) => m.role === 'owner') || members.find((m) => m.id === chat.ownerId);
  const ownerOnly = chat.type === 'channel' && myRole !== 'owner' && myRole !== 'admin';
  const list = ownerOnly ? (owner ? [owner] : []) : members;
  for (const m of list) {
    const row = document.createElement('div');
    row.className = 'member';
    const main = document.createElement(m.id === state.me.id ? 'div' : 'button');
    main.className = 'm-main';
    if (main.tagName === 'BUTTON') {
      main.type = 'button';
      main.addEventListener('click', () => openUserSheet(m));
    }
    const av = document.createElement('span');
    avatarEl(av, m, 'av-sm');
    const body = document.createElement('span');
    body.className = 'm-body';
    const name = document.createElement('span');
    name.className = 'm-name';
    setEmojiText(name, m.id === state.me.id ? `${m.displayName} · ты` : m.displayName);
    const isOwner = m.role === 'owner' || m.id === chat.ownerId;
    const roleEl = document.createElement('span');
    roleEl.className = 'm-role' + (isOwner || m.role !== 'member' ? ' admin' : '');
    roleEl.textContent = isOwner ? 'владелец' : m.role === 'admin' ? 'админ' : 'участник';
    body.append(name, roleEl);
    main.append(av, body);
    row.append(main);

    if (m.id !== state.me.id) {
      const canKick = !isOwner && (myRole === 'owner' || (myRole === 'admin' && m.role !== 'admin'));
      if (myRole === 'owner' && !isOwner) {
        const promo = document.createElement('button');
        promo.type = 'button';
        promo.className = 'm-act';
        promo.textContent = m.role === 'admin' ? 'снять' : 'админ';
        promo.addEventListener('click', async () => {
          await api(`/api/chats/${chat.id}/role`, { method: 'POST', body: JSON.stringify({ userId: m.id, role: m.role === 'admin' ? 'member' : 'admin' }) })
            .then(() => openGroupSheet(chat.id))
            .catch((e) => toast(e.message));
        });
        row.append(promo);
      }
      if (canKick) {
        const kick = document.createElement('button');
        kick.type = 'button';
        kick.className = 'kick m-act';
        kick.textContent = 'удалить';
        kick.addEventListener('click', async () => {
          await api(`/api/chats/${chat.id}/kick`, { method: 'POST', body: JSON.stringify({ userId: m.id }) })
            .then(() => openGroupSheet(chat.id))
            .catch((e) => toast(e.message));
        });
        row.append(kick);
      }
    }
    box.append(row);
  }
}

$('#g-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!groupChatId) return;
  const local = state.chats.find((c) => c.id === groupChatId);
  const payload = { title: $('#g-title-input').value, about: $('#g-about-input').value };
  if (local?.type === 'channel') {
    const username = $('#g-username-input').value.trim().replace(/^@+/, '').toLowerCase();
    if (!/^[a-z0-9_]{3,20}$/.test(username)) {
      return toast('Юзернейм: 3–20 символов, латиница, цифры, _');
    }
    payload.username = username;
  }
  try {
    const { chat } = await api(`/api/chats/${groupChatId}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
    if (local) Object.assign(local, chat);
    scheduleRenderChats();
    if (state.activeId === groupChatId) {
      $('#peer-name').textContent = chat.title;
      groupAvatar($('#peer-avatar'), chat, 'av-sm');
      updateGroupStatus(chat);
    }
    toast('Сохранено');
    openGroupSheet(groupChatId);
  } catch (err) {
    toast(err.message);
  }
});

$('#g-avatar-file').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file || !groupChatId) return;
  if (file.size > 25 * 1024 * 1024) return toast('Файл слишком большой');
  const chatId = groupChatId;
  const t = toast('Сжимаю…', 6000);
  try {
    const blob = await compressAvatar(file);
    if (!blob) throw new Error('Не получилось сжать');
    const { chat } = await api(`/api/chats/${chatId}/avatar`, {
      method: 'PUT',
      body: blob,
      headers: { 'content-type': 'image/jpeg' },
    });
    const local = state.chats.find((c) => c.id === chatId);
    if (local) Object.assign(local, chat);
    groupAvatar($('#g-avatar'), chat, 'av-xl');
    if (state.activeId === chatId) groupAvatar($('#peer-avatar'), chat, 'av-sm');
    scheduleRenderChats();
    clearTimeout(t);
    toast('Аватар обновлён');
  } catch (err) {
    clearTimeout(t);
    toast(err.message);
  }
});

$('#g-add-btn').addEventListener('click', () => {
  const wrap = $('#g-add-wrap');
  wrap.hidden = !wrap.hidden;
  if (!wrap.hidden) setTimeout(() => $('#g-add-search').focus(), 50);
});

let gAddTimer = null;
$('#g-add-search').addEventListener('input', () => {
  clearTimeout(gAddTimer);
  const q = $('#g-add-search').value.trim();
  const box = $('#g-add-results');
  if (q.length < 2) { box.hidden = true; return; }
  gAddTimer = setTimeout(() => searchForPicking(q, box, async (u) => {
    const chat = state.chats.find((c) => c.id === groupChatId);
    if (!chat || chat.type !== 'group') return toast('В канал нельзя добавлять людей');
    try {
      await api(`/api/chats/${groupChatId}/members`, { method: 'POST', body: JSON.stringify({ userId: u.id }) });
      $('#g-add-search').value = '';
      box.hidden = true;
      openGroupSheet(groupChatId);
    } catch (err) {
      toast(err.message);
    }
  }, new Set((state.members.get(groupChatId) || []).map((m) => m.id))), 240);
});

$('#g-delete').addEventListener('click', () => {
  $('#g-delete').hidden = true;
  $('#g-confirm').hidden = false;
});

$('#g-delete-no').addEventListener('click', () => {
  $('#g-confirm').hidden = true;
  $('#g-delete').hidden = false;
});

$('#g-delete-yes').addEventListener('click', async () => {
  if (!groupChatId) return;
  const id = groupChatId;
  const chat = state.chats.find((c) => c.id === id);
  const label = chat?.type === 'channel' ? 'Канал удалён' : 'Группа удалена';
  const btn = $('#g-delete-yes');
  btn.disabled = true;
  try {
    await api(`/api/chats/${id}`, { method: 'DELETE' });
    closeGroupSheet();
    state.chats = state.chats.filter((c) => c.id !== id);
    state.messages.delete(id);
    scheduleRenderChats();
    if (state.activeId === id) {
      $('.shell').classList.remove('chat-open');
      state.activeId = null;
      $('#chat-body').hidden = true;
      $('#chat-empty').hidden = false;
    }
    toast(label);
    loadChats().catch(() => {});
  } catch (err) {
    toast(err.message);
  } finally {
    btn.disabled = false;
  }
});

$('#g-leave').addEventListener('click', async () => {
  if (state.route?.type === 'channel') return routeChannelAction();
  if (!groupChatId) return;
  try {
    await api(`/api/chats/${groupChatId}/leave`, { method: 'POST' });
    const id = groupChatId;
    const isChannel = state.chats.find((c) => c.id === id)?.type === 'channel';
    closeGroupSheet();
    state.chats = state.chats.filter((c) => c.id !== id);
    state.messages.delete(id);
    scheduleRenderChats();
    if (state.activeId === id) {
      $('.shell').classList.remove('chat-open');
      state.activeId = null;
      $('#chat-body').hidden = true;
      $('#chat-empty').hidden = false;
    }
    toast(isChannel ? 'Вышел из канала' : 'Вышел из чата');
  } catch (err) {
    toast(err.message);
  }
});

$('#g-open').addEventListener('click', openRouteChannelChat);

function openActiveChatProfile() {
  const chat = state.chats.find((c) => c.id === state.activeId);
  if (!chat || chat.preview) return;
  if (chat.type === 'dm') return openPeerSheet(chat);
  openGroupSheet(chat.id);
}
$('#btn-peer').addEventListener('click', openActiveChatProfile);
$('#btn-peer-area')?.addEventListener('click', openActiveChatProfile);

/* профиль собеседника в личном чате */
const peerSheet = $('#sheet-peer');

function openPeerSheet(chat) {
  const peer = chat.peer || state.peers.get(chat.id);
  if (!peer) return;
  if (state.route) clearRoute();
  state.peerSheetId = chat.id;
  state.peerSheetUser = null;
  paintPeerSheet(peer);
  sheetOpen(peerSheet, true);
}

function openUserSheet(user) {
  if (!user || user.id === state.me?.id) return;
  if (state.route) clearRoute();
  state.peerSheetId = null;
  state.peerSheetUser = user;
  const btn = $('#p-chat');
  btn.disabled = false;
  btn.textContent = 'Написать';
  paintPeerSheet(user);
  sheetOpen(peerSheet, true);
}

function paintPeerSheet(peer) {
  avatarEl($('#p-avatar'), peer, 'av-xl');
  setEmojiText($('#p-name'), peer.displayName || peer.username);
  $('#p-nick').textContent = '@' + peer.username;
  const bio = (peer.bio || '').trim();
  setEmojiText($('#p-bio'), bio || 'Без описания');
  $('#p-bio').classList.toggle('is-empty', !bio);
  setPeerSheetStatus(peer);
  const since = regDate(peer.createdAt);
  const nickEl = $('#p-nick');
  if (since) nickEl.dataset.since = since;
  else delete nickEl.dataset.since;
  /* «Написать» есть всегда, кроме профиля, открытого из чата
     с этим человеком: там поле ввода и так под рукой */
  $('#p-chat').hidden = !!state.peerSheetId;
  const callBtn = $('#p-call');
  if (callBtn) callBtn.hidden = !peer?.id || peer.id === state.me?.id;
  fingerprint(peer.pubKey).then((f) => {
    $('#p-enc').textContent = f === '—' ? 'у собеседника нет ключа' : `ключ: ${f}`;
  });
}

/* тап по имени — когда человек зарегистрировался */
function peerSinceToast() {
  const since = $('#p-nick').dataset.since;
  toast(since ? `на PAPUZ с ${since}` : 'дата регистрации недоступна', 3500);
}
$('#p-name').addEventListener('click', peerSinceToast);

/* тап по @юзернейму — тихо копируем, без подсказок */
$('#p-nick').addEventListener('click', () => copySilently($('#p-nick').textContent.trim()));

/* тихое копирование: без плашек и тостов */
function copySilently(text) {
  if (!text) return;
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
    return;
  }
  fallbackCopy(text);
}
function fallbackCopy(text) {
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:-100px;left:-100px;opacity:0';
    document.body.append(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  } catch { /* беззвучно */ }
}

/* канал: имя — когда создан, @юзернейм — тихое копирование */
$('#g-name').addEventListener('click', () => {
  if (state.route?.type === 'channel') return openRouteChannelChat();
  const since = $('#g-name').dataset.since;
  if (!since) return;
  toast(`на PAPUZ с ${since}`, 3500);
});
$('#g-sub').addEventListener('click', (e) => {
  const nick = e.target.closest('.nick-copy');
  if (nick) copySilently(nick.textContent.trim());
});

/* из профиля — сразу в личный чат */
$('#p-chat').addEventListener('click', () => {
  if (state.route?.type === 'user') {
    const route = state.route;
    if (!route.viewer?.authed) return startRouteAuth();
    if (route.viewer?.self) return;
    closePeerSheet();
    startChat(route.user);
    return;
  }
  const user = state.peerSheetUser || state.peers.get(state.peerSheetId);
  if (!user) return;
  /* свой профиль в предпросмотре: кнопка есть, но по нажатию ничего не делаем */
  if (state.me && user.id === state.me.id) return;
  closePeerSheet();
  if (!groupSheet.hidden) closeGroupSheet();
  startChat(user);
});

/* глазик на экране «Профиль» — показать себя так, как видят другие */
$('#set-eye').addEventListener('click', () => {
  const me = state.me;
  if (!me) return;
  const preview = {
    ...me,
    displayName: ($('#pf-name-input').value || '').trim() || me.displayName,
    bio: $('#pf-bio-input').value.trim(),
  };
  state.peerSheetId = null;
  state.peerSheetUser = preview;
  paintPeerSheet(preview);
  sheetOpen(peerSheet, true);
});

function closePeerSheet() {
  const wasRoute = state.route?.type === 'user';
  state.peerSheetId = null;
  state.peerSheetUser = null;
  sheetOpen(peerSheet, false);
  if (wasRoute) clearRoute();
}
$$('[data-close-peer]').forEach((el) => el.addEventListener('click', closePeerSheet));

/* ------------------------------------------------------------- профиль */

const SET_TITLES = {
  main: 'Настройки',
  profile: 'Профиль',
  notifications: 'Уведомления',
  stickers: 'Стикеры',
  theme: 'Оформление',
  storage: 'Хранилище',
  crypto: 'Шифрование',
  tasks: 'Задания',
  password: 'Пароль',
  devices: 'Устройства',
};

let activeSettingsView = 'main';
const dirtySettingsScroll = new WeakSet();
$('#set-views')?.addEventListener('scroll', (e) => {
  if (e.target?.classList?.contains('set-scroll')) dirtySettingsScroll.add(e.target);
}, { capture: true, passive: true });

function setSettingsView(view = 'main') {
  const views = $('#set-views');
  if (!views) return;
  if (!views.querySelector(`.set-view[data-view="${view}"]`)) view = 'main';
  if (view !== activeSettingsView) {
    const prevScroller = views.querySelector(`.set-view[data-view="${activeSettingsView}"] .set-scroll`);
    if (prevScroller && dirtySettingsScroll.has(prevScroller)) {
      prevScroller.scrollTop = 0;
      dirtySettingsScroll.delete(prevScroller);
    }
    for (const section of views.children) {
      if (section.classList.contains('set-view')) {
        section.classList.toggle('is-active', section.dataset.view === view);
      }
    }
    activeSettingsView = view;
  }
  const back = $('#set-back');
  if (back) back.hidden = view === 'main';
  /* глазик «как видят другие» — только на экране «Профиль» */
  const eye = $('#set-eye');
  if (eye) eye.hidden = view !== 'profile';
  const title = $('#set-title');
  const nextTitle = SET_TITLES[view] || SET_TITLES.main;
  if (title && title.textContent !== nextTitle) title.textContent = nextTitle;
  if (view === 'notifications') {
    renderNotifications();
    loadNotifications();
  }
  if (view === 'stickers') loadStickerSettings();
  if (view === 'crypto') loadCryptoMeta();
  const scroller = views.querySelector(`.set-view[data-view="${view}"] .set-scroll`);
  if (scroller && dirtySettingsScroll.has(scroller)) {
    scroller.scrollTop = 0;
    dirtySettingsScroll.delete(scroller);
  }
}

/* хэш клиента и ссылка на коммит — чтобы можно было сверить с GitHub */
async function loadCryptoMeta() {
  const el = $('#crypto-meta');
  if (!el) return;
  try {
    const res = await fetch('/client.json', { cache: 'no-store' });
    if (!res.ok) throw new Error('no meta');
    const m = await res.json();
    if (!m?.sha256 || !m?.commit) throw new Error('bad meta');
    const version = m.version ? ` ${m.version}` : '';
    el.textContent = `app.js${version} · sha256 ${String(m.sha256).slice(0, 12)}… · `;
    const link = document.createElement('a');
    link.href = m.commitUrl || `https://github.com/PapuzCorporation/PAPUZ/commit/${m.commit}`;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = `коммит ${String(m.commit).slice(0, 7)}`;
    el.append(link);
    el.hidden = false;
  } catch {
    el.hidden = true;
  }
}

function fillProfile(syncMeAvatar = true) {
  const me = state.me;
  if (!me) return;
  avatarEl($('#pf-avatar'), me, 'av-lg');
  if ($('#pf-avatar-edit')) avatarEl($('#pf-avatar-edit'), me, 'av-xl');
  if (syncMeAvatar) avatarEl($('#me-avatar'), me, 'av-sm');
  setEmojiText($('#pf-name'), me.displayName);
  $('#pf-nick').textContent = '@' + me.username;
  $('#pf-name-input').value = me.displayName;
  $('#pf-bio-input').value = me.bio || '';
  const s = state.stats || { chats: 0, messages: 0, days: 1 };
  $('#pf-chats').textContent = s.chats;
  $('#pf-msgs').textContent = s.messages;
  $('#pf-days').textContent = s.days;
  $('#pf-days').nextElementSibling.textContent = plural(s.days, 'день', 'дня', 'дней');
  const st = state.storage;
  if (st) {
    const pct = Math.min(100, Math.round((st.used / st.quota) * 1000) / 10);
    $('#pf-storage-text').textContent = `${human(st.used)} из ${human(st.quota)} занято`;
    $('#pf-storage-fill').style.width = `${Math.max(pct, st.used ? 2 : 0)}%`;
    const sub = $('#set-storage-sub');
    if (sub) sub.textContent = `${human(st.used)} из ${human(st.quota)}`;
  }
  fingerprint(me.pubKey).then((f) => { $('#pf-key').textContent = `ключ: ${f}`; });
}

function human(bytes) {
  if (bytes < 1024 ** 2) return `${Math.max(1, Math.round(bytes / 1024))} КБ`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(bytes < 10 * 1024 ** 2 ? 1 : 0)} МБ`;
  return `${(bytes / 1024 ** 3).toFixed(1)} ГБ`;
}

async function refreshStats() {
  try {
    const data = await api('/api/me');
    if (data.user) {
      state.me = data.user;
      state.stats = data.stats;
      state.storage = data.storage;
    }
  } catch { /* не критично */ }
}

function openProfile() {
  if (activeSettingsView !== 'main') setSettingsView('main');
  fillProfile(false);
  $('#sheet').hidden = false;
  syncSnowLoop();
  setTimeout(() => {
    if ($('#sheet').hidden) return;
    refreshStats().then(() => { if (!$('#sheet').hidden) fillProfile(); });
    loadDevices();
  }, 170);
}
function closeProfile() {
  $('#sheet').hidden = true;
  syncSnowLoop();
  setSettingsView('main');
}

$('#btn-me').addEventListener('click', openProfile);
$$('[data-close]').forEach((el) => el.addEventListener('click', closeProfile));
$$('[data-open-view]').forEach((el) => {
  el.addEventListener('click', () => setSettingsView(el.dataset.openView));
});
$('#set-back').addEventListener('click', () => setSettingsView('main'));

/* ------------------------------------------------------- уведомления */

const NOTIFY_CATEGORIES = ['quiet', 'dm', 'groups', 'channels', 'calls'];

function setSwitch(el, on) {
  el?.classList.toggle('on', !!on);
}

function notifyCategory(chat) {
  return chat.type === 'dm' ? 'dm' : chat.type === 'channel' ? 'channels' : 'groups';
}

/* почему уведомления из чата выключены, даже если сам чат не трогали */
function notifyBlockReason(chat) {
  const s = state.notify?.settings;
  if (!s || !chat) return null;
  if (s.quiet) return 'quiet';
  if (!s[notifyCategory(chat)]) return 'category';
  return null;
}

function notifySummary() {
  const n = state.notify;
  if (!n) return 'Telegram';
  if (!n.telegram?.active) return 'Telegram не привязан';
  if (n.settings?.quiet) return 'Беззвучный режим';
  return n.telegram.username ? `@${n.telegram.username}` : 'Telegram привязан';
}

function renderNotifications() {
  const n = state.notify;
  const sub = $('#set-notify-sub');
  if (sub) sub.textContent = notifySummary();
  if (!n) return;

  const linked = !!n.telegram?.active;
  if (linked) {
    clearTimeout(nudgeTimer);
    nudgeTimer = null;
    closeNotifyNudge(false);
  }
  const s = n.settings || { quiet: false, dm: true, groups: true, channels: true, calls: true };
  if (state.notifyCode && state.notifyCode.expiresAt <= Date.now()) {
    state.notifyCode = null;
    clearInterval(state.notifyPoll);
    state.notifyPoll = null;
  }

  const status = $('#notify-link-status');
  status.textContent = linked
    ? (n.telegram.username ? `@${n.telegram.username}` : 'Привязан')
    : 'Не привязан';
  status.classList.toggle('on', linked);
  setSwitch($('#notify-link-switch'), linked);

  const card = $('#btn-notify-link');
  card.setAttribute('aria-label', linked ? 'Отвязать Telegram' : 'Привязать Telegram');
  $('#notify-body').hidden = !linked;

  const categoriesDisabled = !!s.quiet;
  $('#notify-categories-title')?.classList.toggle('is-disabled', categoriesDisabled);

  for (const key of NOTIFY_CATEGORIES) {
    const row = $(`#notify-${key}-row`);
    const on = !!s[key];
    if (row) {
      row.setAttribute('aria-checked', String(on));
      /* сам беззвучный режим не тускнеет, когда выключен */
      row.classList.toggle('is-off', key !== 'quiet' && !on);
      if (key !== 'quiet') {
        row.disabled = categoriesDisabled;
        row.classList.toggle('is-disabled', categoriesDisabled);
      }
    }
    setSwitch($(`#notify-${key}-switch`), on);
  }
  syncChatNotify();
}

function applyNotificationsData(data) {
  if (!data) return null;
  state.notify = data;
  if (state.notify.telegram?.active) {
    state.notifyCode = null;
    clearInterval(state.notifyPoll);
    state.notifyPoll = null;
  }
  renderNotifications();
  if (state.notifyCode) startNotifyPoll();
  return state.notify;
}

async function loadNotifications({ quiet = true } = {}) {
  try {
    return applyNotificationsData(await api('/api/me/notifications'));
  } catch (err) {
    if (!quiet) toast(err.message);
  }
}

function startNotifyPoll() {
  if (state.notifyPoll) return;
  let tries = 0;
  state.notifyPoll = setInterval(() => {
    tries += 1;
    if (tries > 40 || !state.notifyCode) {
      clearInterval(state.notifyPoll);
      state.notifyPoll = null;
      return;
    }
    loadNotifications();
  }, 3000);
}

async function saveNotify(patch) {
  if (!state.notify) return;
  const before = { ...state.notify.settings };
  Object.assign(state.notify.settings, patch);
  renderNotifications();
  try {
    const { settings } = await api('/api/me/notifications', {
      method: 'POST',
      body: JSON.stringify(patch),
    });
    state.notify.settings = settings;
    renderNotifications();
  } catch (err) {
    state.notify.settings = before;
    renderNotifications();
    toast(err.message);
  }
}

for (const key of NOTIFY_CATEGORIES) {
  $(`#notify-${key}-row`)?.addEventListener('click', () => {
    if (!state.notify) return;
    saveNotify({ [key]: !state.notify.settings[key] });
  });
}

/* тап по карточке: привязать (открыть бота) или сразу отвязать */
$('#btn-notify-link').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  if (btn.disabled) return;

  if (state.notify?.telegram?.active) {
    btn.disabled = true;
    try {
      await api('/api/me/telegram/unlink', { method: 'POST' });
      state.notify = { ...(state.notify || {}), telegram: null };
      state.notifyCode = null;
      clearInterval(state.notifyPoll);
      state.notifyPoll = null;
      renderNotifications();
      toast('Telegram отвязан');
    } catch (err) {
      toast(err.message);
    } finally {
      btn.disabled = false;
    }
    return;
  }

  if (state.notifyCode && state.notifyCode.expiresAt > Date.now()) {
    location.href = state.notifyCode.url;
    return;
  }

  btn.disabled = true;
  try {
    const data = await api('/api/me/telegram/link', { method: 'POST' });
    state.notifyCode = {
      code: data.code,
      url: data.url,
      expiresAt: Number(data.expiresAt) || Date.now() + 10 * 60 * 1000,
    };
    if (!state.notify) {
      state.notify = {
        bot: data.bot,
        telegram: null,
        settings: { quiet: false, dm: true, groups: true, channels: true, calls: true },
      };
    }
    renderNotifications();
    startNotifyPoll();
    location.href = data.url;
  } catch (err) {
    toast(err.message);
  } finally {
    btn.disabled = false;
  }
});

/* вернулись из Telegram — сразу проверяем, привязался ли бот */
function refreshNotificationsIfOpen() {
  const view = $('#set-views .set-view[data-view="notifications"]');
  if (!state.notifyCode && !view?.classList.contains('is-active')) return;
  loadNotifications();
}

/* вернулись из Telegram после импорта — подтягиваем новые наборы */
function refreshStickerSettingsIfOpen() {
  const view = $('#set-views .set-view[data-view="stickers"]');
  if (!view?.classList.contains('is-active')) return;
  loadStickerSettings();
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  refreshNotificationsIfOpen();
  refreshStickerSettingsIfOpen();
});
window.addEventListener('focus', () => {
  refreshNotificationsIfOpen();
  refreshStickerSettingsIfOpen();
});

/* -------------------------------------------- меню в шапке чата */

const chatMore = $('#chat-more');

/* подтверждение очистки живёт внутри того же меню: список прячем,
   показываем вопрос, при закрытии меню всегда возвращаем список */
function resetChatClear() {
  $('#chat-more-list').hidden = false;
  $('#chat-clear-confirm').hidden = true;
}

function closeChatMore() {
  if (!chatMore || chatMore.hidden) return;
  chatMore.hidden = true;
  $('#btn-chat-more').setAttribute('aria-expanded', 'false');
  resetChatClear();
}

function openChatMore() {
  const chat = state.chats.find((c) => c.id === state.activeId);
  if (!chat) return;
  syncChatNotify();
  resetChatClear();
  /* в личном чате чистит любой из двоих; в группе и канале — владелец или админ */
  const isDm = chat.type === 'dm';
  const isChannel = chat.type === 'channel';
  const canClear = isDm || chat.role === 'owner' || chat.role === 'admin';
  $('#chat-clear-row').hidden = !canClear;
  if (isDm) {
    $('#chat-clear-sub').textContent = 'Удалить историю у обоих';
    $('#chat-clear-text').textContent = 'Очистить историю? Сообщения исчезнут у тебя и у собеседника.';
    $('#chat-clear-yes').textContent = 'Очистить у обоих';
  } else if (isChannel) {
    $('#chat-clear-sub').textContent = 'Удалить историю у всех подписчиков';
    $('#chat-clear-text').textContent = 'Очистить историю канала? Сообщения исчезнут у всех подписчиков.';
    $('#chat-clear-yes').textContent = 'Очистить у всех';
  } else {
    $('#chat-clear-sub').textContent = 'Удалить историю у всех участников';
    $('#chat-clear-text').textContent = 'Очистить историю группы? Сообщения исчезнут у всех участников.';
    $('#chat-clear-yes').textContent = 'Очистить у всех';
  }
  chatMore.hidden = false;
  $('#btn-chat-more').setAttribute('aria-expanded', 'true');
}

function syncChatNotify() {
  const chat = state.chats.find((c) => c.id === state.activeId);
  const row = $('#chat-notify-toggle');
  if (!chat || !row) return;

  const linked = !!state.notify?.telegram?.active;
  const reason = notifyBlockReason(chat);
  const on = linked && chat.notify !== false && !reason;
  const title = $('#chat-notify-title');
  const sub = $('#chat-notify-sub');

  if (!linked) {
    title.textContent = 'Telegram не привязан';
    sub.textContent = 'Нажми, чтобы привязать бота';
  } else if (reason === 'quiet') {
    title.textContent = 'Беззвучный режим';
    sub.textContent = 'Сейчас не приходит ничего';
  } else if (reason === 'category') {
    const kind = chat.type === 'dm' ? 'Личные' : chat.type === 'channel' ? 'Каналы' : 'Группы';
    title.textContent = 'Уведомления выключены';
    sub.textContent = `${kind} выключены в настройках`;
  } else {
    title.textContent = on ? 'Уведомления включены' : 'Уведомления выключены';
    sub.textContent = on
      ? 'Присылать в Telegram, когда меня нет в сети'
      : 'Не присылать ничего из этого чата';
  }

  row.setAttribute('aria-checked', String(on));
  row.classList.toggle('is-off', !on);
  setSwitch($('#chat-notify-switch'), on);
}

function openNotifySettings() {
  closeChatMore();
  openProfile();
  setSettingsView('notifications');
}

$('#btn-chat-more').addEventListener('click', (e) => {
  e.stopPropagation();
  if (chatMore.hidden) openChatMore();
  else closeChatMore();
});

$('#chat-notify-toggle').addEventListener('click', async () => {
  const chat = state.chats.find((c) => c.id === state.activeId);
  if (!chat) return;
  if (!state.notify?.telegram?.active || notifyBlockReason(chat)) return openNotifySettings();

  const next = chat.notify === false;
  chat.notify = next;
  syncChatNotify();
  try {
    await api(`/api/chats/${chat.id}/notifications`, {
      method: 'POST',
      body: JSON.stringify({ enabled: next }),
    });
    toast(next ? 'Уведомления включены' : 'Больше не присылаю');
  } catch (err) {
    chat.notify = !next;
    syncChatNotify();
    toast(err.message);
  }
});

$('#chat-clear-row').addEventListener('click', () => {
  $('#chat-more-list').hidden = true;
  $('#chat-clear-confirm').hidden = false;
});

$('#chat-clear-no').addEventListener('click', () => {
  $('#chat-clear-confirm').hidden = true;
  $('#chat-more-list').hidden = false;
});

$('#chat-clear-yes').addEventListener('click', async () => {
  const chat = state.chats.find((c) => c.id === state.activeId);
  if (!chat) return;
  const btn = $('#chat-clear-yes');
  btn.disabled = true;
  try {
    const res = await api(`/api/chats/${chat.id}/clear`, { method: 'POST' });
    state.messages.set(chat.id, []);
    state.preview.delete(chat.id);
    chat.lastMessage = null;
    chat.unread = 0;
    chat.clearedId = Number(res?.cleared) || 0;
    closeChatMore();
    if (state.activeId === chat.id) await renderMessages(chat.id);
    scheduleRenderChats();
    toast('История очищена');
  } catch (err) {
    toast(err.message);
  } finally {
    btn.disabled = false;
  }
});

document.addEventListener('click', (e) => {
  if (chatMore.hidden) return;
  if (chatMore.contains(e.target) || $('#btn-chat-more').contains(e.target)) return;
  closeChatMore();
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeChatMore();
});

$('#pf-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const { user } = await api('/api/me', {
      method: 'PATCH',
      body: JSON.stringify({
        displayName: $('#pf-name-input').value,
        bio: $('#pf-bio-input').value,
      }),
    });
    state.me = user;
    fillProfile();
    toast('Сохранено');
  } catch (err) { toast(err.message); }
});

/* --------------------------------------------------------- смена пароля */

$('#pass-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const oldP = $('#pass-old').value;
  const newP = $('#pass-new').value;
  const newP2 = $('#pass-new2').value;
  if (newP.length < 8) return toast('Новый пароль — от 8 символов');
  if (newP !== newP2) return toast('Пароли не совпадают');
  if (!state.priv) return toast('Ключи не загружены — войди заново');
  const btn = $('#pass-submit');
  btn.disabled = true;
  btn.textContent = 'Переворачиваю ключ…';
  try {
    /* state.priv теперь non-extractable: берём завёрнутый ключ с сервера
       и распаковываем его старым паролем, который человек только что ввёл */
    const { keys } = await api('/api/keys/self');
    if (!keys) throw new Error('Ключи шифрования не найдены');
    const oldKey = await K.unwrapIdentity(keys.encPriv, keys.kdfSalt, keys.kdfIter, oldP);
    const pkcs8 = await crypto.subtle.exportKey('pkcs8', oldKey);
    const wrapped = await K.wrapPrivateBytes(new Uint8Array(pkcs8), newP);
    await api('/api/me/password', {
      method: 'POST',
      body: JSON.stringify({ oldPassword: oldP, newPassword: newP, ...wrapped }),
    });
    localStorage.removeItem(STORE(state.me.id));
    state.priv = oldKey;
    await savePriv(state.priv);
    $('#pass-form').reset();
    toast('Пароль обновлён, другие устройства вышли');
    loadDevices();
  } catch (err) {
    toast(err.name === 'OperationError' || /decrypt/i.test(err.message)
      ? 'Старый пароль не подошёл к ключам шифрования'
      : err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Обновить пароль';
  }
});

/* ----------------------------------------------------------- устройства */

async function loadDevices() {
  const box = $('#devices');
  const sub = $('#set-devices-sub');
  if (sub) sub.textContent = 'Загружаю…';
  try {
    const { sessions } = await api('/api/me/sessions');
    if (sub) {
      sub.textContent = `${sessions.length} ${plural(sessions.length, 'устройство', 'устройства', 'устройств')}`;
    }
    box.innerHTML = '';
    for (const s of sessions) {
      const row = document.createElement('div');
      row.className = 'device';
      const body = document.createElement('div');
      body.className = 'device-body';
      const name = document.createElement('div');
      name.className = 'device-name';
      name.textContent = s.device;
      const meta = document.createElement('div');
      meta.className = 'device-meta';
      meta.textContent = s.current ? 'это устройство' : `активность ${relTime(s.lastUsed)}`;
      body.append(name, meta);
      row.append(body);
      if (s.current) {
        const now = document.createElement('span');
        now.className = 'device-now';
        now.textContent = 'сейчас';
        row.append(now);
      } else {
        const kick = document.createElement('button');
        kick.className = 'device-kick';
        kick.textContent = 'выйти';
        kick.addEventListener('click', async () => {
          await api('/api/me/sessions/revoke', { method: 'POST', body: JSON.stringify({ id: s.id }) });
          loadDevices();
        });
        row.append(kick);
      }
      box.append(row);
    }
  } catch (err) {
    if (sub) sub.textContent = 'Не удалось загрузить';
    box.innerHTML = '';
    const p = document.createElement('div');
    p.className = 'pf-p small';
    p.textContent = err.message;
    box.append(p);
  }
}

$('#btn-revoke-all').addEventListener('click', async () => {
  await api('/api/me/sessions/revoke', { method: 'POST', body: JSON.stringify({ all: true }) });
  toast('Остальные устройства вышли');
  loadDevices();
});

/* -------------------------------------------------------------- аватар */

async function compressAvatar(file) {
  let img;
  try {
    img = await createImageBitmap(file);
  } catch {
    throw new Error('Не удалось прочитать картинку');
  }
  const size = 720;
  const side = Math.min(img.width, img.height);
  const sx = (img.width - side) / 2;
  const sy = (img.height - side) / 2;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);
  img.close?.();
  return new Promise((res) => canvas.toBlob(res, 'image/jpeg', 0.86));
}

$('#av-file').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  if (file.size > 25 * 1024 * 1024) return toast('Файл слишком большой');
  const t = toast('Сжимаю…', 6000);
  try {
    const blob = await compressAvatar(file);
    if (!blob) throw new Error('Не получилось сжать');
    const { avatar } = await api('/api/me/avatar', {
      method: 'PUT',
      body: blob,
      headers: { 'content-type': 'image/jpeg' },
    });
    state.me.avatar = avatar;
    fillProfile();
    clearTimeout(t);
    toast('Аватар обновлён');
  } catch (err) {
    clearTimeout(t);
    toast(err.message);
  }
});

/* ------------------------------------------------------------ выход */

function resetClientState() {
  resetCalls();
  const ws = state.ws;
  state.ws = null;
  try { ws?.close(); } catch { /* уже закрыт */ }
  clearTyping();
  resumeAt = 0;
  hiddenAt = 0;
  closeProfile();
  state.me = null;
  state.priv = null;
  state.chats = [];
  state.messages.clear();
  state.peers.clear();
  state.presenceSnapshot.clear();
  state.chatKeys.clear();
  state.chatKeyPromises.clear();
  state.plain.clear();
  state.preview.clear();
  chatSyncAt.clear();
  topPrefetchDone = false;
  state.members.clear();
  closeNewSheet();
  closeGroupSheet();
  closeUsersPage();
  /* панель стикеров перерисуется под нового пользователя */
  stickerTab = '';
  stickersReady = false;
  for (const url of state.blobs.values()) URL.revokeObjectURL(url);
  state.blobs.clear();
  state.rawBlobs.clear();
  for (const r of readQueue.values()) clearTimeout(r.timer);
  readQueue.clear();
  readQueueUser = null;
  clearTimeout(readReconcileTimer);
  readReconcileTimer = 0;
  clearReply();
  channelViewedSent.clear();
  channelViewQueue.clear();
  state.activeId = null;
  state.wsRetry = 0;
}

$('#btn-logout').addEventListener('click', async () => {
  const uid = state.me?.id;
  clearBootCache();
  await api('/api/logout', { method: 'POST' }).catch(() => {});
  resetClientState();
  if (uid) clearPrivLocal(uid);
  showAuth();
});

/* ----------------------------------------------------------- websocket */

/* активность: серверу нужно знать, что человек реально пользуется сайтом.
   Иначе фоновая вкладка считается «в сети» и Telegram-уведомления не приходят.
   Сам статус ожидания больше нигде не показываем. */
let lastActivityAt = 0;
let actCool = false;
function reportActivity(force = false) {
  if (!force && actCool) return;
  if (!state.me) return;
  const ws = state.ws;
  if (!ws || ws.readyState !== 1) return;
  const t = Date.now();
  if (!force && t - lastActivityAt < 5000) {
    actCool = true;
    setTimeout(() => { actCool = false; }, Math.max(200, 5000 - (t - lastActivityAt)));
    return;
  }
  lastActivityAt = t;
  actCool = true;
  setTimeout(() => { actCool = false; }, 5000);
  try { ws.send(JSON.stringify({ type: 'activity' })); } catch { /* сокет уже закрылся */ }
}
const onPassiveActivity = () => { if (!actCool) reportActivity(); };
for (const ev of ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'touchmove']) {
  window.addEventListener(ev, onPassiveActivity, { passive: true });
}
document.addEventListener('scroll', onPassiveActivity, { capture: true, passive: true });
document.addEventListener('visibilitychange', () => { if (!document.hidden) reportActivity(true); });
window.addEventListener('focus', () => reportActivity(true));

/* сигналы звонка, которые сервер присылает без префикса call- */
const CALL_INBOUND_TYPES = new Set(['sdp', 'ice', 'cam']);

/* живой ли сокет: шлём ping и ждём pong. В фоне браузер засыпает, и сокет
   может выглядеть открытым, хотя связь давно потеряна. */
function wsAlive(ws, ms = 3500) {
  return new Promise((resolve) => {
    if (!ws || ws.readyState !== 1) return resolve(false);
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      ws.removeEventListener('message', onMessage);
      resolve(ok);
    };
    const onMessage = (ev) => {
      try {
        if (JSON.parse(ev.data).type === 'pong') finish(true);
      } catch { /* не наше сообщение */ }
    };
    const timer = setTimeout(() => finish(false), ms);
    ws.addEventListener('message', onMessage);
    try { ws.send(JSON.stringify({ type: 'ping' })); } catch { finish(false); }
  });
}

/* перечитываем список чатов и открытую переписку: пока вкладка спала,
   сообщения могли прийти мимо сокета */
let resyncSeq = 0;
async function resyncActiveChat() {
  await loadChats().catch(() => {});
  const chatId = state.activeId;
  if (!chatId) return;
  const seq = ++resyncSeq;
  try {
    const existing = state.messages.get(chatId) || [];
    const lastId = existing.length ? existing[existing.length - 1].id : 0;
    const qs = lastId ? `?after=${lastId}` : '';
    const { messages } = await api(`/api/chats/${chatId}/messages${qs}`);
    if (seq !== resyncSeq || state.activeId !== chatId) return;
    const before = state.messages.get(chatId) || [];
    const merged = mergeMessages(chatId, messages);
    const changed = merged.length !== before.length
      || merged.some((m, i) => m.id !== before[i].id);
    if (changed) {
      state.messages.set(chatId, merged);
      const wrap = $('#messages');
      const nearBottom = wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight < 80;
      await renderMessages(chatId, { keepScroll: !nearBottom });
    }
    if (!document.hidden) markRead(chatId);
  } catch { /* не критично: связь могла ещё не подняться */ }
}

/* возврат из фона: проверяем сокет, при необходимости переподключаемся
   и подтягиваем пропущенное — без перезагрузки страницы */
let resumeAt = 0;
let wsReconnectTimer = 0;
let wsConnectAt = 0;

function dropWs(ws) {
  if (!ws) return;
  if (state.ws === ws) state.ws = null;
  try { ws.close(); } catch { /* уже закрыт */ }
}

async function resumeChat({ resync = false, force = false } = {}) {
  if (!state.me || document.hidden) return;
  const t = Date.now();
  if (!force && t - resumeAt < 400) return;
  resumeAt = t;

  const ws = state.ws;
  /* если сокет завис в CONNECTING дольше 3 с или открыт, но не отвечает на ping — пересоздаём */
  const staleConnecting = ws && ws.readyState === 0 && (t - wsConnectAt > 3000);
  let alive = false;
  if (ws && ws.readyState === 1) {
    alive = await wsAlive(ws, 1200);
  } else if (ws && ws.readyState === 0 && !staleConnecting) {
    return;
  }

  if (!alive) {
    dropWs(ws);
    clearTimeout(wsReconnectTimer);
    wsReconnectTimer = 0;
    state.wsRetry = 0;
    connectWs({ force: true });
    resync = true;
  }
  if (resync) await resyncActiveChat();
}

function connectWs({ force = false } = {}) {
  clearTimeout(wsReconnectTimer);
  wsReconnectTimer = 0;
  if (state.ws) {
    if (!force && (state.ws.readyState === 0 || state.ws.readyState === 1)) return;
    if (force || state.ws.readyState >= 2) dropWs(state.ws);
  }
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws`);
  state.ws = ws;
  wsConnectAt = Date.now();

  /* пульс и таймаут рукопожатия у каждого сокета свои */
  let pingTimer = 0;
  let pongTimer = 0;
  let connectTimer = setTimeout(() => {
    if (ws.readyState === 0 && state.ws === ws) {
      dropWs(ws);
      setConn(false);
      state.wsRetry = Math.min(state.wsRetry + 1, 6);
      wsReconnectTimer = setTimeout(() => connectWs(), 800 * state.wsRetry);
    }
  }, 5000);
  const stopPing = () => {
    clearInterval(pingTimer);
    clearTimeout(pongTimer);
    clearTimeout(connectTimer);
    pingTimer = 0;
    pongTimer = 0;
    connectTimer = 0;
  };

  ws.addEventListener('open', () => {
    clearTimeout(connectTimer);
    connectTimer = 0;
    if (state.ws !== ws) {
      try { ws.close(); } catch {}
      return;
    }
    const reconnect = state.wsRetry > 0;
    state.wsRetry = 0;
    setConn(true);
    /* связь есть — держим и звонковый сокет живым */
    connectCallWs();
    /* при первом входе список уже грузится из showApp — не дублируем */
    if (reconnect) {
      loadChats().catch(() => {});
      /* после обрыва могли прийти сообщения — сразу обновляем открытый чат */
      resyncActiveChat().catch(() => {});
    }
    /* связь вернулась — досылаем всё, что не успело дойти */
    flushAllReads(true);
    /* если звонок шёл через этот сокет, сообщаем серверу, что мы снова тут */
    if (call.id && call.state !== 'idle') sendCall({ type: 'rejoin', callId: call.id });
    if (state.activeId) markRead(state.activeId);

    stopPing();
    pingTimer = setInterval(() => {
      if (ws.readyState !== 1) return;
      clearTimeout(pongTimer);
      try { ws.send(JSON.stringify({ type: 'ping' })); } catch { return; }
      /* pong не пришёл — сокет мёртвый, закрываем и переподключаемся */
      pongTimer = setTimeout(() => {
        if (ws.readyState === 1) {
          try { ws.close(); } catch { /* уже закрыт */ }
        }
      }, 8000);
    }, 25000);
  });

  ws.addEventListener('message', (ev) => {
    /* любое сообщение значит, что канал жив */
    clearTimeout(pongTimer);
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }

    if (msg.type === 'pong') return;

    /* звонковый сокет мог не подняться (вкладка в фоне) — сигналы звонка
       приходят обычным сокетом и обрабатываются тем же кодом */
    if (typeof msg.type === 'string' && (msg.type.startsWith('call-') || CALL_INBOUND_TYPES.has(msg.type))) {
      onCallSignal({ data: ev.data });
      return;
    }

    if (msg.type === 'prefs') {
      applyAccountPrefs(msg.prefs, { syncIfEmpty: false });
      return;
    }

    if (msg.type === 'reaction') {
      const chatId = Number(msg.chatId);
      const msgId = Number(msg.messageId);
      const list = state.messages.get(chatId) || [];
      const m = list.find((x) => x.id === msgId);
      if (m && Array.isArray(msg.reactions)) {
        const prevMe = new Set((m.reactions || []).filter((r) => r.me).map((r) => r.emoji));
        const isActor = msg.actorId === state.me?.id;
        m.reactions = msg.reactions.map((r) => ({
          emoji: r.emoji,
          count: Number(r.count) || 0,
          me: isActor ? r.emoji === msg.actorEmoji : prevMe.has(r.emoji),
        }));
        updateMessageReactionsDOM(chatId, msgId);
      }
      return;
    }

    if (msg.type === 'views') {
      updateMessageViewsDOM(Number(msg.chatId), msg.views);
      return;
    }

    if (msg.type === 'msg-deleted') {
      const chatId = Number(msg.chatId);
      const msgId = Number(msg.messageId);
      if (chatId && msgId) removeMessageById(chatId, msgId);
      return;
    }

    if (msg.type === 'chats') {
      loadChats().catch(() => {});
      return;
    }

    /* историю очистили (в личном чате — у обоих): убираем её и из открытой ленты */
    if (msg.type === 'chat-cleared') {
      const chatId = Number(msg.chatId);
      if (!chatId) return;
      const cleared = Number(msg.cleared) || 0;
      const list = state.messages.get(chatId);
      if (list) state.messages.set(chatId, list.filter((m) => m.id > cleared));
      state.preview.delete(chatId);
      const chat = state.chats.find((c) => c.id === chatId);
      if (chat) {
        chat.lastMessage = null;
        chat.unread = 0;
        chat.clearedId = cleared;
      }
      if (state.activeId === chatId) renderMessages(chatId).catch(() => {});
      scheduleRenderChats();
      return;
    }

    if (msg.type === 'message') {
      const m = normalizeMessage(msg.message);
      if (!m || !m.chatId) return;
      /* чата может ещё не быть в списке — сообщение всё равно не теряем */
      if (!state.chats.some((c) => c.id === m.chatId)) loadChats().catch(() => {});
      appendMessage(m.chatId, m).then(() => {
        const chat = state.chats.find((c) => c.id === m.chatId);
        if (!chat) return;
        /* служебные сообщения о составе канала не трогают превью и не поднимают чат */
        if (chat.type === 'channel' && isChannelMemberNotice(m)) return;
        chat.lastMessage = {
          id: m.id, body: m.body, at: m.at, mine: isMine(m), kind: m.kind,
          media: m.media?.[0]?.kind || null,
        };
        if ((m.chatId !== state.activeId || document.hidden) && !isMine(m)) chat.unread = (chat.unread || 0) + 1;
        state.chats = [chat, ...state.chats.filter((c) => c.id !== m.chatId)];
        scheduleRenderChats();
        if (m.chatId === state.activeId) markRead(m.chatId);
      });
    }

    if (msg.type === 'read') {
      const chat = state.chats.find((c) => c.id === msg.chatId);
      if (chat && msg.userId !== state.me.id && chat.type === 'dm') {
        chat.peerRead = Math.max(chat.peerRead || 0, Number(msg.id) || 0);
        updateTicks(msg.chatId);
        scheduleRenderChats();
      }
      return;
    }

    if (msg.type === 'presence') {
      rememberPresence(msg.userId, msg);
      for (const [, peer] of state.peers) {
        if (peer.id === msg.userId) applyPresence(peer, msg);
      }
      const peer = state.peers.get(state.activeId);
      if (peer && peer.id === msg.userId) {
        setPeerStatus(peer);
        if (!$('#sheet-peer').hidden) setPeerSheetStatus(peer);
      }
      const shown = state.peerSheetUser;
      if (shown && shown.id === msg.userId) {
        applyPresence(shown, msg);
        setPeerSheetStatus(shown);
      }
      scheduleRenderChats();
      return;
    }

    if (msg.type === 'presence-snapshot' && Array.isArray(msg.users)) {
      state.presenceSnapshot = new Map();
      for (const s of msg.users) rememberPresence(s.userId, s);
      applyStoredPresence();
      scheduleRenderChats();
      return;
    }

    if (msg.type === 'profile' && msg.user) {
      applyProfile(msg.user);
      return;
    }

    if (msg.type === 'typing' && msg.chatId === state.activeId && msg.userId !== state.me.id
        && state.chats.find((c) => c.id === msg.chatId)?.type !== 'channel') {
      setTyping(true);
      clearTimeout(state.typingTimers.get('show'));
      /* именно setTimeout: раньше сюда клали функцию и индикатор не гас */
      state.typingTimers.set('show', setTimeout(() => {
        state.typingTimers.delete('show');
        setTyping(false);
      }, 2600));
    }
  });

  ws.addEventListener('close', (ev) => {
    stopPing();
    /* старый сокет закрылся уже после замены — новый не трогаем */
    if (state.ws !== ws) return;
    state.ws = null;
    setConn(false);
    clearTyping();
    if (!state.me) return;
    /* 4001 — сессию отозвали (выход, смена пароля, «выйти на всех»). */
    if (ev.code === 4001) {
      const uid = state.me?.id;
      if (uid) clearPrivLocal(uid);
      resetClientState();
      showAuth();
      toast('Сессия завершена. Войди снова.');
      return;
    }
    state.wsRetry = Math.min(state.wsRetry + 1, 6);
    clearTimeout(wsReconnectTimer);
    wsReconnectTimer = setTimeout(() => connectWs(), 800 * state.wsRetry);
  });

  ws.addEventListener('error', () => ws.close());
}

function setConn(ok) {
  $('.pulse-dot').classList.toggle('off', !ok);
  $('#conn-state').textContent = ok ? 'подключено' : 'связь потеряна…';
}

/* возврат на вкладку, интернет или из bfcache — всегда проверяем связь */
let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    hiddenAt = Date.now();
    return;
  }
  const away = hiddenAt ? Date.now() - hiddenAt : 0;
  hiddenAt = 0;
  resumeChat({ resync: away > 3000, force: away > 5000 });
});
window.addEventListener('focus', () => { resumeChat(); });
window.addEventListener('online', () => { resumeChat({ resync: true, force: true }); });
window.addEventListener('pageshow', (e) => { if (e.persisted) resumeChat({ resync: true, force: true }); });
document.addEventListener('resume', () => { resumeChat({ resync: true, force: true }); });

/* --------------------------------------------------------------- звонки
   1-на-1 аудио/видео напрямую между устройствами. Сервер только знакомит
   стороны и передаёт offer/answer/ICE; звук и видео через него не идут. */

const CALL_STUN = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

const CALL_ICE = {
  iceCandidatePoolSize: 2,
  bundlePolicy: 'max-bundle',
  rtcpMuxPolicy: 'require',
};

const CALL_AUDIO = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
  channelCount: 1,
};

const call = {
  ws: null,
  wsWanted: false,
  wsRetry: 0,
  wsTimer: 0,
  state: 'idle',       // idle | calling | ringing | connecting | active
  id: null,
  role: null,          // caller | callee
  peer: null,
  pc: null,
  localStream: null,
  camStream: null,
  audioTrack: null,
  camTrack: null,
  remoteStream: null,
  audioSender: null,
  videoSender: null,
  pendingIce: [],
  offerSent: false,
  micOn: true,
  camOn: false,
  remoteCam: false,
  facing: 'user',
  acceptedAt: 0,
  timerId: 0,
  dropTimer: 0,
  connectTimer: 0,
  restartTimer: 0,
  restarts: 0,
  iceServers: null,
  iceAt: 0,
  iceTtl: 0,
  icePromise: null,
  route: '',
  ringStop: null,
  vibId: 0,
  titleId: 0,
  titleBase: '',
  wake: null,
  minimized: false,
};

let callCtx = null;
let callPlaceholder = null;
let ringAudio = null;
let ringAudioUrl = '';

/* Гудок для входящего: не таймеры (в фоновой вкладке их душат), а
   зацикленный звук в <audio>. Так звонок слышно, даже если человек
   ушёл в другое приложение, а Papuz остался открыт в браузере. */
function ensureRingAudio() {
  if (ringAudio) return ringAudio;
  try {
    if (!ringAudioUrl) {
      const rate = 8000;
      const total = 2.2;
      const samples = Math.floor(rate * total);
      const buf = new ArrayBuffer(44 + samples * 2);
      const dv = new DataView(buf);
      const put = (off, text) => { for (let i = 0; i < text.length; i++) dv.setUint8(off + i, text.charCodeAt(i)); };
      put(0, 'RIFF');
      dv.setUint32(4, 36 + samples * 2, true);
      put(8, 'WAVE');
      put(12, 'fmt ');
      dv.setUint32(16, 16, true);
      dv.setUint16(20, 1, true);
      dv.setUint16(22, 1, true);
      dv.setUint32(24, rate, true);
      dv.setUint32(28, rate * 2, true);
      dv.setUint16(32, 2, true);
      dv.setUint16(34, 16, true);
      put(36, 'data');
      dv.setUint32(40, samples * 2, true);
      for (let i = 0; i < samples; i++) {
        const t = i / rate;
        let v = 0;
        if (t < 0.2) v = Math.sin(2 * Math.PI * 900 * t) * 0.55;
        else if (t >= 0.3 && t < 0.5) v = Math.sin(2 * Math.PI * 680 * t) * 0.55;
        const fade = Math.min(1, t / 0.012, Math.max(0, (0.5 - t) / 0.012));
        dv.setInt16(44 + i * 2, Math.round(v * Math.max(0, fade) * 32767), true);
      }
      ringAudioUrl = URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
    }
    ringAudio = new Audio(ringAudioUrl);
    ringAudio.loop = true;
    ringAudio.preload = 'auto';
    ringAudio.setAttribute('playsinline', '');
  } catch {
    ringAudio = null;
  }
  return ringAudio;
}

/* Разблокировка звука на первом касании: после неё браузер разрешает
   играть гудок без жеста, в том числе из фоновой вкладки. */
function unlockCallSound() {
  const a = ensureRingAudio();
  if (a) {
    try {
      a.muted = true;
      const p = a.play();
      const done = () => {
        try { a.pause(); a.currentTime = 0; } catch { /* уже остановлен */ }
        a.muted = false;
      };
      if (p && p.then) p.then(done, () => { a.muted = false; });
      else done();
    } catch {
      a.muted = false;
    }
  }
  callAudioCtx();
}

document.addEventListener('pointerdown', unlockCallSound, { passive: true, once: true });
document.addEventListener('touchstart', unlockCallSound, { passive: true, once: true });
document.addEventListener('keydown', unlockCallSound, { once: true });

function callAudioCtx() {
  try {
    if (!callCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return null;
      callCtx = new Ctx();
    }
    if (callCtx.state === 'suspended') callCtx.resume().catch(() => {});
    return callCtx;
  } catch {
    return null;
  }
}

function callBeep(freq, at, dur, gain = 0.06, type = 'sine') {
  const ctx = callAudioCtx();
  if (!ctx) return;
  const t = ctx.currentTime + at;
  const o = ctx.createOscillator();
  const g = ctx.createGain();
  o.type = type;
  o.frequency.setValueAtTime(freq, t);
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(gain, t + 0.02);
  g.gain.setValueAtTime(gain, t + Math.max(0.04, dur - 0.06));
  g.gain.linearRampToValueAtTime(0, t + dur);
  o.connect(g).connect(ctx.destination);
  o.start(t);
  o.stop(t + dur + 0.02);
}

function stopTitleFlash() {
  if (!call.titleId) return;
  clearInterval(call.titleId);
  call.titleId = 0;
  if (call.titleBase) document.title = call.titleBase;
}

function startTitleFlash() {
  stopTitleFlash();
  call.titleBase = document.title;
  let on = false;
  call.titleId = setInterval(() => {
    on = !on;
    document.title = on ? '📞 Входящий звонок' : call.titleBase;
  }, 1200);
}

function startVibrateLoop() {
  clearInterval(call.vibId);
  const buzz = () => { try { navigator.vibrate?.([180, 110, 180]); } catch { /* не поддерживается */ } };
  buzz();
  call.vibId = setInterval(buzz, 2400);
}

function stopCallTones() {
  if (call.ringStop) {
    try { call.ringStop(); } catch { /* уже остановлено */ }
    call.ringStop = null;
  }
  if (ringAudio) {
    try { ringAudio.pause(); ringAudio.currentTime = 0; } catch { /* уже остановлен */ }
  }
  clearInterval(call.vibId);
  call.vibId = 0;
  stopTitleFlash();
  try { navigator.vibrate?.(0); } catch { /* не поддерживается */ }
}

function startRingback() {
  stopCallTones();
  let stopped = false;
  const play = () => { if (!stopped) callBeep(425, 0, 0.9, 0.035); };
  play();
  const id = setInterval(play, 4000);
  call.ringStop = () => { stopped = true; clearInterval(id); };
}

function startRingtone() {
  stopCallTones();
  let stopped = false;
  const play = () => {
    if (stopped) return;
    callBeep(880, 0, 0.16, 0.08);
    callBeep(660, 0.22, 0.16, 0.08);
  };
  play();
  const a = ensureRingAudio();
  let loopTimer = 0;
  if (a) {
    try {
      a.muted = false;
      a.volume = 0.75;
      a.currentTime = 0;
      const p = a.play();
      if (p && p.catch) {
        p.catch(() => {
          /* браузер не дал звук без жеста — остаются короткие гудки */
          if (!stopped) loopTimer = setInterval(play, 2300);
        });
      }
    } catch {
      loopTimer = setInterval(play, 2300);
    }
  } else {
    loopTimer = setInterval(play, 2300);
  }
  call.ringStop = () => {
    stopped = true;
    clearInterval(loopTimer);
    if (a) { try { a.pause(); a.currentTime = 0; } catch { /* уже остановлен */ } }
  };
  startVibrateLoop();
  startTitleFlash();
}

async function acquireCallWake() {
  if (call.wake || !('wakeLock' in navigator)) return;
  try {
    call.wake = await navigator.wakeLock.request('screen');
    call.wake.addEventListener?.('release', () => { call.wake = null; });
  } catch {
    call.wake = null;
  }
}

function releaseCallWake() {
  try { call.wake?.release?.(); } catch { /* уже отпущен */ }
  call.wake = null;
}

function callWsUrl() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  return `${proto}://${location.host}/ws-call`;
}

function scheduleCallWs() {
  if (!call.wsWanted || !state.me) return;
  clearTimeout(call.wsTimer);
  call.wsRetry = Math.min(call.wsRetry + 1, 6);
  call.wsTimer = setTimeout(connectCallWs, 600 * call.wsRetry);
}

function connectCallWs() {
  if (!state.me) return;
  call.wsWanted = true;
  const cur = call.ws;
  if (cur && (cur.readyState === 0 || cur.readyState === 1)) return;
  clearTimeout(call.wsTimer);
  let ws;
  try {
    ws = new WebSocket(callWsUrl());
  } catch {
    scheduleCallWs();
    return;
  }
  call.ws = ws;
  ws.addEventListener('open', () => {
    if (call.ws !== ws) return;
    call.wsRetry = 0;
    setTimeout(() => { if (state.me) loadCallIce(); }, 5000);
    if (call.id && call.state !== 'idle') sendCall({ type: 'rejoin', callId: call.id });
  });
  ws.addEventListener('message', onCallSignal);
  ws.addEventListener('close', (ev) => {
    if (call.ws !== ws) return;
    call.ws = null;
    if (ev.code === 4001) {
      const uid = state.me?.id;
      if (uid) clearPrivLocal(uid);
      resetCalls();
      return;
    }
    if (ev.code === 4002) {
      call.wsWanted = false;
      if (call.state !== 'idle') finishCall('Слишком много вкладок со звонком', { remote: true });
      return;
    }
    if (call.state !== 'idle') {
      setCallStatus('Связь потеряна, восстанавливаем…');
      clearTimeout(call.dropTimer);
      call.dropTimer = setTimeout(() => {
        if (call.state !== 'idle' && (!call.ws || call.ws.readyState !== 1)) {
          finishCall('Связь потеряна', { remote: true });
        }
      }, 35000);
    }
    scheduleCallWs();
  });
  ws.addEventListener('error', () => { try { ws.close(); } catch { /* уже закрыт */ } });
}

function sendCall(payload) {
  const data = JSON.stringify(payload);
  const ws = call.ws;
  if (ws && ws.readyState === 1) {
    try { ws.send(data); return true; } catch { /* попробуем обычным сокетом */ }
  }
  /* запасной путь: обычный сокет чата. Сервер принимает там же сигналы
     звонка, поэтому звонок не срывается, если звонковый сокет отвалился */
  const chat = state.ws;
  if (chat && chat.readyState === 1) {
    try { chat.send(data); return true; } catch { /* нет связи */ }
  }
  return false;
}

function callErrorText(code) {
  switch (code) {
    case 'offline': return 'Собеседник не в сети';
    case 'busy': return 'Собеседник уже разговаривает';
    case 'self': return 'Нельзя позвонить себе';
    case 'not-found': return 'Пользователь не найден';
    case 'rate': return 'Слишком часто, подожди минуту';
    default: return 'Не удалось позвонить';
  }
}

function onCallSignal(ev) {
  let msg;
  try { msg = JSON.parse(ev.data); } catch { return; }
  if (!msg || typeof msg.type !== 'string') return;
  switch (msg.type) {
    case 'pong':
      return;
    case 'session-ended': {
      const uid = state.me?.id;
      if (uid) clearPrivLocal(uid);
      resetCalls();
      return;
    }
    case 'call-created':
      if (call.state !== 'calling' || call.role !== 'caller') return;
      if (msg.callId && !call.offerSent) call.id = msg.callId;
      if (msg.peer) call.peer = msg.peer;
      paintCallPeer();
      return;
    case 'call-incoming':
      onCallIncoming(msg);
      return;
    case 'call-accepted':
      if (msg.callId !== call.id) return;
      onCallAccepted(msg);
      return;
    case 'call-resumed':
      if (msg.callId !== call.id) return;
      onCallResumed(msg);
      return;
    case 'call-ringing':
      if (msg.callId === call.id && call.state === 'calling') setCallStatus('Гудки…');
      return;
    case 'call-peer-away':
      if (msg.callId === call.id) {
        setCallStatus(call.state === 'active'
          ? 'В звонке · сигнал восстанавливается…'
          : 'Собеседник переподключается…');
      }
      return;
    case 'call-peer-back':
      if (msg.callId === call.id) updateCallStatus();
      return;
    case 'call-declined':
      if (msg.callId === call.id) finishCall('Звонок отклонён', { remote: true });
      return;
    case 'call-busy':
      if (msg.callId === call.id) finishCall('Собеседник уже разговаривает', { remote: true });
      return;
    case 'call-canceled':
      if (msg.callId === call.id) finishCall('Звонок отменён', { remote: true });
      return;
    case 'call-ended':
      if (msg.callId !== call.id) return;
      if (msg.reason === 'timeout') {
        if (call.state === 'ringing') {
          cleanupCall();
          closeCallUi();
        } else {
          finishCall('Нет ответа', { remote: true });
        }
      } else if (msg.reason === 'lost') {
        finishCall(call.state === 'ringing' ? 'Звонок отменён' : 'Связь потеряна', { remote: true });
      } else {
        finishCall('Звонок завершён', { remote: true });
      }
      return;
    case 'call-taken':
      if (msg.callId === call.id && call.state === 'ringing') {
        cleanupCall();
        closeCallUi();
      }
      return;
    case 'call-error':
      if (call.state === 'calling' && !call.offerSent) finishCall(callErrorText(msg.error), { remote: true });
      return;
    case 'sdp':
      if (msg.callId === call.id) onCallSdp(msg.sdp);
      return;
    case 'ice':
      if (msg.callId === call.id) onCallIce(msg.candidate);
      return;
    case 'cam':
      if (msg.callId === call.id) setRemoteCam(!!msg.on);
      return;
    default:
  }
}

function paintCallPeer() {
  const peer = call.peer;
  avatarEl($('#call-avatar'), peer, 'av-sm');
  avatarEl($('#call-avatar-big'), peer, 'av-xl');
  const name = peer?.displayName || peer?.username || 'Звонок';
  setEmojiText($('#call-name'), name);
  setEmojiText($('#call-stage-name'), name);
  setEmojiText($('#call-mini-name'), name);
}

function setCallStatus(text) {
  const sub = $('#call-sub');
  const stage = $('#call-stage-status');
  if (sub) sub.textContent = text;
  if (stage) stage.textContent = text;
}

function updateCallStatus() {
  const el = $('#call');
  if (el) el.dataset.state = call.state;
  if (call.state === 'active') setCallStatus('В звонке');
  else if (call.state === 'connecting') setCallStatus('Соединяемся…');
  else if (call.state === 'calling') setCallStatus('Звоним…');
  else if (call.state === 'ringing') setCallStatus('Входящий звонок');
}

function openCallUi(mode) {
  callActive = true;
  stopPlayer();
  if (recState) finishRecording(true);
  const el = $('#call');
  el.hidden = false;
  el.dataset.state = mode;
  el.dataset.video = '0';
  syncSnowLoop();
  $('#call-mini').hidden = true;
  call.minimized = false;
  paintCallPeer();
  $('#call-timer').hidden = true;
  $('#call-timer').textContent = '00:00';
  $('#call-mini-time').textContent = '00:00';
  $('#call-answer').hidden = mode !== 'ringing';
  $('#call-controls').hidden = mode === 'ringing';
  /* «P2P»/«TURN» показываем только когда медиа реально соединилось */
  $('#call-secure').hidden = true;
  const routeText = $('#call-secure-text');
  if (routeText) routeText.textContent = 'P2P';
  $('#call-unmute').hidden = true;
  $('#call-pip').hidden = true;
  $('#call-remote').srcObject = null;
  $('#call-local').srcObject = null;
  setMicUi(true);
  setCamUi(false);
  if (mode === 'ringing') setCallStatus('Входящий звонок');
  else setCallStatus('Звоним…');
}

function closeCallUi() {
  callActive = false;
  const el = $('#call');
  el.hidden = true;
  el.dataset.state = 'idle';
  el.dataset.video = '0';
  syncSnowLoop();
  $('#call-mini').hidden = true;
  $('#call-answer').hidden = true;
  $('#call-unmute').hidden = true;
  $('#call-pip').hidden = true;
  $('#call-remote').srcObject = null;
  $('#call-local').srcObject = null;
  const audio = $('#call-audio');
  try { audio.pause?.(); } catch { /* уже остановлен */ }
  audio.srcObject = null;
  $('#call-timer').hidden = true;
}

function setMicUi(on) {
  const b = $('#call-mic');
  b.classList.toggle('off', !on);
  b.setAttribute('aria-label', on ? 'Выключить микрофон' : 'Включить микрофон');
}

function setCamUi(on) {
  const b = $('#call-cam');
  b.classList.toggle('off', !on);
  b.setAttribute('aria-label', on ? 'Выключить камеру' : 'Включить камеру');
  $('#call-pip').hidden = !on || call.minimized;
}

function setRemoteCam(on) {
  call.remoteCam = !!on;
  const el = $('#call');
  el.dataset.video = on ? '1' : '0';
  const v = $('#call-remote');
  if (on && call.remoteStream && v.srcObject !== call.remoteStream) v.srcObject = call.remoteStream;
  if (on) v.play?.().catch(() => { /* автозапуск может подождать */ });
  if (on) {
    const a = $('#call-audio');
    a.play?.().catch(() => { $('#call-unmute').hidden = false; });
  }
}

function getCallPlaceholder() {
  try {
    const live = callPlaceholder?.getVideoTracks?.()[0];
    if (live && live.readyState === 'live') return live;
    const canvas = document.createElement('canvas');
    canvas.width = 160;
    canvas.height = 90;
    const ctx = canvas.getContext('2d');
    if (!ctx || typeof canvas.captureStream !== 'function') return null;
    ctx.fillStyle = '#05080a';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    callPlaceholder = canvas.captureStream(1);
    return callPlaceholder.getVideoTracks()[0] || null;
  } catch {
    return null;
  }
}

function stopCallPlaceholder() {
  try { callPlaceholder?.getTracks?.().forEach((t) => t.stop()); } catch { /* уже остановлен */ }
  callPlaceholder = null;
}

async function detectCallRoute(pc) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const stats = await pc.getStats();
      let pair = null;
      stats.forEach((r) => {
        if (r.type !== 'candidate-pair' || r.state !== 'succeeded') return;
        if (!pair || r.nominated) pair = r;
      });
      if (pair) {
        const local = stats.get(pair.localCandidateId);
        const remote = stats.get(pair.remoteCandidateId);
        const relay = local?.candidateType === 'relay' || remote?.candidateType === 'relay';
        return relay ? 'relay' : 'p2p';
      }
    } catch { /* статистика может быть недоступна */ }
    await new Promise((resolve) => setTimeout(resolve, 350));
  }
  return 'p2p';
}

async function showCallBadge(pc) {
  const mode = await detectCallRoute(pc);
  if (call.pc !== pc || call.state === 'idle') return;
  call.route = mode;
  const text = $('#call-secure-text');
  if (text) text.textContent = mode === 'relay' ? 'TURN' : 'P2P';
  const badge = $('#call-secure');
  badge.title = mode === 'relay'
    ? 'Звук и видео идут через защищённый релей Cloudflare'
    : 'Звонок идёт напрямую между устройствами';
  badge.hidden = false;
}

function startCallConnectTimeout() {
  clearTimeout(call.connectTimer);
  call.connectTimer = setTimeout(() => {
    call.connectTimer = 0;
    if (call.state === 'idle' || call.state === 'active') return;
    if (call.pc?.connectionState === 'connected') return;
    finishCall('Не удалось соединиться. Попробуй другую сеть или VPN.', { remote: true });
  }, 30000);
}

const CALL_ICE_TTL = 6 * 3600 * 1000;
const CALL_ICE_RETRY = 5 * 60 * 1000;

async function loadCallIce() {
  if (call.iceServers && Date.now() - call.iceAt < (call.iceTtl || CALL_ICE_TTL)) return call.iceServers;
  if (call.icePromise) return call.icePromise;
  call.icePromise = (async () => {
    try {
      const res = await fetch('/api/turn', { credentials: 'same-origin', cache: 'no-store' });
      if (!res.ok) throw new Error('turn');
      const data = await res.json();
      const list = Array.isArray(data?.iceServers) ? data.iceServers : [];
      call.iceServers = list.length ? [...CALL_STUN, ...list] : CALL_STUN;
      /* без TURN не кешируем надолго: сервер мог временно не отдать ключи */
      call.iceTtl = list.length ? CALL_ICE_TTL : CALL_ICE_RETRY;
    } catch {
      call.iceServers = CALL_STUN;
      call.iceTtl = CALL_ICE_RETRY;
    }
    call.iceAt = Date.now();
    call.icePromise = null;
    return call.iceServers;
  })();
  return call.icePromise;
}

async function newCallPc() {
  const iceServers = await loadCallIce();
  const pc = new RTCPeerConnection({ ...CALL_ICE, iceServers });
  call.pendingIce = [];
  call.remoteStream = new MediaStream();
  const audio = $('#call-audio');
  audio.srcObject = call.remoteStream;
  audio.muted = false;
  const remote = $('#call-remote');
  remote.srcObject = call.remoteStream;

  pc.onicecandidate = (e) => {
    if (!e.candidate || !call.id) return;
    const c = e.candidate;
    sendCall({
      type: 'ice',
      callId: call.id,
      candidate: {
        candidate: c.candidate,
        sdpMid: c.sdpMid,
        sdpMLineIndex: c.sdpMLineIndex,
        usernameFragment: c.usernameFragment,
      },
    });
  };

  pc.ontrack = (e) => {
    if (!call.remoteStream) return;
    if (!call.remoteStream.getTracks().includes(e.track)) call.remoteStream.addTrack(e.track);
    if (e.track.kind === 'video') {
      const v = $('#call-remote');
      if (v.srcObject !== call.remoteStream) v.srcObject = call.remoteStream;
      if (call.remoteCam) v.play?.().catch(() => { /* ждём первого кадра */ });
    } else {
      $('#call-audio').play?.().catch(() => { $('#call-unmute').hidden = false; });
    }
  };

  pc.onconnectionstatechange = () => {
    if (call.pc !== pc) return;
    const s = pc.connectionState;
    if (s === 'connected') {
      clearTimeout(call.dropTimer);
      call.dropTimer = 0;
      clearTimeout(call.connectTimer);
      call.connectTimer = 0;
      call.restarts = 0;
      if (call.state !== 'active') {
        call.state = 'active';
        if (!call.acceptedAt) call.acceptedAt = Date.now();
        startCallTimer();
        updateCallStatus();
      }
      if (call.remoteCam) setRemoteCam(true);
      showCallBadge(pc);
    } else if (s === 'disconnected') {
      $('#call-secure').hidden = true;
      setCallStatus('Связь прерывается…');
      scheduleCallRestart();
    } else if (s === 'failed') {
      $('#call-secure').hidden = true;
      scheduleCallRestart(true);
    }
  };

  pc.oniceconnectionstatechange = () => {
    if (call.pc !== pc) return;
    if (pc.iceConnectionState === 'failed') scheduleCallRestart(true);
  };

  return pc;
}

async function makeCallOffer() {
  const pc = await newCallPc();
  if (call.state === 'idle' || call.role !== 'caller') {
    try { pc.close(); } catch { /* уже закрыт */ }
    return;
  }
  if (call.pc && call.pc !== pc) {
    try { call.pc.close(); } catch { /* уже закрыт */ }
  }
  call.pc = pc;
  const audioTx = pc.addTransceiver(call.audioTrack, { direction: 'sendrecv', streams: [call.localStream] });
  call.audioSender = audioTx.sender;
  const ph = getCallPlaceholder();
  const videoTx = pc.addTransceiver(ph || 'video', { direction: 'sendrecv' });
  call.videoSender = videoTx.sender;
  if (!ph) {
    try { await videoTx.sender.replaceTrack(null); } catch { /* без видео до камеры */ }
  }
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  sendCall({
    type: 'sdp',
    callId: call.id,
    sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp },
  });
}

async function maybeStartOffer() {
  if (call.role !== 'caller' || !call.id || call.offerSent || !call.audioTrack) return;
  call.offerSent = true;
  try {
    await makeCallOffer();
  } catch {
    call.offerSent = false;
    finishCall('Не удалось начать звонок', { remote: true });
  }
}

async function attachCalleeTracks(pc) {
  for (const tx of pc.getTransceivers()) {
    const kind = tx.receiver?.track?.kind;
    if (kind === 'audio' && call.audioTrack) {
      try { await tx.sender.replaceTrack(call.audioTrack); } catch { /* трек уже стоит */ }
      try { tx.direction = 'sendrecv'; } catch { /* направление зафиксировано */ }
      call.audioSender = tx.sender;
    } else if (kind === 'video') {
      const videoTrack = call.camOn && call.camTrack ? call.camTrack : getCallPlaceholder();
      if (videoTrack) {
        try { await tx.sender.replaceTrack(videoTrack); } catch { /* трек уже стоит */ }
      }
      try { tx.direction = 'sendrecv'; } catch { /* направление зафиксировано */ }
      call.videoSender = tx.sender;
    }
  }
}

async function drainCallIce() {
  const pc = call.pc;
  if (!pc || !pc.remoteDescription) return;
  const queue = call.pendingIce.splice(0);
  for (const c of queue) {
    try { await pc.addIceCandidate(c); } catch { /* устаревший кандидат */ }
  }
}

async function onCallIce(candidate) {
  if (!candidate || typeof candidate.candidate !== 'string') return;
  const pc = call.pc;
  if (!pc || !pc.remoteDescription) {
    call.pendingIce.push(candidate);
    if (call.pendingIce.length > 80) call.pendingIce.shift();
    return;
  }
  try { await pc.addIceCandidate(candidate); } catch { /* устаревший кандидат */ }
}

async function onCallSdp(sdp) {
  if (!sdp || typeof sdp.sdp !== 'string' || !call.id || call.state === 'idle') return;
  try {
    let pc = call.pc;
    if (!pc) {
      pc = await newCallPc();
      if (call.state === 'idle' || !call.id) {
        try { pc.close(); } catch { /* уже закрыт */ }
        return;
      }
      call.pc = pc;
    }
    if (sdp.type === 'answer') {
      if (pc.signalingState !== 'have-local-offer') return;
      if (pc.remoteDescription?.sdp === sdp.sdp) return;
      await pc.setRemoteDescription({ type: 'answer', sdp: sdp.sdp });
    } else if (sdp.type === 'offer') {
      if (pc.signalingState !== 'stable' && pc.signalingState !== 'have-remote-offer') return;
      if (pc.remoteDescription?.sdp === sdp.sdp) return;
      await pc.setRemoteDescription({ type: 'offer', sdp: sdp.sdp });
      await attachCalleeTracks(pc);
      await drainCallIce();
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      sendCall({
        type: 'sdp',
        callId: call.id,
        sdp: { type: answer.type, sdp: answer.sdp },
      });
    } else {
      return;
    }
    await drainCallIce();
  } catch { /* повреждённый SDP не должен ронять звонок */ }
}

function scheduleCallRestart(force = false) {
  if (call.role !== 'caller' || call.state === 'idle') return;
  if (call.restarts >= 3) {
    finishCall('Не удалось соединиться. Попробуй другую сеть или VPN.', { remote: true });
    return;
  }
  if (call.restartTimer) return;
  setCallStatus('Восстанавливаем связь…');
  call.restartTimer = setTimeout(async () => {
    call.restartTimer = 0;
    if (call.state === 'idle' || !call.pc || call.pc.connectionState === 'connected') return;
    const ss = call.pc.signalingState;
    if (ss === 'closed' || ss === 'have-remote-offer') return;
    call.restarts++;
    try {
      const offer = await call.pc.createOffer({ iceRestart: true });
      await call.pc.setLocalDescription(offer);
      sendCall({
        type: 'sdp',
        callId: call.id,
        sdp: { type: offer.type, sdp: offer.sdp },
      });
    } catch { /* следующая попытка по таймеру */ }
    if (call.state !== 'idle') {
      call.restartTimer = setTimeout(() => {
        call.restartTimer = 0;
        if (call.state !== 'idle' && call.pc && call.pc.connectionState !== 'connected') scheduleCallRestart();
      }, 4000);
    }
  }, force ? 500 : 5000);
}

function onCallIncoming(msg) {
  if (!msg?.callId || !msg.from) return;
  if (call.state !== 'idle') {
    sendCall({ type: 'decline', callId: msg.callId, busy: true });
    return;
  }
  call.state = 'ringing';
  call.role = 'callee';
  call.id = msg.callId;
  call.peer = msg.from;
  call.media = 'audio';
  call.micOn = true;
  call.camOn = false;
  call.remoteCam = false;
  call.offerSent = false;
  call.acceptedAt = 0;
  call.restarts = 0;
  call.minimized = false;
  openCallUi('ringing');
  /* поднимаем звонковый сокет сразу: сигнал мог прийти обычным сокетом */
  connectCallWs();
  loadCallIce();
  startRingtone();
  acquireCallWake();
  sendCall({ type: 'ringing', callId: call.id });
}

async function startCall(peer) {
  if (!peer?.id || peer.id === state.me?.id) return;
  if (call.state !== 'idle') {
    toast('Уже идёт звонок');
    return;
  }
  if (!window.RTCPeerConnection || !navigator.mediaDevices?.getUserMedia) {
    toast('Этот браузер не поддерживает звонки');
    return;
  }
  if (!call.ws || call.ws.readyState !== 1) {
    connectCallWs();
    if (!state.ws || state.ws.readyState !== 1) {
      toast('Нет связи для звонка, попробуй ещё раз');
      return;
    }
  }
  closePeerSheet();
  loadCallIce();
  call.state = 'calling';
  call.role = 'caller';
  call.peer = peer;
  call.id = `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  call.media = 'audio';
  call.micOn = true;
  call.camOn = false;
  call.remoteCam = false;
  call.offerSent = false;
  call.acceptedAt = 0;
  call.restarts = 0;
  call.minimized = false;
  openCallUi('calling');
  startRingback();
  try { navigator.vibrate?.(40); } catch { /* не поддерживается */ }
  acquireCallWake();
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: CALL_AUDIO, video: false });
    if (call.state !== 'calling' || call.role !== 'caller') {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    call.localStream = stream;
    call.audioTrack = stream.getAudioTracks()[0] || null;
    if (!call.audioTrack) throw new Error('no-mic');
    if (!sendCall({ type: 'invite', to: peer.id, media: 'audio', callId: call.id })) {
      finishCall('Нет связи для звонка', { remote: true });
    }
  } catch (err) {
    finishCall(
      err?.name === 'NotAllowedError' || err?.name === 'SecurityError'
        ? 'Нет доступа к микрофону'
        : 'Не удалось включить микрофон',
      { remote: true },
    );
  }
}

async function acceptCall() {
  if (call.state !== 'ringing' || call.role !== 'callee') return;
  stopCallTones();
  call.state = 'connecting';
  updateCallStatus();
  $('#call-answer').hidden = true;
  $('#call-controls').hidden = false;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: CALL_AUDIO, video: false });
    if (call.state !== 'connecting' || call.role !== 'callee') {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    call.localStream = stream;
    call.audioTrack = stream.getAudioTracks()[0] || null;
    if (!call.audioTrack) throw new Error('no-mic');
    if (!call.pc) {
      const pc = await newCallPc();
      if (call.state !== 'connecting' || call.role !== 'callee') {
        try { pc.close(); } catch { /* уже закрыт */ }
        return;
      }
      call.pc = pc;
    }
    startCallConnectTimeout();
    if (!sendCall({ type: 'accept', callId: call.id })) {
      finishCall('Нет связи для звонка', { remote: true });
    }
  } catch (err) {
    sendCall({ type: 'decline', callId: call.id, reason: 'mic' });
    finishCall(
      err?.name === 'NotAllowedError' || err?.name === 'SecurityError'
        ? 'Нет доступа к микрофону'
        : 'Не удалось включить микрофон',
      { remote: true },
    );
  }
}

function onCallAccepted(msg) {
  stopCallTones();
  if (!call.acceptedAt) call.acceptedAt = Number(msg.at) || Date.now();
  startCallTimer();
  if (call.state === 'calling' || call.state === 'ringing') call.state = 'connecting';
  updateCallStatus();
  startCallConnectTimeout();
  if (call.role === 'caller') {
    /* после переподключения сигналка могла потерять уже отправленный offer —
       на ответ собеседника отправляем его ещё раз */
    if (call.offerSent && call.pc?.localDescription) {
      sendCall({
        type: 'sdp',
        callId: call.id,
        sdp: { type: call.pc.localDescription.type, sdp: call.pc.localDescription.sdp },
      });
    } else {
      maybeStartOffer();
    }
  }
}

function onCallResumed(msg) {
  clearTimeout(call.dropTimer);
  call.dropTimer = 0;
  if (msg.acceptedAt && !call.acceptedAt) call.acceptedAt = Number(msg.acceptedAt) || Date.now();
  if (msg.state === 'active' && call.state !== 'active') {
    call.state = 'connecting';
    startCallTimer();
  }
  updateCallStatus();
  if (call.state === 'active') {
    clearTimeout(call.connectTimer);
    call.connectTimer = 0;
  } else {
    startCallConnectTimeout();
  }
  if (call.role === 'caller' && (call.acceptedAt || msg.state === 'active')) {
    maybeStartOffer();
    if (call.pc && call.pc.signalingState === 'have-local-offer') {
      setTimeout(() => {
        if (call.state !== 'idle' && call.pc?.signalingState === 'have-local-offer') scheduleCallRestart(true);
      }, 2500);
    }
  }
}

function startCallTimer() {
  clearInterval(call.timerId);
  const tick = () => {
    if (!call.acceptedAt) return;
    const s = Math.max(0, Math.floor((Date.now() - call.acceptedAt) / 1000));
    const text = `${pad(Math.floor(s / 60))}:${pad(s % 60)}`;
    $('#call-timer').textContent = text;
    $('#call-mini-time').textContent = text;
  };
  tick();
  call.timerId = setInterval(tick, 1000);
  $('#call-timer').hidden = false;
}

function toggleMic() {
  if (call.state !== 'active' && call.state !== 'connecting') return;
  if (!call.audioTrack) return;
  call.micOn = !call.micOn;
  call.audioTrack.enabled = call.micOn;
  setMicUi(call.micOn);
  try { navigator.vibrate?.(15); } catch { /* не поддерживается */ }
}

async function tuneCallVideo(on) {
  const sender = call.videoSender;
  if (!sender) return;
  try {
    const p = sender.getParameters();
    if (!p.encodings || !p.encodings.length) p.encodings = [{}];
    p.encodings[0].maxBitrate = on ? 1_200_000 : 40_000;
    p.encodings[0].maxFramerate = on ? 30 : 1;
    p.degradationPreference = on ? 'balanced' : 'maintain-framerate';
    await sender.setParameters(p);
  } catch { /* браузер может не поддержать — не критично */ }
}

async function toggleCamera() {
  if (call.state !== 'active' && call.state !== 'connecting') return;
  if (call.camOn) return stopCallCamera();
  if (!call.videoSender) {
    toast('Камера пока недоступна');
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: call.facing,
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 30, max: 30 },
      },
    });
    const track = stream.getVideoTracks()[0];
    if (!track) throw new Error('no-cam');
    if (call.state === 'idle') {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    track.contentHint = 'motion';
    call.camStream = stream;
    call.camTrack = track;
    await call.videoSender.replaceTrack(track);
    await tuneCallVideo(true);
    call.camOn = true;
    setCamUi(true);
    $('#call-pip').dataset.facing = call.facing;
    $('#call-local').srcObject = stream;
    $('#call-local').play?.().catch(() => { /* локальный предпросмотр */ });
    sendCall({ type: 'cam', callId: call.id, on: true });
    try { navigator.vibrate?.(15); } catch { /* не поддерживается */ }
  } catch (err) {
    toast(
      err?.name === 'NotAllowedError' || err?.name === 'SecurityError'
        ? 'Нет доступа к камере'
        : 'Не удалось включить камеру',
    );
  }
}

async function stopCallCamera() {
  if (!call.camOn && !call.camStream) return;
  call.camOn = false;
  setCamUi(false);
  const ph = getCallPlaceholder();
  try { await call.videoSender?.replaceTrack(ph); } catch { /* трек уже снят */ }
  try { await tuneCallVideo(false); } catch { /* параметры не применились */ }
  try { call.camStream?.getTracks().forEach((t) => t.stop()); } catch { /* уже остановлены */ }
  call.camStream = null;
  call.camTrack = null;
  $('#call-local').srcObject = null;
  sendCall({ type: 'cam', callId: call.id, on: false });
}

async function flipCallCamera() {
  if (!call.camOn || !call.videoSender) return;
  const next = call.facing === 'user' ? 'environment' : 'user';
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: next,
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 30, max: 30 },
      },
    });
    const track = stream.getVideoTracks()[0];
    if (!track) throw new Error('no-cam');
    track.contentHint = 'motion';
    await call.videoSender.replaceTrack(track);
    await tuneCallVideo(true);
    try { call.camStream?.getTracks().forEach((t) => t.stop()); } catch { /* уже остановлены */ }
    call.camStream = stream;
    call.camTrack = track;
    call.facing = next;
    $('#call-pip').dataset.facing = next;
    $('#call-local').srcObject = stream;
    $('#call-local').play?.().catch(() => { /* локальный предпросмотр */ });
    try { navigator.vibrate?.(15); } catch { /* не поддерживается */ }
  } catch {
    toast('Не удалось переключить камеру');
  }
}

function minimizeCall() {
  if (call.state === 'idle') return;
  call.minimized = true;
  $('#call').hidden = true;
  const mini = $('#call-mini');
  mini.hidden = false;
  mini.dataset.state = call.state;
  setEmojiText($('#call-mini-name'), call.peer?.displayName || call.peer?.username || 'Звонок');
  $('#call-mini-time').textContent = $('#call-timer').textContent || '00:00';
  $('#call-pip').hidden = true;
}

function restoreCall() {
  if (call.state === 'idle') return;
  call.minimized = false;
  $('#call').hidden = false;
  $('#call-mini').hidden = true;
  if (call.camOn) {
    $('#call-pip').hidden = false;
    $('#call-local').play?.().catch(() => { /* локальный предпросмотр */ });
  }
}

function fmtCallDuration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  if (m >= 60) return `${Math.floor(m / 60)} ч ${m % 60} мин`;
  return `${m}:${pad(s % 60)}`;
}

function finishCall(message = '', opts = {}) {
  if (call.state === 'idle') return;
  const { remote = false, quiet = false } = opts;
  const id = call.id;
  const st = call.state;
  const duration = call.acceptedAt ? fmtCallDuration(Date.now() - call.acceptedAt) : '';
  if (id && !remote) {
    const type = st === 'calling' ? 'cancel' : st === 'ringing' ? 'decline' : 'end';
    sendCall({ type, callId: id });
  }
  cleanupCall();
  closeCallUi();
  if (message && !quiet) toast(message);
  else if (!message && duration && !quiet) toast(`Звонок завершён · ${duration}`);
}

function cleanupCall() {
  stopCallTones();
  clearInterval(call.timerId);
  call.timerId = 0;
  clearTimeout(call.dropTimer);
  call.dropTimer = 0;
  clearTimeout(call.restartTimer);
  call.restartTimer = 0;
  clearTimeout(call.connectTimer);
  call.connectTimer = 0;
  try { call.pc?.close(); } catch { /* уже закрыт */ }
  call.pc = null;
  try { call.localStream?.getTracks().forEach((t) => t.stop()); } catch { /* уже остановлены */ }
  try { call.camStream?.getTracks().forEach((t) => t.stop()); } catch { /* уже остановлены */ }
  stopCallPlaceholder();
  call.localStream = null;
  call.camStream = null;
  call.audioTrack = null;
  call.camTrack = null;
  call.audioSender = null;
  call.videoSender = null;
  call.remoteStream = null;
  call.pendingIce = [];
  call.offerSent = false;
  call.acceptedAt = 0;
  call.restarts = 0;
  call.route = '';
  call.state = 'idle';
  call.id = null;
  call.peer = null;
  call.role = null;
  call.media = 'audio';
  call.micOn = true;
  call.camOn = false;
  call.remoteCam = false;
  call.facing = 'user';
  call.minimized = false;
  $('#call-pip').dataset.facing = 'user';
  releaseCallWake();
  setMicUi(true);
  setCamUi(false);
}

function resetCalls() {
  call.wsWanted = false;
  clearTimeout(call.wsTimer);
  call.wsTimer = 0;
  call.wsRetry = 0;
  const ws = call.ws;
  call.ws = null;
  try { ws?.close(); } catch { /* уже закрыт */ }
  if (call.state !== 'idle') {
    cleanupCall();
    closeCallUi();
  }
}

$('#p-call').addEventListener('click', () => {
  const route = state.route?.type === 'user' ? state.route : null;
  if (route && !route.viewer?.authed) {
    startRouteAuth();
    return;
  }
  const peer = route ? route.user : (state.peerSheetUser || state.peers.get(state.peerSheetId));
  if (!peer || peer.id === state.me?.id) return;
  startCall(peer);
});

$('#call-accept').addEventListener('click', acceptCall);
$('#call-decline').addEventListener('click', () => finishCall('', { quiet: true }));
$('#call-hang').addEventListener('click', () => finishCall(''));
$('#call-mic').addEventListener('click', toggleMic);
$('#call-cam').addEventListener('click', toggleCamera);
$('#call-flip').addEventListener('click', flipCallCamera);
$('#call-min').addEventListener('click', minimizeCall);
$('#call-mini-open').addEventListener('click', restoreCall);
$('#call-mini-end').addEventListener('click', () => finishCall(''));
$('#call-unmute').addEventListener('click', () => {
  const a = $('#call-audio');
  a.muted = false;
  a.play().then(() => { $('#call-unmute').hidden = true; }).catch(() => { /* всё ещё ждём жест */ });
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && call.state !== 'idle') acquireCallWake();
});

/* сессия одна на браузер: если в другой вкладке вошли другим аккаунтом — перезагружаемся */
document.addEventListener('visibilitychange', async () => {
  if (document.hidden || !state.me) return;
  try {
    const data = await api('/api/me');
    if (!data.user || data.user.id !== state.me.id) location.reload();
  } catch { /* сеть недоступна — не трогаем */ }
});

/* -------------------------------------------------------------- эмодзи */

const EMOJI_QUICK_RE = /[\u203C-\u3299\u20E3\uD83C-\uDBFF]/;
const EMOJI_OPTS = {
  base: '/emoji/',
  folder: 'svg',
  ext: '.svg',
  className: 'emoji',
  attributes: () => ({ draggable: 'false', decoding: 'async', loading: 'lazy' }),
};

const twemojiBacklog = new Set();

function paintEmoji(root) {
  if (!root) return;
  const txt = root.textContent;
  if (!txt || !EMOJI_QUICK_RE.test(txt)) return;
  if (!window.twemoji) {
    twemojiBacklog.add(root);
    return;
  }
  try {
    window.twemoji.parse(root, EMOJI_OPTS);
  } catch {
    /* не критично */
  }
}

function setEmojiText(node, text) {
  if (!node) return;
  const val = text == null ? '' : String(text);
  if (node._emoVal === val && (node.firstChild || val === '')) return;
  node._emoVal = val;
  node.textContent = val;
  if (val && EMOJI_QUICK_RE.test(val)) paintEmoji(node);
}

function flushTwemojiBacklog() {
  if (!window.twemoji || !twemojiBacklog.size) return;
  for (const node of twemojiBacklog) {
    if (node.isConnected) paintEmoji(node);
  }
  twemojiBacklog.clear();
}
if (!window.twemoji) {
  const twEl = document.querySelector('script[src*="twemoji"]');
  twEl?.addEventListener('load', flushTwemojiBacklog, { once: true });
  document.addEventListener('DOMContentLoaded', flushTwemojiBacklog, { once: true });
}

/* ------------------------------------------------------ размер окна */

/* В мобильных браузерах адресная строка то прячется, то появляется, и
   нижняя панель ввода уезжает за край. Держим каркас по видимой
   области (visualViewport), а не по layout viewport. */
/* Клавиатура: когда она открыта, видимая высота уменьшается. Каркас при
   этом НЕ сжимаем: клавиатура рисуется поверх страницы, и под ней уже
   должен быть готовый чат. Иначе при закрытии клавиатуры на несколько
   кадров обнажается чёрная полоса под композером. Вместо высоты каркаса
   поднимаем нижнюю панель отдельной переменной --kb-lift. */
let kbVisible = false;
let kbTopY = 0;
let kbSize = 0;
let fullViewportH = 0;
let kbStored = 0;
let kbStoreTimer = 0;
let kbLift = 0;
let kbClosing = false;
let kbCloseRaf = 0;
let kbCloseTimer = 0;
let kbCloseFrom = 0;
let kbCloseStart = 0;
const KB_CLOSE_MS = 200;
try {
  const saved = parseInt(localStorage.getItem('papuz-kb-height') || '', 10);
  if (saved >= 160 && saved <= 620) kbStored = saved;
} catch {}

function isTextFieldFocused() {
  const el = document.activeElement;
  if (!el) return false;
  if (el.tagName === 'TEXTAREA') return true;
  return el.tagName === 'INPUT' && el.type !== 'file';
}

function appViewportH() {
  const vv = window.visualViewport;
  return Math.round(vv ? vv.height : window.innerHeight);
}

function setKbLift(value) {
  const next = Math.max(0, Math.round(value * 10) / 10);
  if (Math.abs(next - kbLift) < 0.5) return;
  kbLift = next;
  document.documentElement.style.setProperty('--kb-lift', next + 'px');
  /* лента тянется за композером: иначе при открытии клавиатуры
     последнее сообщение остаётся под ней, а при закрытии — высоко над
     композером */
  pinMessagesBottom();
}

function cancelKbClose() {
  if (!kbClosing) return;
  kbClosing = false;
  cancelAnimationFrame(kbCloseRaf);
  clearTimeout(kbCloseTimer);
}

/* клавиатуру закрыли, а visualViewport ещё не пересчитался: опускаем
   композер сами, чтобы он не прыгнул вниз в конце анимации */
function startKbClose() {
  if (!kbVisible || kbClosing) return;
  if (stickerRevealH || stickerAnim || !stickerPanel.hidden) return;
  const lift = Math.max(0, fullViewportH - appViewportH());
  if (lift < 60) return;
  kbClosing = true;
  kbCloseFrom = kbLift || lift;
  kbCloseStart = performance.now();
  cancelAnimationFrame(kbCloseRaf);
  const tick = (now) => {
    if (!kbClosing) return;
    const p = Math.min(1, (now - kbCloseStart) / KB_CLOSE_MS);
    const ease = 1 - Math.pow(1 - p, 3);
    const real = Math.max(0, fullViewportH - appViewportH());
    const next = Math.min(kbCloseFrom * (1 - ease), real);
    setKbLift(next);
    if (p >= 1 || next <= 0.5) { finishKbClose(); return; }
    kbCloseRaf = requestAnimationFrame(tick);
  };
  kbCloseRaf = requestAnimationFrame(tick);
  clearTimeout(kbCloseTimer);
  kbCloseTimer = setTimeout(finishKbClose, 900);
}

function finishKbClose() {
  if (!kbClosing) return;
  kbClosing = false;
  cancelAnimationFrame(kbCloseRaf);
  clearTimeout(kbCloseTimer);
  const h = appViewportH();
  if (isTextFieldFocused() && fullViewportH - h > 100) setKbLift(fullViewportH - h);
  else setKbLift(0);
}

function updateKbLift(height, focused) {
  if (stickerRevealH || stickerAnim || !stickerPanel.hidden) {
    if (kbLift) setKbLift(0);
    return;
  }
  if (kbClosing) return;
  let lift = 0;
  if (focused || kbVisible) {
    lift = Math.max(0, fullViewportH - height);
    if (lift < 40) lift = 0;
  }
  setKbLift(lift);
}

let lastAppTop = -1;
let lastAppH = -1;
let lastChatH = -1;
function syncViewportBox() {
  const vv = window.visualViewport;
  /* при сильном зуме не сжимаем интерфейс — даём браузеру приблизить страницу */
  if (vv && vv.scale > 1.01) return;
  const root = document.documentElement;
  /* Firefox на Android меняет высоту видимой области при скролле
     (прячется/показывается адресная строка), а 100dvh в некоторых
     сборках оставляет под ней зазор. Поэтому и в full-режиме держим
     каркас по visualViewport, а не по layout viewport. */
  const top = vv ? Math.round(vv.offsetTop) : 0;
  const height = vv ? Math.round(vv.height) : window.innerHeight;
  const stamp = `${top}:${height}`;
  if (root.dataset.viewport === stamp) return;
  root.dataset.viewport = stamp;

  /* высота окна без клавиатуры: пока клавиатура открыта, текущей высоте
     доверять нельзя. После её закрытия (даже если поле осталось в
     фокусе) высота снова становится полной — обновляем ориентир. */
  const focused = isTextFieldFocused();
  if (!fullViewportH) fullViewportH = height;
  if (!kbVisible && !stickerAnim && !stickerRevealH
      && (!focused || height >= fullViewportH - 40)) {
    fullViewportH = height;
  }

  if (focused && fullViewportH - height > 100) {
    /* клавиатура открыта: верх = текущая видимая высота */
    kbVisible = true;
    kbTopY = height;
    kbSize = fullViewportH - height;
    clearTimeout(kbStoreTimer);
    kbStoreTimer = setTimeout(() => {
      if (!kbVisible || Math.abs(kbSize - kbStored) < 4) return;
      kbStored = kbSize;
      try { localStorage.setItem('papuz-kb-height', String(kbStored)); } catch {}
    }, 160);
  } else if (height >= fullViewportH - 40) {
    kbVisible = false;
  }

  if (top !== lastAppTop) {
    lastAppTop = top;
    root.style.setProperty('--app-top', top + 'px');
  }
  const appH = stickerRevealH ? Math.max(height, stickerRevealH) : height;
  if (appH !== lastAppH) {
    lastAppH = appH;
    root.style.setProperty('--app-h', appH + 'px');
  }
  if (fullViewportH !== lastChatH) {
    lastChatH = fullViewportH;
    root.style.setProperty('--chat-h', fullViewportH + 'px');
  }
  updateKbLift(height, focused);

  /* клавиатура уезжает/приезжает — тянем за ней панель стикеров */
  if (stickerAnim) applyStickerSwap();
  else if (stickerRevealH && height >= stickerRevealH - 1) releaseStickerReveal();
}
let viewportRaf = 0;
function queueViewportSync() {
  if (viewportRaf) return;
  viewportRaf = requestAnimationFrame(() => {
    viewportRaf = 0;
    syncViewportBox();
  });
}
syncViewportBox();
window.addEventListener('resize', queueViewportSync);
window.addEventListener('orientationchange', () => setTimeout(syncViewportBox, 250));
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', queueViewportSync);
  window.visualViewport.addEventListener('scroll', queueViewportSync);
}
$('#msg-input').addEventListener('blur', () => {
  if (kbVisible) startKbClose();
});
$('#msg-input').addEventListener('focus', cancelKbClose);

/* --------------------------------------------------------------- старт */

(async function boot() {
  let cacheShown = false;
  const nick = routeNick();
  const packRef = packRouteRef();
  const cached = !nick ? initialBootCache : null;
  const privEarly = cached?.uid ? loadPriv(cached.uid).catch(() => null) : null;

  try {
    let settled = false;
    if (cached && cached.user?.id) {
      state.me = cached.user;
      state.stats = cached.stats;
      state.storage = cached.storage;
      if (cached.prefs) applyAccountPrefs(cached.prefs, { syncIfEmpty: false });
      if (cached.snow) applySnowData(cached.snow);
      if (Array.isArray(cached.chats)) {
        state.chats = cached.chats;
        for (const c of cached.chats) if (c.peer) state.peers.set(c.id, c.peer);
      }
      if (cached.notifications) applyNotificationsData(cached.notifications);
      if (cached.stickers?.packs) stickerPacksApply(cached.stickers.packs);
      cacheShown = true;
      showApp({ fromCache: true });
      privEarly?.then((priv) => {
        if (settled || !priv) return;
        state.priv = priv;
        decryptPreviews();
      }).catch(() => {});
    }

    const data = await initialBootFetch;
    settled = true;
    if (!data) throw new Error('boot failed');

    if (data.snow) applySnowData(data.snow);
    else applySnow();

    if (!data.user) {
      clearBootCache();
      if (cacheShown) resetClientState();
      if (nick && await openRoute(nick)) return;
      showAuth();
      if (packRef) startPackAuth(packRef);
      if (data.announce) showAnnounceData(data.announce);
      return;
    }

    if (cacheShown && cached?.uid && cached.uid !== data.user.id) resetClientState();
    state.me = data.user;
    state.stats = data.stats;
    state.storage = data.storage;
    if (data.prefs) applyAccountPrefs(data.prefs, { syncIfEmpty: true });

    if (!state.priv || cached?.uid !== data.user.id) {
      state.priv = (privEarly && cached?.uid === data.user.id)
        ? await privEarly
        : await loadPriv(data.user.id);
    }

    if (!state.priv) {
      clearBootCache();
      if (cacheShown) resetClientState();
      showAuth();
      $('#f-username').value = data.user.username;
      const err = $('#auth-error');
      err.textContent = 'Ключи шифрования не найдены на этом устройстве — войди заново';
      err.classList.add('show');
      if (packRef) startPackAuth(packRef);
      if (data.announce) showAnnounceData(data.announce);
      return;
    }

    if (!cacheShown) {
      showApp({ bootData: data });
    } else {
      fillProfile();
      if (data.notifications) {
        applyNotificationsData(data.notifications);
        scheduleNotifyNudge();
      }
      if (Array.isArray(data.chats)) applyChatsData(data.chats);
      if (data.stickers?.packs) applyStickersData(data.stickers.packs);
      if (data.activeChatId && Array.isArray(data.activeMessages)) {
        const cid = Number(data.activeChatId);
        const merged = mergeMessages(cid, data.activeMessages);
        state.messages.set(cid, merged);
        Promise.all(merged.map((m) => plainOf(cid, m))).catch(() => {});
      }
      prefetchTopChats();
      connectWs();
      connectCallWs();
    }

    writeBootCache(data);

    if (packRef) openPackRoute(packRef);

    if (nick) {
      if (!(await openRoute(nick)) && data.announce) showAnnounceData(data.announce);
    } else if (data.announce) {
      showAnnounceData(data.announce);
    }
  } catch {
    clearBootCache();
    if (cacheShown) resetClientState();
    if (nick && await openRoute(nick)) return;
    showAuth();
    if (packRef) startPackAuth(packRef);
    loadSnow();
    loadAnnounce();
  }
})();
/* ------------------------------------------------ стекло композера
   Настоящий backdrop-filter в Android WebView рвёт прокручиваемую
   ленту, поэтому размытие рисуем сами: под кнопками лежит копия
   сообщений у нижнего края, размытая обычным filter:blur(). Копию
   двигаем вместе со скроллом через transform, а форму кнопок и меню
   задаёт маска. В копию берём только сообщения у полосы композера и заранее
   запоминаем их высоты, чтобы прокрутка не вызывала пересчёт ленты. */
(() => {
  /* в clone-режиме вместо клонирования DOM-узлов и живого CSS filter:blur()
     рисуем размытый слой пузырей на 1/6-масштабный canvas в одном rAF:
     0 DOM-клонов и 0 композиторных blur-слоёв на каждом кадре скролла */
  if ((document.documentElement.dataset.glass || 'clone') !== 'clone') return;
  const strip = $('#glass-strip');
  const shift = $('#glass-shift');
  const wall = $('#glass-wall');
  const list = $('#messages');
  const body = $('#chat-body');
  const composer = $('#composer');
  const attachMenu = $('#attach-menu');
  if (!strip || !shift || !wall || !list || !body || !composer) return;

  const pills = [$('#btn-attach'), $('#composer .c-field'), $('#btn-send')].filter(Boolean);
  const SCALE = 1 / 2.5;
  const BLEED_CSS = 36;
  const BLEED_PX = Math.round(BLEED_CSS * SCALE);
  const PROXY_MAX = 48;

  const canvas = document.createElement('canvas');
  canvas.className = 'glass-canvas';
  shift.replaceChildren(canvas);
  const outCtx = canvas.getContext('2d');
  const bandSrcCanvas = document.createElement('canvas');
  const bandSrcCtx = bandSrcCanvas.getContext('2d');
  const bandCanvas = document.createElement('canvas');
  const bandCtx = bandCanvas.getContext('2d');
  const imgProxyMap = new WeakMap();
  const imgDecoding = new WeakSet();
  const imgRedraw = new WeakSet();

  let maskUrl = '';
  let layoutRaf = 0;
  let layoutTimer = 0;
  let drawRaf = 0;
  let dirtyBoxes = true;
  let dirtyDraw = true;
  let bandValid = false;
  let bandTop = 0;
  let bandBottom = 0;
  let bandCssSpan = 640;
  let bandPxH = 0;
  let bandW = 0;
  let msgBoxes = [];
  let lastDrawTop = -1;
  let lastShiftOn = false;

  let stripW = 0;
  let stripH = 0;
  let sw = 0;
  let sh = 0;
  let offsetX = 0;
  let relTop = 0;
  let lastWallBox = '';
  let lastMaskKey = '';

  function buildImgProxy(img, src, nw, nh) {
    const sc = PROXY_MAX / Math.max(nw, nh);
    const pw = Math.max(8, Math.round(nw * sc));
    const ph = Math.max(8, Math.round(nh * sc));
    const cv = document.createElement('canvas');
    cv.width = pw;
    cv.height = ph;
    const ctx = cv.getContext('2d');
    if (!ctx) {
      cv.width = cv.height = 0;
      return null;
    }
    try {
      ctx.drawImage(img, 0, 0, pw, ph);
      imgProxyMap.set(img, { src, w: nw, h: nh, cv });
      return cv;
    } catch {
      cv.width = cv.height = 0;
      return null;
    }
  }

  function imgProxy(img, redrawOnDecode = true) {
    if (!img || !img.complete || img.naturalWidth <= 0) return null;
    const nw = img.naturalWidth;
    const nh = img.naturalHeight;
    if (nw <= PROXY_MAX && nh <= PROXY_MAX) return img;
    const src = img.currentSrc || img.src;
    const cached = imgProxyMap.get(img);
    if (cached && cached.src === src && cached.w === nw && cached.h === nh) return cached.cv;
    if (typeof img.decode === 'function') {
      if (redrawOnDecode) imgRedraw.add(img);
      if (!imgDecoding.has(img)) {
        imgDecoding.add(img);
        img.decode().then(() => {
          if (buildImgProxy(img, src, nw, nh) && imgRedraw.has(img)) {
            bandValid = false;
            dirtyDraw = true;
            queueDraw();
          }
        }).catch(() => {}).finally(() => {
          imgDecoding.delete(img);
          imgRedraw.delete(img);
        });
      }
      return null;
    }
    return buildImgProxy(img, src, nw, nh) || img;
  }

  const palette = {
    mine: '#175746',
    them: 'rgba(255,255,255,0.06)',
    day: 'rgba(0,0,0,0.3)',
    sys: 'rgba(0,0,0,0.28)',
  };

  function pickColor(val, fallback) {
    if (!val) return fallback;
    const m = val.match(/rgba?\([^)]+\)|#[0-9a-fA-F]{3,8}/g);
    return m?.length ? m[m.length >> 1] : fallback;
  }

  function readColors() {
    const cs = getComputedStyle(document.documentElement);
    const hasWall = Boolean(document.documentElement.dataset.wallpaper);
    palette.mine = pickColor(cs.getPropertyValue('--mine-bg'), palette.mine);
    palette.them = pickColor(cs.getPropertyValue(hasWall ? '--them-solid' : '--them-bg'), palette.them);
    palette.day = pickColor(cs.getPropertyValue(hasWall ? '--day-solid' : '--day-bg'), palette.day);
    palette.sys = pickColor(cs.getPropertyValue(hasWall ? '--system-solid' : '--system-bg'), palette.sys);
  }

  function maskFor(rect, menuRect) {
    const parts = [];
    for (const el of pills) {
      if (!el || el.hidden || !el.getClientRects().length) continue;
      const b = el.getBoundingClientRect();
      if (b.width < 2 || b.height < 2) continue;
      const r = Math.min(b.width, b.height) / 2;
      parts.push(
        `<rect x="${(b.left - rect.left).toFixed(1)}" y="${(b.top - rect.top).toFixed(1)}"` +
        ` width="${b.width.toFixed(1)}" height="${b.height.toFixed(1)}"` +
        ` rx="${r.toFixed(1)}" ry="${r.toFixed(1)}" fill="#fff"/>`,
      );
    }
    if (menuRect) {
      const x = menuRect.left - rect.left;
      const y = menuRect.top - rect.top;
      const w = menuRect.width;
      const h = menuRect.height;
      const r = Math.min(18, w / 2, h / 2);
      parts.push(
        `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}"` +
        ` width="${w.toFixed(1)}" height="${h.toFixed(1)}"` +
        ` rx="${r.toFixed(1)}" ry="${r.toFixed(1)}" fill="#fff"/>`,
      );
      const tx = x + 21;
      const ty = y + h + 6;
      parts.push(
        `<rect x="${(tx - 4).toFixed(1)}" y="${(ty - 4).toFixed(1)}"` +
        ` width="8" height="8" rx="1.8" ry="1.8" fill="#fff"` +
        ` transform="rotate(45 ${tx.toFixed(1)} ${ty.toFixed(1)})"/>`,
      );
    }
    if (!parts.length) return false;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${rect.width}" height="${rect.height}">${parts.join('')}</svg>`;
    const url = `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
    if (url !== maskUrl) {
      strip.style.webkitMaskImage = url;
      strip.style.maskImage = url;
      maskUrl = url;
    }
    return true;
  }

  function measureBoxes() {
    dirtyBoxes = false;
    const items = [];
    const first = list.firstElementChild;
    const fast = first && first.offsetParent === list;
    let x0 = 0;
    let y0 = 0;
    if (!fast) {
      const lr = list.getBoundingClientRect();
      x0 = lr.left;
      y0 = lr.top - list.scrollTop;
    }
    for (const el of list.children) {
      const cl = el.classList;
      let kind = 'them';
      if (cl.contains('mine')) kind = 'mine';
      else if (cl.contains('msg-day')) kind = 'day';
      else if (cl.contains('msg-system')) kind = 'sys';
      const sticker = cl.contains('sticker-msg');
      const img = cl.contains('has-media') || sticker ? el.querySelector('img') : null;
      if (fast) {
        const top = el.offsetTop;
        const h = el.offsetHeight;
        items.push({ top, bottom: top + h, left: el.offsetLeft, width: el.offsetWidth, height: h, kind, sticker, img });
      } else {
        const b = el.getBoundingClientRect();
        items.push({ top: b.top - y0, bottom: b.bottom - y0, left: b.left - x0, width: b.width, height: b.height, kind, sticker, img });
      }
    }
    msgBoxes = items;
    let warmed = 0;
    for (let i = items.length - 1; i >= 0 && warmed < 4; i--) {
      const im = items[i].img;
      if (im && im.complete && im.naturalWidth > PROXY_MAX && !imgProxyMap.has(im)) {
        imgProxy(im, false);
        warmed++;
      }
    }
  }

  function findFirstBox(from) {
    let lo = 0;
    let hi = msgBoxes.length - 1;
    let first = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (msgBoxes[mid].bottom >= from) {
        first = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    return first;
  }

  function rebuildBand(viewTop) {
    bandCssSpan = Math.max(1280, Math.ceil(stripH * 2.5));
    const minTop = Math.floor(viewTop);
    bandTop = Math.min(minTop, Math.max(0, Math.floor(viewTop - (bandCssSpan - stripH) * 0.5)));
    bandBottom = bandTop + bandCssSpan;
    const needH = Math.ceil(bandCssSpan * SCALE) + BLEED_PX * 2;
    if (bandW !== sw || bandPxH !== needH) {
      bandW = sw;
      bandPxH = needH;
      bandSrcCanvas.width = sw;
      bandSrcCanvas.height = needH;
      bandCanvas.width = sw;
      bandCanvas.height = needH;
    }
    bandSrcCtx.clearRect(0, 0, sw, needH);
    const bFrom = bandTop - BLEED_CSS;
    const bTo = bandBottom + BLEED_CSS;
    const first = findFirstBox(bFrom);
    let drewAny = false;
    if (first >= 0) {
      for (let i = first; i < msgBoxes.length; i++) {
        const b = msgBoxes[i];
        if (b.top > bTo) break;
        const rx = (offsetX + b.left) * SCALE;
        const ry = (b.top - bandTop) * SCALE + BLEED_PX;
        const rw = b.width * SCALE;
        const rh = b.height * SCALE;
        if (rw < 0.5 || rh < 0.5) continue;
        if (!b.sticker) {
          bandSrcCtx.fillStyle = palette[b.kind] || palette.them;
          bandSrcCtx.fillRect(rx, ry, rw, rh);
          drewAny = true;
        }
        const srcImg = imgProxy(b.img);
        if (srcImg) {
          try {
            bandSrcCtx.drawImage(srcImg, rx, ry, rw, rh);
            drewAny = true;
          } catch {}
        }
      }
    }
    bandCtx.clearRect(0, 0, sw, needH);
    if (drewAny) {
      if ('filter' in bandCtx) bandCtx.filter = 'blur(5px) saturate(1.45)';
      bandCtx.drawImage(bandSrcCanvas, 0, 0);
      if ('filter' in bandCtx) bandCtx.filter = 'none';
    }
    bandValid = true;
  }

  function drawGlass() {
    drawRaf = 0;
    if (body.hidden || composer.hidden || strip.hidden || stripW < 2 || stripH < 2 || !outCtx || !bandSrcCtx || !bandCtx) return;
    if (dirtyBoxes) {
      measureBoxes();
      bandValid = false;
    }
    const s = list.scrollTop;
    if (!dirtyDraw && s === lastDrawTop && bandValid) return;
    dirtyDraw = false;
    lastDrawTop = s;

    const viewTop = s + relTop;
    const viewBottom = viewTop + stripH;
    const from = viewTop - BLEED_CSS;
    const to = viewBottom + BLEED_CSS;
    const first = findFirstBox(from);

    let hasVis = false;
    if (first >= 0) {
      for (let i = first; i < msgBoxes.length; i++) {
        const b = msgBoxes[i];
        if (b.top > to) break;
        if (b.width * SCALE < 0.5 || b.height * SCALE < 0.5) continue;
        if (!b.sticker || (b.img && b.img.complete && b.img.naturalWidth > 0)) {
          hasVis = true;
          break;
        }
      }
    }

    if (!hasVis) {
      if (lastShiftOn) {
        shift.classList.remove('on');
        lastShiftOn = false;
      }
      outCtx.clearRect(0, 0, sw, sh);
      return;
    }

    if (!bandValid || viewTop < bandTop || viewBottom > bandBottom) {
      rebuildBand(viewTop);
    }

    const srcY = (viewTop - bandTop) * SCALE + BLEED_PX;
    outCtx.clearRect(0, 0, sw, sh);
    outCtx.drawImage(bandCanvas, 0, srcY, sw, sh, 0, 0, sw, sh);
    if (!lastShiftOn) {
      shift.classList.add('on');
      lastShiftOn = true;
    }
  }

  function queueDraw() {
    if (drawRaf || body.hidden || composer.hidden) return;
    drawRaf = requestAnimationFrame(drawGlass);
  }

  const chatScrollEl = document.querySelector('.chat-scroll');

  function layout() {
    layoutTimer = 0;
    const show = !body.hidden && !composer.hidden;
    if (strip.hidden !== !show) strip.hidden = !show;
    if (!show) {
      if (strip.style.height) strip.style.height = '';
      if (lastShiftOn) {
        shift.classList.remove('on');
        lastShiftOn = false;
      }
      stripW = 0;
      stripH = 0;
      lastMaskKey = '';
      return;
    }

    const baseRect = strip.getBoundingClientRect();
    const menuVisible = !!(attachMenu && !attachMenu.hidden && attachMenu.getClientRects().length);
    let menuRect = null;
    if (menuVisible) {
      const mb = attachMenu.getBoundingClientRect();
      if (mb.width > 2 && mb.height > 2) menuRect = mb;
    }
    const targetHNum = menuRect ? Math.ceil(baseRect.bottom - menuRect.top + 2) : 0;
    const targetH = targetHNum ? `${targetHNum}px` : '';
    const rect = menuRect
      ? { left: baseRect.left, right: baseRect.right, bottom: baseRect.bottom, width: baseRect.width, top: baseRect.bottom - targetHNum, height: targetHNum }
      : (strip.style.height ? null : baseRect);

    const listRect = list.getBoundingClientRect();
    const chatRect = chatScrollEl ? chatScrollEl.getBoundingClientRect() : null;
    if (strip.style.height !== targetH) strip.style.height = targetH;
    const effRect = rect || strip.getBoundingClientRect();
    if (effRect.width < 2 || effRect.height < 2) return;
    const maskKey = menuRect
      ? `m|${effRect.width.toFixed(1)}|${effRect.height.toFixed(1)}|${menuRect.top.toFixed(1)}|${menuRect.height.toFixed(1)}`
      : `s|${effRect.left.toFixed(1)}|${effRect.top.toFixed(1)}|${effRect.width.toFixed(1)}|${effRect.height.toFixed(1)}`;
    if (maskKey !== lastMaskKey) {
      lastMaskKey = maskKey;
      if (!maskFor(effRect, menuRect)) {
        strip.hidden = true;
        return;
      }
    }
    if (!chatRect || listRect.height < 2) return;

    if (document.documentElement.dataset.wallpaper) {
      const wl = Math.round(chatRect.left - effRect.left);
      const wt = Math.round(chatRect.top - effRect.top);
      const ww = Math.round(chatRect.width);
      const wh = Math.round(chatRect.height);
      const wStamp = `${wl}:${wt}:${ww}:${wh}`;
      if (wStamp !== lastWallBox) {
        lastWallBox = wStamp;
        wall.style.left = wl + 'px';
        wall.style.top = wt + 'px';
        wall.style.width = ww + 'px';
        wall.style.height = wh + 'px';
      }
    }

    stripW = effRect.width;
    stripH = effRect.height;
    offsetX = listRect.left - effRect.left;
    relTop = effRect.top - listRect.top;

    const nextSw = Math.max(48, Math.round(stripW * SCALE));
    const nextSh = Math.max(12, Math.round(stripH * SCALE));
    if (nextSw !== sw || nextSh !== sh) {
      sw = nextSw;
      sh = nextSh;
      canvas.width = sw;
      canvas.height = sh;
      bandValid = false;
    }
    dirtyDraw = true;
    drawGlass();
  }

  function scheduleLayout(ms = 0) {
    if (body.hidden && !strip.hidden) {
      strip.hidden = true;
      stripW = 0;
      stripH = 0;
      return;
    }
    if (body.hidden) return;
    if (ms > 0) {
      clearTimeout(layoutTimer);
      layoutTimer = setTimeout(() => {
        layoutTimer = 0;
        if (!body.hidden && !layoutRaf) layoutRaf = requestAnimationFrame(() => { layoutRaf = 0; layout(); });
      }, ms);
      return;
    }
    if (!layoutRaf) layoutRaf = requestAnimationFrame(() => { layoutRaf = 0; layout(); });
  }

  readColors();
  list.addEventListener('scroll', queueDraw, { passive: true });
  list.addEventListener('load', (e) => {
    if (e.target?.tagName === 'IMG') {
      dirtyBoxes = true;
      dirtyDraw = true;
      bandValid = false;
      queueDraw();
    }
  }, true);

  new MutationObserver(() => {
    dirtyBoxes = true;
    dirtyDraw = true;
    bandValid = false;
    if (!body.hidden) queueDraw();
  }).observe(list, { childList: true });

  new MutationObserver(() => scheduleLayout(0)).observe(body, { attributes: true, attributeFilter: ['hidden'] });
  new MutationObserver(() => scheduleLayout(0)).observe(composer, { attributes: true, attributeFilter: ['hidden'] });
  if (attachMenu) {
    new MutationObserver(layout).observe(attachMenu, { attributes: true, attributeFilter: ['hidden'] });
    new ResizeObserver(layout).observe(attachMenu);
  }
  new MutationObserver(() => {
    readColors();
    dirtyDraw = true;
    bandValid = false;
    scheduleLayout(20);
  }).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme', 'data-wallpaper', 'data-wall-tone'],
  });

  const roList = new ResizeObserver(() => {
    if (body.hidden) return;
    dirtyBoxes = true;
    dirtyDraw = true;
    bandValid = false;
    scheduleLayout(20);
  });
  roList.observe(list);
  const roComp = new ResizeObserver(() => { if (!body.hidden) scheduleLayout(0); });
  roComp.observe(composer);
  window.addEventListener('resize', () => {
    if (body.hidden) return;
    dirtyBoxes = true;
    dirtyDraw = true;
    bandValid = false;
    scheduleLayout(60);
  }, { passive: true });

  scheduleLayout(120);
})();

/* full/safari используют статичный градиент без перерисовки на каждом кадре скролла */
