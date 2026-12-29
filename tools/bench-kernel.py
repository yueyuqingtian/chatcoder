"""plan-20261217-kernel。只启动本地子进程，测试数据和用户数据完全分开。"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
from hashlib import sha256
from http.client import HTTPConnection
import json
from math import ceil
import os
from pathlib import Path
import sqlite3
import subprocess
from threading import Barrier
from time import perf_counter

ROOT = Path(__file__).resolve().parents[1]


def digest(path):
    return sha256(path.read_bytes()).hexdigest()


def seed(root):
    project = root / 'sample'
    project.mkdir()
    (project / 'notes.md').write_text('# 侧栏与编辑器\n', encoding='utf8')
    db = root / 'sample.db'
    with closing(sqlite3.connect(db)) as con, con:
        assert con.execute('pragma journal_mode=WAL').fetchone() == ('wal',)
        con.executescript((ROOT / 'server-rs/sql/tables.sql').read_text(encoding='utf8'))
        con.executescript((ROOT / 'server-rs/sql/indexes.sql').read_text(encoding='utf8'))
        con.execute("""INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree)
            VALUES(1,'工作台示例',?,0,0,0,0)""", (str(project),))
        con.execute("""INSERT INTO models(id,name,provider,base_url,intelligence_level,source_type,
            is_active,is_multimodal,api_format,reasoning_efforts)
            VALUES(1,'本机测试模型','local','http://127.0.0.1:1/v1',3,'custom',1,0,'openai','["low","high"]')""")
        con.executemany("""INSERT INTO sessions(id,title,project_id,model_id,status,pinned,permission_mode,
            last_prompt_tokens,goal_status,goal_turns_used,updated_at)
            VALUES(?,?,1,1,'active',0,'agent',0,'none',0,?)""",
            [(i, f'工作记录 {i:04}', f'2026-12-{17 if i <= 16 else 16}T12:00:{59-i%60:02}Z') for i in range(1, 2001)])
        con.executemany("""INSERT INTO messages(id,session_id,sender_type,msg_type,content,token_usage,deleted)
            VALUES(?,?,?,'text',?,0,0)""", (
                (s * 10000 + i, s, 'user' if i % 2 else 'agent', json.dumps(
                    {'text': f'record-{s:02}-{i:04} ' + ('请核对这条记录。' if i % 2 else '已核对当前会话的记录。')},
                    ensure_ascii=False)) for s in range(1, 17) for i in range(1, 2001)))
        assert con.execute('pragma integrity_check').fetchone() == ('ok',)
    return db


@contextmanager
def service(exe, root, db):
    env = {**os.environ, 'CHATCODER_SQLITE': str(db), 'SERVER_PORT': '0', 'USERPROFILE': str(root),
           'HOME': str(root), 'APPDATA': str(root), 'LOCALAPPDATA': str(root), 'GIT_CONFIG_NOSYSTEM': '1'}
    with (root / 'rust.log').open('w', encoding='utf8') as log:
        child = subprocess.Popen([exe, '--writable', '--add-indexes'], env=env, cwd=root, stdout=subprocess.PIPE,
                                 stderr=log, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        try:
            ready = json.loads(child.stdout.readline())
            assert ready['pid'] == child.pid and ready['engine'] == 'rust' and ready['writable']
            yield ready['port']
        finally:
            if child.poll() is None:
                child.terminate()
            child.wait(timeout=10)


def series(port, db, n, repeats):
    start = Barrier(n, timeout=15)

    def lane(s):
        output = []
        with closing(HTTPConnection('127.0.0.1', port, timeout=10)) as conn:
            start.wait()
            for k in range(repeats):
                name = ['page', 'detail', 'search', 'patch'][k % 4]
                path = f'/api/sessions/{s}'
                if name == 'page':
                    path = f'/api/turns/sessions/{s}/messages/page?limit=80'
                if name == 'search':
                    path = f'/api/turns/sessions/{s}/messages/search?q=record-{s:02}-1999'
                write = name == 'patch'
                value = f'qa-{n}-{s}-{k}'
                t = perf_counter()
                conn.request('PATCH' if write else 'GET', path, json.dumps({'title': value}) if write else None,
                             {'Content-Type': 'application/json'})
                res = conn.getresponse()
                raw = res.read()
                duration = (perf_counter() - t) * 1000
                assert res.status == 200, (path, res.status, raw[:160])
                obj = json.loads(raw)
                if name in ('page', 'search'):
                    items = obj['items']
                    assert len(items) == (80 if name == 'page' else 1), (name, len(items))
                    assert items[-1]['id'] == s * 10000 + (2000 if name == 'page' else 1999)
                    assert all((item['id'] // 10000) == s for item in items)
                else:
                    assert obj['id'] == s and (not write or obj['title'] == value)
                output.append([s, k, name, round(duration, 3), len(raw)])
        return output

    with ThreadPoolExecutor(n) as pool:
        begun = perf_counter()
        rows = [r for seq in pool.map(lane, range(1, n + 1)) for r in seq]
        elapsed = perf_counter() - begun
    with closing(sqlite3.connect(db.as_uri() + '?mode=ro', uri=True)) as con:
        for s in range(1, n + 1):
            assert con.execute('select title from sessions where id=?', (s,)).fetchone()[0] == f'qa-{n}-{s}-{repeats-1}'
    stats = {}
    for name in ('page', 'detail', 'search', 'patch'):
        values = sorted(r[3] for r in rows if r[2] == name and r[1] >= 4)
        stats[name] = {f'p{q}': values[ceil(len(values) * q / 100) - 1] for q in (50, 95, 99)}
    return dict(concurrency=n, rps=round(len(rows)/elapsed, 1), hot=stats, samples=rows)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('exe', type=Path)
    parser.add_argument('out', type=Path)
    parser.add_argument('--cycles', type=int, default=25)
    args = parser.parse_args()
    if not __debug__ or args.cycles < 2:
        parser.error('需启用断言并至少测两轮')
    exe = args.exe.resolve(strict=True)
    root = args.out.resolve()
    root.mkdir(parents=True, exist_ok=False)
    db = seed(root)
    summary = dict(exe=digest(exe), seed=digest(db), script=digest(Path(__file__)), runs=[])
    with service(exe, root, db) as port:
        for n in (1, 4, 8, 16):
            result = series(port, db, n, 4 * args.cycles)
            samples = result.pop('samples')
            (root / f'{n}.json').write_text(json.dumps(samples), encoding='utf8')
            print(result, flush=True)
            summary['runs'].append(result)
    (root / 'summary.json').write_text(json.dumps(summary, indent=2), encoding='utf8')
