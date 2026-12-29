<script setup lang="ts">
import {computed,onBeforeUnmount,onMounted,ref,watch} from "vue";
import {NButton,NInput,NPagination} from "naive-ui";
import type {PetsState} from "../../../../client/src/store/pets.vanilla";
import {PetPreview} from "../../plugins/petPreview";
import PetCaption from "./PetCaption.vue";
import PetRow from "./PetRow.vue";
const props=defineProps<{state:PetsState;blocked:boolean}>();
const emit=defineEmits<{install:[slug:string]}>();
const pageSize=24,page=ref(1),query=ref("");
const filtering=computed(()=>query.value.trim()!==props.state.galleryQuery);
const pending=computed(()=>filtering.value||props.state.galleryLoading);
const show=computed(()=>filtering.value?[]:props.state.gallery);
const cards=computed(()=>{
  const local=new Set(props.state.installed.map(item=>item.slug));
  return show.value.slice((page.value-1)*pageSize,page.value*pageSize).map(p=>({
    ...p,active:local.has(p.slug)||p.installed,caption:[p.author,p.kind].filter(Boolean).join(" · ")||p.slug,
  }));
});
watch(()=>show.value.length,n=>{page.value=Math.min(page.value,Math.max(1,Math.ceil(n/pageSize)));});
let timer:number|undefined;
function refresh(force=false){
  window.clearTimeout(timer);page.value=1;
  void props.state.loadGallery({force,query:query.value.trim()});
}
function search(value:string){
  query.value=value;window.clearTimeout(timer);
  timer=window.setTimeout(refresh,300);
}
onMounted(()=>search(""));
onBeforeUnmount(()=>window.clearTimeout(timer));
</script>
<template>
  <section class="pet-discover">
    <PetRow label="宠物图库" :note="(state.galleryFromCache?'缓存列表':'petdex 公共图库')+' · 共 '+state.galleryTotal+' 只'">
      <NInput placeholder="搜索名称或标识" :value="query" :input-props="{'aria-label':'搜索宠物'}" clearable @update:value="search"/>
      <NButton size="small" :disabled="blocked||state.galleryLoading" @click="refresh(true)">刷新</NButton>
    </PetRow>
    <p v-if="state.galleryError" role="alert">{{state.galleryError}}</p>
    <p v-if="!show.length" role="status">{{state.galleryError?'暂时无法显示结果。':pending?'正在加载图库…':
      query?'没有匹配的宠物':'图库为空，可点击刷新重试。'}}</p>
    <div class="pets-gallery" :aria-busy="pending">
      <div v-for="pet in cards" :key="pet.slug" class="pets-card" :class="{'is-installed':pet.active}" :data-entry="pet.slug">
        <PetPreview :preview="pet.previewUrl" :sheet="pet.spritesheetUrl"/>
        <PetCaption class="pets-card-name" :text="pet.displayName||pet.slug"/>
        <PetCaption class="pets-card-meta" :text="pet.caption"/>
        <NButton size="small" :type="pet.active?'default':'primary'" :disabled="blocked||pending||pet.active"
          @click="emit('install',pet.slug)">{{pet.active?'已安装':state.busySlug===pet.slug?'安装中…':'安装'}}</NButton>
      </div>
    </div>
    <NPagination v-if="show.length>pageSize" v-model:page="page" :page-size="pageSize" :item-count="show.length" :page-slot="5"/>
    <PetRow label="素材来源与版权" note="宠物素材来自 petdex 社区投稿，版权归各作者所有。本应用仅在本地缓存所选宠物，不做二次分发；如权利人提出异议，可直接移除本地文件。"/>
  </section>
</template>
