import {defineComponent,h,type PropType} from "vue";
import {NButton} from "naive-ui";
import {glyph,rowTip,type Glyph} from "../plugins/rowTip";
import "./extras.css";

export type AgentView={
  title:string;role:string;status:string;detail:string;error:boolean;shine:boolean;
  stateClass:string;running:boolean;symbol?:Glyph;chevron:Glyph;
  open?:()=>void;tip:string;
};

/** 头像仍复用共享角色组件。可点击时由唯一的原生按钮提供全卡命中区与键盘入口。 */
export const AgentBody=defineComponent({
  name:"AgentBody",
  props:{view:{type:Object as PropType<AgentView>,required:true}},
  setup(props){
    const {help,overlay}=rowTip(()=>false);
    return ()=>{
      const p=props.view;
      const body=[
        h("span",{class:"sa-top"},[
          h("span",{class:"sa-title wb-agent-task-label",dir:"auto"},p.title),
          h("span",{class:"sa-role-pill wb-agent-role",dir:"auto"},p.role),
          h("span",{class:"sa-right"},[
            h("span",{class:["sa-state wb-agent-status",p.stateClass]},[
              p.running&&h("span",{class:"sa-dot-run","aria-hidden":"true"}),
              p.symbol&&glyph(p.symbol),h("span",p.status),
            ]),
            p.open&&h("span",{class:"sa-open-hint","aria-hidden":"true"},[glyph(p.chevron)]),
          ]),
        ]),
        h("span",{class:["sa-sub",{"is-error":p.error}]},[
          h("span",{class:{"text-shine":p.shine}},p.detail),
        ]),
      ];
      return [
        h(p.open?"button":"div",{
          type:p.open?"button":undefined,class:"sa-body wb-agent-action","data-extra":"agent",
          onClick:p.open,...help(p.tip),
        },body),overlay(),
      ];
    };
  },
});

export type QuestionView={
  icon:Glyph;verb:string;source:string;title:string;chevron:Glyph;
  failed:boolean;expanded:boolean;toggle():void;
};
export function questionHead(p:QuestionView){
  return h("button",{
    type:"button",class:["tc-row has-output tc-sq-row wb-question-toggle",{expanded:p.expanded}],
    "data-tool-state":p.failed?"fail":"done","data-extra":"question",
    "aria-expanded":p.expanded,onClick:p.toggle,
  },[
    h("span",{class:"tc-icon"},[glyph(p.icon)]),
    h("span",{class:"tc-verb"},p.verb),
    h("span",{class:"tc-tool-name"},p.source),
    h("span",{class:"tc-sq-title",dir:"auto"},p.title),
    h("span",{class:["tc-chevron",{open:p.expanded}]},[glyph(p.chevron)]),
  ]);
}

export type Mark={kind:"bold"|"code"|"text";text:string};
export function inlineBody(text:string,parse:(source:string)=>Mark[]){
  function line(source:string,nested=false):ReturnType<typeof h>[]{
    return parse(source).map(span=>{
      if(span.kind==="code")return h("code",{class:"tc-sq-code"},span.text);
      if(span.kind==="bold"&&!nested)return h("strong",line(span.text,true));
      return h("span",span.text);
    });
  }
  return h("div",{class:"tc-sq-body wb-question-copy"},line(text));
}
export function questionJump(label:string,jump:()=>void){
  return h("div",{class:"tc-sq-foot wb-question-foot"},[
    h(NButton,{class:"wb-question-jump",size:"tiny",quaternary:true,onClick:jump},{default:()=>label}),
  ]);
}

export type ShotView={
  symbol:Glyph;browser:Glyph;label:string;source:string;hint:string;
  width:number;height:number;image?:string;
  inspect():void;reveal?:()=>void;
};
export const ShotPreview=defineComponent({
  name:"ShotPreview",
  props:{view:{type:Object as PropType<ShotView>,required:true}},
  setup(props){
    const {help,overlay}=rowTip(()=>false);
    return ()=>{
      const p=props.view;
      const style={width:p.width+"px",height:p.height+"px"};
      return h("div",{class:"shot-card wb-tool-shot","data-extra":"screenshot"},[
        h("div",{class:"shot-head"},[
          h("span",{class:"shot-head-ic"},[glyph(p.symbol)]),
          h("span",{class:"shot-head-label"},p.label),
          p.source&&h("span",{class:"shot-head-src",tabindex:0,...help(p.hint)},p.source),
          p.reveal&&h("button",{type:"button",class:"shot-head-link",onClick:p.reveal},[
            glyph(p.browser),"在浏览器中查看",
          ]),
        ]),
        p.image?h("button",{type:"button",class:"shot-thumb",style,
          "aria-label":"查看大图",onClick:p.inspect},[
          h("img",{src:p.image,alt:p.label,loading:"lazy",decoding:"async",draggable:false}),
        ]):h("div",{class:"shot-thumb is-loading",style,"aria-hidden":"true"}),
        overlay(),
      ]);
    };
  },
});
