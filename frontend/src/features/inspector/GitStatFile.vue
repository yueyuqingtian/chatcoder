<script setup lang="ts">
import {computed,nextTick,ref,watch} from "vue";
import {NCollapseTransition} from "naive-ui";
import type {GitPort,FileChange} from "../../panels/git/contract";
import GitTip from "./GitTip.vue";
import GitCount from "./GitCount.vue";
import GitDiffMount from "./GitDiffMount.vue";
import GitAction from "./GitAction.vue";
const props=defineProps<{p:GitPort;f:FileChange;stash?:boolean}>();
const parts=computed(()=>props.p.path(props.f.path));
const opened=computed(()=>props.p.file===props.f.path);
const row=ref<HTMLElement>();
function toggle(){
  if(props.stash)props.p.openStashFile(props.f.path);
  else props.p.openCommitFile(props.f.path);
}
watch(opened,async show=>{
  if(!show)return;
  await nextTick();
  if(opened.value)row.value?.scrollIntoView({block:"nearest",inline:"nearest",behavior:"smooth"});
});
</script>
<template>
  <li>
    <GitTip :label="f.path">
      <button ref="row" type="button" class="gp-row-main gp-cv-file" :class="{'is-active':opened}"
        :aria-expanded="opened" :aria-label="'查看差异 '+f.path+'，'+p.label(f.code)" @click="toggle">
        <span class="gp-file-ic"><component :is="p.fileGlyph(parts.name)"/></span><span class="gp-name">{{parts.name}}</span>
        <span v-if="parts.dir" class="gp-dir">{{parts.dir}}</span>
        <span class="gp-state" :class="'is-'+f.code.toLowerCase()" :aria-label="p.label(f.code)">{{f.code==='?'?'U':f.code}}</span>
        <GitCount :value="f"/>
      </button>
    </GitTip>
    <NCollapseTransition :show="opened">
      <div class="gp-diff-inline">
        <div class="gp-diff-actions">
          <GitAction v-if="f.code!=='D'" label="打开文件" @activate="p.openFile(f.path)"/>
          <GitAction label="自动换行" :pressed="p.wrap" @activate="p.toggleWrap()"/>
        </div>
        <GitDiffMount v-if="opened" :key="f.path" :p="p"/>
      </div>
    </NCollapseTransition>
  </li>
</template>
