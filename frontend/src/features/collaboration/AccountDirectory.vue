<script setup lang="ts">
import {computed,ref,watch} from "vue";
import {NInput,NTooltip,NDropdown} from "naive-ui";
import type {QuotaCard,QuotaList} from "../../room-roles/Quotas";
import {GLYPHS} from "../../../../client/src/components/iconkit/glyphs";
import Glyph from "../../design/atoms/Glyph.vue";
import QuotaMeter from "./QuotaMeter.vue";
import "../../room-roles/quotas.css";
const {view}=defineProps<{view:QuotaList}>();
const page=ref(1),query=ref(""),size=12;
const rows=computed(()=>{
  const term=query.value.trim().toLocaleLowerCase();
  return term?view.rows.filter(a=>[a.label,a.caption,a.plan].some(s=>s.toLocaleLowerCase().includes(term))):view.rows;
});
const pages=computed(()=>Math.max(1,Math.ceil(rows.value.length/size)));
const editing=computed(()=>view.rows.some(r=>r.editing));
const shown=computed(()=>rows.value.slice((page.value-1)*size,page.value*size));
watch(pages,n=>{page.value=Math.min(n,page.value);});
watch(query,()=>{page.value=1;});
function key(e:KeyboardEvent,row:QuotaCard){
  if(e.isComposing||e.keyCode===229||!["Enter","Escape"].includes(e.key))return;
  e.preventDefault();e.stopPropagation();
  if(row.busy)return;
  if(e.key==="Escape")view.cancel();
  else if(view.draft.trim())row.save();
}
</script>
<template>
  <div class="co-acct-list wb-quota-list" data-room-view="accounts">
    <div v-if="view.rows.length>size||query" class="wb-quota-toolbar">
      <NInput v-model:value="query" size="small" clearable :disabled="editing" placeholder="按备注、邮箱或套餐查找"
        :input-props="{'aria-label':'搜索 '+view.name+' 账号'}"/>
      <small role="status">{{rows.length?rows.length+" 个账号 · "+page+" / "+pages:"没有匹配的账号"}}</small>
      <div v-if="pages>1" class="co2-row">
        <button class="btn btn-ghost btn-sm" :disabled="editing||page<=1" @click="page--">上一页</button>
        <button class="btn btn-ghost btn-sm" :disabled="editing||page>=pages" @click="page++">下一页</button>
      </div>
    </div>
    <article v-for="row in shown" :key="row.id" class="co-acct-card" :data-account="row.id" :aria-label="row.label" :aria-busy="row.busy">
      <div class="co-acct-card-head">
        <div class="co-acct-ident">
          <span class="co-account-avatar" aria-hidden="true">{{Array.from(row.caption||row.label)[0]?.toUpperCase()}}</span>
          <div class="co-acct-ident-text">
            <div v-if="row.editing" class="co-acct-rename">
              <NInput size="small" :status="row.actionError?'error':undefined" :value="view.draft" :maxlength="120" autofocus :input-props="{'aria-label':'账号备注'}"
                @update:value="view.edit" @keydown="key($event,row)"/>
              <button class="btn btn-ghost btn-sm" :disabled="row.busy||!view.draft.trim()" @click="row.save">完成</button>
            </div>
            <div v-else class="co-acct-ident-row">
              <strong>{{row.label}}</strong>
              <NTooltip :delay="350" :keep-alive-on-hover="false"><template #trigger>
                <button class="btn btn-ghost btn-sm btn-icon-only" aria-label="重命名备注" :disabled="row.busy||editing" @click="row.rename"><Glyph :path="GLYPHS.edit" :size="13"/></button>
              </template>重命名备注</NTooltip>
            </div>
            <small v-if="row.caption">{{row.caption}}</small>
          </div>
        </div>
        <div class="co-acct-ops">
          <button v-if="row.activate" class="btn btn-outline btn-sm" :disabled="row.busy||row.editing" @click="row.activate">切换使用</button>
          <NTooltip v-if="row.refreshable" :delay="350" :keep-alive-on-hover="false"><template #trigger>
            <button class="btn btn-ghost btn-sm btn-icon-only" :disabled="row.busy||row.editing" :aria-label="'刷新 '+row.label+' 额度'" @click="row.refresh">
              <Glyph :path="GLYPHS.reload" :size="15" :class="{'co-spin':row.refreshing}"/>
            </button>
          </template>刷新此账号额度</NTooltip>
          <NDropdown v-if="row.remove" trigger="click" :options="[{key:'remove',label:'移除账号',props:{style:{color:'var(--error)'}}}]" @select="row.remove()">
            <button class="btn btn-ghost btn-sm btn-icon-only" :disabled="row.busy||row.editing" aria-label="账号更多操作"><Glyph :path="GLYPHS.more" :size="15"/></button>
          </NDropdown>
        </div>
      </div>
      <div v-if="row.actionError" role="alert" class="co-acct-err">{{row.actionError}}</div>
      <div class="co-quota-state">
        <span v-if="row.active" data-state="正常">当前使用</span>
        <span v-if="row.localCli">本机只读</span>
        <span v-else-if="row.snapshotOnly">只读快照</span>
        <span v-if="row.plan">{{row.plan}}</span>
        <span v-if="row.status&&row.status!==row.plan" :data-state="row.status">{{row.status}}</span>
        <small>{{[row.stale,row.updated].filter(Boolean).join(' · ')}}</small>
      </div>
      <QuotaMeter :row="row"/>
      <small v-if="row.snapshotNote" class="co-acct-err">{{row.snapshotNote}}</small>
      <div v-if="row.error" role="alert" class="co-acct-err">
        <span>{{row.error}}</span><button v-if="row.refreshable&&!row.editing" class="btn btn-outline btn-sm" :disabled="row.busy" @click="row.refresh">重试</button>
      </div>
    </article>
  </div>
</template>
