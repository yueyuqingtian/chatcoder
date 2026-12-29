/** 全屏工具内的主对话入口。无会话写入权限，折叠仍可键盘回到同一锚点。 */
import { defineComponent,h,type PropType } from "vue";
import { NSpin } from "naive-ui";
import { useEnglish } from "../theme";
import { command,useCommandHint } from "./commandHint";
import { glyph } from "../design/glyph";
import "./miniChrome.css";

export type MiniGrip={
  onPointerDown(event:PointerEvent):void;
  onPointerMove(event:PointerEvent):void;
  onPointerUp(event:PointerEvent):void;
};

export interface MiniEntryModel {
  running:boolean;
  message:string;
  anchor?:{right:number;bottom:number};
  element(el:HTMLElement|null):void;
  open(detail:number):void;
  grip:MiniGrip;
}
export interface MiniHeaderModel {
  title:string;
  running:boolean;
  queued:number;
  message:string;
  minus:string;
  pin:string;
  pinned:boolean;
  toggle():void;
  hide():void;
  grip:MiniGrip;
}

export const MiniEntry=defineComponent({
  name:"MiniEntry",
  props:{model:{type:Object as PropType<MiniEntryModel>,required:true}},
  setup(p){
    const en=useEnglish();
    const hint=useCommandHint(()=>({
      label:en.value?"Open chat or drag out of the toolbar":"打开主对话，可拖出工具栏",
      invoke:()=>p.model.open(0),
    }));
    const attach=(el:unknown)=>p.model.element(el instanceof HTMLElement?el:null);
    return ()=>hint.wrap(()=>{
      const m=p.model;
      return h("button",{
        type:"button",class:"mini-chat-pill",ref:attach,"data-mini-entry":"vue",
        style:m.anchor?{right:m.anchor.right+"px",bottom:m.anchor.bottom+"px"}:undefined,
        "aria-haspopup":"dialog","aria-label":en.value?"Open chat (draggable)":"打开对话小窗（可拖动）",
        ...hint.events,
        onPointerdown:(e:PointerEvent)=>{hint.close();m.grip.onPointerDown(e);},
        onPointermove:m.grip.onPointerMove,onPointerup:m.grip.onPointerUp,
        onClick:(e:MouseEvent)=>{hint.close();m.open(e.detail);},
      },[glyph("",16,m.message),h("span",en.value?"Chat":"对话"),m.running?h(NSpin,{size:12,"aria-hidden":true}):null]);
    });
  },
});

export const MiniHeader=defineComponent({
  name:"MiniHeader",
  props:{model:{type:Object as PropType<MiniHeaderModel>,required:true}},
  setup(p){
    const en=useEnglish();
    return ()=>{
      const m=p.model;
      const pin=en.value?"Pin chat":"常驻显示";
      const unpin=en.value?"Unpin and close on outside click":"取消常驻（点击外部会收起）";
      return h("div",{class:"mini-chat-head","data-mini-heading":"vue",
        onPointerdown:m.grip.onPointerDown,onPointermove:m.grip.onPointerMove,onPointerup:m.grip.onPointerUp,
      },[
        glyph("",16,m.message),
        h("span",{class:"mini-chat-title"},m.title||(en.value?"Current chat":"当前对话")),
        h("span",{class:"mini-chat-state","data-running":m.running?"1":"0"},
          m.running?(en.value?"Running":"执行中"):m.queued?(en.value?m.queued+" queued":m.queued+" 条待发送"):""),
        command({label:m.pinned?unpin:pin,invoke:m.toggle},"ui-icon-btn mini-chat-btn"+(m.pinned?" is-on":""),
          ()=>glyph("",15,m.pin),{"aria-label":pin,"aria-pressed":m.pinned}),
        command({label:en.value?"Collapse chat":"收起对话小窗",invoke:m.hide},"ui-icon-btn mini-chat-btn",
          ()=>glyph("",15,m.minus)),
      ]);
    };
  },
});
