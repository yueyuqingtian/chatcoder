<script setup lang="ts">
/** plan-retry-ui-23：1:1 复刻老版 ErrorCard.tsx 与 global.chat.css / flow.code.css 的红底圆角错误卡片。
 *  复用全局 .turn-item.turn-item-error / .err-* 样式，无左侧装饰竖线，支持分类标题、重试次数角标、
 *  建议提示、可折叠详情、复制反馈、重试与关闭。 */
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { NCollapseTransition, NTooltip } from "naive-ui";
import { writeClipboardText } from "../core/clipboard";

const props = withDefaults(defineProps<{
  text: string;
  title?: string;
  en?: boolean;
  variant?: "inline" | "trailing";
  retryLabel?: string;
  canRetry?: boolean;
  canDismiss?: boolean;
}>(), { variant: "inline", canRetry: false, canDismiss: true });

const emit = defineEmits<{ retry: []; dismiss: [] }>();

const SUMMARY_MAX = 96;
const DETAIL_MIN_EXTRA = 20;

const ERROR_KINDS: Array<{ re: RegExp; title: string; titleEn: string; hint: string; hintEn: string }> = [
  { re: /provider_credentials_all_disabled|全部处于停用状态/i,
    title: "账号已全部停用", titleEn: "All accounts disabled",
    hint: "请在模型管理中启用至少一个可用账号后重试", hintEn: "Enable at least one account in Models" },
  { re: /model_not_found|unknown model|invalid model|no such model|model does not exist|未找到模型|模型不存在/i,
    title: "模型或接口不存在", titleEn: "Model or endpoint not found",
    hint: "上游返回模型不存在，请重新同步模型目录或切换可用模型", hintEn: "Re-sync the model catalog or switch models" },
  { re: /\b404\b|not found/i,
    title: "接口暂不可用（HTTP 404）", titleEn: "Endpoint unavailable (HTTP 404)",
    hint: "可能是网关节点抖动或路由切换；如已重试仍失败，请展开详情核对或重新同步模型目录", hintEn: "Gateway routing may be unstable; expand details or re-sync models" },
  { re: /\b(401|403)\b|unauthori[sz]ed|forbidden|invalid[_ ]?api[_ ]?key|authentication|鉴权|认证失败|未接受当前模型密钥|未授予本次请求权限/i,
    title: "鉴权失败", titleEn: "Authentication failed",
    hint: "请检查该供应商的 API Key、账号登录状态或组织/模型权限", hintEn: "Check your API key, sign-in state, or permissions" },
  { re: /\b429\b|rate[_ ]?limit|too many requests|请求过于频繁|限流/i,
    title: "请求过于频繁", titleEn: "Rate limited",
    hint: "供应商触发限流，稍等片刻后点击重试", hintEn: "Rate limited by provider, retry in a moment" },
  { re: /quota|insufficient|balance|余额|额度|billing/i,
    title: "额度不足", titleEn: "Quota exceeded",
    hint: "请检查账户余额或套餐额度，或在供应商设置中重置/透支", hintEn: "Check account balance or quota" },
  { re: /context[_ ]?length|maximum context|too many tokens|prompt is too long|上下文.*(超|过)长/i,
    title: "上下文超长", titleEn: "Context too long",
    hint: "请压缩当前会话或新开会话后重试", hintEn: "Compact this session or start a new one" },
  { re: /timed? ?out|timeout|超时/i,
    title: "请求超时", titleEn: "Request timed out",
    hint: "网络较慢或上游响应繁忙，可直接重试", hintEn: "Slow network or busy upstream, retry directly" },
  { re: /ECONN|ENOTFOUND|EAI_AGAIN|network|fetch failed|socket|连接(失败|被拒|中断)|网络/i,
    title: "网络连接异常", titleEn: "Network error",
    hint: "请检查网络连接或代理设置后重试", hintEn: "Check network or proxy settings" },
  { re: /\b5\d\d\b|internal server error|bad gateway|service unavailable|overloaded|网关|服务不可用/i,
    title: "服务端错误", titleEn: "Server error",
    hint: "供应商服务暂时不可用，请稍后重试", hintEn: "Provider is temporarily unavailable" },
];

function clip(text: string, max = SUMMARY_MAX): string {
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max).trimEnd()}…` : t;
}

function splitErrorText(text: string): { summary: string; detail: string | null } {
  const raw = text.trim();
  if (!raw) return { summary: "", detail: null };
  const api = /^ApiError:\s*([^\r\n]+)/.exec(raw);
  if (api) return { summary: clip(api[1]), detail: raw };
  const nl = raw.indexOf("\n");
  if (nl > 0) {
    const first = raw.slice(0, nl).trim();
    const summary = clip(first);
    const rest = raw.slice(nl + 1).replace(/^\s*\n/, "").trimEnd();
    return { summary, detail: summary === first ? rest || null : raw };
  }
  const zh = raw.indexOf("：");
  const enSep = raw.indexOf(": ");
  const sep = zh < 0 ? enSep : enSep < 0 ? zh : Math.min(zh, enSep);
  if (sep > 0 && sep <= SUMMARY_MAX) {
    const tail = raw.slice(sep + 1).trim();
    if (tail.length > DETAIL_MIN_EXTRA) return { summary: clip(raw.slice(0, sep)), detail: tail };
    return { summary: clip(raw), detail: null };
  }
  const clipped = clip(raw);
  return { summary: clipped, detail: clipped === raw ? null : raw };
}

const open = ref(false);
const copied = ref(false);
const copyFailed = ref(false);
let copyTimer = 0;
let copyGen = 0;
watch(() => props.text, () => {
  copyGen++;
  window.clearTimeout(copyTimer);
  copied.value = false;
  copyFailed.value = false;
  open.value = false;
});
onBeforeUnmount(() => {
  copyGen++;
  window.clearTimeout(copyTimer);
});

const rawText = computed(() => props.text.trim());
const retryBadge = computed(() => {
  const m = /（已(?:自动|按设置)重试\s*(\d+)\s*次(?:仍失败)?）/.exec(rawText.value);
  if (!m) return "";
  return props.en ? `Retried ${m[1]}×` : `已重试 ${m[1]} 次`;
});
const info = computed(() => {
  const kind = props.title ? null : ERROR_KINDS.find(k => k.re.test(rawText.value));
  const heading = props.title ?? (kind ? (props.en ? kind.titleEn : kind.title) : (props.en ? "Error" : "执行出错"));
  let { summary, detail } = splitErrorText(rawText.value);
  if (detail && summary.trim() === heading.trim()) {
    const lead = clip(detail.split("\n")[0] ?? "");
    summary = lead;
    if (lead === detail.trim()) detail = null;
  }
  // 去掉已在角标里体现的尾部重试后缀，避免摘要过长重复。
  if (retryBadge.value) {
    summary = summary.replace(/（已(?:自动|按设置)重试\s*\d+\s*次(?:仍失败)?）\s*$/, "").trim();
  }
  const showDetail = detail ?? (rawText.value.length > SUMMARY_MAX ? rawText.value : null);
  return {
    heading,
    summary: summary || rawText.value,
    hint: kind ? (props.en ? kind.hintEn : kind.hint) : "",
    detail: showDetail,
  };
});

async function copy() {
  const req = ++copyGen;
  copyFailed.value = false;
  const ok = await writeClipboardText(rawText.value);
  if (req !== copyGen) return;
  if (ok) {
    copied.value = true;
    window.clearTimeout(copyTimer);
    copyTimer = window.setTimeout(() => { copied.value = false; }, 1500);
  } else {
    copyFailed.value = true;
    copied.value = false;
  }
}
</script>

<template>
  <div class="turn-item turn-item-error" :class="{ 'flow-error-card': variant === 'trailing' }" role="alert">
    <div class="err-head">
      <!-- 1:1 对齐老版 IconToneBadge tone="error"（实心红圆白感叹号） -->
      <svg class="err-icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="8" cy="8" r="7" fill="currentColor" />
        <path d="M8 4.4v4.3" stroke="var(--bg-main, #fff)" stroke-width="1.65" stroke-linecap="round" />
        <circle cx="8" cy="11.3" r="0.95" fill="var(--bg-main, #fff)" />
      </svg>
      <div class="err-text">
        <div class="err-title-row">
          <span class="err-title">{{ info.heading }}</span>
          <span v-if="retryBadge" class="err-retry-pill">{{ retryBadge }}</span>
        </div>
        <div class="err-summary">{{ info.summary }}</div>
        <div v-if="info.hint" class="err-hint">{{ info.hint }}</div>
      </div>
      <div class="err-actions">
        <button v-if="info.detail" type="button" class="btn btn-ghost btn-xs err-toggle-btn"
          :aria-expanded="open" @click="open = !open">
          {{ open ? (en ? "Hide" : "收起") : (en ? "Details" : "详情") }}
          <svg class="err-chevron" :class="{ open }" width="12" height="12" viewBox="0 0 24 24"
            fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>
        <NTooltip>
          <template #trigger>
            <button type="button" class="btn btn-ghost btn-xs btn-icon-only"
              :aria-label="copied ? (en ? 'Copied' : '已复制') : copyFailed ? (en ? 'Copy failed' : '复制失败') : (en ? 'Copy error' : '复制报错')"
              @click="copy">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path v-if="copied" d="m4 12 5 5L20 6" />
                <template v-else>
                  <rect x="9" y="9" width="13" height="13" rx="2" />
                  <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                </template>
              </svg>
            </button>
          </template>
          {{ copied ? (en ? "Copied" : "已复制") : copyFailed ? (en ? "Copy failed" : "复制失败") : (en ? "Copy error" : "复制报错") }}
        </NTooltip>
        <slot name="retry">
          <button v-if="canRetry" type="button" class="btn btn-ghost btn-xs" @click="emit('retry')">
            {{ retryLabel || (en ? "Retry" : "重试") }}
          </button>
        </slot>
        <NTooltip v-if="canDismiss">
          <template #trigger>
            <button type="button" class="btn btn-ghost btn-xs btn-icon-only"
              :aria-label="en ? 'Dismiss' : '关闭'" @click="emit('dismiss')">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M18 6 6 18M6 6l12 12" />
              </svg>
            </button>
          </template>
          {{ en ? "Dismiss" : "关闭" }}
        </NTooltip>
      </div>
    </div>
    <NCollapseTransition v-if="info.detail" :show="open">
      <div class="err-detail">{{ info.detail }}</div>
    </NCollapseTransition>
  </div>
</template>

<style scoped>
.err-title-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.err-retry-pill {
  display: inline-flex;
  align-items: center;
  padding: 0 6px;
  height: 18px;
  border-radius: var(--r-pill, 999px);
  font-size: 11px;
  font-weight: 500;
  line-height: 18px;
  color: var(--error);
  background: color-mix(in srgb, var(--error) 11%, transparent);
}
.err-toggle-btn { gap: 2px; }
.err-chevron { transition: transform var(--dur-fast, 160ms) var(--ease-standard, ease); }
.err-chevron.open { transform: rotate(180deg); }
</style>
