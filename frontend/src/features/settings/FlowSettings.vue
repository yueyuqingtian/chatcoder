<script setup lang="ts">
/** S10 工作流主设置页：表单自动保存、实时并发池只读概览与用户模板列表生命周期独立。 */
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from "vue";
import { NButton, NInput, NSwitch } from "naive-ui";
import FlowStepSlider from "./FlowStepSlider.vue";
import GeneralChoice from "./GeneralChoice.vue";
import GeneralRow from "./GeneralRow.vue";
import { autosave } from "../../core/general";
import { budget, limitChoices, type FlowConfig, type FlowHost, type FlowPatch, type Pool } from "../../core/flowSettings";


import FlowTemplates from "./FlowTemplates.vue";
import "../../plugins/flowSettings.css";
import "../../design-support/flow-scope.css";

defineOptions({ name: "FlowSettings" });
const props = defineProps<{ host: FlowHost; isolated?: boolean }>();

const compositionTabs = [["runtime", "自主组装"], ["presets_only", "仅预设"]] as const;
const conflictTabs = [["queue", "先自动重做"], ["ask", "每次都问我"]] as const;
const isolationTabs = [["shared", "共享工作区"], ["worktree", "独立工作树"]] as const;

const ctrl = new AbortController();
const { signal } = ctrl;
const config = shallowRef<FlowConfig>();
const pool = shallowRef<Pool>();
const raw = ref("");
const failed = ref(false);
const status = ref<"pending" | "saved" | "error" | "">("");

const writer = autosave<FlowPatch>(props.host.save, (v) => {
  if (!signal.aborted) status.value = v;
});

let timer: number | undefined;
let reading = false;

const poolCells = computed(() => {
  const p = pool.value;
  if (!p?.global) return null;
  const limit = p.global.limit;
  const busy = limit > 0 ? Math.min(1, Math.max(0, p.global.in_use / limit)) : null;
  return {
    busy,
    cells: [
      ["运行中的工作流", String(p.programs?.running ?? 0)],
      ["占用并发", `${p.global.in_use} / ${limit > 0 ? limit : "不限"}`],
      ["排队节点", String(p.queued)],
      ["已暂停的工作流", String(p.programs?.paused ?? 0)],
    ] as const,
  };
});

const unlimited = computed(() => Boolean(
  config.value && (config.value.workflow_max_concurrent_global === 0 || config.value.workflow_max_concurrent_per_session === 0),
));
const budgetValid = computed(() => budget(raw.value) !== undefined);

async function refreshPool() {
  window.clearTimeout(timer);
  if (signal.aborted || reading || document.hidden || !config.value) return;
  reading = true;
  try {
    const result = await props.host.pool(signal);
    if (!signal.aborted) pool.value = result;
  } catch {
    pool.value = undefined;
  } finally {
    reading = false;
    if (!signal.aborted && !document.hidden) timer = window.setTimeout(refreshPool, 5000);
  }
}

async function load() {
  failed.value = false;
  try {
    const model = await props.host.get(signal);
    if (signal.aborted) return;
    config.value = model;
    raw.value = String(model.workflow_token_budget_per_run);
    void refreshPool();
  } catch {
    if (!signal.aborted) failed.value = true;
  }
}

function update(change: FlowPatch, delay = false) {
  if (!config.value || signal.aborted) return;
  config.value = { ...config.value, ...change };
  writer.edit(change);
  if (!delay && status.value !== "error") void writer.flush();
}

function onBudgetInput(v: string) {
  raw.value = v;
  const n = budget(v);
  if (n !== undefined) update({ workflow_token_budget_per_run: n }, true);
  else writer.discard("workflow_token_budget_per_run");
}

onMounted(() => {
  void load();
  document.addEventListener("visibilitychange", refreshPool);
});

onBeforeUnmount(() => {
  ctrl.abort();
  document.removeEventListener("visibilitychange", refreshPool);
  window.clearTimeout(timer);
  const done = writer.close();
  props.host.finish(done);
  void done.then((ok) => {
    if (!ok) props.host.fail();
  });
});
</script>

<template>
  <div class="wb-flow-settings ui-page-cards">
    <template v-if="config">
      <div v-if="poolCells" class="wf-overview" aria-label="工作流概览">
        <div v-for="[label,value] in poolCells.cells" :key="label" class="wf-stat">
          <span class="wf-stat-value">{{value.split(" / ")[0]}}<span v-if="value.includes(' / ')" class="wf-stat-unit"> / {{value.split(" / ")[1]}}</span></span>
          <span class="wf-stat-label">{{label}}</span>
        </div>
      </div>
      <div v-if="status === 'error'" role="alert">
        改动尚未保存。
        <NButton size="small" @click="void writer.flush()">重试保存</NButton>
      </div>
      <div v-else-if="status" role="status" class="flow-saved">
        {{ status === "saved" ? "已保存" : status ? "正在保存…" : "自动保存" }}
      </div>
      <p v-if="isolated" role="status" class="flow-saved" data-flow-isolated-notice="1">
        当前桌面端支持探索、经授权写入、命令检查、评估自动返工、人工确认及 Git 独立工作树隔离；写入与自定义命令仍受会话权限约束。
      </p>

      <section class="ui-section" aria-label="运行" data-flow-zone="running">
        <div class="ui-section-head"><div><h2 class="ui-section-title">运行</h2></div></div>
        <div class="ui-card">
        <GeneralRow label="启用工作流" note="关闭后不再规划新流程，仍可查看或继续已有任务。">
            <NSwitch
              :value="config.workflow_enabled"
              aria-label="启用工作流"
              @update:value="(v: boolean) => update({ workflow_enabled: v })"
            />
        </GeneralRow>
        <GeneralRow label="开始前确认计划" note="开启时，主代理给出的计划需要你确认后才开始；关闭则规划完成后直接执行。">
            <NSwitch
              :value="config.workflow_confirm_before_start"
              aria-label="开始前确认计划"
              @update:value="(v: boolean) => update({ workflow_confirm_before_start: v })"
            />
        </GeneralRow>
        <GeneralRow label="网络恢复后自动续跑" :note="isolated ? '本机模型未能建立连接时暂停，约一分钟后从断点尝试一次。已发出请求或有其他步骤执行时需手动继续。' : '中断约一分钟后自动续跑一次，工作区有外部改动时仍需确认。'">
            <NSwitch
              :value="config.workflow_auto_resume_on_network"
              aria-label="网络恢复后自动续跑"
              @update:value="(v: boolean) => update({ workflow_auto_resume_on_network: v })"
            />
        </GeneralRow>
        <GeneralRow label="网络瞬时故障的重试" note="与子智能体共用同一设置：失败后按间隔自动重试，耗尽后暂停、保留进度，可继续。">
            <NButton size="small" @click="host.subagents">前往智能体设置</NButton>
        </GeneralRow>
        <GeneralRow label="组装方式" note="自主设计步骤，或只用内置预设和你的模板。">
            <GeneralChoice label="组装方式" :current="config.workflow_composition_mode" :values="compositionTabs" @change="id=>update({workflow_composition_mode:id})"/>
        </GeneralRow>
        </div>
      </section>

      <section class="ui-section" aria-label="并发上限" data-flow-zone="limits">
        <div class="ui-section-head"><div><h2 class="ui-section-title">并发上限</h2><div class="ui-section-desc">所有运行中的工作流共享这些上限。超出的步骤排队等待，不会丢弃；与普通子代理的上限分开计算。</div></div></div>
        <div class="ui-card">
        <GeneralRow label="全局并发" note="所有会话的工作流子代理合计">
            <FlowStepSlider
              :config="{
                value: config.workflow_max_concurrent_global,
                'aria-label': '全局并发',
                options: limitChoices([1, 2, 3, 4, 6, 8, 12, 16, 0], config.workflow_max_concurrent_global, true),
                onUpdateValue: (v: number) => update({ workflow_max_concurrent_global: v }, true),
              }"
            />
        </GeneralRow>
        <GeneralRow label="单会话并发" note="同一会话内的工作流子代理合计，防止一个会话占满全局">
            <FlowStepSlider
              :config="{
                value: config.workflow_max_concurrent_per_session,
                'aria-label': '单会话并发',
                options: limitChoices([1, 2, 3, 4, 6, 8, 0], config.workflow_max_concurrent_per_session, true),
                onUpdateValue: (v: number) => update({ workflow_max_concurrent_per_session: v }, true),
              }"
            />
        </GeneralRow>
        <GeneralRow label="单个子工作流的并行步骤" note="同一子工作流可同时执行的步骤数。">
            <FlowStepSlider
              :config="{
                value: config.workflow_max_parallel_nodes_per_flow,
                'aria-label': '单个子工作流的并行步骤',
                options: limitChoices([1, 2, 3, 4], config.workflow_max_parallel_nodes_per_flow, false),
                onUpdateValue: (v: number) => update({ workflow_max_parallel_nodes_per_flow: v }),
              }"
            />
        </GeneralRow>
        <p v-if="unlimited" role="status">使用「不限」时，token 和本机资源占用可能显著增加。</p>
        </div>
      </section>

      <section class="ui-section" aria-label="质量与预算" data-flow-zone="budget">
        <div class="ui-section-head"><div><h2 class="ui-section-title">质量与预算</h2></div></div>
        <div class="ui-card">
        <GeneralRow label="默认返工上限" note="评估未通过时，实现步骤最多被打回的次数；超出后交给你决定">
            <FlowStepSlider
              :config="{
                value: config.workflow_default_max_rework,
                'aria-label': '默认返工上限',
                options: limitChoices([0, 1, 2, 3], config.workflow_default_max_rework, false),
                onUpdateValue: (v: number) => update({ workflow_default_max_rework: v }),
              }"
            />
        </GeneralRow>
        <GeneralRow label="检查必须通过" note="开启时，测试、类型检查等确定性检查失败不能判定为通过，会打回修改；关闭则只记录检查结果。">
            <NSwitch
              :value="config.workflow_require_checks"
              aria-label="检查必须通过"
              @update:value="(v: boolean) => update({ workflow_require_checks: v })"
            />
        </GeneralRow>
        <GeneralRow label="返工前先确认" note="先核实问题再向你确认，关闭后按评估结论自动返工。">
            <NSwitch
              :value="config.workflow_rework_confirm"
              aria-label="返工前先确认"
              @update:value="(v: boolean) => update({ workflow_rework_confirm: v })"
            />
        </GeneralRow>
        <GeneralRow label="单次运行 token 预算" note="超出后运行暂停，调高预算即可继续；0 表示不限">
            <NInput
              :value="raw"
              :status="budgetValid ? undefined : 'error'"
              :input-props="{ 'aria-label': '单次运行 token 预算', inputmode: 'numeric' }"
              @update:value="onBudgetInput"
            />
        </GeneralRow>
        <p v-if="!budgetValid" role="alert">请填写非负整数。此输入不会保存。</p>
        </div>
      </section>

      <section class="ui-section" aria-label="并行写入" data-flow-zone="writes">
        <div class="ui-section-head"><div><h2 class="ui-section-title">并行写入</h2></div></div>
        <div class="ui-card">
        <GeneralRow label="自动合并不重叠的改动" note="两个步骤修改同一文件的不同部分时自动合并。">
            <NSwitch
              :value="config.workflow_auto_merge"
              aria-label="自动合并不重叠的改动"
              @update:value="(v: boolean) => update({ workflow_auto_merge: v })"
            />
        </GeneralRow>
        <GeneralRow label="同一处的真冲突" note="允许先按最新内容重做，或始终由你决定。">
            <GeneralChoice label="同一处的真冲突" :current="config.workflow_conflict_policy" :values="conflictTabs" @change="id=>update({workflow_conflict_policy:id})"/>
        </GeneralRow>
        <GeneralRow label="默认隔离方式" :note="isolated ? 'Git 仓库支持独立工作树隔离与无损补丁并入；非 Git 目录请保持共享工作区。' : '独立工作树在 Git 分支执行，完成后合并回主工作区。'">
            <GeneralChoice label="默认隔离方式" :current="config.workflow_isolation_default" :values="isolationTabs" @change="id=>update({workflow_isolation_default:id})"/>
        </GeneralRow>
        <div class="ui-card-body"><div class="ui-card-row-title">热点文件</div>
        <NInput
          type="textarea"
          :value="config.workflow_hot_files"
          :autosize="{ minRows: 3, maxRows: 9 }"
          :input-props="{ 'aria-label': '热点文件' }"
          placeholder="用换行或逗号分隔路径，例如 package.json、CHANGELOG.md"
          @update:value="(v: string) => update({ workflow_hot_files: v }, true)"
        /></div>
        </div>
      </section>

      <FlowTemplates :host="host" />
    </template>

    <div v-else-if="failed" role="alert">
      无法读取工作流设置。
      <NButton size="small" @click="void load()">重试</NButton>
    </div>

    <p v-else role="status">正在读取设置…</p>
  </div>
</template>

