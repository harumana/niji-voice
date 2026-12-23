/**
 * NIJI VOICE — app shell, views and wiring.
 */
import { Drive, SharedMeta, PrivateNotes, NeedsAuth, META_NAME, PRIVATE_META_NAME, FOLDER_MIME, isAudio, isImage, coverUrlOf, safeUrl, safeImgUrl } from './drive.js';

/** 화면 아래에 표시하는 빌드 번호 — 배포할 때마다 올린다 */
const APP_VERSION = 'v1.2';
const APP_BUILD = 215;
import { parseId3 } from './id3.js';
import { Player, fmtTime } from './player.js';
import * as db from './db.js';

/* ─────────────────────────── helpers ─────────────────────────── */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const SETTINGS_KEY = 'niji.settings';
const PERSONAL_KEY = 'niji.personal';
/** 정렬 이름 — 정렬 시트와 목록 머리에 같이 쓴다 */
const SORT_LABELS = { recent: '최신순', name: '이름순', history: '최근 들은 순', frequent: '자주 들은 순' };

function toast(msg, { err = false, ms = 2400 } = {}) {
  const host = $('#toasts');
  const el = document.createElement('div');
  el.className = 'toast' + (err ? ' err' : '');
  el.textContent = msg;
  host.appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .2s'; }, ms);
  setTimeout(() => el.remove(), ms + 260);
}

function fmtBytes(n) {
  if (!n) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const sameYear = d.getFullYear() === now.getFullYear();
  const p = (v) => String(v).padStart(2, '0');
  return `${sameYear ? '' : d.getFullYear() + '. '}${p(d.getMonth() + 1)}. ${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function displayName(name) {
  return String(name || '').replace(/\.[a-z0-9]{2,5}$/i, '');
}

/* ── auto tags from folder path / file name / ID3 album ── */
function cleanSeriesName(text, { liverShort = '', liver = '' } = {}) {
  let s = String(text || '').trim();
  if (!s) return '';
  s = s.replace(/\.[a-z0-9]{2,5}$/i, '');
  s = s.replace(/^\s*\d{1,4}[_.\-\s]+/, '');
  s = s.replace(/^(19|20)\d{2}[_.\-\s]*/, '');
  s = s.replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();
  s = s.replace(/ex[\s_-]*another/gi, ' ').replace(/\bex\b/gi, ' ');
  if (liver) s = s.split(liver).join(' ');
  if (liverShort) s = s.split(liverShort).join(' ');
  s = s.replace(/\s+/g, ' ').replace(/^[\s\-_.·]+|[\s\-_.·]+$/g, '').trim();
  if (!s) return '';
  if (/^(ex|another|ex another|ボイス|voice|전체)$/i.test(s)) return '';
  return s;
}

const autoTagCache = new Map();

/** stable key for "same series" cover sharing (path/name only, no ID3) */
function exVariantOf(...sources) {
  for (const s of sources) {
    if (!s) continue;
    if (/ex[\s_\-]*another/i.test(s)) return 'EX Another';
    if (/(^|[^a-z0-9])ex([^a-z0-9]|$)/i.test(s)) return 'EX';
  }
  return '';
}

const normTxt = (v) => String(v || '').toLowerCase().replace(/[_\-.\s()\[\]]/g, '');

/** Human title: ID3 title first, else a cleaned file name; "라이버 - 시리즈 (EX)" when both are known. */
function displayTitleOf(f, { short = false } = {}) {
  if (!f) return '';
  const p = parsedCache.get(f.id);
  const id3 = (p?.title || '').trim();
  const fileBase = displayName(f.name || '');
  const src = id3 || fileBase;
  const liverShort = (f.liver || '').replace(/\s*\([^)]*\)\s*$/, '');
  const series = seriesNameOf(f);
  const ex = exVariantOf(id3, fileBase);

  const partMatch = fileBase.match(/(track|scene|episode|ep|vol)\s*\.?\s*(\d+)/i);
  let part = '';
  if (partMatch) {
    const kind = partMatch[1].toLowerCase();
    part = `${kind === 'episode' ? 'ep' : kind} ${partMatch[2]}`;
  }

  if (series && normTxt(src).includes(normTxt(series))) {
    const base = (liverShort && !short) ? `${liverShort} - ${series}` : series;
    const liverCore = liverShort.replace(/\s+/g, '');
    const liverRe = liverCore
      ? new RegExp(liverCore.split('').map((ch) => ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*'), 'gi')
      : null;
    let rest = src;
    if (liverRe) rest = rest.replace(liverRe, ' ');
    const hadSeries = rest.indexOf(series) >= 0;
    if (hadSeries) rest = rest.split(series).join(' ');
    rest = rest
      .replace(/ex[\s_-]*another/gi, ' ')
      .replace(/(^|[^a-z0-9])ex([^a-z0-9]|$)/gi, ' ')
      .replace(/[()\[\]]/g, ' ')
      .replace(/[_.]/g, ' ')
      .replace(/^[\s\u2014\u2013\-·:]+/, '')
      .replace(/^\s*\d{1,3}[\s._-]+/, '')
      .replace(/^[\s\u2014\u2013\-·:]+/, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (/^\d{1,3}$/.test(rest)) rest = '';
    if (!hadSeries) rest = part;
    const bits = [];
    if (rest) bits.push(rest);
    if (ex) bits.push(ex);
    return bits.length ? `${base} (${bits.join(', ')})` : base;
  }

  let s = src
    .replace(/^\s*track\s*\d+\s*[_.\-\s]*/i, '')
    .replace(/^\s*\d{1,3}\s*[_.\-\s]+/, '')
    .replace(/[()]\s*(ex|ex another)\s*[()]/gi, ' ')
    .replace(/_+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (liverShort) s = s.split(liverShort).join(' ').replace(/\s+/g, ' ').trim();
  s = s.replace(/^(19|20)\d{2}\s*/, '').replace(/\s+/g, ' ').trim();
  if (!s) s = src;
  return ex ? `${s} (${ex})` : s;
}

/**
 * 트랙 번호 — 파일명이나 ID3 제목 앞에 붙은 01·1_ 같은 숫자를 그대로 읽는다.
 * 같은 시리즈 안에서 그 숫자가 없으면 순서로 채워 넣는다.
 */
function trackNoOf(f) {
  if (!f) return '';
  const p = parsedCache.get(f.id);
  const trkRaw = String(p?.track || f.track || '').trim();
  const trkM = trkRaw.match(/^(\d{1,3})(?:\/\d+)?$/);
  if (trkM) return trkM[1].padStart(2, '0');
  const sources = [displayName(f.name || ''), (p?.title || '').trim()];
  for (const src of sources) {
    const m = String(src || '').match(/^\s*(?:track\s*\.?\s*)?(\d{1,3})(?![\d])\s*(?:[_\-.\s)\]])/i);
    if (m) return m[1].padStart(2, '0');
  }
  const m2 = String(sources[0] || '').match(/(?:track|tr|no)\.?\s*(\d{1,3})/i);
  if (m2) return m2[1].padStart(2, '0');
  return '';
}

function trackVariantRank(f) {
  const s = `${f?.name || ''} ${parsedCache.get(f?.id)?.title || ''}`;
  if (/another/i.test(s)) return 3;
  if (/(?:^|[\s_\-(])EX(?:$|[\s_\-)])/i.test(s)) return 2;
  return 1;
}

/** 시리즈 안에서의 순번까지 붙인 목록 — 전체 리스트에서 몇 번째인지 알 수 있게 */
function withTrackNos(files) {
  const groups = new Map();
  for (const f of files) {
    const key = seriesKeyOf(f) || f.id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(f);
  }
  const out = new Map();
  for (const list of groups.values()) {
    const ordered = list.slice().sort((a, b) => {
      const na = trackNoOf(a), nb = trackNoOf(b);
      if (na && nb && na !== nb) return Number(na) - Number(nb);
      const ra = trackVariantRank(a), rb = trackVariantRank(b);
      if (ra !== rb) return ra - rb;
      return displayName(a.name || '').localeCompare(displayName(b.name || ''), 'ko', { numeric: true });
    });
    ordered.forEach((f, i) => {
      const own = trackNoOf(f);
      out.set(f.id, own || String(i + 1).padStart(2, '0'));
    });
  }
  return out;
}

const trackNoCache = new Map();

function trackNoFor(f) {
  if (trackNoCache.has(f.id)) return trackNoCache.get(f.id);
  return trackNoOf(f);
}

function rebuildTrackNos(files) {
  trackNoCache.clear();
  for (const [id, n] of withTrackNos(files)) trackNoCache.set(id, n);
}

function seriesKeyOf(f) {
  if (!f) return '';
  const liverShort = (f.liver || '').replace(/\s*\([^)]*\)\s*$/, '');
  const opts = { liverShort, liver: f.liver || '' };
  const sources = [...(f.path || []).slice(1).reverse(), displayName(f.name || '')];
  let name = '';
  for (const source of sources) {
    const n = cleanSeriesName(source, opts);
    if (n && n !== liverShort && n !== f.year) { name = n; break; }
  }
  return `${f.liver || ''}|${f.year || ''}|${name || displayName(f.name)}`;
}

/* ── 폴더 커버 이미지 id 지도 — 한 번 찾으면 저장해 두고, 다음 실행부터는 조회 없이 바로 쓴다 ── */
let folderCoverMap = null;
const folderCoverMapKey = () => `niji.covermap.${settings.rootId || 'default'}`;
function coverMap() {
  if (!folderCoverMap) folderCoverMap = new Map(Object.entries(loadJSON(folderCoverMapKey(), {})));
  return folderCoverMap;
}
const folderCoverMissKey = () => `niji.covermiss.v2.${settings.rootId || 'default'}`;
let folderCoverMiss = null;
function coverMiss() {
  if (!folderCoverMiss) folderCoverMiss = new Set(loadJSON(folderCoverMissKey(), []));
  return folderCoverMiss;
}
function rememberFolderMiss(folderId) {
  if (!folderId) return;
  const m = coverMiss();
  if (m.has(folderId)) return;
  m.add(folderId);
  try { saveJSON(folderCoverMissKey(), [...m].slice(-4000)); } catch {}
}

function rememberFolderCover(folderId, imageId) {
  if (!folderId || !imageId) return;
  const m = coverMap();
  if (m.get(folderId) === imageId) return;
  m.set(folderId, imageId);
  try { saveJSON(folderCoverMapKey(), Object.fromEntries(m)); } catch {}
}

/* series-level cover cache: one fetch per series, shared by its tracks */
const seriesCover = new Map();      // seriesKey -> { thumb, full }
const seriesPending = new Set();    // seriesKey being fetched

function coverInfoFor(f) {
  if (!f) return null;
  const p = parsedCache.get(f.id);
  if (p?.thumb || p?.coverUrl) {
    // p.thumb은 MP3 안에서 뽑은 data:image 썸네일, p.coverUrl은 blob: 원본이다 — 둘 다 <img src>에 넣어도 된다
    const thumb = safeImgUrl(p.thumb || p.coverUrl);
    const full = safeImgUrl(p.coverUrl || p.thumb);
    return (thumb || full) ? { thumb: thumb || full, full: full || thumb } : null;
  }
  const s = seriesCover.get(seriesKeyOf(f));
  if (s) {
    const thumb = safeImgUrl(s.thumb || s.full);
    const full = safeImgUrl(s.full || s.thumb);
    return (thumb || full) ? { thumb: thumb || full, full: full || thumb } : null;
  }
  return null;
}

function rememberSeriesCover(f, info) {
  if (!f || !info) return;
  const key = seriesKeyOf(f);
  const prev = seriesCover.get(key);
  if (!prev || (!prev.full && info.full)) seriesCover.set(key, info);
}

/** series / album name derived from album → folders → file name */
function seriesNameOf(f) {
  if (!f) return '';
  const album = parsedCache.get(f.id)?.album || '';
  const liverShort = (f.liver || '').replace(/\s*\([^)]*\)\s*$/, '');
  const opts = { liverShort, liver: f.liver || '' };
  const sources = [album, ...(f.path || []).slice(1).reverse(), displayName(f.name || '')];
  for (const source of sources) {
    const name = cleanSeriesName(source, opts);
    if (name && name !== liverShort && name !== f.year) return name;
  }
  return '';
}

function autoTagsOf(f) {
  if (!f) return [];
  const album = parsedCache.get(f.id)?.album || '';
  const key = `${album}|${f.name}|${f.liver}|${(f.path || []).join('/')}`;
  const hit = autoTagCache.get(f.id);
  if (hit && hit.key === key) return hit.tags;

  const nameBase = displayName(f.name || '');
  const tags = [];
  const series = seriesNameOf(f);
  if (series) tags.push(series);
  if (f.year) tags.push(f.year);
  if (/(^|[\s_-])ex([\s_-]|$)|ex[\s_-]*another/i.test(nameBase)) tags.push('EX');

  const out = [...new Set(tags.filter(Boolean).map((t) => t.replace(/\s+/g, ' ').trim()))];
  autoTagCache.set(f.id, { key, tags: out });
  return out;
}

/** custom tags (shared meta) + derived tags, custom first */
function tagsOf(f) {
  if (!f) return [];
  const custom = shared?.tagsOf(f.id) || [];
  const auto = autoTagsOf(f);
  if (!auto.length) return custom;
  const out = [...custom];
  for (const t of auto) if (!out.includes(t)) out.push(t);
  return out;
}

function loadJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch { return fallback; }
}

function saveJSON(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch (e) {
    // 사용자 기록(설정·즐겨찾기·재생 위치 등)이 저장되지 않았는데 조용히 넘기면 유실된다
    notifySaveFailure(e);
    return false;
  }
}

let saveFailureAt = 0;
function notifySaveFailure(error) {
  const at = Date.now();
  if (at - saveFailureAt < 10000) return;   // 토스트가 쏟아지지 않게
  saveFailureAt = at;
  try {
    toast('저장 공간이 부족해 기록을 저장하지 못했어요. 정리한 뒤 다시 시도해 주세요.', { err: true, ms: 4200 });
  } catch {}
  try { console.warn('save failed', error); } catch {}
}

const TREE_CACHE_V = 6;

/* ── offline-first cache (instant start) ── */
const treeCacheKey = (rootId) => `niji.tree.${rootId || 'default'}`;
const metaCacheKey = (rootId) => `niji.meta.${rootId || 'default'}`;

function saveTreeCache(tree) {
  if (!tree?.root?.id) return;
  try {
    localStorage.setItem(treeCacheKey(settings.rootId || tree.root.id), JSON.stringify({
      savedAt: Date.now(),
      v: TREE_CACHE_V,
      root: tree.root,
      folders: tree.folders.map((f) => ({ id: f.id, name: f.name, parentId: f.parentId, driveId: f.driveId || null })),
      // 개인 하트곡은 목록 캐시에 넣지 않는다 (personal 표시가 빠져 다음 실행에 중복으로 되살아나므로)
      files: tree.files.filter((f) => !f.personal).map((f) => ({
        id: f.id, name: f.name, size: f.size || 0,
        createdTime: f.createdTime, modifiedTime: f.modifiedTime,
        parentId: f.parentId, driveId: f.driveId || null,
        folderCover: f.folderCover || null,
        folderCoverId: f.folderCoverId || null,
      })),
    }));
  } catch {}
}

/** a cache written before folder covers existed — re-list so covers appear */
function cacheMissingCovers(data) {
  return Array.isArray(data?.files) && data.files.length > 0
    && data.files.some((f) => !Object.prototype.hasOwnProperty.call(f, 'folderCoverId'));
}

function loadTreeCache(rootId) {
  const want = rootId || settings.rootId;
  try {
    if (want) {
      const raw = localStorage.getItem(treeCacheKey(want));
      const data = raw ? JSON.parse(raw) : null;
      if (cacheMissingCovers(data) || data?.v !== TREE_CACHE_V) return null;
      return data?.root?.id && Array.isArray(data.files) ? data : null;
    }
    const best = newestCache('niji.tree.');
    if (cacheMissingCovers(best) || best?.v !== TREE_CACHE_V) return null;
    return best?.root?.id && Array.isArray(best.files) ? best : null;
  } catch { return null; }
}

function saveMetaCache(data) {
  if (!data) return;
  try {
    localStorage.setItem(metaCacheKey(settings.rootId), JSON.stringify({ savedAt: Date.now(), data: { ...data, v: TREE_CACHE_V } }));
  } catch {}
}

function loadMetaCache(rootId) {
  const want = rootId || settings.rootId;
  try {
    if (want) {
      const raw = localStorage.getItem(metaCacheKey(want));
      const parsed = raw ? JSON.parse(raw) : null;
      return parsed?.data ? parsed : null;
    }
    return newestCache('niji.meta.');
  } catch { return null; }
}

function newestCache(prefix) {
  let best = null;
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(prefix)) continue;
      let value = null;
      try { value = JSON.parse(localStorage.getItem(key)); } catch { continue; }
      if (!value) continue;
      if (!best || (value.savedAt || 0) > (best.savedAt || 0)) best = value;
    }
  } catch {}
  return best;
}

function debounce(fn, ms) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

/* ── 스크롤 인디케이터 ──
   iOS 사파리는 `::-webkit-scrollbar`를 무시해서 스크롤바가 안 보인다.
   스크롤 영역 오른쪽 끝에 얇은 막대를 직접 띄워 위치를 항상 보이게 한다. */
const scrollMarks = new WeakMap();
function bindScrollMark(el, { pad = 4, min = 26 } = {}) {
  if (!el) return null;
  const old = scrollMarks.get(el);
  if (old) return old;
  const bar = document.createElement('div');
  bar.className = 'scrollmark';
  bar.setAttribute('aria-hidden', 'true');
  document.body.appendChild(bar);
  const state = { el, bar, pad, min, raf: 0 };
  scrollMarks.set(el, state);

  const paint = () => {
    state.raf = 0;
    if (!el.isConnected) {
      bar.remove();
      scrollMarks.delete(el);
      return;
    }
    const sh = el.scrollHeight;
    const ch = el.clientHeight;
    if (sh <= ch + 4 || ch < 48 || !el.offsetParent) { bar.style.opacity = '0'; return; }
    const rect = el.getBoundingClientRect();
    if (rect.bottom < 0 || rect.top > window.innerHeight) { bar.style.opacity = '0'; return; }
    const track = ch - pad * 2;
    const h = Math.max(min, Math.round(track * (ch / sh)));
    const maxTop = Math.max(0, track - h);
    const ratio = Math.max(0, Math.min(1, el.scrollTop / Math.max(1, sh - ch)));
    bar.style.opacity = '1';
    bar.style.height = `${h}px`;
    bar.style.left = `${Math.round(rect.right - 3)}px`;
    bar.style.transform = `translate3d(0, ${Math.round(rect.top + pad + maxTop * ratio)}px, 0)`;
  };
  const queue = () => { if (!state.raf) state.raf = requestAnimationFrame(paint); };
  state.queue = queue;
  el.addEventListener('scroll', queue, { passive: true });
  window.addEventListener('resize', queue);
  // 목록이 다시 그려지면 높이가 달라진다 — 보이는 동안 가끔 다시 맞춘다
  const tick = setInterval(() => {
    if (!el.isConnected) { clearInterval(tick); bar.remove(); scrollMarks.delete(el); return; }
    queue();
  }, 500);
  queue();
  return state;
}

/* ─────────────────────────── state ─────────────────────────── */
const DEFAULT_CLIENT_ID = '913725697175-67u6qe3r7nl33hhcknfsr4n4svmdfs4g.apps.googleusercontent.com';
const isValidDriveId = (v) => /^[\w-]{10,}$/.test(String(v || '').trim());
const settings = Object.assign({ clientId: DEFAULT_CLIENT_ID, rootId: '' }, loadJSON(SETTINGS_KEY, {}));
if (!settings.clientId || settings.clientId === '933433222359-8deoeh6c8mva4sbl9bv90gunkbe600lo.apps.googleusercontent.com') {
  settings.clientId = DEFAULT_CLIENT_ID;
  saveJSON(SETTINGS_KEY, settings);
}
if (settings.rootId && !isValidDriveId(settings.rootId)) {
  settings.rootId = '';
  saveJSON(SETTINGS_KEY, settings);
}
const personal = Object.assign(
  { nickname: '게스트', nicknamesByEmail: {}, lastEmail: '', favorites: {}, playlists: [], notesSeenAt: 0, seenNoteIds: {}, lastFileId: null, lastLiver: null, positions: {}, playHistory: {}, resumePlayback: true },
  loadJSON(PERSONAL_KEY, {})
);
if (!personal.nicknamesByEmail || typeof personal.nicknamesByEmail !== 'object') personal.nicknamesByEmail = {};
if (!personal.positions || typeof personal.positions !== 'object') personal.positions = {};
if (!personal.playHistory || typeof personal.playHistory !== 'object') personal.playHistory = {};
if (typeof personal.resumePlayback !== 'boolean') personal.resumePlayback = true;

const currentUserEmail = () => String(drive?.hint || personal.lastEmail || '').trim().toLowerCase();

/* 즐겨찾기·재생목록·이어 듣기 위치·재생 기록은 기기가 아니라 구글 계정 기준 — 드라이브 개인 파일에도 함께 남긴다 */
let personalPushTimer = null;
function pushPersonalToCloud(force = false) {
  clearTimeout(personalPushTimer);
  personalPushTimer = null;
  const run = () => {
    personalPushTimer = null;
    if (!priv || !(drive?.connected || drive?.token)) return;
    try {
      priv.setPersonal({
        favorites: personal.favorites,
        favLivers: personal.favLivers || [],
        playlists: personal.playlists,
        positions: personal.positions || {},
        playHistory: personal.playHistory || {},
        resumePlayback: personal.resumePlayback !== false,
      });
    } catch {}
  };
  if (force) run();
  else personalPushTimer = setTimeout(run, 800);
}

/* 재생 기록·이어 듣기 위치는 자주 바뀌니 한 번에 묶어서 천천히 올린다 (45초) */
let slowPushTimer = null;
function scheduleSlowPush() {
  if (slowPushTimer) return;   // 이미 예약돼 있으면 그대로 — 계속 듣는 동안 다시 쓰지 않는다
  slowPushTimer = setTimeout(() => { slowPushTimer = null; pushPersonalToCloud(true); }, 45000);
}

function savePersonal(force = false) {
  saveJSON(PERSONAL_KEY, personal);
  pushPersonalToCloud(force);
}

/** 드라이브에 남아 있던 이 계정의 즐겨찾기·재생목록·이어 듣기 위치·재생 기록을 화면 상태로 가져온다 */
function applyPersonalFromCloud() {
  if (!priv) return false;
  if (personalPushTimer) return false;   // 아직 드라이브로 올리지 않은 방금의 변경이 있다
  const p = priv.personalOf?.();
  if (!p) return false;
  const hasCloud = (p.personalAt || '') || Object.keys(p.favorites || {}).length || (p.favLivers || []).length
    || (p.playlists || []).length || Object.keys(p.positions || {}).length || Object.keys(p.playHistory || {}).length;
  if (!hasCloud) {
    // 이 계정으로 처음 — 지금 기기에 있는 것을 계정 쪽으로 올려 둔다
    pushPersonalToCloud(true);
    return false;
  }
  personal.favorites = { ...(p.favorites || {}) };
  personal.favLivers = [...(p.favLivers || [])];
  personal.playlists = (p.playlists || []).map((x) => ({ ...x, fileIds: [...x.fileIds] }));
  personal.positions = { ...(p.positions || {}) };
  personal.playHistory = { ...(p.playHistory || {}) };
  personal.resumePlayback = p.resumePlayback !== false;
  saveJSON(PERSONAL_KEY, personal);
  return true;
}
let notesFilter = 'all';
const isMemoPrivate = () => localStorage.getItem('niji.memoPrivate') === '1';
const setMemoPrivate = (v) => { try { localStorage.setItem('niji.memoPrivate', v ? '1' : '0'); } catch {} };

function combinedNotesOf(fileId) {
  const p = priv.notesOf(fileId);
  const s = shared ? shared.notesOf(fileId) : [];
  return [...p, ...s].sort((a, b) => (new Date(b.createdAt).getTime() || 0) - (new Date(a.createdAt).getTime() || 0));
}

function combinedAllNotes() {
  const p = priv.allNotes();
  const s = shared ? shared.allNotes() : [];
  return [...p, ...s].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

function isMineItem(item) {
  if (!item) return false;
  if (item.isPrivate) return true;
  const me = currentUserEmail();
  if (me && item.authorEmail) return String(item.authorEmail).trim().toLowerCase() === me;
  return !!item.author && item.author === personal.nickname;
}

function displayAuthor(item) {
  const email = String(item?.authorEmail || '').trim().toLowerCase();
  return (email && shared?.profileOf?.(email)?.nickname) || item?.author || '익명';
}

function syncProfileFromGoogle() {
  const email = String(drive?.hint || '').trim().toLowerCase();
  if (!email) return;
  personal.lastEmail = email;
  const remoteNick = shared?.profileOf?.(email)?.nickname || '';
  const localNick = personal.nicknamesByEmail[email] || '';
  let chosen = remoteNick || localNick || (personal.nickname && personal.nickname !== '게스트' ? personal.nickname : '');
  if (!chosen) {
    chosen = String(drive?.displayName || email.split('@')[0] || '게스트').trim().slice(0, 20);
  }
  if (chosen && chosen !== '게스트') {
    personal.nickname = chosen;
    personal.nicknamesByEmail[email] = chosen;
    if (remoteNick !== chosen && shared?.setProfile && drive.connected) {
      shared.setProfile(email, chosen).catch(() => {});
    }
  }
  savePersonal();
  renderHeader();
}

const state = {
  mode: 'live',
  loading: false,
  rootId: null,
  files: [],
  folders: [],
  folderMap: new Map(),
  view: 'all',
  search: '',
  sort: ['name', 'history', 'frequent'].includes(personal.fileSort) ? personal.fileSort : 'recent',
  filters: { year: new Set(), liver: new Set(), tag: new Set() },
  openFilters: new Set(),
  filterBarOpen: false,
  offlineOnly: false,
  scope: 'voice',                               // 전체 화면: 'voice' 전체 보이스 / 'heart' 내 하트곡
  heart: { folderId: '', at: 0, count: 0 },     // 내 하트곡(개인 폴더) 상태
  folderMode: 'collection',
  collectionLiver: null,
  collectionAxis: 'liver',
  openTheme: null,
  openSeries: null,
  selectMode: false,
  selected: new Set(),
  folderId: null,
  openPlaylistId: null,
  lyricsQuery: '',
  indexRunning: false,
  indexCancel: false,
  liveError: '',
  fromCache: false,
  cachedAt: 0,
  syncing: false,
};

const drive = new Drive();
drive.setClientId(settings.clientId);

let shared = null;
const priv = new PrivateNotes(drive, currentUserEmail);
const parsedCache = new Map();   // fileId -> {title, artist, album, year, lyrics, coverUrl, coverType}
const offlineIds = new Set();
let player = null;

/* ─────────────────── 내 하트곡 (본인 계정 전용 개인 폴더) ───────────────────
   아카이브에서 하트를 누른 곡을 개인 드라이브의 `내 하트곡` 폴더에서만 읽어 온다.
   - 폴더 ID는 공개 레포에 적지 않고 이름으로 찾는다.
   - 본인 계정(dmgmd2369)일 때만 조회하고, 다른 계정에서는 아예 요청하지 않는다.
   - 공유 목차(_niji_voice_index.json)·공유 메모·공유 태그에는 절대 쓰지 않는다. */
const HEART_FOLDER_NAME = '내 하트곡';
const HEART_EMAILS = ['dmgmd2369@gmail.com', 'dmgmd2369@hufs-gsuite.kr'];
const isHeartAccount = () => HEART_EMAILS.includes(String(drive?.hint || personal.lastEmail || '').trim().toLowerCase());
const heartCacheKey = () => `niji.heart.${currentUserEmail() || 'none'}`;
const isHeartFile = (f) => !!f?.personal;
const heartCache = { folderId: '', at: 0, files: [] };

function readHeartCache() {
  const c = loadJSON(heartCacheKey(), null);
  if (!c || !Array.isArray(c.files)) return { folderId: '', at: 0, files: [] };
  return { folderId: c.folderId || '', at: Number(c.at) || 0, files: c.files.filter((f) => f && f.id) };
}

function heartFileOf(item, folderId) {
  return {
    id: item.id,
    name: item.name || '',
    size: Number(item.size || 0),
    createdTime: item.createdTime || '',
    modifiedTime: item.modifiedTime || '',
    parentId: folderId || item.parentId || '',
    driveId: item.driveId || null,
    folderCover: null,
    folderCoverId: null,
    personal: true,
    path: [HEART_FOLDER_NAME],
    liver: HEART_FOLDER_NAME,
    notLiver: true,
    year: '',
  };
}

/** 개인 하트곡만 목록에서 걷어내고, 받아 둔 하트곡을 뒤에 붙인다 */
function applyHeartSongs(folderId, items, at = 0) {
  const files = (items || []).filter((f) => f && f.id).map((f) => heartFileOf(f, folderId));
  const heartIds = new Set(files.map((f) => f.id));
  heartCache.folderId = folderId || '';
  heartCache.at = Number(at) || 0;
  heartCache.files = files;
  // personal 표시를 잃은 채 캐시에 남아 버린 예전 중복본까지 같은 id로 함께 걷어낸다
  state.files = state.files.filter((f) => !f.personal && !heartIds.has(f.id));
  if (files.length) state.files = [...state.files, ...files];
  state.heart = { folderId: heartCache.folderId, at: heartCache.at, count: files.length };
  if (!files.length && state.scope === 'heart') state.scope = 'voice';
  return files.length;
}

/** 캐시로 먼저 그리고, 드라이브가 붙어 있으면 개인 폴더를 다시 훑는다 */
async function loadHeartSongs({ scan = true } = {}) {
  if (!isHeartAccount()) {
    applyHeartSongs('', [], 0);
    return 0;
  }
  const cached = readHeartCache();
  applyHeartSongs(cached.folderId, cached.files, cached.at);
  if (!scan || !drive.connected) return heartCache.files.length;
  try {
    const folder = await drive.findHeartFolder(HEART_FOLDER_NAME);
    if (!folder) { applyHeartSongs('', [], 0); return 0; }
    const kids = await drive.listChildren(folder.id);
    const items = kids.filter((f) => isAudio(f)).map((f) => ({
      id: f.id,
      name: f.name,
      size: f.size,
      createdTime: f.createdTime,
      modifiedTime: f.modifiedTime,
      driveId: f.driveId || null,
    }));
    const at = Date.now();
    saveJSON(heartCacheKey(), { folderId: folder.id, at, files: items });
    return applyHeartSongs(folder.id, items, at);
  } catch (e) {
    logError('heart', e);
    return heartCache.files.length;
  }
}

/** 전체 화면 목록 위 — 전체 보이스 / 내 하트곡 전환 (하트곡이 있을 때만, 목록 머리 오른쪽에 붙는다) */
function heartScopeChips() {
  const n = state.heart.count || 0;
  if (!n) return '';
  const on = state.scope === 'heart';
  return `<span class="listhead-acts">
    <button type="button" class="mini ${on ? '' : 'has-content'}" data-act="heart-scope" data-scope="voice">전체</button>
    <button type="button" class="mini ${on ? 'has-content' : ''}" data-act="heart-scope" data-scope="heart">💗 하트곡 ${n}</button>
  </span>`;
}

/** 모아보기 맨 위 — 내 하트곡으로 바로 들어가는 줄 */
function heartHomeHTML() {
  const n = state.heart.count || 0;
  if (!n) return '';
  return `<button type="button" class="heart-home" data-act="open-heart">
    <span class="hh-ico">💗</span>
    <span class="hh-txt"><b>내 하트곡</b><i>${n}곡 · 나만 보기</i></span>
    <svg><use href="#i-chevron"/></svg>
  </button>`;
}


/* ─────────────────────────── data loading ─────────────────────────── */
function enrich(tree) {
  state.rootId = tree.root.id;
  state.folders = tree.folders;
  state.files = tree.files;
  state.folderMap = new Map(tree.folders.map((f) => [f.id, f]));
  if (!state.folderId) state.folderId = tree.root.id;

  const pathOf = (fid) => {
    const names = [];
    let cur = state.folderMap.get(fid);
    let guard = 0;
    while (cur && guard++ < 24) {
      names.unshift(cur.name);
      cur = state.folderMap.get(cur.parentId);
    }
    return names;
  };

  const cmap = coverMap();
  for (const f of state.files) {
    const path = pathOf(f.parentId);
    f.path = path;
    if (!f.folderCoverId && cmap.has(f.parentId)) f.folderCoverId = cmap.get(f.parentId);
    // 라이버 폴더가 아닌 분류 폴더(보이스 드라마·원본 백업)는 라이버로 세지 않는다
    const top = (path[0] || '').replace(/^\d{1,2}[_\s\-]+/, '').trim();
    f.liver = top || '기타';
    f.notLiver = !isLiverName(top);
    const yearFolder = [...path].reverse().find((n) => /(19|20)\d{2}/.test(n));
    const ym = yearFolder ? yearFolder.match(/(19|20)\d{2}/) : null;
    f.year = ym ? ym[0] : '';
  }
}

/** no library yet: an empty library plus the connect prompt */
/** 목록 캐시가 없어도 오프라인 저장분만으로 화면을 먼저 그린다 */
function startFromOffline() {
  state.mode = 'live';
  state.fromCache = false;
  state.cachedAt = 0;
  shared = new SharedMeta(drive, settings.rootId || '');
  shared.onError = (e) => toast(`공유 메모 저장 실패: ${e?.message || e}`, { err: true, ms: 4000 });
  showDisconnected();
}

function showDisconnected() {
  state.mode = 'live';
  state.files = [];
  state.folders = [];
  state.folderMap = new Map();
  state.folderId = null;
  state.openSeries = null;
  shared = new SharedMeta(drive, settings.rootId || '');
  renderAll();
}

async function resolveRootId() {
  const found = await drive.findFolderByName('NIJI VOICE');
  if (!found.length) throw new Error('드라이브에서 "NIJI VOICE" 폴더를 찾지 못했어요. 설정에서 폴더 ID를 직접 넣어 주세요.');
  let pick = null;
  if (found.length > 1) {
    try {
      const drives = await drive.listDrives();
      const target = drives.find((d) => /NIJISANJI/i.test(d.name || ''));
      pick = target ? found.find((f) => f.driveId === target.id) : null;
    } catch {}
  }
  pick = pick || found.find((f) => f.driveId) || found[0];
  settings.rootId = pick.id;
  saveJSON(SETTINGS_KEY, settings);
  return pick.id;
}

async function loadLive({ interactive = false, silent = false } = {}) {
  if (!settings.clientId) {
    if (!silent) toast('먼저 설정에서 OAuth Client ID를 입력해 주세요.', { err: true });
    return false;
  }
  if (!silent) { state.loading = true; renderHeader(); }
  try {
    drive.setClientId(settings.clientId);
    if (!drive.connected) {
      // keep the token request inside the tap so Safari doesn't block the popup
      if (interactive && drive.tokenClient) await drive.requestToken();
      else await drive.ensure({ interactive });
    }

    if (!isValidDriveId(settings.rootId)) {
      await resolveRootId();
    }

    const started = await beginFullScan();
    const prevFiles = new Map(state.files.filter((f) => !f.offline && !f.personal).map((f) => [f.id, f]));
    let tree = await drive.tree(settings.rootId, {
      skipFolder: skipFolderFilter,
      onProgress: silent ? undefined : ({ done }) => { setConnText(`불러오는 중… (${done}개 폴더)`); },
    });
    let meta = new SharedMeta(drive, settings.rootId);
    meta.onError = (e) => toast(`공유 메모 저장 실패: ${e?.message || e}`, { err: true, ms: 4000 });
    try {
      await meta.load();
    } catch (e) {
      if (/file not found/i.test(e?.message || '')) {
        await resolveRootId();
        tree = await drive.tree(settings.rootId, {
          skipFolder: skipFolderFilter,
          onProgress: silent ? undefined : ({ done }) => { setConnText(`불러오는 중… (${done}개 폴더)`); },
        });
        meta = new SharedMeta(drive, settings.rootId);
        meta.onError = (e2) => toast(`공유 메모 저장 실패: ${e2?.message || e2}`, { err: true, ms: 4000 });
        await meta.load();
      } else {
        throw e;
      }
    }
    shared = meta;
    meta.onChange(() => saveMetaCache(meta.data));
    state.mode = 'live';
    state.liveError = '';
    // 이 계정의 개인 설정(즐겨찾기·재생목록·나만 보기 메모)도 드라이브에서 먼저 맞춘다
    // (이걸 빼면 새 기기에서 즐겨찾기가 비어 보이고, 별을 하나 누르는 순간 빈 목록이 드라이브를 덮는다)
    try { await priv.load(); } catch {}
    applyPersonalFromCloud();
    // 다음부터는 바뀐 것만 받도록 기준 토큰을 저장하고, 달라진 파일의 자막 캐시를 비운다
    const changed = new Set();
    if (prevFiles.size) {
      for (const f of tree.files) {
        const p = prevFiles.get(f.id);
        if (!p
          || (p.modifiedTime || '') !== (f.modifiedTime || '')
          || Number(p.size || 0) !== Number(f.size || 0)) changed.add(f.id);
      }
    }
    saveChangeState(started.token, driveIdInTree(tree) || started.driveId);
    if (changed.size) await invalidateParsed(changed);
    lastSyncInfo = { at: Date.now(), mode: 'full', added: 0, updated: 0, removed: 0, invalidated: changed.size, error: '' };
    window.__nijiSync = lastSyncInfo;
    enrich(tree);
    saveTreeCache(tree);
    saveMetaCache(meta.data);
    state.folderId = tree.root.id;
    await refreshOfflineIds();
    await primeCache();
    await mergeOfflineIntoLibrary();
    await loadHeartSongs();
    renderAll();
    lastMetaRefresh = Date.now();
    if (!silent) toast(`${state.files.length}개 파일을 불러왔어요`);
    applyRoute();
    return true;
  } catch (e) {
    state.mode = 'live';
    if (e instanceof NeedsAuth) {
      state.liveError = 'auth';
      if (interactive) showConnectError(e);
      else if (!silent) toast('Google 계정 연결이 필요해요.', { err: true });
    } else {
      state.liveError = e.message || 'Drive를 불러오지 못했어요.';
      if (interactive) showConnectError(e);
      else if (!silent) toast(state.liveError, { err: true });
    }
    renderHeader();
    return false;
  } finally {
    state.loading = false;
    renderHeader();
  }
}

/** Paint the last saved library before any network talk. */
function startFromCache(cached) {
  state.mode = 'live';
  state.liveError = '';
  state.fromCache = true;
  state.cachedAt = cached.savedAt || 0;
  const rootId = settings.rootId || cached.root?.id || '';
  if (!settings.rootId && cached.root?.id) {
    settings.rootId = cached.root.id;
    saveJSON(SETTINGS_KEY, settings);
  }
  const meta = new SharedMeta(drive, rootId);
  const cachedMeta = loadMetaCache(rootId);
  if (cachedMeta?.data) {
    meta.data = cachedMeta.data;
    meta.updatedAt = cachedMeta.savedAt || '';
  }
  meta.onError = (e) => toast(`공유 메모 저장 실패: ${e?.message || e}`, { err: true, ms: 4000 });
  meta.onChange(() => saveMetaCache(meta.data));
  shared = meta;
  enrich({ root: cached.root, folders: cached.folders || [], files: cached.files || [] });
  // 개인 하트곡은 목록 캐시와 따로 — 본인 계정일 때만 바로 붙인다
  if (isHeartAccount()) {
    const hc = readHeartCache();
    applyHeartSongs(hc.folderId, hc.files, hc.at);
  }
  state.folderId = cached.root.id;
  renderAll();
  // 보이스 드라마 같은 분류 폴더의 태그도 미리 읽어 둔다 (모아보기에서 바로 보이게)
  setTimeout(() => scanCategoryLivers(), 1200);
}

/** Background sync: refresh list + shared meta without any loading UI. */
async function syncQuietly() {
  if (!settings.clientId || !settings.rootId) return;
  if (!drive.connected) return;
  if (state.syncing) return;
  state.syncing = true;
  const before = treeSignature();
  try {
    await loadTree();
    if (shared?.load) { await shared.load(); syncProfileFromGoogle(); }
    try { await priv.load(); } catch {}
    applyPersonalFromCloud();
    lastMetaRefresh = Date.now();
    saveMetaCache(shared?.data);
    await mergeOfflineIntoLibrary();
    await loadHeartSongs();
    state.fromCache = false;
    state.cachedAt = Date.now();
    if (before !== treeSignature()) renderAll();
    else { renderTabs(); renderList(); }
    renderHeader();
    scanCategoryLivers();
    applyRoute();
  } catch (e) {
    if (e instanceof NeedsAuth) state.liveError = 'auth';
    if (!state.files.length) {
      const offline = await offlineLibrary();
      if (offline.length) { state.files = offline; renderAll(); }
    }
    renderHeader();
  } finally {
    state.syncing = false;
  }
}

function treeSignature() {
  const s = state.folders.map((f) => `${f.id}:${f.name}`).join(',') + '#'
    + state.files.map((f) => `${f.id}:${f.name}:${f.modifiedTime || ''}:${f.parentId}:${f.folderCover ? 1 : 0}`).join(',');
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return `${s.length}:${h}`;
}

/* ─────────────── 증분 동기화 — 바뀐 파일만 받아 온다 ─────────────── */

/** 마지막으로 맞춘 지점 — 여기서부터 바뀐 것만 changes.list로 받는다 */
const changeTokenKey = (rootId) => `niji.changeToken.${rootId || settings.rootId || 'default'}`;

function loadChangeState() {
  try {
    const raw = localStorage.getItem(changeTokenKey(settings.rootId));
    if (!raw) return null;
    const t = raw.trim();
    if (t.startsWith('{')) {
      const v = JSON.parse(t);
      return v?.token ? { token: String(v.token), driveId: v.driveId || '', savedAt: Number(v.savedAt) || 0 } : null;
    }
    return { token: t, driveId: '', savedAt: 0 };
  } catch { return null; }
}

function saveChangeState(token, driveId) {
  if (!token) return;
  try {
    localStorage.setItem(changeTokenKey(settings.rootId), JSON.stringify({
      token, driveId: driveId || '', savedAt: Date.now(),
    }));
  } catch {}
}

function clearChangeState(rootId) {
  try { localStorage.removeItem(changeTokenKey(rootId || settings.rootId)); } catch {}
}

function driveIdInTree(tree) {
  return tree?.root?.driveId
    || (tree?.files || []).find((f) => f?.driveId)?.driveId
    || (tree?.folders || []).find((f) => f?.driveId)?.driveId
    || '';
}

/** 공유 드라이브면 드라이브 id가 있어야 변경 피드가 열린다 — 트리에 없으면 폴더에서 직접 확인 */
async function resolveDriveId(rootId) {
  const known = driveIdInTree({ files: state.files, folders: state.folders });
  if (known) return known;
  try {
    const meta = await drive.getFileMeta(rootId, 'id,name,driveId,parents');
    return meta?.driveId || '';
  } catch { return ''; }
}

/** 전체 스캔 직전에 기준 토큰을 잡아 둔다 — 스캔 중에 바뀐 것도 다음 증분에서 잡힌다 */
async function beginFullScan() {
  let driveId = '';
  let token = '';
  try { driveId = await resolveDriveId(settings.rootId); } catch {}
  try { token = await drive.getStartPageToken(driveId); } catch {}
  return { token, driveId };
}

/** 이 폴더가 NIJI VOICE 트리 안인지 부모 체인으로 확인한다 */
function locateFolder(folderId, folderMap, rootId) {
  let cur = folderId;
  let skipped = false;
  for (let guard = 0; guard < 64; guard += 1) {
    if (cur === rootId) return { inside: true, skipped };
    if (!cur) return { inside: false, skipped };
    const f = folderMap.get(cur);
    if (!f) return { inside: false, skipped, pending: true };
    if (skipFolderFilter(f.name)) skipped = true;
    cur = f.parentId;
  }
  return { inside: false, skipped };
}

/**
 * 변경 목록에 없는 부모 폴더를 드라이브에서 확인해 트리에 채운다.
 * 새 폴더 안의 파일은 폴더 변경 항목이 빠져 오면 영영 목록에 들어오지 못한다 — 여기서 막는다.
 * @returns {Promise<{ok: boolean, added: Array}>} added: 이번에 채운 상위→하위 폴더들
 */
async function ensureFolderChain(folderMap, folderId, rootId) {
  const added = [];
  let cur = String(folderId || '');
  if (!cur || cur === rootId) return { ok: true, added };
  const undo = () => { for (const f of added) folderMap.delete(f.id); };
  for (let guard = 0; guard < 12 && cur && cur !== rootId; guard += 1) {
    if (folderMap.has(cur)) return { ok: true, added };
    let meta = null;
    try { meta = await drive.getFileMeta(cur, 'id,name,parents,driveId'); } catch { undo(); return { ok: false, added: [] }; }
    if (!meta?.id) { undo(); return { ok: false, added: [] }; }
    if (skipFolderFilter(meta.name || '')) { undo(); return { ok: false, added: [] }; }   // 건너뛰는 폴더 아래
    const pid = Array.isArray(meta.parents) && meta.parents[0] ? meta.parents[0] : '';
    const entry = { id: meta.id, name: meta.name || '', parentId: pid, driveId: meta.driveId || null };
    folderMap.set(meta.id, entry);
    added.push(entry);
    cur = pid;
  }
  const ok = cur === rootId || folderMap.has(cur);
  if (!ok) undo();   // 트리 밖 체인 — 목록에 남기지 않는다
  return { ok, added: ok ? added : [] };
}

let lastSyncInfo = { at: 0, mode: '', added: 0, updated: 0, removed: 0, invalidated: 0, error: '' };

/**
 * changes.list 결과를 트리에 반영한다.
 * 트리 밖·건너뛰는 폴더·삭제된 항목은 목록에서 걷어내고, 새 폴더는 그 안까지 한 번 훑는다.
 */
async function applyTreeChanges(changes, { rootId }) {
  const folderMap = new Map(state.folders.map((f) => [f.id, f]));
  const fileMap = new Map(state.files.filter((f) => !f.offline && !f.personal).map((f) => [f.id, f]));
  const changedAudio = new Set();
  const touchedFolders = new Set();
  const folderImage = new Map();
  const rescanFolders = new Set();
  let added = 0, updated = 0, removed = 0;

  const dropFile = (id) => {
    const prev = fileMap.get(id);
    if (!prev) return;
    fileMap.delete(id);
    removed += 1;
    if (isAudio(prev)) changedAudio.add(id);
  };

  /** 폴더를 지우면 그 아래 폴더·파일도 함께 걷어낸다 */
  const dropSubtree = (folderId) => {
    const gone = new Set([folderId]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const f of folderMap.values()) {
        if (!gone.has(f.id) && gone.has(f.parentId)) { gone.add(f.id); grew = true; }
      }
    }
    for (const id of gone) {
      if (folderMap.delete(id)) removed += 1;
      dropFile(id);
    }
  };

  // 1) 삭제된 파일·폴더
  const goneIds = new Set();
  for (const c of changes) {
    const id = c?.fileId || c?.file?.id;
    if (!id) continue;
    if (c.removed || c.file?.trashed || c.file?.explicitlyTrashed) goneIds.add(id);
  }
  goneIds.delete(rootId);
  for (const id of goneIds) {
    if (folderMap.has(id)) dropSubtree(id);
    else dropFile(id);
  }

  // 2) 추가·이동·이름 변경 — 부모가 아직 목록에 없으면 다음 차례에 다시 본다
  let pending = [];
  for (const c of changes) {
    const f = c?.file;
    const id = f?.id || c?.fileId;
    if (!f || !id || id === rootId || c.removed || goneIds.has(id)) continue;
    pending.push({ id, f });
  }

  const runPending = async (list) => {
    let bag = list;
    for (let pass = 0; pass < 5 && bag.length; pass += 1) {
      const retry = [];
      for (const { id, f } of bag) {
        let parentId = Array.isArray(f.parents) && f.parents.length ? f.parents[0] : '';
        if (!parentId) {
          // 부모 정보가 빠져 오면 이미 알고 있는 자리를 그대로 둔다
          parentId = fileMap.get(id)?.parentId || folderMap.get(id)?.parentId || '';
          if (!parentId) continue;
        }
        const loc = parentId === rootId
          ? { inside: true, skipped: false }
          : locateFolder(parentId, folderMap, rootId);
        if (loc.pending) { retry.push({ id, f }); continue; }
        if (!loc.inside || loc.skipped) {
          // 트리 밖이거나 건너뛰는 폴더 아래 — 예전에 트리에 있었으면 지운다
          if (folderMap.has(id)) dropSubtree(id);
          else dropFile(id);
          continue;
        }

        if (f.mimeType === FOLDER_MIME) {
          if (skipFolderFilter(f.name || '')) {
            if (folderMap.has(id)) dropSubtree(id);
            continue;
          }
          const prev = folderMap.get(id);
          folderMap.set(id, { id, name: f.name || '', parentId, driveId: f.driveId || prev?.driveId || null });
          if (prev) {
            if (prev.parentId !== parentId) rescanFolders.add(id);   // 옮겨 온 폴더는 그 안까지 본다
            updated += 1;
          } else {
            added += 1;
            rescanFolders.add(id);   // 안에 있던 파일은 변경 목록에 안 나온다 — 그 폴더만 훑는다
          }
        } else if (isAudio(f)) {
          const prev = fileMap.get(id);
          fileMap.set(id, {
            id,
            name: f.name || '',
            size: Number(f.size || 0),
            createdTime: f.createdTime || prev?.createdTime || '',
            modifiedTime: f.modifiedTime || '',
            parentId,
            driveId: f.driveId || prev?.driveId || null,
            folderCover: prev?.folderCover || null,
            folderCoverId: prev?.folderCoverId || null,
          });
          touchedFolders.add(parentId);
          changedAudio.add(id);   // 같은 ID로 자막만 덮어써도 여기서 걸린다
          if (prev) updated += 1; else added += 1;
        } else if (isImage(f)) {
          folderImage.set(parentId, { id, thumbnailLink: f.thumbnailLink || '' });
          touchedFolders.add(parentId);
        }
      }
      bag = retry;
    }
    return bag;
  };

  pending = await runPending(pending);
  if (pending.length) {
    // 폴더가 변경 목록에 아예 없다(이미 소진·누락) — 드라이브에서 부모 체인을 확인해 채운 뒤 한 번 더 시도한다
    const parents = [...new Set(pending.map(({ f }) => ((Array.isArray(f.parents) && f.parents[0]) || '')))].filter(Boolean);
    for (const pid of parents) {
      const got = await ensureFolderChain(folderMap, pid, rootId);
      for (const folder of got.added) { added += 1; rescanFolders.add(folder.id); }
    }
    pending = await runPending(pending);
  }
  // 그래도 부모를 모르면 일부만 반영한 목록을 저장하지 않고 전체 스캔으로 넘긴다
  if (pending.length) return { fallback: true };

  // 3) 새로 들어왔거나 옮겨 온 폴더는 그 안까지 한 번 훑어 채운다
  //    한 번에 너무 많은 폴더가 옮겨 오면 전체 스캔 한 번이 더 싸다
  if (rescanFolders.size > 8) return { fallback: true };
  const covered = new Set();
  for (const fid of rescanFolders) {
    if (!folderMap.has(fid) || fid === rootId || covered.has(fid)) continue;
    let sub = null;
    try { sub = await drive.tree(fid, { skipFolder: skipFolderFilter }); } catch { continue; }
    for (const f of sub.folders) {
      covered.add(f.id);
      const had = folderMap.has(f.id);
      folderMap.set(f.id, { id: f.id, name: f.name, parentId: f.parentId, driveId: f.driveId || null });
      if (had) updated += 1; else added += 1;
    }
    for (const f of sub.files) {
      const had = fileMap.has(f.id);
      fileMap.set(f.id, { ...f });
      touchedFolders.add(f.parentId);
      changedAudio.add(f.id);
      if (had) updated += 1; else added += 1;
    }
  }

  // 4) 바뀐 폴더의 대표 커버(folderCover)를 다시 맞춘다
  const resolvedCover = new Map();
  let lookups = 0;
  for (const fid of touchedFolders) {
    if (!fid || fid === rootId) continue;
    const targets = [...fileMap.values()].filter((f) => f.parentId === fid);
    if (!targets.length) continue;
    let img = folderImage.get(fid) || null;
    if (!img) {
      const known = coverMap().get(fid);
      if (known) img = { id: known, thumbnailLink: resolvedCover.get(fid)?.thumbnailLink || '' };
      else if (lookups < 8) {
        lookups += 1;
        try {
          const kids = await drive.listChildren(fid);
          const first = kids.find((k) => isImage(k));
          if (first) {
            img = { id: first.id, thumbnailLink: first.thumbnailLink || '' };
            rememberFolderCover(fid, first.id);
          }
        } catch {}
      }
    }
    if (!img) continue;
    resolvedCover.set(fid, img);
    for (const f of targets) {
      f.folderCoverId = img.id;
      if (img.thumbnailLink) f.folderCover = coverUrlOf(img);
    }
  }

  // 5) 바뀐 파일의 자막·태그 캐시를 비우고 트리를 갱신한다
  const invalidated = await invalidateParsed(changedAudio);

  const tree = {
    root: { id: rootId, name: 'NIJI VOICE', parentId: null, driveId: driveIdInTree({ folders: [...folderMap.values()], files: [...fileMap.values()] }) },
    folders: [...folderMap.values()],
    files: [...fileMap.values()],
  };
  enrich(tree);
  saveTreeCache(tree);
  if (state.folderId && state.folderId !== rootId && !state.folderMap.has(state.folderId)) state.folderId = rootId;

  lastSyncInfo = { at: Date.now(), mode: 'changes', added, updated, removed, invalidated, error: '' };
  window.__nijiSync = lastSyncInfo;
  return { added, updated, removed, changed: added + updated + removed, invalidated, total: changes.length };
}

/** changeToken이 있으면 바뀐 것만 받는다. 실패하면 false를 돌려주고 전체 스캔으로 넘긴다. */
async function syncIncrementally() {
  const saved = loadChangeState();
  if (!saved?.token) return { ok: false, reason: 'no-token' };
  if (!state.folders.length && !state.files.some((f) => !f.offline && !f.personal)) return { ok: false, reason: 'no-tree' };
  let driveId = saved.driveId || '';
  if (!driveId) {
    try { driveId = await resolveDriveId(settings.rootId); } catch {}
    // 공유 드라이브 id 없이 잡힌 토큰은 개인 드라이브 변경분만 주므로 1회 다시 잡는다
    if (driveId) return { ok: false, reason: 'missing-drive-id' };
  }
  try {
    const { changes, startPageToken } = await drive.listChanges(saved.token, driveId);
    if (!changes?.length) {
      // 바뀐 게 없으면 목록은 그대로 두고 토큰만 앞으로 간다
      saveChangeState(startPageToken || saved.token, driveId);
      lastSyncInfo = { at: Date.now(), mode: 'changes', added: 0, updated: 0, removed: 0, invalidated: 0, error: '' };
      window.__nijiSync = lastSyncInfo;
      return { ok: true, added: 0, updated: 0, removed: 0, changed: 0, invalidated: 0, total: 0 };
    }
    const stat = await applyTreeChanges(changes, { rootId: settings.rootId });
    if (stat.fallback) {
      // 폴더가 많이 옮겨졌다 — 토큰은 그대로 두고 전체 스캔으로 넘긴다
      return { ok: false, reason: 'many-folders' };
    }
    saveChangeState(startPageToken || saved.token, driveId || driveIdInTree({ files: state.files, folders: state.folders }));
    return { ok: true, ...stat };
  } catch (e) {
    if (e instanceof NeedsAuth) throw e;
    // 토큰 자체가 못 쓰는 것일 때만 버린다 — 일시적 오류는 같은 토큰으로 다음에 다시 시도한다
    if ([400, 404, 410].includes(e?.status)) clearChangeState();
    lastSyncInfo = { at: Date.now(), mode: 'changes', added: 0, updated: 0, removed: 0, invalidated: 0, error: String(e?.message || e) };
    window.__nijiSync = lastSyncInfo;
    console.warn('[sync] 증분 동기화 실패 — 전체 스캔으로 넘어갑니다', e);
    return { ok: false, reason: 'error', error: e };
  }
}

/**
 * 목록을 최신으로 맞춘다 — 토큰이 있으면 바뀐 것만, 아니면 전체 스캔.
 * 전체 스캔에서도 modifiedTime이 달라진 파일은 자막 캐시를 비운다.
 */
async function loadTree({ onProgress } = {}) {
  const inc = await syncIncrementally();
  if (inc.ok) return { mode: 'changes', ...inc };

  const started = await beginFullScan();
  const prev = new Map(state.files.filter((f) => !f.offline && !f.personal).map((f) => [f.id, f]));
  const prevFolders = new Map(state.folders.map((f) => [f.id, f]));
  const tree = await drive.tree(settings.rootId, { skipFolder: skipFolderFilter, onProgress });
  // 목록을 못 읽은 폴더는 '비었다'가 아니라 '모른다' — 알고 있던 항목을 그대로 살려 둔다
  if (tree.failed?.size) {
    const keptFolders = new Set(tree.folders.map((f) => f.id));
    const keptFiles = new Set(tree.files.map((f) => f.id));
    const underFailed = (pid) => {
      let cur = pid;
      for (let guard = 0; cur && cur !== settings.rootId && guard < 40; guard += 1) {
        if (tree.failed.has(cur)) return true;
        cur = prevFolders.get(cur)?.parentId || '';
      }
      return false;
    };
    for (const f of prevFolders.values()) {
      if (!keptFolders.has(f.id) && f.parentId && underFailed(f.parentId)) { tree.folders.push(f); keptFolders.add(f.id); }
    }
    for (const f of prev.values()) {
      if (!keptFiles.has(f.id) && f.parentId && underFailed(f.parentId)) { tree.files.push(f); keptFiles.add(f.id); }
    }
    console.warn('[sync] 폴더 목록을 못 읽어 기존 항목을 유지했어요', [...tree.failed]);
  }
  const changed = new Set();
  if (prev.size) {
    const now = new Set();
    for (const f of tree.files) {
      now.add(f.id);
      const p = prev.get(f.id);
      if (!p
        || (p.modifiedTime || '') !== (f.modifiedTime || '')
        || Number(p.size || 0) !== Number(f.size || 0)) changed.add(f.id);
    }
    for (const id of prev.keys()) if (!now.has(id)) changed.add(id);
  }
  saveChangeState(started.token, driveIdInTree(tree) || started.driveId);
  const invalidated = changed.size ? await invalidateParsed(changed) : 0;
  enrich(tree);
  saveTreeCache(tree);
  if (state.folderId && state.folderId !== tree.root.id && !state.folderMap.has(state.folderId)) state.folderId = tree.root.id;

  lastSyncInfo = { at: Date.now(), mode: 'full', added: 0, updated: 0, removed: 0, invalidated, error: '' };
  window.__nijiSync = lastSyncInfo;
  return { mode: 'full', changed: changed.size, invalidated };
}

/** Skip the untagged original-backup folder unless the user turns it back on. */
function skipFolderFilter(name) {
  if (settings.includeBackup) return false;
  return /^00[ _\-]/.test(name) || /원본\s*백업/.test(name);
}

const OFFLINE_MIRROR_KEY = 'niji.offlineIds';
let offlineWarned = false;
let persistAsked = false;

/** 저장 공간을 지우지 않도록 브라우저에 요청한다 — 거절되면 한 번만 알린다 */
async function askPersist() {
  try {
    if (!navigator.storage?.persist) return true;
    if (navigator.storage.persisted && await navigator.storage.persisted()) return true;
    const ok = await navigator.storage.persist();
    if (!ok && !persistAsked) {
      persistAsked = true;
      toast('브라우저가 오프라인 파일을 정리할 수 있는 상태예요 — 사라지면 다시 저장해 주세요.', { ms: 5200 });
    }
    return ok;
  } catch { return false; }
}

function isQuotaError(e) {
  const n = String(e?.name || '');
  return n === 'QuotaExceededError' || n === 'NS_ERROR_DOM_QUOTA_REACHED' || /quota/i.test(String(e?.message || ''));
}

function saveOfflineMirror() {
  try { localStorage.setItem(OFFLINE_MIRROR_KEY, JSON.stringify([...offlineIds])); } catch {}
}
function loadOfflineMirror() {
  try {
    const a = JSON.parse(localStorage.getItem(OFFLINE_MIRROR_KEY) || '[]');
    return Array.isArray(a) ? a.filter((x) => typeof x === 'string') : [];
  } catch { return []; }
}

async function refreshOfflineIds() {
  let ks = null;
  for (let i = 0; i < 3 && !ks; i += 1) {
    try { ks = await db.keys('audio'); } catch { await new Promise((r) => setTimeout(r, 250 * (i + 1))); }
  }
  if (ks) {
    offlineIds.clear();
    for (const k of ks) offlineIds.add(k);
    saveOfflineMirror();
    offlineWarned = false;
    return;
  }
  // 목록을 못 읽었을 뿐 저장된 파일은 그대로 있다 — 마지막으로 성공한 목록을 보여 주고 다시 시도한다
  if (!offlineIds.size) for (const k of loadOfflineMirror()) offlineIds.add(k);
  if (!offlineWarned) {
    offlineWarned = true;
    toast('오프라인 목록을 읽지 못했어요 — 저장된 파일은 그대로 있어요', { err: true, ms: 5000 });
  }
  setTimeout(() => { refreshOfflineIds().catch(() => {}); }, 4000);
}

/** 오프라인 기록에 남겨 둘 목록 정보 — 드라이브 없이도 목록을 그릴 수 있게 */
function offlineMetaOf(f) {
  return {
    id: f.id, name: f.name, size: f.size || 0,
    parentId: f.parentId || null, driveId: f.driveId || null,
    createdTime: f.createdTime || '', modifiedTime: f.modifiedTime || '',
    path: Array.isArray(f.path) ? f.path : [],
    liver: f.liver || '', year: f.year || '', seriesKey: f.seriesKey || '',
    personal: !!f.personal,
  };
}

/** IndexedDB에 저장된 오프라인 보이스만으로 라이브러리를 복원한다 */
async function offlineLibrary() {
  let rows = [];
  try { rows = await db.all('audio'); } catch { return []; }
  const out = [];
  for (const r of rows) {
    const id = r?.fileId || r?.id;
    if (!id) continue;
    const known = state.files.find((f) => f.id === id);
    const base = r.meta || (known ? offlineMetaOf(known) : { id, name: r.name || id, path: [] });
    out.push({ ...base, id, name: base.name || r.name || id, path: base.path || known?.path || [], offline: true });
  }
  return out;
}

/** 목록 어디에도 없는 오프라인 보이스를 라이브러리에 붙인다 */
async function mergeOfflineIntoLibrary() {
  const extra = (await offlineLibrary()).filter((f) => !state.files.some((x) => x.id === f.id));
  if (!extra.length) return false;
  state.files = [...extra, ...state.files];
  renderList();
  return true;
}

function setConnText(text) {
  const el = $('#connState');
  if (el) el.textContent = text;
}

/* ─────────────────────────── selection helpers ─────────────────────────── */
function fileById(id) { return state.files.find((f) => f.id === id) || null; }

/** 검색과 필터만 적용한 목록(정렬 없음) — 모아보기도 같은 조건을 따라야 한다 */
function filteredFiles() {
  let list = state.files;
  const q = state.search.trim().toLowerCase();
  if (q) {
    list = list.filter((f) => {
      const hay = [displayName(f.name || ''), f.liver || '', seriesNameOf(f), tagsOf(f).join(' ')]
        .join(' ').toLowerCase();
      return hay.includes(q);
    });
  }
  const { year, liver, tag } = state.filters;
  if (year.size) list = list.filter((f) => f.year && year.has(f.year));
  if (liver.size) list = list.filter((f) => liversOf(f).concat(unitsOf(f)).some((l) => liver.has(l)));
  if (tag.size) list = list.filter((f) => { const ts = tagsOf(f); return [...tag].every((t) => ts.includes(t)); });
  if (state.scope === 'heart') list = list.filter((f) => isHeartFile(f));
  if (state.offlineOnly) list = list.filter((f) => offlineIds.has(f.id));
  return list;
}

function visibleFiles() {
  let list = filteredFiles().slice();
  if (state.sort === 'name') list.sort(byDisplayName);
  else if (state.sort === 'history') {
    // 최근 들은 순 — 들은 적 없는 보이스는 뒤로, 같은 시각이면 이름순
    const h = personal.playHistory || {};
    list.sort((a, b) => {
      const ta = Number(h[a.id]?.lastAt) || 0;
      const tb = Number(h[b.id]?.lastAt) || 0;
      if (ta !== tb) return tb - ta;
      return byDisplayName(a, b);
    });
  } else if (state.sort === 'frequent') {
    // 자주 들은 순 — 기록이 같거나 없으면 이름순
    const h = personal.playHistory || {};
    list.sort((a, b) => {
      const ca = Number(h[a.id]?.count) || 0;
      const cb = Number(h[b.id]?.count) || 0;
      if (ca !== cb) return cb - ca;
      return byDisplayName(a, b);
    });
  }
  else list.sort((a, b) => String(b.createdTime || '').localeCompare(String(a.createdTime || '')));
  return list;
}

/** 이름순 비교 — 화면에 보이는 제목 기준(숨자는 2 < 10), 같은 시리즈 안은 트랙 번호 순 */
function byDisplayName(a, b) {
  const c = displayTitleOf(a).localeCompare(displayTitleOf(b), 'ko', { numeric: true, sensitivity: 'base' });
  if (c) return c;
  const na = trackNoOf(a), nb = trackNoOf(b);
  if (na && nb) return na.localeCompare(nb, 'ko', { numeric: true });
  return displayName(a.name).localeCompare(displayName(b.name), 'ko', { numeric: true });
}

function isFav(id) { return !!personal.favorites[id]; }

function setFav(id, on) {
  if (on) personal.favorites[id] = true;
  else delete personal.favorites[id];
  savePersonal();
}

function isNewNote(n) {
  if (!n || n.isPrivate) return false;
  if (isMineItem(n)) return false;
  if (personal.seenNoteIds && personal.seenNoteIds[n.id]) return false;
  return new Date(n.createdAt).getTime() > (personal.notesSeenAt || 0);
}

function markNotesSeen(notes) {
  if (!Array.isArray(notes) || !notes.length) return false;
  if (!personal.seenNoteIds || typeof personal.seenNoteIds !== 'object') personal.seenNoteIds = {};
  let changed = false;
  for (const n of notes) {
    if (n && n.id && !n.isPrivate && !isMineItem(n) && !personal.seenNoteIds[n.id]) {
      personal.seenNoteIds[n.id] = 1;
      changed = true;
    }
  }
  if (changed) {
    const keys = Object.keys(personal.seenNoteIds);
    if (keys.length > 500) {
      for (const k of keys.slice(0, keys.length - 500)) delete personal.seenNoteIds[k];
    }
    savePersonal();
  }
  return changed;
}

function markNoteIdSeen(noteId, triggerEl) {
  if (!noteId) return;
  if (!personal.seenNoteIds || typeof personal.seenNoteIds !== 'object') personal.seenNoteIds = {};
  if (!personal.seenNoteIds[noteId]) {
    personal.seenNoteIds[noteId] = 1;
    const keys = Object.keys(personal.seenNoteIds);
    if (keys.length > 500) {
      for (const k of keys.slice(0, keys.length - 500)) delete personal.seenNoteIds[k];
    }
    savePersonal();
    renderTabs();
  }
  const card = triggerEl?.closest?.('[data-note-card]') || document.querySelector(`[data-note-card="${noteId}"]`);
  if (card) {
    card.classList.remove('is-new');
    card.querySelectorAll('.newbadge').forEach((el) => el.remove());
  }
}

function newNotesFor(id) {
  return shared.notesOf(id).filter(isNewNote).length;
}

function totalNewNotes() {
  return shared.allNotes().filter(isNewNote).length;
}

/* ─────────────────────────── rendering: chrome ─────────────────────────── */
function renderHeader() {
  const nickEl = $('#nickLabel');
  if (nickEl) nickEl.textContent = personal.nickname || '게스트';
  const conn = $('#connState');
  if (!conn) return;
  conn.className = 'conn';
  if (state.loading) {
    conn.textContent = '불러오는 중…';
    conn.title = 'Google Drive에서 목록을 불러오는 중';
  } else if (state.mode === 'live') {
    if (drive.connected) {
      conn.classList.add('is-live');
      conn.textContent = 'Google Drive 연결됨';
      conn.title = 'Google Drive 연결됨';
    } else {
      conn.classList.add('is-off');
      conn.textContent = '저장된 목록';
      conn.title = '저장해 둔 목록을 보는 중 — 눌러서 Google Drive에 연결';
    }
  } else if (settings.clientId) {
    conn.classList.add('is-off');
    conn.textContent = '데모 모드 · 연결';
    conn.title = '데모 모드 — 눌러서 Google Drive에 연결';
  } else {
    conn.textContent = '데모 모드';
    conn.title = '데모 모드 — 설정에서 Google Drive를 연결하세요';
  }
  const rb = $('#btnRefresh');
  if (rb) rb.classList.toggle('is-busy', state.loading);
}

function renderTabs() {
  for (const b of $$('#viewTabs .tab')) {
    const on = b.dataset.view === state.view;
    b.classList.toggle('is-on', on);
    if (on) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
    if (b.dataset.view === 'notes') {
      const n = totalNewNotes();
      const badge = $('.tab-badge', b);
      if (badge) {
        badge.hidden = !n;
        badge.textContent = n > 99 ? '99+' : String(n || '');
      }
      b.classList.toggle('has-new', n > 0);
    }
  }
}

function filterFacets() {
  const years = [...new Set(state.files.map((f) => f.year).filter(Boolean))].sort().reverse();
  const livers = [...new Set(state.files.flatMap((f) => liversOf(f).concat(unitsOf(f))).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, 'ko', { numeric: true }));
  const tagCount = new Map();
  for (const f of state.files) for (const t of tagsOf(f)) tagCount.set(t, (tagCount.get(t) || 0) + 1);
  const tags = [...tagCount.entries()]
    .filter(([t]) => !/^(19|20)\d{2}$/.test(t))
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'ko'))
    .slice(0, 80);
  return {
    years: years.map((y) => [y, state.files.filter((f) => f.year === y).length]),
    livers: livers.map((l) => [l, state.files.filter((f) => liversOf(f).includes(l) || unitsOf(f).includes(l)).length]),
    tags,
  };
}

function renderFilters() {
  const total = state.filters.year.size + state.filters.liver.size + state.filters.tag.size;
  const ft = $('#btnFilterToggle');
  if (ft) ft.classList.toggle('is-on', total > 0);
  const fc = $('#filterCount');
  if (fc) { fc.hidden = !total; fc.textContent = total ? String(total) : ''; }
}

function filterDraftCount(draft) {
  return state.files.filter((f) => {
    if (draft.year.size && !(f.year && draft.year.has(f.year))) return false;
    if (draft.liver.size && !liversOf(f).concat(unitsOf(f)).some((l) => draft.liver.has(l))) return false;
    if (draft.tag.size) {
      const ts = tagsOf(f);
      if (![...draft.tag].every((t) => ts.includes(t))) return false;
    }
    return true;
  }).length;
}

function openFilterSheet() {
  ui.sheet = 'filter';
  const draft = {
    year: new Set(state.filters.year),
    liver: new Set(state.filters.liver),
    tag: new Set(state.filters.tag),
  };
  const facets = filterFacets();
  const chipRow = (key, items, labelFn) => items.map(([val, n]) => `
    <button type="button" class="chip ${draft[key].has(val) ? 'is-on' : ''}" data-fkey="${key}" data-fval="${esc(val)}">${labelFn(val)}<span class="chip-n">${n}</span></button>`).join('');

  const body = openSheet('필터', `
    <div class="fgroup">
      <div class="flabel">연도</div>
      <div class="chiprow">${chipRow('year', facets.years, (v) => esc(v)) || '<span class="note">연도 폴더가 없어요.</span>'}</div>
    </div>
    <div class="fgroup">
      <div class="flabel">라이버</div>
      <div class="chiprow">${chipRow('liver', facets.livers, (v) => esc(v)) || '<span class="note">라이버 폴더가 없어요.</span>'}</div>
    </div>
    <div class="fgroup">
      <div class="flabel">태그</div>
      <div class="chiprow">${chipRow('tag', facets.tags, (v) => `#${esc(v)}`) || '<span class="note">아직 태그가 없어요.</span>'}</div>
    </div>
    <div class="fsheet-foot">
      <div class="fhint" id="fHint">${filterDraftCount(draft)}개 보이스</div>
      <div class="btnrow" style="margin:0">
        <button type="button" class="btn-secondary" data-act="f-reset">초기화</button>
        <button type="button" class="btn-primary" data-act="f-apply">적용</button>
      </div>
    </div>
  `, { tall: true });

  const hint = () => {
    const el = $('#fHint');
    if (el) el.textContent = `${filterDraftCount(draft)}개 보이스`;
  };

  body.addEventListener('click', (e) => {
    const chip = e.target.closest('.chip[data-fkey]');
    if (chip) {
      const key = chip.dataset.fkey;
      const val = chip.dataset.fval;
      if (draft[key].has(val)) draft[key].delete(val); else draft[key].add(val);
      chip.classList.toggle('is-on', draft[key].has(val));
      hint();
      return;
    }
    const b = e.target.closest('[data-act]');
    if (!b) return;
    if (b.dataset.act === 'f-reset') {
      draft.year.clear(); draft.liver.clear(); draft.tag.clear();
      for (const el of $$('#sheetBody .chip[data-fkey]')) el.classList.remove('is-on');
      state.filters.year.clear(); state.filters.liver.clear(); state.filters.tag.clear();
      renderFilters();
      renderList();
      hint();
      return;
    }
    if (b.dataset.act === 'f-apply') {
      state.filters.year = new Set(draft.year);
      state.filters.liver = new Set(draft.liver);
      state.filters.tag = new Set(draft.tag);
      closeSheet();
      renderFilters();
      renderList();
      const total = draft.year.size + draft.liver.size + draft.tag.size;
      if (total) toast(`필터 ${total}개를 적용했어요`);
    }
  });
}

function renderControlbar() {
  const sel = $('#btnSelectMode');
  if (sel) {
    sel.hidden = state.view !== 'all';
    sel.classList.toggle('is-on', !!state.selectMode);
    const label = state.selectMode ? '선택 해제' : '선택';
    sel.setAttribute('aria-label', label);
    sel.setAttribute('title', label);
  }
  const ft = $('#btnFilterToggle');
  if (ft) ft.hidden = false;
  const play = $('#btnPlayAll');
  if (play) {
    const label = (state.view === 'all' && state.folderMode === 'tree') ? '이 폴더 재생' : '전체 재생';
    const sp = play.querySelector('span');
    if (sp) sp.textContent = label;
    play.setAttribute('aria-label', label);
    play.setAttribute('title', label);
  }
  const off = $('#btnOffline');
  if (off) off.classList.toggle('is-on', !!state.offlineOnly);
  const sh = $('#btnShuffleAll');
  if (sh) sh.classList.toggle('is-on', !!player?.shuffle);
}

/** 상세 화면은 자체 상단 버튼(저장·전체 재생)이 있어 윗줄을 겹쳐 보이지 않게 한다 */
function syncControlbar() {
  const bar = $('.controlbar');
  if (!bar) return;
  const fileViews = ['all', 'fav', 'folders'];
  const detailOpen = state.view === 'folders' && (state.openTheme || state.openSeries);
  bar.hidden = !fileViews.includes(state.view) || !!detailOpen;
}

function renderAll() {
  renderHeader();
  renderTabs();
  renderFilters();
  renderControlbar();
  syncControlbar();
  const area0 = $('#listArea');
  if (area0) area0.innerHTML = '';   // 그리다 실패해도 예전 화면을 남기지 않는다
  try {
    renderList();
  } catch (e) {
    // 화면을 그리다 실패하면 예전 화면이 그대로 남아 탭이 안 바뀐 것처럼 보인다.
    // 조용히 넘기지 않고 무슨 일인지 화면에 적는다.
    logError('render:' + state.view, e);
    const area = $('#listArea');
    if (area) {
      area.innerHTML = `<div class="empty"><div class="em-ico">⚠️</div><h3>이 화면을 그리지 못했어요</h3>
        <p style="word-break:break-all">${esc(String(e?.message || e))}</p>
        <div class="em-act"><button class="btn-line primary" data-act="render-retry">다시 시도</button>
        <button class="btn-line" data-act="hard-reload">새로고침</button>
        <button class="btn-line" data-act="err-log">오류 기록</button></div></div>`;
    }
  }
  renderSelectionBar();
}

/** 오류를 조용히 삼키지 않고 모아 둔다 (설정 → 오류 기록) */
function logError(where, e) {
  const list = (window.__errors ||= []);
  const line = `${new Date().toISOString().slice(11, 19)} · ${where} · ${String(e?.message || e)}`;
  if (list[list.length - 1] !== line) list.push(line);
  if (list.length > 60) list.splice(0, list.length - 60);
}

/* ─────────────────────────── rendering: list ─────────────────────────── */
function cardHTML(f, { playlist = false } = {}) {
  const playing = player?.current?.id === f.id;
  const selected = state.selected.has(f.id);
  const tags = tagsOf(f);
  const notes = combinedNotesOf(f.id).length;
  const newN = newNotesFor(f.id);
  const parsed = parsedCache.get(f.id);
  const hasLyrics = !!parsed?.lyrics?.length;
  const saved = offlineIds.has(f.id);
  const cover = coverInfoFor(f)?.thumb || '';

  const meta = [];
  const heart = isHeartFile(f);
  const liverShort = (f.liver || '').replace(/\s*\([^)]*\)\s*$/, '');
  if (heart) meta.push('<span class="hb">💗 내 하트곡</span>');
  else if (liverShort) meta.push(`<span>${esc(liverShort)}</span>`);
  const albumName = parsed?.album || '';
  if (albumName) meta.push(`<span>${esc(albumName)}</span>`);
  else if (f.year) meta.push(`<span>${esc(f.year)}</span>`);
  if (tags.length) meta.push(`<span class="tg">${esc(tags.slice(0, 2).map((t) => '#' + t).join(' '))}</span>`);

  const status = [];
  if (notes) status.push(`<span class="st"><svg><use href="#i-memo"/></svg>${notes}</span>`);
  if (hasLyrics) status.push('<span class="st"><svg><use href="#i-lyrics"/></svg></span>');
  if (saved) status.push('<span class="st is-on"><svg><use href="#i-check"/></svg></span>');
  if (newN) status.push(`<span class="newbadge">NEW ${newN}</span>`);

  return `
  <article class="card ${playing ? 'is-playing' : ''} ${selected ? 'is-selected' : ''} ${state.selectMode ? 'is-selecting' : ''}" data-id="${esc(f.id)}">
    ${state.selectMode ? `<span class="card-sel">${selected ? '<svg><use href="#i-check"/></svg>' : ''}</span>` : ''}
    <span class="cov" data-cover="${esc(f.id)}"${cover ? ' data-painted="1"' : ''}>${cover ? `<img src="${esc(cover)}" alt="" loading="lazy" decoding="async" />` : '<svg><use href="#i-mic"/></svg>'}</span>
    <div class="card-body" data-act="open">
      <div class="card-title"><span class="trk">${esc(trackNoFor(f))}</span>${esc(displayTitleOf(f, { short: true }))}</div>
      <div class="card-sub">
        <span class="sub-meta">${meta.join('<i class="dot"></i>')}</span>
        ${status.length ? `<span class="sub-status">${status.join('')}</span>` : ''}
      </div>
    </div>
    <div class="card-side">
      <button class="star ${isFav(f.id) ? 'is-on' : ''}" data-act="fav" aria-label="즐겨찾기">
        <svg><use href="${isFav(f.id) ? '#i-star-fill' : '#i-star'}"/></svg>
      </button>
      <button class="cbtn-play" data-act="play" aria-label="재생">
        <svg><use href="${playing && player?.isPlaying ? '#i-pause' : '#i-play'}"/></svg>
      </button>
      <button class="morebtn" data-act="more" aria-label="더보기">
        <svg><use href="#i-more"/></svg>
      </button>
    </div>
  </article>`;
}

function filterSummary() {
  const bits = [];
  if (state.filters.tag.size) bits.push([...state.filters.tag].map((t) => `#${t}`).join(' '));
  if (state.filters.liver.size) bits.push([...state.filters.liver][0]);
  if (state.filters.year.size) bits.push([...state.filters.year].join('·'));
  if (state.offlineOnly) bits.push('오프라인');
  if (state.search.trim()) bits.push(`“${state.search.trim()}”`);
  return bits.join(' · ');
}

/** 모아보기에서 지금 걸려 있는 검색·필터를 보여 주는 줄 */
function filterChipHTML() {
  const fs = filterSummary();
  if (!fs) return '';
  return `<div class="listhead"><span>조건 · ${esc(fs)}</span>
    <span class="listhead-acts"><button type="button" class="mini" data-act="reset-search">조건 해제</button></span></div>`;
}

function listHead(text, extra = '') {
  return `<div class="listhead"><span>${text}</span>${extra}</div>`;
}

function emptyHTML({ icon = '🎧', title, desc, actions = '' }) {
  return `<div class="empty"><div class="em-ico">${icon}</div><h3>${esc(title)}</h3><p>${desc}</p>${actions ? `<div class="em-act">${actions}</div>` : ''}</div>`;
}

function renderList() {
  renderListInner();
  syncControlbar();
  queueVisibleCovers();
}

function renderListInner() {
  rebuildTrackNos(state.files);
  const ax = $('#axisSlot'); if (ax) ax.innerHTML = '';
  const area = $('#listArea');
  const foot = $('#listFoot');
  foot.innerHTML = '';
  renderTabs();
  // 전체 보기에서도 모아보기처럼 보기 방식 토글을 윗줄에 올린다
  // 전체 보기에서도 모아보기처럼 보기 방식 토글을 윗줄에 올린다 (하트곡은 평면 목록이라 숨긴다)
  if (state.view === 'all' && ax) ax.innerHTML = state.scope === 'heart' ? '' : folderToggleInline();

  if (state.view === 'playlists') return renderPlaylists();
  if (state.view === 'folders') return renderCollection();
  if (state.view === 'all' && state.folderMode === 'tree') return renderFolders();
  if (state.view === 'notes') return renderNotes();
  if (state.view === 'lyrics') return renderLyricsView();

  const files = visibleFiles();
  if (!files.length) {
    if (!state.files.length) {
      area.innerHTML = emptyHTML({
        icon: '📂', title: '이 폴더에는 오디오 파일이 없어요',
        desc: '연결된 폴더에 mp3 파일이 있는지 확인해 주세요.<br>폴더 ID가 다르면 설정에서 바꿀 수 있어요.',
        actions: `<button class="btn-line primary" data-act="connect">Google 계정 연결</button>`,
      });
    } else {
      area.innerHTML = emptyHTML({
        icon: '🔍', title: '조건에 맞는 파일이 없어요',
        desc: '검색어나 필터를 바꿔 보세요.',
        actions: `<button class="btn-line" data-act="reset-search">검색·필터 초기화</button>`,
      });
    }
    return;
  }

  const sortLabel = SORT_LABELS[state.sort] || SORT_LABELS.recent;
  const summary = filterSummary();
  const listLabel = state.scope === 'heart'
    ? `💗 내 하트곡 ${files.length}곡${sortLabel ? ` · ${sortLabel}` : ''}`
    : `${files.length}개 파일${summary ? ` · ${esc(summary)}` : ''} · ${sortLabel}`;
  area.innerHTML = listHead(listLabel, heartScopeChips())
    + files.map((f) => cardHTML(f)).join('');
  foot.textContent = '';
}

function renderPlaylists() {
  const area = $('#listArea');
  if (state.openPlaylistId === 'fav') {
    const files = state.files.filter((f) => isFav(f.id));
    area.innerHTML = `
      <div class="listhead">
        <button class="mini" data-act="pl-back">‹ 보관함</button>
        <span>즐겨찾기 · ${files.length}개</span>
        ${files.length ? `<span class="listhead-acts"><button type="button" class="mini" data-act="select-mode">${state.selectMode ? '선택 해제' : '선택'}</button></span>` : ''}
      </div>
      ${files.length ? files.map((f) => cardHTML(f)).join('')
        : emptyHTML({ icon: '⭐', title: '즐겨찾기가 비어 있어요', desc: '보이스 카드의 별을 눌러 두면 여기에 모여요.' })}
      ${files.length ? `<div class="btnrow" style="margin:16px 4px 0">
        <button class="btn-secondary" data-act="fav-play">전체 재생</button>
      </div>` : ''}`;
    $('#listFoot').textContent = '';
    return;
  }
  if (state.openPlaylistId === 'offline') {
    const files = state.files.filter((f) => offlineIds.has(f.id))
      .sort((a, b) => displayName(a.name).localeCompare(displayName(b.name), 'ko', { numeric: true }));
    area.innerHTML = `
      <div class="listhead">
        <button class="mini" data-act="pl-back">‹ 보관함</button>
        <span>오프라인 저장 · ${files.length}개</span>
        ${files.length ? `<span class="listhead-acts"><button type="button" class="mini" data-act="select-mode">${state.selectMode ? '선택 해제' : '선택'}</button></span>` : ''}
      </div>
      ${files.length ? files.map((f) => cardHTML(f)).join('')
        : emptyHTML({
          icon: '⬇️', title: '오프라인 저장한 보이스가 없어요',
          desc: '보이스를 골라 <b>오프라인</b>으로 저장하면<br>여기 모여 인터넷 없이도 들을 수 있어요.',
        })}
      ${files.length ? `<div class="btnrow" style="margin:16px 4px 0">
        <button class="btn-secondary" data-act="offline-play">전체 재생</button>
      </div>` : ''}`;
    $('#listFoot').textContent = '';
    return;
  }
  if (state.openPlaylistId) {
    const pl = personal.playlists.find((p) => p.id === state.openPlaylistId);
    if (!pl) { state.openPlaylistId = null; return renderPlaylists(); }
    const files = pl.fileIds.map(fileById).filter(Boolean);
    area.innerHTML = `
      <div class="listhead">
        <button class="mini" data-act="pl-back">‹ 보관함</button>
        <span>${esc(pl.name)} · ${files.length}개</span>
      </div>
      ${files.length ? files.map((f) => cardHTML(f, { playlist: true })).join('')
        : emptyHTML({ icon: '🎵', title: '아직 보이스가 없어요', desc: '보이스의 ⋯ 메뉴에서 이 목록에 담을 수 있어요.' })}
      <div class="btnrow" style="margin:16px 4px 0">
        <button class="btn-secondary" data-act="pl-play">전체 재생</button>
        <button class="btn-secondary btn-danger" data-act="pl-delete">재생목록 삭제</button>
      </div>`;
    $('#listFoot').textContent = '';
    return;
  }

  const favCount = state.files.filter((f) => isFav(f.id)).length;
  const favRow = `
    <button class="pl-row pl-gold" data-act="pl-fav">
      <span class="pl-ico"><svg><use href="#i-star-fill"/></svg></span>
      <span class="pl-name">즐겨찾기</span>
      <span class="pl-count">${favCount}개</span>
      <svg style="width:16px;height:16px;color:var(--muted)"><use href="#i-chevron"/></svg>
    </button>`;
  const offCount = state.files.filter((f) => offlineIds.has(f.id)).length;
  const offRow = `
    <button class="pl-row pl-offline" data-act="pl-offline">
      <span class="pl-ico"><svg><use href="#i-download"/></svg></span>
      <span class="pl-name">오프라인 저장</span>
      <span class="pl-count">${offCount}개</span>
      <svg style="width:16px;height:16px;color:var(--muted)"><use href="#i-chevron"/></svg>
    </button>`;
  const rows = favRow + offRow + personal.playlists.map((p) => `
    <button class="pl-row" data-act="pl-open" data-id="${esc(p.id)}">
      <span class="pl-ico"><svg><use href="#i-list"/></svg></span>
      <span class="pl-name">${esc(p.name)}</span>
      <span class="pl-count">${p.fileIds.length}개</span>
      <svg style="width:16px;height:16px;color:var(--muted)"><use href="#i-chevron"/></svg>
    </button>`).join('');

  area.innerHTML = `
    ${rows}
    <div class="listhead"><span>내 재생목록 ${personal.playlists.length}개</span></div>
    <div style="padding:12px 4px"><button class="btn-secondary" data-act="pl-new">+ 새 재생목록</button></div>`;
}

/** 목록 머리 오른쪽에 붙는 컴팩트 토글 */
function folderToggleInline() {
  const on = state.folderMode === 'tree';
  return `<div class="seg mini-seg" role="group" aria-label="보기 방식">
    <button type="button" class="${on ? '' : 'is-on'}" data-act="folder-mode" data-mode="flat" aria-pressed="${!on}">파일별</button>
    <button type="button" class="${on ? 'is-on' : ''}" data-act="folder-mode" data-mode="tree" aria-pressed="${on}">폴더별</button>
  </div>`;
}

/* ── lazy ID3 covers: one range read per series, shared by its tracks ── */
const coverQueue = [];          // series keys waiting
const coverRep = new Map();     // seriesKey -> representative file id
let coverActive = 0;
let coverIO = null;
let coverMO = null;
let coverScanTimer = 0;

function watchCovers() {
  const area = $('#listArea');
  if (!area) return;
  if (!coverMO) {
    coverMO = new MutationObserver(() => {
      clearTimeout(coverScanTimer);
      coverScanTimer = setTimeout(scanCovers, 80);
    });
    coverMO.observe(area, { childList: true, subtree: true });
  }
  clearTimeout(coverScanTimer);
  coverScanTimer = setTimeout(scanCovers, 60);
}

let coverRetryTimer = 0;
let coverRetries = 0;
function scanCovers() {
  const targets = $$('#listArea [data-cover]:not([data-painted])');
  if (!targets.length) return;
  if (state.mode !== 'live' || !drive.connected) {
    // 연결이 아직 안 붙었을 뿐이다 — 붙을 때까지 천천히 다시 시도한다
    const ready = targets.some((el) => {
      const f = fileById(el.dataset.cover);
      return f && (f.folderCoverId || (f.parentId && coverMap().has(f.parentId)));
    });
    if (!ready) {
      // 커버 id를 아직 모른다 — 연결이 붙을 때까지 천천히 다시 시도한다
      if (coverRetries < 40) {
        coverRetries += 1;
        clearTimeout(coverRetryTimer);
        coverRetryTimer = setTimeout(scanCovers, 800);
      }
      return;
    }
    // id를 아니까 IndexedDB에 저장해 둔 커버로 네트워크 없이도 그린다
    clearTimeout(coverRetryTimer);
    if (!drive.connected) coverRetries = 0;
  }
  if (drive.connected) coverRetries = 0;
  if (!('IntersectionObserver' in window)) {
    for (const el of targets.slice(0, 10)) queueCover(el.dataset.cover);
    return;
  }
  if (coverIO) coverIO.disconnect();
  coverIO = new IntersectionObserver((entries) => {
    for (const en of entries) {
      if (!en.isIntersecting) continue;
      coverIO.unobserve(en.target);
      queueCover(en.target.dataset.cover);
    }
  }, { root: $('#scroller'), rootMargin: '420px 0px' });
  for (const el of targets) coverIO.observe(el);
}

function queueCover(fileId) {
  if (!fileId || state.mode !== 'live') return;
  const file = fileById(fileId);
  if (!file) return;
  const key = seriesKeyOf(file);
  if (seriesCover.has(key)) { paintSeries(key); return; }
  // 폴더에 묻기 전에, 이미 읽어 둔 mp3 안의 아트가 있으면 그것부터 쓴다 (오프라인에서도 커버가 뜬다)
  const own = parsedCache.get(fileId);
  if (own?.thumb || own?.coverUrl) {
    rememberSeriesCover(file, { thumb: own.thumb || own.coverUrl, full: own.coverUrl || own.thumb });
    paintSeries(key);
    return;
  }
  const hasFolderCover = !!(file.folderCoverId || (file.parentId && coverMap().has(file.parentId)));
  const canAskFolder = drive.connected && !!file.parentId && !coverMiss().has(file.parentId);
  // 폴더도 못 물어보고 아는 커버도 없으면 할 수 있는 게 없다
  // (단, 폴더 커버가 없다고 기억해 둔 폴더라도 mp3 안의 아트를 아직 안 읽었으면 한 번은 해 본다)
  if (!canAskFolder && !hasFolderCover
    && (!drive.connected || parsedCache.has(fileId) || cachedEmpty.has(fileId))) return;
  // mp3에 아트가 없다고 기록돼 있어도 폴더 커버는 따로 시도한다
  if (seriesPending.has(key) || coverQueue.includes(key)) return;
  coverQueue.push(key);
  coverRep.set(key, fileId);
  pumpCovers();
}

/* the cover.png in a series folder, downloaded once and kept in IndexedDB */
const coverBlobs = new Map();       // drive image id -> object url
const coverBlobPending = new Map(); // drive image id -> promise

/**
 * 커버 그림은 트랙과 같은 폴더에 있기도 하고, 한 단계 위 시리즈 폴더에 있기도 하다.
 * 가까운 폴더부터 위로 올라가며 처음 만나는 이미지를 쓴다. (루트 폴더는 건너뛴다)
 */
async function coverImageFor(file) {
  const rootId = state.rootId || settings.rootId || '';
  let fid = file?.parentId || '';
  let guard = 0;
  while (fid && fid !== rootId && guard++ < 6) {
    const known = coverMap().get(fid);
    if (known) return known;
    if (coverMiss().has(fid)) { fid = state.folderMap?.get(fid)?.parentId || ''; continue; }
    let img = null;
    let asked = false;
    try {
      img = await drive.folderImage(fid);
      asked = true;                        // 조회 자체는 성공했다
    } catch {}
    if (img?.id) { rememberFolderCover(fid, img.id); return img.id; }
    if (asked) rememberFolderMiss(fid);   // 정말 이미지가 없는 폴더만 기억한다
    fid = state.folderMap?.get(fid)?.parentId || '';
  }
  return null;
}

async function folderCoverInfo(file) {
  let id = file?.folderCoverId || (file?.parentId ? coverMap().get(file.parentId) : null);
  if (!id) id = await coverImageFor(file);
  if (id && file) file.folderCoverId = id;
  if (!id) return null;
  if (coverBlobs.has(id)) return { thumb: coverBlobs.get(id), full: coverBlobs.get(id) };
  if (coverBlobPending.has(id)) return coverBlobPending.get(id);
  const job = (async () => {
    const saved = await db.get('covers', id).catch(() => null);
    if (saved?.blob && String(saved.blob.type || '').startsWith('image/')) {
      const url = URL.createObjectURL(saved.blob);
      coverBlobs.set(id, url);
      return { thumb: url, full: url };
    }
    if (saved) await db.del('covers', id).catch(() => {});
    const blob = await drive.mediaBlob(id);
    const url = URL.createObjectURL(blob);
    coverBlobs.set(id, url);
    db.put('covers', id, { blob }).catch(() => {});
    return { thumb: url, full: url };
  })();
  coverBlobPending.set(id, job);
  try {
    return await job;
  } catch {
    return null;
  } finally {
    coverBlobPending.delete(id);
  }
}

function pumpCovers() {
  while (coverActive < 5 && coverQueue.length) {
    const key = coverQueue.shift();
    const file = fileById(coverRep.get(key));
    if (!file) continue;
    if (seriesCover.has(key)) { paintSeries(key); continue; }
    coverActive += 1;
    seriesPending.add(key);
    folderCoverInfo(file)
      .then(async (folderCov) => {
        if (folderCov) {
          rememberSeriesCover(file, folderCov);
          paintSeries(key);
          return;
        }
        // 폴더에 커버가 없다 — mp3 안의 아트로 넘어간다 (이미 없다고 아는 파일은 건너뛴다)
        if (cachedEmpty.has(file.id)) return;
        const p = await loadParsed(file).catch(() => null);
        const info = p && (p.thumb || p.coverUrl)
          ? { thumb: p.thumb || p.coverUrl, full: p.coverUrl || p.thumb }
          : null;
        if (info) {
          rememberSeriesCover(file, info);
          paintSeries(key);
        }
      })
      .catch(() => {})
      .finally(() => {
        coverActive -= 1;
        seriesPending.delete(key);
        pumpCovers();
      });
  }
}

/** Paint every rendered cover element that belongs to this series. */
function paintSeries(key) {
  const info = seriesCover.get(key);
  if (!info) return;
  const url = safeImgUrl(info.thumb || info.full);
  if (!url) return;
  for (const el of $$('#listArea [data-cover]')) {
    if (el.dataset.painted === '1') continue;
    const f = fileById(el.dataset.cover);
    if (!f || seriesKeyOf(f) !== key) continue;
    el.dataset.painted = '1';
    el.innerHTML = `<img src="${esc(url)}" alt="" loading="lazy" decoding="async" />`;
    const img = el.querySelector('img');
    if (img) img.addEventListener('error', () => {
      seriesCover.delete(key);
      el.dataset.painted = '';
      el.innerHTML = '';
      queueCover(el.dataset.cover);
    }, { once: true });
  }
  // 지금 재생 중인 곡의 시리즈 커버가 막 도착했으면 미니플레이어·잠금화면도 바로 바꾼다
  if (player?.current && seriesKeyOf(player.current) === key) refreshPlayingMedia();
}

/** 지금 재생 중인 곡의 커버를 미니플레이어·잠금화면에 다시 반영한다 (커버가 늦게 도착했을 때) */
function refreshPlayingMedia() {
  if (!player?.current) return;
  try { player.refreshArtwork?.(); } catch {}
  try { player.emit(); } catch {}
}

/** 분류 폴더 이름(보이스 드라마 등)은 라이버가 아니다 */
function isCategoryName(name) {
  return NON_LIVER.test(liverKey(name)) || /ボイスドラマ|보이스\s*드라마|voice\s*drama/i.test(String(name || ''));
}

/** 개인 보이스 폴더가 있는 라이버 이름(폴더명)으로 통일한다 */
function canonicalLiverName(name) {
  const n = normName(liverKey(name));
  if (!n) return name;
  const hit = liverFolderNames().find((fn) => normName(liverKey(fn)) === n);
  return hit || name;
}

function collectLivers() {
  const map = new Map();
  const units = unitNames();
  const isCategory = isCategoryName;
  // 개인 보이스 폴더에 실제 파일이 1개라도 있는 라이버만 목록에 남긴다
  const personalLivers = new Set();
  for (const f of state.files) {
    if (f.personal) continue;
    if (!f.notLiver && f.liver && isLiverName(liverKey(f.liver))) personalLivers.add(f.liver);
  }
  for (const f of state.files) {
    if (f.personal) continue;
    for (const liver of liversOf(f)) {
      if (isCategory(liver) && !units.has(liver)) continue;   // 보이스 드라마 폴더는 라이버가 아니다
      if (!units.has(liver) && !personalLivers.has(liver)) continue;   // 개인 보이스가 없는 라이버는 숨긴다
      map.set(liver, (map.get(liver) || 0) + 1);
    }
    for (const unit of unitsOf(f, units)) map.set(unit, (map.get(unit) || 0) + 1);
  }
  const rank = (name) => (units.has(name) ? 1 : isLiverName(name) ? 0 : 2);
  return [...map.entries()].sort((a, b) => rank(a[0]) - rank(b[0]) || a[0].localeCompare(b[0], 'ko', { numeric: true }));
}

function currentLiver(livers) {
  const wanted = state.collectionLiver || personal.lastLiver || '';
  if (wanted && livers.some(([l]) => l === wanted)) return wanted;
  return livers.length ? livers[0][0] : '';
}

function liverInitial(name) {
  const m = String(name || '').match(/[\uAC00-\uD7A3A-Za-z\u3041-\u3096\u30A1-\u30F6\u4E00-\u9FAF0-9]/);
  return m ? m[0] : '\u266A';
}

/* ── 라이버 컬러 ──
   각 라이버의 공식 메인 컬러(니지산지 공식 사이트 프로필 배경색 / 펜라이트 색)를 쓴다.
   표에 없는 라이버는 이름에서 만든 색으로 대신하고, 공식 컬러가 확인되면 여기에 추가한다. */
const LIVER_COLORS = {
  '甲斐田晴': '#4DD7E3',
  '緋八マナ': '#64C8F0',
  '風楽奏斗': '#FAD246',
  '魁星': '#0C6F72',
  '酒寄颯馬': '#BA6EA5',
  '葛葉': '#ACA7BB',
  '花籠つばさ': '#818FBF',
  '篠宮ゆの': '#AAD9F4',
  '神永タイガ': '#E4D571',
  '皇れお': '#EEB1CC',
  '渚トラウト': '#77B6C2',
  '榊ネス': '#C2AAE6',
  '山田龍一郎': '#82ACC8',
  '塚原大地': '#4A4A5C',
  '城瀬いすみ': '#E5E2F6',
  '叶': '#ABD3D8',
  '伊波ライ': '#DCFF50',
  'エクス・アルビオ': '#5C9BBC',
  // FAC2RS(ファクトゥールズ) — 공식 키 컬러 (리ュール #FFBDC2 · ロビュスト #AED8F9)
  'リュール・ファクトゥール': '#FFBDC2',
  'ロビュスト・ファクトゥール': '#AED8F9',
};

/** 라이버 데뷔일 — にじさんじ 공식 라이버 목록의 데뷔일 */
const LIVER_DEBUT = {
  '叶': '2018-05-02',
  '葛葉': '2018-07-30',
  'エクス・アルビオ': '2019-05-17',
  '甲斐田晴': '2020-04-02',
  '風楽奏斗': '2022-07-13',
  '緋八マナ': '2023-03-30',
  '伊波ライ': '2023-04-26',
  '魁星': '2024-03-12',
  '榊ネス': '2024-03-12',
  '酒寄颯馬': '2024-08-13',
  '渚トラウト': '2024-08-13',
  '皇れお': '2025-09-17',
  '篠宮ゆの': '2025-09-17',
  '城瀬いすみ': '2025-09-17',
  '花籠つばさ': '2025-09-17',
  '塚原大地': '2026-04-19',
  '神永タイガ': '2026-08-27',
  '山田龍一郎': '2026-08-27',
  'リュール・ファクトゥール': '2026-11-27',
  'ロビュスト・ファクトゥール': '2026-11-27',
  '不破湊': '2019-11-28',
  '佐伯イッテツ': '2023-03-30',
  '赤城ウェン': '2023-03-30',
  '宇佐美リト': '2023-03-30',
  '星導ショウ': '2023-04-26',
  '小柳ロウ': '2023-04-26',
  '叢雲カゲツ': '2023-04-26',
  '七瀬すず菜': '2024-08-13',
  '早乙女ベリー': '2024-08-13',
  '雲母たまこ': '2024-08-13',
};

/** 이름에서 데뷔일을 찾는다 — 모르는 이름은 뒤로 */
function debutOf(name) {
  const key = liverKey(String(name || '')).normalize('NFC');
  if (LIVER_DEBUT[key]) return LIVER_DEBUT[key];
  const hit = Object.keys(LIVER_DEBUT).find((k) => {
    const kk = k.normalize('NFC');
    return key.includes(kk) || kk.includes(key);
  });
  return hit ? LIVER_DEBUT[hit] : '';
}

/** 데뷔순 정렬 — 'old'는 오래된 순, 'new'는 최신 순 */
function sortByDebut(rows, order) {
  return rows.slice().sort((a, b) => {
    const da = debutOf(a[0]) || '9999-99-99';
    const db = debutOf(b[0]) || '9999-99-99';
    const c = da.localeCompare(db) || a[0].localeCompare(b[0], 'ko', { numeric: true });
    return order === 'new' ? -c : c;
  });
}

/** '甲斐田晴(카이다 하루)' → '甲斐田晴' */
/** 보이스 드라마·원본 백업처럼 라이버가 아닌 분류 폴더 */
const NON_LIVER = /^(보이스\s*드라마|ボイスドラマ|원본\s*백업|기타)$/;

function isLiverName(name) {
  // 'ボイスドラマ(보이스 드라마)'처럼 괄호에 한국어 병기가 붙어도 분류 폴더로 알아본다
  const n = liverKey(String(name || '').trim());
  if (!n) return false;
  if (NON_LIVER.test(n)) return false;
  if (/^00[_\s]/.test(n)) return false;
  return true;
}

/** '緋八マナ'·'히바치 마나'·'Hibachi Mana' 같은 표기를 하나로 맞춘다 */
function normName(x) {
  return String(x || '').normalize('NFKC').toLowerCase().replace(/[\s_\-·・.()\[\]]/g, '');
}

const LIVER_ALIASES_EXTRA = {
  '甲斐田晴': ['kaida haru'],
  '緋八マナ': ['hibachi mana', 'ひばちまな'],
  '風楽奏斗': ['fura kanato', '카나토'],
  '魁星': ['kaisei'],
  '酒寄颯馬': ['sakayori soma'],
  '葛葉': ['kuzuha', '쿠즈하'],
  '花籠つばさ': ['hanakago tsubasa'],
  '篠宮ゆの': ['shinomiya yuno'],
  '神永タイガ': ['kaminaga taiga', '타이가'],
  '皇れお': ['sumeragi leo'],
  '渚トラウト': ['nagisa trout'],
  '榊ネス': ['sakaki ness'],
  '山田龍一郎': ['yamada ryuichiro'],
  '塚原大地': ['tsukahara daichi'],
  '城瀬いすみ': ['shirose isumi'],
  '叶': ['kanae', '카나에'],
  '伊波ライ': ['inami rai'],
  'エクス・アルビオ': ['ex albio'],
  'リュール・ファクトゥール': ['lueur facteur', '뤼에르 파크퇴르', '뤼에르 팍퇴르'],
  'ロビュスト・ファクトゥール': ['robuste facteur', '로뷔스트 파크퇴르', '로뷔스트 팍퇴르'],
};

/** 라이버 표시 이름 → 비교용 별칭들 */
function liverAliases(name) {
  const key = liverKey(name);
  const kr = (String(name).match(/\(([^)]+)\)\s*$/) || [])[1] || '';
  const list = [key, kr, ...(LIVER_ALIASES_EXTRA[key] || [])];
  return [...new Set(list.map(normName).filter(Boolean))];
}

/** 보이스 드라마처럼 분류 폴더에 있는 파일은 아직 태그를 안 읽었을 수 있다 — 뒤에서 읽어 라이버를 채운다 */
let liverScanRunning = false;
/** fetch 계열이 응답 없이 매달리면 다음 파일로 넘어가기 위한 제한 시간 */
function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms)),
  ]);
}

/**
 * 분류 폴더(보이스 드라마 등) 파일은 개수 제한 없이 끝까지 읽는다.
 * 한 파일이 응답 없이 매달려도 나머지가 막히지 않게 파일별 제한 시간을 두고, 3개씩 병렬로 읽는다.
 */
async function scanCategoryLivers() {
  if (liverScanRunning || state.mode !== 'live') return;
  liverScanRunning = true;
  try {
    const todo = state.files.filter((f) => f.notLiver && !parsedCache.has(f.id) && !cachedEmpty.has(f.id));
    if (!todo.length) return;
    const unitsBefore = unitNames().size;
    const queue = todo.slice();
    let read = 0;
    const worker = async () => {
      while (queue.length) {
        const target = queue.shift();
        const p = await withTimeout(loadParsed(target, { network: true }), 20000).catch(() => null);
        target._liverTried = false;
        if (p) read += 1;
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    if (read || unitNames().size !== unitsBefore) {
      renderList();
      if (ui.sheet === 'liver') openLiverSheet();
    }
    syncIndexAuto().catch(() => {});
  } finally {
    liverScanRunning = false;
  }
}

/** 라이버 폴더 이름들 (보이스 드라마·원본 백업 같은 분류 폴더 제외) */
let liverNamesCache = { key: '', names: [] };
function liverFolderNames() {
  const key = `${state.files.length}|${state.folders.length}|${state.rootId || ''}|${state.cachedAt || ''}`;
  if (liverNamesCache.key === key) return liverNamesCache.names;
  const out = new Set();
  for (const f of state.files) {
    const name = f.liver || '';
    if (isLiverName(liverKey(name))) out.add(name);
  }
  liverNamesCache = { key, names: [...out] };
  return liverNamesCache.names;
}

/**
 * 태그에 유닛 이름만 적혀 있는 보이스 드라마도 참여 라이버에게 보이게 한다.
 * (예: TPE2=Oriens / TPE1 비어 있음 → 緋八マナ 모아보기에도 뜨게)
 * 실제 공식 유닛 멤버만 적고, 이 드라이브에 폴더가 있는 라이버만 붙는다.
 */
const UNIT_MEMBERS = [
  // Heroes of the East는 별개 유닛이 아니라 Oriens다 — 표시 이름을 Oriens 하나로 모은다
  { name: 'Oriens', keys: ['oriens', 'オリエンス', '오리엔스', 'heroes of the east', 'ヒーローズオブジイースト'],
    members: ['佐伯イッテツ', '赤城ウェン', '宇佐美リト', '緋八マナ'] },
  { name: 'MECHATU-A', keys: ['mechatu-a', 'メカツアー', 'メカツア', '메카츠아'],
    members: ['佐伯イッテツ', '赤城ウェン', '宇佐美リト', '緋八マナ', '星導ショウ', '小柳ロウ', '伊波ライ', '叢雲カゲツ'] },
  { name: 'アニキとコブン', keys: ['アニキとコブン', 'アニコブ', 'aniki to kobun'],
    members: ['不破湊', '甲斐田晴'] },
  { name: 'Speciale', keys: ['speciale', 'スペシャル', '스페시알레'],
    members: ['七瀬すず菜', '早乙女ベリー', '雲母たまこ', '酒寄颯馬', '渚トラウト'] },
  { name: 'すぷれあ', keys: ['すぷれあ', 'スプレア', 'splare', '스푸레아', '스프레아', 'スプレヤ', 'ほしの学園'],
    members: ['皇れお', '篠宮ゆの', '城瀬いすみ', '花籠つばさ'] },
];

/**
 * 태그에서 라이버를 알아볼 명단 — 폴더가 있는 라이버 + 데뷔일·공식색 표에 있는 라이버.
 * 폴더가 없는 라이버(예: 오리엔스 佐伯イッテツ 등)가 드라마 참여자에서 빠지지 않게 한다.
 */
function liverRoster() {
  const names = liverFolderNames().slice();
  const seen = new Set(names.map((n) => normName(liverKey(n))));
  for (const src of [LIVER_COLORS, LIVER_DEBUT]) {
    for (const n of Object.keys(src)) {
      const k = normName(liverKey(n));
      if (!k || seen.has(k)) continue;
      seen.add(k);
      names.push(n);
    }
  }
  return names;
}

/** 아티스트 태그(TPE1)에 적힌 참여 라이버를 그대로 읽는다 — 명단을 표에 적어 두지 않는다 */
function participantsOf(f) {
  const p = parsedCache.get(f.id) || {};
  const parts = String(p.artist || '').split(/\s*[/,·]\s*/).map((x) => x.trim()).filter(Boolean);
  if (parts.length < 2) return [];
  const names = liverRoster();
  const out = [];
  for (const part of parts) {
    const n = normName(part);
    if (!n) continue;
    const hit = names.find((name) => liverAliases(name).some((a) => a && (a === n || (a.length > 1 && n.includes(a)) || (n.length > 1 && a.includes(n)))));
    if (hit && !out.includes(hit)) out.push(hit);
  }
  return out;
}

/** 이 파일이 들어가는 라이버들 — 태그에 적힌 참여 라이버 → 폴더·파일명 → 분류 폴더 순서로 찾는다 */
function liversOf(f) {
  if (!f) return [];
  if (f.personal) return [];   // 내 하트곡은 라이버 보이스가 아니다
  const own = f.liver || '기타';
  if (isLiverName(liverKey(own))) return [own];
  if (f._liverTried) return f._livers || [own];
  const tagged = participantsOf(f);
  if (tagged.length) { f._livers = tagged; f._liverTried = true; return tagged; }
  // 태그가 비어 있는 보이스 드라마 — 폴더·그룹 태그로 유닛을 찾아 그 멤버를 참여자로 둔다
  const unit = unitOfFile(f);
  const members = UNIT_MEMBERS.find((e) => e.name === unit);
  if (members && members.members.length) {
    const list = members.members.map(canonicalLiverName);
    f._livers = list; f._liverTried = true; return list;
  }
  const p = parsedCache.get(f.id) || {};
  const names = liverFolderNames();
  const hay = normName([p.album, displayName(f.name), (f.path || []).slice(1).join(' ')].join(' '));
  const hits = names.filter((name) => liverAliases(name).some((a) => a && hay.includes(a)));
  if (hits.length) { f._livers = hits; f._liverTried = true; return hits; }
  return isCategoryName(own) ? [] : [own];
}

/** 여러 라이버가 함께 낸 보이스인가 — 아티스트에 구분자가 있거나 2명 이상이 귀속된다 */
function isGroupVoiceFile(f, p = null) {
  const parsed = p || parsedCache.get(f.id) || {};
  if (/[/,·]/.test(String(parsed.artist || ''))) return true;
  try { return liversOf(f).length >= 2; } catch (e) { return false; }
}

/* ── 통합 목차(_niji_voice_index.json) ──────────────────────────── */
const INDEX_NAME = '_niji_voice_index.json';
let indexInfo = { at: '', items: 0, missing: 0, units: [] };
let indexState = { at: '', added: 0, changed: 0, removed: 0, error: '' };
let indexSyncing = false;

/** 목차에 넣을 데이터 — 남의 비공개 메모 같은 건 절대 넣지 않는다 */
function buildIndexData() {
  const table = collectUnits();
  const rows = [];
  for (const f of state.files) {
    if (f.personal) continue;   // 내 하트곡은 공유 목차에 넣지 않는다
    const p = parsedCache.get(f.id) || {};
    const units = unitsOf(f);
    const basis = units.length ? ((table.get(units[0]) || {}).basis || 'tag') : 'none';
    const missing = [];
    if (!p.artist) missing.push('TPE1');
    if (!p.albumArtist) missing.push('TPE2');
    if (!p.album) missing.push('TALB');
    rows.push({
      fileId: f.id,
      name: f.name,
      path: (f.path || []).join(' / '),
      album: p.album || '',
      track: p.track || '',
      unit: units.join(', '),
      livers: String(p.artist || '').split(/\s*[/,·]\s*/).map((x) => x.trim()).filter(Boolean),
      tags: { TPE1: !!p.artist, TPE2: !!p.albumArtist, TALB: !!p.album },
      missing,
      basis,
    });
  }
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    counts: {
      files: rows.length,
      folders: state.folders.length,
      units: [...collectUnits().keys()],
      missingTags: rows.filter((r) => r.missing.length).length,
    },
    items: rows,
  };
}

async function writeIndex({ quiet = false } = {}) {
  if (!drive.connected) { if (!quiet) toast('드라이브 연결이 필요해요', { err: true }); return null; }
  const data = buildIndexData();
  const text = JSON.stringify(data, null, 1);
  const found = await drive.findChildByName(state.rootId, INDEX_NAME);
  if (found) await drive.updateJsonFile(found.id, text);
  else await drive.createJsonFile(state.rootId, INDEX_NAME, text);
  indexInfo = { at: data.updatedAt, items: data.counts.files, missing: data.counts.missingTags, units: data.counts.units };
  if (!quiet) toast(`목차를 새로 만들었어요 — ${indexInfo.items}개 항목`);
  return data;
}

function renderIndexState() {
  const el = $('#indexState');
  if (!el) return;
  el.textContent = indexState.error
    ? `마지막 자동 갱신 실패: ${indexState.error}`
    : indexState.at
      ? `자동 갱신 ${esc(fmtDate(indexState.at))} · +${indexState.added} / ~${indexState.changed} / -${indexState.removed}`
      : '아직 자동 갱신 기록이 없어요';
}

/**
 * 새로고침 뒤 목차를 증분으로 맞춘다.
 *  - 바뀐 게 없으면 파일을 다시 쓰지 않는다 (불필요한 쓰기·충돌 방지)
 *  - 공유 드라이브라 저장 직전에 원격 modifiedTime이 달라졌으면 다시 읽어 병합한다
 *  - 실패는 조용히 넘기지 않고 설정에 사유를 남긴다
 */
async function syncIndexAuto({ full = false } = {}) {
  if (!drive.connected || state.mode !== 'live' || indexSyncing) return null;
  indexSyncing = true;
  try {
    const found = await drive.findChildByName(state.rootId, INDEX_NAME);
    let prev = null;
    let prevMod = '';
    if (found && !full) {
      prevMod = found.modifiedTime || '';
      try { prev = JSON.parse(await drive.getText(found.id)); } catch { prev = null; }
    }
    const next = buildIndexData();
    let added = 0;
    let changed = 0;
    let removed = 0;
    if (prev && Array.isArray(prev.items)) {
      const map = new Map(prev.items.map((it) => [it.fileId, it]));
      for (const it of next.items) {
        const old = map.get(it.fileId);
        if (!old) added += 1;
        else if (old.name !== it.name || old.album !== it.album || old.unit !== it.unit || old.track !== it.track) changed += 1;
        map.delete(it.fileId);
      }
      removed = map.size;
      if (!added && !changed && !removed) {
        indexState = { at: prev.updatedAt || indexState.at, added: 0, changed: 0, removed: 0, error: '' };
        indexInfo = { at: indexState.at, items: next.counts.files, missing: next.counts.missingTags, units: next.counts.units };
        renderIndexState();
        return { added: 0, changed: 0, removed: 0 };
      }
    }
    if (found && prevMod) {
      const meta = await drive.getFileMeta(found.id, 'id,modifiedTime').catch(() => null);
      if (meta && meta.modifiedTime && meta.modifiedTime !== prevMod) {
        // 그 사이 다른 사람이 고쳤다 — 한 번 더 읽어 최신 상태를 확인한 뒤 덮어쓴다
        await drive.getText(found.id).catch(() => {});
      }
    }
    const text = JSON.stringify(next, null, 1);
    if (found) await drive.updateJsonFile(found.id, text);
    else await drive.createJsonFile(state.rootId, INDEX_NAME, text);
    indexState = { at: next.updatedAt, added, changed, removed, error: '' };
    indexInfo = { at: next.updatedAt, items: next.counts.files, missing: next.counts.missingTags, units: next.counts.units };
    renderIndexState();
    return { added, changed, removed };
  } catch (e) {
    indexState = { ...indexState, error: String(e?.message || e) };
    renderIndexState();
    return null;
  } finally {
    indexSyncing = false;
  }
}

/** 앱을 열 때 목차가 있으면 먼저 읽어 두고, 마지막 갱신 시각을 보여 준다 */
async function readIndexHead() {
  try {
    if (!drive.connected) return;
    const found = await drive.findChildByName(state.rootId, INDEX_NAME);
    if (!found) return;
    const data = JSON.parse(await drive.getText(found.id));
    indexInfo = {
      at: data.updatedAt || '', items: data.counts?.files || (data.items || []).length,
      missing: data.counts?.missingTags || 0, units: data.counts?.units || [],
    };
  } catch {}
}

/** 유닛 표시 이름 하나로 정리한다 (Heroes of the East → Oriens) */
function unitCanonical(name) {
  const raw = String(name || '').trim();
  const n = normName(raw);
  const bare = normName(liverKey(raw));
  for (const e of UNIT_MEMBERS) {
    if (e.keys.some((k) => { const kn = normName(k); return kn && (kn === n || kn === bare); })) return e.name;
  }
  return raw;
}

/**
 * 분류 폴더 아래 하위 폴더 이름에서 유닛 이름을 뽑는다.
 * '2025_Oriens_学パロ…' → 'Oriens', 'すぷれあ(스푸레아)' → 'すぷれあ'
 * 개인 라이버 폴더 이름과 겹치면 유닛이 아니다.
 */
function unitsFromPath(f, liverNorms = null, parsed = null) {
  const norms = liverNorms || new Set(liverFolderNames().flatMap(liverAliases));
  const p = parsed || parsedCache.get(f.id) || {};
  // 확신 근거: 표에 있는 유닛 이름과 같거나, TPE1에 라이버가 2명 이상 적혀 있을 때만
  const manyLivers = String(p.artist || '').split(/[/,·]/).map((x) => x.trim()).filter(Boolean).length >= 2;
  const segs = (Array.isArray(f?.path) ? f.path : []).slice(1);
  // 그룹 보이스는 `ボイスドラマ` 폴더 안에 모아 둔다 — 그 안에 있으면 일단 그룹 보이스다.
  const inDrama = segs.some((s) => /ボイスドラマ|보이스\s*드라마|voice\s*drama/i.test(String(s || '')));
  const out = [];
  for (const seg of segs) {
    // '2025_Oriens_…'·'01_작품명'처럼 앞에 붙은 연도·번호를 뗀다
    const raw = String(seg || '').replace(/^((19|20)\d{2}|\d{1,2})[_\s\-]+/, '').trim();
    if (!raw) continue;
    const cand = raw.split('_')[0].trim();
    if (!cand) continue;
    const n = normName(cand);
    const bare = normName(liverKey(cand));
    if (!n || n.length < 2) continue;
    if (norms.has(n) || (bare && norms.has(bare))) continue;          // 개인 라이버 이름
    if (/^(ボイスドラマ|보이스드라마|원본백업|기타|その他)$/.test(bare)) continue;
    const table = UNIT_MEMBERS.find((e) => e.keys.some((k) => { const kn = normName(k); return kn && (kn === n || n.includes(kn)); }));
    if (!table && !manyLivers && !inDrama) continue;   // 확신이 없는 폴더는 유닛에 넣지 않는다 (미분류로 둔다)
    // 표에 있는 이름이 폴더명에 들어 있으면 표의 표시 이름을 쓴다 ('…ほしの学園文化祭' → すぷれあ)
    const name = table ? table.name : unitCanonical(cand);
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

/**
 * 유닛 목록 — 표에 없어도 폴더명·TPE2만으로 잡는다.
 * 근거(basis): folder(폴더명) · tpe2(그룹 아티스트 태그) · table(UNIT_MEMBERS)
 * 결과는 파일 목록·태그 캐시가 같으면 그대로 재사용한다 (다시 열어도 유지).
 */
let unitCache = { key: '', map: new Map() };
function collectUnits() {
  const key = `${state.files.length}|${parsedCache.size}|${state.folders.length}|${state.rootId}|${state.cachedAt}`;
  if (unitCache.key === key) return unitCache.map;
  const liverNorms = new Set(liverFolderNames().flatMap(liverAliases));
  const map = new Map();   // 이름 -> { basis, ids }
  const rank = (b) => (b === 'folder' ? 0 : b === 'tpe2' ? 1 : 2);
  const add = (name, basis, f) => {
    if (!name) return;
    const cur = map.get(name);
    if (!cur) { map.set(name, { basis, ids: new Set([f.id]) }); return; }
    cur.ids.add(f.id);
    if (rank(basis) < rank(cur.basis)) cur.basis = basis;
  };
  for (const f of state.files) {
    if (f.personal) continue;   // 개인 하트곡은 유닛 판정 대상이 아니다
    const p = parsedCache.get(f.id) || {};
    const group = isGroupVoiceFile(f, p) || !!f.notLiver
      || (Array.isArray(f?.path) ? f.path : []).some((s) => /ボイスドラマ|보이스\s*드라마|voice\s*drama/i.test(String(s || '')));
    if (!group) continue;
    // 1순위: 그룹 아티스트(TPE2) 태그
    let fromTag = 0;
    const tpe2 = String(p.albumArtist || '').split(/\s*[/,·]\s*/).map((x) => x.trim()).filter(Boolean);
    for (const raw of tpe2) {
      const n = normName(raw);
      const bare = normName(liverKey(raw));
      if (!n || liverNorms.has(n) || (bare && liverNorms.has(bare))) continue;
      add(unitCanonical(raw), 'tpe2', f);
      fromTag += 1;
    }
    // 2순위: 태그가 비었을 때만 폴더명으로 추정 (추정한 파일은 근거를 'folder'로 남긴다)
    if (!fromTag) for (const name of unitsFromPath(f, liverNorms, p)) add(name, 'folder', f);
    const hay = normName([p.albumArtist, p.album, p.artist, (f.path || []).slice(1).join(' ')].join(' '));
    for (const e of UNIT_MEMBERS) {
      if (!e.keys.some((k) => { const kn = normName(k); return kn && hay.includes(kn); })) continue;
      if (liverNorms.has(normName(e.name))) continue;
      add(e.name, 'table', f);
    }
  }
  unitCache = { key, map };
  return map;
}

function unitNames() {
  try { return new Set(collectUnits().keys()); } catch { return new Set(); }
}

/** 이 파일이 속한 유닛들 */
function unitOfFile(f) {
  const list = unitsOf(f);
  return list.length ? list[0] : '';
}

function unitsOf(f) {
  const out = [];
  for (const [name, info] of collectUnits()) if (info.ids.has(f.id)) out.push(name);
  return out;
}

function liverKey(name) {
  // 폴더명이 자모 분리(NFD)로 저장된 경우가 있어 붙여 준다 — 'ば'가 'は'+'゙'로 들어오면 이름 매칭이 빗나간다
  const norm = String(name || '').normalize('NFC');
  return norm.replace(/\s*\([^)]*\)\s*$/, '').normalize('NFC').trim();
}

function hashHue(name) {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) | 0;
  return Math.abs(h) % 360;
}

function hexToRgb(hex) {
  const v = hex.replace('#', '');
  return [parseInt(v.slice(0, 2), 16), parseInt(v.slice(2, 4), 16), parseInt(v.slice(4, 6), 16)];
}
const blend = (a, b, t) => Math.round(a + (b - a) * t);
const rgbCss = (c) => `rgb(${c[0]} ${c[1]} ${c[2]})`;

/** 공식 컬러 → 아바타 배경(옅게)·글자(진하게) */
function liverTone(name) {
  if (!isLiverName(liverKey(name))) {
    return 'background:#eef0f4;color:#5b6270';
  }
  const hex = LIVER_COLORS[liverKey(name)];
  if (hex) {
    const c = hexToRgb(hex);
    const bg = c.map((v) => blend(v, 255, 0.86));
    const fg = c.map((v) => blend(v, 0, 0.42));
    return `background:${rgbCss(bg)};color:${rgbCss(fg)}`;
  }
  // 공식 키 컬러를 모르는 이름은 색을 지어내지 않는다 (중립색으로 둔다)
  return 'background:#eef0f4;color:#5b6270';
}

function seriesTileHTML(group) {
  const coverFile = group.files.find((f) => coverInfoFor(f)) || group.files[0];
  const cov = coverInfoFor(coverFile);
  const playing = group.files.some((f) => player?.current?.id === f.id);
  return `<button type="button" class="tile ${playing ? 'is-playing' : ''}" data-act="open-series" data-title="${esc(group.title)}" data-liver="${esc(group.liver || '')}" data-ids="${esc(group.files.map((f) => f.id).join(','))}">
    <span class="tile-cov">
      <span class="cov-box" data-cover="${esc(coverFile ? coverFile.id : '')}"${cov ? ' data-painted="1"' : ''}>${cov ? `<img src="${esc(cov.thumb || cov.full)}" alt="" loading="lazy" decoding="async" />` : `<span class="cov-fallback">${esc((group.title || '?').trim().charAt(0))}</span>`}</span>
      ${group.files.length > 1 ? `<span class="tile-badge">${group.files.length}</span>` : ''}
      <span class="tile-play"><svg><use href="${playing && player?.isPlaying ? '#i-pause' : '#i-play'}"/></svg></span>
    </span>
    <span class="tile-name">${esc(group.title)}</span>
  </button>`;
}

/** group the selected liver's voices into series, kept in year sections */
/** 모아보기 정렬 — 'recent'(최근에 올라온 시리즈) · 'name'(이름순) · 'count'(보이스 많은 순) */
function seriesSortMode() {
  return ['name', 'count', 'recent'].includes(personal.seriesSort) ? personal.seriesSort : 'recent';
}

function latestTimeOf(files) {
  let best = '';
  for (const f of files) {
    const t = f.createdTime || f.modifiedTime || '';
    if (t > best) best = t;
  }
  return best;
}

function groupLatest(group) {
  return latestTimeOf(group.files);
}

function collectionGroups(liver) {
  const units = unitNames();
  const base = filteredFiles();
  const files = units.has(liver)
    ? base.filter((f) => unitsOf(f, units).includes(liver))
    : base.filter((f) => liversOf(f).includes(liver));
  const years = new Map();
  for (const f of files) {
    const y = f.year || '연도 미분류';
    const title = seriesNameOf(f) || displayName(f.name);
    if (!years.has(y)) years.set(y, new Map());
    const g = years.get(y);
    if (!g.has(title)) g.set(title, { title, year: y, liver, files: [] });
    g.get(title).files.push(f);
  }
  const yearKeys = [...years.keys()].sort((a, b) => {
    const an = /^\d{4}$/.test(a), bn = /^\d{4}$/.test(b);
    if (an && bn) return b.localeCompare(a);
    if (an !== bn) return an ? -1 : 1;   // 연도 미분류는 맨 끝으로
    return String(a).localeCompare(String(b), 'ko');
  });
  const mode = seriesSortMode();
  const sortGroups = (list) => {
    const withFiles = list.map((g) => ({
      ...g,
      files: g.files.slice().sort((a, b) => displayName(a.name).localeCompare(displayName(b.name), 'ko', { numeric: true })),
    }));
    if (mode === 'count') return withFiles.sort((a, b) => b.files.length - a.files.length
      || a.title.localeCompare(b.title, 'ko', { numeric: true }));
    if (mode === 'recent') return withFiles.sort((a, b) => groupLatest(b).localeCompare(groupLatest(a))
      || a.title.localeCompare(b.title, 'ko', { numeric: true }));
    return withFiles.sort((a, b) => a.title.localeCompare(b.title, 'ko', { numeric: true }));
  };
  // 최근순일 때는 연도를 최근 연도부터, 나머지는 연도 묶음을 그대로 둔다
  const orderedYears = mode === 'recent' ? yearKeys.slice().sort((a, b) => {
    const ay = /^\d{4}$/.test(a), by = /^\d{4}$/.test(b);
    if (ay && by) return b.localeCompare(a);
    if (ay !== by) return ay ? -1 : 1;
    return 0;
  }) : yearKeys;
  const byYear = orderedYears.map((year) => ({ year, groups: sortGroups([...years.get(year).values()]) }));
  return { byYear, groups: byYear.flatMap((s) => s.groups) };
}

/** short label for a liver chip: the Korean part when the name carries it */
function liverShort(name) {
  const m = String(name || '').match(/\(([^)]+)\)\s*$/);
  return m ? m[1] : String(name || '');
}

/** favorite livers, in the order the user pinned them */
function favLivers() {
  const set = new Set(collectLivers().map(([name]) => name));
  return (personal.favLivers || []).filter((name) => set.has(name));
}

function isFavLiver(name) { return (personal.favLivers || []).includes(name); }

function setFavLiver(name, on) {
  const list = (personal.favLivers || []).filter((n) => n !== name);
  personal.favLivers = on ? [name, ...list] : list;
  savePersonal();
}

/** the pinned livers, shown above everything else in the collection */
function favLiverStrip(cur) {
  const names = favLivers();
  if (!names.length) return '';
  return `<div class="fav-strip-wrap">
    <div class="fav-strip-head">즐겨 듣는 라이버</div>
    <div class="fav-strip">${names.map((name) => {
      const n = state.files.filter((f) => liversOf(f).includes(name) || unitsOf(f).includes(name)).length;
      return `<button type="button" class="fav-liver ${name === cur ? 'is-on' : ''}" data-act="sel-liver" data-liver="${esc(name)}">
        <span class="fl-av" style="${liverTone(name)}">${esc(liverInitial(name))}</span>
        <span class="fl-name">${esc(liverShort(name))}</span>
        <span class="fl-n">${n}</span>
      </button>`;
    }).join('')}</div>
  </div>`;
}

/** the one liver the collection is showing */
function displayLivers() {
  const available = collectLivers();
  const wanted = state.collectionLiver || personal.lastLiver || '';
  const hit = available.find(([name]) => name === wanted);
  return hit ? [hit] : (available.length ? [available[0]] : []);
}

function axisBar() {
  const ax = state.collectionAxis === 'theme' ? 'theme' : 'liver';
  return `<div class="seg axis">
    <button type="button" class="${ax === 'liver' ? 'is-on' : ''}" data-act="col-axis" data-axis="liver">라이버별</button>
    <button type="button" class="${ax === 'theme' ? 'is-on' : ''}" data-act="col-axis" data-axis="theme">테마별</button>
  </div>`;
}

/** 테마 = 시리즈명·EX·내가 단 태그. 연도와 라이버명은 테마가 아니다. */
function themeOf(f) {
  const liverShort = (f.liver || '').replace(/\s*\([^)]*\)\s*$/, '');
  return tagsOf(f).filter((t) => t && !/^\d{4}$/.test(t) && t !== '연도 미분류'
    && !/^ex$/i.test(t) && t !== f.liver && t !== liverShort && !/^\d{4}_/.test(t));
}

/** every theme in the library with the voices that carry it */
function themeIndex() {
  const map = new Map();
  for (const f of filteredFiles()) {
    if (f.personal) continue;
    for (const t of themeOf(f)) {
      if (!map.has(t)) map.set(t, []);
      map.get(t).push(f);
    }
  }
  return [...map.entries()].sort((a, b) => b[1].length - a[1].length
    || a[0].localeCompare(b[0], 'ko', { numeric: true }));
}

function themeTileHTML(tag, files) {
  const rep = files.find((f) => f.folderCoverId) || files.find((f) => coverInfoFor(f)) || files[0];
  const cov = coverInfoFor(rep);
  const livers = [...new Set(files.flatMap((f) => liversOf(f)))];
  return `<button type="button" class="tile" data-act="open-theme" data-tag="${esc(tag)}">
    <span class="tile-cov">
      <span class="cov-box" data-cover="${esc(rep.id)}"${cov ? ' data-painted="1"' : ''}>${cov ? `<img src="${esc(cov.thumb || cov.full)}" alt="" loading="lazy" decoding="async" />` : ''}</span>
      <span class="tile-badge">${files.length}</span>
    </span>
    <span class="tile-name">${esc(tag)}</span>
    <span class="tile-sub">라이버 ${livers.length}명</span>
  </button>`;
}

function sortThemeTracks(list) {
  return list.slice().sort((a, b) => {
    const na = Number(trackNoFor(a) || 999), nb = Number(trackNoFor(b) || 999);
    if (na !== nb) return na - nb;
    const ra = trackVariantRank(a), rb = trackVariantRank(b);
    if (ra !== rb) return ra - rb;
    return displayName(a.name || '').localeCompare(displayName(b.name || ''), 'ko', { numeric: true });
  });
}

function renderThemeDetail(tag) {
  const area = $('#listArea');
  const files = filteredFiles().filter((f) => !f.personal && themeOf(f).includes(tag));
  if (!files.length) {
    if (!filterSummary()) { state.openTheme = null; return renderCollection(); }
    area.innerHTML = `<div class="sd-bar"><button type="button" class="sd-ico back" data-act="close-theme" aria-label="뒤로"><svg><use href="#i-chevron"/></svg></button></div>`
      + `<h2 class="sd-title">${esc(tag)}</h2>` + filterChipHTML()
      + emptyHTML({ icon: '🔍', title: '조건에 맞는 보이스가 없어요', desc: '걸어 둔 검색·필터를 풀면 다시 보여요.', actions: `<button class="btn-line" data-act="reset-search">조건 초기화</button>` });
    $('#listFoot').textContent = '';
    return;
  }
  const shortLiver = (n) => String(n || '기타').replace(/\s*\([^)]*\)\s*$/, '');
  // 유닛 보이스는 라이버 여럿이 한 파일에 걸려 있다 — 라이버마다 복제하지 않고 유닛 하나로 묶는다
  const byLiver = new Map();
  for (const f of files) {
    const ls = liversOf(f);
    const key = ls.length > 1
      ? (unitOfFile(f) || ls.map(shortLiver).join(' · '))
      : (ls[0] || '기타');
    if (!byLiver.has(key)) byLiver.set(key, []);
    byLiver.get(key).push(f);
  }
  const liverCount = new Set(files.flatMap((f) => liversOf(f))).size;
  const compact = state.themeCompact !== false;
  const playBtn = (liver) => `<button type="button" class="ttrk-play" data-act="theme-liver-play" data-liver="${esc(liver)}" aria-label="${esc(shortLiver(liver))} 전체 재생" title="이 라이버 트랙 전부 이어 듣기"><svg><use href="#i-play"/></svg></button>`;
  const cells = [...byLiver.entries()].map(([liver, rawList]) => {
    const list = sortThemeTracks(rawList);
    return `
    <div class="tcell">
      <div class="tcell-name">${playBtn(liver)}<span class="tn">${esc(shortLiver(liver))}</span><span class="tc">${list.length}</span></div>
      <div class="tcell-tracks">${list.map((f) => `
        <button type="button" class="ttrk ${player?.current?.id === f.id ? 'is-on' : ''}" data-act="theme-track" data-id="${esc(f.id)}" title="${esc(displayTitleOf(f, { short: true }))}" aria-label="${esc(liver)} ${esc(trackNoFor(f))}">${esc(trackNoFor(f))}</button>`).join('')}</div>
    </div>`;
  }).join('');
  const blocks = [...byLiver.entries()].map(([liver, rawList]) => {
    const list = sortThemeTracks(rawList);
    return `
    <h3 class="col-liver">${playBtn(liver)}<span class="tn">${esc(liver)}</span><span class="tc">${list.length}</span></h3>
    <div class="sd-tracks">${list.map((f) => cardHTML(f)).join('')}</div>`;
  }).join('');
  area.innerHTML = `
    <div class="sd-bar">
      <button type="button" class="sd-ico back" data-act="close-theme" aria-label="뒤로"><svg><use href="#i-chevron"/></svg></button>
    </div>
    <h2 class="sd-title">${esc(tag)}</h2>
    <div class="sd-meta">보이스 ${files.length}개 · 라이버 ${liverCount}명
      <span class="theme-view">
        <button type="button" class="${compact ? 'is-on' : ''}" data-act="theme-view" data-compact="1">요약</button>
        <button type="button" class="${compact ? '' : 'is-on'}" data-act="theme-view" data-compact="0">목록</button>
      </span>
    </div>
    ${filterChipHTML()}
    <button type="button" class="sd-play" data-act="theme-play"><svg><use href="#i-play"/></svg>전체 재생</button>
    ${compact ? `<div class="theme-grid">${cells}</div>` : blocks}
  `;
  $('#listFoot').textContent = '';
}

function renderThemeIndex() {
  const area = $('#listArea');
  const mode = seriesSortMode();
  const themes = themeIndex().slice().sort((a, b) => {
    if (mode === 'name') return a[0].localeCompare(b[0], 'ko', { numeric: true });
    if (mode === 'recent') return latestTimeOf(b[1]).localeCompare(latestTimeOf(a[1]))
      || b[1].length - a[1].length
      || a[0].localeCompare(b[0], 'ko', { numeric: true });
    return 0;   // 보이스 많은 순: themeIndex가 이미 그 순서
  });
  $('#axisSlot').innerHTML = axisBar();
  const chip = filterChipHTML();
  area.innerHTML = chip + (themes.length
      ? `<div class="col-grid">${themes.map(([tag, files]) => themeTileHTML(tag, files)).join('')}</div>`
      : emptyHTML(filterSummary()
        ? { icon: '🔍', title: '조건에 맞는 테마가 없어요', desc: '걸어 둔 검색·필터를 풀면 다시 보여요.', actions: `<button class="btn-line" data-act="reset-search">조건 초기화</button>` }
        : { icon: '🏷', title: '아직 테마가 없어요', desc: '보이스 메타데이터를 읽는 중이에요. 잠시 뒤 다시 열어 주세요.' }));
  $('#listFoot').textContent = '';
  for (const [, files] of themes.slice(0, 24)) {
    const rep = files.find((f) => f.folderCoverId) || files.find((f) => coverInfoFor(f)) || files[0];
    if (rep) queueCover(rep.id);
  }
}

function renderCollection() {
  const area = $('#listArea');
  if (state.collectionAxis === 'theme') {
    if (state.themeCompact == null) state.themeCompact = personal.themeCompact !== false;
    if (state.openTheme) return renderThemeDetail(state.openTheme);
    return renderThemeIndex();
  }
  const all = state.files.filter((f) => !f.personal);
  const heartCount = state.heart.count || 0;
  if (!all.length && !heartCount) {
    $('#axisSlot').innerHTML = axisBar();
    area.innerHTML = emptyHTML({ icon: '📂', title: '아직 보이스가 없어요', desc: '드라이브를 연결하면 라이버·연도별로 모아 보여드려요.' });
    return;
  }

  const livers = displayLivers();
  // 태그를 아직 못 읽어 라이버를 하나도 모르는 순간엔 터뜨리지 말고 기다린다
  if (!livers.length && !heartCount) {
    $("#axisSlot").innerHTML = axisBar();
    area.innerHTML = emptyHTML({
      icon: "⏳", title: "라이버를 아직 못 읽었어요",
      desc: "태그를 읽는 중이에요. 잠시 뒤 다시 눌러 주세요.",
      actions: `<button class="btn-line primary" data-act="render-retry">다시 시도</button>`,
    });
    return;
  }
  const single = true;
  if (livers.length) state.collectionLiver = livers[0][0];

  // 하트곡만 있고 라이버 보이스를 아직 못 읽은 순간 — 라이버 칸 없이 하트곡 바로가기만 보여 준다
  if (!livers.length) {
    $("#axisSlot").innerHTML = axisBar();
    area.innerHTML = filterChipHTML() + heartHomeHTML() + emptyHTML({
      icon: '🎧', title: '아직 보이스가 없어요',
      desc: '드라이브 목록을 불러오면 여기에 라이버·연도별로 모아 보여드려요.',
    });
    $('#listFoot').textContent = '';
    return;
  }

  const groupsFor = (liver) => collectionGroups(liver);
  const flat = livers.flatMap(([liver]) => groupsFor(liver).groups);

  if (state.openSeries) return renderSeriesDetail(flat);

  const totalFiles = livers.reduce((n, [, c]) => n + c, 0);
  const head = single
    ? `<div class="lib-head">
        <button type="button" class="lib-avatar" style="${liverTone(livers[0][0])}" data-act="pick-liver" aria-label="라이버 변경">${esc(liverInitial(livers[0][0]))}</button>
        <button type="button" class="lib-meta" data-act="pick-liver">
          <span class="lib-name" title="${esc(livers[0][0])}">${esc(liverShort(livers[0][0]))}</span>
          <span class="lib-sub">시리즈 ${flat.length} · 보이스 ${totalFiles}</span>
        </button>
        <button type="button" class="lib-fav ${isFavLiver(livers[0][0]) ? 'is-on' : ''}" data-act="fav-liver" data-liver="${esc(livers[0][0])}" aria-label="이 라이버 즐겨찾기"><svg><use href="${isFavLiver(livers[0][0]) ? '#i-heart-fill' : '#i-heart'}"/></svg></button>
        <button type="button" class="lib-change" data-act="pick-liver">라이버 변경<svg><use href="#i-chevron"/></svg></button>
      </div>`
    : `<div class="lib-head">
        <button type="button" class="lib-meta" data-act="pick-liver">
          <span class="lib-name">라이버 ${livers.length}명</span>
          <span class="lib-sub">시리즈 ${flat.length} · 보이스 ${totalFiles}</span>
        </button>
        <button type="button" class="lib-change" data-act="pick-liver">라이버 변경<svg><use href="#i-chevron"/></svg></button>
      </div>`;

  const sections = livers.map(([liver]) => {
    const { byYear, groups } = groupsFor(liver);
    const blocks = byYear.map((section) => `
      <div class="col-year">${esc(section.year)}<span>${section.groups.length} 시리즈</span></div>
      <div class="col-grid">${section.groups.map(seriesTileHTML).join('')}</div>`).join('');
    const heading = single
      ? ''
      : `<h3 class="col-liver">${esc(liver)}<span>${groups.length} 시리즈</span></h3>`;
    return `<section class="col-section">${heading}${blocks}</section>`;
  }).join('');

  const cur = livers[0][0];
  const favHere = state.files.filter((f) => (liversOf(f).includes(cur) || unitsOf(f).includes(cur)) && isFav(f.id));
  const favBlock = favHere.length ? `<div class="col-year">즐겨찾기 보이스<span>${favHere.length}</span></div>
    <div class="fav-tracks">${favHere.map((f) => cardHTML(f)).join('')}</div>` : '';

  $('#axisSlot').innerHTML = axisBar();
  const chip = filterChipHTML();
  if (!flat.length && chip) {
    area.innerHTML = chip + emptyHTML({
      icon: '🔍', title: '조건에 맞는 보이스가 없어요',
      desc: '걸어 둔 검색·필터를 풀면 다시 보여요.',
      actions: `<button class="btn-line" data-act="reset-search">조건 초기화</button>`,
    });
    $('#listFoot').textContent = '';
    scanCategoryLivers();
    return;
  }
  area.innerHTML = chip + heartHomeHTML() + favLiverStrip(cur) + head + favBlock + sections;
  $('#listFoot').textContent = '';
  prefetchSeriesCovers(flat);
  queueVisibleCovers();
  watchCovers();
  scanCategoryLivers();
}

/** warm the covers of the series on screen, five at a time */
function prefetchSeriesCovers(groups) {
  if (state.mode !== 'live') return;
  for (const group of groups) {
    const file = group.files.find((f) => !coverInfoFor(f)) || group.files[0];
    if (file) queueCover(file.id);
  }
}

/** 목록이 그려진 직후 화면에 있는 커버를 옵저버 없이도 바로 대기열에 넣는다 */
function queueVisibleCovers(limit = 60) {
  const els = $$('#listArea [data-cover]:not([data-painted])').slice(0, limit);
  for (const el of els) queueCover(el.dataset.cover);
}

function renderSeriesDetail(groups) {
  const area = $('#listArea');
  let idx = groups.findIndex((g) => g.title === state.openSeries.title
    && g.files.map((f) => f.id).join(',') === (state.openSeries.ids || []).join(','));
  if (idx < 0) idx = groups.findIndex((g) => g.title === state.openSeries.title);
  if (idx < 0) { state.openSeries = null; return renderCollection(); }
  const group = groups[idx];
  state.openSeries = { title: group.title, ids: group.files.map((f) => f.id), liver: group.liver || state.collectionLiver || '' };
  const prev = groups[idx - 1] || null;
  const next = groups[idx + 1] || null;
  const coverFile = group.files.find((f) => coverInfoFor(f)) || group.files[0];
  const cov = coverInfoFor(coverFile);
  const liver = group.liver || state.collectionLiver || '';

  const resume = seriesResumeOf(group.files);
  area.innerHTML = `
    <div class="sd-bar">
      <button type="button" class="sd-ico back" data-act="close-series" aria-label="뒤로"><svg><use href="#i-chevron"/></svg></button>
      <div class="sd-bar-actions">
        <button type="button" class="sd-ico" data-act="series-offline" aria-label="오프라인 일괄 저장"><svg><use href="#i-download"/></svg></button>
        <button type="button" class="sd-ico" data-act="series-more" aria-label="더보기"><svg><use href="#i-more"/></svg></button>
      </div>
    </div>
    <div class="sd-liver">${esc(liver)}</div>
    <div class="sd-art">
      <button type="button" class="sd-nav prev" data-act="series-move" data-dir="-1" aria-label="이전 시리즈" ${prev ? '' : 'disabled'}><svg><use href="#i-chevron"/></svg></button>
      <span class="sd-cover" data-cover="${esc(coverFile.id)}"${cov ? ' data-painted="1"' : ''}>${cov ? `<img src="${esc(cov.full || cov.thumb)}" alt="" decoding="async" />` : ''}</span>
      <button type="button" class="sd-nav next" data-act="series-move" data-dir="1" aria-label="다음 시리즈" ${next ? '' : 'disabled'}><svg><use href="#i-chevron"/></svg></button>
    </div>
    <h2 class="sd-title">${esc(group.title)}</h2>
    <div class="sd-meta">${group.files.length}개 보이스${group.year ? ` · ${esc(group.year)}` : ''}</div>
    <button type="button" class="sd-play${resume ? ' has-resume' : ''}" data-act="series-play"><svg><use href="#i-play"/></svg>전체 재생</button>
    ${resume ? `<button type="button" class="sd-resume" data-act="series-resume" data-id="${esc(resume.file.id)}" data-t="${resume.t}">
      <svg><use href="#i-play"/></svg><span>이어 듣기 · ${esc(resumeLabelOf(resume))}</span>
    </button>` : ''}
    <div class="sd-tracks">${group.files.map((f) => cardHTML(f)).join('')}</div>
  `;
  $('#listFoot').textContent = '';
}

function openLiverSheet() {
  scanCategoryLivers();
  const livers = collectLivers();
  const cur = currentLiver(livers);
  ui.sheet = 'liver';
  const units = unitNames();
  const tab = state.liverSheetTab === 'unit' ? 'unit' : 'liver';
  const row = (name, n) => `
        <div class="liver-row ${name === cur ? 'is-on' : ''}" data-act="choose-liver" data-liver="${esc(name)}">
          <span class="lib-avatar sm" style="${liverTone(name)}">${esc(liverInitial(name))}</span>
          <span class="liver-name">${esc(name)}</span>
          <button type="button" class="liver-heart ${isFavLiver(name) ? 'is-on' : ''}" data-act="fav-row" data-liver="${esc(name)}" aria-label="즐겨찾기"><svg><use href="${isFavLiver(name) ? '#i-heart-fill' : '#i-heart'}"/></svg></button>
          <span class="liver-count">${n}</span>
          <span class="liver-check">${name === cur ? '<svg><use href="#i-check"/></svg>' : ''}</span>
        </div>`;
  const order = personal.liverSort === 'new' ? 'new' : 'old';
  const listHTML = (which) => {
    const rows = sortByDebut(livers.filter(([name]) => units.has(name) === (which === 'unit')), order);
    if (!rows.length) {
      return which === 'unit'
        ? '<div class="liver-empty">아직 유닛이 없어요. 보이스 드라마 태그를 읽는 중이면 잠시 뒤 다시 열어 주세요.</div>'
        : '<div class="liver-empty">라이버가 없어요.</div>';
    }
    return rows.map(([name, n]) => row(name, n)).join('');
  };
  const body = openSheet('라이버 선택', `
    <div class="liver-top">
      <div class="seg liverSeg">
        <button type="button" data-act="liver-tab" data-tab="liver" class="${tab === 'liver' ? 'is-on' : ''}">라이버</button>
        <button type="button" data-act="liver-tab" data-tab="unit" class="${tab === 'unit' ? 'is-on' : ''}">유닛</button>
      </div>
      <button type="button" class="liver-sort${order === 'new' ? ' is-new' : ''}" data-act="liver-sort" aria-label="데뷔순 ${order === 'new' ? '최신 먼저' : '오래된 먼저'}">데뷔순<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19.5V6m0 0-5 5m5-5 5 5"/></svg></button>
    </div>
    <div class="liverlist" id="liverSheetList">${listHTML(tab)}</div>
  `, { tall: true });
  body.addEventListener('click', (e) => {
    const t = e.target.closest('[data-act="liver-tab"]');
    if (t) {
      state.liverSheetTab = t.dataset.tab;
      savePersonal();
      body.querySelectorAll('[data-act="liver-tab"]').forEach((b) => b.classList.toggle('is-on', b === t));
      const list = body.querySelector('#liverSheetList');
      if (list) list.innerHTML = listHTML(state.liverSheetTab);
      return;
    }
    const h = e.target.closest('[data-act="fav-row"]');
    if (h) {
      const name = h.dataset.liver;
      const on = !isFavLiver(name);
      setFavLiver(name, on);
      h.classList.toggle('is-on', on);
      const use = h.querySelector('use');
      if (use) use.setAttribute('href', on ? '#i-heart-fill' : '#i-heart');
      renderList();
      return;
    }
    const so = e.target.closest('[data-act="liver-sort"]');
    if (so) {
      personal.liverSort = personal.liverSort === 'new' ? 'old' : 'new';
      savePersonal();
      openLiverSheet();   // 정렬을 바꿔 다시 그린다
      return;
    }
    const b = e.target.closest('[data-act="choose-liver"]');
    if (!b) return;
    state.collectionLiver = b.dataset.liver;
    personal.lastLiver = state.collectionLiver;
    savePersonal();
    state.folderMode = 'collection';
    state.openSeries = null;
    closeSheet();
    renderList();
    const sc = $('#scroller');
    if (sc) sc.scrollTo({ top: 0 });
  });
}

function openSeriesSheet() {
  const files = (state.openSeries?.ids || []).map(fileById).filter(Boolean);
  if (!files.length) return;
  ui.sheet = 'series';
  const body = openSheet(state.openSeries.title || '시리즈', `
    <button type="button" class="act-item" data-act="s-play">
      <span class="ai"><svg><use href="#i-play"/></svg></span><span class="al">전체 재생</span>
    </button>
    <button type="button" class="act-item" data-act="s-offline">
      <span class="ai"><svg><use href="#i-download"/></svg></span><span class="al">오프라인 일괄 저장</span><span class="av">${files.length}개</span>
    </button>
    <button type="button" class="act-item" data-act="s-tag">
      <span class="ai"><svg><use href="#i-tag"/></svg></span><span class="al">전체에 태그</span>
    </button>
    <button type="button" class="act-item" data-act="s-pl">
      <span class="ai"><svg><use href="#i-list"/></svg></span><span class="al">재생목록에 추가</span>
    </button>
  `);
  body.addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const act = b.dataset.act;
    const ids = files.map((f) => f.id);
    if (act === 's-play') { closeAllSheets(); player.playFiles(files, 0); toast(`${files.length}개 재생 시작`); }
    if (act === 's-offline') { closeAllSheets(); offlineMany(files); }
    if (act === 's-tag') { openTagSheet(ids); }
    if (act === 's-pl') { openPlaylistPicker(ids); }
  });
}

async function offlineMany(files) {
  const todo = files.filter((f) => !offlineIds.has(f.id));
  if (!todo.length) { toast('이미 모두 오프라인에 저장되어 있어요'); return; }
  if (!drive.connected) { toast('먼저 Google Drive에 연결해 주세요.', { err: true }); return; }
  await askPersist();
  const t = toastProgress(`오프라인 저장 0/${todo.length}`);
  let ok = 0;
  let fail = 0;
  let quota = false;
  for (const f of todo) {
    try {
      const buf = await drive.download(f.id);
      await db.put('audio', f.id, {
        fileId: f.id, name: f.name, size: buf.byteLength,
        blob: new Blob([buf], { type: 'audio/mpeg' }), savedAt: Date.now(),
        meta: offlineMetaOf(f),
      });
      offlineIds.add(f.id);
      ok += 1;
    } catch (e) {
      fail += 1;
      if (isQuotaError(e)) quota = true;
    }
    t.update({ received: ok, total: todo.length });
  }
  t.done();
  saveOfflineMirror();
  if (fail) {
    toast(`${ok}개 저장 · ${fail}개 실패${quota ? ' (저장 공간이 모자라요)' : ''}`, { err: true, ms: 5000 });
  } else {
    toast(`${ok}개를 오프라인에 저장했어요`);
  }
  renderList();
}

function renderFolders() {
  const area = $('#listArea');
  const folderId = state.folderId || state.rootId;
  const crumbs = [];
  let cur = state.folderMap.get(folderId);
  let guard = 0;
  while (cur && guard++ < 24) { crumbs.unshift(cur); cur = state.folderMap.get(cur.parentId); }

  const subFolders = state.folders.filter((f) => f.parentId === folderId);
  const files = state.files
    .filter((f) => f.parentId === folderId)
    .sort((a, b) => displayName(a.name).localeCompare(displayName(b.name), 'ko', { numeric: true }));

  const crumbHTML = `
    <div class="listhead"><span>폴더별 보기</span></div>
    <div class="crumbs">
      <button data-act="go-root">NIJI VOICE</button>
      ${crumbs.map((c) => `<span class="sep">›</span><button data-act="go-folder" data-id="${esc(c.id)}">${esc(c.name)}</button>`).join('')}
    </div>`;

  const folderHTML = subFolders.map((f) => {
    const n = state.files.filter((x) => x.parentId === f.id).length;
    const subs = state.folders.filter((x) => x.parentId === f.id).length;
    return `<button class="folder-card" data-act="go-folder" data-id="${esc(f.id)}">
      <span class="folder-ico"><svg><use href="#i-folder"/></svg></span>
      <span class="folder-name">${esc(f.name)}</span>
      <span class="folder-meta">${n ? n + '개' : ''}${subs ? (n ? ' · ' : '') + subs + '폴더' : ''}</span>
      <svg style="width:16px;height:16px;color:var(--muted)"><use href="#i-chevron"/></svg>
    </button>`;
  }).join('');

  area.innerHTML = crumbHTML + folderHTML + (files.length ? files.map((f) => cardHTML(f)).join('') : '')
    + (!subFolders.length && !files.length ? emptyHTML({ icon: '📂', title: '빈 폴더예요', desc: '여기에는 아직 오디오 파일이 없어요.' }) : '');
  $('#listFoot').textContent = files.length ? `${files.length}개 파일` : '';
}

/** 한 메모에 달린 답글 묶음 — 답글은 쓴 사람만 지울 수 있다 */
function memoRepliesHTML(n, { own = false } = {}) {
  const replies = Array.isArray(n.replies) ? n.replies : [];
  const row = (r) => `
    <div class="memo-reply" data-reply="${esc(r.id)}">
      <span class="mr-author">${esc(displayAuthor(r))}</span>
      <span class="mr-text">${esc(r.text)}</span>
      ${isMineItem(r) && own
        ? `<button type="button" class="mr-del" data-act="${own === 'np' ? 'np-del-reply' : 'memo-del-reply'}" data-id="${esc(n.id)}" data-file="${esc(n.fileId)}" data-reply="${esc(r.id)}">삭제</button>`
        : ''}
    </div>`;
  return `
    <div class="memo-replies">
      ${replies.map(row).join('')}
      <div class="memo-reply-form" hidden>
        <input type="text" maxlength="200" placeholder="답글을 남겨 보세요" data-reply-input="${esc(n.id)}" />
        <button type="button" class="send" data-act="memo-add-reply" data-id="${esc(n.id)}" data-file="${esc(n.fileId)}">등록</button>
      </div>
    </div>`;
}

function noteQuoteAt(fileId, sec) {
  if (sec == null || sec === '' || !Number.isFinite(Number(sec))) return '';
  const lines = parsedCache.get(fileId)?.lyrics;
  if (!Array.isArray(lines) || !lines.length) return '';
  const t = Number(sec);
  let hit = null;
  for (const l of lines) {
    if (l.time <= t + 0.5) hit = l;
    else break;
  }
  if (!hit && lines[0] && lines[0].time <= t + 2) hit = lines[0];
  return (hit?.trans || hit?.orig || '').trim();
}

function noteSourceLabel(file, fileId) {
  const f = file || fileById(fileId);
  if (!f) return '보이스';
  const liver = (f.liver || '').trim();
  let theme = (f.theme || f.folder || '').trim();
  theme = theme.replace(/^\d{4}_/, '').replace(/ボイス$/, '').trim();
  if (liver && theme && theme !== liver) return `${liver} · ${theme}`;
  return liver || theme || fileTitle(f);
}

/** 메모 카드 헤더 — 라이버 짧은 이름 + 보이스 이름(시리즈·EX) */
function noteHeadOf(file, fileId) {
  const f = file || fileById(fileId);
  if (!f) return { liver: noteSourceLabel(file, fileId), voice: '' };
  const liver = (f.liver || '기타').replace(/\s*\([^)]*\)\s*$/, '').trim() || '기타';
  const voice = displayTitleOf(f, { short: true });
  return { liver, voice: voice && voice !== liver ? voice : '' };
}

function memoCardHTML(n) {
  const mine = isMineItem(n);
  const replies = Array.isArray(n.replies) ? n.replies : [];
  const head = noteHeadOf(n.file, n.fileId);
  const quote = (n.quote || '').trim() || noteQuoteAt(n.fileId, n.t);
  const quoteHTML = quote ? `<div class="memo-quote">${esc(quote)}</div>` : '';
  const shortDate = fmtDate(n.createdAt).replace(/^\d{4}\.\s*/, '').replace(/\s+\d{2}:\d{2}$/, '');
  return `<div class="memo-card ${isNewNote(n) ? 'is-new' : ''} ${n.isPrivate ? 'is-private' : ''}" data-note-card="${esc(n.id)}">
    <button type="button" class="memo-file" data-act="memo-jump" data-id="${esc(n.fileId)}" data-note-id="${esc(n.id)}" data-t="${n.t ?? ''}">
      <div class="memo-head">
        <span class="memo-liver">${esc(head.liver)}</span>
        ${head.voice ? `<span class="memo-voice">${esc(head.voice)}</span>` : ''}
        <span class="memo-top-pills">
          <span class="mf-time">${n.t != null ? fmtTime(n.t) : '전체'}</span>
          ${isNewNote(n) ? '<span class="newbadge">NEW</span>' : ''}
        </span>
      </div>
      ${quoteHTML}
    </button>
    <div class="memo">
      <div class="memo-body">
        <div class="memo-text">${esc(n.text)}</div>
        <div class="memo-meta">${n.isPrivate ? '<span class="privbadge">🔒</span> ' : ''}${esc(shortDate)}
          ${n.isPrivate ? '' : `<button type="button" class="memo-reply-open" data-act="memo-reply-open" data-note="${esc(n.id)}">답글${replies.length ? ` ${replies.length}` : ''}</button>`}
          ${mine ? `<button type="button" class="memo-del" data-act="memo-del" data-file="${esc(n.fileId)}" data-id="${esc(n.id)}" data-priv="${n.isPrivate ? '1' : ''}">삭제</button>` : ''}
        </div>
      </div>
    </div>
    ${n.isPrivate ? '' : memoRepliesHTML(n, { own: true })}
  </div>`;
}

function renderNotes() {
  const area = $('#listArea');
  const allRows = combinedAllNotes().map((n) => ({ ...n, file: fileById(n.fileId) })).filter((n) => n.file || n.fileId);
  const byScope = notesFilter === 'private'
    ? allRows.filter((n) => n.isPrivate)
    : notesFilter === 'shared'
      ? allRows.filter((n) => !n.isPrivate)
      : allRows;
  const privCount = allRows.filter((n) => n.isPrivate).length;
  const sharedCount = allRows.length - privCount;
  const newN = allRows.filter(isNewNote).length;

  // 상단 돋보기 검색어를 메모에도 적용한다 (본문·라이버·시리즈·트랙명)
  const q = state.search.trim().toLowerCase();
  const rows = q
    ? byScope.filter((n) => {
        const hay = [n.text, n.author, fileTrackLabel(n.file, n.fileId)].filter(Boolean).join(' ').toLowerCase();
        return hay.includes(q);
      })
    : byScope;

  const filterBar = `<div class="notes-filter" role="tablist">
    <button type="button" class="chip ${notesFilter === 'all' ? 'is-on' : ''}" data-act="notes-filter" data-filter="all">전체 ${allRows.length}</button>
    <button type="button" class="chip ${notesFilter === 'private' ? 'is-on' : ''}" data-act="notes-filter" data-filter="private">🔒 나만 보기 ${privCount}</button>
    <button type="button" class="chip ${notesFilter === 'shared' ? 'is-on' : ''}" data-act="notes-filter" data-filter="shared">🌐 공유 ${sharedCount}</button>
  </div>`;

  if (!rows.length) {
    area.innerHTML = `<div class="listhead"><span>메모 <b>0</b>개</span></div>` + filterBar
      + (q
        ? emptyHTML({ icon: '🔎', title: '맞는 메모가 없어요', desc: `“${esc(state.search.trim())}”(으)로는 찾지 못했어요.<br>메모 본문·라이버·시리즈·트랙명에서 찾아요.` })
        : emptyHTML({ icon: notesFilter === 'private' ? '🔒' : '💬', title: notesFilter === 'private' ? '나만 보는 메모가 없어요' : '아직 메모가 없어요', desc: '재생 중 원하는 지점에서 메모를 남기면<br>타임스탬프와 함께 여기에 모여요.' }));
    return;
  }

  // 작성자(구글 아이디 우선, 없으면 닉네임)별로 묶는다 — 내 메모(비공개 포함)가 먼저, 그다음 최근에 쓴 사람 순
  const byAuthor = new Map();
  const labelOf = new Map();
  const mineOf = new Map();
  const myEmail = currentUserEmail();
  const myKey = myEmail ? `e:${myEmail}` : `n:${personal.nickname || '나'}`;
  for (const n of rows) {
    const key = n.isPrivate ? myKey : (n.authorEmail ? `e:${n.authorEmail.toLowerCase()}` : `n:${n.author || '익명'}`);
    if (!byAuthor.has(key)) {
      byAuthor.set(key, []);
      labelOf.set(key, n.isPrivate ? (personal.nickname || '나') : displayAuthor(n));
      mineOf.set(key, n.isPrivate || isMineItem(n));
    } else if (n.isPrivate || isMineItem(n)) {
      mineOf.set(key, true);
    }
    byAuthor.get(key).push(n);
  }
  const latest = (list) => Math.max(...list.map((n) => new Date(n.createdAt).getTime() || 0));
  const authors = [...byAuthor.keys()].sort((a, b) => {
    const me = mineOf.get(a), m2 = mineOf.get(b);
    if (me !== m2) return me ? -1 : 1;
    return latest(byAuthor.get(b)) - latest(byAuthor.get(a)) || labelOf.get(a).localeCompare(labelOf.get(b), 'ko');
  });

  const head = `<div class="listhead">
      <span>메모 <b>${rows.length}</b>개${q ? ` · “${esc(state.search.trim())}”` : ''} · 작성자 <b>${authors.length}</b>명${newN ? ` · 새 메모 <b>${newN}</b>개` : ''}</span>
      ${newN ? '<button class="mini has-content" data-act="mark-seen">모두 읽음</button>' : ''}
    </div>` + filterBar;

  const sections = authors.map((key) => {
    const list = byAuthor.get(key);
    const a = labelOf.get(key);
    const mine = mineOf.get(key);
    const collapsed = mine ? !state.memoOpenMine : !!(state.memoCollapsedKeys && state.memoCollapsedKeys.has(key));
    const newCnt = mine ? 0 : list.filter(isNewNote).length;
    return `<section class="memo-group ${collapsed ? 'is-collapsed' : ''}">
      <button type="button" class="memo-group-toggle" data-act="toggle-memo-group" data-key="${esc(key)}" data-mine="${mine ? '1' : ''}">
        <span class="mgt-arrow">${collapsed ? '▸' : '▾'}</span>
        <span class="mgt-name">${esc(a)}${mine ? ' (내 메모)' : ''}</span>
        <span class="mgt-cnt">${list.length}${newCnt ? ` · 새 ${newCnt}` : ''}</span>
      </button>
      ${collapsed ? '' : `<div class="memo-grid">${list.map(memoCardHTML).join('')}</div>`}
    </section>`;
  }).join('');

  area.innerHTML = head + sections;
}

/* ── lyrics search view ── */
async function renderLyricsView() {
  const area = $('#listArea');
  const total = state.files.length;
  const indexed = indexCount();
  area.innerHTML = `
    <div class="indexbar">
      <span>자막 인덱스 <b>${indexed}</b>/${total}</span>
      <span class="bar"><i style="width:${total ? Math.round((indexed / total) * 100) : 0}%"></i></span>
      <button class="mini ${indexed < total ? 'has-content' : ''}" data-act="index-run">${state.indexRunning ? '중지' : '만들기'}</button>
    </div>
    <div class="lyrics-search">
      <input id="lyricsInput" type="search" placeholder="자막 키워드 검색 (일본어 / 한국어)" value="${esc(state.lyricsQuery)}" enterkeyhint="search" />
    </div>
    <div id="lyricsHits"></div>`;
  const input = $('#lyricsInput');
  input.addEventListener('input', debounce((e) => {
    state.lyricsQuery = e.target.value;
    runLyricsSearch();
  }, 220));
  runLyricsSearch();
}

async function runLyricsSearch() {
  const host = $('#lyricsHits');
  if (!host) return;
  const q = state.lyricsQuery.trim().toLowerCase();
  if (!q) {
    host.innerHTML = emptyHTML({
      icon: '🔎', title: '자막으로 찾아보세요',
      desc: 'MP3에 심어 둔 자막(일본어 원문·한국어 해석)에서 키워드를 찾고,<br>결과를 누르면 그 대사 지점부터 바로 재생해요.<br><span style="opacity:.8">“만들기”를 누르면 전체 파일의 자막을 한 번에 인덱싱합니다.</span>',
    });
    return;
  }

  const hits = [];
  for (const [fileId, p] of parsedCache) {
    const file = fileById(fileId);
    const lines = p.lyrics || [];
    for (const line of lines) {
      if ((line.orig || '').toLowerCase().includes(q) || (line.trans || '').toLowerCase().includes(q)) {
        hits.push({ fileId, file, time: line.time, orig: line.orig, trans: line.trans });
      }
    }
  }
  // subtitle transcripts kept with the shared metadata
  for (const [fileId, t] of Object.entries(shared.data.transcripts || {})) {
    const text = `${t.original || ''}\n${t.translated || ''}`;
    if (text.toLowerCase().includes(q)) {
      const idx = text.toLowerCase().indexOf(q);
      hits.push({
        fileId, file: fileById(fileId), time: null,
        orig: t.original?.slice(Math.max(0, idx - 30), idx + 50) || '',
        trans: t.translated?.slice(Math.max(0, idx - 30), idx + 50) || '',
      });
    }
  }

  if (!hits.length) {
    host.innerHTML = emptyHTML({
      icon: '🔍', title: '일치하는 자막이 없어요',
      desc: parsedCache.size ? '다른 키워드로 찾아보세요.' : '아직 인덱싱된 자막이 없어요. 위의 “만들기”를 눌러 주세요.',
    });
    return;
  }

  hits.sort((a, b) => (a.file?.name || '').localeCompare(b.file?.name || '') || (a.time ?? 0) - (b.time ?? 0));
  host.innerHTML = `<div class="listhead"><span>${hits.length}개 대사</span></div>` + hits.slice(0, 300).map((h) => `
    <button class="hit" data-act="lyric-hit" data-id="${esc(h.fileId)}" data-t="${h.time ?? ''}">
      <span class="memo-time">${h.time != null ? fmtTime(h.time) : '전체'}</span>
      <span class="hit-line">
        <span class="hit-orig">${highlight(h.orig, q)}</span>
        ${h.trans ? `<span class="hit-trans">${highlight(h.trans, q)}</span>` : ''}
        <span class="hit-file">${esc(fileTrackLabel(h.file, h.fileId))}</span>
      </span>
    </button>`).join('');
}

function fileTrackLabel(f, fallbackId = '') {
  if (!f) return fallbackId;
  const livers = liversOf(f);
  const liverText = livers.length ? livers.join(', ') : (f.liver || '');
  const sub = f.path && f.path.length > 1 ? f.path.slice(1).join(' / ') : (f.year || '');
  const title = displayName(f.name || fallbackId);
  return [liverText, sub, title].filter(Boolean).join(' · ');
}

function highlight(text, q) {
  const s = esc(text || '');
  if (!q) return s;
  const idx = s.toLowerCase().indexOf(esc(q).toLowerCase());
  if (idx < 0) return s;
  return s.slice(0, idx) + '<mark>' + s.slice(idx, idx + q.length) + '</mark>' + s.slice(idx + q.length);
}

/* ─────────────────────────── selection bar ─────────────────────────── */
function inOfflineView() {
  return state.view === 'playlists' && state.openPlaylistId === 'offline';
}

function renderSelectionBar() {
  const bar = $('#selBar');
  const n = state.selected.size;
  bar.hidden = !state.selectMode;
  document.body.classList.toggle('selmode', !!state.selectMode);
  $('#selCount').textContent = `${n}개 선택`;
  const off = inOfflineView();
  const rm = $('#selBar [data-sel="offline-remove"]');
  if (rm) rm.hidden = !off;
  $('#selBar [data-sel="offline"]').hidden = off;
  const cardIds = $$('#listArea .card[data-id]').map((c) => c.dataset.id);
  const allOn = cardIds.length > 0 && cardIds.every((id) => state.selected.has(id));
  const sa = $('#selAll');
  if (sa) {
    sa.textContent = allOn ? '전체 해제' : '전체 선택';
    sa.disabled = cardIds.length === 0;
  }
  $$('#selBar [data-sel]').forEach((b) => {
    const keep = b.dataset.sel === 'cancel' || b.dataset.sel === 'all-toggle';
    b.disabled = n === 0 && !keep;
  });
}

/** 고른 것만 오프라인 저장에서 지운다 */
async function offlineRemove(ids) {
  if (!ids.length) return;
  if (!confirm(`고른 ${ids.length}개를 오프라인 저장에서 지울까요?`)) return;
  for (const id of ids) {
    try { await db.del('audio', id); } catch {}
    offlineIds.delete(id);
  }
  state.selected.clear();
  state.selectMode = false;
  toast(`${ids.length}개를 오프라인 저장에서 지웠어요`);
  renderControlbar();
  renderSelectionBar();
  renderList();
}

/* ─────────────────────────── parsed ID3 & audio ─────────────────────────── */
function hydrate(rec) {
  if (!rec) return null;
  const cached = parsedCache.get(rec.fileId);
  if (cached) return cached;
  const full = rec.coverBlob ? URL.createObjectURL(rec.coverBlob) : null;
  const out = {
    title: rec.title || '',
    artist: rec.artist || '',
    albumArtist: rec.albumArtist || '',
    album: rec.album || '',
    year: rec.year || '',
    lyrics: rec.lyrics || [],
    plainLyrics: rec.plainLyrics || '',
    coverType: rec.coverType || 'image/jpeg',
    coverUrl: full,
    thumb: rec.coverThumb || full,
  };
  parsedCache.set(rec.fileId, out);
  return out;
}

/** Downscale a cover to a light list thumbnail (canvas → JPEG data URL). */
function makeThumb(src, size = 280) {
  return new Promise((resolve) => {
    try {
      const img = new Image();
      img.onload = () => {
        try {
          const scale = Math.min(1, size / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
          const w = Math.max(1, Math.round((img.naturalWidth || size) * scale));
          const h = Math.max(1, Math.round((img.naturalHeight || size) * scale));
          const c = document.createElement('canvas');
          c.width = w; c.height = h;
          const ctx = c.getContext('2d');
          if (!ctx) return resolve(src);
          ctx.drawImage(img, 0, 0, w, h);
          resolve(c.toDataURL('image/jpeg', 0.8));
        } catch { resolve(src); }
      };
      img.onerror = () => resolve(src);
      img.src = src;
    } catch { resolve(src); }
  });
}

async function loadParsed(file, opts = {}) {
  const p = await loadParsedCore(file, opts);
  // 재생이 시작된 뒤에 태그를 읽은 경우 — 잠금화면 제목·커버도 늦게라도 채운다
  if (p && file?.id && player?.current?.id === file.id) player.updateParsed?.(file.id, p);
  return p;
}

async function loadParsedCore(file, { network = true } = {}) {
  if (!file) return null;
  if (parsedCache.has(file.id)) return parsedCache.get(file.id);

  let rec = null;
  try { rec = await db.get('parsed', file.id); } catch {}
  if (rec && isStaleParsed(file, rec)) {
    // 파일이 캐시보다 나중에 바뀌었다 — 지우고 새로 읽는다
    try { await db.del('parsed', file.id); } catch {}
    cachedEmpty.delete(file.id);
    parsedCache.delete(file.id);
    rec = null;
  }
  if (rec) {
    if (rec.empty) { cachedEmpty.add(file.id); return null; }
    return hydrate(rec);
  }
  if (!network) return null;

  const buf = await drive.readId3(file.id);
  const tag = buf ? parseId3(buf) : null;
  if (!tag) {
    await db.put('parsed', file.id, { fileId: file.id, empty: true, parsedAt: Date.now() }).catch(() => {});
    return null;
  }
  const coverBlob = tag.cover ? new Blob([tag.cover.bytes], { type: tag.cover.mime || 'image/jpeg' }) : null;
  const fullUrl = coverBlob ? URL.createObjectURL(coverBlob) : null;
  const coverThumb = fullUrl ? await makeThumb(fullUrl) : null;
  const newRec = {
    fileId: file.id,
    title: tag.title || '',
    artist: tag.artist || '',
    albumArtist: tag.albumArtist || '',
    album: tag.album || '',
    year: tag.year || '',
    lyrics: tag.lyrics || [],
    plainLyrics: tag.plainLyrics || '',
    coverBlob,
    coverThumb,
    coverType: tag.cover?.mime || 'image/jpeg',
    tagSize: tag.tagSize || 0,
    parsedAt: Date.now(),
  };
  await db.put('parsed', file.id, newRec).catch(() => {});
  const out = hydrate({ ...newRec, coverBlob: null });
  if (out) { out.coverUrl = fullUrl; out.thumb = coverThumb || fullUrl; }
  parsedCache.set(file.id, out);
  if (out?.thumb || out?.coverUrl) rememberSeriesCover(file, { thumb: out.thumb, full: out.coverUrl });
  return out;
}

let primedCache = false;
async function primeCache() {
  if (primedCache) return; // 세션에 한 번만 — primeCache마다 전체 parsed 레코드(커버 블롭 포함)를 메모리에 올리지 않는다
  try {
    const rows = await db.all('parsed');
    for (const r of rows) {
      if (!r?.fileId) continue;
      const f0 = fileById(r.fileId);
      if (f0 && isStaleParsed(f0, r)) {
        // 자막만 고쳐 덮어쓴 파일 — 예전 캐시는 버리고 열 때 다시 읽는다
        try { await db.del('parsed', r.fileId); } catch {}
        parsedCache.delete(r.fileId);
        cachedEmpty.delete(r.fileId);
        continue;
      }
      if (r.empty) { cachedEmpty.add(r.fileId); continue; }
      const p = parsedCache.get(r.fileId) || hydrate(r);
      const f = fileById(r.fileId);
      if (f && (p?.thumb || p?.coverUrl)) {
        rememberSeriesCover(f, { thumb: p.thumb || p.coverUrl, full: p.coverUrl || p.thumb });
      }
    }
    primedCache = true;
  } catch {}
}

function indexCount() { return parsedCache.size + cachedEmpty.size; }

const cachedEmpty = new Set();

/**
 * 캐시를 만든 뒤에 파일이 바뀌었는지 — 같은 ID로 자막만 고쳐 올린 파일을 걸러낸다.
 * (증분 동기화가 없던 때 받아 둔 캐시도 이 기준으로 한 번 걸러진다)
 */
function isStaleParsed(file, rec) {
  if (!file || !rec?.parsedAt) return false;
  const changed = Date.parse(file.modifiedTime || '');
  return Number.isFinite(changed) && changed > Number(rec.parsedAt) + 2000;
}

/**
 * 바뀐 파일의 자막·태그 캐시를 비운다.
 * 같은 파일 ID에 자막만 고쳐 덮어써도 다음에 열 때 새 자막을 다시 읽는다.
 */
async function invalidateParsed(ids) {
  if (!ids || !ids.size) return 0;
  let n = 0;
  for (const id of ids) {
    const f = fileById(id);
    const key = f ? seriesKeyOf(f) : '';
    parsedCache.delete(id);
    cachedEmpty.delete(id);
    autoTagCache.delete(id);
    if (key) seriesCover.delete(key);
    try { await db.del('parsed', id); } catch {}
    n += 1;
  }
  return n;
}

let activeResolveAbort = null;
let activeProgressToast = null;

/* ── 재생 자동 캐시 (playCache) ──
   한 번 재생해서 받은 음원은 새로고침 뒤에도 다시 받지 않고 바로 재생한다.
   사용자가 직접 저장하는 오프라인 보관함('audio')과는 다른 저장소이고, 개수 제한은 없다.
   저장 공간(QuotaExceededError)이 모자랄 때만 오래된 재생 캐시부터 비운다. */
const PLAY_CACHE_STORE = 'playCache';

function playCacheMatches(rec, file) {
  if (!rec?.blob || !rec.blob.size) return false;
  if (rec.modifiedTime && file.modifiedTime && rec.modifiedTime !== file.modifiedTime) return false;
  if (file.size != null && String(file.size) !== '') {
    const want = Number(file.size);
    if (Number.isFinite(want) && want > 0 && rec.blob.size !== want) return false;
  }
  return true;
}

async function getPlayCache(file) {
  let rec = null;
  try { rec = await db.get(PLAY_CACHE_STORE, file.id); } catch { return null; }
  if (!rec) return null;
  if (!playCacheMatches(rec, file)) {
    // 파일이 바뀌었거나 깨진 항목 — 다음에 다시 받도록 버린다
    try { await db.del(PLAY_CACHE_STORE, file.id); } catch {}
    return null;
  }
  return rec;
}

/** 가장 오래 전에 받은 재생 캐시부터 몇 개 비운다 (오프라인 보관함은 건드리지 않는다) */
async function evictOldPlayCache(protectId = '') {
  let rows = [];
  try { rows = await db.all(PLAY_CACHE_STORE); } catch { return 0; }
  const list = (rows || []).filter((r) => r && r.id && r.id !== protectId)
    .sort((a, b) => (Number(a.cachedAt) || 0) - (Number(b.cachedAt) || 0));
  if (!list.length) return 0;
  const take = Math.max(1, Math.ceil(list.length / 3));
  let n = 0;
  for (const r of list.slice(0, take)) {
    try { await db.del(PLAY_CACHE_STORE, r.id); n += 1; } catch {}
  }
  return n;
}

async function putPlayCache(file, blob) {
  if (!file?.id || !blob?.size) return false;
  const rec = { id: file.id, blob, size: blob.size, modifiedTime: file.modifiedTime || '', cachedAt: Date.now() };
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      await db.put(PLAY_CACHE_STORE, file.id, rec);
      return true;
    } catch (e) {
      if (e?.name !== 'QuotaExceededError') return false;
      const evicted = await evictOldPlayCache(file.id);
      if (!evicted) return false;
    }
  }
  return false;
}

async function resolveTrack(file, onProgress = null) {
  if (activeResolveAbort) { try { activeResolveAbort.abort(); } catch {} activeResolveAbort = null; }
  if (activeProgressToast) { try { activeProgressToast.done(); } catch {} activeProgressToast = null; }

  const ac = new AbortController();
  activeResolveAbort = ac;

  // 1순위: 오프라인 보관함, 2순위: 재생 자동 캐시, 둘 다 없으면 드라이브에서 받는다
  const saved = await db.get('audio', file.id).catch(() => null);
  const cached = saved?.blob ? null : await getPlayCache(file);
  const parsed = await loadParsed(file, { network: !saved && !cached }).catch(() => null);
  if (ac.signal.aborted) {
    const err = new Error('취소됨'); err.name = 'AbortError'; throw err;
  }

  // 로컬(오프라인·재생 캐시)에서 바로 틀 때 태그 캐시가 없으면 화면은 그대로 두고 뒤에서 읽어 온다
  if (!parsed && (saved?.blob || cached?.blob) && navigator.onLine !== false) {
    loadParsed(file).catch(() => {});
  }

  if (saved?.blob) {
    if (activeResolveAbort === ac) activeResolveAbort = null;
    return { url: URL.createObjectURL(saved.blob), parsed: parsed || {} };
  }

  if (cached?.blob) {
    if (activeResolveAbort === ac) activeResolveAbort = null;
    return { url: URL.createObjectURL(cached.blob), parsed: parsed || {} };
  }

  try {
    const buf = await drive.download(file.id, {
      signal: ac.signal,
      onProgress: onProgress ? ({ received, total }) => onProgress(total ? Math.min(100, Math.round((received / total) * 100)) : null) : undefined,
    });
    const blob = new Blob([buf], { type: 'audio/mpeg' });
    // 다음 재생·새로고침 뒤에는 드라이브를 다시 타지 않도록 재생 캐시에 남긴다
    await putPlayCache(file, blob).catch(() => {});
    return { url: URL.createObjectURL(blob), parsed: parsed || {} };
  } finally {
    if (activeResolveAbort === ac) activeResolveAbort = null;
  }
}

function toastProgress(label) {
  const host = $('#toasts');
  host.querySelectorAll('.toast-progress').forEach((old) => old.remove());
  const el = document.createElement('div');
  el.className = 'toast toast-progress';
  el.textContent = `${label} 0%`;
  host.appendChild(el);
  let finished = false;
  return {
    update: ({ received, total }) => {
      if (finished) return;
      const pct = total ? Math.min(100, Math.round((received / total) * 100)) : 0;
      el.textContent = `${label} ${pct}%`;
    },
    done: () => {
      if (finished) return;
      finished = true;
      el.remove();
    },
  };
}

/* ─────────────────────────── playback ─────────────────────────── */
function initPlayer() {
  player = new Player($('#audio'), {
    resolve: resolveTrack,
    artworkFor: (file) => coverOf(file),
    resumeFor: (file) => resumePointOf(file),
    onTrackEnd: (file) => {
      if (!file?.id) return;
      if (playSession.id === file.id && !playSession.counted) countPlay(file.id);
      storePosition(file.id, 0, 0);   // 끝까지 들었으니 다음엔 처음부터
      saveSession(true);
    },
    onState: (st) => {
      trackPlayback(st);
      updatePlayerUI(st);
      // 트랙이 바뀐 순간에도 세션을 바로 적어 둔다 (연달아 전환할 때 이전 곡의 위치·대기열이 남지 않게)
      const curId = st.current?.id || null;
      saveSession(st.isPlaying !== sessionLastPlaying || curId !== sessionLastId);
      sessionLastPlaying = st.isPlaying;
      sessionLastId = curId;
    },
    onError: (e) => toast(e?.message || '재생 중 문제가 생겼어요.', { err: true }),
  });

  const saved = personal.lastFileId ? fileById(personal.lastFileId) : null;
  if (saved) player.current = saved;
  updatePlayerUI({
    current: player.current, isPlaying: false, currentTime: 0, duration: 0,
    ab: player.ab, sleep: player.sleep, shuffle: player.shuffle, queueLength: 0, loading: false,
  });
}

function playFile(file, { list = null, startAt = 0 } = {}) {
  if (!file) return;
  player.unlock();
  // 한 트랙을 고른 건 그 트랙만 듣겠다는 뜻이다 — 목록 전체를 대기열에 넣지 않는다.
  // 여러 개를 이어 듣는 건 '전체 재생'·시리즈 재생·재생목록처럼 명시한 경우뿐.
  const queue = list && list.length ? list : [file];
  let idx = queue.findIndex((f) => f.id === file.id);
  if (idx < 0) { queue.unshift(file); idx = 0; }
  personal.lastFileId = file.id;
  savePersonal();
  player.playFiles(queue, idx, { startAt });
}

/* ── 마지막 재생 상태 — 앱을 나갔다 들어와도 그 목록 그 자리에서 이어 듣는다 ── */
const SESSION_KEY = 'niji.session';
let sessionSaveAt = 0;
let sessionLastPlaying = null;
let sessionLastId = null;

const sessionFileOf = (f) => ({
  id: f.id, name: f.name || '', path: f.path || [],
  liver: f.liver || '', year: f.year || '', folderCoverId: f.folderCoverId || '',
});

function saveSession(force = false) {
  if (!player?.current) return;
  const now = Date.now();
  if (!force && now - sessionSaveAt < 2000) return;
  sessionSaveAt = now;
  const idx = player.queue.findIndex((f) => f.id === player.current.id);
  // 아직 새 트랙을 받는 중이면 audio 엘리먼트에는 이전 곡의 시간이 남아 있다 — 그 값을 새 트랙 자리로 저장하지 않는다
  saveJSON(SESSION_KEY, {
    v: 1, at: now,
    index: idx >= 0 ? idx : 0,
    time: player.loaded ? (player.audio?.currentTime || 0) : 0,
    playing: !!player.isPlaying,
    shuffle: !!player.shuffle,
    repeat: player.repeat || 'off',
    rate: player.rate || 1,
    queue: (player.queue.length ? player.queue : [player.current]).map(sessionFileOf),
  });
}

/* ── 보이스별 이어 듣기 · 재생 기록 ── */
const RESUME_MIN = 5;        // 이보다 뒤에 적어 둔 자리가 있어야 이어 듣는다
const PLAY_COUNT_AT = 10;    // 이만큼 들으면 '들은 것'으로 센다
const POSITION_WRITE_MS = 4000;
let positionStampAt = 0;
let playSession = { id: null, counted: false };

const positionsOf = () => (personal.positions || (personal.positions = {}));
const historyOf = () => (personal.playHistory || (personal.playHistory = {}));

/** 저장해 둔 이어 듣기 자리(초) — 설정이 꺼져 있거나 자리가 앞쪽이면 0 */
function resumePointOf(file) {
  if (!file || personal.resumePlayback === false) return 0;
  const t = Number(positionsOf()[file.id]) || 0;
  return t > RESUME_MIN ? t : 0;
}

/** 듣던 자리를 적어 둔다 — 끝(3초 이내)에 닿았거나 너무 앞이면 지운다 */
function storePosition(fileId, seconds, duration) {
  if (!fileId) return;
  const t = Number(seconds) || 0;
  const d = Number(duration) || 0;
  const pos = positionsOf();
  const before = Number(pos[fileId]) || 0;
  if (t < RESUME_MIN || (d > 0 && d - t <= 3)) {
    if (!(fileId in pos)) return;
    delete pos[fileId];
  } else {
    if (Math.abs(t - before) < 1) return;
    pos[fileId] = Math.round(t * 10) / 10;
  }
  // 이어 듣기 바로가기가 '마지막에 들은 트랙'을 고를 수 있게 시각도 함께 남긴다
  const h = historyOf();
  const prev = h[fileId];
  h[fileId] = { count: Number(prev?.count) || 0, lastAt: Date.now() };
  saveJSON(PERSONAL_KEY, personal);
  scheduleSlowPush();
}

/** 재생 기록 — 한 번의 재생 세션에 한 번만 센다 */
function countPlay(fileId) {
  if (!fileId) return;
  playSession.counted = true;
  const h = historyOf();
  const prev = h[fileId] || { count: 0, lastAt: 0 };
  h[fileId] = { count: Math.min(9999, (Number(prev.count) || 0) + 1), lastAt: Date.now() };
  saveJSON(PERSONAL_KEY, personal);
  scheduleSlowPush();
}

/** 재생 상태를 받아 위치·재생 기록을 적는다 (timeupdate마다 불린다) */
function trackPlayback(st) {
  const file = st.current;
  if (!file) { playSession = { id: null, counted: false }; return; }
  if (playSession.id !== file.id) playSession = { id: file.id, counted: false };
  const t = Number(st.currentTime) || 0;
  const d = Number(st.duration) || 0;

  if (!playSession.counted) {
    const nearEnd = d > 0 && t > 3 && d - t <= 3;
    if (t >= PLAY_COUNT_AT || nearEnd) countPlay(file.id);
  }

  const now = Date.now();
  const moved = Math.abs(t - (Number(positionsOf()[file.id]) || 0)) >= 1;
  const due = st.isPlaying ? now - positionStampAt >= POSITION_WRITE_MS : moved;
  if (t > 0 && d > 0 && t < d && moved && due) {
    positionStampAt = now;
    storePosition(file.id, t, d);
  }
}

/** 이 시리즈에서 마지막으로 듣던 트랙 — 저장된 자리가 있을 때만 */
function seriesResumeOf(files) {
  if (!Array.isArray(files) || files.length < 2 || personal.resumePlayback === false) return null;
  const pos = personal.positions || {};
  const h = personal.playHistory || {};
  let best = null;
  for (const f of files) {
    const t = Number(pos[f.id]) || 0;
    if (t <= RESUME_MIN) continue;
    const at = Number(h[f.id]?.lastAt) || 0;
    if (!best || at > best.at) best = { file: f, t, at };
  }
  return best;
}

function resumeLabelOf(info) {
  const no = trackNoOf(info.file);
  return `${no ? `${no}트랙` : displayTitleOf(info.file)} ${fmtTime(info.t)}`;
}

const uiLast = { id: null, title: '', sub: '', thumb: '', flags: '', playKey: '', npArt: '' };

/* 미니 플레이어가 실제로 차지하는 높이를 --player-h에 넣는다.
   목록 아래 여백·선택 바·토스트가 이 값만큼 비켜 서서 서로 가리지 않는다. */
let playerSpaceRaf = 0;
let playerSpaceH = -1;
function syncPlayerSpace() {
  if (playerSpaceRaf) return;
  playerSpaceRaf = requestAnimationFrame(() => {
    playerSpaceRaf = 0;
    const bar = $('#playerBar');
    const empty = !bar || bar.classList.contains('is-empty');
    const h = empty ? 0 : Math.round(bar.getBoundingClientRect().height) + 8;
    if (h === playerSpaceH) return;
    playerSpaceH = h;
    document.documentElement.style.setProperty('--player-h', `${h}px`);
  });
}

function updatePlayerUI(st) {
  const bar = $('#playerBar');
  const cur = st.current;
  if (bar) bar.classList.toggle('is-empty', !cur);
  syncPlayerSpace();

  if (!cur) {
    if (uiLast.id !== null) {
      uiLast.id = null; uiLast.title = ''; uiLast.sub = ''; uiLast.thumb = ''; uiLast.flags = '';
      const t = $('#pTitle');
      if (t) t.textContent = '재생 중인 보이스 없음';
      const s = $('#pSub');
      if (s) s.textContent = '전체 재생을 눌러 시작해 보세요';
      const th = $('#pThumb');
      if (th) th.innerHTML = '<svg><use href="#i-mic"/></svg>';
    }
    setSeek(0, 0, true);
  } else {
    const p = parsedCache.get(cur.id) || {};
    const title = $('#pTitle');
    // timeupdate마다 불리므로 값이 바뀔 때만 DOM을 건드린다
    const titleText = displayTitleOf(cur);
    if (title && uiLast.title !== titleText) { uiLast.title = titleText; title.textContent = titleText; }
    const bits = [];
    if (p.artist) bits.push(p.artist);
    if (st.queueLength > 1) bits.push(`${player.queue.findIndex((f) => f.id === cur.id) + 1}/${st.queueLength}`);
    const sub = $('#pSub');
    const subText = bits.join(' · ') || cur.liver || '';
    if (sub && uiLast.sub !== subText) { uiLast.sub = subText; sub.textContent = subText; }
    const thumb = $('#pThumb');
    const cover = coverOf(cur);
    const cvT = cover.thumb || cover.full || '';
    const thumbKey = `${cur.id}|${cvT}`;
    if (thumb && uiLast.thumb !== thumbKey) {
      uiLast.thumb = thumbKey;
      // 곡이 바뀌면 먼저 지우고 새 커버(또는 기본 아이콘)를 넣는다 — 이전 곡 <img>가 남지 않게
      if (cvT) {
        thumb.innerHTML = `<img src="${esc(cvT)}" alt="" decoding="async" />`;
        const img = thumb.querySelector('img');
        if (img) img.addEventListener('error', () => {
          // 커버를 못 불러오면 빈 네모를 남기지 말고 기본 아이콘으로 내린다
          if (uiLast.thumb === thumbKey) {
            uiLast.thumb = `${cur.id}|!err`;
            thumb.innerHTML = '<svg><use href="#i-mic"/></svg>';
          }
        }, { once: true });
      } else {
        thumb.innerHTML = '<svg><use href="#i-mic"/></svg>';
      }
    }
    uiLast.id = cur.id;
    const dur = st.duration || p.duration || shared?.data?.durations?.[cur.id] || 0;
    setSeek(st.currentTime, dur || 0, false);
    if (dur > 0 && shared && st.duration > 0 && Math.abs((shared.data.durations?.[cur.id] || 0) - st.duration) > 1) {
      if (!isHeartFile(cur)) shared.setDuration?.(cur.id, st.duration);
    }
  }

  const playBtn = $('#btnPlay');
  if (playBtn) {
    const playKey = st.isPlaying ? 'pause' : 'play';
    if (uiLast.playKey !== playKey) {
      uiLast.playKey = playKey;
      playBtn.innerHTML = `<svg><use href="${st.isPlaying ? '#i-pause' : '#i-play'}"/></svg>`;
    }
  }

  const flags = $('#pFlags');
  if (flags) {
    const flagsHTML = [
      st.loading ? `<span class="pflag">${st.loadingProgress != null ? `불러오는 중 ${st.loadingProgress}%` : '불러오는 중…'}</span>` : '',
      st.ab.a != null ? `<span class="pflag">A–B ${fmtTime(st.ab.a)} ~ ${st.ab.b != null ? fmtTime(st.ab.b) : '…'}<button data-act="ab-clear">✕</button></span>` : '',
      st.sleep.mode ? `<span class="pflag timer">${st.sleep.mode === 'track' ? '이 트랙 끝나면 정지' : '취침 ' + fmtLeft(st.sleep.endsAt)}<button data-act="sleep-clear">✕</button></span>` : '',
      cur && offlineIds.has(cur.id) ? '<span class="pflag">오프라인</span>' : '',
    ].join('');
    if (uiLast.flags !== flagsHTML) { uiLast.flags = flagsHTML; flags.innerHTML = flagsHTML; }
  }
  // live lyric highlight in the now-playing sheet
  if (ui.sheet === 'now' && cur) {
    updateNowSheet(st);
    updateNowLyric(st.currentTime);
  }
  // list play-state
  syncCardStates();
}

function fmtLeft(endsAt) {
  if (!endsAt) return '';
  const left = Math.max(0, endsAt - Date.now());
  const m = Math.floor(left / 60000);
  const s = Math.floor((left % 60000) / 1000);
  return `${m}:${String(s).padStart(2, '0')}`;
}

let dragging = false;
function setSeek(t, dur, apply) {
  const pct = dur > 0 ? Math.min(100, (t / dur) * 100) : 0;
  const bar = $('#playerBar');
  if (bar) bar.style.setProperty('--pct', `${pct}%`);
  const prog = $('#pProg');
  if (prog) prog.style.width = `${pct}%`;
  const el = $('#seek');
  if (el && !dragging) {
    el.value = String(dur > 0 ? Math.round((t / dur) * 1000) : 0);
    el.style.setProperty('--pct', `${pct}%`);
  } else if (el && apply) {
    el.value = String(dur > 0 ? Math.round((t / dur) * 1000) : 0);
    el.style.setProperty('--pct', `${pct}%`);
  }
  const np = $('#npSeek');
  if (np && (!dragging || apply)) {
    np.value = String(dur > 0 ? Math.round((t / dur) * 1000) : 0);
    np.style.setProperty('--pct', `${pct}%`);
  }
}

let lastSync = { id: null, playing: null };
function syncCardStates() {
  if (!player?.current) return;
  const id = player.current.id;
  if (lastSync.id === id && lastSync.playing === player.isPlaying) return;
  lastSync = { id, playing: player.isPlaying };
  for (const card of $$('#listArea .card')) {
    const on = card.dataset.id === id;
    card.classList.toggle('is-playing', on);
    if (on) {
      const icon = card.querySelector('.cbtn-play use');
      if (icon) icon.setAttribute('href', player.isPlaying ? '#i-pause' : '#i-play');
    } else {
      const icon = card.querySelector('.cbtn-play use');
      if (icon) icon.setAttribute('href', '#i-play');
    }
  }
}

/* ─────────────────────────── sheets ─────────────────────────── */
const ui = { sheet: null, lyricIdx: -1, sheetFile: null, seg: 'lyrics', panelKey: '', stack: [], queueSel: new Set(), queueSelect: false, memoPin: null, memoLastT: null };

function openSheet(title, html, { tall = false, full = false } = {}) {
  const sheetEl = $('#sheet');
  const overlay = $('#overlay');
  const old = $('#sheetBody');
  // 시트가 이미 떠 있으면 지금 화면을 접어 두고 그 위에 겹쳐 연다 (닫으면 이전 화면으로 돌아간다)
  if (!overlay.hidden && old) {
    // 같은 화면을 다시 그리는 경우(정렬 토글·태그 추가·다음 곡으로 넘어감 등)는 겹쳐 쌓지 않고
    // 그 자리에서 바꾼다. 쌓아 두면 닫아도 같은 화면이 다시 나와 두 번 닫아야 한다.
    if (old.dataset.owner && old.dataset.owner === (ui.sheet || '')) {
      old.remove();
    } else {
      ui.stack.push({
        body: old,
        title: $('#sheetTitle').textContent,
        sheet: old.dataset.owner || ui.sheet,
        full: sheetEl.classList.contains('is-full'),
        tall: sheetEl.classList.contains('is-tall'),
      });
      old.remove();
    }
  } else if (old) {
    old.remove();
    ui.stack = [];
  }
  $('#sheetTitle').textContent = title;
  const body = document.createElement('div');
  body.className = 'sheet-body';
  body.id = 'sheetBody';
  body.innerHTML = html;
  sheetEl.appendChild(body);
  body.dataset.owner = ui.sheet || '';
  sheetEl.classList.toggle('is-tall', tall && !full);
  sheetEl.classList.toggle('is-full', !!full);
  const closeUse = $('#sheetClose')?.querySelector('use');
  if (closeUse) closeUse.setAttribute('href', full ? '#i-chevd' : '#i-close');
  sheetEl.style.transform = '';
  sheetEl.style.transition = '';
  overlay.style.opacity = '';
  overlay.hidden = false;
  body.scrollTop = 0;
  bindScrollMark(body);
  document.body.style.overflow = 'hidden';
  document.body.classList.add('sheet-open');
  bindSheetSwipe(true);
  return body;
}

function refreshNowSheet() {
  if (!player?.current) return;
  updateNowSheet({
    current: player.current,
    isPlaying: player.isPlaying,
    currentTime: player.loaded ? (player.audio.currentTime || 0) : 0,
    duration: player.loaded && Number.isFinite(player.audio.duration) ? player.audio.duration : 0,
    ab: { ...player.ab },
    sleep: { ...player.sleep },
    shuffle: player.shuffle,
  });
}

function closeAllSheets() {
  ui.stack = [];
  closeSheet();
}

/** 위에서 아래로 쓸어내리면 시트가 내려가며 닫힌다 (미니 플레이어로 복귀) */
let sheetSwipeBound = [];
function bindSheetSwipe(enabled) {
  for (const [el, type, fn] of sheetSwipeBound) el.removeEventListener(type, fn);
  sheetSwipeBound = [];
  const on = (el, type, fn) => { el.addEventListener(type, fn); sheetSwipeBound.push([el, type, fn]); };
  const sheet = $('#sheet');
  const grab = sheet.querySelector('.sheet-grab');
  const head = sheet.querySelector('.sheet-head');
  if (!sheet || !grab) return;
  sheet.style.transform = '';
  sheet.style.transition = '';
  if (!enabled) return;

  let startY = 0, dy = 0, active = false, pid = null, lastY = 0, lastT = 0, vy = 0;
  const start = (e) => {
    active = true;
    pid = e.pointerId;
    startY = lastY = e.clientY;
    lastT = Date.now();
    vy = 0;
    dy = 0;
    sheet.style.transition = 'none';
    sheet.classList.add('is-dragging');
    document.body.classList.add('sheet-drag');
  };
  const move = (e) => {
    if (!active || (pid != null && e.pointerId !== pid)) return;
    dy = Math.max(0, e.clientY - startY);
    const now = Date.now();
    const dt = now - lastT;
    if (dt > 0) { vy = (e.clientY - lastY) / dt; lastY = e.clientY; lastT = now; }
    // 끌어내릴수록 살짝 무게가 붙어 부드럽게 따라온다
    sheet.style.transform = `translate3d(0, ${dy}px, 0)`;
    if (dy > 2) $('#overlay').style.opacity = String(Math.max(0.12, 1 - dy / (sheet.offsetHeight * 0.9)));
  };
  const end = (e) => {
    if (!active) return;
    active = false;
    pid = null;
    sheet.classList.remove('is-dragging');
    document.body.classList.remove('sheet-drag');
    $('#overlay').style.opacity = '';
    const h = sheet.offsetHeight || 600;
    const flick = vy > 0.55 && dy > 24;   // 빠르게 튕기면 짧게 끌어도 닫힌다
    if (dy > h * 0.22 || flick) {
      const rest = Math.max(0, h - dy);
      sheet.style.transition = `transform ${Math.min(320, 140 + rest * 0.28)}ms cubic-bezier(.32,.72,0,1)`;
      sheet.style.transform = 'translate3d(0, 100%, 0)';
      setTimeout(() => { closeSheet(); sheet.style.transform = ''; sheet.style.transition = ''; }, 220);
    } else {
      // 손을 뗀 속도만큼 살짝 튕겨 제자리로
      sheet.style.transition = 'transform .26s cubic-bezier(.22,.9,.32,1.08)';
      sheet.style.transform = '';
    }
  };
  for (const el of [grab, head]) {
    on(el, 'pointerdown', (e) => {
      if (e.target.closest('button')) return;   // 머리줄의 버튼(닫기·공유)은 누르는 대로 둔다
      if (e.button != null && e.button !== 0) return;
      try { el.setPointerCapture(e.pointerId); } catch {}
      start(e);
      e.preventDefault();
    });
    on(el, 'pointermove', move);
    on(el, 'pointerup', end);
    on(el, 'pointercancel', end);
    on(el, 'lostpointercapture', end);
  }

  // 재생 화면에서는 커버를 끌어내려도 닫지 않는다 — 대신 커버가 줄어드는 데 한계를 둔다
  // (닫기는 위 손잡이·머리 부분을 끌어내리면 된다)
}

function closeSheet() {
  const sheetEl = $('#sheet');
  const overlay = $('#overlay');
  const cur = $('#sheetBody');
  const prev = ui.stack.pop();
  if (prev) {
    cur?.remove();
    sheetEl.appendChild(prev.body);
    $('#sheetTitle').textContent = prev.title;
    sheetEl.classList.toggle('is-full', prev.full);
    sheetEl.classList.toggle('is-tall', prev.tall);
    sheetEl.style.transform = '';
    sheetEl.style.transition = '';
    overlay.style.opacity = '';
    ui.sheet = prev.sheet;
    bindSheetSwipe(true);
    if (prev.sheet === 'now' && player?.current) {
      refreshNowSheet();
      updateStampUI();
      updateNotePill();
    }
    return;
  }
  overlay.hidden = true;
  ui.sheet = null;
  ui.sheetFile = null;
  ui.lyricIdx = -1;
  sheetEl.style.transform = '';
  sheetEl.style.transition = '';
  overlay.style.opacity = '';
  document.body.style.overflow = '';
  document.body.classList.remove('sheet-open');
}

/* settings */
/** 이 앱의 주소 — 해시(#/track/…)는 빼고 사이트 주소만 */
function appPageUrl() {
  return location.origin + location.pathname;
}

function openSettings() {
  ui.sheet = 'settings';
  const isLive = state.mode === 'live';
  const online = drive.connected;
  const stateText = isLive
    ? (online ? 'Google Drive에 연결됨' : '저장된 목록만 보는 중')
    : '데모 모드';
  const subText = isLive
    ? `파일 ${state.files.length}개 · 폴더 ${state.folders.length}개${state.cachedAt ? ` · ${esc(fmtDate(new Date(state.cachedAt).toISOString()))}에 받은 목록` : ''}`
    : '연결하면 실제 드라이브의 NIJI VOICE 폴더를 불러와요.';
  const idx = indexCount();
  const idxTotal = state.files.length;
  const idxPct = idxTotal ? Math.round((idx / idxTotal) * 100) : 0;

  const body = openSheet('설정', `
    <div class="set-scroll">

      <section class="set-sec">
        <div class="set-cap">연결</div>
        <p class="set-desc">드라이브와 이어져 있는지 확인해요.</p>
        <div class="set-card">
          <div class="set-row">
            <div class="set-l"><b>${stateText}</b><span>${subText}</span></div>
            <button class="mini ${isLive && online ? '' : 'has-content'}" data-act="connect">${isLive && online ? '다시 연결' : '연결하기'}</button>
          </div>
        </div>
      </section>

      <section class="set-sec">
        <div class="set-cap">내 정보</div>
        <p class="set-desc">메모와 답글에 표시되는 이름이에요.</p>
        <div class="set-card">
          <div class="set-row">
            <div class="set-l"><b>닉네임</b><span>${esc(personal.nickname || '게스트')}${currentUserEmail() ? ` · ${esc(currentUserEmail())}` : ''}</span></div>
            <button class="mini" data-act="nick">변경</button>
          </div>
        </div>
      </section>

      <section class="set-sec">
        <div class="set-cap">앱 주소</div>
        <p class="set-desc">사파리 같은 브라우저에서 이 화면을 그대로 열거나, 주소를 복사해 둘 수 있어요.</p>
        <div class="set-card">
          <div class="set-row">
            <div class="set-l"><b>외부 링크로 열기</b><span>새 창에서 같은 화면을 열어요.</span></div>
            <a class="mini has-content" href="${esc(appPageUrl())}" target="_blank" rel="noopener noreferrer" style="text-decoration:none">열기</a>
          </div>
          <div class="set-hr"></div>
          <div class="set-row">
            <div class="set-l"><b>앱 링크 복사</b><span>주소를 복사해 붙여넣어요.</span></div>
            <button class="mini" data-act="copy-link">복사</button>
          </div>
        </div>
      </section>

      <section class="set-sec">
        <div class="set-cap">목록·재생</div>
        <p class="set-desc">앱을 열 때 목록을 어떻게 가져올지 정해요.</p>
        <div class="set-card">
          <div class="set-row">
            <label class="set-l" for="setAutoSync"><b>열 때 목록 다시 받기</b><span>앱을 열면 드라이브에서 목록을 새로 받아와요.<br>꺼 두면 저장해 둔 목록을 그대로 써요.</span></label>
            <label class="switchrow" style="flex:0 0 auto"><input type="checkbox" id="setAutoSync" ${personal.autoSync ? 'checked' : ''} data-instant="1" /></label>
          </div>
          <div class="set-hr"></div>
          <div class="set-row">
            <label class="set-l" for="setResume"><b>보이스 이어 듣기</b><span>듣던 자리에서 이어서 재생해요.<br>끄면 항상 처음부터 재생해요.</span></label>
            <label class="switchrow" style="flex:0 0 auto"><input type="checkbox" id="setResume" ${personal.resumePlayback !== false ? 'checked' : ''} /></label>
          </div>
        </div>
      </section>

      <section class="set-sec">
        <div class="set-cap">저장 공간</div>
        <p class="set-desc">이 기기에 저장해 둔 것들이에요.</p>
        <div class="set-card">
          <div class="set-row">
            <div class="set-l"><b>오프라인 저장</b><span id="offlineUsage">계산 중…</span></div>
            <button class="mini danger" data-act="clear-offline">전체 삭제</button>
          </div>
          <div class="set-hr"></div>
          <div class="set-row">
            <div class="set-l"><b>자막 인덱스</b><span id="idxUsage">${idx} / ${idxTotal} 파일 · ${idxPct}%</span></div>
            <button class="mini" data-act="index-run">${state.indexRunning ? '중지' : '인덱싱'}</button>
            <button class="mini danger" data-act="clear-index">삭제</button>
          </div>
          <div class="set-bar" id="idxBar"><i style="width:${idxPct}%"></i></div>
          <p class="set-hint">오프라인이면 인터넷 없이 재생돼요. 자막 인덱스는 자막 검색과 커버 표시에 쓰여요.</p>
        </div>
      </section>

      <section class="set-sec">
        <details class="set-acc">
          <summary>앱 설치<span class="acc-sub">아이폰 홈 화면에 추가</span></summary>
          <div class="acc-in">
            <ol class="steps">
              <li>Safari로 이 페이지를 엽니다.</li>
              <li>하단의 <b>공유</b> 버튼을 누릅니다.</li>
              <li><b>홈 화면에 추가</b>를 고르면 앱처럼 열려요.</li>
            </ol>
            <p class="set-hint">홈 화면에서 열면 주소창 없이 전체 화면으로 뜨고, 잠금화면에서도 재생·다음 곡을 바꿀 수 있어요.</p>
          </div>
        </details>
      </section>

      <section class="set-sec">
        <details class="set-acc">
          <summary>고급<span class="acc-sub">연결 설정·폴더 옵션</span></summary>
          <div class="acc-in">
            <div class="field">
              <label>Google OAuth Client ID</label>
              <input type="text" id="setClientId" placeholder="000000000000-xxxxxxxx.apps.googleusercontent.com" value="${esc(settings.clientId)}" autocapitalize="off" autocomplete="off" spellcheck="false" />
              <p class="hint">Google Cloud Console → 사용자 인증 정보 → “OAuth 클라이언트 ID(웹 애플리케이션)”. 승인된 JavaScript 출처에 <b>https://harumana.github.io</b> 를 넣어 주세요.</p>
            </div>
            <div class="field">
              <label>루트 폴더 (NIJI VOICE)</label>
              <div class="row">
                <input type="text" id="setRootId" placeholder="폴더 ID 또는 드라이브 링크" value="${esc(settings.rootId)}" autocapitalize="off" autocomplete="off" spellcheck="false" />
                <button class="chip" data-act="detect">자동 찾기</button>
              </div>
              <p class="hint">비워 두고 “연결하기”를 누르면 드라이브에서 <b>NIJI VOICE</b> 폴더를 자동으로 찾아요.</p>
            </div>
            <div class="field">
              <label>폴더 옵션</label>
              <label class="switchrow">
                <input type="checkbox" id="setBackup" ${settings.includeBackup ? 'checked' : ''} />
                <span>“00_원본 백업(태깅 전)” 폴더도 불러오기</span>
              </label>
              <p class="hint">기본은 꺼짐 — 태깅 전 원본 사본이 목록에서 빠져 중복이 줄어요.</p>
            </div>
            <div class="field">
              <label>통합 목차</label>
              <div class="row">
                <span class="set-hint" id="indexInfo" style="margin:0;flex:1 1 auto">${indexInfo.at ? `${indexInfo.items}개 항목 · ${esc(fmtDate(indexInfo.at))} 갱신` : '아직 없어요'}</span>
                <button class="mini" data-act="index-build">새로고침</button>
              </div>
              <p class="hint" id="indexState" style="margin:2px 0 0">${indexState.error ? `마지막 자동 갱신 실패: ${esc(indexState.error)}` : indexState.at ? `자동 갱신 ${esc(fmtDate(indexState.at))} · +${indexState.added} / ~${indexState.changed} / -${indexState.removed}` : '새로고침하면 바뀐 부분만 자동으로 반영해요'}</p>
              <p class="hint">드라이브에 <b>${INDEX_NAME}</b> 로 저장돼요. 폴더·작품·트랙·유닛·참여 라이버·태그 누락을 담아요.</p>
            </div>
            ${state.heart.count ? `<div class="field">
              <label>내 하트곡</label>
              <span class="set-hint" style="margin:0;display:block">${state.heart.count}곡 · 나만 보기${state.heart.at ? ` · ${esc(fmtDate(new Date(state.heart.at).toISOString()))} 확인` : ''}</span>
              <p class="hint">개인 드라이브의 <b>${HEART_FOLDER_NAME}</b> 폴더만 읽어요. 공유 목차·공유 메모·자막에는 들어가지 않고, 다른 계정으로 로그인하면 아예 보이지 않아요.</p>
            </div>` : ''}
            <div class="field">
              <label>유닛 진단</label>
              <button class="mini" data-act="unit-diag">인식된 유닛 보기</button>
              <div id="unitDiagList" class="set-hint" style="margin-top:8px"></div>
              <p class="hint">폴더명 → 그룹 아티스트 태그 → 표 순서로 유닛을 알아봐요. 새 유닛도 폴더만 제대로 있으면 자동으로 잡혀요.</p>
            </div>
            <div class="field">
              <label>오류 기록</label>
              <div class="row">
                <span class="set-hint" id="errCount" style="margin:0;flex:1 1 auto">${(window.__errors || []).length ? `${(window.__errors || []).length}건 쌓였어요` : '아직 없어요'}</span>
                <button class="mini" data-act="err-log">보기</button>
              </div>
              <p class="hint">화면이 안 넘어가거나 멈출 때 여기 남아요. 문의할 때 이 내용을 보내 주세요.</p>
            </div>
            <div class="field">
              <label>연결 해제</label>
              <button class="btn-secondary danger-row" data-act="disconnect">이 기기에서 연결 끊기</button>
              <p class="hint">연결만 끊어요. 드라이브의 파일과 메모는 지워지지 않아요.</p>
            </div>
          </div>
        </details>
      </section>

      <section class="set-sec">
        <details class="set-acc">
          <summary>정보<span class="acc-sub">개인정보·버전</span></summary>
          <div class="acc-in">
            <p class="set-hint">음원·자막·메모는 이 브라우저와 내 Google 드라이브에만 있고, 서버로 보내지 않아요. 즐겨찾기·재생목록·이어 듣기 위치·재생 기록·나만 보기 메모는 내 드라이브의 개인 파일에 저장돼서 다른 기기에서 로그인해도 그대로 이어져요.</p>
            <p class="set-hint">나만 보기 메모는 내 드라이브의 <b>${PRIVATE_META_NAME}</b> 에만 저장되고 다른 사람에게는 보이지 않아요. 공유 메모·태그는 <b>${META_NAME}</b> 에 저장되어 같은 드라이브를 연결한 사람과 함께 봐요.</p>
            <p class="set-hint" style="margin-top:14px">NIJI VOICE ${APP_VERSION} · build ${APP_BUILD}</p>
          </div>
        </details>
      </section>

      <div style="height:6px"></div>
    </div>
    <div class="set-foot">
      <button class="btn-primary" data-act="save-settings">저장</button>
    </div>
  `, { tall: true });
  body.classList.add('is-setsheet');

  db.audioUsage().then((u) => {
    const el = $('#offlineUsage');
    if (el) el.textContent = `${u.count}개${u.bytes ? ` · ${fmtBytes(u.bytes)}` : ''}`;
  }).catch(() => {
    const el = $('#offlineUsage');
    if (el) el.textContent = '불러오지 못했어요';
  });

  body.addEventListener('change', (e) => {
    // 스위치는 누르는 즉시 저장한다 — 저장 버튼을 안 눌러 되돌아가던 문제
    const id = e.target.id;
    if (id === 'setAutoSync') {
      personal.autoSync = !!e.target.checked;
      savePersonal();
      toast(personal.autoSync ? '열 때 목록을 새로 받아요' : '저장해 둔 목록을 그대로 써요');
      return;
    }
    if (id === 'setResume') {
      personal.resumePlayback = !!e.target.checked;
      savePersonal(true);
      toast(personal.resumePlayback ? '듣던 자리에서 이어서 재생해요' : '항상 처음부터 재생해요');
    }
  });

  body.addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const act = b.dataset.act;
    if (act === 'connect') connectFromUI();
    if (act === 'nick') { openNickname(); return; }
    if (act === 'save-settings') saveSettingsFromUI();
    if (act === 'copy-link') {
      copyText(appPageUrl()).then((ok) => toast(ok ? '앱 링크를 복사했어요' : '복사하지 못했어요. 주소를 길게 눌러 복사해 주세요.', { err: !ok }));
    }
    if (act === 'detect') detectFolder();
    if (act === 'disconnect') {
      if (!confirm('이 기기에서 연결을 끊을까요? 드라이브의 파일은 지워지지 않아요.')) return;
      drive.signOut();
      try {
        localStorage.removeItem(treeCacheKey(settings.rootId));
        localStorage.removeItem(metaCacheKey(settings.rootId));
      } catch {}
      parsedCache.clear();
      cachedEmpty.clear();
      showDisconnected();
      toast('연결을 해제했어요.');
      closeSheet();
    }
    if (act === 'clear-offline') {
      if (!confirm('오프라인 저장한 보이스를 모두 지울까요?')) return;
      db.clear('audio')
        .then(() => {
          offlineIds.clear();
          saveOfflineMirror();
          toast('오프라인 저장을 비웠어요');
          const u = $('#offlineUsage');
          if (u) u.textContent = '0개';
          renderList();
        })
        .catch((e) => toast(`비우지 못했어요: ${e?.message || e}`, { err: true }));
    }
    if (act === 'clear-index') {
      if (!confirm('자막·커버 캐시를 지울까요? 다시 만들 수 있어요.')) return;
      db.clear('parsed')
        .then(() => {
          parsedCache.clear();
          cachedEmpty.clear();
          const u = $('#idxUsage');
          if (u) u.textContent = `0 / ${state.files.length} 파일 · 0%`;
          const bar = $('#idxBar i');
          if (bar) bar.style.width = '0%';
          toast('자막 인덱스를 지웠어요');
          renderList();
        })
        .catch((e) => toast(`지우지 못했어요: ${e?.message || e}`, { err: true }));
    }
    if (act === 'index-build') {
      const el = $('#indexInfo');
      if (el) el.textContent = '만드는 중…';
      syncIndexAuto({ full: true }).then(() => {
        const box = $('#indexInfo');
        if (box) box.textContent = indexState.error ? '실패' : `${indexInfo.items}개 항목 · 태그 누락 ${indexInfo.missing} · 방금 전체 재생성`;
      }).catch((e) => toast(`목차를 만들지 못했어요: ${e?.message || e}`, { err: true }));
    }
    if (act === 'unit-diag') {
      const el = $('#unitDiagList');
      if (!el) return;
      const map = collectUnits();
      const label = { folder: '폴더명', tpe2: '그룹 태그', table: '표' };
      el.innerHTML = map.size
        ? [...map.entries()].sort((a, b) => b[1].ids.size - a[1].ids.size)
          .map(([name, info]) => `<div style="display:flex;gap:6px"><b style="flex:1 1 auto">${esc(name)}</b><span>${label[info.basis] || info.basis} · ${info.ids.size}개</span></div>`).join('')
        : '인식된 유닛이 없어요.';
    }
    if (act === 'err-log') {
      const list = (window.__errors || []).slice().reverse();
      openSheet('오류 기록', list.length
        ? `<p class="set-hint" style="margin:0 0 8px">최근 ${list.length}건 · 위가 최신</p><div style="font-family:ui-monospace,monospace;font-size:12px;line-height:1.6;word-break:break-all">${list.map((l) => `<div>${esc(l)}</div>`).join('')}</div>`
        : '<div class="lrc-empty">기록된 오류가 없어요.</div>', { tall: true });
    }
    if (act === 'render-retry') { renderAll(); return; }
    if (act === 'hard-reload') {
      // 코드 자체가 새로 바뀌었을 땐 화면만 다시 그려서는 안 고쳐진다 — 앱을 통째로 다시 받는다
      const clear = async () => {
        try {
          const wins = (await navigator.serviceWorker?.getRegistrations?.()) || [];
          await Promise.all(wins.map((r) => r.update().catch(() => {})));
          for (const k of (await caches?.keys?.()) || []) await caches.delete(k);
        } catch {}
      };
      clear().finally(() => location.reload());
      return;
    }
    if (act === 'index-run') { closeSheet(); startIndexing(); }
  });
}

function showConnectError(e) {
  ui.sheet = 'diag';
  const msg = e?.message || String(e || '알 수 없는 오류');
  const origin = location.origin;
  const body = openSheet('연결 진단', `
    <div class="field">
      <label>오류 내용</label>
      <p class="note" style="color:var(--new);word-break:break-word">${esc(msg)}</p>
    </div>
    <div class="field">
      <label>확인 목록</label>
      <ol class="steps">
        <li>Google Cloud 프로젝트에서 <b>Google Drive API</b>를 사용 설정했나요?</li>
        <li>OAuth 클라이언트가 <b>웹 애플리케이션</b>이고, 승인된 JavaScript 출처에 <b>${esc(origin)}</b>가 들어 있나요?</li>
        <li>OAuth 동의 화면의 <b>테스트 사용자</b>에 지금 접속한 Gmail을 추가했나요?</li>
        <li>폴더 ID가 공유 드라이브 안의 <b>NIJI VOICE</b> 폴더가 맞나요?</li>
        <li>앱을 <b>${esc(origin)}</b> 주소로 열었나요? (localhost 등 다른 주소면 출처가 다릅니다)</li>
      </ol>
    </div>
    <div class="btnrow">
      <button class="btn-primary" data-act="retry">다시 연결</button>
      <button class="btn-secondary" data-act="to-settings">설정으로</button>
    </div>
    <p class="hint">연결 전에도 데모 모드로 모든 기능을 써 볼 수 있어요.</p>
  `);
  body.addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-act]');
    if (!b) return;
    if (b.dataset.act === 'retry') connectFromUI();
    if (b.dataset.act === 'to-settings') openSettings();
  });
}

function parseFolderInput(v) {
  const s = String(v || '').trim();
  if (!s) return '';
  const m = s.match(/folders\/([\w-]{10,})/) || s.match(/[?&]id=([\w-]{10,})/);
  if (m) return m[1];
  return isValidDriveId(s) ? s : '';
}

async function saveSettingsFromUI() {
  const clientId = ($('#setClientId')?.value || '').trim();
  const rootId = parseFolderInput($('#setRootId')?.value || '');
  const prevRoot = settings.rootId;
  const prevBackup = settings.includeBackup;
  settings.clientId = clientId;
  if (rootId !== settings.rootId) folderCoverMap = null;
  settings.rootId = rootId;
  settings.includeBackup = !!$('#setBackup')?.checked;
  // 폴더나 원본 백업 범위가 바뀌면 증분 기준을 버리고 전체를 다시 훑는다
  if (prevRoot !== settings.rootId || prevBackup !== settings.includeBackup) {
    clearChangeState(prevRoot);
    clearChangeState(settings.rootId);
  }
  const autoEl = $('#setAutoSync');
  if (autoEl) { personal.autoSync = !!autoEl.checked; savePersonal(); }
  saveJSON(SETTINGS_KEY, settings);
  drive.setClientId(clientId);
  toast('저장했어요');
  closeSheet();
  if (clientId) connectFromUI();
}

async function detectFolder() {
  if (!settings.clientId && !drive.clientId) { toast('먼저 OAuth Client ID를 넣어 주세요.', { err: true }); return; }
  try {
    drive.setClientId(($('#setClientId')?.value || settings.clientId).trim());
    await drive.ensure({ interactive: true });
    const found = await drive.findFolderByName('NIJI VOICE');
    if (!found.length) { toast('드라이브에서 NIJI VOICE 폴더를 찾지 못했어요.', { err: true }); return; }
    const pick = found.find((f) => f.driveId) || found[0];
    const input = $('#setRootId');
    if (input) input.value = pick.id;
    toast(`폴더를 찾았어요: ${pick.name}`);
  } catch (e) {
    toast(e?.message || '폴더를 찾지 못했어요.', { err: true });
  }
}

async function connectFromUI() {
  const clientId = ($('#setClientId')?.value || settings.clientId || '').trim();
  if (clientId) { settings.clientId = clientId; drive.setClientId(clientId); }
  const prevRoot = settings.rootId;
  const prevBackup = settings.includeBackup;
  const rootId = parseFolderInput($('#setRootId')?.value || settings.rootId || '');
  if (rootId) settings.rootId = rootId;
  const backupEl = $('#setBackup');
  if (backupEl) settings.includeBackup = !!backupEl.checked;
  if (prevRoot !== settings.rootId || prevBackup !== settings.includeBackup) {
    clearChangeState(prevRoot);
    clearChangeState(settings.rootId);
  }
  saveJSON(SETTINGS_KEY, settings);
  closeSheet();
  const ok = await loadLive({ interactive: true });
  if (ok) toast('연결 완료!');
}

/* nickname */
function openNickname() {
  ui.sheet = 'nick';
  const email = currentUserEmail();
  const body = openSheet('닉네임', `
    <p class="note">${email ? `현재 구글 계정(<b>${esc(email)}</b>)에 맞춰 저장돼요. 다시 로그인해도 그대로 유지됩니다.` : '메모에 표시될 이름이에요. 구글 드라이브를 연결하면 계정별로 계속 기억해요.'}</p>
    <div class="field">
      <label>닉네임</label>
      <input type="text" id="nickInput" maxlength="20" value="${esc(personal.nickname === '게스트' ? '' : personal.nickname)}" placeholder="예: 쭈" />
      <p class="hint">메모와 답글은 구글 계정을 기준으로 내 글이 구분됩니다.</p>
    </div>
    <button class="btn-primary" data-act="save-nick">저장</button>
  `);
  setTimeout(() => $('#nickInput')?.focus(), 80);
  body.addEventListener('click', async (e) => {
    if (!e.target.closest('[data-act="save-nick"]')) return;
    const v = ($('#nickInput')?.value || '').trim() || '게스트';
    personal.nickname = v.slice(0, 20);
    if (email && personal.nickname !== '게스트') {
      personal.nicknamesByEmail[email] = personal.nickname;
      if (shared?.setProfile && drive.connected) {
        shared.setProfile(email, personal.nickname).catch(() => {});
      }
    }
    savePersonal();
    renderHeader();
    renderList();
    closeSheet();
    toast(`닉네임을 “${personal.nickname}”으로 저장했어요`);
  });
}

/* tags */
function openTagSheet(fileIds) {
  // 내 하트곡은 공유 태그 파일에 쓰지 않는다 — 개인 폴더 정보만으로 구분된다
  const ids = (Array.isArray(fileIds) ? fileIds : [fileIds]).filter((id) => {
    const f = fileById(id);
    if (isHeartFile(f)) { toast('내 하트곡에는 태그를 붙이지 않아요.', { err: true }); return false; }
    return true;
  });
  if (!ids.length) return;
  ui.sheet = 'tag';
  const existing = new Set();
  for (const id of ids) for (const t of shared.tagsOf(id)) existing.add(t);
  const autoSet = new Set();
  for (const id of ids) { const f = fileById(id); if (f) for (const t of autoTagsOf(f)) autoSet.add(t); }
  const allTags = new Set();
  for (const f of state.files) for (const t of tagsOf(f)) allTags.add(t);

  const body = openSheet(ids.length > 1 ? `${ids.length}개 파일에 태그` : '태그', `
    ${ids.length === 1 ? `<div class="note" style="margin-bottom:6px">${esc(displayName(fileById(ids[0])?.name || ''))}</div>` : ''}
    <div class="taglist">
      ${[...existing].map((t) => `<span class="tagpill">#${esc(t)}<button data-act="rm-tag" data-tag="${esc(t)}"><svg><use href="#i-close"/></svg></button></span>`).join('') || '<span class="note">직접 붙인 태그가 없어요.</span>'}
    </div>
    ${autoSet.size ? `<div class="field"><label>자동 태그</label><div class="chiprow">${[...autoSet].map((t) => `<span class="chip auto">#${esc(t)}</span>`).join('')}</div><p class="hint">폴더 경로·파일명·앨범에서 자동으로 붙는 태그예요.</p></div>` : ''}
    <div class="field">
      <label>새 태그</label>
      <div class="row">
        <input type="text" id="tagInput" placeholder="예: 잠들기 전, 최애, 생일" maxlength="24" />
        <button class="chip" data-act="add-tag">추가</button>
      </div>
    </div>
    ${allTags.size ? `<div class="field"><label>기존 태그에서 고르기</label><div class="chiprow">${[...allTags].sort().map((t) =>
      `<button class="chip ${existing.has(t) ? 'is-on' : ''}" data-act="pick-tag" data-tag="${esc(t)}">#${esc(t)}</button>`).join('')}</div></div>` : ''}
  `);

  const add = async (tag) => {
    const t = String(tag || '').trim();
    if (!t) return;
    await shared.addTags(ids, t);
    toast(`#${t} 태그를 붙였어요`);
    renderFilters(); renderList();
    openTagSheet(ids);
  };

  body.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    if (b.dataset.act === 'add-tag') {
      const inp = $('#tagInput');
      if (inp?.value.trim()) { const v = inp.value; inp.value = ''; await add(v); }
    }
    if (b.dataset.act === 'pick-tag') await add(b.dataset.tag);
    if (b.dataset.act === 'rm-tag') {
      for (const id of ids) await shared.removeTag(id, b.dataset.tag);
      renderFilters(); renderList();
      openTagSheet(ids);
    }
  });
  body.addEventListener('keydown', async (e) => {
    if (e.key === 'Enter' && e.target.id === 'tagInput') {
      e.preventDefault();
      if (e.target.value.trim()) await add(e.target.value);
    }
  });
}

/* memos */
function openMemoSheet(file) {
  ui.sheet = 'memo';
  ui.sheetFile = file.id;
  const notes = combinedNotesOf(file.id);
  const t = player?.current?.id === file.id ? player.audio.currentTime || 0 : 0;
  const privOn = isMemoPrivate() || isHeartFile(file);
  const body = openSheet('타임스탬프 메모', `
    <div class="note" style="margin-bottom:4px">${esc(displayName(file.name))}</div>
    <div class="field">
      <div class="row" style="align-items:center;justify-content:space-between;margin-bottom:6px">
        <label style="margin:0">메모 남기기</label>
        ${isHeartFile(file) ? '<span class="chip is-on">🔒 내 하트곡</span>' : `<button type="button" class="chip ${privOn ? 'is-on' : ''}" data-act="toggle-memo-priv" id="sheetMemoPriv">${privOn ? '🔒 나만 보기' : '🌐 공유 메모'}</button>`}
      </div>
      <div class="row" style="align-items:center;gap:8px">
        <button class="chip" data-act="stamp" title="현재 재생 위치">${fmtTime(t)}</button>
        <input type="text" id="memoInput" placeholder="이 지점에 대한 메모…" maxlength="200" style="flex:1 1 auto;padding:11px 12px;border-radius:12px;border:1px solid var(--line);background:var(--surface-2)" />
        <button class="chip is-on" data-act="add-memo">남기기</button>
      </div>
      <p class="hint" id="sheetMemoHint">${isHeartFile(file) ? '내 하트곡 메모는 나만 보기로 저장돼요.' : privOn ? '내 구글 드라이브에만 저장돼 나만 볼 수 있어요.' : '공유 드라이브에 저장돼 함께 볼 수 있어요.'}</p>
    </div>
    <div class="taglist" id="memoList">
      ${notes.length ? notes.map((n) => `
        <div class="memo-card ${n.isPrivate ? 'is-private' : ''}" data-note-card="${esc(n.id)}">
          <div class="memo" data-note="${esc(n.id)}">
            <button class="memo-time" data-act="jump" data-note-id="${esc(n.id)}" data-t="${n.t ?? ''}">${n.t != null ? fmtTime(n.t) : '전체'}</button>
            <div class="memo-body">
              <div class="memo-text">${esc(n.text)}</div>
              <div class="memo-meta">${n.isPrivate ? '<span class="privbadge">🔒 나만 보기</span>' : esc(displayAuthor(n))} · ${esc(fmtDate(n.createdAt))} ${isNewNote(n) ? '<span class="newbadge">NEW</span>' : ''}
                ${isMineItem(n) ? '<button class="memo-del" data-act="del" data-file="' + esc(file.id) + '" data-id="' + esc(n.id) + '" data-priv="' + (n.isPrivate ? '1' : '') + '">삭제</button>' : ''}
              </div>
            </div>
          </div>
          ${n.isPrivate ? '' : memoRepliesHTML({ ...n, fileId: file.id }, { own: true })}
        </div>`).join('') : '<div class="note">아직 메모가 없어요.</div>'}
    </div>
  `);

  let stamp = t;
  body.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const act = b.dataset.act;
    if (act === 'toggle-memo-priv') {
      const next = !isMemoPrivate();
      setMemoPrivate(next);
      b.classList.toggle('is-on', next);
      b.textContent = next ? '🔒 나만 보기' : '🌐 공유 메모';
      const hint = $('#sheetMemoHint');
      if (hint) hint.textContent = next ? '내 구글 드라이브에만 저장돼 나만 볼 수 있어요.' : '공유 드라이브에 저장돼 함께 볼 수 있어요.';
      return;
    }
    if (act === 'stamp') {
      stamp = player?.current?.id === file.id ? player.audio.currentTime || 0 : 0;
      b.textContent = fmtTime(stamp);
    }
    if (act === 'add-memo') {
      const inp = $('#memoInput');
      const text = (inp?.value || '').trim();
      if (!text) { toast('메모 내용을 입력해 주세요.', { err: true }); return; }
      if (stamp > 0 && player?.current?.id !== file.id) {
        // keep the stamped time only for the playing file
      }
      const quote = noteQuoteAt(file.id, stamp);
      if (isMemoPrivate() || isHeartFile(file)) {
        await priv.addNote(file.id, { text, t: stamp, quote });
        toast('나만 보는 메모를 남겼어요');
      } else {
        await shared.addNote(file.id, { author: personal.nickname, authorEmail: currentUserEmail(), text, t: stamp, quote });
        toast('메모를 남겼어요');
      }
      renderList();
      openMemoSheet(file);
    }
    if (act === 'jump' && b.dataset.t !== '') {
      markNoteIdSeen(b.dataset.noteId, b);
      jumpTo(file, Number(b.dataset.t));
      closeSheet();
    }
    if (act === 'del') {
      try {
        if (b.dataset.priv === '1') await priv.removeNote(file.id, b.dataset.id);
        else await shared.removeNote(file.id, b.dataset.id, { by: personal.nickname, byEmail: currentUserEmail() });
        toast('메모를 지웠어요');
      }
      catch (e) { toast(e?.message || '지울 수 없어요', { err: true }); }
      renderList();
      openMemoSheet(file);
    }
  });
}

function jumpTo(file, seconds) {
  if (!Number.isFinite(seconds)) return;
  const target = Math.max(0, seconds - 1);
  if (player?.current?.id === file.id) {
    player.seek(target);
    if (!player.isPlaying) player.toggle();
  } else {
    playFile(file, { startAt: target });
  }
}

function jumpToFilter({ tag = '', liver = '' } = {}) {
  closeSheet();
  state.view = liver ? 'folders' : 'all';
  state.folderMode = 'collection';
  state.openPlaylistId = null;
  state.selectMode = false;
  state.search = '';
  const se = $('#searchInput');
  if (se) se.value = '';
  const cb = $('#btnClearSearch');
  if (cb) cb.hidden = true;
  state.filters.year.clear();
  state.filters.liver.clear();
  state.filters.tag.clear();
  if (tag) state.filters.tag.add(tag);
  if (liver) state.filters.liver.add(liver);
  if (liver) {
    state.collectionLiver = liver;
    personal.lastLiver = liver;
    savePersonal();
  }
  state.openSeries = null;
  state.filterBarOpen = false;
  renderAll();
  const sc = $('#scroller');
  if (sc) sc.scrollTo({ top: 0 });
  if (tag) toast(`#${tag} 태그로 모았어요`);
  else if (liver) toast(`${liver} 보이스만 보여드려요`);
}

/* subtitles */
function openLyricsSheet(file) {
  const rec = parsedCache.get(file.id);
  if (!rec && !cachedEmpty.has(file.id) && state.mode === 'live') {
    ui.sheet = 'lyrics';
    openSheet('자막', '<div class="loading"><span class="spin-ico"></span>자막을 읽는 중…</div>', { tall: true });
    loadParsed(file)
      .then(() => { if (ui.sheet === 'lyrics') openLyricsSheet(file); })
      .catch((e) => { toast(e?.message || '자막을 읽지 못했어요.', { err: true }); closeSheet(); });
    return;
  }
  ui.sheet = 'lyrics';
  const lyrics = rec?.lyrics || [];
  const transcript = shared.data.transcripts?.[file.id];
  const body = openSheet('자막', `
    <div class="note" style="margin-bottom:8px">${esc(displayName(file.name))}</div>
    ${lyrics.length ? `<div class="lyrics" id="sheetLyrics" style="--lrc-scale:${Number(personal.lyricScale) || 1}">${lyrics.map((l, i) => `
      <button class="lrc-line" data-act="seek" data-t="${l.time}" data-i="${i}">
        <span class="orig">${esc(l.orig)}</span>${l.trans ? `<span class="trans">${esc(l.trans)}</span>` : ''}
      </button>`).join('')}</div>`
      : `<div class="lrc-empty">이 파일에는 타임싱크 자막이 없어요.<br>MP3에 USLT 태그를 넣으면 여기서 바로 볼 수 있어요.</div>`}
    <div class="field">
      <label>자막 직접 붙여넣기 (공유 저장)</label>
      <textarea id="trOrig" placeholder="원문 자막">${esc(transcript?.original || '')}</textarea>
      <textarea id="trTrans" placeholder="해석 자막">${esc(transcript?.translated || '')}</textarea>
      <div class="btnrow"><button class="btn-secondary" data-act="save-sub">자막 저장</button></div>
      <p class="hint">여기에 넣은 자막은 드라이브의 공유 메타데이터에 저장되어, 자막 검색에도 함께 걸려요.</p>
    </div>
  `, { tall: true });

  if (player?.current?.id !== file.id) {
    // still show; clicking a line starts the file at that point
  }
  updateNowLyric(player?.current?.id === file.id ? player.audio.currentTime : -1);

  body.addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    if (b.dataset.act === 'seek') {
      jumpTo(file, Number(b.dataset.t));
    }
    if (b.dataset.act === 'save-sub') {
      if (isHeartFile(file)) { toast('내 하트곡은 자막을 저장하지 않아요.', { err: true }); return; }
      shared.setTranscript(file.id, {
        original: $('#trOrig')?.value || '',
        translated: $('#trTrans')?.value || '',
        author: personal.nickname,
      }).then(() => toast('자막을 저장했어요')).catch(() => toast('자막 저장에 실패했어요', { err: true }));
    }
  });
}

/* now playing — full-screen player */
function currentParsed(file) {
  return parsedCache.get(file.id) || {};
}

/** cover for playback surfaces: prefer the full artwork, fall back to the thumb */
function coverOf(file) {
  const info = coverInfoFor(file);
  if (!info) return { thumb: '', full: '' };
  return { thumb: info.thumb || info.full || '', full: info.full || info.thumb || '' };
}

function rateLabel(rate) {
  const r = Number(rate) || 1;
  if (Math.abs(r - 1) < 0.001) return '1.0x';
  return `${String(r)}x`;
}

/* ── 메모 시간 고정: 대사 줄·입력창에서 잡은 시간, 또는 '전체' ── */
function memoPinFor(file) {
  return ui.memoPin && ui.memoPin.fileId === file.id ? ui.memoPin : null;
}

function setMemoPin(file, t, extra = {}) {
  const prev = memoPinFor(file) || {};
  ui.memoPin = {
    fileId: file.id,
    t: t == null ? null : Math.max(0, Number(t) || 0),
    orig: extra.orig != null ? extra.orig : (prev.orig || ''),
    trans: extra.trans != null ? extra.trans : (prev.trans || ''),
    auto: extra.auto != null ? extra.auto : false,
  };
  if (ui.memoPin.t != null) ui.memoLastT = ui.memoPin.t;
  return ui.memoPin;
}

/** 이 트랙에 고정된 시간이 없으면 지금 위치로 하나 만든다 */
function ensureMemoPin(file) {
  const pin = memoPinFor(file);
  if (pin) return pin;
  const now = player?.current?.id === file.id ? (player.audio.currentTime || 0) : 0;
  return setMemoPin(file, now, { auto: true });
}

function memoStampLabel(pin) {
  const t = pin ? pin.t : null;
  return t == null ? '전체' : fmtTime(t);
}

/** 누르면 '구간 시간' ↔ '전체'를 오가는 시간 뱃지 */
function memoStampHTML(pin) {
  const t = pin ? pin.t : null;
  return `<button type="button" class="stamp ${t == null ? 'is-all' : ''}" id="npMemoStamp" data-act="np-stamp" data-t="${t == null ? '' : t}" title="누르면 ‘구간 시간’ ↔ ‘전체’" aria-label="메모 시간: ${memoStampLabel(pin)}">${memoStampLabel(pin)}</button>`;
}

/** 뱃지 글자만 바꿔 다시 그린다 (자막 스크롤·입력값을 지키기 위해) */
function updateStampUI() {
  const el = $('#npMemoStamp');
  if (!el) return;
  const pin = ui.memoPin;
  const t = pin ? pin.t : null;
  el.dataset.t = t == null ? '' : String(t);
  el.textContent = memoStampLabel(pin);
  el.classList.toggle('is-all', t == null);
  el.setAttribute('aria-label', `메모 시간: ${memoStampLabel(pin)}`);
  el.title = t == null ? '전체 메모 — 누르면 구간 시간으로' : '구간 시간 — 누르면 ‘전체’로';
}

/** 자막·대사 화면 아래에 붙는 한 줄 메모 입력 바 */
function lyricMemoBarHTML(pin) {
  const privOn = isMemoPrivate() || isHeartFile(pin ? fileById(pin.fileId) : null);
  return `
    <div class="np-lyricbar">
      ${memoStampHTML(pin)}
      <input id="npMemoInput" type="text" placeholder="이 지점에 메모…" maxlength="200" enterkeyhint="done" />
      <button type="button" class="lb-scope ${privOn ? 'is-on' : ''}" data-act="np-toggle-priv" aria-label="${privOn ? '나만 보기 메모' : '공유 메모'}" title="${privOn ? '🔒 나만 보기' : '🌐 공유 메모'}">${privOn ? '🔒' : '🌐'}</button>
      <button type="button" class="lb-send" data-act="np-add-memo">남기기</button>
    </div>`;
}

/** 메모 시트의 카드 한 장 — 시간을 누르면 그 지점으로 가고, 내 메모는 지울 수 있다 */
function nsNoteHTML(n, { file = null, withFile = false } = {}) {
  const mine = isMineItem(n);
  const fid = n.fileId || file?.id || '';
  const time = n.t != null ? fmtTime(n.t) : '전체';
  const jump = `data-act="ns-jump" data-id="${esc(fid)}" data-note-id="${esc(n.id)}" data-t="${n.t ?? ''}"`;
  return `
    <div class="memo-card ${n.isPrivate ? 'is-private' : ''}" data-note-card="${esc(n.id)}">
      ${withFile ? `<button type="button" class="memo-file" ${jump}>
        <span class="mf-name">${esc(fileTrackLabel(file || fileById(fid), fid))}</span>
        <span class="mf-time">${time}</span>
      </button>` : ''}
      <div class="memo">
        ${withFile ? '' : `<button type="button" class="memo-time" ${jump} aria-label="${time}로 이동">${time}</button>`}
        <div class="memo-body">
          <div class="memo-text">${esc(n.text)}</div>
          <div class="memo-meta">${n.isPrivate ? '<span class="privbadge">🔒 나만 보기</span>' : esc(displayAuthor(n))} · ${esc(fmtDate(n.createdAt))} ${isNewNote(n) ? '<span class="newbadge">NEW</span>' : ''}
            ${mine ? `<button type="button" class="memo-del" data-act="ns-del" data-file="${esc(fid)}" data-id="${esc(n.id)}" data-priv="${n.isPrivate ? '1' : ''}">삭제</button>` : ''}
          </div>
        </div>
      </div>
      ${n.isPrivate ? '' : memoRepliesHTML({ ...n, fileId: fid }, { own: 'np' })}
    </div>`;
}

function noteTimelineHTML(file) {
  const notes = combinedNotesOf(file.id);
  if (!notes.length) {
    return '<div class="ns-empty">아직 이 보이스에 메모가 없어요.<br>위 입력창에 남기면 시간 순서로 쌓여요.</div>';
  }
  return notes.map((n) => nsNoteHTML(n, { file })).join('');
}

/** 지금 재생 중인 이 보이스의 메모만 모아 보는 시트 */
function noteCountOf(file) {
  return file ? combinedNotesOf(file.id).length : 0;
}

function updateNotePill() {
  const el = $('#npNotes');
  if (!el || !player?.current) return;
  const n = noteCountOf(player.current);
  const label = el.querySelector('.np-note-label');
  if (label) label.textContent = n ? `메모 ${n}` : '메모';
  el.classList.toggle('is-on', !!n);
}

function openNoteSheet(file) {
  ui.sheet = 'npnotes';
  ui.sheetFile = file.id;
  ensureMemoPin(file);
  const body = openSheet('메모', `
    <div class="ns">
      <div class="ns-head">${lyricMemoBarHTML(memoPinFor(file))}</div>
      <div class="ns-title">이 보이스의 메모 <b>${noteCountOf(file)}</b>개 · 시간 순</div>
      <div id="noteList">${noteTimelineHTML(file)}</div>
    </div>
  `, { tall: true });
  bindNoteSheet(body, file);
}

function bindNoteSheet(body, file) {
  const rerender = (keepText = true) => {
    const text = keepText ? ($('#npMemoInput')?.value || '') : '';
    const comp = body.querySelector('#noteCompose');
    if (comp) {
      comp.innerHTML = lyricMemoBarHTML(memoPinFor(file));
      const inp = $('#npMemoInput');
      if (inp && text) inp.value = text;
    }
    const title = body.querySelector('.ns-title');
    if (title) title.innerHTML = `이 보이스의 메모 <b>${noteCountOf(file)}</b>개 · 시간 순`;
    const list = body.querySelector('#noteList');
    if (list) list.innerHTML = noteTimelineHTML(file);
  };

  const pinOnType = (e) => {
    if (e.target?.id !== 'npMemoInput') return;
    const cur = memoPinFor(file);
    if (cur && (cur.t == null || cur.auto === false)) return;
    const now = player?.current?.id === file.id ? player.audio.currentTime || 0 : 0;
    setMemoPin(file, now, { auto: true });
    updateStampUI();
  };
  body.addEventListener('focusin', pinOnType);
  body.addEventListener('input', pinOnType);
  body.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.target?.id !== 'npMemoInput' || e.isComposing) return;
    e.preventDefault();
    body.querySelector('[data-act="np-add-memo"]')?.click();
  });

  body.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const act = b.dataset.act;

    if (act === 'np-stamp') {
      const cur = memoPinFor(file);
      if (cur && cur.t != null) {
        setMemoPin(file, null, { orig: '', trans: '' });
      } else {
        const back = Number.isFinite(ui.memoLastT) ? ui.memoLastT : (player?.current?.id === file.id ? player.audio.currentTime || 0 : 0);
        setMemoPin(file, back, { auto: false });
      }
      updateStampUI();
      return;
    }

    if (act === 'np-toggle-priv') {
      const next = !isMemoPrivate();
      setMemoPrivate(next);
      b.classList.toggle('is-on', next);
      b.textContent = next ? '🔒' : '🌐';
      b.title = next ? '🔒 나만 보기' : '🌐 공유 메모';
      b.setAttribute('aria-label', next ? '나만 보기 메모' : '공유 메모');
      return;
    }

    if (act === 'np-add-memo') {
      const inp = $('#npMemoInput');
      const text = (inp?.value || '').trim();
      if (!text) { toast('메모 내용을 입력해 주세요.', { err: true }); return; }
      const stampEl = $('#npMemoStamp');
      const raw = stampEl ? stampEl.dataset.t : '';
      const t = raw === '' || raw == null ? null : Number(raw);
      if (inp) inp.value = '';
      const quote = noteQuoteAt(file.id, t);
      if (isMemoPrivate() || isHeartFile(file)) {
        await priv.addNote(file.id, { text, t, quote });
        toast(t == null ? '나만 보는 메모를 남겼어요 (전체)' : '나만 보는 메모를 남겼어요');
      } else {
        await shared.addNote(file.id, { author: personal.nickname, authorEmail: currentUserEmail(), text, t, quote });
        toast(t == null ? '메모를 남겼어요 (전체)' : '메모를 남겼어요');
      }
      renderList();
      renderTabs();
      rerender(false);
      return;
    }

    if (act === 'ns-jump') {
      markNoteIdSeen(b.dataset.noteId, b);
      const id = b.dataset.id || file.id;
      const f = fileById(id);
      if (!f) return;
      const raw = b.dataset.t;
      const same = player?.current?.id === id;
      if (raw === '' || raw == null) {
        if (!same) { playFile(f); closeSheet(); }
        return;
      }
      const sec = Math.max(0, Number(raw) - 1);
      if (same) {
        player.seek(sec);
        if (!player.isPlaying) player.toggle();
      } else {
        playFile(f, { startAt: sec });
        closeSheet();
      }
      return;
    }

    if (act === 'ns-del') {
      try {
        if (b.dataset.priv === '1') await priv.removeNote(b.dataset.file || file.id, b.dataset.id);
        else await shared.removeNote(b.dataset.file || file.id, b.dataset.id, { by: personal.nickname, byEmail: currentUserEmail() });
        toast('메모를 지웠어요');
      } catch (err) { toast(err?.message || '지울 수 없어요', { err: true }); }
      renderList();
      renderTabs();
      rerender(false);
      return;
    }

    if (act === 'memo-reply-open') {
      const card = b.closest('[data-note-card]') || b.closest('.memo');
      const form = card?.querySelector('.memo-reply-form');
      if (!form) return;
      form.hidden = !form.hidden;
      if (!form.hidden) form.querySelector('input')?.focus();
      return;
    }

    if (act === 'memo-add-reply' || act === 'np-add-reply') {
      const scope = b.closest('.memo-replies');
      const inp = scope?.querySelector('input');
      const text = (inp?.value || '').trim();
      if (!text) { toast('답글 내용을 입력해 주세요.', { err: true }); return; }
      await shared.addReply(b.dataset.file || file.id, b.dataset.id, { author: personal.nickname, authorEmail: currentUserEmail(), text });
      toast('답글을 남겼어요');
      renderTabs();
      rerender(false);
      return;
    }

    if (act === 'np-del-reply') {
      try {
        await shared.removeReply(b.dataset.file || file.id, b.dataset.id, b.dataset.reply, { by: personal.nickname, byEmail: currentUserEmail() });
        toast('답글을 지웠어요');
      } catch (err) { toast(err?.message || '지울 수 없어요', { err: true }); }
      renderTabs();
      rerender(false);
      return;
    }
  });
}

function focusMemoInput() {
  const inp = $('#npMemoInput');
  if (!inp) return;
  try { inp.focus({ preventScroll: true }); } catch (_) { try { inp.focus(); } catch (_) {} }
  // 키보드가 올라오며 입력창이 가려지지 않게
  setTimeout(() => { try { inp.scrollIntoView({ block: 'nearest' }); } catch (_) {} }, 120);
}

/** 메모 시트를 다시 그려도 쓰던 글과 커서가 날아가지 않게 */
function renderMemoPanel(file, { focus = false, keepText = true } = {}) {
  const list = $('#noteList');
  if (ui.sheet === 'npnotes' && list) {
    const prev = keepText ? ($('#npMemoInput')?.value || '') : '';
    list.innerHTML = noteTimelineHTML(file);
    const inp = $('#npMemoInput');
    if (inp && prev) inp.value = prev;
    if (focus) focusMemoInput();
  }
}

/** 자막·메모 시트를 끌어내려 접으면 위의 커버가 그만큼 커진다 */
/** np 안에서 패널·커버 자리를 뺀 나머지(제목·시크바·컨트롤·칩·손잡이·여백)가 차지한 높이 */
function npFixedHeight(npEl, panel, wrap) {
  let used = 0;
  const csNp = getComputedStyle(npEl);
  used += (parseFloat(csNp.paddingTop) || 0) + (parseFloat(csNp.paddingBottom) || 0);
  for (const el of npEl.children) {
    if (el === panel || el === wrap || el.hidden || !el.offsetHeight) continue;
    const cs = getComputedStyle(el);
    used += el.offsetHeight + (parseFloat(cs.marginTop) || 0) + (parseFloat(cs.marginBottom) || 0);
  }
  const csPanel = getComputedStyle(panel);
  used += (parseFloat(csPanel.marginTop) || 0) + (parseFloat(csPanel.marginBottom) || 0);
  return used;
}

/**
 * 자막·메모를 위로 끌어올려 큰 커버 자리가 사라질 만큼 좁아지면,
 * 커버를 없애지 않고 제목 정보 왼쪽의 작은 커버로 옮긴다.
 * 켜는 기준(64px)보다 끄는 기준(96px)을 높게 두어 경계에서 깜빡이지 않게 한다.
 * 미니 커버일 때도 큰 커버 자리는 빈 자리로 남아 있어, 두 상태 모두 '남은 커버 자리 높이'로 판단한다.
 * (커버 자리 높이는 높이 전환 애니메이션에 흔들리지 않게 패널의 목표 높이로 계산한다.)
 * 클래스가 바뀌었으면 true를 돌려준다.
 */
function syncMiniCover(npEl, panelH) {
  const wrap = npEl?.querySelector('#npArtWrap');
  const panel = npEl?.querySelector('#npPanel');
  if (!wrap || !panel) return false;
  const MINI_ON = 64;   // 큰 커버 자리가 이보다 좁아지면 미니 커버로
  const MINI_OFF = 96;  // 미니 상태에서는 빈 커버 자리가 이만큼 돌아와야 큰 커버로
  const wasMini = npEl.classList.contains('is-mini');
  const h = Number.isFinite(panelH) ? panelH : (parseFloat(panel.style.height) || panel.getBoundingClientRect().height);
  const wrapH = npEl.clientHeight - npFixedHeight(npEl, panel, wrap) - h;
  const wantMini = wasMini ? wrapH < MINI_OFF : wrapH < MINI_ON;
  if (wantMini === wasMini) return false;
  npEl.classList.toggle('is-mini', wantMini);
  return true;
}

let panelResizeHandler = null;
function bindPanelDrag(body) {
  const drag = body.querySelector('#npDrag');
  const panel = body.querySelector('#npPanel');
  const npEl = body.querySelector('.np');
  const wrap = body.querySelector('#npArtWrap');
  if (!drag || !panel || !npEl) return;

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const minH = 132; // 자막 편집 줄 + 자막 목록 + 메모 입력 바가 함께 보이는 높이
  // 자막 패널 최대 높이 — 손잡이를 끝까지 올리면 커버 자리가 0이 되고 제목·시크바·컨트롤 바로 아래부터 화면 끝까지 채운다
  const maxH = () => Math.max(minH, npEl.clientHeight - npFixedHeight(npEl, panel, wrap));
  // 저장값이 없을 때는 예전처럼 큰 커버가 3할(120~200px) 남는 높이에서 시작한다
  const defaultH = () => Math.max(minH, maxH() - Math.round(clamp(npEl.clientHeight * 0.3, 120, 200)));
  // 높이를 적용하고, 커버 자리가 기준보다 좁아지면 미니 커버로 바꾼 뒤 새 레이아웃에 맞춰 다시 맞춘다
  // 실제로 적용된 높이를 돌려준다
  const setPanelH = (h) => {
    const target = clamp(h, minH, maxH());
    panel.style.height = `${target}px`;
    if (!syncMiniCover(npEl, target)) return target;
    const fitted = clamp(h, minH, maxH());
    panel.style.height = `${fitted}px`;
    return fitted;
  };
  const applySaved = () => {
    const saved = Number(personal.panelH);
    setPanelH(saved > 0 ? saved : defaultH());
  };
  applySaved();
  // 폰트·커버가 늦게 자리 잡아 높이가 달라지면 한 번 더 맞춘다
  requestAnimationFrame(applySaved);
  setTimeout(applySaved, 260);

  // 재생 화면을 열 때마다 resize 핸들러가 쌓이지 않게 이전 것을 먼저 뗀다
  if (panelResizeHandler) window.removeEventListener('resize', panelResizeHandler);
  panelResizeHandler = applySaved;
  window.addEventListener('resize', panelResizeHandler);

  let startY = 0;
  let startH = 0;
  let dragging = false;

  drag.addEventListener('pointerdown', (e) => {
    dragging = true;
    startY = e.clientY;
    startH = panel.getBoundingClientRect().height;
    drag.setPointerCapture?.(e.pointerId);
    drag.classList.add('is-dragging');
    panel.classList.add('is-live-drag');
    e.preventDefault();
  });
  drag.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    setPanelH(startH - (e.clientY - startY));
  });
  const end = () => {
    if (!dragging) return;
    dragging = false;
    drag.classList.remove('is-dragging');
    panel.classList.remove('is-live-drag');
    personal.panelH = Math.round(panel.getBoundingClientRect().height);
    savePersonal();
    setPanelH(personal.panelH);
  };
  drag.addEventListener('pointerup', end);
  drag.addEventListener('pointercancel', end);

  // 두 번 두드리면 펼침/접힘
  drag.addEventListener('dblclick', () => {
    const full = maxH();
    const now = parseFloat(panel.style.height) || panel.getBoundingClientRect().height;
    personal.panelH = now > full * 0.6 ? minH : full;
    personal.panelH = Math.round(setPanelH(personal.panelH));
    savePersonal();
  });
}

/**
 * 재생 화면을 아래로 쓀어내려 닫는다.
 * - 커버·제목·진행바·컨트롤·칩 등 위쪽에서 끌면 시트가 손가락을 따라 내려온다
 * - 자막·메모 목록은 스크롤이 맨 위(scrollTop <= 2)일 때만 같이 내려간다
 * - 시크바·높이 손잡이·입력창은 그대로 쓴다
 */
function bindNowDismiss(npEl, body) {
  const sheet = $('#sheet');
  const overlay = $('#overlay');
  if (!npEl || !sheet || !overlay) return;

  const scrollHostOf = (el) => (el && el.closest ? el.closest('#npMemoList, .lyrics') : null);
  const isBlocked = (el) => !!(el && el.closest && el.closest('#npSeek, .np-seekwrap, .np-drag, .np-seg, input, textarea, select, .sheet-x, .coverview'));

  let st = null;
  let dy = 0;
  let dragging = false;
  let lastY = 0, lastT = 0, vy = 0;

  const begin = (x, y, target) => {
    if (isBlocked(target)) return null;
    return { x, y, scroller: scrollHostOf(target), dead: false, kind: '' };
  };

  const move = (x, y, ev) => {
    if (!st || st.dead) return;
    if (!dragging) {
      const dx = x - st.x;
      const d = y - st.y;
      if (Math.abs(d) < 10) return;
      if (d < 0 || Math.abs(dx) > Math.abs(d) * 1.15) { st.dead = true; return; }
      if (st.scroller && st.scroller.scrollTop > 2) { st.dead = true; return; }
      dragging = true;
      dy = d;
      lastY = y; lastT = Date.now(); vy = 0;
      sheet.style.transition = 'none';
      sheet.classList.add('is-dragging');
      document.body.classList.add('sheet-drag');
      if (ev && ev.cancelable) ev.preventDefault();
      return;
    }
    dy = Math.max(0, y - st.y);
    const now = Date.now();
    const dt = now - lastT;
    if (dt > 0) { vy = (y - lastY) / dt; lastY = y; lastT = now; }
    const shift = dy < 140 ? dy : 140 + (dy - 140) * 0.55; // 많이 끌면 살짝 무게가 붙는다
    sheet.style.transform = `translate3d(0, ${shift}px, 0)`;
    overlay.style.opacity = String(Math.max(0.1, 1 - shift / (sheet.offsetHeight * 0.9)));
    if (ev && ev.cancelable) ev.preventDefault();
  };

  const end = () => {
    if (!st) return;
    const was = dragging;
    dragging = false;
    st = null;
    if (!was) return;
    sheet.classList.remove('is-dragging');
    document.body.classList.remove('sheet-drag');
    overlay.style.opacity = '';
    const flick = vy > 0.5 && dy > 24; // 빠르게 튕기면 짧게 끌어도 닫힌다
    if (dy > 80 || flick) {
      sheet.style.transition = 'transform .2s cubic-bezier(.32,.72,0,1)';
      sheet.style.transform = 'translate3d(0, 100%, 0)';
      setTimeout(() => { sheet.style.transform = ''; sheet.style.transition = ''; closeSheet(); }, 190);
    } else {
      sheet.style.transition = 'transform .24s cubic-bezier(.22,.9,.32,1.08)';
      sheet.style.transform = '';
    }
    dy = 0;
  };

  // iOS 사파리는 터치 이벤트로 처리해야 스크롤 맨 위에서 당길 때도 놓치지 않는다
  npEl.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return;
    const t = e.touches[0];
    const s = begin(t.clientX, t.clientY, e.target);
    if (s) { s.kind = 'touch'; st = s; }
  }, { passive: true });
  npEl.addEventListener('touchmove', (e) => {
    if (!st || st.kind !== 'touch' || e.touches.length !== 1) return;
    const t = e.touches[0];
    move(t.clientX, t.clientY, e);
  }, { passive: false });
  npEl.addEventListener('touchend', () => { if (st && st.kind === 'touch') end(); }, { passive: true });
  npEl.addEventListener('touchcancel', () => { if (st) { st.dead = true; end(); } }, { passive: true });

  // 마우스·트랙패드 점검용 (터치는 위에서 처리)
  npEl.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'touch') return;
    if (e.button != null && e.button !== 0) return;
    const s = begin(e.clientX, e.clientY, e.target);
    if (!s) return;
    s.kind = 'pointer';
    st = s;
    try { npEl.setPointerCapture(e.pointerId); } catch (_) {}
  });
  npEl.addEventListener('pointermove', (e) => {
    if (!st || st.kind !== 'pointer') return;
    move(e.clientX, e.clientY, null);
  });
  npEl.addEventListener('pointerup', () => { if (st && st.kind === 'pointer') end(); });
  npEl.addEventListener('pointercancel', () => { if (st && st.kind === 'pointer') { st.dead = true; end(); } });
}

function npPanelHTML(file) {
  const p = currentParsed(file);
  const pin = memoPinFor(file);
  const scale = Number(personal.lyricScale) || 1;
  return `
    <div class="np-panel-head">
      <div class="np-font">
        <button type="button" data-act="np-font-down" aria-label="자막 글자 작게">가−</button>
        <button type="button" data-act="np-font-up" aria-label="자막 글자 크게">가+</button>
      </div>
      <button type="button" data-act="np-edit-lyrics">자막 편집</button>
    </div>
    ${p.lyrics?.length ? `<div class="lyrics" id="sheetLyrics" style="--lrc-scale:${scale}">${p.lyrics.map((l, i) => `
      <button class="lrc-line" data-act="np-seek" data-t="${l.time}" data-i="${i}">
        <span class="orig">${esc(l.orig)}</span>${l.trans ? `<span class="trans">${esc(l.trans)}</span>` : ''}
      </button>`).join('')}</div>`
      : `<div class="lrc-empty">${p.plainLyrics ? esc(p.plainLyrics) : '이 보이스에는 타임싱크 자막이 없어요.'}</div>`}
    ${lyricMemoBarHTML(pin)}`;
}

function renderNowPanel(file) {
  const panel = $('#npPanel');
  if (!panel) return;
  panel.innerHTML = npPanelHTML(file);
  bindScrollMark($('#sheetLyrics'));
  const p = currentParsed(file);
  ui.panelKey = `${file.id}|${(p.lyrics || []).length}`;
  ui.lyricIdx = -1;
}

function openCoverView(url) {
  const src = safeUrl(url);
  if (!src) { toast('이 보이스에는 앨범 커버가 없어요'); return; }
  const ov = document.createElement('div');
  ov.className = 'coverview';
  ov.innerHTML = `<img src="${esc(src)}" alt="앨범 커버" /><button type="button" class="cv-x" aria-label="닫기"><svg><use href="#i-close"/></svg></button>`;
  ov.addEventListener('click', () => ov.remove());
  document.body.appendChild(ov);
}

const liverShortOf = (f) => String(f?.liver || '').replace(/\s*\([^)]*\)\s*$/, '');

/** 제목·라이버·시리즈와 겹치는 태그는 지금 재생 화면에서 빼고 보여 준다 */
function nowTagsOf(f) {
  const p = currentParsed(f);
  const drop = [f.liver, liverShortOf(f), seriesNameOf(f), p.album]
    .filter(Boolean).map(normTxt);
  const seen = new Set();
  const out = [];
  for (const t of tagsOf(f)) {
    const n = normTxt(t);
    if (!n || drop.includes(n) || seen.has(n)) continue;
    seen.add(n);
    out.push(t);
  }
  return out;
}

/** 지금 재생 화면의 한 줄 설명 — 제목·상단 머리말과 같은 말은 넣지 않는다 */
function nowSubText(f, p, includeQueue = true) {
  const titleN = normTxt(displayTitleOf(f, { short: true }));
  const bits = [];
  const artist = (p?.artist || '').trim();
  if (artist && normTxt(artist) !== normTxt(f.liver) && normTxt(artist) !== normTxt(liverShortOf(f))) bits.push(artist);
  const album = (p?.album || '').trim();
  if (album && normTxt(album) !== normTxt(liverShortOf(f)) && !titleN.includes(normTxt(album))) bits.push(album);
  if (includeQueue && player?.queue?.length > 1) {
    const qi = player.queue.findIndex((x) => x.id === f.id) + 1;
    if (qi) bits.push(`${qi} / ${player.queue.length}`);
  }
  return bits.join(' · ');
}

function openNowPlaying() {
  if (!player?.current) { toast('재생 중인 보이스가 없어요'); return; }
  const file = player.current;
  const p = currentParsed(file);
  const tags = nowTagsOf(file);
  ui.sheet = 'now';
  ui.sheetFile = file.id;
  ui.lyricIdx = -1;
  ui.seg = 'lyrics';
  // 재생이 흘러가기 전 위치를 메모 시간으로 잡아 둔다
  ensureMemoPin(file);
  const eyebrow = liverShortOf(file) || '지금 재생 중';
  const body = openSheet(eyebrow, `
    <div class="np">
      <div class="np-art-wrap" id="npArtWrap">
        <button type="button" class="np-art-big" id="npArt" data-act="np-cover" aria-label="앨범 커버 크게 보기">
          ${coverOf(file).full || coverOf(file).thumb
            ? `<img src="${esc(coverOf(file).full || coverOf(file).thumb)}" alt="" decoding="async" />`
            : `<span class="np-art-empty"><svg><use href="#i-mic"/></svg></span>`}
        </button>
      </div>
      <div class="np-meta">
        <button type="button" class="np-mini" id="npMini" data-act="np-cover" aria-label="앨범 커버 크게 보기">
          ${coverOf(file).thumb || coverOf(file).full
            ? `<img src="${esc(coverOf(file).thumb || coverOf(file).full)}" alt="" decoding="async" />`
            : `<svg><use href="#i-mic"/></svg>`}
        </button>
        <div class="np-meta-text">
        <div class="np-title-row">
          <span class="np-trk" id="npTrk" title="트랙 번호">${esc(trackNoFor(file))}</span>
          <div class="np-title" id="npTitle">${esc(displayTitleOf(file, { short: true }))}</div>
          <button type="button" class="np-fav ${isFav(file.id) ? 'is-on' : ''}" id="npFav" data-act="np-fav" aria-label="즐겨찾기">
            <svg><use href="${isFav(file.id) ? '#i-star-fill' : '#i-star'}"/></svg>
          </button>
        </div>
        <div class="np-sub" id="npSub">${esc(nowSubText(file, p))}</div>
        ${(file.liver || tags.length) ? `<div class="np-tags" id="npTags">
          ${file.liver ? `<button type="button" class="badge np-liver" data-act="np-liver" data-liver="${esc(file.liver)}">${esc(file.liver)}</button>` : ''}
          ${tags.map((t) => `<button type="button" class="badge np-tag" data-act="np-tag" data-tag="${esc(t)}">${esc(t)}</button>`).join('')}
        </div>` : ''}
        </div>
      </div>

      <div class="np-seekwrap">
        <input id="npSeek" type="range" min="0" max="1000" step="1" value="0" aria-label="재생 위치" />
        <div class="np-times"><span id="npCur">00:00</span><span id="npDur">-00:00</span></div>
      </div>
      <div class="np-ctrl">
        <button type="button" class="np-shuf ${player.shuffle ? 'is-on' : ''}" id="npShuffle" data-act="np-shuffle" aria-label="셔플"><svg><use href="#i-shuffle"/></svg></button>
        <button type="button" data-act="np-prev" aria-label="이전 보이스"><svg><use href="#i-prev"/></svg></button>
        <button type="button" class="np-skip" data-act="np-back10" aria-label="10초 뒤로"><svg><use href="#i-back10"/></svg></button>
        <button type="button" class="np-play" id="npPlay" data-act="np-play" aria-label="재생/일시정지"><svg><use href="${player.isPlaying ? '#i-pause' : '#i-play'}"/></svg></button>
        <button type="button" class="np-skip" data-act="np-fwd10" aria-label="10초 앞으로"><svg><use href="#i-fwd10"/></svg></button>
        <button type="button" data-act="np-next" aria-label="다음 보이스"><svg><use href="#i-next"/></svg></button>
        <button type="button" class="np-rep ${player.repeat && player.repeat !== 'off' ? 'is-on' : ''}" id="npRepeat" data-act="np-repeat" aria-label="반복"><svg><use href="#i-repeat"/></svg>${player.repeat === 'one' ? '<span class="np-rep-one" aria-hidden="true">1</span>' : ''}</button>
      </div>
      <div class="np-pills">
        <button type="button" class="np-pill ${noteCountOf(file) ? 'is-on' : ''}" id="npNotes" data-act="np-notes" aria-label="이 보이스의 메모 보기"><svg><use href="#i-memo"/></svg><span class="np-note-label">메모${noteCountOf(file) ? ` ${noteCountOf(file)}` : ''}</span></button>
        <button type="button" class="np-pill ${player.ab.a != null ? 'is-on' : ''}" id="npAB" data-act="np-ab">A–B</button>
        <button type="button" class="np-pill" id="npRate" data-act="np-rate">${rateLabel(player.rate)}</button>
        <button type="button" class="np-pill ${player.sleep.mode ? 'is-on' : ''}" id="npSleep" data-act="np-sleep"><svg><use href="#i-moon"/></svg>취침</button>
        <button type="button" class="np-pill" data-act="np-queue"><svg><use href="#i-list"/></svg>재생목록</button>
        <button type="button" class="np-pill" data-act="np-more"><svg><use href="#i-more"/></svg>더보기</button>
      </div>
      <div class="np-optrow" id="npSleepOpt" hidden>
        ${[15, 30, 60].map((m) => `<button type="button" class="chip" data-act="np-sleep-set" data-min="${m}">${m}분</button>`).join('')}
        <button type="button" class="chip" data-act="np-sleep-set" data-min="track">이 트랙 끝까지</button>
        <button type="button" class="chip" data-act="np-sleep-set" data-min="off">해제</button>
      </div>
      <div class="np-optrow" id="npRateOpt" hidden>
        ${[0.75, 1, 1.25, 1.5].map((r) => `<button type="button" class="chip ${Math.abs((player.rate || 1) - r) < 0.001 ? 'is-on' : ''}" data-act="np-rate-set" data-rate="${r}">${rateLabel(r)}</button>`).join('')}
      </div>
      <div class="np-drag" id="npDrag" role="separator" aria-label="자막 영역 높이 조절"><span></span></div>
      <div class="np-panel" id="npPanel">${npPanelHTML(file)}</div>
    </div>
  `, { full: true });
  ui.panelKey = `${file.id}|${(p.lyrics || []).length}`;
  bindScrollMark($('#sheetLyrics'));
  updateNowSheet({
    current: file,
    isPlaying: player.isPlaying,
    currentTime: player.loaded ? (player.audio.currentTime || 0) : 0,
    duration: player.loaded && Number.isFinite(player.audio.duration) ? player.audio.duration : 0,
    ab: { ...player.ab },
    sleep: { ...player.sleep },
    shuffle: player.shuffle,
  });
  updateNowLyric(player.loaded ? (player.audio.currentTime || 0) : 0);

  const npSeek = $('#npSeek');
  if (npSeek) {
    const durOf = () => player.audio.duration || currentParsed(file).duration || shared?.data?.durations?.[file.id] || 0;
    const applyRatio = (clientX) => {
      const rect = npSeek.getBoundingClientRect();
      if (!rect.width) return 0;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      const pct = ratio * 100;
      npSeek.value = String(Math.round(ratio * 1000));
      npSeek.style.setProperty('--pct', `${pct}%`);
      const dur = durOf();
      if (dur) {
        const curT = ratio * dur;
        const curEl = $('#npCur');
        const durEl = $('#npDur');
        if (curEl) curEl.textContent = fmtTime(curT);
        if (durEl) durEl.textContent = '-' + fmtTime(Math.max(0, dur - curT));
      }
      return ratio;
    };

    let touchSeek = false;
    npSeek.addEventListener('pointerdown', (e) => {
      touchSeek = true;
      dragging = true;
      try { npSeek.setPointerCapture(e.pointerId); } catch {}
      applyRatio(e.clientX);
    });
    npSeek.addEventListener('pointermove', (e) => {
      if (!touchSeek) return;
      applyRatio(e.clientX);
    });
    const finishPointer = (e, commit) => {
      if (!touchSeek) return;
      touchSeek = false;
      const ratio = commit ? applyRatio(e.clientX) : (Number(npSeek.value) / 1000);
      const dur = durOf();
      if (commit && dur) player.seek(ratio * dur);
      dragging = false;
    };
    npSeek.addEventListener('pointerup', (e) => finishPointer(e, true));
    npSeek.addEventListener('pointercancel', (e) => finishPointer(e, false));

    npSeek.addEventListener('input', () => {
      if (touchSeek) return;
      dragging = true;
      const dur = durOf();
      const pct = Number(npSeek.value) / 10;
      npSeek.style.setProperty('--pct', `${pct}%`);
      const curEl = $('#npCur');
      const durEl = $('#npDur');
      if (dur) {
        const curT = (Number(npSeek.value) / 1000) * dur;
        if (curEl) curEl.textContent = fmtTime(curT);
        if (durEl) durEl.textContent = '-' + fmtTime(Math.max(0, dur - curT));
      }
    });
    npSeek.addEventListener('change', () => {
      if (touchSeek) return;
      const dur = durOf();
      if (dur) player.seek((Number(npSeek.value) / 1000) * dur);
      dragging = false;
    });
  }

  bindPanelDrag(body);
  bindNowDismiss(body.querySelector('.np'), body);

  // 자막 아래 입력 바 — 입력을 시작하는 순간의 위치를 뱃지에 잡아 둔다 (재생이 흘러도 안 밀린다)
  const pinOnType = (e) => {
    if (e.target?.id !== 'npMemoInput') return;
    const cur = memoPinFor(file);
    if (cur && (cur.t == null || cur.auto === false)) return; // 전체거나 대사 줄에서 고른 시간은 그대로
    const now = player?.current?.id === file.id ? player.audio.currentTime || 0 : 0;
    setMemoPin(file, now, { auto: true });
    updateStampUI();
  };
  body.addEventListener('focusin', pinOnType);
  body.addEventListener('input', pinOnType);
  body.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.target?.id !== 'npMemoInput' || e.isComposing) return;
    e.preventDefault();
    body.querySelector('[data-act="np-add-memo"]')?.click();
  });

  body.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const act = b.dataset.act;
    if (act === 'np-fav') {
      setFav(file.id, !isFav(file.id));
      const on = isFav(file.id);
      b.classList.toggle('is-on', on);
      const use = b.querySelector('use');
      if (use) use.setAttribute('href', on ? '#i-star-fill' : '#i-star');
      renderList();
      renderSelectionBar();
      return;
    }
    if (act === 'np-tag') {
      jumpToFilter({ tag: b.dataset.tag || '' });
      return;
    }
    if (act === 'np-liver') {
      jumpToFilter({ liver: b.dataset.liver || '' });
      return;
    }
    if (act === 'np-cover' || act === 'np-art') {
      openCoverView(coverOf(file).full || coverOf(file).thumb);
      return;
    }
    if (act === 'np-play') { if (player.current?.id === file.id) player.toggle(); else playFile(file); return; }
    if (act === 'np-prev') { player.prev(); return; }
    if (act === 'np-next') { player.next(); return; }
    if (act === 'np-back10') {
      player.seek(Math.max(0, (player.audio.currentTime || 0) - 10));
      return;
    }
    if (act === 'np-fwd10') {
      player.seek((player.audio.currentTime || 0) + 10);
      return;
    }
    if (act === 'np-rate') {
      const row = $('#npRateOpt');
      if (row) row.hidden = !row.hidden;
      const srow = $('#npSleepOpt');
      if (srow) srow.hidden = true;
      return;
    }
    if (act === 'np-rate-set') {
      player.setRate(Number(b.dataset.rate));
      const lab = $('#npRate');
      if (lab) lab.textContent = rateLabel(player.rate);
      const row = $('#npRateOpt');
      if (row) row.hidden = true;
      for (const c of $$('#npRateOpt .chip')) c.classList.toggle('is-on', Number(c.dataset.rate) === player.rate);
      toast(`재생 속도 ${rateLabel(player.rate)}`);
      return;
    }
    if (act === 'np-shuffle') { player.setShuffle(!player.shuffle); toast(player.shuffle ? '셔플 켜짐' : '셔플 꺼짐'); return; }
    if (act === 'np-repeat') {
      const mode = player.cycleRepeat();
      toast(mode === 'all' ? '전체 반복' : mode === 'one' ? '한 곡 반복' : '반복 꺼짐');
      const rb = $('#npRepeat');
      if (rb) {
        rb.classList.toggle('is-on', mode !== 'off');
        const oldOne = rb.querySelector('.np-rep-one');
        if (mode === 'one' && !oldOne) {
          const sp = document.createElement('span');
          sp.className = 'np-rep-one';
          sp.setAttribute('aria-hidden', 'true');
          sp.textContent = '1';
          rb.appendChild(sp);
        } else if (mode !== 'one' && oldOne) oldOne.remove();
      }
      return;
    }
    if (act === 'np-ab') { cycleABWithToast(); return; }
    if (act === 'np-sleep') {
      const row = $('#npSleepOpt');
      if (row) row.hidden = !row.hidden;
      const rrow = $('#npRateOpt');
      if (rrow) rrow.hidden = true;
      return;
    }
    if (act === 'np-sleep-set') {
      const v = b.dataset.min;
      if (v === 'off') { player.clearSleep(); toast('타이머를 해제했어요'); }
      else if (v === 'track') { player.setSleep('track'); toast('현재 트랙이 끝나면 정지해요'); }
      else { player.setSleep(Number(v)); toast(`${v}분 뒤 정지해요`); }
      const row = $('#npSleepOpt');
      if (row) row.hidden = true;
      return;
    }
    if (act === 'np-font-up' || act === 'np-font-down') {
      const cur = Number(personal.lyricScale) || 1;
      const step = act === 'np-font-up' ? 0.1 : -0.1;
      const next = Math.round(Math.max(0.6, Math.min(2, cur + step)) * 100) / 100;
      personal.lyricScale = next;
      savePersonal();
      const host = $('#sheetLyrics');
      if (host) host.style.setProperty('--lrc-scale', String(next));
      toast(`자막 크기 ${Math.round(next * 100)}%`);
      return;
    }
    if (act === 'np-queue') { openQueue(); return; }
    if (act === 'np-notes') { ensureMemoPin(file); openNoteSheet(file); return; }
    if (act === 'np-more') { openMoreSheet(file); return; }
    if (act === 'np-edit-lyrics') { openLyricsSheet(file); return; }
    if (act === 'np-seek-memo') {
      const t = b.dataset.t;
      if (t !== undefined && t !== '') {
        player.seek(Number(t));
        if (!player.isPlaying) player.toggle();
      }
      return;
    }
    if (act === 'np-seek') {
      const t = b.dataset.t;
      if (t !== undefined && t !== '') {
        // 이 대사 시간을 메모용으로도 잡아 둔다 — 입력창에 그 시간이 뱃지로 뜬다
        const i = Number(b.dataset.i);
        const line = Number.isFinite(i) ? (currentParsed(file).lyrics || [])[i] : null;
        setMemoPin(file, Number(t), { orig: line?.orig || '', trans: line?.trans || '', auto: false });
        updateStampUI();
        player.seek(Number(t));
        if (!player.isPlaying) player.toggle();
      }
      return;
    }
    if (act === 'np-stamp') {
      // 뱃지를 누르면 ‘구간 시간’ ↔ ‘전체’
      const cur = memoPinFor(file);
      if (cur && cur.t != null) {
        setMemoPin(file, null, { orig: '', trans: '' });
      } else {
        const back = Number.isFinite(ui.memoLastT) ? ui.memoLastT : (player?.current?.id === file.id ? player.audio.currentTime || 0 : 0);
        setMemoPin(file, back, { auto: false });
      }
      updateStampUI();
      return;
    }
    if (act === 'np-toggle-priv') {
      const next = !isMemoPrivate();
      setMemoPrivate(next);
      if (b.closest('.np-lyricbar')) {
        // 자막 탭 입력 바는 다시 그리면 스크롤이 튀므로 그 자리에서만 바꿔 준다
        b.classList.toggle('is-on', next);
        b.textContent = next ? '🔒' : '🌐';
        b.title = next ? '🔒 나만 보기' : '🌐 공유 메모';
        b.setAttribute('aria-label', next ? '나만 보기 메모' : '공유 메모');
      } else {
        renderMemoPanel(file);
      }
      return;
    }
    if (act === 'np-add-memo') {
      const inp = $('#npMemoInput');
      const text = (inp?.value || '').trim();
      if (!text) { toast('메모 내용을 입력해 주세요.', { err: true }); return; }
      const stampEl = $('#npMemoStamp');
      const raw = stampEl ? stampEl.dataset.t : '';
      const t = raw === '' || raw == null ? null : Number(raw); // '전체'면 t=null
      const quote = noteQuoteAt(file.id, t);
      if (isMemoPrivate() || isHeartFile(file)) {
        await priv.addNote(file.id, { text, t, quote });
        toast(t == null ? '나만 보는 메모를 남겼어요 (전체)' : '나만 보는 메모를 남겼어요');
      } else {
        await shared.addNote(file.id, { author: personal.nickname, authorEmail: currentUserEmail(), text, t, quote });
        toast(t == null ? '메모를 남겼어요 (전체)' : '메모를 남겼어요');
      }
      renderList();
      renderTabs();
      // 자막 화면은 그대로 두고 입력칸만 비운다 (스크롤·재생 위치 유지)
      if (inp) inp.value = '';
      updateStampUI();
      updateNotePill();
      return;
    }
    if (act === 'memo-reply-open') {
      const card = b.closest('[data-note-card]') || b.closest('.memo');
      const form = card?.querySelector('.memo-reply-form');
      if (!form) return;
      form.hidden = !form.hidden;
      if (!form.hidden) form.querySelector('input')?.focus();
      return;
    }
    if (act === 'memo-add-reply' || act === 'np-add-reply') {
      const noteId = b.dataset.id;
      const fileId = b.dataset.file || file.id;
      const scope = b.closest('.memo-replies');
      const inp = scope?.querySelector('input');
      const text = (inp?.value || '').trim();
      if (!text) { toast('답글 내용을 입력해 주세요.', { err: true }); return; }
      await shared.addReply(fileId, noteId, { author: personal.nickname, authorEmail: currentUserEmail(), text });
      toast('답글을 남겼어요');
      renderTabs();
      renderMemoPanel(file);
      return;
    }
    if (act === 'np-del-reply') {
      try {
        await shared.removeReply(b.dataset.file || file.id, b.dataset.id, b.dataset.reply, { by: personal.nickname, byEmail: currentUserEmail() });
        toast('답글을 지웠어요');
      } catch (e) { toast(e?.message || '지울 수 없어요', { err: true }); }
      renderTabs();
      renderMemoPanel(file);
      return;
    }
    if (act === 'np-del') {
      try {
        if (b.dataset.priv === '1') await priv.removeNote(file.id, b.dataset.id);
        else await shared.removeNote(file.id, b.dataset.id, { by: personal.nickname, byEmail: currentUserEmail() });
        toast('메모를 지웠어요');
      }
      catch (e) { toast(e?.message || '지울 수 없어요', { err: true }); }
      renderList();
      renderMemoPanel(file);
      return;
    }
  });
}

function updateNowSheet(st) {
  const cur = st.current;
  if (!cur) return;
  if (ui.sheet === 'now' && ui.sheetFile && cur.id !== ui.sheetFile) {
    openNowPlaying();
    return;
  }
  const p = currentParsed(cur);
  const eyebrow = isHeartFile(cur) ? '💗 내 하트곡' : (liverShortOf(cur) || '지금 재생 중');
  if (ui.sheet === 'now') {
    const titleEl = $('#sheetTitle');
    if (titleEl) titleEl.textContent = eyebrow;
  }
  const panelKey = `${cur.id}|${(p.lyrics || []).length}`;
  if ($('#npPanel') && ui.panelKey !== panelKey) {
    renderNowPanel(cur);
    updateNowLyric(st.currentTime);
  }
  const dur = st.duration || p.duration || shared?.data?.durations?.[cur.id] || 0;
  const pct = dur > 0 ? Math.min(100, (st.currentTime / dur) * 100) : 0;
  const seek = $('#npSeek');
  if (seek && !dragging) {
    seek.value = String(dur > 0 ? Math.round((st.currentTime / dur) * 1000) : 0);
    seek.style.setProperty('--pct', `${pct}%`);
  }
  const curEl = $('#npCur');
  if (curEl && !dragging) curEl.textContent = fmtTime(st.currentTime);
  const durEl = $('#npDur');
  if (durEl && !dragging) {
    durEl.textContent = st.loading
      ? (st.loadingProgress != null ? `불러오는 중 ${st.loadingProgress}%` : '불러오는 중…')
      : (dur ? '-' + fmtTime(Math.max(0, dur - st.currentTime)) : '-00:00');
  }
  const playUse = $('#npPlay use');
  if (playUse) playUse.setAttribute('href', st.isPlaying ? '#i-pause' : '#i-play');
  const sh = $('#npShuffle');
  if (sh) sh.classList.toggle('is-on', !!st.shuffle);
  const ab = $('#npAB');
  if (ab) ab.classList.toggle('is-on', st.ab.a != null);
  const rateEl = $('#npRate');
  if (rateEl) rateEl.textContent = rateLabel(st.rate != null ? st.rate : player.rate);
  const sl = $('#npSleep');
  if (sl) sl.classList.toggle('is-on', !!st.sleep.mode);
  const title = $('#npTitle');
  if (title) title.textContent = displayTitleOf(cur, { short: true });
  const trk = $('#npTrk');
  if (trk) {
    const no = trackNoFor(cur);
    trk.textContent = no ? `No.${no}` : '';
    trk.hidden = !no;
  }
  const sub = $('#npSub');
  if (sub) sub.textContent = nowSubText(cur, p);
  const cov = coverOf(cur);
  const artKey = `${cov.full || ''}|${cov.thumb || ''}`;
  if (uiLast.npArt !== artKey) {
    uiLast.npArt = artKey;
    const bigUrl = cov.full || cov.thumb || '';
    const smallUrl = cov.thumb || cov.full || '';
    const big = $('#npArt');
    if (big) {
      big.innerHTML = bigUrl
        ? `<img src="${esc(bigUrl)}" alt="" decoding="async" />`
        : '<span class="np-art-empty"><svg><use href="#i-mic"/></svg></span>';
    }
    const mini = $('#npMini');
    if (mini) {
      mini.innerHTML = smallUrl
        ? `<img src="${esc(smallUrl)}" alt="" decoding="async" />`
        : '<svg><use href="#i-mic"/></svg>';
    }
  }
}

function cycleABWithToast() {
  if (!player?.current) { toast('먼저 보이스를 재생해 주세요.'); return; }
  const r = player.cycleAB();
  if (r.step === 'a') toast(`A 지점 ${fmtTime(r.t)} — 끝 지점에서 한 번 더 누르세요`);
  else if (r.step === 'b') toast(`A–B 반복 ${fmtTime(player.ab.a)} ~ ${fmtTime(player.ab.b)}`);
  else toast('A–B 반복을 해제했어요');
}

function updateNowLyric(time) {
  const host = $('#sheetLyrics');
  if (!host || time < 0) return;
  const lines = $$('.lrc-line', host);
  if (!lines.length) return;
  let idx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (Number(lines[i].dataset.t) <= time + 0.15) idx = i; else break;
  }
  if (idx === ui.lyricIdx) return;
  ui.lyricIdx = idx;
  lines.forEach((el, i) => el.classList.toggle('is-on', i === idx));
  if (idx >= 0) {
    const el = lines[idx];
    const box = host;
    // offsetTop은 부모 기준이 달라질 수 있다 — 화면 좌표로 계산해 항상 가운데에 둔다
    const boxRect = box.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    const delta = (elRect.top - boxRect.top) - (box.clientHeight - elRect.height) / 2;
    box.scrollTo({ top: Math.max(0, box.scrollTop + delta), behavior: 'smooth' });
  }
}

/* queue — 이어 듣기 목록에서 곡을 빼고, 고르고, 옮길 수 있다 */
function openQueue() {
  ui.sheet = 'queue';
  ui.queueSel = ui.queueSel || new Set();
  ui.queueSel.clear();
  ui.queueSelect = false;
  const body = openSheet('재생목록', '<div class="lrc-empty">불러오는 중…</div>', { tall: true });

  const dropAt = (indexes) => {
    if (!player || !indexes.length) return;
    player.removeMany(indexes);
    ui.queueSel.clear();
    render();
    refreshNowSheet();
    renderList();
    if (!player.queue.length) toast('재생목록이 비었어요 — 지금 곡은 계속 재생돼요');
  };

  const bindSwipe = () => {
    for (const row of body.querySelectorAll('.q-row')) {
      let sx = 0, sy = 0, dx = 0, dy = 0, active = false, horiz = false;
      row.addEventListener('pointerdown', (e) => {
        if (e.target.closest('.q-rm, .q-check')) return;
        sx = e.clientX; sy = e.clientY; dx = dy = 0;
        active = true; horiz = false;
        row.style.transition = 'none';
      });
      row.addEventListener('pointermove', (e) => {
        if (!active) return;
        dx = e.clientX - sx; dy = e.clientY - sy;
        if (!horiz) {
          if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) { active = false; row.style.transform = ''; return; }
          if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy)) horiz = true;
          else return;
        }
        row.style.transform = `translateX(${Math.min(0, Math.max(-110, dx))}px)`;
        row.classList.toggle('will-remove', dx < -64);
      });
      const finish = () => {
        if (!active) return;
        active = false;
        if (horiz && dx < -64) {
          row.style.transition = 'transform .16s ease, opacity .16s ease';
          row.style.transform = 'translateX(-100%)';
          row.style.opacity = '0';
          const i = Number(row.dataset.i);
          setTimeout(() => dropAt([i]), 150);
          return;
        }
        row.style.transition = 'transform .2s ease';
        row.style.transform = '';
        row.classList.remove('will-remove');
      };
      row.addEventListener('pointerup', finish);
      row.addEventListener('pointercancel', finish);
    }
  };

  const render = () => {
    const q = player?.queue || [];
    if (!q.length) {
      $('#sheetTitle').textContent = '재생목록';
      body.innerHTML = '<div class="lrc-empty">재생목록이 비어 있어요.<br>시리즈나 라이버 전체 재생을 누르면 여기에 쌓여요.</div>';
      return;
    }
    const sel = ui.queueSel;
    $('#sheetTitle').textContent = ui.queueSelect
      ? `재생목록 · ${sel.size}개 선택`
      : `재생목록 (${q.length})`;
    body.innerHTML = `
      <div class="q-head">
        <span class="q-count">${q.length}곡 · 왼쪽으로 밀면 빼요</span>
        <span class="q-tools">
          ${ui.queueSelect ? `<button type="button" class="mini" data-qact="all">${sel.size === q.length ? '전체 해제' : '전체 선택'}</button>` : ''}
          <button type="button" class="mini ${ui.queueSelect ? 'has-content' : ''}" data-qact="sel">${ui.queueSelect ? '그만 고르기' : '선택'}</button>
        </span>
      </div>
      <div class="q-list">
        ${q.map((f, i) => `
          <div class="q-row ${player?.current?.id === f.id ? 'is-cur' : ''}" data-i="${i}">
            ${ui.queueSelect ? `<button type="button" class="q-check ${sel.has(i) ? 'is-on' : ''}" data-qact="pick" data-i="${i}" aria-label="고르기"><svg><use href="#i-check"/></svg></button>` : ''}
            <button type="button" class="hit" data-qact="play" data-i="${i}">
              <span class="memo-time">${i + 1}</span>
              <span class="hit-line">
                <span class="hit-orig">${esc(displayTitleOf(f))}</span>
                <span class="hit-file">${esc([f.liver, f.year].filter(Boolean).join(' · '))}</span>
              </span>
            </button>
            ${ui.queueSelect ? '' : `<button type="button" class="q-rm" data-qact="rm" data-i="${i}" aria-label="재생목록에서 빼기"><svg><use href="#i-close"/></svg></button>`}
          </div>`).join('')}
      </div>
      ${ui.queueSelect ? `
        <div class="q-bar">
          <button type="button" class="mini" data-qact="all">${sel.size === q.length ? '전체 해제' : '전체 선택'}</button>
          <button type="button" class="btn-primary" data-qact="drop" ${sel.size ? '' : 'disabled'}>선택한 ${sel.size}곡 빼기</button>
        </div>` : ''}
    `;
    bindSwipe();
  };

  body.addEventListener('click', (e) => {
    const b = e.target.closest('[data-qact]');
    if (!b) return;
    const act = b.dataset.qact;
    const i = Number(b.dataset.i);
    if (act === 'play') {
      if (!player?.queue[i]) return;
      player.index = i;
      player.load(player.queue[i]);
      closeSheet();
      return;
    }
    if (act === 'sel') {
      ui.queueSelect = !ui.queueSelect;
      ui.queueSel.clear();
      render();
      return;
    }
    if (act === 'pick') {
      if (ui.queueSel.has(i)) ui.queueSel.delete(i); else ui.queueSel.add(i);
      render();
      return;
    }
    if (act === 'all') {
      const q = player?.queue || [];
      if (ui.queueSel.size === q.length) ui.queueSel.clear();
      else q.forEach((_, idx) => ui.queueSel.add(idx));
      render();
      return;
    }
    if (act === 'rm') { dropAt([i]); return; }
    if (act === 'drop') {
      const idx = [...ui.queueSel];
      if (!idx.length) return;
      dropAt(idx);
      ui.queueSelect = false;
      render();
    }
  });

  render();
}

/* ─────────────────────────── 공유 링크 ─────────────────────────── */
/** 지금 보이는 화면을 공유 링크로 — 재생 중인 보이스, 또는 열어 둔 시리즈 */
function shareTargetNow() {
  if (player?.current) {
    return { kind: 'track', file: player.current, at: player.audio?.currentTime || 0 };
  }
  if (state.openSeries) {
    return { kind: 'series', title: state.openSeries.title, liver: state.openSeries.liver || '' };
  }
  return null;
}

function shareUrlOf(target, withTime) {
  const base = `${location.origin}${location.pathname}`;
  if (target.kind === 'series') {
    const q = target.liver ? `?liver=${encodeURIComponent(target.liver)}` : '';
    return `${base}#/series/${encodeURIComponent(target.title || '')}${q}`;
  }
  const at = Math.round(Number(target.at) || 0);
  const t = withTime && at >= 5 ? at : 0;
  return `${base}#/track/${encodeURIComponent(target.file.id)}${t ? `?t=${t}` : ''}`;
}

async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; }
  } catch {}
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch { return false; }
}

/** 공유 시트 — 링크 복사 · 공유하기, 보이스는 '지금 시간 포함'을 고를 수 있다 */
function openShareSheet(target) {
  const t = target || shareTargetNow();
  if (!t) { toast('공유할 보이스를 먼저 골라 주세요.', { err: true }); return; }
  ui.sheet = 'share';
  const isTrack = t.kind === 'track';
  const at = isTrack ? Math.max(0, Math.round(Number(t.at) || 0)) : 0;
  const title = isTrack ? displayTitleOf(t.file) : (t.title || '');
  const sub = isTrack
    ? [t.file.liver, t.file.year].filter(Boolean).join(' · ')
    : '시리즈 전체';
  let withTime = isTrack && at >= 5;
  const url = () => shareUrlOf(t, withTime);
  const body = openSheet('공유', `
    <div class="share-head">
      <div class="share-kind">${isTrack ? '보이스' : '시리즈'}</div>
      <div class="share-name">${esc(title)}</div>
      ${sub ? `<div class="share-sub">${esc(sub)}</div>` : ''}
    </div>
    ${isTrack ? `<div class="set-card" style="margin-top:12px">
      <div class="set-row">
        <label class="set-l" for="shareTime"><b>지금 시간 포함</b><span id="shareTimeHint">${withTime ? `${fmtTime(at)}부터 열려요` : '처음부터 열려요'}</span></label>
        <label class="switchrow" style="flex:0 0 auto"><input type="checkbox" id="shareTime" ${withTime ? 'checked' : ''} /></label>
      </div>
    </div>` : ''}
    <div class="share-url" id="shareUrl">${esc(url())}</div>
    <button type="button" class="act-item" data-act="share-copy">
      <span class="ai"><svg><use href="#i-link"/></svg></span><span class="al">링크 복사</span>
    </button>
    <button type="button" class="act-item" data-act="share-send">
      <span class="ai"><svg><use href="#i-share"/></svg></span><span class="al">공유하기</span>
    </button>
    <p class="set-hint" style="margin:10px 0 0">같은 드라이브를 함께 쓰는 사람만 열 수 있어요. 받는 사람은 자기 구글 계정으로 로그인하면 바로 열려요.</p>
  `);

  const refresh = () => {
    const box = body.querySelector('#shareUrl');
    if (box) box.textContent = url();
    const hint = body.querySelector('#shareTimeHint');
    if (hint) hint.textContent = withTime ? `${fmtTime(at)}부터 열려요` : '처음부터 열려요';
  };

  body.addEventListener('change', (e) => {
    if (e.target.id !== 'shareTime') return;
    withTime = !!e.target.checked;
    refresh();
  });
  body.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    if (b.dataset.act === 'share-copy') {
      const ok = await copyText(url());
      toast(ok ? '링크를 복사했어요' : '링크를 복사하지 못했어요. 위 주소를 길게 눌러 복사해 주세요.', { err: !ok });
      return;
    }
    if (b.dataset.act === 'share-send') {
      const link = url();
      if (navigator.share) {
        try {
          await navigator.share({ title: title || 'NIJI VOICE', text: title || 'NIJI VOICE', url: link });
          return;
        } catch { return; }   // 사용자가 닫은 경우
      }
      const ok = await copyText(link);
      toast(ok ? '공유를 지원하지 않아 링크를 복사했어요' : '링크를 복사하지 못했어요', { err: !ok });
    }
  });
}

/* ─────────────────────────── 공유 링크 열기 ─────────────────────────── */
function parseRoute(input) {
  let raw = '';
  if (typeof input === 'string') {
    const s = input.trim();
    const m = s.match(/#\/?((?:track|series)\/[^\s]+)/i);
    if (m) raw = m[1];
    else if (/^(?:track|series)\//i.test(s)) raw = s;
  } else {
    raw = String(location.hash || '').replace(/^#\/?/, '');
  }
  if (!raw) return null;
  const [path, query] = raw.split('?');
  const parts = path.split('/');
  const kind = (parts[0] || '').toLowerCase();
  const q = new URLSearchParams(query || '');
  if (kind === 'track' && parts[1]) {
    let id = parts[1];
    try { id = decodeURIComponent(id); } catch {}
    return { kind: 'track', id, t: Number(q.get('t')) || 0 };
  }
  if (kind === 'series' && parts[1]) {
    let title = parts[1];
    try { title = decodeURIComponent(title); } catch {}
    return { kind: 'series', title, liver: q.get('liver') || '' };
  }
  return null;
}

let lastRoute = '';

/** 공유 링크로 들어왔으면 그 보이스·시리즈를 바로 열어 준다 */
function applyRoute(routeObj, opts) {
  const r = routeObj || parseRoute();
  if (!r) return false;
  if (!state.files.length) return false;
  const force = !!(opts && opts.force);
  const key = `${r.kind}|${r.kind === 'track' ? r.id : r.title}|${r.t || r.liver || ''}`;
  if (!force && key === lastRoute) return false;
  if (r.kind === 'track') {
    const file = fileById(r.id);
    if (!file) {
      if (force) toast('이 드라이브에서 해당 보이스를 찾지 못했어요.', { err: true });
      return false;
    }
    lastRoute = key;
    playFile(file, { startAt: r.t > 0 ? r.t : 0 });
    openNowPlaying();
    if (r.t > 0) toast(`${fmtTime(r.t)}부터 열었어요`);
    return true;
  }
  const opened = openSharedSeries(r.title, r.liver);
  if (opened) {
    lastRoute = key;
    if (force) closeSheet();
    return true;
  }
  lastRoute = key;
  toast('공유된 시리즈를 찾지 못했어요.', { err: true });
  return false;
}

function openLinkOpenSheet() {
  ui.sheet = 'open-link';
  const body = openSheet('공유 링크 열기', `
    <p class="note">카톡 등에서 복사한 <b>NIJI VOICE</b> 링크를 넣으면 다시 로그인하거나 목록을 새로 받지 않고 바로 열려요.</p>
    <div class="field">
      <label for="openLinkInput">공유 링크</label>
      <input type="url" id="openLinkInput" placeholder="https://harumana.github.io/niji-voice/#/track/..." autocapitalize="off" autocomplete="off" spellcheck="false" />
      <p class="hint">제목이랑 같이 복사된 글 전체를 그대로 붙여넣어도 링크만 골라내요.</p>
    </div>
    <button type="button" class="btn-primary" data-act="paste-open">복사한 링크 바로 열기</button>
    <button type="button" class="btn-secondary" style="margin-top:8px" data-act="manual-open">입력한 링크 열기</button>
  `);
  const inp = body.querySelector('#openLinkInput');
  const openRaw = (raw) => {
    const r = parseRoute(raw);
    if (!r) {
      toast('NIJI VOICE 공유 링크를 찾지 못했어요. 주소에 #/track/ 또는 #/series/ 가 들어 있어야 해요.', { err: true });
      inp?.focus();
      return false;
    }
    if (!state.files.length) {
      toast('목록을 먼저 불러온 뒤에 열 수 있어요.', { err: true });
      return false;
    }
    return applyRoute(r, { force: true });
  };
  body.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!act) return;
    if (act === 'manual-open') {
      openRaw(inp?.value || '');
      return;
    }
    if (act === 'paste-open') {
      const typed = (inp?.value || '').trim();
      if (typed && parseRoute(typed)) {
        openRaw(typed);
        return;
      }
      if (!navigator.clipboard?.readText) {
        toast('위 칸을 길게 눌러 붙여넣은 뒤 열어 주세요.', { err: true });
        inp?.focus();
        return;
      }
      try {
        const clip = await navigator.clipboard.readText();
        if (!clip || !clip.trim()) {
          toast('클립보드가 비어 있어요. 링크를 먼저 복사해 주세요.', { err: true });
          inp?.focus();
          return;
        }
        if (inp) inp.value = clip.trim();
        openRaw(clip);
      } catch {
        toast('위 칸을 길게 눌러 붙여넣은 뒤 “입력한 링크 열기”를 눌러 주세요.', { err: true });
        inp?.focus();
      }
    }
  });
  inp?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      openRaw(inp.value || '');
    }
  });
}

/** 공유 링크의 시리즈 — 라이버가 적혀 있으면 그 라이버부터 찾는다 */
function openSharedSeries(title, liver) {
  if (!title) return false;
  state.search = '';
  state.filters = { year: new Set(), liver: new Set(), tag: new Set() };
  state.offlineOnly = false;
  const tryLivers = liver ? [liver] : displayLivers().map(([l]) => l);
  for (const l of tryLivers) {
    const groups = collectionGroups(l).groups;
    const g = groups.find((x) => x.title === title);
    if (!g) continue;
    state.view = 'collection';
    state.folderMode = 'collection';
    state.collectionLiver = l;
    personal.lastLiver = l;
    state.openSeries = { title: g.title, ids: g.files.map((f) => f.id), liver: l };
    state.openTheme = null;
    state.openPlaylistId = null;
    renderAll();
    $('#scroller')?.scrollTo({ top: 0 });
    return true;
  }
  return false;
}

/* sleep timer */
function openSortSheet() {
  ui.sheet = 'sort';
  const collection = state.view === 'folders';
  const cur = collection ? seriesSortMode() : state.sort;
  const row = (key, label) => `<button type="button" class="act-item ${cur === key ? 'is-on' : ''}" data-act="sort" data-sort="${key}">
    <span class="ai"><svg><use href="${cur === key ? '#i-check' : '#i-sort'}"/></svg></span>
    <span class="al">${label}</span>
    ${cur === key ? '<span class="av">선택됨</span>' : ''}
  </button>`;
  const body = openSheet('정렬', collection
    ? row('recent', '최근에 올라온 순') + row('name', '이름순') + row('count', '보이스 많은 순')
    : row('recent', '최신순') + row('name', '이름순') + row('history', '최근 들은 순') + row('frequent', '자주 들은 순'));
  body.addEventListener('click', (e) => {
    const b = e.target.closest('[data-act="sort"]');
    if (!b) return;
    const key = b.dataset.sort;
    if (collection) {
      personal.seriesSort = ['name', 'count', 'recent'].includes(key) ? key : 'recent';
      savePersonal();
    } else {
      state.sort = ['name', 'history', 'frequent'].includes(key) ? key : 'recent';
      personal.fileSort = state.sort;
      savePersonal();
    }
    closeSheet();
    renderList();
  });
}

/* playlist picker */
function openPlaylistPicker(fileIds) {
  const ids = Array.isArray(fileIds) ? fileIds : [fileIds];
  ui.sheet = 'plpick';
  const body = openSheet('재생목록에 추가', `
    ${personal.playlists.map((p) => `<button class="pl-row" data-act="pick" data-id="${esc(p.id)}">
      <span class="pl-ico"><svg><use href="#i-list"/></svg></span>
      <span class="pl-name">${esc(p.name)}</span>
      <span class="pl-count">${p.fileIds.length}개</span>
    </button>`).join('') || '<div class="note">아직 재생목록이 없어요.</div>'}
    <div class="field" style="margin-top:14px">
      <label>새 재생목록</label>
      <div class="row">
        <input type="text" id="plName" placeholder="재생목록 이름" maxlength="30" />
        <button class="chip" data-act="create">만들기</button>
      </div>
    </div>
  `);
  body.addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    if (b.dataset.act === 'pick') {
      const pl = personal.playlists.find((p) => p.id === b.dataset.id);
      if (!pl) return;
      let added = 0;
      for (const id of ids) if (!pl.fileIds.includes(id)) { pl.fileIds.push(id); added += 1; }
      savePersonal();
      toast(`${pl.name}에 ${added}개를 담았어요`);
      closeSheet();
      renderList();
    }
    if (b.dataset.act === 'create') {
      const name = ($('#plName')?.value || '').trim();
      if (!name) { toast('이름을 입력해 주세요.', { err: true }); return; }
      personal.playlists.push({ id: 'pl_' + Date.now().toString(36), name, fileIds: [...new Set(ids)] });
      savePersonal();
      toast(`“${name}” 재생목록을 만들었어요`);
      closeSheet();
      renderList();
    }
  });
}

/* per-track action sheet (⋯) */
function openMoreSheet(file, { playlist = false } = {}) {
  ui.sheet = 'more';
  const p = currentParsed(file);
  const cover = coverOf(file).thumb || '';
  const saved = offlineIds.has(file.id);
  const notes = combinedNotesOf(file.id).length;
  const tags = tagsOf(file);
  const isCurrent = player?.current?.id === file.id;
  const body = openSheet('더보기', `
    <div class="act-head">
      <span class="act-cov">${cover ? `<img src="${esc(cover)}" alt="" decoding="async" />` : '<svg><use href="#i-mic"/></svg>'}</span>
      <span class="act-meta">
        <div class="act-title">${esc(displayTitleOf(file))}</div>
        <div class="act-sub">${esc([file.liver, file.year, fmtBytes(file.size)].filter(Boolean).join(' · '))}</div>
      </span>
    </div>
    <button type="button" class="act-item" data-act="m-tag">
      <span class="ai"><svg><use href="#i-tag"/></svg></span>
      <span class="al">태그</span>
      <span class="av">${tags.length ? `${tags.length}개` : '없음'}</span>
    </button>
    <button type="button" class="act-item" data-act="m-memo">
      <span class="ai"><svg><use href="#i-memo"/></svg></span>
      <span class="al">타임스탬프 메모</span>
      <span class="av">${notes ? `${notes}개` : ''}</span>
    </button>
    <button type="button" class="act-item" data-act="m-lyrics">
      <span class="ai"><svg><use href="#i-lyrics"/></svg></span>
      <span class="al">자막</span>
      <span class="av">${p.lyrics?.length ? '있음' : ''}</span>
    </button>
    <button type="button" class="act-item ${saved ? 'is-on' : ''}" data-act="m-offline">
      <span class="ai"><svg><use href="${saved ? '#i-check' : '#i-download'}"/></svg></span>
      <span class="al">${saved ? '오프라인 저장 삭제' : '오프라인 저장'}</span>
      <span class="av">${saved ? '완료' : ''}</span>
    </button>
    <button type="button" class="act-item" data-act="m-pl">
      <span class="ai"><svg><use href="#i-list"/></svg></span>
      <span class="al">재생목록에 추가</span>
    </button>
    ${playlist ? `<button type="button" class="act-item danger" data-act="m-pl-remove">
      <span class="ai"><svg><use href="#i-close"/></svg></span>
      <span class="al">이 재생목록에서 빼기</span>
    </button>` : ''}
    <button type="button" class="act-item" data-act="m-play">
      <span class="ai"><svg><use href="${isCurrent ? '#i-pause' : '#i-play'}"/></svg></span>
      <span class="al">${isCurrent ? '재생 / 일시정지' : '이 보이스 재생'}</span>
    </button>
  `);

  body.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const act = b.dataset.act;
    if (act === 'm-tag') { openTagSheet(file.id); return; }
    if (act === 'm-memo') { openMemoSheet(file); return; }
    if (act === 'm-lyrics') { openLyricsSheet(file); return; }
    if (act === 'm-pl') { openPlaylistPicker([file.id]); return; }
    if (act === 'm-pl-remove') { removeFromPlaylist(file.id); return; }
    if (act === 'm-offline') {
      await toggleOffline(file);
      closeSheet();
      openMoreSheet(file, { playlist });
      return;
    }
    if (act === 'm-play') {
      closeAllSheets();
      if (player.current?.id === file.id) player.toggle();
      else playFile(file);
    }
  });
}

function removeFromPlaylist(fileId) {
  const pl = personal.playlists.find((p) => p.id === state.openPlaylistId);
  if (!pl) return;
  pl.fileIds = pl.fileIds.filter((id) => id !== fileId);
  savePersonal();
  closeAllSheets();
  renderList();
  toast('재생목록에서 뺐어요');
}

/* ─────────────────────────── offline ─────────────────────────── */
async function toggleOffline(file) {
  if (offlineIds.has(file.id)) {
    if (!confirm('이 보이스의 오프라인 저장을 지울까요?')) return;
    await db.del('audio', file.id);
    offlineIds.delete(file.id);
    saveOfflineMirror();
    toast('오프라인 저장을 지웠어요');
    renderList();
    return;
  }
  try {
    await askPersist();
    const t = toastProgress(`${displayName(file.name)} 저장 중`);
    const buf = await drive.download(file.id, { onProgress: t.update });
    t.done();
    await db.put('audio', file.id, {
      fileId: file.id, name: file.name, size: buf.byteLength,
      blob: new Blob([buf], { type: 'audio/mpeg' }), savedAt: Date.now(),
      meta: offlineMetaOf(file),
    });
    await loadParsed(file).catch(() => {});
    offlineIds.add(file.id);
    saveOfflineMirror();
    toast('오프라인 저장 완료 — 네트워크 없이 재생돼요');
    renderList();
  } catch (e) {
    toast(isQuotaError(e) ? '저장 공간이 모자라 저장하지 못했어요 — 오프라인 파일을 정리해 주세요.' : (e?.message || '저장하지 못했어요.'), { err: true });
  }
}

/* ─────────────────────────── lyrics indexing ─────────────────────────── */
async function startIndexing() {
  if (state.indexRunning) { state.indexCancel = true; return; }
  if (state.mode !== 'live') { toast('데모 모드에서는 이미 인덱싱되어 있어요.'); return; }
  state.indexRunning = true;
  state.indexCancel = false;
  const todo = state.files.filter((f) => !parsedCache.has(f.id) && !cachedEmpty.has(f.id));
  let ok = 0;
  let fail = 0;
  const t = toastProgress('자막 인덱싱');
  for (const f of todo) {
    if (state.indexCancel) break;
    try {
      await loadParsed(f);
      ok += 1;
    } catch (e) {
      fail += 1;
      if (e instanceof NeedsAuth) break;
    }
    t.update({ received: ok + fail, total: todo.length });
    if (state.view === 'lyrics') {
      const bar = $('#listArea .indexbar .bar i');
      if (bar) bar.style.width = `${Math.round((indexCount() / Math.max(1, state.files.length)) * 100)}%`;
    }
  }
  t.done();
  state.indexRunning = false;
  toast(`자막 인덱싱 완료 — ${ok}개 추가${fail ? `, ${fail}개 실패` : ''}`);
  if (state.view === 'lyrics') renderLyricsView();
  if (ui.sheet === 'settings') openSettings();
}

/* ─────────────────────────── events ─────────────────────────── */
function bindEvents() {
  const on = (sel, ev, fn, opts) => {
    const el = $(sel);
    if (el) el.addEventListener(ev, fn, opts);
    return el;
  };

  // 공유 링크로 들어온 해시가 바뀌면 그 자리로 이동한다
  window.addEventListener('hashchange', () => { lastRoute = ''; applyRoute(); });

  $('#viewTabs').addEventListener('click', (e) => {
    const b = e.target.closest('.tab');
    if (!b) return;
    state.view = b.dataset.view;
    state.openPlaylistId = null;
    state.openSeries = null;
    state.selected.clear();
    state.selectMode = false;
    renderAll();
    $('#scroller').scrollTo({ top: 0, behavior: 'smooth' });
  });

  on('#btnFilterToggle', 'click', openFilterSheet);
  on('#btnSearch', 'click', () => {
    const bar = $('#searchBar');
    const input = $('#searchInput');
    if (!bar) return;
    const opening = bar.hidden;
    bar.hidden = !opening;
    $('#btnSearch')?.classList.toggle('is-on', opening);
    if (opening) setTimeout(() => input?.focus(), 40);
    else if (state.search) {
      state.search = '';
      if (input) input.value = '';
      if ($('#btnClearSearch')) $('#btnClearSearch').hidden = true;
      renderList();
    }
  });

  $('#searchInput').addEventListener('input', debounce((e) => {
    state.search = e.target.value;
    $('#btnClearSearch').hidden = !state.search;
    renderList();
  }, 140));

  $('#btnClearSearch').addEventListener('click', () => {
    state.search = '';
    $('#searchInput').value = '';
    $('#btnClearSearch').hidden = true;
    renderList();
  });

  $('#btnRefresh').addEventListener('click', refreshCurrentView);

  $('#btnSettings').addEventListener('click', openSettings);
  window.addEventListener('resize', syncPlayerSpace);
  window.addEventListener('orientationchange', () => setTimeout(syncPlayerSpace, 250));
  $('#connState').addEventListener('click', () => {
    if (settings.clientId && !drive.connected) loadLive({ interactive: true }).catch(() => {});
    else openSettings();
  });
  $('#connState').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    if (settings.clientId && !drive.connected) loadLive({ interactive: true }).catch(() => {});
    else openSettings();
  });

  on('#btnSelectMode', 'click', toggleSelectMode);
  on('#btnSort', 'click', openSortSheet);
  on('#btnOffline', 'click', () => {
    state.offlineOnly = !state.offlineOnly;
    const b = $('#btnOffline');
    if (b) b.classList.toggle('is-on', state.offlineOnly);
    renderList();
    toast(state.offlineOnly ? '오프라인 저장한 보이스만 보여드려요' : '저장한 보이스를 모두 보여드려요');
  });
  on('#btnShuffleAll', 'click', () => {
    const files = visibleFiles();
    if (!files.length) { toast('재생할 파일이 없어요.'); return; }
    player.setShuffle(true);
    const start = Math.floor(Math.random() * files.length);
    player.playFiles(files, start);
    renderControlbar();
    toast(`${files.length}개를 섞어서 재생해요`);
  });
  on('#btnPlayAll', 'click', () => {
    let files = visibleFiles();
    if (state.view === 'folders') {
      const liver = state.collectionLiver || personal.lastLiver || '';
      files = state.files.filter((f) => liversOf(f).includes(liver));
    }
    if (state.view === 'all' && state.folderMode === 'tree') {
      files = state.files.filter((f) => f.parentId === (state.folderId || state.rootId));
    }
    if (!files.length) { toast('재생할 파일이 없어요.'); return; }
    player.playFiles(files, 0);
    toast(`${files.length}개 재생 시작`);
  });

  $('#listArea').addEventListener('click', onListClick);
  // 라이버별·테마별 토글은 목록 밖(상단 줄)에 있어 따로 연결한다
  $('#axisSlot')?.addEventListener('click', onListClick);
  $('#selBar').addEventListener('click', onSelAction);

  /* player */
  on('#btnPlay', 'click', () => {
    if (!player.current) {
      const files = visibleFiles();
      if (files.length) player.playFiles(files, 0);
      else toast('재생할 파일이 없어요.');
      return;
    }
    if (!player.loaded) { playFile(player.current); return; }
    player.toggle();
  });
  on('#btnNext', 'click', () => player.next());
  on('#btnNow', 'click', openNowPlaying);
  on('#pFlags', 'click', (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    if (b.dataset.act === 'ab-clear') { player.clearAB(); toast('A–B 반복을 해제했어요'); }
    if (b.dataset.act === 'sleep-clear') { player.clearSleep(); toast('타이머를 해제했어요'); }
  });

  $('#sheetClose').addEventListener('click', closeSheet);
  $('#overlay').addEventListener('click', (e) => { if (e.target.id === 'overlay') closeSheet(); });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('#overlay').hidden) closeSheet();
    if (e.key === ' ' && $('#overlay').hidden && !/^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(e.target.tagName)) {
      e.preventDefault();
      if (player?.current) player.toggle();
    }
  });

  $('#scroller').addEventListener('scroll', () => {
    const hdr = $('.hdr');
    if (hdr) hdr.classList.toggle('is-scrolled', $('#scroller').scrollTop > 4);
    // 스크롤·스와이프로 새로 보이는 타일의 커버를 알아서 불러온다
    clearTimeout(coverScanTimer);
    coverScanTimer = setTimeout(scanCovers, 120);
  }, { passive: true });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (state.mode === 'live' && drive.connected && shared?.modifiedTime && Date.now() - lastMetaRefresh > 120000) {
      refreshMetaOnly();
    }
  });

}

let lastMetaRefresh = 0;

/** 새로고침 버튼·당겨서 새로고침이 함께 쓰는 진입점 (예전엔 bindEvents 안에 갇혀 있어서 스와이프에서 ReferenceError가 났다) */
async function refreshCurrentView() {
  if (state.loading) { toast('이미 불러오는 중이에요'); return; }
  if (!drive.connected) { await loadLive({ interactive: true }); return; }
  if (state.view === 'notes') {
    const rb = $('#btnRefresh');
    rb?.classList.add('spin');
    try {
      await refreshMetaOnly();
      toast('메모를 새로고침했어요');
    } finally {
      rb?.classList.remove('spin');
    }
    return;
  }
  if (state.view === 'lyrics') {
    await refreshMetaOnly();
    renderLyricsView();
    toast('자막을 새로고침했어요');
    return;
  }
  await refresh(true);
}

async function refreshMetaOnly() {
  if (!drive.connected) return;
  try {
    await shared.load();
    syncProfileFromGoogle();
    try { await priv.load(); } catch {}
    applyPersonalFromCloud();
    lastMetaRefresh = Date.now();
    saveMetaCache(shared?.data);
    renderList();
    renderTabs();
  } catch {}
}

/** changes.list가 놓친 새 파일이 통합 목차에 있으면 그 파일·폴더만 빠르게 받아온다 */
async function pullMissingFromIndex() {
  try {
    const rootId = state.rootId || settings.rootId;
    if (!rootId) return 0;
    const found = await drive.findChildByName(rootId, INDEX_NAME);
    if (!found) return 0;
    const idx = JSON.parse(await drive.getText(found.id));
    if (!Array.isArray(idx?.items)) return 0;
    const folderMap = new Map(state.folders.map((f) => [f.id, f]));
    const fileMap = new Map(state.files.filter((f) => !f.offline && !f.personal).map((f) => [f.id, f]));
    const missing = idx.items.filter((it) => it?.fileId && !fileMap.has(it.fileId));
    if (!missing.length || missing.length > 200) return 0;
    let added = 0;
    const touchedFolders = new Set();
    const fillChain = async (fid) => {
      const got = await ensureFolderChain(folderMap, fid, rootId);
      return got.ok;
    };
    for (const it of missing) {
      try {
        const f = await drive.getFileMeta(it.fileId, 'id,name,mimeType,size,createdTime,modifiedTime,parents,driveId,thumbnailLink');
        if (!f?.id || !isAudio(f)) continue;
        const pid = Array.isArray(f.parents) && f.parents[0] ? f.parents[0] : '';
        if (!pid) continue;
        if (pid !== rootId && !(await fillChain(pid))) continue;   // 트리 밖이면 넣지 않는다
        fileMap.set(f.id, {
          id: f.id, name: f.name || '', size: Number(f.size || 0),
          createdTime: f.createdTime || '', modifiedTime: f.modifiedTime || '',
          parentId: pid, driveId: f.driveId || null, folderCover: null, folderCoverId: null,
        });
        touchedFolders.add(pid);
        added += 1;
      } catch {}
    }
    if (!added) return 0;
    for (const fid of touchedFolders) {
      try {
        const kids = await drive.listChildren(fid);
        const img = kids.find((k) => isImage(k));
        if (img) {
          rememberFolderCover(fid, img.id);
          for (const f of fileMap.values()) {
            if (f.parentId === fid) { f.folderCoverId = img.id; if (img.thumbnailLink) f.folderCover = coverUrlOf(img); }
          }
        }
      } catch {}
    }
    const tree = {
      root: { id: rootId, name: 'NIJI VOICE', parentId: null, driveId: driveIdInTree({ folders: [...folderMap.values()], files: [...fileMap.values()] }) },
      folders: [...folderMap.values()],
      files: [...fileMap.values()],
    };
    enrich(tree);
    saveTreeCache(tree);
    return added;
  } catch { return 0; }
}

/**
 * 수동 새로고침의 안전망 — 마지막 동기화 이후 바뀐 항목을 시간 기준으로 한 번에 받는다.
 * changes.list가 놓친 새 폴더·새 파일도 여기서 걸리고, 폴더를 하나씩 도는 전체 스캔보다 훨씬 싸다.
 * @returns {Promise<{added: number, folders: number, full?: boolean}>}
 */
async function pullRecentFromDrive({ since = 0 } = {}) {
  const rootId = state.rootId || settings.rootId;
  if (!rootId || !drive.connected) return { added: 0, folders: 0 };
  const now = Date.now();
  // 토큰을 다시 잡은 직후여도 업로드 시각과 기기 시계가 조금 어긋날 수 있어 5분은 거슬러 본다
  const from = Math.min(Math.max(Number(since) || 0, now - 7 * 864e5), now - 5 * 60e3);
  let driveId = '';
  try { driveId = await resolveDriveId(rootId); } catch {}
  let items = [];
  try {
    items = await drive.listModifiedSince(new Date(from).toISOString(), driveId);
  } catch (e) {
    console.warn('[sync] 최근 변경 조회를 건너뛰었어요', e);
    return { added: 0, folders: 0, error: true };
  }
  if (!items.length) return { added: 0, folders: 0, total: 0 };
  if (items.length > 600) return { added: 0, folders: 0, total: items.length, full: true };

  const folderMap = new Map(state.folders.map((f) => [f.id, f]));
  const fileMap = new Map(state.files.filter((f) => !f.offline && !f.personal).map((f) => [f.id, f]));
  const knownFolders = new Set(folderMap.keys());
  const touched = new Set();
  const covers = new Map();
  const tried = new Set();
  let addedFiles = 0;

  const inside = async (pid) => {
    if (!pid) return false;
    if (pid === rootId) return true;
    if (!folderMap.has(pid) && !tried.has(pid)) {
      tried.add(pid);
      await ensureFolderChain(folderMap, pid, rootId);
    }
    const loc = locateFolder(pid, folderMap, rootId);
    return !loc.pending && loc.inside && !loc.skipped;
  };

  // 폴더 먼저 — 파일의 부모가 이번에 새로 생긴 폴더일 수 있다
  for (const it of items) {
    if (it.mimeType !== FOLDER_MIME || it.id === rootId) continue;
    if (skipFolderFilter(it.name || '')) continue;
    const pid = Array.isArray(it.parents) && it.parents[0] ? it.parents[0] : '';
    if (!pid || !(await inside(pid))) continue;
    const prev = folderMap.get(it.id);
    folderMap.set(it.id, {
      id: it.id, name: it.name || '', parentId: pid,
      driveId: it.driveId || prev?.driveId || null,
      modifiedTime: it.modifiedTime || prev?.modifiedTime || '',
    });
  }

  for (const it of items) {
    if (it.mimeType === FOLDER_MIME || it.id === rootId) continue;
    const pid = Array.isArray(it.parents) && it.parents[0] ? it.parents[0] : '';
    if (!pid || !(await inside(pid))) continue;
    if (isImage(it)) { covers.set(pid, it); touched.add(pid); continue; }
    if (!isAudio(it)) continue;
    const prev = fileMap.get(it.id);
    const same = prev
      && prev.parentId === pid
      && (prev.modifiedTime || '') === (it.modifiedTime || '')
      && Number(prev.size || 0) === Number(it.size || 0);
    if (same) continue;
    fileMap.set(it.id, {
      id: it.id, name: it.name || '', size: Number(it.size || 0),
      createdTime: it.createdTime || prev?.createdTime || '',
      modifiedTime: it.modifiedTime || '',
      parentId: pid, driveId: it.driveId || prev?.driveId || null,
      folderCover: prev?.folderCover || null, folderCoverId: prev?.folderCoverId || null,
    });
    touched.add(pid);
    if (!prev) addedFiles += 1;
  }

  const addedFolders = [...folderMap.keys()].filter((id) => !knownFolders.has(id)).length;
  if (!addedFiles && !addedFolders) return { added: 0, folders: 0, total: items.length };

  // 새 폴더의 대표 커버 (조회는 최대 8개 폴더까지만)
  let lookups = 0;
  for (const fid of touched) {
    if (!fid || fid === rootId) continue;
    const targets = [...fileMap.values()].filter((f) => f.parentId === fid);
    if (!targets.length) continue;
    let img = covers.get(fid) || null;
    if (!img && lookups < 8) {
      lookups += 1;
      try {
        const kids = await drive.listChildren(fid);
        img = kids.find((k) => isImage(k)) || null;
      } catch {}
    }
    if (!img) continue;
    rememberFolderCover(fid, img.id);
    for (const f of targets) {
      f.folderCoverId = img.id;
      if (img.thumbnailLink) f.folderCover = coverUrlOf(img);
    }
  }

  const tree = {
    root: { id: rootId, name: 'NIJI VOICE', parentId: null, driveId: driveIdInTree({ folders: [...folderMap.values()], files: [...fileMap.values()] }) },
    folders: [...folderMap.values()],
    files: [...fileMap.values()],
  };
  enrich(tree);
  saveTreeCache(tree);
  if (state.folderId && state.folderId !== rootId && !state.folderMap.has(state.folderId)) state.folderId = rootId;
  return { added: addedFiles, folders: addedFolders, total: items.length };
}

async function refresh(manual = false) {
  state.loading = true;
  renderHeader();
  const prevSyncAt = manual ? (loadChangeState()?.savedAt || 0) : 0;
  if (manual) {
    // 새로 올린 커버를 다시 찾도록 '없음' 기억을 비운다
    try {
      coverMiss().clear();
      saveJSON(folderCoverMissKey(), []);
    } catch {}
  }
  try {
    let result = await loadTree({
      onProgress: ({ done }) => setConnText(`불러오는 중… (${done})`),
    });
    let extraAdded = 0;
    if (manual) {
      // 증분이 놓친 것을 두 겹으로 확인한다 — 통합 목차, 그리고 '마지막 동기화 이후' 시간 기준 조회
      extraAdded = await pullMissingFromIndex();
      const recent = await pullRecentFromDrive({ since: prevSyncAt });
      if (recent.full) {
        // 바뀐 게 너무 많다 — 폴더를 도는 전체 스캔 한 번이 더 싸다
        result = await loadTree({ onProgress: ({ done }) => setConnText(`불러오는 중… (${done})`) });
      } else {
        extraAdded += recent.added || 0;
      }
    }
    await shared.load();
    syncProfileFromGoogle();
    try { await priv.load(); } catch {}
    applyPersonalFromCloud();
    lastMetaRefresh = Date.now();
    saveMetaCache(shared?.data);
    state.fromCache = false;
    await refreshOfflineIds();
    await primeCache();
    await mergeOfflineIntoLibrary();
    await loadHeartSongs();
    renderAll();
    if (manual) {
      const n = (result.changed || 0) + extraAdded;
      toast(result.mode === 'changes' && !n ? `바뀐 파일이 없어요 (${state.files.length}개)` : `새로고침 완료 · ${state.files.length}개`);
    }
  } catch (e) {
    if (e instanceof NeedsAuth) {
      toast('다시 연결해 주세요.', { err: true });
      openSettings();
    } else {
      toast(e?.message || '새로고침에 실패했어요.', { err: true });
    }
  } finally {
    state.loading = false;
    renderHeader();
  }
}

/* ── 당겨서 새로고침 ── */
function bindPullToRefresh() {
  const sc = $('#scroller');
  const ptr = $('#ptr');
  if (!sc || !ptr) return;
  const label = ptr.querySelector('.ptr-t');
  const TH = 46;          // 이만큼 당기면 놓아서 새로고침
  const MAX = 96;
  const atTop = () => sc.scrollTop <= 2;
  let startX = 0, startY = 0;
  let tracking = false;   // 손가락이 닿아 방향을 재는 중
  let pulling = false;    // 아래로 당기는 중 — 스크롤 대신 우리가 받는다
  let dist = 0, busy = false;

  const render = () => {
    const p = Math.min(dist / TH, 1);
    // .ptr은 스크롤 영역 위쪽에 있어 그대로 두면 잘려 안 보인다 — 당긴 만큼 끌어내려 보이게 한다
    ptr.style.opacity = String(Math.min(Math.max((dist - 4) / 16, 0), 1));
    ptr.style.transform = `translateY(${Math.min(dist, 78) - 52}px)`;
    ptr.style.setProperty('--p', String(p));
    const ready = dist >= TH;
    if (ready && !ptr.classList.contains('is-ready')) { try { navigator.vibrate?.(8); } catch {} }
    ptr.classList.toggle('is-ready', ready);
    if (!busy) label.textContent = ready ? '놓아서 새로고침' : '당겨서 새로고침';
  };
  const reset = () => {
    ptr.style.opacity = '';
    ptr.style.transform = '';
    ptr.classList.remove('is-ready', 'is-busy');
    dist = 0;
  };

  const begin = (e) => {
    if (busy || e.touches.length !== 1) return;
    tracking = true;
    pulling = false;
    dist = 0;
    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
  };

  const move = (e) => {
    if (busy || !tracking || e.touches.length !== 1) return;
    const dy = e.touches[0].clientY - startY;
    const dx = e.touches[0].clientX - startX;
    if (!pulling) {
      // 목록 맨 위에서 아래로 내리는 손짓만 받는다 (가로 스와이프는 그대로 넘긴다)
      if (!atTop() || dy <= 0) { tracking = false; return; }
      if (Math.abs(dx) > Math.abs(dy) + 2) { tracking = false; return; }
      pulling = true;   // 첫 아래쪽 move부터 스크롤을 막는다 — 늦으면 iOS가 제스처를 가져간다
    }
    if (!atTop()) { pulling = false; tracking = false; reset(); return; }
    // iOS가 이 손짓을 스크롤로 가져가면 touchcancel이 와서 새로고침이 걸리지 않는다 — 첫 move부터 막는다
    if (e.cancelable) e.preventDefault();
    dist = Math.min(Math.max(dy, 0) * 0.8, MAX);
    render();
  };

  const finish = async () => {
    tracking = false;
    if (!pulling) return;
    pulling = false;
    if (dist < TH) { reset(); return; }
    busy = true;
    ptr.classList.add('is-busy');
    ptr.style.opacity = '1';
    ptr.style.transform = 'translateY(0px)';
    label.textContent = '새로고침 중…';
    try {
      await refreshCurrentView();
    } catch (e) {
      // 여기서 조용히 삼키면 '스와이프했는데 아무 일도 안 일어남'이 된다 — 원인은 남긴다
      console.warn('[pull] 새로고침 실패', e);
    } finally {
      busy = false;
      reset();
    }
  };
  const cancel = () => {
    tracking = false;
    if (!pulling) return;
    // iOS 사파리가 바운스 스크롤로 넘기며 touchcancel을 쏘더라도 이미 기준치까지 당겼으면 새로고침을 실행한다
    if (dist >= TH && !busy) { finish(); return; }
    pulling = false;
    reset();
  };

  sc.addEventListener('touchstart', begin, { passive: true });
  sc.addEventListener('touchmove', move, { passive: false });
  sc.addEventListener('touchend', finish, { passive: true });
  sc.addEventListener('touchcancel', cancel, { passive: true });
  // 상단 로고·아이콘 줄 및 탭·도구 줄에서 당겨도 되게 (손이 닿기 쉬운 자리)
  for (const el of [document.querySelector('.hdr'), document.querySelector('.topzone')]) {
    if (!el) continue;
    el.addEventListener('touchstart', begin, { passive: true });
    el.addEventListener('touchmove', move, { passive: false });
    el.addEventListener('touchend', finish, { passive: true });
    el.addEventListener('touchcancel', cancel, { passive: true });
  }
  // 손가락이 스크롤 영역 밖에서 떨어지거나 취소돼도 멈춘 채로 남지 않게
  window.addEventListener('touchend', finish, { passive: true });
  window.addEventListener('touchcancel', cancel, { passive: true });
}

/* list interactions */
async function onListClick(e) {
  const action = e.target.closest('[data-act]');
  const card = e.target.closest('.card');

  // 선택 모드에서는 카드 어디를 눌러도 선택된다 (커버·체크원 포함)
  if (card && state.selectMode) {
    const a = action?.dataset.act;
    if (!a || a === 'open' || a === 'play' || a === 'sel') {
      e.preventDefault();
      toggleSelect(card.dataset.id);
      return;
    }
  }

  // views that are not plain card lists
  if (!action) return;
  const act = action.dataset.act;

  if (act === 'connect') { openSettings(); return; }
  if (act === 'select-mode') { toggleSelectMode(); return; }
  if (act === 'pick-liver') { openLiverSheet(); return; }
  if (act === 'fav-liver') {
    const name = action.dataset.liver || '';
    if (!name) return;
    const on = !isFavLiver(name);
    setFavLiver(name, on);
    renderList();
    toast(on ? `${liverShort(name)} 라이버를 즐겨찾기에 두었어요` : '즐겨찾기에서 뺐어요');
    return;
  }
  if (act === 'sel-liver') {
    const name = action.dataset.liver || '';
    if (!name) return;
    state.collectionLiver = name;
    personal.lastLiver = name;
    savePersonal();
    state.folderMode = 'collection';
    state.openSeries = null;
    renderList();
    const sc = $('#scroller');
    if (sc) sc.scrollTo({ top: 0 });
    return;
  }
  if (act === 'open-series') {
    state.openSeries = {
      title: action.dataset.title || '',
      ids: (action.dataset.ids || '').split(',').filter(Boolean),
      liver: action.dataset.liver || state.collectionLiver || '',
    };
    renderList();
    const sc = $('#scroller');
    if (sc) sc.scrollTo({ top: 0 });
    return;
  }
  if (act === 'close-series') { state.openSeries = null; renderList(); return; }
  if (act === 'col-axis') {
    state.collectionAxis = action.dataset.axis === 'theme' ? 'theme' : 'liver';
    state.openTheme = null;
    state.openSeries = null;
    renderList();
    const sc = $('#scroller');
    if (sc) sc.scrollTo({ top: 0 });
    return;
  }
  if (act === 'open-theme') { state.openTheme = action.dataset.tag || ''; renderList(); return; }
  if (act === 'close-theme') { state.openTheme = null; renderList(); return; }
  if (act === 'theme-view') {
    state.themeCompact = action.dataset.compact === '1';
    personal.themeCompact = state.themeCompact;
    savePersonal();
    renderList();
    return;
  }
  if (act === 'theme-liver-play') {
    const liver = action.dataset.liver || '';
    const list = sortThemeTracks(state.files.filter((f) => liversOf(f).includes(liver) && themeOf(f).includes(state.openTheme || '')));
    if (!list.length) { toast('재생할 보이스가 없어요.'); return; }
    if (player.shuffle) player.setShuffle(false);
    player.playFiles(list, 0);
    toast(`${list.length}개를 이어서 들어요`);
    return;
  }
  if (act === 'theme-track') {
    const f = fileById(action.dataset.id);
    if (!f) return;
    playFile(f);          // 고른 트랙 하나만 재생한다
    return;
  }
  if (act === 'theme-play') {
    const list = sortThemeTracks(state.files.filter((f) => themeOf(f).includes(state.openTheme || '')));
    if (!list.length) { toast('재생할 보이스가 없어요.'); return; }
    player.playFiles(list, 0);
    toast(`${list.length}개 재생 시작`);
    return;
  }
  if (act === 'series-move') {
    const dir = Number(action.dataset.dir) || 0;
    if (!dir || !state.openSeries) return;
    const groups = displayLivers().flatMap(([liver]) => collectionGroups(liver).groups);
    const idx = groups.findIndex((g) => g.title === state.openSeries.title);
    const target = groups[idx + dir];
    if (!target) return;
    state.openSeries = { title: target.title, ids: target.files.map((f) => f.id), liver: target.liver || '' };
    renderList();
    const sc = $('#scroller');
    if (sc) sc.scrollTo({ top: 0 });
    return;
  }
  if (act === 'series-offline') {
    offlineMany((state.openSeries?.ids || []).map(fileById).filter(Boolean));
    return;
  }
  if (act === 'series-more') { openSeriesSheet(); return; }
  if (act === 'series-play') {
    const list = (state.openSeries?.ids || []).map(fileById).filter(Boolean);
    if (!list.length) { toast('재생할 보이스가 없어요.'); return; }
    player.playFiles(list, 0);
    toast(`${list.length}개 재생 시작`);
    return;
  }
  if (act === 'series-resume') {
    const f = fileById(action.dataset.id);
    if (!f) { toast('이 보이스를 찾지 못했어요.', { err: true }); return; }
    const t = Number(action.dataset.t) || 0;
    playFile(f, { startAt: t });
    toast(`${fmtTime(t)}부터 이어서 들을게요`);
    return;
  }
  if (act === 'offline-clear-all') {
    // 통째로 비우지 않는다 — 선택 모드에서 고른 것만 지운다
    if (!state.selectMode) toggleSelectMode();
    toast('지울 항목을 고르고 오프라인 삭제를 눌러 주세요');
    return;
  }
  if (act === 'folder-mode') {
    const el = action.matches('input') ? action : action.querySelector('input');
    const mode = action.dataset.mode;
    const on = mode ? mode === 'tree' : (el ? !!el.checked : state.folderMode !== 'tree');
    if (mode && on === (state.folderMode === 'tree')) return;   // 이미 그 보기면 그대로
    state.folderMode = on ? 'tree' : 'collection';
    state.openSeries = null;
    state.openTheme = null;
    if (state.folderMode === 'tree' && !state.folderId) state.folderId = state.rootId;
    renderList();
    return;
  }
  if (act === 'heart-scope') {
    const sc = action.dataset.scope === 'heart' ? 'heart' : 'voice';
    if (sc === state.scope) return;
    state.scope = sc;
    if (sc === 'heart') {
      state.view = 'all';
      state.folderMode = 'flat';
      state.openSeries = null;
      state.openTheme = null;
    }
    renderAll();
    const scroller = $('#scroller');
    if (scroller) scroller.scrollTo({ top: 0 });
    return;
  }
  if (act === 'open-heart') {
    state.view = 'all';
    state.scope = 'heart';
    state.folderMode = 'flat';
    state.openSeries = null;
    state.openTheme = null;
    renderAll();
    const scroller = $('#scroller');
    if (scroller) scroller.scrollTo({ top: 0, behavior: 'smooth' });
    return;
  }
  if (act === 'tile') {
    const f = fileById(action.dataset.id);
    if (f) playFile(f);
    return;
  }
  if (act === 'reset-search') {
    state.search = ''; $('#searchInput').value = ''; $('#btnClearSearch').hidden = true;
    state.filters.year.clear(); state.filters.liver.clear(); state.filters.tag.clear();
    renderAll(); return;
  }
  if (act === 'notes-filter') {
    notesFilter = action.dataset.filter || 'all';
    renderList(); return;
  }
  if (act === 'mark-seen') {
    personal.notesSeenAt = Date.now();
    savePersonal();
    renderTabs(); renderList(); return;
  }
  if (act === 'toggle-memo-group') {
    if (action.dataset.mine === '1') {
      state.memoOpenMine = !state.memoOpenMine;
    } else {
      const k = action.dataset.key;
      if (!state.memoCollapsedKeys) state.memoCollapsedKeys = new Set();
      if (state.memoCollapsedKeys.has(k)) state.memoCollapsedKeys.delete(k);
      else state.memoCollapsedKeys.add(k);
    }
    renderList();
    return;
  }
  if (act === 'memo-jump') {
    markNoteIdSeen(action.dataset.noteId, action);
    const f = fileById(action.dataset.id);
    if (!f) return;
    const t = action.dataset.t;
    if (t !== '') jumpTo(f, Number(t)); else playFile(f);
    return;
  }
  if (act === 'memo-del') {
    try {
      if (action.dataset.priv === '1') await priv.removeNote(action.dataset.file, action.dataset.id);
      else await shared.removeNote(action.dataset.file, action.dataset.id, { by: personal.nickname, byEmail: currentUserEmail() });
      toast('메모를 지웠어요');
    } catch (e) { toast(e?.message || '지울 수 없어요', { err: true }); }
    renderTabs(); renderList(); return;
  }
  if (act === 'memo-reply-open') {
    const card = action.closest('[data-note-card]') || action.closest('.memo');
    const form = card?.querySelector('.memo-reply-form');
    if (!form) return;
    form.hidden = !form.hidden;
    if (!form.hidden) form.querySelector('input')?.focus();
    return;
  }
  if (act === 'memo-add-reply' || act === 'np-add-reply') {
    const noteId = action.dataset.id;
    const fileId = action.dataset.file;
    const scope = action.closest('.memo-replies');
    const inp = scope?.querySelector('input');
    const text = (inp?.value || '').trim();
    if (!text) { toast('답글 내용을 입력해 주세요.', { err: true }); return; }
    await shared.addReply(fileId, noteId, { author: personal.nickname, authorEmail: currentUserEmail(), text });
    toast('답글을 남겼어요');
    renderTabs();
    if (act === 'np-add-reply' && ui.sheetFile) { const f = fileById(ui.sheetFile); if (f) renderMemoPanel(f); }
    else renderList();
    return;
  }
  if (act === 'memo-del-reply' || act === 'np-del-reply') {
    try {
      await shared.removeReply(action.dataset.file, action.dataset.id, action.dataset.reply, { by: personal.nickname, byEmail: currentUserEmail() });
      toast('답글을 지웠어요');
    } catch (e) { toast(e?.message || '지울 수 없어요', { err: true }); }
    renderTabs();
    if (act === 'np-del-reply' && ui.sheetFile) { const f = fileById(ui.sheetFile); if (f) renderMemoPanel(f); }
    else renderList();
    return;
  }
  if (act === 'lyric-hit') {
    const f = fileById(action.dataset.id);
    if (!f) return;
    const t = action.dataset.t;
    if (t !== '') jumpTo(f, Number(t)); else playFile(f);
    return;
  }
  if (act === 'go-root') { state.folderId = state.rootId; renderList(); return; }
  if (act === 'go-folder') { state.folderId = action.dataset.id; renderList(); $('#scroller').scrollTo({ top: 0, behavior: 'smooth' }); return; }
  if (act === 'index-run') { startIndexing(); return; }

  if (act === 'pl-new') {
    const name = prompt('새 재생목록 이름');
    if (!name?.trim()) return;
    personal.playlists.push({ id: 'pl_' + Date.now().toString(36), name: name.trim(), fileIds: [] });
    savePersonal();
    renderList();
    return;
  }
  if (act === 'pl-open') { state.openPlaylistId = action.dataset.id; renderList(); return; }
  if (act === 'pl-offline') { state.openPlaylistId = 'offline'; renderList(); return; }
  if (act === 'pl-fav') { state.openPlaylistId = 'fav'; renderList(); return; }
  if (act === 'fav-play') {
    const files = state.files.filter((f) => isFav(f.id));
    if (!files.length) { toast('즐겨찾기한 보이스가 없어요.'); return; }
    player.playFiles(files, 0);
    toast(`즐겨찾기 ${files.length}개 재생 시작`);
    return;
  }
  if (act === 'offline-play') {
    const files = state.files.filter((f) => offlineIds.has(f.id));
    if (!files.length) { toast('오프라인 저장한 보이스가 없어요.'); return; }
    player.playFiles(files, 0);
    toast(`${files.length}개 재생 시작`);
    return;
  }
  if (act === 'pl-back') {
    state.openPlaylistId = null;
    state.selectMode = false;
    state.selected.clear();
    renderSelectionBar();
    renderList();
    return;
  }
  if (act === 'pl-play') {
    const pl = personal.playlists.find((p) => p.id === state.openPlaylistId);
    const files = (pl?.fileIds || []).map(fileById).filter(Boolean);
    if (!files.length) { toast('재생할 보이스가 없어요.'); return; }
    player.playFiles(files, 0);
    return;
  }
  if (act === 'pl-remove') {
    removeFromPlaylist(action.dataset.id);
    return;
  }
  if (act === 'pl-delete') {
    const pl = personal.playlists.find((p) => p.id === state.openPlaylistId);
    if (!pl || !confirm(`“${pl.name}” 재생목록을 삭제할까요?`)) return;
    personal.playlists = personal.playlists.filter((p) => p.id !== pl.id);
    savePersonal();
    state.openPlaylistId = null;
    renderList();
    return;
  }

  if (!card) return;
  const file = fileById(card.dataset.id);
  if (!file) return;

  if (state.selectMode && (act === 'open' || act === 'play')) {
    toggleSelect(file.id);
    return;
  }

  switch (act) {
    case 'play': {
      if (player.current?.id === file.id) player.toggle();
      else playFile(file);
      break;
    }
    case 'open': {
      if (player.current?.id === file.id) openNowPlaying();
      else playFile(file);
      break;
    }
    case 'more': {
      openMoreSheet(file, { playlist: state.view === 'playlists' && !!state.openPlaylistId });
      break;
    }
    case 'fav': {
      setFav(file.id, !isFav(file.id));
      renderList();
      renderSelectionBar();
      break;
    }
    case 'tag': openTagSheet(state.selectMode && state.selected.size ? [...state.selected] : file.id); break;
    case 'untag': {
      shared.removeTag(file.id, action.dataset.tag).then(() => { renderFilters(); renderList(); });
      break;
    }
    case 'memo': openMemoSheet(file); break;
    case 'lyrics': openLyricsSheet(file); break;
    case 'offline': toggleOffline(file); break;
    default: break;
  }
}

function toggleSelectMode() {
  state.selectMode = !state.selectMode;
  state.selected.clear();
  renderControlbar();
  renderSelectionBar();
  renderList();
}

function toggleSelect(id) {
  if (state.selected.has(id)) state.selected.delete(id); else state.selected.add(id);
  const card = $(`#listArea .card[data-id="${CSS.escape(id)}"]`);
  if (card) {
    card.classList.toggle('is-selected', state.selected.has(id));
    const box = card.querySelector('.card-sel');
    if (box) box.innerHTML = state.selected.has(id) ? '<svg><use href="#i-check"/></svg>' : '';
  }
  renderSelectionBar();
}

function onSelAction(e) {
  const b = e.target.closest('[data-sel]');
  if (!b) return;
  const act = b.dataset.sel;
  const ids = [...state.selected];
  if (act === 'cancel') {
    state.selectMode = false;
    state.selected.clear();
    renderControlbar(); renderSelectionBar(); renderList();
    return;
  }
  if (act === 'all-toggle') {
    const cardIds = $$('#listArea .card[data-id]').map((c) => c.dataset.id);
    const allOn = cardIds.length > 0 && cardIds.every((id) => state.selected.has(id));
    if (allOn) state.selected.clear();
    else for (const id of cardIds) state.selected.add(id);
    renderList();
    renderSelectionBar();
    return;
  }
  if (!ids.length) return;
  if (act === 'play') {
    const files = ids.map(fileById).filter(Boolean);
    if (!files.length) return;
    player.playFiles(files, 0);
    state.selectMode = false;
    state.selected.clear();
    renderControlbar(); renderSelectionBar(); renderList();
    toast(`${files.length}개를 재생해요`);
    return;
  }
  if (act === 'offline') {
    offlineMany(ids.map(fileById).filter(Boolean));
    state.selectMode = false;
    state.selected.clear();
    renderControlbar(); renderSelectionBar();
    return;
  }
  if (act === 'offline-remove') { offlineRemove(ids); return; }
  if (act === 'tag') { openTagSheet(ids); return; }
  if (act === 'fav') {
    const allFav = ids.every(isFav);
    for (const id of ids) setFav(id, !allFav);
    toast(allFav ? '즐겨찾기를 해제했어요' : `${ids.length}개를 즐겨찾기에 담았어요`);
    renderList();
    return;
  }
  if (act === 'playlist') { openPlaylistPicker(ids); return; }
}

/* ─────────────────────────── boot ─────────────────────────── */
async function boot() {
  renderHeader();

  // a token held from this session lets us refresh without any popup
  if (settings.clientId) {
    try { drive.restore(); } catch {}
  }

  // 1) paint the last saved library first — no spinner flash
  const cached = loadTreeCache();
  const fromCache = !!(cached && cached.files?.length);
  if (fromCache) startFromCache(cached);
  else startFromOffline();

  bindEvents();
  bindPullToRefresh();
  initPlayer();
  restoreLast();
  applyRoute();
  watchCovers();
  bindScrollMark($('#scroller'));

  // 2) offline markers and cached ID3 come from IndexedDB; repaint once known
  Promise.all([refreshOfflineIds(), primeCache()])
    .then(async () => {
      if (fromCache) { await mergeOfflineIntoLibrary(); renderList(); }
      else if (!state.files.length) {
        const offline = await offlineLibrary();
        if (offline.length) { state.files = offline; renderAll(); }
      }
    })
    .catch(() => {});

  // 3) reconnect quietly on launch: a held token talks to Drive at once, and an
  //    expired one is renewed without a popup when Google still remembers the user.
  if (settings.clientId) {
    (async () => {
      try {
        await drive.loadGis();
        await drive.client();
      } catch {}
      if (!drive.connected) {
        try { await drive.requestToken({ prompt: '' }); } catch {}
      }
      renderHeader();
      if (drive.connected) {
        // 토큰이 늦게 붙어도 커버는 이때부터 그린다
        coverRetries = 0;
        watchCovers();
        // 토큰이 늦게 붙은 경우 — 저장 목록만 있던 때 못 읽은 드라마 태그를 이제 읽는다
        scanCategoryLivers();
        readIndexHead();
        // 저장해 둔 목록은 영구 캐시로 쓴다 — 새로 받는 건 자동 새로고침을 켠 경우뿐
        if (fromCache) {
          if (personal.autoSync) loadLive({ interactive: false, silent: true }).catch(() => {});
        } else if (personal.autoSync || !state.files.length) {
          syncQuietly();
        }
      }
    })();
    keepTokenFresh();
  }

  if ('serviceWorker' in navigator) {
    let reloading = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (reloading) return;
      reloading = true;
      window.location.reload();
    });
    const registerSw = () => {
      navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' })
        .then((reg) => reg.update().catch(() => {}))
        .catch(() => {});
    };
    if (document.readyState === 'complete') registerSw();
    else window.addEventListener('load', registerSw, { once: true });
  }
  window.__appReady = true;
  // 진단용 읽기 전용 — 보이스 드라마 파일의 태그·유닛 판정을 표로 뽑는다
  window.__nijiDiag = {
    async index() {
      try {
        const found = await drive.findChildByName(state.rootId, INDEX_NAME);
        if (!found) return { exists: false, state: indexState };
        const data = JSON.parse(await drive.getText(found.id));
        return { exists: true, fileId: found.id, updatedAt: data.updatedAt, counts: data.counts, items: (data.items || []).length, missingSample: (data.items || []).filter((x) => (x.missing || []).length).slice(0, 6).map((x) => [x.name, x.missing.join(',')]), state: indexState };
      } catch (e) { return { error: String(e?.message || e) }; }
    },
    probe(names) {
      const liverNorms = new Set(liverFolderNames().flatMap(liverAliases));
      return names.map((n) => ({ folder: n, units: unitsFromPath({ id: 'x_' + n, path: ['ボイスドラマ(보이스 드라마)', n] }, liverNorms) }));
    },
    units() {
      return [...collectUnits().entries()].map(([name, info]) => ({ name, basis: info.basis, files: info.ids.size }));
    },
    async tags() {
      const rows = [];
      const files = state.files.filter((f) => /ボイスドラマ|보이스 드라마/.test((f.path || []).join(' ')));
      const u = unitNames();
      const names = liverFolderNames();
      for (const f of files) {
        let p = parsedCache.get(f.id) || null;
        if (!p) { try { p = await loadParsed(f); } catch { p = null; } }
        const hay = normName([p && p.artist, p && p.albumArtist, p && p.album, displayName(f.name), (f.path || []).slice(1).join(' ')].join(' '));
        rows.push({
          name: f.name,
          folder: (f.path || []).slice(1).join(' > '),
          tpe1: (p && p.artist) || '',
          tpe2: (p && p.albumArtist) || '',
          talb: (p && p.album) || '',
          track: (p && p.track) || '',
          notLiver: !!f.notLiver,
          group: isGroupVoiceFile(f, p || {}),
          pathUnits: unitsFromPath(f),
          units: unitsOf(f, u),
          livers: liversOf(f),
          liverFolders: names.length,
          hayHits: UNIT_MEMBERS.filter((e) => e.keys.some((k) => { const kn = normName(k); return kn && hay.includes(kn); })).map((e) => e.name),
        });
      }
      return { units: [...u], rows };
    },
  };
  window.__appReady = true;
  // 유닛 표기 정리용 일회성 도구 (TPE2만 바꾼다)
  window.__nijiTagFix = {
    async scan() {
      const out = [];
      const files = state.files.filter((f) => (f.path || []).some((p) => /heroes of the east/i.test(p)));
      for (const f of files) {
        let tag = null;
        try { tag = parseId3(await drive.readId3(f.id)); } catch { tag = null; }
        out.push({ id: f.id, name: f.name, size: f.size, albumArtist: tag ? tag.albumArtist : null, artist: tag ? tag.artist : null });
      }
      return out;
    },
    async patch(next = 'Oriens', dry = false) {
      const log = [];
      const files = state.files.filter((f) => (f.path || []).some((p) => /heroes of the east/i.test(p)));
      for (const f of files) {
        try {
          const res = await drive.raw(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(f.id)}?alt=media`);
          const buf = new Uint8Array(await res.arrayBuffer());
          if (!(buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33)) { log.push({ name: f.name, skipped: 'no id3' }); continue; }
          const major = buf[3];
          const headerLen = major === 2 ? 6 : 10;
          const tagSize = ((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) | ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f);
          const end = Math.min(buf.length, 10 + tagSize);
          const want = major === 2 ? 'TP2' : 'TPE2';
          let pos = 10;
          let found = null;
          while (pos + headerLen <= end) {
            let id = '';
            for (let i = 0; i < (major === 2 ? 3 : 4); i += 1) id += String.fromCharCode(buf[pos + i]);
            if (!/^[A-Z0-9]{3,4}$/.test(id)) break;
            let size = 0;
            if (major === 2) size = (buf[pos + 3] << 16) | (buf[pos + 4] << 8) | buf[pos + 5];
            else if (major === 4) size = ((buf[pos + 4] & 0x7f) << 21) | ((buf[pos + 5] & 0x7f) << 14) | ((buf[pos + 6] & 0x7f) << 7) | (buf[pos + 7] & 0x7f);
            else size = ((buf[pos + 4] << 24) | (buf[pos + 5] << 16) | (buf[pos + 6] << 8) | buf[pos + 7]) >>> 0;
            if (size <= 0) break;
            if (id === want) { found = { at: pos + headerLen, size }; break; }
            pos += headerLen + size;
          }
          if (!found) { log.push({ name: f.name, skipped: 'no TPE2' }); continue; }
          const enc = buf[found.at];
          const body = buf.subarray(found.at + 1, found.at + found.size);
          const wide = enc === 1 || enc === 2;
          const dec = new TextDecoder(wide ? 'utf-16le' : enc === 3 ? 'utf-8' : 'windows-1252');
          const before = dec.decode(body).replace(/\u0000+$/, '');
          if (before === next) { log.push({ name: f.name, before, after: next, unchanged: true }); continue; }
          const bom = wide && body.length >= 2 && ((body[0] === 0xff && body[1] === 0xfe) || (body[0] === 0xfe && body[1] === 0xff));
          const keep = bom ? 2 : 0;
          const bytes = wide
            ? (() => { const a = new Uint8Array(next.length * 2); for (let i = 0; i < next.length; i += 1) { const c = next.charCodeAt(i); a[i * 2] = c & 0xff; a[i * 2 + 1] = c >> 8; } return a; })()
            : new TextEncoder().encode(next);
          if (keep + bytes.length > found.size) { log.push({ name: f.name, skipped: 'new value too long', before }); continue; }
          if (dry) { log.push({ name: f.name, before, would: next, enc, frameSize: found.size }); continue; }
          const out = buf.slice();
          out.fill(0, found.at + 1 + keep, found.at + found.size);
          out.set(bytes, found.at + 1 + keep);
          const up = await drive.raw(`https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(f.id)}?uploadType=media&fields=id,size,modifiedTime`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'audio/mpeg' },
            body: new Blob([out], { type: 'audio/mpeg' }),
          });
          const meta = await up.json();
          await db.del('parsed', f.id).catch(() => {});
          parsedCache.delete(f.id);
          log.push({ name: f.name, before, after: next, sizeBefore: buf.length, sizeAfter: meta.size || null, modifiedTime: meta.modifiedTime || '' });
        } catch (e) {
          log.push({ name: f.name, error: String((e && e.message) || e) });
        }
      }
      return log;
    },
  };
}

/** renew the hour-long token in the background so relaunch rarely asks again */
function keepTokenFresh() {
  clearInterval(freshTimer);
  freshTimer = setInterval(async () => {
    if (!settings.clientId || !drive.tokenClient) return;
    if (drive.connected && drive.expiresAt - Date.now() > 10 * 60_000) return;
    try { await drive.requestToken({ prompt: '' }); } catch {}
  }, 5 * 60_000);
}
let freshTimer = 0;

/** 앱을 다시 열면 마지막으로 듣던 목록의 그 자리에서 이어 듣는다 */
function restoreLast() {
  const sess = loadJSON(SESSION_KEY, null);
  const savedQueue = Array.isArray(sess?.queue) ? sess.queue.filter((f) => f && f.id) : [];
  if (savedQueue.length) {
    // 화면에 이미 있는 목록 캐시의 객체를 쓰면 커버·태그가 그대로 살아 있다
    const files = savedQueue.map((f) => fileById(f.id) || f);
    const idx = Math.min(Math.max(0, Number(sess.index) || 0), files.length - 1);
    player.setQueue(files, idx);
    player.shuffle = !!sess.shuffle;
    player.setRepeat(sess.repeat || 'off');
    player.rate = sess.rate || 1;
    personal.lastFileId = files[idx].id;
    savePersonal();
    player.load(files[idx], { startAt: Number(sess.time) || 0, autoplay: false })
      .then(() => {
        player.emit();
        if (sess.playing) player.audio.play?.().catch(() => {});
      })
      .catch(() => {});
    return;
  }
  const id = personal.lastFileId;
  if (!id) return;
  const f = fileById(id);
  if (!f) return;
  player.current = f;
  player.emit();
}

boot();
