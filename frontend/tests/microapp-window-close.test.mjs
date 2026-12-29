/** W08 V98 内置微应用关闭对账静态断言。 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("V98 microappWindowCore gates closeReconciliation on ackMicroAppWindowClose, uses unique UID, subscribes before ACK, and handles early/late/reused idempotently", () => {
  const core = readFileSync(new URL("../../client/src/utils/microappWindowCore.ts", import.meta.url), "utf8");
  const dts = readFileSync(new URL("../../client/src/types/global.d.ts", import.meta.url), "utf8");

  assert.match(dts, /closeReconciliation\?: 1;/);
  assert.match(dts, /ackMicroAppWindowClose\?:/);
  assert.match(core, /nextWindowUid\(/);
  assert.match(core, /typeof api\.ackMicroAppWindowClose === "function"/);
  assert.match(core, /wantsCloseAck \? \{ closeReconciliation: 1 \} : \{\}/);
  assert.ok(core.indexOf("ensureSubscribed(fail)") < core.indexOf("api.openMicroAppWindow(opts)"));
  assert.ok(core.indexOf("held.set(key, entry)") < core.indexOf("api.ackMicroAppWindowClose!(key)"));
  assert.match(core, /if \(res\.reused\)\s*\{\s*\/\/.*\s*releaseSelf\(\);\s*return true;\s*\}/);
  assert.match(core, /if \(ack\.closed\)\s*\{[\s\S]*releaseEntry\(key, entry\)/);
  assert.match(core, /watchDocumentNavigation/);
  assert.doesNotMatch(core, /ptySpawn|ptyWrite/);
});
