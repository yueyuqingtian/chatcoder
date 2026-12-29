import { h, type VNode } from "vue";
import PanelTabRows from "./PanelTabRows.vue";
import LauncherGrid from "./LauncherGrid.vue";
import { iconGlyph } from "../design/glyph";
import "./hub.css";

export type TabKey="task-summary"|"browser"|"terminal"|"files"|"workflow"|"side"|"git"|"microapp"|"subagent";
export type PanelTabView={id:TabKey;key:string;title:string;label:string};
export type Entry={id:TabKey;title:string;desc:string;onPick():void};
export type TabBar={
  tabs:PanelTabView[];active:string|null;browserBusy:boolean;empty:string;closeLabel:string;
  activate(key:string):void;close(key:string):void;
};
export type Launcher={
  title:string;subtitle:string;entries:Entry[];count:number;open:boolean;target:string;toggle():void;
  manage?:()=>VNode;editor?:()=>VNode;receipt?:string;move?:(e:KeyboardEvent,id:string)=>void;
};
export function icon(id:TabKey,size:number){
  switch(id){
    case "browser":return iconGlyph("global",size,"browser");
    case "files":return iconGlyph("folder",size,"files");
    case "workflow":return iconGlyph("partition",size,"workflow");
    case "task-summary":return iconGlyph("checkSquare",size,"tasks");
    case "terminal":return iconGlyph("terminal",size,"term");
    case "side":return iconGlyph("message",size,"message-square");
    case "git":return iconGlyph("branches",size,"git-branch");
    case "microapp":return iconGlyph("appstoreAdd",size,"ext");
    case "subagent":return iconGlyph("robot",size,"bot");
  }
}

// 旧版嵌入式宿主的槽签名要求 VNode[]；实际工作台直接挂载模板。
export function tabs(model:TabBar):VNode[]{return [h(PanelTabRows,{model})];}
export function launch(model:Launcher):VNode[]{return [h(LauncherGrid,{model})];}
