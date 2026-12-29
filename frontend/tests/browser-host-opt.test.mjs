import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const hostPath = path.resolve(here, "../src/native/browserHost.ts");
const src = [hostPath,path.join(here,"../src/native/browserHostObserve.ts")].map(p=>fs.readFileSync(p,"utf8")).join("\n");

test("browserHost isolates sessions by default unless allow_cross_session is explicit", () => {
  assert.match(src, /function findTabAcrossSessions\(sid: string, tabId: string, allowCrossSession = false\)/);
  assert.match(src, /if \(!allowCrossSession\) return null;/);
  assert.match(src, /function collectVisibleTabs\(sid: string, allowCrossSession = false\)/);
  assert.match(src, /if \(!allowCrossSession\) return out;/);
  assert.match(src, /const allowCrossSession = a\.allow_cross_session === true;/);
});

test("browserHost reports navigation timeout/committed explicitly instead of fake success", () => {
  assert.match(src, /let navState: "committed" \| "dom_ready" \| "load" \| "timeout" = "timeout";/);
  assert.match(src, /if \(navState === "timeout"\)\s*\{\s*throw new Error\(/);
  assert.match(src, /if \(navState === "committed" && !untilLoad\)\s*\{\s*throw new Error\(/);
});

test("browserHost removes fixed 75ms/65ms cursor waits and fetches iframe snapshot lazily", () => {
  assert.doesNotMatch(src, /await sleep\(75\)/);
  assert.doesNotMatch(src, /await sleep\(65\)/);
  assert.match(src, /const wantFrames = a\.include_frames === true;/);
});

test("browserHost refuses stale coordinates, validates nav_seq/tab, and forbids retry on unknown outcome", () => {
  assert.match(src, /const aimed = await evalKit\(rec, "aim", \{ ref: a\.ref \}, 4000\);/);
  assert.match(src, /已拒绝沿用旧坐标/);
  assert.match(src, /expected_nav_seq/);
  assert.match(src, /expected_tab/);
  assert.match(src, /nav_seq: rec\?\.navSeq \?\? 0/);
  assert.match(src, /cdpErr instanceof BrowserExecError && cdpErr\.notDispatched/);
  assert.match(src, /textErr instanceof BrowserExecError && textErr\.notDispatched/);
  assert.match(src, /为防重复点击已禁止自动回退重试/);
  assert.match(src, /为防双份文本或重复回车已禁止回退重插/);
});
