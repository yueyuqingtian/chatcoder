/** 只解析静态注册，防止合并分支或模块拆分时静默覆盖同名插件。 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { inventory } from "../scripts/plugin-inventory.mjs";

test("必备工作台组及兼容入口保持可独立寻址，没有复用同一 ID",()=>{
  const view=inventory();
  const expected={
    "workbench.message":["user","images"],
    "workbench.message-notices":["failure","proposal"],
    "workbench.session-layout":["frame"],
    "workbench.session-panels":["git","plan","process","subagent","workflow","bgtask"],
    "workbench.tool-display":["preferences"],
    "workbench.readers":["summary"],
    "workbench.worktree-dialogs":["create","merge"],
    "workbench.resource-sheet":["preview"],
    "workbench.panel-navigation":["tabs","launch","choose","add","apps"],
    "workbench.window-chrome":["navigation","controls","divider"],
    "workbench.title-bar":["identity","commands"],
  };
  const seen=new Set();
  function add(id) {
    assert(id&&!seen.has(id),id);
    seen.add(id);
  }
  for(const row of view.contracts) {
    add(row.id);
    for(const key of row.keys)add(row.id+"."+key);
  }
  for(const [id,keys] of Object.entries(expected))
    for(const key of keys)assert(seen.has(id+"."+key),id+"."+key);
  for(const {id} of [...view.singles,...view.legacy])add(id);
  assert(seen.has("workbench.home"));
  assert(seen.has("workbench.settings-navigation"));
  const slots=new Set(view.legacy.filter(x=>x.builtin).map(x=>x.slot));
  assert(slots.size>=12);
  for(const row of view.legacy)assert(slots.has(row.slot),row.slot);
  assert.equal(slots.size,view.compatibilitySlots);
  assert.equal(view.compatibilityOverrides,view.legacy.length-slots.size);
});
