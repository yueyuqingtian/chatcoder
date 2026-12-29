<script setup lang="ts">
import {computed} from "vue";
import type {GitPort} from "../../panels/git/contract";
import DadaEmpty from "../../design/DadaEmpty.vue";
import Glyph from "../../design/atoms/Glyph.vue";
import GitFileSection from "./GitFileSection.vue";
import GitCommitBox from "./GitCommitBox.vue";
import GitWindow from "./GitWindow.vue";
import GitTip from "./GitTip.vue";
import GitSearch from "./GitSearch.vue";
import GitAction from "./GitAction.vue";
import {icon} from "./GitIcons";
const props=defineProps<{p:GitPort}>();
const filtered=computed(()=>!!props.p.filter.trim()&&props.p.dirty>0&&!Object.values(props.p.rows).some(r=>r.length));
const areas=[["staged","已暂存的更改"],["unstaged","更改"],["untracked","未跟踪"]] as const;
</script>
<template>
  <div v-if="!p.state&&p.error" class="gp-empty-wrap"><DadaEmpty size="sm" mood="think" heading="无法使用 Git" :body="p.error"/></div>
  <div v-else-if="!p.state" class="gp-diff-note" role="status">正在读取仓库状态…</div>
  <template v-else>
    <div v-if="p.showFilter" class="gp-filter-bar"><GitSearch label="筛选变更文件" :placeholder="'筛选变更文件（'+p.dirty+'）…'" :value="p.filter" @change="p.setFilter"/></div>
    <div class="gp-body"><div v-if="p.merging" class="gp-merge-banner"><Glyph :size="14" path="M12 3 2 21h20L12 3Zm0 6v5m0 3v.1"/>
      <span class="gp-merge-text">{{p.conflicts.length?'合并进行中，'+p.conflicts.length+' 个文件有冲突':'合并进行中，冲突已全部解决，可提交完成合并'}}</span>
      <GitAction label="中止合并" :disabled="!!p.busy" @activate="p.abortMerge()"/></div>
      <div v-if="p.conflicts.length" class="gp-conflict-box"><div class="gp-conflict-help">冲突文件需先选择保留哪一边，处理完再一起提交。</div>
        <div class="gp-conflict-actions"><GitWindow :rows="p.conflicts" :row-key="r=>r.path" v-slot="{row}">
          <div class="gp-conflict-row"><GitTip :label="row.path"><span class="gp-conflict-name">
            <component :is="p.fileGlyph(p.path(row.path).name)"/><span class="gp-mono-ellipsis">{{row.path}}</span></span></GitTip>
            <div class="gp-conflict-ops"><GitAction :label="'在文件面板中打开 '+p.path(row.path).name" :path="icon.external" @activate="p.openFile(row.path)"/>
              <GitAction label="采用我方" :disabled="!!p.busy" @activate="p.resolve(row.path,'ours')"/>
              <GitAction label="采用对方" :disabled="!!p.busy" @activate="p.resolve(row.path,'theirs')"/>
            </div></div>
        </GitWindow></div></div>
      <GitFileSection v-for="[area,label] in areas" :key="area" :p="p" :area="area" :label="label"/>
      <div v-if="filtered" class="gp-filter-empty">没有匹配「{{p.filter.trim()}}」的变更文件<GitAction label="清除筛选" @activate="p.setFilter('')"/></div>
      <div v-if="p.state.clean&&!p.merging" class="gp-clean"><Glyph name="check" :size="16"/>工作区干净，没有未提交的改动</div>
    </div>
    <GitCommitBox :p="p"/>
  </template>
</template>
