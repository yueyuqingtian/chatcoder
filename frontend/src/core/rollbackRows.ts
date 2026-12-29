/** 只对用户点开的可回滚文件计算；与旧预览完全同序，超过原阈值仍按行位置比较。 */
export type DiffRow={type:"same"|"del"|"add";line:string};
export type CompareFile={before:string|null;after:string|null};
export function rollbackRows({before,after}:CompareFile):DiffRow[]{
  const a=(before??"").split("\n");
  const b=(after??"").split("\n");
  const n=a.length,m=b.length;
  const out:DiffRow[]=[];
  if(n*m>100_000){
    const len=Math.max(n,m);
    for(let k=0;k<len;k++){
      const left=a[k]??"",right=b[k]??"";
      if(left===right)out.push({type:"same",line:left});
      else{
        if(left!=="")out.push({type:"del",line:left});
        if(right!=="")out.push({type:"add",line:right});
      }
    }
    return out;
  }
  // 旧表每行一个数组，99,999×1 时大量分配。LCS 上限 min(n,m)<=316。
  const stride=m+1;
  const dp=new Uint16Array((n+1)*stride);
  for(let i=n-1;i>=0;i--){
    const row=i*stride;
    for(let j=m-1;j>=0;j--){
      const k=row+j;
      dp[k]=a[i]===b[j]?dp[k+stride+1]+1:Math.max(dp[k+stride],dp[k+1]);
    }
  }
  let i=0,j=0;
  while(i<n&&j<m){
    const k=i*stride+j;
    if(a[i]===b[j]){
      out.push({type:"same",line:a[i++]});j++;
    }else if(dp[k+stride]>=dp[k+1])out.push({type:"del",line:a[i++]});
    else out.push({type:"add",line:b[j++]});
  }
  while(i<n)out.push({type:"del",line:a[i++]});
  while(j<m)out.push({type:"add",line:b[j++]});
  return out;
}
