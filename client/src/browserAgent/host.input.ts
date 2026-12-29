import { hostSleep, withTimeout, type FrameRecord } from "./frames";

/** marks 截图：在截图上画编号框（只改图片，不改页面 DOM、不改面板视觉），模型按编号对应的 ref 操作 */
async function drawMarks(res: Record<string, any>, items: Array<Record<string, any>>): Promise<Record<string, unknown>> {
  const raw = atob(String(res.base64 || ""));
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  const bmp = await createImageBitmap(new Blob([bytes], { type: String(res.mime || "image/jpeg") }));
  const canvas = new OffscreenCanvas(bmp.width, bmp.height);
  const g = canvas.getContext("2d");
  if (!g) throw new Error("no 2d");
  g.drawImage(bmp, 0, 0);
  const k = bmp.width / Math.max(1, Number(res.css_width) || bmp.width);
  g.lineWidth = 2;
  g.font = "bold 12px sans-serif";
  g.textBaseline = "top";
  for (const m of items) {
    const r = m.rect || {};
    const x = r.x * k, y = r.y * k, w = r.width * k, h = r.height * k;
    g.strokeStyle = "#e5484d";
    g.strokeRect(x, y, w, h);
    const label = String(m.n);
    const tw = g.measureText(label).width + 6;
    const ly = y >= 15 ? y - 15 : y;
    g.fillStyle = "#e5484d";
    g.fillRect(x, ly, tw, 15);
    g.fillStyle = "#ffffff";
    g.fillText(label, x + 3, ly + 1);
  }
  const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.8 });
  const buf = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return { base64: btoa(bin), mime: "image/jpeg", width: bmp.width, height: bmp.height };
}

// ── 输入 ─────────────────────────────────────────────────
const KEY_MAP: Record<string, string> = {
  Enter: "Enter", Escape: "Escape", Tab: "Tab", Backspace: "Backspace", Delete: "Delete", Insert: "Insert",
  Home: "Home", End: "End", PageUp: "PageUp", PageDown: "PageDown",
  ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right", " ": "Space",
};

function parseCombo(combo: string): { key: string; mods: string[] } {
  if (combo === "+" || combo.endsWith("++")) {
    const mods = combo === "+" ? [] : combo.slice(0, -2).split("+");
    return { key: "+", mods };
  }
  const parts = combo.split("+");
  const key = parts.pop() || "";
  return { key, mods: parts };
}

function sendKeyCombo(el: any, combo: string) {
  const { key, mods } = parseCombo(combo);
  const modifiers = mods.map((m) => m.toLowerCase()).filter((m) => ["control", "shift", "alt", "meta"].includes(m));
  const code = KEY_MAP[key] ?? (key.length === 1 ? key : key);
  el.sendInputEvent({ type: "keyDown", keyCode: code, modifiers });
  const hasCmd = modifiers.some((m) => m === "control" || m === "alt" || m === "meta");
  if (!hasCmd) {
    if (key === "Enter") el.sendInputEvent({ type: "char", keyCode: "\r", modifiers });
    else if (key.length === 1) el.sendInputEvent({ type: "char", keyCode: key, modifiers });
  }
  el.sendInputEvent({ type: "keyUp", keyCode: code, modifiers });
}

function mouseButtons(mods: string[]): string[] {
  return mods.map((m) => m.toLowerCase()).filter((m) => ["control", "shift", "alt", "meta"].includes(m));
}

/** 网页缩放系数：sendInputEvent 的坐标是 DIP，页面坐标是 CSS 像素，缩放不是 100% 时必须换算（R10） */
function zoomOf(rec: FrameRecord): number {
  try {
    const z = typeof rec.el?.getZoomFactor === "function" ? Number(rec.el.getZoomFactor()) : 1;
    return Number.isFinite(z) && z > 0 ? z : 1;
  } catch { return 1; }
}

async function dispatchMouse(el: any, a: Record<string, any>, zoom = 1) {
  const x = Math.round((Number(a.x) || 0) * zoom);
  const y = Math.round((Number(a.y) || 0) * zoom);
  const button = a.button === "right" ? "right" : a.button === "middle" ? "middle" : "left";
  const modifiers = mouseButtons(Array.isArray(a.modifiers) ? a.modifiers : []);
  const action = String(a.action || "click");
  if (action === "move") {
    el.sendInputEvent({ type: "mouseMove", x: Math.max(0, x - 6), y: Math.max(0, y - 6), modifiers });
    el.sendInputEvent({ type: "mouseMove", x, y, modifiers });
    return;
  }
  if (action === "wheel") {
    el.sendInputEvent({ type: "mouseMove", x, y, modifiers });
    // Electron 的滚轮方向与页面滚动方向相反：deltaY 为负表示内容向下滚
    el.sendInputEvent({ type: "mouseWheel", x, y, deltaX: -Number(a.dx || 0), deltaY: -Number(a.dy || 0), canScroll: true, modifiers });
    return;
  }
  if (action === "drag") {
    const tx = a.to_x != null ? Math.round(Number(a.to_x) * zoom) : x;
    const ty = a.to_y != null ? Math.round(Number(a.to_y) * zoom) : y;
    const steps = Math.max(2, Math.min(Number(a.steps) || 12, 40));
    el.sendInputEvent({ type: "mouseMove", x, y, modifiers });
    el.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1, modifiers });
    for (let i = 1; i <= steps; i++) {
      const px = Math.round(x + ((tx - x) * i) / steps);
      const py = Math.round(y + ((ty - y) * i) / steps);
      el.sendInputEvent({ type: "mouseMove", x: px, y: py, button: "left", modifiers: [...modifiers, "leftButtonDown"] });
      await hostSleep(16);
    }
    el.sendInputEvent({ type: "mouseUp", x: tx, y: ty, button: "left", clickCount: 1, modifiers });
    return;
  }
  const count = Math.max(1, Math.min(Number(a.count) || 1, 3));
  el.sendInputEvent({ type: "mouseMove", x, y, modifiers });
  for (let i = 1; i <= count; i++) {
    el.sendInputEvent({ type: "mouseDown", x, y, button, clickCount: i, modifiers });
    el.sendInputEvent({ type: "mouseUp", x, y, button, clickCount: i, modifiers });
  }
}

// ── 点击送达校验（plan-20261017-hidden-input）────────────
// 应用窗口被遮挡 / 最小化时，sendInputEvent 的鼠标事件曾被观察到完全到不了网页，而结果照报「已点击」。
// 派发前在页面挂一个只认可信事件的探针，派发后确认 pointerdown / mousedown 真的到达；没到就改走 CDP 再派发一次，
// 仍然没到就如实报错。目标落在 iframe 里时顶层页面收不到事件，无从判断，此时不校验（也就不会重复点击）。
const PROBE_INSTALL = (x: number, y: number) => `(() => {
  const p = window.__ccInputProbe || (window.__ccInputProbe = { n: 0, on: false });
  p.n = 0;
  if (!p.on) {
    p.on = true;
    const f = (e) => { if (e.isTrusted) p.n++; };
    // 多认几种事件：页面在 window 捕获阶段拦掉其中一种时不至于误判为未送达
    for (const t of ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "contextmenu"]) window.addEventListener(t, f, true);
  }
  const el = document.elementFromPoint(${x}, ${y});
  return el ? el.tagName : "";
})()`;

// 页面内等待：guest 已关后台节流，定时器不受宿主隐藏影响；事件一到立即返回
const PROBE_CHECK = `new Promise((resolve) => {
  const p = window.__ccInputProbe; const t0 = performance.now();
  const tick = () => {
    if (!p) return resolve(-1);
    if (p.n > 0) return resolve(p.n);
    if (performance.now() - t0 > 300) return resolve(0);
    setTimeout(tick, 8);
  };
  tick();
})`;

const FRAME_TAGS = new Set(["IFRAME", "FRAME", "EMBED", "OBJECT"]);

/** 装探针；返回 false 表示这次点击无法校验（目标在框架内或页面脚本不可用） */
async function probeInstall(rec: FrameRecord, x: number, y: number): Promise<boolean> {
  try {
    const tag = await withTimeout(Promise.resolve(rec.el.executeJavaScript(PROBE_INSTALL(x, y), false)), 3000, "probe");
    return typeof tag === "string" && !FRAME_TAGS.has(tag);
  } catch { return false; }
}

/** true = 已送达；false = 确认未送达；null = 无法判断（页面已跳转、脚本被弹窗阻塞等，按已送达处理，避免重复点击） */
async function probeCheck(rec: FrameRecord, navSince: number): Promise<boolean | null> {
  if (rec.navSeq !== navSince) return null;
  try {
    const n = await withTimeout(Promise.resolve(rec.el.executeJavaScript(PROBE_CHECK, false)), 3000, "probe");
    if (rec.navSeq !== navSince) return null;
    return typeof n === "number" && n >= 0 ? n > 0 : null;
  } catch { return null; }
}

export { dispatchMouse, drawMarks, probeCheck, probeInstall, sendKeyCombo, zoomOf };
