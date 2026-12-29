<script setup lang="ts">
import {computed,ref} from "vue";
import type {GitPort} from "../../panels/git/contract";
import GitViews from "../../panels/git/GitViews.vue";
import GitScope from "./GitScope.vue";
import GitChanges from "./GitChanges.vue";
import GitHistory from "./GitHistory.vue";
import GitBranchList from "./GitBranchList.vue";
import GitStashes from "./GitStashes.vue";
import GitSearch from "./GitSearch.vue";
import GitTip from "./GitTip.vue";
import GitAction from "./GitAction.vue";
import {icon} from "./GitIcons";
import "../../panels/git/git.css";
import "./GitParity.css";
const props=defineProps<{port:GitPort}>();
const p=computed(()=>props.port),ahead=computed(()=>p.value.state?.ahead??0),behind=computed(()=>p.value.state?.behind??0);
const why=computed(()=>!p.value.state?"仓库状态未就绪":p.value.busy?"正在同步…":"");
type Popup="repo"|"branch";
const active=ref<Popup|null>(null);
// 两个弹层互斥。关闭旧弹层的延迟事件不能关掉刚打开的新弹层。
function toggle(key:Popup,show:boolean){
  if(!show&&active.value!==key)return;
  active.value=show?key:null;
  if(show){if(key==="repo")p.value.moreRepos();else p.value.loadBranches();}
}
</script>
<template>
  <div class="gp-panel wb-git">
    <div class="gp-head"><div class="gp-head-scope">
      <div v-if="p.repos.length>1" class="gp-repo-wrap"><GitScope :p="p" kind="repo" :active="active==='repo'" @toggle="toggle('repo',$event)"/></div>
      <div class="gp-branch-wrap"><GitScope :p="p" kind="branch" :active="active==='branch'" @toggle="toggle('branch',$event)"/>
        <GitTip v-if="ahead||behind" :label="'领先 '+ahead+' · 落后 '+behind"><span class="gp-sync-chip">
          <span v-if="ahead" class="gp-up">↑{{ahead}}</span><span v-if="behind" class="gp-down">↓{{behind}}</span></span></GitTip>
      </div>
    </div>
    <div class="gp-head-ops">
      <GitAction label="抓取远端更新" path="M2 12h20m-10-10a10 10 0 1 1-.01 0M12 2c-5 5-5 15 0 20 5-5 5-15 0-20"
        :disabled="!!why" :note="why||'抓取远端更新（不合并到本地）'" :busy="p.busy==='fetch'" @activate="p.sync('fetch')"/>
      <GitAction label="拉取并合并远端更新" path="M12 3v13m-5-5 5 5 5-5M5 20h14" :disabled="!!why"
        :note="why||(behind?'拉取并合并 '+behind+' 个远端提交':'拉取并合并远端更新')" :busy="p.busy==='pull'" @activate="p.sync('pull')"/>
      <span class="gp-push-wrap"><GitAction label="推送当前分支" path="M12 20V4m-7 7 7-7 7 7" :disabled="!!why||!ahead" :busy="p.busy==='push'"
        :note="why||(ahead?'推送 '+ahead+' 个提交到远端':'没有待推送的提交')" @activate="p.sync('push')"/><span v-if="ahead" class="gp-push-badge" aria-hidden="true">{{ahead}}</span></span>
      <GitAction label="刷新状态" :path="icon.refresh" :disabled="p.loading" note="重新读取仓库状态" @activate="p.refresh()"/>
    </div></div>
    <div v-if="p.syncing" class="gp-sync-bar" role="status"><span class="gp-sync-text">{{p.syncing}}{{p.syncPercent==null?'':' '+p.syncPercent+'%'}} · {{p.syncWaited}}s</span>
      <GitAction label="取消" :disabled="!p.cancellable||p.cancelPending" :busy="p.cancelPending" @activate="p.cancel()"/></div>
    <div class="gp-views"><GitViews :view="p.view" :dirty="p.dirty" :stashes="p.stashes.length" @change="p.setView"/>
      <GitAction v-if="p.view==='changes'&&p.dirty>0&&p.dirty<8" label="筛选变更文件" path="M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0ZM15 15l6 6"
        :note="p.filterOpen?'收起筛选':'筛选变更文件'" :pressed="p.filterOpen||!!p.filter.trim()" @activate="p.toggleFilter()"/></div>
    <div v-if="p.notice||p.error" class="gp-notice" :class="{'is-error':!!p.error,'is-warn':!p.error&&p.warn}" :role="p.error?'alert':'status'">
      <span class="gp-notice-text">{{p.error??p.notice}}</span><GitAction label="关闭提示" path="M6 6l12 12M6 18 18 6" @activate="p.clearNotice()"/></div>
    <GitHistory v-if="p.view==='history'" :p="p"/>
    <div v-else-if="p.view==='branches'" class="gp-subview"><div class="gp-subview-bar">
      <GitSearch label="筛选分支" placeholder="筛选分支…" :value="p.branchQuery" @change="p.setBranchQuery"/><GitAction label="新建" :disabled="!!p.busy" @activate="p.addBranch()"/>
    </div><div class="gp-subview-scroll"><GitBranchList :p="p"/></div></div>
    <GitStashes v-else-if="p.view==='stash'" :p="p"/>
    <GitChanges v-else :p="p"/>
  </div>
</template>
