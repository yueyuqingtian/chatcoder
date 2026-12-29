<script setup lang="ts">
import SettingIcon from "../../design/atoms/SettingIcon.vue";
import DadaEmpty from "../../design/DadaEmpty.vue";
/** S14 执行规则设置页（FE-S14-001）：统一前后端严格格式校验、冲突/拒绝恢复、非原子顺序删除三态回执。 */
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from "vue";
import { NButton, NCheckbox, NDropdown, NInput, NModal, NPagination, NSelect, NTag } from "naive-ui";
import {
  createRule, decisions, editRule, limitedBatch, limitedDeleteBatch, payload,
  policyErrorInfo, replaceRule, ruleMatchesReceipt, unicodeLength, validateRuleDraft,
  type Decision, type PolicyHost, type Rule, type RuleDraft, type Tool,
} from "../../core/policy";
import { COMMAND_PRESETS } from "../../core/policyTemplates";
import { focusIn } from "../../design-support/scopeRail";

defineOptions({ name: "PolicyRules" });
const props = defineProps<{ host: PolicyHost }>();

type Confirmation = { title: string; note: string; danger?: boolean; run: () => void };
const pageSize = 24;
const scopeText = (row: Rule) => (row.session_id == null ? "全局" : "会话 " + row.session_id);
const decisionName = (value: string) => decisions.find(([v]) => v === value)?.[1] || "未知";
const decisionTagType = (value: string) => (value === "deny" ? "error" : value === "allow" ? "success" : "warning");

const list = shallowRef<Rule[]>([]);
const tools = shallowRef<Tool[]>([]);
const loading = ref(true);
const busy = ref(false);
const stale = ref(true);
const catalogError = ref(false);
const notice = ref("");
const issue = ref("");
const page = ref(1);
const query = ref("");
const outcome = ref<Decision | "all">("all");
const root = ref<HTMLElement>();
const selected = shallowRef(new Set<number>());
const confirmation = shallowRef<Confirmation>();
const editor = ref<RuleDraft>();
const editorTouched = ref(false);
const original = shallowRef<Rule>();
const ctrl = new AbortController();
const { signal } = ctrl;

const blocked = computed(() => busy.value || loading.value || stale.value);

const matching = computed(() => {
  const q = query.value.trim().toLowerCase();
  if (!q) return list.value;
  return list.value.filter(r =>
    [r.command_pattern, r.tool_name, r.justification, scopeText(r), decisionName(r.decision)]
      .join(" ")
      .toLowerCase()
      .includes(q),
  );
});
const visible = computed(() =>
  outcome.value === "all" ? matching.value : matching.value.filter(rule => rule.decision === outcome.value),
);
const counts = computed(() => {
  const totals = { ask: 0, allow: 0, deny: 0, all: matching.value.length };
  for (const rule of matching.value) {
    if (rule.decision === "ask" || rule.decision === "allow" || rule.decision === "deny") totals[rule.decision]++;
  }
  return totals;
});
const filterItems: [Decision | "all", string][] = [["all", "全部"], ...decisions];
const paged = computed(() => visible.value.slice((page.value - 1) * pageSize, page.value * pageSize));
const picked = computed(() => visible.value.filter(r => selected.value.has(r.id)));
const toolOptions = computed(() =>
  tools.value.map(item => ({
    value: item.name,
    label: [item.name, item.risk_level, item.description].filter(Boolean).join(" · "),
  })),
);

const validation = computed(() => (editor.value ? validateRuleDraft(editor.value) : null));
const canSaveDraft = computed(() => {
  if (!editor.value || blocked.value) return false;
  if (editor.value.type === "tool" && catalogError.value) return false;
  return validation.value?.ok === true;
});

function setFilter(value: Decision | "all", term = query.value) {
  if (outcome.value === value && query.value === term) return;
  query.value = term;
  outcome.value = value;
  // 与关键字搜索一致：切换范围时取消选择，避免对视野外规则执行批量操作。
  selected.value = new Set();
  page.value = 1;
}

function toggleRow(id: number, checked: boolean) {
  const next = new Set(selected.value);
  if (checked) next.add(id);
  else next.delete(id);
  selected.value = next;
}

function toggleAll(checked: boolean) {
  selected.value = checked ? new Set(visible.value.map(r => r.id)) : new Set();
}

async function read(clearAlerts = false, suppressReadError = false): Promise<{ ok: true; rows: Rule[] } | { ok: false }> {
  if (signal.aborted) return { ok: false };
  loading.value = true;
  if (clearAlerts) { issue.value = ""; notice.value = ""; }
  try {
    const [rulesRes, toolsRes] = await Promise.allSettled([props.host.rules(signal), props.host.tools(signal)]);
    if (signal.aborted) return { ok: false };
    catalogError.value = toolsRes.status === "rejected";
    tools.value = toolsRes.status === "fulfilled" ? toolsRes.value : [];
    if (rulesRes.status !== "fulfilled") throw Error();
    list.value = rulesRes.value;
    stale.value = false;
    page.value = Math.max(1, Math.min(page.value, Math.max(1, Math.ceil(visible.value.length / pageSize))));
    selected.value = new Set();
    return { ok: true, rows: rulesRes.value };
  } catch {
    stale.value = true;
    if (!suppressReadError) issue.value = "读取执行规则失败，请刷新重试。";
    return { ok: false };
  } finally {
    loading.value = false;
  }
}

onMounted(() => void read());
onBeforeUnmount(() => ctrl.abort());

function openEditor(item?: Rule) {
  if (blocked.value) return;
  editor.value = editRule(item);
  editorTouched.value = false;
  original.value = item;
  notice.value = "";
  issue.value = "";
}

function closeEditor() {
  if (!busy.value && !confirmation.value) editor.value = undefined;
}

async function save() {
  const draft = editor.value;
  if (!draft || blocked.value) return;
  const checked = validateRuleDraft(draft);
  if (!checked.ok) {
    editorTouched.value = true;
    issue.value = checked.reason;
    return;
  }
  busy.value = true;
  issue.value = "";
  notice.value = "";
  try {
    const entry = original.value;
    const saved = entry
      ? await replaceRule(props.host.update, entry, checked.value)
      : await createRule(props.host.add, checked.value);
    // 仅在收到完整六字段有效回执后才关闭编辑器；随后回读列表区分「确认保存」与「已接受但列表未刷新」。
    editor.value = undefined;
    const reread = await read(false, true);
    if (!reread.ok) {
      notice.value = "";
      issue.value = `已收到规则 #${saved.id} 的有效保存回执，但列表刷新失败，请点击「刷新」核对最新列表。`;
      return;
    }
    const found = reread.rows.find(r => r.id === saved.id);
    if (!ruleMatchesReceipt(found, saved)) {
      notice.value = "";
      issue.value = `已收到规则 #${saved.id} 的保存回执，列表状态未核实，请点击「刷新」核对。`;
      stale.value = true;
      return;
    }
    notice.value = entry ? "规则修改已保存并完成回读核对。" : "规则已创建并完成回读核对。";
  } catch (error) {
    const info = policyErrorInfo(error);
    notice.value = "";
    issue.value = info.text;
    // 仅 400/422 格式错误允许原位修正；回执不完整/冲突/缺失/不支持/未知结果一律保留草稿、标记过期且不自动重发。
    if (info.stale) stale.value = true;
  } finally {
    busy.value = false;
  }
}

function askSave() {
  const row = original.value;
  const data = editor.value;
  if (!data || blocked.value) return;
  const checked = validateRuleDraft(data);
  if (!checked.ok) {
    editorTouched.value = true;
    issue.value = checked.reason;
    return;
  }
  const area = row ? scopeText(row) : "全局";
  confirmation.value = {
    title: "保存执行规则？",
    note: `作用域：${area}。审批决策：${decisionName(data.decision)}。保存不会自动授予执行权限，请核对后确认。`,
    run: () => void save(),
  };
}

function askBatchDecision(rows: Rule[], decision: Decision) {
  if (blocked.value) return;
  const targets = rows.filter(row => row.decision !== decision);
  if (!targets.length) return;
  const globalCount = targets.filter(r => r.session_id === null).length;
  confirmation.value = {
    title: `批量改为「${decisionName(decision)}」？`,
    note: `全局 ${globalCount} 条，会话 ${targets.length - globalCount} 条。按顺序逐项校验原快照提交，出现冲突或错误即停止。`,
    run: async () => {
      if (blocked.value) return;
      busy.value = true;
      issue.value = "";
      notice.value = "";
      const result = await limitedBatch(targets, row => replaceRule(props.host.update, row, payload(row, decision)), () => !signal.aborted);
      await read();
      busy.value = false;
      issue.value = result.error;
      notice.value = result.error
        ? `已修改 ${result.completed} 条 · 未修改 ${targets.length - result.completed} 条${result.unknown ? "（含未知结果，请对照列表核对）" : ""}。`
        : `已完成 ${result.completed} / ${targets.length} 条规则更新。`;
    },
  };
}

function askDelete(rows: Rule[]) {
  if (blocked.value || !rows.length) return;
  const globalCount = rows.filter(r => r.session_id === null).length;
  confirmation.value = {
    title: "删除执行规则？",
    danger: true,
    note: `共 ${rows.length} 条（全局 ${globalCount} 条，会话 ${rows.length - globalCount} 条）。将按编号顺序逐项删除，遇首个失败或未知结果即停止并刷新回读；此删除不具备跨窗口快照校验，无法阻止其他窗口刚修改的同编号规则被删除。`,
    run: async () => {
      if (blocked.value) return;
      busy.value = true;
      issue.value = "";
      notice.value = "";
      const result = await limitedDeleteBatch(rows, id => props.host.remove(id), () => !signal.aborted);
      await read();
      busy.value = false;
      issue.value = result.error;
      const deletedCount = result.deleted.length;
      const unknownCount = result.unknownId != null ? 1 : 0;
      const undeletedCount = rows.length - deletedCount - unknownCount;
      notice.value = result.error
        ? `已删 ${deletedCount} 条 · 未删 ${undeletedCount} 条${unknownCount ? ` · 未知 ${unknownCount} 条（已回读核对，切勿盲目重试）` : ""}。`
        : `已删除 ${deletedCount} / ${rows.length} 条规则并完成回读。`;
    },
  };
}

function clearFilters() {
  setFilter("all", "");
  focusIn(root, "header .n-input input");
}

function runConfirmed() {
  const task = confirmation.value;
  confirmation.value = undefined;
  task?.run();
}
</script>

<template>
  <section ref="root" class="wb-policy-rules">
    <header v-if="list.length || query" class="wb-setting-actions">
      <NInput :value="query" :input-props="{ 'aria-label': '筛选执行规则' }" placeholder="查找规则或作用域" clearable
        @update:value="v => setFilter(outcome, v)" />
    </header>
    <Teleport defer to="#native-page-actions">
      <NButton size="small" :disabled="busy || loading" @click="void read(true)"><SettingIcon name="reload"/>刷新</NButton>
      <NButton size="small" type="primary" :disabled="blocked" @click="openEditor()"><SettingIcon name="plus"/>新建规则</NButton>
    </Teleport>

    <div v-if="list.length || query || outcome !== 'all'" class="wb-rule-filter" role="group" aria-label="按审批决定筛选">
      <NButton v-for="[value, label] in filterItems" :key="value" class="wb-rule-option" size="small" quaternary
        :data-outcome="value" :aria-pressed="outcome === value" :aria-label="`${label} · ${counts[value]} 条`"
        @click="setFilter(value)">
        {{ label }}<span class="wb-rule-count">{{ counts[value] }}</span>
      </NButton>
    </div>

    <p v-if="catalogError" role="alert">工具列表不可用，暂时无法编辑工具规则。</p>
    <div v-if="notice" class="wb-rule-status" role="status">{{ notice }}</div>
    <div v-if="issue && !editor" role="alert">{{ issue }}</div>

    <div v-if="visible.length" class="wb-setting-actions wb-rule-bulk" :data-picked="!!picked.length">
      <NCheckbox :checked="picked.length === visible.length" :indeterminate="picked.length > 0 && picked.length < visible.length"
        :disabled="blocked" @update:checked="toggleAll">
        全选结果（{{ picked.length }}/{{ visible.length }}）
      </NCheckbox>
      <div v-if="picked.length" class="wb-rule-bulk-safe">
        <NButton v-for="[val, label] in decisions" :key="val" size="small"
          :disabled="blocked || picked.every(row => row.decision === val)" @click="askBatchDecision(picked, val)">
          改为{{ label }}
        </NButton>
      </div>
      <div v-if="picked.length" class="wb-rule-bulk-danger">
        <NDropdown trigger="click" placement="bottom-end"
          :options="[{ key: 'delete', label: '删除所选', disabled: blocked, props: blocked ? undefined : { style: 'color: var(--error)' } }]"
          @select="k => { if (k === 'delete') askDelete(picked); }">
          <NButton size="small" quaternary :disabled="blocked"><SettingIcon name="more"/>更多</NButton>
        </NDropdown>
      </div>
    </div>

    <div v-if="!visible.length && !issue" class="wb-rule-empty">
      <DadaEmpty :heading="loading ? '正在读取…' : list.length ? '没有符合条件的规则。' : '暂无执行策略规则'"
        :body="loading || list.length ? '' : '可按命令前缀或工具名称配置放行、拒绝或审批规则'">
        <NButton v-if="!list.length && !loading" size="small" :disabled="blocked" @click="openEditor()"><SettingIcon name="plus"/>新建规则</NButton>
      </DadaEmpty>
      <NButton v-if="!loading && (query || outcome !== 'all')" size="small" @click="clearFilters">清除筛选</NButton>
    </div>

    <ul>
      <li v-for="item in paged" :key="item.id" :data-rule="item.id" :data-selected="selected.has(item.id) || undefined">
        <NCheckbox :aria-label="'选择规则 ' + (item.tool_name || item.command_pattern)"
          :checked="selected.has(item.id)" :disabled="blocked" @update:checked="v => toggleRow(item.id, v)" />
        <div class="wb-rule-text">
          <code>{{ item.tool_name || item.command_pattern }}</code>
          <p>{{ scopeText(item) }} · {{ item.tool_name ? "工具" : "命令" }}{{ item.justification ? " · " + item.justification : "" }}</p>
        </div>
        <NTag size="small" :type="decisionTagType(item.decision)">{{ decisionName(item.decision) }}</NTag>
        <div class="wb-rule-row-actions">
          <NButton size="small" :disabled="blocked" @click="openEditor(item)"><SettingIcon name="edit"/>编辑</NButton>
          <NButton size="small" type="error" quaternary :disabled="blocked" @click="askDelete([item])"><SettingIcon name="delete"/>删除</NButton>
        </div>
      </li>
    </ul>

    <NPagination v-if="visible.length > pageSize" :page="page" :page-size="pageSize" :item-count="visible.length"
      :page-slot="5" @update:page="v => { page = v; }" />

    <NModal v-if="editor" :show="true" preset="card" class="wb-rule-dialog"
      :title="original ? '编辑规则' : '新建规则'" :style="{ width: 'min(570px, 94vw)' }"
      :closable="!busy" :mask-closable="false" :close-on-esc="!busy && !confirmation"
      @update:show="v => { if (!v) closeEditor(); }">
      <div class="wb-rule-edit">
        <strong>作用域：{{ original ? scopeText(original) : "全局" }}</strong>
        <div class="wb-setting-actions" role="group" aria-label="规则类型">
          <NButton size="small" :type="editor.type === 'command' ? 'primary' : 'default'"
            :quaternary="editor.type !== 'command'" :aria-pressed="editor.type === 'command'"
            @click="editor.type = 'command'; editorTouched = true; issue = ''">命令</NButton>
          <NButton size="small" :type="editor.type === 'tool' ? 'primary' : 'default'"
            :quaternary="editor.type !== 'tool'" :aria-pressed="editor.type === 'tool'"
            @click="editor.type = 'tool'; editorTouched = true; issue = ''">工具</NButton>
        </div>

        <div v-if="editor.type === 'tool'" class="wb-rule-field">
          <div class="wb-rule-field-head">
            <strong>选择工具</strong>
            <span class="wb-rule-counter">{{ unicodeLength(editor.tool) }}/60</span>
          </div>
          <NSelect filterable :value="editor.tool || null" :disabled="catalogError" aria-label="选择工具"
            :options="toolOptions" @update:value="v => { editor!.tool = v || ''; editorTouched = true; issue = ''; }" />
          <p class="wb-rule-hint">工具清单仅作展示，录入规则不会自动授予执行权。</p>
        </div>
        <div v-else class="wb-rule-field">
          <div class="wb-rule-field-head">
            <strong>命令前缀（支持通配符）</strong>
            <span class="wb-rule-counter">{{ unicodeLength(editor.pattern.trim()) }}/200</span>
          </div>
          <NInput :value="editor.pattern" :input-props="{ 'aria-label': '命令前缀' }" placeholder="如 git push、npm *"
            @update:value="v => { editor!.pattern = v; editorTouched = true; issue = ''; }" />
          <div class="wb-setting-actions">
            <NButton v-for="preset in COMMAND_PRESETS" :key="preset" size="small"
              @click="editor!.pattern = preset; editorTouched = true; issue = ''">{{ preset }}</NButton>
          </div>
        </div>

        <div class="wb-rule-field">
          <strong>审批决策</strong>
          <div class="wb-setting-actions" role="group" aria-label="审批决策">
            <NButton v-for="[val, label] in decisions" :key="val" size="small"
              :type="editor.decision === val ? 'primary' : 'default'"
              :quaternary="editor.decision !== val" :aria-pressed="editor.decision === val"
              @click="editor!.decision = val; issue = ''">{{ label }}</NButton>
          </div>
        </div>

        <div class="wb-rule-field">
          <div class="wb-rule-field-head">
            <strong>理由说明（可选）</strong>
            <span class="wb-rule-counter">{{ unicodeLength(editor.why.trim()) }}/300</span>
          </div>
          <NInput :value="editor.why" :input-props="{ 'aria-label': '理由说明' }"
            @update:value="v => { editor!.why = v; editorTouched = true; issue = ''; }" />
        </div>

        <p v-if="editorTouched && validation && !validation.ok" role="alert">{{ validation.reason }}</p>
        <p v-if="issue" role="alert">{{ issue }}</p>
      </div>
      <template #footer>
        <div class="wb-setting-actions">
          <NButton size="small" :disabled="busy" @click="closeEditor">取消</NButton>
          <NButton size="small" type="primary" :disabled="!canSaveDraft" @click="askSave">保存</NButton>
        </div>
      </template>
    </NModal>

    <NModal :show="!!confirmation" preset="dialog" :type="confirmation?.danger ? 'error' : 'warning'"
      :title="confirmation?.title" :content="confirmation?.note" negative-text="取消" positive-text="确认"
      @positive-click="runConfirmed" @update:show="v => { if (!v) confirmation = undefined; }" />
  </section>
</template>
