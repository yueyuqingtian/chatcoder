/** 离线对拍双端基准导出的纯合成 HTTP/WS 回执。禁止传入用户房间数据。 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const require = createRequire(new URL("../../client/package.json", import.meta.url));
const { transformSync } = require("esbuild");
async function fixtureModule(stem) {
  const source = readFileSync(new URL("../../client/src/components/collaboration/" + stem + ".ts", import.meta.url), "utf8");
  const { code } = transformSync(source, { loader:"ts", target:"es2022", format:"esm" });
  return import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
}

const { acceptsRoomEdit } = await fixtureModule("roomEditReceipt");
const { assignmentChange, assignmentStamp } = process.argv.includes("--producer")
  ? await fixtureModule("roleAssignmentPatch") : {};
const fixtures = JSON.parse(readFileSync(process.argv[2], "utf8"));
for (const endpoint of ["python", "rust"]) {
  const samples = fixtures[endpoint];
  assert.equal(samples.length, 7);
  let before;
  let verified = 0;
  for (const [index,{ request, response, event }] of samples.entries()) {
    assert.equal(event.event, "room.updated");
    assert.deepEqual(event.payload, response);
    const change = structuredClone(request);
    if (index === 3) {
      // 服务端兼容旧调用的 "false" 和 "3"，本客户端只会发布尔与数字。
      assert.equal(acceptsRoomEdit(response.id, before, before, request, response), false);
      assert.equal(change.roles_config.auto_review, "false");
      assert.equal(change.roles_config.max_rework_rounds, "3");
      Object.assign(change.roles_config, { auto_review:false, max_rework_rounds:3 });
    }
    // [0] 和 [4] 旧语义会补回 reviewer。若用户想撤回，不能展示为已成功。
    const matched = index !== 0 && index !== 4;
    for (const reply of [response,event.payload]) {
      assert.equal(acceptsRoomEdit(response.id, before, before, change, reply), matched,
        endpoint + " #" + index + " receipt");
      verified++;
    }
    if (assignmentChange && index !== 0 && change.roles_config) {
      const draft = structuredClone(response.roles_config);
      const actual = assignmentChange(assignmentStamp(before), before, draft);
      assert.equal(actual.replace_role_owners, [1,5,6].includes(index) ? true : undefined);
      assert.equal(acceptsRoomEdit(response.id, before, before, actual, response), true);
      const old = before;
      if (actual.replace_role_owners) {
        assert.equal(acceptsRoomEdit(response.id, old, old, actual, old), false);
      }
    }
    before = response;
  }
  console.log(endpoint, { verified, producer:!!assignmentChange });
}
