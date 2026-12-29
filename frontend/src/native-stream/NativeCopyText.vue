<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from "vue";
import { NTooltip } from "naive-ui";
import { iconGlyph } from "../design/glyph";
import { writeClipboardText } from "../core/clipboard";
const props=defineProps<{text:string;en?:boolean}>();
const result=ref<"ready"|"done"|"failed">("ready");
let timer:number|undefined, version=0;
async function copy() {
  const current=++version;
  const ok=await writeClipboardText(props.text);
  if(current!==version)return;
  result.value=ok?"done":"failed";
  window.clearTimeout(timer); timer=window.setTimeout(()=>{result.value="ready";},1500);
}
onBeforeUnmount(()=>{version++; window.clearTimeout(timer);});
const label=computed(()=>result.value==="done"?(props.en?"Copied":"已复制"):
  result.value==="failed"?(props.en?"Copy failed":"复制失败"):(props.en?"Copy":"复制"));
const CopyGlyph=()=>iconGlyph(result.value==="done"?"check":"copy",15);
</script>
<template>
  <NTooltip><template #trigger><button type="button" class="btn btn-ghost btn-xs btn-icon-only msg-action" :class="{active:result==='done'}" :aria-label="label" :data-tip="label" @click="copy">
    <CopyGlyph/>
  </button></template>{{label}}</NTooltip>
  <small v-if="result==='failed'" role="alert">{{label}}</small>
</template>
