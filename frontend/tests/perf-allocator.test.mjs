import { loadPureTS } from "./load-pure-ts.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";

const { createPerfAllocator, createLruCache } = await loadPureTS("core-plugins/perfAllocator.ts");

test("Tier 0/1/2 节流策略与 5 路并发（后台 0 DOM 更新、数据完整保留、<= 2Hz 徽标）", () => {
  let now = 0;
  const allocator = createPerfAllocator({
    now: () => now,
    targetHz: 120,
    visibleIntervalMs: 50,
    backgroundBadgeIntervalMs: 500,
  });

  const dataLog = { s0: [], s1: [], b1: [], b2: [], b3: [] };
  const domLog = { s0: [], s1: [], b1: [], b2: [], b3: [] };
  const badgeLog = { b1: [], b2: [], b3: [] };

  allocator.registerSession("s0", {
    active: true,
    onData: d => dataLog.s0.push(d),
    onDomFlush: ds => domLog.s0.push(ds),
  });
  allocator.registerSession("s1", {
    visible: true,
    onData: d => dataLog.s1.push(d),
    onDomFlush: ds => domLog.s1.push(ds),
  });
  for (const id of ["b1", "b2", "b3"]) {
    allocator.registerSession(id, {
      onData: d => dataLog[id].push(d),
      onDomFlush: ds => domLog[id].push(ds),
      onBadgeFlush: b => badgeLog[id].push({ at: now, b }),
    });
  }

  assert.equal(allocator.tierOf("s0"), 0);
  assert.equal(allocator.tierOf("s1"), 1);
  assert.equal(allocator.tierOf("b1"), 2);
  assert.equal(allocator.tierOf("b2"), 2);
  assert.equal(allocator.tierOf("b3"), 2);
  assert.equal(allocator.policyFor(2).allowDomUpdate, false);

  // 在 1000ms 内按 120Hz（约 8.33ms）持续推送 5 路并发流式增量。
  for (let frame = 0; frame < 120; frame++) {
    now = frame * 8.333;
    allocator.pushPacket("s0", { delta: frame });
    allocator.pushPacket("s1", { delta: frame });
    for (const id of ["b1", "b2", "b3"]) {
      allocator.pushPacket(id, { delta: frame, badge: frame + 1 });
    }
    allocator.tick(now);
  }

  // Active 紧跟 VSync 刷新；Visible 处于 15–30Hz 区间（1s 内约 15–25 次）；3 路后台严格 0 DOM 更新！
  assert.ok(domLog.s0.length >= 100, `Tier 0 应紧跟 120Hz VSync，实际 ${domLog.s0.length}`);
  assert.ok(domLog.s1.length >= 15 && domLog.s1.length <= 30, `Tier 1 应限制在 15-30Hz，实际 ${domLog.s1.length}`);
  for (const id of ["b1", "b2", "b3"]) {
    assert.equal(domLog[id].length, 0, `${id} 为后台会话，必须 0 DOM 更新`);
    assert.equal(dataLog[id].length, 120, `${id} 纯数据归并必须完整无丢`);
    assert.ok(badgeLog[id].length <= 2, `${id} 徽标在 1s 内必须 <= 2Hz，实际 ${badgeLog[id].length}`);
  }

  // 切回后台会话 b1 -> Active，下一次 tick 立即回放所有缓冲 delta 恢复视图。
  allocator.setActiveSession("b1");
  assert.equal(allocator.tierOf("b1"), 0);
  assert.equal(allocator.tierOf("s0"), 2);
  allocator.tick(now);
  assert.equal(domLog.b1.length, 1);
  assert.equal(domLog.b1[0].length, 120);

  allocator.dispose();
});

test("背压分级降档（帧率跌破 80% / 长任务 >16ms）与滞回恢复", () => {
  let now = 0;
  const events = [];
  const allocator = createPerfAllocator({
    now: () => now,
    targetHz: 120,
    escalateAfterSamples: 2,
    recoverAfterSamples: 4,
  });
  allocator.subscribePolicy(level => events.push(level));

  // 帧率跌破 120 * 0.8 = 96fps -> 连续 2 次触发 Level 1（先降后台与 P2/P3）。
  assert.equal(allocator.recordFrame({ fps: 90 }), 0);
  assert.equal(allocator.recordFrame({ fps: 88 }), 1);
  assert.equal(allocator.policyFor(1).domIntervalMs, 66);
  assert.equal(allocator.policyFor(2).badgeIntervalMs, 1000);
  assert.equal(allocator.policyFor(0).allowHighlight, true);

  // 长任务 >16ms 继续累计 -> Level 2（非 Active 静态帧）。
  assert.equal(allocator.recordFrame({ longTaskMs: 18 }), 1);
  assert.equal(allocator.recordFrame({ longTaskMs: 22 }), 2);
  assert.equal(allocator.policyFor(1).allowAnimations, false);
  assert.equal(allocator.policyFor(0).allowHighlight, true);

  // 持续重负载 -> Level 3（连 Active 代码高亮也延后到代码块闭合）。
  assert.equal(allocator.recordFrame({ longTaskMs: 25 }), 2);
  assert.equal(allocator.recordFrame({ longTaskMs: 30 }), 3);
  assert.equal(allocator.policyFor(0).allowHighlight, false);

  // 死区（96–108fps，即 80%–90%）：滞回不抖动、不降不升。
  for (let i = 0; i < 6; i++) {
    allocator.recordFrame({ fps: 102, longTaskMs: 10 });
  }
  assert.equal(allocator.snapshot().degradeLevel, 3);

  // 连续健康帧（>= 90% 目标 = 108fps 且无长任务）：按级平稳回升。
  for (let step = 0; step < 3; step++) {
    for (let i = 0; i < 4; i++) {
      allocator.recordFrame({ fps: 118, longTaskMs: 6 });
    }
  }
  assert.equal(allocator.snapshot().degradeLevel, 0);
  assert.equal(allocator.policyFor(0).allowHighlight, true);
  assert.deepEqual(events, [1, 2, 3, 2, 1, 0]);

  allocator.dispose();
});

test("有界 LRU 驱逐（条数/字节上限 + 访问保鲜 + 背压水位回收）", () => {
  const evicted = [];
  const cache = createLruCache({
    maxEntries: 3,
    maxBytes: 10,
    sizeOf: v => v.size,
    onEvict: (key, v) => evicted.push(`${key}:${v.size}`),
  });

  cache.set("a", { size: 3 });
  cache.set("b", { size: 3 });
  cache.set("c", { size: 3 });
  // 读取 a 将其提升为 MRU，下一步超出条数上限时应驱逐 b。
  assert.deepEqual(cache.get("a"), { size: 3 });
  cache.set("d", { size: 3 }); // 总字节 12 > 10 且条数 4 > 3 -> 驱逐 b。
  assert.equal(cache.has("b"), false);
  assert.equal(cache.has("a"), true);
  assert.equal(cache.has("c"), true);
  assert.equal(cache.has("d"), true);
  assert.deepEqual(evicted, ["b:3"]);

  // 绑定至 allocator：当背压达到 Level 2 时自动按 0.75 水位回收缓存。
  const allocator = createPerfAllocator({
    targetHz: 60,
    escalateAfterSamples: 1,
    recoverAfterSamples: 4,
  });
  allocator.registerCache("blocks", cache);
  allocator.recordFrame({ longTaskMs: 25 }); // Level 1
  allocator.recordFrame({ longTaskMs: 25 }); // Level 2 -> trimTo(0.75) => entryCap=2, byteCap=7
  assert.ok(cache.stats().size <= 2, `期望回收至 <=2 条，实际 ${cache.stats().size}`);
  assert.ok(cache.stats().bytes <= 7, `期望字节 <=7，实际 ${cache.stats().bytes}`);
  assert.ok(allocator.snapshot().cacheEvictions >= 1);

  allocator.dispose();
});

test("窗口失焦降级、缓冲有界截断与 dispose 资源清理", () => {
  let evictedSession = null;
  const allocator = createPerfAllocator({
    demoteActiveOnBlur: true,
    maxPendingPerSession: 3,
  });
  allocator.registerSession("main", {
    active: true,
    onEvict: id => { evictedSession = id; },
  });
  assert.equal(allocator.tierOf("main"), 0);

  allocator.setWindowFocused(false);
  assert.equal(allocator.tierOf("main"), 1);

  for (let i = 0; i < 5; i++) {
    allocator.pushPacket("main", { delta: i });
  }
  assert.equal(allocator.sessionCounters("main").pending, 3);
  assert.equal(allocator.snapshot().droppedPendingDeltas, 2);

  allocator.dispose();
  assert.equal(evictedSession, "main");
  assert.equal(allocator.snapshot().sessions, 0);
  assert.equal(allocator.snapshot().disposed, true);
});

test("60Hz 正常帧（16.67ms）不误判为长任务，恢复不重复裁剪缓存，旧注销闭包不误删重注册会话", () => {
  const trimRatios = [];
  const allocator = createPerfAllocator({
    targetHz: 60,
    escalateAfterSamples: 1,
    recoverAfterSamples: 2,
  });
  allocator.registerCache("mock", {
    trimTo(ratio) {
      trimRatios.push(ratio);
      return 0;
    },
    stats: () => ({ size: 0, bytes: 0, evictions: 0 }),
  });

  for (let i = 0; i < 6; i++) {
    assert.equal(allocator.recordFrame({ frameMs: 16.67 }), 0);
  }

  // 真实帧卡顿（> 20.83ms）或显式 longTaskMs > 16ms 才会升档。
  assert.equal(allocator.recordFrame({ frameMs: 22 }), 1);
  assert.equal(allocator.recordFrame({ longTaskMs: 18 }), 2);
  assert.equal(allocator.recordFrame({ longTaskMs: 18 }), 3);
  assert.deepEqual(trimRatios, [0.75, 0.5]);

  // 恢复回 0 级期间使用 60Hz 正常帧 16.67ms，且不应再次触发 trimTo(0.75)。
  for (let i = 0; i < 6; i++) allocator.recordFrame({ frameMs: 16.67 });
  assert.equal(allocator.snapshot().degradeLevel, 0);
  assert.deepEqual(trimRatios, [0.75, 0.5]);

  // 同一会话重注册后，旧注销函数不得误删新注册项。
  const evicted = [];
  const offFirst = allocator.registerSession("s1", { active: true, onEvict: id => evicted.push(`old:${id}`) });
  const offSecond = allocator.registerSession("s1", { active: true, onEvict: id => evicted.push(`new:${id}`) });
  offFirst();
  assert.equal(allocator.tierOf("s1"), 0);
  assert.deepEqual(evicted, []);
  offSecond();
  assert.equal(allocator.tierOf("s1"), undefined);
  assert.deepEqual(evicted, ["new:s1"]);

  allocator.dispose();
});
