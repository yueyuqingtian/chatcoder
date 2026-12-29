<script setup lang="ts">
import {computed,ref,watch} from "vue";
import {NButton,NInput,NModal,NTag} from "naive-ui";
import {glyph} from "../design/glyph";
import type {Resource} from "./contract";
import InstalledCatalog from "./InstalledCatalog.vue";
import "./dialogs.css";

const {item:v}=defineProps<{item:Resource}>();
const icons={skill:"skills",connector:"connector",plugin:"extensions",microapp:"microapp"};
const approve=ref<"refresh"|"enable"|null>(null),operation=ref<"save"|"refresh"|null>(null);
const initial=()=>v.detail?.kind==="skill"?v.detail.trigger:"";
const draft=ref(initial()),edited=computed(()=>draft.value!==initial());
const notice=ref(""),problem=ref(false),discard=ref(false),failed=ref("");
const blocked=computed(()=>v.busy||!!operation.value);
const when=computed(()=>draft.value.slice(0,120));
const preview=computed(()=>"- "+v.name+": "+v.description.slice(0,200)+(when.value?" [触发条件: "+when.value+"]":""));
const status=computed(()=>v.kind==="microapp"?"已安装（装上即可用）":v.enabled?"已启用":"已停用");
const facts=computed(()=>[
  {label:"状态",value:status.value},{label:"来源",value:v.source},{label:"标识",value:v.name,mono:true},
  {label:"传输",value:v.detail?.kind==="connector"?v.detail.transport:"",mono:true},
  {label:v.kind==="connector"?"连接":"本机位置",value:v.detail?.path,mono:true},
].filter(row=>row.value));
watch(initial,value=>{draft.value=value;});
function edit(value:string){draft.value=value;notice.value="";discard.value=false;}
function close(){
  if(operation.value)return;
  if(approve.value){approve.value=null;return;}
  if(edited.value){discard.value=!discard.value;return;}
  v.close();
}
async function apply(action:"save"|"refresh"){
  if(blocked.value)return;
  operation.value=action;notice.value="";
  try{
    const ok=await (action==="save"?v.save?.(draft.value):v.refresh?.());
    if(!ok)throw Error();
    problem.value=false;
    notice.value=action==="save"?"已保存触发条件。":"工具清单已更新。";
  }catch{
    problem.value=true;
    notice.value=action==="save"?"未能保存，编辑内容已保留。":"未能更新，仍显示上次缓存。";
  }finally{operation.value=null;}
}
const warning=computed(()=>approve.value==="refresh"?"刷新会启动本地服务或连接已配置的远端，继续吗？":
  v.kind==="plugin"?"启用插件可能同时启用它的技能和连接器。连接器可能访问网络，继续吗？":
    "启用连接器可能启动本地服务或访问网络，继续吗？");
function confirmAction(){
  const action=approve.value;approve.value=null;
  if(action==="refresh")void apply("refresh");
  else if(action==="enable")v.toggle?.();
}
function toggle(){
  if((v.kind==="connector"||v.kind==="plugin")&&!v.enabled)approve.value="enable";
  else v.toggle?.();
}
</script>

<template>
  <NModal :show="true" preset="card" class="wb-ins-modal" :aria-label="v.title" style="width:min(620px,94vw)"
    :mask-closable="!edited" :closable="!operation" :close-on-esc="!operation" @update:show="show=>{if(!show)close()}">
    <template #header>
      <div class="wb-ins-title">
        <img v-if="v.icon&&failed!==v.icon" :src="v.icon" alt="" width="24" height="24" referrerpolicy="no-referrer" @error="failed=v.icon"/>
        <component v-else :is="glyph(icons[v.kind],21)"/>
        <span>{{ v.title }}</span><NTag size="small">{{ v.type }}</NTag>
      </div>
    </template>
    <div class="wb-ins-body">
      <p>{{ v.description||"暂无说明" }}</p>
      <dl><div v-for="fact in facts" :key="fact.label"><dt>{{ fact.label }}</dt><dd :class="{mono:fact.mono}">{{ fact.value }}</dd></div></dl>
      <template v-if="!v.detail">
        <div v-if="v.error" role="alert" class="wb-ins-line">未能读取详情。 <NButton size="small" @click="v.retry">重试</NButton></div>
        <p v-else role="status">正在读取详情…</p>
      </template>
      <section v-else-if="v.detail.kind==='skill'" class="wb-ins-trigger">
        <strong>触发条件</strong>
        <NInput type="textarea" :autosize="{minRows:2,maxRows:6}" :value="draft" :disabled="!!operation"
          :input-props="{'aria-label':'触发条件'}" placeholder="例如：任务涉及文档排版时" @update:value="edit"/>
        <div class="wb-ins-line">
          <small>AI 可见性预览 · {{ v.detail.length?"正文 "+v.detail.length+" 字符":"正文为空" }}</small>
          <small v-if="when.length<draft.length">预览仅显示前 120 字</small>
        </div>
        <pre>{{ preview }}</pre>
      </section>
      <InstalledCatalog v-else-if="v.detail.kind==='connector'" :items="v.detail.tools"/>
      <p v-if="notice" :role="problem?'alert':'status'">{{ notice }}</p>
    </div>
    <template #footer>
      <div v-if="approve" class="wb-ins-actions" role="alert">
        <span>{{ warning }}</span><NButton size="small" @click="approve=null">取消</NButton>
        <NButton size="small" type="primary" :disabled="blocked" @click="confirmAction">{{ approve==="refresh"?"确认刷新":"确认启用" }}</NButton>
      </div>
      <div v-else-if="discard" class="wb-ins-actions" role="alert">
        <span>放弃尚未保存的触发条件？</span><NButton size="small" @click="discard=false">继续编辑</NButton>
        <NButton size="small" type="error" secondary :disabled="blocked" @click="v.close">放弃并关闭</NButton>
      </div>
      <div v-else class="wb-ins-actions wb-ins-footer">
        <div class="wb-ins-footer-left">
          <NButton v-if="v.remove" size="small" type="error" secondary :disabled="blocked||edited" @click="v.remove">{{ v.kind==="plugin"?"卸载":"删除" }}</NButton>
        </div>
        <div class="wb-ins-footer-right">
          <NButton v-if="v.detail?.kind==='skill'&&edited" size="small" :disabled="blocked" @click="edit(initial())">还原</NButton>
          <NButton v-if="v.toggle" size="small" :disabled="blocked||edited" @click="toggle">{{ v.enabled?"停用":"启用" }}</NButton>
          <NButton v-if="v.refresh&&v.detail?.kind==='connector'" size="small" :disabled="blocked" :loading="operation==='refresh'"
            @click="approve='refresh'">刷新工具</NButton>
          <NButton v-if="v.launch" size="small" type="primary" :disabled="blocked" @click="v.launch">打开应用</NButton>
          <NButton v-if="v.detail?.kind==='skill'" size="small" type="primary" :disabled="blocked||!edited" :loading="operation==='save'"
            @click="apply('save')">保存触发条件</NButton>
          <NButton size="small" :disabled="!!operation" @click="close">关闭</NButton>
        </div>
      </div>
    </template>
  </NModal>
</template>
