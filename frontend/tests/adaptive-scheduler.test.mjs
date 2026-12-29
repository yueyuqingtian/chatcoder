import { loadPureTS } from "./load-pure-ts.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";

const { frameBudget } = await loadPureTS("core-plugins/scheduler.ts");
const { createMotionController, createLayoutBatcher } = await loadPureTS("core-plugins/motion.ts");

function createFakeRaf() {
  let nextId = 1;
  const callbacks = new Map();
  const cancelled = [];
  const schedule = fn => {
    const id = nextId++;
    callbacks.set(id, fn);
    return id;
  };
  const cancel = id => {
    cancelled.push(id);
    callbacks.delete(id);
  };
  const flushNext = at => {
    const first = callbacks.entries().next();
    if (first.done) return false;
    const [id, fn] = first.value;
    callbacks.delete(id);
    fn(at);
    return true;
  };
  return { schedule, cancel, flushNext, pending: () => callbacks.size, cancelled };
}

test("EMA 探测 60Hz 与 120Hz/8.3ms，120Hz 预算硬钳位 <= 3.5ms", () => {
  let now = 0;
  const raf = createFakeRaf();
  const engine = frameBudget(raf.schedule, raf.cancel, () => now, {
    unfreezeSettleFrames: 0,
  });

  // 喂入 60Hz 帧序列，确认周期稳定在 ~16.67ms 且预算 <= 6ms。
  for (let i = 1; i <= 12; i++) {
    engine.enqueue(Symbol(), 1, () => {});
    now = i * 16.67;
    assert.equal(raf.flushNext(now), true);
  }
  const s60 = engine.stats();
  assert.equal(s60.targetHz, 60);
  assert.ok(Math.abs(s60.period - 16.67) < 0.2, `期望接近 16.67ms，实际 ${s60.period}`);
  assert.ok(s60.budget <= 6 && s60.budget >= 1, `60Hz 预算越界: ${s60.budget}`);

  // 切换为 120Hz（8.33ms）帧序列，确认 EMA 收敛并严格钳位 JS 预算 <= 3.5ms。
  let t = now;
  for (let i = 1; i <= 35; i++) {
    engine.enqueue(Symbol(), 1, () => {});
    t += 8.333;
    now = t;
    assert.equal(raf.flushNext(now), true);
  }
  const s120 = engine.stats();
  assert.equal(s120.targetHz, 120);
  assert.ok(s120.period < 8.6, `期望收敛到 120Hz 附近，实际 ${s120.period}`);
  assert.ok(s120.budget <= 3.5, `120Hz 预算必须 <= 3.5ms，实际 ${s120.budget}`);
  assert.ok(s120.refreshHz >= 115 && s120.refreshHz <= 125);

  // 切入 144Hz（6.944ms），预算继续收紧且不低于下限 1ms。
  for (let i = 1; i <= 35; i++) {
    engine.enqueue(Symbol(), 1, () => {});
    t += 6.944;
    now = t;
    assert.equal(raf.flushNext(now), true);
  }
  const s144 = engine.stats();
  assert.equal(s144.targetHz, 144);
  assert.ok(s144.budget < 3.5 && s144.budget >= 1, `144Hz 预算异常: ${s144.budget}`);

  engine.dispose();
});

test("P0 即时直通不入队，并按 P1 -> P2 -> P3 与同级 FIFO 严格执行", () => {
  let now = 0;
  const raf = createFakeRaf();
  const engine = frameBudget(raf.schedule, raf.cancel, () => now, {
    initialPeriodMs: 16.67,
  });

  const order = [];
  const shared = Symbol("shared");
  engine.enqueue(shared, 2, () => order.push("stale-p2"));
  engine.enqueue(Symbol(), 3, () => order.push("p3-a"));
  engine.enqueue(Symbol(), 2, () => order.push("p2-a"));
  engine.enqueue(Symbol(), 1, () => order.push("p1-a"));
  engine.enqueue(Symbol(), 1, () => order.push("p1-b"));
  engine.enqueue(Symbol(), 3, () => order.push("p3-b"));

  // P0 同 id 直通：立即同步执行并清理残留的 stale-p2。
  engine.enqueue(shared, 0, () => order.push("p0-direct"));
  assert.deepEqual(order, ["p0-direct"]);
  assert.equal(engine.stats().p0Count, 1);

  now = 16;
  raf.flushNext(now);
  assert.deepEqual(order, ["p0-direct", "p1-a", "p1-b", "p2-a", "p3-a", "p3-b"]);
  assert.equal(engine.stats().pending, 0);
  assert.equal(engine.stats().executed, 6);

  engine.dispose();
});

test("交互冻结延后 P2/P3，解冻后经 1 帧稳定再按预算回补", () => {
  let now = 0;
  const raf = createFakeRaf();
  const engine = frameBudget(raf.schedule, raf.cancel, () => now, {
    unfreezeSettleFrames: 1,
    initialPeriodMs: 8.333,
  });

  const order = [];
  engine.interact(true);
  engine.enqueue(Symbol(), 3, () => order.push("p3"));
  engine.enqueue(Symbol(), 2, () => order.push("p2"));
  engine.enqueue(Symbol(), 1, () => order.push("p1"));

  now = 8.333;
  raf.flushNext(now);
  assert.deepEqual(order, ["p1"]);
  assert.equal(engine.stats().pending, 2);

  // 松手解冻：第 1 帧为 settle 帧，仍先不执行非关键任务；第 2 帧回补 P2 -> P3。
  engine.interact(false);
  now += 8.333;
  raf.flushNext(now);
  assert.deepEqual(order, ["p1"]);
  assert.equal(engine.stats().pending, 2);

  now += 8.333;
  raf.flushNext(now);
  assert.deepEqual(order, ["p1", "p2", "p3"]);
  assert.equal(engine.stats().pending, 0);

  engine.dispose();
});

test("饥饿保护：长期冻结下超时 P2/P3 强制放行，且单帧放行数受限", () => {
  let now = 0;
  const raf = createFakeRaf();
  const engine = frameBudget(raf.schedule, raf.cancel, () => now, {
    starveMs: 1000,
    maxStarvedPerFrame: 2,
    initialPeriodMs: 8.333,
  });

  const ran = [];
  engine.interact(true);
  for (let i = 0; i < 4; i++) {
    engine.enqueue(Symbol(), 3, () => {
      ran.push(i);
      now += 2; // 模拟每条任务耗时 2ms，超出预算后受 maxStarvedPerFrame=2 限制。
    });
  }

  now = 500;
  raf.flushNext(now);
  assert.deepEqual(ran, []);

  now = 1050;
  raf.flushNext(now);
  assert.equal(ran.length, 2);
  assert.equal(engine.stats().starvedFlushes, 2);
  assert.equal(engine.stats().pending, 2);

  now += 8.333;
  raf.flushNext(now);
  assert.equal(ran.length, 4);
  assert.equal(engine.stats().starvedFlushes, 4);

  engine.dispose();
});

test("连续 3 帧超预算自动降级，达标 5 帧后恢复", () => {
  let now = 0;
  const raf = createFakeRaf();
  const engine = frameBudget(raf.schedule, raf.cancel, () => now, {
    initialPeriodMs: 8.333,
    degradeAfterFrames: 3,
    recoverAfterFrames: 5,
    starveMs: 5000,
  });

  const ran = [];
  for (let i = 0; i < 3; i++) {
    engine.enqueue(Symbol(), 1, () => {
      now += 5; // 超过 120Hz 预算 3.5ms。
    });
    now += 8.333;
    raf.flushNext(now);
  }
  assert.equal(engine.stats().degraded, true);
  assert.equal(engine.pressure(), true);

  engine.enqueue(Symbol(), 2, () => ran.push("deferred-p2"));
  now += 8.333;
  raf.flushNext(now);
  assert.deepEqual(ran, []);

  // 连续再跑 4 帧轻任务（连同上一帧共 5 帧达标），自动解除降级。
  for (let i = 0; i < 4; i++) {
    engine.enqueue(Symbol(), 1, () => {});
    now += 8.333;
    raf.flushNext(now);
  }
  assert.equal(engine.stats().degraded, false);

  now += 8.333;
  raf.flushNext(now);
  assert.deepEqual(ran, ["deferred-p2"]);

  engine.dispose();
});

test("Motion 控制器支持 onWindowMotion、多源租约并发、拖拽 rAF 合批与清理", () => {
  const interactLog = [];
  let motionCb;
  let unsubCount = 0;
  const timers = [];
  const raf = createFakeRaf();
  const root = { dataset: {} };

  const controller = createMotionController({
    onInteract: v => interactLog.push(v),
    rootElement: root,
    setTimer: fn => {
      const id = timers.length + 1;
      timers.push({ id, fn, cleared: false });
      return id;
    },
    clearTimer: id => {
      const item = timers.find(t => t.id === id);
      if (item) item.cleared = true;
    },
    requestFrame: raf.schedule,
    cancelFrame: raf.cancel,
  });

  const detachWindow = controller.attachWindowMotion({
    onWindowMotion: cb => {
      motionCb = cb;
      return () => { unsubCount += 1; };
    },
  });

  // 窗口运动与拖拽叠加：单一来源结束不应提前解冻。
  motionCb({ active: true });
  assert.equal(controller.isActive(), true);
  assert.equal(root.dataset.interactionMotion, "true");

  const endDrag = controller.beginDrag("split");
  motionCb({ active: false });
  assert.equal(controller.isActive(), true);
  assert.deepEqual(controller.sources(), ["drag:split"]);

  endDrag();
  endDrag(); // 幂等重复释放。
  assert.equal(controller.isActive(), false);
  assert.equal(root.dataset.interactionMotion, undefined);
  assert.deepEqual(interactLog, [true, false]);

  // 模拟指针拖拽：多次 move 只合批触发 1 次 rAF 帧回调。
  const makeTarget = () => {
    const map = new Map();
    return {
      addEventListener(type, fn) {
        if (!map.has(type)) map.set(type, new Set());
        map.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        map.get(type)?.delete(fn);
      },
      emit(type, ev) {
        for (const fn of [...(map.get(type) ?? [])]) fn(ev);
      },
      count(type) {
        return map.get(type)?.size ?? 0;
      },
    };
  };
  const handle = makeTarget();
  const win = makeTarget();
  const frames = [];
  const ended = [];
  const detachDrag = controller.attachPointerDrag(handle, {
    tag: "left",
    onFrame: d => frames.push(d.dx),
    onEnd: (d, committed) => ended.push({ dx: d.dx, committed }),
  }, win);

  handle.emit("pointerdown", { clientX: 100, clientY: 10, pointerId: 1 });
  assert.equal(controller.isActive(), true);
  win.emit("pointermove", { clientX: 110, clientY: 10, pointerId: 1 });
  win.emit("pointermove", { clientX: 125, clientY: 10, pointerId: 1 });
  assert.equal(raf.pending(), 1);
  raf.flushNext(16);
  assert.deepEqual(frames, [25]);
  win.emit("pointerup", { clientX: 130, clientY: 10, pointerId: 1 });
  assert.equal(controller.isActive(), false);
  assert.deepEqual(ended, [{ dx: 30, committed: true }]);
  assert.equal(win.count("pointermove"), 0);

  // 脉冲滚动与 dispose 全链路清理。
  controller.pulseScroll(120);
  assert.equal(controller.isActive(), true);
  controller.dispose();
  assert.equal(unsubCount, 1);
  assert.equal(controller.isActive(), false);
  assert.equal(timers[0].cleared, true);
  detachWindow();
  detachDrag();
});

test("LayoutBatcher 严格先读后写、避免 ResizeObserver 回环并在冻结期暂存", () => {
  const raf = createFakeRaf();
  let frozen = false;
  let roCallback;
  let disconnected = false;
  class FakeResizeObserver {
    constructor(cb) { roCallback = cb; }
    observe() {}
    unobserve() {}
    disconnect() { disconnected = true; }
  }

  const batcher = createLayoutBatcher({
    requestFrame: raf.schedule,
    cancelFrame: raf.cancel,
    isFrozen: () => frozen,
    ResizeObserverCtor: FakeResizeObserver,
  });

  const log = [];
  const stopResize = batcher.observeResize({ id: "row" }, entry => {
    log.push(`ro-read:${entry.contentRect.height}`);
    batcher.write(Symbol("nested-write"), () => log.push("nested-write"));
  });

  batcher.write(Symbol("w1"), () => {
    log.push("write-1");
    batcher.read(Symbol("nested-read"), () => log.push("next-frame-read"));
  });
  batcher.read(Symbol("r1"), () => log.push("read-1"));

  raf.flushNext(16);
  assert.deepEqual(log, ["read-1", "write-1"]);
  // write 中新增的 read 必须推迟到下一帧，不可同步回环。
  assert.equal(raf.pending(), 1);
  raf.flushNext(32);
  assert.deepEqual(log, ["read-1", "write-1", "next-frame-read"]);

  // 冻结期间 ResizeObserver 通知仅记录，不触发重测；解冻后 flushPending 回补。
  frozen = true;
  roCallback([{ target: { id: "row" }, contentRect: { width: 300, height: 80 } }]);
  roCallback([{ target: { id: "row" }, contentRect: { width: 300, height: 120 } }]);
  assert.equal(raf.pending(), 0);
  assert.ok(batcher.stats().deferredWhileFrozen >= 1);

  frozen = false;
  batcher.flushPending();
  raf.flushNext(48);
  assert.equal(log.at(-1), "ro-read:120");
  // read 中追加的 write 同样推迟到下一帧。
  raf.flushNext(64);
  assert.equal(log.at(-1), "nested-write");

  stopResize();
  assert.equal(disconnected, true);
  batcher.dispose();
  assert.equal(batcher.stats().disposed, true);
});

test("scheduler dispose 取消待执行 rAF 与 idle 回调并阻止后续入队", () => {
  const raf = createFakeRaf();
  let nextIdle = 1;
  const idleCancelled = [];
  const engine = frameBudget(raf.schedule, raf.cancel, () => 0, {
    useIdleCallback: true,
    scheduleIdle: () => nextIdle++,
    cancelIdle: id => idleCancelled.push(id),
  });

  const executed = [];
  engine.enqueue(Symbol(), 3, () => executed.push("p3"));
  assert.equal(raf.pending(), 1);

  engine.dispose();
  engine.dispose(); // 幂等调用。
  assert.equal(raf.pending(), 0);
  assert.equal(raf.cancelled.length, 1);
  assert.deepEqual(idleCancelled, [1]);
  assert.equal(engine.enqueue(Symbol(), 1, () => executed.push("late")), null);
  assert.equal(engine.immediate(() => executed.push("late-p0")), false);
  assert.deepEqual(executed, []);
});
