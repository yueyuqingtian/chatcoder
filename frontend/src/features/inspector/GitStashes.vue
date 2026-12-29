<script setup lang="ts">
import {NCollapseTransition} from "naive-ui";
import type {GitPort} from "../../panels/git/contract";
import DadaEmpty from "../../design/DadaEmpty.vue";
import Glyph from "../../design/atoms/Glyph.vue";
import GitWindow from "./GitWindow.vue";
import GitCount from "./GitCount.vue";
import GitStatFile from "./GitStatFile.vue";
import GitStamp from "./GitStamp.vue";
import GitDiffMount from "./GitDiffMount.vue";
import GitTip from "./GitTip.vue";
import GitAction from "./GitAction.vue";
import {icon} from "./GitIcons";
defineProps<{p:GitPort}>();
</script>
<template>
  <div class="gp-subview">
    <div class="gp-subview-bar"><span class="gp-subview-hint">{{p.stashes.length?'共 '+p.stashes.length+' 条贮藏':'暂存工作区未提交的改动'}}</span>
      <div class="gp-subview-bar-ops"><GitAction label="刷新贮藏列表" :path="icon.refresh" :disabled="p.stashBusy" @activate="p.refreshStash()"/>
        <GitAction label="新建贮藏" :disabled="!!p.busy||!p.state||p.state.clean" @activate="p.addStash()"/></div></div>
    <div v-if="p.stashes.length" class="gp-subview-scroll"><ul class="gp-stash-list"><GitWindow :rows="p.stashes" :row-key="r=>r.sha"
      :active="p.stashes.findIndex(s=>s.index===p.expanded)" v-slot="{row:s}">
      <li class="gp-stash-item" :class="{'is-open':p.expanded===s.index}"><div class="gp-stash-head">
        <button class="gp-stash-toggle" type="button" :aria-expanded="p.expanded===s.index" @click="p.toggleStash(s.index)">
          <span class="gp-stash-caret" :class="{'is-open':p.expanded===s.index}" aria-hidden="true"><Glyph :size="12" :path="icon.right"/></span>
          <span class="gp-stash-info">
            <GitTip :label="s.message"><span class="gp-stash-msg">{{s.message}}</span></GitTip>
            <span class="gp-stash-top">
              <span class="gp-stash-ref">{{s.ref}}</span>
              <span v-if="s.branch" class="gp-ref is-branch">{{s.branch}}</span>
              <GitStamp :p="p" :date="s.date"/>
            </span>
          </span>
        </button><div class="gp-stash-ops">
          <GitAction :label="'应用 '+s.ref" path="M4 13v7h16v-7M12 3v12m-5-5 5 5 5-5" :disabled="!!p.busy" note="应用并保留贮藏" @activate="p.restore('apply',s.index)"/>
          <GitAction :label="'弹出 '+s.ref" path="M4 13v7h16v-7M12 15V3m-5 5 5-5 5 5" :disabled="!!p.busy" note="应用成功后移除贮藏" @activate="p.restore('pop',s.index)"/>
          <GitAction :label="'删除 '+s.ref" :path="icon.remove" :disabled="!!p.busy" @activate="p.pending({kind:'stash-drop',index:s.index,refName:s.ref,message:s.message})"/>
        </div></div>
        <NCollapseTransition :show="p.expanded===s.index"><div class="gp-stash-detail">
          <div v-if="p.loadingIndex===s.index" class="gp-diff-note" role="status">读取文件变更…</div>
          <template v-else-if="p.expanded===s.index&&p.stashDetail">
            <div class="gp-stash-stat"><span>{{p.stashDetail.files.length}} 个文件<GitCount :value="p.stashDetail" separator/></span>
              <GitAction :label="p.stashAll?'收起全部差异':'查看全部差异'" :pressed="p.stashAll" @activate="p.openStashFile(null)"/>
            </div>
            <NCollapseTransition :show="p.stashAll">
              <div class="gp-diff-inline"><GitDiffMount v-if="p.stashAll" :p="p"/></div>
            </NCollapseTransition>
            <ul class="gp-stash-files"><GitWindow :key="'stash:'+s.sha" :rows="p.stashDetail.files" :row-key="r=>r.path"
              :active="p.file?p.stashDetail.files.findIndex(f=>f.path===p.file):-1" v-slot="{row}">
              <GitStatFile :p="p" :f="row" stash/></GitWindow></ul>
          </template><div v-else class="gp-diff-note" role="status">暂无变更详情</div>
        </div></NCollapseTransition>
      </li>
    </GitWindow></ul></div><div v-else-if="p.stashBusy" class="gp-diff-note" role="status">读取贮藏列表…</div>
    <div v-else class="gp-empty-wrap"><DadaEmpty size="sm" heading="还没有贮藏记录"
      :body="p.state&&!p.state.clean?'可把当前未提交改动暂存到贮藏栈，稍后再恢复':'工作区当前没有未提交改动'">
      <template v-if="p.state&&!p.state.clean" #default><GitAction label="贮藏当前改动" :disabled="!!p.busy" @activate="p.addStash()"/></template>
    </DadaEmpty></div>
  </div>
</template>
