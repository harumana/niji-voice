#!/usr/bin/env python3
"""v215 실측 테스트 — 별 정렬 · 잠금화면 커버 · 곡 전환 시 커버 갱신/초기화.

실제 앱 코드(js/app.js + js/player.js + js/drive.js + css/app.css)를 가짜 드라이브(test/mock-drive.js)와
함께 모바일 뷰포트(390x844)에서 돌린다. 재생용 음원은 ffmpeg로 만든 짧은 mp3 톤을 window.__mockMedia로 심고,
커버가 든 parsed 레코드는 IndexedDB('niji-voice' > parsed)에 직접 넣어 실제 hydrate 경로를 태운다.

  ① 폴더 커버가 늦게 도착
     - 커버 없는 곡(V219)을 틀면 처음엔 잠금화면 artwork 없음·미니플레이어 기본 아이콘
     - 폴더 커버(드라이브 이미지)가 도착하면 미니플레이어·MediaMetadata.artwork·목록 카드가 바로 갱신된다
  ② 별 수직 정렬
     - 제목 '甘えんぼボイス (EX)'·트랙 배지 'No.02'·노란 별(.np-fav.is-on)이 한 줄에 뜬다
     - 별 아이콘(svg) 중심과 제목·트랙 배지 중심의 세로 차이가 1px 이내
     - 재생 화면 스크린샷을 downloads/niji-voice-v215-star-verify.png 에 저장
  ③ 잠금화면 커버 (MediaMetadata artwork)
     - MP3 태그 커버가 있는 곡: 목록 카드에도 커버가 뜨고(회색 마이크로 내려가지 않음)
     - artwork에 blob:가 아니라 data:image/... 주소가 실린다. blob: 원본은 512px data: URL로 올라간다
     - 다음 곡으로 넘어가면 새 메타데이터·새 아트워크로 갈아 끼우고 이전 곡 커버가 남지 않는다
     - 커버 없는 곡은 artwork: undefined(빈 배열)로 새 MediaMetadata를 건다
  ④ 곡 전환 중 이전 커버 잔류 방지
     - 다음 곡을 받는 동안 미니플레이어는 이전 곡 <img>를 비우고 기본 아이콘, 잠금화면도 새 곡(커버 없음)
  ⑤ updateParsed
     - 재생 뒤에 태그·커버가 늦게 도착하면 잠금화면 메타데이터를 다시 채운다
     - blob:만 있는 커버는 data: 썸네일로 대신 넘긴다

이 환경의 chromium-headless-shell은 libnspr4 등이 /workspace/.local/chromelibs에 있어
LD_LIBRARY_PATH=/workspace/.local/chromelibs/usr/lib/x86_64-linux-gnu 로 실행해야 한다.
"""
import base64
import json
import os
import pathlib
import re
import subprocess
import sys
import tempfile
import threading
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler

from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(os.environ.get('NIJI_ROOT') or pathlib.Path(__file__).resolve().parent.parent).resolve()
WORKSPACE = ROOT.parents[1]
PORT = int(os.environ.get('NIJI_PORT') or 8796)
SCREENSHOT = WORKSPACE / 'downloads' / 'niji-voice-v215-star-verify.png'

MEDIA = {'V215': {'hz': 440, 'sec': 10}, 'V216': {'hz': 660, 'sec': 10}, 'V217': {'hz': 880, 'sec': 10}, 'V219': {'hz': 520, 'sec': 10}}
FOLDER_COVER_DELAY_MS = 6000


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(ROOT), **kw)

    def log_message(self, *a):
        pass


def serve():
    httpd = ThreadingHTTPServer(('127.0.0.1', PORT), Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


def build_media_b64():
    out = {}
    with tempfile.TemporaryDirectory() as td:
        for fid, spec in MEDIA.items():
            path = pathlib.Path(td) / f'{fid}.mp3'
            subprocess.run([
                'ffmpeg', '-y', '-loglevel', 'error',
                '-f', 'lavfi', '-i', f"sine=frequency={spec['hz']}:duration={spec['sec']}",
                '-c:a', 'libmp3lame', '-b:a', '24k', '-ar', '22050', '-ac', '1', str(path),
            ], check=True)
            out[fid] = {'b64': base64.b64encode(path.read_bytes()).decode('ascii'), 'delayMs': 0}
    # 폴더 커버 그림(드라이브 이미지) — 늦게 도착하는 커버 시험용
    out['COVER_MANA'] = {'b64': None, 'delayMs': FOLDER_COVER_DELAY_MS}
    return out


SEED = r"""
(() => {
  if (!location.search.includes('v215seed=1')) return;
  const ROOT = window.__mock.ROOT;
  const NOW = Date.now();
  const MOD = '2026-12-01T00:00:00.000Z';
  localStorage.setItem('niji.token', JSON.stringify({ token: 'fake-token', expiresAt: NOW + 3600e3, hint: 'tester@gmail.com', displayName: '테스터' }));
  localStorage.setItem('niji.personal', JSON.stringify({ nickname: '테스터', lastEmail: 'tester@gmail.com', fileSort: 'recent', favorites: { V215: true } }));

  const treeKey = 'niji.tree.' + ROOT;
  const tree = JSON.parse(localStorage.getItem(treeKey));
  // 목록 캐시의 기존 파일에 부모 폴더를 채운다(실제 앱 캐시에는 parentId가 있다)
  for (const f of tree.files) {
    const src = window.__mock.state.files.find((x) => x.id === f.id);
    if (src && src.parents && src.parents[0]) f.parentId = src.parents[0];
  }

  const addFolder = (id, name, parentId) => {
    window.__mock.state.folders.push({ id, name, parentId, driveId: window.__mock.DRIVE });
    tree.folders.push({ id, name, parentId, driveId: window.__mock.DRIVE });
  };
  addFolder('F_TAIGA', '神永タイガ(카미나가 타이가)', ROOT);
  addFolder('F_TAIGA_CHOK', '2026_ちょっかいボイス', 'F_TAIGA');
  addFolder('F_TAIGA_NONE', '2026_커버없음', 'F_TAIGA');

  const extra = [
    { id: 'V215', name: '02 甘えんぼボイス.mp3', parentId: 'F_TAIGA_CHOK' },
    { id: 'V216', name: '03 つぎの曲.mp3', parentId: 'F_TAIGA_CHOK' },
    { id: 'V217', name: '04 カバーなし.mp3', parentId: 'F_TAIGA_NONE' },
    { id: 'V219', name: '05 폴더커버 곡.mp3', parentId: 'F_MANA_25' },
  ];
  for (const e of extra) {
    window.__mock.state.files.push({
      id: e.id, name: e.name, mimeType: 'audio/mpeg', size: '12345',
      createdTime: MOD, modifiedTime: MOD, parentId: e.parentId, parents: [e.parentId],
      driveId: window.__mock.DRIVE, thumbnailLink: null,
    });
    tree.files.push({
      id: e.id, name: e.name, size: 12345, createdTime: MOD, modifiedTime: MOD,
      parentId: e.parentId, driveId: window.__mock.DRIVE, folderCover: null, folderCoverId: null,
    });
  }
  // F_MANA_25 폴더의 대표 커버 이미지(cover.png 역할)
  window.__mock.state.files.push({
    id: 'COVER_MANA', name: 'cover.png', mimeType: 'image/png', size: '1234',
    createdTime: MOD, modifiedTime: MOD, parentId: 'F_MANA_25', parents: ['F_MANA_25'],
    driveId: window.__mock.DRIVE, thumbnailLink: null,
  });
  localStorage.setItem(treeKey, JSON.stringify(tree));
})();
"""

# parsed 레코드를 IndexedDB에 심는다 — canvas로 만든 진짜 JPEG 커버(600x600 → 썸네일 280px data URL)
SEED_PARSED_JS = """async () => {
  const makeCover = async (seed) => {
    const c = document.createElement('canvas');
    c.width = 600; c.height = 600;
    const ctx = c.getContext('2d');
    const g = ctx.createLinearGradient(0, 0, 600, 600);
    if (seed === 1) { g.addColorStop(0, '#f6d365'); g.addColorStop(0.5, '#fda085'); g.addColorStop(1, '#7c5cff'); }
    else { g.addColorStop(0, '#43cea2'); g.addColorStop(0.5, '#185a9d'); g.addColorStop(1, '#f472b6'); }
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 600, 600);
    for (let i = 0; i < 40; i += 1) {
      ctx.fillStyle = `hsla(${(i * 37 + seed * 90) % 360}, 90%, 70%, .35)`;
      ctx.beginPath();
      ctx.arc((i * 97 + seed * 53) % 600, (i * 61 + seed * 29) % 600, 18 + (i % 7) * 9, 0, Math.PI * 2);
      ctx.fill();
    }
    const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.9));
    const t = document.createElement('canvas');
    t.width = 280; t.height = 280;
    t.getContext('2d').drawImage(c, 0, 0, 280, 280);
    return { blob, thumb: t.toDataURL('image/jpeg', 0.8) };
  };
  const cov1 = await makeCover(1);
  const cov2 = await makeCover(2);
  const recs = [
    { fileId: 'V215', title: '甘えんぼボイス (EX)', artist: '神永タイガ', albumArtist: '', album: '', year: '',
      lyrics: [], plainLyrics: '', coverBlob: cov1.blob, coverThumb: cov1.thumb, coverType: 'image/jpeg', tagSize: 100, parsedAt: Date.now() },
    { fileId: 'V216', title: 'つぎの曲 (EX)', artist: '神永タイガ', albumArtist: '', album: '', year: '',
      lyrics: [], plainLyrics: '', coverBlob: cov2.blob, coverThumb: cov2.thumb, coverType: 'image/jpeg', tagSize: 100, parsedAt: Date.now() },
    { fileId: 'V217', title: 'カバーなし', artist: '神永タイガ', albumArtist: '', album: '', year: '',
      lyrics: [], plainLyrics: '', coverBlob: null, coverThumb: null, coverType: 'image/jpeg', tagSize: 100, parsedAt: Date.now() },
    { fileId: 'V219', title: '폴더커버 곡', artist: '緋八マナ', albumArtist: '', album: '', year: '',
      lyrics: [], plainLyrics: '', coverBlob: null, coverThumb: null, coverType: 'image/jpeg', tagSize: 100, parsedAt: Date.now() },
  ];
  await new Promise((resolve, reject) => {
    const req = indexedDB.open('niji-voice', 3);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const s of ['audio', 'parsed', 'covers', 'playCache']) if (!db.objectStoreNames.contains(s)) db.createObjectStore(s);
    };
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const t = db.transaction('parsed', 'readwrite');
      const os = t.objectStore('parsed');
      for (const r of recs) os.put(r, r.fileId);
      t.oncomplete = () => resolve(true);
      t.onerror = () => reject(t.error);
    };
  });
  return recs.map((r) => ({ id: r.fileId, blob: r.coverBlob ? r.coverBlob.size : 0, thumb: r.coverThumb ? r.coverThumb.length : 0 }));
}"""

META_JS = """() => {
  const m = navigator.mediaSession && navigator.mediaSession.metadata;
  if (!m) return null;
  return {
    title: m.title, artist: m.artist, album: m.album,
    artwork: (m.artwork || []).map((a) => ({ src: a.src, type: a.type || '', sizes: a.sizes || '', len: (a.src || '').length })),
  };
}"""

NATURAL_W_JS = """(src) => new Promise((resolve) => {
  const i = new Image();
  i.onload = () => resolve({ w: i.naturalWidth, h: i.naturalHeight, ok: true });
  i.onerror = () => resolve({ w: 0, h: 0, ok: false });
  i.src = src;
})"""

MINI_JS = """() => {
  const el = document.querySelector('#pThumb');
  const img = el ? el.querySelector('img') : null;
  return {
    html: el ? el.innerHTML.slice(0, 120) : '',
    hasImg: !!img,
    src: img ? img.getAttribute('src') : '',
    hasMic: !!(el && el.querySelector('svg use')),
    title: (document.querySelector('#pTitle') || {}).textContent || '',
  };
}"""

CARD_COVER_JS = """(id) => {
  const card = document.querySelector('#listArea .card[data-id="' + id + '"]');
  if (!card) return null;
  const cov = card.querySelector('.cov');
  const img = cov ? cov.querySelector('img') : null;
  return { hasImg: !!img, src: img ? img.getAttribute('src').slice(0, 48) : '', html: cov ? cov.innerHTML.slice(0, 60) : '' };
}"""

MEASURE_JS = """() => {
  const box = (el) => {
    if (!el) return null;
    const b = el.getBoundingClientRect();
    return { x: b.x, y: b.y, w: b.width, h: b.height, cx: b.x + b.width / 2, cy: b.y + b.height / 2, top: b.top, bottom: b.bottom };
  };
  const row = document.querySelector('.np-title-row');
  const fav = document.querySelector('#npFav');
  const ico = fav && fav.querySelector('svg') ? fav.querySelector('svg') : null;
  const title = document.querySelector('#npTitle');
  const trk = document.querySelector('#npTrk');
  const sheet = document.querySelector('#sheet');
  return {
    sheetOpen: !!(sheet && sheet.offsetParent !== null),
    row: box(row), fav: box(fav), ico: box(ico), title: box(title), trk: box(trk),
    titleText: title ? title.textContent : '',
    trkText: trk ? trk.textContent : '',
    favOn: !!(fav && fav.classList.contains('is-on')),
    favColor: fav ? getComputedStyle(fav).color : '',
  };
}"""


class Run:
    def __init__(self):
        self.checks = []

    def check(self, name, ok, detail=None):
        self.checks.append({'check': name, 'ok': bool(ok), 'detail': detail})
        print(('  PASS ' if ok else '  FAIL ') + name + ('' if detail is None else f'  {json.dumps(detail, ensure_ascii=False)}'), flush=True)
        return bool(ok)

    def ok(self):
        return all(c['ok'] for c in self.checks)


def open_app(browser, media):
    ctx = browser.new_context(viewport={'width': 390, 'height': 844}, has_touch=True, is_mobile=True, device_scale_factor=2)
    ctx.add_init_script(script='window.__mockMedia = ' + json.dumps(media) + ';')
    body = (ROOT / 'test' / 'mock-drive.js').read_text(encoding='utf-8') + '\n' + SEED
    ctx.route('**/test/mock-drive.js*', lambda route: route.fulfill(status=200, content_type='application/javascript; charset=utf-8', body=body))
    ctx.route(re.compile(r'^https?://(?!127\.0\.0\.1)'), lambda r: r.abort())
    page = ctx.new_page()
    # 1차: 시드 없이 열어 IndexedDB에 parsed 레코드를 심는다
    page.goto(f'http://127.0.0.1:{PORT}/test/index.html?scenario=full&index=stale', wait_until='domcontentloaded', timeout=20000)
    page.wait_for_function('window.__appReady === true', timeout=20000)
    seeded = page.evaluate(SEED_PARSED_JS)
    # 2차: v215seed=1 로 다시 열면 목록 캐시에 시험용 파일·폴더가 붙고 primeCache가 parsed를 읽는다
    page.goto(f'http://127.0.0.1:{PORT}/test/index.html?scenario=full&index=stale&v215seed=1', wait_until='domcontentloaded', timeout=20000)
    page.wait_for_function('window.__appReady === true', timeout=20000)
    page.wait_for_selector('#listArea .card[data-id="V219"] .cbtn-play', timeout=15000)
    return ctx, page, seeded


def meta(page):
    return page.evaluate(META_JS)


def mini(page):
    return page.evaluate(MINI_JS)


def wait_meta_title(page, title, timeout=8000):
    page.wait_for_function(
        "(t) => { const m = navigator.mediaSession && navigator.mediaSession.metadata; return !!(m && m.title === t); }",
        arg=title, timeout=timeout)


def wait_art_natural(page, want_w, timeout=8000):
    """지금 메타데이터 아트워크가 실제로 디코드되고 자연 너비가 want_w가 될 때까지"""
    page.wait_for_function(
        """async (w) => {
          const m = navigator.mediaSession && navigator.mediaSession.metadata;
          const a = m && m.artwork && m.artwork[0];
          if (!a || !/^data:image\\//.test(a.src)) return false;
          const ok = await new Promise((resolve) => {
            const i = new Image();
            i.onload = () => resolve(i.naturalWidth === w);
            i.onerror = () => resolve(false);
            i.src = a.src;
          });
          return ok;
        }""",
        arg=want_w, timeout=timeout)


def check_star_alignment(page, r):
    page.click('#btnNow')
    page.wait_for_function("() => { const t = document.querySelector('#npTitle'); return t && document.querySelector('#sheet').offsetParent !== null; }", timeout=8000)
    page.wait_for_timeout(500)   # 시트 열림 애니메이션 끝난 뒤 측정
    m = page.evaluate(MEASURE_JS)
    r.check('제목·트랙 배지·별이 한 줄에 표시',
            m['titleText'] == '甘えんぼボイス (EX)' and m['trkText'] == 'No.02' and m['favOn'] and m['sheetOpen'],
            {'title': m['titleText'], 'trk': m['trkText'], 'favOn': m['favOn'], 'favColor': m['favColor']})
    dy_title = abs(m['ico']['cy'] - m['title']['cy']) if m['ico'] and m['title'] else 999
    dy_trk = abs(m['ico']['cy'] - m['trk']['cy']) if m['ico'] and m['trk'] else 999
    r.check('별 중심 = 제목 중심 (세로 차이 1px 이내)', dy_title <= 1.0, {'dy': round(dy_title, 2), 'icoCy': round(m['ico']['cy'], 2) if m['ico'] else None, 'titleCy': round(m['title']['cy'], 2)})
    r.check('별 중심 = 트랙 배지 중심 (세로 차이 1px 이내)', dy_trk <= 1.0, {'dy': round(dy_trk, 2), 'trkCy': round(m['trk']['cy'], 2)})
    r.check('별이 제목 줄 안에 들어옴(위로 튀지 않음)', m['ico']['top'] >= m['row']['top'] - 0.5 and m['ico']['bottom'] <= m['row']['bottom'] + 0.5,
            {'icoTop': round(m['ico']['top'], 2), 'icoBottom': round(m['ico']['bottom'], 2), 'rowTop': round(m['row']['top'], 2), 'rowBottom': round(m['row']['bottom'], 2)})
    SCREENSHOT.parent.mkdir(parents=True, exist_ok=True)
    page.screenshot(path=str(SCREENSHOT))
    r.check('스크린샷 저장', SCREENSHOT.exists() and SCREENSHOT.stat().st_size > 10000, {'path': str(SCREENSHOT), 'bytes': SCREENSHOT.stat().st_size if SCREENSHOT.exists() else 0})
    # 재생 화면을 닫고 목록으로 돌아간다
    page.click('#sheetClose')
    page.wait_for_timeout(350)


def scenario(browser, media):
    print('\n[v215] 별 정렬 + 잠금화면 커버 + 곡 전환 커버 초기화', flush=True)
    r = Run()
    ctx, page, seeded = open_app(browser, media)
    r.check('parsed 커버 씨드(전제)', seeded[0]['blob'] > 1000 and seeded[0]['thumb'] > 1000 and seeded[2]['blob'] == 0, seeded)

    # ── ① 폴더 커버가 늦게 도착: 처음엔 비어 있다가 도착하면 미니플레이어·artwork·목록 갱신 ──
    page.click('#listArea .card[data-id="V219"] .cbtn-play')
    page.wait_for_function("() => { const a = document.querySelector('#audio'); return a && !a.paused && a.currentTime > 0.05; }", timeout=15000)
    wait_meta_title(page, '폴더커버 곡')
    m0 = meta(page)
    mn0 = mini(page)
    r.check('폴더 커버 오기 전: artwork 없음·미니 기본 아이콘', len(m0['artwork']) == 0 and mn0['hasMic'] and not mn0['hasImg'],
            {'artwork': m0['artwork'], 'mini': mn0})
    try:
        page.wait_for_function(
            "() => { const m = navigator.mediaSession && navigator.mediaSession.metadata; const a = m && m.artwork && m.artwork[0]; return !!(a && /^data:image\\//.test(a.src)); }",
            timeout=FOLDER_COVER_DELAY_MS + 8000)
        folder_ok = True
    except Exception:  # noqa: BLE001
        folder_ok = False
    m1 = meta(page)
    mn1 = mini(page)
    card219 = page.evaluate(CARD_COVER_JS, 'V219')
    r.check('폴더 커버 도착 → 잠금화면 artwork data:image 로 갱신', folder_ok and len(m1['artwork']) == 1 and m1['artwork'][0]['src'].startswith('data:image/jpeg') and not m1['artwork'][0]['sizes'],
            {'artwork': [(a['src'][:36], a['type'], a['sizes']) for a in m1['artwork']]})
    r.check('폴더 커버 도착 → 미니플레이어·목록 카드 커버 갱신', mn1['hasImg'] and mn1['src'].startswith('blob:') and bool(card219 and card219['hasImg']),
            {'miniSrc': mn1['src'][:48], 'card': card219})

    # ── ② V215(MP3 태그 커버) 재생 → 메타데이터·목록 커버 ──
    page.click('#listArea .card[data-id="V215"] .cbtn-play')
    page.wait_for_function("() => { const a = document.querySelector('#audio'); return a && !a.paused && a.currentTime > 0.05; }", timeout=15000)
    wait_meta_title(page, '甘えんぼボイス (EX)')
    m = meta(page)
    art = m['artwork'][0] if m['artwork'] else None
    r.check('V215 메타데이터 제목', m['title'] == '甘えんぼボイス (EX)', {'title': m['title']})
    r.check('아트워크는 data:image (즉시 사용 가능, blob: 아님)', bool(art) and art['src'].startswith('data:image/') and not art['src'].startswith('blob:'),
            {'src': (art['src'][:40] if art else ''), 'type': art['type'] if art else '', 'len': art['len'] if art else 0})
    r.check('아트워크 type=image/jpeg, sizes 미기재', bool(art) and art['type'] == 'image/jpeg' and not art['sizes'], {'type': art['type'] if art else '', 'sizes': art['sizes'] if art else ''})
    try:
        wait_art_natural(page, 512)
        converted = True
    except Exception:  # noqa: BLE001
        converted = False
    mc = meta(page)
    artc = mc['artwork'][0] if mc['artwork'] else None
    nat = page.evaluate(NATURAL_W_JS, artc['src']) if artc else {'w': 0, 'h': 0, 'ok': False}
    r.check('blob: 원본 커버가 data: URL(자연 너비 512px)로 올라감', converted and nat['w'] == 512 and artc['src'].startswith('data:image/jpeg'),
            {'w': nat['w'], 'h': nat['h'], 'len': artc['len'] if artc else 0})
    card215 = page.evaluate(CARD_COVER_JS, 'V215')
    r.check('MP3 태그 커버가 목록 카드에도 뜸(회색 마이크로 안 내려감)', bool(card215 and card215['hasImg'] and card215['src'].startswith('data:image/')), card215)
    mn = mini(page)
    r.check('미니플레이어 커버도 새 곡 커버로 바뀜(이전 폴더 커버 blob 아님)', mn['hasImg'] and mn['src'].startswith('data:image/') and '甘えんぼボイス (EX)' in mn['title'],
            {'hasImg': mn['hasImg'], 'src': mn['src'][:32], 'hasMic': mn['hasMic'], 'title': mn['title']})

    # ── ③ 별 정렬 + 스크린샷 ──
    check_star_alignment(page, r)

    # ── ④ 다음 곡 V216: 메타데이터·아트워크 교체 ──
    prev_src = artc['src'] if artc else ''
    page.click('#listArea .card[data-id="V216"] .cbtn-play')
    wait_meta_title(page, 'つぎの曲 (EX)')
    try:
        wait_art_natural(page, 512)
    except Exception:  # noqa: BLE001
        pass
    m2 = meta(page)
    art2 = m2['artwork'][0] if m2['artwork'] else None
    nat2 = page.evaluate(NATURAL_W_JS, art2['src']) if art2 else {'w': 0, 'h': 0, 'ok': False}
    r.check('V216로 넘어가면 새 메타데이터·새 아트워크(이전 커버 잔류 없음)',
            m2['title'] == 'つぎの曲 (EX)' and bool(art2) and art2['src'].startswith('data:image/jpeg') and art2['src'] != prev_src and nat2['w'] == 512,
            {'title': m2['title'], 'w': nat2['w'], 'changed': bool(art2) and art2['src'] != prev_src})

    # ── ⑤ 커버 없는 곡 V217: 미니 기본 아이콘 + artwork: undefined ──
    page.click('#listArea .card[data-id="V217"] .cbtn-play')
    wait_meta_title(page, 'カバーなし')
    m3 = meta(page)
    mn3 = mini(page)
    r.check('커버 없는 곡은 artwork 비어 있음(undefined로 교체)', m3['title'] == 'カバーなし' and len(m3['artwork']) == 0,
            {'title': m3['title'], 'artwork': m3['artwork']})
    r.check('커버 없는 곡으로 넘어가면 미니플레이어 기본 아이콘(이전 img 없음)', mn3['hasMic'] and not mn3['hasImg'], mn3)

    # ── ⑥ 느린 다운로드 중 전환: 이전 곡 제목·커버가 미니플레이어·잠금화면에 남지 않는다 ──
    page.click('#listArea .card[data-id="V215"] .cbtn-play')
    wait_meta_title(page, '甘えんぼボイス (EX)')
    try:
        wait_art_natural(page, 512)
    except Exception:  # noqa: BLE001
        pass
    page.evaluate("window.__mockMedia['V217'].delayMs = 1200")
    page.click('#listArea .card[data-id="V217"] .cbtn-play')
    page.wait_for_timeout(200)
    mt = meta(page)
    mnt = mini(page)
    r.check('다음 곡을 받는 동안 잠금화면이 즉시 새 곡으로 바뀜(제목=파일명, 커버 없음)',
            mt is not None and mt['title'] != '甘えんぼボイス (EX)' and 'カバーなし' in mt['title'] and len(mt['artwork']) == 0,
            {'title': mt['title'] if mt else None, 'artwork': mt['artwork'] if mt else None})
    r.check('받는 동안 미니플레이어도 이전 곡 <img>를 비우고 기본 아이콘', mnt['hasMic'] and not mnt['hasImg'] and 'カバーなし' in mnt['title'], mnt)
    wait_meta_title(page, 'カバーなし', timeout=15000)
    page.wait_for_function("() => { const a = document.querySelector('#audio'); return a && !a.paused && a.currentTime > 0.05; }", timeout=15000)
    m4 = meta(page)
    r.check('로드가 끝나면 커버 없는 새 트랙 메타데이터로 정착', m4['title'] == 'カバーなし' and len(m4['artwork']) == 0, {'title': m4['title'], 'artwork': m4['artwork']})
    page.evaluate("window.__mockMedia['V217'].delayMs = 0")

    # ── ⑦ updateParsed: 늦게 도착한 태그·커버, blob:만 있는 커버 ──
    unit = page.evaluate("""async () => {
      const mod = await import(new URL('js/player.js', document.baseURI).href);
      const P = new mod.Player(document.createElement('audio'), {});
      const out = {};
      P.current = { id: 'U1', name: 'U1.mp3' };
      P.loaded = true;
      P._parsed = {};
      const thumb = 'data:image/jpeg;base64,' + 'A'.repeat(64);
      P._parsed = { title: 'blob만', coverUrl: 'blob:http://127.0.0.1/abc', thumb, coverType: 'image/png' };
      P._mediaMeta();
      let m = navigator.mediaSession.metadata;
      out.blobOnly = { src: (m.artwork[0] ? m.artwork[0].src : '').slice(0, 24), type: m.artwork[0] ? m.artwork[0].type : '', sizes: m.artwork[0] ? m.artwork[0].sizes : '' };
      out.blobOnlyIsThumb = !!m.artwork[0] && m.artwork[0].src === thumb;

      // 아직 로딩 중(loaded=false)에는 updateParsed가 메타데이터를 건드리지 않는다
      P.loaded = false;
      P.updateParsed('U1', { title: '늦게 온 제목', coverUrl: 'https://example.com/c.jpg', coverType: 'image/jpeg' });
      out.loadingSkipped = navigator.mediaSession.metadata.title === 'blob만';

      P.loaded = true;
      P.updateParsed('U1', { title: '늦게 온 제목', coverUrl: 'https://example.com/c.jpg', coverType: 'image/jpeg' });
      m = navigator.mediaSession.metadata;
      out.late = { title: m.title, src: m.artwork[0] ? m.artwork[0].src : '', type: m.artwork[0] ? m.artwork[0].type : '' };

      P.updateParsed('U1', { title: '커버 없음' });
      m = navigator.mediaSession.metadata;
      out.noArt = { title: m.title, artwork: (m.artwork || []).length };
      return out;
    }""")
    r.check('blob:만 있는 커버는 data: 썸네일을 대신 넘기고 type=image/jpeg',
            unit['blobOnlyIsThumb'] and unit['blobOnly']['type'] == 'image/jpeg' and not unit['blobOnly']['sizes'],
            unit['blobOnly'])
    r.check('로딩 중(loaded=false)에는 updateParsed를 건너뜀', unit['loadingSkipped'], {'skipped': unit['loadingSkipped']})
    r.check('재생 뒤 늦게 온 태그·https 커버로 메타데이터 갱신',
            unit['late']['title'] == '늦게 온 제목' and unit['late']['src'] == 'https://example.com/c.jpg' and unit['late']['type'] == 'image/jpeg', unit['late'])
    r.check('커버 정보가 사라지면 artwork 빈 배열로 교체', unit['noArt']['title'] == '커버 없음' and unit['noArt']['artwork'] == 0, unit['noArt'])

    ctx.close()
    return r.ok()


def main():
    subprocess.run([sys.executable, str(ROOT / 'test' / 'make-page.py')], check=True, capture_output=True)
    media = build_media_b64()
    httpd = serve()
    failed = 0
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(args=['--autoplay-policy=no-user-gesture-required'])
            try:
                ok = scenario(browser, media)
            except Exception as e:  # noqa: BLE001
                import traceback
                traceback.print_exc()
                print(f'  EXCEPTION scenario: {type(e).__name__}: {e}', flush=True)
                ok = False
            print(f'== v215: {"PASS" if ok else "FAIL"}', flush=True)
            if not ok:
                failed += 1
            browser.close()
    finally:
        httpd.shutdown()
    print('ALL PASS' if failed == 0 else f'FAILED ({failed})', flush=True)
    sys.exit(0 if failed == 0 else 1)


if __name__ == '__main__':
    main()
