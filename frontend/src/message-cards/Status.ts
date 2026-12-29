import { defineComponent,h,ref,watch,type PropType } from "vue";
import { NButton,NTooltip,NPagination } from "naive-ui";
import { glyph } from "../design/glyph";
import "./status.css";

export type PlanHead={
  status?:{label:string;tone:string}|null;copied:boolean;copy():void;
};
export function planHeader(v:PlanHead){
  const label=v.copied?"已复制":"复制计划";
  return [
    h("span",{class:"plan-card-label"},[
      glyph("rules",14),h("span","计划"),
      v.status&&h("span",{class:"plan-card-status","data-tone":v.status.tone},[
        h("span",{class:"plan-card-dot","aria-hidden":true}),v.status.label,
      ]),
    ]),
    h(NTooltip,{delay:380},{default:()=>label,trigger:()=>h(NButton,{size:"tiny",circle:true,quaternary:true,
      "aria-label":label,class:"plan-card-copy",onClick:v.copy},
      {default:()=>v.copied?glyph("check",14):glyph("",14,"M8 8h12v13H8zM15 5V3H3v12h2")})}),
  ];
}
export function planOpen(path:string,click:()=>void){
  return h(NTooltip,{delay:400,style:{maxWidth:"min(82vw,460px)",overflowWrap:"anywhere"}},
    {default:()=>path,trigger:()=>h(NButton,{type:"primary",round:true,onClick:click},
      {default:()=>["查看完整计划",glyph("arrow",14)]})});
}

export type CompactHeader={open:boolean;index:number;count:number;saved:number;trigger:string;toggle():void};
export function compact(v:CompactHeader){
  const restored=v.trigger==="已还原";
  return h("button",{type:"button",class:["compact-card-row",v.open&&"expanded"],
    "aria-expanded":v.open,onClick:v.toggle,onKeydown:(e:KeyboardEvent)=>{
      if(e.isComposing||e.keyCode===229)return;
      if(e.key==="Enter"||e.key===" "){e.preventDefault();v.toggle();}
    }},[
    h("span",{class:"compact-card-icon"},[glyph("",14,"M4 5v14M20 5v14M9 8l3 3 3-3M9 16l3-3 3 3")]),
    h("span",{class:"compact-card-title"},restored?"上下文已还原":"上下文已自动压缩"),
    h("span",{class:["compact-card-chevron",v.open&&"open"]},[glyph("",13,"m9 5 7 7-7 7")]),
  ]);
}

export type OriginalRows={id:string;count:number;get(i:number):{role:string;text:string}};
export const Originals=defineComponent({
  props:{rows:{type:Object as PropType<OriginalRows>,required:true}},
  setup(p){
    const size=20,page=ref(1),root=ref<HTMLElement>();
    watch(()=>p.rows.id,()=>{page.value=1;});
    watch(()=>p.rows.count,n=>{page.value=Math.min(page.value,Math.max(1,Math.ceil(n/size)));});
    return ()=>{
      const first=(page.value-1)*size,count=p.rows.count;
      return [
        h("div",{class:"compact-restored-list",ref:root,role:"region","aria-label":"压缩前消息",tabindex:0},
          Array.from({length:Math.max(0,Math.min(size,count-first))},(_,i)=>{
            const row=p.rows.get(first+i);
            return h("div",{key:first+i,class:"compact-restored-msg"},[
              h("span",{class:"compact-restored-role"},row.role),h("span",{class:"compact-restored-text"},row.text),
            ]);
          })),
        count>size&&h(NPagination,{class:"wb-restored-pages",size:"small",page:page.value,itemCount:count,pageSize:size,pageSlot:5,
          onUpdatePage:(next:number)=>{page.value=next;if(root.value)root.value.scrollTop=0;}}),
      ];
    };
  },
});

// 此处没有工具参数、批准动作或权限回调；仅呈现已由宿主整理的说明。
export function requestLabel(tool:string,action:string,queued:number){
  return [
    h("span",{class:"approval-head-text"},[
      h("span",{class:"approval-head-tool"},tool),h("span",{class:"approval-head-action"},"想要"+action),
    ]),
    queued>0&&h("span",{class:"approval-head-queue"},"另有 "+queued+" 项待审批"),
  ];
}
export function requestSource(agentId:number|null,title:string){
  return [glyph("subagents",13),h("span",{class:"approval-source-text"},[
    "来自子代理"+(agentId==null?"":" #"+agentId),
    title&&h(NTooltip,{delay:360,style:{maxWidth:"min(460px,82vw)",overflowWrap:"anywhere"}},
      {default:()=>title,trigger:()=>h("span",{class:"approval-source-title",tabindex:0},"「"+title+"」")}),
  ])];
}
