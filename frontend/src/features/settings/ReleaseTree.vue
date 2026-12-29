<script setup lang="ts">
import {ref,onBeforeUnmount} from "vue";
import type {ReleaseMark} from "../../core/releaseProjection";
const props=defineProps<{items:ReleaseMark[];openRelease?:(href:string)=>Promise<unknown>}>();
const failed=ref("");
let alive=true,opening=false;
onBeforeUnmount(()=>{alive=false;});
async function open(event:MouseEvent,target:string){
  if(!props.openRelease)return;
  event.preventDefault();
  if(!alive||opening)return;
  opening=true;failed.value="";
  try{if(await props.openRelease(target)===false)throw Error();}
  catch{if(alive)failed.value=target;}
  finally{opening=false;}
}
</script>
<template>
  <template v-for="(item,i) in items" :key="i">
    <template v-if="typeof item==='string'">{{item}}</template>
    <a v-else-if="'href' in item" :href="item.href" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer" @click="open($event,item.href)">
      <ReleaseTree :items="item.children" :open-release="openRelease"/>
    </a>
    <component :is="item.tag" v-else :class="{'md-inline-code': item.tag==='code'}">
      <ReleaseTree v-if="item.children.length" :items="item.children" :open-release="openRelease"/>
    </component>
  </template>
  <span v-if="failed" role="alert" class="blocked">未能打开浏览器，可复制地址：{{failed}}</span>
</template>
<style scoped>
.blocked {display:block;user-select:text;overflow-wrap:anywhere;color:var(--error);}
pre { max-width:100%; overflow:auto; white-space:pre-wrap; overflow-wrap:anywhere; }
a { color:var(--wb-ink); text-decoration:underline; text-underline-offset:.18em; }
a:focus-visible { outline:2px solid var(--wb-ink); outline-offset:2px; }
</style>
