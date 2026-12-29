<script setup lang="ts">
import {computed,onBeforeUnmount,shallowRef} from "vue";
import {NButton,NModal} from "naive-ui";
import {startUpdates} from "../../adapters/whatsNew";
import ReleaseBrand from "./ReleaseBrand.vue";
import ReleaseNotes from "./ReleaseNotes.vue";

const {host,read,version,dismiss}=startUpdates();
const records=shallowRef(read()),current=shallowRef(version());
onBeforeUnmount(host.subscribe(()=>{records.value=read();current.value=version();}));
const multi=computed(()=>(records.value?.length??0)>1);
const heading=computed(()=>{
  const value=current.value||records.value?.[0]?.version;
  return "已更新到 "+(value?"v"+value:"新版本");
});
function date(raw:string){const value=new Date(raw);return Number.isFinite(value.valueOf())?value.toLocaleDateString():"";}
</script>
<template>
  <NModal :show="!!records?.length" preset="card" class="whatsnew-dialog" :aria-label="heading"
    :style="{width:'min(600px,94vw)',maxHeight:'min(88dvh,840px)'}" @update:show="v=>{if(!v)dismiss();}">
    <template #header>
      <div class="wn-hero">
        <ReleaseBrand :brand="host.brand"/>
        <div class="wn-hero-text">
          <strong class="wn-hero-title">{{heading}}</strong>
          <span class="wn-hero-sub">{{multi?'以下是最近 '+records?.length+' 个版本带来的变化':'以下是这个版本带来的变化'}}</span>
        </div>
      </div>
    </template>
    <div class="wn-body">
      <section v-for="(item,i) in records" :key="item.version+'-'+i" class="wn-rel">
        <div v-if="multi" class="wn-rel-head">
          <strong>{{item.version?'v'+item.version:'更新说明'}}</strong>
          <span v-if="item.date">{{date(item.date)}}</span>
        </div>
        <ReleaseNotes v-if="item.notes.trim()" :host="host" :source="item.notes"/>
        <p v-else>这个版本没有附带更新说明</p>
      </section>
    </div>
    <template #footer><div class="wn-actions"><NButton type="primary" size="small" @click="dismiss">开始使用</NButton></div></template>
  </NModal>
</template>
<style scoped>
:global(.whatsnew-dialog .n-card-content) {min-height:0;min-width:0;overflow:auto;overscroll-behavior:contain}
:global(.whatsnew-dialog .n-card-header__main) {min-width:0}
.wn-hero,.wn-rel-head,.wn-actions {display:flex;align-items:center;gap:14px}
.wn-hero :deep(svg),.wn-hero :deep(.wb-update-logo) {width:44px;height:44px;flex:none}
.wn-hero-text {min-width:0;display:flex;flex-direction:column;gap:3px;overflow-wrap:anywhere}
.wn-hero-title {font-size:17px;font-weight:650;letter-spacing:-.01em;line-height:1.35}
.wn-hero-sub,.wn-rel-head span {font-size:var(--fs-sm);font-weight:400;line-height:1.5;color:var(--text-3)}
.wn-body {overflow-wrap:anywhere;line-height:1.6}
.wn-rel {padding:4px 0 18px}
.wn-rel + .wn-rel {padding-top:18px;border-top:1px solid var(--border-light)}
.wn-rel:last-child {padding-bottom:4px}
.wn-rel-head {align-items:baseline;gap:10px;margin-bottom:12px;flex-wrap:wrap}
.wn-rel-head strong {font-family:var(--font-mono);font-weight:600;font-size:var(--fs-sm)}
.wn-actions {justify-content:flex-end}
</style>
