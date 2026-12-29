import {computed,nextTick,onBeforeUnmount,ref,shallowRef} from "vue";
import {api,type MessageOut} from "../../../client/src/api/client";
import {showMessage} from "./link";

type Pair={key:string;question:string;answers:string[]};
type Snippet={count:number;body:string};
const shorten=(v:string,n:number)=>{const t=v.replace(/\s+/g," ").trim();return t.length>n?t.slice(0,n)+"…":t;};
function turnPairs(rows:readonly MessageOut[]){
  const out:Pair[]=[];
  let now:Pair|undefined;
  for(const item of rows){
    if(item.thread_id!=null||item.content?.thinking)continue;
    const text=showMessage(item.content??{}).trim();
    if(item.sender_type==="user"){
      now=text?{key:"m"+item.id,question:text,answers:[]}:undefined;
      if(now)out.push(now);
    }else if(item.sender_type==="agent"&&item.msg_type==="text"&&text)now?.answers.push(text);
  }
  return out;
}
export function lastText(rows:readonly MessageOut[],sid:number|null){
  for(let i=rows.length-1;i>=0;i--){
    const r=rows[i];
    if(r.session_id!==sid||r.thread_id!=null||r.sender_type!=="agent"||r.msg_type!=="text"||r.content?.thinking)continue;
    const text=showMessage(r.content??{}).trim();if(text)return text;
  }
  return "";
}
function block(pairs:Pair[]){
  const budget=pairs.reduce((n,r)=>n+r.question.length+r.answers.reduce((s,a)=>s+a.length,0),0);
  const lines=pairs.map((r,i)=>{
    const text=budget>60000&&r.answers.length>1?"（略去过程说明，保留结论）\n"+r.answers.at(-1):r.answers.join("\n\n");
    return "【第 "+(i+1)+" 轮】\n用户："+r.question+"\n助手："+text;
  });
  return "以下是主对话中与本次任务相关的上下文（仅供参考，不必逐条复述）：\n\n"+lines.join("\n\n")+"\n\n---\n\n";
}
export function useQuotes(parent:number,active:()=>number|null,current:()=>boolean){
  const pairs=shallowRef<Pair[]>([]),selected=ref(new Set<string>()),reading=ref(false);
  const failure=ref(false),open=ref(false),before=ref<number|null>(null);
  const stash=shallowRef(new Map<number,Snippet>());
  const selection=computed(()=>stash.value.get(active()??-1));
  const all=computed(()=>selected.value.size>0&&pairs.value.length===selected.value.size);
  let el:HTMLElement|null=null,opener:HTMLElement|null=null,job:AbortController|undefined;
  let messages:MessageOut[]=[];
  function set(value?:Snippet){
    const sid=active();if(!sid)return;
    const map=new Map(stash.value);if(value)map.set(sid,value);else map.delete(sid);stash.value=map;
  }
  function close(focus=true){
    open.value=false;job?.abort();reading.value=false;before.value=null;
    pairs.value=[];messages=[];selected.value.clear();
    if(focus)void nextTick(()=>opener?.querySelector("button")?.focus());
  }
  async function read(older:boolean){
    if(!open.value||!current()||reading.value)return;
    const session=active();
    const id=older?before.value:null;
    const abort=job=new AbortController();
    failure.value=false;reading.value=true;
    try{
      const data=await api.messagePage(parent,{limit:100,before_id:id??undefined},abort.signal);
      if(abort.signal.aborted||!open.value||session!==active()||!current())return;
      const rows=[...(data.context??[]),...data.items,...messages].filter(m=>m.session_id===parent);
      messages=[...new Map(rows.map(m=>[m.id,m])).values()].sort((a,b)=>a.id-b.id);
      pairs.value=turnPairs(messages);
      const cursor=data.before_id??messages[0]?.id;
      before.value=data.has_before&&cursor&&(id==null||cursor<id)?cursor:null;
    }catch{if(!abort.signal.aborted)failure.value=true;}
    finally{if(job===abort)reading.value=false;}
  }
  function toggle(){
    if(open.value)return close();
    if(!active()||!current())return;
    open.value=true;void read(false);void nextTick(()=>el?.querySelector("button")?.focus());
  }
  function apply(){
    const chosen=pairs.value.filter(t=>selected.value.has(t.key));
    if(!chosen.length||!current())return;
    set({count:chosen.length,body:block(chosen)});close(false);
  }
  function pick(key:string){
    const set=selected.value;if(set.has(key))set.delete(key);else set.add(key);
  }
  function chooseAll(){selected.value=all.value?new Set():new Set(pairs.value.map(r=>r.key));}
  function choices(start:number,limit:number){
    return pairs.value.slice(start,start+limit).map(({key,question,answers})=>({
      key,question:shorten(question,60),answer:shorten(answers.at(-1)??"",80),
    }));
  }
  function trap(e:KeyboardEvent){
    if(!open.value)return;
    if(e.key==="Escape"){e.preventDefault();e.stopPropagation();close();return;}
    if(e.key!=="Tab"||!el)return;
    const items=[...el.querySelectorAll<HTMLElement>("button:not(:disabled),[tabindex='0']")]
      .filter(v=>v.getClientRects().length&&v.getAttribute("aria-disabled")!=="true");
    const first=items[0],last=items.at(-1);
    if(e.shiftKey&&document.activeElement===first){e.preventDefault();last?.focus();}
    if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first?.focus();}
  }
  onBeforeUnmount(()=>job?.abort());
  return {selection,all,choices,chooseAll,pick,set,close,toggle,apply,trap,open,read,
    selected,pairs,failure,reading,before,picker:(v:HTMLDivElement|null)=>el=v,trigger:(v:HTMLSpanElement|null)=>opener=v};
}
