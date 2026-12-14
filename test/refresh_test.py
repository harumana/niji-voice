#!/usr/bin/env python3
"""새로고침 경로 실측 테스트.

실제 앱 코드(js/app.js)를 가짜 드라이브(test/mock-drive.js)와 함께 브라우저에서 돌려
'드라이브에 새 폴더·새 파일이 올라온 뒤 새로고침하면 트리(state.files/state.folders)에 반영되는가'를 본다.

  python3 test/refresh_test.py            # 시나리오 전부
  python3 test/refresh_test.py none       # 한 시나리오만

관찰은 별도 페이지(test/probe.html)에서 localStorage를 읽는다 — 앱 탭이 바빠도 측정이 끊기지 않게.
"""
import json
import pathlib
import subprocess
import sys
import threading
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler

from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
ROOT_ID = 'MOCK_ROOT_FOLDER_ID'   # test/mock-drive.js와 같은 값
PORT = 8793

NEW_FILES = ['NF%d' % i for i in range(1, 11)]
NEW_FOLDERS = ['N_HARU_CHOK', 'N_HARU_WIN', 'N_MANA_CHOK', 'N_MANA_WIN']


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(ROOT), **kw)

    def log_message(self, *a):
        pass


def serve():
    httpd = ThreadingHTTPServer(('127.0.0.1', PORT), Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


SWIPE_JS = """() => {
  const sc = document.querySelector('#scroller');
  const mk = (type, y) => {
    const t = new Touch({ identifier: 1, target: sc, clientX: 200, clientY: y });
    const empty = type === 'touchend';
    return new TouchEvent(type, { bubbles: true, cancelable: true, touches: empty ? [] : [t], targetTouches: empty ? [] : [t], changedTouches: [t] });
  };
  sc.dispatchEvent(mk('touchstart', 300));
  for (const y of [320, 360, 400, 440]) sc.dispatchEvent(mk('touchmove', y));
  sc.dispatchEvent(mk('touchend', 440));
}"""


def run_scenario(browser, scenario, index='stale', use_swipe=False):
    ctx = browser.new_context(viewport={'width': 402, 'height': 860}, has_touch=True, is_mobile=True)
    page = ctx.new_page()
    page.goto(f'http://127.0.0.1:{PORT}/test/index.html?scenario={scenario}&index={index}')
    page.wait_for_function('window.__appReady === true', timeout=20000)
    page.wait_for_timeout(400)

    if use_swipe:
        page.evaluate(SWIPE_JS)
    else:
        page.click('#btnRefresh')
    page.wait_for_timeout(4500)

    probe = ctx.new_page()
    probe.goto(f'http://127.0.0.1:{PORT}/test/probe.html')
    state = probe.evaluate("""(root) => {
      const tree = JSON.parse(localStorage.getItem('niji.tree.' + root) || 'null') || {};
      const tok = JSON.parse(localStorage.getItem('niji.changeToken.' + root) || 'null') || null;
      return {
        files: (tree.files || []).map((f) => f.id),
        folders: (tree.folders || []).map((f) => f.id),
        token: tok,
      };
    }""", ROOT_ID)
    probe.close()
    page.close()
    ctx.close()

    files = set(state['files'])
    folders = set(state['folders'])
    got_files = [i for i in NEW_FILES if i in files]
    got_folders = [i for i in NEW_FOLDERS if i in folders]
    return {
        'scenario': scenario,
        'index': index,
        'swipe': use_swipe,
        'files_total': len(files),
        'new_files': len(got_files),
        'new_folders': len(got_folders),
        'token_savedAt': (state.get('token') or {}).get('savedAt'),
        'verdict': 'PASS' if (len(got_files) == len(NEW_FILES) and len(got_folders) == len(NEW_FOLDERS)) else 'FAIL',
    }


def main():
    subprocess.run([sys.executable, str(ROOT / 'test' / 'make-page.py')], check=True, capture_output=True)
    httpd = serve()
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch()
            cases = [
                ('full', 'stale', False),         # changes.list가 새 폴더+파일을 모두 준다
                ('filesonly', 'stale', False),    # 폴더 변경이 빠지고 파일만 온다
                ('none', 'stale', False),         # changes.list가 비어 있다 (피드가 놓친 상태)
                ('none', 'stale', True),          # 같은 상태에서 스와이프 새로고침
                ('filesonly', 'stale', True),
            ]
            only = sys.argv[1] if len(sys.argv) > 1 else None
            failed = 0
            for case in cases:
                if only and case[0] != only:
                    continue
                r = run_scenario(browser, *case)
                if r['verdict'] != 'PASS':
                    failed += 1
                print(json.dumps(r, ensure_ascii=False), flush=True)
            browser.close()
            print('FAILED' if failed else 'ALL PASS', flush=True)
    finally:
        httpd.shutdown()


if __name__ == '__main__':
    main()
