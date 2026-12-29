<script setup lang="ts">
import {computed} from "vue";
import type {GitPort,Branch} from "../../panels/git/contract";
import DadaEmpty from "../../design/DadaEmpty.vue";
import GitWindow from "./GitWindow.vue";
import GitTip from "./GitTip.vue";
import GitAction from "./GitAction.vue";
import GitStamp from "./GitStamp.vue";
import Glyph from "../../design/atoms/Glyph.vue";
import {icon} from "./GitIcons";
const props=defineProps<{p:GitPort; popup?:boolean}>();
const emit=defineEmits<{close:[]}>();
const query=computed(()=>props.popup ? "" : props.p.branchQuery.trim().toLowerCase());
const groups=computed(()=>(["local","remote"] as const).map(type=>({
  type,rows:props.p.branches?.[type].filter(row=>row.name.toLowerCase().includes(query.value))??[],
})).filter(g=>g.type==="local"||g.rows.length));
function choose(b:Branch){if(props.p.busy||b.current)return; emit("close");props.p.checkout(b.name);}
function drop(b:Branch){if(props.p.busy||b.current)return; emit("close");props.p.pending({kind:"delete-branch",name:b.name});}
</script>
<template>
  <div v-if="!p.branches&&p.branchBusy" class="gp-diff-note" role="status">读取分支列表…</div>
  <div v-else-if="!p.branches" class="gp-empty-wrap"><DadaEmpty size="sm" heading="无法读取分支列表"/></div>
  <template v-else v-for="group in groups" :key="group.type">
    <div class="gp-group-head">{{group.type==='local'?'本地分支':'远程分支'}}<span class="gp-count">{{group.rows.length}}</span></div>
    <component :is="popup?'div':'ul'" v-if="group.rows.length" class="gp-list">
      <GitWindow :key="group.type+':'+query" :rows="group.rows" :row-key="r=>r.name" v-slot="{row:b}">
        <div v-if="popup" class="wb-git-pick">
          <button type="button" :disabled="b.current||!!p.busy" :aria-current="b.current" @click="choose(b)">
            <GitTip :label="b.name"><span class="gp-mono-ellipsis">{{b.name}}</span></GitTip><Glyph v-if="b.current" name="check" :size="14"/>
          </button>
          <GitAction v-if="group.type==='local'&&!b.current" :path="icon.remove" :label="'删除分支 '+b.name" :disabled="!!p.busy" @activate="drop(b)" />
        </div>
        <li v-else class="gp-list-row" :class="{'is-current':b.current}">
          <div class="gp-list-main"><span class="gp-list-title">
            <GitTip :label="b.name"><span class="gp-mono-ellipsis">{{b.name}}</span></GitTip><span v-if="b.current" class="gp-ref is-branch">当前</span>
          </span><div class="gp-list-meta">
            <GitTip v-if="b.upstream" :label="b.upstream"><span class="gp-mono-ellipsis">{{b.upstream}}</span></GitTip><GitStamp v-if="b.date" :p="p" :date="b.date"/>
          </div></div>
          <div v-if="!b.current" class="gp-list-ops">
            <GitAction label="切换" :disabled="!!p.busy" @activate="choose(b)" />
            <GitAction v-if="group.type==='local'" :path="icon.remove" :label="'删除分支 '+b.name" :disabled="!!p.busy" @activate="drop(b)" />
          </div>
        </li>
      </GitWindow>
    </component>
    <div v-else class="gp-diff-note" role="status">没有匹配的本地分支</div>
  </template>
</template>
