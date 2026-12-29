<script setup lang="ts">
import {computed} from "vue";
import {NButton,NInput,NModal} from "naive-ui";
import type {ImportForm} from "./contract";
import Connector from "./MarketConnectorImport.vue";

const {form}=defineProps<{form:ImportForm}>();
const plugin=computed(()=>form.which==="plugin");
const title=computed(()=>plugin.value?"安装插件":"导入技能");
const pathLabel=computed(()=>plugin.value?"本地目录（需包含 plugin.json）":"本地路径（目录或 .md 文件）");
const gitLabel=computed(()=>plugin.value?"或 Git 仓库地址":"或云端技能仓库（Git 地址）");
const pathHint=computed(()=>plugin.value?"例如 D:\\plugins\\my-plugin":"例如 D:\\skills 或 D:\\skills\\review.md");
const modeOptions=[{key:"link",text:"链接（不复制文件）"},{key:"copy",text:"复制到应用目录"}] as const;
</script>

<template>
  <Connector v-if="form.which==='connector'" :v="form"/>
  <NModal v-else :show="true" preset="card" class="wb-market-modal" :title="title" :aria-label="title"
    :mask-closable="false" :close-on-esc="!form.loading" :closable="!form.loading" style="width:min(620px,94vw)"
    @update:show="show=>{if(!show&&!form.loading)form.cancel()}">
    <div class="market-form">
      <p class="wb-market-sub">{{ plugin?"从本地目录或 Git 仓库安装；插件贡献的技能会自动并入技能列表。":"支持本地目录、单个 Markdown、云端技能仓库和扫描本机已装技能。" }}</p>
      <div class="market-form-row">
        <span>{{ pathLabel }}</span>
        <div class="market-form-inline">
          <NInput :value="form.path" :placeholder="pathHint" :disabled="form.loading" clearable
            :input-props="{'aria-label':pathLabel,spellcheck:false,autocomplete:'off'}" @update:value="form.setPath"/>
          <NButton size="small" :disabled="form.loading" @click="form.pick">选择</NButton>
        </div>
      </div>
      <div v-if="!plugin" class="market-form-row">
        <span>导入方式</span>
        <div class="wb-market-modes" role="group" aria-label="导入方式">
          <NButton v-for="opt in modeOptions" :key="opt.key" size="small" :type="opt.key===form.mode?'primary':'default'"
            :secondary="opt.key===form.mode" :aria-pressed="opt.key===form.mode" :disabled="form.loading"
            @click="form.setMode(opt.key)">{{ opt.text }}</NButton>
        </div>
      </div>
      <div class="market-form-row">
        <span>{{ gitLabel }}</span>
        <NInput :value="form.url" :placeholder="plugin?'例如 https://github.com/user/plugin.git':'例如 https://github.com/user/skills.git'"
          :disabled="form.loading" clearable :input-props="{'aria-label':gitLabel,spellcheck:false,autocomplete:'off'}" @update:value="form.setUrl"/>
      </div>
      <div v-if="!plugin" class="market-form-actions">
        <NButton size="small" :disabled="form.loading" @click="form.scan">扫描本机技能目录</NButton>
      </div>
    </div>
    <template #footer>
      <div class="wb-market-actions">
        <NButton size="small" :disabled="form.loading" @click="form.cancel">取消</NButton>
        <NButton size="small" type="primary" :loading="form.loading" :aria-busy="form.loading"
          :disabled="form.loading||(!form.path.trim()&&!form.url.trim())" @click="form.submit">{{ plugin?"安装":"导入" }}</NButton>
      </div>
    </template>
  </NModal>
</template>
