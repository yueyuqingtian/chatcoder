/** plan-20261213-appearance：读入旧偏好和拖动滑块走同一组范围，保留小数与合法的零值。 */
export interface AppearancePrefs {
  globalFontSize: number;
  themeDepth: number;
  sidebarDepth: number;
}

export interface LegacyFontSizes {
  chatFontSize?: number;
  sidebarFontSize?: number;
  uiBaseFontSize?: number;
}

export const APPEARANCE_DEFAULTS: AppearancePrefs = {
  globalFontSize: 14,
  themeDepth: 65,
  sidebarDepth: 18,
};

export const FONT_RANGE = { min: 11, max: 18 };

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function depth(value: unknown, fallback: number): number {
  return finite(value) ? Math.min(100, Math.max(0, value)) : fallback;
}

export function normalizeAppearance(saved: Partial<AppearancePrefs> & LegacyFontSizes): AppearancePrefs {
  // 旧版三个字号常同时存在，默认值依次为 14 / 14 / 13。优先保留读消息时主动设置的大小。
  const font = [
    saved.globalFontSize,
    saved.chatFontSize !== 14 ? saved.chatFontSize : undefined,
    saved.sidebarFontSize !== 14 ? saved.sidebarFontSize : undefined,
    saved.uiBaseFontSize !== 13 ? saved.uiBaseFontSize : undefined,
  ].find(finite) ?? APPEARANCE_DEFAULTS.globalFontSize;
  return {
    globalFontSize: Math.min(FONT_RANGE.max, Math.max(FONT_RANGE.min, font)),
    themeDepth: depth(saved.themeDepth, APPEARANCE_DEFAULTS.themeDepth),
    sidebarDepth: depth(saved.sidebarDepth, APPEARANCE_DEFAULTS.sidebarDepth),
  };
}

/** 仅写与阅读相关的根令牌，拖动时无需重新探测窗口材质、字体或触发布局偏好。 */
export function applyAppearance(root: HTMLElement, prefs: AppearancePrefs) {
  root.style.setProperty("--ui-font-size", `${prefs.globalFontSize}px`);
  root.style.setProperty("--theme-depth", `${prefs.themeDepth}%`);
  root.style.setProperty("--sidebar-depth", `${prefs.sidebarDepth}%`);
  root.style.fontSize = "var(--ui-font-size)";
}
