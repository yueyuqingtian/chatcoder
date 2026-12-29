<script setup lang="ts">
import {computed,ref,watch} from "vue";
import {NCollapseTransition} from "naive-ui";
import {countReleaseItems} from "../../core/releaseNotes";
import type {AboutHost,ReleaseNote} from "../../core/about";

import Glyph from "../../design/atoms/Glyph.vue";
import ReleaseNotes from "./ReleaseNotes.vue";

const props=defineProps<{host:AboutHost;records:ReleaseNote[];version:string;source:string;refreshing:boolean}>();
defineEmits<{refresh:[]}>();
const count=ref(5),open=ref(new Set<string>());
const keyFor=(item:ReleaseNote,i:number)=>item.version+"-"+i;
let first=true;
watch(()=>props.records,records=>{
  if(first&&records[0]){open.value.add(keyFor(records[0],0));first=false;}
},{immediate:true});
// 更新进度高频变化时列表与日期不重算；读回新内容后再按新快照生成。
const visible=computed(()=>props.records.slice(0,count.value).map((item,i)=>{
  const n=countReleaseItems(item.notes);
  const meta=[item.date&&new Date(item.date).toLocaleDateString(),n>0&&n+" 项"].filter(Boolean).join(" · ");
  return {item,key:keyFor(item,i),meta};
}));
function toggle(key:string){if(!open.value.delete(key))open.value.add(key);}
</script>
<template>
  <section class="ui-section about-history-card">
    <div class="ui-section-head">
      <div class="ui-section-head-text">
        <h2 class="ui-section-title">更新历史</h2>
        <div class="ui-section-desc">{{source==='local'?'离线模式，显示本地更新日志':source==='none'?'暂时无法获取更新历史':records.length?'共 '+records.length+' 个版本':''}}</div>
      </div>
    </div>
    <div class="ui-card is-flush"><div class="about-history">
      <div v-if="!records.length" class="about-history-empty">暂无更新历史
        <button v-if="source==='none'" type="button" class="btn btn-ghost btn-sm" :disabled="refreshing" @click="$emit('refresh')">重试</button>
      </div>
      <article v-for="{item,key,meta} in visible" :key="key" class="about-rel" :class="{open:open.has(key)}">
        <button class="btn btn-ghost btn-sm about-rel-head" type="button" :aria-expanded="open.has(key)" @click="toggle(key)">
          <span class="about-rel-ver">{{item.version?'v'+item.version:item.name||'更新日志'}}</span>
          <span class="about-rel-cur" v-if="version&&item.version===version">当前</span>
          <span class="about-rel-meta">{{meta}}</span>
          <span class="about-rel-caret" :class="{open:open.has(key)}"><Glyph path="m6 9 6 6 6-6" :size="14"/></span>
        </button>
        <NCollapseTransition :show="open.has(key)"><div class="about-rel-body"><ReleaseNotes :host="host" :source="item.notes"/></div></NCollapseTransition>
      </article>
      <button v-if="records.length>count" type="button" class="btn btn-ghost btn-sm about-history-more" @click="count+=10">显示更早的版本（{{records.length-count}}）</button>
    </div></div>
  </section>
</template>
