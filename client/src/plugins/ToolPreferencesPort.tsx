import { useSyncExternalStore, type ReactElement } from "react";
import { h } from "vue";
import { installGroup } from "../../../frontend/src/core/plugins";
import { ToolPreferences } from "../../../frontend/src/plugins/toolPreferences";
import { WorkbenchTheme } from "../../../frontend/src/theme";
import { NaiveHost } from "../components/ui/NaiveHost";
import {
  hydrateToolCardPrefs, saveToolCardSection, SECTION_LABEL, useToolCardStore,
  type ToolCardDefaultForm, type ToolCardSection,
} from "../store/toolCard";

const preferences=installGroup("workbench.tool-display",{preferences:ToolPreferences});
if (import.meta.hot) import.meta.hot.dispose(preferences.dispose);
const read=() => preferences.get("preferences");
const legacy=typeof window!=="undefined" && new URLSearchParams(window.location.search).get("legacy")==="1";
const enLabels: Record<ToolCardSection,string> = {
  git:"Git", plan:"Plan", process:"Progress", subagent:"Subagents", workflow:"Workflow", bgtask:"Background tasks",
};

export const sectionName=(key:ToolCardSection,en:boolean) => (en?enLabels:SECTION_LABEL)[key];

export function ToolPreferencesPort({en,keys,labels,switchForm,fallback}:{
  en:boolean; keys:readonly ToolCardSection[]; labels?: Partial<Record<ToolCardSection,string>>;
  switchForm(next: ToolCardDefaultForm):void; fallback:ReactElement;
}) {
  const View=useSyncExternalStore(preferences.subscribe,read,read);
  const form=useToolCardStore(s=>s.defaultForm);
  const defaults=useToolCardStore(s=>s.sectionDefaults);
  const sync=useToolCardStore(s=>s.sync);
  if (legacy || !View) return fallback;
  const sections=keys.map(id=>({id,active:defaults[id], label:labels?.[id]??sectionName(id,en)}));
  const state={en, form, sections, sync, switchForm, retry:hydrateToolCardPrefs,
    toggle:(key:ToolCardSection, next:boolean) => {
      if (keys.includes(key)) saveToolCardSection(key,next);
    },
  };
  return <NaiveHost node={h(WorkbenchTheme,null,{default:()=>h(View,{state})})}/>;
}
