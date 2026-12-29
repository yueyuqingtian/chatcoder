<script setup lang="ts">
import { computed, ref } from "vue";
import type {DropdownOption} from "naive-ui";
import SidebarMenu from "./SidebarMenu.vue";
import { GLYPHS, type GlyphKey } from "../../../../client/src/components/iconkit/glyphs";
import { PROJECT_ICON_DEFS } from "../../../../client/src/components/project/projectIconData";
import { projectColorVar, projectIconKey } from "../../../../client/src/components/project/projectMeta";
import { formatRelativeTime } from "../../../../client/src/utils/time";
import { projectName } from "../../native-desk/projects";
import type { Entry } from "../../native-desk/sidebar";
import type { NativeScope } from "../../native/scope";
import "./sidebar-history.css";
import {historyPort} from "./legacyHistory";
import { rowTip } from "../../plugins/rowTip";
import { getShellPort } from "../../ports/hostPort";

const DEF_BY_KEY = new Map(PROJECT_ICON_DEFS.map(d => [d.key, d]));

function opticalStroke(px: number): number {
  if (px <= 12) return 2.2;
  if (px < 18) return 2.2 - (px - 12) * 0.08;
  return Math.max(1.45, 1.72 - (px - 18) * 0.04);
}

function projectGlyphPath(icon: string | null | undefined): string {
  const def = DEF_BY_KEY.get(projectIconKey(icon)) ?? PROJECT_ICON_DEFS[0];
  return GLYPHS[def.glyph as GlyphKey] ?? GLYPHS.folder;
}

// plan-co25-1 其他工作区只提供行展示数据和操作，不能把协作房间当作常规会话打开。
type DisplayEntry = Omit<Entry, "project" | "session"> & {
  project: Pick<Entry["project"], "id" | "path" | "icon" | "color">;
  session?: Pick<NonNullable<Entry["session"]>, "id" | "title" | "pinned" | "has_running" | "last_activity_at">;
  display: {
    title: string;
    tip: string;
    current: boolean;
    options: DropdownOption[];
    newLabel?: string;
    worktreeDisabled?: boolean;
    busy?: boolean;
  };
};

const { item, scope, folded, forkingId, restoringId } = defineProps<{
  item: Entry | DisplayEntry;
  scope: NativeScope;
  folded: boolean;
  forkingId?: number | null;
  restoringId?: number | null;
}>();

const emit = defineEmits<{
  change: [item: Entry, key: string];
  action: [key: string];
  fold: [id: number];
  more: [key: string];
}>();

const menuOpen = ref(false);
const armed = ref(false);
const { help, exit, overlay } = rowTip(() => menuOpen.value);
const TipOverlay = () => overlay() ?? null;

const en = computed(() => scope.language === "en");
const tr = (zh: string, english: string) => (en.value ? english : zh);
const display = computed(() => "display" in item ? item.display : undefined);
const newLabel = computed(() => display.value?.newLabel ?? scope.t("sidebar.new_task_at_project"));
const session = computed(() => item.session);
const isBusy = computed(() => !!session.value?.has_running || (!("display" in item) && !!item.session?.workflow_running));
const isRestoring = computed(() => !!item.archived && !!session.value && restoringId === session.value.id);
const canOpenFolder = computed(() => getShellPort().canOpenPath && !!item.project.path);

const title = computed(() => {
  if ("display" in item) return item.display.title;
  if (session.value) return session.value.title || scope.t("sidebar.new_task");
  return projectName(item.project);
});

const tipText = computed(() => {
  if (display.value) return display.value.tip;
  if (session.value) return session.value.title || (en.value ? `Session ${session.value.id}` : `会话 ${session.value.id}`);
  return [title.value, item.branchTag, item.project.path].filter(Boolean).join(" · ");
});

// plan-20261219-sidebar：严格对齐旧版唯一聚焦——选中会话后所属项目行不再同时高亮。
const selectedHistory=computed(()=>historyPort(scope).owner.value?.child);
const current = computed(() => display.value?.current ?? (selectedHistory.value!=null ? session.value?.id===selectedHistory.value :
  session.value
    ? !item.archived && scope.route === "chat" && session.value.id === scope.sessionId
    : scope.route === "home" && scope.sessionId == null && item.project.id === scope.projectId),
);

const relativeTime = computed(() => {
  const value = session.value?.last_activity_at || (!("display" in item) && item.session?.created_at);
  if (!value) return "";
  return formatRelativeTime(value, scope.language);
});

const ownerColor = computed(() => projectColorVar(item.archivedGroup?.color ?? item.project.color));
const ownerPath = computed(() => projectGlyphPath(item.archivedGroup?.icon ?? item.project.icon));

const projectOptions = computed<DropdownOption[]>(() => {
  const opts: DropdownOption[] = item.isWorktree ? [] : [{key:"edit",label:tr("编辑项目","Edit project")}];
  opts.push({key:"open-folder",label:scope.t("sidebar.ctx_open_in_folder"),disabled:!canOpenFolder.value});
  if (item.isWorktree) {
    opts.push(
      { key: "div-wt", type: "divider" },
      { key: "manage-worktrees", label: tr("合并或管理工作树", "Merge or manage worktree") },
    );
  } else {
    opts.push(
      { key: "worktree", label: scope.t("sidebar.ctx_worktree") },
      { key: "div-proj", type: "divider" },
      { key: "archive", label: scope.t("sidebar.ctx_archive_project"), props: { style: "color: var(--error)" } },
    );
  }
  return opts;
});

const sessionOptions = computed<DropdownOption[]>(() => {
  if ("display" in item) return item.display.options;
  const s = item.session;
  if (!s) return [];
  const busy = isBusy.value;
  const forking = forkingId === s.id;
  return [
    { key: "rename", label: scope.t("sidebar.ctx_rename") },
    ...(!item.child?[{ key: "fork", disabled: forking, label: forking ? tr("正在创建分支…", "Forking…") : scope.t("sidebar.ctx_fork") }]:[]),
    { key: "pin", label: s.pinned ? scope.t("sidebar.ctx_unpin") : scope.t("sidebar.ctx_pin") },
    ...(!item.child ? [{key:"session-worktree",label:scope.t("sidebar.ctx_worktree"),
      disabled:busy||!!s.worktree_path||scope.profile?.git===false}] : []),
    { key: "archive", disabled: busy, label: busy ? tr("归档（请先停止）", "Archive (stop first)") : scope.t("sidebar.ctx_archive") },
    { key: "div-session", type: "divider" },
    { key: "delete", disabled: busy, label: busy ? tr("删除（请先停止）", "Delete (stop first)") : scope.t("sidebar.ctx_delete"), props: busy ? undefined : { style: "color: var(--error)" } },
  ];
});

const childReadOnly=computed(()=>!("display" in item)&&!!item.session&&(!!item.child||item.session.side_parent_id!=null||!!item.session.side_kind));
const options=computed(()=>display.value?.options ?? (!session.value?projectOptions.value:!childReadOnly.value?sessionOptions.value:
 [{key:"view-history",label:tr("查看历史记录","View history")},{key:"history-divider",type:"divider" as const},
  ...sessionOptions.value.map(v=>v.type==="divider"?v:{...v,disabled:true})]));


function onRowActivate() {
  exit();
  const s = session.value;
  if ("display" in item) {
    if (!s) emit("fold", item.project.id);
    else if (!item.archived || !item.display.busy) emit("action", item.archived ? "restore" : "open");
    return;
  }
  if (s) {
    if (item.archived) {
      if (!isRestoring.value) emit("change", item, "restore");
    } else if(item.child){
      emit("change",item,"view-history");
    } else {
      historyPort(scope).clear();scope.selectSession(s.id);
    }
    return;
  }
  emit("fold", item.project.id);
}

function onNameKeydown(e: KeyboardEvent) {
  if (e.isComposing || e.keyCode === 229 || e.altKey || e.metaKey || e.ctrlKey) return;
  if (e.key === " " || e.key === "Enter") {
    e.preventDefault();
    if (!e.repeat) onRowActivate();
  }
}

function onSelect(key: string | number) {
  if(childReadOnly.value&&key!=="view-history")return;
  menuOpen.value = false;
  exit();
  if ("display" in item) emit("action", String(key));
  else emit("change", item, String(key));
}

function onMenuShow(show: boolean) {
  menuOpen.value = show;
  if (show) exit();
}

function onQuickAction(actionKey: string) {
  if(childReadOnly.value)return;
  exit();
  if ("display" in item) emit("action", actionKey);
  else emit("change", item, actionKey);
}
</script>

<template>
  <div v-if="item.kind === 'section'" class="sb-section-label" :class="{ 'is-first': item.id === 'section-pinned' }">
    <span>{{ item.label }}</span>
  </div>

  <div v-else-if="item.bucket" class="sb-section-label">
    <span>{{ item.bucket }}</span>
  </div>

  <div
    v-else-if="item.kind === 'archived-group' && item.archivedGroup"
    class="desk-row desk-folder sb-project sb-archived-project"
    role="button"
    tabindex="0"
    :aria-expanded="!folded"
    @click="emit('fold', item.project.id)"
    @keydown.enter.prevent="emit('fold', item.project.id)"
    @keydown.space.prevent="emit('fold', item.project.id)"
  >
    <span class="sb-project-slot" aria-hidden="true">
      <span class="proj-ic" :style="{ '--proj-c': ownerColor, width: '15px', height: '15px' }">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          :stroke-width="opticalStroke(15)" stroke-linecap="round" stroke-linejoin="round">
          <path :d="ownerPath" />
        </svg>
      </span>
    </span>
    <span class="sb-project-main">
      <span class="sb-project-name sb-row-hit desk-open">
        <span class="sb-title-inner">{{ item.archivedGroup.name }}</span>
      </span>
    </span>
    <span class="sb-project-count">
      <span v-if="item.count > 0">{{ item.count }}</span>
    </span>
  </div>

  <div v-else-if="item.emptyHint" class="sb-worktree-empty">
    <span>{{ item.isWorktree ? tr('还没有会话，点 + 开始', 'No sessions yet — click + to start') : scope.t('sidebar.project_empty') }}</span>
  </div>

  <div v-else-if="item.more" class="sb-more-row" :data-side-key="item.id">
    <button type="button" class="sb-more-btn" @click.stop="emit('more', item.more)">
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        :stroke-width="opticalStroke(12)" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <polyline points="6 9 12 15 18 9" />
      </svg>
      <span>{{ scope.t(item.expandAll ? 'sidebar.expand_all' : 'sidebar.show_more', { count: item.count }) }}</span>
    </button>
  </div>

  <div
    v-else-if="!session"
    class="desk-row desk-folder sb-project"
    :class="{ current, 'is-current': current, 'is-wt': item.isWorktree, 'menu-open': menuOpen }"
    data-renderer="vue"
    :data-side-key="item.id"
    :data-project-id="item.project.id"
    @click="onRowActivate"
  >
    <span class="sb-project-slot" aria-hidden="true">
      <svg v-if="item.isWorktree" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        :stroke-width="opticalStroke(14)" stroke-linecap="round" stroke-linejoin="round">
        <path :d="GLYPHS.branches" />
      </svg>
      <span v-else class="proj-ic" :style="{ '--proj-c': ownerColor, width: '15px', height: '15px' }">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          :stroke-width="opticalStroke(15)" stroke-linecap="round" stroke-linejoin="round">
          <path :d="ownerPath" />
        </svg>
      </span>
    </span>

    <span class="sb-project-main" :data-current="current">
      <span
        class="sb-project-name sb-row-hit desk-open"
        role="button"
        tabindex="0"
        :aria-expanded="!folded"
        :aria-current="current ? 'location' : undefined"
        v-bind="help(tipText)"
        @keydown="onNameKeydown"
      >
        <span class="sb-title-inner">{{ title }}</span>
      </span>
      <span v-if="item.branchTag" class="sb-worktree-tag" v-bind="help(tr('分支 ', 'Branch ') + item.branchTag)">
        {{ item.branchTag }}
      </span>
    </span>

    <span class="sb-project-count" :aria-label="tr(`${item.count} 个任务`, `${item.count} tasks`)">
      <span v-if="item.count > 0">{{ item.count }}</span>
    </span>

    <span v-if="!display || display.newLabel" class="sb-project-tools">
      <button
        v-if="!item.isWorktree"
        type="button"
        class="sb-project-actions"
        :aria-label="tr('新建工作树', 'Create worktree')"
        v-bind="help(tr('新建工作树', 'Create worktree'))"
        :disabled="display?.worktreeDisabled" @click.stop="onQuickAction('worktree')"
      >
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          :stroke-width="opticalStroke(12)" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path :d="GLYPHS.branches" />
        </svg>
      </button>
      <button
        type="button"
        class="sb-project-actions"
        :aria-label="newLabel"
        v-bind="help(newLabel)"
        @click.stop="onQuickAction('new')"
      >
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          :stroke-width="opticalStroke(12)" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path :d="GLYPHS.plus" />
        </svg>
      </button>
      <SidebarMenu :options="options" :label="title" @select="onSelect" @visibility="onMenuShow"><template #trigger="{ toggle }">
        <button
          type="button"
          class="sb-project-actions desk-more"
          :aria-label="scope.t('sidebar.ctx_more') + ' · ' + title"
          aria-haspopup="menu"
          :aria-expanded="menuOpen"
          v-bind="help(scope.t('sidebar.ctx_more'))"
          @click.stop="toggle"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path :d="GLYPHS.more" />
          </svg>
        </button>
      </template></SidebarMenu>
    </span>

    <TipOverlay />
  </div>

  <div
    v-else
    class="desk-row desk-task sb-session"
    :class="{ active: current, 'is-current': current, 'menu-open': menuOpen, 'sb-archived-row': item.archived, 'is-busy': isRestoring, 'sb-subsession': item.child && !item.isPinnedSection }"
    data-renderer="vue"
    :data-actions-armed="armed ? '' : undefined"
    :data-side-key="item.id"
    :data-session-id="session.id"
    :data-project-id="item.project.id"
    @click="onRowActivate"
    @pointerenter="item.archived ? undefined : (armed = true)"
    @pointerleave="armed = false"
    @pointercancel="armed = false"
  >
    <span class="sb-session-slot" :class="{ 'has-proj': item.showProject && !item.archived }">
      <template v-if="item.archived" />
      <template v-else-if="item.waiting">
        <span class="st-icon st-waiting" style="width: 15px; height: 15px" role="img"
          :aria-label="tr('等待处理', 'Waiting')" v-bind="help(item.waitTip || tr('等待处理', 'Waiting'))">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="8" />
            <path d="M9.67 9.6a2.4 2.4 0 0 1 4.66.8c0 1.65-2.33 2.4-2.33 2.4 M12 16v.01" />
          </svg>
        </span>
      </template>
      <template v-else-if="isBusy">
        <span class="sb-session-pulse on" :aria-label="tr('执行中', 'Running')" />
      </template>
      <template v-else>
        <span v-if="item.showProject" class="proj-ic sb-slot-proj"
          :style="{ '--proj-c': ownerColor, width: '14px', height: '14px' }" aria-hidden="true">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            :stroke-width="opticalStroke(14)" stroke-linecap="round" stroke-linejoin="round">
            <path :d="ownerPath" />
          </svg>
        </span>
        <button
          type="button"
          class="sb-slot-pin"
          :class="{ 'is-pinned': !!session.pinned, 'is-armed': armed }"
          :aria-label="session.pinned ? scope.t('sidebar.ctx_unpin') : scope.t('sidebar.ctx_pin')"
          :aria-pressed="!!session.pinned"
          v-bind="help(session.pinned ? scope.t('sidebar.ctx_unpin') : scope.t('sidebar.ctx_pin'))"
          :disabled="childReadOnly" @click.stop="onQuickAction('pin')"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            :stroke-width="opticalStroke(13)" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path :d="GLYPHS.pushpin" />
          </svg>
        </button>
      </template>
    </span>

    <span
      class="sb-session-title sb-row-hit desk-open"
      role="button"
      tabindex="0"
      :aria-current="current ? 'page' : undefined"
      :aria-label="item.archived ? scope.t('sidebar.restore_session') + ' ' + title : display?.tip"
      v-bind="help(tipText)"
      @keydown="onNameKeydown"
    >
      <span class="sb-title-inner">{{ title }}</span>
    </span>

    <button v-if="!item.archived && item.subsessionCount" type="button" class="sb-sub-toggle"
      :class="{ 'is-running': item.childRunning }" :aria-expanded="item.childrenOpen"
      :aria-label="tr('历史子会话：','Historical sub-sessions: ')+item.subsessionCount"
      v-bind="help(tr('历史子会话：','Historical sub-sessions: ')+item.subsessionCount)"
      @click.stop="onQuickAction('children')">
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
    </button>

    <span v-if="item.workflowState && !item.archived" class="sb-session-wf" :class="'is-' + item.workflowState"
      :aria-label="item.workflowLabel || item.workflowState" v-bind="help(item.workflowLabel || item.workflowState)">
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        :stroke-width="opticalStroke(12)" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path :d="GLYPHS.partition" />
      </svg>
    </span>

    <span class="sb-session-trail">
      <span class="sb-session-time">{{ relativeTime }}</span>
      <button
        v-if="item.archived"
        type="button"
        class="sb-session-actions sb-session-archive"
        :aria-label="scope.t('sidebar.restore_session')"
        v-bind="help(scope.t('sidebar.restore_session'))"
        :disabled="isRestoring||childReadOnly||display?.busy"
        @click.stop="onQuickAction('restore')"
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          :stroke-width="opticalStroke(14)" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path :d="GLYPHS.undo" />
        </svg>
      </button>
      <template v-if="!item.archived || display">
        <button
          v-if="!item.archived"
          type="button"
          class="sb-session-actions sb-session-archive"
          :class="{ disabled: isBusy, 'is-armed': armed }"
          :aria-label="scope.t('sidebar.ctx_archive')"
          :disabled="childReadOnly||display?.busy" :aria-disabled="isBusy||childReadOnly||display?.busy"
          v-bind="help(isBusy ? scope.t('sidebar.archive_disabled') : scope.t('sidebar.ctx_archive'))"
          @click.stop="!isBusy && onQuickAction('archive')"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <g transform="translate(12 12) scale(1.19) translate(-12 -12)" :stroke-width="opticalStroke(14) / 1.19">
              <rect x="3" y="4" width="18" height="4" rx="1.5" />
              <path d="M5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8M10 12h4" />
            </g>
          </svg>
        </button>
        <SidebarMenu :options="options" :label="title" @select="onSelect" @visibility="onMenuShow"><template #trigger="{ toggle }">
          <button
            type="button"
            class="sb-session-actions sb-session-more desk-more"
            :class="{ 'is-open': menuOpen }"
            :aria-label="scope.t('sidebar.ctx_more') + ' · ' + title"
            aria-haspopup="menu"
            :aria-expanded="menuOpen"
            v-bind="help(scope.t('sidebar.ctx_more'))"
            @click.stop="toggle"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path :d="GLYPHS.more" />
            </svg>
          </button>
        </template></SidebarMenu>
      </template>
    </span>

    <TipOverlay />
  </div>
</template>
