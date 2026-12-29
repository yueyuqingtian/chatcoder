import { onBeforeUnmount, shallowRef, watch } from "vue";
import { createLongPasteAttachment, longPlainClipboard, planLongPaste, restoreBeforeLongPaste, type LongPasteDraft } from "./composerLongPaste";

type ConversionResult = "attached" | "not_staged";
interface LongPastePort {
  body: () => string;
  replaceBody: (body: string) => void;
  // Capture the exact composer/document/project/session. This alone cannot stage a file.
  capture: (field: HTMLTextAreaElement) => (() => boolean) | undefined;
  gesture: (source: EventTarget | null, field: HTMLTextAreaElement) => boolean;
  canStage?: () => boolean;
  stage: (file: File, current: () => boolean) => ConversionResult;
}

type Candidate = {field:HTMLTextAreaElement; plan:LongPasteDraft; owns:()=>boolean; accepted:boolean; revision:number};
type InputTicket = {stamp:Candidate; event:InputEvent; revision:number};
const OFFER_MS=45_000;

export function useComposerLongPaste(port:LongPastePort) {
  const offer=shallowRef(false);
  const notice=shallowRef<ConversionResult | "attached_with_text" | "unavailable">();
  let field:HTMLTextAreaElement|undefined, entry:Candidate|undefined;
  let expiration:ReturnType<typeof setTimeout>|undefined, composing=false, revision=0, disposed=false;
  let pendingInput:InputTicket|undefined;
  function forget(){
    clearTimeout(expiration);
    expiration=undefined;
    pendingInput=undefined;
    offer.value=false;
    entry=undefined;
  }
  function revoke(){
    forget();
    notice.value=undefined;
  }
  function compositionStart(){
    ++revision;
    composing=true;
    forget();
  }
  function compositionEnd(){composing=false;}
  function nativeInput(event:Event){
    const stamp=entry;
    if(!stamp||stamp.accepted)return;
    if(pendingInput||!event.isTrusted||!(event instanceof InputEvent)||event.inputType!=="insertFromPaste"||
        event.isComposing||composing||event.currentTarget!==stamp.field||event.target!==stamp.field||
        stamp.field.value!==stamp.plan.pasted||port.body()!==stamp.plan.before||!stamp.owns()){
      forget();
      return;
    }
    const ticket={stamp,event,revision};
    pendingInput=ticket;
    // Release an unconsumed ticket after dispatch; a microtask can run between DOM listeners.
    setTimeout(()=>{if(pendingInput===ticket)forget();},0);
  }
  function acceptDraftUpdate(previous:string,text:string){
    const ticket=pendingInput;
    if(!ticket)return;
    pendingInput=undefined;
    const {stamp,event}=ticket;
    if(entry!==stamp)return;
    // Only the real NInput callback in this event, after the normal draft edit, can consume the proof.
    if(event.eventPhase===Event.NONE||event.currentTarget!==stamp.field||field!==stamp.field||
        previous!==stamp.plan.before||text!==stamp.plan.pasted||revision!==ticket.revision+1||
        stamp.field.value!==text||port.body()!==text||!stamp.owns()){
      forget();
      return;
    }
    if(port.canStage&&!port.canStage()){
      forget();
      notice.value="unavailable";
      return;
    }
    stamp.accepted=true;
    stamp.revision=revision;
    offer.value=true;
  }
  function bind(next:HTMLTextAreaElement|null|undefined){
    if(disposed||field===next)return;
    revoke();
    field?.removeEventListener("input",nativeInput,true);
    field?.removeEventListener("compositionstart",compositionStart,true);
    field?.removeEventListener("compositionend",compositionEnd,true);
    field=next??undefined;
    composing=false;
    field?.addEventListener("input",nativeInput,true);
    field?.addEventListener("compositionstart",compositionStart,true);
    field?.addEventListener("compositionend",compositionEnd,true);
  }
  function notePaste(event:ClipboardEvent){
    forget();
    notice.value=undefined;
    if(disposed||composing||!event.isTrusted||event.defaultPrevented||!event.clipboardData||
        !field||event.currentTarget!==field||field.disabled||field.readOnly||port.body()!==field.value)return;
    const owns=port.capture(field);
    if(!owns||!owns())return;
    const text=longPlainClipboard(event.clipboardData);
    if(text===undefined)return;
    const plan=planLongPaste(field.value,field.selectionStart,field.selectionEnd,text);
    if(!plan)return;
    const candidate:Candidate={field,plan,owns,accepted:false,revision};
    entry=candidate;
    expiration=setTimeout(()=>{if(entry===candidate)forget();},OFFER_MS);
    // No preventDefault, synthetic input, or clipboard access beyond this event.
  }
  function attachedDraft(stamp:Candidate){
    const body=port.body();
    if(composing||stamp.revision!==revision||stamp.field.value!==body)return false;
    const before=restoreBeforeLongPaste(stamp.plan,body);
    if(before===undefined)return false;
    port.replaceBody(before);
    return true;
  }
  function convert(event:MouseEvent){
    const stamp=entry;
    if(disposed||!stamp?.accepted||!event.isTrusted||event.defaultPrevented||composing||
        !port.gesture(event.currentTarget,stamp.field)||!stamp.owns()||stamp.revision!==revision||
        stamp.field.value!==stamp.plan.pasted||port.body()!==stamp.plan.pasted)return;
    forget();
    notice.value=undefined;
    const active=()=>!disposed&&stamp.owns();
    const current=()=>active()&&!composing&&stamp.revision===revision&&
      stamp.field.value===stamp.plan.pasted&&port.body()===stamp.plan.pasted;
    try{
      const file=createLongPasteAttachment(stamp.plan,crypto.randomUUID());
      if(!current())return;
      // Stage synchronously in this draft only. Sending remains an entirely separate action.
      const status=file?port.stage(file,current):"not_staged";
      if(!active())return;
      notice.value=status==="attached"?(attachedDraft(stamp)?"attached":"attached_with_text"):status;
    }catch{if(active())notice.value="not_staged";}
  }
  watch(port.body,()=>{
    ++revision;
    if(notice.value==="unavailable"&&!port.body().trim())notice.value=undefined;
    if(entry?.accepted || (entry && port.body()!==entry.plan.pasted))forget();
  },{flush:"sync"});
  onBeforeUnmount(()=>{bind(undefined);disposed=true;revoke();});
  return {offer,notice,notePaste,acceptDraftUpdate,bind,revoke,convert};
}
