<script setup lang="ts">
import SettingIcon from "../../design/atoms/SettingIcon.vue";
import GeneralChoice from "./GeneralChoice.vue";
import DadaEmpty from "../../design/DadaEmpty.vue";
/** S09 智能体团队设置页：团队分工偏好、单会话并发上限、成员筛选分页、角色提示词三态与版本冲突保留草稿合并。 */
import { computed, nextTick, ref } from "vue";
import { NButton, NCollapseTransition, NInput, NModal, NPagination, NSelect, NSwitch, NTag } from "naive-ui";
import { limitCount, modelPatch, type Row, type TeamHost } from "../../core/team";
import { SettingsModelPicker } from "../../models/SettingsModelPicker";
import { useTeam } from "../../plugins/teamController";
import { EFFORT_LABELS, INHERITED_EFFORTS } from "../../../../client/src/components/settings/subagentEfforts";
import "../../plugins/team.css";
import "../../design-support/team-roster.css";

defineOptions({ name: "TeamSettings" });
const props = defineProps<{ host: TeamHost }>();

const t = useTeam(props.host);
const page = ref(1);
const rulesOpen = ref(false);

const assignPairs = [
  ["subagent_explore_enabled", "代码探索", "阅读代码、定位实现与梳理模块依赖。"],
  ["subagent_execute_enabled", "执行任务", "修改代码、运行命令与验证构建结果。"],
] as const;

const routingEnabled = computed(() => t.settings.value?.subagent_enabled !== false);
const concurrentLimit = computed(() => {
  const s = t.settings.value;
  return limitCount(Number(t.limitDraft.value) || (s?.max_concurrent_subagents ?? 4));
});


const shownMembers = computed(() => t.shown.value);
const currentPage = computed(() => Math.min(page.value, Math.max(1, Math.ceil(shownMembers.value.length / 24))));
const pagedMembers = computed(() => shownMembers.value.slice((currentPage.value - 1) * 24, currentPage.value * 24));
const builtinGroups = computed(() => [true, false]
  .map((builtin) => ({
    builtin,
    title: builtin ? "内置角色" : "自定义成员",
    members: pagedMembers.value.filter((m) => m.builtin === builtin),
  }))
  .filter((g) => g.members.length > 0));

const currentData = computed(() => t.current.value);
const currentMember = computed(() => currentData.value?.member);
const currentModel = computed(() => {
  const m = currentMember.value;
  return m?.model_id ? t.modelById.value.get(m.model_id) : undefined;
});
const currentEfforts = computed(() => {
  const m = currentMember.value;
  if (!m) return [];
  return m.model_id ? currentModel.value?.reasoning_efforts ?? [] : INHERITED_EFFORTS;
});
const effortOptions = computed(() => [
  { value: "", label: currentEfforts.value.length ? "跟随会话或模型默认" : "不支持调整" },
  ...currentEfforts.value.map((value) => ({ value, label: EFFORT_LABELS[value] ?? value })),
]);

const promptCustom = computed(() => currentMember.value?.system_prompt != null);
const promptContent = computed(() => {
  const m = currentMember.value;
  if (!m) return "";
  if (t.tab.value === "edit") return m.system_prompt ?? m.default_prompt;
  if (t.tab.value === "default") return m.default_prompt;
  return t.preview.value?.[t.format.value] ?? "";
});

const dialogAction = computed(() => t.dialog.value);
const dialogTitle = computed(() => {
  const action = dialogAction.value;
  if (action === "create") return "新增成员";
  if (action === "delete") return "删除成员";
  if (action === "reset") return "恢复默认配置";
  return "还原默认提示词";
});
const dialogConfirmLabel = computed(() => {
  const action = dialogAction.value;
  return action === "create" ? "创建成员" : action === "delete" ? "删除" : "恢复";
});

function memberSummary(m: Row) {
  const model = m.model_id ? t.modelById.value.get(m.model_id)?.name || "模型不可用" : "跟随主代理";
  return [m.is_active ? "" : "已停用", m.execution_mode === "readonly" ? "只读" : "智能体", model, m.reasoning_effort]
    .filter(Boolean)
    .join(" · ");
}

async function pickMember(e: MouseEvent, m: Row) {
  const grid = (e.currentTarget as HTMLElement).closest(".wb-team-grid");
  await t.select(m.id);
  await nextTick();
  // 窄栏中列表被替换时，让操作继续落在当前详情上；慢请求不夺走别处焦点。
  const back = grid?.querySelector<HTMLButtonElement>(".wb-team-back button");
  if (document.activeElement === document.body && t.active.value === m.id && back?.offsetWidth) back.focus();
}

function backToList(e: MouseEvent) {
  const grid = (e.currentTarget as HTMLElement).closest(".wb-team-grid");
  if (t.active.value !== undefined) void t.book.flush(t.active.value);
  t.detail.value = false;
  void nextTick(() => {
    const target = grid?.querySelector<HTMLElement>(".wb-team-person[aria-current]")
      ?? grid?.querySelector<HTMLElement>("aside input");
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: "nearest" });
  });
}

function editMember(patch: Parameters<typeof t.book.patch>[1], delay = false) {
  const m = currentMember.value;
  if (m) t.book.patch(m.id, patch, delay);
}

function pickModel(id: number | null) {
  const m = currentMember.value;
  if (m && t.active.value === m.id) t.book.patch(m.id, modelPatch(m, t.models.value, id));
}

function copyDefaultPrompt() {
  const m = currentMember.value;
  if (!m) return;
  void navigator.clipboard?.writeText(m.default_prompt).catch(() => {
    t.detailIssue.value = "未能复制，请选中文字后手动复制。";
  });
}

function editFromDefault() {
  const m = currentMember.value;
  if (!m) return;
  if (promptCustom.value) t.book.patch(m.id, { system_prompt: m.default_prompt }, true);
  void t.view("edit");
}

function cancelDialog() {
  if (!t.busy.value) t.dialog.value = undefined;
}
</script>

<template>
  <div class="wb-team">
    <div v-if="t.loadIssue.value" role="alert">
      {{ t.loadIssue.value }}
      <NButton size="small" :disabled="t.pending.value" @click="void t.load()">重试</NButton>
    </div>

    <div v-if="t.settings.value" class="ui-section team-policy-block">
    <div class="ui-section-head">
      <div><h2 class="ui-section-title">团队协作策略</h2>
        <div class="ui-section-desc">统一控制主代理与工作流是否将任务委派给智能体成员。</div></div>
    </div>
    <section class="ui-card is-flush wb-team-routing" :data-enabled="routingEnabled" aria-label="智能体分工">
      <div class="ui-card-row">
        <div class="ui-card-row-info">
          <div class="ui-card-row-title">启用智能体团队</div>
          <div class="ui-card-row-desc">关闭后所有任务均由主代理直接完成，已配置成员仅作保留。</div>
        </div>
        <div class="ui-card-row-control team-row-controls">
          <NSwitch
            aria-label="启用智能体团队"
            :value="routingEnabled"
            @update:value="(v: boolean) => t.configure({ subagent_enabled: v })"
          />
        </div>
      </div>

      <NCollapseTransition :show="routingEnabled">
      <div class="wb-team-assign">
        <div v-for="[key, title, note] in assignPairs" :key="key" class="ui-card-row">
          <div class="ui-card-row-info">
            <div class="ui-card-row-title">{{ title }}</div>
            <div class="ui-card-row-desc">{{ note }}</div>
          </div>
          <div class="ui-card-row-control team-row-controls">
            <GeneralChoice :label="title" :values="[['team','团队成员'],['main','主代理负责']] as const"
              :current="t.settings.value[key]===false?'main':'team'" @change="val=>t.configure({[key]:val==='team'})"/>
          </div>
        </div>

        <div class="ui-card-row">
          <div class="ui-card-row-info">
            <div class="ui-card-row-title">单会话并发上限</div>
            <div class="ui-card-row-desc">达到上限时排队等待已有成员完成，范围 1～30。</div>
          </div>
          <div class="ui-card-row-control team-row-controls">
            <button type="button" class="btn btn-ghost btn-sm btn-icon-only" aria-label="减少并发上限" :disabled="concurrentLimit <= 1" @click="t.limit(String(concurrentLimit - 1), true)"><SettingIcon name="minus"/></button>
            <NInput
              class="wb-team-limit"
              :value="t.limitDraft.value"
              :input-props="{ 'aria-label': '单会话并发上限', inputmode: 'numeric' }"
              @update:value="(v: string) => t.limit(v)"
              @blur="t.flushLimit"
            ><template #suffix>路</template></NInput>
            <button type="button" class="btn btn-ghost btn-sm btn-icon-only" aria-label="增加并发上限" :disabled="concurrentLimit >= 30" @click="t.limit(String(concurrentLimit + 1), true)"><SettingIcon name="plus"/></button>
          </div>
        </div>
      </div>
      </NCollapseTransition>

      <div v-if="t.settingsIssue.value" role="alert">
        {{ t.settingsIssue.value }}
        <NButton size="small" @click="void t.load()">重读偏好</NButton>
      </div>
    </section>
    </div>

    <div class="ui-section team-roster-block">
    <div class="ui-section-head">
      <div class="ui-section-head-text">
        <h2 class="ui-section-title">团队成员与配置</h2>
        <p class="ui-section-desc">
          {{ t.pending.value ? "内置角色和自定义成员" : `共 ${t.members.value.length} 位成员` }}
        </p>
      </div>
      <div class="wb-team-actions">
        <NButton size="small" type="primary" :disabled="t.pending.value" @click="t.open('create')"><SettingIcon name="plus"/>新增成员</NButton>
      </div>
    </div>

    <div class="wb-team-grid ui-card is-flush" :data-show="t.detail.value ? 'detail' : 'list'">
      <aside aria-label="团队成员列表">
        <NInput
          :value="t.filter.value"
          clearable
          placeholder="筛选成员…"
          :input-props="{ 'aria-label': '筛选团队成员' }"
          @update:value="(v: string) => { t.filter.value = v; page = 1; }"
        ><template #prefix><SettingIcon name="search" :size="13"/></template></NInput>
        <DadaEmpty v-if="!shownMembers.length" size="sm" :heading="t.pending.value ? '正在加载…' : '没有匹配的成员'" :body="t.pending.value ? '' : '尝试修改筛选关键字或新增成员'" />
        <div v-for="group in builtinGroups" :key="String(group.builtin)">
          <p>{{ group.title }}</p>
          <button
            v-for="m in group.members"
            :key="m.id"
            class="wb-team-person"
            :data-member="m.id"
            :aria-current="m.id === t.active.value ? 'true' : undefined"
            :data-enabled="m.is_active"
            @click="(e: MouseEvent) => void pickMember(e, m)"
          >
            <strong>{{ m.display_name }}</strong>
            <small>{{ memberSummary(m) }}</small>
          </button>
        </div>
        <NPagination
          v-if="shownMembers.length > 24"
          simple
          :page="currentPage"
          :item-count="shownMembers.length"
          :page-size="24"
          @update:page="(v: number) => { page = v; }"
        />
      </aside>

      <article v-if="!currentData" class="team-empty-detail">
        <div class="wb-team-back">
          <NButton size="small" @click="backToList">返回成员</NButton>
        </div>
        <div v-if="t.detailIssue.value" role="alert">
          {{ t.detailIssue.value }}
          <NButton size="small" @click="void t.select(t.active.value)">重试</NButton>
        </div>
        <DadaEmpty v-else-if="t.active.value===undefined && !t.pending.value" size="sm" heading="暂无成员" body="点击「新增成员」创建一个智能体角色"/>
        <p v-else role="status">正在读取成员…</p>
      </article>

      <article v-else :key="currentData.member.id" :data-detail="currentData.member.id">
        <div class="wb-team-back">
          <NButton size="small" @click="backToList">返回成员</NButton>
        </div>

        <div class="wb-team-row">
          <div>
            <strong>{{ currentData.member.display_name || "未命名成员" }}</strong>
            <p>
              {{ (currentData.member.builtin ? "内置角色 · " : "") + (currentData.member.execution_mode === "readonly" ? "只读" : "智能体") + " · 审批跟随主会话" }}
            </p>
          </div>
          <div class="wb-team-actions">
            <NTag :type="currentData.issue ? 'error' : 'default'" size="small" :bordered="false" role="status">
              {{ currentData.issue ? "保存未确认" : currentData.saving ? "正在保存" : currentData.dirty ? "有待保存的修改" : "已保存" }}
            </NTag>
            <NButton v-if="currentData.member.builtin" size="small" @click="t.open('reset')">恢复默认配置</NButton>
            <NButton v-else size="small" type="error" quaternary @click="t.open('delete')">删除成员</NButton>
          </div>
        </div>

        <div v-if="t.detailIssue.value" role="alert">
          {{ t.detailIssue.value }}
          <NButton size="small" @click="void (t.tab.value === 'preview' ? t.view('preview') : t.merge(currentData.member.id))">
            重读
          </NButton>
        </div>

        <div v-if="currentData.issue" role="alert">
          {{ currentData.issue }}
          <NButton size="small" @click="void t.merge(currentData.member.id)">加载最新版本，保留草稿</NButton>
        </div>

        <NButton
          v-if="currentData.dirty && !currentData.saving && !currentData.issue"
          size="small"
          @click="void t.book.flush(currentData.member.id, true)"
        >
          保存修改
        </NButton>

        <div class="wb-team-field">
          <strong>成员名称</strong>
          <NInput
            type="text"
            :maxlength="60"
            :value="currentData.member.display_name"
            :input-props="{ 'aria-label': '成员名称' }"
            @update:value="(v: string) => editMember({ name: v }, true)"
          />
        </div>

        <div class="wb-team-field">
          <strong>职责说明</strong>
          <NInput
            type="textarea"
            :rows="2"
            :maxlength="300"
            :value="currentData.member.description || ''"
            :input-props="{ 'aria-label': '职责说明' }"
            @update:value="(v: string) => editMember({ description: v }, true)"
          />
        </div>

        <div class="wb-team-row">
          <div>
            <strong>允许普通对话选用</strong>
            <p>{{ currentData.member.builtin ? "关闭后工作流仍可使用。" : "关闭后不再自动派发。" }}</p>
          </div>
          <div class="wb-team-actions">
            <NSwitch
              :value="currentData.member.is_active"
              aria-label="允许普通对话选用"
              @update:value="(v: boolean) => editMember({ is_active: v })"
            />
          </div>
        </div>

        <div v-if="!currentData.member.builtin" class="wb-team-row">
          <div>
            <strong>系统执行模式</strong>
            <p>只读仅检索，智能体模式允许修改文件与执行命令。</p>
          </div>
          <div class="wb-team-actions">
            <div class="wb-team-actions" role="group" aria-label="系统执行模式">
              <NButton
                v-for="[val, label] in ([['readonly', '只读'], ['agent', '智能体']] as const)"
                :key="val"
                size="small"
                :type="currentData.member.execution_mode === val ? 'primary' : 'default'"
                :aria-pressed="currentData.member.execution_mode === val"
                @click="editMember({ execution_mode: val })"
              >
                {{ label }}
              </NButton>
            </div>
          </div>
        </div>

        <div class="wb-team-row">
          <div>
            <strong>模型</strong>
            <p>未指定时跟随主代理。</p>
          </div>
          <div class="wb-team-actions">
            <div class="wb-team-picker">
              <SettingsModelPicker
                :port="t.host"
                :models="t.models.value"
                :value="currentData.member.model_id"
                inherit="跟随主代理"
                :pick="pickModel"
              />
            </div>
          </div>
        </div>

        <div class="wb-team-row">
          <div>
            <strong>思考深度</strong>
            <p>{{ currentEfforts.length ? "可指定独立档位。" : "当前模型不支持调整。" }}</p>
          </div>
          <div class="wb-team-actions">
            <NSelect
              :value="currentData.member.reasoning_effort ?? ''"
              aria-label="思考深度"
              :disabled="!currentEfforts.length"
              :options="effortOptions"
              @update:value="(v: string) => editMember({ reasoning_effort: v || null })"
            />
          </div>
        </div>

        <section class="wb-team-prompt">
          <div class="wb-team-row">
            <div>
              <strong>角色提示词</strong>
              <p>{{ promptCustom ? "已自定义" : "使用默认" }}</p>
            </div>
            <div class="wb-team-actions">
              <NButton size="small" :disabled="!promptCustom" @click="t.open('resetPrompt')">还原默认</NButton>
            </div>
          </div>

          <div class="wb-team-actions" role="group" aria-label="提示词视图">
            <NButton
              v-for="[val, label] in ([['edit', '编辑'], ['default', '默认模板'], ['preview', '运行预览']] as const)"
              :key="val"
              size="small"
              :type="t.tab.value === val ? 'primary' : 'default'"
              :aria-pressed="t.tab.value === val"
              @click="void t.view(val)"
            >
              {{ label }}
            </NButton>
          </div>

          <div v-if="t.tab.value === 'preview'" class="wb-team-row">
            <div>
              <strong>只读预览</strong>
              <p>显示注入当前模型的上下文。</p>
            </div>
            <div class="wb-team-actions">
              <div class="wb-team-actions" role="group" aria-label="预览模型格式">
                <NButton
                  v-for="[val, label] in ([['standard', '通用模型'], ['ta3', 'TA3']] as const)"
                  :key="val"
                  size="small"
                  :type="t.format.value === val ? 'primary' : 'default'"
                  :aria-pressed="t.format.value === val"
                  @click="void t.view('preview', val)"
                >
                  {{ label }}
                </NButton>
              </div>
            </div>
          </div>

          <div v-if="t.tab.value === 'default'" class="wb-team-row">
            <div>
              <strong>默认模板</strong>
              <p>只读</p>
            </div>
            <div class="wb-team-actions">
              <NButton size="small" @click="copyDefaultPrompt">复制</NButton>
              <NButton size="small" @click="editFromDefault">基于此编辑</NButton>
            </div>
          </div>

          <NInput
            type="textarea"
            :rows="9"
            :value="promptContent"
            :readonly="t.tab.value !== 'edit'"
            :input-props="{ 'aria-label': '角色提示词', spellcheck: false }"
            :maxlength="t.tab.value === 'edit' ? 100000 : undefined"
            :placeholder="t.tab.value === 'preview' ? '正在读取预览…' : '输入自定义内容'"
            @update:value="(v: string) => { if (t.tab.value === 'edit') editMember({ system_prompt: v }, true); }"
          />
          <small>{{ promptContent.length }} 字 · {{ t.tab.value === "edit" ? "修改后自动保存" : "只读" }}</small>
          <button type="button" class="wb-team-rules-toggle" :aria-expanded="rulesOpen" @click="rulesOpen = !rulesOpen">
            <span class="wb-team-rules-caret" :class="{ 'is-open': rulesOpen }" aria-hidden="true">›</span>
            <span>系统固定运行规则</span>
          </button>
          <NCollapseTransition :show="rulesOpen">
            <pre class="wb-team-rules-pre">{{ currentData.member.runtime_rules }}</pre>
          </NCollapseTransition>
        </section>
      </article>
    </div>
    </div>

    <NModal
      :show="Boolean(dialogAction)"
      preset="card"
      :style="{ width: 'min(92vw,510px)' }"
      :closable="!t.busy.value"
      :mask-closable="!t.busy.value"
      :close-on-esc="!t.busy.value"
      :title="dialogTitle"
      @update:show="(v: boolean) => { if (!v) cancelDialog(); }"
    >
      <div class="wb-team-dialog" :inert="t.busy.value ? true : undefined">
        <template v-if="dialogAction === 'create'">
          <div class="wb-team-field">
            <strong>新成员名称</strong>
            <NInput
              type="text"
              :maxlength="60"
              :value="t.create.value.name"
              :input-props="{ 'aria-label': '新成员名称' }"
              @update:value="(v: string) => { t.create.value.name = v; }"
            />
          </div>
          <div class="wb-team-actions" role="group" aria-label="新成员执行模式">
            <NButton
              v-for="[val, label] in ([['readonly', '只读模式'], ['agent', '智能体模式']] as const)"
              :key="val"
              size="small"
              :type="t.create.value.execution_mode === val ? 'primary' : 'default'"
              :aria-pressed="t.create.value.execution_mode === val"
              @click="t.create.value.execution_mode = val"
            >
              {{ label }}
            </NButton>
          </div>
          <p>{{ t.create.value.execution_mode === "readonly" ? "只允许检索与阅读。" : "允许此成员编辑文件、运行命令。" }}</p>
          <div class="wb-team-field">
            <strong>新成员职责</strong>
            <NInput
              type="textarea"
              :rows="2"
              :maxlength="300"
              :value="t.create.value.description"
              :input-props="{ 'aria-label': '新成员职责' }"
              @update:value="(v: string) => { t.create.value.description = v; }"
            />
          </div>
        </template>
        <p v-else>
          要{{ dialogAction === "delete" ? "删除" : "还原" }}「{{ currentMember?.display_name || "" }}」{{ dialogAction === "resetPrompt" ? "的提示词" : "" }}吗？
        </p>
        <div v-if="t.dialogIssue.value" role="alert">{{ t.dialogIssue.value }}</div>
      </div>

      <template #footer>
        <div class="wb-team-actions">
          <NButton size="small" :disabled="t.busy.value" @click="cancelDialog">取消</NButton>
          <NButton
            size="small"
            :type="dialogAction === 'delete' ? 'error' : 'primary'"
            :quaternary="dialogAction === 'delete'"
            :disabled="t.busy.value || (dialogAction === 'create' && !t.create.value.name.trim())"
            @click="void t.confirm()"
          >
            {{ dialogConfirmLabel }}
          </NButton>
        </div>
      </template>
    </NModal>
  </div>
</template>
<style scoped>
.wb-team-rules-toggle { display: inline-flex; align-items: center; gap: 6px; padding: 2px 0; border: 0; background: transparent; color: var(--text-2); font: inherit; font-size: 12.5px; cursor: pointer; }
.wb-team-rules-toggle:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: var(--r-md); }
.wb-team-rules-caret { display: inline-block; transition: transform var(--dur-fast, 150ms) ease; }
.wb-team-rules-caret.is-open { transform: rotate(90deg); }
.wb-team-rules-pre { margin: 6px 0 0; padding: 10px 12px; border-radius: var(--r-md); background: var(--bg-elevated); border: 1px solid var(--border); overflow: auto; font-size: 12px; line-height: 1.5; }
/* 已装旧版使用真实策略行与双栏工作区；不要依靠负边距模拟表格高度。 */
.wb-team {display:grid;gap:20px;line-height:1.6;}
.wb-team .team-row-controls {display:flex;align-items:center;gap:8px;}
.wb-team .ui-section-head .ui-section-desc {margin:0;}
.wb-team .wb-team-assign{border-top:1px solid var(--border-light);}
.wb-team .team-roster-block > .ui-section-head {margin:0;}
.wb-team .wb-team-grid {background:var(--color-card);overflow:hidden;}
.wb-team .team-empty-detail {min-width:0;}
.wb-team aside>.ui-empty {margin-top:8px;}
@container team (min-width:650px){
  .wb-team .wb-team-grid {grid-template-columns:260px minmax(0,1fr);min-height:542px;}
  .wb-team .wb-team-grid aside {align-self:stretch;background:var(--color-card);}
  .wb-team .team-empty-detail {display:grid;place-items:center;padding:24px;}
  .wb-team .team-empty-detail>.wb-team-back {display:none;}
}
</style>
