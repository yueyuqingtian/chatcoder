<script setup lang="ts">
import {computed,onBeforeUnmount,onMounted,shallowRef} from "vue";
import {NButton,NCollapseTransition,NSelect,NSwitch} from "naive-ui";
import type {AppearanceHost,Section} from "../../core/appearance";


import {useEnglish} from "../../theme";

import PreferenceHead from "../../design/atoms/PreferenceHead.vue";
import GeneralChoice from "./GeneralChoice.vue";
import GeneralRow from "./GeneralRow.vue";
import AppearanceRange from "./AppearanceRange.vue";
import AppearanceWorlds from "./AppearanceWorlds.vue";
import "../../plugins/appearance.css";

const {host}=defineProps<{host:AppearanceHost}>();
const en=useEnglish();
const ui=shallowRef(host.read());
const fonts=host.fonts();
const font=computed(()=>fonts.find(f=>f.value===ui.value.uiFontFamily)??fonts.find(f=>f.value==="inter"));
let unbind:(()=>void)|undefined;
function refresh(){ui.value=host.read();}
onMounted(()=>{
  unbind=host.bind(refresh);
  // plan-20261217-continued：订阅前后的偏好可能已变化，补读一次，但不写默认值覆盖迟到的工具卡。
  refresh();
});
onBeforeUnmount(()=>unbind?.());
const details:readonly (readonly [Section,string])[]=[
  ["git","工具卡展开时默认展开 Git 栏，显示未提交改动、分支与提交入口"],["plan","工具卡展开时默认展开计划栏，显示当前计划的步骤"],["process","工具卡展开时默认展开进程栏，显示正在运行与待执行的进程"],
  ["subagent","工具卡展开时默认展开子代理栏，显示子代理列表"],["workflow","工具卡展开时默认展开工作流栏，显示工作流进度"],["bgtask","工具卡展开时默认展开后台任务栏，显示运行中的后台命令（含运行时间与停止按钮）"],
];
const modes=[["light","浅色"],["dark","深色"]] as const;
const levels=[[0,"轻柔"],[1,"标准"],[2,"深邃"]] as const;
const forms=[["capsule","胶囊"],["expanded","展开"]] as const;
const glassNotes=["透出最少、文字最清晰","默认：可读性与透出感平衡","透出桌面最明显（深色壁纸下更通透）"];
</script>
<template>
  <div class="wb-appearance pref-book ui-page-cards">
    <section class="ui-section">
      <div class="ui-section-head"><h2 class="ui-section-title">主题与毛玻璃</h2></div>
      <div class="ui-card">
        <GeneralRow appearance label="主题模式" note="切换界面的浅色或深色配色，立即生效">
          <GeneralChoice appearance label="主题模式" :current="ui.theme" :values="modes" @change="host.mode"/>
        </GeneralRow>
        <GeneralRow label="主题世界" note="改变强调色、背景场景和嗒嗒的装扮"/>
        <AppearanceWorlds :host="host" :ui="ui" :en="en"/>
        <AppearanceRange :host="host" :ui="ui" field="themeDepth" label="主题色深度" note="向右增强文字对比和主题强调色，适用于所有主题"
          :min="0" :max="100" :step=".1" :reset="host.defaults.themeDepth"/>
        <AppearanceRange :host="host" :ui="ui" field="sidebarDepth" label="左侧面板背景深度" note="单独调整左侧底色，不改变毛玻璃的透明度"
          :min="0" :max="100" :step=".1" :reset="host.defaults.sidebarDepth"/>
        <GeneralRow appearance label="毛玻璃效果"
          :note="(ui.glassmorphism?'左侧面板半透明磨砂，透出桌面壁纸':'左侧面板使用实色底')+(ui.glassNeedRestart?'（设置已保存，重启应用后生效）':'')">
          <NSwitch aria-label="毛玻璃效果" :value="ui.glassmorphism" @update:value="v=>host.prefs({glassmorphism:!!v})"/>
        </GeneralRow>
        <NCollapseTransition :show="ui.glassmorphism">
          <GeneralRow appearance label="玻璃强度" :note="glassNotes[ui.glassStrength]??''">
            <GeneralChoice appearance label="玻璃强度" :current="ui.glassStrength" :values="levels"
              @change="glassStrength=>host.prefs({glassStrength})"/>
          </GeneralRow>
        </NCollapseTransition>
      </div>
    </section>
    <section class="ui-section">
      <div class="ui-section-head"><h2 class="ui-section-title">排版与字体</h2></div>
      <div class="ui-card">
        <GeneralRow appearance label="界面字体" :note="(font?.desc??'')+(font?.disabled?'（未安装，当前使用默认字体）':'')">
          <NSelect aria-label="界面字体" size="small" :value="font?.value??'inter'" :options="fonts"
            @update:value="uiFontFamily=>host.prefs({uiFontFamily})"/>
        </GeneralRow>
        <AppearanceRange :host="host" :ui="ui" field="globalFontSize" label="全局字号" note="统一调整消息、输入框、导航与面板文字，标题和注释按比例缩放"
          :min="host.fontRange.min" :max="host.fontRange.max" :step=".01" :reset="host.defaults.globalFontSize"/>
        <AppearanceRange :host="host" :ui="ui" field="chatLineHeight" label="消息行距" note="对话消息的行高倍数，数值越大行间越宽松（立即生效）"
          :min="1.2" :max="2.2" :step=".05"/>
        <AppearanceRange :host="host" :ui="ui" field="contentMaxWidth" label="内容展示宽度" note="消息与输入框的最大宽度；拖到最左（不限）时铺满整个内容区"
          :min="0" :max="1600" :step="50"/>
        <GeneralRow appearance label="代码块自动换行" note="会话中的代码块与文件文本预览在窄窗口自动折行；关闭后可横向滚动。PDF 等分页布局不变。">
          <NSwitch aria-label="代码块自动换行" :value="ui.codeWordWrap" @update:value="v=>host.prefs({codeWordWrap:!!v})"/>
        </GeneralRow>
      </div>
    </section>
    <section class="ui-section">
      <div class="ap-top">
        <PreferenceHead anchor="skills" label="会话工具卡" :en="en">
          <div role="status">
            <template v-if="ui.sync==='failed'"><span>未同步</span><NButton size="small" @click="host.retry()">重试</NButton></template>
            <template v-else-if="ui.sync==='waiting'">同步中…</template>
          </div>
        </PreferenceHead>
      </div>
      <div class="ui-card">
        <GeneralRow appearance label="默认形态" note="新打开的会话中，右上角工具卡先显示为胶囊还是直接展开（会话内手动切换仍会记住）">
          <GeneralChoice appearance label="默认形态" :current="ui.form" :values="forms" @change="host.form"/>
        </GeneralRow>
        <GeneralRow v-for="[id,note] in details" :key="id" appearance :label="host.sectionLabel[id]+'栏默认展开'" :note="note">
          <NSwitch :aria-label="host.sectionLabel[id]+'栏默认展开'" :value="ui.sections[id]" @update:value="v=>host.toggle(id,!!v)"/>
        </GeneralRow>
      </div>
    </section>
    <section class="ui-section">
      <PreferenceHead anchor="sidebar" label="左侧面板外观" :en="en"/>
      <div class="ui-card">
        <AppearanceRange :host="host" :ui="ui" field="sidebarIconSize" label="图标大小" note="左侧面板图标尺寸" :min="12" :max="22" :step="1"/>
      </div>
    </section>
  </div>
</template>
