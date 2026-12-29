<script setup lang="ts">
import {computed,ref,shallowRef,watch} from "vue";
import {NInput,NModal} from "naive-ui";
import {getBrowserHostPort} from "../ports/hostPort";
import DadaEmpty from "../design/DadaEmpty.vue";
import Glyph from "../design/atoms/Glyph.vue";
import {GLYPHS} from "../../../client/src/components/iconkit/glyphs";
type Download={id:number;filename:string;path:string;state:string;received:number;total:number};
const props=defineProps<{open:boolean}>();
defineEmits<{close:[]}>();
const rows=shallowRef<Download[]>([]),query=ref(""),error=ref(""),busy=ref(false);
const shown=computed(()=>rows.value.filter(item=>item.filename.toLowerCase().includes(query.value.trim().toLowerCase())));
const labels:Record<string,string>={completed:"已完成",progressing:"下载中",cancelled:"已取消",interrupted:"已中断"};
let epoch=0,timer=0;
async function refresh(){
  const token=++epoch;
  window.clearTimeout(timer);
  busy.value=true;
  error.value="";
  try{
    const result=await getBrowserHostPort().exec?.(0,"downloads",{limit:50,user_interface:true});
    if(token!==epoch)return;
    if(!result?.ok||!Array.isArray(result.result?.items))throw Error();
    rows.value=result.result.items.filter((item:Download)=>typeof item?.filename==="string");
    if(rows.value.some(item=>item.state==="progressing"))timer=window.setTimeout(refresh,1200);
  }catch(e){if(token===epoch)error.value=e instanceof Error&&e.message.trim()?`无法读取下载记录：${e.message.trim()}`:"无法读取下载记录，请重试。";}
  finally{if(token===epoch)busy.value=false;}
}
async function openFolder(){
  try{
    const result=await getBrowserHostPort().exec?.(0,"downloadDir",{action:"open"});
    if(!result?.ok)throw Error();
  }catch(e){error.value=e instanceof Error&&e.message.trim()?`无法打开下载目录：${e.message.trim()}`:"无法打开下载目录。";}
}
watch(()=>props.open,(open,_,dispose)=>{
  if(!open)return;
  query.value="";rows.value=[];
  void refresh();
  dispose(()=>{epoch++;window.clearTimeout(timer);});
},{immediate:true});
</script>
<template>
  <NModal :show="open" preset="card" title="下载管理" style="width:min(680px,92vw)" @update:show="v=>{if(!v)$emit('close')}">
    <div class="bp-manager">
      <div class="bp-manager-nav">
        <NInput v-model:value="query" clearable size="small" placeholder="搜索下载" :input-props="{'aria-label':'搜索下载'}"/>
        <button type="button" class="btn btn-secondary btn-sm" :disabled="busy" @click="refresh"><Glyph :path="GLYPHS.reload" :size="14"/>刷新</button>
        <button type="button" class="btn btn-secondary btn-sm" @click="openFolder"><Glyph :path="GLYPHS.folderOpen" :size="14"/>打开下载目录</button>
      </div>
      <p v-if="error" role="alert">{{error}}</p>
      <DadaEmpty v-else-if="!shown.length" :heading="busy?'正在读取下载记录…':query?'没有匹配的下载':'暂无下载记录'"/>
      <div v-else class="bp-manager-list">
        <div v-for="item in shown" :key="item.id" class="bp-manager-row">
          <span class="bp-manager-ico" :class="{'is-ok':item.state==='completed'}"><Glyph :path="GLYPHS.download" :size="14"/></span>
          <span class="bp-manager-entry">
            <span class="bp-manager-title-line"><strong>{{item.filename}}</strong><span class="bp-manager-tag">{{labels[item.state]||item.state}}</span></span>
            <small>{{item.path||Math.round(item.received/1024)+" KB"}}</small>
            <span v-if="item.state==='progressing'&&item.total>0" class="bp-dl-track"><span class="bp-dl-bar" :style="{width:Math.min(100,100*item.received/item.total)+'%'}"/></span>
          </span>
        </div>
      </div>
    </div>
  </NModal>
</template>
<style scoped>
.bp-manager-list {max-height:55vh;overflow:auto}
.bp-manager-nav {display:flex;gap:8px}
.bp-manager-nav .n-input {min-width:0;flex:1}
</style>
