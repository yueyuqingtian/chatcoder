import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";

const require = createRequire(new URL("../../../client/package.json", import.meta.url));
const { transformSync } = require("esbuild");
const source = readFileSync(new URL("../../src/core/pointMenu.ts", import.meta.url), "utf8");
const js = transformSync(source, { loader: "ts", format: "esm", target: "es2022" }).code;
const { pointMenuBounds } = await import("data:text/javascript;base64," + Buffer.from(js).toString("base64"));

test("按窗口坐标选择空间更大的一侧，弹层和指针间距都在视口内", () => {
  for (const width of [320, 390, 960, 1360]) {
    for (const height of [360, 480, 640, 790, 1080]) {
      for (let y = -40; y < height + 100; y++) {
        const bounds = pointMenuBounds({ x: y, y }, width, height);
        assert.ok(bounds.x >= 8 && bounds.x <= width - 8);
        assert.ok(bounds.y >= 8 && bounds.y <= height - 8);
        const menu = Math.min(360, height * .7, bounds.room - 6);
        const top = bounds.placement === "top-start" ? bounds.y - menu - 6 : bounds.y + 6;
        assert.ok(top >= 8 && top + menu <= height - 8);
        assert.ok(menu >= height / 2 - 14 || menu === 360);
      }
    }
  }
});

test("恢复窗口或移动同一个打开的菜单必须刷新布局键", () => {
  const at = { x: 752, y: 328 };
  const original = pointMenuBounds(at, 960, 640);
  assert.equal(original.room, 320);
  assert.equal(original.placement, "top-start");
  assert.equal(pointMenuBounds(at, 1360, 790).placement, "bottom-start");
  for (const next of [
    pointMenuBounds(at, 390, 640), pointMenuBounds(at, 960, 480),
    pointMenuBounds({ ...at, y: 336 }, 960, 640), pointMenuBounds({ ...at, x: 770 }, 960, 640),
  ]) assert.notEqual(next.geometryKey, original.geometryKey);
});
