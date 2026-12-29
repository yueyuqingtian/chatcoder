<script setup lang="ts">
import {computed,nextTick,ref,watch} from "vue";
import {NCollapseTransition} from "naive-ui";
import type {GitPort,Row} from "../../panels/git/contract";
import GitAction from "./GitAction.vue";
import GitTip from "./GitTip.vue";
import GitDiffMount from "./GitDiffMount.vue";
import {icon} from "./GitIcons";
const props=defineProps<{p:GitPort;r:Row}>();
const path=computed(()=>props.p.path(props.r.path));
const staged=computed(()=>props.r.section==="staged"),unknown=computed(()=>props.r.section==="untracked"),exists=computed(()=>props.r.code!=="D");
const opened=computed(()=>props.p.select?.section===props.r.section&&props.p.select.path===props.r.path);
const row=ref<HTMLElement>();
watch(opened,async show=>{
  if(!show)return;
  await nextTick();
  if(opened.value)row.value?.scrollIntoView({block:"nearest",inline:"nearest",behavior:"smooth"});
});
const fullName=computed(()=>props.r.oldPath?props.r.oldPath+" → "+props.r.path:props.r.path);
const button=computed(()=>staged.value?"取消暂存":"暂存");
function change(){if(staged.value)props.p.unstage([props.r.path]);else props.p.stage([props.r.path]);}
function discard(){const {r,p}=props;p.pending({kind:"discard",paths:unknown.value?[]:[r.path],untracked:unknown.value?[r.path]:[],label:r.path});}
</script>
<template>
  <div class="gp-row-wrap">
    <div ref="row" class="gp-row" :class="{'is-active':opened}">
      <GitTip :label="fullName"><button type="button" class="gp-row-main" :aria-expanded="opened"
        :aria-label="'查看差异 '+fullName+'，'+p.label(r.code)" @click="p.openDiff(r.section,r.path)">
        <span class="gp-file-ic"><component :is="p.fileGlyph(path.name)" /></span>
        <span class="gp-file-text"><span class="gp-name">{{path.name}}</span><span v-if="path.dir||r.oldPath" class="gp-dir">
          {{path.dir.slice(0,-1)+(r.oldPath?' ← '+r.oldPath:'')}}</span></span>
        <span class="gp-state" :class="'is-'+(unknown?'untracked':r.code.toLowerCase())" :aria-label="p.label(r.code)">{{r.code==='?'?'U':r.code}}</span>
      </button></GitTip>
      <span class="gp-row-ops">
        <GitAction v-if="exists" :label="'在文件面板中打开 '+path.name" :path="icon.external" @activate="p.openFile(r.path)"/>
        <GitAction v-if="!staged" :label="(unknown?'删除 ':'放弃更改 ')+path.name" :path="unknown?icon.remove:icon.undo" :disabled="!!p.busy" @activate="discard"/>
        <GitAction :label="button+' '+path.name" :path="staged?icon.minus:icon.plus" :disabled="!!p.busy" @activate="change"/>
      </span>
    </div>
    <!-- plan-r0108-13：内联差异区补齐平滑折叠过渡。 -->
    <NCollapseTransition :show="opened"><div class="gp-diff-inline"><div class="gp-diff-actions">
      <GitAction v-if="p.compare" label="并排对比" @activate="p.compare?.(r.path,staged)"/>
      <GitAction v-if="exists" label="打开文件" @activate="p.openFile(r.path)"/><GitAction :label="button" :disabled="!!p.busy" @activate="change"/>
      <GitAction label="自动换行" :pressed="p.wrap" @activate="p.toggleWrap()"/>
    </div><GitDiffMount v-if="opened" :p="p"/></div></NCollapseTransition>
  </div>
</template>
