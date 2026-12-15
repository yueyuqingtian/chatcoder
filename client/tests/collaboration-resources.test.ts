import assert from "node:assert/strict";
import type { AttachmentInfo } from "../src/api/client";
import { EMPTY_RESOURCES, replayRecipients, resourceIssue, resourcePayload, resourcesFor, toggleRecipient, type ExtensionOption } from "../src/components/collaboration/inputResources";

const option: ExtensionOption = { name: "audit", kind: "skill", label: "评审", agents: ["codex", "chatcoder"], hint: "" };
const picked = toggleRecipient([], option, "codex");
assert.deepEqual(toggleRecipient([], option, "antigravity"), []);
assert.deepEqual(toggleRecipient(picked, option, "codex"), []);
assert.deepEqual(toggleRecipient(picked, option, "chatcoder")[0].agents, ["codex", "chatcoder"]);
const resources = {
  attachments: [{ file_id: "1234567812345678", filename: "演示稿.zip", path: "C:/本地无效", url: "untrusted" } as AttachmentInfo],
  project_refs: [{ path: "src/main.ts", name: "main.ts" }],
  extensions: picked,
};
assert.deepEqual(resourcePayload(resources), {
  attachments: [{ file_id: "1234567812345678", filename: "演示稿.zip" }],
  project_paths: ["src/main.ts"],
  extensions: [{ kind: "skill", name: "audit", agents: ["codex"] }],
});
assert.equal(resourcesFor(resources, "antigravity")?.extensions.length, 0);
assert.equal(resourcesFor(resources, "codex")?.extensions.length, 1);
assert.equal(resourcesFor(resources, "codex")?.attachments[0].filename, "演示稿.zip");
assert.deepEqual(replayRecipients(["codex", "antigravity"], ["chatcoder", "antigravity", "codex"]), ["codex", "antigravity"]);
assert.equal(replayRecipients(["codex"], ["chatcoder"]), null);
assert.equal(replayRecipients([], ["chatcoder"]), null);
assert.ok(resourceIssue({ ...EMPTY_RESOURCES, pending: 1 }, ["codex"], []));
assert.ok(resourceIssue({ ...EMPTY_RESOURCES, failures: ["过大"] }, ["codex"], []));
assert.ok(resourceIssue({ ...EMPTY_RESOURCES, extensions: picked }, ["chatcoder"], []));
assert.equal(resourceIssue({ ...EMPTY_RESOURCES, extensions: picked }, ["codex"], []), "");
assert.deepEqual(resourcePayload(undefined), {});
console.log("协作输入资源：最小载荷、收件范围、重试和失败保护通过");
