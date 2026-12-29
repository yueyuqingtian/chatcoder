<script setup lang="ts">
import DadaMascot from "../../design/DadaMascot.vue";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from "vue";
import { NButton, NInput, NModal, NTooltip, NVirtualList, type InputInst } from "naive-ui";
import { GLYPHS } from "../../../../client/src/components/iconkit/glyphs";
import type { NativeScope } from "../../native/scope";
import { useSidebar } from "../../native-desk/sidebar";
import { installSidebarMarquee } from "../../native-desk/sidebarMarquee";
import { ProjectPicker } from "../../native-desk/projects";
import { MainNavigation } from "../../plugins/mainNavigation";
import SidebarRow from "./SidebarRow.vue";
import UpdateBadge from "./UpdateBadge.vue";
import "./sidebar-parity.css";

const { scope } = defineProps<{ scope: NativeScope }>();
const {
  draft, target, deleteTarget, worktreeTarget, worktreeName, worktreeBranch, worktreeError,
  saving, forkingId, restoringId, en, text, grouped, byName, onlyRunning, runningCount, archived,
  archiveRead, archivedSessions, projects, pinnedEntries, projectGroups, regularEntries, entries,
  allFolded, isProjectOpen, fold, toggleAllFold, focus, more, actions, change, save,
  createWorktree, confirmDelete, retryArchive,
} = useSidebar(scope);

// sideFocus owns the "host" template ref for keyboard navigation and virtual scrolling.
const { keydown, host: listHost } = focus;
const rename = useTemplateRef<InputInst>("rename");
const viewbar = useTemplateRef<HTMLElement>("viewbar");
const segTrack = useTemplateRef<HTMLElement>("segTrack");
const nav = computed(actions);
const thumbStyle = ref<Record<string, string>>({});
const viewPaneKey = computed(() => `${grouped.value ? "group" : "project"}-${byName.value ? "name" : "recent"}-${onlyRunning.value ? "run" : "all"}`);
const useVirtual = computed(() => entries.value.length > 80);

function selectName() {
  void nextTick(() => rename.value?.select());
}

// plan-20261223-batch8：点击“已归档”切换为“返回列表”后，鼠标点击不保留聚焦底色。
function toggleArchived(e: MouseEvent) {
  archived.value = !archived.value;
  if (e.detail > 0 && e.currentTarget instanceof HTMLButtonElement) e.currentTarget.blur();
}

function measureThumb() {
  const track = segTrack.value;
  if (!track) return;
  const active = track.querySelector<HTMLButtonElement>(`button[data-value="${grouped.value ? "group" : "project"}"]`);
  if (!active) return;
  thumbStyle.value = { transform: `translateX(${active.offsetLeft}px)`, width: `${active.offsetWidth}px` };
}

function onSegKeydown(e: KeyboardEvent) {
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
  e.preventDefault();
  const next = e.key === "Home" ? true : e.key === "End" ? false : !grouped.value;
  grouped.value = next;
  void nextTick(() => {
    segTrack.value?.querySelector<HTMLButtonElement>(`button[data-value="${next ? "group" : "project"}"]`)?.focus({ preventScroll: true });
  });
}

// plan-20261219-sidebar：对齐旧版 Sidebar.Projects.tsx 宽度观察器，窄侧栏收起分段图标与排序文字防折行；
// 不用 container-type，避免引入额外层叠上下文影响浮层。
let viewbarObserver: ResizeObserver | undefined;
let segObserver: ResizeObserver | undefined;
let stopMarquee: (() => void) | undefined;

onMounted(() => {
  const vb = viewbar.value;
  if (vb && typeof ResizeObserver !== "undefined") {
    const apply = (width: number) => {
      const next = width < 300 ? "tight" : "";
      if (vb.dataset.fit !== next) vb.dataset.fit = next;
    };
    const cs = getComputedStyle(vb);
    apply(vb.clientWidth - parseFloat(cs.paddingLeft || "0") - parseFloat(cs.paddingRight || "0"));
    viewbarObserver = new ResizeObserver(list => {
      if (list[0]) apply(list[0].contentRect.width);
    });
    viewbarObserver.observe(vb);
  }
  const st = segTrack.value;
  if (st && typeof ResizeObserver !== "undefined") {
    measureThumb();
    segObserver = new ResizeObserver(measureThumb);
    segObserver.observe(st);
    st.querySelectorAll("button").forEach(btn => segObserver?.observe(btn));
  } else {
    void nextTick(measureThumb);
  }
  // plan-1223-sidebar-marquee：老版 SidebarList 的悬停标题滚动在新版侧栏缺失，长标题只能截断。
  const container = listHost.value;
  if (container) stopMarquee = installSidebarMarquee(container);
});

watch([grouped, () => scope.language, archived], () => {
  void nextTick(measureThumb);
});

watch(segTrack, el => {
  segObserver?.disconnect();
  if (!el || typeof ResizeObserver === "undefined") return;
  measureThumb();
  segObserver = new ResizeObserver(measureThumb);
  segObserver.observe(el);
  el.querySelectorAll("button").forEach(btn => segObserver?.observe(btn));
});

onBeforeUnmount(() => {
  viewbarObserver?.disconnect();
  segObserver?.disconnect();
  stopMarquee?.();
  stopMarquee = undefined;
});
</script>

<template>
  <aside class="sidebar sb sb-v2 desk-sidebar" :aria-label="text('项目与任务', 'Projects and tasks')">
    <div class="sb-head" aria-hidden="true" />
    <MainNavigation :items="nav" :en="en" :customizable="false" :label="text('工作区导航', 'Workspace')" />

    <div ref="viewbar" class="sb-viewbar">
      <div v-if="archived" class="sb-archived-bar">
        <strong>{{ scope.t('sidebar.archived_count', { count: archivedSessions.length }) }}</strong>
      </div>

      <template v-else>
        <div ref="segTrack" class="ui-seg seg-sm" role="tablist" :aria-label="scope.t('sidebar.view_project')" @keydown="onSegKeydown">
          <span v-if="thumbStyle.width" class="ui-seg-thumb" aria-hidden="true" :style="thumbStyle" />
          <button
            type="button"
            role="tab"
            data-value="group"
            :tabindex="grouped ? 0 : -1"
            :aria-selected="grouped"
            class="ui-seg-item"
            :class="{ 'is-active': grouped }"
            @click="grouped = true"
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path :d="GLYPHS.block" />
            </svg>
            <span class="ui-seg-label">{{ scope.t('sidebar.view_group') }}</span>
          </button>
          <button
            type="button"
            role="tab"
            data-value="project"
            :tabindex="!grouped ? 0 : -1"
            :aria-selected="!grouped"
            class="ui-seg-item"
            :class="{ 'is-active': !grouped }"
            @click="grouped = false"
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path :d="GLYPHS.folder" />
            </svg>
            <span class="ui-seg-label">{{ scope.t('sidebar.view_project') }}</span>
          </button>
        </div>

        <div class="sb-view-actions">
          <NTooltip v-if="runningCount > 0 || onlyRunning" trigger="hover" placement="top">
            <template #trigger>
              <button
                type="button"
                class="sb-run-toggle"
                :aria-pressed="onlyRunning"
                :aria-label="scope.t('sidebar.only_running_aria', { count: runningCount })"
                @click="onlyRunning = !onlyRunning"
              >
                <svg class="sb-run-spin" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                  stroke-width="2.2" stroke-linecap="round" aria-hidden="true">
                  <path :d="GLYPHS.loading" />
                </svg>
                <span>{{ runningCount }}</span>
              </button>
            </template>
            {{ onlyRunning ? scope.t('sidebar.show_all_sessions') : scope.t('sidebar.only_running_tip', { count: runningCount }) }}
          </NTooltip>

          <NTooltip trigger="hover" placement="top">
            <template #trigger>
              <button
                type="button"
                class="sb-sort-toggle"
                :aria-label="byName ? text('排序：按名称（点击切换为按最近活动）', 'Sort: Name (switch to recent)') : text('排序：按最近活动（点击切换为按名称）', 'Sort: Recent (switch to name)')"
                @click="byName = !byName"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                  stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path :d="byName ? GLYPHS.sortAscending : GLYPHS.sortDescending" />
                </svg>
                <span class="sb-sort-label">{{ scope.t(byName ? 'sidebar.sort_name_short' : 'sidebar.sort_recent_short') }}</span>
              </button>
            </template>
            {{ byName ? text('当前按名称排序，点击改为按最近活动', 'Sorted by name — click for recent') : text('当前按最近活动排序，点击改为按名称', 'Sorted by recent — click for name') }}
          </NTooltip>

          <NTooltip v-if="!grouped && !onlyRunning" trigger="hover" placement="top">
            <template #trigger>
              <button
                type="button"
                class="sb-fold-toggle"
                :aria-label="scope.t(allFolded ? 'sidebar.expand_all_projects' : 'sidebar.collapse_all_projects')"
                @click="toggleAllFold"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                  stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path :d="allFolded ? GLYPHS.expandAlt : GLYPHS.shrink" />
                </svg>
              </button>
            </template>
            {{ scope.t(allFolded ? 'sidebar.expand_all_projects' : 'sidebar.collapse_all_projects') }}
          </NTooltip>

          <NTooltip trigger="hover" placement="top">
            <template #trigger>
              <span class="sb-new-proj-slot">
                <ProjectPicker :scope="scope" add-only :label="scope.t('sidebar.new_project')" />
              </span>
            </template>
            {{ scope.t('sidebar.new_project') }}
          </NTooltip>
        </div>
      </template>
    </div>

    <div ref="host" class="desk-scroll sb-list" @keydown="keydown">
      <div v-if="archived" key="archived" class="sb-view-pane">
        <div v-if="archiveRead === 'failed'" role="alert" class="sb-section-label is-alert">
          <span>{{ text('归档列表未刷新', 'Could not refresh archive') }}</span>
          <NButton size="tiny" secondary @click="retryArchive">{{ text('重试', 'Retry') }}</NButton>
        </div>
        <div v-else-if="archiveRead === 'loading'" class="sb-empty">
              <DadaMascot :size="36" />
          <span>{{ text('读取中…', 'Loading…') }}</span>
        </div>
        <div v-else-if="!entries.length" class="sb-empty">
              <DadaMascot :size="36" />
          <span>{{ scope.t('sidebar.empty_archived') }}</span>
        </div>
        <template v-else>
          <SidebarRow
            v-for="item in entries"
            :key="item.id"
            :item="item"
            :scope="scope"
            :folded="!isProjectOpen(item.project.id)"
            :restoring-id="restoringId"
            @fold="fold"
            @change="change"
          />
        </template>
      </div>

      <NVirtualList v-else-if="useVirtual" ref="list" :items="entries" :item-size="32" key-field="id" style="height: 100%">
        <template #default="{ item }">
          <SidebarRow
            :item="item"
            :scope="scope"
            :folded="!isProjectOpen(item.project.id)"
            :forking-id="forkingId"
            @fold="fold"
            @more="more"
            @change="change"
          />
        </template>
      </NVirtualList>

      <template v-else>
        <div v-if="pinnedEntries.length" class="sb-pinned">
          <div class="sb-section-label is-first">{{ scope.t('sidebar.section_pinned') }}</div>
          <SidebarRow
            v-for="item in pinnedEntries"
            :key="item.id"
            :item="item"
            :scope="scope"
            :folded="false"
            :forking-id="forkingId"
            @change="change"
          />
        </div>

        <div :key="viewPaneKey" class="sb-view-pane">
          <template v-if="!grouped">
            <div class="sb-section-label" :class="{ 'is-first': !pinnedEntries.length }">
              <span>{{ scope.t(onlyRunning ? 'sidebar.section_running' : 'sidebar.section_projects') }}</span>
            </div>

            <div v-for="group in projectGroups" :key="group.project.id" class="sb-project-group">
              <SidebarRow
                :item="group.entry"
                :scope="scope"
                :folded="!isProjectOpen(group.project.id)"
                :forking-id="forkingId"
                @fold="fold"
                @more="more"
                @change="change"
              />
              <div v-if="group.children.length" class="sb-collapse" :data-open="isProjectOpen(group.project.id)">
                <div class="sb-collapse-inner sb-project-children" :inert="!isProjectOpen(group.project.id) || undefined">
                  <SidebarRow
                    v-for="child in group.children"
                    :key="child.id"
                    :item="child"
                    :scope="scope"
                    :folded="false"
                    :forking-id="forkingId"
                    @fold="fold"
                    @more="more"
                    @change="change"
                  />
                </div>
              </div>
              <div v-for="wt in group.worktrees" :key="'wt-' + wt.project.id" class="sb-project-group sb-worktree-entry">
                <SidebarRow
                  :item="wt.entry"
                  :scope="scope"
                  :folded="!isProjectOpen(wt.project.id)"
                  :forking-id="forkingId"
                  @fold="fold"
                  @more="more"
                  @change="change"
                />
                <div v-if="wt.children.length" class="sb-collapse" :data-open="isProjectOpen(wt.project.id)">
                  <div class="sb-collapse-inner sb-project-children" :inert="!isProjectOpen(wt.project.id) || undefined">
                    <SidebarRow
                      v-for="child in wt.children"
                      :key="child.id"
                      :item="child"
                      :scope="scope"
                      :folded="false"
                      :forking-id="forkingId"
                      @fold="fold"
                      @more="more"
                      @change="change"
                    />
                  </div>
                </div>
              </div>
            </div>

            <div v-if="onlyRunning && !projectGroups.length && !pinnedEntries.length" class="sb-empty">
              <DadaMascot :size="36" />
              <span>{{ scope.t('sidebar.empty_running') }}</span>
            </div>
            <div v-else-if="!onlyRunning && !projects.length" class="sb-empty">
              <DadaMascot :size="36" />
              <span>{{ scope.loading ? text('正在读取…', 'Loading…') : scope.t('sidebar.empty_projects') }}</span>
            </div>
          </template>

          <template v-else>
            <SidebarRow
              v-for="item in regularEntries"
              :key="item.id"
              :item="item"
              :scope="scope"
              :folded="false"
              :forking-id="forkingId"
              @more="more"
              @change="change"
            />
            <div v-if="!regularEntries.length && !pinnedEntries.length" class="sb-empty">
              <DadaMascot :size="36" />
              <span>{{ onlyRunning ? scope.t('sidebar.empty_running') : scope.t('sidebar.empty_sessions') }}</span>
              <NButton v-if="!onlyRunning" size="small" secondary @click="scope.newChat()">
                {{ scope.t('sidebar.create_first_task') }}
              </NButton>
            </div>
          </template>
        </div>
      </template>
    </div>

    <footer class="sb-bottom-rail">
      <div class="sb-archived-entry">
        <button
          type="button"
          class="sb-user-settings sb-archived-toggle"
          :aria-pressed="archived"
          @click="toggleArchived"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <g transform="translate(12 12) scale(1.19) translate(-12 -12)" stroke-width="1.55">
              <rect x="3" y="4" width="18" height="4" rx="1.5" />
              <path d="M5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8M10 12h4" />
            </g>
          </svg>
          <span>{{ archived ? scope.t('sidebar.back_to_list') : scope.t('sidebar.archived') }}</span>
          <span v-if="!archived && archivedSessions.length > 0" class="sb-archived-badge">
            {{ archivedSessions.length }}
          </span>
        </button>
      </div>
      <div class="sb-userbar">
        <button
          type="button"
          class="sb-user-settings"
          :class="{ active: scope.route === 'settings' }"
          @click="scope.openSettings()"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path :d="GLYPHS.setting" />
          </svg>
          <span>{{ scope.t('cmd.settings') }}</span>
        </button>
        <UpdateBadge :en="en" />
      </div>
    </footer>

    <NModal
      :show="!!target"
      preset="dialog"
      :title="text('重命名', 'Rename')"
      :positive-text="text('保存', 'Save')"
      :negative-text="text('取消', 'Cancel')"
      :loading="saving"
      :mask-closable="!saving"
      :close-on-esc="!saving"
      @update:show="v => { if (!v && !saving) target = undefined; }"
      @positive-click="save"
      @after-enter="selectName"
    >
      <NInput
        ref="rename"
        v-model:value="draft"
        class="desk-name"
        :input-props="{ 'aria-label': text('名称', 'Name') }"
        @keydown.enter.prevent="save"
      />
    </NModal>

    <NModal
      :show="!!deleteTarget"
      preset="dialog"
      type="error"
      :title="text('删除会话', 'Delete conversation')"
      :positive-text="text('删除', 'Delete')"
      :negative-text="text('取消', 'Cancel')"
      :loading="saving"
      :mask-closable="!saving"
      :close-on-esc="!saving"
      @update:show="v => { if (!v && !saving) deleteTarget = undefined; }"
      @positive-click="confirmDelete"
    >
      <p>{{ text(`将「${deleteTarget?.title || scope.t('sidebar.new_task')}」移入归档？可在已归档中恢复。`, `Move "${deleteTarget?.title || scope.t('sidebar.new_task')}" to the archive? You can restore it later.`) }}</p>
    </NModal>

    <NModal
      :show="!!worktreeTarget"
      preset="dialog"
      :title="scope.t('sidebar.ctx_worktree')"
      :positive-text="text('创建', 'Create')"
      :negative-text="text('取消', 'Cancel')"
      :loading="saving"
      :mask-closable="!saving"
      :close-on-esc="!saving"
      @update:show="v => { if (!v && !saving) worktreeTarget = undefined; }"
      @positive-click="createWorktree"
    >
      <div class="desk-form">
        <p>{{ text(`基于「${worktreeTarget?.name || worktreeTarget?.path || ''}」在独立目录检出新分支。`, `Check out a new branch in a separate directory based on "${worktreeTarget?.name || worktreeTarget?.path || ''}".`) }}</p>
        <NInput v-model:value="worktreeName" :placeholder="text('工作树名称（可选）', 'Worktree name (optional)')" :input-props="{ 'aria-label': text('工作树名称', 'Worktree name') }" />
        <NInput v-model:value="worktreeBranch" :placeholder="text('分支名称（可选）', 'Branch name (optional)')" :input-props="{ 'aria-label': text('分支名称', 'Branch name') }" />
        <p v-if="worktreeError" role="alert" style="color: var(--error)">{{ worktreeError }}</p>
      </div>
    </NModal>
  </aside>
</template>
