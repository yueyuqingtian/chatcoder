/** plan-20261213-appearance：旧字号迁移、桌面双通道、即时预览与样式转换。 */
import assert from "node:assert/strict";
import { resolve } from "node:path";
import postcss from "postcss";
import typography from "../postcss.config.cjs";
import { APPEARANCE_DEFAULTS, normalizeAppearance } from "../src/store/appearance";

assert.deepEqual(normalizeAppearance({}), APPEARANCE_DEFAULTS);
assert.deepEqual(normalizeAppearance({ chatFontSize: 14, sidebarFontSize: 14, uiBaseFontSize: 13 }), APPEARANCE_DEFAULTS);
assert.equal(normalizeAppearance({ chatFontSize: 15, sidebarFontSize: 16 }).globalFontSize, 15);
assert.equal(normalizeAppearance({ chatFontSize: 14, sidebarFontSize: 16 }).globalFontSize, 16);
assert.equal(normalizeAppearance({ uiBaseFontSize: 15.5 }).globalFontSize, 15.5);
assert.equal(normalizeAppearance({ globalFontSize: 13.65, chatFontSize: 16 }).globalFontSize, 13.65);
assert.deepEqual(normalizeAppearance({ themeDepth: NaN, sidebarDepth: Infinity, globalFontSize: NaN }), APPEARANCE_DEFAULTS);
assert.deepEqual(normalizeAppearance({ globalFontSize: -3, themeDepth: -1, sidebarDepth: 111 }),
  { globalFontSize: 11, themeDepth: 0, sidebarDepth: 100 });
assert.equal(normalizeAppearance({ globalFontSize: 90 }).globalFontSize, 18);

// 更新较晚的桌面备份应当胜出，之后每次调整都应保留无关的用户偏好。
const key = "chatcoder.ui-prefs";
const saved = new Map([[key, JSON.stringify({ chatFontSize: 11 })], [key + ".saved-at", "10"]]);
const css = new Map<string, string>();
let backup: { savedAt: number; prefs: Record<string, unknown> } = {
  savedAt: 11, prefs: { chatFontSize: 15, sidebarFontSize: 16, uiBaseFontSize: 13, leftPanelWidth: 271 },
};
let glassCalls = 0;
Object.assign(globalThis, {
  localStorage: {
    getItem: (k: string) => saved.get(k) ?? null,
    setItem: (k: string, v: string) => saved.set(k, v),
  },
  document: { documentElement: {
    style: { setProperty: (k: string, v: string) => css.set(k, v), removeProperty: (k: string) => css.delete(k) },
    setAttribute() {}, removeAttribute() {},
  } },
  window: { chatcoderAPI: {
    getUiPrefs: () => backup,
    setUiPrefs: (data: typeof backup) => { backup = data; },
    setGlassMode: async () => { glassCalls++; return { ok: true }; },
  } },
});
const { initUi, useUiStore } = await import("../src/store/ui");
initUi();
assert.equal(css.get("--ui-font-size"), "15px");
const setPrefs = useUiStore.getState().setPrefs;
setPrefs({ globalFontSize: 15.37 });
setPrefs({ themeDepth: 29.8 });
setPrefs({ sidebarDepth: 0 });
assert.equal(css.get("--theme-depth"), "29.8%");
assert.equal(css.get("--sidebar-depth"), "0%");
assert.equal(css.get("--ui-font-size"), "15.37px");
assert.equal(glassCalls, 1, "拖动字号与颜色时不应重复调用玻璃模式");
assert.deepEqual(JSON.parse(saved.get(key)!), backup.prefs);
assert.equal(backup.prefs.leftPanelWidth, 271);
assert.equal(backup.prefs.globalFontSize, 15.37);
assert.equal(backup.prefs.sidebarDepth, 0);
for (const old of ["chatFontSize", "sidebarFontSize", "uiBaseFontSize"]) assert.equal(old in backup.prefs, false);
setPrefs(APPEARANCE_DEFAULTS);
assert.equal(css.get("--ui-font-size"), "14px");
assert.equal(css.get("--sidebar-depth"), "18%");

const rules = ".a{font-size:12px;width:12px}.b{font-size:12.5px!important}.c{font-size:var(--fs-md)}.d{font-size:0px}";
const transform = async (file: string) => (await postcss(typography.plugins).process(rules, { from: resolve(file) })).css;
const result = await transform("src/styles/flow.css");
assert.match(result, /font-size:var\(--fs-sm, 12px\);width:12px/);
assert.ok(result.includes("var(--ui-font-size, 14px) * 12.5 / 14))!important"));
assert.ok(result.includes(".c{font-size:var(--fs-md)}.d{font-size:0px}"));
assert.equal(await transform("src/pet/pet.css"), rules);
assert.equal(await transform("node_modules/third-party/src/styles/external.css"), rules);
console.log("全局外观偏好与排版回归测试通过");
