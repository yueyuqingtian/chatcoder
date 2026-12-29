<script setup lang="ts">
/** S06 电脑操控基础配置：引擎状态探测、桌面/浏览器权限二次确认开关、截图与坐标设置。 */
import { computed, onMounted, ref, shallowRef } from "vue";
import { NButton, NInput, NModal, NSelect, NSlider, NSwitch } from "naive-ui";
import { describeProbe, maxSide, type CoordMode, type DesktopCfg, type DesktopHost } from "../../core/desktop";
import GeneralChoice from "./GeneralChoice.vue";
import DesktopFastModels from "./DesktopFastModels.vue";
import { usePreferences } from "../../plugins/usePreferences";
import "../../plugins/settingRows.css";

defineOptions({ name: "DesktopBasic" });
const props = defineProps<{ host: DesktopHost }>();

type SwitchName =
  | "desktop_enabled"
  | "desktop_plain_ops_enabled"
  | "browser_enabled"
  | "browser_headless"
  | "desktop_recipe_enabled"
  | "desktop_require_foreground";

const t = (key: string, args?: Record<string, string | number>) => props.host.t(key, args);
const en = computed(() => props.host.en);
const retry = computed(() => (en.value ? "Retry" : "重试"));

const dim = ref("");
const notice = ref("");
const probing = ref(false);
const status = shallowRef<Awaited<ReturnType<DesktopHost["status"]>>>();
const actorModels = ref<Array<{ label: string; value: number }>>([
  { label: props.host.en ? "Auto (local fast model if enabled, else session)" : "自动（优先已启用的本地快模型，否则跟随会话）", value: 0 },
]);
const confirm = shallowRef<{ field: SwitchName; title: string; value: boolean }>();

const s = usePreferences<DesktopCfg>(props.host, (c) => {
  dim.value = String(c.desktop_screenshot_max_dim);
});

const cfg = computed(() => s.cfg.value);
const inputDisabled = computed(() => !cfg.value?.desktop_enabled || !cfg.value?.desktop_plain_ops_enabled);
const core = computed(() => {
  const live = status.value;
  return !live ? "unknown" : live.running ? "running" : live.core_found ? "idle" : "missing";
});
const coordModes: CoordMode[] = ["auto", "pixel", "norm1000"];

async function check() {
  try {
    const info = await props.host.status(s.signal);
    if (!s.signal.aborted) status.value = info;
  } catch {
    /* 离线时显示未知，不主动启动服务。 */
  }
}

async function probe() {
  if (probing.value || status.value?.core_found === false || s.signal.aborted) return;
  probing.value = true;
  notice.value = "";
  try {
    if (!(await s.flush()) || s.signal.aborted) return;
    const r = await props.host.probe();
    if (s.signal.aborted) return;
    if (!r.ok) throw Error();
    notice.value = describeProbe(props.host.t, r.info, r.calib);
    await check();
  } catch {
    if (!s.signal.aborted) notice.value = t("dp.probe.fail", { error: en.value ? "Unavailable" : "未能完成检测" });
  } finally {
    probing.value = false;
  }
}

function updateDimension(value: string) {
  dim.value = value;
  if (value !== "" && !/^\d+$/.test(value)) return;
  const next = maxSide(value);
  if (s.cfg.value?.desktop_screenshot_max_dim !== next) s.patch("desktop_screenshot_max_dim", next, true);
}

function onSwitchChange(key: SwitchName, id: string, v: boolean, off = false) {
  if (off) return;
  const title = t(`dp.${id}`);
  if ((key === "desktop_require_foreground" && !v) || (v && key !== "desktop_require_foreground")) {
    confirm.value = { field: key, title, value: v };
    return;
  }
  s.patch(key, v);
}

function confirmSwitch() {
  const a = confirm.value;
  confirm.value = undefined;
  if (a) s.patch(a.field, a.value);
}

async function loadActorModels() {
  if (!props.host.listModels) return;
  try {
    const list = await props.host.listModels();
    if (s.signal.aborted) return;
    const active = list.filter((m) => m.is_active !== false);
    actorModels.value = [
      { label: props.host.en ? "Auto (local fast model if enabled, else session)" : "自动（优先已启用的本地快模型，否则跟随会话）", value: 0 },
      ...active.map((m) => ({
        label: m.provider ? `${m.name} · ${m.provider}` : m.name,
        value: m.id,
      })),
    ];
  } catch { /* 拉取失败时保持跟随当前会话模型 */ }
}

onMounted(() => {
  void check();
  void loadActorModels();
});
</script>

<template>
  <div v-if="s.readFailed.value" role="alert">
    {{ t("dp.load_fail", { error: en ? "No changes were made." : "未更改任何配置。" }) }}
    <NButton size="small" @click="void s.load()">{{ retry }}</NButton>
  </div>

  <p v-else-if="!cfg" role="status">{{ en ? "Loading…" : "读取中…" }}</p>

  <div v-else class="wb-desktop-basic">
    <div v-if="s.writeFailed.value" role="alert">
      {{ t("dp.save_fail", { error: en ? "Please retry." : "请重试。" }) }}
      <NButton size="small" :disabled="s.saving.value" @click="void s.flush(true)">{{ retry }}</NButton>
    </div>

    <!-- 旧版第一组四个开关共用一张卡；桌面和浏览器的授权仍各自确认。 -->
    <div class="settings-card-stack sc-stack">
      <section class="ui-card is-flush">
        <div class="ui-card-row">
          <div class="ui-card-row-info">
            <div class="ui-card-row-title">{{ t("dp.enable") }}</div>
            <div class="ui-card-row-desc">{{ t("dp.enable_desc") }}</div>
          </div>
          <div class="ui-card-row-control">
            <NSwitch
              :value="cfg.desktop_enabled"
              :aria-label="t('dp.enable')"
              @update:value="(v: boolean) => onSwitchChange('desktop_enabled', 'enable', v)"
            />
          </div>
        </div>
        <div class="ui-card-row">
          <div class="ui-card-row-info">
            <div class="ui-card-row-title">{{ t("dp.plain") }}</div>
            <div class="ui-card-row-desc">{{ t("dp.plain_desc") }}</div>
          </div>
          <div class="ui-card-row-control">
            <NSwitch
              :value="cfg.desktop_plain_ops_enabled"
              :disabled="!cfg.desktop_enabled"
              :aria-label="t('dp.plain')"
              :aria-disabled="!cfg.desktop_enabled ? 'true' : undefined"
              @update:value="(v: boolean) => onSwitchChange('desktop_plain_ops_enabled', 'plain', v, !cfg!.desktop_enabled)"
            />
          </div>
        </div>

        <div class="ui-card-row">
          <div class="ui-card-row-info">
            <div class="ui-card-row-title">{{ t("dp.browser") }}</div>
            <div class="ui-card-row-desc">{{ t("dp.browser_desc") }}</div>
          </div>
          <div class="ui-card-row-control">
            <NSwitch
              :value="cfg.browser_enabled"
              :aria-label="t('dp.browser')"
              @update:value="(v: boolean) => onSwitchChange('browser_enabled', 'browser', v)"
            />
          </div>
        </div>
        <div class="ui-card-row">
          <div class="ui-card-row-info">
            <div class="ui-card-row-title">{{ t("dp.browser_headless") }}</div>
            <div class="ui-card-row-desc">{{ t("dp.browser_headless_desc") }}</div>
          </div>
          <div class="ui-card-row-control">
            <NSwitch
              :value="cfg.browser_headless"
              :disabled="!cfg.browser_enabled"
              :aria-label="t('dp.browser_headless')"
              :aria-disabled="!cfg.browser_enabled ? 'true' : undefined"
              @update:value="(v: boolean) => onSwitchChange('browser_headless', 'browser_headless', v, !cfg!.browser_enabled)"
            />
          </div>
        </div>
      </section>
    </div>

    <section class="ui-card is-flush dp-safety" :title="inputDisabled ? (en ? 'Desktop input and capture depend on both desktop switches.' : '桌面输入和截图设置需要同时开启「电脑操控」与「桌面应用操作」。') : undefined">
      <div class="ui-card-row">
        <div class="ui-card-row-info">
          <div class="ui-card-row-title">{{ t("dp.foreground") }}</div>
          <div class="ui-card-row-desc">{{ t("dp.foreground_desc") }}</div>
        </div>
        <div class="ui-card-row-control">
          <NSwitch
            :value="cfg.desktop_require_foreground"
            :disabled="inputDisabled"
            :aria-label="t('dp.foreground')"
            :aria-disabled="inputDisabled ? 'true' : undefined"
            @update:value="(v: boolean) => onSwitchChange('desktop_require_foreground', 'foreground', v, inputDisabled)"
          />
        </div>
      </div>

      <div class="ui-card-row">
        <div class="ui-card-row-info">
          <div class="ui-card-row-title">{{ t("dp.max_dim") }}</div>
          <div class="ui-card-row-desc">{{ t("dp.max_dim_desc") }}</div>
        </div>
        <div class="ui-card-row-control">
          <NInput
            :value="dim"
            :disabled="inputDisabled"
            :input-props="{ 'aria-label': t('dp.max_dim'), inputmode: 'numeric' }"
            :allow-input="(v: string) => /^\d*$/.test(v)"
            @update:value="updateDimension"
            @blur="dim = String(maxSide(dim))"
          />
        </div>
      </div>

      <div class="ui-card-row">
        <div class="ui-card-row-info">
          <div class="ui-card-row-title">{{ t("dp.coord_mode") }}</div>
          <div class="ui-card-row-desc">{{ t("dp.coord_mode_desc") }}</div>
        </div>
        <div class="ui-card-row-control">
          <div :inert="inputDisabled ? true : undefined" :aria-disabled="inputDisabled">
            <GeneralChoice size="md" :label="t('dp.coord_mode')" :disabled="inputDisabled"
              :values="coordModes.map(m=>[m,t('dp.coord_mode.'+m)] as const)" :current="cfg.desktop_coord_mode"
              @change="m=>{if(!inputDisabled&&cfg&&cfg.desktop_coord_mode!==m)s.patch('desktop_coord_mode',m);}"/>
          </div>
        </div>
      </div>

      <div class="ui-card-row">
        <div class="ui-card-row-info">
          <div class="ui-card-row-title">{{ en ? "Fast action model" : "高速操控执行模型" }}</div>
          <div class="ui-card-row-desc">{{ en ? "Optional fast vision model for continuous clicking/typing loops; planning, errors, and final replies stay on the session model." : "可选：将连续点选、填表等机械步骤交给高速多模态模型；规划、报错兜底与最终汇报仍由当前会话模型负责。" }}</div>
        </div>
        <div class="ui-card-row-control">
          <NSelect
            class="dp-model-select"
            :value="cfg.desktop_actor_model_id ?? 0"
            :options="actorModels"
            filterable
            :disabled="!cfg.desktop_enabled"
            :aria-label="en ? 'Fast action model' : '高速操控执行模型'"
            @update:value="(v: number | string) => s.patch('desktop_actor_model_id', Math.max(0, Number(v) || 0))"
          />
        </div>
      </div>

      <div class="ui-card-row">
        <div class="ui-card-row-info">
          <div class="ui-card-row-title">{{ t("dp.quality") }}</div>
          <div class="ui-card-row-desc">{{ t("dp.quality_desc") }}</div>
        </div>
        <div class="ui-card-row-control">
          <div class="wb-setting-range">
            <NSlider
              :value="cfg.desktop_screenshot_quality"
              :min="10"
              :max="100"
              :step="5"
              :disabled="inputDisabled"
              :tooltip="false"
              :aria-label="t('dp.quality')"
              @update:value="(v: number | number[]) => { if (typeof v === 'number') s.patch('desktop_screenshot_quality', v, true); }"
            />
            <output>{{ cfg.desktop_screenshot_quality }}</output>
          </div>
        </div>
      </div>

      <div class="ui-card-row">
        <div class="ui-card-row-info">
          <div class="ui-card-row-title">{{ t("dp.recipe") }}</div>
          <div class="ui-card-row-desc">{{ t("dp.recipe_desc") }}</div>
        </div>
        <div class="ui-card-row-control">
          <NSwitch
            :value="cfg.desktop_recipe_enabled"
            :disabled="!cfg.desktop_enabled"
            :aria-label="t('dp.recipe')"
            :aria-disabled="!cfg.desktop_enabled ? 'true' : undefined"
            @update:value="(v: boolean) => onSwitchChange('desktop_recipe_enabled', 'recipe', v, !cfg!.desktop_enabled)"
          />
        </div>
      </div>
    </section>

    <DesktopFastModels :en="en" :disabled="!cfg.desktop_enabled" />

    <section class="ui-card is-flush dp-engine" :data-engine="core">
      <div class="ui-card-row">
        <div class="ui-card-row-info">
          <div class="ui-card-row-title">{{ t("dp.status") }}</div>
          <div class="ui-card-row-desc">{{ t(core === "missing" ? "dp.status.missing_hint" : "dp.status_desc") }}</div>
        </div>
        <div class="ui-card-row-control">
          <span role="status">{{ t(`dp.status.${core}`) }}</span>
          <NButton size="small" :disabled="probing || core === 'missing'" @click="void probe()">
            {{ t("dp.detect") }}
          </NButton>
        </div>
      </div>
      <div v-if="notice" class="ui-card-row">
        <div class="ui-card-row-info">
          <div class="ui-card-row-title">{{ t("dp.detect_result") }}</div>
          <div class="ui-card-row-desc">{{ notice }}</div>
        </div>
        <div class="ui-card-row-control" />
      </div>
    </section>

    <NModal
      :show="Boolean(confirm)"
      preset="dialog"
      type="warning"
      :title="confirm?.title"
      :content="en ? 'This changes access for computer control. Check your permissions before continuing.' : '这会更改电脑操控范围。请确认符合当前工作区的权限要求。'"
      :negative-text="t('common.cancel')"
      :positive-text="t('common.confirm')"
      @positive-click="confirmSwitch"
      @update:show="(v: boolean) => { if (!v) confirm = undefined; }"
    />
  </div>
</template>

<style scoped>
.wb-desktop-basic {gap:12px;}
.dp-safety .ui-card-row:has([aria-disabled=true])>.ui-card-row-info {opacity:.55;}
.dp-safety .wb-setting-range {display:flex;align-items:center;gap:8px;}
.dp-safety .wb-setting-range :deep(.n-slider){width:108px;}
.dp-safety .dp-model-select{min-width:210px;max-width:260px;}
.wb-desktop-basic .dp-engine.ui-card.is-flush {padding:0;}
.dp-engine .ui-card-row-control{display:flex;align-items:center;gap:12px;}
</style>
