import {defineComponent,h,type PropType} from "vue";
import {glyph,type Glyph} from "./rowTip";
import {Ticker} from "../message-cards/Thinking";

export type ProcessView={
  icon:Glyph;chevron:Glyph;verb:string;summary:string;preview?:string;previewKey?:string;
  thinking?:string;open:boolean;toggle():void;busy():boolean;
};

/** 主会话、子代理与协作时间线共享。仅接收单行显示信息，折叠时不构造详情。 */
export const ProcessHeading=defineComponent({
  name:"ProcessHeading",
  props:{view:{type:Object as PropType<ProcessView>,required:true}},
  setup(props){
    return ()=>{
      const p=props.view;
      const content=!p.open&&p.preview?
        [h("span",{key:p.previewKey??p.preview,class:"tc-process-preview text-shine"},p.preview)]:
        !p.open&&p.thinking?
        [
          h("span",{class:"tc-verb text-shine"},"正在思考"),
          h("span",{class:"thinking-ticker-wrap"},[h(Ticker,{text:p.thinking,busy:p.busy})]),
        ]:[
          h("span",{class:"tc-verb"},p.verb),
          p.summary&&h("span",{class:"tc-sep","aria-hidden":"true"},"·"),
          p.summary&&h("span",{class:"tc-explore-summary"},p.summary),
        ];
      return h("div",{
        role:"button",tabindex:0,"aria-expanded":p.open,"data-process-renderer":"vue",
        class:["tc-row has-output tc-process-head",{expanded:p.open}],
        onClick:()=>p.toggle(),
        onKeydown:(e:KeyboardEvent)=>{
          if(e.isComposing||e.keyCode===229||e.altKey||e.ctrlKey||e.metaKey)return;
          if(e.key==="Enter"||e.key===" "){
            e.preventDefault();
            if(!e.repeat)p.toggle();
          }
        },
      },[
        h("span",{class:"tc-icon"},[glyph(p.icon)]),...content,
        h("span",{class:["tc-chevron",{open:p.open}],"aria-hidden":"true"},[glyph(p.chevron)]),
      ]);
    };
  },
});
