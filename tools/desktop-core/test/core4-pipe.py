"""plan-core4-1228 独立命名管道验收。正式内核只读能力与指标，按需开启短时间采集，不输出画面、不派发输入。"""
import argparse
import ctypes
from ctypes import wintypes
import json
import hashlib
from pathlib import Path
import statistics
import subprocess
import sys
import threading
import time
import uuid

HOME = Path(__file__).resolve().parents[3]
OUT = HOME / 'tmp/core4-1228'
K = ctypes.WinDLL('kernel32', use_last_error=True)
K.WaitNamedPipeW.argtypes = (wintypes.LPCWSTR, wintypes.DWORD)
K.OpenEventW.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.LPCWSTR)
K.OpenEventW.restype = wintypes.HANDLE
K.SetEvent.argtypes = (wintypes.HANDLE,)
K.CloseHandle.argtypes = (wintypes.HANDLE,)


class Core:
    def __init__(self, binary):
        self.pipe = 'cc_core4_test_' + uuid.uuid4().hex
        self.proc = subprocess.Popen(
            [str(binary.resolve()), 'serve', self.pipe],
            cwd=OUT, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT, creationflags=subprocess.CREATE_NO_WINDOW)
        self.watchdog = threading.Timer(70, self.proc.kill)
        self.watchdog.daemon = True
        self.watchdog.start()
        ready = json.loads(self.proc.stdout.readline())
        assert ready['ready'] and ready['pipe'] == self.pipe and ready['pid'] == self.proc.pid
        path = '\\\\.\\pipe\\' + self.pipe
        assert K.WaitNamedPipeW(path, 4000)
        self.io = open(path, 'r+b', buffering=0)
        self.reader = __import__('io').BufferedReader(self.io)
        self.seq = 0

    def call(self, op, **args):
        self.seq += 1
        req = {'op': op, 'reqId': str(self.seq), **args}
        blob = (json.dumps(req, ensure_ascii=False, separators=(',', ':')) + '\n').encode()
        start = time.perf_counter()
        assert self.io.write(blob) == len(blob)
        reply = json.loads(self.reader.readline(16 * 1024 * 1024))
        assert reply['reqId'] == req['reqId'] and reply['ok']
        return reply['data'], round((time.perf_counter()-start)*1000, 3)

    def cancel(self):
        h = K.OpenEventW(2, False, 'Local\\cc_desktop_cancel_' + str(self.proc.pid))
        assert h, ctypes.get_last_error()
        try:
            assert K.SetEvent(h)
        finally:
            K.CloseHandle(h)

    def close(self):
        try:
            assert self.call('shutdown')[0]['stopping']
            self.io.close()
            self.proc.wait(timeout=4)
            assert self.proc.returncode == 0
        finally:
            if self.proc.poll() is None:
                self.proc.kill()
            self.watchdog.cancel()


def check(revision, stream=False, binary=None, label=None):
    out = OUT / ('desktop-' + revision)
    binary = binary or out/'desktop-core.exe'
    client = Core(binary)
    try:
        assert client.call('ping')[0]['pong']
        caps = client.call('caps')[0]
        status = client.call('stream_status')[0]
        hops = [client.call('ping')[1] for _ in range(40)]
        report = {'sha256': hashlib.sha256(binary.read_bytes()).hexdigest(), 'version': caps['version'], 'features': caps['features'],
                  'status': status, 'median_ping_ms': statistics.median(hops)}
        if revision == 'new':
            assert {'batch','watch_click','cancel_event','dxgi'}.issubset(set(caps['features']))
            assert {'batch','watch_click'}.issubset(set(caps['ops']))
            assert status['thumb'] == [320, 180]
            invalid, _ = client.call('batch', actionId='none', steps=[], thenObserve=False)
            assert invalid['aborted'] and invalid['completed_steps'] == 0
            bad, _ = client.call('watch_click', mode='region', region=[-1], thenObserve=False)
            assert bad['aborted'] and not bad['dispatched']
            if stream:
                # plan-core4-1228：只核实计数与采集路径，不调用截图接口，不持久化桌面像素。
                client.call('stream_start',ttlMs=4000)
                polls=[]
                for _ in range(12):
                    time.sleep(.14)
                    metrics=client.call('stream_status')[0]
                    polls.append(metrics['pollMs'])
                assert client.call('stream_stop')[0]['stopped']
                report['capture']={k:metrics[k] for k in ['backend','fallback','frameSeq','thumb','dxgiFrames','dirtyCount','moveCount']}
                report['capture']['median_poll_ms']=statistics.median(polls)
                assert metrics['frameSeq']>1, report['capture']
                ready=[]
                for i in range(3):
                    client.call('stream_start',ttlMs=2500)
                    time.sleep(.28)
                    state=client.call('stream_status')[0]
                    ready.append([state['frameSeq'],state['guardReady']])
                    assert state['active'] and state['guardReady'] and state['frameSeq']>metrics['frameSeq'],ready
                    assert client.call('stream_stop')[0]['stopped']
                    metrics=state
                report['restarted']=ready
            client.cancel()
            assert client.call('stream_status')[0]['cancelled']
        (OUT/('pipe-'+(label or revision)+'.json')).write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf-8')
        print(json.dumps(report, ensure_ascii=False))
    finally:
        client.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('revision', choices=['baseline','new'])
    parser.add_argument('--stream',action='store_true')
    parser.add_argument('--binary',type=Path)
    parser.add_argument('--label',choices=['prod','package'])
    args=parser.parse_args()
    check(args.revision,args.stream,args.binary,args.label)
