#!/usr/bin/env python3
"""내 하트곡 중복 표시 버그(v213) 실측 테스트.

`전체` 목록에서 개인 `내 하트곡` 폴더의 곡(02 オリオンをなぞる.mp3)이 2개로 보이던 문제를
실제 앱 코드(js/app.js)와 가짜 드라이브(test/mock-drive.js)로 재현한다.

버그 경로:
  1) applyTreeChanges / pullRecentFromDrive 등이 개인 하트곡(personal)을 목록 트리에 섞어
     saveTreeCache로 저장 → 캐시에는 personal 표시가 없음
  2) 다음 실행에서 캐시로 그린 목록에 personal을 잃은 중복본이 남고, applyHeartSongs가
     하트곡을 다시 붙여 같은 id가 2개가 됨

시나리오:
  cache  — personal 표시를 잃은 하트곡이 섞인 기존 목록 캐시 + 하트 계정으로 시작
           ① 처음 그릴 때 하트곡 카드가 1개 (예전 중복본이 걷어져야 함)
           ② 새로고침(증분 changes → applyTreeChanges) 뒤에도 1개
           ③ 저장된 목록 캐시에 하트곡 id가 없어야 함
           ④ 그 저장 캐시로 다시 시작했을 때도 1개
           ⑤ 하트곡 전환(💗 하트곡 1)에서도 1곡
  full   — changeToken 없이 전체 스캔(loadTree prev 필터) 경로에서도
           하트곡이 목록 캐시에 새지 않고 1개인지 확인

이 환경의 chromium-headless-shell은 libnspr4 등이 /workspace/.local/chromelibs에 있어
LD_LIBRARY_PATH=/workspace/.local/chromelibs/usr/lib/x86_64-linux-gnu 로 실행해야 한다.
"""
import json
import os
import pathlib
import re
import subprocess
import sys
import threading
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler

from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(os.environ.get('NIJI_ROOT') or pathlib.Path(__file__).resolve().parent.parent).resolve()
PORT = int(os.environ.get('NIJI_PORT') or 8795)
ROOT_ID = 'MOCK_ROOT_FOLDER_ID'
HEART_EMAIL = 'dmgmd2369@gmail.com'
HEART_ID = 'H1'
HEART_NAME = '02 オリオンをなぞる.mp3'

# 시드 스크립트의 캐시 버전 — 고정 검증용으로만 NIJI_TREE_CACHE_V로 바꾼다
TREE_CACHE_V = os.environ.get('NIJI_TREE_CACHE_V') or '6'


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(ROOT), **kw)

    def log_message(self, *a):
        pass


def serve():
    httpd = ThreadingHTTPServer(('127.0.0.1', PORT), Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


# mock-drive.js가 실행된 직후에 붙는 시드 — mock-drive가 localStorage를 초기화한 뒤에 덮어쓴다
SEED_COMMON = r"""
  const ROOT = window.__mock.ROOT;
  const NOW = Date.now();
  const HF = 'F_HEART';
  const HID = 'H1';
  const H_NAME = '02 オリオンをなぞる.mp3';
  const MOD = '2026-12-01T00:00:00.000Z';

  // 하트 계정으로 연결된 상태
  localStorage.setItem('niji.token', JSON.stringify({ token: 'fake-token', expiresAt: NOW + 3600e3, hint: 'dmgmd2369@gmail.com', displayName: '테스터' }));
  localStorage.setItem('niji.personal', JSON.stringify({ nickname: '테스터', lastEmail: 'dmgmd2369@gmail.com', fileSort: 'recent' }));

  // 개인 드라이브의 '내 하트곡' 폴더 — 공유 트리(ROOT) 밖에 둔다
  window.__mock.state.folders.push({ id: HF, name: '내 하트곡', parentId: null, driveId: 'MOCK_PERSONAL_DRIVE' });
  window.__mock.state.files.push({
    id: HID, name: H_NAME, mimeType: 'audio/mpeg', size: '1234',
    createdTime: MOD, modifiedTime: MOD, parentId: HF, parents: [HF],
    driveId: 'MOCK_PERSONAL_DRIVE', thumbnailLink: null,
  });

  // 앱이 개인 폴더에서 읽어 둔 하트곡 캐시
  localStorage.setItem('niji.heart.dmgmd2369@gmail.com', JSON.stringify({
    folderId: HF, at: NOW - 60000,
    files: [{ id: HID, name: H_NAME, size: 1234, createdTime: MOD, modifiedTime: MOD, driveId: 'MOCK_PERSONAL_DRIVE' }],
  }));
"""

SEED_POLLUTED = SEED_COMMON + r"""
  // 버그를 겪은 브라우저 캐시 — personal 표시 없이 목록 캐시에 새어 들어간 중복본
  const treeKey = 'niji.tree.' + ROOT;
  const cached = JSON.parse(localStorage.getItem(treeKey));
  cached.v = Number(new URLSearchParams(location.search).get('treev') || 6);
  cached.savedAt = NOW - 3000;
  // mock-drive의 캐시 시드는 parentId가 빠져 있다(실제 앱 캐시에는 있음) — 앱 형식에 맞춰 채운다
  for (const f of cached.files) {
    if (f.parentId) continue;
    const src = window.__mock.state.files.find((x) => x.id === f.id);
    f.parentId = (src && src.parents && src.parents[0]) || '';
  }
  cached.files.push({
    id: HID, name: H_NAME, size: 1234, createdTime: MOD, modifiedTime: MOD,
    parentId: 'F_HARU_25', driveId: 'MOCK_SHARED_DRIVE_ID', folderCover: null, folderCoverId: null,
  });
  localStorage.setItem(treeKey, JSON.stringify(cached));
  if (new URLSearchParams(location.search).get('nochangetoken') === '1') localStorage.removeItem('niji.changeToken.' + ROOT);
"""


def seed_saved(saved_tree_json):
    """새로고침이 저장한 목록 캐시를 그대로 들고 앱을 다시 여는(다음 실행) 시드"""
    return SEED_COMMON + "\n  localStorage.setItem('niji.tree.' + ROOT, " + json.dumps(saved_tree_json) + ");\n"


def wrap_seed(seed_body):
    return ("\n/* ── 하트곡 중복 회귀 테스트 시드 (test/heart_dup_test.py) ── */\n(() => {\n"
            + seed_body + "\n})();\n")


class Run:
    def __init__(self):
        self.checks = []

    def check(self, name, ok, detail=None):
        self.checks.append({'check': name, 'ok': bool(ok), 'detail': detail})
        print(('  PASS ' if ok else '  FAIL ') + name + ('' if detail is None else f'  {json.dumps(detail, ensure_ascii=False)}'), flush=True)
        return bool(ok)

    def ok(self):
        return all(c['ok'] for c in self.checks)


SNAP_JS = """(root) => {
  const cards = [...document.querySelectorAll('#listArea .card')].map((el) => el.dataset.id);
  const heart = cards.filter((id) => id === 'H1').length;
  const tree = JSON.parse(localStorage.getItem('niji.tree.' + root) || 'null') || {};
  return {
    cards,
    heartCards: heart,
    heartCardTitle: (document.querySelector('#listArea .card[data-id="H1"] .card-title') || {}).textContent || '',
    treeV: tree.v || null,
    treeIds: (tree.files || []).map((f) => f.id),
    heartChip: [...document.querySelectorAll('[data-act="heart-scope"][data-scope="heart"]')].map((el) => el.textContent.trim()).join('|'),
  };
}"""


def snap(page):
    return page.evaluate(SNAP_JS, ROOT_ID)


def open_app(ctx, query, seed_body):
    # route.fetch()를 핸들러 안에서 부르면 가끔 교착되어 load가 멈춘다 — 파일을 읽어 바로 응답한다
    body = (ROOT / 'test' / 'mock-drive.js').read_text(encoding='utf-8') + '\n' + wrap_seed(seed_body)

    def handler(route):
        route.fulfill(status=200, content_type='application/javascript; charset=utf-8', body=body)

    ctx.route('**/test/mock-drive.js*', handler, times=1)
    # 바깥 인터넷(폰트·CDN)은 이 환경에서 느리거나 막혀 있을 수 있어 바로 끊는다
    ctx.route(re.compile(r'^https?://(?!127\.0\.0\.1)'), lambda r: r.abort())
    page = ctx.new_page()
    page.goto(f'http://127.0.0.1:{PORT}/test/index.html?scenario=full&index=stale&treev={TREE_CACHE_V}&{query}')
    page.wait_for_function('window.__appReady === true', timeout=20000)
    page.wait_for_timeout(300)
    return page


def click_refresh(page):
    page.click('#btnRefresh')
    page.wait_for_function(
        "() => [...document.querySelectorAll('#toasts .toast')].some((el) => /새로고침 완료|바뀐 파일이 없어요/.test(el.textContent))",
        timeout=25000)
    page.wait_for_timeout(400)


def scenario_cache(browser):
    print('\n[cache] personal 잃은 하트곡이 섞인 캐시로 시작 → 새로고침 → 저장 캐시로 다시 시작', flush=True)
    r = Run()
    ctx = browser.new_context(viewport={'width': 390, 'height': 844}, has_touch=True, is_mobile=True)
    page = open_app(ctx, '', SEED_POLLUTED)

    s0 = snap(page)
    r.check('00 전체 목록이 캐시로 그려짐(전제)', len(s0['cards']) >= 4 and 'O1' in s0['cards'], {'cards': s0['cards']})
    r.check('① 처음 그릴 때 하트곡 카드 1개(예전 중복본 걷힘)', s0['heartCards'] == 1, {'heartCards': s0['heartCards'], 'cards': s0['cards']})
    r.check('① 하트곡 카드 제목 유지', 'オリオンをなぞる' in (s0['heartCardTitle'] or ''), {'title': s0['heartCardTitle']})
    r.check('① 하트곡 칩 1곡 표시', '하트곡 1' in (s0['heartChip'] or ''), {'chip': s0['heartChip']})

    # 새로고침 → 증분 changes → applyTreeChanges (state.files에 개인 하트곡이 있는 상태)
    click_refresh(page)
    s1 = snap(page)
    r.check('② 새로고침 뒤에도 하트곡 카드 1개', s1['heartCards'] == 1, {'heartCards': s1['heartCards'], 'cards': s1['cards']})
    r.check('③ 저장된 목록 캐시에 하트곡 id 없음', HEART_ID not in s1['treeIds'], {'hits': [i for i in s1['treeIds'] if i == HEART_ID], 'total': len(s1['treeIds'])})
    r.check('③ 목록 캐시 버전 갱신', s1['treeV'] == int(TREE_CACHE_V), {'treeV': s1['treeV']})

    saved_tree = page.evaluate("(root) => localStorage.getItem('niji.tree.' + root)", ROOT_ID)
    ctx.close()

    # 다음 실행 — 새로고침이 저장해 둔 목록 캐시를 그대로 들고 앱을 다시 연다 (버그였으면 여기서 2개가 됐다)
    ctx2 = browser.new_context(viewport={'width': 390, 'height': 844}, has_touch=True, is_mobile=True)
    page2 = open_app(ctx2, '', seed_saved(saved_tree))
    s2 = snap(page2)
    r.check('④ 저장 캐시로 다시 시작해도 하트곡 카드 1개', s2['heartCards'] == 1, {'heartCards': s2['heartCards'], 'cards': s2['cards']})
    r.check('④ 시작 직후 캐시 값 갱신 확인', s2['treeV'] == int(TREE_CACHE_V), {'treeV': s2['treeV']})

    # 하트곡 전환
    if page2.query_selector('[data-act="heart-scope"][data-scope="heart"]'):
        page2.click('[data-act="heart-scope"][data-scope="heart"]')
        page2.wait_for_timeout(300)
        s3 = snap(page2)
        r.check('⑤ 하트곡 화면에서도 1곡', s3['heartCards'] == 1 and len(s3['cards']) == 1, {'cards': s3['cards']})
    else:
        r.check('⑤ 하트곡 전환 칩 있음', False, {'cards': s2['cards']})

    ctx2.close()
    return r.ok()


def scenario_full(browser):
    print('\n[full] changeToken 없음 → 전체 스캔(loadTree) 경로 확인', flush=True)
    r = Run()
    ctx = browser.new_context(viewport={'width': 390, 'height': 844}, has_touch=True, is_mobile=True)
    page = open_app(ctx, 'nochangetoken=1', SEED_POLLUTED)

    s0 = snap(page)
    r.check('전체 스캔 전 하트곡 카드 1개', s0['heartCards'] == 1, {'heartCards': s0['heartCards'], 'cards': s0['cards']})

    click_refresh(page)
    s1 = snap(page)
    r.check('전체 스캔 뒤 하트곡 카드 1개', s1['heartCards'] == 1, {'heartCards': s1['heartCards'], 'cards': s1['cards']})
    r.check('전체 스캔 뒤 목록 캐시에 하트곡 id 없음', HEART_ID not in s1['treeIds'], {'hits': [i for i in s1['treeIds'] if i == HEART_ID], 'total': len(s1['treeIds'])})
    r.check('전체 스캔 뒤 하트곡 칩 1곡 표시', '하트곡 1' in (s1['heartChip'] or ''), {'chip': s1['heartChip']})

    saved_tree = page.evaluate("(root) => localStorage.getItem('niji.tree.' + root)", ROOT_ID)
    ctx.close()

    ctx2 = browser.new_context(viewport={'width': 390, 'height': 844}, has_touch=True, is_mobile=True)
    page2 = open_app(ctx2, '', seed_saved(saved_tree))
    s2 = snap(page2)
    r.check('저장 캐시로 다시 시작해도 하트곡 카드 1개', s2['heartCards'] == 1, {'heartCards': s2['heartCards'], 'cards': s2['cards']})
    ctx2.close()
    return r.ok()


def main():
    subprocess.run([sys.executable, str(ROOT / 'test' / 'make-page.py')], check=True, capture_output=True)
    httpd = serve()
    only = sys.argv[1] if len(sys.argv) > 1 else None
    failed = 0
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch()
            cases = [('cache', scenario_cache), ('full', scenario_full)]
            for name, fn in cases:
                if only and name != only:
                    continue
                try:
                    ok = fn(browser)
                except Exception as e:  # noqa: BLE001
                    print(f'  EXCEPTION {name}: {type(e).__name__}: {e}', flush=True)
                    ok = False
                print(f'== {name}: {"PASS" if ok else "FAIL"}', flush=True)
                if not ok:
                    failed += 1
            browser.close()
    finally:
        httpd.shutdown()
    print('ALL PASS' if failed == 0 else f'FAILED ({failed})', flush=True)
    sys.exit(0 if failed == 0 else 1)


if __name__ == '__main__':
    main()
