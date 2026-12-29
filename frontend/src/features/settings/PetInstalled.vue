<script setup lang="ts">
import DadaEmpty from "../../design/DadaEmpty.vue";
import {computed,ref,watch} from "vue";
import {NButton,NInput,NPagination} from "naive-ui";
import type {PetsState} from "../../../../client/src/store/pets.vanilla";
import type {InstalledPet} from "../../../../client/src/pet/petApi";
import {petSize} from "../../core/pets";
import {PetPreview} from "../../plugins/petPreview";
import PetRow from "./PetRow.vue";
const props=defineProps<{state:PetsState;blocked:boolean}>();
const emit=defineEmits<{choose:[record:InstalledPet];remove:[record:InstalledPet];importLocal:[]}>();
const pageSize=24,page=ref(1),query=ref("");
// 本机筛选不借用图库搜索，也不向外传递本机标识。
const filtered=computed(()=>{
  const q=query.value.trim().toLowerCase(),list=props.state.installed;
  return q?list.filter(item=>[item.slug,item.displayName].some(value=>value?.toLowerCase().includes(q))):list;
});
const note=computed(()=>props.state.installed.some(item=>item.broken)?"图集损坏时请先移除，再重新安装。":
  query.value?"找到 "+filtered.value.length+" 只":"选择一只作为当前桌宠。");
const rows=computed(()=>filtered.value.slice((page.value-1)*pageSize,page.value*pageSize).map(item=>({
  item,active:props.state.pref?.slug===item.slug,
  note:[item.slug,item.rows===11?"v2 图集":"标准图集",petSize(item.bytes),item.broken?"资源损坏":""].filter(Boolean).join(" · "),
  preview:item.slug.startsWith("local-")?"":"https://assets.petdex.dev/pets/"+encodeURIComponent(item.slug)+"/preview.webp",
})));
watch(()=>filtered.value.length,n=>{page.value=Math.min(page.value,Math.max(1,Math.ceil(n/pageSize)));});
function search(text:string){query.value=text;page.value=1;}
</script>
<template>
  <section class="pet-installed">
    <PetRow :label="'已安装（'+state.installed.length+'）'" :note="note">
      <NInput v-if="state.installed.length>6||query" size="small" :value="query" clearable placeholder="搜索本机宠物"
        :input-props="{'aria-label':'搜索本机宠物'}" @update:value="search"/>
      <NButton type="primary" size="small" :disabled="blocked" @click="emit('importLocal')">从本地导入</NButton>
    </PetRow>
    <DadaEmpty v-if="state.installed.length&&!filtered.length" size="sm" heading="本机没有匹配的宠物，试试名称或标识。"/>
    <p v-if="!state.installed.length" role="status">{{state.installedLoading?'正在读取…':'尚未安装宠物'}}</p>
    <PetRow v-for="{item,active,note:description,preview} in rows" :key="item.slug" :data-installed="item.slug" :data-active="active"
      :data-broken="item.broken" :label="item.displayName||item.slug" :note="description">
      <template #prefix><PetPreview compact :preview="preview"/></template>
      <NButton size="small" :disabled="blocked||!state.pref||active||item.broken" @click="emit('choose',item)">{{active?'使用中':'设为当前'}}</NButton>
      <NButton size="small" quaternary type="error" :disabled="blocked" @click="emit('remove',item)">移除</NButton>
    </PetRow>
    <NPagination v-if="filtered.length>pageSize" v-model:page="page" :page-size="pageSize" :item-count="filtered.length" :page-slot="5"/>
  </section>
</template>
