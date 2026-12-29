<script setup lang="ts">
/** Ta+3 主/备用连接地址（1:1 复刻 client/src/components/settings/Ta3ConnectionFields.tsx）。
 *  防抖 300ms 串行自动保存，避免慢响应覆盖用户最新输入。 */
import { onBeforeUnmount, ref, watch } from "vue";
import { NInput } from "naive-ui";
import { api, type ProviderOut } from "../../../../client/src/api/client";

const PRIMARY = "https://newcoder-inner.yinhaiyun.com/ta3api";
const props = defineProps<{ provider: ProviderOut; disabled?: boolean }>();
const emit = defineEmits<{ saved: [] }>();

const primary = ref(props.provider.base_url || PRIMARY);
const alternates = ref((props.provider.ta3_alt_base_urls || []).join("\n"));
const error = ref("");
const status = ref("");
let timer: ReturnType<typeof setTimeout> | undefined;
let queue: Promise<void> = Promise.resolve();
let revision = 0;
let alive = true;

watch(() => props.provider.id, () => {
  primary.value = props.provider.base_url || PRIMARY;
  alternates.value = (props.provider.ta3_alt_base_urls || []).join("\n");
  error.value = "";
  status.value = "";
});

onBeforeUnmount(() => {
  alive = false;
  if (timer) clearTimeout(timer);
});

function validBase(value: string): boolean {
  try {
    const url = new URL(value);
    return /^(http|https):$/.test(url.protocol)
      && Boolean(url.hostname)
      && !url.username
      && !url.password
      && !url.search
      && !url.hash
      && !/\s|\\/.test(value);
  } catch {
    return false;
  }
}

function edit(base: string, fallback: string) {
  primary.value = base;
  alternates.value = fallback;
  if (timer) clearTimeout(timer);
  const version = ++revision;
  const normalized = base.trim().replace(/\/+$/, "");
  const extra = [...new Set(fallback.split(/[,;\r\n]+/).map(v => v.trim().replace(/\/+$/, "")).filter(Boolean))];
  if (!validBase(normalized) || extra.some(v => !validBase(v))) {
    error.value = "请填写完整 HTTP/HTTPS API 基址，不含账号、查询参数或片段。";
    status.value = "";
    return;
  }
  error.value = "";
  status.value = "等待保存…";
  timer = setTimeout(() => {
    queue = queue.then(async () => {
      if (!alive || version !== revision) return;
      status.value = "正在保存…";
      try {
        await api.updateProvider(props.provider.id, {
          base_url: normalized,
          ta3_alt_base_urls: extra.filter(v => v !== normalized),
        });
        if (alive && version === revision) {
          status.value = "已保存";
          emit("saved");
        }
      } catch (cause) {
        if (alive && version === revision) {
          error.value = cause instanceof Error ? cause.message : String(cause);
          status.value = "保存失败";
        }
      }
    });
  }, 300);
}
</script>

<template>
  <div class="ta3-conn">
    <div class="models-field is-row">
      <label :for="`ta3-primary-${provider.id}`">主 API 地址</label>
      <NInput
        :input-props="{ id: `ta3-primary-${provider.id}` }"
        :value="primary"
        :disabled="disabled"
        :status="error ? 'error' : undefined"
        :placeholder="PRIMARY"
        @update:value="v => edit(v, alternates)"
      />
    </div>
    <div class="models-field is-row">
      <label :for="`ta3-alternates-${provider.id}`">备用 API 地址</label>
      <NInput
        :input-props="{ id: `ta3-alternates-${provider.id}` }"
        type="textarea"
        :rows="2"
        :value="alternates"
        :disabled="disabled"
        :status="error ? 'error' : undefined"
        placeholder="每行一个完整 API 基址；留空则只使用主地址"
        @update:value="v => edit(primary, v)"
      />
    </div>
    <div class="models-hint ta3-conn-hint">
      <span>包含服务路径（如 /ta3api）。主地址不可达时依次使用备用地址，修改后自动保存。</span>
      <div>当前连接：{{ provider.ta3_resolved_base_url || provider.base_url || "尚未连接" }}</div>
      <div role="status" aria-live="polite" class="ta3-conn-state" :class="{ 'is-err': !!error }">
        {{ error || status }}
      </div>
    </div>
  </div>
</template>

<style scoped>
.ta3-conn { display: grid; gap: 10px; min-width: 0; }
.ta3-conn-hint { display: grid; gap: 2px; line-height: 1.55; padding: 0; color: var(--text-3); font-size: 12px; }
.ta3-conn-state { min-height: 1.55em; color: var(--text-2); }
.ta3-conn-state.is-err { color: var(--error); }
</style>
