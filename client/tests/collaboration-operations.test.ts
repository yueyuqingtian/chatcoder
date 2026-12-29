import assert from "node:assert/strict";
import type { GitStatusOut } from "../src/api/client";
import type { Job, Round, Tool } from "../src/components/collaboration/model";
import {
  changedByJob, collectChanges, operationKind, operationPaths, operationTree, projectFile,
} from "../src/components/collaboration/operations";

const root = "D:\\Demo";
const tool = (name: string, key: string, path?: string): Tool => ({
  key, name, path, args: "", output: "", state: "done", started: 100, ended: 110,
});
const read = tool("view_file", "view", "D:\\Demo\\src\\a.ts");
const write = { ...tool("apply_patch", "edit", "D:\\Demo\\src\\a.ts"), diff: "--- a/src/a.ts\n+++ b/src/a.ts\n@@\n-old\n+new\n+added" };
const writeAgain = { ...tool("replace_file_content", "again"), args: '{"TargetFile":"src/a.ts"}' };
const stopped = { ...tool("fs_write", "stop", "c.txt"), state: "failed" as const };
const shell = tool("terminal_exec", "cmd", "D:\\Demo\\cwd");
const job: Job = {
  agent: "codex", state: "done", text: "完成", stage: "", continued: true,
  files: ["src/A.TS", "c.txt", "../escape", "src/b.ts"], tools: [read, shell, write, writeAgain, stopped],
};
assert.equal(projectFile("d:\\demo\\src\\a.ts", root), "src/a.ts");
assert.equal(projectFile("d:\\demo2\\a.ts", root), "");
assert.equal(projectFile("src/../../escape.txt", root), "");
assert.equal(projectFile("./src/../src/b.ts", root), "src/b.ts");
assert.equal(projectFile("/projects/DEMO/file", "/projects/demo"), "");
assert.equal(projectFile("/projects/demo/file", "/projects/demo"), "file");
assert.equal(operationKind(writeAgain), "write");
assert.deepEqual(operationPaths(shell, root), []);
assert.deepEqual(operationPaths(write, root), ["src/a.ts"]);
assert.deepEqual(operationPaths({ ...writeAgain, args: '{"edits":[{"file_path":"x"},{"filePath":"y"}]}' }, root), ["x", "y"]);
assert.deepEqual(operationPaths({ ...writeAgain, args: '{"file_pa…' }, root), []);
assert.deepEqual(changedByJob(job, root).map((s) => s.toLowerCase()), ["src/a.ts", "src/b.ts"]);
const tree = operationTree(job, 50, root);
assert.deepEqual(tree.nodes.map((n) => n.kind), ["action-cluster", "write-merged", "leaf"]);
const merged = tree.nodes[1];
assert.equal(merged.kind, "write-merged");
if (merged.kind === "write-merged") {
  assert.equal(merged.leaves.length, 2);
  assert.equal(merged.leaves[0].turnId, null);
  assert.deepEqual(merged.leaves[0].changeStat, { path: "src/a.ts", additions: 2, deletions: 1 });
  assert.equal(tree.raw.get(merged.leaves[0].callKey), write);
}
assert.deepEqual(operationTree({ ...job, tools: [write, read, writeAgain] }, 50, root).nodes.map((n) => n.kind), ["leaf", "leaf", "leaf"]);
assert.deepEqual(operationTree({ ...job, tools: [write, { ...writeAgain, args: '["src/a.ts","src/b.ts"]' }] }, 50, root).nodes.map((n) => n.kind), ["leaf", "leaf"]);
const rows: Round[] = [{ id: 1, prompt: "", jobs: [job], started: 1, running: false }];
const status = {
  staged: [{ path: "src/a.ts", code: "M" }],
  unstaged: [{ path: "src/a.ts", code: "M" }, { path: "lib/other.ts", code: "D" }],
  untracked: [{ path: "new.ts", code: "?" }],
  conflicts: [],
} as unknown as GitStatusOut;
const changes = collectChanges(rows, status, root);
assert.equal(changes.length, 4);
assert.deepEqual(changes[0].agents, ["codex"]);
assert.equal(changes[0].path, "src/a.ts");
assert.equal(changes[0].staged, false);
assert.equal(changes[1].git, undefined);
assert.equal(changes[2].git, "删除");
assert.deepEqual(changes[2].agents, []);
assert.deepEqual(changes[3].agents, []);
assert.equal(changes[3].git, "新增");
assert.equal(collectChanges(rows, null, root).length, 2);
const past = collectChanges(rows, null, root);
const follow: Round = { ...rows[0], id: 2, jobs: [{ ...job, agent: "antigravity" }] };
const originalPast = structuredClone(past);
const mergedChanges = collectChanges([follow], status, root, past);
assert.deepEqual(mergedChanges, collectChanges([...rows, follow], status, root));
assert.deepEqual(mergedChanges[0].agents, ["antigravity", "codex"]);
assert.deepEqual(past, originalPast);
assert.deepEqual(collectChanges([], status, root, past), changes);
console.log("协作工具聚合、路径隔离、变更归属及多仓状态测试通过");
