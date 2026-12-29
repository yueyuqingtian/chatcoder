import type { DesktopRecipe,GlobalSettingsOut } from "../../../client/src/api/client";
import type { PreferencesHost } from "../plugins/usePreferences";

export type CoordMode = "auto" | "pixel" | "norm1000";

export type DesktopCfg = {
  desktop_enabled: boolean;
  desktop_plain_ops_enabled: boolean;
  /** 内置浏览器：AI 在右侧浏览器面板中操作网页（浏览器工具的唯一开关） */
  browser_enabled: boolean;
  /** 后台无头浏览器：仅未连接桌面端时的兜底浏览器生效 */
  browser_headless: boolean;
  desktop_require_foreground: boolean;
  desktop_screenshot_quality: number;
  desktop_screenshot_max_dim: number;
  desktop_recipe_enabled: boolean;
  desktop_coord_mode: CoordMode;
  desktop_actor_model_id?: number;
};

// plan-20261018-operator-boost：默认开启电脑操控；截图自动适配模型可见尺寸、画质 100（与后端 config.py 一致）。
// plan-20261019-desktop-precision：截图元素编号、点击前校验、破坏性操作词表随 OCR 一并移除。
// plan-20261019-desktop-targeting：新增「坐标口径」，模型总点偏时可手动换口径。
export const DEFAULTS: DesktopCfg = {
  desktop_enabled: true,
  desktop_plain_ops_enabled: true,
  browser_enabled: true,
  browser_headless: true,
  desktop_require_foreground: true,
  desktop_screenshot_quality: 100,
  desktop_screenshot_max_dim: 0,
  desktop_recipe_enabled: true,
  desktop_coord_mode: "auto",
  desktop_actor_model_id: 0,
};

export function toCoordMode(v: unknown): CoordMode {
  return v === "pixel" || v === "norm1000" ? v : "auto";
}

export type Translate = (key: string, params?: Record<string, string | number>) => string;

/** 「检测」结果的一句话：分辨率、各显示器缩放、DPI 感知级别（不是 PerMonitorV2 时明确提示会偏移）、落点自检。
 *  plan-537-2251：改由 i18n 键拼装（原先硬编码中文，英文界面不生效），拼接格式保持不变。 */
export function describeProbe(t: Translate, info: Record<string, unknown>, calib?: Record<string, unknown>): string {
  const screen = (info.screen as number[] | undefined) ?? [];
  const monitors = (info.monitors as Array<{ w?: number; h?: number; scale?: number }> | undefined) ?? [];
  const aware = typeof info.dpiAwareness === "string" ? info.dpiAwareness : "";
  const parts = [
    t("dp.probe.core", { version: String(info.version ?? "?") }),
    monitors.length > 0
      ? t("dp.probe.monitors", {
        list: monitors.map((m) => t("dp.probe.monitor_item", { w: String(m.w ?? "?"), h: String(m.h ?? "?"), scale: String(m.scale ?? 100) })).join("、"),
      })
      : t("dp.probe.screen", { w: String(screen[0] ?? "?"), h: String(screen[1] ?? "?") }),
  ];
  if (aware) {
    parts.push(aware === "PerMonitorV2"
      ? t("dp.probe.dpi_ok")
      : t("dp.probe.dpi_warn", { level: aware }));
  }
  if (calib && typeof calib.finalMax === "number") {
    parts.push(calib.finalMax === 0
      ? t("dp.probe.calib_ok")
      : t("dp.probe.calib_warn", { px: String(calib.finalMax) }));
  }
  parts.push(t("dp.probe.pid", { pid: String(info.pid ?? "?") }));
  return parts.join("，") + "。";
}


export function maxSide(raw:string){
  const n=Number(raw);
  return Number.isFinite(n)?Math.max(0,Math.min(4096,Math.trunc(n))):0;
}
export function desktopSettings(g:GlobalSettingsOut):DesktopCfg{
  return {
    desktop_enabled:g.desktop_enabled!==false,
    desktop_plain_ops_enabled:g.desktop_plain_ops_enabled!==false,
    browser_enabled:g.browser_enabled!==false,
    browser_headless:g.browser_headless!==false,
    desktop_require_foreground:g.desktop_require_foreground!==false,
    desktop_screenshot_quality:g.desktop_screenshot_quality??DEFAULTS.desktop_screenshot_quality,
    desktop_screenshot_max_dim:g.desktop_screenshot_max_dim??DEFAULTS.desktop_screenshot_max_dim,
    desktop_recipe_enabled:g.desktop_recipe_enabled!==false,
    desktop_coord_mode:toCoordMode(g.desktop_coord_mode),
    desktop_actor_model_id:Math.max(0,Number(g.desktop_actor_model_id)||0),
  };
}
export type RecipeInput={
  app_name:string;intent:string;principle:string;pitfalls:string;scope:"browser"|"desktop";
};
export function recipeInput(entry?:DesktopRecipe):RecipeInput{
  return {scope:entry?.scope==="browser"?"browser":"desktop",app_name:entry?.app_name??"",
    intent:entry?.intent??"",principle:entry?.principle??"",pitfalls:entry?.pitfalls??""};
}
export function missing(input:RecipeInput){
  return (["app_name","intent","principle"] as const).filter(key=>!input[key].trim());
}
export interface DesktopHost extends PreferencesHost<DesktopCfg>{
  t:Translate;
  en:boolean;
  status(signal:AbortSignal):Promise<{core_found:boolean;running:boolean}>;
  listModels?: () => Promise<Array<{ id: number; name: string; provider?: string | null; is_active?: boolean }>>;
  probe():Promise<{ok:boolean;info:Record<string,unknown>;calib?:Record<string,unknown>}>;
  recipes(q:string,signal:AbortSignal):Promise<{count:number;items:DesktopRecipe[]}>;
  add(data:RecipeInput):Promise<{created:boolean}>;
  update(id:number,data:RecipeInput):Promise<unknown>;
  remove(ids:number[]):Promise<{deleted:number}>;
  clear():Promise<{deleted:number}>;
  export():Promise<{count:number;items:DesktopRecipe[];version:number}>;
  import(payload:{items:unknown[]}):Promise<{created:number;updated:number;skipped:number}>;
}
export type {DesktopRecipe};
