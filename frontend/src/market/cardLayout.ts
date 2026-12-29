/** 分组网格共享滚动容器。窗口只在跨行、尺寸或记录数变化时重发。
 * 键盘目标按真实列数定位，不根据视口猜测；焦点落点由各渲染器在提交后执行。 */
export const gridThreshold=72;
export type GridSize={columns:number;stride:number;first:number;visible:number};
export const initialGrid:GridSize={columns:3,stride:202,first:0,visible:5};
export function cardSlice(total:number,{columns,stride,first,visible}:GridSize){
  if(total<=gridThreshold)return {start:0,end:total,before:0,after:0};
  const rows=Math.ceil(total/columns),block=visible+8;
  const start=Math.max(0,Math.min(first-4,rows-block)),end=Math.min(rows,start+block);
  return {start:start*columns,end:Math.min(total,end*columns),before:start*stride,after:(rows-end)*stride};
}

export function observeCardGrid(grid:HTMLElement,readCount:()=>number,render:(size:GridSize)=>void,focus:(index:number)=>void){
  const root=grid.closest<HTMLElement>(".market-scroll");
  let dims=initialGrid,frame=0,alive=true;
  function measure(){
    if(!alive||!root||!root.clientHeight)return;
    const css=getComputedStyle(grid);
    const columns=Math.max(1,css.gridTemplateColumns.trim().split(/\s+/).length);
    const stride=(parseFloat(css.gridAutoRows)||188)+(parseFloat(css.rowGap)||14);
    const visible=Math.max(1,Math.ceil(root.clientHeight/stride));
    const first=readCount()<=gridThreshold?0:Math.floor((root.getBoundingClientRect().top-grid.getBoundingClientRect().top)/stride);
    if(columns===dims.columns&&stride===dims.stride&&first===dims.first&&visible===dims.visible)return;
    render(dims={columns,stride,first,visible});
  }
  function schedule(){
    if(!alive||frame||readCount()<=gridThreshold)return;
    frame=requestAnimationFrame(()=>{frame=0;measure();});
  }
  function changed(){
    if(!alive)return;
    if(readCount()<=gridThreshold)measure();else schedule();
  }
  function move(e:KeyboardEvent){
    if(e.isComposing||e.keyCode===229||e.altKey||e.ctrlKey||e.metaKey||e.shiftKey||e.defaultPrevented)return;
    if(!(e.target instanceof HTMLElement)||!e.target.hasAttribute("data-at")||!root)return;
    const i=Number(e.target.dataset.at),count=readCount(),{columns,stride,visible}=dims;
    if(!count||!Number.isInteger(i)||i<0||i>=count)return;
    const target=e.key==="Home"?0:e.key==="End"?count-1:e.key==="ArrowRight"?i+1:e.key==="ArrowLeft"?i-1:
      e.key==="ArrowDown"?i+columns:e.key==="ArrowUp"?i-columns:null;
    if(target==null)return;
    e.preventDefault();
    const index=Math.min(count-1,Math.max(0,target));
    const {start,end}=cardSlice(count,dims);
    if(index<start||index>=end){
      const first=Math.max(0,Math.floor(index/columns)-Math.floor(visible/2));
      root.scrollTop+=grid.getBoundingClientRect().top-root.getBoundingClientRect().top+first*stride;
      render(dims={...dims,first});
    }
    focus(index);
  }
  const observer=new ResizeObserver(changed);
  if(root)observer.observe(root);
  observer.observe(grid);
  const parent=grid.closest(".market-inner");
  if(parent)observer.observe(parent);
  root?.addEventListener("scroll",schedule,{passive:true});
  grid.addEventListener("keydown",move);
  measure();
  return {changed,dispose(){
    alive=false;observer.disconnect();cancelAnimationFrame(frame);
    root?.removeEventListener("scroll",schedule);grid.removeEventListener("keydown",move);
  }};
}
