<script setup lang="ts">
import {computed} from "vue";
import {NButton,NCollapseTransition,NInput,NSelect,NSwitch} from "naive-ui";
import {parseIntervals,type GeneralHost} from "../../core/general";
import PreferenceHead from "../../design/atoms/PreferenceHead.vue";
import GeneralRow from "./GeneralRow.vue";
import GeneralRange from "./GeneralRange.vue";
import GeneralChoice from "./GeneralChoice.vue";
import GeneralTags from "./GeneralTags.vue";
import RetryIntervals from "./RetryIntervals.vue";
import {useGeneral} from "./useGeneral";
import "../../plugins/general.css";
const p=defineProps<{host:GeneralHost;t:(key:string)=>string;language:"zh"|"en"}>();
const {failed,load,config:c,meta,status,writer,downloads,location,route,directory,directoryFailure,changing,
  language:changeLanguage,en,t,update,missing,shells,fonts,sourceText,outputOptions,options}=useGeneral(p);
const locales=[["zh","中文"],["en","English"]] as const;
const notifications=computed(()=>[["always",t("task_notify_always")],["unfocused",t("task_notify_unfocused")],["off",t("task_notify_off")]] as const);
const modes=computed(()=>[["queue",t("queue_mode_queue")],["immediate",t("queue_mode_immediate")]] as const);
</script>
<template>
  <div class="wb-general pref-book">
    <div v-if="failed" role="alert" class="gen-actions">
      未能加载设置。已暂停编辑，避免覆盖原有设置。
      <NButton size="small" @click="load()">重试</NButton>
    </div>
    <p v-else-if="!c||!meta" role="status">正在加载设置…</p>
    <div v-else class="ui-page-cards">
      <div v-if="status==='error'" class="gen-actions" role="alert">尚未保存，改动仅在当前页面。
        <NButton size="small" @click="writer.flush()">重试保存</NButton>
      </div>
      <!-- plan-r0108-13：将原先无标题大杂烩卡片拆分为语义清晰的 4 个小节，一眼可扫、操作路径更直观。 -->
      <section class="ui-section">
        <PreferenceHead anchor="general" :label="en?'Language & Network':'语言与网络'" :en="en"/>
        <div class="ui-card">
          <GeneralRow class="is-compact" :label="t('language')" :note="t('language_desc')">
            <NSelect class="gen-language" :aria-label="t('language')" :value="language" :options="locales.map(([value,label])=>({value,label}))" @update:value="changeLanguage"/>
          </GeneralRow>
          <GeneralRow :label="t('http_proxy')" :note="t('http_proxy_desc')">
            <NInput :value="c.http_proxy"
              :input-props="{'aria-label':t('http_proxy'),autocomplete:'off',spellcheck:false}"
              placeholder="如 http://127.0.0.1:7890" @update:value="http_proxy=>update({http_proxy})"/>
          </GeneralRow>
        </div>
      </section>
      <section class="ui-section">
        <PreferenceHead anchor="terminal" :label="en?'Terminal':'终端偏好'" :en="en"/>
        <div class="ui-card">
          <GeneralRow :label="t('terminal_shell')" :note="t('terminal_shell_desc')+(missing?' 当前选择未安装，已回退为平台默认。':'')">
            <NSelect :aria-label="t('terminal_shell')" :value="c.terminal_shell" size="small" :options="options(c.terminal_shell,shells)"
              @update:value="terminal_shell=>update({terminal_shell})"/>
          </GeneralRow>
          <GeneralRow :label="t('terminal_font')" :note="t('terminal_font_desc')">
            <NSelect :aria-label="t('terminal_font')" :value="c.terminal_font" size="small" :options="options(c.terminal_font,fonts)"
              @update:value="terminal_font=>update({terminal_font})"/>
          </GeneralRow>
        </div>
      </section>
      <section class="ui-section">
        <PreferenceHead anchor="interaction" :label="en?'Interaction & Search':'交互与检索'" :en="en"/>
        <div class="ui-card">
          <GeneralRow :label="t('enhanced_search')" :note="sourceText[meta.source]||'优先使用 ripgrep，未安装时使用逐行搜索。'">
            <NSwitch :aria-label="t('enhanced_search')" :value="c.enhanced_search" @update:value="v=>update({enhanced_search:!!v})"/>
          </GeneralRow>
          <GeneralRow :label="t('message_search')" :note="t('message_search_desc')">
            <NSwitch :aria-label="t('message_search')" :value="c.show_message_search" @update:value="v=>update({show_message_search:!!v})"/>
          </GeneralRow>
          <GeneralRow :label="t('suggestion')" :note="t('suggestion_desc')">
            <NSwitch :aria-label="t('suggestion')" :value="c.suggestion_enabled" @update:value="v=>update({suggestion_enabled:!!v})"/>
          </GeneralRow>
          <GeneralRow v-if="host.canNotify" :label="t('task_notify')" :note="t('task_notify_desc')">
            <NSelect :aria-label="t('task_notify')" :value="c.task_notify_mode" :options="notifications.map(([value,label])=>({value,label}))"
              @update:value="task_notify_mode=>update({task_notify_mode})"/>
          </GeneralRow>
          <GeneralRow :label="t('queue_message')" :note="t('queue_message_desc')">
            <template #detail>
              <span class="gen-keys">
                <span><kbd>Enter</kbd>{{t("queue_mode_"+c.queue_message_mode)}}</span>
                <span><kbd>Alt + Enter</kbd>{{t(c.queue_message_mode==="queue"?"queue_mode_immediate":"queue_mode_queue")}}</span>
              </span>
            </template>
            <GeneralChoice :label="t('queue_message')" :current="c.queue_message_mode" :values="modes"
              @change="queue_message_mode=>update({queue_message_mode})"/>
          </GeneralRow>
        </div>
      </section>
      <section class="ui-section">
        <PreferenceHead anchor="generation" :label="en?'Generation & Retries':'模型生成与重试'" :en="en"/>
        <div class="ui-card">
          <GeneralRow label="工具轮温度" note="工具调用轮次的采样温度（0–2）。数值越低输出越稳定，代码修改类任务通常偏低。">
            <GeneralRange label="工具轮温度" :value="c.agent_tool_temperature" @change="agent_tool_temperature=>update({agent_tool_temperature})"/>
          </GeneralRow>
          <GeneralRow label="文本轮温度" note="不调用工具时（回答、解释等）的采样温度（0–2）。">
            <GeneralRange label="文本轮温度" :value="c.agent_text_temperature" @change="agent_text_temperature=>update({agent_text_temperature})"/>
          </GeneralRow>
          <GeneralRow label="单次最大输出" note="限制单次回复长度。模型默认值由模型或服务商决定。">
            <NSelect aria-label="单次最大输出" size="small" :value="String(c.agent_max_output_tokens)"
              :options="options(String(c.agent_max_output_tokens),outputOptions)" @update:value="v=>update({agent_max_output_tokens:Number(v)})"/>
          </GeneralRow>
          <GeneralRow :label="t('compact_threshold')" :note="t('compact_threshold_desc')">
            <GeneralRange percent :label="t('compact_threshold')" :value="c.auto_compact_threshold_ratio"
              @change="auto_compact_threshold_ratio=>update({auto_compact_threshold_ratio})"/>
          </GeneralRow>
          <GeneralRow :label="t('retry_intervals')" :note="t('retry_intervals_desc')">
            <RetryIntervals :label="t('retry_intervals')" :items="parseIntervals(c.agent_retry_intervals)"
              :change="items=>update({agent_retry_intervals:items.join(',')})"/>
          </GeneralRow>
        </div>
      </section>
      <section class="ui-section">
        <PreferenceHead anchor="policy" :label="en?'Context sanitization':'上下文脱敏'" :en="en"/>
        <div class="ui-card">
          <GeneralRow label="发送前自动脱敏关键词" note="仅对发给模型的上下文插入零宽字符。原文仍然可读，不会删除敏感信息，也不修改本地记录。">
            <NSwitch aria-label="发送前自动脱敏关键词" :value="c.context_sanitize_enabled" @update:value="v=>update({context_sanitize_enabled:!!v})"/>
          </GeneralRow>
          <NCollapseTransition :show="c.context_sanitize_enabled">
            <GeneralRow wide :label="'关键词 · '+c.context_sanitize_keywords.length" note="点击词条即可修改。每个词不超过 80 个字符，最多 200 个。">
              <GeneralTags label="关键词" :items="c.context_sanitize_keywords" :reset="meta.defaults"
                :change="context_sanitize_keywords=>update({context_sanitize_keywords})"/>
            </GeneralRow>
          </NCollapseTransition>
        </div>
      </section>
      <section class="ui-section" v-if="downloads">
        <div class="ui-card">
          <GeneralRow :label="t('download_dir')" :note="t('download_dir_desc')+route">
          <div class="gen-actions">
            <NButton v-if="downloads.change" size="small" :disabled="changing" @click="directory(downloads.change)">{{t("download_dir_change")}}</NButton>
            <NButton size="small" :disabled="changing" @click="directory(downloads.open)">{{t("download_dir_open")}}</NButton>
            <NButton v-if="location?.custom" size="small" :disabled="changing" @click="directory(downloads.reset)">{{t("download_dir_reset")}}</NButton>
            <small v-if="directoryFailure" role="alert">未能操作下载目录。</small>
            <NButton v-if="directoryFailure" size="small" :disabled="changing" @click="directory(downloads.read)">重新读取</NButton>
          </div>
          </GeneralRow>
        </div>
      </section>
    </div>
    <div ref="extension" class="gen-extension"/>
  </div>
</template>
