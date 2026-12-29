import { useSyncExternalStore } from "react";
import { h } from "vue";
import { installGroup } from "../../../frontend/src/core/plugins";
import { ActionStrip,TimeHandle,type TimeView,type ActionView,type MessageIcons } from "../../../frontend/src/plugins/messageActions";
import { NaiveHost } from "../components/ui/NaiveHost";
import { glyph } from "./rowGlyph";

const elements=installGroup("workbench.actions",{buttons:ActionStrip,time:TimeHandle});
if(import.meta.hot)import.meta.hot.dispose(elements.dispose);
export const nativeActions=new URLSearchParams(window.location.search).get("legacy")!=="1";
const icons:MessageIcons={
  copy:glyph("copy",15,"copy"),done:glyph("check",15,"check"),up:glyph("like",15,"up"),down:glyph("dislike",15,"down"),
  undo:glyph("rollback",15,"rollback"),retry:glyph("reload",15,"regen"),
};
const clock=glyph("clockCircle",15,"clock");

export function ActionPort({view,owner}:{view:ActionView;owner?:number}){
  useSyncExternalStore(elements.subscribe,elements.version);
  const Controls=elements.get("buttons")??ActionStrip;
  return <NaiveHost data-owner={owner} data-actions="vue" className={"msg-actions scope-"+view.scope}
    node={h(Controls,{view,icons})}/>;
}

export function TimePort({view}:{view:TimeView}){
  useSyncExternalStore(elements.subscribe,elements.version);
  const Clock=elements.get("time")??TimeHandle;
  return <NaiveHost data-timer="vue" className="turn-worktime-bar" node={h(Clock,{view,clock})}/>;
}
