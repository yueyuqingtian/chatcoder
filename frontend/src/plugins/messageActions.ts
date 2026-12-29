import { defineComponent,h,onBeforeUnmount,ref,watch,type PropType } from "vue";
import { glyph,rowTip,type Glyph } from "./rowTip";

type Mark="up"|"down";
type Action=Mark|"copy"|"retry"|"undo"|"done";
export type MessageIcons=Record<Action,Glyph>;
export type ActionView={
  key:string; label:string;stamp:string;scope:"user"|"ai"|"full";
  inherited:boolean;full:boolean;copy():Promise<boolean>;retry?():Promise<unknown>;undo?():void;
};
export type TimeView={
  duration:string;canCollapse:boolean;enabled:boolean;collapsed:boolean;change?():void;
};

export const ActionStrip=defineComponent({
  name:"ActionStrip",
  props:{view:{type:Object as PropType<ActionView>,required:true},icons:{type:Object as PropType<MessageIcons>,required:true}},
  setup(props){
    const {help,overlay,exit}=rowTip(()=>false);
    const vote=ref<Mark>(),copied=ref(false),sending=ref(false);
    let timer:number|undefined,generation=0,request=0;
    function reset(){
      ++generation;
      if(timer!==undefined)clearTimeout(timer);
      timer=undefined;
      vote.value=undefined;
      copied.value=sending.value=false;
      exit();
    }
    watch(()=>props.view.key,reset);
    onBeforeUnmount(reset);
    async function copy(){
      const seq=++request,gen=generation;
      if(!await props.view.copy()||gen!==generation||seq!==request)return;
      exit();
      copied.value=true;
      if(timer!==undefined)clearTimeout(timer);
      timer=window.setTimeout(()=>{copied.value=false;timer=undefined;},1500);
    }
    async function retry(){
      if(sending.value||!props.view.retry)return;
      const gen=generation;
      sending.value=true;
      try{await props.view.retry();}
      finally{if(gen===generation)sending.value=false;}
    }
    function choose(mark:Mark){
      vote.value=vote.value===mark?undefined:mark;
    }
    function button(id:Action,name:string,action:(()=>unknown)|undefined,active?:boolean,disabled=false){
      return h("button",{
        key:id==="done"?"copy":id,type:"button",disabled,
        class:["btn btn-ghost btn-xs btn-icon-only msg-action",{danger:id==="undo",active:id==="done"||active}],
        "aria-label":name,"aria-pressed":active,"aria-busy":id==="retry"&&sending.value||undefined,
        ...help(id==="done"?"已复制":name),onClick:disabled?undefined:action,
      },[glyph(props.icons[id])]);
    }
    return ()=>{
      const p=props.view;
      const human=p.scope==="user";
      const time=p.label?h("time",{class:"msg-timestamp",datetime:p.stamp},p.label):null;
      const extra=p.full&&p.scope==="ai";
      return [
        human&&time,
        h("div",{class:"msg-action-buttons",role:"group","aria-label":human?"提问操作":"回复操作"},[
          button(copied.value?"done":"copy","复制",copy),
          human&&p.full&&(p.inherited||!!p.undo)&&button("undo","撤销该轮及之后的对话与改动",p.undo,undefined,p.inherited),
          extra&&button("up","赞",()=>choose("up"),vote.value==="up"),
          extra&&button("down","踩",()=>choose("down"),vote.value==="down"),
          extra&&button("retry","重新生成此回复",retry,undefined,sending.value||!p.retry),
        ]),!human&&time,overlay(),
      ];
    };
  },
});

export const TimeHandle=defineComponent({
  name:"TimeHandle",
  props:{view:{type:Object as PropType<TimeView>,required:true},clock:{type:Object as PropType<Glyph>,required:true}},
  setup(props){
    const {help,overlay}=rowTip(()=>!props.view.enabled);
    return ()=>{
      const p=props.view;
      const controls=p.enabled?{
        role:"button",tabindex:0,"aria-expanded":!p.collapsed,
        ...help(p.collapsed?"展开工作过程":"折叠工作过程"),
        onClick:p.change,onKeydown:(e:KeyboardEvent)=>{
          if(e.isComposing||e.keyCode===229||e.repeat||(e.key!=="Enter"&&e.key!==" "))return;
          e.preventDefault();
          p.change?.();
        },
      }:{};
      return [h("div",{class:["turn-worktime",{clickable:p.enabled}],...controls},[
        glyph(props.clock),
        p.canCollapse&&h("span",{class:"turn-worktime-label"},"工作过程"),
        p.duration&&h("span",(p.canCollapse?"· ":"用时 ")+p.duration),
        p.canCollapse&&h("span",{class:["turn-worktime-arrow",{"is-hidden":!p.enabled}],"aria-hidden":true},[
          h("svg",{class:"ic ic-arrow-toggle",width:12,height:12,viewBox:"0 0 24 24",fill:"none",
            stroke:"currentColor","stroke-width":1.75,"stroke-linecap":"round","stroke-linejoin":"round",
            style:{transform:p.collapsed?"rotate(0deg)":"rotate(90deg)",transition:"transform var(--dur-3) var(--ease-spring)"}},
            [h("path",{d:"M9 18l6-6-6-6"})]),
        ]),
      ]),overlay()];
    };
  },
});
