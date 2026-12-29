<script setup lang="ts">
import {computed} from "vue";
import {NButton,NCollapseTransition,NSwitch} from "naive-ui";
import {channelMetaText,formatAgo,type AboutHost} from "../../core/about";
import Glyph from "../../design/atoms/Glyph.vue";
import {ReleaseProgress,ReleaseNotes} from "../../plugins/ReleaseAssets";
import {ReleaseBrand} from "../../plugins/ReleaseBrand";
import {useAbout} from "./useAbout";
import AboutHistory from "./AboutHistory.vue";
import GeneralRow from "./GeneralRow.vue";


const {host}=defineProps<{host:AboutHost}>();
const {model,status,channels,headline,active,pending,run,select,copyError,now,warning}=useAbout(host);
const slower=computed(()=>{
  const c=channels.value;
  return c&&c.mode!=="auto"&&c.preferred&&c.mode!==c.preferred?c.preferred:null;
});
const slowRoute=computed(()=>status.value.state==="downloading"&&status.value.tier==="github"&&status.value.phase!=="verifying");
const icon=computed(()=>{
  switch(status.value.state){
    case "error":return "M12 3a9 9 0 1 1 0 18 9 9 0 1 1 0-18Zm0 5v5m0 3v.1";
    case "none":return "m4.5 12.5 5 5 10-11";
    case "downloading":case "available":return "M12 3v15m-6-6 6 6 6-6M4 21h16";
    default:return "M3 11a9 9 0 1 1 2 7M3 4v7h7";
  }
});
</script>
<template>
  <div class="ui-page-cards about-stack">
    <section class="ui-section about-card"><div class="ui-card is-flush">
    <header class="about-hero">
      <ReleaseBrand class="about-logo" :brand="host.brand"/>
      <div class="about-hero-text"><div class="about-name">ChatCoder</div><div class="about-tagline">项目任务驱动的 AI 编码工作台</div></div>
      <span v-if="model.appVersion" class="about-ver">v{{model.appVersion}}</span>
    </header>
    <div v-if="warning" role="alert">{{warning}}</div>
    <section v-if="status.state==='unsupported'" class="about-upd">
      <h3>版本与更新</h3><p>此环境不支持应用内更新。请在桌面客户端中检查版本、选择下载通道或查看更新记录。</p>
    </section>
    <section v-else class="about-upd" :data-state="status.state">
        <header class="about-upd-row">
          <span class="about-upd-ic" :class="status.state==='error'?'tone-err':status.state==='none'?'tone-ok':status.state==='available'?'tone-new':'tone-busy'"><Glyph :path="icon" :size="18"/></span>
          <div class="about-upd-text" role="status"><div class="about-upd-title">{{headline[0]}}</div><div class="about-upd-desc" :class="{'is-err':status.state==='error'}">{{headline[1]}}</div></div>
          <div class="about-upd-actions">
            <NButton v-if="status.state==='error'" size="small" :disabled="pending.has('copy')" @click="copyError">复制错误</NButton>
            <NButton v-if="status.state==='downloading'" size="small" :disabled="status.phase==='verifying'||pending.has('cancel')"
              @click="run('cancel',host.cancel)">取消下载</NButton>
            <NButton v-else-if="status.state!=='downloaded'" size="small" :disabled="status.state==='checking'||pending.has('check')"
              @click="run('check',host.check)">{{status.state==='error'?'重试':'检查更新'}}</NButton>
            <NButton v-if="status.state==='available'" size="small" type="primary" :disabled="pending.has('download')"
              @click="run('download',host.download)">下载更新</NButton>
            <NButton v-if="status.state==='downloaded'" size="small" type="primary" :disabled="pending.has('install')"
              @click="run('install',host.install)">重启并更新</NButton>
          </div>
        </header>
        <ReleaseProgress v-if="status.state==='downloading'" :value="status"/>
        <NCollapseTransition :show="slowRoute">
          <p class="about-upd-slow"><span class="about-upd-slow-text">当前使用 GitHub 慢速下载，镜像线路暂时连不上</span>
            <NButton size="small" :disabled="!slowRoute||pending.has('mirror')" @click="run('mirror',host.mirror)">切换镜像线路</NButton>
          </p>
        </NCollapseTransition>
        <div v-if="active?.notes" class="about-upd-notes" key="active-release">
          <strong>v{{active.version||''}} 更新内容</strong>
          <ReleaseNotes :host="host" :source="active.notes"/>
        </div>
      </section>
    </div></section>
    <template v-if="status.state!=='unsupported'">
      <section class="ui-section about-download"><div class="ui-card is-flush">
        <div v-if="channels" class="about-ch">
          <header class="about-ch-head"><div><div class="about-ch-title">下载通道</div><div class="about-ch-desc">检查更新时自动测速，默认使用最快的一条</div></div>
            <NButton size="small" :disabled="channels.measuring||pending.has('channel')" @click="run('channel',host.measure)">
              {{channels.measuring||pending.has('channel')?'测速中…':'重新测速'}}
            </NButton>
          </header>
          <div class="about-ch-grid" role="group" aria-label="下载通道">
            <button v-for="id in host.ids" :key="id" type="button" class="btn btn-sm about-ch-choice" :class="channels.effective===id?'btn-subtle':'btn-outline'" :aria-pressed="channels.effective===id"
              :disabled="channels.measuring||pending.has('channel')" @click="select(id)">
              <span class="about-ch-top"><span class="about-ch-name">{{channels.labels[id]}}</span><span class="about-ch-tag" v-if="channels.mode==='auto'&&channels.preferred===id">推荐</span>
              <span class="about-ch-check"><Glyph name="check" :size="14"/></span></span>
              <small class="about-ch-meta" :class="{'is-err':channels.report?.channels?.[id]?.ok===false,'is-wait':channels.measuring}">{{channels.measuring?'测速中…':channelMetaText(channels.report?.channels?.[id])}}</small>
              <small v-if="!channels.measuring&&channels.report?.channels?.[id]?.ok===false" class="wb-channel-reason">
                {{channels.report?.channels?.[id]?.reason}}
              </small>
            </button>
          </div>
          <NCollapseTransition :show="!!slower">
            <p>当前线路较慢 <NButton size="small" :disabled="!slower||channels.measuring||pending.has('channel')"
              @click="slower&&select(slower)">改用 {{slower?channels.labels[slower]:''}}</NButton>
            </p>
          </NCollapseTransition>
          <footer class="about-ch-foot">
            <small>{{channels.report?.testedAt?'上次测速 '+formatAgo(channels.report.testedAt,now):'尚未测速'}}</small>
            <small v-if="status.state==='downloading'">下载中切换通道会重新开始</small>
            <NButton v-if="channels.mode!=='auto'" size="small" :disabled="channels.measuring||pending.has('channel')" @click="select('auto')">恢复自动优选</NButton>
          </footer>
        </div>
        <GeneralRow label="发现新版本时自动下载" note="检查到新版本后自动下载，完成后在侧栏提示重启更新。网络中断时会从已下载的位置继续。">
          <NSwitch :value="model.autoDownload" :disabled="pending.has('auto')" aria-label="发现新版本时自动下载"
            @update:value="value=>run('auto',()=>host.auto(value))"/>
        </GeneralRow>
      </div></section>
      <AboutHistory :host="host" :records="model.releaseHistory" :version="model.appVersion" :source="model.releaseSource"
        :refreshing="pending.has('history')" @refresh="run('history',()=>host.history(true))"/>
    </template>
  </div>
</template>
<style scoped>
.about-stack {container:about / inline-size}
.about-upd-row,.about-upd-actions {flex-wrap:wrap}
.about-upd-text {min-width:min(180px,100%)}
.wb-channel-reason {white-space:normal;overflow-wrap:anywhere;line-height:1.5}
[role=alert] {padding:8px 20px;color:var(--error)}
@container about (max-width:420px){
  .about-hero {flex-wrap:wrap;gap:10px}
  .about-upd-actions {margin-inline-start:auto}
}
</style>
