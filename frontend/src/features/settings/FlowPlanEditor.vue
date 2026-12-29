<script setup lang="ts">
/** S10 工作流模板编辑器。与运行分离，本页只能编辑和保存用户模板。 */
import { computed, onBeforeUnmount, onMounted, reactive, ref, shallowRef } from "vue";
import { NButton, NInput, NModal, NSelect } from "naive-ui";
import type { Template } from "../../core/flowSettings";
import {
  addFlow,
  addStep,
  clean,
  draftOf,
  dropFlow,
  dropStep,
  kinds,
  labels,
  locate,
  roleChoices,
  toggle,
  type DraftHost,
  type DraftResult,
  type DraftUpdate,
  type Issue,
  type Plan,
  type Role,
} from "../../core/flowPlan";
import "../../plugins/flowPlan.css";

defineOptions({ name: "FlowPlanEditor" });

const props = defineProps<{
  item: Template;
  host: DraftHost;
  current: () => boolean;
  close: (refresh: boolean, verified?: boolean) => void;
}>();

const draft = draftOf(props.item.plan);
const plan = reactive<Plan>(draft ?? { flows: [] });
const name = ref(props.item.name);
const desc = ref(props.item.description || "");
const flowIndex = ref(0);
const index = ref(0);
const selected = ref<typeof kinds[number]>("execute");
const roles = shallowRef<Role[]>([]);
const issues = shallowRef<Issue[]>([]);
const action = ref<"save" | "verify">();
const saving = computed(() => action.value !== undefined);
const pending = shallowRef<DraftUpdate>();
const pendingReason = ref("");
const changed = ref(false);
const confirmation = ref<"exit" | "remove" | "flow">();
const live = new AbortController();
const openingItem = props.item;
const openingHost = props.host;
const openingKey = openingItem.key;
const opening = props.current;
const parentCurrent = openingHost.begin();
const isCurrent = () => !live.signal.aborted && parentCurrent() && opening() &&
  props.current === opening && props.host === openingHost && props.item === openingItem &&
  props.item.key === openingKey && props.item.source === "user";

const flow = computed(() => plan.flows[flowIndex.value]);
const nodes = computed(() => flow.value?.nodes ?? []);
const current = computed(() => nodes.value[index.value]);
const diagnostics = computed(() => issues.value.map((problem) => ({ problem, at: locate(problem.path) })));
const roleList = computed(() => roleChoices(roles.value, current.value?.kind, current.value?.role));
const kindOptions = kinds.map((value) => ({ value, label: labels[value] }));
const reworkLimitOptions = [0, 1, 2, 3].map((value) => ({ value, label: String(value) }));
const upstreamNodes = computed(() => nodes.value.slice(0, index.value));
const reworkCandidates = computed(() => [
  { value: "", label: "不指定" },
  ...nodes.value.filter((v) => v.kind === "execute").map((v) => ({ label: v.title || v.key, value: v.key })),
]);
const otherFlows = computed(() => plan.flows.filter((f) => f !== flow.value));
const roadmapItems = computed(() => {
  const labelsByKey = new Map(nodes.value.map((n) => [n.key, n.title || n.key]));
  return nodes.value.map((node, i) => {
    const input = (node.inputs ?? []).map((k) => labelsByKey.get(k) || k).join("、");
    const rework = node.rework_to ? labelsByKey.get(node.rework_to) || node.rework_to : "";
    const description = [input && `接收 ${input}`, rework && `返工到 ${rework}`].filter(Boolean).join(" · ");
    return { node, i, label: `${i + 1}. ${node.title || node.key}`, description };
  });
});

const safeDraft = computed(() => Boolean(draft) && props.item.source === "user");
const activeDraft = computed(isCurrent);
const canSave = computed(() => activeDraft.value && safeDraft.value && changed.value &&
  !saving.value && !pending.value && !confirmation.value && name.value.trim().length > 0 && plan.flows.length > 0);

function focusStep(f: number, n: number) {
  flowIndex.value = f;
  index.value = n;
}

function edit(change: () => void) {
  if (saving.value || pending.value || !safeDraft.value || !isCurrent()) return;
  change();
  changed.value = true;
  if (issues.value.length) issues.value = [];
}

function dismiss() {
  if (saving.value || confirmation.value) return;
  if (changed.value || pending.value) confirmation.value = "exit";
  else props.close(false);
}

function confirmModal() {
  const action = confirmation.value;
  confirmation.value = undefined;
  if (action === "exit") {
    // Leaving doesn't cancel a write already issued. Reload the ordinary list rather
    // than opening another editor from the unverified former catalog row.
    props.close(Boolean(pending.value));
    return;
  }
  if (action === "flow") {
    edit(() => {
      if (dropFlow(plan.flows, flowIndex.value)) focusStep(Math.min(flowIndex.value, plan.flows.length - 1), 0);
    });
  }
  if (action === "remove") {
    edit(() => {
      if (dropStep(nodes.value, index.value)) index.value = Math.min(index.value, nodes.value.length - 1);
    });
  }
}

function moveStep(step: number) {
  const at = index.value + step;
  const list = nodes.value;
  if (!list[at]) return;
  edit(() => {
    [list[index.value], list[at]] = [list[at], list[index.value]];
    index.value = at;
  });
}

function fieldErrors(attr: string) {
  return diagnostics.value.filter(({ at }) => at?.f === flowIndex.value && at.n === index.value && at.field === attr);
}

function stepIssueCount(f: number, n: number) {
  return diagnostics.value.filter(({ at }) => at?.f === f && at.n === n).length;
}

function setNodeLines(attr: "acceptance" | "commands" | "write_scope", v: string) {
  const node = current.value;
  if (!node) return;
  edit(() => {
    node[attr] = v.split("\n");
  });
}

function handle(result: DraftResult, expected: DraftUpdate) {
  if (!isCurrent()) return;
  switch (result.kind) {
    case "verified":
      props.close(true, true);
      return;
    case "invalid":
      issues.value = result.issues;
      for (const { at } of diagnostics.value) {
        if (at && plan.flows[at.f]?.nodes[at.n]) {
          focusStep(at.f, at.n);
          break;
        }
      }
      return;
    case "inactive":
      return;
    default:
      pending.value = expected;
      pendingReason.value = result.kind === "mismatch"
        ? "未读到与这份草稿完全一致的唯一用户模板。"
        : result.kind === "unreadable"
          ? "暂时无法读取已保存的模板。"
          : "提交结果未知，模板可能已经保存。";
  }
}

async function save() {
  if (!canSave.value || !isCurrent()) return;
  let expected: DraftUpdate;
  try {
    // Use the exact wire JSON, not an object still sharing the mutable Vue draft.
    expected = JSON.parse(JSON.stringify({
      name: name.value.trim(), description: desc.value.trim(), plan: clean(plan),
    })) as DraftUpdate;
  } catch {
    issues.value = [{ code: "invalid", path: "", message: "草稿格式无法安全保存，未提交。" }];
    return;
  }
  if ([...expected.name].length > 80 || [...expected.description].length > 300) {
    issues.value = [{ code: "invalid", path: "", message: "模板名称最多 80 字，说明最多 300 字，未提交。" }];
    return;
  }
  action.value = "save";
  issues.value = [];
  try {
    handle(await openingHost.commit(openingKey, expected, isCurrent, live.signal), expected);
  } catch {
    handle({ kind: "unknown" }, expected);
  } finally {
    if (!live.signal.aborted) action.value = undefined;
  }
}

async function verify() {
  const expected = pending.value;
  if (!expected || saving.value || confirmation.value || !isCurrent()) return;
  action.value = "verify";
  try {
    handle(await openingHost.verify(openingKey, expected, isCurrent, live.signal), expected);
  } catch {
    handle({ kind: "unreadable" }, expected);
  } finally {
    if (!live.signal.aborted) action.value = undefined;
  }
}

onMounted(() => {
  void props.host.roles().then((result) => {
    if (!live.signal.aborted) roles.value = result;
  }).catch(() => {});
});

onBeforeUnmount(() => live.abort());
</script>

<template>
  <NModal
    :show="true"
    preset="card"
    :title="`编辑模板：${name.trim() || item.name}`"
    class="wb-flow-editor"
    :style="{ width: 'min(960px,94vw)' }"
    :closable="!saving"
    :mask-closable="!saving"
    :close-on-esc="!saving && !confirmation"
    @update:show="(show: boolean) => { if (!show) dismiss(); }"
  >
    <p v-if="!safeDraft" role="alert">模板格式无法安全编辑，原数据未改变。</p>
    <p v-else-if="!activeDraft" role="alert">此编辑窗口已失效。请关闭后从模板列表重新打开。</p>
    <p v-if="pending" role="alert">{{ pendingReason }} 本地草稿已保留。可只读核对，不会重新提交。</p>
    <div v-if="safeDraft" class="wb-flow-draft" :inert="saving || pending || !activeDraft ? true : undefined">
      <div class="flow-plan-meta">
        <div class="flow-plan-field">
          <strong>模板名称</strong>
          <NInput
            :value="name"
            type="text"
            :input-props="{ 'aria-label': '模板名称' }"
            @update:value="(v: string) => edit(() => { name = v; })"
          />
        </div>
        <div class="flow-plan-field">
          <strong>模板说明</strong>
          <NInput
            :value="desc"
            type="text"
            :input-props="{ 'aria-label': '模板说明' }"
            @update:value="(v: string) => edit(() => { desc = v; })"
          />
        </div>
      </div>

      <div class="flow-plan-layout">
        <nav aria-label="模板的步骤">
          <section v-for="(entry, f) in plan.flows" :key="`${entry.key}:${f}`">
            <button
              type="button"
              class="flow-select"
              :aria-pressed="flowIndex === f"
              @click="focusStep(f, 0)"
            >
              <span>{{ entry.title || entry.key }}</span>
            </button>
            <button
              v-for="(node, n) in entry.nodes"
              :key="`${node.key}:${n}`"
              type="button"
              class="flow-select"
              :aria-pressed="flowIndex === f && index === n"
              @click="focusStep(f, n)"
            >
              <span>{{ node.title || node.key }}</span>
              <small>
                {{ n + 1 }} · {{ labels[node.kind] || node.kind }}{{ stepIssueCount(f, n) ? ` · ${stepIssueCount(f, n)} 项问题` : "" }}
              </small>
            </button>
          </section>
          <NButton size="small" @click="edit(() => focusStep(addFlow(plan.flows), 0))">新增子工作流</NButton>
        </nav>

        <p v-if="!flow">新增子工作流后便可编排步骤。</p>
        <div v-else class="flow-outline">
          <header>
            <strong>{{ flow.title || flow.key }}</strong>
            <NButton
              size="small"
              type="error"
              quaternary
              :disabled="plan.flows.length <= 1"
              @click="confirmation = 'flow'"
            >
              删除子工作流
            </NButton>
          </header>

          <div class="flow-roadmap" role="group" aria-label="步骤关系">
            <button
              v-for="itemRow in roadmapItems"
              :key="`${itemRow.node.key}:${itemRow.i}`"
              type="button"
              class="flow-select"
              :aria-pressed="itemRow.i === index"
              @click="index = itemRow.i"
            >
              <span>{{ itemRow.label }}</span>
              <small v-if="itemRow.description">{{ itemRow.description }}</small>
            </button>
          </div>

          <div class="flow-plan-options" role="group" aria-label="在当前子工作流中添加步骤">
            <NSelect
              :value="selected"
              :options="kindOptions"
              aria-label="新步骤类型"
              @update:value="(v: typeof kinds[number]) => { selected = v; }"
            />
            <NButton size="small" @click="edit(() => { index = addStep(nodes, index, selected); })">添加步骤</NButton>
          </div>

          <div v-if="plan.flows.length > 1" class="flow-plan-field">
            <strong>依赖的子工作流</strong>
            <div class="flow-plan-options" role="group" aria-label="依赖的子工作流">
              <button
                v-for="other in otherFlows"
                :key="other.key"
                type="button"
                class="flow-select"
                :aria-pressed="Boolean(flow.depends_on?.includes(other.key))"
                @click="edit(() => { flow!.depends_on = toggle(flow!.depends_on, other.key); })"
              >
                <span>{{ other.title || other.key }}</span>
              </button>
            </div>
          </div>

          <p v-if="!current">当前子工作流没有步骤。请先添加一步。</p>
          <section v-else class="flow-plan-fields">
            <div class="flow-plan-field">
              <strong>步骤标题</strong>
              <small>{{ labels[current.kind] || current.kind }} · 步骤类型决定权限与依赖，不能在此修改。</small>
              <NInput
                :value="current.title || ''"
                type="text"
                :input-props="{ 'aria-label': '步骤标题' }"
                @update:value="(v: string) => edit(() => { current!.title = v; })"
              />
              <span v-for="(err, idx) in fieldErrors('title')" :key="idx" class="flow-plan-error">
                {{ err.problem.message }} {{ err.problem.suggestion || "" }}
              </span>
            </div>

            <div v-if="current.kind !== 'check'" class="flow-plan-field">
              <strong>执行角色</strong>
              <NSelect
                :options="roleList"
                :value="current.role ?? ''"
                aria-label="执行角色"
                @update:value="(v: string) => edit(() => { current!.role = v || null; })"
              />
              <span v-for="(err, idx) in fieldErrors('role')" :key="idx" class="flow-plan-error">
                {{ err.problem.message }} {{ err.problem.suggestion || "" }}
              </span>
            </div>

            <div class="flow-plan-field">
              <strong>输入来源</strong>
              <div class="flow-plan-options" role="group" aria-label="输入来源">
                <template v-if="upstreamNodes.length">
                  <button
                    v-for="up in upstreamNodes"
                    :key="up.key"
                    type="button"
                    class="flow-select"
                    :aria-pressed="Boolean(current.inputs?.includes(up.key))"
                    @click="edit(() => { current!.inputs = toggle(current!.inputs, up.key); })"
                  >
                    <span>{{ up.title || up.key }}</span>
                  </button>
                </template>
                <template v-else>暂无上游步骤。</template>
              </div>
              <span v-for="(err, idx) in fieldErrors('inputs')" :key="idx" class="flow-plan-error">
                {{ err.problem.message }} {{ err.problem.suggestion || "" }}
              </span>
            </div>

            <div v-if="current.kind === 'execute'" class="flow-plan-field">
              <strong>验收标准</strong>
              <small>每行一项</small>
              <NInput
                :value="(current.acceptance ?? []).join('\n')"
                type="textarea"
                :input-props="{ 'aria-label': '验收标准' }"
                :autosize="{ minRows: 2, maxRows: 7 }"
                @update:value="(v: string) => setNodeLines('acceptance', v)"
              />
              <span v-for="(err, idx) in fieldErrors('acceptance')" :key="idx" class="flow-plan-error">
                {{ err.problem.message }} {{ err.problem.suggestion || "" }}
              </span>
            </div>

            <div v-if="current.kind === 'execute'" class="flow-plan-field">
              <strong>写入范围</strong>
              <small>每行一项</small>
              <NInput
                :value="(current.write_scope ?? []).join('\n')"
                type="textarea"
                :input-props="{ 'aria-label': '写入范围' }"
                :autosize="{ minRows: 2, maxRows: 7 }"
                @update:value="(v: string) => setNodeLines('write_scope', v)"
              />
              <span v-for="(err, idx) in fieldErrors('write_scope')" :key="idx" class="flow-plan-error">
                {{ err.problem.message }} {{ err.problem.suggestion || "" }}
              </span>
            </div>

            <div v-if="current.kind === 'review' || current.kind === 'check'" class="flow-plan-field">
              <strong>检查命令</strong>
              <small>每行一项</small>
              <NInput
                :value="(current.commands ?? []).join('\n')"
                type="textarea"
                :input-props="{ 'aria-label': '检查命令' }"
                :autosize="{ minRows: 2, maxRows: 7 }"
                @update:value="(v: string) => setNodeLines('commands', v)"
              />
              <span v-for="(err, idx) in fieldErrors('commands')" :key="idx" class="flow-plan-error">
                {{ err.problem.message }} {{ err.problem.suggestion || "" }}
              </span>
            </div>

            <div v-if="current.kind === 'review'" class="flow-plan-field">
              <strong>评估的验收标准</strong>
              <small>每行一项</small>
              <NInput
                :value="(current.acceptance ?? []).join('\n')"
                type="textarea"
                :input-props="{ 'aria-label': '评估的验收标准' }"
                :autosize="{ minRows: 2, maxRows: 7 }"
                @update:value="(v: string) => setNodeLines('acceptance', v)"
              />
              <span v-for="(err, idx) in fieldErrors('acceptance')" :key="idx" class="flow-plan-error">
                {{ err.problem.message }} {{ err.problem.suggestion || "" }}
              </span>
            </div>

            <div v-if="current.kind === 'review'" class="flow-plan-field">
              <strong>返工回到</strong>
              <NSelect
                :value="current.rework_to ?? ''"
                aria-label="返工回到"
                :options="reworkCandidates"
                @update:value="(v: string) => edit(() => { current!.rework_to = v || null; })"
              />
              <span v-for="(err, idx) in fieldErrors('rework_to')" :key="idx" class="flow-plan-error">
                {{ err.problem.message }} {{ err.problem.suggestion || "" }}
              </span>
            </div>

            <div v-if="current.kind === 'review'" class="flow-plan-field">
              <strong>最多返工几轮</strong>
              <NSelect
                :value="current.max_rework ?? 2"
                aria-label="最多返工几轮"
                :options="reworkLimitOptions"
                @update:value="(v: number) => edit(() => { current!.max_rework = v; })"
              />
              <span v-for="(err, idx) in fieldErrors('max_rework')" :key="idx" class="flow-plan-error">
                {{ err.problem.message }} {{ err.problem.suggestion || "" }}
              </span>
            </div>

            <div class="flow-plan-options" role="group" aria-label="步骤操作">
              <NButton size="small" :disabled="index === 0" @click="moveStep(-1)">上移</NButton>
              <NButton size="small" :disabled="index >= nodes.length - 1" @click="moveStep(1)">下移</NButton>
              <NButton
                size="small"
                type="error"
                quaternary
                :disabled="nodes.length <= 1"
                @click="confirmation = 'remove'"
              >
                删除步骤
              </NButton>
            </div>
          </section>
        </div>
      </div>

      <div v-if="issues.length" role="alert" class="flow-plan-error" aria-label="校验错误">
        <div v-for="(entry, idx) in diagnostics" :key="idx">
          <NButton
            v-if="entry.at && plan.flows[entry.at.f]?.nodes[entry.at.n]"
            size="small"
            @click="focusStep(entry.at.f, entry.at.n)"
          >
            定位到 {{ entry.at.f + 1 }}.{{ entry.at.n + 1 }}
          </NButton>
          <span>{{ entry.problem.message }} {{ entry.problem.suggestion || "" }}</span>
        </div>
      </div>
    </div>

    <template #footer>
      <div class="flow-plan-buttons">
        <NButton size="small" :disabled="saving" @click="dismiss">{{ pending ? "退出编辑" : "取消" }}</NButton>
        <NButton v-if="pending" type="primary" :disabled="saving || !activeDraft" :loading="action === 'verify'"
          @click="void verify()">仅核对已保存内容</NButton>
        <NButton v-else type="primary" :disabled="!canSave" :loading="action === 'save'" @click="void save()">保存</NButton>
      </div>
    </template>
  </NModal>

  <NModal
    :show="Boolean(confirmation)"
    preset="dialog"
    class="settings-flow-confirm"
    type="error" :show-icon="false"
    :positive-button-props="{type:'error',secondary:true}"
    :title="confirmation === 'exit' ? '放弃本地草稿？' : confirmation === 'flow' ? '删除这个子工作流？' : '删除这个步骤？'"
    :content="confirmation === 'exit' ? (pending ? '提交结果仍未确认。退出只会放弃本地草稿，不会撤回已经提交的请求。' : '保留编辑可以回到当前草稿。') : '保存后变更生效。相关依赖会一同清理。'"
    :positive-text="confirmation === 'exit' ? '放弃改动' : '删除'"
    negative-text="保留编辑"
    @positive-click="confirmModal"
    @update:show="(v: boolean) => { if (!v) confirmation = undefined; }"
  />
</template>

<style>
/* 仅限本工作流编辑器的 Teleport 确认框；使用项目危险语义色，不借警告黄和实心主操作色。 */
.settings-flow-confirm button.n-button--error-type {
  --flow-danger: var(--error, var(--color-destructive, #bb6673));
  --flow-ink: color-mix(in oklab, var(--flow-danger) 68%, var(--text-1, currentColor));
  --n-text-color: var(--flow-ink) !important;
  --n-text-color-hover: var(--flow-ink) !important;
  --n-text-color-pressed: var(--flow-ink) !important;
  --n-text-color-focus: var(--flow-ink) !important;
  color:var(--flow-ink);
  background-color:color-mix(in oklab,var(--flow-danger) 10%,transparent);
  box-shadow:inset 0 0 0 1px color-mix(in oklab,var(--flow-danger) 34%,transparent);
}
.settings-flow-confirm button.n-button--error-type:hover,
.settings-flow-confirm button.n-button--error-type:focus-visible {background-color:color-mix(in oklab,var(--flow-danger) 16%,transparent);}
@media(forced-colors:active){.settings-flow-confirm button.n-button--error-type {border:1px solid ButtonText;}}
</style>
