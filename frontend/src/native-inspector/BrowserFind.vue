<script setup lang="ts">
import {ref,watch,nextTick} from "vue";
import {NCollapseTransition,NInput,type InputInst} from "naive-ui";
import Glyph from "../design/atoms/Glyph.vue";
import PassiveTip from "../design/PassiveTip.vue";
import {getFrame} from "../../../client/src/browserAgent/frames";

const props=defineProps<{session:string;tab:string;open:boolean}>();
const emit=defineEmits<{close:[]}>();
const field=ref<InputInst>(),query=ref(""),current=ref(0),total=ref(0);
const guest=()=>getFrame(props.session,props.tab)?.el;
let token=0;
function search(forward=true,fresh=true){
  const frame=guest();
  try{
    if(query.value)token=frame?.findInPage(query.value,{forward,findNext:fresh});
    else{frame?.stopFindInPage("clearSelection");token=current.value=total.value=0;}
  }catch{token=current.value=total.value=0;}
}
watch(query,()=>{if(props.open)search();});
watch([()=>props.open,()=>props.tab],([open],_,dispose)=>{
  query.value="";
  current.value=total.value=token=0;
  if(!open)return;
  const frame=guest();
  const update=(event:Event)=>{
    const match=(event as Event&{result?:{requestId:number;matches:number;activeMatchOrdinal:number;finalUpdate:boolean}}).result;
    if(match&&match.requestId===token&&match.finalUpdate){
      current.value=Math.max(0,match.activeMatchOrdinal);
      total.value=Math.max(0,match.matches);
    }
  };
  frame?.addEventListener("found-in-page",update);
  void nextTick(()=>field.value?.focus());
  dispose(()=>{
    frame?.removeEventListener("found-in-page",update);
    try{frame?.stopFindInPage("clearSelection");}catch{ /* plan-ui05-1 切换时原网页可能已经销毁。 */ }
  });
},{immediate:true});
function key(e:KeyboardEvent){
  if(e.isComposing||e.keyCode===229)return;
  if(e.key==="Enter"){e.preventDefault();search(!e.shiftKey,false);}
  if(e.key==="Escape"){e.stopPropagation();emit("close");}
}
</script>
<template>
  <NCollapseTransition :show="open">
    <div class="bp-findbar" role="search">
      <NInput ref="field" v-model:value="query" size="small" placeholder="在此页查找" :input-props="{'aria-label':'页内查找'}" @keydown="key">
        <template #prefix><Glyph name="search" :size="13"/></template>
      </NInput>
      <span class="bp-find-count" aria-live="polite">{{query?current+"/"+total:""}}</span>
      <PassiveTip v-for="(label,i) in ['上一处','下一处','关闭查找']" :key="label" :label="label">
        <button type="button" class="btn btn-xs btn-ghost btn-icon-only" :aria-label="label" :disabled="i<2&&!query" @click="i===2?emit('close'):search(i===1,false)">
          <Glyph :path="['m6 15 6-6 6 6','m6 9 6 6 6-6','M6 6l12 12M6 18 18 6'][i]" :size="13"/>
        </button>
      </PassiveTip>
    </div>
  </NCollapseTransition>
</template>
