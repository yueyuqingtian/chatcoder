<script setup lang="ts">
import DadaEmpty from "../../design/DadaEmpty.vue";
/** S14 权限模式管理：内置与自定义模式工具白名单，保留未展示工具项，目录不可用时禁止保存。 */
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from "vue";
import { NButton, NCheckbox, NInput, NModal, NPagination, NSwitch, NTooltip } from "naive-ui";
import { profileBody, toolChoices, type PolicyHost, type Profile, type Tool } from "../../core/policy";
import { MODE_TEMPLATES, TOOL_GROUP_FILTERS, TOOL_GROUP_LABEL } from "../../core/policyTemplates";

defineOptions({ name: "PolicyModes" });
const props = defineProps<{ host: PolicyHost }>();

type Confirm = { title: string; message: string; danger?: boolean; run: () => void };
const kindLabels: [Profile["kind"], string][] = [["readonly", "只读型"], ["plan", "规划型"], ["full", "完全型"]];
const pageSize = 30;
const validName = /^[a-z0-9_]{1,40}$/;

const controller = new AbortController();
const { signal } = controller;
const items = shallowRef<Profile[]>([]);
const tools = shallowRef<Tool[]>([]);
const catalogIssue = ref(false);
const busy = ref(false);
const loaded = ref(false);
const loading = ref(false);
const error = ref("");
const draft = ref<Profile>();
const creating = ref(false);
const dirty = ref(false);
const confirm = shallowRef<Confirm>();
const search = ref("");
const group = ref("all");
const only = ref(false);
const page = ref(1);

const shown = computed(() => toolChoices(tools.value, draft.value?.tools || [], search.value, group.value, only.value));
const selected = computed(() => new Set(draft.value?.tools || []));
const currentPage = computed(() => Math.min(page.value, Math.max(1, Math.ceil(shown.value.length / pageSize))));
const pagedTools = computed(() => shown.value.slice((currentPage.value - 1) * pageSize, currentPage.value * pageSize));
const profileOptions = computed(() =>
  items.value.map(m => ({
    value: m.name,
    label: [
      m.display_name || m.name,
      m.builtin ? "内置" : "自定义",
      kindLabels.find(([v]) => v === m.kind)?.[1],
      m.tools.length ? `${m.tools.length} 工具` : "工具未限制",
    ].filter(Boolean).join(" · "),
  })),
);
const nameValid = computed(() => Boolean(draft.value && validName.test(draft.value.name.trim())));
const nameDuplicate = computed(() => Boolean(creating.value && draft.value && items.value.some(m => m.name === draft.value!.name.trim())));

function setDraft(entry?: Profile, isNew = false) {
  creating.value = isNew;
  draft.value = entry ? { ...entry, tools: [...entry.tools] } : undefined;
  dirty.value = false;
  only.value = false;
  group.value = "all";
  search.value = "";
  page.value = 1;
}

function guard(run: () => void) {
  if (busy.value || loading.value) return;
  if (dirty.value) confirm.value = { title: "放弃草稿？", message: "当前模式有未保存的更改。", run };
  else run();
}

function create(template?: (typeof MODE_TEMPLATES)[number]) {
  guard(() =>
    setDraft(
      {
        name: template?.key.replaceAll("-", "_") || "",
        display_name: template?.label || "",
        kind: template?.kind || "readonly",
        builtin: false,
        tools: template?.tools || [],
        description: template?.desc || "",
        hint: template?.hint || "",
      },
      true,
    ),
  );
}

async function read(name?: string) {
  if (signal.aborted || loading.value) return;
  loading.value = true;
  error.value = "";
  try {
    const [profilesRes, listRes] = await Promise.allSettled([props.host.profiles(signal), props.host.tools(signal)]);
    if (signal.aborted) return;
    catalogIssue.value = listRes.status === "rejected";
    tools.value = listRes.status === "fulfilled" ? listRes.value : [];
    if (profilesRes.status !== "fulfilled") throw Error();
    items.value = profilesRes.value;
    loaded.value = true;
    setDraft(items.value.find(m => m.name === name) || items.value[0]);
  } catch {
    error.value = "读取权限模式失败。";
    loaded.value = false;
  } finally {
    loading.value = false;
  }
}

onMounted(() => void read());
onBeforeUnmount(() => controller.abort());

async function write(entry: Profile, remove = false) {
  if (signal.aborted || busy.value || !loaded.value || loading.value) return;
  busy.value = true;
  error.value = "";
  try {
    const body = profileBody(entry);
    if (remove) {
      if (entry.builtin || (await props.host.drop(body.name))?.ok !== true) throw Error();
    } else {
      if (catalogIssue.value) return;
      await props.host.upsert(body);
    }
    dirty.value = false;
    await read(remove ? undefined : body.name);
  } catch {
    error.value = "操作未确认，请核对模式。";
  } finally {
    busy.value = false;
  }
}

function askSave(entry: Profile) {
  const summary = entry.tools.length ? `${entry.tools.length} 个已选工具` : "未限制工具列表。仍适用模式自身的限制";
  confirm.value = {
    title: "保存权限模式？",
    message: `${entry.name} · ${summary}。确认后会影响引用此模式的会话。`,
    run: () => void write(entry),
  };
}

function askDrop(entry: Profile) {
  confirm.value = {
    title: "删除模式？",
    danger: true,
    message: `将删除「${entry.name}」及其配置，请先核对正在使用此模式的会话。`,
    run: () => void write(entry, true),
  };
}

function patch(delta: Partial<Profile>) {
  if (!draft.value || busy.value) return;
  Object.assign(draft.value, delta);
  dirty.value = true;
}

function toggleTool(name: string, checked: boolean) {
  if (!draft.value) return;
  patch({ tools: checked ? [...draft.value.tools, name] : draft.value.tools.filter(item => item !== name) });
}

function selectMode(name: string) {
  guard(() => setDraft(items.value.find(m => m.name === name)));
}

function runConfirmed() {
  const task = confirm.value;
  confirm.value = undefined;
  task?.run();
}
</script>

<template>
  <section class="wb-permissions">
    <div class="wb-setting-actions">
      <NButton size="small" :disabled="busy || loading" @click="guard(() => void read())">刷新</NButton>
      <NButton size="small" type="primary" :disabled="!loaded" @click="create()">新建模式</NButton>
    </div>
    <div class="wb-setting-actions">
      <span>从模板新建</span>
      <NButton v-for="tpl in MODE_TEMPLATES" :key="tpl.key" size="small" :disabled="!loaded" @click="create(tpl)">
        {{ tpl.label }}
      </NButton>
    </div>
    <div v-if="error" role="alert">{{ error }}</div>

    <nav aria-label="模式列表">
      <NButton v-for="item in profileOptions" :key="item.value" quaternary block
        :disabled="busy || loading" :aria-pressed="!creating && draft?.name===item.value"
        @click="selectMode(item.value)">
        <strong>{{ item.label.split(' · ')[0] }}</strong>
        <small>{{ item.label.split(' · ').slice(1).join(' · ') }}</small>
      </NButton>
    </nav>

    <section v-if="draft" class="wb-profile" :inert="busy || loading ? true : undefined">
      <div class="wb-rule-field">
        <strong>模式名</strong>
        <NInput :value="draft.name" :disabled="!creating" :input-props="{ 'aria-label': '模式名' }"
          @update:value="v => patch({ name: v })" />
      </div>
      <p v-if="!nameValid || nameDuplicate" role="alert">
        {{ nameDuplicate ? "模式名已存在。" : "仅限 1–40 个小写字母、数字或下划线。" }}
      </p>

      <div class="wb-rule-field">
        <strong>显示名</strong>
        <NInput :value="draft.display_name" :input-props="{ 'aria-label': '显示名' }"
          @update:value="v => patch({ display_name: v })" />
      </div>

      <div class="wb-setting-actions" role="group" aria-label="模式类型">
        <NButton v-for="[kind, label] in kindLabels" :key="kind" size="small"
          :type="draft.kind === kind ? 'primary' : 'default'" :quaternary="draft.kind !== kind"
          :aria-pressed="draft.kind === kind" @click="patch({ kind })">
          {{ label }}
        </NButton>
      </div>

      <div class="wb-rule-field">
        <strong>描述</strong>
        <NInput :value="draft.description" :input-props="{ 'aria-label': '描述' }"
          @update:value="v => patch({ description: v })" />
      </div>

      <div class="wb-policy-matrix">
        <strong>{{ draft.tools.length ? `白名单 · 已选 ${draft.tools.length} 项` : "未限制工具列表（仍适用模式限制）" }}</strong>
        <p v-if="catalogIssue" role="alert">工具目录不可用，禁止保存模式。请刷新后重试。</p>
        <NInput :value="search" clearable placeholder="查找名称或说明" :input-props="{ 'aria-label': '筛选可用工具' }"
          @update:value="v => { search = v; page = 1; }" />
        <div class="wb-setting-actions">
          <div class="wb-setting-actions" role="group" aria-label="工具组">
            <NButton v-for="item in TOOL_GROUP_FILTERS" :key="item.key" size="small"
              :type="group === item.key ? 'primary' : 'default'" :quaternary="group !== item.key"
              :aria-pressed="group === item.key" @click="group = item.key; page = 1">
              {{ item.label }}
            </NButton>
          </div>
          <label class="wb-policy-only">
            <NSwitch size="small" :value="only" aria-label="只看已选" @update:value="v => { only = v; page = 1; }" />
            <span>只看已选</span>
          </label>
        </div>
        <div class="wb-policy-tools">
          <label v-for="tool in pagedTools" :key="tool.name" class="wb-policy-tool-card" :class="{ 'is-checked': selected.has(tool.name) }">
            <NCheckbox :checked="selected.has(tool.name)"
              :aria-label="tool.name + ' 白名单'" @update:checked="v => toggleTool(tool.name, v)" />
            <span class="wb-policy-tool-body">
              <code>{{ tool.name }}</code>
              <NTooltip :delay="400">
                <template #trigger>
                  <small class="wb-policy-tool-desc">{{ [TOOL_GROUP_LABEL[tool.group || 'core'], tool.risk_level, tool.description].filter(Boolean).join(" · ") }}</small>
                </template>
                {{ [TOOL_GROUP_LABEL[tool.group || 'core'], tool.risk_level, tool.description].filter(Boolean).join(" · ") }}
              </NTooltip>
            </span>
          </label>
        </div>
        <p v-if="!shown.length">没有匹配的工具。未在目录中展示的已选项会保留。</p>
        <NPagination v-if="shown.length > pageSize" :page="currentPage" :item-count="shown.length"
          :page-size="pageSize" :page-slot="5" @update:page="v => { page = v; }" />
      </div>

      <div class="wb-rule-field">
        <strong>行为提示词</strong>
        <NInput type="textarea" :value="draft.hint" :input-props="{ 'aria-label': '行为提示词' }"
          @update:value="v => patch({ hint: v })" />
      </div>

      <div class="wb-setting-actions">
        <NButton size="small" @click="guard(() => setDraft(items[0]))">取消</NButton>
        <NButton v-if="!creating && !draft.builtin" size="small" type="error" secondary @click="askDrop(draft)">删除模式</NButton>
        <NButton size="small" type="primary" :disabled="!nameValid || nameDuplicate || catalogIssue || !loaded" @click="askSave(draft)">
          保存模式
        </NButton>
      </div>
    </section>
    <DadaEmpty v-else size="sm" :heading="loading ? '正在读取…' : '暂无可用模式。'" />

    <NModal :show="!!confirm" preset="dialog" :type="confirm?.danger ? 'error' : 'warning'"
      :title="confirm?.title" :content="confirm?.message" negative-text="取消" positive-text="确认"
      @positive-click="runConfirmed" @update:show="v => { if (!v) confirm = undefined; }" />
  </section>
</template>
