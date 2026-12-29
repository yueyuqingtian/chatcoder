<script setup lang="ts">
/**
 * plan-r0108-13：全供应商统一账号头卡片（TA3 / Antigravity / Kiro / WorkBuddy / TRAE / 通用 OAuth 共用）。
 * 严格遵循 AGENTS.md §2 & §2.1：令牌圆角、纯色浅底、按钮组 4px 间距、显式 line-height、无左侧色条。
 */
withDefaults(
  defineProps<{
    avatar: string;
    tone?: "indigo" | "blue" | "violet" | "emerald" | "amber" | "neutral";
    title: string;
    stateText?: string;
    stateTone?: "on" | "warn" | "off";
    subtitle?: string;
  }>(),
  {
    tone: "indigo",
    stateText: "",
    stateTone: "off",
    subtitle: "",
  },
);
</script>

<template>
  <div class="prov-acct-card">
    <span class="prov-acct-avatar" :class="'tone-' + tone" aria-hidden="true">{{ avatar }}</span>
    <div class="prov-acct-meta">
      <div class="prov-acct-title-row">
        <span class="prov-acct-name">{{ title }}</span>
        <span v-if="stateText" class="prov-acct-pill" :class="'is-' + stateTone">{{ stateText }}</span>
      </div>
      <div v-if="subtitle" class="prov-acct-sub">{{ subtitle }}</div>
    </div>
    <div v-if="$slots.actions" class="prov-acct-actions">
      <slot name="actions" />
    </div>
  </div>
</template>

<style scoped>
.prov-acct-card {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  padding: 12px 14px;
  border-radius: var(--r-md);
  background: var(--surface, var(--bg-elevated));
  border: 1px solid var(--border);
  line-height: 1.5;
  min-width: 0;
}
.prov-acct-avatar {
  display: inline-grid;
  place-items: center;
  flex: none;
  width: 34px;
  height: 34px;
  border-radius: 999px;
  font-weight: 600;
  font-size: 13.5px;
  color: #fff;
  user-select: none;
}
.prov-acct-avatar.tone-indigo { background: linear-gradient(145deg, #7c9bf0, #4f6fd9); }
.prov-acct-avatar.tone-blue { background: linear-gradient(145deg, #60a5fa, #2563eb); }
.prov-acct-avatar.tone-violet { background: linear-gradient(145deg, #a78bfa, #7c3aed); }
.prov-acct-avatar.tone-emerald { background: linear-gradient(145deg, #34d399, #059669); }
.prov-acct-avatar.tone-amber { background: linear-gradient(145deg, #fbbf24, #d97706); }
.prov-acct-avatar.tone-neutral { background: var(--bg-active); color: var(--text-1); }
.prov-acct-meta {
  display: grid;
  gap: 2px;
  min-width: 0;
  flex: 1 1 160px;
}
.prov-acct-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}
.prov-acct-name {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text-1);
  line-height: 1.4;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 100%;
}
.prov-acct-pill {
  display: inline-flex;
  align-items: center;
  height: 19px;
  padding: 0 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  line-height: 1.3;
  flex: none;
}
.prov-acct-pill.is-on {
  background: color-mix(in oklab, var(--success, #22c55e) 14%, transparent);
  color: color-mix(in oklab, var(--success, #16a34a) 88%, var(--text-1));
}
.prov-acct-pill.is-warn {
  background: color-mix(in oklab, var(--warning, #f59e0b) 15%, transparent);
  color: color-mix(in oklab, var(--warning, #d97706) 90%, var(--text-1));
}
.prov-acct-pill.is-off {
  background: var(--bg-hover);
  color: var(--text-3);
}
.prov-acct-sub {
  font-size: 12px;
  color: var(--text-3);
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.prov-acct-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
  margin-inline-start: auto;
}
</style>
