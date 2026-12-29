<script setup lang="ts">
/** TRAE 账号卡片（plan-r0108-13：统一使用 ProviderAccountCard 视觉规范）。 */
import { computed } from "vue";
import { NButton, NModal } from "naive-ui";
import type { ProviderOut } from "../../../../client/src/api/client";
import { useBrowserAccount } from "./useBrowserAccount";
import ProviderAccountCard from "./ProviderAccountCard.vue";

const p = defineProps<{ provider: ProviderOut; browser: boolean; disabled: boolean; complete: (text: string) => void }>();
const { session, nonce, confirm, regional: account, locked, message, failed, check, sync, start, cancel, open, logout } = useBrowserAccount("trae", p);

const stateText = computed(() => nonce.value ? "等待授权…" : account.value ? "已连接" : session.value?.status === "expired" ? "已过期" : session.value ? "未登录" : "待核实");
const stateTone = computed<"on" | "warn" | "off">(() => account.value ? "on" : (nonce.value || session.value?.status === "expired") ? "warn" : "off");
</script>
<template>
  <div class="trae-acct" data-provider-format="trae" aria-label="TRAE 账号">
    <ProviderAccountCard
      :avatar="(account?.label || provider.name || 'T').slice(0, 1).toUpperCase()"
      tone="emerald"
      :title="account ? `${account.label} · ${account.region}` : session?.status === 'expired' ? '登录已过期' : '尚未登录'"
      :state-text="stateText"
      :state-tone="stateTone"
      :subtitle="(!p.browser && session ? '宿主未配置 TRAE 客户端，可清除已有的本机授权。' : '') || (message && !failed ? message : `${provider.base_url} · 登录并同步目录后，可在模型选择器中查看可用的对话模型。`)"
    >
      <template #actions>
        <template v-if="nonce">
          <NButton size="small" type="primary" :disabled="locked" @click="open()">打开登录页</NButton>
          <NButton size="small" quaternary :disabled="locked" @click="cancel">取消登录</NButton>
        </template>
        <NButton v-else-if="!session" size="small" :disabled="locked" @click="check">重新核对</NButton>
        <template v-else>
          <NButton v-if="p.browser" size="small" :type="account ? 'default' : 'primary'" :disabled="locked" @click="start">{{ account ? "重新登录" : "登录并同步" }}</NButton>
          <NButton v-if="account && p.browser" size="small" :disabled="locked" @click="sync()">同步模型</NButton>
          <NButton v-if="account || session.status === 'expired'" size="small" quaternary :disabled="locked" @click="confirm = true">退出</NButton>
        </template>
      </template>
    </ProviderAccountCard>
    <p v-if="failed && message" class="trae-err" role="alert">{{ message }}</p>
    <NModal v-model:show="confirm" preset="dialog" style="width:min(446px,94vw)" type="warning" title="退出 TRAE？"
      positive-text="退出" negative-text="取消" @positive-click="logout">将尝试撤销远端授权。即使未收到远端确认，仍会清除本机凭据并保留已同步模型。</NModal>
  </div>
</template>
<style scoped>
.trae-acct { display: grid; gap: 10px; min-width: 0; line-height: 1.55; overflow-wrap: anywhere; }
.trae-err { margin: 0; font-size: 12px; color: var(--error); line-height: 1.5; }
</style>
