<script setup lang="ts">
import {computed,ref,type VNodeChild} from "vue";
import {NModal} from "naive-ui";
import {TableActions,TableView} from "../plugins/table";
import type {Grid} from "../core/table";
import Glyph from "../design/atoms/Glyph.vue";
import {GLYPHS} from "../../../client/src/components/iconkit/glyphs";
import {downloadCsv} from "../../../client/src/components/ui/tableFile";
type Node={type:string;children?:Node[];value?:string;url?:string;alt?:string;align?:Grid["align"]};
const p=defineProps<{node:Node;draw:(n:Node)=>VNodeChild;displayOnly?:boolean}>();
const visible=ref(false);
const icon=(name:string,d:string)=>({name,d,size:14,stroke:2});
const icons={copy:icon("copy",GLYPHS.copy),ok:icon("check",GLYPHS.check),
  expand:icon("expand",GLYPHS.expandAlt),download:icon("download",GLYPHS.download)};
function text(n:Node,md:boolean):string{
  const body=n.value??n.alt??n.children?.map(c=>text(c,md)).join("")??"";
  if(!md)return body;
  const wrap=({inlineCode:"`",strong:"**",emphasis:"*",delete:"~~"} as Record<string,string>)[n.type];
  if(wrap)return wrap+body+wrap;
  if(n.type==="link"&&/^https?:|^mailto:/i.test(n.url??""))return "["+body+"]("+n.url+")";
  return body;
}
function grid(md:boolean):Grid{
  const width=p.node.children?.[0]?.children?.length??0;
  const rows=(p.node.children??[]).map(row=>Array.from({length:width},(_,i)=>{
    const n=row.children?.[i];
    return n?text(n,md):"";
  }));
  return {head:rows[0]??[],body:rows.slice(1),align:p.node.align??Array(width).fill(null)};
}
const data=computed(()=>grid(false));
const copy=()=>grid(true);
function cell(row:number,col:number){
  return p.node.children?.[row]?.children?.[col]?.children?.map(p.draw)??[];
}
function expand(){visible.value=true;}
</script>
<template>
  <div class="md-table-block">
    <div class="md-table-card">
      <div class="md-table-head">
        <span class="md-table-meta"><Glyph path="M3 4h18v16H3zM3 9h18M9 4v16M15 4v16" :size="14"/>表格
          <span class="md-table-dim">· {{data.body.length}} 行 × {{data.head.length}} 列</span></span>
        <TableActions v-if="!displayOnly" :data="data" :icons="icons" :markdown="copy" :download="downloadCsv" :expand="expand"/>
      </div>
      <TableView :data="data" :cell="cell"/>
    </div>
    <NModal v-if="!displayOnly" v-model:show="visible" preset="card" class="md-table-dialog" style="width:min(1100px,94vw);border-radius:var(--r-pop)" :mask-closable="true" :close-on-esc="true">
      <template #header>表格预览</template>
      <template #header-extra><TableActions :data="data" :icons="icons" :markdown="copy" :download="downloadCsv"/></template>
      <div class="md-table-modal md-body"><div class="md-table-card"><TableView large :data="data" :cell="cell"/></div></div>
    </NModal>
  </div>
</template>
