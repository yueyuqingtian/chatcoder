/** 真正可见的用户消息：不等待远端数据、不依赖富文本解析器。 */
import { defineComponent,h,ref,shallowRef,watch,type PropType } from "vue";
import { glyph,rowTip,type Glyph } from "./rowTip";

export type UserMedia={id:string;label:string;size:string;url?:string;open?():void};
export type UserNote={kind:string;label:string;hint:string;icon:Glyph;open?:()=>void};
export type UserWord={text:string;kind:"text"|"skill"|"file"};
export type UserContent={
  id:string;text:string;words:UserWord[];files:UserMedia[];notes:UserNote[];certain:boolean;
};
export type UserMetrics={
  rows:number;paperclip:Glyph;arrow:Glyph;
  busy():boolean;
  listen(action:(busy:boolean)=>void):()=>void;
};

// 只记展开的条目，按会话与消息区分；关闭后不在内存积累 false 标记。
const expanded=new Set<string>();
function remember(identity:string,yes:boolean){
  expanded.delete(identity);
  if(yes)expanded.add(identity);
  if(expanded.size>512)expanded.delete(expanded.values().next().value!);
}
type Target={first:boolean;update():void};
const nodes=new Map<Element,Target>();
const missed=new Set<Target>();
let sizeRead:ResizeObserver|undefined,off:(()=>void)|undefined;
function observe(el:HTMLElement,metrics:UserMetrics,apply:(value:boolean)=>void){
  const item:Target={first:true,update:()=>{
    if(!el.isConnected||!el.clientWidth)return;
    const line=parseFloat(getComputedStyle(el).lineHeight)||24;
    apply(Math.max(el.clientHeight,el.scrollHeight)>line*metrics.rows+2);
    item.first=false;
  }};
  nodes.set(el,item);
  if(!sizeRead){
    // 同一批只读布局，Vue 随后统一提交；初次可见不跳过，运动结束补测边界气泡。
    sizeRead=new ResizeObserver(entries=>{
      for(const entry of entries){
        const target=nodes.get(entry.target);
        if(!target||!entry.contentRect.width)continue;
        if(!target.first&&metrics.busy())missed.add(target);
        else {missed.delete(target);target.update();}
      }
    });
    off=metrics.listen(busy=>{
      if(busy||!missed.size)return;
      missed.forEach(x=>x.update());
      missed.clear();
    });
  }
  sizeRead.observe(el);
  return ()=>{
    sizeRead?.unobserve(el);
    nodes.delete(el);
    missed.delete(item);
    if(!nodes.size){
      sizeRead?.disconnect();
      sizeRead=undefined;
      off?.();
      off=undefined;
    }
  };
}

export const UserMessage=defineComponent({
  name:"UserMessage",
  props:{
    value:{type:Object as PropType<UserContent>,required:true},
    reveal:Boolean,
    metrics:{type:Object as PropType<UserMetrics>,required:true},
  },
  setup(props){
    const field=shallowRef<HTMLDivElement>();
    const {help,overlay,exit}=rowTip(()=>false);
    const tall=ref(props.value.certain);
    const open=ref(expanded.has(props.value.id));
    const moved=ref(false);
    watch(()=>props.value.id,id=>{
      open.value=expanded.has(id);
      moved.value=false;
      exit();
    });
    watch([field,()=>props.value.text],([el,text],_,cleanup)=>{
      tall.value=props.value.certain;
      if(el&&text&&!tall.value)cleanup(observe(el,props.metrics,value=>{tall.value=value;}));
    },{flush:"post"});
    function toggle(){
      exit();
      open.value=!open.value;
      moved.value=true;
      remember(props.value.id,open.value);
    }
    return ()=>{
      const {files,notes,text,words}=props.value;
      const shown=open.value||props.reveal;
      return [
        ...files.map((file,i)=>h("div",{
          class:"attach-card",key:"file:"+file.id+":"+i,...(file.open?{role:"button",tabindex:0,
          ...help(file.label+"（点击预览）"),onClick:file.open,
          onKeydown:(e:KeyboardEvent)=>{
            if(!e.isComposing&&(e.key==="Enter"||e.key===" ")){e.preventDefault();file.open?.();}
          },
          }:{"aria-label":file.label}),
        },[
          h("span",{class:"attach-card-icon"},[glyph(props.metrics.paperclip)]),
          h("span",{class:"attach-card-name"},file.label),
          h("span",{class:"attach-card-size"},file.size),
        ])),
        notes.length>0&&h("div",{class:"msg-ref-chips"},notes.map((note,index)=>
          h(note.open?"button":"span",{key:index,class:[note.open&&"btn btn-ghost btn-xs","msg-ref-chip msg-ref-"+note.kind],
            type:note.open?"button":undefined,onClick:note.open,tabindex:0,"aria-label":note.hint,...help(note.hint)},[
              h("span",{class:"msg-ref-icon"},[glyph(note.icon)]),note.label,
            ]))),
        text&&h("div",{ref:field,class:["turn-user-text ub-text",{
          "is-overflow":tall.value,"is-collapsed":tall.value&&!shown,"is-animating":moved.value,
        }]},words.map((word,index)=>h("span",{key:index,class:word.kind==="text"?undefined:
          "tok-chip tok-"+word.kind},word.text))),
        tall.value&&!props.reveal&&h("button",{type:"button",class:["btn btn-subtle btn-xs btn-pill ub-toggle",{"is-open":open.value}],
          "aria-expanded":open.value,"aria-label":open.value?"收起":"展开全文",
          ...help(open.value?"收起长消息":"展开完整消息"),onClick:toggle,
        },[glyph(props.metrics.arrow),h("span",open.value?"收起":"展开全文")]),
        overlay(),
      ];
    };
  },
});

export const UserImages=defineComponent({
  name:"UserImages",
  props:{images:{type:Array as PropType<UserMedia[]>,required:true}},
  setup(props){
    const {help,overlay}=rowTip(()=>false);
    return ()=>[...props.images.map((image,i)=>h("div",{
      key:image.id+":"+i,class:"msg-image-thumb-wrap",role:"button",tabindex:0,
      "aria-label":"预览 "+image.label,...help(image.label+"（点击查看大图）"),onClick:image.open,
      onKeydown:(e:KeyboardEvent)=>{
        if(!e.isComposing&&(e.key==="Enter"||e.key===" ")){e.preventDefault();image.open?.();}
      },
    },[
      h("img",{class:"msg-image-thumb",src:image.url,alt:image.label,loading:"lazy",decoding:"async",draggable:false}),
      image.size&&h("span",{class:"msg-image-meta"},image.size),
    ])),overlay()];
  },
});
