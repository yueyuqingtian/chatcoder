<script setup lang="ts">
import {computed,ref} from "vue";
import {NButton,NSwitch,NTag} from "naive-ui";
import {glyph} from "../design/glyph";
import {iconURL,type InventoryActions,type Row} from "../core/inventory";

const {row,label,host,busy}=defineProps<{row:Row;label:string;host:InventoryActions;busy:boolean}>();
const failed=ref("");
const icon=computed(()=>iconURL(row.iconUrl));
const kinds={plugin:"插件",skill:"技能",connector:"连接器",microapp:"微应用"};
const kindIcons={plugin:"extensions",skill:"skills",connector:"connector",microapp:"microapp"};
</script>

<template>
  <li :data-entry="row.key" :data-on="row.kind==='microapp'||row.enabled" class="wb-installed-record">
    <button type="button" class="wb-installed-item" @click="host.open(row)">
      <span class="wb-installed-icon" :data-kind="row.kind" aria-hidden="true">
        <img v-if="icon&&failed!==icon" :key="icon" :src="icon" alt="" loading="lazy" referrerpolicy="no-referrer" @error="failed=icon"/>
        <component v-else :is="glyph(kindIcons[row.kind],20)"/>
      </span>
      <span class="wb-installed-caption">
        <span class="wb-installed-title">
          <strong>{{ row.displayName }}</strong><small class="sb-badge accent">{{ kinds[row.kind] }}</small><small class="sb-badge">{{ label }}</small>
        </span>
        <span>{{ row.description||"暂无说明" }}</span>
      </span>
    </button>
    <div class="wb-setting-actions">
      <NButton v-if="row.kind==='connector'&&row.name==='database'" size="small" :disabled="busy" @click="host.configure(row)">配置</NButton>
      <NButton v-if="row.external&&row.running" size="small" :disabled="busy" @click="host.stop(row)">停止进程</NButton>
      <NButton size="small" @click="host.open(row)">详情</NButton>
      <NButton v-if="!row.external&&row.source!=='builtin'" size="small" :disabled="busy" @click="host.remove(row)">移除</NButton>
      <NSwitch v-if="row.kind!=='microapp'" :aria-label="row.displayName+' 启用状态'" :value="row.enabled"
        :disabled="busy" :aria-disabled="busy?'true':undefined" @update:value="()=>{if(!busy)host.toggle(row)}"/>
      <NTag v-else size="small" :bordered="false">已安装</NTag>
    </div>
  </li>
</template>

<style scoped>
.wb-installed-record {padding-inline:var(--sp-2)}
.wb-installed-title {display:flex;align-items:center;min-width:0;column-gap:var(--sp-2);row-gap:var(--sp-1);flex-wrap:wrap}
.wb-installed-title strong {min-width:0}
.wb-installed-title .sb-badge {white-space:normal}
.wb-installed-caption>.wb-installed-title {display:flex;overflow:visible}
</style>
