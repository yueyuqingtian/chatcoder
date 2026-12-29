<script setup lang="ts">
import {computed,ref,watch} from "vue";
import {petMedia,sheetCrop} from "../../core/pets";
const props=defineProps<{preview?:string;sheet?:string;compact?:boolean}>();
const primary=computed(()=>petMedia(props.preview||"")),sheet=computed(()=>petMedia(props.sheet||""));
const src=ref(""),state=ref("failed"),crop=ref("");
watch([primary,sheet],([first,backup])=>{
  src.value=first||backup;crop.value="";state.value=src.value?"loading":"failed";
},{immediate:true});
function loaded(e:Event){
  const img=e.currentTarget as HTMLImageElement;
  if(img.src!==src.value)return;
  if(img.src===sheet.value)crop.value=sheetCrop(img.naturalWidth,img.naturalHeight);
  state.value="ok";
}
function failed(e:Event){
  if((e.currentTarget as HTMLImageElement).src!==src.value)return;
  if(sheet.value&&src.value!==sheet.value){src.value=sheet.value;return;}
  src.value="";state.value="failed";
}
</script>
<template>
  <span class="pets-thumb" :class="{'is-compact':compact}" :data-state="state">
    <img v-if="src" :key="src" :src="src" referrerpolicy="no-referrer" alt="" loading="lazy" :draggable="false"
      :class="{'is-sheet':src===sheet}" :style="crop?{'object-view-box':crop}:undefined" @load="loaded" @error="failed"/>
    <span v-else class="pets-thumb-empty" :aria-hidden="compact||undefined">
      <svg viewBox="0 0 40 32" fill="none" :width="compact?22:36" :height="compact?18:30" stroke="currentColor"
         stroke-width="1.65" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true">
        <path d="M4 10V5h5m22 0h5v5m0 12v5h-5M9 27H4v-5"/>
        <path d="M11 15 10 8l6 3a15 15 0 0 1 8 0l6-3-1 7c4 6-2 10-9 10s-13-4-9-10ZM15 17l2 1m6 0 2-1m-6 4h2"/>
      </svg><span v-if="!compact">暂无预览</span>
    </span>
  </span>
</template>
<style scoped>
.pets-thumb.is-compact { width:34px; height:34px; padding-bottom:0; }
</style>
