import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { roomReader, roundFrames } from "../../../../frontend/src/core/roomFeed";
import { notify } from "../../store/toast";
import { mergeRounds, type CollabMode, type QueuedRound, type Room, type Round } from "./model";
import { botApi, openCollabSocket, useBot } from "./store";
import { queueSnapshot } from "./queueReceipt";

const STARTERS: Array<{ title: string; prompt: string; preferMode: CollabMode }> = [
  {
    title: "代码审查与隐患排查",
    prompt: "请审查当前项目最近改动的核心代码，排查潜在边界条件、并发问题与性能隐患，并给出最小可行修改建议。",
    preferMode: "relay",
  },
  {
    title: "多方案架构并行对比",
    prompt: "请分别评估当前模块的可扩展性与重构方案，给出各自的架构设计、改动范围和取舍依据，供我对比决策。",
    preferMode: "parallel",
  },
  {
    title: "缺陷定位 → 修复 → 验证",
    prompt: "请先定位问题根因并说明复现链路，再实施最小化修复，最后由下一位成员核对改动并补充对应测试用例。",
    preferMode: "relay",
  },
  {
    title: "测试与文档补全",
    prompt: "请扫描核心模块的测试覆盖缺口，补齐关键路径的自动化测试用例，并同步梳理简要使用文档。",
    preferMode: "relay",
  },
];

function useRounds(room: Room) {
  const [rows, setRows] = useState<Round[]>([]);
  const [queue, replaceQueue] = useState<QueuedRound[]>([]);
  const [more, setMore] = useState(false);
  const [ready, setReady] = useState(false);
  const [issue, setIssue] = useState("");
  const [wsLive, setWsLive] = useState(false);
  const [outline, setOutline] = useState<Pick<Round, "id" | "prompt" | "started" | "resources">[]>([]);
  const firstLoaded = useRef<number | undefined>(undefined);
  firstLoaded.current = rows[0]?.id;
  const loadingOlder = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  // 推送、发送/撤回的本地回执始终优先于请求开始之前的排队快照。
  const queueVersion = useRef(0);
  const setQueue = useCallback((items: QueuedRound[]) => {
    queueVersion.current++;
    replaceQueue(items);
  }, []);
  const latest = useRef<ReturnType<typeof roomReader>>();
  const running = useRef(room.running);
  running.current = room.running;
  const syncLatest = useCallback((after?: number) =>
    latest.current?.request(after, true) ?? Promise.resolve(), []);

  useEffect(() => {
    let active = true;
    let snapshots = 0;
    let connectedOnce = false;
    let refreshingRoom = false;
    let lastIssue = 0;
    const frames = roundFrames<Round>(items => {
      setRows(old => mergeRounds(old, items));
      setReady(true);
      setIssue("");
    });
    const reads = roomReader(async afterId => {
      const queueAtStart = queueVersion.current;
      const wireAtStart = snapshots;
      const issueAtStart = lastIssue;
      try {
        const page = await botApi.page(room.id, afterId ? "?after=" + afterId : "");
        if (!active) return;
        if (!Array.isArray(page?.rounds)) throw new Error("未收到完整协作记录，请重试。");
        frames.flush();
        setRows(old => mergeRounds(old, page.rounds));
        if (queueVersion.current === queueAtStart && queueSnapshot(page.queue)) replaceQueue(page.queue);
        setReady(true);
        if (issueAtStart === lastIssue) setIssue("");
        if (!afterId && (firstLoaded.current == null || (page.rounds[0]?.id ?? Infinity) <= firstLoaded.current)) {
          setMore(page.more);
        }
        const busy = page.rounds.at(-1)?.running ?? false;
        if (wireAtStart === snapshots && running.current !== busy && !refreshingRoom) {
          refreshingRoom = true;
          void useBot.getState().reload().finally(() => { refreshingRoom = false; });
        }
      } catch (e) {
        if (active && issueAtStart === lastIssue && wireAtStart === snapshots) setIssue(String(e));
      }
    });
    latest.current = reads;
    // 正常本地连接在握手后首次取数。无法使用 WS 时不必等待连接超时。
    const fallback = window.setTimeout(() => void reads.request(), 70);
    const close = openCollabSocket(
      `/ws/collaboration/${room.id}`,
      ev => {
        if (!active) return;
        if (ev.event === "round.snapshot" && ev.payload) {
          const snap = ev.payload as Round;
          if (!Number.isSafeInteger(snap.id) || !Array.isArray(snap.jobs)) return;
          snapshots++;
          frames.push(snap);
        } else if (ev.event === "room.updated" && ev.payload) {
          const next = ev.payload as Room;
          if (next.id !== room.id || next.project !== room.project || !Array.isArray(next.members)) return;
          snapshots++;
          useBot.getState().patchLocalRoom(next);
        } else if (ev.event === "room.queue" && ev.payload) {
          const payload = ev.payload as { items?: QueuedRound[] };
          if (queueSnapshot(payload.items)) setQueue(payload.items);
        } else if (ev.event === "room.queue_error" && ev.payload) {
          const payload = ev.payload as { error?: string };
          const msg = payload.error || "排队消息自动发送失败";
          frames.flush();
          lastIssue++;
          setIssue(msg);
          notify.error(msg);
        }
      },
      connected => {
        if (!active) return;
        setWsLive(connected);
        if (connected || !connectedOnce) {
          window.clearTimeout(fallback);
          void reads.request(undefined, connectedOnce);
        }
        if (connected) connectedOnce = true;
      },
    );
    return () => {
      active = false;
      window.clearTimeout(fallback);
      reads.close();
      latest.current = undefined;
      frames.close();
      close();
    };
  }, [room.id, room.project, setQueue]);

  const last = rows.at(-1);
  useEffect(() => {
    if (!ready) return;
    let current = true;
    void botApi.outline(room.id).then((items) => { if (current) setOutline(items); }).catch(() => {});
    return () => { current = false; };
  }, [room.id, ready, last?.id]);
  const watching = Boolean(last?.running || room.running);

  // WS 断开时的兜底轮询（连接正常时降频到 4s，完全不抢带宽）
  useEffect(() => {
    if (!watching) return;
    const interval = last?.stopping ? 350 : wsLive ? 4000 : document.hidden ? 1800 : 500;
    const timer = window.setInterval(() => {
      void latest.current?.request(last?.id);
    }, interval);
    return () => window.clearInterval(timer);
  }, [watching, wsLive, last?.id, last?.stopping]);

  const earlier = async (target?: number) => {
    let before = firstLoaded.current;
    if (before == null || loadingOlder.current) return false;
    loadingOlder.current = true;
    try {
      do {
        const page = await botApi.page(room.id, "?limit=50&before=" + before);
        if (!alive.current) return false;
        setMore(page.more);
        setRows((old) => mergeRounds(old, page.rounds));
        const next = page.rounds[0]?.id;
        if (target == null || page.rounds.some((row) => row.id === target)) return true;
        if (!page.more || next == null || next >= before || next < target) return false;
        before = next;
      } while (alive.current);
    } catch (e) {
      if (alive.current) setIssue(String(e));
    } finally {
      loadingOlder.current = false;
    }
    return false;
  };

  return {
    rows,
    outline,
    queue,
    setQueue,
    queueVersion,
    last,
    ready,
    more,
    earlier,
    issue,
    wsLive,
    syncLatest,
    append: (r: Round) => setRows((old) => mergeRounds(old, [r])),
  };
}

type Props = { room: Room; onSettings: (tab: string) => void };

// 输入每个字都要更新草稿，但无须重绘全部历史 Markdown。动作仍读取最近一次提交的草稿和运行状态。
function useRowAction<T extends unknown[]>(fn: (...args: T) => void) {
  const ref = useRef(fn);
  useLayoutEffect(() => { ref.current = fn; }, [fn]);
  return useCallback((...args: T) => ref.current(...args), []);
}

export { STARTERS, useRounds, useRowAction };
export type { Props };
