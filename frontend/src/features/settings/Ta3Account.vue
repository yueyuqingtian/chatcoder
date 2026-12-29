<script setup lang="ts">
/** Ta+3 账号卡片（plan-r0108-13：统一采用 ProviderAccountCard，精简次要按钮并消除嵌套间隙）。 */
import { computed } from "vue";
import { NButton, NDropdown, NModal, type DropdownOption } from "naive-ui";
import type { ProviderOut } from "../../../../client/src/api/client";
import { useBrowserAccount } from "./useBrowserAccount";
import ProviderAccountCard from "./ProviderAccountCard.vue";
import Ta3Usage from "./Ta3Usage.vue";

const p = defineProps<{ provider: ProviderOut; disabled: boolean; complete: (text: string) => void }>();
const { id, session, alternativeOrg, nonce, confirm, organization: account, busy, locked, message, failed, usageBusy, check, sync, start, cancel, open, logout } = useBrowserAccount("ta3", p);

const stateText = computed(() => nonce.value ? "等待授权…" : account.value ? "已连接" : session.value?.status === "expired" ? "已过期" : session.value ? "未登录" : "待核实");
const stateTone = computed<"on" | "warn" | "off">(() => account.value ? "on" : (nonce.value || session.value?.status === "expired") ? "warn" : "off");
const moreOptions = computed<DropdownOption[]>(() => {
  const list: DropdownOption[] = [];
  if (session.value) list.push({ label: "重新核对状态", key: "check" });
  if (account.value && alternativeOrg.value) list.push({ label: "切换到其他可用组织", key: "switch-org" });
  if (account.value) list.push({ label: "在浏览器查看额度", key: "open-quota" });
  if (account.value || session.value?.status === "expired") {
    list.push({ type: "divider", key: "div" });
    list.push({ label: "退出登录", key: "logout" });
  }
  return list;
});
function onMoreSelect(key: string) {
  if (locked.value) return;
  if (key === "check") void check();
  else if (key === "switch-org") void sync(false, true);
  else if (key === "open-quota") void open(true);
  else if (key === "logout") confirm.value = true;
}
</script>

<template>
  <div class="ta3-acct" data-provider-format="ta3" aria-label="Ta+3 账号">
    <ProviderAccountCard
      :avatar="(account?.label || provider.name || 'T').slice(0, 1).toUpperCase()"
      tone="indigo"
      :title="account ? `${account.label} · ${account.orgId === 'personal' ? '个人' : account.orgId}` : session?.status === 'expired' ? '登录已过期' : session ? '尚未登录' : '登录状态待核实'"
      :state-text="stateText"
      :state-tone="stateTone"
      :subtitle="message || (account ? '已保存登录信息，可直接同步模型目录与查看额度。' : '点击「网页登录」，在系统浏览器授权后自动同步牛码模型。')"
    >
      <template #actions>
        <template v-if="nonce">
          <NButton size="small" type="primary" :disabled="locked" @click="open()">打开登录页</NButton>
          <NButton size="small" quaternary :disabled="locked" @click="cancel">取消登录</NButton>
        </template>
        <NButton v-else-if="!session" size="small" :disabled="locked" @click="check">重新核对</NButton>
        <template v-else>
          <NButton size="small" :type="account ? 'default' : 'primary'" :disabled="locked" @click="start">
            {{ account || session.status === "expired" ? "重新登录" : "网页登录" }}
          </NButton>
          <NButton v-if="account" size="small" :disabled="locked" @click="sync()">同步模型</NButton>
          <NDropdown v-if="moreOptions.length" trigger="click" :options="moreOptions" @select="onMoreSelect">
            <NButton size="small" quaternary :disabled="locked" aria-label="更多账号操作">···</NButton>
          </NDropdown>
        </template>
      </template>
    </ProviderAccountCard>
    <p v-if="failed && message" class="ta3-acct-err" role="alert">{{ message }}</p>
    <Ta3Usage v-if="account && !nonce" :id="id" :account="account" :disabled="p.disabled || busy" @busy="v => usageBusy = v" />
    <NModal v-model:show="confirm" preset="dialog" style="width: min(446px, 94vw)" type="warning" title="退出 Ta+3？"
      positive-text="退出" negative-text="取消" @positive-click="logout">
      仅移除本机授权，保留已同步模型。管理平台浏览器登录需单独退出。
    </NModal>
  </div>
</template>

<style scoped>
.ta3-acct { display: grid; gap: 14px; min-width: 0; line-height: 1.55; overflow-wrap: anywhere; }
.ta3-acct-err { margin: 0; font-size: 12px; color: var(--error); line-height: 1.5; }
</style>
