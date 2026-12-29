/** A card may remain mounted in virtual overscan or below closed details. */
export function observeSavedToolCard(card:HTMLElement,leave:()=>void){
  const viewportRoot=card.closest<HTMLElement>(".ntr-flow");
  if(!viewportRoot||card.closest("[data-native-embedded]"))return;
  const flow:HTMLElement=viewportRoot;
  const ancestors:HTMLElement[]=[];
  for(let item:HTMLElement|null=card;item;item=item.parentElement)ancestors.push(item);
  let stale=false;
  function visible(){
    if(!card.isConnected||card.closest(".ntr-flow")!==flow||ancestors.some((item,index)=>
      item.parentElement!==(ancestors[index+1]??null)||item.hidden||item.inert||
      item instanceof HTMLDetailsElement&&!item.open))return false;
    const rect=card.getBoundingClientRect(),viewport=flow.getBoundingClientRect();
    return Math.min(rect.bottom,viewport.bottom,window.innerHeight)>Math.max(rect.top,viewport.top,0)&&
      Math.min(rect.right,viewport.right,window.innerWidth)>Math.max(rect.left,viewport.left,0);
  }
  if(!visible())return;
  const changed=new MutationObserver(records=>{if(records.length)invalidate();});
  for(const item of ancestors)changed.observe(item,{attributes:true,attributeFilter:["open","hidden","inert"]});
  const intersection=new IntersectionObserver(entries=>{
    if(entries.some(entry=>!entry.isIntersecting||entry.intersectionRect.width<=0||
      entry.intersectionRect.height<=0))invalidate();
  },{root:flow});
  intersection.observe(card);
  function check(){if(!visible())invalidate();}
  flow.addEventListener("scroll",check,{passive:true});
  window.addEventListener("resize",check,{passive:true});
  function dispose(){
    stale=true;changed.disconnect();intersection.disconnect();
    flow.removeEventListener("scroll",check);window.removeEventListener("resize",check);
  }
  function invalidate(){
    if(stale)return;
    dispose();
    leave();
  }
  return {
    current(){
      // Consume records before fetch/writeback so a same-task collapse/reopen does not renew this view.
      if(!stale&&(changed.takeRecords().length||intersection.takeRecords().some(entry=>!entry.isIntersecting||
        entry.intersectionRect.width<=0||entry.intersectionRect.height<=0)||!visible()))invalidate();
      return !stale;
    },
    dispose,
  };
}
