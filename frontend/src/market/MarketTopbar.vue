<script setup lang="ts">
import {NInput,NTooltip} from "naive-ui";
import {glyph} from "../design/glyph";
import type {Kind,TopBar} from "./contract";
import MarketChoice from "./MarketChoice.vue";

const {v}=defineProps<{v:TopBar}>();
const titles:Record<Kind,string>={plugin:"安装插件",skill:"导入技能",connector:"添加连接器",microapp:"导入微应用包"};
function escape(e:KeyboardEvent){
  if(!e.isComposing&&e.keyCode!==229&&e.key==="Escape"&&v.query){e.stopPropagation();v.search("");}
}
</script>

<template>
  <div class="mkt-topbar wb-market-topbar">
    <MarketChoice label="拓展类型" :items="v.kinds" :value="v.kind" @select="v.changeKind"/>
    <div class="mkt-topbar-right">
      <NTooltip :delay="400">
        <template #trigger>
          <button type="button" aria-label="刷新市场内容" class="btn btn-ghost btn-sm btn-icon-only mkt-refresh"
            :class="{'is-spinning':v.spinning}" :disabled="v.spinning" @click="v.refresh">
            <component :is="glyph('',15,'M4 3v7h7M4 10a8 8 0 1 1 0 5')"/>
          </button>
        </template>
        刷新市场内容
      </NTooltip>
      <NInput clearable placeholder="搜索拓展" class="mkt-search" :value="v.query"
        :input-props="{'aria-label':'搜索市场',spellcheck:false}" @update:value="v.search" @keydown="escape">
        <template #prefix><component :is="glyph('search',14)"/></template>
      </NInput>
      <button type="button" class="btn btn-ghost btn-md" @click="v.manage">已安装 <component :is="glyph('',13,'M5 19 19 5M7 5h12v12')"/></button>
      <button type="button" class="btn btn-primary btn-md" :disabled="v.packagePending||v.uploading"
        :aria-busy="v.uploading" :aria-label="titles[v.kind]" @click="v.create">
        <component :is="glyph('',14,v.uploading?'M12 3a9 9 0 1 1-9 9':'M12 4v16M4 12h16')"/> {{ titles[v.kind] }}
      </button>
    </div>
  </div>
</template>
