"""完全离线：工作树移除、清理、来源侧提交及合并回执；只操作内存中的合成数据。"""
from workspace_fixture import workspace, button, check, expect, re
import json
import sys

before = "--before" in sys.argv
if before:
    sys.argv.remove("--before")


def repeat(item):
    item.evaluate("el=>{el.click();el.click();el.click()}")


with workspace() as state:
    page = state.page
    page.set_default_timeout(13000)
    button(page, "连接模型").click()
    nav = page.locator(".wb-settings")
    nav.locator('button[data-page="appearance"]').wait_for()
    state.projects = True
    tree = dict(id=201, name="试作", path="D:/fixture/wt", branch="local/demo", parent_project_id=1,
                parent_path="D:/sample/site", dirty=False, ahead=1, behind=2)
    path = "D:/fixture/.retired-201"
    root = "http://local.ui/api/projects/worktrees/"
    page.route("http://local.ui/api/projects/1/worktrees", lambda r: r.fulfill(json=[tree]))
    page.route(root + "201/repos", lambda r: r.fulfill(json=[
        dict(name="主仓库", rel="", branch="main", dirty=True)]))
    seen, snapshots = [], []
    retirement = "pending"
    conflict = True

    def remove(r):
        assert r.request.method == "DELETE" and "force" not in r.request.url
        seen.append("remove-" + retirement)
        if retirement == "pending":
            return r.fulfill(status=409, json={"error": dict(code="http_409", message="留存待登记",
                                                            recovery_required=True, retired_path=path)})
        if retirement == "denied":
            return r.fulfill(status=403, json={"error": dict(code="http_403", message="本机未授权")})
        return r.fulfill(json=dict(ok=True, retained=True, branch="local/demo", branch_deleted=False,
                                   deleted_sessions=0, detached=True, retired_path=path))

    def cleanup(r):
        assert r.request.method == "POST"
        seen.append("cleanup")
        return r.fulfill(json=dict(ok=True, stale=[], skipped=2, cleaned=0))

    def preview(r):
        assert r.request.post_data_json["direction"] == "to_main"
        snapshots.append(f"preview-{len(snapshots)}")
        return r.fulfill(json=dict(ok=True, source_dirty=True, preview_id=snapshots[-1], direction="to_main",
                                   engine="git", base_branch="main", branch="local/demo", has_conflict=False,
                                   files=[dict(path="A.md", status="modified", has_auto_merge=True,
                                               merged="合成记录", conflict=False)]))

    def commit(r):
        assert r.request.post_data_json == dict(side="worktree", repo="")
        seen.append("commit")
        if conflict:
            return r.fulfill(status=409, json={"error": {"message": "请核对暂存区", "code": "http_409"}})
        return r.fulfill(json=dict(ok=True, committed=False, message="没有需要提交的改动"))

    def apply(r):
        seen.append("apply")
        assert r.request.post_data_json == dict(direction="to_main", repo="", preview_id=snapshots[-1],
                                                files=[dict(path="A.md", content="合成记录")])
        return r.fulfill(json=dict(ok=True, committed=True, written=["A.md"]))

    page.route(root + "201", remove)
    page.route(root + "cleanup-stale", cleanup)
    page.route(root + "201/merge/preview", preview)
    page.route(root + "201/merge/apply", apply)
    page.route(root + "201/commit", commit)
    nav.locator('[data-page="worktrees"]').click()
    view = page.locator(".wb-worktrees")
    modal = page.locator(".wb-tree-modal").last
    drop = button(view, "删除")
    confirm = button(modal, "确认删除")
    page.set_viewport_size({"width": 640, "height": 800})
    for retirement in ("pending", "denied"):
        drop.click()
        repeat(confirm)
        expect(modal.get_by_role("alert")).to_contain_text(path if retirement == "pending" else "未获准")
        expect(confirm).to_be_disabled()
        box = modal.get_by_role("checkbox")
        if before:
            print("old checkbox state", box.get_attribute("class"), box.get_attribute("aria-disabled"), flush=True)
        else:
            expect(box).to_be_disabled()
        box.evaluate("el=>el.click()")
        expect(box).to_have_attribute("aria-checked", "false")
        expect(confirm).to_be_disabled()
        check(modal)
        page.screenshot(path=str(state.out / (retirement + ".png")))
        button(modal, "取消").click()
        modal.wait_for(state="hidden")
    retirement = "ok"
    drop.click()
    repeat(confirm)
    modal.wait_for(state="hidden")
    view.get_by_text("目录保留在：" + path, exact=False).wait_for()
    expect(view).to_contain_text("本地分支仍保留")
    expect(view).not_to_contain_text("已删除工作树")
    button(view, "清理失效项").click()
    repeat(button(modal, "确认清理"))
    view.get_by_text("跳过 2 项", exact=False).wait_for()
    expect(view).not_to_contain_text("没有失效")
    check(view)
    assert seen == ["remove-pending", "remove-denied", "remove-ok", "cleanup"], seen
    print("worktree receipts", seen, flush=True)

    page.set_viewport_size({"width": 1380, "height": 900})
    button(view, "合并到主工作区").click()
    source = button(page, "提交并继续")
    repeat(source)
    dialog = page.locator(".wb-merge")
    expect(dialog).to_contain_text("提交未确认")
    expect(dialog).to_contain_text("请核对暂存区")
    submit = dialog.get_by_role("button", name=re.compile("^提交合并"))
    expect(submit).to_be_disabled()
    assert seen.count("commit") == 1 and len(snapshots) == 1
    conflict = False
    button(dialog, "重新检测").click()
    repeat(source)
    expect(dialog).to_contain_text("来源侧仍有未提交的改动")
    expect(submit).to_be_enabled()
    expect(source).not_to_be_visible()
    assert seen.count("commit") == 2 and len(snapshots) == 3
    submit.click()
    confirmMerge = page.get_by_role("dialog", name="提交合并", exact=True)
    repeat(button(confirmMerge, "提交"))
    finish = page.get_by_role("dialog", name="合并完成")
    retirement = "pending"
    repeat(button(finish, "删除工作树"))
    expect(finish.get_by_role("alert")).to_contain_text(path)
    expect(button(finish, "强制删除（丢弃未提交变更）")).to_have_count(0)
    assert seen[4:] == ["commit", "commit", "apply", "remove-pending"], seen
    button(finish, "完成").click()
    finish.wait_for(state="hidden")
    report = {"writes": seen, "previews": snapshots, "force": 0, "skipped": 2}
    (state.out / "retirement.json").write_text(json.dumps(report, indent=2), encoding="utf8")
    print(report, flush=True)
