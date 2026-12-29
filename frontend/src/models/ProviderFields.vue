<script setup lang="ts">
import {NInput} from "naive-ui";
import FormatField from "./FormatField.vue";
defineProps<{name:string;format:string;options:{value:string;label:string}[];rename:(value:string)=>void;changeFormat:(value:string)=>void}>();
</script>
<template>
  <div class="wb-model-provider-fields">
    <div class="settings-modal-form-row">
      <label>供应商名称</label>
      <NInput :value="name" placeholder="如 Ta+3 牛码" :input-props="{'aria-label':'供应商名称'}" @update:value="rename"/>
    </div>
    <div class="settings-modal-form-row">
      <label>API 格式</label>
      <FormatField :value="format" :options="options" :change="changeFormat"/>
    </div>
  </div>
</template>
