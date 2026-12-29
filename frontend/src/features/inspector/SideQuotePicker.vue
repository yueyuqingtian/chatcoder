<script setup lang="ts">
import {computed,ref,watch} from "vue";
import {NButton,NCheckbox,NPagination} from "naive-ui";
import type {SideData,SideOps} from "../../panels/Side";
import SideAction from "./SideAction.vue";
const p=defineProps<{data:SideData;ops:SideOps}>(),page=ref(1),size=20,start=computed(()=>(page.value-1)*size);
function attach(el:unknown){p.ops.picker(el instanceof HTMLDivElement?el:null);}
watch(()=>p.data.total,count=>{page.value=Math.max(1,Math.min(page.value,Math.ceil(count/size)));});
</script>
<template><div :ref="attach" class="sd-picker wb-side-picker" role="dialog" aria-label="引用主对话上下文">
  <div class="sd-picker-head"><div class="sd-picker-title">引用主对话上下文<span class="sd-picker-sub">随下一条提问发送一次，之后自动移除。</span></div>
    <SideAction label="收起引用选择器" hint="收起" path="M5 5l14 14M5 19 19 5" @activate="ops.close"/></div><slot/>
  <template v-if="data.total"><NPagination v-if="data.total>size" v-model:page="page" size="small" :item-count="data.total" :page-size="size" :page-slot="5"/>
    <div :key="page" class="sd-picker-list"><NCheckbox v-for="(c,i) in data.choices(start,size)" :key="c.key" class="sd-pick" :class="{'is-checked':data.picked.has(c.key)}" :checked="data.picked.has(c.key)" :aria-label="'引用第 '+(start+i+1)+' 轮'" @update:checked="()=>ops.pick(c.key)">
      <span class="sd-pick-index">{{start+i+1}}</span><span class="sd-pick-main"><span class="sd-pick-q">{{c.question}}</span><span class="sd-pick-a">{{c.answer||"（这一轮没有文字回答）"}}</span></span></NCheckbox></div>
    <div class="sd-picker-foot"><div class="sd-picker-left"><NButton size="tiny" quaternary @click="ops.selectAll">{{data.all?"取消全选":"全选"}}</NButton><span class="sd-picker-count" role="status">已选 {{data.picked.size}} 轮</span></div>
      <div class="sd-picker-btns"><NButton size="small" @click="ops.cancel">取消</NButton><NButton size="small" type="primary" :disabled="!data.picked.size" @click="ops.apply">引用到提问</NButton></div></div>
  </template><div v-else class="sd-picker-empty">主对话还没有可引用的轮次。</div>
</div></template>
