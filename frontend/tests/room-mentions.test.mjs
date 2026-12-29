import { test } from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
const require = createRequire(new URL("../../client/package.json", import.meta.url));
const { transformSync } = require("esbuild");
const source = readFileSync(new URL("../src/core/roomMentions.ts", import.meta.url), "utf8");
const { code } = transformSync(source, { loader: "ts", format: "esm", target: "es2022" });
const { memberTargets, mentionChoices, mentionLimit, mentionMaxSelected } =
  await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));

const sample = (id, kind = "chat", attrs = {}) => ({
  id, kind, title: "阅读记录" + id, project_id: 19, project_name: "阅读器", archived: false,
  summary_hint: "测试会话", ...attrs,
});

test("引用候选保留不同类型同号，屏蔽本会话、重复、错项目、归档或畸形数据", () => {
  const rows = [sample(1), sample(1, "collaboration"), sample(1), sample(7, "collaboration"),
    sample(7), sample(3,"chat",{project_id:20}), sample(4,"chat",{project_id:null}),
    sample(5, "chat", { archived:true }), sample(0), sample(8,"unknown"), sample(9,"chat",{title:null})];
  const ids = (all = false, archive = false) => mentionChoices(rows, 7, 19, all, archive).map(r => r.kind + r.id);
  const here = ["chat1","collaboration1","chat7"];
  assert.deepEqual(ids(), here);
  assert.deepEqual(ids(false, true), [...here, "chat5"]);
  assert.deepEqual(ids(true), [...here, "chat3", "chat4"]);
  assert.deepEqual(ids(true,true), [...here, "chat3", "chat4", "chat5"]);
  assert.throws(() => mentionChoices(null, 7, 19, false, false));
});

test("异常长候选不超过界面上限，保持后端原始顺序与条目身份", () => {
  const rows = Array.from({ length: 10000 }, (_, i) => sample(i + 1));
  const found = mentionChoices(rows, 7, 19, false, false);
  assert.equal(mentionLimit, 30);
  assert.equal(mentionMaxSelected, 8);
  assert.equal(found.length, mentionLimit);
  for (let i = 0; i < found.length; i++) assert.equal(found[i], rows[i]);
});

test("团队点名绑定身份，邮件、引用与代码示例不改变成员范围",()=>{
  const roster=[{display_name:"甲",member_id:"a"},{display_name:"Ｂ",member_id:"b"}];
  const plain=["联系 demo@example.com","> @甲 示例","~~~text","@甲 代码","~~~","行内 ` @甲 `"].join("\n");
  assert.deepEqual(memberTargets(plain,roster,["b"]).ids,["b"]);
  const addressed=memberTargets("@甲 @b @甲 帮我复核",roster,[]);
  assert.deepEqual(addressed.ids,["a","b"]);
  assert.equal(addressed.prompt,"帮我复核");
  assert.ok(memberTargets("@甲 继续",[{display_name:"甲",member_id:"c"}],[],addressed.mentions).error);
  assert.ok(memberTargets("@新成员 继续",roster,[]).error);
  assert.ok(memberTargets("@甲 继续",[...roster,roster[0]],[]).error);
  assert.deepEqual(memberTargets("不点名",roster,["b"],addressed.mentions).ids,["b"]);
});
