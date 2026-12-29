<script setup lang="ts">
import type {Bucket} from "../../room-roles/Quotas";
defineProps<{windows:Bucket[];compact?:boolean}>();
</script>
<template>
  <div class="co-quota-grid" :class="{'is-detail':compact}">
    <div v-for="b in windows" :key="b.id" class="co-quota-window" :data-tone="b.tone">
      <div><span>{{b.label}} · 剩余</span><strong>{{b.pct==null?"暂无":b.pct+"%"}}</strong></div>
      <div v-if="b.pct!=null" class="co-quota-bar" role="meter" :aria-label="b.label+'剩余'" :aria-valuenow="b.pct" aria-valuemin="0" aria-valuemax="100"><span :style="{width:b.pct+'%'}"/></div>
      <small v-if="b.reset">{{b.reset}}</small>
    </div>
  </div>
</template>
