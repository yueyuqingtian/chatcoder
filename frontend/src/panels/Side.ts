import DadaMascot from "../design/DadaMascot.vue";
import { h } from "vue";
import { NButton, NTooltip } from "naive-ui";
import { action } from "../plugins/settingRows";
import { glyph } from "../design/glyph";
import "./side.css";

interface Choice {key:string;question:string;answer:string}
export interface SideData {
  active:number|null;
  children:{id:number;running:boolean}[];
  loading:boolean;
  creating:boolean;
  removing:boolean;
  hasReply:boolean;
  references:number;
  open:boolean;
  total:number;
  choices(start:number,limit:number):Choice[];
  picked:Set<string>;
  all:boolean;
  error:boolean;
}
export interface SideOps {
  picker(el:HTMLDivElement|null):void;
  trigger(el:HTMLSpanElement|null):void;
  select(id:number):void;
  search?():void;
  toggle():void;
  close():void;
  create():void;
  reload():void;
  remove():void;
  back():void;
  pick(key:string):void;
  selectAll():void;
  cancel():void;
  apply():void;
}
function icon(label:string,hint:string,action:()=>void,path:string,disabled=false,expanded?:boolean,danger=false){
  return h(NTooltip,{delay:400,placement:"bottom",disabled,keepAliveOnHover:false,
    style:{pointerEvents:"none",maxWidth:"min(30em,85vw)",overflowWrap:"anywhere"}},{
    default:()=>hint,
    trigger:()=>h(NButton,{size:"tiny",quaternary:true,disabled,onClick:action,type:danger?"error":"default",
      "aria-label":label,"aria-expanded":expanded},{default:()=>glyph("",13,path)}),
  });
}
export {default as SideHeader} from "../features/inspector/SideHeader.vue";
export {default as SidePicker} from "../features/inspector/SideQuotePicker.vue";
export function contextLine(count:number,size:string,clear:()=>void){
  return h("div",{class:"sd-context"},[glyph("chat",13),h("span",{class:"sd-context-text"},[
    "已引用主对话 "+count+" 轮上下文",h("span",{class:"sd-context-sub"}," · 约 "+size+" 字 · 随下一条提问发送一次")]),
    icon("取消引用","取消引用",clear,"M5 5l14 14M5 19 19 5"),
  ]);
}
export function sideEmpty(noParent:boolean,loading:boolean,busy:boolean,create:()=>void,error=false){
  return h("div",{class:"sd-empty wb-side-empty"},[
    h(DadaMascot,{size:56,variant:"sketch"}),h("strong",noParent?"先选择一个会话":loading?"正在读取侧边会话…":error?"暂时无法确认会话列表":"还没有侧边会话"),
    h("p",noParent?"侧边对话属于某个主会话，选中会话后即可开启。":"侧边会话与主对话共享同一套输入与消息展示。可以引用主对话的若干轮作为上下文，用来开启子任务。"),
    !loading&&!noParent&&!error&&action("新建侧边会话",create,busy),
  ]);
}
