<script setup lang="ts">
import {computed} from "vue";
import {NButton,NDropdown,NSpin,NSwitch,NTag,NTooltip} from "naive-ui";
import {glyph} from "../design/glyph";
import type {Listing} from "./contract";
import MarketMark from "./MarketMark.vue";

const {v,index,total}=defineProps<{v:Listing;index:number;total:number}>();
const options=computed(()=>[{key:"view",label:"查看详情"},...(v.remove?[{key:"remove",label:v.removeText,disabled:v.locked}]:[])]);
function action(key:string){
  if(key==="view")v.view();
  else if(key==="remove"&&!v.locked)v.remove?.();
}
</script>

<template>
  <article class="mkt-card" :class="{'is-installed':v.installed}" role="listitem"
    :aria-posinset="index+1" :aria-setsize="total" :style="{'--i':index<12?index:0}">
    <div class="mkt-card-head">
      <MarketMark :v="v" :size="40"/>
      <span class="mkt-card-title">
        <NTooltip :delay="480" style="max-width:min(450px,84vw);overflow-wrap:anywhere">
          <template #trigger>
            <button type="button" class="mkt-card-name wb-market-detail" :data-at="index"
              :aria-label="'查看详情 · '+v.title" @click="v.view">{{ v.title }}</button>
          </template>
          {{ v.title }}
        </NTooltip>
        <span v-if="v.author" class="mkt-card-author">{{ v.author }}</span>
      </span>
    </div>
    <p class="mkt-card-desc">{{ v.description }}</p>
    <div class="mkt-card-foot">
      <span class="mkt-card-tags">
        <NTag v-if="v.category" size="small" :bordered="false">{{ v.category }}</NTag>
        <NTag v-if="v.featured" size="small" type="warning" :bordered="false">精选</NTag>
      </span>
      <span class="mkt-card-ops">
        <NButton v-if="v.resolveConflict" size="tiny" secondary @click="v.resolveConflict">核对已安装</NButton>
        <NButton v-else-if="!v.installed||v.recent" size="tiny" :type="v.recent?'success':'default'"
          :disabled="v.recent||v.locked" :aria-label="v.recent?v.title+' 已安装':'安装 '+v.title" @click="v.install">
          <NSpin v-if="v.busy&&!v.recent" :size="12"/>
          <component v-else :is="glyph(v.recent?'check':'',13,'M4 12h16M12 4v16')"/>
          {{ v.recent?"已安装":v.busy?"安装中":"安装" }}
        </NButton>
        <template v-else>
          <NDropdown trigger="click" placement="bottom-end" :options="options" @select="action">
            <NButton size="tiny" circle quaternary aria-haspopup="menu" :aria-label="'更多操作 · '+v.title">
              <component :is="glyph('',16,'M4 12h.2m7.7 0h.2m7.7 0h.2')"/>
            </NButton>
          </NDropdown>
          <NSwitch v-if="v.toggle" size="small" :aria-label="v.title+' 启用状态'" :value="v.enabled"
            :loading="v.busy" :disabled="v.locked" :aria-disabled="v.locked" :aria-busy="v.busy" @update:value="v.toggle()"/>
        </template>
      </span>
    </div>
  </article>
</template>
