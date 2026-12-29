import { test } from "node:test";
import assert from "node:assert/strict";
import { loadPureTS } from "./load-pure-ts.mjs";
const { diagnostics } = await loadPureTS("core/diagnostics.ts");
test("不适用的 WSL 不计为成功，也不能单独授权清理快照", () => {
  const report = diagnostics({checks:{wsl:{ok:false,status:"not_applicable"}},checkpoints:[]});
  assert.equal(report.rows[0].skipped,true);
  assert.equal(report.passed,0);
  assert.equal(report.checkpointInventory,"unavailable");
});
test("迁入清单只呈现合法的类型、编号和可见名称", () => {
  const report = diagnostics({checks:{git:{ok:true}},pending_migration:[
    {id:2,kind:"hook",label:"user_prompt_submit",command:"不展示"},
    {id:-1,kind:"schedule",label:"不可用"},{id:9,kind:"unknown",label:"未识别"}
  ]});
  assert.deepEqual(report.pending,[{id:2,kind:"hook",group:"Hook",label:"user_prompt_submit"}]);
});
