<script setup lang="ts">
import {computed} from "vue";
import {NButton,NDropdown,NTag,NTooltip,type DropdownOption} from "naive-ui";
import {glyph} from "../design/glyph";
import {formatBytes,sourceNames,type MicroAppRow,type MicroShelf} from "./microCatalog";

const {s,row,index}=defineProps<{s:MicroShelf;row:MicroAppRow;index:number}>();
const rights=computed(()=>row.perms.length?"声明权限："+row.perms.join("、"):"");
const describe=computed(()=>[row.name,row.appId+"@"+row.version+" · "+formatBytes(row.sizeBytes),
  sourceNames[row.source],row.published?"已发布":"",rights.value].filter(Boolean).join(" · "));
const options=computed<DropdownOption[]>(()=>{
  const out:DropdownOption[]=[{key:"open",label:"查看界面"}];
  if(s.hasBridge){
    out.push({key:"publish",label:"发布到社区",disabled:!s.canPublish});
    if(row.published)out.push({type:"divider",key:"divider"},
      {key:"withdraw",label:"撤回（只移除索引，包保留）",disabled:s.withdrawing,
        props:{style:{color:"var(--color-destructive)"}}});
  }
  return out;
});
function select(key:string){
  if(key==="open")s.open(row);
  else if(key==="publish"&&s.hasBridge&&s.canPublish)s.publish(row);
  else if(key==="withdraw"&&s.hasBridge&&row.published&&!s.withdrawing)s.withdraw(row);
}
const hint={pointerEvents:"none",maxWidth:"min(430px,86vw)",overflowWrap:"anywhere"} as const;
</script>

<template>
  <article class="mkt-card" :class="{'is-openable':row.external,'is-busy':s.extBusy===row.key}"
    role="listitem" :aria-posinset="index+1" :aria-setsize="s.rows.length" :aria-label="row.name" :style="{'--i':Math.min(11,index)}">
    <div class="mkt-card-head">
      <span class="mkt-microapp-ic" aria-hidden="true">
        <component :is="glyph('',21,'M4 4h5a3 3 0 1 1 6 0h5v5a3 3 0 1 0 0 6v5h-5a3 3 0 1 0-6 0H4v-5a3 3 0 1 1 0-6Z')"/>
      </span>
      <span class="mkt-card-title">
        <NTooltip :delay="420" :style="hint">
          <template #trigger>
            <button v-if="row.external" class="mkt-card-name wb-market-detail" type="button" :data-at="index"
              :aria-label="'打开 '+row.name" :disabled="s.extBusy===row.key" :aria-busy="s.extBusy===row.key"
              @click="s.openExternal(row)">{{ row.name }}</button>
            <span v-else class="mkt-card-name" :aria-label="describe" tabindex="0">{{ row.name }}</span>
          </template>
          {{ describe }}
        </NTooltip>
        <span v-if="row.author" class="mkt-card-author">{{ row.author }}</span>
      </span>
    </div>
    <p class="mkt-card-desc">{{ row.description||"暂无说明" }}</p>
    <div class="mkt-card-tags">
      <NTag size="small" :bordered="false">v{{ row.version }}</NTag>
      <NTag size="small" :bordered="false" :type="row.source==='local'?'default':'info'">{{ sourceNames[row.source] }}</NTag>
      <NTag v-if="row.published" size="small" type="success" :bordered="false">已发布</NTag>
      <NTooltip v-if="rights" :delay="420" :style="hint">
        <template #trigger><span class="wb-mini-rights" tabindex="0" :aria-label="rights">权限 {{ row.perms.length }} 项</span></template>
        {{ rights }}
      </NTooltip>
    </div>
    <div v-if="!row.external" class="mkt-card-ops">
      <NTooltip v-if="!row.installed" :delay="420" :style="hint">
        <template #trigger>
          <NButton size="tiny" type="primary" :data-at="index" :loading="s.busy===row.key" aria-label="安装"
            :aria-busy="s.busy===row.key" :disabled="!!s.busy||!s.canInstall" @click="s.install(row)">安装</NButton>
        </template>
        安装到本机微应用库，安装后不会自动打开。
      </NTooltip>
      <template v-else>
        <NTooltip :delay="420" :style="hint">
          <template #trigger>
            <NButton size="tiny" secondary :data-at="index" @click="s.inject(row)">注入到输入框</NButton>
          </template>
          将微应用引用放入输入框，不发送消息或打开界面。
        </NTooltip>
        <NDropdown trigger="click" placement="bottom-end" :options="options" @select="select">
          <NButton size="tiny" circle quaternary aria-haspopup="menu" :aria-label="row.name+' 更多操作'">
            <component :is="glyph('',16,'M4 12h.2m7.7 0h.2m7.7 0h.2')"/>
          </NButton>
        </NDropdown>
      </template>
    </div>
  </article>
</template>
