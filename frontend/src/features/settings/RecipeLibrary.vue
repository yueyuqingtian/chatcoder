<script setup lang="ts">
/** S06 电脑操控操作路线库：检索、分页、导入导出、筛选时禁用清库与二次确认删除。 */
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from "vue";
import { NButton, NCheckbox, NDropdown, NInput, NModal, NPagination } from "naive-ui";
import { missing, recipeInput, type DesktopHost, type DesktopRecipe, type RecipeInput } from "../../core/desktop";
import "../../plugins/settingRows.css";

defineOptions({ name: "RecipeLibrary" });
const props = defineProps<{ host: DesktopHost }>();

type Approval = { title: string; message: string; perform: () => Promise<string> };
const pageSize = 24;

const en = computed(() => props.host.en);
const tr = (key: string, args?: Record<string, string | number>) => props.host.t(`dp.recipe.${key}`, args);
const reason = computed(() => (en.value ? "Please check the operation." : "请核对操作结果。"));

const keyword = ref("");
const applied = ref("");
const page = ref(1);
const items = shallowRef<DesktopRecipe[]>([]);
const selected = shallowRef(new Set<number>());
const busy = ref(false);
const issue = ref("");
const notice = ref("");
const stale = ref(true);
const loading = ref(false);
const fileInput = ref<HTMLInputElement>();
const confirmation = shallowRef<Approval>();
const form = ref<RecipeInput>();
const editorId = ref<number>();
const attempted = ref(false);

let read: AbortController | undefined;
let alive = true;

const disabled = computed(() => busy.value || loading.value || stale.value);
const totalCount = computed(() => items.value.length);
const selectedCount = computed(() => selected.value.size);
const allSelected = computed(() => totalCount.value > 0 && totalCount.value === selectedCount.value);
const pagedItems = computed(() => items.value.slice((page.value - 1) * pageSize, page.value * pageSize));
const formErrors = computed<string[]>(() => (form.value && attempted.value ? missing(form.value) : []));
const editorFields = [
  { name: "app_name" as const, rows: 1 },
  { name: "intent" as const, rows: 1 },
  { name: "principle" as const, rows: 6 },
  { name: "pitfalls" as const, rows: 3 },
];

async function load(text = keyword.value) {
  if (!alive) return;
  read?.abort();
  const ctrl = (read = new AbortController());
  loading.value = true;
  issue.value = "";
  try {
    const result = await props.host.recipes(text, ctrl.signal);
    if (ctrl.signal.aborted || !alive) return;
    if (!Array.isArray(result.items)) throw Error();
    const ids = new Set(result.items.map((x) => x.id));
    selected.value = new Set([...selected.value].filter((id) => ids.has(id)));
    page.value = text === applied.value ? Math.max(1, Math.min(page.value, Math.ceil(ids.size / pageSize))) : 1;
    items.value = result.items;
    applied.value = text;
    stale.value = false;
  } catch {
    if (ctrl.signal.aborted || !alive) return;
    stale.value = true;
    issue.value = tr("load_fail", { error: reason.value });
  } finally {
    if (!ctrl.signal.aborted) loading.value = false;
  }
}

onMounted(() => void load());
onBeforeUnmount(() => {
  alive = false;
  read?.abort();
});

function start(entry?: DesktopRecipe) {
  if (disabled.value) return;
  editorId.value = entry?.id;
  form.value = recipeInput(entry);
  attempted.value = false;
  issue.value = "";
}

async function change(perform: () => Promise<string>, failure: string) {
  if (!alive || disabled.value) return;
  busy.value = true;
  issue.value = "";
  notice.value = "";
  try {
    const result = await perform();
    if (!alive) return;
    notice.value = result;
    form.value = undefined;
    selected.value = new Set();
    await load(applied.value);
  } catch {
    if (alive) issue.value = tr(failure, { error: reason.value });
  } finally {
    busy.value = false;
  }
}

async function save() {
  const draft = form.value;
  if (!draft || disabled.value) return;
  attempted.value = true;
  if (missing(draft).length) return;
  const id = editorId.value;
  const payload = { ...draft };
  await change(async () => {
    if (id !== undefined) {
      await props.host.update(id, payload);
      return tr("saved");
    }
    const result = await props.host.add(payload);
    return tr(result.created ? "saved" : "saved_updated");
  }, "save_fail");
}

function remove(all: boolean) {
  const keys = [...selected.value];
  // 过滤后显示的条数不等于整个库的条数，不允许带过滤条件清库。
  if (disabled.value || (all ? Boolean(applied.value) || Boolean(keyword.value) : !keys.length)) return;
  const title = tr(all ? "clear" : "delete_selected");
  confirmation.value = {
    title,
    message: tr(all ? "clear_confirm" : "delete_confirm", { n: all ? items.value.length : keys.length }),
    perform: async () => {
      const result = all ? await props.host.clear() : await props.host.remove(keys);
      return tr(all ? "cleared" : "deleted", { n: result.deleted });
    },
  };
}

function askImport(event: Event) {
  const input = event.target as HTMLInputElement;
  const chosen = input.files?.[0];
  input.value = "";
  if (!chosen || disabled.value) return;
  confirmation.value = {
    title: tr("import"),
    message: en.value
      ? "Import only trusted recipes. Entries with matching names and intent may be replaced."
      : "只导入已审阅的可信路线。同名且意图一致的配置可能被更新。",
    perform: async () => {
      const data = JSON.parse(await chosen.text());
      if (!data || !Array.isArray(data.items)) throw Error();
      const result = await props.host.import(data);
      return tr("imported", { created: result.created, updated: result.updated, skipped: result.skipped });
    },
  };
}

async function download() {
  if (disabled.value) return;
  busy.value = true;
  issue.value = "";
  try {
    const payload = await props.host.export();
    if (!alive) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `desktop-recipes-${new Date().toISOString().slice(0, 10)}.json`;
    try {
      link.click();
    } finally {
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
    notice.value = tr("exported", { n: payload.count });
  } catch {
    if (alive) issue.value = tr("export_fail", { error: reason.value });
  } finally {
    busy.value = false;
  }
}

function toggleSelectAll() {
  selected.value = allSelected.value ? new Set() : new Set(items.value.map((x) => x.id));
}

function toggleSelect(id: number, checked: boolean) {
  const next = new Set(selected.value);
  if (checked) next.add(id);
  else next.delete(id);
  selected.value = next;
}

function rowMeta(row: DesktopRecipe) {
  return [
    row.app_name,
    row.scope === "browser" && tr("scope_web"),
    row.source === "user" && tr("edited"),
    en.value ? `Used ${row.usage_count} times` : `使用 ${row.usage_count} 次`,
  ].filter(Boolean).join(" · ");
}

function fieldLabelKey(name: Exclude<keyof RecipeInput, "scope">) {
  return name === "app_name" && form.value?.scope === "browser" ? "site" : name;
}

function cancelForm() {
  if (!busy.value) form.value = undefined;
}

function runConfirmation() {
  const a = confirmation.value;
  confirmation.value = undefined;
  if (!a) return;
  const failKey = a.title === tr("import") ? "import_fail" : a.title === tr("clear") ? "clear_fail" : "delete_fail";
  void change(a.perform, failKey);
}

function onSearchSubmit() {
  if (!busy.value) void load();
}

function onSearchKeydown(e: KeyboardEvent) {
  if (e.key === "Enter" && !e.isComposing) {
    e.preventDefault();
    if (!busy.value) void load();
  }
}
</script>

<template>
  <section class="wb-recipes">
    <p>{{ tr("section_desc") }}</p>

    <form class="wb-setting-actions" role="search" @submit.prevent="onSearchSubmit">
      <NInput
        :value="keyword"
        clearable
        :placeholder="tr('search_ph')"
        :input-props="{ 'aria-label': tr('search_ph') }"
        @update:value="(v: string) => { keyword = v; }"
        @keydown="onSearchKeydown"
      />
      <NButton size="small" :disabled="busy" @click="void load()">{{ tr("search") }}</NButton>
      <NButton size="small" type="primary" :disabled="disabled" @click="start()">{{ tr("new") }}</NButton>
    </form>

    <div class="wb-setting-actions">
      <NCheckbox
        :checked="allSelected"
        :indeterminate="selectedCount > 0 && !allSelected"
        :disabled="disabled || !totalCount"
        @update:checked="toggleSelectAll"
      >
        {{ tr("select_all") }}
      </NCheckbox>
      <small>{{ tr("selected", { n: selectedCount, total: totalCount }) }}</small>
      <NButton size="small" :disabled="disabled || !totalCount" @click="void download()">{{ tr("export") }}</NButton>
      <NButton size="small" :disabled="disabled" @click="fileInput?.click()">{{ tr("import") }}</NButton>
      <NDropdown trigger="click" placement="bottom-end"
        :options="[
          { key: 'delete', label: tr('delete_selected'), disabled: disabled || !selectedCount, props: (disabled || !selectedCount) ? undefined : { style: 'color: var(--error)' } },
          { key: 'clear', label: tr('clear'), disabled: disabled || !totalCount || Boolean(keyword) || Boolean(applied), props: (disabled || !totalCount || Boolean(keyword) || Boolean(applied)) ? undefined : { style: 'color: var(--error)' } },
        ]"
        @select="k => { if (k === 'delete') remove(false); else if (k === 'clear') remove(true); }">
        <NButton size="small" quaternary :disabled="disabled">更多</NButton>
      </NDropdown>
      <input ref="fileInput" type="file" accept="application/json" hidden @change="askImport">
    </div>

    <div v-if="issue && !form" role="alert">{{ issue }}</div>
    <p v-if="notice" role="status">{{ notice }}</p>
    <p v-if="!totalCount && !loading && !issue">{{ tr("empty") }}</p>

    <ul :aria-busy="loading">
      <li
        v-for="row in pagedItems"
        :key="row.id"
        :data-recipe="row.id"
        :data-selected="selected.has(row.id) || undefined"
      >
        <NCheckbox
          :aria-label="`${en ? 'Select ' : '选择 '}${row.app_name} ${row.intent}`"
          :checked="selected.has(row.id)"
          :disabled="disabled"
          @update:checked="(v: boolean) => toggleSelect(row.id, v)"
        />
        <button class="wb-recipe-text" :disabled="disabled" @click="start(row)">
          <strong>{{ row.intent }}</strong>
          <p>{{ row.principle }}</p>
          <small>{{ rowMeta(row) }}</small>
        </button>
        <NButton size="small" :disabled="disabled" @click="start(row)">{{ tr("edit") }}</NButton>
      </li>
    </ul>

    <NPagination
      v-if="totalCount > pageSize"
      :item-count="totalCount"
      :page-size="pageSize"
      :page="page"
      :page-slot="5"
      @update:page="(v: number) => { page = v; }"
    />

    <NModal
      v-if="form"
      :show="true"
      preset="card"
      class="wb-recipe-editor"
      :title="tr(editorId === undefined ? 'new_title' : 'edit_title')"
      :style="{ width: 'min(640px,94vw)' }"
      :mask-closable="false"
      :closable="!busy"
      :close-on-esc="!busy"
      @update:show="(v: boolean) => { if (!v) cancelForm(); }"
    >
      <div class="wb-recipe-form" :inert="busy ? true : undefined">
        <p>{{ tr("editor_desc") }}</p>
        <div class="wb-setting-actions" role="group" :aria-label="tr('scope')">
          <NButton
            v-for="[val, label] in ([['desktop', tr('scope_desktop')], ['browser', tr('scope_web')]] as const)"
            :key="val"
            size="small"
            :type="form.scope === val ? 'primary' : 'default'"
            :aria-pressed="form.scope === val"
            @click="form.scope = val"
          >
            {{ label }}
          </NButton>
        </div>

        <div v-for="field in editorFields" :key="field.name">
          <strong>{{ tr(fieldLabelKey(field.name)) }}</strong>
          <p>{{ tr(`${fieldLabelKey(field.name)}_hint`) }}</p>
          <NInput
            :type="field.rows === 1 ? 'text' : 'textarea'"
            :rows="field.rows"
            :value="form[field.name]"
            :disabled="busy"
            :input-props="{ 'aria-label': tr(fieldLabelKey(field.name)), 'aria-invalid': formErrors.includes(field.name) }"
            @update:value="(v: string) => { form![field.name] = v; }"
          />
          <span v-if="formErrors.includes(field.name)" role="alert">{{ tr("required") }}</span>
        </div>

        <div v-if="issue" role="alert">{{ issue }}</div>
      </div>

      <template #footer>
        <div class="wb-setting-actions">
          <NButton size="small" :disabled="busy" @click="cancelForm">{{ host.t("common.cancel") }}</NButton>
          <NButton size="small" type="primary" :disabled="disabled" @click="void save()">{{ tr("save") }}</NButton>
        </div>
      </template>
    </NModal>

    <NModal
      :show="Boolean(confirmation)"
      preset="dialog"
      type="warning"
      :title="confirmation?.title"
      :content="confirmation?.message"
      :negative-text="host.t('common.cancel')"
      :positive-text="host.t('common.confirm')"
      @positive-click="runConfirmation"
      @update:show="(v: boolean) => { if (!v) confirmation = undefined; }"
    />
  </section>
</template>
