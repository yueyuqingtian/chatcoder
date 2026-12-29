<script setup lang="ts">
import {computed,nextTick,ref} from "vue";
import {NPopover} from "naive-ui";
import type {GitPort} from "../../panels/git/contract";
import Glyph from "../../design/atoms/Glyph.vue";
import GitWindow from "./GitWindow.vue";
import GitBranchList from "./GitBranchList.vue";
import GitAction from "./GitAction.vue";
import {icon} from "./GitIcons";
const props=defineProps<{p:GitPort;kind:"repo"|"branch";active:boolean}>();
const emit=defineEmits<{toggle:[show:boolean]}>();
const repo=computed(()=>props.kind==="repo");
const name=computed(()=>repo.value?(props.p.repos.find(r=>r.rel===props.p.repo)?.name??"仓库"):(props.p.state?.detached?"游离 "+props.p.state.oid:props.p.state?.branch??"—"));
const label=computed(()=>(repo.value?"切换仓库，当前 ":"切换分支，当前 ")+name.value);
const trigger=ref<HTMLButtonElement>(),sheet=ref<HTMLElement>();
function mount(){void nextTick(()=>sheet.value?.focus());}
function escape(){emit("toggle",false);void nextTick(()=>trigger.value?.focus());}
function selectRepo(key:string){emit("toggle",false);props.p.selectRepo(key);}
function newBranch(){emit("toggle",false);props.p.addBranch();}
</script>
<template>
  <NPopover trigger="manual" :show="active" placement="bottom-start" class="wb-git-popup" :show-arrow="false"
    :style="{padding:'4px',width:'min(320px,89vw)'}" @clickoutside="emit('toggle',false)">
    <template #trigger><button ref="trigger" type="button" :class="[repo?'gp-repo-btn':'gp-branch-btn',{'is-open':active}]"
      aria-haspopup="dialog" :aria-expanded="active" :aria-label="label" @click="emit('toggle',!active)">
      <Glyph :name="repo?'index':'worktrees'" :size="14" /><span :class="repo?'gp-repo-name':'gp-branch-label'">{{name}}</span><Glyph :path="icon.down" :size="11"/>
    </button></template>
    <div ref="sheet" class="wb-git-sheet" role="dialog" :aria-label="label" tabindex="-1" @vue:mounted="mount" @keydown.esc.prevent.stop="escape">
      <GitWindow v-if="repo" :rows="p.repos" :row-key="r=>r.rel" v-slot="{row:r}">
        <button type="button" class="wb-git-repo" :aria-current="r.rel===p.repo" @click="selectRepo(r.rel)">
          <strong>{{r.name}}</strong><span v-if="r.rel&&r.rel!==r.name">{{r.rel}}</span>
          <span>{{r.detached?'游离 HEAD':r.branch??'—'}} · {{r.changes?r.changes+' 个改动':'无改动'}}</span>
        </button>
      </GitWindow>
      <template v-else><GitBranchList :p="p" popup @close="emit('toggle',false)"/><GitAction label="新建分支" :disabled="!!p.busy" @activate="newBranch"/></template>
    </div>
  </NPopover>
</template>
