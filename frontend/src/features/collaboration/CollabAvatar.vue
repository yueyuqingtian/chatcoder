<script setup lang="ts">
import { useId } from "vue";
import type { Agent, Member } from "../../../../client/src/components/collaboration/model";
import { DADA_BODY, DADA_TUFT } from "../../design/DadaMascot.vue";

const props = withDefaults(
  defineProps<{
    agent?: Agent;
    members?: Pick<Member, "agent">[];
    size?: number;
  }>(),
  { size: 16 },
);

// 1:1 复刻旧版 client/src/components/collaboration/Common.tsx 与 AppLogo.tsx 几何（共用 DadaMascot 呆毛与身体）。
const uid = useId().replace(/:/g, "");
const tiny = props.size <= 20;
const k = tiny ? 0.98 : 0.8;
const cy = tiny ? 70 : 76;
const eyeK = tiny ? 1.35 : 1;
const stack = (agent: Agent, idx: number) => `${uid}-${agent}-${idx}`;
</script>

<template>
  <span v-if="members" class="co-avatar-stack" aria-hidden="true">
    <span v-for="(m, idx) in members" :key="m.agent + '-' + idx" class="co-avatar-stack-item">
      <svg
        v-if="m.agent === 'chatcoder'"
        aria-hidden="true"
        viewBox="0 0 100 100"
        :width="size"
        :height="size"
      >
        <defs>
          <clipPath :id="'lc' + stack(m.agent, idx)"><rect width="100" height="100" rx="23" /></clipPath>
          <radialGradient :id="'lb' + stack(m.agent, idx)" cx="50%" cy="38%" r="75%">
            <stop offset="0" stop-color="#7C9BF0" />
            <stop offset="1" stop-color="#5B7BE0" />
          </radialGradient>
          <radialGradient :id="'lg' + stack(m.agent, idx)" cx="40%" cy="32%" r="78%">
            <stop offset="0" stop-color="#FFFFFF" />
            <stop offset="0.62" stop-color="#F3F5FB" />
            <stop offset="1" stop-color="#D9DFEF" />
          </radialGradient>
          <filter :id="'ls' + stack(m.agent, idx)" x="-20%" y="-20%" width="140%" height="140%">
            <feDropShadow dx="0" dy="3" stdDeviation="3.5" flood-color="#000" flood-opacity="0.22" />
          </filter>
        </defs>
        <g :clip-path="`url(#lc${stack(m.agent, idx)})`">
          <rect width="100" height="100" :fill="`url(#lb${stack(m.agent, idx)})`" />
          <g :filter="tiny ? undefined : `url(#ls${stack(m.agent, idx)})`">
            <g :transform="`translate(50 ${cy}) scale(${k}) translate(-60 -66)`">
              <path v-if="!tiny" :d="DADA_TUFT" :fill="`url(#lg${stack(m.agent, idx)})`" />
              <path :d="DADA_BODY" :fill="`url(#lg${stack(m.agent, idx)})`" />
              <g v-if="!tiny" fill="#FF8FA8" opacity="0.38">
                <ellipse cx="35" cy="77" rx="7" ry="4" />
                <ellipse cx="85" cy="77" rx="7" ry="4" />
              </g>
              <g fill="#1B1A24">
                <ellipse cx="48" cy="62" :rx="7 * eyeK" :ry="10.4 * eyeK" />
                <ellipse cx="72" cy="62" :rx="7 * eyeK" :ry="10.4 * eyeK" />
              </g>
            </g>
          </g>
        </g>
      </svg>
      <svg
        v-else-if="m.agent === 'codex'"
        aria-hidden="true"
        viewBox="0 0 40 40"
        :width="size"
        :height="size"
        fill="none"
      >
        <defs>
          <linearGradient :id="'cx' + stack(m.agent, idx)" x1=".3" y1="0" x2=".55" y2="1">
            <stop stop-color="#a8e8ff" />
            <stop offset=".46" stop-color="#498cfa" />
            <stop offset="1" stop-color="#1545af" />
          </linearGradient>
        </defs>
        <rect width="40" height="40" rx="12" :fill="`url(#cx${stack(m.agent, idx)})`" />
        <path d="M13 30a8.8 8.8 0 0 1-2.2-17.1 10.4 10.4 0 0 1 19.7 2.7A7.5 7.5 0 0 1 28 30Z" fill="#fff" />
        <path
          d="m13.5 16.5 4 4-4 4m7.5-.2h5.5"
          stroke="#2463cc"
          stroke-width="2.3"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      </svg>
      <svg v-else aria-hidden="true" viewBox="0 0 40 40" :width="size" :height="size" fill="none">
        <rect x=".5" y=".5" width="39" height="39" rx="12" fill="#fff" stroke="var(--border)" />
        <defs>
          <linearGradient :id="'ag' + stack(m.agent, idx)">
            <stop stop-color="#2588ff" />
            <stop offset=".27" stop-color="#455aff" />
            <stop offset=".53" stop-color="#af48fa" />
            <stop offset=".8" stop-color="#fe4360" />
            <stop offset="1" stop-color="#ffad22" />
          </linearGradient>
        </defs>
        <path
          d="M5 30C13 29 13 11 20 10C27 11 27 29 35 30"
          :stroke="`url(#ag${stack(m.agent, idx)})`"
          stroke-width="5"
          stroke-linecap="round"
        />
      </svg>
    </span>
  </span>
  <svg
    v-else-if="agent === 'chatcoder'"
    aria-hidden="true"
    viewBox="0 0 100 100"
    :width="size"
    :height="size"
    class="co-avatar-svg"
  >
    <defs>
      <clipPath :id="'lc' + uid"><rect width="100" height="100" rx="23" /></clipPath>
      <radialGradient :id="'lb' + uid" cx="50%" cy="38%" r="75%">
        <stop offset="0" stop-color="#7C9BF0" />
        <stop offset="1" stop-color="#5B7BE0" />
      </radialGradient>
      <radialGradient :id="'lg' + uid" cx="40%" cy="32%" r="78%">
        <stop offset="0" stop-color="#FFFFFF" />
        <stop offset="0.62" stop-color="#F3F5FB" />
        <stop offset="1" stop-color="#D9DFEF" />
      </radialGradient>
    </defs>
    <g :clip-path="`url(#lc${uid})`">
      <rect width="100" height="100" :fill="`url(#lb${uid})`" />
      <g :transform="`translate(50 ${cy}) scale(${k}) translate(-60 -66)`">
        <path v-if="!tiny" :d="DADA_TUFT" :fill="`url(#lg${uid})`" />
        <path :d="DADA_BODY" :fill="`url(#lg${uid})`" />
        <g v-if="!tiny" fill="#FF8FA8" opacity="0.38">
          <ellipse cx="35" cy="77" rx="7" ry="4" />
          <ellipse cx="85" cy="77" rx="7" ry="4" />
        </g>
        <g fill="#1B1A24">
          <ellipse cx="48" cy="62" :rx="7 * eyeK" :ry="10.4 * eyeK" />
          <ellipse cx="72" cy="62" :rx="7 * eyeK" :ry="10.4 * eyeK" />
        </g>
      </g>
    </g>
  </svg>
  <svg
    v-else-if="agent === 'codex'"
    aria-hidden="true"
    viewBox="0 0 40 40"
    :width="size"
    :height="size"
    fill="none"
    class="co-avatar-svg"
  >
    <defs>
      <linearGradient :id="'cx' + uid" x1=".3" y1="0" x2=".55" y2="1">
        <stop stop-color="#a8e8ff" />
        <stop offset=".46" stop-color="#498cfa" />
        <stop offset="1" stop-color="#1545af" />
      </linearGradient>
    </defs>
    <rect width="40" height="40" rx="12" :fill="`url(#cx${uid})`" />
    <path d="M13 30a8.8 8.8 0 0 1-2.2-17.1 10.4 10.4 0 0 1 19.7 2.7A7.5 7.5 0 0 1 28 30Z" fill="#fff" />
    <path
      d="m13.5 16.5 4 4-4 4m7.5-.2h5.5"
      stroke="#2463cc"
      stroke-width="2.3"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
  </svg>
  <svg
    v-else-if="agent"
    aria-hidden="true"
    viewBox="0 0 40 40"
    :width="size"
    :height="size"
    fill="none"
    class="co-avatar-svg"
  >
    <rect x=".5" y=".5" width="39" height="39" rx="12" fill="#fff" stroke="var(--border)" />
    <defs>
      <linearGradient :id="'ag' + uid">
        <stop stop-color="#2588ff" />
        <stop offset=".27" stop-color="#455aff" />
        <stop offset=".53" stop-color="#af48fa" />
        <stop offset=".8" stop-color="#fe4360" />
        <stop offset="1" stop-color="#ffad22" />
      </linearGradient>
    </defs>
    <path
      d="M5 30C13 29 13 11 20 10C27 11 27 29 35 30"
      :stroke="`url(#ag${uid})`"
      stroke-width="5"
      stroke-linecap="round"
    />
  </svg>
</template>
