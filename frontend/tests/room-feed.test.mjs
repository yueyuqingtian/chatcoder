import { test } from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
const require = createRequire(new URL("../../client/package.json", import.meta.url));
const { transformSync } = require("esbuild");
const source = readFileSync(new URL("../src/core/roomFeed.ts", import.meta.url), "utf8");
const { code } = transformSync(source, { loader: "ts", format: "esm", target: "es2022" });
const { earlierRounds, mergeRoundFeed, roundFrames, roomReader } =
  await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));

function clock() {
  const waiting = new Set();
  return {
    waiting,
    schedule(fn) { waiting.add(fn); return () => waiting.delete(fn); },
    tick() { for (const fn of [...waiting]) fn(); },
  };
}
const snap = (id, rev, running = true) => ({ id, rev, running, text: "更新 " + rev });

test("1 万轮历史尾部替换只更新末项，旧版不能让已结束轮次回到执行中", () => {
  const rows = Array.from({ length: 10000 }, (_, i) => snap(i + 1, 5, i === 9999));
  assert.equal(mergeRoundFeed(rows, []), rows);
  assert.equal(mergeRoundFeed(rows, [snap(10000, 4)]), rows);
  const prefix = earlierRounds(rows);
  const changed = mergeRoundFeed(rows, [snap(10000, 6)]);
  assert.equal(earlierRounds(changed), prefix);
  const amended = mergeRoundFeed(changed, [snap(300, 12, false)]);
  assert.notEqual(earlierRounds(amended), prefix);
  assert.equal(earlierRounds(amended)[299].rev, 12);
  const appended = mergeRoundFeed(changed, [snap(10001, 1)]);
  assert.equal(earlierRounds(appended).length, 10000);
  assert.notEqual(changed, rows);
  assert.equal(changed[9998], rows[9998]);
  assert.equal(rows[9999].rev, 5);
  const final = mergeRoundFeed(changed, [snap(10000, 7, false)]);
  assert.equal(mergeRoundFeed(final, [snap(10000, 6, false)]), final);
  assert.equal(mergeRoundFeed(final, [snap(10000, 8)]), final);
  const page = mergeRoundFeed([snap(6, 2)], [snap(3, 1), snap(5, 1), snap(2, 1), snap(6, 1), snap(5, 3)]);
  assert.deepEqual(page.map(r => [r.id, r.rev]), [[2, 1], [3, 1], [5, 3], [6, 2]]);
});

test("每帧按轮合并，审批、停止、终态先冲刷，关闭不再发布", () => {
  const t = clock(), out = [];
  const frames = roundFrames(items => out.push(items), t);
  for (let i = 1; i <= 2000; i++) frames.push(snap(7, i));
  frames.push(snap(7, 2));
  frames.push(snap(8, 1));
  assert.equal(t.waiting.size, 1);
  assert.equal(out.length, 0);
  t.tick();
  assert.deepEqual(out[0], [snap(7, 2000), snap(8, 1)]);
  frames.push(snap(7, 2001));
  frames.push({ ...snap(7, 2002), pending: { id: "ask" } });
  assert.equal(out.at(-1)[0].rev, 2002);
  frames.push({ ...snap(7, 2003), stopping: true });
  frames.push(snap(7, 2004, false));
  assert.equal(out.length, 4);
  assert.equal(t.waiting.size, 0);
  frames.push(snap(8, 2));
  frames.close();
  frames.push(snap(8, 3, false));
  t.tick();
  assert.equal(out.length, 4);
});

test("周期读取不堆积，主动刷新只补一次、完整读取优先，关闭取消补读", async () => {
  const calls = [];
  let done;
  const reader = roomReader(from => new Promise(resolve => { calls.push(from); done = resolve; }));
  const pending = reader.request(88);
  for (let i = 0; i < 1000; i++) assert.equal(reader.request(88), pending);
  reader.request(75, true);
  reader.request(70, true);
  assert.deepEqual(calls, [88]);
  done();
  await Promise.resolve();
  assert.deepEqual(calls, [88, 70]);
  reader.request(undefined, true);
  reader.request(90, true);
  done();
  await Promise.resolve();
  assert.deepEqual(calls, [88, 70, undefined]);
  reader.request(92, true);
  reader.close();
  done();
  await pending;
  await reader.request();
  assert.equal(calls.length, 3);
});
