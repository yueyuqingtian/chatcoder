"""把一次发布的主差分、专项夹具和默认后端实测合并为逐方法证据表，不把登记当成兼容。

先在指定冻结 EXE 运行 tools/bench-http-proof.py、tools/bench-native-desktop.py --reveal-guards
和 20 轮主差分。这里只读取经过核对的纯模板产物；重新跑默认 Python 的空库入口。
"""
import argparse
from collections import Counter, defaultdict
import csv
from hashlib import sha256
import io
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile

TOOLS = Path(__file__).resolve().parent
CONTRACT = TOOLS.parent / "server-rs" / "contracts.tsv"
EXTRA = "PATCH /api/exec-policy/{rule_id}"
SAMPLES = {
    "GET /api/git/sync/progress":"200 空闲",
    "GET /api/sessions/{session_id}/bg-processes":"200 空列表",
    "POST /api/debug/breakpoints":"200 未连接",
    "GET /api/collaboration/accounts":"200 空快照",
    "POST /api/db/connections/{conn_id}/test":"404 无记录",
}
REQUIRED = {"idea","addon","catalog","chat","rooms","inputs","steps","programs","uploads",
            "commit","worktree","retire","apply","advice"}


def scope(group, method, path):
    """只列已知限制；无额外说明不等于所有分支或所有生产环境已通过。"""
    if path.startswith("/api/collaboration/accounts"):
        return "只读额度快照或修改备注，无登录和实时额度"
    if group=="collaboration" and "/rooms" in path:
        return "本机单文本成员和回环模型，非跨账号协作"
    if "/worktree" in path:
        if path.endswith("/merge/ai") or path.endswith("/merge/ai-all"):
            return "受管本机冲突建议，非远端模型执行"
        if method=="DELETE" or path.endswith("/cleanup-stale"):
            return "受管单仓可恢复退役或清理失效登记，不强删"
        if path.endswith("/commit"):
            return "受管双树、完整普通文本提交，不隐式纳入未跟踪文件"
        return "受管单仓合成双树，未覆盖多仓或任意工作目录"
    if path.startswith("/api/git/sync"):
        return "宿主限定的匿名单分支抓取，无拉取合并、推送或私有访问"
    if group=="git" and method!="GET":
        return "本机合成仓变更，不操作远端"
    if group=="debug" and "/idea/" in path:
        return "授权本机项目元数据，不连接运行中的 IDE"
    if path=="/api/utils/open-path":
        return "只测受限拒绝；宿主启用后的资源管理器定位待桌面验收"
    if path=="/api/utils/pick-directory":
        return "仅验证禁用态和参数；200 为 unsupported，未弹窗"
    if path in ("/api/desktop/status","/api/desktop/probe"):
        return "合成管道和桌面替身，未操作真实窗口"
    if group in ("community","market"):
        return "离线清单和受信包，非在线社区"
    if path.endswith("/install-git") or path=="/api/skills/repos/{repo_id}/sync":
        return "本机只读智能 HTTP 与离线镜像，未连公网或私有仓"
    if group=="plugins":
        return "声明清单与本机登记，未运行第三方代码"
    if group in ("microapps","microapps-ext"):
        return "合成包的清单、校验和导入，不运行脚本"
    if group=="skills-mcp" and (path.endswith(("scan","refresh-tools","import","import-local"))):
        return "宿主授权目录或回环目录，未执行任意外部工具"
    if group=="providers" and path.endswith(("/scan","/test")):
        return "仅合成无凭据回环接口"
    if group=="providers" and method!="GET":
        return "合成目录维护，不操作真实供应商账号"
    if group=="workflows" and method!="GET":
        return "本地模板或回环模型的合成 DAG，非外部执行环境"
    if (group=="turns" and method!="GET") or path.endswith(("/accept","/run","/consolidate")):
        return "本机合成状态及受限模型或文件操作"
    if group=="db":
        return "策略及连接登记，未向真实数据库发起连接"
    if group=="upload":
        return "受限文件与格式，非任意文档"
    if group=="diagnostics":
        return "引擎相关字段和测试进程数据，不等于生产设备诊断"
    return ""


def needed(group, key):
    if group=="git":
        return "原服务同步状态与远端访问"
    if group=="debug":
        return "原服务调试生命周期；未接真实进程"
    if group=="sessions":
        return "原服务后台任务登记及控制"
    if group=="db":
        return "实际数据库连接需另备获准测试环境"
    if group=="collaboration" and "switch-resume" in key:
        return "原协作引擎接续"
    return "账号或服务商专属能力；未使用真实账号"


def digest(file):
    return sha256(file.read_bytes()).hexdigest()


def evidence(args, allowed, sha):
    grouped = defaultdict(dict)
    manifest = {}
    def add(case, key, values):
        assert key in allowed and case not in grouped[key]
        assert len(values)==4 and all(type(v) is int and v>=0 for v in values)
        grouped[key][case] = values

    for folder in args.proof:
        assert re.fullmatch(r"chatcoder-proof-[0-9a-f]{32}",folder)
        file = Path(tempfile.gettempdir()).resolve()/folder/"proof.json"
        doc = json.loads(file.read_bytes())
        assert doc["sha256"]==sha and doc["case"] not in manifest and doc["service_count"]>0
        case = doc["case"]
        assert re.fullmatch(r"[a-z-]+",case)
        assert re.fullmatch(r"[a-z-]+",doc["script"])
        manifest[case] = {"tool":"bench-"+doc["script"]+".py","instances":doc["service_count"],
                          "proof_sha256":digest(file)}
        for key, values in doc["routes"].items():
            add(case,key,values)
    required = REQUIRED | ({"sync"} if "POST /api/git/sync" in allowed else set())
    assert required <= manifest.keys(), required - manifest.keys()
    report = json.loads(args.desktop.read_text(encoding="utf-8-sig"))
    assert report["exe_sha256"]==sha
    totals = defaultdict(lambda:[0,0,0,0])
    for label, n in report["cases"].items():
        verb, route, status = label.split()
        assert type(n) is int and n>0
        index = {"2":0,"4":1,"5":2}[status[0]]
        totals[verb+" /api/"+route][index] += n
    for key, summary in totals.items():
        add("desktop",key,summary)
    manifest["desktop"] = {"tool":"bench-native-desktop.py --reveal-guards","proof_sha256":digest(args.desktop)}
    return grouped,manifest


def main():
    if not __debug__:
        raise SystemExit("请启用断言")
    cli = argparse.ArgumentParser()
    for name in ("exe","timing","desktop","output"):
        cli.add_argument("--"+name,type=Path,required=True)
    cli.add_argument("--proof",nargs="+",required=True)
    args = cli.parse_args()
    exe = args.exe.resolve(strict=True)
    sha = digest(exe)
    with CONTRACT.open(encoding="utf8") as f:
        source = list(csv.DictReader(f,delimiter="\t"))
    contracts = {r["method"]+" "+r["path"]:r["group"] for r in source if r["method"]!="WS"}
    assert len(contracts)==402 and len(source)==406
    live = json.loads(subprocess.check_output([exe,"--routes"],timeout=15))
    active = {r["method"]+" "+r["path"] for r in live["routes"] if r["method"]!="WS"}
    assert active <= contracts.keys() and len(active)+4==live["registered"]
    legacy = json.loads(subprocess.check_output([sys.executable,"-I","-X","utf8","-B",
        TOOLS/"bench-route-compat.py","--exe",exe],timeout=180))
    assert legacy["sha256"]==sha and legacy["native_registered"]==len(active)
    assert legacy["legacy_openapi"]==402 and legacy["legacy_fixture"]=={"success":4,"missing_record":1}
    with args.timing.open(encoding="utf-8-sig") as f:
        rows = list(csv.DictReader(f))
    source_rows = {r["方法"]+" "+r["模板"]:r for r in rows if r["方法"]!="WS"}
    assert len(rows)==406 and source_rows.keys()==contracts.keys()
    assert active=={k for k,v in source_rows.items() if v["状态"]!="未注册"}
    grouped,manifest = evidence(args, active|{EXTRA}, sha)
    buffer = io.StringIO()
    writer = csv.writer(buffer,lineterminator="\n")
    writer.writerow(["方法","模板","分组","服务形态","验证结论","限定范围或缺口","主矩阵一致成功场景",
                     "主矩阵一致4xx场景","专项2xx次数","专项4xx次数","专项5xx次数","专项快照次数",
                     "专项夹具(2xx/4xx/5xx/快照)","默认服务独立空库实测","双方20热轮","Rust热P95ms","Python热P95ms"])
    modes,outcomes = Counter(),Counter()
    for key,group in contracts.items():
        method,path = key.split()
        row = source_rows[key]
        assert row["分组"]==group and int(row["异常场景"])==0 and row["状态"]!="差分未通过"
        ok = int(row["一致成功场景"])
        bad = int(row["一致4xx场景"])
        checks = grouped.get(key,{})
        sums = [sum(v[i] for v in checks.values()) for i in range(4)]
        evidence_text = "; ".join(k+":"+ "/".join(map(str,v)) for k,v in sorted(checks.items()))
        hot = all(int(row[lane+"热次数"] or 0)>=20 for lane in ("Rust","Python"))
        comment = scope(group,method,path)
        if key not in active:
            assert not (ok or bad or checks)
            mode,result,comment = "原服务专属","候选未接入",needed(group,key)
        else:
            mode = "受限原生" if comment else "原生候选"
            if path=="/api/utils/pick-directory":
                result="仅禁用态与拒绝"
            elif ok:
                result="含主差分成功"
            elif sums[0]:
                result="含专项成功"
            elif bad or sums[1]:
                result="仅拒绝分支"
            else:
                result="待补样本"
        modes[mode] += 1
        outcomes[result] += 1
        writer.writerow([method,path,group,mode,result,comment,ok,bad,*sums,evidence_text,
                         SAMPLES.get(key,"仅列入OpenAPI" if not ok and not bad else "另见主矩阵"),
                         "是" if hot else "否",row["Rust热P95ms"] if hot else "",row["Python热P95ms"] if hot else ""])
    summary = {"exe_sha256":sha,"timing_sha256":digest(args.timing),"extra":EXTRA,"legacy":legacy,
               "method_path_modes":dict(modes),"evidence":dict(outcomes),"fixtures":manifest}
    assert sha==digest(exe)
    args.output.mkdir(exist_ok=False)
    csv_out = args.output/"http-coverage.csv"
    csv_out.write_text(buffer.getvalue(),encoding="utf-8-sig",newline="")
    summary["matrix_sha256"] = digest(csv_out)
    (args.output/"http-evidence.json").write_text(json.dumps(summary,indent=2,ensure_ascii=False)+"\n",encoding="utf8")
    print(dict(modes),dict(outcomes),summary["matrix_sha256"])


if __name__=="__main__":
    main()
