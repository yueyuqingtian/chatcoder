<script setup lang="ts">
import {onBeforeUnmount,onMounted,ref} from "vue";
import {TextLayer,type PDFDocumentProxy} from "../../../../client/src/components/panel/PdfSource";
import type {PageSize,Schedule,Slot} from "./PdfLayout";
const p=defineProps<{pdf:PDFDocumentProxy;page:Slot;scale:number;pixelBudget:number;schedule:Schedule}>();
const emit=defineEmits<{sized:[n:number,s:PageSize]}>();
const canvas=ref<HTMLCanvasElement>(),text=ref<HTMLElement>(),error=ref(false),ready=ref(false);
let alive=true,stop:(()=>void)|undefined,remove:(()=>void)|undefined;
onMounted(()=>{remove=p.schedule(async()=>{
  try{
    if(!alive)return;const page=await p.pdf.getPage(p.page.num);
    const el=canvas.value,host=text.value;if(!alive||!el||!host)return;
    const normal=page.getViewport({scale:1}),view=page.getViewport({scale:p.scale});
    emit("sized",p.page.num,{width:normal.width,height:normal.height});
    // 每张与整屏均有像素上限；回收 canvas 时显式释放 backing store。
    const ratio=Math.min(devicePixelRatio||1,2,Math.sqrt(p.pixelBudget/Math.max(1,view.width*view.height)));
    el.width=Math.max(1,Math.floor(view.width*ratio));el.height=Math.max(1,Math.floor(view.height*ratio));
    const drawing=page.render({canvas:el,viewport:view,transform:[ratio,0,0,ratio,0,0]});let layer:TextLayer|undefined;
    stop=()=>{drawing.cancel();layer?.cancel();};
    await drawing.promise;if(!alive)return;ready.value=true;
    const content=await page.getTextContent();if(!alive)return;
    // 只渲染可选择的文字；不实例化可点击批注、表单或脚本服务。
    layer=new TextLayer({container:host,textContentSource:content,viewport:view});await layer.render();
  }catch{if(alive)error.value=true;}
});});
onBeforeUnmount(()=>{alive=false;remove?.();stop?.();if(canvas.value){canvas.value.width=0;canvas.value.height=0;}text.value?.replaceChildren();});
</script>
<template>
  <article class="resource-pdf-page" :aria-label="'第 '+page.num+' 页'" :aria-busy="!ready&&!error"
    :style="{position:'absolute',left:page.left+'px',top:page.top+'px',width:page.width+'px',height:page.height+'px','--total-scale-factor':scale}">
    <div v-if="error" class="resource-state" role="alert">第 {{page.num}} 页无法显示。</div>
    <template v-else><canvas ref="canvas" aria-hidden="true" style="width:100%;height:100%"/><div ref="text" class="resource-pdf-text"></div></template>
    <span class="resource-page-number" aria-hidden="true">{{page.num}}</span>
  </article>
</template>