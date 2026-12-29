/** 侧线有独立 scope：消息、WS、审批、发件与草稿不读写主会话仓库。 */
import {computed,type ExtractPropTypes,nextTick,onBeforeUnmount,ref,shallowReactive,shallowRef,watch} from "vue";
import {type InputInst} from "naive-ui";
import {api,type SessionOut} from "../../../client/src/api/client";
import {useConversation} from "../native/conversation";
import {attachmentTypes} from "../native/textFiles";
import {attachmentCapability} from "../native/profile";
import type {NativeTranscriptModel} from "../native-stream";
import type {NativeScope} from "../native/scope";
import type {SideData,SideOps} from "../panels/Side";
import {toolProps} from "./link";
import {sideDraftBuffer} from "./sideDraftBuffer";
import {lastText,useQuotes} from "./sideQuotes";
import "./side.css";

export {default as SideConversation} from "../features/inspector/SideWorkspace.vue";
export function useSideSession(p:Readonly<ExtractPropTypes<typeof toolProps>>,parent:number){
    const pid=p.owner.projectId;
    const scope=shallowReactive<NativeScope>({
      ...p.scope,route:"chat",projectId:pid,sessionId:null,sessions:[],panelRequest:undefined,
      addReference:undefined,addQuote:undefined,onSession:undefined,onGlobal:undefined,planAction:undefined,
      // 文件链接先交还验证过的路径，不把子会话当成主工作台。
      openPanel:()=>{},
    });
    const loading=ref(false),creating=ref(false),removing=ref(false),failed=ref(false);
    const target=shallowRef<SessionOut>(),note=ref("");
    const input=ref<Pick<InputInst,"focus"|"textareaElRef">>(),transcript=ref<{search():void}>();
    let disposed=false,ticket=0,chooser:{dispose():void}|undefined,uploadAbort:AbortController|undefined;
    const attachCap=computed(()=>attachmentCapability(scope));
    const attachAvailable=computed(()=>attachCap.value==="ordinary"||attachCap.value==="isolated-text");
    const current=()=>!disposed&&p.visible&&p.scope.sessionId===parent&&p.scope.projectId===pid;
    const active=computed(()=>scope.sessions.find(s=>s.id===scope.sessionId));
    const owns=(s:SessionOut)=>!!s&&Number.isSafeInteger(s.id)&&s.id>0&&s.id!==parent&&
      s.side_parent_id===parent&&(s.side_kind==null||s.side_kind==="side")&&(s.project_id==null||s.project_id===pid);
    const permitted=()=>current()&&!failed.value&&!!active.value&&owns(active.value);
    const buffer=sideDraftBuffer(p.scope);
    function draftKey(row:SessionOut|undefined){
      const project=p.scope.projects.find(x=>x.id===pid&&!x.archived),main=p.scope.sessions.find(x=>x.id===parent&&x.project_id===pid&&x.status!=="archived");
      if(!project||!project.path||!main||!main.created_at||!row||!row.created_at||!owns(row)||row.status==="archived")return;
      return JSON.stringify([pid,project.path,project.created_at??null,parent,main.created_at,row.id,row.created_at]);
    }
    function editText(text:string){
      if(!permitted())return;
      c.setDraft({text});buffer.edit(draftKey(active.value),text);
    }
    const conversation=useConversation(scope,()=>{},()=>{});
    const c=conversation,undo={conversation};
    const model:NativeTranscriptModel=Object.create(c.model.value);
    model.embedded=true;
    const drafts=useQuotes(parent,()=>scope.sessionId,permitted);
    const blocked=computed(()=>loading.value||creating.value||removing.value||c.busy.value||c.stopping.value||
      c.uploading.value||c.options.saving.value);
    const reply=computed(()=>lastText(c.state.messages,scope.sessionId));
    const sending=computed(()=>blocked.value||c.state.running||c.decisionPending.value||c.model.value.loading||!permitted());
    watch(()=>[p.scope.language,p.scope.models,p.scope.projects,p.scope.profile,p.scope.profileState],()=>{
      scope.language=p.scope.language;scope.models=p.scope.models;scope.projects=p.scope.projects;
      scope.profile=p.scope.profile;scope.profileState=p.scope.profileState;
      chooser?.dispose();
    },{flush:"sync"});
    watch(()=>scope.panelRequest,r=>{
      if(r?.kind==="files"&&r.path&&permitted()&&r.sessionId===scope.sessionId)p.launch("files",{path:r.path,attachment:r.attachment});
    });
    function select(id:number|null){
      const next=scope.sessions.find(s=>s.id===id);
      if(id!==null&&(!next||!owns(next)))return;
      chooser?.dispose();uploadAbort?.abort();uploadAbort=undefined;
      drafts.close(false);target.value=undefined;note.value="";
      scope.modelId=next?.model_id??p.scope.modelId;scope.sessionId=id;
      // 内部切换同步完成后，只回填已验证同项目、同父、同子且同创建代次的文字。
      const saved=buffer.read(draftKey(next));if(next&&saved)c.setDraft({text:saved.text});
    }
    async function load(){
      if(!current()||creating.value||removing.value)return;
      const id=++ticket;
      loading.value=true;
      try{
        const list=await api.listSideSessions(parent);
        if(id!==ticket||disposed)return;
        if(!Array.isArray(list)||!list.every(owns)||new Set(list.map(s=>s.id)).size!==list.length)throw Error();
        const prior=active.value;
        scope.sessions=list;failed.value=false;
        // plan-fix21-1 与主工作台一致，重读时只保留同一代次的标签，首次打开进入最近创建的侧聊。
        if(!prior||!active.value||prior.created_at!==active.value.created_at)select(list.at(-1)?.id??null);
        else if(current())c.refresh();
      }catch{if(id===ticket)failed.value=true;}
      finally{if(id===ticket)loading.value=false;}
    }
    async function create(){
      if(!current()||failed.value||blocked.value)return;
      creating.value=true;note.value="";
      try{
        const child=await api.createSideSession(parent);
        if(disposed)return;
        if(!owns(child)||scope.sessions.some(s=>s.id===child.id)){failed.value=true;return;}
        scope.sessions=[...scope.sessions,child];select(child.id);
        if(current())void nextTick(()=>input.value?.focus());
      }catch{note.value="未能新建侧边会话，请重试。";}
      finally{creating.value=false;}
    }
    async function remove(){
      const child=target.value;
      if(!child||!permitted()||child!==active.value||!owns(child)||blocked.value)return;
      removing.value=true;note.value="";
      try{
        if(c.state.running){
          if(!c.state.runId)throw Error();
          const stopped=await api.cancelTurn(c.state.runId);
          if(!stopped.ok||!permitted()||child!==active.value)throw Error();
        }
        const dropKey=draftKey(child);
        const result=await api.deleteSession(child.id,true);
        if(!result.ok)throw Error();
        buffer.forget(dropKey);
        if(disposed)return;
        const n=scope.sessions.indexOf(child);
        drafts.set();c.setDraft({text:"",refs:[],attachments:[]});
        scope.sessions=scope.sessions.filter(s=>s.id!==child.id);
        select(scope.sessions[Math.min(n,scope.sessions.length-1)]?.id??null);
      }catch{failed.value=true;note.value="";}
      finally{removing.value=false;target.value=undefined;}
    }
    async function send(){
      const id=scope.sessionId,d=c.draft.value,quote=drafts.selection.value;
      if(sending.value||!id||(!d.text.trim()&&!d.attachments.length))return;
      const sentKey=draftKey(active.value),version=buffer.read(sentKey);
      const accepted=await c.send({...d,text:(quote?.body??"")+d.text.trim()});
      if(accepted)buffer.settled(sentKey,version);
      if(!accepted||disposed||id!==scope.sessionId)return;
      if(quote===drafts.selection.value)drafts.set();
      if(c.draft.value===d)c.setDraft({text:"",refs:[],attachments:[]});
      if(current())void nextTick(()=>input.value?.focus());
    }
    const ops:SideOps={
      picker:drafts.picker,trigger:drafts.trigger,search:()=>transcript.value?.search(),
      select:id=>{if(!blocked.value&&current()&&!failed.value)select(id);},
      toggle:drafts.toggle,close:drafts.close,create:()=>void create(),reload:()=>void load(),
      remove:()=>{if(permitted()&&!blocked.value)target.value=active.value;},
      back:()=>{if(permitted()&&reply.value)p.scope.addQuote?.(reply.value);},
      pick:drafts.pick,selectAll:drafts.chooseAll,cancel:drafts.close,
      apply:()=>{drafts.apply();void nextTick(()=>input.value?.focus());},
    };
    const data=computed<SideData>(()=>({
      active:scope.sessionId,children:scope.sessions.map(s=>({id:s.id,running:s.id===scope.sessionId&&c.state.running})),
      loading:loading.value,creating:creating.value,removing:removing.value,hasReply:!!reply.value&&permitted()&&!!p.scope.addQuote,
      references:drafts.selection.value?.count??0,open:drafts.open.value,total:drafts.pairs.value.length,
      choices:drafts.choices,picked:drafts.selected.value,all:drafts.all.value,error:failed.value,
    }));
    watch(()=>p.visible,v=>{
      if(v)void load();
      else{chooser?.dispose();uploadAbort?.abort();uploadAbort=undefined;drafts.close(false);target.value=undefined;c.undo.value=null;c.options.close();}
    },{immediate:true});
    const sideVisibility=()=>chooser?.dispose();
    document.addEventListener("visibilitychange",sideVisibility);
    onBeforeUnmount(()=>{disposed=true;++ticket;document.removeEventListener("visibilitychange",sideVisibility);chooser?.dispose();uploadAbort?.abort();uploadAbort=undefined;});
    function pickSideFiles(){
      const sideId=scope.sessionId,snapTicket=ticket,snapProfile=scope.profile,snapProfileState=scope.profileState;
      const snapCap=attachCap.value,snapDraft=c.draft.value,snapInput=input.value?.textareaElRef;
      if(snapCap==="unknown"){scope.notify("当前工作区附件能力尚未确认或握手失败，已保留原草稿。");return;}
      if(snapCap==="isolated-disabled"){void c.files.capable();return;}
      if(!permitted()||blocked.value||!sideId||!snapInput?.isConnected||document.visibilityState!=="visible"||
          snapInput.closest("[hidden],[inert],[aria-hidden='true']"))return;
      chooser?.dispose();
      const el=document.createElement("input");
      el.type="file";el.hidden=true;el.multiple=true;
      if(snapCap==="isolated-text")el.accept=attachmentTypes(scope);
      const validPick=()=>!disposed&&ticket===snapTicket&&permitted()&&!blocked.value&&
        scope.sessionId===sideId&&c.state.sessionId===sideId&&scope.profile===snapProfile&&
        scope.profileState===snapProfileState&&attachCap.value===snapCap&&
        c.draft.value===snapDraft&&c.draft.value.text===snapDraft.text&&
        input.value?.textareaElRef===snapInput&&snapInput.isConnected&&
        document.visibilityState==="visible"&&!snapInput.closest("[hidden],[inert],[aria-hidden='true']");
      const changed=(ev:Event)=>{
        if(chooser!==picked||ev.currentTarget!==el||ev.target!==el)return;
        const files=validPick()?Array.from(el.files??[]):[];
        picked.dispose();
        if(!files.length)return;
        uploadAbort?.abort();
        const ctl=uploadAbort=new AbortController();
        queueMicrotask(()=>{
          if(ctl.signal.aborted||!validPick()){if(uploadAbort===ctl)uploadAbort=undefined;return;}
          void c.upload(files,ctl.signal).finally(()=>{if(uploadAbort===ctl)uploadAbort=undefined;});
        });
      };
      const picked={dispose(){
        el.removeEventListener("change",changed);
        el.removeEventListener("cancel",picked.dispose);
        el.value="";el.remove();
        if(chooser===picked)chooser=undefined;
      }};
      chooser=picked;
      el.addEventListener("change",changed);
      el.addEventListener("cancel",picked.dispose);
      document.body.appendChild(el);
      try{el.click();}catch{picked.dispose();}
    }
    function onPaste(e:ClipboardEvent){
            if(attachCap.value!=="ordinary"&&e.clipboardData?.files?.length){
              e.preventDefault();
              if(e.isTrusted && permitted() && !blocked.value && scope.profile?.imageUploads && attachCap.value==="isolated-text"){
                void c.upload(Array.from(e.clipboardData.files));
                return;
              }
              const rel=scope.profile?.release===true;
              scope.notify(attachCap.value==="unknown"
                ?"当前工作区附件能力尚未确认或握手失败，已保留原草稿。"
                :attachCap.value==="isolated-text"
                ?(rel?"当前工作区不支持直接粘贴图片或二进制文件，已保留原草稿。":"独立工作区不支持直接粘贴图片或二进制文件，已保留原草稿。")
                :(rel?"当前工作区未启用附件，已保留原草稿。":"当前独立工作区未启用附件，已保留原草稿。"));
            }
          }
    function submitKey(e:KeyboardEvent){
            if(e.isComposing||e.keyCode===229||e.defaultPrevented)return;
            // 已绑定的侧聊编辑器拥有裸 Esc；不阻止输入法默认行为，也不拦截标题或其它工具的 Esc。
            if(e.key==="Escape"&&!e.ctrlKey&&!e.metaKey&&!e.altKey&&!e.shiftKey){
              const el=input.value?.textareaElRef;
              if(el&&e.target===el&&document.activeElement===el&&el.isConnected&&
                p.scope.route==="chat"&&permitted()&&scope.sessionId===c.state.sessionId&&
                !el.closest('[inert],[hidden],[aria-hidden="true"]'))e.stopPropagation();
              return;
            }
            if(e.key!=="Enter"||e.shiftKey||e.altKey)return;
            e.preventDefault();e.stopPropagation();if(!e.repeat)void send();
          }
    return {scope,c,undo,model,drafts,blocked,sending,permitted,active,loading,creating,removing,failed,target,note,input,transcript,attachCap,attachAvailable,pickSideFiles,send,remove,ops,data,editText,onPaste,submitKey};
}
