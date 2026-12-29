import { h, ref, computed, nextTick, onMounted, onBeforeUnmount, defineComponent, watch, type PropType } from "vue";
import { NTag, NTooltip } from "naive-ui";
import { glyph } from "../design/glyph";
import { nameTip } from "../design/nameTip";

export type ModelChoice = {
  id: number;
  name: string;
  labels: string[];
  disabled?: boolean;
  badge?: string;
  reason?: string;
  pick(): void;
};
export type ProviderChoice = {
  key?: string;
  name: string;
  current: boolean;
  kind: string | null;
  avatar?: boolean;
  hue?: number;
  glyphText?: string;
  muted?: boolean;
  credits?: { label: string; busy: boolean; refresh(): void };
  pick(): void;
};

function label(name: string, kind: "cap" | "status" = "cap") {
  return h(
    NTag,
    { key: kind + ":" + name, size: "small", bordered: false, class: kind === "status" ? "cc-mp-status-tag" : undefined },
    { default: () => name },
  );
}
function checked(ok: boolean) {
  return h("span", { class: "pop-item-end" }, [
    ok && h("span", { class: "pop-item-check" }, [glyph("check", 14)]),
  ]);
}
export function providers(list: ProviderChoice[], en: boolean) {
  return h("div", { class: "pop-scroll cc-prov-list wb-provider-list" }, list.map(p =>
    h("div", { class: "wb-provider-cell", key: p.key ?? p.name }, [
      nameTip(p.name, (onFocus, onBlur) => h("button", {
        type: "button",
        onFocus,
        onBlur,
        role: "menuitemradio",
        "aria-checked": p.current,
        class: ["pop-item cc-prov-item", p.current && "is-selected"],
        onClick: p.pick,
      }, [
        p.avatar && h("span", {
          class: ["prov-avatar", p.muted && "is-muted"],
          "aria-hidden": "true",
          style: { width: "20px", height: "20px", fontSize: "9px", "--pa-h": String(p.hue ?? 250) },
        }, p.glyphText ?? (p.name || "?").slice(0, 1).toUpperCase()),
        h("span", { class: "pop-item-title" }, p.name),
        p.kind && label(p.kind),
        checked(p.current),
      ])),
      p.credits && h("button", {
        type: "button",
        class: "mp-credits",
        "aria-label": (en ? "Refresh credits: " : "刷新积分：") + p.name,
        disabled: p.credits.busy,
        onPointerdown: (e: PointerEvent) => e.stopPropagation(),
        onClick: (e: MouseEvent) => {
          e.preventDefault();
          e.stopPropagation();
          if (!p.credits!.busy) p.credits!.refresh();
        },
      }, [p.credits.label, glyph("scheduled", 12)]),
    ])));
}

export type ModelsView = { title: string; count: number; selected: number; get(i: number): ModelChoice };
/** 大供应商只挂可见行、当前选择、键盘焦点和首尾哨兵。保留父级 Floating 的上下边界键盘行为。 */
export const Models = defineComponent({
  name: "ComposerModelChoices",
  props: { view: { type: Object as PropType<ModelsView>, required: true } },
  setup(p) {
    const host = ref<HTMLElement>(), inner = ref<HTMLElement>(), start = ref(0), amount = ref(20), focus = ref(-1);
    let frame = 0, observer: ResizeObserver | undefined;
    function measure() {
      const n = p.view.count, el = host.value, items = inner.value;
      if (!n || !el || !items) return;
      const step = items.getBoundingClientRect().height / n;
      if (!step) return;
      start.value = Math.max(0, Math.floor(el.scrollTop / step) - 4);
      amount.value = Math.max(14, Math.ceil(el.clientHeight / step) + 8);
    }
    function queue() { if (!frame) frame = requestAnimationFrame(() => { frame = 0; measure(); }); }
    function locate() {
      const root = host.value, row = root?.querySelector<HTMLElement>('[aria-selected="true"]');
      if (!root || !row) return;
      const a = root.getBoundingClientRect(), b = row.getBoundingClientRect();
      if (b.bottom > a.bottom || b.top < a.top) root.scrollTop += b.top - a.top - (a.height - b.height) / 2;
      measure();
    }
    onMounted(() => {
      observer = new ResizeObserver(queue);
      if (host.value) observer.observe(host.value);
      if (inner.value) observer.observe(inner.value);
      void nextTick(locate);
    });
    watch(() => p.view.selected, () => void nextTick(locate));
    onBeforeUnmount(() => { observer?.disconnect(); cancelAnimationFrame(frame); });
    function findEnabled(from: number, dir: 1 | -1) {
      for (let idx = from; idx >= 0 && idx < p.view.count; idx += dir) {
        if (!p.view.get(idx).disabled) return idx;
      }
      return -1;
    }
    function keys(e: KeyboardEvent, i: number) {
      if (e.isComposing || e.keyCode === 229) return;
      const next = e.key === "ArrowDown" ? findEnabled(i + 1, 1)
        : e.key === "ArrowUp" ? findEnabled(i - 1, -1)
        : e.key === "Home" ? findEnabled(0, 1)
        : e.key === "End" ? findEnabled(p.view.count - 1, -1)
        : -2;
      // 到达首尾边界时放行给外层菜单继续在供应商行与滑块间移动焦点。
      if (next === -2 || next < 0) return;
      e.preventDefault();
      e.stopPropagation();
      focus.value = next;
      void nextTick(() => host.value?.querySelector<HTMLButtonElement>('[data-choice="' + next + '"]')?.focus());
    }
    function row(i: number) {
      const item = p.view.get(i), selected = p.view.selected === i;
      const tipText = [item.name, ...item.labels, item.badge, item.reason].filter(Boolean).join(" · ");
      const button = (readName: (e: FocusEvent) => void, onBlur: () => void) => h("button", {
        type: "button",
        role: "option",
        disabled: item.disabled || undefined,
        class: ["pop-item cc-mp-model", selected && "is-selected", item.disabled && "is-disabled"],
        "data-choice": i,
        "aria-selected": selected,
        "aria-disabled": item.disabled || undefined,
        "aria-setsize": p.view.count,
        "aria-posinset": i + 1,
        onClick: () => { if (!item.disabled) item.pick(); },
        onFocus: (e: FocusEvent) => { focus.value = i; readName(e); },
        onBlur,
        onKeydown: (e: KeyboardEvent) => keys(e, i),
      }, [
        h("span", { class: "pop-item-title" }, item.name),
        (item.labels.length > 0 || !!item.badge) && h("span", { class: "cc-model-tags" }, [
          ...item.labels.map(name => label(name, "cap")),
          item.badge && label(item.badge, "status"),
        ]),
        checked(selected),
      ]);
      return h("div", { class: "wb-model-offset", key: item.id, role: "presentation", style: { top: "calc(" + i + " * var(--mp-step))" } }, [
        nameTip(tipText, (readName, onBlur) => item.disabled
          // 禁用按钮在部分浏览器不会触发悬停，用外层容器承接 Tooltip 以便用户查看真实原因。
          ? h("span", { class: "cc-mp-model-wrap" }, [button(readName, onBlur)])
          : button(readName, onBlur)),
      ]);
    }
    return () => {
      const { count, title, selected } = p.view;
      const first = Math.min(start.value, Math.max(0, count - amount.value));
      const ids = Array.from({ length: Math.min(count, amount.value) }, (_, i) => first + i);
      for (const value of [0, count - 1, selected, focus.value]) {
        if (value >= 0 && value < count && !ids.includes(value)) ids.push(value);
      }
      return h("div", { ref: host, class: "pop-scroll cc-mp-models wb-mp-options", role: "listbox", "aria-label": title, onScroll: queue }, [
        h("div", { ref: inner, role: "presentation", style: { position: "relative", height: "calc(" + count + " * var(--mp-step))" } },
          ids.sort((a, b) => a - b).map(row)),
      ]);
    };
  },
});

export function effort(labelText: string, value: string, hint: string) {
  return h(NTooltip, { delay: 380 }, {
    default: () => hint,
    trigger: () => h("div", { class: "cc-mp-effort-head" }, [
      h("span", { class: "cc-mp-effort-title" }, labelText),
      h("span", { class: "cc-mp-effort-value", key: value, "aria-live": "polite" }, value),
    ]),
  });
}

/** 最高档像素点阵流动（1:1 复刻旧版 PixelFlow.tsx，零 React 依赖）。 */
const BAYER = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
];
const WAVE_SPEED = 0.2;
const WAVE_FREQ = 1.4;
function hash2d(x: number, y: number): number {
  let v = (x * 374761393 + y * 668265263) | 0;
  v = (v ^ (v >>> 13)) * 1274126177;
  return ((v ^ (v >>> 16)) >>> 0) / 4294967295;
}
function smoothstep(a: number, b: number, v: number) {
  const t = Math.min(1, Math.max(0, (v - a) / (b - a)));
  return t * t * (3 - 2 * t);
}
function resolveRgb(cssVar: string, fallback: [number, number, number]): [number, number, number] {
  try {
    const probe = document.createElement("span");
    probe.style.color = `var(${cssVar})`;
    probe.style.display = "none";
    document.body.appendChild(probe);
    const computedColor = getComputedStyle(probe).color;
    probe.remove();
    const c = document.createElement("canvas");
    c.width = c.height = 1;
    const g = c.getContext("2d", { willReadFrequently: true });
    if (!g) return fallback;
    g.fillStyle = computedColor;
    g.fillRect(0, 0, 1, 1);
    const d = g.getImageData(0, 0, 1, 1).data;
    return [d[0], d[1], d[2]];
  } catch {
    return fallback;
  }
}
const mixRgb = (a: number[], b: number[], k: number) => a.map((v, i) => Math.round(v * (1 - k) + b[i] * k));

const StepPixelFlow = defineComponent({
  name: "StepPixelFlow",
  props: { className: { type: String, default: "" } },
  setup(props) {
    const canvasRef = ref<HTMLCanvasElement>();
    let raf = 0;
    let ro: ResizeObserver | undefined;
    onMounted(() => {
      const canvas = canvasRef.value;
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      let W = 0, H = 0, P = 3, S = 2, cols = 0, rows = 0, offX = 0, offY = 0;
      let baseRgb = "124,92,255";
      let dotRgb = "190,175,255";
      let last = 0;
      const t0 = performance.now();

      const readColor = () => {
        const a = resolveRgb("--accent", [124, 92, 255]);
        baseRgb = mixRgb(a, [60, 50, 110], 0.1).join(",");
        dotRgb = mixRgb(a, [255, 255, 255], 0.62).join(",");
      };
      const resize = () => {
        const r = canvas.getBoundingClientRect();
        const dpr = window.devicePixelRatio || 1;
        W = Math.max(1, Math.floor(r.width * dpr));
        H = Math.max(1, Math.floor(r.height * dpr));
        canvas.width = W;
        canvas.height = H;
        P = Math.max(3, Math.round(3 * dpr));
        S = Math.min(P - 1, Math.max(2, Math.round(2 * dpr)));
        const mx = Math.round(P * 1.2);
        const my = Math.round(P * 0.9);
        cols = Math.max(1, Math.floor((W - 2 * mx + (P - S)) / P));
        rows = Math.max(1, Math.floor((H - 2 * my + (P - S)) / P));
        offX = W - mx - (cols * P - (P - S));
        offY = Math.floor((H - (rows * P - (P - S))) / 2);
      };
      const wave = (pos: number, t: number) => Math.sin((pos + t * WAVE_SPEED) * WAVE_FREQ * Math.PI * 2);
      const draw = (now: number, animate: boolean) => {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, W, H);
        const t = animate ? (now - t0) / 1000 : 0;
        const grad = ctx.createLinearGradient(0, 0, W, 0);
        const stops = 28;
        for (let i = 0; i <= stops; i++) {
          const p = i / stops;
          const body = 0.62 * Math.pow(smoothstep(0.02, 1, p), 1.35);
          const flow = 1 + 0.26 * wave(p, t) * smoothstep(0.1, 0.6, p);
          grad.addColorStop(p, `rgba(${baseRgb},${Math.min(0.78, body * flow).toFixed(3)})`);
        }
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, W, H);

        const shift = animate ? t * WAVE_SPEED * cols : 0;
        const whole = Math.floor(shift);
        const frac = shift - whole;
        for (let c = 0; c < cols; c++) {
          const pos = c / Math.max(1, cols - 1);
          const density = smoothstep(0.2, 0.98, pos) * 1.04;
          const lum = 0.2 + 0.62 * Math.pow(pos, 1.15);
          const flow = 1 + 0.22 * wave(pos, t);
          const x = offX + c * P - Math.round(frac * P);
          const fc = c + whole;
          for (let r = 0; r < rows; r++) {
            const th = 0.84 * ((BAYER[r & 3][fc & 3] + 0.5) / 16) + 0.16 * hash2d(fc, r);
            if (density <= th) continue;
            const jitter = 0.9 + 0.1 * hash2d(fc + 53, r + 7);
            const a = Math.min(0.78, lum * flow * jitter);
            ctx.fillStyle = `rgba(${dotRgb},${a.toFixed(3)})`;
            ctx.fillRect(x, offY + r * P, S, S);
          }
        }
      };

      const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      const scale = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--motion-scale"));
      const animate = !reduced && !(Number.isFinite(scale) && scale <= 0);
      const loop = (now: number) => {
        raf = requestAnimationFrame(loop);
        if (now - last < 33) return;
        last = now;
        draw(now, true);
      };
      readColor();
      resize();
      if (animate) raf = requestAnimationFrame(loop);
      else draw(t0, false);

      ro = new ResizeObserver(() => { resize(); if (!animate) draw(t0, false); });
      ro.observe(canvas);
    });
    onBeforeUnmount(() => { cancelAnimationFrame(raf); ro?.disconnect(); });
    return () => h("canvas", { ref: canvasRef, class: ("pixel-flow " + props.className).trim(), "aria-hidden": "true" });
  },
});

export type StepSliderStep = { key: string; label: string; badge?: string };
const STEP_TH = 11;

/** 分档滑块（1:1 复刻旧版 StepSlider.tsx）：拖动过程仅触发 preview，松手/点击/键盘才触发一次 commit，避免途经档位多发请求。 */
export const StepSlider = defineComponent({
  name: "ComposerStepSlider",
  props: {
    steps: { type: Array as PropType<StepSliderStep[]>, required: true },
    index: { type: Number, required: true },
    disabled: { type: Boolean, default: false },
    showLabels: { type: Boolean, default: false },
    flowAtMax: { type: Boolean, default: true },
    ariaLabel: { type: String, default: undefined },
  },
  emits: {
    preview: (_i: number) => true,
    commit: (_i: number) => true,
  },
  setup(props, { emit }) {
    const rootRef = ref<HTMLElement>();
    const drag = ref<number | null>(null);
    const jump = ref(false);
    const tick = ref(0);
    let lastNear = props.index;
    let jumpTimer = 0;

    const max = computed(() => Math.max(0, props.steps.length - 1));
    const clamp = (v: number) => Math.max(0, Math.min(max.value, v));
    watch(() => props.index, v => { if (drag.value === null) lastNear = Math.round(clamp(v)); });
    onBeforeUnmount(() => { window.clearTimeout(jumpTimer); });

    function posFromX(clientX: number): number {
      const r = rootRef.value?.getBoundingClientRect();
      if (!r || props.steps.length <= 1) return 0;
      const frac = (clientX - r.left - STEP_TH) / Math.max(1, r.width - 2 * STEP_TH);
      return clamp(frac * max.value);
    }
    function notifyPreview(pos: number) {
      const near = Math.round(clamp(pos));
      if (near !== lastNear) {
        lastNear = near;
        tick.value++;
      }
      emit("preview", near);
    }
    function onPointerDown(e: PointerEvent) {
      if (props.disabled || e.button !== 0) return;
      e.stopPropagation();
      const target = e.currentTarget as HTMLElement | null;
      try { target?.setPointerCapture(e.pointerId); } catch { /* 部分合成事件不支持捕获 */ }
      const pos = posFromX(e.clientX);
      drag.value = pos;
      jump.value = true;
      window.clearTimeout(jumpTimer);
      jumpTimer = window.setTimeout(() => { jump.value = false; }, 160);
      notifyPreview(pos);
    }
    function onPointerMove(e: PointerEvent) {
      if (drag.value === null) return;
      const pos = posFromX(e.clientX);
      drag.value = pos;
      notifyPreview(pos);
    }
    function onPointerUp(e: PointerEvent) {
      if (drag.value === null) return;
      const i = Math.round(clamp(drag.value));
      drag.value = null;
      jump.value = false;
      window.clearTimeout(jumpTimer);
      const target = e.currentTarget as HTMLElement | null;
      try { if (target?.hasPointerCapture(e.pointerId)) target.releasePointerCapture(e.pointerId); } catch { /* 忽略 */ }
      lastNear = i;
      emit("preview", i);
      if (i !== props.index) emit("commit", i);
    }
    function onPointerCancel() {
      if (drag.value === null) return;
      drag.value = null;
      jump.value = false;
      window.clearTimeout(jumpTimer);
      lastNear = Math.round(clamp(props.index));
      emit("preview", lastNear);
    }
    function onKeyDown(e: KeyboardEvent) {
      if (props.disabled || e.isComposing || e.keyCode === 229) return;
      const cur = Math.round(clamp(props.index));
      let next = cur;
      if (e.key === "ArrowRight" || e.key === "ArrowUp" || e.key === "PageUp") next = cur + 1;
      else if (e.key === "ArrowLeft" || e.key === "ArrowDown" || e.key === "PageDown") next = cur - 1;
      else if (e.key === "Home") next = 0;
      else if (e.key === "End") next = max.value;
      else return;
      e.preventDefault();
      e.stopPropagation();
      const clamped = Math.round(clamp(next));
      if (clamped !== lastNear) {
        lastNear = clamped;
        tick.value++;
      }
      emit("preview", clamped);
      if (clamped !== props.index) emit("commit", clamped);
    }

    return () => {
      const n = props.steps.length;
      const shown = drag.value ?? clamp(props.index);
      const near = Math.round(shown);
      const frac = (i: number) => (n <= 1 ? 0.5 : i / max.value);
      const isMax = props.flowAtMax && n > 1 && near === max.value;

      return h("div", {
        class: [
          "ui-step",
          drag.value !== null && "is-dragging",
          jump.value && "is-jump",
          props.disabled && "is-disabled",
          isMax && "is-max",
        ],
        style: { "--th": STEP_TH + "px", "--pos": String(shown), "--n1": String(Math.max(1, max.value)) },
      }, [
        h("div", {
          ref: rootRef,
          class: "ui-step-slider",
          onPointerdown: onPointerDown,
          onPointermove: onPointerMove,
          onPointerup: onPointerUp,
          onPointercancel: onPointerCancel,
        }, [
          h("div", { class: "ui-step-track" }, [
            isMax && h(StepPixelFlow, { className: "ui-step-flow" }),
            h("span", { class: "ui-step-range" }),
            ...props.steps.map((s, i) => h("span", {
              key: s.key,
              class: ["ui-step-stop", i <= shown + 0.001 && "is-on", i === near && "is-near"],
              style: { "--p": String(frac(i)) },
              "aria-hidden": "true",
            })),
          ]),
          h("span", {
            class: "ui-step-thumb",
            role: "slider",
            tabindex: props.disabled ? -1 : 0,
            "aria-label": props.ariaLabel,
            "aria-orientation": "horizontal",
            "aria-valuemin": 0,
            "aria-valuemax": max.value,
            "aria-valuenow": Math.round(clamp(props.index)),
            "aria-valuetext": props.steps[near]?.label,
            "aria-disabled": props.disabled || undefined,
            onKeydown: onKeyDown,
          }, [
            h("span", { class: "ui-step-core", key: tick.value, "data-hit": tick.value > 0 ? "1" : "0" }),
          ]),
        ]),
        props.showLabels && h("div", { class: "ui-step-labels" }, props.steps.map((s, i) =>
          h("button", {
            key: s.key,
            type: "button",
            tabindex: -1,
            disabled: props.disabled,
            class: ["ui-step-tick", i === near && "is-active"],
            style: { "--p": String(frac(i)) },
            onClick: () => {
              if (props.disabled) return;
              if (i !== lastNear) { lastNear = i; tick.value++; }
              emit("preview", i);
              if (i !== props.index) emit("commit", i);
            },
          }, [s.label, s.badge != null && h("span", { class: "ui-step-badge" }, s.badge)]))),
      ]);
    };
  },
});
