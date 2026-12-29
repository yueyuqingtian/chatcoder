import {test} from "node:test";
import {strict as assert} from "node:assert";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";

const require=createRequire(new URL("../../client/package.json",import.meta.url));
function local(path,deps={}){
  const source=readFileSync(new URL(path,import.meta.url),"utf8");
  const {code}=require("esbuild").transformSync(source,{loader:"ts",format:"cjs",target:"es2022"});
  const module={exports:{}};
  new Function("module","exports","require",code)(module,module.exports,name=>{
    assert.ok(Object.hasOwn(deps,name),"意外依赖："+name);
    return deps[name];
  });
  return module.exports;
}

const { indexSettingsModels, selectedLabel, explanationConfirmed } = local("../src/core/settingsModels.ts");
const { MemberBook } = local("../src/core/team.ts");

function model(id, group = 1, changes = {}) {
  return {
    id, providerId: group, providerName: "同名供应商", name: "模型 " + id,
    rank: group, available: true, showCredits: false, labels: [], reasoning_efforts: ["low"],
    ...changes,
  };
}

test("同名供应商按 id 细分；停用、缺失和 id 碰撞不可选，不误报继承", () => {
  const rows = [
    model(5, 5, { rank: 1, labels: ["视觉", "长上下文"] }), model(3, 3, { rank: 2 }),
    model(6, 8, { available: false }), model(4, 6), model(4, 7), model(0),
  ];
  const catalog = indexSettingsModels(rows);
  assert.deepEqual([...catalog.providers.keys()], ["5","3"]);
  assert.deepEqual(catalog.choices.map(m => m.id), [5, 3]);
  assert.equal(catalog.providers.get("5").label, "同名供应商 · #5");
  assert.equal(catalog.search("3", "")[0].id, 3);
  assert.equal(catalog.search("", "#5 模型 视觉")[0].id, 5);
  assert.equal(catalog.search("", "缺失").length, 0);
  assert.equal(selectedLabel(rows, null, "继承"), "继承");
  for (const id of [8,6,4]) assert.match(selectedLabel(rows, id, "继承"), /暂不可用/);
  assert.equal(selectedLabel(rows, 5, "继承"), "同名供应商 · #5/模型 5");
});

test("两万模型一次建索引；保留选择顺序，不改原数组，可通过供应商和模型交叉过滤", () => {
  const rows = Array.from({length: 20000}, (_,i) => model(i+1, 1 + i % 50, { name: "book-" + (i+1) }));
  const catalog = indexSettingsModels(rows);
  assert.equal(catalog.byId.size, 20000);
  assert.equal(catalog.providers.size, 50);
  assert.equal(catalog.search("2", "").length, 400);
  assert.deepEqual(catalog.search("", "  BOOK-20000   #50 ").map(r => r.id), [20000]);
  assert.equal(rows.at(-1).id, 20000);
  assert.equal(rows[50].id, 51);
});

test("供选择的模型摘要和余额只含公开值，并发刷新合并，失败后可重新获取", async () => {
  let count = 0, finish;
  const api = {
    listModels: async () => [
      { id: 1, is_active: true, name: "视觉", provider_id: 7, api_format: "workbuddy", is_multimodal: true,
        get account() { throw Error("不能转交账号对象"); } },
      { id: 2, name: "停用供应商", is_active: true, provider_active: false },
      { id: 3, name: "停用", is_active: false },
      { id: 4, name: "缺失", api_format: "trae", is_active: true, trae_available: false },
    ],
    workbuddyCredits(id, detail) {
      assert.equal(id, 7);
      assert.deepEqual(detail, { refresh: true });
      count++;
      return new Promise((ok, fail) => { finish = { ok, fail }; });
    },
  };
  const { settingModels: port } = local("../../client/src/plugins/settings/modelOptions.ts", {
    "../../api/client": { api },
    "../../utils/modelAvailability": local("../../client/src/utils/modelAvailability.ts"),
    "../../utils/modelOrder": local("../../client/src/utils/modelOrder.ts"),
  });
  const rows = await port.models(new AbortController().signal);
  assert.deepEqual(rows.map(m => m.available), [true, false, false, false]);
  assert.deepEqual([...indexSettingsModels(rows).providers.keys()], ["7"]);
  assert.equal(Object.hasOwn(rows[0], "account"), false);
  const a = port.credits(7), b = port.credits(7);
  assert.equal(a, b);
  finish.ok({ credentials: [
    { logged_in: true, credits: 4 }, { logged_in: false, credits: 800 },
    { logged_in: true, credits: 12 }, { logged_in: true, credits: null },
  ] });
  assert.equal(await a, 16);
  const c = port.credits(7);
  finish.fail(new Error("合成失败"));
  await assert.rejects(c);
  const d = port.credits(7);
  finish.ok({ credentials: [] });
  assert.equal(await d, null);
  assert.equal(count, 3);
});

test("审批解释：只确认明确回传的模型与档位，兼容 0 和空串，不把漏字段视为清空", () => {
  const reset = { approval_explain_model_id: null, approval_explain_reasoning_effort: null };
  assert.equal(explanationConfirmed(reset, reset), true);
  assert.equal(explanationConfirmed(reset, { approval_explain_model_id: 0, approval_explain_reasoning_effort: "" }), true);
  for (const saved of [null, undefined, {}, {approval_explain_model_id:null},
    {...reset, approval_explain_model_id:9}, {...reset, approval_explain_reasoning_effort:"high"}]) {
    assert.equal(explanationConfirmed(reset, saved), false);
  }
  assert.equal(explanationConfirmed({ approval_explain_model_id: 7 }, { approval_explain_model_id: 7 }), true);
});

test("成员提交 id、revision、模型或档位不符时保留本地草稿，不自动重试", async () => {
  const original = { id: 7, revision: 3, display_name: "校对", model_id: 2, reasoning_effort: "high" };
  const patch = { model_id: 5, reasoning_effort: null };
  for (const invalid of [{ id: 8 }, { revision: 3 }, { model_id: 4 }, { reasoning_effort: "low" }]) {
    let writes = 0;
    const book = new MemberBook({
      update: async () => { ++writes; return { ...original, ...patch, revision: 4, ...invalid }; },
      detail: async () => ({ ...original, id: 8, revision: 4 }),
    }, () => {});
    book.record(original);
    book.patch(7, patch, true);
    assert.equal(await book.flush(7), false);
    assert.equal(book.get(7).member.model_id, 5);
    assert.ok(book.get(7).issue);
    assert.equal(await book.flush(7), false);
    await assert.rejects(book.merge(7, new AbortController().signal));
    assert.equal(writes, 1);
    book.close();
  }
});
