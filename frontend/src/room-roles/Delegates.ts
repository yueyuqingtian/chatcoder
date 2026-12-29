import {defineComponent,h,reactive,ref,watch,type PropType} from "vue";
import {focusIn} from "../design-support/scopeRail";
import "../design-support/room-delegates.css";
import {NButton,NCollapseTransition} from "naive-ui";
import {glyph} from "../plugins/rowTip";
import type {Logos,SymbolName} from "./shared";

type Note={id:string;source:string;text:string};
type Detail={
  parent?:string;description?:string;text?:string;error?:string;notes:Note[];
  plan:{status:string;step:string;state:string;icon:SymbolName}[];
  calls:{key:string;name:string;summary:string;label:string}[];
};
type Participant={id:string;name:string;status:string;state:string;summary:string;
  parent:boolean;flag?:"fail"|"running";details():Detail};
export type Progress={
  prefix:string;symbol:Logos["symbol"];delegations:number;children:Participant[];
  count:number;messages():Note[];
};

function exchange(notes:Note[]){
  return notes.map(n=>h("div",{key:n.id,class:"co-delegate-note"},[
    h("strong",n.source),h("div",n.text),
  ]));
}

function detail(v:Progress,child:Participant){
  const d=child.details();
  const empty=!(d.description||d.text||d.error||d.notes.length||d.calls.length||d.plan.length);
  return h("div",{class:"co-delegate-detail"},[
    d.parent&&h("div","上级："+d.parent),
    d.description&&h("div",d.description),
    ...exchange(d.notes),
    d.plan.length>0&&h("ol",{class:"co-plan-list","aria-label":"子代理执行计划"},d.plan.map((p,i)=>
      h("li",{key:i,"data-status":p.status},[
        h("span",{"aria-label":p.state},[glyph(v.symbol(p.icon,14))]),h("span",p.step),
      ]))),
    d.calls.length>0&&h("ul",{"aria-label":"子代理工具调用"},d.calls.map(c=>
      h("li",{key:c.key},[h("span",c.name),h("span",c.summary),h("span",c.label)]))),
    d.text&&h("div",{class:"co-delegate-note"},[h("strong","子代理回复"),h("div",d.text)]),
    d.error&&h("div",{class:"co-delegate-error"},d.error),
    empty&&h("div","当前软件未返回更多子代理详情。"),
  ]);
}

export const Delegates=defineComponent({
  name:"RoomDelegates",
  props:{view:{type:Object as PropType<Progress>,required:true}},
  setup(props){
    const opened=reactive(new Set<string>());
    const panel=ref<HTMLElement>();
    let lastFailure:string|undefined;
    function nextFailure(){
      const rows=props.view.children;
      const failures=rows.filter(c=>c.flag==="fail");
      if(!failures.length)return;
      const child=failures[(failures.findIndex(c=>c.id===lastFailure)+1)%failures.length];
      lastFailure=child.id;
      panel.value?.dispatchEvent(new Event("chatcoder:locate-delegate",{bubbles:true}));
      opened.add("child:"+child.id);
      focusIn(panel,`[data-person="${rows.indexOf(child)}"] .co-process-toggle`);
    }
    watch(()=>props.view.children,children=>{
      const ids=new Set(children.map(c=>"child:"+c.id));
      for(const id of opened)if(id!=="parent"&&!ids.has(id))opened.delete(id);
    });
    function row(v:Progress,index:number,child?:Participant){
      const key=child?"child:"+child.id:"parent";
      const id=v.prefix+"-"+index;
      const open=opened.has(key);
      return h("div",{key,"data-person":index,class:["co-process-section",{"co-delegate-row":!!child}]},[
        h("button",{type:"button",class:"btn btn-block tc-row has-output co-process-toggle",
          "aria-expanded":open,"aria-controls":id,"aria-label":child?child.name+"，"+child.status:undefined,
          "data-tool-state":child?.flag,
          onClick:()=>{if(open)opened.delete(key);else opened.add(key);},
        },[
          h("span",{class:"tc-icon"},[glyph(v.symbol(child&&!child.parent?"robot":"branches",16))]),
          ...(child?[
            h("span",{class:"co-delegate-title co-clip"},child.name),
            h("span",{class:"co-process-summary co-clip"},open?"":child.summary),
            h("span",{class:"co-delegate-state","data-state":child.state},child.status),
          ]:["主代理通信 ",h("span",{class:"tc-meta"},String(v.count))]),
          h("span",{class:["tc-chevron",{open}]},[glyph(v.symbol("right",12))]),
        ]),
        h("div",{id},[
          h(NCollapseTransition,{show:open,displayDirective:"if"},{default:()=>child?
            detail(v,child):h("div",{class:"co-delegate-detail"},exchange(v.messages()))}),
        ]),
      ]);
    }
    return ()=>{
      const v=props.view;
      const failed=v.children.reduce((n,c)=>n+Number(c.flag==="fail"),0);
      return h("section",{ref:panel,class:"co-process co-delegates wb-room-agents","aria-label":"子代理","data-room-view":"delegates"},[
        h("div",{class:"co-delegate-caption"},[
          h("span",{class:"tc-icon"},[glyph(v.symbol("team",16))]),
          ...(v.delegations?["子代理委派 ",h("span",{class:"tc-meta"},v.delegations+" 次"),
            h("span",{class:"co-delegate-info"},"未返回独立进度")]:
            ["子代理 ",v.children.length>0&&h("span",{class:"tc-meta"},String(v.children.length))]),
          failed>0&&h(NButton,{size:"small",quaternary:true,class:"co-find-failure",onClick:nextFailure},
            {default:()=>"定位失败（"+failed+"）"}),
        ]),
        ...v.children.map((child,i)=>row(v,i,child)),
        v.count>0&&row(v,-1),
      ]);
    };
  },
});
