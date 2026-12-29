<script setup lang="ts">
import {computed,nextTick,onBeforeUnmount,ref,shallowRef,useId,watch} from "vue";
import {fileGlyph} from "../../../../client/src/plugins/fileGlyph";
import {glyph} from "../../design/glyph";
import type {NativeHost} from "../../native/host";
import {addMentionFile,addSessionFromPage,matchAtTrigger,replaceAtToken} from "../../native/references";
import {candidates,type Menu} from "../../composer-menus/Candidates";
import {useMentionCandidates,type MentionRow} from "./useMentionCandidates";

const p=defineProps<{
  scope:NativeHost["scope"];conversation:NativeHost["conversation"];field?:HTMLTextAreaElement|null;
  disabled?:boolean;write?:(text:string)=>void;
}>();
const emit=defineEmits<{open:[]}>();
const s=p.scope,c=p.conversation,en=computed(()=>s.language==="en");
function priorityPaths(){
  const current=s.panelRequest,paths=new Set<string>();
  if(current?.kind==="files"&&current.sessionId===s.sessionId&&current.projectId===s.projectId&&current.path&&!current.attachment)paths.add(current.path);
  for(const msg of c.state.messages.slice(-80).reverse()){
    if(msg.session_id!==s.sessionId||msg.thread_id!=null)continue;
    const content=msg.content??{};
    if(msg.sender_type==="user"&&Array.isArray(content.refs)){
      for(const r of content.refs)if(r?.kind==="file"&&typeof r.value==="string")paths.add(r.value);
    }else if(msg.msg_type==="tool_call"){
      const args=content.args as {path?:unknown}|undefined;
      if(typeof args?.path==="string")paths.add(args.path);
    }
    if(paths.size>=12)break;
  }
  return [...paths];
}
const model=useMentionCandidates(s,priorityPaths),index=ref(0),anchor=ref<HTMLElement>();
const id="mention-"+useId();
let list:HTMLDivElement|null=null;
const active=computed(()=>model.items.value[index.value]);
const trigger=shallowRef<{value:string;start:number;end:number;caret:number;query:string}>();
let dismissed="",composing=false;
// plan-20261229-at-mentions：在一段正文中间新插入 @ 时，右侧已有文字不属于查询词。
let suffix:{start:number;value:string}|undefined;
const visible=computed(()=>!!trigger.value&&model.query.value!==null);
const keyFor=(row:MentionRow)=>row.kind+":"+row.value;
const signature=(v:string,at:number)=>at+":"+v;
const write=(text:string)=>p.write?p.write(text):c.setDraft({text});
function refocus(){void nextTick(()=>p.field?.focus({preventScroll:true}));}
function clearAria(el=p.field){
  if(el?.getAttribute("aria-controls")!==id)return;
  for(const key of ["aria-controls","aria-activedescendant","aria-expanded","aria-autocomplete"])el.removeAttribute(key);
}
function close(remember=false){
  const t=trigger.value;
  dismissed=remember&&t?signature(t.value,t.caret):"";
  trigger.value=undefined;suffix=undefined;index.value=0;model.close();clearAria();
}
watch([()=>s.route,()=>s.sessionId,()=>s.projectId,()=>p.disabled,()=>s.modelId,()=>c.local.managed],()=>close(),{flush:"sync"});
watch(()=>c.draft.value.text,text=>{if(trigger.value&&text!==trigger.value.value)close();},{flush:"post"});
watch(model.items,(rows,old)=>{
  const previous=old[index.value];
  index.value=previous?Math.max(0,rows.findIndex(r=>keyFor(r)===keyFor(previous))):0;
});
watch([visible,active,index],()=>{
  const el=p.field;
  if(!visible.value||!el){clearAria();return;}
  el.setAttribute("aria-controls",id);el.setAttribute("aria-expanded","true");el.setAttribute("aria-autocomplete","list");
  if(active.value)el.setAttribute("aria-activedescendant",id+"-"+index.value);
  else el.removeAttribute("aria-activedescendant");
},{flush:"post"});

function track(inserted?:string){
  const el=p.field;
  if(composing)return;
  if(!el||p.disabled||el.readOnly||el.disabled||c.local.managed||el.selectionStart!==el.selectionEnd){
    close();return;
  }
  const caret=el.selectionStart,value=el.value;
  if(dismissed===signature(value,caret))return;
  dismissed="";
  const match=matchAtTrigger(value,caret);
  if(!match){if(visible.value)close();return;}
  const selected=s.models.find(m=>m.id===s.modelId);
  if(selected?.api_format==="ta3"&&(!selected.desktop_agent_tools||c.options.current.value.mode==="chat")){
    if(!match.query)s.notify("Ta+3 引用需要已授权的工具模式。");
    dismissCurrent();return;
  }
  if(!s.projectId){
    if(!match.query)s.notify(en.value?"Choose a project first":"请先选择项目");
    dismissCurrent();return;
  }
  if(inserted?.endsWith("@"+match.query)&&caret<value.length)suffix={start:match.start,value:value.slice(caret)};
  if(suffix&&suffix.start===match.start&&value.endsWith(suffix.value)){
    match.end=Math.max(caret,Math.min(match.end,value.length-suffix.value.length));
  }
  if(!visible.value)emit("open");
  if(model.query.value!==match.query&&list)list.scrollTop=0;
  trigger.value={...match,caret,value};
  model.search(match.query.slice(0,500));
  function dismissCurrent(){close();dismissed=signature(value,caret);}
}
function insert(){
  const el=p.field;
  if(!el||p.disabled||el.readOnly||el.disabled||c.local.managed)return;
  if(!s.projectId){s.notify(en.value?"Choose a project first":"请先选择项目");return;}
  dismissed="";
  el.focus({preventScroll:true});
  const at=el.selectionStart,existing=matchAtTrigger(el.value,at);
  if(!existing||at!==el.selectionEnd){
    const prefix=el.value.slice(0,at);
    const spacer=/[a-zA-Z0-9._%+@-]$|(?:^|\s)[/$][^\s]*$/.test(prefix)?" ":"";
    el.setRangeText(spacer+"@",at,el.selectionEnd,"end");write(el.value);
  }
  track(existing?undefined:"@");
}
defineExpose({insert,visible});

function pick(row?:MentionRow,keep=false){
  const el=p.field,t=trigger.value,project=s.projectId;
  if(!visible.value||!row||!model.items.value.includes(row)||!el?.isConnected||!project||!t||p.disabled||
     t.value!==el.value||t.value!==c.draft.value.text||el.selectionStart!==t.caret||el.selectionEnd!==t.caret)return;
  const replaced=replaceAtToken(t.value,t.start,t.end);
  if(!replaced)return;
  const ok=row.kind==="session"
    ?addSessionFromPage(s,project,s.sessionId,row,[row.raw])==="added"
    :addMentionFile(s,row);
  if(!ok)return;
  if(keep){refocus();return;}
  close();write(replaced.text);
  void nextTick(()=>{
    if(p.field!==el||el.value!==replaced.text)return;
    el.focus({preventScroll:true});el.setSelectionRange(replaced.caret,replaced.caret);
  });
}
function key(e:KeyboardEvent){
  if(!visible.value||e.isComposing||e.keyCode===229||composing||e.defaultPrevented)return;
  const jump=({ArrowDown:1,ArrowUp:-1,PageDown:6,PageUp:-6} as Record<string,number>)[e.key];
  if(e.key!=="Escape"&&(!jump&&e.key!=="Enter"&&e.key!=="Tab"||e.shiftKey||e.altKey||e.metaKey||e.ctrlKey))return;
  if(e.key==="Tab"&&!active.value){close(true);return;}
  e.preventDefault();e.stopImmediatePropagation();
  if(e.key==="Escape"){close(true);return;}
  if(!jump){
    if(!e.repeat)pick(active.value);
    return;
  }
  const count=model.items.value.length;
  if(!count)return;
  const step=Math.sign(jump)*Math.min(Math.abs(jump),Math.max(1,count-1));
  index.value=(index.value+step+count)%count;
  void nextTick(()=>{
    const target=list?.querySelector<HTMLElement>('[aria-selected="true"]');
    if(!target||!list)return;
    const row=target.getBoundingClientRect(),box=list.getBoundingClientRect();
    const top=box.top+(list.querySelector(".mention-group-heading")?.clientHeight??0);
    if(row.top<top)list.scrollTop+=row.top-top;
    else if(row.bottom>box.bottom)list.scrollTop+=row.bottom-box.bottom;
  });
}
// plan-20261229-at-mentions：首个 input 就监听真实文本框，避免依赖 Shift 松键顺序或在多个输入框抢焦点。
watch(()=>p.field,(el,_,cleanup)=>{
  if(!el)return;
  const ac=new AbortController(),opts={signal:ac.signal};
  el.addEventListener("compositionstart",()=>{composing=true;},opts);
  el.addEventListener("compositionend",()=>{composing=false;void nextTick(()=>track());},opts);
  el.addEventListener("input",e=>{if(!(e instanceof InputEvent&&e.isComposing))track(e instanceof InputEvent?e.data??undefined:undefined);},opts);
  el.addEventListener("click",()=>track(),opts);
  el.addEventListener("keyup",e=>{
    if(!e.isComposing&&e.keyCode!==229&&["ArrowLeft","ArrowRight","Home","End"].includes(e.key))track();
  },opts);
  el.addEventListener("keydown",key,{...opts,capture:true});
  cleanup(()=>{ac.abort();composing=false;clearAria(el);close();});
},{immediate:true,flush:"post"});
watch(visible,(show,_,cleanup)=>{
  if(!show)return;
  function outside(e:Event){
    if(!(e.target instanceof Node)||anchor.value?.contains(e.target)||e.target===p.field)return;
    close(true);
  }
  document.addEventListener("pointerdown",outside,true);
  document.addEventListener("focusin",outside,true);
  cleanup(()=>{document.removeEventListener("pointerdown",outside,true);document.removeEventListener("focusin",outside,true);});
});
onBeforeUnmount(()=>clearAria());
const menu=computed<Menu>(()=>{
  const english=en.value,m=model,items=m.items.value,category=m.category.value;
  const groups:Menu["groups"]=[];
  if(category!=="file")groups.push({
    key:"session",title:english?"Sessions":"会话",offset:0,length:m.visibleSessions.value.length,
    loading:m.sessionPending.value,error:m.sessionError.value?(english?"Unable to load sessions":"会话加载失败"):undefined,
    empty:english?"No matching conversations":"没有匹配会话",retry:()=>void m.loadSessions(!!m.cursor.value),
    more:m.hasSessions.value?(english?"More sessions":"更多会话"):undefined,load:m.nextSessions,
  });
  if(category!=="session")groups.push({
    key:"file",title:english?"Files":"文件",offset:m.visibleSessions.value.length,length:m.visibleFiles.value.length,
    loading:m.filePending.value,error:m.fileError.value?(english?"Unable to search files":"文件查找失败"):undefined,
    empty:english?"No matching files":"没有匹配文件",retry:()=>void m.loadFiles(),
    more:m.hasFiles.value?(english?"More files":"更多文件"):undefined,load:m.nextFiles,
  });
  return {
    id,index:index.value,count:items.length,groups,en:english,query:m.query.value??"",
    status:m.capped.value?(english?"Showing 500 results. Refine your search.":"已显示 500 项，请细化搜索词。"):undefined,
    get(i){
      const row=items[i],selected=c.draft.value.refs.some(r=>r.kind===row.kind&&r.value===row.value);
      const key=keyFor(row);
      if(row.kind==="session")return {key,label:row.label,archived:row.archived,date:row.date,selected,
        detail:[row.project_label,row.side?(english?"Side":"侧边会话"):"","#"+row.value].filter(Boolean).join(" · "),icon:()=>glyph("chat",16)};
      return {key,label:row.label+(row.kind==="dir"?"/":""),detail:row.value,selected,icon:()=>fileGlyph(row.label,row.kind==="dir",false,16)};
    },
    filters:{category,archived:m.archived.value,allProjects:m.allProjects.value,en:english,
      select:v=>{m.select(v);refocus();},archive:v=>{m.filters(m.allProjects.value,v);refocus();},
      projects:v=>{m.filters(v,m.archived.value);refocus();}},
    mount:el=>{list=el;},indexOf:i=>{index.value=i;},pick:(i,keep)=>pick(items[i],keep),
    close:()=>{close(true);refocus();},
  };
});
const MenuView=()=>candidates(menu.value);
</script>

<template>
  <Transition name="ref-pop">
    <div v-if="visible" ref="anchor" class="mention-anchor wb-candidate-port native-inline-mention">
      <MenuView/>
    </div>
  </Transition>
</template>

<style>
.native-inline-mention.mention-anchor {
  position:absolute;inset-inline:0;bottom:calc(100% + var(--sp-2));z-index:40;
  container-type:inline-size;
}
.native-inline-mention .wb-candidate-menu {
  width:100%;box-sizing:border-box;line-height:1.45;background:var(--bg-panel);
  border:1px solid var(--border);border-radius:var(--r-pop);box-shadow:var(--shadow-pop);
}
.native-inline-mention .mention-list {overscroll-behavior:contain;overflow-y:auto}
.native-inline-mention .mention-group-heading {position:sticky;top:0;z-index:1;background:var(--bg-panel);line-height:1.5;
  display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:26px}
.native-inline-mention .mention-group-heading .n-button {font-weight:400}
.native-inline-mention .mention-option-copy strong {font-weight:600}
.native-inline-mention .mention-list .mention-group-heading {margin:0}
.native-inline-mention .wb-candidate-menu[data-short] .mention-group-heading {position:static}
.native-inline-mention .wb-candidate-menu[data-short] .mention-filter-actions {display:none}
.native-inline-mention .mention-option-copy>span {line-height:1.35}
@container (max-width:460px){.native-inline-mention .mention-multi-tip{display:none}}
.native-inline-mention .mention-footer {line-height:1.45}
.native-inline-mention mark {color:inherit;background:var(--bg-active);font-weight:600}
.ref-pop-enter-active,.ref-pop-leave-active {transition:opacity var(--dur-fast),transform var(--dur-fast)}
.ref-pop-enter-from,.ref-pop-leave-to {opacity:0;transform:translateY(3px);pointer-events:none}
</style>
