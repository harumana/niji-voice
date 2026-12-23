/**
 * Google Drive access for NIJI VOICE.
 *
 * - OAuth 2.0 through Google Identity Services (token model, no server)
 * - Lists a folder tree inside a (shared) drive with supportsAllDrives
 * - Reads just an MP3's ID3 tag with a ranged request
 * - Keeps the shared `_niji_voice_meta.json` (tags / notes / durations / subtitles)
 *
 * Everything happens in the browser with the user's own Google account;
 * no token, key or file content is ever stored in this repository.
 */

const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
export const FOLDER_MIME = 'application/vnd.google-apps.folder';
const AUDIO_RE = /\.(mp3|m4a|aac|flac|wav|ogg|opus|mp4)$/i;

export const SCOPES = 'https://www.googleapis.com/auth/drive';

const DRIVE_PARAMS = {
  supportsAllDrives: 'true',
  includeItemsFromAllDrives: 'true',
};

export function isImage(file) {
  if (!file) return false;
  const mime = file.mimeType || '';
  const name = String(file.name || '').toLowerCase();
  return mime.startsWith('image/') || /\.(png|jpe?g|webp)$/.test(name);
}

/**
 * 화면·링크에 붙여도 되는 주소만 통과시킨다 — http(s)·blob·상대경로.
 * javascript:·data: 처럼 스크립트가 될 수 있는 주소는 빈 문자열로 막는다.
 */
export function safeUrl(raw) {
  if (raw == null) return '';
  const s = String(raw).trim();
  if (!s) return '';
  // 제어문자·역슬래시를 끼워 스킴 검사를 피하는 우회(java\tscript: 등)를 막는다
  if (/[\u0000-\u001f\u007f\\]/.test(s)) return '';
  const scheme = s.match(/^([a-zA-Z][a-zA-Z0-9+.\-]*):/);
  if (scheme) {
    const proto = scheme[1].toLowerCase();
    return (proto === 'http' || proto === 'https' || proto === 'blob') ? s : '';
  }
  if (s.startsWith('//')) return 'https:' + s;   // 프로토콜 상대 주소
  return s;                                       // 상대 경로
}

/**
 * <img src>에 넣어도 되는 이미지 주소 — safeUrl에 더해 MP3·ID3에서 뽑아 둔 data:image/... 썸네일을 허용한다.
 * (v210에서 data:를 통째로 막으면서 data: 썸네일이 있던 곡의 목록 커버가 회색 마이크로 내려갔다)
 * 이미지 MIME + base64만 통과시키고 다른 data:(HTML·SVG·스크립트)는 계속 막는다.
 */
export function safeImgUrl(raw) {
  const ok = safeUrl(raw);
  if (ok) return ok;
  const s = String(raw ?? '').trim();
  if (/^data:image\/(?:png|jpe?g|webp|gif|avif);base64,[a-z0-9+/=\s]+$/i.test(s)) return s;
  return '';
}

/** a Drive image's own thumbnail, big enough to fill a series tile */
export function coverUrlOf(file) {
  const link = safeUrl(file && file.thumbnailLink);
  if (!link) return null;
  return link.replace(/=s\d+(-c)?$/, '=s640');
}

export function isAudio(file) {
  if (!file) return false;
  const mime = file.mimeType || '';
  if (mime.startsWith('audio/')) return true;
  if (mime === 'application/octet-stream' && AUDIO_RE.test(file.name || '')) return true;
  if (file.name && AUDIO_RE.test(file.name) && mime !== FOLDER_MIME) return true;
  return false;
}

export class NeedsAuth extends Error {
  constructor(message = 'Google 계정 연결이 필요합니다.') {
    super(message);
    this.name = 'NeedsAuth';
  }
}

function qs(params) {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') u.set(k, v);
  }
  return u.toString();
}

export class Drive {
  constructor() {
    this.clientId = '';
    this.token = '';
    this.expiresAt = 0;
    this.hint = '';
    this.displayName = '';
    this.tokenClient = null;
    this.gisLoading = null;
    this.pending = null;
  }

  /* token kept in localStorage so a reload / app relaunch stays signed in */
  static get TOKEN_KEY() { return 'niji.token'; }

  _persistToken() {
    try {
      localStorage.setItem(Drive.TOKEN_KEY, JSON.stringify({
        token: this.token,
        expiresAt: this.expiresAt,
        hint: this.hint || '',
        displayName: this.displayName || '',
      }));
    } catch {}
  }

  async _rememberHint() {
    if (this.hint) return this.hint;
    try {
      const res = await this.raw(`${API}/about?${qs({ fields: 'user(emailAddress,displayName)' })}`);
      const json = await res.json();
      this.hint = json?.user?.emailAddress || '';
      this.displayName = json?.user?.displayName || '';
      if (this.hint) this._persistToken();
    } catch {}
    return this.hint;
  }

  setClientId(clientId) {
    if (clientId && clientId !== this.clientId) {
      this.clientId = clientId;
      this.tokenClient = null;
      this.token = '';
      this.expiresAt = 0;
    }
  }

  get connected() {
    return !!this.token && Date.now() < this.expiresAt - 30_000;
  }

  loadGis() {
    if (window.google?.accounts?.oauth2) return Promise.resolve();
    if (this.gisLoading) return this.gisLoading;
    this.gisLoading = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://accounts.google.com/gsi/client';
      s.async = true;
      s.defer = true;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error('Google 로그인 스크립트를 불러오지 못했어요. 네트워크를 확인해 주세요.'));
      document.head.appendChild(s);
    });
    return this.gisLoading;
  }

  async client() {
    if (!this.clientId) throw new NeedsAuth('OAuth Client ID가 설정되지 않았어요.');
    await this.loadGis();
    if (!this.tokenClient) {
      this.tokenClient = window.google.accounts.oauth2.initTokenClient({
        client_id: this.clientId,
        scope: SCOPES,
        callback: () => {},
      });
    }
    return this.tokenClient;
  }

  requestToken({ prompt, hint } = {}) {
    const client = this.tokenClient;
    if (!client) return Promise.reject(new NeedsAuth());
    return new Promise((resolve, reject) => {
      client.callback = (resp) => {
        if (resp?.access_token) {
          this.token = resp.access_token;
          const ttl = Number(resp.expires_in || 3500) * 1000;
          this.expiresAt = Date.now() + ttl;
          this._persistToken();
          this._rememberHint();
          resolve(this.token);
        } else {
          reject(new NeedsAuth(resp?.error === 'access_denied' ? '연결이 취소되었어요.' : 'Google 계정 연결에 실패했어요.'));
        }
      };
      client.error_callback = (err) => reject(new NeedsAuth(err?.message || 'Google 계정 연결에 실패했어요.'));
      const override = {};
      if (prompt !== undefined) override.prompt = prompt;
      const h = hint !== undefined ? hint : this.hint;
      if (h) override.login_hint = h;
      try {
        client.requestAccessToken(override);
      } catch (e) {
        reject(e);
      }
    });
  }

  restore() {
    try {
      let raw = localStorage.getItem(Drive.TOKEN_KEY);
      if (!raw) raw = sessionStorage.getItem(Drive.TOKEN_KEY);
      if (!raw) return false;
      const { token, expiresAt, hint } = JSON.parse(raw);
      this.hint = hint || '';
      if (token && Date.now() < expiresAt - 30_000) {
        this.token = token;
        this.expiresAt = expiresAt;
        this._persistToken();
        try { sessionStorage.removeItem(Drive.TOKEN_KEY); } catch {}
        return true;
      }
      // keep the hint for a silent refresh later
      this._persistToken();
      return false;
    } catch {}
    return false;
  }

  /** Make sure there is a usable token; silent refresh first when possible. */
  async ensure({ interactive = false } = {}) {
    if (this.connected) return this.token;
    await this.client();
    try {
      // one quiet refresh attempt with the saved login hint
      return await this.requestToken({ prompt: '' });
    } catch (e) {
      if (!interactive) throw new NeedsAuth();
      return this.requestToken({ prompt: 'select_account' });
    }
  }

  signOut() {
    const token = this.token;
    this.token = '';
    this.expiresAt = 0;
    try { localStorage.removeItem(Drive.TOKEN_KEY); } catch {}
    try { sessionStorage.removeItem(Drive.TOKEN_KEY); } catch {}
    try {
      if (token && window.google?.accounts?.oauth2) window.google.accounts.oauth2.revoke(token);
    } catch {}
  }

  async raw(url, opts = {}, retried = false) {
    await this.ensure();
    const headers = new Headers(opts.headers || {});
    headers.set('Authorization', `Bearer ${this.token}`);
    const res = await fetch(url, { ...opts, headers });
    if (res.status === 401 && !retried) {
      this.token = '';
      this.expiresAt = 0;
      await this.ensure();
      return this.raw(url, opts, true);
    }
    if (!res.ok) {
      let detail = '';
      try { detail = (await res.json())?.error?.message || ''; } catch {}
      const err = new Error(detail || `Drive 요청 실패 (${res.status})`);
      err.status = res.status;
      if (res.status === 401 || res.status === 403 && /invalid/i.test(detail)) throw new NeedsAuth();
      throw err;
    }
    return res;
  }

  /** download an image as a local blob url — thumbnails need the token */
  async mediaBlobUrl(id) {
    const res = await this.raw(`${API}/files/${encodeURIComponent(id)}?alt=media`);
    const blob = await res.blob();
    if (!String(blob.type || '').startsWith('image/')) throw new Error('이미지가 아니에요');
    return URL.createObjectURL(blob);
  }

  async mediaBlob(id) {
    const res = await this.raw(`${API}/files/${encodeURIComponent(id)}?alt=media`);
    const blob = await res.blob();
    if (!String(blob.type || '').startsWith('image/')) throw new Error('이미지가 아니에요');
    return blob;
  }

  /** 폴더 안의 대표 이미지(cover.png 등)를 찾는다 — 캐시에 폴더 커버 정보가 없을 때 */
  async folderImage(folderId) {
    if (!folderId) return null;
    const children = await this.listChildren(folderId);
    return children.find((f) => isImage(f)) || null;
  }

  async listChildren(folderId) {
    const out = [];
    let pageToken = '';
    do {
      const query = qs({
        q: `'${folderId}' in parents and trashed = false`,
        fields: 'nextPageToken, files(id,name,mimeType,size,createdTime,modifiedTime,parents,driveId,thumbnailLink)',
        pageSize: '1000',
        ...DRIVE_PARAMS,
        pageToken,
        orderBy: 'name_natural',
      });
      const res = await this.raw(`${API}/files?${query}`);
      const json = await res.json();
      out.push(...(json.files || []));
      pageToken = json.nextPageToken || '';
    } while (pageToken);
    return out;
  }

  /**
   * Walk a folder tree.
   * @returns {Promise<{folders: Array, files: Array, root: object, failed: Set<string>}>}
   *   `failed` — 목록을 못 읽은 폴더 id. 빈 폴더와 구분해서, 부르는 쪽이 알고 있던
   *   항목을 그대로 둘 수 있게 한다 (일시 오류로 목록이 사라지면 안 된다).
   */
  async tree(rootId, { onProgress, concurrency = 4, skipFolder } = {}) {
    const root = { id: rootId, name: 'NIJI VOICE', parentId: null, driveId: null };
    const folders = [];
    const files = [];
    const failed = new Set();
    let done = 0;
    const queue = [root];
    const seen = new Set();

    const worker = async () => {
      while (queue.length) {
        const folder = queue.shift();
        if (seen.has(folder.id)) continue;
        seen.add(folder.id);
        let children = [];
        try {
          children = await this.listChildren(folder.id);
        } catch (e) {
          if (e instanceof NeedsAuth) throw e;
          failed.add(folder.id);   // 모르는 것이지 비어 있는 게 아니다
          children = [];
        }
        const img = children.find((f) => isImage(f));
        for (const f of children) {
          if (f.mimeType === FOLDER_MIME) {
            if (skipFolder && skipFolder(f.name)) continue;
            const entry = { id: f.id, name: f.name, parentId: folder.id, driveId: f.driveId || folder.driveId || null };
            folders.push(entry);
            queue.push(entry);
          } else if (isAudio(f)) {
            files.push({
              id: f.id,
              name: f.name,
              size: Number(f.size || 0),
              createdTime: f.createdTime,
              modifiedTime: f.modifiedTime,
              parentId: folder.id,
              driveId: f.driveId || folder.driveId || null,
              folderCover: img ? coverUrlOf(img) : null,
              folderCoverId: img ? img.id : null,
            });
          }
        }
        done += 1;
        onProgress?.({ done, folders: folders.length, files: files.length });
        if (onProgress && queue.length) await new Promise((r) => setTimeout(r, 0));
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, 4) }, worker));
    return { root, folders, files, failed };
  }

  /* ─────────────────── incremental change feed ─────────────────── */

  /**
   * Page token that starts the change feed.
   * A shared drive needs its own driveId — otherwise the token belongs to My Drive.
   */
  async getStartPageToken(driveId) {
    const query = qs({ supportsAllDrives: 'true', ...(driveId ? { driveId } : {}) });
    const res = await this.raw(`${API}/changes/startPageToken?${query}`);
    const json = await res.json();
    return json.startPageToken || '';
  }

  /**
   * Every change since `pageToken`, all pages at once.
   * @returns {Promise<{changes: Array, startPageToken: string}>} the token to use next time
   */
  async listChanges(pageToken, driveId, { pageSize = 1000 } = {}) {
    if (!pageToken) throw new Error('변경 토큰이 없어요');
    const changes = [];
    let token = pageToken;
    let startPageToken = '';
    let guard = 0;
    while (token && guard++ < 30) {
      const query = qs({
        pageToken: token,
        pageSize: String(pageSize),
        fields: 'nextPageToken,newStartPageToken,changes(changeType,fileId,removed,time,file(id,name,mimeType,size,createdTime,modifiedTime,parents,driveId,thumbnailLink,trashed,explicitlyTrashed))',
        includeRemoved: 'true',
        supportsAllDrives: 'true',
        includeItemsFromAllDrives: 'true',
        ...(driveId ? { driveId, spaces: 'drive' } : {}),
      });
      const res = await this.raw(`${API}/changes?${query}`);
      const json = await res.json();
      changes.push(...(json.changes || []));
      if (json.nextPageToken) {
        token = json.nextPageToken;
      } else {
        startPageToken = json.newStartPageToken || '';
        token = '';
      }
    }
    return { changes, startPageToken };
  }

  /**
   * 시간 기준 조회 — 마지막 동기화 이후 바뀐 항목을 폴더를 하나씩 도는 대신 한 번에 받는다.
   * changes.list가 놓친 새 폴더·새 파일을 수동 새로고침에서 확인하는 안전망.
   * @param {string} sinceIso RFC3339 (예: 2026-12-14T01:00:00.000Z)
   */
  async listModifiedSince(sinceIso, driveId, { pageSize = 1000 } = {}) {
    const fetchAll = async (params) => {
      const out = [];
      let pageToken = '';
      let guard = 0;
      do {
        const query = qs({
          q: `modifiedTime > '${sinceIso}' and trashed = false`,
          fields: 'nextPageToken, files(id,name,mimeType,size,createdTime,modifiedTime,parents,driveId,thumbnailLink)',
          pageSize: String(pageSize),
          ...params,
          ...DRIVE_PARAMS,
          pageToken,
        });
        const res = await this.raw(`${API}/files?${query}`);
        const json = await res.json();
        out.push(...(json.files || []));
        pageToken = json.nextPageToken || '';
      } while (pageToken && guard++ < 20);
      return out;
    };

    try {
      return await fetchAll(driveId ? { corpora: 'drive', driveId } : {});
    } catch (e) {
      if (!driveId || ![400, 403, 404].includes(e?.status)) throw e;
      // 드라이브 범위 조회가 막히는 계정도 있다 — 내가 볼 수 있는 모든 드라이브에서 받아 온 뒤 트리 안만 골라 쓴다
      return fetchAll({ corpora: 'allDrives' });
    }
  }

  async listDrives() {
    const out = [];
    let pageToken = '';
    do {
      const query = qs({ pageSize: '100', fields: 'nextPageToken, drives(id,name)', pageToken });
      const res = await this.raw(`${API}/drives?${query}`);
      const json = await res.json();
      out.push(...(json.drives || []));
      pageToken = json.nextPageToken || '';
    } while (pageToken);
    return out;
  }

  /**
   * 개인 드라이브의 개인 폴더(내 하트곡)를 이름으로 찾는다.
   * 폴더 ID를 저장소(공개 레포)에 남기지 않으려고 이름으로 찾는다 — 부르는 쪽이 본인 계정일 때만 부른다.
   */
  async findHeartFolder(name) {
    const safe = String(name || '').replace(/'/g, "\\'");
    const query = qs({
      q: `name = '${safe}' and mimeType = '${FOLDER_MIME}' and trashed = false`,
      fields: 'files(id,name,driveId,parents,ownedByMe,modifiedTime)',
      pageSize: '20',
      corpora: 'user',
    });
    const res = await this.raw(`${API}/files?${query}`);
    const json = await res.json();
    const list = json.files || [];
    return list.find((f) => f.ownedByMe) || list[0] || null;
  }

  async findFolderByName(name) {
    const query = qs({
      q: `name = '${name.replace(/'/g, "\\'")}' and mimeType = '${FOLDER_MIME}' and trashed = false`,
      fields: 'files(id,name,driveId,parents)',
      pageSize: '50',
      corpora: 'allDrives',
      ...DRIVE_PARAMS,
    });
    const res = await this.raw(`${API}/files?${query}`);
    const json = await res.json();
    return json.files || [];
  }

  async getFileMeta(fileId, fields = 'id,name,size,mimeType,modifiedTime') {
    const res = await this.raw(`${API}/files/${fileId}?${qs({ fields, ...DRIVE_PARAMS })}`);
    return res.json();
  }

  /** Download a byte range (or the whole file) with progress reporting. */
  async download(fileId, { range, onProgress, signal } = {}) {
    const headers = {};
    if (range) headers.Range = range;
    const res = await this.raw(`${API}/files/${fileId}?${qs({ alt: 'media', ...DRIVE_PARAMS })}`, { headers, signal });
    const total = Number(res.headers.get('Content-Length') || 0);
    if (!onProgress || !res.body || !total) return res.arrayBuffer();

    const reader = res.body.getReader();
    const onAbort = () => { try { reader.cancel(); } catch {} };
    if (signal) {
      if (signal.aborted) { onAbort(); throw new DOMException('Aborted', 'AbortError'); }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    const chunks = [];
    let received = 0;
    try {
      for (;;) {
        let timer;
        const readPromise = reader.read();
        const timeoutPromise = new Promise((_, rej) => {
          timer = setTimeout(() => {
            try { reader.cancel(); } catch {}
            rej(new Error('다운로드 응답이 지연되고 있어요. 다시 눌러 주세요.'));
          }, 25000);
        });
        const { done, value } = await Promise.race([readPromise, timeoutPromise]).finally(() => clearTimeout(timer));
        if (done) break;
        chunks.push(value);
        received += value.length;
        onProgress({ received, total });
      }
    } finally {
      if (signal) signal.removeEventListener('abort', onAbort);
    }
    const out = new Uint8Array(received);
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.length; }
    return out.buffer;
  }

  /** Fetch only the ID3v2 tag at the head of a file. */
  async readId3(fileId, { signal } = {}) {
    const headBuf = await this.download(fileId, { range: 'bytes=0-15', signal });
    const head = new Uint8Array(headBuf);
    const { id3TagLength } = await import('./id3.js');
    let total = 0;
    try { total = id3TagLength(head); } catch {}
    if (!total) return null;
    const need = Math.min(total, 8 * 1024 * 1024);
    const buf = await this.download(fileId, { range: `bytes=0-${need - 1}`, signal });
    return buf;
  }

  async getText(fileId) {
    const res = await this.raw(`${API}/files/${fileId}?${qs({ alt: 'media', ...DRIVE_PARAMS })}`);
    return res.text();
  }

  async findChildByName(folderId, name) {
    const query = qs({
      q: `'${folderId}' in parents and name = '${name.replace(/'/g, "\\'")}' and trashed = false`,
      fields: 'files(id,name,mimeType,modifiedTime,size)',
      pageSize: '10',
      ...DRIVE_PARAMS,
    });
    const res = await this.raw(`${API}/files?${query}`);
    const json = await res.json();
    return json.files?.[0] || null;
  }

  async createJsonFile(folderId, name, text) {
    const boundary = 'niji' + Math.random().toString(36).slice(2);
    const meta = JSON.stringify({ name, parents: [folderId], mimeType: 'application/json' });
    const body =
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n` +
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${text}\r\n` +
      `--${boundary}--`;
    const res = await this.raw(`${UPLOAD}/files?${qs({ uploadType: 'multipart', fields: 'id,name,modifiedTime', ...DRIVE_PARAMS })}`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body,
    });
    return res.json();
  }

  async updateJsonFile(fileId, text) {
    const res = await this.raw(`${UPLOAD}/files/${fileId}?${qs({ uploadType: 'media', fields: 'id,name,modifiedTime', ...DRIVE_PARAMS })}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      body: text,
    });
    return res.json();
  }
}

/* ─────────────────────────── shared metadata ─────────────────────────── */

export const META_NAME = '_niji_voice_meta.json';

function emptyMeta() {
  return { version: 1, updatedAt: '', tags: {}, notes: {}, durations: {}, transcripts: {}, profiles: {} };
}

function noteId(n) {
  if (n.id) return n.id;
  return 'n_' + Math.abs(hash(`${n.author}|${n.createdAt}|${n.text}`)).toString(36);
}

/** 답글 하나를 가리키는 키 — 메모 id는 파일 단위라 파일 id까지 붙인다 */
function replyKey(fileId, noteIdValue, replyIdValue) {
  return `${fileId}|${noteIdValue}|${replyIdValue}`;
}

/**
 * 답글 합집합 — 원격에 같은 메모가 이미 있어도 내가 단 답글이 사라지지 않게 한다.
 * 지운 답글(removed)은 다시 살리지 않고, 시간순으로 정렬한다.
 */
function mergeReplyList(fileId, noteIdValue, a = [], b = [], removed = null) {
  const out = new Map();
  for (const r of [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])]) {
    if (!r || !r.id) continue;
    if (removed && removed.has(replyKey(fileId, noteIdValue, r.id))) continue;
    if (!out.has(r.id)) out.set(r.id, r);
  }
  return [...out.values()].sort((x, y) => String(x.createdAt || '').localeCompare(String(y.createdAt || '')));
}

function hash(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) | 0;
  return h;
}

export function normalizeMeta(raw) {
  const m = emptyMeta();
  if (raw && typeof raw === 'object') {
    if (raw.tags && typeof raw.tags === 'object') {
      for (const [k, v] of Object.entries(raw.tags)) if (Array.isArray(v)) m.tags[k] = [...new Set(v.filter(Boolean).map(String))];
    }
    if (raw.notes && typeof raw.notes === 'object') {
      for (const [k, v] of Object.entries(raw.notes)) {
        if (!Array.isArray(v)) continue;
        m.notes[k] = v.filter((n) => n && typeof n.text === 'string' && n.isPrivate !== true).map((n) => {
          const item = {
            id: noteId(n),
            author: String(n.author || '익명').slice(0, 30),
            authorEmail: n.authorEmail ? String(n.authorEmail).trim().toLowerCase().slice(0, 120) : '',
            text: String(n.text || '').slice(0, 500),
            t: typeof n.t === 'number' ? n.t : (typeof n.timestampSeconds === 'number' ? n.timestampSeconds : null),
            createdAt: n.createdAt || new Date(0).toISOString(),
          };
          if (Array.isArray(n.replies) && n.replies.length) {
            item.replies = n.replies.filter((r) => r && typeof r.text === 'string').map((r) => ({
              id: r.id || ('r_' + Math.abs(hash(`${r.author}|${r.createdAt}|${r.text}`)).toString(36)),
              author: String(r.author || '익명').slice(0, 30),
              authorEmail: r.authorEmail ? String(r.authorEmail).trim().toLowerCase().slice(0, 120) : '',
              text: String(r.text || '').slice(0, 500),
              createdAt: r.createdAt || new Date(0).toISOString(),
            }));
          }
          return item;
        });
      }
    }
    if (raw.durations && typeof raw.durations === 'object') {
      for (const [k, v] of Object.entries(raw.durations)) if (Number.isFinite(Number(v))) m.durations[k] = Number(v);
    }
    if (raw.transcripts && typeof raw.transcripts === 'object') {
      for (const [k, v] of Object.entries(raw.transcripts)) {
        if (!v || typeof v !== 'object') continue;
        m.transcripts[k] = {
          original: String(v.original || '').slice(0, 20000),
          translated: String(v.translated || '').slice(0, 20000),
          source: v.source || 'manual',
          author: String(v.author || '').slice(0, 30),
          updatedAt: v.updatedAt || new Date(0).toISOString(),
        };
      }
    }
    if (raw.profiles && typeof raw.profiles === 'object') {
      for (const [k, v] of Object.entries(raw.profiles)) {
        const email = String(k || '').trim().toLowerCase();
        if (!email || !v || typeof v !== 'object' || !v.nickname) continue;
        m.profiles[email] = {
          nickname: String(v.nickname).slice(0, 20),
          updatedAt: v.updatedAt || new Date(0).toISOString(),
        };
      }
    }
    m.updatedAt = raw.updatedAt || '';
  }
  return m;
}

export class SharedMeta {
  constructor(drive, rootId) {
    this.drive = drive;
    this.rootId = rootId;
    this.data = emptyMeta();
    this.fileId = null;
    this.modifiedTime = '';
    this.queue = Promise.resolve();
    this.removedTags = new Map();   // fileId -> Set(tag)
    this.removedNotes = new Set();  // note ids
    this.removedReplies = new Set(); // fileId|noteId|replyId — 지운 답글이 병합으로 되살아나지 않게
    this.lastError = null;
    this.onError = null;
    this.listeners = new Set();
  }

  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit() { for (const fn of this.listeners) { try { fn(this.data); } catch {} } }

  async load() {
    const meta = await this.drive.findChildByName(this.rootId, META_NAME);
    if (!meta) {
      this.data = emptyMeta();
      this.fileId = null;
      return this.data;
    }
    this.fileId = meta.id;
    this.modifiedTime = meta.modifiedTime || '';
    try {
      const text = await this.drive.getText(meta.id);
      this.data = normalizeMeta(JSON.parse(text));
    } catch {
      this.data = emptyMeta();
    }
    this.emit();
    return this.data;
  }

  /** Apply a mutation locally and persist it, merged with the latest remote copy. */
  commit(mutate) {
    mutate(this.data);
    this.data.updatedAt = new Date().toISOString();
    this.emit();
    this.queue = this.queue.then(() => this.flush()).catch((e) => {
      this.lastError = e;
      console.warn('[meta] save failed', e);
      try { this.onError?.(e); } catch {}
      this.emit();
    });
    return this.queue;
  }

  mergeWith(remote) {
    const local = this.data;
    const out = normalizeMeta(remote);

    for (const [fileId, tags] of Object.entries(local.tags)) {
      const set = new Set(out.tags[fileId] || []);
      for (const t of tags) set.add(t);
      for (const t of this.removedTags.get(fileId) || []) set.delete(t);
      if (set.size) out.tags[fileId] = [...set]; else delete out.tags[fileId];
    }

    for (const [fileId, notes] of Object.entries(local.notes)) {
      const byId = new Map((out.notes[fileId] || []).map((n) => [n.id, n]));
      for (const n of notes) {
        const prev = byId.get(n.id);
        if (!prev) { byId.set(n.id, n); continue; }
        // 원격에 이미 있는 메모 — 답글은 id 기준 합집합으로 합친다 (통째로 덮어쓰면 방금 단 답글이 사라진다)
        const replies = mergeReplyList(fileId, n.id, prev.replies, n.replies, this.removedReplies);
        if (replies.length) prev.replies = replies; else delete prev.replies;
      }
      const merged = [...byId.values()]
        .filter((n) => !this.removedNotes.has(n.id))
        .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
      if (merged.length) out.notes[fileId] = merged; else delete out.notes[fileId];
    }

    for (const [email, p] of Object.entries(local.profiles || {})) {
      const prev = out.profiles[email];
      if (!prev || String(p.updatedAt || '').localeCompare(String(prev.updatedAt || '')) >= 0) {
        out.profiles[email] = p;
      }
    }

    for (const [fileId, v] of Object.entries(local.transcripts)) {
      const r = out.transcripts[fileId];
      if (!r || String(v.updatedAt) >= String(r.updatedAt)) out.transcripts[fileId] = v;
    }

    Object.assign(out.durations, local.durations);
    out.updatedAt = new Date().toISOString();
    return out;
  }

  async flush() {
    if (!this.drive.connected && !this.drive.token) return;
    let remote = emptyMeta();
    if (this.fileId) {
      try {
        remote = normalizeMeta(JSON.parse(await this.drive.getText(this.fileId)));
      } catch {
        remote = emptyMeta();
      }
    } else {
      const found = await this.drive.findChildByName(this.rootId, META_NAME);
      if (found) {
        this.fileId = found.id;
        try { remote = normalizeMeta(JSON.parse(await this.drive.getText(found.id))); } catch {}
      }
    }

    const merged = this.mergeWith(remote);
    this.data = merged;
    const text = JSON.stringify(merged, null, 1);

    if (this.fileId) {
      const r = await this.drive.updateJsonFile(this.fileId, text);
      this.modifiedTime = r.modifiedTime || '';
    } else {
      const r = await this.drive.createJsonFile(this.rootId, META_NAME, text);
      this.fileId = r.id;
      this.modifiedTime = r.modifiedTime || '';
    }
    this.emit();
  }

  /* convenience mutations */
  tagsOf(fileId) { return this.data.tags[fileId] || []; }

  async addTags(fileIds, tag) {
    const t = String(tag || '').trim();
    if (!t) return;
    return this.commit((d) => {
      for (const id of fileIds) {
        const set = new Set(d.tags[id] || []);
        set.add(t);
        d.tags[id] = [...set];
        this.removedTags.get(id)?.delete(t);
      }
    });
  }

  async removeTag(fileId, tag) {
    return this.commit((d) => {
      if (!d.tags[fileId]) return;
      d.tags[fileId] = d.tags[fileId].filter((x) => x !== tag);
      if (!d.tags[fileId].length) delete d.tags[fileId];
      if (!this.removedTags.has(fileId)) this.removedTags.set(fileId, new Set());
      this.removedTags.get(fileId).add(tag);
    });
  }

  profileOf(email) {
    const e = String(email || '').trim().toLowerCase();
    return e ? (this.data.profiles?.[e] || null) : null;
  }

  async setProfile(email, nickname) {
    const e = String(email || '').trim().toLowerCase();
    const nick = String(nickname || '').trim().slice(0, 20);
    if (!e || !nick) return null;
    const prof = { nickname: nick, updatedAt: new Date().toISOString() };
    await this.commit((d) => {
      if (!d.profiles) d.profiles = {};
      d.profiles[e] = prof;
    });
    return prof;
  }

  notesOf(fileId) { return (this.data.notes[fileId] || []).slice().sort((a, b) => (a.t ?? 0) - (b.t ?? 0)); }

  async addNote(fileId, { author, authorEmail = '', text, t, quote = '' }) {
    // 공용 메타에는 '나만 보기' 메모가 절대 들어가지 않는다 (그쪽은 PrivateNotes가 따로 보관)
    if (arguments[1] && arguments[1].isPrivate === true) return null;
    const q = String(quote || '').trim().slice(0, 140);
    const note = {
      id: 'n_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      author: String(author || '익명').slice(0, 30),
      authorEmail: String(authorEmail || '').trim().toLowerCase().slice(0, 120),
      text: String(text || '').slice(0, 500),
      t: Number.isFinite(t) ? Math.round(t * 10) / 10 : null,
      createdAt: new Date().toISOString(),
      ...(q ? { quote: q } : {}),
    };
    await this.commit((d) => {
      d.notes[fileId] = [...(d.notes[fileId] || []), note];
    });
    return note;
  }

  /** 메모는 쓴 사람만 지운다 — 구글 아이디(이메일) 우선, 없으면 닉네임으로 확인 */
  async removeNote(fileId, noteIdValue, { by = '', byEmail = '' } = {}) {
    const note = (this.data.notes[fileId] || []).find((n) => n.id === noteIdValue);
    if (!note) return false;
    const e = String(byEmail || '').trim().toLowerCase();
    const ownerOk = (e && note.authorEmail) ? (note.authorEmail.toLowerCase() === e) : (!by || note.author === by);
    if (!ownerOk) { const err = new Error('남이 남긴 메모는 지울 수 없어요'); err.code = 'not_owner'; throw err; }
    this.removedNotes.add(noteIdValue);
    await this.commit((d) => {
      d.notes[fileId] = (d.notes[fileId] || []).filter((n) => n.id !== noteIdValue);
      if (!d.notes[fileId].length) delete d.notes[fileId];
    });
    return true;
  }

  /** 메모에 답글 달기 — 답글에는 타임스탬프가 없다 */
  async addReply(fileId, noteIdValue, { author, authorEmail = '', text }) {
    const t = String(text || '').trim().slice(0, 500);
    if (!t) return null;
    const reply = {
      id: 'r_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      author: String(author || '익명').slice(0, 30),
      authorEmail: String(authorEmail || '').trim().toLowerCase().slice(0, 120),
      text: t,
      createdAt: new Date().toISOString(),
    };
    await this.commit((d) => {
      const note = (d.notes[fileId] || []).find((n) => n.id === noteIdValue);
      if (!note) return;
      note.replies = [...(Array.isArray(note.replies) ? note.replies : []), reply];
    });
    return reply;
  }

  /** 답글은 쓴 사람만 지운다 */
  async removeReply(fileId, noteIdValue, replyIdValue, { by = '', byEmail = '' } = {}) {
    const note = (this.data.notes[fileId] || []).find((n) => n.id === noteIdValue);
    const reply = (note?.replies || []).find((r) => r.id === replyIdValue);
    if (!note || !reply) return false;
    const e = String(byEmail || '').trim().toLowerCase();
    const ownerOk = (e && reply.authorEmail) ? (reply.authorEmail.toLowerCase() === e) : (!by || reply.author === by);
    if (!ownerOk) { const err = new Error('남이 남긴 답글은 지울 수 없어요'); err.code = 'not_owner'; throw err; }
    this.removedReplies.add(replyKey(fileId, noteIdValue, replyIdValue));
    await this.commit((d) => {
      const n = (d.notes[fileId] || []).find((x) => x.id === noteIdValue);
      if (!n) return;
      n.replies = (n.replies || []).filter((r) => r.id !== replyIdValue);
      if (!n.replies.length) delete n.replies;
    });
    return true;
  }

  async setDuration(fileId, seconds) {
    const v = Math.round(Number(seconds) || 0);
    if (!v) return;
    if (this.data.durations[fileId] === v) return;
    this.data.durations[fileId] = v;
    this.queue = this.queue.then(() => this.flush()).catch(() => {});
  }

  async setTranscript(fileId, { original, translated, author }) {
    return this.commit((d) => {
      d.transcripts[fileId] = {
        original: String(original || '').slice(0, 20000),
        translated: String(translated || '').slice(0, 20000),
        source: 'manual',
        author: String(author || '').slice(0, 30),
        updatedAt: new Date().toISOString(),
      };
    });
  }

  allNotes() {
    const rows = [];
    for (const [fileId, notes] of Object.entries(this.data.notes)) {
      for (const n of notes) rows.push({ ...n, fileId });
    }
    return rows.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }
}

/* ─────────────────────────── private notes (내 드라이브 전용) ─────────────────────────── */

export const PRIVATE_META_NAME = '_niji_voice_private.json';

function emptyPrivate() {
  return {
    version: 1, updatedAt: '', notes: {}, favorites: {}, favLivers: [], playlists: [],
    positions: {}, playHistory: {}, resumePlayback: true, personalAt: '',
  };
}

function normalizePrivate(raw) {
  const out = emptyPrivate();
  if (!raw || typeof raw !== 'object') return out;
  out.updatedAt = raw.updatedAt || '';
  out.personalAt = raw.personalAt || '';
  if (raw.favorites && typeof raw.favorites === 'object') {
    for (const [k, v] of Object.entries(raw.favorites)) if (v) out.favorites[String(k)] = true;
  }
  if (Array.isArray(raw.favLivers)) {
    out.favLivers = [...new Set(raw.favLivers.filter(Boolean).map(String))];
  }
  if (Array.isArray(raw.playlists)) {
    out.playlists = raw.playlists
      .filter((p) => p && typeof p === 'object' && p.id)
      .map((p) => ({
        id: String(p.id),
        name: String(p.name || '재생목록').slice(0, 40),
        fileIds: Array.isArray(p.fileIds) ? [...new Set(p.fileIds.filter(Boolean).map(String))] : [],
      }));
  }
  // 보이스별 이어 듣기 위치(초) — 0 이하·숫자가 아닌 값은 버린다
  if (raw.positions && typeof raw.positions === 'object') {
    for (const [k, v] of Object.entries(raw.positions)) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) out.positions[String(k)] = Math.round(n * 10) / 10;
    }
  }
  // 재생 기록 — 최근 들은 순·자주 들은 순 정렬에 쓴다
  if (raw.playHistory && typeof raw.playHistory === 'object') {
    for (const [k, v] of Object.entries(raw.playHistory)) {
      if (!v || typeof v !== 'object') continue;
      const count = Math.max(0, Math.floor(Number(v.count) || 0));
      const lastAt = Number(v.lastAt) || 0;
      if (count || lastAt) out.playHistory[String(k)] = { count, lastAt };
    }
  }
  if (raw.resumePlayback === false) out.resumePlayback = false;
  if (raw.notes && typeof raw.notes === 'object') {
    for (const [k, v] of Object.entries(raw.notes)) {
      if (!Array.isArray(v)) continue;
      out.notes[k] = v
        .filter((n) => n && typeof n.text === 'string' && n.text.trim())
        .map((n) => ({
          id: noteId(n),
          text: String(n.text).slice(0, 500),
          t: Number.isFinite(Number(n.t)) ? Number(n.t) : null,
          createdAt: n.createdAt || new Date().toISOString(),
          isPrivate: true,
        }));
    }
  }
  return out;
}

export class PrivateNotes {
  constructor(drive, getEmail = () => '') {
    this.drive = drive;
    this.getEmail = getEmail;
    this.fileId = null;
    this.removedIds = new Set();
    this.data = this.loadLocal();
    this._saving = null;
  }

  storageKey() {
    const e = String(this.getEmail?.() || '').trim().toLowerCase();
    return e ? `niji.privateNotes.${e}` : 'niji.privateNotes';
  }

  loadLocal() {
    try {
      const s = localStorage.getItem(this.storageKey()) || localStorage.getItem('niji.privateNotes');
      return s ? normalizePrivate(JSON.parse(s)) : emptyPrivate();
    } catch {
      return emptyPrivate();
    }
  }

  saveLocal() {
    try { localStorage.setItem(this.storageKey(), JSON.stringify(this.data)); } catch {}
  }

  async load() {
    const local = this.loadLocal();
    this.data = local;
    if (!this.drive.connected && !this.drive.token) return this.data;
    try {
      const found = await this.drive.findChildByName('root', PRIVATE_META_NAME);
      if (found) {
        this.fileId = found.id;
        const remote = normalizePrivate(JSON.parse(await this.drive.getText(found.id)));
        this.data = this.mergeWith(remote);
        this.saveLocal();
      }
    } catch {}
    return this.data;
  }

  mergeWith(remote) {
    const out = normalizePrivate(remote);
    // 즐겨찾기·재생목록은 구글 계정 기준 — 더 최근에 고친 쪽을 통째로 쓴다
    const mine = this.data.personalAt || '';
    if (mine && mine >= (out.personalAt || '')) {
      out.favorites = { ...this.data.favorites };
      out.favLivers = [...(this.data.favLivers || [])];
      out.playlists = this.data.playlists.map((p) => ({ id: p.id, name: p.name, fileIds: [...p.fileIds] }));
      out.positions = { ...(this.data.positions || {}) };
      out.playHistory = { ...(this.data.playHistory || {}) };
      out.resumePlayback = this.data.resumePlayback !== false;
      out.personalAt = mine;
    } else {
      this.data.favorites = { ...out.favorites };
      this.data.favLivers = [...(out.favLivers || [])];
      this.data.playlists = out.playlists.map((p) => ({ id: p.id, name: p.name, fileIds: [...p.fileIds] }));
      this.data.positions = { ...(out.positions || {}) };
      this.data.playHistory = { ...(out.playHistory || {}) };
      this.data.resumePlayback = out.resumePlayback !== false;
      this.data.personalAt = out.personalAt || '';
    }
    for (const [fileId, notes] of Object.entries(this.data.notes)) {
      const byId = new Map((out.notes[fileId] || []).map((n) => [n.id, n]));
      for (const n of notes) if (!byId.has(n.id)) byId.set(n.id, n);
      const merged = [...byId.values()]
        .filter((n) => !this.removedIds.has(n.id))
        .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
      if (merged.length) out.notes[fileId] = merged; else delete out.notes[fileId];
    }
    out.updatedAt = new Date().toISOString();
    return out;
  }

  async flush() {
    if (!this.drive.connected && !this.drive.token) return;
    let remote = emptyPrivate();
    if (this.fileId) {
      try { remote = normalizePrivate(JSON.parse(await this.drive.getText(this.fileId))); } catch {}
    } else {
      const found = await this.drive.findChildByName('root', PRIVATE_META_NAME);
      if (found) {
        this.fileId = found.id;
        try { remote = normalizePrivate(JSON.parse(await this.drive.getText(found.id))); } catch {}
      }
    }
    const merged = this.mergeWith(remote);
    this.data = merged;
    this.saveLocal();
    const text = JSON.stringify(merged, null, 1);
    if (this.fileId) await this.drive.updateJsonFile(this.fileId, text);
    else {
      const r = await this.drive.createJsonFile('root', PRIVATE_META_NAME, text);
      this.fileId = r.id;
    }
  }

  async commit(mutator) {
    mutator(this.data);
    this.data.updatedAt = new Date().toISOString();
    this.saveLocal();
    if (!this.drive.connected && !this.drive.token) return;
    const prev = this._saving || Promise.resolve();
    this._saving = prev.then(() => this.flush()).catch(() => {});
    return this._saving;
  }

  /** 이 계정의 즐겨찾기·재생목록·이어 듣기 위치·재생 기록 (드라이브 개인 파일에 함께 보관) */
  personalOf() {
    return {
      favorites: { ...(this.data.favorites || {}) },
      favLivers: [...(this.data.favLivers || [])],
      playlists: (this.data.playlists || []).map((p) => ({ ...p, fileIds: [...p.fileIds] })),
      positions: { ...(this.data.positions || {}) },
      playHistory: { ...(this.data.playHistory || {}) },
      resumePlayback: this.data.resumePlayback !== false,
      personalAt: this.data.personalAt || '',
    };
  }

  setPersonal({ favorites, favLivers, playlists, positions, playHistory, resumePlayback } = {}) {
    const favs = {};
    for (const [k, v] of Object.entries(favorites || {})) if (v) favs[String(k)] = true;
    const livers = [...new Set((favLivers || []).filter(Boolean).map(String))];
    const lists = (playlists || []).map((p) => ({
      id: String(p.id),
      name: String(p.name || '재생목록').slice(0, 40),
      fileIds: [...new Set((p.fileIds || []).filter(Boolean).map(String))],
    }));
    const pos = {};
    for (const [k, v] of Object.entries(positions || {})) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) pos[String(k)] = Math.round(n * 10) / 10;
    }
    const hist = {};
    for (const [k, v] of Object.entries(playHistory || {})) {
      if (!v || typeof v !== 'object') continue;
      const count = Math.max(0, Math.floor(Number(v.count) || 0));
      const lastAt = Number(v.lastAt) || 0;
      if (count || lastAt) hist[String(k)] = { count, lastAt };
    }
    return this.commit((d) => {
      d.favorites = favs;
      d.favLivers = livers;
      d.playlists = lists;
      d.positions = pos;
      d.playHistory = hist;
      d.resumePlayback = resumePlayback !== false;
      d.personalAt = new Date().toISOString();
    });
  }

  notesOf(fileId) {
    // 한 파일의 '나만 보기' 메모만 골라 읽을 수 있도록 fileId를 항목에도 붙여 돌려준다
    return (this.data.notes[fileId] || [])
      .map((n) => ({ ...n, fileId, isPrivate: true }))
      .sort((a, b) => (a.t ?? 0) - (b.t ?? 0));
  }

  allNotes() {
    const rows = [];
    for (const [fileId, notes] of Object.entries(this.data.notes)) {
      for (const n of notes) rows.push({ ...n, fileId, isPrivate: true });
    }
    return rows.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  async addNote(fileId, { text, t, quote = '' }) {
    const q = String(quote || '').trim().slice(0, 140);
    const note = {
      id: 'pn_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      text: String(text || '').slice(0, 500),
      t: Number.isFinite(t) ? Math.round(t * 10) / 10 : null,
      createdAt: new Date().toISOString(),
      isPrivate: true,
      ...(q ? { quote: q } : {}),
    };
    await this.commit((d) => {
      d.notes[fileId] = [...(d.notes[fileId] || []), note];
    });
    return note;
  }

  async removeNote(fileId, noteIdValue) {
    const list = this.data.notes[fileId] || [];
    if (!list.some((n) => n.id === noteIdValue)) return false;
    this.removedIds.add(noteIdValue);
    await this.commit((d) => {
      d.notes[fileId] = (d.notes[fileId] || []).filter((n) => n.id !== noteIdValue);
      if (!d.notes[fileId].length) delete d.notes[fileId];
    });
    return true;
  }
}
