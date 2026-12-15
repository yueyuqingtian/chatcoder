import assert from "node:assert/strict";
import { inspectArguments, regularToolArgs } from "../src/components/chat/toolArguments";
import { operationArguments, operationKind, operationPaths, operationSummary, operationTree } from "../src/components/collaboration/operations";
import type { Job, Tool } from "../src/components/collaboration/model";

// plan-20261213-tool-arguments：图三的旧快照，后端 summary 里已经存了 JSON。
const root = "D:\\aiChat\\chatcoderchat";
const file = "pelican-bike-antigravity.html";
const command = "Get-ChildItem -Force";
const path = root + "\\" + file;
const call = (name: string, key: string, params: unknown): Tool => ({
  name, key, args: JSON.stringify(params, null, 2), summary: JSON.stringify(params),
  output: "", state: "done", started: 100, ended: 110,
});
const run = call("run_command", "run", { CommandLine: command });
const edit = call("edit_file", "edit", { Path: path });
const job: Job = { agent: "antigravity", state: "done", text: "", stage: "", continued: true, tools: [run, edit] };
assert.equal(operationSummary(run, root), command);
assert.equal(operationSummary(edit, root), file);
assert.deepEqual(operationPaths(edit, root), [file]);
assert.equal(operationSummary(edit, "D:\\other"), file);
assert.deepEqual(operationPaths(edit, "D:\\other"), []);
assert.equal(operationSummary({ ...run, args: "" }, root), command);
assert.equal(operationSummary({ ...edit, args: "" }, root), file);
const { nodes } = operationTree(job, 3, root);
assert.deepEqual(nodes.map((node) => node.kind === "leaf" && node.leaf.args), [{ command }, { path: file }]);
const other = operationTree(job, 3, "D:\\other").nodes[1];
assert.deepEqual(other.kind === "leaf" && other.leaf.args, { query: file });
assert.deepEqual(operationArguments(run).rows, [{ label: "命令", value: command }]);
assert.deepEqual(operationArguments(edit).rows, [{ label: "文件", value: path }]);

const nested = call("Invoke", "nested", { function: { arguments: JSON.stringify({ command_line: command, cwd: root }) } });
assert.equal(operationKind(nested), "command");
assert.equal(operationSummary(nested, root), command);
assert.equal(operationArguments(nested).cwd, root);
assert.equal(operationSummary(call("run_command", "cli", { argv: ["npm", "test"] })), "npm test");
assert.equal(operationSummary(call("read_file", "read", JSON.stringify({ AbsolutePath: path })), root), file);
assert.equal(operationSummary(call("GrepSearch", "search", { SearchPath: root, Query: "test" })), "test");
assert.equal(operationSummary(call("custom", "opaque", { data: { x: 1 } })), "1 个参数");
assert.deepEqual(operationPaths(call("RunCommand", "shell", { CommandLine: command, Path: root }), root), []);
assert.deepEqual(operationPaths(call("WriteToFile", "e", { input: { edits: [{ Path: "a" }, { file_path: "b" }] } }), root), ["a", "b"]);
assert.deepEqual(operationPaths(call("edit_file", "e", { content: '{"Path":"never"}' }), root), []);
const changing: Tool = { ...run, summary: "", args: '{"CommandLine":"Get-', state: "running" };
assert.equal(operationSummary(changing), "正在接收参数…");
changing.args = run.args;
assert.equal(operationSummary(changing), command);
assert.equal(operationSummary({ ...edit, args: '{"Content":"long…', summary: path, path }, root), file);
const hidden = inspectArguments({ args: { CommandLine: "echo --token test-only", apiKey: "test-only", nested: { Authorization: "Bearer test-only" } } });
assert.ok(!JSON.stringify(hidden).includes("test-only"));
assert.ok(!JSON.stringify(inspectArguments({ argv: ["test", "--token", "test-only"] })).includes("test-only"));
assert.equal(operationSummary(call("custom", "none", {})), "");
assert.equal(regularToolArgs(run.args, "terminal_exec").command, command);
assert.equal(regularToolArgs(edit.args, "editor_apply_diff").path, path);
assert.equal(regularToolArgs({ arguments: { Path: file } }, "fs_read").path, file);
assert.equal(regularToolArgs({ command: "[Console]::WriteLine(0)" }, "terminal_exec").command, "[Console]::WriteLine(0)");
assert.equal(regularToolArgs({ command: "echo --password fake" }, "terminal_exec").command, "echo --password •••");
console.log("跨端命令、编辑、旧快照、封包、截断、脱敏和路径隔离测试通过");
