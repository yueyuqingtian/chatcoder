import { defineComponent,h,nextTick,ref,watch,type PropType } from "vue";
import { glyph,rowTip,type Glyph } from "./rowTip";
import "./queue.css";

export type TrayItem={
  id:string;content:string;mode?:string|null;
  attachments?:unknown[];flushing?:boolean;deliveryUnknown?:boolean;paused?:boolean;
};
export type QueueView={
  items:readonly TrayItem[];
  label:{flush:string;remove:string;sending:string};
  act(id:string,op:"flush"|"remove"|"edit"):void;
};
export type QueueArt=Record<"attachment"|"remove"|"edit"|"flush",Glyph>;
const limit=12;
const modes:Readonly<Record<string,string>>={plan:"计划",readonly:"只读"};

/** 有界分组，绝不挂载整个队列。按键标识定位，不把正文当作身份或确认。 */
export const QueueList=defineComponent({
  name:"WorkspaceQueue",
  props:{view:{type:Object as PropType<QueueView>,required:true},
    icons:{type:Object as PropType<QueueArt>,required:true}},
  setup(props){
    const page=ref(0),reading=ref(""),box=ref<HTMLElement>();
    const {help,exit,overlay}=rowTip(()=>false);
    const last=()=>Math.max(0,Math.ceil(props.view.items.length/limit)-1);
    const visible=()=>{
      const from=Math.min(page.value,last())*limit;
      return props.view.items.slice(from,from+limit);
    };
    watch(()=>props.view.items,()=>{
      page.value=Math.min(page.value,last());
      if(!visible().some(x=>x.id===reading.value))reading.value="";
      exit();
    });
    function step(by:number){
      page.value=Math.max(0,Math.min(page.value+by,last()));
      reading.value="";
      exit();
      void nextTick(()=>{if(box.value)box.value.scrollTop=0;});
    }
    function action(id:string,op:"flush"|"remove"|"edit",label:string,tip:string,pos:number){
      return h("button",{type:"button",class:["ui-icon-btn size-xs",op==="remove"&&"tone-danger"],
        "aria-label":label,...help(tip),
        onClick:()=>{
          const row=visible()[pos];
          if(row?.id!==id||row.flushing||(op==="flush"&&row.deliveryUnknown))return;
          exit();
          props.view.act(id,op);
          if(op==="remove")void nextTick(()=>{
            const list=box.value?.querySelectorAll<HTMLButtonElement>(".cc-queue-text");
            list?.[Math.min(list.length-1,pos)]?.focus();
          });
        },
      },[glyph(props.icons[op])]);
    }
    function row(q:TrayItem,index:number){
      const {label}=props.view;
      const open=reading.value===q.id;
      const tag=q.mode&&Object.hasOwn(modes,q.mode)?modes[q.mode]:"";
      const files=q.attachments?.length??0;
      const number=page.value*limit+index+1;
      const text=q.content||(files?"（仅附件）":"（无文本）");
      return h("div",{key:q.id,class:"cc-queue-slot",role:"listitem",
        "aria-posinset":number,"aria-setsize":props.view.items.length},[
        h("div",{class:["cc-queue-item",{"is-flushing":q.flushing}],"data-unknown":q.deliveryUnknown||undefined},[
          h("span",{class:"cc-queue-idx"},number),
          tag&&h("small",{class:"queue-mode"},tag),
          h("button",{type:"button",class:"cc-queue-text","aria-expanded":open,
            "aria-label":(open?"收起":"查看")+"第 "+number+" 条排队消息："+text.slice(0,96),
            onClick:()=>{reading.value=open?"":q.id;},
            onKeydown:(e:KeyboardEvent)=>{
              if(e.key==="Escape"&&open){reading.value="";e.stopPropagation();e.preventDefault();}
            }},open?text:text.slice(0,240)+(text.length>240?"…":"")),
          files?h("span",{class:"cc-queue-attach"},[glyph(props.icons.attachment),files]):null,
          h("span",{class:"cc-queue-ops"},q.flushing?[
            h("span",{class:"cc-queue-sending",role:"status"},label.sending),
          ]:[
            !q.deliveryUnknown&&action(q.id,"flush",label.flush,label.flush,index),
            action(q.id,"edit","编辑","移回输入框，不会自动发送",index),
            action(q.id,"remove",label.remove,label.remove,index),
          ]),
        ]),
        q.deliveryUnknown&&h("p",{class:"queue-review",role:"status"},"待核对：未收到回执，已暂停自动发送。请先查看对话，再决定移除或编辑。"),
      ]);
    }
    return ()=>[
      props.view.items[0]?.paused&&!props.view.items[0]?.deliveryUnknown&&
        h("p",{class:"queue-review",role:"status"},document.documentElement.dataset.lang==="en"
          ? "Queue paused. Send or edit individual messages."
          : "排队已暂停，可单独发送或编辑。"),
      last()>0&&h("div",{class:"queue-pages"},[
        h("button",{type:"button",disabled:!page.value,onClick:()=>step(-1)},"上一页"),
        h("span",{role:"status"},(page.value+1)+" / "+(last()+1)+" · 共 "+props.view.items.length+" 条"),
        h("button",{type:"button",disabled:page.value>=last(),onClick:()=>step(1)},"下一页"),
      ]),
      h("div",{ref:box,class:"queue-shelf",role:"list","aria-label":"待发送消息",onScroll:exit},visible().map(row)),
      overlay(),
    ];
  },
});
