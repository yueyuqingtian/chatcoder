import { onBeforeUnmount, onMounted, ref, watch, type Ref } from "vue";

// 以真实的标签宽度判断是否需要菜单。菜单自身出现会挤占可用宽度，测算时扣除这一反馈。
export function usePanelTabStrip(
  strip: Ref<HTMLElement | null>, revision: () => unknown, change: (value: boolean) => void,
) {
  const marker = ref<{x:number;width:number}>();
  let overflow = false, raf = 0;
  let sizes: ResizeObserver | undefined, dragEnd: MutationObserver | undefined;
  const measure = () => {
    raf = 0;
    const el = strip.value;
    if (!el || !el.clientWidth || document.body.classList.contains("panel-dragging") || document.body.classList.contains("panel-animating")) return;
    const tabs = Array.from(el.querySelectorAll<HTMLElement>('[role="tab"]'));
    const active = tabs.find(tab => tab.getAttribute("aria-selected") === "true");
    if (active) {
      const x = active.offsetLeft, width = active.offsetWidth;
      if (marker.value?.x !== x || marker.value.width !== width) marker.value = {x,width};
    } else marker.value = undefined;
    const head = el.parentElement;
    const all = head?.querySelector<HTMLElement>('[data-panel-overflow]');
    const reserve = all?.offsetWidth ? all.offsetWidth + (parseFloat(getComputedStyle(all.parentElement!).columnGap) || 0) : 0;
    const gap = parseFloat(getComputedStyle(el).columnGap) || 0;
    const content = tabs.reduce((sum, tab) => sum + tab.offsetWidth, 0) + gap * Math.max(0,tabs.length-1);
    const next = tabs.length > 0 && content > el.clientWidth + reserve + 2;
    if (next !== overflow) {overflow = next; change(next);}
    if (next && active) {
      const edge = parseFloat(getComputedStyle(el).paddingInlineEnd) || 0;
      if (active.offsetLeft - edge < el.scrollLeft) el.scrollLeft = active.offsetLeft - edge;
      else if (active.offsetLeft + active.offsetWidth + edge > el.scrollLeft + el.clientWidth)
        el.scrollLeft = active.offsetLeft + active.offsetWidth + edge - el.clientWidth;
    }
  };
  function schedule(){if (!raf) raf = requestAnimationFrame(measure);}
  function observe(){
    sizes?.disconnect();
    if (strip.value) {
      sizes?.observe(strip.value);
      strip.value.querySelectorAll('[role="tab"]').forEach(tab => sizes?.observe(tab));
    }
    schedule();
  }
  onMounted(()=>{
    sizes = new ResizeObserver(schedule);
    dragEnd = new MutationObserver(schedule);
    dragEnd.observe(document.body, {attributes:true,attributeFilter:["class"]});
    observe();
  });
  watch(revision, observe, {flush:"post"});
  onBeforeUnmount(()=>{sizes?.disconnect();dragEnd?.disconnect();cancelAnimationFrame(raf);});
  function wheel(e:WheelEvent){
    const el=strip.value;
    if (!el || e.ctrlKey || !overflow || Math.abs(e.deltaX)>Math.abs(e.deltaY) || !e.deltaY) return;
    const pos = el.scrollLeft, max=el.scrollWidth-el.clientWidth;
    if (e.deltaY<0 ? pos<=0 : pos>=max-1) return;
    e.preventDefault();
    el.scrollBy({left:e.deltaY*(e.deltaMode===1?16:e.deltaMode===2?el.clientWidth:1),behavior:"instant"});
  }
  return {marker,wheel};
}
