import { useCallback, useLayoutEffect, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type { AttachmentInfo } from "../../api/client";
import { appendDraft, observeRestore } from "../../store/rollbackExchange";
import { draftOwner,useDraftsStore } from "../../store/drafts";
import type { ComposerRef } from "./ComposerCore.shared";

type Batch = {uploaded?:AttachmentInfo[]; refs?:ComposerRef[]; failures?:string[]};
type Inbox = {current:()=>boolean;pending:number; receive?:(pending:number,batch?:Batch)=>void};
type State = {
  draftKey:string;
  setInput:Dispatch<SetStateAction<string>>;
  setAttachments:Dispatch<SetStateAction<AttachmentInfo[]>>;
  setRefs:Dispatch<SetStateAction<ComposerRef[]>>;
  setFileFailures:Dispatch<SetStateAction<string[]>>;
  pendingUploads:MutableRefObject<number>;
  setUploading:Dispatch<SetStateAction<boolean>>;
};

// 只保存来自本编辑器的投递通道和计数，不长期持有 File、DOM、草稿或请求对象。
const channels=new Map<string,Inbox>();
// 离开窗口时只留失败数，不存文件名、路径或服务端错误。
const missed=new Map<string,number>();
function appendRefs(previous:ComposerRef[],extra:ComposerRef[]){
  const rows=[...previous];
  for(const item of extra){
    if(!rows.some(row=>row.kind===item.kind&&row.value===item.value))rows.push(item);
  }
  return rows;
}

export function useDraftInbox({draftKey,setInput,setAttachments,setRefs,setFileFailures,pendingUploads,setUploading}:State){
  useLayoutEffect(()=>observeRestore(draftKey,({text,attachments,refs})=>{
    if(text)setInput(old=>appendDraft(old,text));
    if(attachments.length)setAttachments(old=>[...old,...attachments]);
    if(refs.length)setRefs(old=>appendRefs(old,refs));
  }),[draftKey,setInput,setAttachments,setRefs]);
  useLayoutEffect(()=>{
    const previous=channels.get(draftKey);
    const mailbox:Inbox=previous?.current()?previous:{pending:0,current:draftOwner(draftKey)};
    channels.set(draftKey,mailbox);
    const receive=(pending:number,batch?:Batch)=>{
      pendingUploads.current=pending;
      setUploading(pending!==0);
      const {uploaded,refs,failures}=batch??{};
      if(uploaded?.length)setAttachments(previous=>[...previous,...uploaded]);
      if(refs?.length)setRefs(previous=>appendRefs(previous,refs));
      if(failures?.length)setFileFailures(previous=>[...previous,...failures]);
    };
    mailbox.receive=receive;
    const failed=missed.get(draftKey);
    missed.delete(draftKey);
    receive(mailbox.pending,failed?{failures:[`上次离开会话时有 ${failed} 项附件未添加，请重新选择。`]}:undefined);
    return ()=>{
      if(mailbox.receive!==receive)return;
      mailbox.receive=undefined;
      if(!mailbox.pending&&channels.get(draftKey)===mailbox)channels.delete(draftKey);
    };
  },[draftKey,setAttachments,setRefs,setFileFailures,pendingUploads,setUploading]);

  return useCallback(()=>{
    const mailbox=channels.get(draftKey);
    if(!mailbox?.receive)return;
    mailbox.receive(++mailbox.pending);
    let done=false;
    return (batch:Batch)=>{
      if(done)return;
      done=true;
      mailbox.pending--;
      if(!mailbox.current()){
        if(channels.get(draftKey)===mailbox)channels.delete(draftKey);
        return;
      }
      if(mailbox.receive){
        mailbox.receive(mailbox.pending,batch);
        return;
      }
      if(!mailbox.pending&&channels.get(draftKey)===mailbox)channels.delete(draftKey);
      // 已切走：仅写回属于发起方、仍存在的草稿。用户已清除的不复活。
      if(draftKey==="new")return;
      const store=useDraftsStore.getState();
      const draft=store.getDraft(draftKey);
      if(!draft)return;
      const {uploaded,refs,failures}=batch;
      if(failures?.length){
        missed.set(draftKey,(missed.get(draftKey)??0)+failures.length);
        if(missed.size>60)missed.delete(missed.keys().next().value!);
      }
      if(uploaded?.length||refs?.length)store.patchDraft(draftKey,{
        ...(uploaded?.length?{attachments:[...(draft.attachments??[]),...uploaded]}:{}),
        ...(refs?.length?{refs:appendRefs(draft.refs??[],refs)}:{}),
      });
    };
  },[draftKey]);
}
