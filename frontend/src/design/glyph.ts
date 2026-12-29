/** plan-20261216-letterpress：相同的折角、圆端和开口，低分辨率下也能按轮廓区分动作。 */
import { h } from "vue";
import DadaMascot from "./DadaMascot.vue";

import { GLYPHS, type GlyphKey } from "../../../client/src/components/iconkit/glyphs";
// plan-ui02-1 导航与页面标题沿用 SettingsGlyphs 的轮廓和光学线宽。
export const settingsIcons:Record<string,GlyphKey> = {
  general: "control", appearance: "bgColors", voice: "audio", pets: "paw", desktop: "desktop",
  models: "deploymentUnit", memory: "brain", extensions: "appstoreAdd", subagents: "team",
  workflows: "partition", collaboration: "cluster", rules: "fileText", hooks: "hook", policy: "safetyCertificate",
  scheduled: "schedule", usage: "barChart", index: "database", worktrees: "branches",
  diagnostics: "pulse", archive: "archive", about: "infoCircle", playground: "game",
};

export const glyphPaths: Record<string, [string, string?]> = {
  chat: ["M12 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-7", "m9 15 1-4L18.2 2.8a2.12 2.12 0 0 1 3 3L13 14zM16.5 4.5l3 3"],
  search: ["M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0Z", "m15 15 6 6M7 10a3 3 0 0 1 3-3"],
  scheduled: ["M4 8a9 9 0 1 0 3-4M3 3v5h5", "M12 7v5l4 2"],
  skills: ["m3 7 9-4 9 4-9 4zM3 12l9 4 9-4", "m3 17 9 4 9-4"],
  models: ["m9 3-4 4 4 4m6 2 4 4-4 4", "M5 7h10a4 4 0 0 1 4 4M19 17H9a4 4 0 0 1-4-4"],
  project: ["M3 18.5V6a2 2 0 0 1 2-2h5l2.5 3H19a2 2 0 0 1 2 2v9.5A1.5 1.5 0 0 1 19.5 20h-15A1.5 1.5 0 0 1 3 18.5Z", "M9 13.5h6M12 10.5v6"],
  draft: ["M9 19H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2h-3l-5 3", "m7 9 3 3-3 3m6-1h4"],
  check: ["m4.5 12.5 5 5 10-11"],
  arrow: ["M4 12h15m-6-6 6 6-6 6"],
  back: ["M20 12H5m6-6-6 6 6 6"],
  general: ["M3 6h5m5 0h8M3 17h9m5 0h4", "M13 6a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0Zm4 11a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0Z"],
  appearance: ["M4 7V4a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v6a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2Z", "M4 8h16m-10 4v6a2 2 0 0 0 4 0v-6M8 3v2m4-2v2"],
  usage: ["M3 4v14a2 2 0 0 0 2 2h16", "M8 15v-4m5 4V5m5 10V9"],
  worktrees: ["M5 16V8m0 6h9a4 4 0 0 0 4-4V8", "M7.5 5.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0Zm13 0a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0Zm-13 13a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0Z"],
  diagnostics: ["M3 12h4l3-8 4 16 3-8h4"],
  archive: ["M4 8v11a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1V8M3 4h18v4H3z", "M9 12h6"],
  index: ["M4 3h13v4H8v11H4ZM8 7h12v7", "M12 15a4 4 0 1 0 8 0 4 4 0 0 0-8 0Zm7 3 3 3"],
  connector: ["M5 4v5m6-5v5M3 9h10v3a5 5 0 0 1-10 0ZM8 17v1a3 3 0 0 0 3 3h4a4 4 0 0 0 4-4v-4", "M17 6h4v7h-4z"],
  microapp: ["M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM3 9h18", "M7 6.5h.1m3 0h.1M8 14.5h3m3-2.5 3 2.5-3 2.5"],
  extensions: ["M4 4h6v6H4zM4 14h6v6H4zm10 0h6v6h-6z", "M17 3v8m-4-4h8"],
  memory: ["M12 6Q8 3 3 4v14q5-1 9 2 4-3 9-2V4q-5-1-9 2v14", "M6 9h3m-3 4h3m6-4h3m-3 4h2"],
  workflows: ["M3 4h7v6H3zm11 10h7v6h-7z", "M10 7h5a2 2 0 0 1 2 2v5M14 17H9a2 2 0 0 1-2-2v-5"],
  rules: ["M4 3h10l5 5v13H4ZM14 3v5h5", "M8 9h2m-2 4h7m-7 4h5"],
  hooks: ["M6 9a3 3 0 1 0 0-6 3 3 0 1 0 0 6Zm0 0v5a6 6 0 0 0 12 0V9", "m15 12 3-3 3 3"],
  policy: ["M12 3 4 6v5q0 7 8 10 8-3 8-10V6Z", "m8 12 3 3 5-6"],
  collaboration: ["M3 18v-2a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v2M9 10a3 3 0 1 0 0-6 3 3 0 1 0 0 6", "M15 4a3 3 0 0 1 0 6m1 2q5 0 5 5v1"],
  subagents: ["M12 9a3 3 0 1 0 0-6 3 3 0 1 0 0 6M5 15a3 3 0 1 0 0 6 3 3 0 1 0 0-6m14 0a3 3 0 1 0 0 6 3 3 0 1 0 0-6", "M12 9v3m-7 3v-3h14v3"],
  desktop: ["M3 4h18v13H3Zm6 16h6m-3-3v3", "m7 9 2 2-2 2m5 0h4"],
  playground: ["M9 3v6L3 19q0 2 2 2h14q2 0 2-2L15 9V3M7 3h10", "M7 13h10m-8 4h.3m4-1h.2"],
  about: ["M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0Z", "M12 7v.5m-2 4h2v5m-2 0h4"],
  pets: ["M6 8 5 3l5 3h4l5-3-1 5a8 8 0 1 1-12 0Z", "M9 12v1m6-1v1m-4 3h2"],
};

// plan-ui06-1 直接传路径的工具栏和弹窗也需要沿用同一个图标的光学线宽与悬停样式。
const pathNames = new Map(Object.entries(GLYPHS).map(([name,path])=>[String(path),name] as const));
// plan-ui04-1 共享旧版线稿和动效类，导航与标签单独传语义，避免页面名误选设置图标。
function draw(d:string,size:number,name:string,detail?:string) {
  const weight=size<18 ? 2.2-(Math.max(size,12)-12)*.08 : Math.max(1.45,1.72-(size-18)*.04);
  return h("svg", {
    class:name?"ic ic-"+name:"print-glyph", width:size,height:size,viewBox:"0 0 24 24",fill:"none",
    stroke:"currentColor","stroke-linecap":"round","stroke-linejoin":"round",
    "stroke-width":weight,"aria-hidden":"true",focusable:"false",
  },[h("path",{d}),detail&&h("path",{class:"print-detail",d:detail})]);
}
export function iconGlyph(key:GlyphKey,size=16,name:string=key) {
  return draw(GLYPHS[key],size,name);
}
export function glyph(key:string,size=18,fallback="") {
  if(Object.hasOwn(settingsIcons,key))return iconGlyph(settingsIcons[key],size,key);
  if(!key&&fallback){
    const name=pathNames.get(fallback);
    if(name)return draw(fallback,size,name);
  }
  if(Object.hasOwn(GLYPHS,key))return iconGlyph(key as GlyphKey,size);
  const [d,detail]=glyphPaths[key]??[fallback];
  return draw(d,size,"",detail);
}

/** 统一复用嗒嗒吉祥物图标，替代旧的双折线占位标志。 */
export function imprint() {
  return h(DadaMascot, { variant: "icon", size: 28, blink: false });
}
