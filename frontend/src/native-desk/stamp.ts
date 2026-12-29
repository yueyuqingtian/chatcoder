/** 首页「嗒嗒徽章」（1:1 复刻 BadgeHero.tsx + BadgeScenes.tsx，复用 DadaMascot.vue 与 badgeData.ts）。 */
import { h, computed, ref, Teleport, onBeforeUnmount, onMounted, nextTick, useId, watch, type VNodeChild } from "vue";
import { BADGES, todayBadgeIndex } from "../../../client/src/components/home/badgeData";
import { BadgeExamples, BadgeOptions, badgeCopy, badgeKey } from "../plugins/homeBadge";
import { minimalMotion, watchMotion } from "../core/motion";
import { drawerEscape } from "../core/drawerFocus";
import type { World } from "../core/appearance";
import DadaMascot from "../design/DadaMascot.vue";
import type { DadaMood } from "../design/dadaMood";
import { deskPage } from "./contract";
import { useSurface } from "./almanac";

const NOTE_MARGIN = 8;
const NOTE_GAP = 14;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

interface SceneDef {
  back: VNodeChild;
  mid: VNodeChild;
  front: VNodeChild;
  dada: { x: number; y: number; size: number; mood: DadaMood };
}

const sky = (id: string) => [
  h("defs", [
    h("linearGradient", { id, x1: 0, y1: 0, x2: 0, y2: 1 }, [
      h("stop", { offset: 0, style: { stopColor: "var(--bd-1)" } }),
      h("stop", { offset: 1, style: { stopColor: "var(--bd-2)" } }),
    ]),
  ]),
  h("rect", { width: 112, height: 112, fill: `url(#${id})` }),
];

const spark = (x: number, y: number, r = 2, o = 1) =>
  h("path", {
    d: `M${x} ${y - r}Q${x} ${y} ${x + r} ${y}Q${x} ${y} ${x} ${y + r}Q${x} ${y} ${x - r} ${y}Q${x} ${y} ${x} ${y - r}Z`,
    style: { fill: "var(--bd-6)" }, opacity: o,
  });

const pine = (x: number, y: number, s: number, c: string) =>
  h("g", { transform: `translate(${x} ${y}) scale(${s})`, style: { fill: `var(${c})` } }, [
    h("path", { d: "M0 -26l9 14h-5l8 12h-6l9 14H-15l9-14h-6l8-12h-5z" }),
    h("rect", { x: -1.6, y: 14, width: 3.2, height: 6, rx: 1 }),
  ]);

const blossom = (x: number, y: number, s = 1, o = 1) =>
  h("g", { transform: `translate(${x} ${y}) scale(${s})`, opacity: o }, [
    ...[0, 72, 144, 216, 288].map(a =>
      h("ellipse", { cx: 0, cy: -4.2, rx: 3.2, ry: 4.4, transform: `rotate(${a})`, style: { fill: "var(--bd-5)" } }),
    ),
    h("circle", { r: 1.6, style: { fill: "var(--bd-6)" } }),
  ]);

const svg = (children: VNodeChild[]) =>
  h("svg", { viewBox: "0 0 112 112", preserveAspectRatio: "xMidYMid slice", "aria-hidden": true }, children);

function makeScene(world: World, uid: string): SceneDef {
  const id = `bd-sky-${uid}`;
  switch (world) {
    case "forest":
      return {
        back: svg([...sky(id), h("circle", { cx: 82, cy: 26, r: 17, style: { fill: "var(--bd-6)" }, opacity: 0.25 }), h("circle", { cx: 82, cy: 26, r: 9, style: { fill: "var(--bd-6)" } })]),
        mid: svg([
          h("path", { d: "M0 78C18 62 34 66 52 74c18-12 40-12 60 2v36H0z", style: { fill: "var(--bd-3)" }, opacity: 0.7 }),
          pine(22, 66, 0.62, "--bd-3"), pine(92, 64, 0.7, "--bd-3"), pine(74, 72, 0.5, "--bd-3"),
          h("circle", { cx: 30, cy: 44, r: 1.3, style: { fill: "var(--bd-6)" }, class: "bd-fly" }),
          h("circle", { cx: 66, cy: 34, r: 1.1, style: { fill: "var(--bd-6)" }, class: "bd-fly" }),
          h("circle", { cx: 96, cy: 52, r: 1.2, style: { fill: "var(--bd-6)" }, class: "bd-fly" }),
        ]),
        front: svg([
          h("path", { d: "M-4 90C16 76 34 82 56 88c20-8 40-8 62 2V120H-4z", style: { fill: "var(--bd-4)" } }),
          pine(14, 80, 1.05, "--bd-4"), pine(100, 82, 0.95, "--bd-4"),
          h("path", { d: "M0 102c20-6 40-4 56 0 18-4 38-4 56 2v14H0z", style: { fill: "var(--bd-5)" }, opacity: 0.5 }),
        ]),
        dada: { x: 52, y: 54, size: 56, mood: "calm" },
      };
    case "campfire":
      return {
        back: svg([...sky(id), h("circle", { cx: 84, cy: 24, r: 9, style: { fill: "var(--bd-6)" }, opacity: 0.9 }), h("circle", { cx: 88, cy: 21, r: 8, style: { fill: "var(--bd-1)" } })]),
        mid: svg([spark(20, 22, 3), spark(44, 14, 2, 0.8), spark(64, 30, 2.4, 0.9), spark(100, 50, 2, 0.7), h("path", { d: "M0 82C20 70 36 74 54 80c20-10 40-8 58 0v32H0z", style: { fill: "var(--bd-3)" }, opacity: 0.8 })]),
        front: svg([
          h("path", { d: "M-4 96C20 88 44 90 64 94c18-4 36-4 56 0v26H-4z", style: { fill: "var(--bd-4)" } }),
          h("g", { class: "bd-flame", style: { transformOrigin: "82px 98px" } }, [
            h("path", { d: "M82 66c8 9 13 15 13 24a13 13 0 0 1-26 0c0-6 3-10 7-14 0 5 2 8 5 9-2-8 0-14 1-19z", style: { fill: "var(--bd-5)" } }),
            h("path", { d: "M82 78c5 6 8 10 8 15a8 8 0 0 1-16 0c0-4 2-7 5-10 0 3 1 5 3 6-1-4-1-7 0-11z", style: { fill: "var(--bd-6)" } }),
          ]),
          h("g", { "stroke-linecap": "round", "stroke-width": 5, style: { stroke: "var(--bd-4)" } }, [h("path", { d: "M68 102l28-6" }), h("path", { d: "M70 96l26 7" })]),
          h("path", { d: "M68 102l28-6M70 96l26 7", "stroke-linecap": "round", "stroke-width": 3.4, style: { stroke: "var(--bd-3)" }, fill: "none", opacity: 0.7 }),
        ]),
        dada: { x: 34, y: 60, size: 56, mood: "happy" },
      };
    case "breeze":
      return {
        back: svg([...sky(id), h("circle", { cx: 26, cy: 26, r: 11, style: { fill: "var(--bd-6)" }, opacity: 0.9 }), h("circle", { cx: 26, cy: 26, r: 19, style: { fill: "var(--bd-6)" }, opacity: 0.25 })]),
        mid: svg([
          h("g", { style: { fill: "var(--bd-3)" }, opacity: 0.85 }, [h("rect", { x: 52, y: 30, width: 46, height: 13, rx: 6.5 }), h("rect", { x: 64, y: 22, width: 26, height: 14, rx: 7 })]),
          h("path", { d: "M72 62l24-10-7 18-6-6-6 4z", style: { fill: "var(--bd-5)" } }),
          h("path", { d: "M83 64l6-12", stroke: "#fff", "stroke-width": 1.2, opacity: 0.6 }),
        ]),
        front: svg([
          h("g", { style: { fill: "var(--bd-4)" } }, [
            h("rect", { x: -6, y: 78, width: 124, height: 40, rx: 14 }),
            h("circle", { cx: 20, cy: 82, r: 16 }), h("circle", { cx: 46, cy: 76, r: 14 }), h("circle", { cx: 92, cy: 80, r: 16 }),
          ]),
          h("path", { d: "M-6 100c24-6 48-4 62 2 20-6 40-6 62 0v18H-6z", style: { fill: "var(--bd-3)" }, opacity: 0.35 }),
        ]),
        dada: { x: 54, y: 54, size: 58, mood: "calm" },
      };
    case "tide":
      return {
        back: svg([
          ...sky(id), h("circle", { cx: 82, cy: 34, r: 12, style: { fill: "var(--bd-6)" } }),
          h("g", { style: { fill: "var(--bd-6)" }, opacity: 0.4 }, [h("rect", { x: 70, y: 52, width: 24, height: 2.4, rx: 1.2 }), h("rect", { x: 74, y: 58, width: 16, height: 2.4, rx: 1.2 })]),
        ]),
        mid: svg([
          h("path", { d: "M-4 72c14-8 28-8 42 0s28 8 42 0 24-6 36 0V120H-4z", style: { fill: "var(--bd-3)" }, opacity: 0.8 }),
          h("circle", { cx: 18, cy: 40, r: 2, fill: "none", "stroke-width": 1.4, style: { stroke: "var(--bd-6)" } }),
          h("circle", { cx: 26, cy: 30, r: 1.4, fill: "none", "stroke-width": 1.2, style: { stroke: "var(--bd-6)" } }),
        ]),
        front: svg([
          h("g", { class: "bd-wave" }, [
            h("path", { d: "M-20 84c14-9 28-9 42 0s28 9 42 0 28-9 42 0 28 9 42 0V124H-20z", style: { fill: "var(--bd-4)" } }),
            h("path", { d: "M-20 84c14-9 28-9 42 0s28 9 42 0 28-9 42 0 28 9 42 0", fill: "none", "stroke-width": 2, "stroke-linecap": "round", style: { stroke: "var(--bd-6)" }, opacity: 0.7 }),
          ]),
        ]),
        dada: { x: 50, y: 56, size: 56, mood: "happy" },
      };
    case "sakura":
      return {
        back: svg([...sky(id), h("circle", { cx: 30, cy: 78, r: 34, style: { fill: "var(--bd-6)" }, opacity: 0.35 })]),
        mid: svg([
          h("g", { fill: "none", "stroke-linecap": "round", "stroke-width": 3, style: { stroke: "var(--bd-4)" } }, [h("path", { d: "M116 8C92 12 74 18 58 30" }), h("path", { d: "M84 14C84 22 82 28 76 34", "stroke-width": 2 })]),
          blossom(96, 12, 1.1), blossom(78, 20, 0.9), blossom(64, 28, 1.15), blossom(84, 34, 0.8, 0.9),
          h("g", { style: { fill: "var(--bd-5)" }, opacity: 0.85 }, [
            h("ellipse", { cx: 30, cy: 38, rx: 3, ry: 1.8, transform: "rotate(30 30 38)", class: "bd-petal" }),
            h("ellipse", { cx: 46, cy: 58, rx: 2.6, ry: 1.6, transform: "rotate(-20 46 58)", class: "bd-petal" }),
            h("ellipse", { cx: 94, cy: 62, rx: 3, ry: 1.8, transform: "rotate(50 94 62)", class: "bd-petal" }),
            h("ellipse", { cx: 18, cy: 68, rx: 2.4, ry: 1.5, transform: "rotate(10 18 68)", class: "bd-petal" }),
          ]),
        ]),
        front: svg([
          h("path", { d: "M-4 92C18 82 40 86 58 92c18-6 38-8 62 0v28H-4z", style: { fill: "var(--bd-3)" } }),
          h("path", { d: "M-4 100c22-6 44-4 62 0 20-4 38-4 58 2v18H-4z", style: { fill: "var(--bd-5)" }, opacity: 0.35 }),
          h("g", { style: { fill: "var(--bd-6)" }, opacity: 0.9 }, [h("ellipse", { cx: 24, cy: 98, rx: 3, ry: 1.7 }), h("ellipse", { cx: 86, cy: 100, rx: 3.2, ry: 1.8, transform: "rotate(-18 86 100)" })]),
        ]),
        dada: { x: 48, y: 56, size: 56, mood: "calm" },
      };
    default:
      return {
        back: svg([...sky(id), h("circle", { cx: 84, cy: 30, r: 26, style: { fill: "var(--bd-3)" }, opacity: 0.35 }), h("circle", { cx: 84, cy: 30, r: 13, style: { fill: "var(--bd-3)" }, opacity: 0.4 })]),
        mid: svg([
          h("g", { fill: "none", "stroke-width": 2.4, "stroke-linecap": "round", "stroke-linejoin": "round", style: { stroke: "var(--bd-3)" }, opacity: 0.85 }, [
            h("path", { d: "M14 26l-6 5 6 5M24 26l6 5-6 5" }),
            h("path", { d: "M90 14l-3 12" }),
          ]),
          spark(96, 50, 3), spark(20, 52, 2, 0.7),
        ]),
        front: svg([
          h("rect", { x: 9, y: 66, width: 94, height: 60, rx: 10, style: { fill: "var(--bd-4)" } }),
          h("circle", { cx: 19, cy: 74, r: 2, style: { fill: "var(--bd-5)" } }),
          h("circle", { cx: 26, cy: 74, r: 2, style: { fill: "var(--bd-6)" } }),
          h("circle", { cx: 33, cy: 74, r: 2, style: { fill: "var(--bd-3)" } }),
          h("g", { "stroke-width": 3, "stroke-linecap": "round", fill: "none" }, [
            h("path", { d: "M19 86h20", style: { stroke: "var(--bd-5)" } }),
            h("path", { d: "M44 86h26", style: { stroke: "var(--bd-3)" } }),
            h("path", { d: "M27 95h30", style: { stroke: "var(--bd-3)" } }),
            h("path", { d: "M62 95h14", style: { stroke: "var(--bd-6)" } }),
            h("path", { d: "M19 104h12", style: { stroke: "var(--bd-3)" } }),
          ]),
          h("rect", { x: 36, y: 101.2, width: 2.4, height: 6, rx: 1.2, class: "bd-caret", style: { fill: "var(--bd-6)" } }),
        ]),
        dada: { x: 50, y: 46, size: 58, mood: "calm" },
      };
  }
}

export const NativeStamp = deskPage("NativeStamp", s => {
  const surface = useSurface();
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const index = ref(todayBadgeIndex());
  const target = ref(index.value);
  const minimal = ref(minimalMotion());
  const hover = ref(false), kbd = ref(false), dismissed = ref(false), room = ref(false);
  const phase = ref<"idle" | "out" | "in">("idle");
  const wrap = ref<HTMLElement>(), badge = ref<HTMLButtonElement>(), note = ref<HTMLElement>();
  const cards = computed(() => badgeCopy(BADGES, s.language === "en"));
  const scene = computed(() => makeScene(surface.value.world, uid));
  const open = computed(() => !dismissed.value && (hover.value || kbd.value) && room.value);
  const ringId = `bd-ring-${uid}`;

  // plan-co25-1 仅悬停时键盘焦点可能留在页面上。先关闭浮签，避免同一次 Esc 退出协作。
  watch(open, (visible, _, cleanup) => {
    if (!visible || s.route !== "collaboration") return;
    const dismiss = (e: KeyboardEvent) => {
      if (!open.value || !drawerEscape(e) || e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
      e.preventDefault();
      dismissed.value = true;
    };
    document.addEventListener("keydown", dismiss);
    cleanup(() => document.removeEventListener("keydown", dismiss));
  });

  // 弹簧跟手（K=0.09, D=0.82，静止即停，直接写 CSS 变量到 wrap 和 note）
  let sx = 0, sy = 0, vx = 0, vy = 0, tx = 0, ty = 0, raf = 0, last = 0;
  let outTimer = 0, inTimer = 0;
  let ro: ResizeObserver | undefined;

  function writeVars() {
    for (const el of [wrap.value, note.value]) {
      if (!el) continue;
      el.style.setProperty("--nx", sx.toFixed(4));
      el.style.setProperty("--ny", sy.toFixed(4));
    }
  }
  function tick(now: number) {
    const dt = Math.min(2.5, Math.max(0.2, (now - (last || now - 16.7)) / 16.7));
    last = now;
    const K = 0.09, D = 0.82;
    vx = (vx + (tx - sx) * K * dt) * Math.pow(D, dt);
    vy = (vy + (ty - sy) * K * dt) * Math.pow(D, dt);
    sx += vx * dt;
    sy += vy * dt;
    writeVars();
    if (Math.abs(vx) < 0.0006 && Math.abs(vy) < 0.0006 && Math.abs(tx - sx) < 0.0006 && Math.abs(ty - sy) < 0.0006) {
      raf = 0; last = 0; sx = tx; sy = ty; writeVars(); return;
    }
    raf = requestAnimationFrame(tick);
  }
  function kick() { if (!raf) raf = requestAnimationFrame(tick); }

  function cancelFlip() {
    clearTimeout(outTimer); clearTimeout(inTimer);
    outTimer = inTimer = 0;
  }

  function measureRoom() {
    const w = wrap.value, n = note.value;
    const hero = w?.closest(".es-hero");
    if (!w || !n || !hero) return;
    const r = w.getBoundingClientRect(), bounds = hero.getBoundingClientRect();
    const need = n.offsetHeight + NOTE_GAP + NOTE_MARGIN;
    // plan-co25-1 低窗或展开成员后，协作页允许浮签避开顶部，给切换圆点留出空间。
    room.value = r.top - bounds.top >= need ||
      (hero.hasAttribute("data-note-flip") && bounds.bottom - r.bottom >= need + 24);
  }
  function placeNote() {
    const n = note.value, b = badge.value;
    if (!n || !b) return;
    const host = b.closest(".es-hero") as HTMLElement | null;
    const bounds = host ? host.getBoundingClientRect() : new DOMRect(0, 0, document.documentElement.clientWidth, document.documentElement.clientHeight);
    const r = b.getBoundingClientRect();
    n.style.left = `${clamp(r.left + r.width / 2 - n.offsetWidth / 2, bounds.left + NOTE_MARGIN, bounds.right - NOTE_MARGIN - n.offsetWidth)}px`;
    const above = r.top - NOTE_GAP - n.offsetHeight;
    const top = host?.hasAttribute("data-note-flip") && above < bounds.top + NOTE_MARGIN ? r.bottom + NOTE_GAP + 24 : above;
    n.style.top = `${clamp(top, bounds.top + NOTE_MARGIN, Math.max(bounds.top + NOTE_MARGIN, bounds.bottom - NOTE_MARGIN - n.offsetHeight))}px`;
  }

  function choose(next: number) {
    if (next === target.value) return;
    target.value = next;
    if (minimal.value) {
      cancelFlip(); index.value = next; phase.value = "idle";
      return;
    }
    cancelFlip();
    phase.value = "out";
    outTimer = window.setTimeout(() => {
      index.value = target.value;
      phase.value = "in";
      inTimer = window.setTimeout(() => { phase.value = "idle"; }, 340);
    }, 150);
  }

  function onMove(e: PointerEvent) {
    if (minimal.value || e.pointerType === "touch" || e.buttons !== 0) return;
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    if (!r.width || !r.height) return;
    tx = clamp((e.clientX - (r.left + r.width / 2)) / (r.width / 2), -1, 1);
    ty = clamp((e.clientY - (r.top + r.height / 2)) / (r.height / 2), -1, 1);
    kick();
  }
  function onLeave() {
    tx = 0; ty = 0;
    if (!minimal.value) kick();
  }
  function onKey(e: KeyboardEvent) {
    if (e.isComposing || e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
    if (e.key === "Escape" && open.value) { e.preventDefault(); e.stopPropagation(); dismissed.value = true; return; }
    const next = badgeKey(e.key, target.value, cards.value.length);
    if (next < 0) return;
    e.preventDefault();
    choose(next);
    if (e.target instanceof Element && e.target.closest(".es-dot")) {
      const root = e.currentTarget as HTMLElement;
      void nextTick(() => root.querySelectorAll<HTMLButtonElement>(".es-dot")[next]?.focus({ preventScroll: true }));
    }
  }

  const unbind = watchMotion(v => {
    minimal.value = v;
    if (v) {
      cancelAnimationFrame(raf); raf = 0; last = 0;
      sx = sy = vx = vy = tx = ty = 0;
      writeVars(); cancelFlip(); index.value = target.value; phase.value = "idle";
    }
  });

  onMounted(() => {
    measureRoom();
    const hero = wrap.value?.closest(".es-hero") as HTMLElement | null;
    const inner = wrap.value?.closest(".es-hero-inner") as HTMLElement | null;
    if (hero && typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => { measureRoom(); if (open.value) placeNote(); });
      ro.observe(hero);
      if (inner) ro.observe(inner);
      if (note.value) ro.observe(note.value);
      hero.addEventListener("scroll", measureRoom, { passive: true });
    }
  });

  const onRelocate = () => { measureRoom(); if (open.value) placeNote(); };
  window.addEventListener("resize", onRelocate);
  document.addEventListener("scroll", onRelocate, true);

  onBeforeUnmount(() => {
    unbind(); cancelFlip(); cancelAnimationFrame(raf);
    ro?.disconnect();
    const hero = wrap.value?.closest(".es-hero") as HTMLElement | null;
    hero?.removeEventListener("scroll", measureRoom);
    window.removeEventListener("resize", onRelocate);
    document.removeEventListener("scroll", onRelocate, true);
  });

  return () => {
    const i = index.value;
    const card = cards.value[i];
    const en = s.language === "en";
    const sc = scene.value;
    const opts = { en, index: target.value, cards: cards.value };

    return h("div", {
      ref: wrap, class: "es-badge-wrap",
      "data-minimal": String(minimal.value), "data-world": surface.value.world, "data-phase": phase.value,
      onKeydown: onKey,
      onFocusin: (e: FocusEvent) => { if ((e.target as Element)?.matches(":focus-visible")) { dismissed.value = false; kbd.value = true; void nextTick(() => { measureRoom(); placeNote(); }); } },
      onFocusout: (e: FocusEvent) => { if (!(e.currentTarget as Element).contains(e.relatedTarget as Node | null)) kbd.value = false; },
      onPointerenter: (e: PointerEvent) => { if (e.pointerType !== "touch") { dismissed.value = false; hover.value = true; void nextTick(() => { measureRoom(); placeNote(); }); } },
      onPointerleave: () => { hover.value = false; },
    }, [
      h(Teleport, { to: "body" }, [
        h("div", { ref: note, class: "es-note", role: "note", "data-open": String(open.value), "aria-hidden": String(!open.value) }, [
          h(BadgeExamples, { ...opts, index: i }),
        ]),
      ]),
      h("button", {
        ref: badge, class: "es-badge", type: "button",
        "aria-label": (en ? "Dada badge: " : "嗒嗒徽章：") + card.title,
        "aria-description": (en ? "Try: " : "试试说：") + card.ask,
        onClick: () => choose((target.value + 1) % cards.value.length),
        onPointermove: onMove,
        onPointerleave: onLeave,
      }, [
        h("span", { class: "es-badge-tilt" }, [
          h("span", { class: "es-badge-flip" }, [
            h("span", { class: "es-badge-plaque" }, [
              h("span", { class: "es-badge-tile", "aria-hidden": true }, [
                h("span", { class: "bd-layer", style: { "--d": -2 } }, [sc.back]),
                h("span", { class: "bd-layer", style: { "--d": 1 } }, [sc.mid]),
                h("span", {
                  class: "bd-dada",
                  style: {
                    "--d": 3,
                    left: `${sc.dada.x}%`, top: `${sc.dada.y}%`,
                    width: `${sc.dada.size}%`,
                  },
                }, [
                  h(DadaMascot, { variant: "rich", mood: sc.dada.mood, size: Math.round(sc.dada.size * 1.12), style: { width: "100%", height: "auto" }, blink: true }),
                ]),
                h("span", { class: "bd-layer", style: { "--d": 6 } }, [sc.front]),
              ]),
              h("span", { class: "es-badge-info" }, [
                h("span", { class: "eb-no" }, [`No.${String(i + 1).padStart(2, "0")}`, h("i", `/${String(cards.value.length).padStart(2, "0")}`)]),
                h("span", { class: "eb-char" }, card.char),
                h("span", { class: "eb-cap" }, card.caption),
              ]),
              h("span", { class: "es-badge-sheen" }),
            ]),
          ]),
          h("span", { class: "es-badge-seal", "aria-hidden": true }, [
            h("svg", { viewBox: "0 0 80 80", width: "100%", height: "100%" }, [
              h("defs", [h("path", { id: ringId, d: "M40 40m-28 0a28 28 0 1 1 56 0a28 28 0 1 1-56 0" })]),
              h("circle", { cx: 40, cy: 40, r: 38.5, class: "bd-seal-face" }),
              h("circle", { cx: 40, cy: 40, r: 36, fill: "none", class: "bd-seal-rim", "stroke-width": 1 }),
              h("circle", { cx: 40, cy: 40, r: 21.5, fill: "none", class: "bd-seal-rim", "stroke-width": 1, opacity: 0.6 }),
              h("text", { class: "bd-seal-text", "font-size": 6.6, "letter-spacing": 0.6 }, [
                h("textPath", { href: `#${ringId}`, textLength: 170, lengthAdjust: "spacing" }, "CHATCODER · 聊着聊着，代码就写好了 ·"),
              ]),
            ]),
            h("span", { class: "es-badge-seal-dada" }, [
              h(DadaMascot, { variant: "icon", size: 30, blink: false }),
            ]),
          ]),
        ]),
      ]),
      h(BadgeOptions, { ...opts, choose }),
    ]);
  };
});
