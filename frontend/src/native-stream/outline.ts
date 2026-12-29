import { parseServerTime } from "../../../client/src/utils/time";
/** 只读提问导航：焦点、预览与载入历史片段的意图相互独立。 */
import {computed,defineComponent,h,nextTick,onBeforeUnmount,onMounted,ref,shallowRef,watch,type PropType} from "vue";
import {NButton} from "naive-ui";
import {api,type SessionOutlineItem} from "../../../client/src/api/client";
import {rail,type Tick} from "../transcript-extras/Rail";
import {createOutlineIndex} from "../core/outlineIndex";
import {publicMessage,textOf} from "./records";
import type {useReading} from "./scroll";
import type {NativeTranscriptModel} from "./types";
import "./outline.css";

type Point={
  id:number;entryIndex:number;stamp?:string|null;text:string;
  attachments:readonly unknown[];refs:readonly unknown[];
};
function title(point:Point,en:boolean){
  const text=point.text.slice(0,1000).trim().replace(/^(?:>[^\n]*(?:\n|$))+/,"").trim();
  return (text||point.text|| (en?"Attachment or reference":"附件或引用")).slice(0,420);
}
function stamp(raw:string|undefined|null,en:boolean){
  if(!raw)return "";
  const date=new Date(parseServerTime(raw));
  if(!Number.isFinite(date.getTime()))return "";
  return date.toLocaleString(en?"en":"zh-CN",{month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit",hour12:false});
}
function list(value:unknown){return Array.isArray(value)?value:[];}
function asset(a:unknown){
  const o=a as Record<string,unknown>|undefined;
  return String(o?.filename||o?.name||o?.label||o?.value||o?.path||"").slice(0,72);
}

export const TranscriptOutline=defineComponent({
  name:"NativeTranscriptOutline",
  props:{model:{type:Object as PropType<NativeTranscriptModel>,required:true},
    read:{type:Object as PropType<ReturnType<typeof useReading>>,required:true}},
  setup(p){
    const source=shallowRef<readonly SessionOutlineItem[]>([]);
    const hovered=ref<number|null>(null),page=ref<number>(),pending=ref<number>();
    const message=ref(""),loading=ref(false),size=ref(12),wide=ref(false);
    const off=new AbortController();
    let clearNotice=0;
    function note(value:string){
      clearTimeout(clearNotice);
      message.value=value;
      if(value)clearNotice=window.setTimeout(()=>{message.value="";},3500);
    }
    let complete=false,observer:ResizeObserver|undefined,frame=0,intent:AbortController|undefined;
    const sid=p.model.sessionId,en=()=>!!p.model.en;
    const current=()=>sid!=null&&!off.signal.aborted&&p.model.sessionId===sid;
    const items=computed(()=>{
      const points=new Map<number,Point>();
      for(const r of source.value){
        if(!Number.isSafeInteger(r?.message_id)||r.message_id<1||typeof r.text!=="string")continue;
        points.set(r.message_id,{id:r.message_id,entryIndex:-1,stamp:r.created_at,text:r.text,
          refs:list(r.refs),attachments:list(r.attachments)});
      }
      p.read.rows.value.forEach((row,index)=>{
        for(const m of row.items){
          if(m.sender_type!=="user"||!publicMessage(m)||m.session_id!==sid||m.thread_id!=null)continue;
          points.set(m.id,{id:m.id,entryIndex:index,stamp:m.created_at,text:textOf(m),
            refs:list(m.content?.refs),attachments:list(m.content?.attachments)});
        }
      });
      return [...points.values()].sort((a,b)=>a.id-b.id);
    });
    const cursor=computed(()=>createOutlineIndex(items.value));
    const focus=computed(()=>cursor.value(p.read.marker.value));
    const pages=computed(()=>Math.ceil(items.value.length/size.value));
    const at=computed(()=>Math.max(0,Math.min(pages.value-1,page.value??Math.floor(focus.value/size.value))));
    function step(delta:number){
      hovered.value=null;
      page.value=Math.max(0,Math.min(pages.value-1,at.value+delta));
      void request();
    }
    function reset(){
      hovered.value=null;page.value=undefined;note("");
      intent?.abort();pending.value=undefined;
    }
    function leave(){hovered.value=null;}
    async function request(){
      if(!sid||complete||loading.value||!current()||!wide.value||(!p.model.more&&!p.model.newer))return;
      loading.value=true;
      message.value="";
      try{
        const result=await api.sessionOutline(sid,undefined,off.signal);
        if(!current())return;
        if(!Array.isArray(result.items))throw Error();
        const underPointer=hovered.value!=null?items.value[hovered.value-1]?.id:null;
        source.value=result.items;
        complete=true;
        if(underPointer!=null){
          const before=items.value.findIndex(r=>r.id===underPointer);
          hovered.value=before<0?null:before+1;
        }
      }catch(e){
        if(!current())return;
        const status=(e as {status?:number})?.status;
        if(status===403||status===401)complete=true;
        note(en()?"Showing loaded questions":"仅显示已加载的提问");
      }finally{loading.value=false;}
    }
    async function go(point:Point){
      if(!current()||pending.value===point.id)return;
      reset();
      const token=intent=new AbortController();
      pending.value=point.id;
      message.value="";
      try{
        if(point.entryIndex<0){
          const ok=await p.model.onWindow?.(point.id,token.signal);
          if(!ok)throw Error();
          await nextTick();
        }
        if(!current()||token.signal.aborted)return;
        const actual=p.model.messages.find(m=>m.id===point.id);
        if(!actual||actual.sender_type!=="user"||!publicMessage(actual)||actual.session_id!==sid
            ||actual.thread_id!=null||!p.read.jumpTo(point.id))throw Error();
      }catch{
        if(!current()||token.signal.aborted)return;
        note(en()?"Question unavailable":"该提问已无法定位");
      }finally{if(intent===token)pending.value=undefined;}
    }
    function sizePanel(){
      if(frame)return;
      frame=requestAnimationFrame(()=>{
        frame=0;
        const el=p.read.flow.value;
        if(!el)return;
        const h=el.clientHeight;
        wide.value=el.clientWidth>=720&&h>=184;
        size.value=Math.max(4,Math.min(15,Math.floor((h-88)/22)));
      });
    }
    // plan-1223-outline：本组件在模板里排在消息流之前，首次进入会话时 flow 模板 ref
    // 还是空；旧代码只在 onMounted 观察一次，宽高永远算不出来（wide 恒假），
    // 定位条要么不出现、要么拿不到真实高度。改为跟随 flow 出现/替换挂载。
    const bound=new WeakSet<HTMLElement>();
    function attach(flow:HTMLElement|null|undefined){
      if(!flow||bound.has(flow))return;
      bound.add(flow);
      observer?.observe(flow);
      flow.addEventListener("wheel",reset,{signal:off.signal,passive:true});
      flow.addEventListener("keydown",reset,{signal:off.signal});
      flow.addEventListener("touchstart",reset,{signal:off.signal,passive:true});
    }
    let stopFlow:(()=>void)|undefined,stopRequest:(()=>void)|undefined;
    onMounted(()=>{
      observer=new ResizeObserver(sizePanel);
      stopFlow=watch(()=>p.read.flow.value,flow=>{attach(flow);sizePanel();},{immediate:true,flush:"post"});
      // plan-1223-outline：老版进入会话就取服务端大纲，未加载分页的提问也能出刻度；
      // 此前只在悬停/聚焦时才请求，定位条上只剩已渲染的那几条用户消息。
      stopRequest=watch([wide,()=>p.model.more,()=>p.model.newer],()=>{
        if(wide.value)void request();
      },{flush:"post",immediate:true});
      sizePanel();
    });
    onBeforeUnmount(()=>{
      stopFlow?.();stopRequest?.();
      observer?.disconnect();
      off.abort();
      clearTimeout(clearNotice);
      intent?.abort();
      cancelAnimationFrame(frame);
    });
    function pager(prev:boolean){
      const label=prev?(en()?"Previous questions":"上一组提问"):(en()?"Next questions":"下一组提问");
      return h(NButton,{quaternary:true,size:"tiny",class:["jump-pager-btn",prev?"is-prev":"is-next"],
        disabled:prev?at.value<=0:at.value>=pages.value-1,"aria-label":label,
        onClick:()=>step(prev?-1:1)},{default:()=>prev?"↑":"↓"});
    }
    return ()=>{
      if(!wide.value)return null;
      // 全部消息已加载且不足两条提问时定位条没有意义（对齐老版 items.length < 2 隐藏）；
      // 仍有未加载分页时先留着，等大纲拉回全量再判断。
      if(items.value.length<2&&!p.model.more&&!p.model.newer)return null;
      const label=en()?"Questions":"提问导航";
      const start=at.value*size.value;
      const shown=items.value.slice(start,start+size.value);
      const ticks=shown.map((point,i):Tick=>{
        const ordinal=start+i+1;
        const peek=()=>{hovered.value=ordinal;};
        return {key:String(point.id),ordinal,active:focus.value===ordinal-1,
          loaded:point.entryIndex>=0,loading:pending.value===point.id,
          actionLabel:en()?"Go to question "+ordinal:"跳转到第 "+ordinal+" 条提问",
          focus:peek,peek,open:()=>void go(point)};
      });
      const selected=hovered.value!=null?items.value[hovered.value-1]:null;
      const offset=((hovered.value??1)-1-start-(shown.length-1)/2)*22;
      const cap=Math.max(0,(size.value-4)*11);
      const top="calc(50% + "+Math.max(-cap,Math.min(cap,offset))+"px)";
      const assets=selected?[...selected.attachments.slice(0,2),...selected.refs.slice(0,3)]
        .map(asset).filter(Boolean).join(" · "):"";
      const status=message.value||(loading.value?(en()?"Loading questions…":"读取提问中…"):"");
      return h("nav",{class:"ntr-outline jump-dots-panel","aria-label":label,
        onMouseenter:()=>void request(),onMouseleave:leave,
        onFocusin:(e:FocusEvent)=>{
          if(!(e.relatedTarget instanceof Node&&(e.currentTarget as HTMLElement).contains(e.relatedTarget)))void request();
        },
        onKeydown:(e:KeyboardEvent)=>{
          if(!e.isComposing&&e.key==="Escape"){e.stopPropagation();reset();p.read.flow.value?.focus({preventScroll:true});}
        }},[
        pages.value>1?pager(true):null,
        h("div",{class:"jump-dots-track"},rail({rows:ticks,hover:hovered.value,leave})),
        pages.value>1?pager(false):null,
        ticks.length?null:h(NButton,{quaternary:true,size:"tiny","aria-label":label,
          onClick:()=>void request()},{default:()=>"☰"}),
        selected&&!status?h("div",{class:"ntr-outline-card",style:{top},"aria-hidden":"true"},[
          h("div",{class:"ntr-outline-count"},[
            h("b",null,"#"+hovered.value+" / "+items.value.length),
            h("time",null,stamp(selected.stamp,en())),
          ]),
          h("div",{class:"ntr-outline-text"},title(selected,en())),
          assets?h("div",{class:"ntr-outline-assets"},assets):null,
        ]):null,
        status?h("div",{role:"status",class:"ntr-outline-notice"},status):null,
      ]);
    };
  },
});
