"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { petCancellation } = require("./pet-cancel.cjs");

const pair = { sessionId: 7, turnId: 101 };
const win = { isDestroyed: () => false, webContents: { mainFrame: {} } };
const fromPet = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
const ok = { ok: true, session_id: 7, turn_id: 101 };
function fixture(reply = async () => ({ ok: true, json: async () => ok })) {
  const calls = [];
  const handle = petCancellation({
    getWindow: () => win, getPort: () => 19991,
    request: (url, options) => { calls.push({url, options}); return reply(); },
  });
  return { calls, handle };
}

test("非桌宠主 frame、空编号、浮点、字符串或越界一律不请求，不能自动补最新轮次", async () => {
  const { calls, handle } = fixture();
  for (const event of [undefined, { sender: {} }, { ...fromPet, senderFrame: {} }])
    assert.equal((await handle(event, pair)).ok, false);
  for (const key of ["turnId", "sessionId"])
    for (const value of [null, undefined, 0, -1, 1.5, "101", Infinity, Number.MAX_SAFE_INTEGER + 1])
      assert.equal((await handle(fromPet, { ...pair, [key]: value })).ok, false);
  assert.equal(calls.length, 0);
});

test("只投递一次到确切的会话和轮次，返回同编号方可确认", async () => {
  let resume;
  const { calls, handle } = fixture(() => new Promise(resolve => { resume = resolve; }));
  const pending = handle(fromPet, pair);
  assert.deepEqual(await handle(fromPet, pair), { ok: false, error: "pending" });
  resume({ ok: true, json: async () => ok });
  assert.deepEqual(await pending, { ok: true, ...pair });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:19991/api/turns/101/cancel?source=pet&session_id=7");
  assert.equal(calls[0].options.method, "POST");
  assert.equal(calls[0].options.redirect, "error");
});

test("冲突、错误编号、异常、含糊回执不重发也不显示停止成功", async () => {
  for (const reply of [
    async () => ({ ok: false, status: 409 }), async () => { throw Error("unexpected data"); },
    ...[{}, { ok: true }, { ...ok, ok: false }, { ...ok, session_id: 8 }, { ...ok, turn_id: 102 }].map(
      data => async () => ({ ok: true, json: async () => data })),
  ]) {
    const { calls, handle } = fixture(reply);
    const result = await handle(fromPet, pair);
    assert.equal(result.ok, false);
    assert.match(result.error, /^(expired|not_confirmed)$/);
    assert.equal(calls.length, 1);
  }
});
