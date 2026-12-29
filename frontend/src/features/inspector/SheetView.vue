<script setup lang="ts">
/** 工作表只持有当前文件的只读能力；单元格内容只当文本显示（不求值公式）。 */
import {computed,nextTick,onBeforeUnmount,onMounted,ref,shallowRef,watch,type CSSProperties} from "vue";
import {NButton,NTooltip} from "naive-ui";
import Glyph from "../../design/atoms/Glyph.vue";
import {useEnglish} from "../../theme";
import {axis,columnName,cover,SheetTiles,type Cell} from "../../core/sheetTiles";
import type {SheetReader} from "../../panels/Spreadsheet";
const describe=(text:string):Record<string,string>=>({"aria-description":text});
const props=defineProps<{read:SheetReader}>();
type Book=Awaited<ReturnType<SheetReader["book"]>>;
const px=(v:number)=>v+"px";
const step=(value:number,min:number,max:number)=>Math.max(min,Math.min(max,value));
function cellsInWindow(tiles:SheetTiles, window:ReturnType<typeof cover>){
  const merges=new Map<string,number[]>();
  for(const {key} of window)
    for(const m of tiles.loaded.get(key)?.merges??[])merges.set(m.join(":"),m);
  const cell=(row:number,col:number,merged=false)=>{
    const key=row+":"+col;
    const found=tiles.loaded.get(Math.floor(row/200)*200+":"+Math.floor(col/50)*50)?.cells.get(key);
    if(found||!merged)return found;
    // 合并锚点可能在当前块左侧或上方，服务也会在每个相交块中提供它。
    for(const block of window){
      const anchor=tiles.loaded.get(block.key)?.cells.get(key);
      if(anchor)return anchor;
    }
  };
  return {merges:[...merges.values()],cell};
}


const english=useEnglish();
const t=(cn:string,en:string)=>english.value?en:cn;
const root=ref<HTMLDivElement>();
const book=shallowRef<Book>();
const index=ref(0);
const meta=computed(()=>book.value?.sheets[index.value]);
let opening:AbortController|undefined;
const message=ref("");
const updates=ref(0);
const measurements=ref(0);
const zoom=ref(100);
const scale=computed(()=>zoom.value/100);
const box=shallowRef({x:0,y:0,width:0,height:0});
const widths=new Map<string,Map<number,number>>();
const cache=new SheetTiles((row,col,signal)=>props.read.tile(meta.value!.name,row,col,signal),
  measured=>{if(measured)measurements.value++;updates.value++;});

const vertical=computed(()=>{
  void measurements.value;
  return axis(meta.value?.rows??0,28,cache.heights);
});
const horizontal=computed(()=>{
  void measurements.value;
  const sizes=new Map(cache.widths);
  for(const [key,value] of widths.get(meta.value?.name??"")??[])sizes.set(key,value);
  return axis(meta.value?.cols??0,96,sizes);
});
const rows=computed(()=>vertical.value.window(box.value.y/scale.value,box.value.height/scale.value,5));
const cols=computed(()=>horizontal.value.window(box.value.x/scale.value,box.value.width/scale.value,2));
const visible=computed(()=>cover(rows.value,cols.value));
const stamp=computed(()=>visible.value.map(v=>v.key).join("|"));
watch([stamp,index],()=>{
  cache.update(visible.value);
  updates.value++;
},{flush:"pre"});

let raf=0,observer:ResizeObserver|undefined;
function measure(){
  const el=root.value;
  if(!el)return;
  const x=el.scrollLeft,y=el.scrollTop,width=el.clientWidth,height=el.clientHeight;
  const old=box.value;
  if(x!==old.x||y!==old.y||width!==old.width||height!==old.height)box.value={x,y,width,height};
}
function scroll(){
  if(!raf)raf=requestAnimationFrame(()=>{raf=0;measure();});
}
async function load(){
  opening?.abort();
  const req=opening=new AbortController();
  message.value="";
  try{
    const next=await props.read.book(req.signal);
    if(!req.signal.aborted)book.value=next;
  }catch(e){if(!req.signal.aborted)message.value=String(e);}
}
onMounted(()=>{
  observer=new ResizeObserver(scroll);
  observer.observe(root.value!);
  measure();void load();
});
onBeforeUnmount(()=>{
  opening?.abort();cache.clear();observer?.disconnect();cancelAnimationFrame(raf);
});

let drag:{col:number;x:number;width:number;pointer:number}|undefined;
function change(i:number){
  if(i===index.value)return;
  drag=undefined;
  cache.clear();index.value=i;measurements.value++;updates.value++;
  root.value?.scrollTo(0,0);measure();
}
function tabKey(e:KeyboardEvent){
  if(e.isComposing||e.keyCode===229||e.defaultPrevented||e.metaKey||e.altKey||e.ctrlKey)return;
  const n=book.value!.sheets.length;
  const i=e.key==="Home"?0:e.key==="End"?n-1:e.key==="ArrowLeft"?(index.value+n-1)%n:
    e.key==="ArrowRight"?(index.value+1)%n:-1;
  if(i<0)return;
  e.preventDefault();e.stopPropagation();change(i);
  (e.currentTarget as HTMLElement).closest('[role="tablist"]')?.querySelectorAll<HTMLElement>('[role="tab"]')[i]?.focus();
}
function setZoom(value:number,x=0,y=0){
  const host=root.value;
  const next=step(value,10,400);
  if(!host||zoom.value===next)return;
  const factor=next/zoom.value,i=index.value;
  const left=(host.scrollLeft+x)*factor-x,top=(host.scrollTop+y)*factor-y;
  zoom.value=next;
  box.value={...box.value,x:Math.max(0,left),y:Math.max(0,top)};
  void nextTick(()=>{
    if(host.isConnected&&i===index.value&&zoom.value===next){host.scrollTo(left,top);measure();}
  });
}
function wheel(e:WheelEvent){
  if(!e.ctrlKey||e.defaultPrevented)return;
  e.preventDefault();
  const r=root.value!.getBoundingClientRect();
  setZoom(props.read.wheel(zoom.value,e.deltaY,e.deltaMode),e.clientX-r.left,e.clientY-r.top);
}
function setWidth(col:number,value:number){
  const key=meta.value!.name;
  const map=widths.get(key)??new Map<number,number>();
  const result=step(value,40,1600);
  if(map.get(col)===result)return;
  map.set(col,result);widths.set(key,map);measurements.value++;
}
function fit(col:number){
  const ctx=document.createElement("canvas").getContext("2d");
  if(!ctx)return;
  ctx.font="12px sans-serif";
  let width=64;
  for(const block of cache.loaded.values()){
    for(const item of block.cells.values())if(item.col===col)
      width=Math.max(width,Math.min(1000,ctx.measureText(item.text).width+24));
  }
  setWidth(col,width);
}


function down(e:PointerEvent,col:number,width:number){
  if(e.button!==0)return;e.preventDefault();drag={col,width,x:e.clientX,pointer:e.pointerId};
  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
}
function moving(e:PointerEvent){if(drag&&e.pointerId===drag.pointer)setWidth(drag.col,drag.width+(e.clientX-drag.x)/scale.value);}
function up(){drag=undefined;}
function resizeKey(e:KeyboardEvent,col:number,width:number){
  if(e.isComposing||e.keyCode===229||e.defaultPrevented||e.metaKey||e.ctrlKey||e.altKey)return;
  if(e.key!=="ArrowLeft"&&e.key!=="ArrowRight")return;
  e.preventDefault();e.stopPropagation();setWidth(col,width+(e.key==="ArrowRight"?16:-16));
}
const cells=computed(()=>{
  void updates.value;
  const y=vertical.value,x=horizontal.value,s=scale.value,vr=rows.value,vc=cols.value;
  const {merges,cell}=cellsInWindow(cache,visible.value);
  const out:{key:string;merged:boolean;style:CSSProperties;text:string}[]=[],covered=new Map<number,Set<number>>();
  function draw(key:string,c:Cell|undefined,left:number,top:number,w:number,height:number,merged=false){
    if(!c&&!merged)return;
    out.push({key,merged,text:c?.text??"",style:{...c?.style,fontSize:px((Number(c?.style?.fontSize)||12)*s),
      left:px((left+48)*s),top:px((top+28)*s),width:px(w*s),height:px(height*s)} as CSSProperties});
  }
  if(vr.length&&vc.length){
  const r0=vr[0].index,r1=vr[vr.length-1].index,c0=vc[0].index,c1=vc[vc.length-1].index;
  for(const [a,b,end,right] of merges){
    if(a>r1||b>c1||end<=r0||right<=c0)continue;
    for(let r=Math.max(a,r0);r<Math.min(end,r1+1);r++){
      const mask=covered.get(r)??new Set<number>();
      for(let col=Math.max(b,c0);col<Math.min(right,c1+1);col++)mask.add(col);
      covered.set(r,mask);
    }
    draw("m"+a+":"+b,cell(a,b,true),x.at(b),y.at(a),x.at(right)-x.at(b),y.at(end)-y.at(a),true);
  }
}
  for(const r of vr)for(const c of vc)
    if(!covered.get(r.index)?.has(c.index))draw(r.index+":"+c.index,cell(r.index,c.index),c.start,r.start,c.size,r.size);
  return out;
});
const rowRules=computed(()=>{const left=cols.value[0],last=cols.value.at(-1),s=scale.value;
  return !left||!last?[]:rows.value.map(r=>({n:r.index,style:{top:px((r.start+r.size+28)*s),left:px((left.start+48)*s),width:px((last.start+last.size-left.start)*s)}}));});
const colRules=computed(()=>{const first=rows.value[0],last=rows.value.at(-1),s=scale.value;
  return !first||!last?[]:cols.value.map(c=>({n:c.index,style:{left:px((c.start+c.size+48)*s),top:px((first.start+28)*s),height:px((last.start+last.size-first.start)*s)}}));});
const empty=computed(()=>!!book.value&&(!meta.value?.rows||!meta.value.cols));
const error=computed(()=>{void updates.value;return message.value||cache.failures.values().next().value;});
const loading=computed(()=>{void updates.value;return !error.value&&!empty.value&&(!book.value||visible.value.some(b=>!cache.loaded.has(b.key)));});
const retained=computed(()=>{void updates.value;return cache.loaded.size;});
const dimensions=computed(()=>meta.value?meta.value.rows+t(" 行 · "," rows · ")+meta.value.cols+t(" 列"," columns"):message.value?t("读取失败","Unavailable"):book.value?"":t("读取中…","Opening…"));
</script>
<template>
  <div class="resource-sheet wb-sheet" data-renderer="vue" :data-retained="retained">
    <div class="resource-tools resource-format-tools resource-sheet-tools">
      <div class="resource-actions resource-zoom-actions">
        <NButton attr-type="button" size="tiny" quaternary :disabled="zoom<=10" :aria-label="t('缩小表格','Zoom out')" @click="setZoom(zoom-10)"><Glyph path="M5 12h14" :size="14"/></NButton>
        <NTooltip :delay="380"><template #trigger><NButton attr-type="button" size="tiny" quaternary @click="setZoom(100)">{{Math.round(zoom)}}%</NButton></template>{{t("恢复 100%；Ctrl + 滚轮可连续缩放","Reset to 100%. Ctrl + wheel to zoom.")}}</NTooltip>
        <NButton attr-type="button" size="tiny" quaternary :disabled="zoom>=400" :aria-label="t('放大表格','Zoom in')" @click="setZoom(zoom+10)"><Glyph path="M5 12h14 M12 5v14" :size="14"/></NButton>
      </div>
      <div class="resource-format-meta"><span class="resource-dimensions">{{dimensions}}</span>
        <NTooltip v-if="book?.notice" :delay="240" :style="{maxWidth:'min(320px,80vw)'}"><template #trigger>
          <NButton size="tiny" quaternary :aria-label="t('表格预览说明','Preview notes')" v-bind="describe(book.notice)"><Glyph path="M12 11v6M12 7v1M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0" :size="14"/></NButton>
        </template>{{book.notice}}</NTooltip>
      </div>
    </div>
    <div class="wb-sheet-body">
      <div ref="root" class="resource-grid" tabindex="0" role="region" :aria-label="t('只读工作表','Read-only sheet')" :aria-busy="loading"
        :style="{'--sheet-scale':scale}" @scroll.passive="scroll" @wheel="wheel" @pointermove="moving" @pointerup="up" @pointercancel="up">
        <div v-if="!empty" class="sheet-space" :style="{width:px((horizontal.total+48)*scale),height:px((vertical.total+28)*scale)}">
          <i v-for="a in rowRules" :key="'r'+a.n" class="wb-sheet-h" aria-hidden="true" :style="a.style"></i>
          <i v-for="a in colRules" :key="'c'+a.n" class="wb-sheet-v" aria-hidden="true" :style="a.style"></i>
          <div v-for="item in cells" :key="item.key" class="resource-cell" :class="{'is-merged':item.merged}" :style="item.style">{{item.text}}</div>
          <div v-for="r in rows" :key="'row'+r.index" class="resource-row" :style="{top:px((r.start+28)*scale),height:px(r.size*scale),left:px(box.x)}">{{r.index+1}}</div>
          <div v-for="c in cols" :key="'col'+c.index" class="resource-column" :style="{left:px((c.start+48)*scale),width:px(c.size*scale),top:px(box.y)}">
            {{columnName(c.index)}}<div class="resource-column-resize" role="separator" tabindex="0" aria-orientation="vertical"
              :aria-label="t('调整 '+columnName(c.index)+' 列宽','Resize column '+columnName(c.index))" :aria-valuemin="Math.min(40,Math.round(c.size))" :aria-valuemax="1600" :aria-valuenow="Math.round(c.size)"
              @pointerdown="down($event,c.index,c.size)" @lostpointercapture="up" @dblclick="fit(c.index)" @keydown="resizeKey($event,c.index,c.size)"></div>
          </div>
          <div class="resource-grid-corner" :style="{top:px(box.y),left:px(box.x)}"></div>
        </div>
        <div v-else class="resource-state" role="status">{{t("空白工作表","Empty sheet")}}</div>
      </div>
      <div v-if="loading&&!retained" class="resource-grid-overlay" role="status">{{meta?t("正在加载工作表…","Loading cells…"):t("正在读取工作簿…","Opening workbook…")}}</div>
      <div v-if="error" class="resource-grid-overlay" role="alert"><strong>{{t("无法读取工作表","Unable to open sheet")}}</strong><p>{{error}}</p>
        <NButton size="small" @click="book?cache.retry():load()">{{t("重试","Retry")}}</NButton></div>
    </div>
    <div class="resource-sheet-tabs" role="tablist" @keydown="tabKey" :aria-label="t('工作表','Sheets')">
      <NButton v-for="(sheet,i) in book?.sheets" :key="sheet.name" size="small" role="tab" :aria-selected="index===i" :tabindex="index===i?0:-1"
        :tertiary="index===i" :quaternary="index!==i" @click="change(i)">{{sheet.name}}</NButton>
    </div>
  </div>
</template>
<style src="../../panels/spreadsheet.css"></style>
<style scoped>.sheet-space{position:relative;min-width:100%;min-height:100%}
/* 工作簿工具按钮不是主操作；复刻旧版 24px 行高、键帽边线和列标题的低对比层级。 */
.wb-sheet .resource-tools :deep(.n-button), .wb-sheet .resource-sheet-tabs :deep(.n-button){
  box-sizing:border-box;height:24px;padding:0 10px;border:1px solid var(--border);
  border-radius:var(--r-md,8px);color:var(--text-2);font-size:11px;font-weight:500;background:transparent}
.wb-sheet .resource-zoom-actions :deep(.n-button:first-child),.wb-sheet .resource-zoom-actions :deep(.n-button:last-child),
.wb-sheet .resource-format-meta :deep(.n-button){width:24px;min-width:24px;padding:0}
.wb-sheet .resource-sheet-tabs :deep(.n-button[aria-selected=true]){
  color:var(--text-1);font-weight:600;background:color-mix(in oklab,var(--text-1) 6%,transparent);border-color:transparent}
.wb-sheet :deep(.n-button:not([disabled]):hover){background:color-mix(in oklab,var(--text-1) 7%,transparent)}
.wb-sheet .resource-sheet-tabs{min-height:38px}
/* 原桌面网格相邻两格各占 1px；单次绘出整条边，不挂空单元格。 */
.wb-sheet .resource-cell:not(.is-merged){border-color:transparent;background-clip:padding-box}.wb-sheet .wb-sheet-h{height:2px;transform:translateY(-1px)}.wb-sheet .wb-sheet-v{width:2px;transform:translateX(-1px)}
:root[data-theme=dark][data-world=graphite] .wb-sheet{
  --sheet-header:var(--night-card,#272727);--border:rgb(255 255 255 / 9%);
  --text-1:var(--color-foreground,#ececec);
  --text-2:var(--color-foreground-subtle,#b4b4b4);
  --text-3:var(--color-foreground-subtlest,#888888);color:var(--text-1)}
.wb-sheet :is(.resource-row,.resource-column,.resource-grid-corner){background:var(--sheet-header,var(--bg-elevated));color:var(--text-3)}
</style>
