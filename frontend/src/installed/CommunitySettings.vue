<script setup lang="ts">
import {computed,onBeforeUnmount,onMounted,ref,shallowRef} from "vue";
import {NButton,NInput} from "naive-ui";
import {communityPath,type CommunityDesk} from "../core/community";
import CommunityBlock from "./CommunityBlock.vue";
import "./community.css";

const {desk}=defineProps<{desk:CommunityDesk}>();
const s=shallowRef(desk.read()),search=ref("");
const off=desk.subscribe(()=>{s.value=desk.read();});
onMounted(()=>desk.show());
onBeforeUnmount(()=>{off();desk.hide();});
const kinds=["users","apps"] as const;
const count=computed(()=>s.value.blocks?s.value.blocks.users.length+s.value.blocks.apps.length:0);
const found=computed(()=>{
  const q=search.value.trim().toLowerCase(), blocks=s.value.blocks;
  return !q||!!blocks&&[...blocks.users,...blocks.apps].some(row=>row.toLowerCase().includes(q));
});
function blockToggle(){search.value="";desk.toggle(!s.value.visible);}
</script>

<template>
  <div class="mas wb-community" aria-label="微应用设置">
    <div class="wb-community-section">
      <header>
        <h3>微应用库位置</h3>
        <div class="wb-community-actions">
          <NButton size="small" :disabled="!s.root||!desk.host.reveal" @click="desk.open('reveal')">打开目录</NButton>
          <NButton size="small" :disabled="!s.root||!desk.host.copy" @click="desk.open('copy')">复制</NButton>
          <NButton size="small" :disabled="s.readingRoot" @click="desk.readRoot()">刷新</NButton>
        </div>
      </header>
      <p>本机保存微应用的目录。升级应用不会移动已有文件。</p>
      <code v-if="s.root" class="wb-community-path">{{ s.root }}</code>
      <p v-if="s.readingRoot||s.feedback" role="status">{{ s.readingRoot?"读取中…":s.feedback }}</p>
      <p v-if="s.rootError||s.problem" role="alert">{{ s.rootError||s.problem }}</p>
    </div>
    <div class="wb-community-section">
      <h3>社区仓库地址</h3>
      <p>填写 owner/repository 或 GitHub 仓库地址。清空表示关闭，环境变量配置优先。</p>
      <div class="wb-community-field">
        <NInput :value="s.repo" size="small" :disabled="!s.readable" :maxlength="120" placeholder="owner/chatcoder-microapps"
          :input-props="{'aria-label':'社区仓库地址','aria-invalid':!!s.repoError}" @update:value="value=>desk.edit(value)"/>
        <NButton size="small" :disabled="!s.readable||s.pending||!desk.host.visit||!communityPath(s.confirmed)" @click="desk.open('visit')">打开</NButton>
      </div>
      <p v-if="s.repoError" role="alert">{{ s.repoError }}</p>
      <p v-if="s.reading||s.saving||s.saved" role="status">{{ s.reading?"读取中…":s.saving?"保存中…":"已保存" }}</p>
      <NButton v-if="!s.readable&&!s.reading" size="small" @click="desk.readSettings()">重读仓库</NButton>
      <div v-if="s.review&&s.readable" class="wb-community-actions">
        <span>当前设置：{{ s.confirmed||"空" }}</span><NButton size="small" @click="desk.discard()">使用当前设置</NButton>
        <NButton size="small" :disabled="!!s.repo.trim()&&!communityPath(s.repo)" @click="desk.flush(true)">保存草稿</NButton>
      </div>
    </div>
    <div class="wb-community-section">
      <header>
        <h3>屏蔽管理</h3>
        <NButton size="small" :disabled="s.unblocking" :aria-expanded="s.visible" @click="blockToggle">{{ s.visible?"收起":"查看与解除" }}</NButton>
      </header>
      <p>屏蔽作者会隐藏其全部社区条目。解除后只影响社区目录和安装，不改变本机副本。</p>
      <div v-if="s.visible" class="wb-community-blocks">
        <p v-if="s.readingBlocks||s.unblocking||s.blockSuccess" role="status">
          {{ s.readingBlocks?"读取屏蔽清单中…":s.unblocking?"正在确认解除结果…":"已解除屏蔽" }}
        </p>
        <p v-if="s.blockError" role="alert">{{ s.blockError }}</p>
        <NButton v-if="s.blockError" size="small" :disabled="s.readingBlocks||s.unblocking" @click="desk.readBlocks()">重读清单</NButton>
        <template v-if="s.blocks">
          <template v-if="count">
            <NInput v-model:value="search" size="small" clearable placeholder="搜索作者或条目" :input-props="{'aria-label':'搜索屏蔽清单'}"/>
            <p v-if="!found" role="status">没有匹配的作者或条目。</p>
            <CommunityBlock v-for="kind in kinds" :key="kind+':'+search" :desk="desk" :kind="kind" :rows="s.blocks[kind]" :query="search" :busy="s.unblocking"/>
          </template>
          <p v-else role="status">还没有屏蔽任何作者或条目</p>
        </template>
      </div>
    </div>
  </div>
</template>
