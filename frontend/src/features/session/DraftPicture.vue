<script setup lang="ts">
import {ref,watch} from "vue";
import {resolveFileUrl} from "../../../../client/src/api/client";
import {imageFile} from "../../native/textFiles";
import {closeLightbox,lightboxState,openLightbox} from "../../design/lightboxStore";
import {NTooltip} from "naive-ui";

const props=defineProps<{item:Record<string,unknown>;label?:string}>();
const source=ref("");
// plan-ui07-1 预览只读取本次用户选择的文件，草稿移除或切换后及时释放。
watch(()=>props.item,(item,_,cleanup)=>{
  const file=imageFile(item);
  source.value="";
  if(file && /^image\/(png|jpeg|webp|gif|bmp)$/.test(file.type)){
    const url=URL.createObjectURL(file);
    source.value=url;
    cleanup(()=>{
      if(lightboxState.src===url)closeLightbox();
      URL.revokeObjectURL(url);
    });
    return;
  }
  if(typeof item.url==="string" && item.url.startsWith("/api/uploads/")){
    source.value=resolveFileUrl(item.url);
  }
},{immediate:true});
</script>
<template>
  <NTooltip v-if="source">
    <template #trigger>
      <button type="button" class="btn btn-ghost btn-xs draft-picture-hit" :class="{ 'btn-icon-only': !label }" aria-label="预览图片"
        @click.stop="openLightbox(source,String(item.filename||label||'图片'))">
        <img :src="source" alt="" width="20" height="20"/>
        <span v-if="label" class="draft-picture-name">{{ label }}</span>
      </button>
    </template>点击预览图片
  </NTooltip>
  <span v-else-if="label" class="draft-picture-name">{{ label }}</span>
</template>
<style scoped>
.draft-picture-hit { display:inline-flex; align-items:center; gap:5px; padding:0 2px; height:auto; min-width:0; }
.draft-picture-name { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:180px; }
img{object-fit:cover;border-radius:var(--r-sm, 4px);display:block;flex:none}
</style>
