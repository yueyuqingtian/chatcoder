import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch, type Ref, type ShallowRef } from "vue";
import { get } from "../../../../client/src/api/client.transport";
import {
  inheritedAgents,
  inheritedOwner,
  inheritedPage,
  inheritedPagePath,
  inheritedRosterReady,
  type InheritedAgent,
  type InheritedOwner,
  type InheritedPage,
} from "./inheritedSubagentHistory";
import type { NativeScope } from "../../native/scope";
import type { Destination } from "../../native-inspector/link";

// Historical negative threads get a separate reader; never put them in rows,
// selected, active, findScope, a WebSocket subscription, or an AgentOps control.
export type HistoricalVisit = { owner: InheritedOwner; agent: InheritedAgent; doc: Document; holder: HTMLElement };
type HistoricalRead = { before: number | null; initial: boolean };

type InheritedReaderDeps = {
  props: { scope: NativeScope; request?: Destination };
  sid: number | null;
  pageSize: number;
  listRoot: Readonly<Ref<HTMLElement | null>>;
  readRoot: Readonly<Ref<HTMLElement | null>>;
  isDisposed: () => boolean;
  hasActive: () => boolean;
  canReadHistory: () => boolean;
};

export function useInheritedSubagentReader(deps: InheritedReaderDeps) {
  const { props, sid, pageSize, listRoot: inheritedListRoot, readRoot: inheritedReadRoot, isDisposed, hasActive, canReadHistory } = deps;

  const legacyRoster = shallowRef<readonly InheritedAgent[]>([]);
  const inheritedListPage = ref(1);
  const listedHistory = computed(() =>
    legacyRoster.value.slice((inheritedListPage.value - 1) * pageSize, inheritedListPage.value * pageSize),
  );
  const historicalVisit = shallowRef<HistoricalVisit>();
  const historicalPage = shallowRef<InheritedPage>();
  const historicalFailure = shallowRef<HistoricalRead>();
  const historicalBusy = ref(false);
  const historicalBack = ref(false);
  const inheritedRosterProof = shallowRef<string>();

  const branchOwner = computed(() =>
    canReadHistory() && props.scope.sessionId === sid
      ? inheritedOwner(props.scope, props.scope.projects, props.scope.sessions)
      : undefined,
  );
  const hasHistoricalRoster = computed(() => inheritedRosterReady(branchOwner.value, inheritedRosterProof.value));

  let inheritedEpoch = 0;
  let inheritedRead: AbortController | undefined;
  let inheritedDom: MutationObserver | undefined;
  let readHistoryDOM: () => boolean = () => false;

  function retireHistorical(clearRoster = true) {
    inheritedEpoch++;
    inheritedRead?.abort();
    inheritedRead = undefined;
    inheritedDom?.disconnect();
    inheritedDom = undefined;
    historicalVisit.value = undefined;
    historicalPage.value = undefined;
    historicalFailure.value = undefined;
    historicalBusy.value = historicalBack.value = false;
    readHistoryDOM = () => false;
    if (clearRoster) {
      legacyRoster.value = [];
      inheritedListPage.value = 1;
      inheritedRosterProof.value = undefined;
    }
  }

  watch([() => branchOwner.value?.stamp, () => props.request?.sequence], () => retireHistorical(), { flush: "sync" });

  const browserRetire = () => retireHistorical();
  onMounted(() => {
    document.addEventListener("visibilitychange", browserRetire);
    for (const name of ["offline", "online", "pagehide", "pageshow"]) window.addEventListener(name, browserRetire);
  });
  onBeforeUnmount(() => {
    retireHistorical();
    document.removeEventListener("visibilitychange", browserRetire);
    for (const name of ["offline", "online", "pagehide", "pageshow"]) window.removeEventListener(name, browserRetire);
  });

  function historyControl(event: MouseEvent, root: HTMLElement | null) {
    const control = event.currentTarget;
    return !!root && root.isConnected && root.ownerDocument === document && document.visibilityState === "visible" &&
      navigator.onLine !== false && event.isTrusted && !event.defaultPrevented && control instanceof HTMLButtonElement &&
      root.contains(control) && !control.disabled && !control.closest("[hidden],[inert],[aria-hidden='true']") && !!control.getClientRects().length;
  }

  function observeHistoryHolder(holder: HTMLElement, onLost: () => void) {
    const ancestors = new Set<HTMLElement>();
    for (let node: HTMLElement | null = holder; node; node = node.parentElement) ancestors.add(node);
    const lost = (records: MutationRecord[]) => records.some((record) => record.type === "attributes" ||
      Array.from(record.removedNodes).some((node) => node instanceof HTMLElement && ancestors.has(node)));
    const dom = new MutationObserver((records) => {
      if (lost(records) || !holder.isConnected) onLost();
    });
    for (const node of ancestors) {
      dom.observe(node, { childList: true, attributes: true, attributeFilter: ["hidden", "inert", "aria-hidden"] });
    }
    inheritedDom = dom;
    return () => !lost(dom.takeRecords());
  }

  async function refreshHistoricalRoster(event: MouseEvent) {
    const owner = branchOwner.value;
    const root = inheritedListRoot.value;
    if (!owner || !root || hasActive() || historicalBusy.value || !historyControl(event, root)) return;
    retireHistorical();
    const controller = (inheritedRead = new AbortController());
    const stamp = inheritedEpoch;
    historicalBusy.value = true;
    const dom = observeHistoryHolder(root, () => {
      if (inheritedRead === controller) retireHistorical();
    });
    const current = () => !isDisposed() && !controller.signal.aborted && controller === inheritedRead && stamp === inheritedEpoch &&
      branchOwner.value?.stamp === owner.stamp && inheritedListRoot.value === root && root.ownerDocument === document &&
      root.isConnected && document.visibilityState === "visible" && navigator.onLine !== false &&
      !root.closest("[hidden],[inert],[aria-hidden='true']") && !!root.getClientRects().length && dom();
    try {
      const raw = await get<unknown>("/turns/sessions/" + owner.session + "/subagents", controller.signal, { verifyCurrent: current });
      if (!current()) return;
      const verified = inheritedAgents(raw);
      if (!verified) {
        retireHistorical();
        return;
      }
      legacyRoster.value = verified;
      inheritedRosterProof.value = owner.stamp;
    } catch {
      if (current()) retireHistorical();
    } finally {
      if (inheritedRead === controller) {
        inheritedRead = undefined;
        historicalBusy.value = false;
        inheritedDom?.disconnect();
        inheritedDom = undefined;
      }
    }
  }

  function currentHistorical(visit: HistoricalVisit) {
    if (isDisposed() || historicalVisit.value !== visit || !hasHistoricalRoster.value || branchOwner.value?.stamp !== visit.owner.stamp ||
      !legacyRoster.value.some((row) => row.stamp === visit.agent.stamp) || visit.doc !== document ||
      visit.doc.visibilityState !== "visible" || navigator.onLine === false) return false;
    const root = inheritedReadRoot.value;
    if (!root || root.parentElement !== visit.holder || !root.isConnected ||
      root.closest("[hidden],[inert],[aria-hidden='true']") || !root.getClientRects().length || !readHistoryDOM()) {
      retireHistorical();
      return false;
    }
    return true;
  }

  function openHistorical(event: MouseEvent, agent: InheritedAgent) {
    const owner = branchOwner.value;
    const root = inheritedListRoot.value;
    const holder = root?.parentElement;
    if (!owner || !holder || hasActive() || historicalBusy.value || !hasHistoricalRoster.value ||
      !historyControl(event, root) || !legacyRoster.value.includes(agent)) return;
    retireHistorical(false);
    const visit: HistoricalVisit = { owner, agent, doc: document, holder };
    historicalVisit.value = visit;
    readHistoryDOM = observeHistoryHolder(holder, () => {
      if (historicalVisit.value === visit) retireHistorical();
    });
    void nextTick(() => {
      if (historicalVisit.value === visit) void readHistorical(visit, { before: null, initial: true });
    });
  }

  async function readHistorical(visit: HistoricalVisit, move: HistoricalRead) {
    if (!currentHistorical(visit) || historicalBusy.value) return;
    const path = inheritedPagePath(visit.owner, visit.agent, move.before);
    if (!path) return;
    const controller = (inheritedRead = new AbortController());
    const stamp = inheritedEpoch;
    const current = () => !controller.signal.aborted && controller === inheritedRead && stamp === inheritedEpoch && currentHistorical(visit);
    const freshness = { verifyCurrent: current };
    historicalBusy.value = true;
    historicalFailure.value = undefined;
    try {
      if (move.initial) {
        let verified: readonly InheritedAgent[] | null;
        try {
          const roster = await get<unknown>("/turns/sessions/" + visit.owner.session + "/subagents", controller.signal, freshness);
          if (!current()) return;
          verified = inheritedAgents(roster);
        } catch {
          if (current()) retireHistorical();
          return;
        }
        if (!verified?.some((row) => row.stamp === visit.agent.stamp)) {
          retireHistorical();
          return;
        }
      }
      const raw = await get<unknown>(path, controller.signal, freshness);
      if (!current()) return;
      const next = inheritedPage(raw, visit.owner, visit.agent, move.before,
        move.before === null ? undefined : historicalPage.value?.revision);
      if (!next) {
        historicalFailure.value = move;
        return;
      }
      historicalPage.value = next;
      historicalBack.value = move.before !== null;
    } catch {
      if (current()) historicalFailure.value = move;
    } finally {
      if (inheritedRead === controller) {
        inheritedRead = undefined;
        historicalBusy.value = false;
      }
    }
  }

  function historicalAction(event: MouseEvent, action: "back" | "older" | "latest" | "retry") {
    const visit = historicalVisit.value;
    if (!visit || !historyControl(event, inheritedReadRoot.value)) return;
    if (action === "back") {
      retireHistorical(false);
      return;
    }
    if (!currentHistorical(visit) || historicalBusy.value) return;
    const page = historicalPage.value;
    const move = action === "retry" ? historicalFailure.value
      : action === "older" && page?.before != null ? { before: page.before, initial: false }
        : action === "latest" && historicalBack.value ? { before: null, initial: true } : undefined;
    if (move) void readHistorical(visit, move);
  }

  return {
    legacyRoster,
    inheritedListPage,
    listedHistory,
    historicalVisit: historicalVisit as ShallowRef<HistoricalVisit | undefined>,
    historicalPage,
    historicalFailure,
    historicalBusy,
    historicalBack,
    branchOwner,
    hasHistoricalRoster,
    retireHistorical,
    refreshHistoricalRoster,
    openHistorical,
    historicalAction,
  };
}
