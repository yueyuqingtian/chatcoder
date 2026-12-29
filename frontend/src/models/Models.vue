<script setup lang="ts">
import DadaMascot from "../design/DadaMascot.vue";
import {computed,nextTick,onBeforeUnmount,ref,watch} from "vue";
import {NButton,NInput,NSwitch,NTooltip,NCollapseTransition,type InputInst} from "naive-ui";
import type {Actions,Catalog} from "./contract";
import Providers from "./Providers.vue";
import SupplierAvatar from "./SupplierAvatar.vue";
import ModelList from "./ModelList.vue";
import "./models.css";
import "../design-support/model-directory.css";

const props=defineProps<{view:Catalog;actions:Actions}>();
const p=computed(()=>props.view.selected);
/** 只在详情栏内编辑时观察几何变化。手动滚走表示要看别处，不抢滚动；
 * 切换单双栏时只移动详情栏本身，不触发页面滚动、重聚焦或重建输入框。 */
function followDetailEditor(){
  let stop:(()=>void)|undefined;
  function clear(){stop?.();stop=undefined;}
  onBeforeUnmount(clear);
  function focus(event:FocusEvent){
    clear();
    const host=event.currentTarget,field=event.target;
    if(!(host instanceof HTMLElement)||!(field instanceof HTMLElement))return;
    if(!field.matches('textarea,input:not([type]),input:is([type=text],[type=password],[type=search],[type=number],[type=url])'))return;
    if(typeof ResizeObserver==="undefined")return;
    let width=host.clientWidth,height=host.clientHeight,frame=0,visible=true;
    const scroll=()=>{
      if(frame||width!==host.clientWidth||height!==host.clientHeight)return;
      const area=host.getBoundingClientRect(),rect=field.getBoundingClientRect();
      visible=rect.bottom>area.top&&rect.top<area.bottom;
    };
    const observer=new ResizeObserver(()=>{
      if(frame||width===host.clientWidth&&height===host.clientHeight)return;
      frame=requestAnimationFrame(()=>{
        frame=0;
        width=host.clientWidth;height=host.clientHeight;
        if(!visible||document.activeElement!==field||!host.contains(field)||!height)return;
        const rect=field.getBoundingClientRect(),box=host.getBoundingClientRect();
        if(!rect.height||rect.height>height)return;
        // 有明确的模型检索词时，尽量让第一条结果也在视野内；空间不够则优先保住输入框。
        const match=field instanceof HTMLInputElement&&field.value.trim()
          ?field.closest(".wb-model-list")?.querySelector<HTMLElement>("[data-model]")?.getBoundingClientRect()
          :undefined;
        const end=match&&match.top>=rect.bottom&&match.bottom-rect.top<=height-8?match.bottom:rect.bottom;
        const gap=Math.min(12,(height-(end-rect.top))/2);
        if(rect.top<box.top+gap)host.scrollTop+=rect.top-box.top-gap;
        else if(end>box.bottom-gap)host.scrollTop+=end-box.bottom+gap;
      });
    });
    observer.observe(host);
    host.addEventListener("scroll",scroll,{passive:true});
    stop=()=>{
      observer.disconnect();
      host.removeEventListener("scroll",scroll);
      if(frame)cancelAnimationFrame(frame);
    };
  }
  return {onFocusin:focus,onFocusout:clear};
}
const name=ref(""),renaming=ref(false),input=ref<InputInst>(),details=ref<HTMLElement>(),list=ref<HTMLElement>();
const keepEditor=followDetailEditor();
const managing=ref(false);
const selected=()=>props.view.selected;
let composing=false;
function compositionStart(){composing=true;}
function compositionEnd(){composing=false;}
watch(()=>selected()?.id,()=>{
  keepEditor.onFocusout();
  managing.value=false;
  renaming.value=false;
  composing=false;
  if(details.value)details.value.scrollTop=0;
});
function edit(){
  name.value=selected()?.name||"";
  renaming.value=true;
  void nextTick(()=>{input.value?.focus();input.value?.select();});
}
function finish(save=true){
  if(!renaming.value)return;
  renaming.value=false;
  composing=false;
  const v=name.value.trim();
  if(save&&v&&v!==selected()?.name)props.actions.rename(v);
}
function key(e:KeyboardEvent){
  if(e.key!=="Escape"&&e.key!=="Enter")return;
  e.stopPropagation();
  if(composing||e.isComposing||e.keyCode===229)return;
  e.preventDefault();
  finish(e.key==="Enter");
}
function attach(el:unknown){props.actions.connection(el instanceof HTMLElement?el:null);}
// 连接表单保留在原节点。来回切换不重建输入框、丢失筛选词或提交配置。
function changeMode(){
  managing.value=!managing.value;
  void nextTick(()=>{
    if(details.value)details.value.scrollTop=0;
    if(managing.value)list.value?.focus({preventScroll:true});
  });
}
</script>

<template>
  <div class="wb-models" :data-empty="!view.suppliers.length">
    <Providers v-if="view.suppliers.length" :view="view" :actions="actions"/>
    <section ref="details" class="wb-model-detail" aria-label="供应商详情" @focusin="keepEditor.onFocusin" @focusout="keepEditor.onFocusout">
      <div v-if="view.list==='error'" role="alert">供应商加载失败。<NButton size="small" @click="actions.refresh()">重试</NButton></div>
      <template v-if="!p">
        <p v-if="view.list==='loading'" role="status">读取供应商…</p>
        <div v-else-if="view.list!=='error'" class="wb-model-empty">
          <DadaMascot variant="sketch" :size="56"/><strong>还没有模型供应商</strong><p>添加供应商并填好 URL / Key，嗒嗒就能用它来回答你</p>
          <NButton size="small" type="primary" @click="actions.createSupplier()">添加供应商</NButton>
        </div>
      </template>
      <template v-else>
        <div class="wb-model-line wb-model-head">
          <SupplierAvatar :supplier="p" :size="38"/>
          <div class="wb-model-title">
            <div class="wb-setting-actions">
              <NInput v-if="renaming" ref="input" v-model:value="name" @blur="finish()" @keydown="key"
                :input-props="{'aria-label':'供应商名称',onCompositionstart:compositionStart,onCompositionend:compositionEnd}"/>
              <template v-else>
                <strong>{{p.name}}</strong>
                <NTooltip :delay="400">
                  <template #trigger>
                    <NButton size="tiny" quaternary circle aria-label="重命名" @click="edit">
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <path d="M12 20h9M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/>
                      </svg>
                    </NButton>
                  </template>
                  重命名供应商
                </NTooltip>
              </template>
            </div>
            <small>{{p.formatLabel}} · {{view.loading?"读取中":view.failed?"模型读取失败":view.items.length+" 个模型"}}{{p.status==="off"?" · 已禁用":p.status==="warn"?" · 等待登录":""}}</small>
          </div>
          <div class="wb-setting-actions wb-model-tools">
            <NTooltip>
              <template #trigger>
                <NButton size="small" class="wb-model-mode" :disabled="view.loading"
                  :aria-controls="'model-source-'+p.id" :aria-expanded="!managing" @click="changeMode">
                  {{managing?"连接设置":"管理模型"}}
                </NButton>
              </template>
              {{managing?"展开连接与代理配置":"收起连接与代理配置，专注模型列表"}}
            </NTooltip>
            <span class="wb-model-power">
              <small aria-hidden="true">{{p.active?"启用":"停用"}}</small>
              <NSwitch aria-label="启用该供应商" :value="p.active" @update:value="actions.enableSupplier"/>
            </span>
            <NButton size="small" type="error" quaternary aria-label="删除供应商" @click="actions.removeSupplier()">删除</NButton>
          </div>
        </div>
        <p v-if="view.loading" role="status">正在加载供应商配置…</p>
        <template v-else>
          <NCollapseTransition :show="!managing" display-directive="show">
            <div :id="'model-source-'+p.id" :ref="attach" class="wb-model-connection"/>
          </NCollapseTransition>
          <div ref="list" class="wb-model-body" :data-mode="managing?'manage':'setup'" tabindex="-1">
            <ModelList :key="p.id" :view="view" :actions="actions"/>
          </div>
        </template>
      </template>
    </section>
  </div>
</template>
