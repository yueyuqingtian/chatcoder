<script setup lang="ts">
import {computed,ref,watch,type Component} from "vue";
import {NSwitch} from "naive-ui";
import {DSH_RELEASE,DISPLAY_SLOT} from "../core/dsh";
import {WebKernel} from "../core/slots";
import {displayModules} from "./display";
import DisplayRow from "./DisplayRow.vue";
const pref="chatcoder.display-card.v1";
const kernel=new WebKernel({});
const active=ref(true),failed=ref(false);
try{active.value=localStorage.getItem(pref)!=="off";}catch{}
watch(active,(enabled,_,cleanup)=>{
  failed.value=false;
  if(enabled)try{cleanup(kernel.boot(displayModules()));}catch{failed.value=true;}
},{immediate:true,flush:"sync"});
function toggle(value:boolean){active.value=value;try{localStorage.setItem(pref,value?"on":"off");}catch{}}

const items=computed(()=>{
  const root=active.value&&!failed.value&&kernel.slots.resolve("root")[0];
  return root?kernel.slots.resolveChild(root,DISPLAY_SLOT):[];
});
</script>
<template>
  <section class="ui-section">
    <DisplayRow label="显示检查卡片" :detail="failed?'卡片加载失败，请重新启用。':'由本地扩展提供，仅在点击检查时读取窗口信息。'">
      <NSwitch :value="active" aria-label="显示检查卡片" @update:value="v=>toggle(!!v)"/>
    </DisplayRow>
    <div v-if="items.length" :data-slot="DISPLAY_SLOT" :data-dsh-release="DSH_RELEASE">
      <div v-for="item in items" :key="item.id" :data-slot-item="item.id" :data-slot-id="item.id" :data-plugin="item.owner">
        <component :is="item.component as Component"/>
      </div>
    </div>
  </section>
</template>
