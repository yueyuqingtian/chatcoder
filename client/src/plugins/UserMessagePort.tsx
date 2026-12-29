import { memo,useMemo,useSyncExternalStore } from "react";
import { h } from "vue";
import { installGroup } from "../../../frontend/src/core/plugins";
import { UserMessage,UserImages,type UserMetrics,type UserNote,type UserContent } from "../../../frontend/src/plugins/userMessage";
import { type ComposerRefOut,type AttachmentInfo,resolveFileUrl } from "../api/client";
import { NaiveHost } from "../components/ui/NaiveHost";
import { COLLAPSE_LINES,isLongUserMessage } from "../components/chat/userBubbleClamp";
import { tokenize,tokenDisplayName } from "../utils/tokens";
import { useChatStore } from "../store/chat";
import { openGallery } from "../store/gallery";
import { usePanelStore } from "../store/panel";
import { isBusy,subscribe } from "../perf/bus";
import { glyph } from "./rowGlyph";

const messages=installGroup("workbench.message",{user:UserMessage,images:UserImages});
if(import.meta.hot)import.meta.hot.dispose(messages.dispose);
export const nativeUser=new URLSearchParams(window.location.search).get("legacy")!=="1";

const metrics:UserMetrics={
  rows:COLLAPSE_LINES,busy:isBusy,listen:subscribe,
  paperclip:glyph("paperClip",13,"paperclip"),
  arrow:{d:"M6 9L12 15L18 9",stroke:1.75,size:14,name:"chevron-down"},
};
const noteTypes={
  file:["文件",glyph("fileText",11,"file-text")],
  dir:["文件夹",glyph("folder",11,"folder")],
  session:["会话",glyph("message",11,"message-square")],
  skill:["技能",glyph("highlight",11,"sparkles")],
  mcp:["连接器",glyph("api",11,"plug")],
  plugin:["插件",glyph("codeSandbox",11,"package")],
  microapp:["微应用",glyph("codeSandbox",11,"box")],
  "ui-selection":["已选方案",glyph("appstore",11,"layout-grid")],
} as const;
function note(row:ComposerRefOut):UserNote{
  const kind=Object.hasOwn(noteTypes,row.kind)?row.kind as keyof typeof noteTypes:"file";
  const [title,icon]=noteTypes[kind];
  const label=typeof row.label==="string"&&row.label?row.label:row.value;
  const hint=kind==="session"?label+" · "+(row.project_label||"会话")+" · #"+row.value:title+"："+row.value;
  return {kind,label,hint,icon};
}

type Props={
  text:string;
  identity:string|number;
  session?:number;
  files?:AttachmentInfo[];
  refs?:ComposerRefOut[];
  size?:(value:number)=>string;
};
export const UserPort=memo(function UserPort({text,identity,session,files,refs,size}:Props){
  useSyncExternalStore(messages.subscribe,messages.version);
  const User=messages.get("user")??UserMessage;
  const value=useMemo<UserContent>(()=>({
    id:(session??"prompt")+":"+identity,text,certain:isLongUserMessage(text),
    words:tokenize(text).map(t=>({kind:t.type,text:t.type==="text"?t.text:tokenDisplayName(t)})),
    notes:refs?.map(note)??[],
    files:files?.map(f=>({id:f.file_id,label:f.filename,size:size?.(f.size)??"",open:()=>{
      if(session===undefined||typeof identity!=="number")return;
      usePanelStore.getState().openResource({source:"attachment",session_id:session,
        message_id:identity,file_id:f.file_id},useChatStore.getState().currentSessionId);
    }}))??[],
  }),[text,identity,session,files,refs,size]);
  return <NaiveHost className="turn-user-bubble" data-message-id={identity} data-user-renderer="vue"
    node={h(User,{value,metrics})}/>;
});

export function ImagesPort({images,size}:{images:AttachmentInfo[];size:(value:number)=>string}){
  useSyncExternalStore(messages.subscribe,messages.version);
  const Grid=messages.get("images")??UserImages;
  const source=images.map(item=>({url:resolveFileUrl(item.url),name:item.filename,size:item.size}));
  return <NaiveHost className="msg-image-grid" data-grid-renderer="vue" node={h(Grid,{
    images:images.map((item,index)=>({
      id:item.file_id,label:item.filename,url:source[index].url,size:size(item.size),
      open:()=>openGallery(source,index),
    })),
  })}/>;
}
