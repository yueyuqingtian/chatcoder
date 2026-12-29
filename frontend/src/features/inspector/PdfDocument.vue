<script setup lang="ts">
import {computed,nextTick,onBeforeUnmount,onMounted,ref,shallowRef} from "vue";
import {NButton,NSpin} from "naive-ui";
import {getDocument,GlobalWorkerOptions,workerUrl,type PDFDocumentProxy} from "../../../../client/src/components/panel/PdfSource";
import {wheelZoom} from "../../../../client/src/components/panel/wordZoom";
import Glyph from "../../design/atoms/Glyph.vue";
import PdfPaper from "./PdfPaper.vue";
import {paginate,scheduler,windowPages,type PageSize} from "./PdfLayout";
GlobalWorkerOptions.workerSrc=workerUrl;
const p=defineProps<{url:string}>();const doc=shallowRef<PDFDocumentProxy>();
const host=ref<HTMLElement>(),width=ref(400),height=ref(640),y=ref(0),manual=ref<number|null>(null);
const problem=ref(""),first=shallowRef<PageSize>({width:794,height:1123}),revision=ref(0),sizes=new Map<number,PageSize>();
const scale=computed(()=>manual.value==null?Math.max(.1,Math.min(1,(width.value-32)/first.value.width)):manual.value/100);
const schedule=scheduler(),natural=(n:number)=>sizes.get(n)??first.value;
const layout=computed(()=>{void revision.value;return paginate(doc.value?.numPages??0,width.value,scale.value,natural);});
const candidates=computed(()=>windowPages(layout.value,y.value,height.value,scale.value,natural));
const slots=computed(()=>{
  const all=candidates.value;
  // 正常尺寸包含整屏及邻页；极小页/极端缩放优先显示当前视区中心并限制 GPU 占用。
  if(all.length<=96)return all;
  const mid=y.value+height.value/2;
  return [...all].sort((a,b)=>Math.abs(a.top+a.height/2-mid)-Math.abs(b.top+b.height/2-mid)).slice(0,96).sort((a,b)=>a.num-b.num);
});
const budget=computed(()=>Math.min(16_000_000,Math.floor(48_000_000/(2**Math.ceil(Math.log2(Math.max(1,slots.value.length)))))));
let job:ReturnType<typeof getDocument>|undefined,ro:ResizeObserver|undefined,ticket=0,frame=0,dead=false;
function measure(){if(!host.value)return;width.value=host.value.clientWidth;height.value=host.value.clientHeight;y.value=host.value.scrollTop;}
function scroll(){if(frame)return;frame=requestAnimationFrame(()=>{frame=0;measure();});}
function sized(n:number,size:PageSize){const old=natural(n);if(old.width===size.width&&old.height===size.height)return;sizes.set(n,size);revision.value++;}
function setZoom(n:number|null){manual.value=n==null?null:Math.max(10,Math.min(400,n));}
function wheel(event:WheelEvent){if(!event.ctrlKey)return;event.preventDefault();event.stopPropagation();setZoom(wheelZoom(scale.value*100,event.deltaY,event.deltaMode));}
async function load(){
  const t=++ticket,prev=job;job=undefined;if(prev)void prev.destroy().catch(()=>{});
  doc.value=undefined;problem.value="";manual.value=null;sizes.clear();revision.value++;if(host.value)host.value.scrollTop=0;
  const assets=new URL(import.meta.env.BASE_URL+"pdf-assets/",document.baseURI).href;
  try{
    const task=getDocument({url:p.url,cMapUrl:assets+"cmaps/",cMapPacked:true,standardFontDataUrl:assets+"standard_fonts/",wasmUrl:assets+"wasm/"});
    job=task;const pdf=await task.promise;
    if(dead||t!==ticket)return;const pg=await pdf.getPage(1);if(dead||t!==ticket)return;
    const v=pg.getViewport({scale:1});first.value={width:v.width,height:v.height};doc.value=pdf;await nextTick();measure();
  }catch(e){if(dead||t!==ticket)return;const reason=(e as {name?:string})?.name;
    problem.value=reason==="PasswordException"?"此 PDF 需要密码，请用外部应用打开。":reason==="InvalidPDFException"?"文档不是有效的 PDF，或内容不完整。":"未能加载 PDF。请检查文件是否仍然存在，刷新后重试。";
  }
}
onMounted(()=>{measure();ro=new ResizeObserver(measure);if(host.value)ro.observe(host.value);void load();});
onBeforeUnmount(()=>{dead=true;ticket++;ro?.disconnect();cancelAnimationFrame(frame);void job?.destroy().catch(()=>{});});
</script>
<template><div class="resource-document">
  <div class="resource-tools resource-format-tools"><div class="resource-actions">
    <NButton size="tiny" quaternary circle aria-label="缩小 PDF" @click="setZoom(scale*100-10)"><Glyph path="M5 12h14" :size="14"/></NButton>
    <NButton size="tiny" quaternary aria-label="恢复 PDF 原始大小" @click="setZoom(100)">{{Math.round(scale*100)}}%</NButton>
    <NButton size="tiny" quaternary circle aria-label="放大 PDF" @click="setZoom(scale*100+10)"><Glyph path="M5 12h14m-7-7v14" :size="14"/></NButton>
    <NButton size="tiny" quaternary @click="setZoom(null)">适应宽度</NButton></div>
    <span class="resource-format-hint" aria-live="polite">{{doc?doc.numPages+' 页':problem?'':'读取中…'}}</span></div>
  <div ref="host" class="resource-pages-scroll" aria-label="连续 PDF 页面" tabindex="0" @scroll.passive="scroll" @wheel="wheel">
    <div v-if="problem" class="resource-state" role="alert">{{problem}}<NButton size="small" @click="load">重试</NButton></div>
    <div v-else-if="!doc" class="resource-state" role="status"><NSpin size="small"/>正在读取 PDF…</div>
    <div v-else class="pdf-space" :style="{height:layout.total+'px',width:layout.paperWidth+'px'}">
      <PdfPaper v-for="s in slots" :key="s.num+':'+scale+':'+budget" :pdf="doc" :page="s" :scale="scale"
        :pixel-budget="budget" :schedule="schedule" @sized="sized"/>
    </div>
  </div>
</div></template>
<style scoped>.pdf-space{position:relative;min-width:100%}.resource-pages-scroll{overflow:auto;flex:1;min-height:0}</style>