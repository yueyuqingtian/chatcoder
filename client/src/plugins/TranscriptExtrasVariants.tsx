import { createViews } from "./viewSlots";
import {h} from "vue";
import {extraNode} from "./TranscriptExtras";
import {glyph} from "./rowGlyph";
import {OptionTabs,GridPick,VariantTools,type Tab} from "../../../frontend/src/transcript-extras/Variants";

const views = createViews("workbench.transcript-variants", { OptionTabs, GridPick, VariantTools });
if (import.meta.hot) import.meta.hot.dispose(views.dispose);

/** 仅传标题、状态和本地交互；沙盒资料、消息与写入/发送动作不离开其原宿主。 */
const mark=glyph("check",9,"check"),large=glyph("fullscreen",13,"maximize"),code=glyph("code",14,"code");
type PickMode={pick:boolean;single:boolean};
export function TabsPort(v:PickMode&{tabs:Tab[];title:string}){
  const Draw = views.useView("OptionTabs");
  return extraNode(()=>h(Draw,{view:{...v,mark}}));
}
export function PickPort(v:PickMode&{label:string;picked:boolean;select():void;expand():void}){
  const Draw = views.useView("GridPick");
  return extraNode(()=>h(Draw,{view:{...v,mark,large}}));
}
export function ToolsPort(v:{multi:boolean;grid:boolean;source:boolean;layout(grid:boolean):void;inspect():void;expand():void}){
  const Draw = views.useView("VariantTools");
  return extraNode(()=>h(Draw,{view:{...v,code,large}}));
}
