#!/usr/bin/env python3
"""공유 메모(SharedMeta) 병합 테스트 — 답글이 원격 병합으로 사라지지 않는지.

  python3 test/meta_test.py
"""
import json
import pathlib
import sys
import threading
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler

from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
PORT = 8794


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(ROOT), **kw)

    def log_message(self, *a):
        pass


def main():
    httpd = ThreadingHTTPServer(('127.0.0.1', PORT), Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    failed = 1
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch()
            page = browser.new_page()
            errors = []
            page.on('pageerror', lambda e: errors.append(str(e)[:300]))
            page.goto(f'http://127.0.0.1:{PORT}/test/meta.html')
            page.wait_for_function('window.__result !== undefined', timeout=15000)
            result = page.evaluate('() => window.__result')
            for name, ok, extra in result['results']:
                print(('PASS  ' if ok else 'FAIL  ') + name + ('' if ok else '   ' + str(extra)))
            if errors:
                print('page errors:', errors)
            failed = result['failed'] + len(errors)
            print('ALL PASS' if failed == 0 else f'{failed} FAILED')
            browser.close()
    finally:
        httpd.shutdown()
    return 0 if failed == 0 else 1


if __name__ == '__main__':
    sys.exit(main())
