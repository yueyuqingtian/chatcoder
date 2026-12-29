<script setup lang="ts">
import {computed} from "vue";
import {GLYPHS,type GlyphKey} from "../../../client/src/components/iconkit/glyphs";
import {COLLAPSE_LINES,isLongUserMessage} from "../../../client/src/components/chat/userBubbleClamp";
import {tokenize,tokenDisplayName} from "../../../client/src/utils/tokens";
import {UserMessage,type UserMetrics,type UserContent} from "../plugins/userMessage";
import {motion} from "../core-plugins/motion";
const p=defineProps<{identity:string;text:string;reveal?:boolean;historyFiles?:{name:string;bytes:number|null}[];notes?:{kind:string;label:string;hint:string;open?:()=>void}[]}>();
const metrics:UserMetrics={
  rows:COLLAPSE_LINES,busy:motion.isActive,listen:motion.subscribe,
  paperclip:{name:"paperclip",d:GLYPHS.paperClip,size:13,stroke:2.12},
  arrow:{name:"chevron-down",d:"M6 9L12 15L18 9",size:14,stroke:1.75},
};
const types:Record<string,GlyphKey>={file:"fileText",dir:"folder",session:"message",skill:"highlight",mcp:"api",plugin:"codeSandbox",microapp:"codeSandbox","ui-selection":"appstore"};
const value=computed<UserContent>(()=>({
  id:p.identity,text:p.text,certain:isLongUserMessage(p.text),files:(p.historyFiles??[]).map((f,i)=>({id:String(i),label:f.name,size:f.bytes==null?"":f.bytes+"B"})),
  words:tokenize(p.text).map(t=>({kind:t.type,text:t.type==="text"?t.text:tokenDisplayName(t)})),
  notes:(p.notes??[]).map(note=>({...note,icon:{name:note.kind,size:11,stroke:2.2,
    d:GLYPHS[Object.hasOwn(types,note.kind)?types[note.kind]:"fileText"]}})),
}));
</script>
<template>
  <div class="turn-user-bubble" dir="auto"><UserMessage :value="value" :metrics="metrics" :reveal="reveal"/></div>
</template>
