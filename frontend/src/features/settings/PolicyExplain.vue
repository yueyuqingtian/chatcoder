<script setup lang="ts">
/** S14 审批解释模型偏好：修改即保存，换模型同步重置思考深度，读取与写入失败均保留显式重试。 */
import { computed, onMounted, ref, shallowRef } from "vue";
import { NButton, NSelect } from "naive-ui";
import type { SettingModel } from "../../core/settingsModels";
import { SettingsModelPicker } from "../../models/SettingsModelPicker";
import type { Explain, ExplainHost } from "../../plugins/policy";
import { usePreferences } from "../../plugins/usePreferences";

defineOptions({ name: "PolicyExplain" });
const props = defineProps<{ host: ExplainHost }>();

const models = shallowRef<SettingModel[]>([]);
const issue = ref(false);
const prefs = usePreferences<Explain>(props.host);

const modelId = computed(() => prefs.cfg.value?.approval_explain_model_id ?? null);
const efforts = computed(() => models.value.find(m => m.id === modelId.value && m.available)?.reasoning_efforts || []);
const effortOptions = computed(() => [
  { value: "", label: "跟随会话思考深度" },
  ...efforts.value.map(value => ({ value, label: value })),
]);

async function loadModels() {
  issue.value = false;
  try {
    const list = await props.host.models(prefs.signal);
    if (!prefs.signal.aborted) models.value = list;
  } catch {
    issue.value = true;
  }
}

onMounted(() => void loadModels());

function pickModel(id: number | null) {
  if (prefs.signal.aborted) return;
  prefs.patch("approval_explain_model_id", id, true);
  prefs.patch("approval_explain_reasoning_effort", null, true);
}
</script>

<template>
  <div v-if="prefs.readFailed.value" role="alert">
    审批偏好读取失败。
    <NButton size="small" @click="void prefs.load()">重试</NButton>
  </div>
  <p v-else-if="!prefs.cfg.value">正在读取…</p>
  <section v-else class="wb-setting-group">
    <h3>审批解释模型</h3>
    <div v-if="issue" role="alert">
      模型列表获取失败。
      <NButton size="small" @click="void loadModels()">重试</NButton>
    </div>
    <div class="wb-setting-row">
      <div class="wb-setting-copy">
        <strong>解释专用模型</strong>
        <p>仅在你点击审批卡的「解释」时生效。</p>
      </div>
      <div class="wb-setting-control">
        <div class="wb-policy-picker">
          <SettingsModelPicker :port="host" :models="models" :value="modelId" inherit="跟随会话模型（默认）" :pick="pickModel" />
        </div>
      </div>
    </div>
    <div class="wb-setting-row">
      <div class="wb-setting-copy">
        <strong>解释专用思考深度</strong>
        <p>{{ efforts.length ? "未设置时跟随当前会话。" : "需选择支持思考深度的模型。" }}</p>
      </div>
      <div class="wb-setting-control">
        <NSelect :value="prefs.cfg.value.approval_explain_reasoning_effort ?? ''" :disabled="!efforts.length"
          aria-label="解释专用思考深度" :options="effortOptions"
          @update:value="v => prefs.patch('approval_explain_reasoning_effort', v || null, true)" />
      </div>
    </div>
    <div v-if="prefs.writeFailed.value" role="alert">
      保存失败。
      <NButton size="small" @click="void prefs.flush(true)">重试</NButton>
    </div>
  </section>
</template>
