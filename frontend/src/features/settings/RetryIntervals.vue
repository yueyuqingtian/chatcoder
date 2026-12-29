<script setup lang="ts">
import {computed,nextTick,onBeforeUnmount,onMounted,ref,useTemplateRef,watch} from "vue";
import {NPopover} from "naive-ui";
import SettingIcon from "../../design/atoms/SettingIcon.vue";
const p=defineProps<{items:string[];label:string;change:(values:string[])=>void}>();
const box=useTemplateRef<HTMLDivElement>("box"), measure=useTemplateRef<HTMLElement>("measure");
const field=useTemplateRef<HTMLInputElement>("field"), trigger=useTemplateRef<HTMLButtonElement>("trigger");
const draft=ref(""), error=ref(""), count=ref(p.items.length), open=ref(false);
const hidden=computed(()=>p.items.slice(count.value));
let obs:ResizeObserver|undefined, alive=false;
const pill="ui-badge bd-sm bd-neutral bd-outline ui-taginput-tag";
// 用同字号、同内距的隐藏徽标测量。先留出 72px 可编辑输入位，再放实际容得下的标签。
function fit(){
  const el=box.value, ruler=measure.value;
  if(!alive||!el?.clientWidth||!ruler)return;
  const cs=getComputedStyle(el),gap=parseFloat(cs.columnGap)||6;
  const available=el.clientWidth-(parseFloat(cs.paddingLeft)||0)-(parseFloat(cs.paddingRight)||0);
  const sizes=Array.from(ruler.querySelectorAll<HTMLElement>("[data-measure-tag]"),e=>e.offsetWidth);
  const sum=sizes.reduce((a,b)=>a+b,0);
  if(sum+gap*sizes.length+73<=available){count.value=sizes.length;open.value=false;return;}
  let used=72+(ruler.querySelector<HTMLElement>("[data-measure-badge]")?.offsetWidth||34)+gap+1, n=0;
  for(const width of sizes){if(used+gap+width>available)break;used+=gap+width;n++;}
  count.value=n;
  if(!hidden.value.length)open.value=false;
}
function close(back=false){open.value=false;if(back)nextTick(()=> (trigger.value??field.value)?.focus());}
function remove(index:number){if(index>=0&&index<p.items.length){error.value="";p.change(p.items.filter((_,i)=>i!==index));}}
function commit(){
  const v=draft.value.trim();if(!v)return;
  if(p.items.length>=20){error.value="最多添加 20 个";return;}
  if(!/^\d+$/.test(v)){error.value="请输入整数秒数（0–3600）";return;}
  if(Number(v)>3600){error.value="最长 3600 秒";return;}
  p.change([...p.items,v]);draft.value="";error.value="";
}
function keys(e:KeyboardEvent){
  if(e.isComposing||e.keyCode===229)return;
  if(e.key==="Enter"){e.preventDefault();commit();}
  else if(e.key==="Backspace"&&!draft.value&&p.items.length){e.preventDefault();remove(p.items.length-1);}
  else if(e.key==="Escape"&&open.value){e.stopPropagation();close(true);}
}
onMounted(()=>{alive=true;fit();obs=new ResizeObserver(fit);if(box.value)obs.observe(box.value);
  if(measure.value)obs.observe(measure.value);void document.fonts?.ready.then(fit);});
onBeforeUnmount(()=>{alive=false;obs?.disconnect();});
watch(()=>p.items.join(","),()=>nextTick(fit));
</script>
<template>
  <div class="ui-taginput-wrap" style="width:min(260px,100%)">
    <div ref="box" class="ui-input ui-taginput" :aria-invalid="error?true:undefined" @click.self="field?.focus()">
      <span v-for="(sec,i) in items.slice(0,count)" :key="i+':'+sec" :class="pill">
        {{sec}} 秒<button type="button" class="ui-taginput-x" :aria-label="'移除 '+sec+' 秒'" @click.stop="remove(i)"><SettingIcon name="close" :size="10"/></button>
      </span>
      <NPopover v-if="hidden.length" :show="open" trigger="manual" placement="bottom-end" @clickoutside="close()">
        <template #trigger><button ref="trigger" type="button" class="ui-taginput-overflow" :aria-expanded="open" :aria-label="'还有 '+hidden.length+' 个标签，点击查看'" @click="open=!open" @keydown.esc.stop="close(true)">+{{hidden.length}}</button></template>
        <div aria-label="被折叠的标签" @keydown.esc.stop="close(true)">
          <div class="ui-taginput-pop-title">另有 {{hidden.length}} 个标签</div>
          <div class="ui-taginput-pop-list"><div v-for="(sec,i) in hidden" :key="i+':'+sec" class="ui-taginput-pop-row">
            <span class="ui-taginput-pop-label">{{sec}} 秒</span>
            <button type="button" class="ui-taginput-x" :aria-label="'移除 '+sec+' 秒'" @click="remove(count+i)"><SettingIcon name="close" :size="12"/></button>
          </div></div>
        </div>
      </NPopover>
      <input ref="field" v-model="draft" class="ui-taginput-field" :aria-label="label" :disabled="items.length>=20"
             :placeholder="items.length>=20?'已达上限 20 个':items.length?'':'输入秒数，回车添加'"
             :aria-invalid="error?true:undefined" @input="error=''" @keydown="keys"/>
    </div>
    <small v-if="error" class="ui-taginput-error" role="alert">{{error}}</small>
    <div class="ui-taginput-measure" aria-hidden="true" inert><div ref="measure" class="ui-taginput-measure-row">
      <span v-for="(sec,i) in items" :key="i" :class="pill" data-measure-tag>{{sec}} 秒<span class="ui-taginput-x"/></span>
      <span class="ui-taginput-overflow" data-measure-badge>+{{items.length}}</span>
    </div></div>
  </div>
</template>