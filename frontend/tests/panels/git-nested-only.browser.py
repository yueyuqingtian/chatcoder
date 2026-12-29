"""Source-only V48 check for the ordinary Vue workbench, with synthetic Git responses."""
from playwright.sync_api import expect
from panel_fixture import open_panel, root, status

nested = "packages/only-repo"
sha = "a" * 40
record = dict(sha=sha, short="aaaaaaa", author="Synthetic", date="2026-12-18T08:00:00Z",
              subject="nested-only history", parents=[], refs=[])
targeted = {"/api/git/status", "/api/git/log", "/api/git/commit", "/api/git/commit/diff",
            "/api/git/branches", "/api/git/stashes", "/api/git/stash/show"}

def api(method, path, args, _request):
    if method != "GET":
        return None
    if path == "/api/git/repos":
        return [dict(rel=nested, name="only-repo", path=root + "/" + nested, is_root=False,
                     branch="nested-only", detached=False, ahead=0, behind=0, changes=0)]
    if path in targeted and args.get("repo") != nested:
        raise AssertionError("nested-only view issued an unscoped Git request: " + path)
    if path == "/api/git/status":
        return dict(status(), branch="nested-only")
    if path == "/api/git/log":
        return [record]
    if path == "/api/git/commit":
        return dict(record, additions=1, deletions=0, merge=False, email="", message="nested-only history",
                    files=[dict(path="note.md",code="M",additions=1,deletions=0)])
    if path == "/api/git/commit/diff":
        return dict(path="note.md",text="@@ -1 +1 @@\n-old\n+only-repo note\n",truncated=False,binary=False,new=False)
    if path == "/api/git/branches":
        return dict(local=[dict(name="nested-only",current=True)],remote=[])
    if path == "/api/git/stashes":
        return []

with open_panel("git",api,ordinary=True) as env:
    panel = env.panel.locator(".wb-git")
    expect(panel.locator(".gp-branch-label")).to_have_text("nested-only")
    panel.get_by_role("tab",name="历史",exact=True).click()
    panel.locator(".gp-hist-row").click()
    panel.locator(".gp-cv-file").click()
    expect(panel.get_by_role("region",name="文件差异",exact=True)).to_contain_text("only-repo note")
    panel.get_by_role("tab",name="分支",exact=True).click()
    expect(panel.locator(".gp-list-row")).to_contain_text("nested-only")
    panel.get_by_role("tab",name="贮藏",exact=True).click()
    # Wait for the visible pane's empty state before reading the intercepted requests.
    expect(panel.get_by_text("还没有贮藏记录",exact=True)).to_be_visible()
    seen = [(method,path,q) for method,path,q in env.requests if path in targeted or path == "/api/git/repos"]
    assert seen and seen[0][1] == "/api/git/repos", seen
    assert all(method == "GET" for method, _, _ in seen), seen
    assert {path for _, path, _ in seen} >= ((targeted - {"/api/git/stash/show"}) | {"/api/git/repos"}), seen
    assert all(q.get("project_id") == "1" for _, _, q in seen), seen
    sessions = {q.get("session_id") for _, _, q in seen}
    assert len(sessions) == 1 and all(sid and sid.isascii() and sid.isdecimal() and int(sid) > 0 for sid in sessions), seen
