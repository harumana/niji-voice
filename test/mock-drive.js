/* eslint-disable */
/**
 * 테스트용 가짜 Google Drive — 새로고침 경로를 실제 앱 코드(js/app.js)로 돌려 보기 위한 것.
 * index.html과 같은 폴더 구조를 흉내 내는 test/index.html에서 app.js보다 먼저 실행된다.
 *
 * 시나리오(주소의 ?scenario=):
 *   full      — 새 폴더 4개 + 새 파일 10개가 changes.list에 모두 나온다 (정상 피드)
 *   filesonly — 새 파일 10개만 changes.list에 나오고, 폴더 변경은 이미 소진된 상태
 *   none      — changes.list가 비어 있다 (피드가 놓친 상태 = 실제 버그 상황)
 */
(function () {
  const API = 'https://www.googleapis.com/drive/v3';
  const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
  const DRIVE = 'MOCK_SHARED_DRIVE_ID';
  const ROOT = 'MOCK_ROOT_FOLDER_ID';   // 실제 폴더 id는 커밋하지 않는다
  const NOW = Date.now();
  const iso = (msAgo) => new Date(NOW - msAgo).toISOString();

  const F = 'application/vnd.google-apps.folder';
  const A = 'audio/mpeg';

  const folders = [
    { id: ROOT, name: 'NIJI VOICE', parentId: null },
    { id: 'F_HARU', name: '甲斐田晴(카이다 하루)', parentId: ROOT, modified: iso(90 * 864e5) },
    { id: 'F_MANA', name: '緋八マナ(히바치 마나)', parentId: ROOT, modified: iso(90 * 864e5) },
    { id: 'F_HARU_25', name: '2025_ウィンターデート2025ボイス', parentId: 'F_HARU', modified: iso(30 * 864e5) },
    { id: 'F_MANA_25', name: '2025_ウィンターデート2025ボイス', parentId: 'F_MANA', modified: iso(30 * 864e5) },
  ];

  // 새로 올라온 폴더 4개 (12/14 01:48 KST 업로드분을 흉내 낸다)
  const NEW_FOLDERS = [
    { id: 'N_HARU_CHOK', name: '2026_ちょっかいボイス', parentId: 'F_HARU' },
    { id: 'N_HARU_WIN', name: '2026_ウィンターデート2026ボイス', parentId: 'F_HARU' },
    { id: 'N_MANA_CHOK', name: '2026_ちょっかいボイス', parentId: 'F_MANA' },
    { id: 'N_MANA_WIN', name: '2026_ウィンターデート2026ボイス', parentId: 'F_MANA' },
  ];

  // modifiedTime은 새로고침해도 같아야 재생 캐시(playCache)가 유효한 파일로 인식한다 — 고정값으로 둔다
  const OLD_MOD = '2026-11-28T07:00:00.000Z';
  const oldFiles = [
    { id: 'O1', name: '甲斐田晴_ウィンターデート2025ボイス.mp3', parentId: 'F_HARU_25', modified: OLD_MOD },
    { id: 'O2', name: 'EX_甲斐田晴_ウィンターデート2025ボイス.mp3', parentId: 'F_HARU_25', modified: OLD_MOD },
    { id: 'O3', name: '緋八マナ_ウィンターデート2025ボイス.mp3', parentId: 'F_MANA_25', modified: OLD_MOD },
    { id: 'O4', name: 'EX_緋八マナ_ウィンターデート2025ボイス.mp3', parentId: 'F_MANA_25', modified: OLD_MOD },
  ];

  const NEW_FILES = [
    { id: 'NF1', name: '甲斐田晴_ちょっかいボイス.mp3', parentId: 'N_HARU_CHOK' },
    { id: 'NF2', name: 'EX_甲斐田晴_ちょっかいボイス.mp3', parentId: 'N_HARU_CHOK' },
    { id: 'NF3', name: 'EX Another_甲斐田晴_ちょっかいボイス.mp3', parentId: 'N_HARU_CHOK' },
    { id: 'NF4', name: '甲斐田晴_ウィンターデート2026ボイス.mp3', parentId: 'N_HARU_WIN' },
    { id: 'NF5', name: 'EX_甲斐田晴_ウィンターデート2026ボイス.mp3', parentId: 'N_HARU_WIN' },
    { id: 'NF6', name: '緋八マナ_ちょっかいボイス.mp3', parentId: 'N_MANA_CHOK' },
    { id: 'NF7', name: 'EX_緋八マナ_ちょっかいボイス.mp3', parentId: 'N_MANA_CHOK' },
    { id: 'NF8', name: 'EX Another_緋八マナ_ちょっかいボイス.mp3', parentId: 'N_MANA_CHOK' },
    { id: 'NF9', name: '緋八マナ_ウィンターデート2026ボイス.mp3', parentId: 'N_MANA_WIN' },
    { id: 'NF10', name: 'EX_緋八マナ_ウィンターデート2026ボイス.mp3', parentId: 'N_MANA_WIN' },
  ];

  const params = new URLSearchParams(location.search);
  const scenario = params.get('scenario') || 'full';
  const indexMode = params.get('index') || 'stale';   // stale: 앱이 마지막으로 쓴 목차(새 항목 없음)

  const state = {
    folders: folders.slice(),
    files: [],
    indexMode,
    scenario,
    tokens: 1,
    calls: [],
  };

  function mkFile(spec) {
    if (spec.parents) return spec;   // 이미 변환된 항목
    let size = '1234567';
    const custom = window.__mockMedia && window.__mockMedia[spec.id];
    if (custom && custom.b64) {
      try { size = String(atob(custom.b64).length); } catch {}
    }
    return {
      id: spec.id,
      name: spec.name,
      mimeType: A,
      size,
      createdTime: spec.created || iso(20 * 864e5),
      modifiedTime: spec.modified || spec.created || iso(20 * 864e5),
      parents: [spec.parentId],
      driveId: DRIVE,
      thumbnailLink: null,
    };
  }
  function mkFolder(spec) {
    if (spec.parents) return spec;   // 이미 변환된 항목
    return {
      id: spec.id,
      name: spec.name,
      mimeType: F,
      createdTime: spec.created || iso(90 * 864e5),
      modifiedTime: spec.modified || spec.created || iso(90 * 864e5),
      parents: spec.parentId ? [spec.parentId] : [],
      driveId: DRIVE,
    };
  }

  state.files = oldFiles.map(mkFile);
  // 새 항목은 '드라이브에는 있지만 앱 목록에는 없는' 상태로 둔다
  const newFiles = NEW_FILES.map((f) => mkFile({ ...f, created: '2026-12-13T16:49:00.000Z', modified: '2026-12-13T16:49:00.000Z' }));
  const newFolders = NEW_FOLDERS.map((f) => mkFolder({ ...f, created: '2026-12-13T16:48:25.000Z', modified: '2026-12-13T16:48:25.000Z' }));

  const allFolders = () => state.folders.concat(newFolders);
  const allFiles = () => state.files.concat(newFiles);

  const INDEX_ID = 'IDX';
  const META_ID = 'META';

  function indexItems(withNew) {
    const rows = (withNew ? newFiles : []).concat(state.files).map((f) => ({
      fileId: f.id,
      name: f.name,
      path: '',
      album: '',
      track: '',
      unit: '',
      livers: [],
      tags: { TPE1: false, TPE2: false, TALB: false },
      missing: [],
      basis: 'none',
    }));
    return { version: 1, updatedAt: iso(3600e3), counts: { files: rows.length, folders: allFolders().length, units: [], missingTags: 0 }, items: rows };
  }

  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  function pngBlob() {
    const bin = atob(PNG);
    const buf = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) buf[i] = bin.charCodeAt(i);
    return new Blob([buf], { type: 'image/png' });
  }

  function json(obj, status = 200) {
    return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });
  }

  function metaOf(id) {
    if (id === INDEX_ID) return { id, name: '_niji_voice_index.json', mimeType: 'application/json', modifiedTime: iso(3600e3), size: '1000', parents: [ROOT], driveId: DRIVE };
    if (id === META_ID) return { id, name: '_niji_voice_meta.json', mimeType: 'application/json', modifiedTime: iso(7200e3), size: '10', parents: [ROOT], driveId: DRIVE };
    const f = allFiles().find((x) => x.id === id);
    if (f) return f;
    const d = allFolders().find((x) => x.id === id);
    if (d) return mkFolder(d);
    return null;
  }

  function listChildren(parentId, nameEq) {
    const out = [];
    for (const d of allFolders()) {
      if (String(d.parentId) !== String(parentId)) continue;
      if (nameEq && d.name !== nameEq) continue;
      out.push(mkFolder(d));
    }
    for (const f of allFiles()) {
      if (String(f.parentId) !== String(parentId)) continue;
      if (nameEq && f.name !== nameEq) continue;
      out.push(f);
    }
    if (String(parentId) === ROOT) {
      if (!nameEq) {
        out.push({ id: INDEX_ID, name: '_niji_voice_index.json', mimeType: 'application/json', modifiedTime: iso(3600e3), size: '1000', parents: [ROOT], driveId: DRIVE });
        out.push({ id: META_ID, name: '_niji_voice_meta.json', mimeType: 'application/json', modifiedTime: iso(7200e3), size: '10', parents: [ROOT], driveId: DRIVE });
      } else if (nameEq === '_niji_voice_index.json') {
        out.push({ id: INDEX_ID, name: nameEq, mimeType: 'application/json', modifiedTime: iso(3600e3), size: '1000', parents: [ROOT], driveId: DRIVE });
      } else if (nameEq === '_niji_voice_meta.json') {
        out.push({ id: META_ID, name: nameEq, mimeType: 'application/json', modifiedTime: iso(7200e3), size: '10', parents: [ROOT], driveId: DRIVE });
      }
    }
    return out;
  }

  function changesForScenario() {
    const chg = (file) => ({ fileId: file.id, file, changeType: 'file', time: file.modifiedTime });
    if (state.scenario === 'none') return [];
    if (state.scenario === 'filesonly') return newFiles.map(chg);
    return newFolders.map(chg).concat(newFiles.map(chg));
  }

  function responseFor(url, opts) {
    const u = new URL(url);
    const p = u.pathname;
    const q = u.searchParams;

    if (u.hostname === 'accounts.google.com') return json({});

    if (p === '/drive/v3/about') {
      return json({ user: { emailAddress: 'tester@gmail.com', displayName: '테스터' } });
    }
    if (p === '/drive/v3/changes/startPageToken') {
      state.tokens += 1;
      return json({ startPageToken: 'T' + state.tokens });
    }
    if (p === '/drive/v3/changes') {
      const changes = changesForScenario();
      state.tokens += 1;
      return json({ changes, newStartPageToken: 'T' + state.tokens });
    }
    if (p === '/drive/v3/drives') return json({ drives: [{ id: DRIVE, name: 'NIJISANJI' }] });

    if (p === '/drive/v3/files') {
      const query = q.get('q') || '';
      const mParent = query.match(/'([^']+)' in parents/);
      const mName = query.match(/name\s*=\s*'([^']*)'/);
      const mSince = query.match(/modifiedTime\s*>\s*'([^']+)'/);
      if (mParent) {
        return json({ files: listChildren(mParent[1], mName ? mName[1] : '') });
      }
      if (mSince) {
        const since = Date.parse(mSince[1]);
        const out = [];
        for (const d of allFolders()) {
          if (d.id === ROOT) continue;
          if (Date.parse(mkFolder(d).modifiedTime) > since) out.push(mkFolder(d));
        }
        for (const f of allFiles()) if (Date.parse(f.modifiedTime) > since) out.push(f);
        return json({ files: out });
      }
      if (mName) {
        return json({ files: allFolders().filter((d) => d.name === mName[1]).map(mkFolder) });
      }
      return json({ files: [] });
    }

    const mFile = p.match(/^\/drive\/v3\/files\/([^/]+)$/);
    if (mFile) {
      const id = decodeURIComponent(mFile[1]);
      const alt = q.get('alt');
      if (id === INDEX_ID) {
        const withNew = state.indexMode === 'fresh';
        return new Response(JSON.stringify(indexItems(withNew)), { headers: { 'Content-Type': 'application/json' } });
      }
      if (id === META_ID) {
        return new Response(JSON.stringify({ version: 1, updatedAt: iso(7200e3), tags: {}, notes: {}, durations: {}, transcripts: {}, profiles: {} }), { headers: { 'Content-Type': 'application/json' } });
      }
      const meta = metaOf(id);
      if (!meta) return json({ error: { message: 'File not found: ' + id } }, 404);
      if (alt === 'media') {
        if (String(meta.mimeType || '').startsWith('image/')) {
          return new Response(pngBlob(), { headers: { 'Content-Type': 'image/png' } });
        }
        // 테스트가 심은 재생용 음원 (window.__mockMedia[id] = { b64, delayMs }) — 실제로 재생되는 mp3
        const custom = window.__mockMedia && window.__mockMedia[id];
        if (custom && custom.b64) {
          const bin = atob(custom.b64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
          return new Response(bytes, { status: 200, headers: { 'Content-Type': 'audio/mpeg', 'Content-Length': String(bytes.length) } });
        }
        // mp3 범위 요청 — ID3 태그 없는 빈 머리
        return new Response(new Uint8Array(16), { headers: { 'Content-Type': 'audio/mpeg' } });
      }
      return json(meta);
    }

    if (p.startsWith('/upload/drive/v3/files')) {
      state.tokens += 1;
      return json({ id: 'UP' + state.tokens, name: 'x', modifiedTime: new Date().toISOString() });
    }
    return json({ error: { message: 'mock: no route ' + p } }, 404);
  }

  /* 재생용 음원 전체 다운로드에만 지연을 준다 (ID3 머리 읽기 Range 요청은 바로 응답) */
  function mediaDelayOf(url, opts) {
    if (!/alt=media/.test(url)) return 0;
    const m = url.match(/\/drive\/v3\/files\/([^/?]+)/);
    if (!m) return 0;
    const id = decodeURIComponent(m[1]);
    const custom = window.__mockMedia && window.__mockMedia[id];
    if (!custom || !custom.delayMs) return 0;
    try {
      const h = new Headers((opts && opts.headers) || {});
      if (h.get('Range')) return 0;
    } catch {}
    return custom.delayMs;
  }

  const realFetch = window.fetch.bind(window);
  window.fetch = function (input, opts) {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    if (/googleapis\.com|accounts\.google\.com/.test(url)) {
      state.calls.push(url);
      if (window.__mockLogEvery && state.calls.length % window.__mockLogEvery === 0) {
        try { console.log('FETCH#' + state.calls.length + ' ' + url.slice(20, 150)); } catch {}
      }
      const delay = mediaDelayOf(url, opts);
      if (delay > 0) {
        const signal = opts && opts.signal;
        return new Promise((resolve, reject) => {
          if (signal && signal.aborted) { reject(new DOMException('The operation was aborted.', 'AbortError')); return; }
          let timer = 0;
          const onAbort = () => { clearTimeout(timer); reject(new DOMException('The operation was aborted.', 'AbortError')); };
          if (signal) signal.addEventListener('abort', onAbort, { once: true });
          timer = setTimeout(() => {
            if (signal) signal.removeEventListener('abort', onAbort);
            try { resolve(responseFor(url, opts)); } catch (e) { reject(e); }
          }, delay);
        });
      }
      if (url.startsWith('https://www.googleapis.com/upload') || url.includes('/upload/drive')) return Promise.resolve(responseFor(url, opts));
      return Promise.resolve(responseFor(url, opts));
    }
    return realFetch(input, opts);
  };

  /* 서비스워커는 테스트에서 등록하지 않는다 — 등록되면 controllerchange로 페이지가 새로고침돼 측정이 끊긴다 */
  try {
    if (navigator.serviceWorker) {
      navigator.serviceWorker.register = () => Promise.resolve({ update: () => Promise.resolve(), scope: '/' });
    }
  } catch {}

  /* ── 앱이 부르는 구글 로그인 스텁 ── */
  window.google = {
    accounts: {
      oauth2: {
        initTokenClient: () => ({ requestAccessToken: () => {}, callback: null, error_callback: null }),
        revoke: () => {},
      },
    },
  };

  /* ── 초기 상태 심기 (app.js 모듈이 실행되기 전) ── */
  const cachedTree = {
    savedAt: NOW - 6 * 3600e3,
    v: 5,
    root: { id: ROOT, name: 'NIJI VOICE', parentId: null, driveId: DRIVE },
    folders: folders.filter((f) => f.id !== ROOT).map((f) => ({ id: f.id, name: f.name, parentId: f.parentId, driveId: DRIVE })),
    files: state.files.map((f) => ({
      id: f.id, name: f.name, size: f.size, createdTime: f.createdTime, modifiedTime: f.modifiedTime,
      parentId: f.parentId, driveId: DRIVE, folderCover: null, folderCoverId: null,
    })),
  };

  localStorage.clear();
  localStorage.setItem('niji.settings', JSON.stringify({ clientId: 'test-client', rootId: ROOT }));
  localStorage.setItem('niji.token', JSON.stringify({ token: 'fake-token', expiresAt: NOW + 3600e3, hint: 'tester@gmail.com', displayName: '테스터' }));
  localStorage.setItem('niji.tree.' + ROOT, JSON.stringify(cachedTree));
  localStorage.setItem('niji.personal', JSON.stringify({ nickname: '테스터', lastEmail: 'tester@gmail.com', fileSort: 'recent' }));
  localStorage.setItem('niji.changeToken.' + ROOT, JSON.stringify({ token: 'T1', driveId: DRIVE, savedAt: Date.parse('2026-12-13T16:00:00.000Z') }));

  window.__mock = { ROOT, DRIVE, state, newFiles, newFolders, indexItems, allFiles, allFolders };
})();
