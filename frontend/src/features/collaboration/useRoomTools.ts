import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch, type Ref } from "vue";
import { collaborationHttp as http } from "../../../../client/src/api/client";
import { names, type Job, type Round } from "../../../../client/src/components/collaboration/model";
import type { RoomsVM } from "../../native-desk/rooms";
import {
  readRoomOutline,
  readRoomRound,
  roomHistoryId,
  roomHistoryQuery,
  type HistoryOwner,
  type HistoryRound,
  type OutlineRound,
} from "./roomHistory";
import { formatRoomHistory, roomExportMaxRounds } from "./roomExport";
import {
  allowsLoadedFindFocus,
  findLoadedRoomText,
  isLoadedRoomFindKey,
  loadedFindLimit,
  loadedRoomShape,
  sameLoadedRoomRows,
  stepLoadedRoomHit,
  type LoadedRoomHit,
} from "./roomLoadedSearch";

type HistoryLane = HistoryOwner & { workspace: number | null };
export const HISTORY_PAGE = 24;

export interface RoomToolsRefs {
  resume: Ref<boolean>;
  roomView: Ref<HTMLElement | null>;
  historyRoot: Ref<HTMLElement | null>;
  historyResult: Ref<HTMLElement | null>;
  loadedFindBox: Ref<HTMLElement | null>;
  loadedFindInput: Ref<HTMLInputElement | null>;
}

/** plan-core4-1228：旧房间沿用已验证的只读大纲、导出与当前对话搜索。 */
export function useRoomTools(vm: RoomsVM, refs: RoomToolsRefs) {
  const { s, active, creating, archived, assign, page, busy, reading, older, failure, captureExportHistory } = vm;
  const { resume, roomView, historyRoot, historyResult, loadedFindBox, loadedFindInput } = refs;

  const lane = shallowRef<HistoryLane>();
  const outline = shallowRef<readonly OutlineRound[]>();
  const located = shallowRef<HistoryRound>();
  const outlineBusy = ref(false);
  const locateBusy = ref<number>();
  const historyError = ref<"outline" | "round" | "running">();
  const historyFilter = ref("");
  const historyPage = ref(1);
  let outlineRequest: AbortController | undefined;
  let locateRequest: AbortController | undefined;
  let opener: HTMLElement | undefined;
  let visibilityEpoch = 0;

  const tr = (zh: string, en: string) => (s.language === "en" ? en : zh);
  const projectVisible = computed(() => s.projects.some((p) => !p.archived && p.id === active.value?.project));
  const canOpenHistory = computed(() => {
    const room = active.value;
    return (
      s.route === "collaboration" &&
      !s.commands &&
      !creating.value &&
      !archived.value &&
      !assign.value &&
      !resume.value &&
      !!room &&
      !room.archived &&
      projectVisible.value &&
      roomHistoryId(room.id) &&
      roomHistoryId(room.project)
    );
  });

  const historyMatches = computed(() => {
    const term = historyFilter.value.trim().toLowerCase();
    const source = outline.value ?? [];
    return !term
      ? source
      : source.filter((row) => row.prompt.toLowerCase().includes(term) || ("#" + row.id).includes(term));
  });
  const historyOptions = computed(() =>
    historyMatches.value.slice((historyPage.value - 1) * HISTORY_PAGE, historyPage.value * HISTORY_PAGE),
  );

  function cancelLocate() {
    locateRequest?.abort();
    locateRequest = undefined;
    locateBusy.value = undefined;
    if (historyError.value !== "outline") historyError.value = undefined;
  }
  function filterHistory(value: string) {
    cancelLocate();
    historyFilter.value = value;
    historyPage.value = 1;
  }
  function setHistoryPage(value: number) {
    cancelLocate();
    historyPage.value = value;
  }
  function ownsHistory(owner: HistoryLane, signal?: AbortSignal) {
    return (
      !signal?.aborted &&
      lane.value === owner &&
      !document.hidden &&
      canOpenHistory.value &&
      s.projectId === owner.workspace &&
      active.value?.project === owner.project &&
      active.value.id === owner.room
    );
  }
  function closeHistory(restore = false) {
    const source = opener;
    const owner = lane.value;
    const stamp = ++visibilityEpoch;
    opener = undefined;
    outlineRequest?.abort();
    locateRequest?.abort();
    outlineRequest = locateRequest = undefined;
    lane.value = outline.value = located.value = undefined;
    outlineBusy.value = false;
    locateBusy.value = historyError.value = undefined;
    filterHistory("");
    if (restore && source && owner) {
      void nextTick(() => {
        if (
          stamp === visibilityEpoch &&
          !lane.value &&
          canOpenHistory.value &&
          !document.hidden &&
          s.projectId === owner.workspace &&
          active.value?.id === owner.room &&
          active.value.project === owner.project &&
          source.isConnected &&
          !source.closest("[hidden],[inert]")
        ) {
          source.focus({ preventScroll: true });
        }
      });
    }
  }

  watch(
    [
      () => s.route,
      () => s.projectId,
      () => s.commands,
      () => creating.value,
      () => archived.value,
      () => assign.value,
      () => resume.value,
      () => active.value?.id,
      () => active.value?.project,
      () => active.value?.archived,
      projectVisible,
    ],
    () => closeHistory(),
    { flush: "sync" },
  );

  async function loadOutline() {
    const owner = lane.value;
    if (!owner || !ownsHistory(owner)) return;
    outlineRequest?.abort();
    cancelLocate();
    const ctl = (outlineRequest = new AbortController());
    outlineBusy.value = true;
    historyError.value = undefined;
    try {
      const wire = await http.get<unknown>("/collaboration/rooms/" + owner.room + "/outline", ctl.signal);
      if (!ownsHistory(owner, ctl.signal) || outlineRequest !== ctl) return;
      const result = readRoomOutline(wire, owner);
      if (!result) throw Error();
      outline.value = result;
      filterHistory("");
    } catch {
      if (ownsHistory(owner, ctl.signal) && outlineRequest === ctl) historyError.value = "outline";
    } finally {
      if (outlineRequest === ctl) {
        outlineRequest = undefined;
        outlineBusy.value = false;
      }
    }
  }

  function openHistory(event?: MouseEvent) {
    if (lane.value) {
      closeHistory(true);
      return;
    }
    const room = active.value;
    if (!canOpenHistory.value || !room || document.hidden) return;
    ++visibilityEpoch;
    opener = event?.currentTarget instanceof HTMLElement ? event.currentTarget : undefined;
    lane.value = { room: room.id, project: room.project, workspace: s.projectId };
    void loadOutline();
  }

  async function locateRound(id: number, event: MouseEvent) {
    const trigger = event.currentTarget;
    const canFocus = () => document.activeElement === trigger || document.activeElement === document.body;
    const owner = lane.value;
    const target = historyOptions.value.find((row) => row.id === id);
    const query = roomHistoryQuery(id);
    if (!owner || !target || !query || !ownsHistory(owner)) return;
    locateRequest?.abort();
    const ctl = (locateRequest = new AbortController());
    locateBusy.value = id;
    historyError.value = undefined;
    try {
      const wire = await http.get<unknown>("/collaboration/rooms/" + owner.room + query, ctl.signal);
      if (!ownsHistory(owner, ctl.signal) || locateRequest !== ctl) return;
      const result = readRoomRound(wire, owner, target);
      if (result === "running") {
        historyError.value = "running";
        return;
      }
      if (!result) throw Error();
      const giveFocus = canFocus();
      located.value = result;
      await nextTick();
      if (
        giveFocus &&
        canFocus() &&
        ownsHistory(owner, ctl.signal) &&
        locateRequest === ctl &&
        located.value === result
      ) {
        historyResult.value?.focus();
      }
    } catch {
      if (ownsHistory(owner, ctl.signal) && locateRequest === ctl) historyError.value = "round";
    } finally {
      if (locateRequest === ctl) {
        locateRequest = undefined;
        locateBusy.value = undefined;
      }
    }
  }

  function backToOutline() {
    const owner = lane.value;
    const target = located.value?.id;
    located.value = undefined;
    if (!owner || target == null) return;
    void nextTick(() => {
      if (ownsHistory(owner) && !located.value && locateBusy.value == null) {
        historyRoot.value
          ?.querySelector<HTMLElement>('[data-history-id="' + target + '"]')
          ?.focus({ preventScroll: true });
      }
    });
  }

  function closeWithEscape(event: KeyboardEvent) {
    if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    event.stopPropagation();
    if (located.value) backToOutline();
    else closeHistory(true);
  }

  const exportCount = computed(() => captureExportHistory()?.rows.length ?? 0);
  function exportHistory(event?: MouseEvent) {
    if (event) {
      const trigger = event.currentTarget;
      if (
        !event.isTrusted ||
        document.hidden ||
        !canOpenHistory.value ||
        !(trigger instanceof HTMLElement) ||
        !trigger.isConnected ||
        trigger.closest("[hidden],[inert]")
      ) {
        return;
      }
    } else if (document.hidden || !canOpenHistory.value) {
      return;
    }
    const snapshot = captureExportHistory();
    if (!snapshot || snapshot.rows.length > roomExportMaxRounds) return;
    let url: string | undefined;
    let link: HTMLAnchorElement | undefined;
    try {
      const markdown = formatRoomHistory(snapshot.owner, snapshot.rows, s.language === "en");
      if (markdown === undefined) {
        s.notify(
          tr("当前历史超出导出范围或内容未核实，没有生成文件。", "History is too large or unverified. No file was created."),
        );
        return;
      }
      url = URL.createObjectURL(new Blob([markdown], { type: "text/markdown;charset=utf-8" }));
      link = document.createElement("a");
      link.href = url;
      link.download = "chatcoder-room-" + snapshot.owner.room + "-history.md";
      link.hidden = true;
      document.body.appendChild(link);
      link.click();
    } catch {
      s.notify(tr("无法启动本地下载。", "Could not start the local download."));
    } finally {
      link?.remove();
      if (url) {
        const release = url;
        window.setTimeout(() => URL.revokeObjectURL(release), 1000);
      }
    }
  }

  function replyName(agent: string) {
    return Object.prototype.hasOwnProperty.call(names, agent) ? names[agent as keyof typeof names] : tr("回复", "Reply");
  }

  type LoadedFindOwner = {
    page: NonNullable<typeof page.value>;
    workspace: number | null;
    session: number | null;
    proof: NonNullable<ReturnType<typeof captureExportHistory>>;
  };
  const loadedFind = shallowRef<LoadedFindOwner>();
  const loadedTerm = ref("");
  const loadedHit = shallowRef<LoadedRoomHit>();
  const loadedTextNodes = new WeakMap<Round, WeakMap<Round | Job, HTMLElement>>();
  let loadedMove = 0;
  let loadedAlive = true;
  let pointedLoadedRoom: { view: HTMLElement; page: NonNullable<typeof page.value> } | undefined;
  const loadedRefusal = ref(false);

  const loadedSearchRoom = computed(
    () =>
      canOpenHistory.value &&
      s.commands === false &&
      !lane.value &&
      !s.loading &&
      !!page.value &&
      !busy.value &&
      !reading.value &&
      !older.value &&
      !failure.value,
  );
  const loadedShape = computed(() => (loadedSearchRoom.value ? loadedRoomShape(page.value?.rounds) : "empty"));
  const loadedAvailable = computed(() => loadedShape.value === "ready");

  function captureBoundedSearch() {
    if (!loadedSearchRoom.value || loadedRoomShape(page.value?.rounds) !== "ready") return;
    return captureExportHistory();
  }
  const loadedMatches = computed(() => findLoadedRoomText(loadedFind.value?.proof.rows ?? [], loadedTerm.value));
  const loadedHits = computed(() => (loadedMatches.value.kind === "matches" ? loadedMatches.value.hits : []));
  const loadedIndex = computed(() => (loadedHit.value ? loadedHits.value.indexOf(loadedHit.value) : -1));

  const findEditing =
    "input,textarea,select,[role='combobox'],[role='textbox'],[contenteditable]:not([contenteditable='false']),.monaco-editor,.xterm";
  const findOverlays = ".n-modal,[role='dialog'],[aria-modal='true'],.n-popover,.n-dropdown-menu,.n-base-select-menu,.n-popconfirm";

  function findElementVisible(element: HTMLElement | null | undefined) {
    return (
      !!element?.isConnected &&
      !element.closest("[hidden],[inert],[aria-hidden='true']") &&
      element.getClientRects().length > 0 &&
      getComputedStyle(element).visibility === "visible"
    );
  }
  function findSurface() {
    return (
      loadedAlive &&
      document.visibilityState === "visible" &&
      findElementVisible(roomView.value) &&
      !Array.from(document.querySelectorAll<HTMLElement>(findOverlays)).some(findElementVisible)
    );
  }
  function ownsLoadedFind(owner: LoadedFindOwner) {
    if (
      s.commands !== false ||
      !loadedAvailable.value ||
      !findSurface() ||
      loadedFind.value !== owner ||
      page.value !== owner.page ||
      s.projectId !== owner.workspace ||
      s.sessionId !== owner.session
    ) {
      return false;
    }
    const proof = captureBoundedSearch();
    return (
      !!proof &&
      proof.owner.room === owner.proof.owner.room &&
      proof.owner.project === owner.proof.owner.project &&
      sameLoadedRoomRows(proof.rows, owner.proof.rows)
    );
  }
  function closeLoadedFind(restore = false) {
    const owner = loadedFind.value;
    const prior = document.activeElement;
    const view = roomView.value;
    const stamp = ++loadedMove;
    const returnFocus = restore && !!prior && loadedFindBox.value?.contains(prior);
    loadedFind.value = undefined;
    loadedTerm.value = "";
    loadedHit.value = undefined;
    loadedRefusal.value = false;
    if (returnFocus && owner && view) {
      void nextTick(() => {
        const control = view.querySelector<HTMLElement>("[data-room-loaded-find]");
        if (
          stamp === loadedMove &&
          !loadedFind.value &&
          roomView.value === view &&
          loadedAvailable.value &&
          findSurface() &&
          page.value === owner.page &&
          s.projectId === owner.workspace &&
          s.sessionId === owner.session &&
          (document.activeElement === prior || document.activeElement === document.body) &&
          findElementVisible(control)
        ) {
          control?.focus({ preventScroll: true });
        }
      });
    }
  }

  watch(
    [
      loadedAvailable,
      () => s.route,
      () => s.projectId,
      () => s.sessionId,
      () => s.commands,
      () => active.value?.id,
      () => active.value?.project,
      () => page.value,
    ],
    revokeLoadedFind,
    { flush: "sync" },
  );

  function revokeLoadedFind() {
    pointedLoadedRoom = undefined;
    if (loadedFind.value || loadedRefusal.value) closeLoadedFind();
    else ++loadedMove;
  }
  function hiddenHistory() {
    if (document.hidden) closeHistory();
    revokeLoadedFind();
  }
  function noteLoadedPointer(event: PointerEvent) {
    if (!event.isTrusted) return;
    pointedLoadedRoom = undefined;
    const view = roomView.value;
    const paper = page.value;
    const target = event.target;
    if (
      loadedAvailable.value &&
      view &&
      paper &&
      target instanceof Element &&
      view.contains(target) &&
      !target.closest(findEditing) &&
      !target.closest(findOverlays) &&
      findSurface()
    ) {
      pointedLoadedRoom = { view, page: paper };
    }
  }
  function checkLoadedFocus(event: FocusEvent) {
    const view = roomView.value;
    const target = event.target;
    if (!(target instanceof HTMLElement)) pointedLoadedRoom = undefined;
    else if (
      target !== document.body &&
      target !== view?.closest("main.app-main") &&
      (!view?.contains(target) || (target !== loadedFindInput.value && target.closest(findEditing)))
    ) {
      pointedLoadedRoom = undefined;
    }
    if (loadedFind.value && !findSurface()) revokeLoadedFind();
  }
  function openLoadedFind() {
    if (s.commands !== false || !loadedAvailable.value || !findSurface()) return false;
    let owner = loadedFind.value;
    if (owner && !ownsLoadedFind(owner)) {
      closeLoadedFind();
      return false;
    }
    if (!owner) {
      const proof = captureBoundedSearch();
      const currentPage = page.value;
      if (!proof || !currentPage) return false;
      loadedRefusal.value = false;
      loadedFind.value = owner = { page: currentPage, workspace: s.projectId, session: s.sessionId, proof };
    }
    const requested = owner;
    const prior = document.activeElement;
    const stamp = ++loadedMove;
    void nextTick(() => {
      if (stamp === loadedMove && ownsLoadedFind(requested) && document.activeElement === prior && findElementVisible(loadedFindInput.value)) {
        loadedFindInput.value?.focus({ preventScroll: true });
      }
    });
    return true;
  }
  function clickLoadedFind(event?: MouseEvent) {
    if (event) {
      const element = event.currentTarget;
      if (
        !event.isTrusted ||
        !(element instanceof HTMLElement) ||
        !roomView.value?.contains(element) ||
        !findElementVisible(element) ||
        !findSurface()
      ) {
        return;
      }
    }
    if (loadedFind.value) closeLoadedFind();
    else if (!openLoadedFind() && loadedAvailable.value) loadedRefusal.value = true;
  }
  function loadedFindShortcut(event: KeyboardEvent) {
    if (!isLoadedRoomFindKey(event) || s.commands !== false || !loadedAvailable.value) return;
    const target = event.target;
    const view = roomView.value;
    if (
      !view ||
      !(target instanceof HTMLElement) ||
      target !== document.activeElement ||
      !findElementVisible(target) ||
      target.closest(findOverlays)
    ) {
      return;
    }
    const within = view.contains(target);
    const editing = target !== loadedFindInput.value && !!target.closest(findEditing);
    const ambient = target === document.body || target === view.closest("main.app-main");
    const pointed = pointedLoadedRoom?.view === view && pointedLoadedRoom.page === page.value;
    if (!allowsLoadedFindFocus(within, editing, ambient, pointed) || !openLoadedFind()) return;
    event.preventDefault();
    event.stopPropagation();
  }
  function bindLoadedText(round: Round, job: Job | undefined, node: unknown) {
    if (!(node instanceof HTMLElement)) return;
    let entries = loadedTextNodes.get(round);
    if (!entries) loadedTextNodes.set(round, (entries = new WeakMap()));
    entries.set(job ?? round, node);
  }
  function changeLoadedTerm(event: Event) {
    const owner = loadedFind.value;
    const field = loadedFindInput.value;
    if (!owner || !field || event.target !== field || !ownsLoadedFind(owner)) return;
    ++loadedMove;
    loadedHit.value = undefined;
    loadedTerm.value = field.value;
  }
  function goLoadedHit(delta: 1 | -1, event: MouseEvent | KeyboardEvent) {
    const owner = loadedFind.value;
    const focus = event.currentTarget;
    if (
      !event.isTrusted ||
      !owner ||
      !(focus instanceof HTMLElement) ||
      !loadedFindBox.value?.contains(focus) ||
      !findElementVisible(focus) ||
      !ownsLoadedFind(owner)
    ) {
      return;
    }
    const hit = stepLoadedRoomHit(loadedHits.value, loadedHit.value, delta);
    if (!hit) return;
    const stamp = ++loadedMove;
    void nextTick(() => {
      if (
        stamp !== loadedMove ||
        !ownsLoadedFind(owner) ||
        !loadedHits.value.includes(hit) ||
        !loadedFindBox.value?.contains(document.activeElement)
      ) {
        return;
      }
      const body = loadedTextNodes.get(hit.round)?.get(hit.job ?? hit.round);
      const section = body?.closest<HTMLElement>("[data-round]");
      const expected = hit.job?.text ?? hit.round.prompt;
      const parts =
        hit.job && body?.classList.contains("desk-timeline")
          ? Array.from(body.querySelectorAll<HTMLElement>(".desk-answer"), (el) => el.textContent ?? "")
          : null;
      const matchedBody = parts
        ? parts.join("\n\n") === expected || parts.join("\n") === expected || parts.join("") === expected
        : body?.textContent === expected;
      if (!body || !section || !roomView.value?.contains(section) || section.dataset.round !== String(hit.round.id) || !findElementVisible(body) || !matchedBody) {
        return;
      }
      loadedHit.value = hit;
      body.scrollIntoView({ block: "center", behavior: "instant" });
    });
  }
  function loadedFindKeys(event: KeyboardEvent) {
    if (!event.isTrusted || event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey) {
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeLoadedFind(true);
    } else if (event.key === "Enter" && event.target === loadedFindInput.value && loadedHits.value.length) {
      event.preventDefault();
      event.stopPropagation();
      goLoadedHit(event.shiftKey ? -1 : 1, event);
    }
  }

  onMounted(() => {
    document.addEventListener("visibilitychange", hiddenHistory);
    document.addEventListener("focusin", checkLoadedFocus);
    document.addEventListener("pointerdown", noteLoadedPointer, true);
    window.addEventListener("keydown", loadedFindShortcut);
    window.addEventListener("blur", revokeLoadedFind);
  });
  onBeforeUnmount(() => {
    loadedAlive = false;
    closeHistory();
    revokeLoadedFind();
    document.removeEventListener("visibilitychange", hiddenHistory);
    document.removeEventListener("focusin", checkLoadedFocus);
    document.removeEventListener("pointerdown", noteLoadedPointer, true);
    window.removeEventListener("keydown", loadedFindShortcut);
    window.removeEventListener("blur", revokeLoadedFind);
  });

  return {
    tr,
    canOpenHistory,
    lane,
    outline,
    located,
    outlineBusy,
    locateBusy,
    historyError,
    historyFilter,
    historyPage,
    historyMatches,
    historyOptions,
    filterHistory,
    setHistoryPage,
    loadOutline,
    openHistory,
    closeHistory,
    locateRound,
    backToOutline,
    closeWithEscape,
    exportCount,
    exportHistory,
    roomExportMaxRounds,
    replyName,
    loadedFind,
    loadedTerm,
    loadedHit,
    loadedRefusal,
    loadedShape,
    loadedAvailable,
    loadedMatches,
    loadedHits,
    loadedIndex,
    loadedFindLimit,
    clickLoadedFind,
    closeLoadedFind,
    bindLoadedText,
    changeLoadedTerm,
    goLoadedHit,
    loadedFindKeys,
  };
}
