import {nextTick,onBeforeUnmount,onMounted,ref,useTemplateRef,watch} from "vue";
import type {InputInst} from "naive-ui";
import type {NativeHost} from "../../native/host";
import type {NativeScope} from "../../native/scope";
import {attachmentTypes} from "../../native/textFiles";
import {useComposerPalette} from "./useComposerPalette";
import { attachmentCapability } from "../../native/profile";
import {composerClipboardFiles} from "./composerClipboard";
import {bindDraftComposer} from "../../native-desk/landing";
import {useComposerLongPaste} from "./useComposerLongPaste";
import {canStageLongPaste} from "./composerLongPasteStage";

export function useComposer(p:{host:NativeHost}){
  const {scope,conversation:c}=p.host;
  const palette=useComposerPalette(p.host);
  const sized=typeof CSS!=="undefined"&&CSS.supports("field-sizing","content");
  const input=useTemplateRef<Pick<InputInst,"focus"|"textareaElRef">>("input");
  const attachmentHost=useTemplateRef<HTMLElement>("attachmentHost");
  const dragOver=ref(false);
  function dragEnter(e:DragEvent){
    if(!e.dataTransfer?.types?.includes("Files"))return;
    e.preventDefault();
    dragOver.value=true;
  }
  function dragOverCard(e:DragEvent){
    if(!e.dataTransfer?.types?.includes("Files"))return;
    e.preventDefault();
    if(!dragOver.value)dragOver.value=true;
  }
  function dragLeave(e:DragEvent){
    if(!dragOver.value)return;
    if(e.currentTarget instanceof Node&&e.relatedTarget instanceof Node&&e.currentTarget.contains(e.relatedTarget))return;
    dragOver.value=false;
  }
  
  function focus(){void nextTick(()=>input.value?.focus());}
  let boundField:HTMLTextAreaElement|null|undefined,unbindDraft:(()=>void)|undefined;
  function bindField(field:HTMLTextAreaElement|null|undefined){
    if(field===boundField)return;
    unbindDraft?.();unbindDraft=undefined;boundField=field;
    if(field&&!retired)unbindDraft=bindDraftComposer(scope,{field,session:()=>c.state.sessionId,
      read:()=>c.draft.value.text,write:text=>c.setDraft({text})});
  }
  watch(()=>input.value?.textareaElRef,bindField,{flush:"post"});
  function addMicroapp(e:Event){
    const {appId,label,version}=(e as CustomEvent).detail??{};
    if(!/^(home|chat)$/.test(scope.route)||typeof appId!=="string"||typeof label!=="string"||
        !/^[a-zA-Z0-9_-][a-zA-Z0-9_.+-]{0,179}$/.test(appId)||!label.trim()||
        typeof version!=="string"||!/^[a-zA-Z0-9_-][a-zA-Z0-9_.+-]{0,179}$/.test(version))return;
    scope.addReference?.({kind:"microapp",value:appId,label,version});
  }
  function key(e:KeyboardEvent){
    // 保留 Ctrl/Cmd+Enter 的编辑行为，不经队列或单次授权投递。
    if(e.key==="Enter"&&(e.ctrlKey||e.metaKey))return;
    if(palette.key(e))return;
    if(!c.local.managed){c.queue.key(e);return;}
    if(e.defaultPrevented||e.isComposing||e.keyCode===229||e.key!=="Enter"||e.shiftKey)return;
    e.preventDefault();
    if(!e.repeat&&c.local.maySend())void c.local.send();
  }
  onMounted(()=>{
    bindField(input.value?.textareaElRef);
    window.addEventListener("chatcoder:composer-microapp",addMicroapp);
    window.addEventListener("chatcoder:focus-composer",focus);
    observeAttachmentVisibility();
    watchLongPasteField(input.value?.textareaElRef);
  });
  type AttachmentOwner={
    epoch:number;project:number|null;session:number|null;route:NativeScope["route"];
    profile:NativeScope["profile"];profileState:NativeScope["profileState"];source:HTMLElement;
  };
  let attachmentEpoch=0,retired=false;
  let chooser:{dispose():void}|undefined,pasteUpload:AbortController|undefined;
  let attachmentVisibility:MutationObserver|undefined;
  const explicitUploads=new Set<AbortController>();

  // The optional local TXT path is narrower than the existing picker, drop and file-paste paths.
  const positive=(id:number|null):id is number=>id!==null&&Number.isSafeInteger(id)&&id>0;
  function pasteProjectWitness(){
    if(!positive(scope.projectId))return;
    const rows=scope.projects.filter(row=>row.id===scope.projectId);
    const row=rows.length===1?rows[0]:undefined;
    if(!row||row.archived!==false||typeof row.path!=="string"||!row.path.trim()||
        typeof row.created_at!=="string"||!Number.isFinite(Date.parse(row.created_at)))return;
    return JSON.stringify([row.path,row.created_at]);
  }
  function pasteSessionWitness(){
    const sid=scope.sessionId;
    if(scope.route==="home")return sid===null&&c.state.sessionId===null?null:undefined;
    if(scope.route!=="chat"||!positive(sid)||sid!==c.state.sessionId)return;
    const rows=scope.sessions.filter(row=>row.id===sid);
    const row=rows.length===1?rows[0]:undefined;
    if(!row||row.project_id!==scope.projectId||row.status!=="active"||row.side_parent_id!==null||
        row.side_kind!==null||typeof row.created_at!=="string"||!Number.isFinite(Date.parse(row.created_at)))return;
    return JSON.stringify([row.created_at,row.worktree_path]);
  }
  const covered="[hidden],[inert],[aria-hidden='true']";
  function reachesPasteSurface(node:HTMLElement){
    const doc=node.ownerDocument;
    if(doc.defaultView!==window||doc.visibilityState!=="visible"||!node.isConnected||node.closest(covered))return false;
    const style=window.getComputedStyle(node),rect=node.getBoundingClientRect();
    if(style.visibility!=="visible"||style.display==="none"||style.pointerEvents==="none")return false;
    const left=Math.max(0,rect.left),right=Math.min(window.innerWidth,rect.right);
    const top=Math.max(0,rect.top),bottom=Math.min(window.innerHeight,rect.bottom);
    if(right<=left||bottom<=top)return false;
    const hit=doc.elementFromPoint((left+right)/2,(top+bottom)/2);
    return !!hit&&node.contains(hit);
  }
  function surfaceRoot(field:HTMLTextAreaElement){
    if(retired||input.value?.textareaElRef!==field||field.disabled||field.readOnly||
        scope.loading||c.local.managed||scope.commands||scope.full||
        (scope.route!=="home"&&scope.route!=="chat")||!reachesPasteSurface(field))return;
    const root=field.closest(".native-composer"),main=root?.closest("main.app-main");
    const surface=root?.closest(scope.route==="home"?".wb-home":".native-chat");
    if(root&&main&&surface&&main.contains(surface)&&
        main.closest('[data-native-shell="vue"]')?.getAttribute("data-route")===scope.route)return root;
  }
  let longPasteView:{field:HTMLTextAreaElement;observer:MutationObserver;chain:HTMLElement[];dispose:()=>void}|undefined;
  let longPasteEpoch=0;
  function revokeLongPaste(){++longPasteEpoch;longPaste.revoke();}
  function viewChanged(view:NonNullable<typeof longPasteView>,records:MutationRecord[]){
    return records.some(record=>record.type==="attributes"||
      Array.from(record.removedNodes).some(node=>view.chain.some(ancestor=>ancestor===node)));
  }
  function watchLongPasteField(field:HTMLTextAreaElement|null|undefined){
    if(longPasteView?.field===field)return;
    longPasteView?.dispose();
    longPasteView=undefined;
    revokeLongPaste();
    longPaste.bind(field);
    if(!field||retired||field.ownerDocument.defaultView!==window)return;
    const chain:HTMLElement[]=[];
    for(let node:HTMLElement|null=field;node;node=node.parentElement)chain.push(node);
    const observer=new MutationObserver(records=>{
      const current=longPasteView;
      if(current?.observer===observer&&viewChanged(current,records))revokeLongPaste();
    });
    for(const node of chain)observer.observe(node,{attributes:true,childList:true,
      attributeFilter:["hidden","inert","aria-hidden","data-route"]});
    field.ownerDocument.addEventListener("visibilitychange",revokeLongPaste);
    window.addEventListener("blur",revokeLongPaste);
    window.addEventListener("pagehide",revokeLongPaste);
    longPasteView={field,observer,chain,dispose(){
      observer.disconnect();
      field.ownerDocument.removeEventListener("visibilitychange",revokeLongPaste);
      window.removeEventListener("blur",revokeLongPaste);
      window.removeEventListener("pagehide",revokeLongPaste);
    }};
  }
  function captureLongPaste(field:HTMLTextAreaElement){
    const view=longPasteView,project=scope.projectId,session=scope.sessionId,route=scope.route;
    const readyView=()=>{
      drainAttachmentVisibility();
      if(!view||longPasteView!==view||view.field!==field)return false;
      if(viewChanged(view,view.observer.takeRecords()))revokeLongPaste();
      return view.chain.every((node,i)=>node.parentElement===(view.chain[i+1]??null));
    };
    if(!readyView())return;
    const root=surfaceRoot(field),projectBirth=pasteProjectWitness(),sessionBirth=pasteSessionWitness();
    if(!root||projectBirth===undefined||sessionBirth===undefined)return;
    const epoch=longPasteEpoch,attachments=attachmentEpoch;
    return ()=>readyView()&&epoch===longPasteEpoch&&attachments===attachmentEpoch&&root===surfaceRoot(field)&&
      scope.projectId===project&&scope.sessionId===session&&scope.route===route&&
      pasteProjectWitness()===projectBirth&&pasteSessionWitness()===sessionBirth;
  }
  const longPaste=useComposerLongPaste({
    body:()=>c.draft.value.text,replaceBody:text=>c.setDraft({text}),
    capture:captureLongPaste,
    canStage:()=>canStageLongPaste(scope.profile,scope.profileState),
    gesture:(source,field)=>!c.uploading.value&&source instanceof HTMLButtonElement&&!source.disabled&&
      source.matches('button[data-composer-long-paste="txt"]')&&canStageLongPaste(scope.profile,scope.profileState)&&!!surfaceRoot(field)?.contains(source)&&
      reachesPasteSurface(source),
    stage:(file,current)=>c.stagePastedTxt(file,current),
  });
  watch(()=>input.value?.textareaElRef,watchLongPasteField,{flush:"post"});
  watch([()=>scope.projectId,()=>scope.sessionId,()=>scope.route,()=>scope.profile,
    ()=>scope.profile?.isolated,()=>scope.profile?.textUploads,()=>scope.profileState,()=>scope.loading,
    ()=>scope.commands,()=>scope.full,()=>c.local.managed,()=>c.state.sessionId,pasteProjectWitness,pasteSessionWitness],
    revokeLongPaste,{flush:"sync"});

  function drainAttachmentVisibility(){
    // A same-stack inert/visible round trip can precede the observer delivery.
    if(attachmentVisibility?.takeRecords().length)revokeExplicitAttachments();
  }
  function ownsAttachment(owner:AttachmentOwner){
    drainAttachmentVisibility();
    return !retired&&owner.epoch===attachmentEpoch&&owner.project===scope.projectId&&
      owner.session===scope.sessionId&&owner.route===scope.route&&owner.profile===scope.profile&&owner.profileState===scope.profileState&&
      !c.local.managed&&owner.source.isConnected&&!owner.source.closest("[hidden],[inert]")&&
      (owner.route==="home"?owner.session===null:
        owner.route==="chat"&&owner.session!==null&&owner.session===c.state.sessionId);
  }
  function attachmentOwner(source:EventTarget|null){
    if(!(source instanceof HTMLElement))return;
    drainAttachmentVisibility();
    const owner={epoch:attachmentEpoch,project:scope.projectId,session:scope.sessionId,
      route:scope.route,profile:scope.profile,profileState:scope.profileState,source};
    if(ownsAttachment(owner))return owner;
  }
  function revokeExplicitAttachments(){
    ++attachmentEpoch;
    chooser?.dispose();
    for(const upload of explicitUploads)upload.abort();
    explicitUploads.clear();
  }
  function invalidateAttachments(){
    revokeExplicitAttachments();
    pasteUpload?.abort();
  }
  function observeAttachmentVisibility(){
    drainAttachmentVisibility();
    attachmentVisibility?.disconnect();
    attachmentVisibility=undefined;
    const root=attachmentHost.value?.parentElement;
    if(!root||retired)return;
    const observer=new MutationObserver(records=>{
      if(records.length&&attachmentVisibility===observer)revokeExplicitAttachments();
    });
    attachmentVisibility=observer;
    // Watch only this composer's actual ancestor chain, never a document subtree
    // or window focus (an OS chooser can legitimately take focus from the window).
    for(let node:HTMLElement|null=root;node;node=node.parentElement){
      observer.observe(node,{attributes:true,attributeFilter:["hidden","inert"]});
    }
  }
  watch(attachmentHost,observeAttachmentVisibility,{flush:"post"});
  watch([()=>scope.projectId,()=>scope.sessionId,()=>scope.route,()=>scope.profile,()=>scope.profileState,()=>c.local.managed],
    invalidateAttachments,{flush:"sync"});
  onBeforeUnmount(()=>{
    retired=true;
    longPasteView?.dispose();
    longPasteView=undefined;
    revokeLongPaste();
    attachmentVisibility?.disconnect();
    attachmentVisibility=undefined;
    invalidateAttachments();
    unbindDraft?.();unbindDraft=undefined;
    window.removeEventListener("chatcoder:composer-microapp",addMicroapp);
    window.removeEventListener("chatcoder:focus-composer",focus);
  });
  function uploadAttachments(files:File[],owner:AttachmentOwner){
    if(!files.length||!ownsAttachment(owner))return;
    const transfer=new AbortController();
    explicitUploads.add(transfer);
    queueMicrotask(()=>{
      // Recheck after the gesture stack before handing bytes to the existing transport.
      if(transfer.signal.aborted||!ownsAttachment(owner)){explicitUploads.delete(transfer);return;}
      void c.upload(files,transfer.signal).finally(()=>explicitUploads.delete(transfer));
    });
  }
  function attach(e:MouseEvent){
    const owner=attachmentOwner(e.currentTarget),host=attachmentHost.value;
    if(!owner||!host?.isConnected)return;const cap=attachmentCapability(owner);if(cap==="unknown"){scope.notify(scope.language==="en"?"Attachment capability is unconfirmed; draft kept.":"当前工作区附件能力尚未确认或握手失败，已保留原草稿。");return;}if(cap==="isolated-disabled"){void c.files.capable();return;}
    chooser?.dispose();
    // Do not reuse an input across native dialogs. An old change may arrive after a new click.
    const target=document.createElement("input");
    target.type="file";
    target.hidden=true;
    target.multiple=true;
    if(cap==="isolated-text")target.accept=attachmentTypes(scope);
    const changed=(event:Event)=>{
      if(chooser!==ticket||event.currentTarget!==target||event.target!==target)return;
      const files=ownsAttachment(owner)?Array.from(target.files??[]):[];
      ticket.dispose();
      uploadAttachments(files,owner);
    };
    const ticket={dispose(){
      target.removeEventListener("change",changed);
      target.removeEventListener("cancel",ticket.dispose);
      target.value="";
      target.remove();
      if(chooser===ticket)chooser=undefined;
    }};
    chooser=ticket;
    target.addEventListener("change",changed);
    target.addEventListener("cancel",ticket.dispose);
    host.appendChild(target);
    try{target.click();}catch{ticket.dispose();} // Same call stack as the user's click.
  }
  function drop(e:DragEvent){
    dragOver.value=false;
    const files=e.dataTransfer?.files;
    if(!files?.length)return;
    e.preventDefault();
    if(c.local.managed){
      scope.notify(scope.language==="en"?"Managed local model accepts plain text only; draft kept.":"当前受管本机模型仅支持纯文本，已保留原草稿。");
      return;
    }
    const owner=attachmentOwner(e.currentTarget);
    if(owner){const cap=attachmentCapability(owner);if(cap==="unknown"){scope.notify(scope.language==="en"?"Attachment capability is unconfirmed; draft kept.":"当前工作区附件能力尚未确认或握手失败，已保留原草稿。");return;}if(cap==="isolated-disabled"){void c.files.capable();return;}uploadAttachments(Array.from(files),owner);}
  }
  function paste(e:ClipboardEvent){
    const field=e.currentTarget;
    if(!(field instanceof HTMLTextAreaElement)||field.disabled||field.readOnly||
        !e.isTrusted||e.defaultPrevented||!e.clipboardData||
        scope.projectId==null||c.local.managed||c.uploading.value||
        (scope.route!=="home"&&scope.route!=="chat")||
        (scope.route==="chat"&&(scope.sessionId==null||scope.sessionId!==c.state.sessionId)))return;
    // Isolated text can stay in the draft by default; only its own later button can stage a TXT.
    const cap=attachmentCapability(scope);if(cap==="unknown"){if(composerClipboardFiles(e.clipboardData).length>0){e.preventDefault();scope.notify(scope.language==="en"?"Attachment capability is unconfirmed; draft kept.":"当前工作区附件能力尚未确认或握手失败，已保留原草稿。");}return;}if(cap==="isolated-text"||cap==="isolated-disabled"){
      const pasted=composerClipboardFiles(e.clipboardData);
      if(cap==="isolated-text"&&scope.profile?.imageUploads&&pasted.length){
        e.preventDefault();
        const current=attachmentOwner(e.currentTarget);
        if(current)uploadAttachments(pasted,current);
        return;
      }
      longPaste.notePaste(e);
      if(composerClipboardFiles(e.clipboardData).length>0){
        e.preventDefault();
        const rel = scope.profile?.release === true;
        scope.notify(cap==="isolated-text"
          ?(scope.language==="en"?(rel?"This workspace accepts .txt/.md/.csv/.tsv files via attach or drop; draft kept.":"Isolated workspace accepts .txt/.md/.csv/.tsv files via attach or drop; draft kept."):(rel?"当前工作区不支持直接粘贴图片或二进制文件，已保留原草稿。":"独立工作区不支持直接粘贴图片或二进制文件，已保留原草稿。"))
          :(scope.language==="en"?(rel?"Attachments are disabled; draft kept.":"Attachments are disabled in this isolated workspace; draft kept."):(rel?"当前工作区未启用附件，已保留原草稿。":"当前独立工作区未启用附件，已保留原草稿。")));
      }
      return;
    }
    const files=composerClipboardFiles(e.clipboardData);
    if(!files.length)return;
    e.preventDefault();
    const owner=new AbortController();
    pasteUpload=owner;
    void c.upload(files,owner.signal).finally(()=>{
      if(pasteUpload===owner)pasteUpload=undefined;
    });
  }
  function updateText(text:string){
    const previous=c.draft.value.text;
    c.setDraft({text});
    longPaste.acceptDraftUpdate(previous,text);
  }
  return {scope,c,sized,input,attach,key,drop,paste,updateText,palette,longPaste,dragOver,dragEnter,dragOverCard,dragLeave};
}


