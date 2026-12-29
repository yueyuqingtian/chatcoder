/** 月初是哪周就标在哪周。53 周会覆盖两个同名月份，优先保留最近连续的十二个月。 */
export function heatAxis(cells:ReadonlyArray<{key:string;future:boolean}>){
  const ticks:{col:number;month:string;number:string}[]=[];
  for(let i=0;i<cells.length;i++){
    const day=cells[i];
    if(day.future)break;
    // 少数闰年边界从 2 号开始且合计只有 12 个月，第一列仍是必要的锚点。
    if(i===0||day.key.endsWith("-01")){
      ticks.push({col:Math.floor(i/7),month:day.key.slice(0,7),number:day.key.slice(5,7)});
    }
  }
  const months=ticks.slice(-12);
  // 所有标签使用同一对齐线，避免末月单独右对齐碰撞前一月。
  const last=months.at(-1)?.col??0;
  const align=last===52?"end":last>=50?"center":"start";
  return {months,align};
}
