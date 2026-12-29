/** Vue 视图只订阅必要的偏好切片。沿用现有主题与持久化逻辑、嗒嗒插画。 */
import { useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { h } from "vue";
import { useThemeStore, WORLDS } from "../../store/theme";
import {
  SECTION_LABEL, useToolCardStore, hydrateToolCardPrefs, saveToolCardForm, saveToolCardSection,
} from "../../store/toolCard";
import { UI_FONT_OPTIONS, useUiStore } from "../../store/ui";
import { APPEARANCE_DEFAULTS, FONT_RANGE } from "../../store/appearance";
import { isFontInstalled, revalidateFonts } from "../../utils/fontProbe";
import { Dada } from "../../components/mascot/Dada";
import { NaiveHost } from "../../components/ui/NaiveHost";
import { WorkbenchTheme } from "../../../../frontend/src/theme";
import { AppearanceView } from "../../../../frontend/src/plugins/appearance";
import type { AppearanceHost } from "../../../../frontend/src/core/appearance";

function makeHost(mount: AppearanceHost["mount"], wink: () => void): AppearanceHost {
  return {
    mount,
    read() {
      const {theme, world} = useThemeStore.getState();
      const {defaultForm:form, sectionDefaults:sections, sync} = useToolCardStore.getState();
      const {themeDepth, sidebarDepth, glassmorphism, glassStrength, glassNeedRestart, uiFontFamily,
        globalFontSize, chatLineHeight, contentMaxWidth, codeWordWrap, sidebarIconSize} = useUiStore.getState();
      return {theme, world, form, sections, sync, themeDepth, sidebarDepth, glassmorphism, glassStrength,
        glassNeedRestart, uiFontFamily, globalFontSize, chatLineHeight, contentMaxWidth, codeWordWrap, sidebarIconSize};
    },
    bind(cb) {
      const subscriptions = [
        useThemeStore.subscribe(cb), useUiStore.subscribe(cb),
        useToolCardStore.subscribe((a, b) => {
          if (a.defaultForm !== b.defaultForm || a.sectionDefaults !== b.sectionDefaults || a.sync !== b.sync) cb();
        }),
      ];
      hydrateToolCardPrefs();
      return () => subscriptions.forEach(stop => stop());
    },
    fonts() {
      revalidateFonts();
      return Object.entries(UI_FONT_OPTIONS).map(([value, data]) => {
        const disabled = value === "yahei" && !data.bundled && !isFontInstalled("Microsoft YaHei UI");
        return { value, label: data.label + (disabled ? "（未安装）" : ""), desc: data.desc, disabled };
      });
    },
    prefs: value => useUiStore.getState().setPrefs(value),
    mode: mode => useThemeStore.getState().setTheme(mode),
    choose(world) { useThemeStore.getState().setWorld(world); wink(); },
    defaults: APPEARANCE_DEFAULTS,
    fontRange: FONT_RANGE,
    sectionLabel: SECTION_LABEL,
    form: saveToolCardForm,
    toggle: saveToolCardSection,
    retry: hydrateToolCardPrefs,
  };
}

export default function Appearance() {
  const [targets, setTargets] = useState<HTMLElement[]>([]);
  const [wink, setWink] = useState(0);
  const world = useThemeStore(state => state.world);
  const host = useMemo(() => makeHost(setTargets, () => setWink(sequence => sequence + 1)), []);
  const node = useMemo(() => h(WorkbenchTheme,null,{ default: () => h(AppearanceView,{host}) }), [host]);
  return <>
    <NaiveHost node={node} />
    {targets.map((target,index) => {
      const selected = WORLDS[index] === world;
      return createPortal(<Dada key={selected ? wink : "off"} variant="rich" size={44} blink={false}
        mood={selected ? "happy" : "calm"} className={selected ? "dada-wink" : undefined} />, target, WORLDS[index]);
    })}
  </>;
}
