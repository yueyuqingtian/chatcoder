<script setup lang="ts">
import {NButton,NInput,NModal,NProgress} from "naive-ui";
import type {Publication} from "../native-desk/publication";
const {v}=defineProps<{v:Publication}>();
</script>

<template>
  <NModal :show="true" preset="card" class="wb-market-modal" style="width:min(560px,94vw)"
    :closable="!v.busy" :mask-closable="false" :close-on-esc="!v.busy"
    :title="(v.publishing?'发布到社区':'撤回社区条目')+' · '+v.row.name"
    @update:show="show=>{if(!show)v.close()}">
    <div class="desk-form">
      <strong>{{ v.row.appId }} @ {{ v.row.version }}</strong>
      <p v-if="v.repo">GitHub / {{ v.repo }}</p>
      <template v-if="v.repo&&!v.configured">
        <NInput type="password" :value="v.token" :input-props="{'aria-label':'GitHub Token',autocomplete:'off'}"
          placeholder="GitHub Token" :disabled="v.busy" @update:value="v.setToken"/>
        <NButton :disabled="v.busy||!v.token.trim()" @click="v.saveToken">保存令牌</NButton>
      </template>
      <template v-if="v.configured">
        <template v-if="v.publishing">
          <p>选中的包、说明和应用清单会提交到上方仓库。请先检查包内没有私密信息。</p>
          <NInput :value="v.path" :input-props="{'aria-label':'微应用包路径'}" placeholder=".ccapp / .zip"
            :disabled="v.locked" @update:value="v.setPath"/>
          <NButton v-if="v.canPick" :disabled="v.locked" @click="v.choose">选择包</NButton>
          <NInput type="textarea" :value="v.description" :input-props="{'aria-label':'发布说明'}"
            :disabled="v.locked" @update:value="v.setDescription"/>
        </template>
        <p v-else>只移除社区索引，不会删除原始发布包和本机安装。</p>
      </template>
      <NProgress v-if="v.busy&&v.progress!==undefined" :percentage="v.progress"/>
      <p v-if="v.message" role="status">{{ v.message }}</p>
      <div class="desk-tools">
        <NButton :disabled="v.busy" @click="v.close">关闭</NButton>
        <NButton v-if="v.configured" :type="v.publishing?'primary':'error'" :disabled="v.locked||(v.publishing&&!v.path.trim())"
          @click="v.submit">{{ v.publishing?"确认发布":"确认撤回" }}</NButton>
      </div>
    </div>
  </NModal>
</template>
