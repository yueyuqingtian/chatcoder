<script setup lang="ts">
import {NButton,NModal} from "naive-ui";
import {statusLabel,type Entry} from "./CordisInventory";
const p=defineProps<{item:Entry&{dir:string;error:string|null;warnings:string[]};canRemove:boolean;removable:boolean;close:()=>void;remove:()=>void}>();
</script>

<template>
  <NModal preset="card" :show="true" :title="p.item.name" style="width:min(530px,94vw)" class="wb-ins-modal"
    @update:show="show=>{if(!show)p.close()}">
    <div class="desk-form">
      <strong>{{ [p.item.version,statusLabel[p.item.status]].filter(Boolean).join(" · ") }}</strong>
      <p v-if="p.item.description">{{ p.item.description }}</p><code>{{ p.item.dir }}</code>
      <p v-if="p.item.hasClient">界面声明：{{ p.item.clientPlatform||"未指定平台" }}。仅使用已审核随包提供的组件。</p>
      <p v-if="p.item.error" role="alert">{{ p.item.error }}</p>
      <p v-for="(line,i) in p.item.warnings" :key="i">{{ line }}</p>
      <div class="desk-tools">
        <NButton v-if="p.canRemove" type="error" secondary :disabled="!p.removable" @click="p.remove">卸载</NButton>
        <NButton @click="p.close">关闭</NButton>
      </div>
    </div>
  </NModal>
</template>
