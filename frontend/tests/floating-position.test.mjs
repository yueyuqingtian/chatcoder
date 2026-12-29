import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";

const require = createRequire(new URL("../package.json", import.meta.url));
const esbuild = require("esbuild");

async function loadFloating() {
  const bundle = await esbuild.build({
    stdin: {
      contents: `export * from "./src/design/floatingPosition.ts";`,
      resolveDir: new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"),
      sourcefile: "floating-entry.ts",
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
  });
  return import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`);
}

const rect = (left, top, width, height) => ({
  left,
  top,
  width,
  height,
  right: left + width,
  bottom: top + height,
});

test("图一：Git 分支浮窗贴工具卡左侧 10px，绝不遮挡下层工具卡；窄窗自动翻右", async () => {
  const f = await loadFloating();
  const card = rect(1100, 80, 320, 180);
  const res = f.placeFloating("left", "start", 10, card, card, 304, 420, 1440, 820);
  assert.equal(res.side, "left");
  assert.equal(res.left + 304, card.left - 10, "右缘必须恰好距卡片左缘 10px");
  assert.equal(res.top, 80);

  const narrowCard = rect(200, 80, 260, 180);
  const flipped = f.placeFloating("left", "start", 10, narrowCard, narrowCard, 304, 420, 1200, 820);
  assert.equal(flipped.side, "right");
  assert.equal(flipped.left, narrowCard.right + 10);
});

test("图二：技能二级浮窗 right-end 底对齐向上展开；极矮视口限高不溢出；靠右自动翻左", async () => {
  const f = await loadFloating();
  const parentMenu = rect(240, 320, 240, 410);
  const skillRow = rect(248, 680, 224, 38);
  const res = f.placeFloating("right", "end", 6, skillRow, parentMenu, 286, 360, 1280, 740, 8, 360);
  assert.equal(res.side, "right");
  assert.equal(res.left, parentMenu.right + 6);
  assert.equal(res.top + 360, skillRow.bottom, "底边对齐技能触发行");
  assert.ok(res.top >= 8 && res.top + 360 <= 740 - 8, "必须完整落在视口内");

  const short = f.placeFloating("right", "end", 6, rect(248, 250, 224, 38), rect(240, 40, 240, 250), 286, 360, 1280, 300, 8, 360);
  assert.equal(short.maxHeight, 284);
  assert.equal(short.top, 8);

  const rightEdge = rect(880, 320, 240, 410);
  const leftFlip = f.placeFloating("right", "end", 6, rect(888, 680, 224, 38), rightEdge, 286, 360, 1200, 740, 8, 360);
  assert.equal(leftFlip.side, "left");
  assert.equal(leftFlip.left + 286, rightEdge.left - 6);
});

test("上下方向空间不足时自动翻转或选取较大空间并动态限制 maxHeight", async () => {
  const f = await loadFloating();
  const lowBtn = rect(100, 600, 140, 32);
  const up = f.placeFloating("bottom", "start", 6, lowBtn, lowBtn, 320, 300, 1280, 660);
  assert.equal(up.side, "top");
  assert.equal(up.top + 300, lowBtn.top - 6);

  const cramped = rect(100, 150, 200, 40);
  const chosen = f.placeFloating("top", "start", 6, cramped, cramped, 320, 360, 1280, 380);
  assert.equal(chosen.side, "bottom", "上方 136px < 下方 176px，应选更大空间");
  assert.equal(chosen.maxHeight, 176);
  assert.ok(chosen.top + chosen.maxHeight <= 380 - 8);
});

test("共享层栈严格按 LIFO 判定栈顶，支持 Esc 逐层关闭", async () => {
  const f = await loadFloating();
  const base = f.layerDepth();
  const id1 = f.pushLayer(() => {});
  assert.equal(f.isTopLayer(id1), true);
  const id2 = f.pushLayer(() => {});
  assert.equal(f.isTopLayer(id1), false);
  assert.equal(f.isTopLayer(id2), true);
  assert.equal(f.layerDepth(), base + 2);
  f.removeLayer(id2);
  assert.equal(f.isTopLayer(id1), true);
  f.removeLayer(id1);
  assert.equal(f.layerDepth(), base);
});
