<script setup lang="ts">
import {computed,onBeforeUnmount,onMounted,ref,watch} from "vue";
import {NButton,NModal,NTag} from "naive-ui";
import {glyph} from "../design/glyph";
import type {Detail} from "./contract";
import MarketMark from "./MarketMark.vue";

const {v}=defineProps<{v:Detail}>();
const element=ref<HTMLElement>(),overflow=ref(false);
let observer:ResizeObserver|undefined;
function measure(){
  const node=element.value;
  overflow.value=!!node&&node.scrollHeight>node.clientHeight+1;
}
onMounted(()=>{observer=new ResizeObserver(measure);if(element.value)observer.observe(element.value);measure();});
watch(()=>v.title,measure,{flush:"post"});
onBeforeUnmount(()=>observer?.disconnect());
const tagline=computed(()=>[v.category,v.author,v.downloads?v.downloads.toLocaleString("zh-CN")+" 次获取":""].filter(Boolean).join(" · "));
const facts=computed(()=>[
  {label:"类型",value:v.label},{label:"分类",value:v.category||"未分类"},{label:"来源",value:v.source},
  {label:"贡献技能",value:v.skills.join("、")},{label:"本机目录",value:v.path,mono:true},
].filter(row=>row.value));
</script>

<template>
  <NModal :show="true" preset="card" class="wb-market-modal" style="width:min(640px,94vw)"
    :aria-label="v.title" @update:show="open=>{if(!open)v.close()}">
    <template #header>
      <div class="market-detail-title">
        <MarketMark :v="v" :size="30"/>
        <span ref="element" class="wb-market-heading" :tabindex="overflow?0:undefined"
          :role="overflow?'region':undefined" :aria-label="overflow?'完整名称':undefined">{{ v.title }}</span>
        <span v-if="v.version" class="market-detail-ver">v{{ v.version }}</span>
      </div>
    </template>
    <div class="market-detail">
      <p v-if="tagline" class="wb-market-sub">{{ tagline }}</p>
      <p class="market-detail-desc">{{ v.description }}</p>
      <div v-if="v.tags.length" class="market-detail-tags"><NTag v-for="tag in v.tags" :key="tag" size="small">{{ tag }}</NTag></div>
      <div v-if="v.resolveConflict" class="market-detail-note" role="status">对应多个本机条目。请到「已安装」核对名称和来源，再操作。</div>
      <div v-if="v.guidance" class="market-detail-note">安装后可在「设置 → 扩展管理」中启停或卸载。{{ v.connector?"连接器默认不启用，需手动开启后生效。":"" }}</div>
      <NButton v-if="v.external" text type="primary" @click="v.external">
        在浏览器中查看该市场 <component :is="glyph('',13,'M4 20 19 5M7 5h12v12')"/>
      </NButton>
      <div class="market-detail-facts">
        <div v-for="fact in facts" :key="fact.label" class="market-fact">
          <span class="market-fact-k">{{ fact.label }}</span><span class="market-fact-v" :class="{mono:fact.mono}">{{ fact.value }}</span>
        </div>
      </div>
    </div>
    <template #footer>
      <div class="wb-market-actions">
        <template v-if="v.resolveConflict">
          <NButton size="small" @click="v.close">取消</NButton>
          <NButton size="small" type="primary" @click="v.resolveConflict">核对已安装</NButton>
        </template>
        <template v-else-if="v.installed">
          <NButton v-if="v.remove" size="small" type="error" secondary :disabled="v.locked" @click="v.remove">{{ v.removeText }}</NButton>
          <NButton v-if="v.toggle" size="small" :disabled="v.locked" @click="v.toggle">{{ v.enabled?"停用":"启用" }}</NButton>
          <NButton size="small" type="primary" @click="v.manage">前往管理</NButton>
        </template>
        <template v-else>
          <NButton size="small" @click="v.close">取消</NButton>
          <NButton size="small" type="primary" :disabled="v.locked" :loading="v.busy" :aria-busy="v.busy" @click="v.install">
            {{ v.busy?"安装中…":"安装到本机" }}
          </NButton>
        </template>
      </div>
    </template>
  </NModal>
</template>
