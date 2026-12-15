/** plan-20261213-ultra-chrome：模拟快速切换、路径写入后扫描、失败与重进设置。 */
import assert from "node:assert/strict";
import { timeBucketOf, sidebarTravel } from "../src/utils/workspaceNavigation";
import { collabSettingsWriter } from "../src/components/settings/collabSettingsWriter";

const today = new Date(2026, 11, 13).getTime();
const day = 86_400_000;
for (const [days, expected] of [[0, "today"], [1, "yesterday"], [2, "week"], [6, "week"], [7, "month"], [29, "month"], [30, "older"]] as const) {
  assert.equal(timeBucketOf(today - day * days, today), expected);
}
assert.equal(sidebarTravel(80, 100), null, "短标题不移动");
assert.equal(sidebarTravel(280, 0), null, "折叠的行不测距");
assert.equal(sidebarTravel(100.5, 100), null, "忽略亚像素的舍入差异");
assert.deepEqual(sidebarTravel(107, 100), { offset: 9, seconds: 1.2 });
assert.deepEqual(sidebarTravel(364, 118), { offset: 248, seconds: 246 / 38 });
assert.equal(sidebarTravel(1000, 100)?.seconds, 12);
type Fields = { path: string; enabled: boolean; timeout: number };
const calls: Partial<Fields>[] = [];
let release!: () => void;
const pending = new Promise<void>((resolve) => { release = resolve; });
let fail = true;
const writer = collabSettingsWriter<Fields>(async (patch) => {
  calls.push(patch);
  if (calls.length === 1) await pending;
  if (fail) throw new Error("离线");
});

const first = writer.send({ path: "old", enabled: false });
const second = writer.send({ path: "new" });
await Promise.resolve();
assert.equal(calls.length, 1, "前一次请求返回之前不能并发写入");
release();
assert.equal(await first, "离线");
assert.equal(await second, "离线");
fail = false;
assert.equal(await writer.send({ path: "latest" }), "离线", "其它失败字段须保留");
assert.deepEqual(calls.at(-1), { path: "latest" });
assert.equal(await writer.send({ timeout: 60 }, true), "");
assert.deepEqual(calls.at(-1), { enabled: false, timeout: 60 }, "重试不回退已成功修改的路径");
const saved = writer.send({ enabled: true });
await writer.settle();
assert.equal(await saved, "");
assert.deepEqual(calls.at(-1), { enabled: true });
fail = true;
assert.equal(await writer.send({ path: "abandoned" }), "离线");
writer.discardFailures();
fail = false;
assert.equal(await writer.send({}, true), "");
assert.equal(calls.length, 6, "重进面板时不重放用户已放弃的旧值");
console.log("协作设置串行保存、重试、跳页与扫描前等待：通过");
