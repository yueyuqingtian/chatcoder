import {nextTick,watch} from "vue";
import type {NativeScope} from "../native/scope";

type Workspace="home"|"chat";
type ComposerPort={
  field:HTMLTextAreaElement;
  session:()=>number|null;
  read:()=>string;
  write:(text:string)=>void;
};
type Composer=ComposerPort&{view:ReturnType<typeof watchComposerView>};
type Slot={active:Set<Composer>;epoch:number};
const slots=new WeakMap<NativeScope,Slot>();
function slotFor(scope:NativeScope){
  let slot=slots.get(scope);
  if(!slot){slot={active:new Set(),epoch:0};slots.set(scope,slot);}
  return slot;
}
const covered="[hidden],[inert],[aria-hidden='true']";

function visible(node:HTMLElement){
  const doc=node.ownerDocument,win=doc.defaultView;
  if(!win||doc.visibilityState!=="visible"||!node.isConnected||node.closest(covered)||!node.getClientRects().length)return false;
  const css=win.getComputedStyle(node);
  return css.visibility==="visible"&&css.display!=="none"&&css.pointerEvents!=="none";
}

function watchComposerView(field:HTMLElement){
  const chain:HTMLElement[]=[];
  for(let node:HTMLElement|null=field;node;node=node.parentElement)chain.push(node);
  const ancestors=new Set<Node>(chain);
  let epoch=0;
  function observe(records:MutationRecord[]){
    if(records.some(record=>record.type==="attributes"||
      Array.from(record.removedNodes).some(node=>ancestors.has(node))))epoch++;
  }
  const transitions=new MutationObserver(observe);
  for(const node of chain)transitions.observe(node,{attributes:true,attributeFilter:["hidden","inert","aria-hidden"],childList:true});
  const doc=field.ownerDocument,win=doc.defaultView;
  const retire=()=>{epoch++;};
  doc.addEventListener("visibilitychange",retire);
  win?.addEventListener("pagehide",retire);
  win?.addEventListener("blur",retire);
  return {
    stamp(){observe(transitions.takeRecords());return epoch;},
    intact(){return chain.every((node,index)=>node.parentElement===(chain[index+1]??null));},
    dispose(){
      retire();transitions.disconnect();doc.removeEventListener("visibilitychange",retire);
      win?.removeEventListener("pagehide",retire);win?.removeEventListener("blur",retire);
    },
  };
}

export function bindDraftComposer(scope:NativeScope,port:ComposerPort){
  const slot=slotFor(scope),entry={...port,view:watchComposerView(port.field)};
  slot.epoch++;slot.active.add(entry);
  return ()=>{
    if(slot.active.delete(entry)){slot.epoch++;entry.view.dispose();}
  };
}
const only=(slot:Slot)=>slot.active.size===1?slot.active.values().next().value:undefined;
const positive=(id:unknown):id is number=>typeof id==="number"&&Number.isSafeInteger(id)&&id>0;
const workspace=(s:NativeScope):Workspace=>s.sessionId===null?"home":"chat";

function projectAnchor(s:NativeScope){
  if(s.projectId===null)return null;
  if(!positive(s.projectId))return;
  const found=s.projects.filter(row=>row.id===s.projectId);
  return found.length===1&&found[0].archived===false&&found[0].path?.trim()?found[0].path:undefined;
}
function sessionAnchor(s:NativeScope){
  if(s.sessionId===null)return null;
  if(!positive(s.sessionId))return;
  const found=s.sessions.filter(row=>row.id===s.sessionId);
  const row=found.length===1?found[0]:undefined;
  if(!row||row.project_id!==s.projectId||row.status==="archived"||row.side_parent_id!=null||row.side_kind!=null)return;
  return JSON.stringify([row.created_at??null,row.worktree_path??null]);
}

function canReachField(field:HTMLTextAreaElement,leaving?:HTMLElement){
  const doc=field.ownerDocument,win=doc.defaultView;
  if(!win)return false;
  const rect=field.getBoundingClientRect();
  const left=Math.max(0,rect.left),right=Math.min(win.innerWidth,rect.right),
    top=Math.max(0,rect.top),bottom=Math.min(win.innerHeight,rect.bottom);
  if(right<=left||bottom<=top)return false;
  const hit=doc.elementFromPoint((left+right)/2,(top+bottom)/2);
  // Only this command's departing Naive mask is allowed; another dialog or drawer is not.
  return hit===field||!!hit&&!!leaving&&leaving.contains(hit);
}

function workspaceField(s:NativeScope,entry:Composer,goal:Workspace){
  const field=entry.field;
  const host=field.closest(".native-composer"),main=host?.closest("main.app-main");
  const surface=host?.closest(goal==="home"?".wb-home":".native-chat");
  return s.route===goal&&workspace(s)===goal&&!s.full&&entry.session()===s.sessionId&&
    !!main&&!!surface&&main.contains(surface)&&main.closest('[data-native-shell="vue"]')?.getAttribute("data-route")===goal&&
    entry.view.intact()&&!field.disabled&&!field.readOnly&&visible(field);
}
function atWorkspace(s:NativeScope,entry:Composer,goal:Workspace,leaving?:HTMLElement){
  return !s.commands&&workspaceField(s,entry,goal)&&canReachField(entry.field,leaving);
}

export function draftCommandChoice<T extends {draftText?:string}>(rendered:T|undefined,current:T|undefined):
  {kind:"ordinary"|"stale"}|{kind:"draft";text:string}{
  if(rendered?.draftText===undefined&&current?.draftText===undefined)return {kind:"ordinary"};
  if(current&&current===rendered&&current.draftText!==undefined)return {kind:"draft",text:current.draftText};
  return {kind:"stale"};
}

function eventControl(event:MouseEvent|KeyboardEvent|undefined,root:HTMLElement,source:"example"|"command"){
  const node=event?.currentTarget;
  if(!event?.isTrusted||!(node instanceof HTMLElement)||!visible(root)||!visible(node)||!root.contains(node)||
      node.matches(":disabled,[aria-disabled='true']"))return;
  if(event.type==="click")return node.matches(source==="example"?"button":"[role='option']")?node:undefined;
  const key=event as KeyboardEvent;
  if(source==="command"&&key.type==="keydown"&&key.key==="Enter"&&!key.repeat&&!key.isComposing&&
      node.matches("input.cmd-center-input")&&node.ownerDocument.activeElement===node)return node;
}

export function appendDraftText(old:string,text:string){
  return old.trim()?old+"\n"+text:text;
}

function ownerWatch(s:NativeScope,revoke:()=>void){
  const project=projectAnchor(s),session=sessionAnchor(s),pid=s.projectId,sid=s.sessionId,profile=s.profile;
  if(project===undefined||session===undefined)return;
  const stop=watch([()=>s.projectId,()=>s.sessionId,()=>s.profile,()=>projectAnchor(s),()=>sessionAnchor(s),
    ()=>s.settingsTab],revoke,{flush:"sync"});
  return {stop,current:()=>s.projectId===pid&&s.sessionId===sid&&s.profile===profile&&
    projectAnchor(s)===project&&sessionAnchor(s)===session};
}

export function insertHomeDraft(s:NativeScope,root:HTMLElement,event:MouseEvent|undefined,text:string){
  const control=eventControl(event,root,"example"),slot=slots.get(s),entry=slot&&only(slot);
  if(!control||!slot||!entry||!root.matches(".wb-home")||!root.contains(entry.field)||
      !control.closest('[data-plugin="task-starters"]')||s.sessionId!==null||!text.trim()||!atWorkspace(s,entry,"home"))return;
  let active=true;
  const revoke=()=>{active=false;};
  const owner=ownerWatch(s,revoke);
  if(!owner)return;
  const stop=watch([()=>s.route,()=>s.commands,()=>s.full],revoke,{flush:"sync"});
  const source=watchComposerView(control),sourceStamp=source.stamp();
  const version=slot.epoch,view=entry.view.stamp();
  const current=()=>active&&owner.current()&&slot.epoch===version&&only(slot)===entry&&
    source.intact()&&source.stamp()===sourceStamp&&entry.view.stamp()===view&&
    root.contains(control)&&root.contains(entry.field)&&visible(control)&&atWorkspace(s,entry,"home");
  const doc=control.ownerDocument;
  const mayFocus=()=>{
    const selected=doc.activeElement;
    return selected===null||selected===doc.body||selected===entry.field||control.contains(selected);
  };
  const focusRequested=mayFocus();
  const clean=()=>{revoke();source.dispose();owner.stop();stop();};
  if(!current()){clean();return;}
  try{entry.write(appendDraftText(entry.read(),text));}catch{clean();return;}
  void nextTick(()=>{
    try{if(focusRequested&&mayFocus()&&current())entry.field.focus({preventScroll:true});}
    finally{clean();}
  });
}

export function canInsertCommandDraft(s:NativeScope){
  const goal=workspace(s),slot=slots.get(s),entry=slot&&only(slot);
  return s.commands&&s.route===goal&&!!entry&&projectAnchor(s)!==undefined&&sessionAnchor(s)!==undefined&&
    workspaceField(s,entry,goal);
}

export function insertCommandDraft(s:NativeScope,root:HTMLElement,event:MouseEvent|KeyboardEvent|undefined,
  text:string,closePalette:()=>void){
  if(!canInsertCommandDraft(s)||!text.startsWith("/")||!text.trim())return;
  const control=eventControl(event,root,"command"),leaving=root.closest<HTMLElement>(".n-modal-container");
  if(!control||!leaving||!root.matches(".desk-command"))return;
  const slot=slots.get(s),entry=slot&&only(slot),goal=workspace(s);
  if(!slot||!entry||!workspaceField(s,entry,goal)||!canReachField(entry.field,leaving))return;

  const before=slot.epoch,view=entry.view.stamp();
  let active=true,closing=true,closed=false;
  const revoke=()=>{active=false;};
  const owner=ownerWatch(s,revoke);
  if(!owner)return;
  // Only the one synchronous closure of this palette is expected. No route change is expected.
  const stop=watch([()=>s.route,()=>s.full],revoke,{flush:"sync"});
  const commands=watch(()=>s.commands,(next,previous)=>{
    if(!closing||closed||next||!previous)revoke();
    else closed=true;
  },{flush:"sync"});
  const doc=root.ownerDocument,win=doc.defaultView;
  doc.addEventListener("visibilitychange",revoke);
  win?.addEventListener("pagehide",revoke);win?.addEventListener("blur",revoke);
  const clean=()=>{
    revoke();owner.stop();stop();commands();doc.removeEventListener("visibilitychange",revoke);
    win?.removeEventListener("pagehide",revoke);win?.removeEventListener("blur",revoke);
  };
  try{closePalette();}catch{clean();return;}
  closing=false;
  if(!closed||!active||s.commands||!owner.current()){clean();return;}
  const current=()=>active&&owner.current()&&slot.epoch===before&&only(slot)===entry&&
    entry.view.stamp()===view&&atWorkspace(s,entry,goal,leaving);
  void nextTick(()=>{
    // Closing the existing command modal already has its own focus restoration.
    try{if(current())entry.write(appendDraftText(entry.read(),text));}
    finally{clean();}
  });
  return clean;
}
