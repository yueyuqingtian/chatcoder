<script setup lang="ts">
import {computed} from "vue";
import type {Kind} from "./contract";
import MarketHeroArt from "./MarketHeroArt.vue";

const p=defineProps<{kind:Kind;label:string;total:number;degraded:boolean}>();
const captions={"plugin":["安装插件后，可在","已安装","列表管理它包含的技能与连接器。"],"skill":["技能会","自动匹配","任务，也可以在对话中输入 / 手动选择。"],"connector":["选择需要的服务，安装后在已安装列表","配置并启用","。"],"microapp":["可在","侧边面板","打开微应用，也可以在对话中输入 / 引用。"]};
const caption=computed(()=>captions[p.kind]);
</script>

<template>
  <div class="market-hero" :data-kind="p.kind">
    <div class="market-hero-text">
      <h1 class="market-hero-title">
        <span v-if="p.kind==='plugin'" class="mkt-mark" data-kind="plugin" aria-hidden="true" style="width: 32px; height: 32px; --m-top: #FFD66B; --m-base: #FFB627; --m-deep: #EE9308;">
          <svg class="mkt-mark-glyph" viewBox="0 0 24 24" width="21" height="21">
            <path d="M3 0L4.55 0A2.7 2.7 0 1 1 7.85 0L9.4 0A3 3 0 0 1 12.4 3L12.4 4.55A2.7 2.7 0 1 1 12.4 7.85L12.4 9.4A3 3 0 0 1 9.4 12.4L3 12.4A3 3 0 0 1 0 9.4L0 7.85A2.7 2.7 0 1 0 0 4.55L0 3A3 3 0 0 1 3 0Z" transform="translate(3.6 7.6)" fill="currentColor"/>
          </svg>
        </span>
        <span v-else-if="p.kind==='skill'" class="mkt-mark" data-kind="skill" aria-hidden="true" style="width: 32px; height: 32px; --m-top: #86E8A2; --m-base: #3CC96E; --m-deep: #22A458;">
          <svg class="mkt-mark-glyph" viewBox="0 0 24 24" width="21" height="21">
            <path d="M13.4 1.8 4.6 13.2h5.8L8.9 22.2 19.4 10h-5.9l-.1-8.2Z" fill="currentColor" stroke-linejoin="round" stroke="currentColor" stroke-width="1.1"/>
          </svg>
        </span>
        <span v-else-if="p.kind==='connector'" class="mkt-mark" data-kind="connector" aria-hidden="true" style="width: 32px; height: 32px; --m-top: #6BE8D5; --m-base: #26C8B2; --m-deep: #12A092;">
          <svg class="mkt-mark-glyph" viewBox="0 0 24 24" width="21" height="21">
            <path d="M8.2 2.6v5M15.8 2.6v5" stroke="currentColor" stroke-width="2.3" stroke-linecap="round"/>
            <path d="M5.4 7.6h13.2v3a6.6 6.6 0 0 1-13.2 0v-3Z" fill="currentColor"/>
            <path d="M12 17.4v4.2" stroke="currentColor" stroke-width="2.3" stroke-linecap="round"/>
          </svg>
        </span>
        <span v-else class="mkt-mark" data-kind="microapp" aria-hidden="true" style="width: 32px; height: 32px; --m-top: oklch(84% 0.09 215); --m-base: oklch(68% 0.12 215); --m-deep: oklch(56% 0.11 215);">
          <svg class="mkt-mark-glyph" viewBox="0 0 24 24" width="21" height="21">
            <rect x="3.4" y="4.6" width="17.2" height="14.8" rx="3.2" fill="none" stroke="currentColor" stroke-width="1.9"/>
            <rect x="6.6" y="8" width="5" height="7.8" rx="1.4" fill="currentColor"/>
            <path d="M14.2 9.4h4.4M14.2 12.5h4.4M14.2 15.6h2.6" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>
          </svg>
        </span>
        {{ p.label }}市场
        <span v-if="p.total>0&&p.kind!=='microapp'" class="market-hero-total">{{ p.total.toLocaleString("zh-CN") }} 个</span>
      </h1>
      <p :key="p.kind" class="market-hero-sub">{{ caption[0] }}<span class="mkt-wave-word">{{ caption[1] }}
          <svg v-if="p.kind==='plugin'" class="mkt-wave" viewBox="0 0 54 16" preserveAspectRatio="none" aria-hidden="true">
            <path class="mkt-wave-ink mkt-wave-echo" d="M1.5 8.04L4.7 8.66L7.9 7.62L11.1 7.74L14.3 7.62L17.4 6.73L20.6 6.21L23.8 6.03L27.0 5.72L30.2 6.31L33.4 6.48L36.6 6.64L39.8 7.03L42.9 7.17L46.1 7.25L49.3 8.02L52.5 8.21L52.5 8.48L49.3 8.74L46.1 8.41L42.9 8.68L39.8 8.84L36.6 8.66L33.4 8.67L30.2 8.59L27.0 8.03L23.8 8.31L20.6 8.40L17.4 8.76L14.3 9.42L11.1 9.25L7.9 8.78L4.7 9.38L1.5 8.31Z" style="fill: color-mix(in oklab, var(--color-amber-600) 55%, transparent);"/>
            <path class="mkt-wave-ink" d="M1.5 8.62L4.7 7.63L7.9 7.46L11.1 6.93L14.3 6.41L17.4 5.76L20.6 5.18L23.8 5.04L27.0 4.92L30.2 4.44L33.4 4.97L36.6 5.05L39.8 5.69L42.9 6.50L46.1 7.11L49.3 7.81L52.5 8.94L52.5 9.20L49.3 9.18L46.1 9.33L42.9 9.41L39.8 9.16L36.6 8.95L33.4 9.17L30.2 8.83L27.0 9.37L23.8 9.43L20.6 9.38L17.4 9.65L14.3 9.88L11.1 9.85L7.9 9.68L4.7 9.01L1.5 8.89Z" style="fill: color-mix(in oklab, var(--color-amber-600) 55%, transparent);"/>
          </svg>
          <svg v-else-if="p.kind==='skill'" class="mkt-wave" viewBox="0 0 70 16" preserveAspectRatio="none" aria-hidden="true">
            <path class="mkt-wave-ink mkt-wave-echo" d="M1.5 8.04L5.7 8.66L9.9 7.62L14.1 7.74L18.3 7.62L22.4 6.73L26.6 6.21L30.8 6.03L35.0 5.72L39.2 6.31L43.4 6.48L47.6 6.64L51.8 7.03L55.9 7.17L60.1 7.25L64.3 8.02L68.5 8.21L68.5 8.48L64.3 8.74L60.1 8.41L55.9 8.68L51.8 8.84L47.6 8.66L43.4 8.67L39.2 8.59L35.0 8.03L30.8 8.31L26.6 8.40L22.4 8.76L18.3 9.42L14.1 9.25L9.9 8.78L5.7 9.38L1.5 8.31Z" style="fill: color-mix(in oklab, var(--color-green-600) 55%, transparent);"/>
            <path class="mkt-wave-ink" d="M1.5 8.62L5.7 7.63L9.9 7.46L14.1 6.93L18.3 6.41L22.4 5.76L26.6 5.18L30.8 5.04L35.0 4.92L39.2 4.44L43.4 4.97L47.6 5.05L51.8 5.69L55.9 6.50L60.1 7.11L64.3 7.81L68.5 8.94L68.5 9.20L64.3 9.18L60.1 9.33L55.9 9.41L51.8 9.16L47.6 8.95L43.4 9.17L39.2 8.83L35.0 9.37L30.8 9.43L26.6 9.38L22.4 9.65L18.3 9.88L14.1 9.85L9.9 9.68L5.7 9.01L1.5 8.89Z" style="fill: color-mix(in oklab, var(--color-green-600) 55%, transparent);"/>
          </svg>
          <svg v-else-if="p.kind==='connector'" class="mkt-wave" viewBox="0 0 86 16" preserveAspectRatio="none" aria-hidden="true">
            <path class="mkt-wave-ink mkt-wave-echo" d="M1.5 8.04L6.7 8.66L11.9 7.62L17.1 7.74L22.3 7.62L27.4 6.73L32.6 6.21L37.8 6.03L43.0 5.72L48.2 6.31L53.4 6.48L58.6 6.64L63.8 7.03L68.9 7.17L74.1 7.25L79.3 8.02L84.5 8.21L84.5 8.48L79.3 8.74L74.1 8.41L68.9 8.68L63.8 8.84L58.6 8.66L53.4 8.67L48.2 8.59L43.0 8.03L37.8 8.31L32.6 8.40L27.4 8.76L22.3 9.42L17.1 9.25L11.9 8.78L6.7 9.38L1.5 8.31Z" style="fill: color-mix(in oklab, var(--color-teal-600) 55%, transparent);"/>
            <path class="mkt-wave-ink" d="M1.5 8.62L6.7 7.63L11.9 7.46L17.1 6.93L22.3 6.41L27.4 5.76L32.6 5.18L37.8 5.04L43.0 4.92L48.2 4.44L53.4 4.97L58.6 5.05L63.8 5.69L68.9 6.50L74.1 7.11L79.3 7.81L84.5 8.94L84.5 9.20L79.3 9.18L74.1 9.33L68.9 9.41L63.8 9.16L58.6 8.95L53.4 9.17L48.2 8.83L43.0 9.37L37.8 9.43L32.6 9.38L27.4 9.65L22.3 9.88L17.1 9.85L11.9 9.68L6.7 9.01L1.5 8.89Z" style="fill: color-mix(in oklab, var(--color-teal-600) 55%, transparent);"/>
          </svg>
          <svg v-else class="mkt-wave" viewBox="0 0 70 16" preserveAspectRatio="none" aria-hidden="true">
            <path class="mkt-wave-ink mkt-wave-echo" d="M1.5 8.04L5.7 8.66L9.9 7.62L14.1 7.74L18.3 7.62L22.4 6.73L26.6 6.21L30.8 6.03L35.0 5.72L39.2 6.31L43.4 6.48L47.6 6.64L51.8 7.03L55.9 7.17L60.1 7.25L64.3 8.02L68.5 8.21L68.5 8.48L64.3 8.74L60.1 8.41L55.9 8.68L51.8 8.84L47.6 8.66L43.4 8.67L39.2 8.59L35.0 8.03L30.8 8.31L26.6 8.40L22.4 8.76L18.3 9.42L14.1 9.25L9.9 8.78L5.7 9.38L1.5 8.31Z" style="fill: color-mix(in oklab, var(--pc-cyan) 42%, transparent);"/>
            <path class="mkt-wave-ink" d="M1.5 8.62L5.7 7.63L9.9 7.46L14.1 6.93L18.3 6.41L22.4 5.76L26.6 5.18L30.8 5.04L35.0 4.92L39.2 4.44L43.4 4.97L47.6 5.05L51.8 5.69L55.9 6.50L60.1 7.11L64.3 7.81L68.5 8.94L68.5 9.20L64.3 9.18L60.1 9.33L55.9 9.41L51.8 9.16L47.6 8.95L43.4 9.17L39.2 8.83L35.0 9.37L30.8 9.43L26.6 9.38L22.4 9.65L18.3 9.88L14.1 9.85L9.9 9.68L5.7 9.01L1.5 8.89Z" style="fill: color-mix(in oklab, var(--pc-cyan) 42%, transparent);"/>
          </svg>
      </span>{{ caption[2] }}</p>
      <div v-if="p.degraded&&p.kind!=='microapp'" role="status" class="market-degraded">
        网络暂不可用，以下为本机已缓存/已安装内容，联网后自动更新
      </div>
    </div>
    <div v-if="p.kind!=='microapp'" class="market-hero-art" aria-hidden="true"><MarketHeroArt :key="p.kind" :kind="p.kind"/></div>
  </div>
</template>

<style scoped>
@media(prefers-reduced-motion:reduce){.mkt-wave-ink {animation:none;clip-path:none}}
:global(:root[data-motion="off"]) .mkt-wave-ink,:global(:root[data-motion="reduced"]) .mkt-wave-ink {
  animation:none;clip-path:none
}
</style>
