import { nextTick, ref, shallowRef, watch, type Ref } from "vue";
import { api, type MessageOut } from "../../../../client/src/api/client";
import type { NativeTranscriptFindScope } from "../../native-stream/types";
import type { NativeScope } from "../../native/scope";

/** A fixed history window never replaces the live/thread-tail buffer. */
export type Lane = NativeTranscriptFindScope & { sid: number; project: number; thread: number };
type HistoryMode = "around_id" | "before_id" | "after_id";
type HistoryWindow = {
  rows: MessageOut[];
  items: ReadonlySet<number>;
  before: number | null;
  after: number | null;
  anchor: number;
};

const HISTORY_LIMIT = 80;

export function validHistoryId(id: number) {
  return Number.isSafeInteger(id) && id > 0;
}

type HistoryLaneDeps = {
  props: {
    scope: NativeScope;
    owner: { sessionId: number | null; projectId: number | null };
    visible?: boolean;
  };
  sid: number | null;
  project: (row:MessageOut,exactItem:boolean)=>MessageOut;
  getSelected: () => number | undefined;
  getActiveId: () => number | undefined;
  canReadHistory: () => boolean;
  threadTranscript: Readonly<Ref<{ jumpTo: (id: number, smooth?: boolean) => void; search: (target?: HTMLElement | null) => void } | null>>;
};

export function useSubagentHistoryLane(deps: HistoryLaneDeps) {
  const { props, sid, getSelected, getActiveId, canReadHistory, threadTranscript } = deps;

  const findScope = shallowRef<Lane | null>(null);
  const history = shallowRef<HistoryWindow | null>(null);
  const tailItems = new Set<number>();
  const historyBusy = ref(false);
  const historyError = ref(false);
  const queryTooLong = ref(false);
  const tailRequest = ref(0);
  let historyController: AbortController | undefined;
  let historyEpoch = 0;

  function hasLane(lane: Lane, signal?: AbortSignal) {
    return !signal?.aborted && findScope.value === lane && canReadHistory() &&
      props.owner.sessionId === lane.sid && props.scope.projectId === lane.project &&
      getSelected() === lane.thread && getActiveId() === lane.thread;
  }

  function stopHistory() {
    historyEpoch++;
    historyController?.abort();
    historyController = undefined;
    historyBusy.value = historyError.value = false;
  }

  function returnLatest() {
    stopHistory();
    if (history.value) {
      history.value = null;
      tailRequest.value++;
    }
  }

  async function readHistory(lane: Lane, mode: HistoryMode, id: number, outer?: AbortSignal) {
    if (!hasLane(lane, outer) || !validHistoryId(id)) return null;
    stopHistory();
    const ctl = (historyController = new AbortController());
    const abort = () => ctl.abort();
    outer?.addEventListener("abort", abort, { once: true });
    historyBusy.value = true;
    try {
      const res = await api.messagePage(lane.sid, { thread_id: lane.thread, [mode]: id, limit: HISTORY_LIMIT }, ctl.signal);
      if (!hasLane(lane, ctl.signal) || ctl !== historyController) return null;
      const exact = (row: MessageOut) => row && validHistoryId(row.id) &&
        row.session_id === lane.sid && row.thread_id === lane.thread;
      const items = res.items;
      const context = res.context ?? [];
      if (!Array.isArray(items) || !items.length || items.length > HISTORY_LIMIT ||
        !Array.isArray(context) || context.length > 200 + HISTORY_LIMIT ||
        !items.every((row, i) => exact(row) && (!i || items[i - 1].id < row.id)) ||
        !context.every(exact)) return null;
      const first = items[0].id;
      const last = items[items.length - 1].id;
      // A 200 with only adjacent rows is possible, even when the target was removed.
      // Context entries can decorate the page, but cannot prove the target.
      if (mode === "around_id" && !items.some((row) => row.id === id)) return null;
      if ((mode === "before_id" && last >= id) || (mode === "after_id" && first <= id)) return null;
      const direct=new Set(items);
      const rows = [...new Map([...context, ...items].map((row) => [row.id,deps.project(row,direct.has(row))])).values()]
        .sort((a, b) => a.id - b.id);
      const page: HistoryWindow = {
        rows,
        items: new Set(items.map((row) => row.id)),
        before: res.has_before === true && res.before_id === first ? first : null,
        after: res.has_after === true && res.after_id === last ? last : null,
        anchor: mode === "around_id" ? id : mode === "before_id" ? last : first,
      };
      history.value = page;
      return page;
    } catch {
      return null;
    } finally {
      outer?.removeEventListener("abort", abort);
      if (ctl === historyController) {
        historyController = undefined;
        historyBusy.value = false;
      }
    }
  }

  watch(
    [
      () => props.visible,
      () => props.scope.route,
      () => props.scope.panel,
      () => props.scope.sessionId,
      () => props.scope.projectId,
      () => props.owner.sessionId,
      () => props.owner.projectId,
      getActiveId,
    ],
    () => {
      returnLatest();
      tailItems.clear();
      queryTooLong.value = false;
      const project = props.owner.projectId;
      const thread = getActiveId();
      if (!canReadHistory() || sid == null || props.owner.sessionId !== sid || project == null || thread == null ||
        !validHistoryId(sid) || !validHistoryId(project) || !validHistoryId(thread)) {
        findScope.value = null;
        return;
      }
      const lane: Lane = {
        sid,
        project,
        thread,
        accept(term) {
          if (!hasLane(lane)) return false;
          queryTooLong.value = [...term].length > 200;
          return !queryTooLong.value;
        },
        hasItem(id) {
          return hasLane(lane) && (history.value?.items ?? tailItems).has(id);
        },
        async search(term, signal, before) {
          if (!hasLane(lane, signal) || [...term].length > 200) throw Error();
          const result = await api.searchMessages(lane.sid, term, lane.thread, signal, before);
          if (!hasLane(lane, signal)) throw Error();
          return result;
        },
        async window(id, signal) {
          return !!await readHistory(lane, "around_id", id, signal);
        },
      };
      findScope.value = lane;
    },
    { immediate: true, flush: "sync" },
  );

  async function pageHistory(earlier: boolean) {
    const lane = findScope.value;
    const shown = history.value;
    const edge = earlier ? shown?.before : shown?.after;
    if (!lane || !edge || historyBusy.value) return;
    const pendingPage = readHistory(lane, earlier ? "before_id" : "after_id", edge);
    const ticket = historyEpoch;
    const page = await pendingPage;
    if (!hasLane(lane) || ticket !== historyEpoch) return;
    if (!page) {
      if (history.value === shown) historyError.value = true;
      return;
    }
    await nextTick();
    if (hasLane(lane) && ticket === historyEpoch && history.value === page) threadTranscript.value?.jumpTo(page.anchor, false);
  }

  function openHistorySearch(event: MouseEvent) {
    if (event.currentTarget instanceof HTMLElement) threadTranscript.value?.search(event.currentTarget);
  }

  return {
    findScope,
    history,
    tailItems,
    historyBusy,
    historyError,
    queryTooLong,
    tailRequest,
    hasLane,
    stopHistory,
    returnLatest,
    pageHistory,
    openHistorySearch,
  };
}
