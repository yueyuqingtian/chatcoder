"""RC3 Vue-only, all-mocked #1–3 receipt and geometry checks; no Rust or real accounts."""
from argparse import ArgumentParser
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import stat
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright
from fixture import Catalog, model


NAME = "合成新增回执模型"
CORRECTED = "合成纠正后模型"
CONTEXT = 32000
OWNER, EXISTING, TARGET, OTHER = 1, 1, 9001, 9002
BROWSER_SWITCHES = [
    "--disable-background-networking", "--disable-component-update",
    "--disable-sync", "--no-proxy-server", "--disable-quic",
    "--host-resolver-rules=MAP * ~NOTFOUND",
]


def pinned_system_chrome(expected):
    if os.name != "nt" or not expected or not re.fullmatch(r"[a-f0-9]{64}", expected):
        raise RuntimeError("System Chrome requires an exact lowercase --chrome-sha on Windows")
    exe = Path(r"C:\Program Files\Google\Chrome\Application\chrome.exe")
    if exe.resolve(strict=True) != exe:
        raise RuntimeError("System Chrome did not resolve to the exact Program Files path")
    for parent in exe.parents:
        attrs = parent.lstat().st_file_attributes
        if attrs & stat.FILE_ATTRIBUTE_REPARSE_POINT or not parent.is_dir():
            raise RuntimeError("System Chrome parent is not an ordinary directory")
    before = exe.lstat()
    if not stat.S_ISREG(before.st_mode) or before.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        raise RuntimeError("System Chrome is not an ordinary executable")
    with exe.open("rb") as fh:
        opened = os.fstat(fh.fileno())
        identity = (opened.st_dev, opened.st_ino, opened.st_size, opened.st_mtime_ns)
        if identity != (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns):
            raise RuntimeError("System Chrome file identity changed on open")
        digest = sha256(fh.read()).hexdigest()
        after = os.fstat(fh.fileno())
        if identity != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns) or digest != expected:
            raise RuntimeError("System Chrome executable changed or does not match --chrome-sha")
    return exe, identity


def current_hashes(dist, expected):
    def hash_file(p):
        assert p.is_file() and not p.is_symlink() and p.resolve().is_relative_to(dist.parent)
        return sha256(p.read_bytes()).hexdigest()

    graph = dist.parent / "native-graph.json"
    candidate = json.loads(graph.read_text(encoding="utf-8-sig"))
    assert candidate["sourceSha256"] == expected and candidate["react"] == []
    chunks = candidate["chunks"]
    assert chunks and len(chunks) == len({r["file"] for r in chunks})
    for row in chunks:
        part = dist / row["file"]
        assert part.resolve().is_relative_to(dist) and hash_file(part) == row["sha"]
    return {"source": expected, "graph": hash_file(graph), "entry": hash_file(dist/"index.html"),
            "chunks": len(chunks), "script": sha256(Path(__file__).read_bytes()).hexdigest()}


class ReceiptCatalog(Catalog):
    """Allow only one model mutation route; all failure/commit decisions are in memory."""

    def __init__(self, dist, case):
        super().__init__(dist)
        self.rows[OWNER] = self.rows[OWNER][:2]
        self.case = case
        self.mode = "original"
        self.model_reads = []
        self.posts = []

    def route(self, route):
        request = route.request
        url, verb = urlsplit(request.url), request.method
        if url.scheme not in {"http", "https"} or url.netloc != "local.ui":
            return self.block(route)
        if url.path == "/api/providers/1/models" and verb == "GET":
            if self.mode == "offline":
                self.model_reads.append([self.mode, 503])
                return route.fulfill(status=503, json={"detail": "合成目录暂时不可读"})
            rows = self.rows[OWNER]
            if self.mode == "wrong-id":
                rows = [dict(row, id=OTHER) if row["id"] == TARGET else row for row in rows]
            if self.mode == "wrong-fields":
                rows = [dict(row, context_window=64000) if row["id"] == TARGET else row for row in rows]
            self.model_reads.append([self.mode, 200])
            return route.fulfill(json=rows)
        if url.path.startswith("/api/") and verb != "GET":
            if url.path != "/api/models" or verb != "POST" or self.case == "geometry":
                return self.block(route)
            body = request.post_data_json
            assert isinstance(body, dict) and set(body) <= {
                "name", "provider_id", "provider", "api_format", "context_window",
                "is_active", "is_multimodal", "reasoning_efforts",
            }
            assert body["provider_id"] == OWNER and body["context_window"] == CONTEXT
            expected = CORRECTED if self.case == "rejected" and self.posts else NAME
            assert body["name"] == expected and body["is_active"] is True
            self.posts.append([body["name"], body["provider_id"], body["context_window"]])
            if self.case == "rejected" and len(self.posts) == 1:
                return route.fulfill(status=422, json={"detail": "合成校验错误：请纠正名称"})
            assert len(self.posts) == (2 if self.case == "rejected" else 1), "unexpected replay"
            assert not any(row["id"] == TARGET for row in self.rows[OWNER])
            saved = dict(model(TARGET, OWNER, body["name"]), **body)
            self.rows[OWNER].append(saved)
            if self.case == "unconfirmed":
                self.mode = "offline"
            return route.fulfill(status=201, json=saved)
        return super().route(route)


def button(root, label):
    return root.get_by_role("button", name=label, exact=True)


def prepare(browser, dist, case, theme="light"):
    p = browser.new_page(viewport={"width": 1380, "height": 900}, service_workers="block",
                         offline=True, color_scheme=theme, reduced_motion="reduce")
    db = ReceiptCatalog(dist, case)
    db.install(p)
    p.goto("http://local.ui/index.html", timeout=30_000)
    expect(p.locator("[data-native-shell=vue][data-route=home]")).to_be_visible()
    p.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
    nav = p.locator('.wb-settings button[data-page="models"]')
    nav.press("Enter")
    expect(nav).to_have_attribute("aria-current", "page")
    root = p.locator(".wb-models")
    expect(root.locator(f"[data-model='{EXISTING}']")).to_be_visible()
    return p, db, root, p.locator(".wb-model-dialog:visible")


def fill(dialog, name):
    dialog.get_by_role("textbox", name="模型名称 / ID").fill(name)
    dialog.get_by_role("textbox", name="上下文窗口").fill(str(CONTEXT))


def assert_saved(root, db, name):
    expect(root.locator(f"[data-model='{TARGET}']")).to_contain_text(name)
    same = [row for row in db.rows[OWNER] if row["name"] == name]
    assert len(same) == 1 and same[0]["id"] == TARGET and same[0]["context_window"] == CONTEXT
    assert not db.errors and not db.blocked, [db.errors, db.blocked]


def receipt(browser, dist, out, case):
    p, db, root, dialog = prepare(browser, dist, case)
    try:
        button(root, "添加模型").click()
        fill(dialog, NAME)
        button(dialog, "创建").click()
        expect(dialog.locator("[role=alert]")).to_be_visible()
        assert db.posts == [[NAME, OWNER, CONTEXT]]
        if case == "rejected":
            assert not any(row["id"] == TARGET for row in db.rows[OWNER])
            expect(button(dialog, "创建")).to_be_enabled()
            expect(dialog.get_by_role("textbox", name="模型名称 / ID")).to_have_value(NAME)
            expect(button(root, "核对新增结果")).to_have_count(0)
            fill(dialog, CORRECTED)
            button(dialog, "创建").click()
            expect(dialog).to_have_count(0)
            assert db.posts == [[NAME, OWNER, CONTEXT], [CORRECTED, OWNER, CONTEXT]]
            assert_saved(root, db, CORRECTED)
        else:
            assert ["offline", 503] in db.model_reads
            expect(dialog.locator("[role=status]")).to_contain_text("不会再次提交")
            expect(button(dialog, "创建")).to_have_count(0)
            # Same scope, reopen the draft after a failed post-commit GET without reissuing POST.
            button(dialog, "取消").click()
            button(root, "核对新增结果").click()
            expect(dialog.get_by_role("textbox", name="模型名称 / ID")).to_have_count(0)
            for mode in ("wrong-id", "wrong-fields"):
                db.mode = mode
                prior = len(db.model_reads)
                button(dialog, "核对结果").click()
                expect(dialog.locator("[role=alert]")).to_be_visible()
                expect(button(dialog, "核对结果")).to_be_enabled()
                assert db.model_reads[prior:] == [[mode, 200]], db.model_reads
                assert db.posts == [[NAME, OWNER, CONTEXT]]
            p.screenshot(path=str(out/"model-pending-read-only.png"))
            db.mode = "confirmed"
            prior = len(db.model_reads)
            button(dialog, "核对结果").click()
            expect(dialog).to_have_count(0)
            assert ["confirmed", 200] in db.model_reads[prior:]
            assert db.posts == [[NAME, OWNER, CONTEXT]]
            assert_saved(root, db, NAME)
        return {"posts": len(db.posts), "ownedId": TARGET, "catalogReads": db.model_reads}
    finally:
        p.close()


GEOMETRY = """group => {
  const r = group.getBoundingClientRect(), style = getComputedStyle(group);
  const rows = [...group.children].map(x => x.getBoundingClientRect()).filter(x=>x.width && x.height);
  return {group:[r.left,r.top,r.right,r.bottom], rects:rows.map(x=>[x.left,x.top,x.right,x.bottom]),
    row:Number.parseFloat(style.rowGap), col:Number.parseFloat(style.columnGap), justify:style.justifyContent,
    width:innerWidth};
}"""


def group_geometry(locator, n, right=False):
    expect(locator).to_be_visible()
    g = locator.evaluate(GEOMETRY)
    assert len(g["rects"]) == n and g["row"] >= 3 and g["col"] >= 3, g
    for i, a in enumerate(g["rects"]):
        assert a[0] >= -1 and a[2] <= g["width"]+1, g
        for b in g["rects"][i+1:]:
            x = min(a[2], b[2])-max(a[0], b[0])
            y = min(a[3], b[3])-max(a[1], b[1])
            assert (y <= -g["row"]+1 or x <= -g["col"]+1), g
    if right:
        assert g["justify"] == "flex-end", g
        assert abs(g["group"][2]-max(r[2] for r in g["rects"])) <= 2, g
    return g


def spacing(browser, dist, out):
    measures = {}
    for theme in ("light", "dark"):
        p, db, root, dialog = prepare(browser, dist, "geometry", theme)
        try:
            p.evaluate("""mode => { document.documentElement.dataset.theme=mode }""", theme)
            for width in (1380, 640):
                p.set_viewport_size({"width": width, "height": 850})
                supplier = root.locator(".wb-model-tools")
                tools = root.locator(".wb-model-list-tools")
                expect(button(supplier, "删除供应商")).to_be_visible()
                expect(button(tools, "批量管理")).to_be_visible()
                expect(button(tools, "添加模型")).to_be_visible()
                widths = {"supplier": group_geometry(supplier, 3), "models": group_geometry(tools, 3)}
                root.locator(f"[data-model='{EXISTING}']").get_by_role("button", name=re.compile("^编辑模型 ")).click()
                expect(button(dialog, "取消")).to_be_visible()
                expect(button(dialog, "保存")).to_be_visible()
                widths["footer"] = group_geometry(dialog.locator(".wb-model-dialog-actions"), 2, right=True)
                p.screenshot(path=str(out/f"model-editor-{theme}-{width}.png"))
                button(dialog, "取消").click()
                expect(dialog).to_have_count(0)
                measures[f"{theme}-{width}"] = widths
            assert not db.posts and not db.errors and not db.blocked, [db.errors, db.blocked]
        finally:
            p.close()
    return measures


if __name__ == "__main__":
    cli = ArgumentParser(description=__doc__)
    cli.add_argument("dist", type=Path, help="Frozen Vue dist/; sibling native-graph.json is required")
    cli.add_argument("out", type=Path, help="New empty evidence directory, outside the frozen candidate")
    cli.add_argument("--source-sha", required=True)
    cli.add_argument("--browser", choices=("playwright", "system-chrome"), default="playwright")
    cli.add_argument("--chrome-sha", help="Independent SHA-256 for the installed Program Files Chrome; opt-in only")
    args = cli.parse_args()
    if not __debug__ or not re.fullmatch(r"[a-f0-9]{64}", args.source_sha):
        raise RuntimeError("An unoptimized Python run and exact candidate --source-sha are required")
    if args.chrome_sha and args.browser != "system-chrome":
        cli.error("--chrome-sha is only for --browser system-chrome")
    chrome = pinned_system_chrome(args.chrome_sha) if args.browser == "system-chrome" else None
    dist = args.dist.resolve(strict=True)
    assert dist.is_dir() and not args.out.resolve().is_relative_to(dist.parent)
    baseline = current_hashes(dist, args.source_sha)
    args.out.mkdir(parents=True, exist_ok=False)
    report = {"fixture": "Vue DOM + in-memory catalog only; no Rust, TA3, or provider", "identity": baseline,
              "browser": args.browser, "chromeSha256": args.chrome_sha, "pass": False}
    try:
        with sync_playwright() as pw:
            # launch(), not launch_persistent_context(): Playwright creates the process profile
            # and each page gets a new offline context. No connection to an existing Chrome.
            options = {"channel": "chrome", "executable_path": str(chrome[0])} if chrome else {}
            b = pw.chromium.launch(headless=True, args=BROWSER_SWITCHES, **options)
            try:
                if chrome and pinned_system_chrome(args.chrome_sha) != chrome:
                    raise RuntimeError("System Chrome identity changed during launch")
                report["browserVersion"] = b.version
                report["unconfirmed"] = receipt(b, dist, args.out, "unconfirmed")
                report["rejected"] = receipt(b, dist, args.out, "rejected")
                report["geometry"] = spacing(b, dist, args.out)
            finally:
                b.close()
        assert current_hashes(dist, args.source_sha) == baseline
        report["pass"] = True
    finally:
        (args.out/"result.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
