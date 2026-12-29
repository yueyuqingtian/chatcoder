/** 创建表单是展示插件，既有应用宿主唯一持有项目、点击创建、载入与核对回执。 */
import {useSyncExternalStore} from "react";
import {h} from "vue";
import {installGroup} from "../../../frontend/src/core/plugins";
import {LaunchForm,LaunchTools,LaunchReview,LaunchFooter,
  type SetupState,type TeamTools,type ReviewState,type LaunchActions} from "../../../frontend/src/plugins/launch";
import {glyph} from "./rowGlyph";
import {NaiveHost} from "../components/ui/NaiveHost";
const slots=installGroup("workbench.collaboration.launch",{
  form:LaunchForm,tools:LaunchTools,review:LaunchReview,footer:LaunchFooter,
});
if(import.meta.hot)import.meta.hot.dispose(slots.dispose);
const icons={
  reload:glyph("reload",14,"reload"),folderAdd:glyph("folderAdd",16,"folderAdd"),
  team:glyph("team",15,"team"),cluster:glyph("cluster",15,"cluster"),
  plus:glyph("plus",16,"plus"),arrowRight:glyph("arrowRight",16,"arrowRight"),
  setting:glyph("setting",15,"setting"),
};
export const nativeLaunch=typeof location!=="undefined"&&new URLSearchParams(location.search).get("legacy")!=="1";

export function SetupForm({model}:{model:SetupState}){
  useSyncExternalStore(slots.subscribe,slots.version);
  const Page=slots.get("form")??LaunchForm;
  return <NaiveHost style={{display:"contents"}} node={h(Page,{model,icons})}/>;
}
export function SetupTools({model}:{model:TeamTools}){
  useSyncExternalStore(slots.subscribe,slots.version);
  const Page=slots.get("tools")??LaunchTools;
  return <NaiveHost style={{display:"contents"}} node={h(Page,{model,icons})}/>;
}
export function SetupReview({model}:{model:ReviewState}){
  useSyncExternalStore(slots.subscribe,slots.version);
  const Page=slots.get("review")??LaunchReview;
  return <NaiveHost style={{display:"contents"}} node={h(Page,{model})}/>;
}
export function SetupFooter({model}:{model:LaunchActions}){
  useSyncExternalStore(slots.subscribe,slots.version);
  const Page=slots.get("footer")??LaunchFooter;
  return <NaiveHost style={{display:"contents"}} node={h(Page,{model,icons})}/>;
}
