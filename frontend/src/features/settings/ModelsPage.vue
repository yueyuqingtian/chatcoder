<script setup lang="ts">
import SettingIcon from "../../design/atoms/SettingIcon.vue";
import GeneralChoice from "./GeneralChoice.vue";
/** 模型管理页（1:1 复刻 ModelsPanel.Connection.tsx：连接 / 账号 / 额度 / 代理 / 多 Key / 真实测试）。 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { NButton, NCollapseTransition, NInput, NModal, NSwitch, NTooltip } from "naive-ui";
import { useModels, apiFormatOptions, OAUTH_FORMATS, OAUTH_DEFAULT_BASE } from "../../native-desk/models";
import { revealOnce } from "../../adapters/credentials";
import ProviderSignIn from "./ProviderSignIn.vue";
import KiroImport from "./KiroImport.vue";
import WorkBuddyAccounts from "./WorkBuddyAccounts.vue";
import Ta3Account from "./Ta3Account.vue";
import Ta3ConnectionFields from "./Ta3ConnectionFields.vue";
import TraeAccount from "./TraeAccount.vue";
import AntigravityAccount from "./AntigravityAccount.vue";
import Models from "../../models/Models.vue";
import ProviderFields from "../../models/ProviderFields.vue";
import type { NativeScope } from "../../native/scope";
import Credentials from "./Credentials.vue";
import ProviderProbe from "./ProviderProbe.vue";
import { SettingChoice } from "../../design-support/namedSelect";
import { api } from "../../../../client/src/api/client";
import { readableError } from "../../core/errorMessage";

const { scope } = defineProps<{ scope: NativeScope }>();
const {
  slot, view, actions, saving, loading, selected, configure, patchProvider, complete, refresh, syncStatus,
  confirmation, approve, modal, editing, name, format, url, key, message, region, ta3Base, ta3Sites,
  saveProvider, enabled, proxyMode, proxyUrl, proxyOptions, receipt, checkReceipt,
} = useModels(scope);

const isolated = computed(() => !!scope.profile?.isolated);
const canStore = computed(() => !isolated.value || scope.profile?.keyStorage === true);
const localKiro = computed(() => isolated.value && format.value === "kiro" && editing.value == null);
const oauth = computed(() => !!selected.value && OAUTH_FORMATS.has(selected.value.api_format));
const modalOAuth = computed(() => OAUTH_FORMATS.has(format.value));
const receiptActions = ref<HTMLElement | null>(null);

// 内联主 Key 框（对齐 ModelsPanel.Connection.tsx：单框 + 显隐 + 复制 + 展开多 Key 管理）
const showAllCreds = ref(false);
const showPrimaryKey = ref(false);
const revealedKey = ref<string | null>(null);
const copyingKey = ref(false);
const primaryCred = ref<{ id: number; api_key_preview?: string | null; has_api_key?: boolean } | null>(null);
const credCount = ref(0);
const inlineBase = ref("");
const inlineProxyUrl = ref("");
const credTick = ref(0);
const keyListReady=ref(false), inlineKeyBusy=ref(false);
let ownerEpoch=0, listGeneration=0, secretGeneration=0, keyTimer=0;
let ownedReads=new AbortController();
function owns(epoch:number,pid:number){return epoch===ownerEpoch && selected.value?.id===pid && !ownedReads.signal.aborted;}
function clearVisibleKey(){
  ++secretGeneration;
  window.clearTimeout(keyTimer);
  revealedKey.value=null; showPrimaryKey.value=false; copyingKey.value=false;
}
function changeKeyOwner(){
  ++ownerEpoch; ++listGeneration;
  ownedReads.abort(); ownedReads=new AbortController();
  keyListReady.value=false; inlineKeyBusy.value=false;
  primaryCred.value=null; credCount.value=0;
  clearVisibleKey();
}
onMounted(()=>window.addEventListener("blur",clearVisibleKey));
onBeforeUnmount(()=>{window.removeEventListener("blur",clearVisibleKey);changeKeyOwner();ownedReads.abort();});

async function loadPrimaryCred(pid: number) {
  const epoch=ownerEpoch, generation=++listGeneration;
  keyListReady.value=false;
  clearVisibleKey();
  try {
    const list=await api.listProviderCredentials(pid,ownedReads.signal);
    if (!owns(epoch,pid) || generation!==listGeneration) return;
    if (!Array.isArray(list) || list.some(row=>row.provider_id!==pid)) return;
    credCount.value=list.length; primaryCred.value=list[0]??null;
    keyListReady.value=true;
  } catch {
    // 未读到列表时不能把它当成“无凭据”，更不能在失焦时创建第二条。
    if (owns(epoch,pid) && generation===listGeneration) {primaryCred.value=null; credCount.value=0;}
  }
}
watch(
  () => [selected.value?.id, selected.value?.api_format, canStore.value] as const,
  ([pid]) => {
    changeKeyOwner();
    showAllCreds.value = false;
    inlineBase.value = selected.value?.base_url || "";
    inlineProxyUrl.value = selected.value?.proxy_url || "";
    if (pid != null && selected.value && !OAUTH_FORMATS.has(selected.value.api_format) && canStore.value) {
      void loadPrimaryCred(pid);
    } else {
      primaryCred.value = null;
      credCount.value = 0;
    }
  },
  { immediate: true, flush:"sync" },
);
watch(() => selected.value?.base_url, v => { inlineBase.value = v || ""; });
watch(() => selected.value?.proxy_url, v => { inlineProxyUrl.value = v || ""; });

async function saveInlineBase() {
  const p = selected.value;
  if (!p) return;
  const v = inlineBase.value.trim();
  if (v !== (p.base_url || "")) {
    await patchProvider(p.id, { base_url: v }, "已保存 Base URL");
  }
}

async function saveInlineProxyUrl() {
  const p = selected.value;
  if (!p) return;
  const v = inlineProxyUrl.value.trim();
  if (v !== (p.proxy_url || "")) {
    await patchProvider(p.id, { proxy_url: v }, "已保存代理地址");
  }
}

async function saveInlinePrimaryKey(raw: string) {
  const p = selected.value;
  const row = primaryCred.value;
  const epoch = ownerEpoch;
  if (!p || !keyListReady.value || inlineKeyBusy.value || saving.value || !canStore.value || showPrimaryKey.value) return;
  const value = raw.trim();
  if (!value || value === row?.api_key_preview || value === revealedKey.value || /[•?]{2,}/.test(value)) return;
  inlineKeyBusy.value = true;
  try {
    const saved = row
      ? await api.updateProviderCredential(row.id, {api_key:value})
      : await api.createProviderCredential(p.id, {label:"默认凭据",api_key:value,priority:0,is_active:true});
    if (!owns(epoch,p.id)) return;
    if (saved.provider_id !== p.id || (row && saved.id !== row.id) || !saved.has_api_key) {
      complete("未能核对密钥保存结果。请刷新后确认。");
      return;
    }
    // 保存不等于授权发送：仅多 Key 面板里的明确确认可以设置目标地址和协议。
    ++credTick.value;
    await loadPrimaryCred(p.id);
    if (owns(epoch,p.id)) complete("API Key 已保存");
  } catch (e) {
    if (owns(epoch,p.id)) complete(e instanceof Error && e.message.trim() ? `未能确认密钥保存：${e.message.trim()}` : "未能确认密钥是否保存。请刷新后核对。");
  } finally {
    if (owns(epoch,p.id)) inlineKeyBusy.value = false;
  }
}

// 不把回执缓存到其他供应商：切换、失焦或卸载都让当前显密/复制请求失效。
async function withPrimaryKey(action:"show"|"copy") {
  const row=primaryCred.value, pid=selected.value?.id, epoch=ownerEpoch;
  if (!row?.has_api_key || pid == null || !keyListReady.value || !canStore.value || OAUTH_FORMATS.has(selected.value!.api_format)) return;
  clearVisibleKey();
  const ticket=secretGeneration;
  const signal=ownedReads.signal;
  try {
    const value=await revealOnce(row.id,signal);
    if (!value || !owns(epoch,pid) || ticket!==secretGeneration || row.id!==primaryCred.value?.id) return;
    if (action==="show") {
      revealedKey.value=value; showPrimaryKey.value=true;
      keyTimer=window.setTimeout(clearVisibleKey,15000);
    } else {
      await navigator.clipboard.writeText(value);
      if (!owns(epoch,pid) || ticket!==secretGeneration) return;
      copyingKey.value=true;
      keyTimer=window.setTimeout(clearVisibleKey,1800);
    }
  } catch (err) {
    if (owns(epoch,pid) && ticket===secretGeneration) complete(readableError(err, action==="show"?"未获准显示密钥。":"未能复制密钥。"));
  }
}
function copyPrimaryKey(){void withPrimaryKey("copy");}
function togglePrimaryKey(){
  if(showPrimaryKey.value) clearVisibleKey();
  else void withPrimaryKey("show");
}
function focusCheck() {
  void nextTick(() => {
    if (modal.value && receipt.value && !saving.value) {
      receiptActions.value?.querySelector<HTMLButtonElement>("[data-check-receipt]")?.focus();
    }
  });
}
watch(receipt, (value, prior) => { if (value && !prior) focusCheck(); });
async function verify() { await checkReceipt(); focusCheck(); }
function dismiss() { if (!saving.value) { modal.value = false; key.value = ""; } }

function onCredChanged(msg: string) {
  credTick.value++;
  if (selected.value) void loadPrimaryCred(selected.value.id);
  complete(msg);
}
</script>

<template>
  <Teleport to="#native-page-actions" defer>
    <NButton size="small" :disabled="saving" @click="refresh()"><SettingIcon name="reload"/>刷新</NButton>
    <NButton size="small" type="primary" :disabled="saving" @click="actions.createSupplier"><SettingIcon name="plus"/>添加供应商</NButton>
  </Teleport>
  <div class="wb-model-host"><Models :view="view" :actions="actions" /></div>

  <NModal :show="!!confirmation" preset="dialog" :type="/删除|移除|清空/.test(confirmation?.title??'')?'error':'warning'" style="width:min(446px,94vw)" :title="confirmation?.title"
    positive-text="确认" negative-text="取消" :positive-button-props="{ type: 'error' }" @positive-click="approve"
    @update:show="v => { if (!v) confirmation = undefined; }">
    <p style="overflow-wrap:anywhere;line-height:1.55">{{ confirmation?.message }}</p>
  </NModal>

  <Teleport v-if="slot && selected && !loading" :to="slot">
    <!-- 1. 连接卡片 -->
    <div class="models-section">
      <div class="models-section-title">
        <span>连接</span>
        <NButton v-if="!oauth" size="tiny" quaternary :disabled="saving" @click="configure(selected)">弹窗编辑</NButton>
      </div>

      <Ta3ConnectionFields v-if="selected.api_format === 'ta3'" :key="'ta3conn' + selected.id" :provider="selected" :on-saved="() => refresh(true)" />
      <div v-else class="models-field is-row">
        <label>Base URL</label>
        <NInput
          v-model:value="inlineBase"
          size="small"
          :disabled="saving || (oauth && selected.api_format !== 'kiro' && selected.api_format !== 'antigravity')"
          :placeholder="OAUTH_DEFAULT_BASE[selected.api_format] || 'https://…'"
          :input-props="{ 'aria-label': 'Base URL' }"
          @blur="saveInlineBase"
          @keydown.enter="saveInlineBase"
        />
      </div>

      <div class="models-field is-row">
        <label>API 格式</label>
        <SettingChoice :config="{
          'aria-label': 'API 格式',
          value: selected.api_format,
          options: apiFormatOptions(selected.api_format, isolated, false, scope.profile?.traeAccounts === true),
          disabled: saving || oauth,
          onUpdateValue: v => patchProvider(selected!.id, { api_format: String(v) }, '已更新协议格式'),
        }" />
      </div>

      <div v-if="!oauth && canStore" class="models-field is-row">
        <label>API Key</label>
        <div class="models-field-ctl">
          <NInput
            :key="`pkey-${selected.id}-${primaryCred?.id ?? 'new'}-${showPrimaryKey ? 'open' : 'mask'}-${credTick}`"
            size="small"
            :type="showPrimaryKey ? 'text' : 'password'"
            :default-value="showPrimaryKey ? (revealedKey || primaryCred?.api_key_preview || '') : (primaryCred?.api_key_preview || '')"
            :disabled="saving || !keyListReady || inlineKeyBusy"
            :readonly="showPrimaryKey"
            :placeholder="keyListReady ? 'sk-...' : '凭据未就绪'"
            class="models-key-wrap"
            :input-props="{ 'aria-label': selected.name + ' API Key', autocomplete: 'new-password' }"
            @focus="e => (e.target as HTMLInputElement)?.select()"
            @blur="e => saveInlinePrimaryKey((e.target as HTMLInputElement)?.value || '')"
            @keydown.enter="e => saveInlinePrimaryKey((e.target as HTMLInputElement)?.value || '')"
          >
            <template #suffix>
              <span style="display:inline-flex;align-items:center;gap:2px">
                <NTooltip v-if="primaryCred?.has_api_key">
                  <template #trigger>
                    <NButton size="tiny" quaternary circle aria-label="复制密钥" @click="copyPrimaryKey">
                      <svg v-if="copyingKey" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12" /></svg>
                      <svg v-else width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></svg>
                    </NButton>
                  </template>
                  {{ copyingKey ? "已复制密钥" : "复制密钥" }}
                </NTooltip>
                <NTooltip>
                  <template #trigger>
                    <NButton size="tiny" quaternary circle :aria-label="showPrimaryKey ? '隐藏密钥' : '显示明文密钥'" @click="togglePrimaryKey">
                      <svg v-if="showPrimaryKey" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94" /><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19" /><line x1="1" y1="1" x2="23" y2="23" /></svg>
                      <svg v-else width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" /><circle cx="12" cy="12" r="3" /></svg>
                    </NButton>
                  </template>
                  {{ showPrimaryKey ? "隐藏密钥" : "显示明文密钥" }}
                </NTooltip>
              </span>
            </template>
          </NInput>
          <button type="button" class="models-cred-toggle" @click="showAllCreds = !showAllCreds">
            {{ showAllCreds ? "收起多 Key 管理" : credCount > 1 ? `管理多个 Key（${credCount}）` : "添加更多 Key 轮换使用 / 查看授权状态" }}
          </button>
        </div>
      </div>

      <NCollapseTransition v-if="!oauth && canStore" :show="showAllCreds">
        <div class="wb-model-creds-drawer">
          <Credentials
            :key="'creds' + selected.id + '-' + credTick"
            :provider="selected"
            :disabled="saving"
            :protected-storage="isolated"
            @changed="onCredChanged"
            @strategy="v => patchProvider(selected!.id, { credential_strategy: v }, '已更新轮转策略')"
          />
        </div>
      </NCollapseTransition>
      <p v-else-if="!oauth" class="models-hint" role="status">当前工作区仅能登记免密服务，无法使用本机密钥保管库。</p>

      <div class="models-field is-row">
        <label>连通性</label>
        <ProviderProbe :key="'probe' + selected.id" :provider="selected" :disabled="saving" mode="full" />
      </div>
    </div>

    <!-- 2. 账号与额度卡片 -->
    <div v-if="oauth" class="models-section">
      <div class="models-section-title"><span>账号与额度</span></div>
      <KiroImport v-if="isolated && canStore && selected.api_format === 'kiro'" :key="'kiro' + selected.id" :provider="selected" :disabled="saving" :complete="complete" />
      <WorkBuddyAccounts v-else-if="isolated && canStore && selected.api_format === 'workbuddy'" :key="'wb' + selected.id"
        :id="selected.id" :auth-status="selected.auth_status ?? null" :disabled="saving" :complete="complete" :sync-status="syncStatus"
        :strategy="selected.credential_strategy" @strategy="v => patchProvider(selected!.id, { credential_strategy: v }, '已更新轮转策略')" />
      <Ta3Account v-else-if="isolated && canStore && selected.api_format === 'ta3'" :key="'ta3' + selected.id"
        :provider="selected" :disabled="saving" :complete="complete" />
      <TraeAccount v-else-if="isolated && canStore && selected.api_format === 'trae'" :key="'trae' + selected.id"
        :provider="selected" :disabled="saving" :browser="scope.profile?.traeAccounts === true" :complete="complete" />
      <AntigravityAccount v-else-if="isolated && canStore && selected.api_format === 'antigravity'" :key="'ag' + selected.id"
        :provider="selected" :disabled="saving" :browser="scope.profile?.antigravityAccounts === true" :complete="complete" />
      <ProviderSignIn v-else :key="selected.id + ':' + selected.api_format" :provider="selected"
        :isolated="isolated" :disabled="saving" :complete="complete" />
    </div>

    <!-- 3. 代理卡片 -->
    <div class="models-section">
      <div class="models-section-title">
        <span>网络代理</span>
        <span class="models-section-meta">{{ proxyOptions.find(opt => opt.value === (selected?.proxy_mode || 'inherit'))?.label || '跟随全局' }}</span>
      </div>
      <div class="models-field is-row">
        <label>代理模式</label>
        <div class="models-field-ctl">
          <GeneralChoice label="代理模式" :disabled="saving" :current="selected.proxy_mode||'inherit'"
            :values="proxyOptions.map(opt=>[opt.value,opt.label] as const)"
            @change="v=>patchProvider(selected!.id,{proxy_mode:v},'已更新代理模式')"/>
        </div>
      </div>
      <NCollapseTransition :show="selected.proxy_mode === 'custom'">
        <div class="models-field is-row">
          <label>代理地址</label>
          <NInput v-model:value="inlineProxyUrl" size="small" placeholder="http://127.0.0.1:7897" :input-props="{ 'aria-label': '代理地址' }" @blur="saveInlineProxyUrl" @keydown.enter="saveInlineProxyUrl" />
        </div>
      </NCollapseTransition>
      <div class="models-field is-row">
        <label>代理探测</label>
        <ProviderProbe :key="'proxyprobe' + selected.id" :provider="selected" :disabled="saving" mode="proxy" />
      </div>
    </div>
  </Teleport>

  <NModal v-model:show="modal" preset="card" :title="editing == null ? '添加供应商' : '编辑供应商'"
    class="provider-editor" style="width:min(520px,94vw)" :closable="!saving" :mask-closable="!saving" :close-on-esc="!saving" @after-leave="key = ''">
    <div class="desk-form">
      <div class="settings-modal-form" :inert="!!receipt || saving">
        <ProviderFields :name="name" :format="format" :options="apiFormatOptions(format, isolated, canStore && editing == null, scope.profile?.traeAccounts === true)"
          :rename="v => name = v" :change-format="v => { format = v; key = ''; if(v==='commandcode'&&!url.trim())url=OAUTH_DEFAULT_BASE.commandcode; }" />
        <template v-if="localKiro">
          <label>服务区域</label>
          <NInput v-model:value="region" placeholder="us-east-1" :input-props="{ 'aria-label': '服务区域' }" />
          <small>保存后可导入登录资料、查看积分和同步内置模型。</small>
        </template>
        <template v-else-if="format === 'ta3'">
          <label>Ta+3 站点地址</label>
          <SettingChoice :config="{ 'aria-label': '快速选择 Ta+3 站点', value: ta3Sites.some(s => s.value === ta3Base) ? ta3Base : '', options: ta3Sites, disabled: saving, onUpdateValue: v => ta3Base = String(v) }" />
          <NInput v-model:value="ta3Base" placeholder="https://newcoder-inner.yinhaiyun.com/ta3api" :input-props="{ 'aria-label': '自定义 Ta+3 站点地址' }" />
          <small>支持内网、外网及自定义牛码地址；登录后支持多轮对话、DeepSeek/OpenAI/Anthropic 模型与用量趋势图。</small>
        </template>
        <small v-else-if="modalOAuth && format === 'trae'">保存后可登录并同步模型目录。</small>
        <small v-else-if="modalOAuth && format === 'antigravity'">保存后可导入短期授权、查看三池环形额度仪表并同步模型。</small>
        <small v-else-if="modalOAuth">保存后可登录、同步目录、查询积分和签到。</small>
        <template v-else>
          <label>Base URL</label>
          <NInput v-model:value="url" :placeholder="OAUTH_DEFAULT_BASE[format] || 'https://.../v1'" :input-props="{ 'aria-label': 'Base URL' }" />
        </template>
        <template v-if="isolated">
          <label>代理方式</label>
          <SettingChoice :config="{ 'aria-label': '代理方式', value: proxyMode, options: proxyOptions, disabled: saving, onUpdateValue: v => proxyMode = String(v) }" />
          <NInput v-if="proxyMode === 'custom'" v-model:value="proxyUrl" placeholder="http://127.0.0.1:7897" :input-props="{ 'aria-label': '代理地址' }" />
        </template>
        <template v-if="isolated && !modalOAuth">
          <template v-if="canStore && editing == null">
            <label>API Key</label>
            <NInput v-model:value="key" type="password"  :placeholder="format==='commandcode'?'user_...':'sk-...'"
              :input-props="{ 'aria-label': 'API Key', autocomplete: 'new-password' }" />
            <small role="status">通过本机保护存储加密保存；保存后可在「管理多个 Key」中管理授权与轮转。</small>
          </template>
          <p v-else-if="canStore" role="status">密钥请在详情页「连接 / 管理多个 Key」区域维护。</p>
          <p v-else role="status">当前本机密钥保管库不可用，仅可登记无需密钥的服务。</p>
        </template>
        <div v-else-if="!modalOAuth" class="settings-modal-form-row">
          <label>API Key {{editing==null?"":"(留空不修改)"}}</label>
          <NInput v-model:value="key" type="password" :placeholder="editing == null ? 'API Key' : '留空保留原 Key'"
          :input-props="{ 'aria-label': 'API Key', autocomplete: 'new-password' }" />
        </div>
        <small v-if="format==='commandcode'" class="models-hint">CommandCode 直连模式，请使用以 user_ 开头的密钥。</small>
        <div class="settings-modal-form-row">
          <label>启用状态</label>
          <NSwitch v-model:value="enabled" aria-label="启用状态"/>
        </div>
      </div>
      <p v-if="message" class="models-err" role="alert">{{ message }}</p>
      <footer ref="receiptActions" class="desk-tools" style="flex-wrap:wrap;justify-content:flex-end;gap:8px">
        <NButton :disabled="saving" @click="dismiss">取消</NButton>
        <NButton v-if="receipt" data-check-receipt type="primary" :loading="saving" @click="verify">核对供应商列表</NButton>
        <NButton type="primary" :disabled="!name.trim() || (!modalOAuth&&!url.trim()) || saving || !!receipt || view.list !== 'ready'" :loading="saving && !receipt" @click="saveProvider">{{editing==null?"创建":"保存"}}</NButton>
      </footer>
    </div>
  </NModal>
</template>

<style scoped>
.provider-editor .settings-modal-form {display:flex;flex-direction:column;gap:10px;min-width:0}
.provider-editor .settings-modal-form-row {display:flex;flex-direction:column;align-items:flex-start;gap:4px}
.provider-editor .settings-modal-form label {font-size:12px;font-weight:500;color:var(--text-2);line-height:1.5}
.provider-editor .settings-modal-form small {font-size:12px;line-height:1.6;overflow-wrap:anywhere}
</style>
