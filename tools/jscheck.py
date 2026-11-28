#!/usr/bin/env python3
"""NIJI VOICE JS 검사 — 이 환경에는 node가 없어서, 자체 렉서로 문자열·주석·정규식·
템플릿 리터럴(${...})을 구분하며 괄호 짝과 종료되지 않은 리터럴을 확인한다.

사용법:
    python3 tools/jscheck.py                 # js/*.js, sw.js
    python3 tools/jscheck.py js/app.js       # 지정한 파일만
"""
import sys
import pathlib

OPEN = {'(': ')', '[': ']', '{': '}'}
CLOSE = {')': '(', ']': '[', '}': '{'}
# 앞에 이 문자가 오면 '/' 는 나눗셈이 아니라 정규식 시작일 수 있다
REGEX_PREV = set('(,=:[!&|?{};+-*%^~<>')
REGEX_WORDS = ('return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'case', 'do', 'else')


def check(path: pathlib.Path):
    src = path.read_text(encoding='utf-8')
    issues = []
    stack = []            # [(char, line, col)]
    tpl_stack = []        # 템플릿 보간 안에서 열린 '{' 개수
    mode = 'code'
    line, col = 1, 0
    i, n = 0, len(src)
    last_sig = ''         # 직전 의미 있는 문자
    word = ''

    def push(ch):
        stack.append((ch, line, col))

    while i < n:
        c = src[i]
        nxt = src[i + 1] if i + 1 < n else ''
        col += 1

        if c == '\n':
            line += 1
            col = 0
            if mode in ('line',):
                mode = 'code'
            i += 1
            continue

        if mode == 'line':
            i += 1
            continue

        if mode == 'block':
            if c == '*' and nxt == '/':
                mode = 'code'
                i += 2
                col += 1
                continue
            i += 1
            continue

        if mode in ('sq', 'dq'):
            if c == '\\':
                i += 2
                col += 1
                continue
            if (mode == 'sq' and c == "'") or (mode == 'dq' and c == '"'):
                mode = 'code'
            i += 1
            continue

        if mode == 'tpl':
            if c == '\\':
                i += 2
                col += 1
                continue
            if c == '`':
                mode = 'code'
                i += 1
                continue
            if c == '$' and nxt == '{':
                tpl_stack.append(0)
                mode = 'code'
                push('{')
                i += 2
                col += 1
                continue
            i += 1
            continue

        if mode == 'regex':
            if c == '\\':
                i += 2
                col += 1
                continue
            if c == '[':
                mode = 'regex_class'
                i += 1
                continue
            if c == '/':
                mode = 'code'
                i += 1
                continue
            i += 1
            continue

        if mode == 'regex_class':
            if c == '\\':
                i += 2
                col += 1
                continue
            if c == ']':
                mode = 'regex'
            i += 1
            continue

        # ── code ──
        if c == '/' and nxt == '/':
            mode = 'line'
            i += 2
            col += 1
            continue
        if c == '/' and nxt == '*':
            mode = 'block'
            i += 2
            col += 1
            continue
        if c == "'":
            mode = 'sq'
            i += 1
            continue
        if c == '"':
            mode = 'dq'
            i += 1
            continue
        if c == '`':
            mode = 'tpl'
            i += 1
            continue
        if c == '/' and (last_sig in REGEX_PREV or last_sig == '' or word in REGEX_WORDS):
            mode = 'regex'
            i += 1
            continue

        if c in OPEN:
            push(c)
            if c == '{' and tpl_stack:
                tpl_stack[-1] += 1
            last_sig = c
            word = ''
            i += 1
            continue

        if c in CLOSE:
            if c == '}' and tpl_stack:
                if tpl_stack[-1] == 0:
                    # 템플릿 보간 종료
                    tpl_stack.pop()
                    stack.pop()          # 그 '{' 를 닫는다
                    mode = 'tpl'
                    last_sig = '}'
                    word = ''
                    i += 1
                    continue
                tpl_stack[-1] -= 1
            if not stack:
                issues.append(f'{line}:{col} 닫는 괄호 {c!r} 짝이 없습니다')
            else:
                op, ln, cl = stack.pop()
                if OPEN[op] != c:
                    issues.append(f'{line}:{col} {op!r}(줄 {ln})를 {c!r}로 닫았습니다')
            last_sig = c
            word = ''
            i += 1
            continue

        if c.isalnum() or c in '_$':
            word += c
        else:
            word = ''
        if not c.isspace():
            last_sig = c
        i += 1

    if mode in ('sq', 'dq'):
        issues.append(f'{line}:{col} 문자열이 닫히지 않았습니다')
    if mode == 'block':
        issues.append(f'{line}:{col} 주석이 닫히지 않았습니다')
    if mode == 'tpl':
        issues.append(f'{line}:{col} 템플릿 리터럴이 닫히지 않았습니다')
    if mode == 'regex':
        issues.append(f'{line}:{col} 정규식이 닫히지 않았습니다')
    for op, ln, cl in stack:
        issues.append(f'{ln}:{cl} {op!r}가 닫히지 않았습니다')
    return issues


def main(argv):
    root = pathlib.Path(__file__).resolve().parent.parent
    if len(argv) > 1:
        files = [pathlib.Path(a) for a in argv[1:]]
    else:
        files = sorted((root / 'js').glob('*.js')) + [root / 'sw.js']
    bad = 0
    for f in files:
        issues = check(f)
        if issues:
            bad += 1
            print(f'✗ {f}')
            for msg in issues[:20]:
                print('   ', msg)
        else:
            print(f'✓ {f}')
    print(f'\n{len(files)}개 파일 · 문제 {bad}개')
    return 1 if bad else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
