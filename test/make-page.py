#!/usr/bin/env python3
"""index.html을 그대로 복제해 test/index.html을 만든다 (실제 화면 구조로 테스트하려고).

실행: python3 test/make-page.py
"""
import re
import pathlib

root = pathlib.Path(__file__).resolve().parent.parent
html = (root / 'index.html').read_text(encoding='utf-8')

# 모듈보다 먼저 가짜 드라이브를 심는다
html = html.replace('<head>', '<head>\n<base href="../" />', 1)
html = re.sub(
    r'<script type="module" src="js/app\.js\?v=\d+"></script>',
    '<script src="test/mock-drive.js"></script>\n<script type="module" src="js/app.js"></script>',
    html,
)
assert 'test/mock-drive.js' in html, 'module script tag not found in index.html'

out = root / 'test' / 'index.html'
out.write_text(html, encoding='utf-8')
print('wrote', out)
