<script setup lang="ts">
import type {GitPort} from "../../panels/git/contract";
import GitWindow from "./GitWindow.vue";
import DadaEmpty from "../../design/DadaEmpty.vue";
import GitCount from "./GitCount.vue";
import GitStatFile from "./GitStatFile.vue";
import GitStamp from "./GitStamp.vue";
import GitAction from "./GitAction.vue";
import GitTip from "./GitTip.vue";
defineProps<{p:GitPort}>();
</script>
<template>
  <div class="gp-history">
    <div v-if="p.openSha" class="gp-cv">
      <div class="gp-cv-nav">
        <GitAction label="返回历史" @activate="p.closeCommit()"/>
        <span class="gp-hist-sha gp-cv-nav-sha">{{p.openSha.slice(0,8)}}</span>
      </div>
      <div v-if="p.commitBusy" class="gp-diff-note" role="status">读取提交…</div>
      <div v-else-if="p.commitError" class="gp-diff-note" role="alert">
        <span>{{p.commitError}}</span>
        <button type="button" class="btn btn-xs btn-secondary" @click="p.openCommit(p.openSha)">重试</button>
      </div>
      <div v-if="p.detail" class="gp-cv-content">
        <div class="gp-cv-card">
          <div class="gp-cv-subject">{{p.detail.subject}}</div>
          <div class="gp-cv-meta">
            <span class="gp-hist-sha">{{p.detail.short}}</span>
            <span>{{p.detail.author}}</span>
            <time :datetime="p.detail.date">{{p.date(p.detail.date)}}</time>
            <GitAction label="复制哈希" @activate="p.copySha()"/>
          </div>
          <pre v-if="p.body(p.detail.message)" class="gp-cv-body">{{p.body(p.detail.message)}}</pre>
        </div>
        <div class="gp-cv-stat">
          <template v-if="p.detail.merge">合并提交，不展开逐文件差异</template>
          <template v-else><span>{{p.detail.files.length}} 个文件</span><GitCount :value="p.detail"/></template>
        </div>
        <ul v-if="p.detail.files.length" class="gp-cv-files"><GitWindow :key="p.detail.sha" :rows="p.detail.files" :row-key="r=>r.path"
          :active="p.file?p.detail.files.findIndex(f=>f.path===p.file):-1" v-slot="{row}"><GitStatFile :p="p" :f="row"/></GitWindow></ul>
      </div>
    </div>
    <template v-else>
      <div v-if="!p.history.length&&!p.historyBusy" class="gp-empty-wrap"><DadaEmpty size="sm" heading="还没有提交记录"/></div>
      <ol class="gp-hist-list"><GitWindow :rows="p.history" :row-key="r=>r.sha" v-slot="{row:c}">
        <li><button class="gp-hist-row" type="button" @click="p.openCommit(c.sha)">
          <span class="gp-hist-dot" :class="{'is-head':c.refs.some(r=>r.kind==='head')}" aria-hidden="true"/>
          <span class="gp-hist-main"><GitTip :label="c.subject"><span class="gp-hist-subject">{{c.subject}}</span></GitTip>
            <span class="gp-hist-meta"><span class="gp-hist-sha">{{c.short}}</span><GitTip :label="c.author">
              <span class="gp-hist-who">{{c.author}}</span></GitTip><GitStamp :p="p" :date="c.date"/></span>
            <span v-if="c.refs.length" class="wb-git-refs"><GitTip v-for="r in c.refs" :key="r.kind+':'+r.name" :label="r.name">
              <span class="gp-ref" :class="'is-'+r.kind">{{r.name}}</span></GitTip></span>
          </span>
        </button></li>
      </GitWindow></ol>
      <div v-if="p.historyBusy" class="gp-diff-note" role="status">读取历史…</div>
      <GitAction v-if="p.historyMore&&!p.historyBusy" label="加载更多" @activate="p.loadMore()"/>
    </template>
  </div>
</template>
