// Eager bootstrap: only pure preference math and Vue state, not a single settings plugin.
import {ref,shallowRef} from "vue";
import {APPEARANCE_DEFAULTS,applyAppearance,normalizeAppearance} from "../../../client/src/store/appearance";
import {worlds,type World,type Appearance} from "../core/appearance";
export const UI_FONT_OPTIONS: Record<string, { label: string; desc: string; stack: string; bundled?: boolean }> = {
  inter: {
    label: "Inter + 系统锐利黑体（推荐）", desc: "内置 Inter 拉丁字形搭配系统高清中文黑体，清晰锐利", bundled: true,
    stack: '"Inter Variable", "PingFang SC", "HarmonyOS Sans SC", "MiSans", "Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI", sans-serif',
  },
  system: {
    label: "系统默认", desc: "苹方 / 微软雅黑 UI",
    stack: 'ui-sans-serif, system-ui, -apple-system, "PingFang SC", "Microsoft YaHei UI", "Segoe UI", "Microsoft YaHei", sans-serif',
  },
  // plan-20261116-bundled-fonts：思源黑体改为随应用内置（Noto Sans SC，同一套设计，OFL-1.1），
  // 字体族用独立名 Source Han Sans SC Bundled（@font-face 见 styles/fonts.css），
  // 首选项是内置名，后面的系统名只作为极端情况下的兜底。
  // HarmonyOS Sans 已从候选中移除（npm 无官方包，第三方包许可声明与华为字体协议不符）。
  sourcehan: {
    label: "思源黑体（内置）", desc: "内置字体，中文黑体", bundled: true,
    stack: '"Source Han Sans SC Bundled", "Source Han Sans SC", "Noto Sans SC", "Noto Sans CJK SC", "Microsoft YaHei UI", "PingFang SC", sans-serif',
  },
  yahei: {
    label: "微软雅黑", desc: "Windows 自带",
    stack: '"Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", sans-serif',
  },
};

export const PREF="chatcoder.ui-prefs";
export const WORLD="chatcoder.world";
export const world=ref<World>("graphite");
const defaults:Appearance={...APPEARANCE_DEFAULTS,chatLineHeight:1.62,contentMaxWidth:860,
  sidebarIconSize:16,uiFontFamily:"inter",glassmorphism:false,glassStrength:1,codeWordWrap:false};
export const prefs=shallowRef(defaults);
export function readPrefs(){
  try{return JSON.parse(localStorage.getItem(PREF)??"{}")??{};}catch{return {};}
}
export function apply(p:Appearance){
  const root=document.documentElement;
  root.dataset.world=world.value;
  applyAppearance(root,p);
  root.style.setProperty("--font-sans",(UI_FONT_OPTIONS[p.uiFontFamily]??UI_FONT_OPTIONS.inter).stack);
  root.style.setProperty("--chat-font","var(--font-sans)");
  root.style.setProperty("--chat-line-height",String(p.chatLineHeight));
  root.style.setProperty("--content-max-w",p.contentMaxWidth>0?Math.min(1600,p.contentMaxWidth)+"px":"100%");
  root.style.setProperty("--sidebar-icon",p.sidebarIconSize+"px");
  root.dataset.glass=p.glassmorphism?"on":"off";
  root.dataset.codeWrap=p.codeWordWrap?"on":"off";
  root.style.setProperty("--glass-strength",String(p.glassStrength===2?1.6:p.glassStrength===0?0.5:1));
  root.dataset.glassStrength=String(p.glassStrength);
}
// plan-co25-1 动效与工作台共享现有偏好和设计令牌，系统的减少动态效果仍优先。
export function setReducedMotion(reduce:boolean){
  const motionLevel=reduce?"reduced":"full";
  document.documentElement.dataset.motion=motionLevel;
  localStorage.setItem(PREF,JSON.stringify({...readPrefs(),motionLevel}));
}
export function applyStoredAppearance(){
  const saved=readPrefs();
  if(saved.motionLevel==="reduced"||saved.motionLevel==="full"||saved.motionLevel==="off"){
    document.documentElement.dataset.motion=saved.motionLevel;
  }
  const p={...defaults,...normalizeAppearance(saved)};
  for(const key of ["chatLineHeight","contentMaxWidth","sidebarIconSize","glassStrength"] as const){
    if(Number.isFinite(saved[key]))p[key]=saved[key];
  }
  if(Object.hasOwn(UI_FONT_OPTIONS,saved.uiFontFamily))p.uiFontFamily=saved.uiFontFamily;
  p.glassmorphism=saved.glassmorphism===true;
  p.codeWordWrap=saved.codeWordWrap===true;
  try{
    const legacy:Record<string,World>={mint:"forest",ocean:"tide",apricot:"campfire",lavender:"breeze"};
    const old=localStorage.getItem("chatcoder.tone")??"";
    const raw=localStorage.getItem(WORLD)??(Object.hasOwn(legacy,old)?legacy[old]:old);
    world.value=worlds.find(w=>w[0]===raw)?.[0]??"graphite";
  }catch{}
  prefs.value=p;
  apply(p);
}
if(typeof document!=="undefined")applyStoredAppearance();
