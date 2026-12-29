<script setup lang="ts">
import type {ChildLine} from "./childHistorySurface";
import {HistoryArticle,rich} from "../../native-stream/markdownTree";
defineProps<{line:ChildLine;en:boolean}>();
</script>
<template>
  <div  class="turn-item turn-item-text"><div class="turn-agent-text"><div class="md-body ntr-markup" data-child-article>
    <HistoryArticle v-if="line.text.length<=240000 && rich.test(line.text)" :source="line.text" :en="en"/><p v-else class="ntr-plain">{{line.text}}</p>
  </div></div></div>
</template>
<style scoped>
.turn-agent-text{font-size:var(--fs-md,13px);line-height:var(--chat-line-height,2.2);white-space:pre-wrap;overflow-wrap:anywhere}
</style>
