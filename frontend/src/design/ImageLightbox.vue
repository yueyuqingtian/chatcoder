<script setup lang="ts">
import {computed,nextTick,onBeforeUnmount,ref,watch} from "vue";
import {GLYPHS} from "../../../client/src/components/iconkit/glyphs";
import Glyph from "./atoms/Glyph.vue";
import {closeLightbox,lightboxState as view,stepImage} from "./lightboxStore";

const panel=ref<HTMLElement>(),closeButton=ref<HTMLButtonElement>();
const zoom=ref(100),pan=ref({x:0,y:0}),dragging=ref(false),failed=ref(false);
// plan-fix24-7：复刻老版 ImageGallery 的自适应 baseSize，100% 始终完整适配视口而非原始物理像素铺开。
const natural=ref<{w:number;h:number}|null>(null);
const viewport=ref({w:window.innerWidth,h:window.innerHeight});
const baseSize=computed(()=>{
  const nat=natural.value;
  if(!nat||nat.w<=0||nat.h<=0)return null;
  const maxW=Math.max(120,viewport.value.w*0.92);
  const maxH=Math.max(120,viewport.value.h*0.84);
  const ratio=Math.min(1,maxW/nat.w,maxH/nat.h);
  return {w:Math.max(1,Math.round(nat.w*ratio)),h:Math.max(1,Math.round(nat.h*ratio))};
});
function onResize(){viewport.value={w:window.innerWidth,h:window.innerHeight};}
function onLoad(e:Event){
  const img=e.currentTarget as HTMLImageElement;
  if(img.naturalWidth>0&&img.naturalHeight>0)natural.value={w:img.naturalWidth,h:img.naturalHeight};
}
let origin:HTMLElement|null=null;
let drag:{sx:number;sy:number;x:number;y:number;id:number}|undefined;
function reset(){
  zoom.value=100;
  pan.value={x:0,y:0};
  endDrag();
}
watch(()=>[view.src,view.index],()=>{reset();natural.value=null;failed.value=false;});
watch(()=>view.open,open=>{
  if(open){
    origin=document.activeElement instanceof HTMLElement?document.activeElement:null;
    void nextTick(()=>closeButton.value?.focus({preventScroll:true}));
  }else{
    if(origin?.isConnected)origin.focus({preventScroll:true});
    origin=null;
  }
});
function scale(next:number,x=0,y=0){
  const value=Math.min(1000,Math.max(20,Math.round(next*10)/10));
  const factor=value/zoom.value;
  pan.value={x:x-(x-pan.value.x)*factor,y:y-(y-pan.value.y)*factor};
  zoom.value=value;
}
function point(e:MouseEvent,next:number){
  scale(next,e.clientX-window.innerWidth/2,e.clientY-window.innerHeight/2);
}
function change(direction:number){
  const stops=[20,25,33,50,67,75,90,100,110,125,150,175,200,250,300,400,500,600,700,800,900,1000];
  const next=direction>0?stops.find(v=>v>zoom.value):stops.reverse().find(v=>v<zoom.value);
  if(next)scale(next);
}
function onKey(e:KeyboardEvent){
  if(!view.open||e.isComposing||e.altKey||e.metaKey||e.ctrlKey)return;
  switch(e.key){
    case "Escape":closeLightbox();break;
    case "ArrowLeft":stepImage(-1);break;
    case "ArrowRight":stepImage(1);break;
    case "+":case "=":change(1);break;
    case "-":change(-1);break;
    case "0":reset();break;
    case "Tab":{
      const items=Array.from(panel.value?.querySelectorAll<HTMLButtonElement>("button:enabled")??[]);
      const i=items.indexOf(document.activeElement as HTMLButtonElement);
      items[(i+(e.shiftKey?-1:1)+items.length)%items.length]?.focus();
      break;
    }
    default:return;
  }
  e.preventDefault();e.stopPropagation();
}
function startDrag(e:PointerEvent){
  if(e.button!==0||!e.isPrimary)return;
  drag={sx:e.clientX,sy:e.clientY,...pan.value,id:e.pointerId};
  dragging.value=true;
  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
}
function moveDrag(e:PointerEvent){
  if(!drag||e.pointerId!==drag.id)return;
  pan.value={x:drag.x+e.clientX-drag.sx,y:drag.y+e.clientY-drag.sy};
}
function endDrag(){drag=undefined;dragging.value=false;}
function download(){
  const link=document.createElement("a");
  link.href=view.src;link.download=view.alt||"图片.png";
  link.rel="noopener noreferrer";link.target="_blank";
  link.click();
}
window.addEventListener("keydown",onKey,true);
window.addEventListener("resize",onResize);
onBeforeUnmount(()=>{window.removeEventListener("keydown",onKey,true);window.removeEventListener("resize",onResize);});
</script>
<template>
  <Teleport to="body">
    <div v-if="view.open" ref="panel" class="gallery-overlay" role="dialog" aria-modal="true" aria-label="图片预览"
      @wheel.prevent="point($event,zoom*($event.deltaY<0?1.12:1/1.12))">
      <div class="gallery-caption" aria-live="polite"><span class="gallery-caption-name">{{view.alt||'图片预览'}}</span>
        <span v-if="view.items.length>1" class="gallery-caption-idx">{{view.index+1}} / {{view.items.length}}</span>
      </div>
      <div class="gallery-topbar">
        <button type="button" class="btn gallery-btn" aria-label="下载原图" @click="download"><Glyph :path="GLYPHS.download" :size="18"/></button>
        <button ref="closeButton" type="button" class="btn gallery-btn" aria-label="关闭预览 (Esc)" @click="closeLightbox"><Glyph path="M6 6l12 12M18 6 6 18" :size="18"/></button>
      </div>
      <div class="gallery-stage" :class="{shifted:zoom!==100||pan.x||pan.y,dragging}" @click.self="closeLightbox">
        <span v-if="failed" role="alert">图片加载失败</span>
        <div v-else class="gallery-transform-layer" :style="{transform:'translate3d('+pan.x+'px,'+pan.y+'px,0) scale('+zoom/100+')'}">
          <img :key="view.src" class="gallery-img" :src="view.src" :alt="view.alt" draggable="false"
            :style="baseSize?{width:baseSize.w+'px',height:baseSize.h+'px',maxWidth:'none',maxHeight:'none'}:{maxWidth:'92vw',maxHeight:'84vh'}"
            @load="onLoad" @error="failed=true"
            @pointerdown="startDrag" @pointermove="moveDrag" @pointerup="endDrag" @pointercancel="endDrag" @lostpointercapture="endDrag"
            @dblclick="zoom===100?point($event,200):reset()"/>
        </div>
      </div>
      <button v-if="view.index>0" type="button" class="btn gallery-nav prev" aria-label="上一张" @click="stepImage(-1)"><Glyph path="m15 5-7 7 7 7" :size="22"/></button>
      <button v-if="view.index+1<view.items.length" type="button" class="btn gallery-nav next" aria-label="下一张" @click="stepImage(1)"><Glyph path="m9 5 7 7-7 7" :size="22"/></button>
      <div class="gallery-zoom-bar">
        <button type="button" class="btn gallery-zoom-btn" aria-label="缩小" :disabled="zoom<=20" @click="change(-1)"><Glyph :path="GLYPHS.minus"/></button>
        <button type="button" class="btn gallery-zoom-pct" aria-label="重置缩放和位置" @click="reset">{{Math.round(zoom)}}%</button>
        <button type="button" class="btn gallery-zoom-btn" aria-label="放大" :disabled="zoom>=1000" @click="change(1)"><Glyph :path="GLYPHS.plus"/></button>
      </div>
    </div>
  </Teleport>
</template>
<style scoped>
.gallery-stage { color:white; }
.gallery-img { touch-action:none; max-width:92vw; max-height:84vh; object-fit:contain; }
.gallery-overlay .btn { padding:0; border:none; color:white; }
.gallery-zoom-bar { gap:4px; }
</style>
