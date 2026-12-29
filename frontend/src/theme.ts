/** 窗口与独立 Vue 入口共享主题。Naive 会解析主色，因此传入明确的六位色值。
 * 普通 CSS 仍走各世界连续 --theme-depth 插值。 */
import { defineComponent, h, onBeforeUnmount, shallowRef } from "vue";
import { NConfigProvider, darkTheme, zhCN, dateZhCN, enUS, dateEnUS } from "naive-ui";

// Naive 需要实色进行内置混色，保持与 design/night.css 的层次一致。
const nightSurfaces = {
  bodyColor:"#1e1e1e", cardColor:"#272727", modalColor:"#272727", popoverColor:"#2f2f2f",
  tableColor:"#272727", tableHeaderColor:"#2b2b2b", inputColor:"#343434", actionColor:"#2b2b2b",
  codeColor:"#242424", hoverColor:"rgba(255,255,255,.06)", pressedColor:"rgba(255,255,255,.10)",
  borderColor:"rgba(255,255,255,.11)", dividerColor:"rgba(255,255,255,.09)",
  textColor1:"#ededed", textColor2:"#b8b8b8", textColor3:"#8c8c8c", placeholderColor:"#8a8a8a",
};

const shadow = "0 0 0 1px var(--border), 0 1px 3px rgb(0 0 0 / 16%)";
function read(root: HTMLElement) {
  const dark=root.dataset.theme==="dark";
  // 仅在挂载或切换主题时解析根令牌；不能把 color-mix() 直接交给 Naive 的颜色解析器。
  const css=getComputedStyle(root);
  function swatch(name:string,fallback:string) {
    const value=css.getPropertyValue(name).trim();
    if(/^#[0-9a-f]{6}$/i.test(value))return value;
    // plan-ui9fix23：解析 color-mix / rgb() 等计算色值（如石墨 --theme-depth 动态色），交给 Naive 合法 #rrggbb。
    const probe=document.createElement("span");
    probe.style.color=value;
    probe.style.display="none";
    root.appendChild(probe);
    const resolved=getComputedStyle(probe).color;
    probe.remove();
    const m=/rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(resolved);
    if(m){
      const hex=(n:string)=>Number(n).toString(16).padStart(2,"0");
      return "#"+hex(m[1])+hex(m[2])+hex(m[3]);
    }
    return fallback;
  }
  const primaryColor=swatch("--world-solid",dark?"#e6e6e6":"#262626");
  const primaryColorHover=swatch("--world-over",primaryColor);
  const primaryColorPressed=swatch("--world-down",primaryColor);
  const mark=swatch("--world-mark",primaryColor);
  return {
    dark,
    overrides: { common:{
      ...(dark ? {
        ...nightSurfaces, bodyColor:swatch("--night-window",nightSurfaces.bodyColor),
        cardColor:swatch("--night-card",nightSurfaces.cardColor),
        modalColor:swatch("--night-card",nightSurfaces.modalColor),
        popoverColor:swatch("--night-float",nightSurfaces.popoverColor),
        tableColor:swatch("--night-card",nightSurfaces.tableColor),
        tableHeaderColor:swatch("--night-field",nightSurfaces.tableHeaderColor),
        actionColor:swatch("--night-field",nightSurfaces.actionColor),
        inputColor:swatch("--night-field",nightSurfaces.inputColor),
      } : {
        textColor1: "#000000",
        textColor2: "#000000",
        textColor3: "#000000",
        placeholderColor: "#666666",
      }),
      primaryColor, primaryColorHover, primaryColorPressed, primaryColorSuppl:primaryColor,
      borderRadius:css.getPropertyValue("--r-md").trim()||"8px",
      fontFamily:"var(--font-sans)",fontFamilyMono:"var(--font-mono)",
      heightTiny:"24px",heightSmall:"28px",heightMedium:"32px",heightLarge:"36px",
    }, Button:{
      // plan-ui06-1 旧版四档按钮与输入控件共享高度，字号和左右内边距独立取值。
      heightTiny:"var(--btn-h-xs)",heightSmall:"var(--btn-h-sm)",heightMedium:"var(--btn-h-md)",heightLarge:"var(--btn-h-lg)",
      paddingTiny:"0 var(--btn-px-xs)",paddingSmall:"0 var(--btn-px-sm)",paddingMedium:"0 var(--btn-px-md)",paddingLarge:"0 var(--btn-px-lg)",
      fontSizeTiny:"11px",fontSizeSmall:"12px",fontSizeMedium:"13px",fontSizeLarge:"14px",
    }, Input:{
      heightSmall:"var(--ctl-h-sm)",heightMedium:"var(--ctl-h-md)",heightLarge:"var(--ctl-h-lg)",
      paddingSmall:"0 var(--ctl-px)",paddingMedium:"0 var(--ctl-px)",paddingLarge:"0 var(--ctl-px)",
      border:"1px solid var(--border)",borderHover:"1px solid var(--control-hover)",
      borderFocus:"1px solid var(--text-2)",boxShadowFocus:"none",
    }, Slider:{
  railColor: "var(--control-rail)",
  railColorHover: "var(--control-rail)",
  fillColor: "var(--accent)",
  fillColorHover: "var(--accent-hover)",
  handleSize: "14px",
  handleColor: "var(--control-thumb)",
  handleBoxShadow: shadow,
  handleBoxShadowHover: shadow,
  handleBoxShadowActive: shadow,
  handleBoxShadowFocus: shadow,
},
       Switch:{
  railColor: "var(--control-rail)",
  railColorActive: "var(--accent)",
  buttonColor: "var(--control-thumb)",
  buttonBoxShadow: "0 1px 3px rgb(0 0 0 / 18%)",
  boxShadowFocus: "none",
  railWidthMedium: "36px",
  railHeightMedium: "20px",
  buttonHeightMedium: "16px",
  buttonWidthMedium: "16px",
},
       Checkbox:{colorChecked:mark,borderChecked:"1px solid "+mark},
    },
  };
}

// plan-20261216-split-ink：消息卡、菜单和右栏会独立挂载，但它们读取同一组窗口令牌。
// 每个根只保留一份浅快照，避免虚拟行进出时交替读样式、写 DOM；不跨窗口缓存颜色。
function observeTheme(root: HTMLElement) {
  const config = shallowRef(read(root));
  const english = shallowRef(root.dataset.lang === "en");
  let { theme, world } = root.dataset;
  let depthKey = root.style.getPropertyValue("--theme-depth") + "|" + root.style.getPropertyValue("--sidebar-depth");
  const observer = new MutationObserver(() => {
    const next = root.dataset;
    const nextDepth = root.style.getPropertyValue("--theme-depth") + "|" + root.style.getPropertyValue("--sidebar-depth");
    // 语言切换只更新本地化配置，不重新读取或合成颜色。
    english.value = next.lang === "en";
    if (next.theme === theme && next.world === world && nextDepth === depthKey) return;
    theme = next.theme;
    world = next.world;
    depthKey = nextDepth;
    config.value = read(root);
  });
  observer.observe(root, { attributeFilter: ["data-theme", "data-world", "data-lang", "style"] });
  return { config, english, observer, clients: 0 };
}

const themes = new WeakMap<HTMLElement, ReturnType<typeof observeTheme>>();

function useWindowTheme() {
  const root = document.documentElement;
  const shared = themes.get(root) ?? observeTheme(root);
  if (shared.clients++ === 0) themes.set(root, shared);
  onBeforeUnmount(() => {
    if (--shared.clients === 0) {
      shared.observer.disconnect();
      themes.delete(root);
    }
  });
  return shared;
}

/** 独立 Vue 插件也可读取同一份界面语言，避免每个弹层各挂一只根观察器。 */
export function useEnglish() {
  return useWindowTheme().english;
}

export const WorkbenchTheme = defineComponent({
  setup(_, { slots }) {
    const { config, english } = useWindowTheme();
    return () => h(NConfigProvider,{
      abstract:true, locale:english.value ? enUS : zhCN, dateLocale:english.value ? dateEnUS : dateZhCN,
      theme:config.value.dark ? darkTheme : null, themeOverrides:config.value.overrides,
    }, slots);
  },
});
