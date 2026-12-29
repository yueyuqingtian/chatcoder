<script setup lang="ts">
import {computed,ref} from "vue";
import {NCollapseTransition} from "naive-ui";
import type {QuotaCard} from "../../room-roles/Quotas";
import QuotaWindowGrid from "./QuotaWindowGrid.vue";
const {row}=defineProps<{row:QuotaCard}>();
const expanded=ref(false),limit=ref(12);
const rows=computed(()=>row.buckets());
const primary=computed(()=>rows.value.filter(b=>!b.perModel));
const fixed=computed(()=>primary.value.length?primary.value:rows.value.slice(0,2));
const more=computed(()=>rows.value.filter(b=>!fixed.value.includes(b)));
function toggle(){expanded.value=!expanded.value;limit.value=12;}
</script>
<template>
  <small v-if="row.quotaSupported===false">API Key 不提供订阅额度。</small>
  <QuotaWindowGrid v-if="fixed.length" :windows="fixed"/>
  <small v-else-if="row.quotaSupported!==false&&!row.error&&!row.credits">尚未获取额度窗口。</small>
  <div v-if="row.ordinary||row.credits" class="co-quota-credits">
    <span v-if="row.credits">{{row.credits}}</span>
    <span v-if="row.ordinary" :class="{'is-limited':row.ordinary==='常规用量受限'}">{{row.ordinary}}</span>
  </div>
  <div v-if="more.length" class="co-quota-more">
    <button class="btn btn-ghost btn-sm" :aria-expanded="expanded" @click="toggle">{{expanded?'收起明细':'查看 '+more.length+' 项模型与额度池'}}</button>
    <NCollapseTransition :show="expanded">
      <div>
        <QuotaWindowGrid :windows="more.slice(0,limit)" compact/>
        <button v-if="limit<more.length" class="btn btn-outline btn-sm" @click="limit+=12">加载更多（还剩 {{more.length-limit}} 项）</button>
      </div>
    </NCollapseTransition>
  </div>
</template>
