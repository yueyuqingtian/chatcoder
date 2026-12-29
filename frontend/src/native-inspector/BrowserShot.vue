<script setup lang="ts">
import {computed,onBeforeUnmount,onMounted,ref,shallowRef} from "vue";
import {NCollapseTransition,NInput,NModal,NSelect} from "naive-ui";
import {colors,compose,region,tools,widths,type Mark,type Tool} from "../../../client/src/components/panel/browserScreenshot.vanilla";
import {getBrowserHostPort} from "../ports/hostPort";
import type {BrowserRefDraftPayload,Shot} from "./browserActions";

const props=defineProps<{shot:Shot;canAttach:boolean;attach:(text:string,file?:File)=>Promise<boolean>;attachRef?:(payload:BrowserRefDraftPayload)=>Promise<boolean>}>();
const emit=defineEmits<{close:[]}>();
const canvas=ref<HTMLCanvasElement>(),image=shallowRef<HTMLImageElement>();
const tool=ref<Tool>(props.shot.mode==="region"?"crop":"rectangle");
const color=ref(colors[0].value),width=ref("4"),label=ref(""),note=ref(props.shot.note);
const status=ref(""),saving=ref(false);
const past=shallowRef<Mark[][]>([]),marks=shallowRef<Mark[]>([]),future=shallowRef<Mark[][]>([]);
const selection=computed(()=>{
  const crop=marks.value.findLast(m=>m.tool==="crop");
  return crop?region(crop):undefined;
});
const missingRegion=computed(()=>props.shot.mode==="region"&&!selection.value);
const dimensions=computed(()=>{
  const size=selection.value??image.value;
  return size?[size.width,size.height].join(" × ")+" px":"正在打开截图…";
});
const host=getBrowserHostPort();
let frame=0,closed=false,draft:Mark|undefined,pointer:number|undefined;
function paint(){
  if(frame)return;
  frame=requestAnimationFrame(()=>{
    frame=0;
    if(canvas.value&&image.value)compose(canvas.value,image.value,draft?[...marks.value,draft]:marks.value,true);
  });
}
onMounted(()=>{
  const loaded=new Image();
  loaded.onload=()=>{
    const c=canvas.value;
    if(!c||closed)return;
    c.width=loaded.naturalWidth;
    c.height=loaded.naturalHeight;
    image.value=loaded;
    paint();
  };
  loaded.onerror=()=>{if(!closed)status.value="无法读取截图，请重新截取。";};
  loaded.src=props.shot.image;
});
onBeforeUnmount(()=>{closed=true;cancelAnimationFrame(frame);});
function commit(next:Mark[]){
  past.value=[...past.value.slice(-99),marks.value];
  marks.value=next;future.value=[];status.value="";
  paint();
}
function travel(redo:boolean){
  const src=redo?future:past,dest=redo?past:future;
  if(!src.value.length||saving.value||draft)return;
  dest.value=[...dest.value,marks.value];
  marks.value=src.value.at(-1)!;
  src.value=src.value.slice(0,-1);status.value="";
  paint();
}
function shortcut(e:KeyboardEvent){
  if(e.isComposing||e.defaultPrevented||!(e.ctrlKey||e.metaKey)||e.altKey||
    (e.target as HTMLElement)?.closest("input,textarea,[contenteditable=true]"))return;
  const k=e.key.toLowerCase();
  if(k!=="z"&&k!=="y")return;
  e.preventDefault();e.stopPropagation();
  travel(k==="y"||e.shiftKey);
}
function position(e:PointerEvent){
  const c=canvas.value!,r=c.getBoundingClientRect();
  return {x:Math.max(0,Math.min(1,(e.clientX-r.left)/r.width))*c.width,
    y:Math.max(0,Math.min(1,(e.clientY-r.top)/r.height))*c.height};
}
function begin(e:PointerEvent){
  if(!image.value||saving.value||e.button!==0||draft)return;
  status.value="";
  const mark:Mark={tool:tool.value,width:Number(width.value),color:color.value,points:[position(e)]};
  if(mark.tool==="text"||mark.tool==="number"){
    if(mark.tool==="text"&&!label.value.trim()){status.value="请先输入批注文字，再点击截图放置。";return;}
    mark.label=mark.tool==="text"?label.value.trim():String(marks.value.filter(m=>m.tool==="number").length+1);
    commit([...marks.value,mark]);
    return;
  }
  canvas.value!.setPointerCapture(e.pointerId);
  pointer=e.pointerId;draft=mark;
}
function move(e:PointerEvent){
  if(pointer!==e.pointerId||!draft)return;
  const next=position(e);
  if(draft.tool==="pen")draft.points.push(next);
  else draft.points[1]=next;
  paint();
}
function finish(e:PointerEvent,cancelled=false){
  if(!draft||pointer!==e.pointerId)return;
  if(!cancelled)move(e);
  const mark=draft;
  pointer=undefined;draft=undefined;
  const box=region(mark);
  const needsArea=mark.tool==="crop"||mark.tool==="mosaic";
  if(!cancelled&&(mark.tool==="pen"||(needsArea?Math.min(box.width,box.height):Math.max(box.width,box.height))>2)){
    commit([...marks.value,mark]);
  }else paint();
}
// plan-flow22-1 总是从原图重放标记，裁剪蒙层仅为界面提示，绝不能随原图导出。
function render(){
  if(!image.value||missingRegion.value)throw Error("请先框选截图区域。");
  const out=document.createElement("canvas");
  out.width=image.value.naturalWidth;out.height=image.value.naturalHeight;
  const r=compose(out,image.value,marks.value,false);
  if(!r)return out;
  const crop=document.createElement("canvas");
  crop.width=r.width;crop.height=r.height;
  const ctx=crop.getContext("2d");
  if(!ctx)throw Error("无法裁剪截图。");
  ctx.drawImage(out,r.x,r.y,r.width,r.height,0,0,r.width,r.height);
  return crop;
}
function caption(){
  const c=canvas.value!;
  const box=selection.value??{x:0,y:0,width:c.width,height:c.height};
  const lines:string[]=[];
  for(const mark of marks.value){
    if(mark.tool!=="number"&&mark.tool!=="text")continue;
    const x=(mark.points[0].x-box.x)/box.width,y=(mark.points[0].y-box.y)/box.height;
    if(x<0||x>1||y<0||y>1)continue;
    lines.push((mark.tool==="number"?mark.label+". 标注":mark.label)+" ("+Math.round(x*100)+"%, "+Math.round(y*100)+"%)");
  }
  return ["网页截图 · "+props.shot.url,...lines,note.value.trim()].filter(Boolean).join("\n");
}
const asBlob=(out:HTMLCanvasElement,type:string)=>new Promise<Blob>((resolve,reject)=>{
  out.toBlob(b=>b?resolve(b):reject(Error("无法导出图片。")),type,.92);
});
async function output(action:"copy"|"save"|"attach"|"quote"){
  if(!image.value||saving.value||draft)return;
  saving.value=true;status.value="";
  try{
    const text=caption();
    const out=action==="quote"?undefined:render();
    if(out&&action==="copy"&&host.writeImage){
      if(!await host.writeImage(out.toDataURL("image/png")))throw Error("无法复制图片。");
      status.value="已复制图片";
      return;
    }
    const png=out?await asBlob(out,"image/png"):undefined;
    if(closed)return;
    if(action==="copy"&&png){
      await navigator.clipboard.write([new ClipboardItem({"image/png":png})]);
      status.value="已复制图片";
    }else if(action==="save"&&png){
      const link=document.createElement("a");
      link.download="网页标注-"+Date.now()+".png";
      link.href=URL.createObjectURL(png);
      try{link.click();}finally{setTimeout(()=>URL.revokeObjectURL(link.href),1000);}
    }else{
      const blob=png&&png.size>5*1024*1024?await asBlob(out!,"image/jpeg"):png;
      if(closed)return;
      if(blob&&blob.size>5*1024*1024)throw Error("截图超过 5 MB，请裁剪后再加入。");
      const file=blob?new File([blob],"网页标注."+(blob.type==="image/png"?"png":"jpg"),{type:blob.type}):undefined;
      if(action==="attach"&&props.attachRef&&out&&file){
        const c=canvas.value!;
        const box=selection.value??{x:0,y:0,width:c.width,height:c.height};
        const lines:string[]=[];
        for(const mark of marks.value){
          if(mark.tool!=="number"&&mark.tool!=="text")continue;
          const x=(mark.points[0].x-box.x)/box.width,y=(mark.points[0].y-box.y)/box.height;
          if(x<0||x>1||y<0||y>1)continue;
          lines.push((mark.tool==="number"?mark.label+". 标注":mark.label)+" ("+Math.round(x*100)+"%, "+Math.round(y*100)+"%)");
        }
        const ok=await props.attachRef({
          kind:"screenshot",
          text:lines.join("\n")||undefined,
          note:note.value.trim()||undefined,
          file,
          thumbUrl:out.toDataURL(blob?.type==="image/jpeg"?"image/jpeg":"image/png",0.9),
        });
        if(ok)emit("close");
        else status.value="请检查网页状态及当前会话附件权限。";
      }else if(await props.attach(text,file))emit("close");
      else status.value="请检查网页状态及当前会话附件权限。";
    }
  }catch(e){status.value=e instanceof Error?e.message:"图片处理失败，请重试。";}
  finally{saving.value=false;}
}
</script>
<template>
  <NModal show preset="card" title="截图标注" class="bp-annotator-dialog"
    style="width:min(1200px,94vw);height:min(88dvh,860px);border-radius:var(--r-pop)"
    :content-style="{display:'flex',minHeight:'0',overflow:'auto',background:'var(--bg-panel)',padding:'12px 16px'}"
    :closable="!saving" :mask-closable="!saving" :close-on-esc="!saving"
    @update:show="v=>{if(!v&&!saving)emit('close')}">
    <div class="bp-annotator" @keydown="shortcut">
      <div class="bp-annotator-toolbar" role="toolbar" aria-label="截图工具">
        <div class="bp-annotator-tools">
          <button v-for="item in tools" :key="item.value" type="button" class="btn btn-xs"
            :class="tool===item.value?'btn-secondary':'btn-ghost'" :aria-pressed="tool===item.value" :disabled="saving"
            @click="tool=item.value;status=''">{{item.label}}</button>
        </div>
        <div class="bp-annotator-style">
          <NSelect v-model:value="color" :options="colors" size="small" aria-label="标注颜色" :disabled="saving||tool==='crop'||tool==='mosaic'"/>
          <NSelect v-model:value="width" :options="widths" size="small" aria-label="线宽" :disabled="saving||tool==='crop'"/>
        </div>
        <div class="bp-annotator-history">
          <button type="button" class="btn btn-xs btn-ghost" :disabled="saving||!past.length" @click="travel(false)">撤销</button>
          <button type="button" class="btn btn-xs btn-ghost" :disabled="saving||!future.length" @click="travel(true)">重做</button>
          <button type="button" class="btn btn-xs btn-danger-ghost" :disabled="saving||!marks.length" @click="commit([])">清空</button>
        </div>
      </div>
      <NCollapseTransition :show="tool==='text'">
        <NInput v-model:value="label" size="small" maxlength="180" :disabled="saving" placeholder="输入文字，点击图片放置" :input-props="{'aria-label':'批注文字'}"/>
      </NCollapseTransition>
      <div class="bp-annotator-stage">
        <canvas ref="canvas" tabindex="0" aria-label="截图画布" @pointerdown="begin" @pointermove="move"
          @pointerup="finish($event)" @pointercancel="finish($event,true)" @lostpointercapture="finish($event,true)"/>
      </div>
      <div class="bp-annotator-status" role="status">{{status||dimensions+' · '+(missingRegion?'拖动框选需要的截图区域':tool==='number'?'点击添加序号':tool==='text'?'点击放置批注':'在截图上拖动绘制')}}</div>
      <NInput v-model:value="note" size="small" :disabled="saving" placeholder="补充标注说明" :input-props="{'aria-label':'标注说明'}"/>
    </div>
    <template #footer>
      <div class="cc-dialog-actions shot-actions">
        <button class="btn btn-sm btn-ghost" type="button" :disabled="!image||saving||missingRegion" @click="output('copy')">复制图片</button>
        <button class="btn btn-sm btn-secondary" type="button" :disabled="!image||saving||missingRegion" @click="output('save')">保存 PNG</button>
        <button class="btn btn-sm btn-secondary" type="button" :disabled="!image||saving||(!marks.some(m=>m.label)&&!note.trim())" @click="output('quote')">引用标注文字</button>
        <button v-if="canAttach" class="btn btn-sm btn-primary" type="button" :disabled="!image||saving||missingRegion" @click="output('attach')">添加到对话</button>
      </div>
    </template>
  </NModal>
</template>
<style scoped>
.bp-annotator {min-width:0;min-height:260px}
.bp-annotator-style .n-select {width:92px}
.bp-annotator-status {line-height:1.5;overflow-wrap:anywhere}
.bp-annotator .bp-annotator-stage {overscroll-behavior:contain;min-height:90px}
.bp-annotator-stage canvas {flex:none}
</style>
