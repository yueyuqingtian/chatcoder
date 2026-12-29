/**
 * 旧首页浮窗锚定的是整块编辑区（包含示例行），不是 textarea 的边框。
 * 根据可视裁剪区保留完整标题，短窗滚动候选而非推动输入区。会话页面沿用现有锚点。
 */
export function fitHomePalette(layer:HTMLElement){
  const home=layer.closest<HTMLElement>(".es-home"),dock=layer.closest<HTMLElement>(".desk-new-task"),card=layer.offsetParent;
  if(!home||!dock||!(card instanceof HTMLElement))return ()=>{};
  let frame=0;
  const css=(k:string,value:number)=>{const v=value+"px";if(layer.style.getPropertyValue(k)!==v)layer.style.setProperty(k,v);};
  function measure(){
    frame=0;if(!home||!dock||!card||!layer.isConnected)return;
    const upper=dock.getBoundingClientRect().top,clip=home.getBoundingClientRect().top;
    const ceiling=Math.max(0,window.visualViewport?.offsetTop??0,clip);
    css("--shortcut-anchor-rise",Math.max(0,card.getBoundingClientRect().top+card.clientTop-upper));
    css("--shortcut-room",Math.max(64,Math.floor(upper-8-ceiling-3)));
  }
  const schedule=()=>{if(!frame)frame=requestAnimationFrame(measure);};
  const observer=new ResizeObserver(schedule);for(const n of [home,dock,card])observer.observe(n);
  home.addEventListener("scroll",schedule,{passive:true});window.addEventListener("resize",schedule);
  window.visualViewport?.addEventListener("resize",schedule);window.visualViewport?.addEventListener("scroll",schedule);measure();
  return ()=>{observer.disconnect();cancelAnimationFrame(frame);home.removeEventListener("scroll",schedule);
    window.removeEventListener("resize",schedule);window.visualViewport?.removeEventListener("resize",schedule);
    window.visualViewport?.removeEventListener("scroll",schedule);};
}
