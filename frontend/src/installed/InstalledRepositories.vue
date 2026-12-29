<script setup lang="ts">
import {computed,ref,watch} from "vue";
import {NButton,NInput,NModal,NPagination} from "naive-ui";
import type {Repository,RepositoryList} from "./contract";

const {view:v}=defineProps<{view:RepositoryList}>();
const repoPage=ref(1),skillPage=ref(1),forget=ref<Repository|null>(null),size=12;
watch(()=>v.repos.length,n=>{repoPage.value=Math.max(1,Math.min(repoPage.value,Math.ceil(n/size)));});
watch(()=>v.selected?.title,()=>{skillPage.value=1;});
const disabled=computed(()=>v.busy||v.loading||!!forget.value);
const visible=computed(()=>v.repos.slice((repoPage.value-1)*size,repoPage.value*size));
const selected=computed(()=>v.selected?.items.slice((skillPage.value-1)*size,skillPage.value*size));
function close(){if(forget.value)forget.value=null;else if(!v.busy)v.close();}
function apply(){const item=forget.value;forget.value=null;item?.forget();}
</script>

<template>
  <NModal :show="true" preset="card" title="技能仓库" class="wb-ins-modal" style="width:min(680px,94vw)"
    :mask-closable="false" :closable="!v.busy" :close-on-esc="!v.busy" @update:show="show=>{if(!show)close()}">
    <div class="wb-ins-body">
      <p>添加 Git 仓库，同步后按需导入技能。仅添加你信任的来源。</p>
      <div class="wb-ins-line">
        <NInput :value="v.url" :disabled="disabled" clearable placeholder="https://github.com/user/skills.git"
          :input-props="{'aria-label':'技能仓库地址',spellcheck:false,autocomplete:'off'}" @update:value="v.edit"/>
        <NButton size="small" type="primary" :disabled="disabled||!v.url.trim()" @click="v.create">添加</NButton>
      </div>
      <p v-if="v.loading" role="status">正在读取仓库…</p>
      <div v-else-if="v.error" class="wb-ins-line" role="alert">读取仓库失败。 <NButton size="small" :disabled="disabled" @click="v.retry">重试</NButton></div>
      <ul v-else-if="visible.length">
        <li v-for="r in visible" :key="r.id" class="wb-ins-line">
          <div class="wb-ins-data"><strong>{{ r.name }}</strong><small>{{ r.origin }}{{ r.count==null?"":" · "+r.count+" 个技能" }}</small></div>
          <NButton size="small" :disabled="disabled" @click="r.sync">同步</NButton>
          <NButton size="small" type="error" secondary :disabled="disabled" @click="forget=r">移除仓库</NButton>
        </li>
      </ul>
      <p v-else>暂无技能仓库</p>
      <NPagination v-if="v.repos.length>size" v-model:page="repoPage" size="small" :page-size="size" :item-count="v.repos.length" :page-slot="5"/>
      <section v-if="v.selected&&selected">
        <strong>{{ v.selected.title }} · 可导入技能 {{ v.selected.items.length }}</strong>
        <ul v-if="selected.length">
          <li v-for="s in selected" :key="s.name" class="wb-ins-line">
            <div class="wb-ins-data"><strong>{{ s.label }}</strong><small>{{ s.description }}</small></div>
            <NButton size="small" type="primary" :disabled="disabled" @click="s.add">导入</NButton>
          </li>
        </ul>
        <p v-else>该仓库未发现可导入技能</p>
        <NPagination v-if="v.selected.items.length>size" v-model:page="skillPage" size="small" :page-size="size"
          :item-count="v.selected.items.length" :page-slot="5"/>
      </section>
      <p v-if="v.busy" role="status">正在处理仓库操作…</p>
    </div>
    <template #footer>
      <div v-if="forget" role="alert" class="wb-ins-actions">
        <span>确定移除仓库「{{ forget.name }}」？</span><NButton size="small" @click="forget=null">取消</NButton>
        <NButton size="small" type="error" secondary :disabled="v.busy" @click="apply">确认移除</NButton>
      </div>
      <div v-else class="wb-ins-actions"><NButton size="small" :disabled="v.busy" @click="close">关闭</NButton></div>
    </template>
  </NModal>
</template>
