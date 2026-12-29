import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const { buildSync } = createRequire(new URL("../../client/package.json", import.meta.url))("esbuild");
const { outputFiles } = buildSync({
  bundle: true, platform: "node", format: "esm", write: false,
  entryPoints: [fileURLToPath(new URL("../src/core/miniChat.ts", import.meta.url))],
});
const mod = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));

function memoryStorage(init = {}) {
  const map = new Map(Object.entries(init));
  return {
    getItem: k => map.has(k) ? map.get(k) : null,
    setItem: (k, v) => { map.set(k, String(v)); },
    size: () => map.size,
  };
}

test("默认收起态且读取不提前写本地存储，仅恢复 open/pinned", () => {
  const s = memoryStorage();
  assert.equal(mod.loadMiniState(s), "hidden");
  assert.equal(s.size(), 0);
  mod.saveMiniState("open", s);
  assert.equal(mod.loadMiniState(s), "open");
  mod.saveMiniState("pinned", s);
  assert.equal(mod.loadMiniState(s), "pinned");
  const bad = memoryStorage({ [mod.MINI_STATE_KEY]: "invalid" });
  assert.equal(mod.loadMiniState(bad), "hidden");
});

test("锚点按视口与组件真实尺寸钳制，并区分默认停靠与用户自定义位置", () => {
  const s = memoryStorage();
  const def = mod.loadMiniAnchor(mod.MINI_PILL_ANCHOR_KEY, 1360, 800, s);
  assert.equal(def.custom, false);
  assert.deepEqual(def.anchor, { right: 16, bottom: 16 });
  mod.saveMiniAnchor(mod.MINI_WIN_ANCHOR_KEY, { right: 900, bottom: 700 }, s);
  const loaded = mod.loadMiniAnchor(mod.MINI_WIN_ANCHOR_KEY, 320, 540, s);
  assert.equal(loaded.custom, true);
  assert.equal(loaded.anchor.right, 311);
  assert.equal(loaded.anchor.bottom, 531);
  const clamped = mod.clampMiniAnchor({ right: 500, bottom: 500 }, 320, 540, 304, 480);
  assert.deepEqual(clamped, { right: 8, bottom: 52 });
  const cleared = mod.clampMiniAnchor({ right: 500, bottom: 500 }, 320, 540, 304, 476, 48);
  assert.deepEqual(cleared, { right: 8, bottom: 16 });
});

test("安全媒体链接拦截危险协议与带凭据 URL，放行相对与普通 HTTP(S)", () => {
  const resolve = u => u.startsWith("/") ? "http://127.0.0.1:19991" + u : u;
  assert.equal(mod.safeMediaUrl("/api/files/1.png", resolve), "http://127.0.0.1:19991/api/files/1.png");
  assert.equal(mod.safeMediaUrl("https://example.invalid/a.png", resolve), "https://example.invalid/a.png");
  assert.equal(mod.safeMediaUrl("javascript:alert(1)", resolve), "");
  assert.equal(mod.safeMediaUrl("data:image/svg+xml,<svg/>", resolve), "");
  assert.equal(mod.safeMediaUrl("https://user:pass@example.invalid/a.png", resolve), "");
  assert.equal(mod.safeMediaUrl("file:///C:/secret.png", resolve), "");
});

test("附件提取、实时工具计数与动作名称映射", () => {
  const atts = mod.miniAttachmentsOf({
    attachments: [
      { filename: "shot.png", url: "/api/files/shot.png", mime_type: "image/png" },
      { name: "note.md", url: "/api/files/note.md", type: "file" },
      null,
      {},
    ],
  });
  assert.equal(atts.length, 2);
  assert.equal(mod.isMiniImage(atts[0]), true);
  assert.equal(mod.isMiniImage(atts[1]), false);
  assert.equal(mod.countLiveTools({
    a: { tool: "fs_read" },
    b: { tool: "bash", ok: true },
    c: { tool: "fs_edit", duration_ms: 12 },
    d: { tool: "fs_grep" },
  }), 2);
  assert.equal(mod.toolActionLabel("fs_read", false), "读取");
  assert.equal(mod.toolActionLabel("fs_read", true), "Read");
  assert.equal(mod.toolActionLabel("", false), "执行了操作");
});
