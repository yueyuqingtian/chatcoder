import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(here, "../src");
const require = createRequire(new URL("../../client/package.json", import.meta.url));

function loadPureTS(entry) {
  const { outputFiles } = require("esbuild").buildSync({
    entryPoints: [path.join(srcRoot, entry)],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "es2022",
  });
  const encoded = Buffer.from(outputFiles[0].contents).toString("base64");
  return import("data:text/javascript;base64," + encoded);
}

const { Heights } = await loadPureTS("native-stream/window.ts");
const { alignScrollAnchor, applyPendingMeasures, captureScrollAnchor } = await loadPureTS("native-stream/scrollAnchor.ts");

function makeRowEl(rowKey, getRect, children = []) {
  return {
    dataset: { rowKey },
    getBoundingClientRect: getRect,
    querySelector(sel) {
      const m = /^\[data-message-id="([^"]+)"\]$/.exec(sel);
      if (!m) return null;
      return children.find(c => c.dataset.messageId === m[1]) ?? null;
    },
  };
}

function makeFlow({ top = 0, clientTop = 0, clientLeft = 0, clientWidth = 800, clientHeight = 600, scrollTop = 0, rows = [], hit = null }) {
  const mounted = new Map();
  for (const r of rows) mounted.set(r.dataset.rowKey, r);
  const flow = {
    clientTop,
    clientLeft,
    clientWidth,
    clientHeight,
    scrollTop,
    ownerDocument: { elementFromPoint: () => hit },
    getBoundingClientRect: () => ({ top, left: 0, width: clientWidth, height: clientHeight }),
    contains: node => rows.some(r => r === node || r.querySelector?.(`[data-message-id="${node?.dataset?.messageId}"]`) === node),
    querySelectorAll: () => [],
  };
  return { flow, mounted };
}

test("virtual transcript rows do not layer content-visibility:auto over JS virtualization", () => {
  const css = fs.readFileSync(path.join(srcRoot, "native-stream/transcript.css"), "utf8");
  const blocks = [...css.matchAll(/([^{};]+)\{([^{}]+)\}/g)]
    .filter(([, sel]) => sel.includes(".ntr-window-row"));
  assert.ok(blocks.length >= 1, "transcript.css must define .ntr-window-row");
  for (const [, sel, body] of blocks) {
    assert.doesNotMatch(body, /\bcontent-visibility\s*:/, `${sel} must not set content-visibility`);
    assert.doesNotMatch(body, /\bcontain-intrinsic(?:-block)?-size\s*:/, `${sel} must not set contain-intrinsic-size`);
  }
});

test("scroll.ts keeps release() from clearing pending height compensation", () => {
  const ts = fs.readFileSync(path.join(srcRoot, "native-stream/scroll.ts"), "utf8");
  const releaseFn = ts.match(/function release\(\)\s*\{([^}]*)\}/);
  assert.ok(releaseFn, "scroll.ts must define release()");
  const code = releaseFn[1].replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(code, /\bpendingAdjustTop\b|\bpendingAnchor\b|\bclearAnchor\s*\(/);
  assert.match(ts, /\bconst settling = promisedTop != null \|\| pendingAdjustTop != null;/);
});

test("Heights.sizeAt returns stored row height and 0 out of bounds", () => {
  const rows = [{ key: "t:1", turn: { id: 1 }, items: [] }, { key: "m:2", items: [] }];
  const known = new Map([["t:1", 640]]);
  const h = new Heights(rows, known);
  assert.equal(h.sizeAt(0), 640);
  assert.equal(h.sizeAt(1), 80);
  assert.equal(h.sizeAt(-1), 0);
  assert.equal(h.sizeAt(2), 0);
  assert.equal(h.measure(0, 900), true);
  assert.equal(h.sizeAt(0), 900);
});

test("alignScrollAnchor compensates newly mounted rows without swallowing prior row async resize", () => {
  const rowsData = [
    { key: "t:1", items: [] },
    { key: "t:2", items: [] },
    { key: "t:3", items: [] },
  ];
  const measured = new Map([["t:2", 500], ["t:3", 400]]);
  const idx = new Heights(rowsData, measured);
  // 变更前：t:2 已挂载但完全在视口上方，即将异步增高到 1300；t:3 为当前视口锚点。
  let t1h = 1000, t2h = 500, t3top = 0;
  const r1 = makeRowEl("t:1", () => ({ top: t3top - t2h - t1h, bottom: t3top - t2h, height: t1h }));
  const r2 = makeRowEl("t:2", () => ({ top: t3top - t2h, bottom: t3top, height: t2h }));
  const r3 = makeRowEl("t:3", () => ({ top: t3top, bottom: t3top + 400, height: 400 }));
  const { flow, mounted } = makeFlow({ scrollTop: 1000, rows: [r2, r3] });
  const anchor = captureScrollAnchor(flow, mounted, false);
  assert.deepEqual(anchor, { rowKey: "t:3", offset: 0 });

  // 模拟 slice() 刚挂出 t:1（实际 1000，估高 182，导致 t:3 下推 +818），同时 t:2 异步撑高 +800。
  mounted.set("t:1", r1);
  flow.contains = node => [r1, r2, r3].includes(node);
  t2h = 1300;
  t3top = 0 + (1000 - 182);
  const skipOld = new Set(["t:2", "t:3"]);
  const nextTop = alignScrollAnchor(flow, anchor, mounted, idx, measured, skipOld);
  assert.equal(nextTop, 1000 + 818);
  assert.equal(measured.get("t:1"), 1000);
  // 旧行 t:2 未被覆写，ResizeObserver 随后仍能精确计算其 +800 补偿。
  assert.equal(measured.get("t:2"), 500);
  assert.equal(idx.sizeAt(1), 500);

  const pending = new Map([["t:2", { el: r2, size: 1300 }]]);
  const aboveDelta = applyPendingMeasures(pending, mounted, idx, measured, 2);
  assert.equal(aboveDelta, 800);
  assert.equal(idx.sizeAt(1), 1300);
  assert.equal(measured.get("t:2"), 1300);
  assert.equal(pending.size, 0);
});

test("applyPendingMeasures ignores size changes at or below anchor row", () => {
  const rowsData = [{ key: "t:1", items: [] }, { key: "t:2", items: [] }, { key: "t:3", items: [] }];
  const measured = new Map([["t:1", 200], ["t:2", 300], ["t:3", 400]]);
  const idx = new Heights(rowsData, measured);
  const r1 = makeRowEl("t:1", () => ({ top: 0, bottom: 200, height: 200 }));
  const r2 = makeRowEl("t:2", () => ({ top: 200, bottom: 500, height: 300 }));
  const r3 = makeRowEl("t:3", () => ({ top: 500, bottom: 900, height: 400 }));
  const mounted = new Map([["t:1", r1], ["t:2", r2], ["t:3", r3]]);
  const pending = new Map([
    ["t:1", { el: r1, size: 500 }],
    ["t:2", { el: r2, size: 650 }],
    ["t:3", { el: r3, size: 900 }],
  ]);
  const aboveDelta = applyPendingMeasures(pending, mounted, idx, measured, 1);
  assert.equal(aboveDelta, 300);
  assert.equal(idx.sizeAt(0), 500);
  assert.equal(idx.sizeAt(1), 650);
  assert.equal(idx.sizeAt(2), 900);
});
