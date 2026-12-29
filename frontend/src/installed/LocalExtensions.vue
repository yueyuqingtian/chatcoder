<script setup lang="ts">
import {onBeforeUnmount,ref,shallowRef} from "vue";
import {NButton} from "naive-ui";
import {walkChoices} from "../design-support/scopeRail";
import ManifestShelf from "./ManifestShelf.vue";
import type {ManifestEntry,SlotChoice} from "../plugins/localExtensions";
import "../plugins/localExtensions.css";
import "../design-support/extension-choices.css";

const p=defineProps<{choices:SlotChoice[];inspect:()=>Promise<ManifestEntry[]|null>}>();
const rows = shallowRef<ManifestEntry[]>([]);
const scanning = ref(false), message = ref(""), notice = ref("");
let alive = true;
onBeforeUnmount(() => { alive = false; });
async function inspect() {
  if (scanning.value) return;
  scanning.value = true;
  message.value = "";
  try {
    const entries = await p.inspect();
    if (!alive) return;
    rows.value = entries ?? [];
    message.value = entries === null ? "请在已更新的桌面客户端查看本地清单。"
      : entries.length ? "列出 " + entries.length + " 项，仅查看，不会运行脚本。"
      : "未找到可列出的本地插件。";
  } catch {
    if (alive) { rows.value = []; message.value = "无法读取本地清单，请稍后重试。"; }
  } finally { if (alive) scanning.value = false; }
}

const overrides={textColor:"var(--text-1)",textColorFocus:"var(--text-1)",textColorHover:"var(--text-1)",
  textColorPressed:"var(--text-1)",borderRadiusSmall:"var(--r-md)"};
function choose(item:SlotChoice,id:string,name:string){
  // plan-b2w：首页可能只是未知槽位的回退，或上次写失败后临时生效。明确再选也要尝试保存。
  notice.value=item.choose(id)?"已选择「"+name+"」。":"偏好未能写入，仅本次生效。";
}
</script>

<template>
  <section class="wb-extension" aria-label="界面插件">
    <div class="wb-extension-head">
      <strong>界面插件</strong>
      <NButton size="small" quaternary :theme-overrides="overrides" :aria-disabled="scanning?'true':undefined"
        :aria-busy="scanning?'true':undefined" @click="inspect">{{ scanning?"正在查看":"查看本地清单" }}</NButton>
    </div>
    <p role="status" aria-live="polite">{{ message }}</p>
    <ManifestShelf v-if="rows.length" :entries="rows"/>
    <div v-for="item in p.choices" :key="item.slot" class="wb-choice" :data-pending="!!item.pending">
      <div class="wb-extension-head">
        <span>{{ item.label }}</span>
        <small v-if="item.modules.length===1">默认组件</small>
        <div v-else class="wb-choice-list" role="group" :aria-label="item.label" @keydown="walkChoices">
          <NButton v-for="mod in item.modules" :key="mod.id" size="small" :theme-overrides="overrides"
            :data-slot-module="mod.id" :aria-pressed="mod.id===item.active" :secondary="mod.id===item.active" :quaternary="mod.id!==item.active"
            @click="choose(item,mod.id,mod.name)">{{ mod.name }}</NButton>
        </div>
      </div>
      <p v-if="item.pending">原选择「{{ item.pending }}」未打包，暂用默认界面。改选只会更新这一项。</p>
      <p v-else>{{ item.modules.find(mod=>mod.id===item.active)?.description }}</p>
    </div>
    <p v-if="notice" role="status">{{ notice }}</p>
    <p v-if="rows.length">旧版脚本已停用，原文件和偏好保留。请先审阅源码，再将组件加入本地构建。</p>
  </section>
</template>
