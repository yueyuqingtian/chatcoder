<script setup lang="ts">
import {computed,ref,watch} from "vue";
import {NInput,NPagination} from "naive-ui";
import type {Tool} from "./contract";
const {items}=defineProps<{items:Tool[]}>();
const page=ref(1),query=ref(""),size=12;
const matched=computed(()=>{
  const term=query.value.trim().toLocaleLowerCase();
  return term?items.filter(x=>x.name.toLocaleLowerCase().includes(term)||x.description.toLocaleLowerCase().includes(term)):items;
});
const rows=computed(()=>matched.value.slice((page.value-1)*size,page.value*size));
watch([()=>items,query],()=>{page.value=1;});
</script>

<template>
  <section class="wb-ins-catalog" aria-label="工具清单">
    <div class="wb-ins-line">
      <strong>缓存工具 · {{ items.length }}</strong>
      <NInput v-if="items.length>size" v-model:value="query" size="small" clearable placeholder="筛选工具" :input-props="{'aria-label':'筛选工具'}"/>
    </div>
    <p v-if="!items.length">尚未缓存工具清单。</p>
    <p v-else-if="!rows.length" role="status">没有匹配的工具。</p>
    <ul v-else><li v-for="(row,i) in rows" :key="row.name+i"><code>{{ row.name }}</code><span>{{ row.description||"暂无说明" }}</span></li></ul>
    <NPagination v-if="matched.length>size" v-model:page="page" size="small" :page-size="size" :item-count="matched.length" :page-slot="5"/>
    <small>实际可用工具由权限模式决定，查看清单不会发起连接。</small>
  </section>
</template>
