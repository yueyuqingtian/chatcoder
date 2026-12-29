<script setup lang="ts">
/** S21 嗒嗒乐园 Vue 宿主：按世界记录成绩、按需异步加载场景运行时、离页彻底释放绘制与定时器。 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { NButton, NSpin, NTooltip } from "naive-ui";
import DadaEmpty from "../../design/DadaEmpty.vue";
import { GAME_META } from "../../../../client/src/components/settings/playground/meta";
import type { Tone } from "../../../../client/src/components/settings/playground/games/types";


defineOptions({ name: "Playground" });

const props = defineProps<{
  world: string;
  theme: string;
  restart: string;
}>();

function readBest(key: string) {
  try {
    const n = Number(localStorage.getItem(key));
    if (Number.isFinite(n) && n > 0) return n;
  } catch {
    /* 无持久化权限时仍可玩当前一局。 */
  }
  return 0;
}

const host = ref<HTMLDivElement>();
const pops = ref<HTMLDivElement>();
const meter = ref<HTMLDivElement>();
const score = ref(0);
const best = ref(readBest(`chatcoder.playground.best.${props.world}`));
const bump = ref(0);
const played = ref(false);
const status = ref<"idle" | "pending" | "ready" | "webgl" | "failed">("idle");
// plan-ui05-1 与原场景运行时默认抗锯齿和分辨率相同。
const hd = ref(true);
const message = ref<{ text: string; tone: Tone; id: number }>();

const meta = computed(() => GAME_META[props.world] ?? GAME_META.graphite);
const active = computed(() => status.value === "ready");

let game: { reset(): void; dispose(): void } | undefined;
let timer: number | undefined;
let epoch = 0;
let seq = 0;

function stop() {
  epoch++;
  window.clearTimeout(timer);
  message.value = undefined;
  game?.dispose();
  game = undefined;
}

async function start(fresh = true) {
  stop();
  const version = epoch;
  const { world, theme } = props;
  const key = `chatcoder.playground.best.${world}`;
  if (fresh) {
    score.value = 0;
    played.value = false;
    best.value = readBest(key);
    bump.value = 0;
  }
  status.value = "pending";
  try {
    const { startStage } = await import("../../../../client/src/components/settings/playground/stageRuntime");
    if (epoch !== version || !host.value || !pops.value || !meter.value) return;
    game = startStage(host.value, pops.value, meter.value, world, theme, {
      onScore(n) {
        if (epoch !== version || !Number.isFinite(n)) return;
        score.value += n;
        if (score.value > best.value) {
          best.value = score.value;
          try {
            localStorage.setItem(key, String(score.value));
          } catch {
            /* 仅本局保留。 */
          }
        }
        bump.value++;
      },
      onSay(text, tone) {
        if (epoch !== version) return;
        message.value = { text, tone, id: ++seq };
        window.clearTimeout(timer);
        timer = window.setTimeout(() => {
          if (epoch === version) message.value = undefined;
        }, 2200);
      },
      onInteract() {
        if (epoch === version) played.value = true;
      },
      onUnsupported() {
        if (epoch === version) status.value = "webgl";
      },
    }, hd.value);
    if (game) status.value = "ready";
  } catch {
    if (epoch === version) status.value = "failed";
  }
}

watch(() => [props.world, props.theme], (next, old) => {
  if (status.value === "idle") {
    if (next[0] !== old[0]) best.value = readBest(`chatcoder.playground.best.${props.world}`);
    return;
  }
  void start(next[0] !== old[0]);
}, { flush: "post" });

// plan-ui02-1 与老版一致，进入乐园即展示当前世界，游戏保留自己的点击开始手势。
onMounted(()=>{ void start(); });

onBeforeUnmount(stop);

function reset() {
  if (!game || !score.value) return;
  score.value = 0;
  window.clearTimeout(timer);
  message.value = undefined;
  game.reset();
}
</script>

<template>
  <div
    class="pg-card"
    data-renderer="vue"
    :data-scene="world"
    :data-status="status"
    :data-quality="status === 'idle' ? undefined : hd ? 'high' : 'light'"
  >
    <div class="pg-stage">
      <div ref="host" class="pg-host">
        <div ref="pops" class="pg-pops" aria-hidden="true" />
        <div ref="meter" class="pg-meter" aria-hidden="true">
          <div class="pg-meter-track">
            <div class="pg-meter-band" />
            <div class="pg-meter-needle" />
          </div>
          <div class="pg-meter-label" />
        </div>
      </div>

      <div v-if="!active" class="pg-fallback" role="status">
        <template v-if="status === 'pending'">
          <NSpin size="small" />
          <span>正在布置乐园…</span>
        </template>
        <!-- 缺 WebGL 与载入失败分开处理：后者可在当前环境重试。 -->
        <DadaEmpty v-else-if="status==='webgl'" mood="oops" heading="这里画不出乐园"
          body="当前环境不支持 WebGL，换到桌面版或开启硬件加速后再来玩"/>
        <div v-else>
          <p>乐园暂时无法加载。</p>
          <NButton size="small" @click="void start()">重试</NButton>
        </div>
      </div>

      <div v-if="active" class="pg-glare" aria-hidden="true" />

      <div v-if="active" class="pg-hud pg-hud-tl" aria-live="polite">
        <span class="pg-game">{{ meta.name }}</span>
        <span class="pg-sep" aria-hidden="true" />
        <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true" class="pg-star-glyph">
          <path d="M12 2c1 5.5 4.5 9 10 10-5.5 1-9 4.5-10 10-1-5.5-4.5-9-10-10 5.5-1 9-4.5 10-10z" fill="currentColor" />
        </svg>
        <span :key="bump" class="pg-count" :data-bump="bump > 0 || undefined">{{ score }}</span>
      </div>

      <div v-if="active" class="pg-hud pg-hud-tr">
        <span class="pg-best">最佳 <b>{{ best }}</b> {{ meta.unit }}</span>
        <NTooltip>
          <template #trigger>
            <button type="button" class="btn btn-ghost btn-icon-only btn-sm" :disabled="score === 0" aria-label="重来：清空本局分数，场景回到初始" @click="reset">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                <path :d="restart" />
              </svg>
            </button>
          </template>
          重来：清空本局分数，场景回到初始
        </NTooltip>
      </div>

      <div v-if="active" class="pg-callout-slot" aria-live="polite">
        <div v-if="message" :key="message.id" class="pg-hud pg-callout" :data-tone="message.tone">
          {{ message.text }}
        </div>
      </div>

      <div v-if="active" class="pg-hud pg-hint" :data-show="!played || undefined">{{ meta.hint }}</div>
    </div>
  </div>
</template>
