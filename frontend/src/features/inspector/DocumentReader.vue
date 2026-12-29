<script setup lang="ts">
import {computed,defineAsyncComponent,nextTick,onBeforeUnmount,onMounted,ref,shallowRef,watch,type CSSProperties} from "vue";
import {NButton,NSpin} from "naive-ui";
import {previewApi,type PreviewSource,type SlideDeck,type SlideObject} from "../../../../client/src/api/client";
import {readableError} from "../../core/errorMessage";
import {wheelZoom} from "../../../../client/src/components/panel/wordZoom";
import GeneralChoice from "../settings/GeneralChoice.vue";
import Glyph from "../../design/atoms/Glyph.vue";
const PDF=defineAsyncComponent(()=>import("../../native-inspector/pdf").then(m=>m.PdfDocument));
const p=defineProps<{url:string;kind:string;source:PreviewSource}>();
const page=ref(1),total=ref(1),manual=ref<number|null>(null),fit=ref(100),scale=computed(()=>(manual.value??fit.value)/100);
const deck=shallowRef<SlideDeck>(),slide=computed(()=>deck.value?.slides[page.value-1]);
const mode=ref<"page"|"outline">("page"),paper=ref<HTMLElement>(),word=ref<HTMLIFrameElement>();
const revision=ref(0),busy=ref(true),failed=ref(false),failMessage=ref("");
let ac:AbortController|undefined,resize:ResizeObserver|undefined,detachEvents:(()=>void)|undefined;
let live=false;
const modes=[["page","页面"],["outline","文字"]] as const;
const slideItems=computed(()=>slide.value?.items.map(i=>({item:i,image:embedded(i),style:slideStyle(i)}))??[]);
function embedded(i:SlideObject){
  const src=i.image&&deck.value?.media[i.image];
  return src&&/^data:image\/(png|jpeg|jpg|gif|webp|bmp);base64,/i.test(src)?src:undefined;
}
function slideStyle(i:SlideObject):CSSProperties{
  const d=deck.value!;
  return {position:"absolute",left:(100*i.x/d.width)+"%",top:(100*i.y/d.height)+"%",
    width:(100*i.w/d.width)+"%",height:(100*i.h/d.height)+"%",overflow:"hidden",fontSize:(i.font/d.width)*100+"cqw",
    lineHeight:1.16,fontWeight:i.bold?700:400,color:i.color,backgroundColor:i.fill||"transparent",
    textAlign:i.align,whiteSpace:"pre-wrap",overflowWrap:"anywhere"};
}
function setZoom(z:number|null){manual.value=z==null?null:Math.max(10,Math.min(400,z));}
function go(n:number){page.value=Math.max(1,Math.min(total.value,n));if(paper.value)paper.value.scrollTop=0;}
function keys(e:KeyboardEvent){
  const moves:Record<string,number>={ArrowRight:page.value+1,PageDown:page.value+1,ArrowLeft:page.value-1,PageUp:page.value-1,Home:1,End:total.value};
  if(e.key in moves&&!e.isComposing){e.preventDefault();e.stopPropagation();go(moves[e.key]);}
}
function wheel(e:WheelEvent){
  if(!e.ctrlKey||e.defaultPrevented)return;
  e.preventDefault();e.stopPropagation();setZoom(wheelZoom(scale.value*100,e.deltaY,e.deltaMode));
}
function wordLayout(){
  const doc=word.value?.contentDocument,first=doc?.querySelector<HTMLElement>("section.docx");
  if(!live||!doc||!first||!word.value)return;
  fit.value=Math.max(10,Math.min(100,((word.value.clientWidth-32)/Math.max(1,first.offsetWidth))*100));
  for(const el of doc.querySelectorAll<HTMLElement>("section.docx")){
    let slot=el.parentElement!;
    if(!slot.classList.contains("docx-page-slot")){slot=doc.createElement("div");slot.className="docx-page-slot";el.before(slot);slot.append(el);}
    slot.style.width=el.offsetWidth*scale.value+"px";slot.style.height=el.offsetHeight*scale.value+"px";
    el.style.transform="scale("+scale.value+")";
  }
}
function measure(){
  if(p.kind==="word")wordLayout();
}
watch(manual,()=>{if(p.kind==="word")wordLayout();});
async function load(){
  ac?.abort();detachEvents?.();detachEvents=undefined;resize?.disconnect();
  const request=new AbortController();ac=request;const n=++revision.value;
  const valid=()=>live&&n===revision.value&&!request.signal.aborted;
  failed.value=false;failMessage.value="";busy.value=true;deck.value=undefined;page.value=1;total.value=1;manual.value=null;fit.value=100;mode.value="page";
  await nextTick();if(!valid())return;
  if(paper.value)resize?.observe(paper.value);if(word.value)resize?.observe(word.value);
  if(p.kind==="pdf")return;
  try{
    if(p.kind==="presentation"){
      const data=await previewApi.slides(p.source,request.signal);if(!valid())return;
      if(!Number.isFinite(data.width)||!Number.isFinite(data.height)||data.width<=0||data.height<=0||!Array.isArray(data.slides))throw Error();
      deck.value=data;total.value=data.slides.length;
    }else if(p.kind==="word"){
      const [res,reader]=await Promise.all([fetch(p.url,{signal:request.signal}),import("../../../../client/src/components/panel/DocumentSource")]);
      if(!valid())return;if(!res.ok)throw Error();const blob=await res.blob();if(!valid())return;
      const doc=word.value?.contentDocument;if(!doc)throw Error();
      // iframe 不允许脚本、导航或远程资源；只写入固定壳，不拼接文件中的文字或标签。
      doc.open();
      doc.write(`<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src blob: data:; font-src blob: data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none';">
        <style>body{margin:0;background:#e8e8e8}.docx-wrapper{padding:16px!important;background:#e8e8e8!important;display:flex!important;flex-flow:row wrap!important;justify-content:safe center;align-items:flex-start!important;gap:16px;width:100%;box-sizing:border-box}
        .docx-page-slot{flex:0 0 auto;position:relative}section.docx{margin:0!important;transform-origin:top left;background:white;box-shadow:0 1px 5px #00000012}a{pointer-events:none}</style></head><body></body></html>`);
      doc.close();
      await reader.renderAsync(blob,doc.body,undefined,{inWrapper:true,breakPages:true,renderAltChunks:false,useBase64URL:true});
      if(!valid())return;
      doc.querySelectorAll("a").forEach(a=>a.removeAttribute("href"));
      const onWheel=(e:WheelEvent)=>{
        if(!e.ctrlKey)return;
        const before=scale.value,sc=doc.scrollingElement,x=sc?.scrollLeft??0,y=sc?.scrollTop??0;
        wheel(e);wordLayout();
        if(sc){sc.scrollLeft=(x+e.clientX)*scale.value/before-e.clientX;sc.scrollTop=(y+e.clientY)*scale.value/before-e.clientY;}
      };
      doc.addEventListener("wheel",onWheel,{passive:false,capture:true});
      detachEvents=()=>doc.removeEventListener("wheel",onWheel,{capture:true});
      wordLayout();
    }else throw Error();
    if(valid())busy.value=false;
  }catch(err){if(valid()){failMessage.value=readableError(err,"无法预览，文件可能已损坏或有密码。");failed.value=true;busy.value=false;}}
}
onMounted(()=>{live=true;resize=new ResizeObserver(measure);void load();});
watch(()=>[p.kind,p.url,JSON.stringify(p.source)],()=>{if(live)void load();},{flush:"post"});
onBeforeUnmount(()=>{live=false;++revision.value;ac?.abort();resize?.disconnect();detachEvents?.();});
</script>
<template>
  <PDF v-if="kind==='pdf'" :key="JSON.stringify(source)+url" :url="url"/>
  <div v-else-if="failed" class="resource-state" role="alert"><strong>{{failMessage||"无法预览，文件可能已损坏或有密码。"}}</strong>
    <NButton size="small" @click="load">重试</NButton></div>
  <template v-else-if="kind==='presentation'">
    <div v-if="busy" class="resource-state" role="status"><NSpin size="small"/>正在读取幻灯片…</div>
    <div v-else-if="!deck||!slide" class="resource-state">没有可供预览的页面</div>
    <div v-else class="resource-document cc-presentation"><div class="resource-tools resource-format-tools">
      <GeneralChoice size="sm" label="幻灯片视图" :current="mode" :values="modes" @change="v=>mode=v"/>
      <div class="resource-actions"><NButton size="tiny" quaternary circle aria-label="上一页" :disabled="page<=1" @click="go(page-1)"><Glyph path="m15 6-6 6 6 6" :size="14"/></NButton>
        <span aria-live="polite">{{page}} / {{total}}</span><NButton size="tiny" quaternary circle aria-label="下一页" :disabled="page>=total" @click="go(page+1)"><Glyph path="m9 6 6 6-6 6" :size="14"/></NButton>
      </div></div>
      <section ref="paper" class="cc-slides" :aria-label="'第 '+page+' 张幻灯片'" tabindex="0" @keydown="keys">
        <div v-if="mode==='page'" :key="page" class="cc-slide-frame" :style="{aspectRatio:deck.width+'/'+deck.height,backgroundColor:slide.background}">
          <div v-for="({item,image,style},i) in slideItems" :key="i" :style="style"><img v-if="image" alt="" :src="image" style="width:100%;height:100%;object-fit:contain">{{item.text}}</div>
        </div>
        <p class="resource-notice">简化预览 · 母版、图表和动画请在演示软件中查看。</p>
        <div v-if="mode==='outline'" :key="'outline'+page" class="cc-slide-text"><p v-for="(i,n) in slide.items.filter(o=>o.text)" :key="n">{{i.text}}</p>
          <p v-if="!slide.items.some(i=>i.text)">此页没有可提取的文字</p></div>
      </section></div>
  </template>
  <div v-else-if="kind==='word'" class="resource-word">
    <div class="resource-tools resource-format-tools resource-word-tools"><div class="resource-actions resource-zoom-actions">
      <NButton size="tiny" quaternary aria-label="缩小文档" @click="setZoom(scale*100-25)">−</NButton>
      <NButton size="tiny" quaternary class="resource-zoom" aria-label="恢复文档原始大小" @click="setZoom(100)">{{manual==null?'适应':Math.round(manual*10)/10+'%'}}</NButton>
      <NButton size="tiny" quaternary aria-label="放大文档" @click="setZoom(scale*100+25)">＋</NButton>
      <NButton size="tiny" quaternary @click="setZoom(null)">适应宽度</NButton></div>
      <span class="resource-format-hint" role="status">{{busy?'正在排版…':'Ctrl + 滚轮缩放'}}</span></div>
    <div class="resource-word-stage"><div v-if="busy" class="resource-grid-overlay"><NSpin size="small"/>正在排版文档…</div>
      <iframe :key="revision" ref="word" class="resource-word-frame" title="Word 文档" aria-label="Word 文档" sandbox="allow-same-origin" referrerpolicy="no-referrer"></iframe>
    </div>
  </div>
  <div v-else class="resource-state">此格式不支持预览。</div>
</template>
