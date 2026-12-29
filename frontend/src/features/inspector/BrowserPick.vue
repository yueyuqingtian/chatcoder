<script setup lang="ts">
import {computed,ref,shallowRef,onMounted,onBeforeUnmount,nextTick} from "vue";
import {NInput,NCollapseTransition,type InputInst} from "naive-ui";
import {describeHit,type BrowserHit} from "../../native-inspector/browserHit";
import type {BrowserRefDraftPayload} from "../../native-inspector/browserActions";
const p=defineProps<{multi:boolean;source:string;pick:(x:number,y:number)=>Promise<BrowserHit|undefined>;attach:(s:string)=>Promise<boolean>;attachRef?:(payload:BrowserRefDraftPayload)=>Promise<boolean>}>();
const emit=defineEmits<{close:[]}>();
type Point={x:number;y:number};
type Selected=Point&{hit:BrowserHit};
const area=ref<HTMLElement>(),input=ref<InputInst>(),hover=shallowRef<Selected>();
const items=shallowRef<Selected[]>([]),batch=ref(p.multi),busy=ref(false),note=ref(""),error=ref("");
const single=computed(()=>batch.value?undefined:items.value[0]);
const current=computed(()=>single.value??hover.value);
const box=computed(()=>{
  const b=current.value?.hit.box;
  return b?{left:b.x*100+"%",top:b.y*100+"%",width:b.w*100+"%",height:b.h*100+"%"}:{};
});
let pending:Point|undefined,reading=false,frame=0,version=0;
function clear(){
  version++;hover.value=undefined;pending=undefined;cancelAnimationFrame(frame);frame=0;
}
function point(e:MouseEvent){
  const r=area.value!.getBoundingClientRect();
  return {x:(e.clientX-r.left)/r.width,y:(e.clientY-r.top)/r.height};
}
function schedule(){
  if(!reading&&!frame&&pending)frame=requestAnimationFrame(read);
}
async function read(){
  frame=0;
  const pos=pending,id=version;
  if(!pos)return;
  pending=undefined;reading=true;
  try{
    const hit=await p.pick(pos.x,pos.y);
    if(id===version)hover.value=hit?{...pos,hit}:undefined;
  }finally{reading=false;schedule();}
}
function move(e:PointerEvent){
  if(busy.value)return;
  const target=e.target as Element|null;
  if(single.value||!area.value||target?.closest(".pick-layer"))return clear();
  pending=point(e);schedule();
}
async function choose(e:MouseEvent){
  if(busy.value)return;
  clear();
  if(single.value){items.value=[];note.value="";return;}
  if(items.value.length>=12){error.value="最多同时选择 12 个元素。";return;}
  const pos=point(e),id=version;
  busy.value=true;
  try{
    const hit=await p.pick(pos.x,pos.y);
    if(!area.value||id!==version)return;
    if(!hit){error.value="未能读取此元素，请重选或检查页面是否受保护。";return;}
    error.value="";items.value=[...items.value,{...pos,hit}];
    if(!batch.value)void nextTick(()=>input.value?.focus());
  }finally{busy.value=false;}
}
async function insert(){
  if(!items.value.length||busy.value)return;
  busy.value=true;clear();
  const detail=items.value.map((item,i)=>(i+1)+". "+describeHit(item.hit)).join("\n");
  const selectors=items.value.map(item=>item.hit.selector).filter(Boolean).join(", ");
  const ok=p.attachRef
    ? await p.attachRef({
        kind:"element",
        selector:selectors||undefined,
        text:detail,
        note:note.value.trim()||undefined,
        pins:items.value.map(item=>({x:item.x,y:item.y})),
      })
    : await p.attach(["网页标注 · "+p.source,detail,note.value.trim()].filter(Boolean).join("\n"));
  if(ok)emit("close");
  else error.value="页面或会话已变化，请退出后重试。";
  busy.value=false;
}
function outside(e:Event){if(area.value&&!area.value.contains(e.target as Node)&&!(e.target as Element)?.closest?.(".bp-tools"))emit("close");}
onMounted(()=>{area.value?.focus({preventScroll:true});document.addEventListener("pointerdown",outside,true);});
onBeforeUnmount(()=>{clear();document.removeEventListener("pointerdown",outside,true);});
</script>
<template>
  <div ref="area" tabindex="-1" class="browser-annot-overlay" @pointermove="move" @pointerleave="!busy&&clear()" @click.self="choose" @keydown.esc.stop.prevent="emit('close')">
    <div v-if="current" class="hit" :style="box"/>
    <div v-if="hover" class="hit-info" :class="{above:hover.y>.5}" :style="{left:'clamp(8px, '+hover.x*100+'%, 100% - min(236px, 100% - 8px))',top:hover.y*100+'%'}">
      <strong>{{hover.hit.selector}}</strong><span>{{hover.hit.width}} × {{hover.hit.height}}px · {{hover.hit.display}} · {{hover.hit.font}}</span>
      <span>文字 {{hover.hit.color}}</span><span>背景 {{hover.hit.background}}</span>
    </div>
    <div v-if="!single" class="browser-annot-tip" :class="{lower:!batch&&hover&&hover.y<.18}" :role="error?'alert':'status'">{{error||(batch?'依次点击要标注的网页元素':'点击网页元素进行标注')+' · Esc 退出'}}</div>
    <span v-for="(item,i) in items" :key="i" class="bp-element-pin" :style="{left:item.x*100+'%',top:item.y*100+'%'}">{{i+1}}</span>
    <NCollapseTransition :show="!!single||batch" class="pick-layer" :class="{above:single&&single.y>.5}">
      <section :class="batch?'bp-element-batch':'browser-annot-card'" @pointerenter="clear">
        <header class="browser-annot-card-header"><span class="browser-annot-card-title">{{batch?'已选 '+items.length+' 个元素':'已选中元素'}}</span>
          <button class="btn btn-xs btn-ghost" aria-label="退出标注" @click="emit('close')">×</button></header>
        <template v-if="single">
          <div v-if="single.hit.text" class="browser-annot-card-source">{{single.hit.text}}</div>
          <div class="browser-annot-info"><div class="browser-annot-info-title">{{single.hit.selector}}</div>
            <div class="browser-annot-info-grid">
              <span>尺寸</span><b>{{single.hit.width}} × {{single.hit.height}}px</b>
              <span>位置</span><b>({{single.hit.left}}, {{single.hit.top}})</b>
              <span>布局</span><b>{{single.hit.display}}</b><span>字体</span><b>{{single.hit.font}}</b>
              <span>文字色</span><b>{{single.hit.color}}</b>
              <span>背景色</span><b>{{single.hit.background}}</b>
            </div></div>
          <span v-if="error" role="alert">{{error}}</span>
        </template>
        <div v-else class="bp-element-list"><div v-for="(item,i) in items" :key="i" class="bp-element-entry">
          <span>{{i+1}}. {{item.hit.selector}}</span><button class="btn btn-xs btn-ghost" :disabled="busy" :aria-label="'移除元素 '+(i+1)" @click="items=items.filter(v=>v!==item);error=''">×</button>
        </div></div>
        <NInput ref="input" v-model:value="note" :type="batch?'text':'textarea'" size="small" :rows="2" :input-props="{'aria-label':'标注说明'}"
          placeholder="描述你希望 AI 关注的问题或修改建议…" @keydown.enter="e=>{if(!e.isComposing&&!e.shiftKey){e.preventDefault();insert()}}"/>
        <div class="browser-annot-card-actions">
          <button class="btn btn-sm btn-ghost" :disabled="busy" @click="batch?emit('close'):batch=true">{{batch?'退出':'继续选取'}}</button>
          <button class="btn btn-sm btn-primary" :disabled="busy||!items.length" @click="insert">添加到对话</button>
        </div>
      </section>
    </NCollapseTransition>
  </div>
</template>
<style scoped>
.browser-annot-overlay {overflow:hidden;outline:none;container-type:size}
.browser-annot-tip {pointer-events:none}
.browser-annot-tip.lower {top:auto;bottom:10px}
.bp-element-pin {pointer-events:none}
.hit,.hit-info {position:absolute;pointer-events:none}
.hit {background:rgba(59,130,246,.22);outline:2px solid #3b82f6;outline-offset:-2px;box-shadow:inset 0 0 0 1px rgba(255,255,255,.45);border-radius:2px}
.hit-info {display:grid;gap:2px;width:min(228px,100% - 16px);padding:8px 10px;transform:translateY(16px);font-size:11px;line-height:17px;
  background:var(--bg-elevated);border:1px solid var(--border);box-shadow:var(--shadow-pop);border-radius:var(--r-md)}
.hit-info.above {transform:translateY(calc(-100% - 16px))}
.hit-info strong {overflow:hidden;white-space:nowrap;text-overflow:ellipsis;color:var(--accent)}
.pick-layer {position:absolute;inset:auto 0 8px;max-height:calc(100% - 16px);pointer-events:none}
.pick-layer.above {top:8px;bottom:auto}
.pick-layer section {position:relative;cursor:default;margin-inline:auto;box-sizing:border-box;max-height:calc(100cqh - 16px);max-width:calc(100% - 16px);overflow:auto;overscroll-behavior:contain;pointer-events:auto}
.pick-layer section>* {flex-shrink:0}
.pick-layer .browser-annot-card-actions {position:sticky;bottom:0;padding-top:4px;background:var(--bg-elevated)}
</style>
