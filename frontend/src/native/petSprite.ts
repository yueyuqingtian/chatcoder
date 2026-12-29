/**
 * plan-pet-realtime-1：桌宠精灵动画控制器。
 *
 * 优化：
 *  ① 使用 img.decode() 确保位图解码后再绘制，避免首帧闪烁；
 *  ② 移除每次鼠标移动时的 getImageData 同步 GPU 回读，交由外层宠物矩形+容差判定命中（避免肢体边缘穿透与掉帧）；
 *  ③ 窗口不可见（document.hidden）时停画不推进（省电），恢复后按真实间隔继续；
 *  ④ DPR 与显示尺寸动态对齐，去掉 willReadFrequently 保留硬件加速。
 */
import { onBeforeUnmount, ref, watch, type Ref } from "vue";
import type { PetInfo } from "../../../client/src/pet/petApi";
import {
  STATE_ROWS,
  STATE_FRAMES,
  FRAME_W,
  FRAME_H,
  ONESHOT_STATES,
  detectFrameCounts,
  FRAME_MS,
  type PetState,
} from "../../../client/src/pet/petAnim";

export function useSprite(state: Ref<PetState>, canvas: Ref<HTMLCanvasElement | null>) {
  const failed = ref(false);
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  let image: HTMLImageElement | undefined;
  let loadGen = 0;
  let counts = STATE_FRAMES;
  let frame = 0;
  let raf = 0;
  let lastTs = 0;
  let accMs = 0;

  function stopLoop() {
    if (raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
    lastTs = 0;
    accMs = 0;
  }

  function renderFrame() {
    const el = canvas.value;
    if (!el) return;
    const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
    const targetW = Math.round(FRAME_W * dpr);
    const targetH = Math.round(FRAME_H * dpr);
    if (el.width !== targetW || el.height !== targetH) {
      el.width = targetW;
      el.height = targetH;
    }
    const ctx = el.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, FRAME_W, FRAME_H);
    if (!image?.naturalWidth || failed.value) return;
    const cur = state.value;
    const index = STATE_ROWS.indexOf(cur);
    const row = index < 0 || image.naturalHeight < (index + 1) * FRAME_H ? 0 : index;
    const max = Math.max(1, Math.min(counts[cur], Math.floor(image.naturalWidth / FRAME_W)));
    const clamped = ONESHOT_STATES.has(cur) ? Math.min(frame, max - 1) : frame % max;
    ctx.drawImage(image, clamped * FRAME_W, row * FRAME_H, FRAME_W, FRAME_H, 0, 0, FRAME_W, FRAME_H);
  }

  function step(ts: number) {
    if (!image?.naturalWidth || failed.value) { stopLoop(); return; }
    if (document.hidden) {
      lastTs = 0;
      raf = requestAnimationFrame(step);
      return;
    }
    const cur = state.value;
    const max = Math.max(1, Math.min(counts[cur], Math.floor(image.naturalWidth / FRAME_W)));
    const dt = lastTs ? Math.min(120, Math.max(0, ts - lastTs)) : 0;
    lastTs = ts;
    const interval = FRAME_MS[cur] * (motion.matches ? 1.6 : 1);
    accMs += dt;
    if (accMs >= interval) {
      accMs %= interval;
      if (ONESHOT_STATES.has(cur)) {
        if (frame < max - 1) frame++;
      } else {
        frame = (frame + 1) % max;
      }
      renderFrame();
    }
    if (ONESHOT_STATES.has(cur) && frame >= max - 1) {
      stopLoop();
      return;
    }
    raf = requestAnimationFrame(step);
  }

  function reset() {
    stopLoop();
    frame = 0;
    renderFrame();
    if (image?.naturalWidth && !failed.value) {
      raf = requestAnimationFrame(step);
    }
  }

  function load(p: PetInfo | null) {
    loadGen++;
    const gen = loadGen;
    if (image) image.onload = image.onerror = null;
    failed.value = !p?.spriteDataUrl;
    image = undefined;
    reset();
    if (!p?.spriteDataUrl || !/^data:image\/(?:png|webp);base64,/i.test(p.spriteDataUrl)) {
      failed.value = true;
      return;
    }
    const img = new Image();
    const finalize = () => {
      if (gen !== loadGen) return;
      if (img.naturalWidth < FRAME_W || img.naturalHeight < FRAME_H) {
        failed.value = true;
        return;
      }
      image = img;
      counts = detectFrameCounts(img, p.rows);
      failed.value = false;
      reset();
    };
    img.onload = () => {
      if (gen !== loadGen) return;
      if (typeof img.decode === "function") img.decode().then(finalize, finalize);
      else finalize();
    };
    img.onerror = () => {
      if (gen === loadGen) failed.value = true;
    };
    img.src = p.spriteDataUrl;
  }

  watch([state, canvas], reset, { flush: "post" });
  motion.addEventListener("change", reset);
  onBeforeUnmount(() => {
    loadGen++;
    if (image) image.onload = image.onerror = null;
    image = undefined;
    stopLoop();
    motion.removeEventListener("change", reset);
  });
  return { failed, load };
}
