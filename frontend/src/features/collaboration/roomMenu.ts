import { computed, nextTick, ref } from "vue";
import { matchSlashCommands, names, SLASH_COMMANDS, stripInputToken, type Agent, type Room, type SlashAction } from "../../../../client/src/components/collaboration/model";
import type { RoomsVM } from "../../native-desk/rooms";
import { confirmDialog } from "../../design/confirmStore";

type Option = { label:string; desc:string; agent?:Agent; cmd?:SlashAction; disabled?:boolean };

export function roomMenu(vm:RoomsVM, room:()=>Room, textarea:()=>HTMLTextAreaElement|null|undefined,
  model:()=>void, session:(query:string,commit:()=>boolean)=>void, download:()=>void) {
  const { draft, options, s }=vm;
  const kind=ref<"slash"|"at"|"">("");
  const index=ref(0), pos=ref(0), query=ref("");
  const anchor=ref("");
  const list=ref<HTMLElement>();
  const choices=computed<Option[]>(()=>{
    if(!kind.value)return [];
    if(kind.value==="slash"){
      const commands=pos.value<0?SLASH_COMMANDS:matchSlashCommands(draft.value,pos.value);
      return (commands??[]).map(item=>{
        const disabled=options.value.some(o=>o.value===item.cmd&&o.disabled);
        return {...item,disabled,desc:disabled?"此模式当前不可用":item.desc};
      });
    }
    const mentioned=vm.parseTask(draft.value.slice(0,pos.value-query.value.length-1),room()).targets;
    const items=room().members.filter(m=>!mentioned.includes(m.agent)&&names[m.agent].toLowerCase().includes(query.value.toLowerCase()));
    return [...items.map(m=>({agent:m.agent,label:names[m.agent],desc:m.name||m.model})),
      {label:"引用其他会话上下文…",desc:"搜索同项目的会话记录"}];
  });
  function close(){kind.value="";}
  function open(next:typeof kind.value, caret:number, q=""){
    kind.value=next;
    pos.value=caret;
    query.value=q;
    anchor.value=draft.value;
    index.value=Math.max(0,choices.value.findIndex(o=>!o.disabled));
    if(!choices.value.length)close();
    if(list.value)list.value.scrollTop=0;
  }
  function sync(){
    const el=textarea();
    if(!el||el.selectionStart!==el.selectionEnd||el.value!==draft.value){close();return;}
    const caret=el.selectionStart, before=el.value.slice(0,caret);
    if(/^(?:> )/.test(before.slice(before.lastIndexOf("\n")+1))){close();return;}
    const at=before.match(/(?:^|\s)@([^\s]*)$/);
    if(at)open("at",caret,at[1]);
    else if(matchSlashCommands(el.value,caret)?.length)open("slash",caret);
    else close();
  }
  function focusAt(caret:number){
    void nextTick(()=>{
      const el=textarea();
      el?.focus({preventScroll:true});
      el?.setSelectionRange(caret,caret);
    });
  }
  function pick(item:Option){
    if(!kind.value||item.disabled||vm.busy.value||room().archived)return;
    if(anchor.value!==draft.value){close();return;}
    const current=room(), cmd=item.cmd;
    const part=pos.value<0?{text:draft.value,caret:draft.value.length}:
      stripInputToken(draft.value,kind.value==="at"?/(^|\s)@[^\s]*$/:/(^|\s)\/[^\s]*$/,pos.value);
    close();
    if(item.agent){
      const left=part.text.slice(0,part.caret)+"@"+names[item.agent]+" ";
      draft.value=left+part.text.slice(part.caret);
      focusAt(left.length);
      return;
    }
    if(!cmd){
      const before=draft.value;
      session(query.value,()=>{
        if(draft.value!==before||vm.active.value?.id!==current.id)return false;
        draft.value=part.text;
        return true;
      });
      return;
    }
    draft.value=part.text;
    if(cmd==="model"){model();return;}
    if(cmd==="export"){download();return;}
    if(cmd==="reset"){
      if(vm.current.value||current.running||!vm.page.value){s.notify("请等待本轮结束后再重置上下文");return;}
      void confirmDialog({title:"重置所有成员的上下文？",message:"后续任务将使用新上下文，已有对话记录会保留。",
        danger:true,confirmText:"重置上下文",onConfirm:()=>vm.editMembers(current,{reset_contexts:["*"]})});
      return;
    }
    const prefix=cmd==="compare"?"请分别从架构设计、实现复杂度与风险角度给出方案对比：":
      cmd==="review"?"请先完成代码改动与自测，再由下一位成员逐项审查边界条件与回归风险：":"";
    vm.changeMode(current,cmd==="compare"?"parallel":cmd==="review"?"relay":cmd);
    draft.value=prefix+part.text;
    focusAt(prefix.length+part.caret);
  }
  function keydown(e:KeyboardEvent){
    if(e.isComposing||e.keyCode===229||e.defaultPrevented)return;
    const items=choices.value;
    if(!items.length){vm.key(e);return;}
    if(e.key==="Escape"){e.preventDefault();e.stopPropagation();close();return;}
    if(e.key==="ArrowUp"||e.key==="ArrowDown"){
      e.preventDefault();
      for(let i=0;i<items.length;i++){
        index.value=(index.value+(e.key==="ArrowUp"?-1:1)+items.length)%items.length;
        if(!items[index.value].disabled)break;
      }
      list.value?.querySelectorAll('[role="option"]')[index.value]?.scrollIntoView({block:"nearest"});
    }else if((e.key==="Enter"||e.key==="Tab")&&!e.shiftKey&&!e.ctrlKey&&!e.metaKey&&!e.altKey){
      e.preventDefault();
      if(!e.repeat&&items[index.value])pick(items[index.value]);
    }
  }
  return {kind,index,list,choices,close,open,sync,pick,keydown};
}
