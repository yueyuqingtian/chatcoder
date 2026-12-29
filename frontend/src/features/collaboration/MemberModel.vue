<script setup lang="ts">
import {onBeforeUnmount,onMounted,ref} from "vue";
import {NPopover,NSelect} from "naive-ui";
import {names,effortLabel,type Room,type Member} from "../../../../client/src/components/collaboration/model";
import type {RoomsVM} from "../../native-desk/rooms";
import Glyph from "../../design/atoms/Glyph.vue";
defineProps<{vm:RoomsVM;room:Room;m:Member}>();
const shown=ref(false);
function close(e:KeyboardEvent){
  if(e.key==="Escape"&&shown.value&&!e.defaultPrevented){shown.value=false;e.preventDefault();}
}
onMounted(()=>document.addEventListener("keydown",close,true));
onBeforeUnmount(()=>document.removeEventListener("keydown",close,true));
</script>
<template>
  <div class="co-ms-anchor">
    <NPopover trigger="click" :show="shown" placement="bottom-start" @update:show="v=>{shown=v;if(v&&!vm.sourceFor(m))void vm.scan(true)}">
      <template #trigger><button class="btn btn-ghost btn-sm co-ms-trigger" type="button" :disabled="vm.busy.value||room.running||!!vm.current.value">
        <span class="co-clip co-ms-name">{{m.name||m.model}}</span><small class="co-ms-effort">{{effortLabel(m.effort)}}</small><Glyph path="m6 9 6 6 6-6" :size="12"/>
      </button></template>
      <div class="co-picker">
        <NSelect v-if="vm.sourceFor(m)?.models.length" :value="m.model" :aria-label="names[m.agent]+' 模型'"
          :options="vm.sourceFor(m)?.models.map(v=>({label:v.name,value:v.id}))" @update:value="v=>vm.changeModel(room,m,v)"/>
        <small v-else>{{vm.scanning.value?"正在读取模型…":"当前成员没有可切换的模型"}}</small>
        <NSelect v-if="vm.sourceFor(m)?.models.find(v=>v.id===m.model)?.efforts?.length" :value="m.effort"
          :aria-label="names[m.agent]+' 思考深度'" :options="vm.sourceFor(m)?.models.find(v=>v.id===m.model)?.efforts.map(v=>({label:effortLabel(v),value:v}))"
          @update:value="v=>vm.changeModel(room,m,m.model,v)"/>
      </div>
    </NPopover>
  </div>
</template>
