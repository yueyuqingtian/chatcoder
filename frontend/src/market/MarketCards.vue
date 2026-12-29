<script setup lang="ts">
import DadaEmpty from "../design/DadaEmpty.vue";
import {computed} from "vue";
import {NButton} from "naive-ui";
import type {Shelf} from "./contract";
import CardWindow from "./CardWindow.vue";
import MarketCard from "./MarketCard.vue";

const {v}=defineProps<{v:Shelf}>();
const groups=computed(()=>v.sections.filter(row=>row.count));
</script>

<template>
  <div v-if="v.loading&&!groups.length" class="mkt-grid" aria-busy="true" aria-label="正在加载">
    <div v-for="i in 6" :key="i" class="mkt-card is-skeleton" :style="{'--i':i-1}" aria-hidden="true">
      <div class="mkt-card-head"><span class="mkt-sk mkt-sk-ic"/>
        <span class="mkt-card-title"><span class="mkt-sk mkt-sk-line" style="width:55%"/>
          <span class="mkt-sk mkt-sk-line" style="width:34%"/></span>
      </div>
      <span class="mkt-sk mkt-sk-line" style="width:90%"/><span class="mkt-sk mkt-sk-line" style="width:70%"/>
      <div class="mkt-card-foot"><span class="mkt-sk mkt-sk-pill"/><span class="mkt-sk mkt-sk-btn"/></div>
    </div>
  </div>
  <DadaEmpty v-if="v.error" mood="oops" heading="未能更新市场内容" role="alert">
    <NButton size="small" @click="v.retry">重试</NButton>
  </DadaEmpty>
  <DadaEmpty v-else-if="!groups.length&&!v.loading" mood="think" :heading="'没有匹配「'+(v.query||'当前筛选')+'」的'+v.label" />
  <section v-for="group in groups" :key="group.key" class="market-section">
    <div v-if="group.label" class="market-group-title">{{ group.label }}</div>
    <CardWindow :label="group.label" :count="group.count" :loading="v.loading" :get-key="group.keyFor??(i=>group.get(i).id)">
      <template #default="{index}"><MarketCard :v="group.get(index)" :index="index" :total="group.count"/></template>
    </CardWindow>
  </section>
  <div v-if="!v.error&&!v.loading&&(v.more||v.pending||v.have>0)" class="market-more" role="status">
    <template v-if="v.pending">正在加载更多…</template>
    <template v-else-if="v.more">
      已加载 {{ v.have }} / {{ v.total.toLocaleString("zh-CN") }}
      <NButton text type="primary" @click="v.next">加载下一页</NButton>
    </template>
    <template v-else>已到底部（共 {{ v.total.toLocaleString("zh-CN") }} 条）</template>
  </div>
</template>
