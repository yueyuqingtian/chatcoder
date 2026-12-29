import { defineAsyncComponent, type Component } from "vue";
import {disposeHighlights} from "../native-stream/highlight";
import {settingsLoaders} from "../native-desk/extraSettings";
import {panelLoaders} from "../native-inspector/registry";
import { renderer } from "../core-plugins/render";
import type { Entry } from "../core-plugins/manager";
import { NativeHome,NativeSidebar,NativeCommands,NativePage } from "../native-desk";
import { NativeTranscript } from "../native-stream";
import NativeComposer from "../features/session/Composer.vue";
import NativeGoal from "../features/session/Goal.vue";
import { NativeHeading } from "../native/heading";
import { NativeUndo } from "../native/composer";
import PanelDivider from "../features/shell/Divider.vue";
import { NavigationBar,windowButtons } from "./windowChrome";
import Pending from "../app/Pending.vue";
import LoadError from "../app/LoadError.vue";

function deferred<T extends Component>(loader:()=>Promise<T>){
  return defineAsyncComponent<T>({loader,delay:180,timeout:15000,loadingComponent:Pending,errorComponent:LoadError});
}
const settingsModule=()=>import("../native-inspector/settings");
const definitions={
  collaborationSidebar:deferred(()=>import("../features/collaboration/CollabSidebar.vue").then(m=>m.default)),
  collaborationWorkspace:deferred(()=>import("../features/collaboration/CollabWorkspace.vue").then(m=>m.default)),
  projectDialog:defineAsyncComponent(()=>import("../features/project/ProjectDialog.vue").then(m=>m.default)),
  confirmDialog:defineAsyncComponent(()=>import("../design/ConfirmDialog.vue").then(m=>m.default)),
  imageLightbox:defineAsyncComponent(()=>import("../design/ImageLightbox.vue").then(m=>m.default)),
  contentWidth:defineAsyncComponent(()=>import("../features/session/ContentWidthResizer.vue").then(m=>m.default)),
  "page.market":deferred(()=>import("../native-desk/market").then(m=>m.default)),
  "page.scheduled":deferred(()=>import("../native-desk/preferencePages").then(m=>m.nativeSchedule(true))),
  "page.archive":deferred(()=>import("../native-desk/archive").then(m=>m.default)),
  home:NativeHome, sidebar:NativeSidebar, commands:NativeCommands, page:NativePage,
  whatsNew:defineAsyncComponent(()=>import("../features/settings/WhatsNew.vue")),
  settings:deferred(()=>settingsModule().then(m=>m.NativeSettings)),
  catalog:deferred(()=>settingsModule().then(m=>m.NativeSettingsNavigation)),
  inspector:deferred(()=>import("../native-inspector/inspector").then(m=>m.NativeInspector)),
  miniChat:deferred(()=>import("../features/inspector/MiniChat.vue").then(m=>m.default)),
  navigation:NavigationBar,windows:windowButtons,divider:PanelDivider,transcript:NativeTranscript,
  composer:NativeComposer,undo:NativeUndo,heading:NativeHeading,goal:NativeGoal,
};
export type ViewId=keyof typeof definitions;
export function feature(id:ViewId):Entry{return viewEntry(id,definitions[id]);}
function viewEntry(id:string,view:Component):Entry{
  return {
    manifest:{id:"workbench."+id,scope:"window",version:"1.0.0",engineRange:"^1",
      requires:[{id:"core.render",major:1}],capabilities:[renderer]},
    activate(ctx){
      const off=ctx.use(renderer).contribute(id,view);
      ctx.defer(off);
      if(id==="transcript")ctx.defer(disposeHighlights);
    },
  };
}
export const optionalGroups=[
  {name:"collaboration",ids:["collaborationSidebar","collaborationWorkspace"]},
  {name:"market",ids:["page.market"]},
  {name:"archive",ids:["page.archive"]},
  {name:"scheduled",ids:["page.scheduled"]},
  {name:"settings",ids:["settings","catalog"]},
  {name:"inspector",ids:["inspector"]},
  {name:"miniChat",ids:["miniChat"]},
  {name:"whatsNew",ids:["whatsNew"]},
] as const;
const optionalIds=new Set<ViewId>(optionalGroups.flatMap(group=>Array.from<ViewId>(group.ids)));
export const builtinViews=(Object.keys(definitions) as ViewId[]).filter(id=>!optionalIds.has(id)).map(feature);
// plan-ui07-1 每个设置页、工具页各自拥有注册与撤销生命周期，懒加载失败只影响当前槽位。
function independent(prefix:string,loaders:Record<string,()=>Promise<Component>>){
  return Object.entries(loaders).map(([key,load])=>{
    const name=prefix+"."+key;
    return {name,entries:[viewEntry(name,deferred(load))]};
  });
}
export const optionalViews=[
  ...optionalGroups.map(group=>({name:group.name,entries:group.ids.map(feature)})),
  ...independent("settings",settingsLoaders),
  ...independent("panel",panelLoaders),
];
