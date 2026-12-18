#!/usr/bin/env python3
"""트랙 전환 시 이전 음원이 계속 흐르며 새 트랙 로딩 중 위치를 오염시키는 버그(v212) 실측 테스트.

실제 앱 코드(js/app.js + js/player.js)를 가짜 드라이브(test/mock-drive.js)와 함께
모바일 뷰포트(390x844)에서 돌린다. 재생용 음원은 ffmpeg로 만든 짧은 mp3 톤을
window.__mockMedia로 심고, 전체 다운로드 요청에만 지연을 준다.

  python3 test/track_switch_test.py            # 시나리오 전부
  python3 test/track_switch_test.py slow       # 한 시나리오만 (slow | rapid | cache)

시나리오:
  slow  — A를 5초 넘게 재생하다가 B(2.5초 지연 다운로드)를 누르면
          ① 클릭 즉시 A가 멈추고(audio.paused, currentTime 0)
          ② B 로딩 중 방출 상태/UI/저장 위치·세션이 0 (A의 시간이 B에 기록되지 않음)
          ③ B 다운로드 완료 후 B만 처음부터 재생, 에러 토스트 없음
  rapid — A 재생 중 B(2.5초 지연)를 누르고 곧바로 C(0.7초 지연)로 바꾸면
          ① B 로딩 중에도 소리가 끊겨 있고
          ② C가 이겨서 C만 재생, B는 끝내 재생되지 않음 (B 응답이 늦게 와도 안 뺏김)
          ③ 취소(AbortError)로 에러 토스트가 뜨지 않음
  cache — 신규 트랙을 한 번 재생하면 playCache에 자동 저장되고,
          ① 오프라인 보관함(audio)과 분리되며
          ② 새로고침 뒤 같은 트랙을 다시 재생할 때 드라이브 다운로드 없이 즉시 재생되고
          ③ 12곡 넘게 쌓여도 지우지 않으며
          ④ 파일이 바뀌면(modifiedTime 불일치) 캐시를 버리고 다시 받는다

이 환경의 chromium-headless-shell은 libnspr4 등이 /workspace/.local/chromelibs에 있어
LD_LIBRARY_PATH=/workspace/.local/chromelibs/usr/lib/x86_64-linux-gnu 로 실행해야 한다.
"""
import base64
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import threading
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler

from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(os.environ.get('NIJI_ROOT') or pathlib.Path(__file__).resolve().parent.parent).resolve()
PORT = int(os.environ.get('NIJI_PORT') or 8794)

# O1 = A(12초), O2 = B(4초), O3 = C(4초)
MEDIA = {
    'O1': {'hz': 440, 'sec': 12},
    'O2': {'hz': 660, 'sec': 4},
    'O3': {'hz': 880, 'sec': 4},
}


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
    return out


INIT_BODY = """  window.__mockMedia = media;
  window.__audioLog = [];
  document.addEventListener('DOMContentLoaded', () => {
    const a = document.getElementById('audio');
    if (!a) return;
    for (const ev of ['play', 'pause', 'timeupdate', 'error', 'loadedmetadata', 'playing', 'ended']) {
      a.addEventListener(ev, () => {
        if (window.__audioLog.length < 1200) window.__audioLog.push({
          ev, t: Math.round(performance.now()),
          paused: a.paused,
          ct: Math.round((a.currentTime || 0) * 100) / 100,
          dur: Number.isFinite(a.duration) ? Math.round(a.duration * 100) / 100 : null,
        });
      });
    }
  });
"""


def init_js(media):
    return '(() => { const media = ' + json.dumps(media) + ';\n' + INIT_BODY + '})();'

SNAP_JS = """() => {
  const a = document.querySelector('#audio');
  const personal = JSON.parse(localStorage.getItem('niji.personal') || '{}');
  const session = JSON.parse(localStorage.getItem('niji.session') || 'null');
  const curCard = document.querySelector('#listArea .card.is-playing');
  const toasts = [...document.querySelectorAll('#toasts .toast')].map((el) => ({ cls: el.className, text: el.textContent }));
  const bar = document.querySelector('#playerBar');
  const prog = document.querySelector('#pProg');
  return {
    now: Math.round(performance.now()),
    paused: a ? a.paused : null,
    ct: a ? Math.round((a.currentTime || 0) * 100) / 100 : null,
    dur: a && Number.isFinite(a.duration) ? Math.round(a.duration * 100) / 100 : null,
    srcProto: a ? String(a.src).slice(0, 5) : '',
    currentCard: curCard ? curCard.dataset.id : null,
    title: (document.querySelector('#pTitle') || {}).textContent || '',
    flags: (document.querySelector('#pFlags') || {}).textContent || '',
    pct: bar ? bar.style.getPropertyValue('--pct') : null,
    prog: prog ? prog.style.width : null,
    positions: personal.positions || {},
    playHistory: personal.playHistory || {},
    session: session ? { time: session.time, playing: session.playing, queue: (session.queue || []).map((f) => f.id) } : null,
    errToasts: toasts.filter((t) => /(^|\\s)err(\\s|$)/.test(t.cls)).map((t) => t.text),
    audioCount: document.querySelectorAll('audio').length,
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


def snap(page):
    return page.evaluate(SNAP_JS)


def open_app(ctx, media):
    ctx.add_init_script(script=init_js(media))
    page = ctx.new_page()
    page.goto(f'http://127.0.0.1:{PORT}/test/index.html?scenario=full&index=stale')
    page.wait_for_function('window.__appReady === true', timeout=20000)
    page.wait_for_selector('#listArea .card[data-id="O1"] .cbtn-play', timeout=15000)
    return page


def click_play(page, fid, mark_name):
    page.click(f'#listArea .card[data-id="{fid}"] .cbtn-play')
    page.evaluate(f"(name) => {{ window[name] = performance.now(); }}", mark_name)


def scenario_slow(browser, media):
    print('\n[slow] A 재생 중 B(지연 다운로드) 전환', flush=True)
    r = Run()
    ctx = browser.new_context(viewport={'width': 390, 'height': 844}, has_touch=True, is_mobile=True)
    page = open_app(ctx, media)

    # 1) A를 5초 넘게 재생
    click_play(page, 'O1', '__markA')
    page.wait_for_function("() => { const a = document.querySelector('#audio'); return a && !a.paused && a.currentTime >= 5.6; }", timeout=20000)
    sa = snap(page)
    r.check('A 재생 중(#audio 재생, 5초 초과)', not sa['paused'] and sa['ct'] >= 5.6 and sa['currentCard'] == 'O1', {'ct': sa['ct'], 'card': sa['currentCard'], 'dur': sa['dur']})
    r.check('A 이어 듣기 위치 저장됨(전제)', sa['positions'].get('O1', 0) >= 4.9, {'posO1': sa['positions'].get('O1')})

    # 2) B(다운로드 2.5초 지연) 클릭
    page.evaluate("window.__mockMedia['O2'].delayMs = 2500")
    click_play(page, 'O2', '__markB')
    page.wait_for_timeout(150)
    s1 = snap(page)
    r.check('B 클릭 직후 A 즉시 정지(audio.paused)', s1['paused'] is True, {'paused': s1['paused'], 'ct': s1['ct']})
    r.check('B 로딩 중 audio.currentTime 0', s1['ct'] is not None and s1['ct'] <= 0.05, {'ct': s1['ct']})
    r.check('B 로딩 중 현재 트랙 B', s1['currentCard'] == 'O2' and '불러오는 중' in s1['flags'], {'card': s1['currentCard'], 'flags': s1['flags']})
    r.check('B 로딩 중 UI 진행바 0', s1['pct'] in ('0%', '', None) and s1['prog'] in ('0%', '', None), {'pct': s1['pct'], 'prog': s1['prog']})
    r.check('B 로딩 중 B 위치 없음(A 위치 미기록)', 'O2' not in s1['positions'], {'positions': s1['positions']})
    r.check('B 로딩 중 B 재생기록 없음', 'O2' not in s1['playHistory'], {'playHistory': list(s1['playHistory'].keys())})
    r.check('B 로딩 중 세션 시간 0', s1['session'] is not None and s1['session']['time'] == 0 and s1['session']['queue'] == ['O2'], s1['session'])

    page.wait_for_timeout(900)
    s2 = snap(page)
    r.check('B 로딩 1초 뒤에도 로딩 중·정지 유지', s2['paused'] is True and (s2['ct'] or 0) <= 0.05 and s2['currentCard'] == 'O2' and '불러오는 중' in s2['flags'], {'paused': s2['paused'], 'ct': s2['ct'], 'flags': s2['flags']})
    r.check('B 로딩 1초 뒤에도 위치·기록·세션 오염 없음', 'O2' not in s2['positions'] and 'O2' not in s2['playHistory'] and (s2['session'] or {}).get('time') == 0, {'positions': s2['positions'], 'hist': list(s2['playHistory'].keys()), 'sess': s2['session']})

    # 3) B 다운로드 완료 → B만 처음부터 재생
    page.wait_for_function(
        "() => { const a = document.querySelector('#audio'); return a && !a.paused && a.currentTime > 0.25 && Math.abs(a.duration - 4) < 0.6; }",
        timeout=15000)
    sb = snap(page)
    r.check('B 로드 완료 후 B 재생(길이 4초·blob·처음부터)', (not sb['paused']) and sb['srcProto'] == 'blob:' and abs((sb['dur'] or 0) - 4) < 0.6 and sb['ct'] < 2.5, {'ct': sb['ct'], 'dur': sb['dur'], 'paused': sb['paused'], 'src': sb['srcProto']})
    r.check('B 로드 완료 후 현재 트랙 B·제목 바뀜', sb['currentCard'] == 'O2' and sb['title'] != sa['title'], {'card': sb['currentCard'], 'titleA': sa['title'], 'titleB': sb['title']})
    r.check('B 시작 직후 B 위치·기록 없음(A 시간 미기록)', 'O2' not in sb['positions'] and 'O2' not in sb['playHistory'], {'positions': sb['positions'], 'hist': list(sb['playHistory'].keys())})
    r.check('B 시작 직후 세션 시간 2.5초 미만', sb['session'] is not None and sb['session']['time'] < 2.5, sb['session'])
    r.check('에러 토스트 없음', sb['errToasts'] == [], {'errToasts': sb['errToasts']})
    r.check('audio 엘리먼트 1개 유지', sb['audioCount'] == 1, {'count': sb['audioCount']})

    # 4) 오디오 이벤트 로그로 B 로딩 구간(A 소리 잔존) 확인
    mark_b = page.evaluate('window.__markB')
    log = page.evaluate("(m) => window.__audioLog.filter((e) => e.t > m)", mark_b)
    plays = [e for e in log if e['ev'] == 'play']
    first_play_t = plays[0]['t'] if plays else None
    bad_ticks = [e for e in log if e['ev'] == 'timeupdate' and e['ct'] > 0.05 and (first_play_t is None or e['t'] < first_play_t)]
    r.check('B 로딩 구간에 이전 소리 timeupdate 없음(ct>0.05 0건)', len(bad_ticks) == 0, {'badTicks': bad_ticks[:3], 'firstPlayAt': first_play_t})
    meta = [e for e in log if e['ev'] == 'loadedmetadata']
    r.check('B 클릭 후 play 이벤트는 B 것 1회뿐(지연 뒤 시작)', len(plays) == 1 and (plays[0]['t'] - mark_b) >= 2300 and bool(meta) and abs((meta[-1]['dur'] or 0) - 4) < 0.6, {'plays': plays[:3], 'meta': meta[-1:], 'sinceMs': (plays[0]['t'] - mark_b) if plays else None})
    errs = [e for e in log if e['ev'] == 'error']
    r.check('B 클릭 후 audio error 이벤트 없음', len(errs) == 0, {'errs': errs})

    ctx.close()
    return r.ok()


def scenario_rapid(browser, media):
    print('\n[rapid] A 재생 중 B(2.5초 지연) → 곧바로 C(0.7초 지연)', flush=True)
    r = Run()
    ctx = browser.new_context(viewport={'width': 390, 'height': 844}, has_touch=True, is_mobile=True)
    page = open_app(ctx, media)

    click_play(page, 'O1', '__markA')
    page.wait_for_function("() => { const a = document.querySelector('#audio'); return a && !a.paused && a.currentTime >= 0.9; }", timeout=20000)
    sa = snap(page)

    page.evaluate("window.__mockMedia['O2'].delayMs = 2500; window.__mockMedia['O3'].delayMs = 700;")
    click_play(page, 'O2', '__markB')
    page.wait_for_timeout(300)
    s1 = snap(page)
    r.check('B 클릭 직후 A 정지·B 로딩 중', s1['paused'] is True and (s1['ct'] or 0) <= 0.05 and s1['currentCard'] == 'O2' and '불러오는 중' in s1['flags'], {'paused': s1['paused'], 'ct': s1['ct'], 'card': s1['currentCard'], 'flags': s1['flags']})

    click_play(page, 'O3', '__markC')
    page.wait_for_timeout(120)
    s2 = snap(page)
    r.check('C 클릭 직후 현재 트랙 C·로딩 중·정지', s2['paused'] is True and (s2['ct'] or 0) <= 0.05 and s2['currentCard'] == 'O3' and '불러오는 중' in s2['flags'], {'paused': s2['paused'], 'ct': s2['ct'], 'card': s2['currentCard'], 'flags': s2['flags']})
    r.check('C 로딩 중 C·B 위치·기록 오염 없음', 'O3' not in s2['positions'] and 'O2' not in s2['positions'] and 'O3' not in s2['playHistory'] and 'O2' not in s2['playHistory'], {'positions': s2['positions'], 'hist': list(s2['playHistory'].keys())})
    r.check('C 로딩 중 세션 시간 0·큐 C', s2['session'] is not None and s2['session']['time'] == 0 and s2['session']['queue'] == ['O3'], s2['session'])

    page.wait_for_timeout(300)
    s3 = snap(page)
    r.check('C 로딩 중반(0.4초)에도 정지·로딩 유지', s3['paused'] is True and (s3['ct'] or 0) <= 0.05 and '불러오는 중' in s3['flags'], {'paused': s3['paused'], 'ct': s3['ct'], 'flags': s3['flags']})

    page.wait_for_function(
        "() => { const a = document.querySelector('#audio'); return a && !a.paused && a.currentTime > 0.2 && Math.abs(a.duration - 4) < 0.6 && (document.querySelector('#listArea .card.is-playing') || {}).dataset && document.querySelector('#listArea .card.is-playing').dataset.id === 'O3'; }",
        timeout=15000)
    sc = snap(page)
    r.check('C가 이겨 C만 재생(blob·4초·처음부터)', (not sc['paused']) and sc['srcProto'] == 'blob:' and abs((sc['dur'] or 0) - 4) < 0.6 and sc['ct'] < 2.0 and sc['currentCard'] == 'O3', {'ct': sc['ct'], 'dur': sc['dur'], 'card': sc['currentCard'], 'paused': sc['paused']})
    r.check('C 재생 시작 시점까지 에러 토스트 없음', sc['errToasts'] == [], {'errToasts': sc['errToasts']})

    # B 응답 대기시간(2.5초)이 지난 뒤에도 C가 그대로 재생 중이어야 한다
    page.wait_for_timeout(2700)
    sl = snap(page)
    mark_c = page.evaluate('window.__markC')
    log = page.evaluate("(m) => window.__audioLog.filter((e) => e.t > m)", mark_c)
    plays = [e for e in log if e['ev'] == 'play']
    r.check('2.7초 뒤에도 C가 계속 재생(위치 전진)', (not sl['paused']) and sl['currentCard'] == 'O3' and sl['ct'] >= sc['ct'] + 1.5, {'ctStart': sc['ct'], 'ctLate': sl['ct'], 'card': sl['currentCard'], 'paused': sl['paused']})
    meta_c = [e for e in log if e['ev'] == 'loadedmetadata']
    r.check('C 클릭 후 play 이벤트는 C 것 1회뿐(B는 재생 안 됨)', len(plays) == 1 and bool(meta_c) and abs((meta_c[-1]['dur'] or 0) - 4) < 0.6, {'plays': plays[:4], 'meta': meta_c[-1:]})
    mark_b = page.evaluate('window.__markB')
    log_b = page.evaluate("(m) => window.__audioLog.filter((e) => e.t > m)", mark_b)
    first_play_c = plays[0]['t'] if plays else None
    bad_ticks = [e for e in log_b if e['ev'] == 'timeupdate' and e['ct'] > 0.05 and (first_play_c is None or e['t'] < first_play_c)]
    r.check('B·C 로딩 구간에 이전 소리 timeupdate 없음(ct>0.05 0건)', len(bad_ticks) == 0, {'badTicks': bad_ticks[:3]})
    r.check('B 응답 대기 후에도 에러 토스트 없음', sl['errToasts'] == [], {'errToasts': sl['errToasts']})
    errs = [e for e in log_b if e['ev'] == 'error']
    r.check('B·C 전환 구간 audio error 이벤트 없음', len(errs) == 0, {'errs': errs})
    r.check('B·C 위치 미기록', 'O2' not in sl['positions'] and 'O3' not in sl['positions'], {'positions': sl['positions']})
    calls = page.evaluate("window.__mock.state.calls.filter((u) => /alt=media/.test(u)).map((u) => (u.match(/files\\/([^?]+)/) || [])[1])")
    r.check('B·C 다운로드 요청이 실제로 있었음', 'O2' in calls and 'O3' in calls, {'calls': calls})

    ctx.close()
    return r.ok()


def scenario_cache(browser, media):
    print('\n[cache] 신규 트랙 1회 재생 → 새로고침 → 캐시 즉시 재생', flush=True)
    r = Run()
    ctx = browser.new_context(viewport={'width': 390, 'height': 844}, has_touch=True, is_mobile=True)
    page = open_app(ctx, media)

    # 1) O2를 처음 재생 — 드라이브에서 받아 재생되고 재생 캐시에 자동 저장돼야 한다
    page.evaluate("window.__mockMedia['O2'].delayMs = 0")
    click_play(page, 'O2', '__markFirst')
    page.wait_for_function("() => { const a = document.querySelector('#audio'); return a && !a.paused && a.currentTime > 0.2 && Math.abs(a.duration - 4) < 0.6; }", timeout=15000)
    first_calls = page.evaluate("window.__mock.state.calls.filter((u) => /files\\/O2\\?alt=media/.test(u)).length")
    r.check('첫 재생은 드라이브에서 다운로드함', first_calls >= 1, {'altMediaO2': first_calls})

    idb = page.evaluate("""() => new Promise((resolve) => {
      const req = indexedDB.open('niji-voice');
      req.onerror = () => resolve({ error: String(req.error) });
      req.onsuccess = () => {
        const db = req.result;
        const names = [...db.objectStoreNames];
        const t = db.transaction(['playCache', 'audio'], 'readonly');
        const g1 = t.objectStore('playCache').get('O2');
        const g2 = t.objectStore('audio').getAllKeys();
        t.oncomplete = () => resolve({
          stores: names,
          cache: g1.result ? { size: g1.result.blob ? g1.result.blob.size : 0, modifiedTime: g1.result.modifiedTime || '', cachedAt: g1.result.cachedAt || 0 } : null,
          audioKeys: g2.result || [],
        });
        t.onerror = () => resolve({ error: String(t.error) });
      };
    })""")
    r.check('playCache 스토어에 O2 자동 저장', 'playCache' in (idb.get('stores') or []) and (idb.get('cache') or {}).get('size', 0) > 1000, idb.get('cache'))
    r.check('오프라인 보관함(audio)과 분리됨', 'O2' not in (idb.get('audioKeys') or []), {'audioKeys': idb.get('audioKeys'), 'stores': idb.get('stores')})
    r.check('오프라인 표시·목록에 안 섞임', page.evaluate("(JSON.parse(localStorage.getItem('niji.offlineIds') || '[]')).indexOf('O2') < 0 && !document.querySelector('#pFlags').textContent.includes('오프라인')"), page.evaluate("localStorage.getItem('niji.offlineIds')"))

    # 개수 제한 없음 — 오래된 더미 12개가 있어도 앱은 비우지 않는다
    page.evaluate("""() => new Promise((resolve) => {
      const req = indexedDB.open('niji-voice');
      req.onsuccess = () => {
        const db = req.result;
        const t = db.transaction('playCache', 'readwrite');
        const os = t.objectStore('playCache');
        for (let i = 0; i < 12; i += 1) os.put({ id: 'DUMMY' + i, blob: new Blob(['x'], { type: 'audio/mpeg' }), size: 1, modifiedTime: '', cachedAt: 1000 + i }, 'DUMMY' + i);
        t.oncomplete = () => resolve(true);
        t.onerror = () => resolve(false);
      };
      req.onerror = () => resolve(false);
    })""")

    # 2) 새로고침 — 같은 트랙을 다시 재생하면 드라이브를 다시 타지 않고 캐시에서 바로 재생
    page.reload()
    page.wait_for_function('window.__appReady === true', timeout=20000)
    page.wait_for_selector('#listArea .card[data-id="O2"] .cbtn-play', timeout=15000)
    page.evaluate("window.__mockMedia['O2'].delayMs = 2500")   # 만에 하나 드라이브를 다시 탄다면 2.5초 걸린다
    before = page.evaluate('window.__mock.state.calls.length')
    click_play(page, 'O2', '__markAgain')
    page.wait_for_function("() => { const a = document.querySelector('#audio'); return a && !a.paused && a.currentTime > 0.2 && Math.abs(a.duration - 4) < 0.6; }", timeout=15000)
    sa = snap(page)
    after_calls = page.evaluate('(n) => window.__mock.state.calls.slice(n)', before)
    mark = page.evaluate('window.__markAgain')
    elapsed = sa['now'] - mark
    o2_media = [u for u in after_calls if 'files/O2' in u and 'alt=media' in u]
    r.check('새로고침 후 다시 재생 시 O2 드라이브 다운로드 없음', len(o2_media) == 0, {'o2Media': o2_media, 'allCalls': after_calls[:8]})
    r.check('캐시에서 즉시 재생(2.5초 지연 없이 1.5초 내)', (not sa['paused']) and sa['ct'] > 0.2 and elapsed < 1500 and sa['srcProto'] == 'blob:', {'elapsedMs': elapsed, 'ct': sa['ct'], 'paused': sa['paused']})
    r.check('캐시 재생 중 에러 토스트 없음', sa['errToasts'] == [], {'errToasts': sa['errToasts']})
    r.check('캐시 재생 중 현재 트랙 O2', sa['currentCard'] == 'O2', {'card': sa['currentCard']})

    # 3) 다른 트랙도 첫 재생은 다운로드·캐시, 12곡 넘게 쌓여도 그대로 남는다
    page.evaluate("window.__mockMedia['O3'].delayMs = 0")
    click_play(page, 'O3', '__markO3')
    page.wait_for_function("() => { const a = document.querySelector('#audio'); const c = document.querySelector('#listArea .card.is-playing'); return a && !a.paused && a.currentTime > 0.2 && Math.abs(a.duration - 4) < 0.6 && c && c.dataset.id === 'O3'; }", timeout=15000)
    keys = page.evaluate("""() => new Promise((resolve) => {
      const req = indexedDB.open('niji-voice');
      req.onsuccess = () => {
        const db = req.result;
        const t = db.transaction('playCache', 'readonly');
        const r = t.objectStore('playCache').getAllKeys();
        t.oncomplete = () => resolve(r.result || []);
      };
      req.onerror = () => resolve([]);
    })""")
    r.check('12곡 넘게 캐시가 쌓여도 삭제 없음(개수 제한 없음)', all(('DUMMY' + str(i)) in keys for i in range(12)) and 'O2' in keys and 'O3' in keys, {'count': len(keys), 'keys': keys[-15:]})

    # 4) 파일이 바뀐 것으로 보이면(modifiedTime 불일치) 캐시를 버리고 다시 받는다
    page.evaluate("""() => new Promise((resolve) => {
      const req = indexedDB.open('niji-voice');
      req.onsuccess = () => {
        const db = req.result;
        const t = db.transaction('playCache', 'readwrite');
        const os = t.objectStore('playCache');
        const g = os.get('O2');
        g.onsuccess = () => { const r = g.result; if (r) { r.modifiedTime = '2020-01-01T00:00:00.000Z'; os.put(r, 'O2'); } };
        t.oncomplete = () => resolve(true);
        t.onerror = () => resolve(false);
      };
      req.onerror = () => resolve(false);
    })""")
    page.evaluate("window.__mockMedia['O2'].delayMs = 0")
    before2 = page.evaluate('window.__mock.state.calls.length')
    click_play(page, 'O2', '__markStale')
    page.wait_for_function("() => { const a = document.querySelector('#audio'); const c = document.querySelector('#listArea .card.is-playing'); return a && !a.paused && a.currentTime > 0.2 && Math.abs(a.duration - 4) < 0.6 && c && c.dataset.id === 'O2'; }", timeout=15000)
    calls2 = page.evaluate('(n) => window.__mock.state.calls.slice(n)', before2)
    o2_again = [u for u in calls2 if 'files/O2' in u and 'alt=media' in u]
    r.check('파일이 바뀐 경우(modifiedTime 불일치) 캐시를 버리고 재다운로드', len(o2_again) >= 1, {'o2Media': o2_again[:2]})
    rec_mt = page.evaluate("""() => new Promise((resolve) => {
      const req = indexedDB.open('niji-voice');
      req.onsuccess = () => {
        const db = req.result;
        const t = db.transaction('playCache', 'readonly');
        const g = t.objectStore('playCache').get('O2');
        t.oncomplete = () => resolve(g.result ? (g.result.modifiedTime || '') : '');
      };
      req.onerror = () => resolve('');
    })""")
    r.check('재다운로드 후 캐시가 새 파일 정보로 갱신됨', rec_mt == '2026-11-28T07:00:00.000Z', {'modifiedTime': rec_mt})

    ctx.close()
    return r.ok()


def main():
    subprocess.run([sys.executable, str(ROOT / 'test' / 'make-page.py')], check=True, capture_output=True)
    media = build_media_b64()
    httpd = serve()
    only = sys.argv[1] if len(sys.argv) > 1 else None
    failed = 0
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(args=['--autoplay-policy=no-user-gesture-required'])
            cases = [('slow', scenario_slow), ('rapid', scenario_rapid), ('cache', scenario_cache)]
            for name, fn in cases:
                if only and name != only:
                    continue
                try:
                    ok = fn(browser, media)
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
