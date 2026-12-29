<script setup lang="ts">
import {computed} from "vue";
import {NCheckbox,NInput} from "naive-ui";
import type {GitPort} from "../../panels/git/contract";
import GitAction from "./GitAction.vue";
import GitMoreMenu from "./GitMoreMenu.vue";
import GitTip from "./GitTip.vue";
const props=defineProps<{p:GitPort}>();
const count=computed(()=>props.p.message.split("\n",1)[0].length);
const items=computed(()=>[{label:"撤销上次提交 (Soft Reset)…",use:()=>props.p.pending({kind:"reset-soft"})},
  {label:"贮藏当前改动…",use:props.p.addStash,disabled:props.p.state?.clean}]);
// 输入法确认候选词不是提交。只在本会话可提交时消费快捷键。
function shortcut(e:KeyboardEvent){if(!e.isComposing&&e.keyCode!==229&&e.key==="Enter"&&(e.ctrlKey||e.metaKey)&&props.p.allowed){
  e.preventDefault();props.p.submit(false);
}}
</script>
<template>
  <div class="gp-commit">
    <NInput :value="p.message" :rows="2" type="textarea" :input-props="{'aria-label':'提交信息'}"
      :placeholder="p.staged>0||p.amend?'填写提交信息（Ctrl+Enter 提交）':'先暂存要提交的文件'" @update:value="p.setMessage" @keydown="shortcut"/>
    <div class="gp-commit-guidance"><GitAction label="填入提交说明" :disabled="!!p.busy||!!p.message.trim()||!p.staged" @activate="p.setMessage('更新 '+(p.single??p.staged+' 个文件'))"/>
      <span :class="{'is-long':count>72}">首行 {{count}} / 72</span></div>
    <div class="gp-commit-foot"><GitTip label="把这次改动并入上一次提交，不新增提交记录">
      <NCheckbox size="small" :checked="p.amend" :disabled="!!p.busy" label="修改上次提交" @update:checked="p.setAmend"/>
    </GitTip><div class="gp-commit-actions">
      <GitAction :label="'提交'+(p.staged?'（'+p.staged+'）':'')" :disabled="!p.allowed" :busy="p.busy==='commit'" @activate="p.submit(false)"/>
      <GitAction label="提交并推送" :disabled="!p.allowed" primary :busy="p.busy==='commit-push'" @activate="p.submit(true)"/>
      <GitMoreMenu label="更多提交操作" :items="items" :disabled="!!p.busy"/>
    </div></div>
  </div>
</template>
