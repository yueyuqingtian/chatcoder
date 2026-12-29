import { test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
const require = createRequire(new URL("../../client/package.json", import.meta.url));
const { buildSync } = require("esbuild");
const { outputFiles } = buildSync({ entryPoints: [fileURLToPath(new URL("../src/core/columnLayout.ts",
  import.meta.url))], bundle: true, write: false, platform: "node", format: "esm", target: "es2022" });
const { observeColumn, CONTENT_WIDTH_PREVIEW_EVENT } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));

function runtime(t, width, hasObserver = true) {
  const saved = [globalThis.getComputedStyle, globalThis.ResizeObserver];
  const fits = [], frames = new Map(), styles = {}, events = new Map();
  let count = 0, reads = 0, observer;
  const owner = {
    performance: { now() { return 5; } },
    requestAnimationFrame(cb) { frames.set(++count, cb); return count; },
    cancelAnimationFrame(id) { frames.delete(id); },
    addEventListener(id, cb) { assert(!events.has(id)); events.set(id, cb); },
    removeEventListener(id, cb) { assert.equal(events.get(id), cb); events.delete(id); },
  };
  const host = { ownerDocument: {defaultView: owner}, get clientWidth() { reads++; return width; },
    style: {setProperty(name, value) { styles[name] = value; }} };
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => "12px" });
  globalThis.ResizeObserver = hasObserver ? class {
    constructor(cb) { observer = cb; } observe(el) { assert.equal(el, host); }
    disconnect() { observer = undefined; }
  } : undefined;
  t.after(() => { [globalThis.getComputedStyle, globalThis.ResizeObserver] = saved; });
  const control = observeColumn(host, 820, 0, fit => fits.push(fit));
  function resize(next) {
    width = next;
    observer?.([{ contentRect: { width } }]);
    if (!hasObserver) events.get("resize")?.();
  }
  const tick = () => { const callbacks = [...frames.values()]; frames.clear(); callbacks.forEach(cb => cb()); };
  return { control, fits, frames, styles, events, resize, tick, reads: () => reads,
           observed: () => Boolean(observer) };
}

test("fresh narrow host gets a finite fit, and the 12px hysteresis works in both directions", t => {
  const r = runtime(t, 320);
  assert.equal(r.fits.length, 1);
  assert.equal(r.fits[0].capsuleShortfall, 120);
  assert(Number.isFinite(r.fits[0].expandedShortfall));
  r.resize(440); r.tick();
  assert.equal(r.fits.at(-1).capsuleShortfall, 0);
  for (let width = 440; width >= 428; width--) { r.resize(width); r.tick(); }
  assert.equal(r.fits.length, 2);
  r.resize(427); r.tick();
  assert.equal(r.fits.at(-1).capsuleShortfall, 13);
  assert.equal(r.reads(), 1);
  r.control.dispose(); r.control.dispose();
});

test("1000 observations collapse to one frame, preview/reserve edits are direct; teardown drops all work", t => {
  const r = runtime(t, 1450);
  for (let i = 0; i < 1000; i++) r.resize(1399-i);
  assert.equal(r.frames.size, 1);
  assert.equal(r.fits.length, 1);
  r.tick();
  assert.equal(r.fits.length, 2);
  assert.equal(r.reads(), 1);
  r.events.get(CONTENT_WIDTH_PREVIEW_EVENT)({detail:{width:890}});
  assert.equal(r.styles["--content-col-max"], "890px");
  r.control.reserve(310);
  assert.equal(r.styles["--content-col-clearance"], "310px");
  r.control.prefer(0);
  assert.equal(r.styles["--content-col-max"], "100cqw");
  r.resize(1280);
  r.control.dispose();
  assert.equal(r.events.size + r.frames.size, 0);
  assert.equal(r.observed(), false);
  r.control.prefer(990);
  assert.equal(r.styles["--content-col-max"], "100cqw");
});

test("fallback without ResizeObserver recalculates after a real resize; hidden host recovers", t => {
  const r = runtime(t, 0, false);
  assert.equal(r.fits.length, 0);
  r.resize(390); r.tick();
  assert.equal(r.fits.at(-1).capsuleShortfall, 50);
  r.resize(1320); r.tick();
  assert.equal(r.fits.at(-1).expandedShortfall, 0);
  r.control.dispose();
});
