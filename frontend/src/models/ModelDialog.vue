<script setup lang="ts">
import {NButton,NModal} from "naive-ui";
defineProps<{title:string;close:()=>void;save:()=>void;label:string;busy:boolean;disabled:boolean;note?:string;error:string}>();
</script>
<template>
  <NModal show preset="card" :title="title" class="wb-model-dialog" style="width:min(590px,94vw)"
    :closable="!busy" :mask-closable="!busy" :close-on-esc="!busy" auto-focus @update:show="v=>{if(!v&&!busy)close()}">
    <div class="wb-model-form"><slot/></div>
    <template #footer>
      <div class="wb-model-dialog-foot">
        <div v-if="error" role="alert">{{error}}</div><small v-else-if="note" role="status">{{note}}</small>
        <div class="wb-model-dialog-actions">
          <NButton size="small" :disabled="busy" @click="close">取消</NButton>
          <NButton size="small" type="primary" :loading="busy" :disabled="busy||disabled" @click="save">{{label}}</NButton>
        </div>
      </div>
    </template>
  </NModal>
</template>
