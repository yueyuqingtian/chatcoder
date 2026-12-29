<script setup lang="ts">
import {computed,ref,watch} from "vue";
import {NButton,NPagination,NSwitch,NTag} from "naive-ui";
import {glyph} from "../design/glyph";
import {statusLabel,type DeskView,type SectionLink} from "./CordisInventory";
import "./cordis.css";

const p=withDefaults(defineProps<{view:DeskView;size?:number;sections:SectionLink[]}>(),{size:12});
const page=ref(1),title=ref<HTMLElement>();
const desktop=computed(()=>p.view.stage!=="desktop");
const text=computed(()=>!desktop.value?"仅桌面版":p.view.stage==="loading"?"读取中":
  p.view.stage==="error"?"未更新":"已启用 "+p.view.enabled+" / "+p.view.total);
const limit=computed(()=>Math.max(1,Math.ceil(p.view.matches.length/p.size)));
const rows=computed(()=>p.view.matches.slice((page.value-1)*p.size,page.value*p.size));
watch(limit,n=>{page.value=Math.min(n,page.value);});
watch([()=>p.view.query,()=>p.size],()=>{page.value=1;});
function turn(n:number){
  page.value=n;title.value?.focus({preventScroll:true});title.value?.scrollIntoView({block:"nearest"});
}
function disabled(id:string,loading:boolean){return p.view.busy||loading||!p.view.canSwitch(id);}
</script>

<template>
  <section class="wb-dsh" aria-label="第三方插件（dsh 协议）">
    <div class="wb-dsh-heading">
      <h3 ref="title" tabindex="-1">第三方插件 <small>DSH · {{ text }}</small></h3>
      <div v-if="desktop" class="wb-setting-actions">
        <NButton v-for="item in p.sections" :key="item.id" size="small" @click="item.open">{{ item.label }}</NButton>
        <NButton v-if="p.view.canReload" size="small" :disabled="p.view.busy||p.view.stage==='loading'" @click="p.view.reload">重新加载</NButton>
        <NButton v-if="p.view.canInstall" size="small" :disabled="p.view.busy||p.view.stage==='loading'" @click="p.view.install">安装插件</NButton>
      </div>
    </div>
    <p v-if="!desktop" class="wb-dsh-desktop">仅桌面版支持安装第三方插件。</p>
    <div v-if="desktop&&p.view.connector" class="cc-dsh-connector" :data-state="p.view.connector.phase">
      <div role="status"><strong>{{ p.view.connector.title }}</strong><small v-if="p.view.connector.note">{{ p.view.connector.note }}</small></div>
      <NButton size="small" :disabled="p.view.connector.disabled" @click="p.view.connector.run">{{ p.view.connector.action }}</NButton>
    </div>
    <div v-if="p.view.stage==='error'" role="alert">
      {{ p.view.total?"无法更新，当前显示上次读取的列表。":"未能读取插件列表。" }}
      <NButton size="small" :disabled="p.view.busy" @click="p.view.retry">重新读取</NButton>
    </div>
    <p v-if="p.view.notice" :role="p.view.notice.error?'alert':'status'">{{ p.view.notice.text }}</p>
    <p v-if="p.view.stage==='ready'&&!p.view.total">
      {{ p.view.canInstall?"选择已核实来源的插件目录或 .tgz 包。安装会加载宿主代码，请先确认来源。":"尚未安装第三方插件。" }}
    </p>
    <ul v-if="rows.length">
      <li v-for="row in rows" :key="row.id" :data-dsh-entry="row.id">
        <button type="button" class="wb-installed-item" :aria-label="'查看插件 '+row.name" @click="p.view.details(row.id)">
          <span class="wb-installed-icon" data-kind="plugin" aria-hidden="true"><component :is="glyph('extensions',20)"/></span>
          <span class="wb-installed-caption">
            <strong>{{ row.name }}</strong>
            <small>{{ [row.version?"v"+row.version:"版本未知",row.hasClient?"带界面模块，未自动加载":"宿主插件",
              row.warningCount?row.warningCount+" 条提示":""].filter(Boolean).join(" · ") }}</small>
            <span>{{ row.status==="failed"?"加载失败，点击查看原因":row.description||"暂无说明" }}</span>
          </span>
        </button>
        <div class="wb-setting-actions">
          <NTag size="small" :bordered="false" :type="row.status==='failed'?'error':'default'">{{ statusLabel[row.status] }}</NTag>
          <NButton size="small" :aria-label="row.name+' 详情'" @click="p.view.details(row.id)">详情</NButton>
          <NSwitch :aria-label="row.name+' 启用状态'" :value="row.status!=='disabled'" :disabled="disabled(row.id,row.status==='loading')"
            :aria-disabled="disabled(row.id,row.status==='loading')?'true':undefined"
            @update:value="next=>{if(!disabled(row.id,row.status==='loading')&&next!==(row.status!=='disabled'))p.view.change(row.id,next)}"/>
        </div>
      </li>
    </ul>
    <div v-if="limit>1" aria-label="第三方插件分页">
      <NPagination :page="page" :page-size="p.size" :item-count="p.view.matches.length" :page-slot="5" @update:page="turn"/>
    </div>
    <div v-if="p.view.notifications.length" class="wb-dsh-notes" role="log" aria-label="插件消息">
      <p v-for="(note,i) in p.view.notifications" :key="i"><strong>{{ note.plugin }}</strong> · {{ note.message }}</p>
    </div>
  </section>
</template>

<style scoped>
.wb-dsh-desktop {padding:var(--sp-3);background:var(--bg-panel);border:1px solid var(--print-rule);border-radius:var(--r-lg)}
</style>
