<script setup lang="ts">
import {computed,ref} from "vue";
import {NButton} from "naive-ui";
import {blockPage,type BlockKind,type CommunityDesk} from "../core/community";
const {desk,rows,kind,query,busy}=defineProps<{desk:CommunityDesk;rows:string[];kind:BlockKind;query:string;busy:boolean}>();
const page=ref(1);
const name=computed(()=>kind==="users"?"作者":"条目");
const visible=computed(()=>blockPage(rows,query,page.value));
</script>

<template>
  <div v-if="visible.total" class="mas-blocklist-group">
    <header>
      <strong>按{{ name }}（{{ visible.total }}）</strong>
      <div v-if="visible.pages>1" class="wb-community-actions">
        <NButton size="small" :aria-label="name+'上一页'" :disabled="visible.current===1" @click="page=visible.current-1">上一页</NButton>
        <span role="status">{{ visible.current }} / {{ visible.pages }}</span>
        <NButton size="small" :aria-label="name+'下一页'" :disabled="visible.current===visible.pages" @click="page=visible.current+1">下一页</NButton>
      </div>
    </header>
    <div v-for="key in visible.data" :key="key" class="mas-blocklist-row">
      <span class="mono">{{ key }}</span><NButton size="small" :aria-label="'解除屏蔽：'+key" :disabled="busy" @click="desk.remove(kind,key)">解除</NButton>
    </div>
  </div>
</template>
