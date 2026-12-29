<script setup lang="ts">
import {computed} from "vue";
import {describeDownload} from "../../core/releaseNotes";
import type {UpdateStatus} from "../../core/about";
const props=defineProps<{value:Extract<UpdateStatus,{state:"downloading"}>}>();
const progress=computed(()=>describeDownload(props.value));
</script>
<template>
  <div class="wb-update-progress upd-prog">
    <div role="progressbar" aria-label="更新下载" :aria-valuemin="0" :aria-valuemax="100"
      :aria-valuenow="progress.connecting?undefined:progress.p"
      :class="['upd-prog-track',{'is-indeterminate':progress.connecting,'is-stalled':progress.stalled}]">
      <div class="upd-prog-fill" :style="progress.connecting?undefined:{width:progress.p+'%'}"/>
    </div>
    <div class="upd-prog-meta"><span class="upd-prog-pct">{{progress.connecting?'连接中…':progress.p+'%'}}</span>
      <span class="upd-prog-sub">{{progress.sub}}</span></div>
  </div>
</template>
<style scoped>
.upd-prog-pct {flex:none; white-space:nowrap}
.upd-prog-sub {min-width:0; overflow-wrap:anywhere}
</style>
