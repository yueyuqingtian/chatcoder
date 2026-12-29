<script setup lang="ts" generic="T extends string">
import {computed} from "vue";
import type {Choice} from "./contract";
import GeneralChoice from "../features/settings/GeneralChoice.vue";

const p=defineProps<{label:string;items:readonly Choice<T>[];value:T}>();
const emit=defineEmits<{select:[key:T]}>();
const values=computed(()=>p.items.map(item=>[item.key,item.label] as const));
const counts=computed(()=>Object.fromEntries(p.items.filter(item=>item.count!=null).map(item=>[item.key,item.count])) as Partial<Record<T,number>>);
</script>

<template>
  <GeneralChoice :label="label" :current="value" :values="values" :counts="counts"
    :size="label==='排序'?'sm':'md'" @change="key=>emit('select',key)"/>
</template>
