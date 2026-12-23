#!/usr/bin/env node
/**
 * NIJI VOICE 주소 검사 — safeUrl() 이 스크립트 주소를 막고 정상 이미지 주소는 통과시키는지.
 *
 *   node tools/test_urlsafe.mjs
 */
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';

const src = await readFile(new URL('../js/drive.js', import.meta.url), 'utf8');
const mod = await import('data:text/javascript;base64,' + Buffer.from(src).toString('base64'));
const { safeUrl, safeImgUrl, coverUrlOf } = mod;

const results = [];
const test = (name, fn) => {
  try { fn(); results.push(['ok', name]); }
  catch (e) { results.push(['FAIL', name + ' — ' + (e?.message || e)]); }
};

test('http·https 주소는 그대로 통과한다', () => {
  assert.equal(safeUrl('https://lh3.googleusercontent.com/abc=s220'), 'https://lh3.googleusercontent.com/abc=s220');
  assert.equal(safeUrl('http://example.com/a.png'), 'http://example.com/a.png');
});

test('blob·상대경로는 통과한다', () => {
  assert.equal(safeUrl('blob:https://harumana.github.io/1234-abcd'), 'blob:https://harumana.github.io/1234-abcd');
  assert.equal(safeUrl('icons/icon-192.png'), 'icons/icon-192.png');
  assert.equal(safeUrl('./css/app.css'), './css/app.css');
  assert.equal(safeUrl('/niji-voice/x.png'), '/niji-voice/x.png');
});

test('프로토콜 상대 주소는 https 로 고정한다', () => {
  assert.equal(safeUrl('//evil.example/x.png'), 'https://evil.example/x.png');
});

test('javascript:·data:·vbscript: 는 막는다', () => {
  assert.equal(safeUrl('javascript:alert(1)'), '');
  assert.equal(safeUrl('JaVaScRiPt:alert(1)'), '');
  assert.equal(safeUrl('data:text/html,<script>alert(1)</script>'), '');
  assert.equal(safeUrl('vbscript:msgbox'), '');
});

test('제어문자·역슬래시로 스킴 검사를 피하려는 주소도 막는다', () => {
  assert.equal(safeUrl('java\tscript:alert(1)'), '');
  assert.equal(safeUrl('java\nscript:alert(1)'), '');
  assert.equal(safeUrl('\\\\evil.example\\x.png'), '');
});

test('빈 값·공백은 빈 문자열', () => {
  assert.equal(safeUrl(''), '');
  assert.equal(safeUrl('   '), '');
  assert.equal(safeUrl(null), '');
  assert.equal(safeUrl(undefined), '');
});

test('safeImgUrl 은 data:image 썸네일만 허용하고 나머지 data:는 막는다', () => {
  assert.equal(safeImgUrl('data:image/jpeg;base64,/9j/4AAQ'), 'data:image/jpeg;base64,/9j/4AAQ');
  assert.equal(safeImgUrl('data:image/png;base64,AAAA'), 'data:image/png;base64,AAAA');
  assert.equal(safeImgUrl('data:image/svg+xml;base64,PHN2Zz4='), '');
  assert.equal(safeImgUrl('data:text/html,<script>alert(1)</script>'), '');
  assert.equal(safeImgUrl('https://lh3.googleusercontent.com/a=s640'), 'https://lh3.googleusercontent.com/a=s640');
  assert.equal(safeImgUrl('blob:https://harumana.github.io/1234'), 'blob:https://harumana.github.io/1234');
  assert.equal(safeImgUrl('javascript:alert(1)'), '');
});

test('coverUrlOf 는 썸네일 크기를 640으로 올리고 위험한 주소는 버린다', () => {
  assert.equal(coverUrlOf({ thumbnailLink: 'https://lh3.googleusercontent.com/a=s220' }), 'https://lh3.googleusercontent.com/a=s640');
  assert.equal(coverUrlOf({ thumbnailLink: 'javascript:alert(1)' }), null);
  assert.equal(coverUrlOf({}), null);
  assert.equal(coverUrlOf(null), null);
});

const failed = results.filter(([s]) => s === 'FAIL');
for (const [s, name] of results) console.log(`${s === 'ok' ? '✓' : '✗'} ${name}`);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
