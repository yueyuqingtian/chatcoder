"use strict";
const $=selector=>document.querySelector(selector);
const make=(tag,text,parent)=>{
  const el=document.createElement(tag);
  if(text!==undefined)el.textContent=text;
  if(parent)parent.appendChild(el);
  return el;
};
const list=proof.cases;
const compact=matchMedia("(max-width:900px)");
const mobile=matchMedia("(max-width:580px)");
const query=$("#query"), board=$("#board"), modal=$("#zoom");
const initial=list.find(x=>x.key===location.hash.slice(1));
let page=initial||list[0], width=mobile.matches?320:1390;
let merged=compact.matches, which=0, active, hits=list;
const buttons=new Map(), tabs=new Map(), labels=["兼容入口","默认入口"];
const nameOf=i=>String(i).padStart(2,"0");
const version="#" + proof.version + " · " + proof.build.index.slice(0,8);
make("strong",version,$("#version"));
make("span",proof.count+" 张图",$("#version"));
for(const entry of list){
  if(!tabs.has(entry.group)){
    const pane=make("section",undefined,$("#nav"));
    make("h2",entry.group,pane);
    tabs.set(entry.group,pane);
  }
  const link=make("button",entry.title,tabs.get(entry.group));
  link.onclick=()=>pick(entry);
  link.dataset.route=entry.key;
  buttons.set(entry,link);
}
const miss=make("p","没有匹配的页面",$("#nav"));
miss.hidden=true;
function drawer(show,restore=true){
  if(!compact.matches)show=false;
  $("aside").dataset.open=String(show);
  $("#catalog").setAttribute("aria-expanded",String(show));
  $("main").inert=show;
  if(show)query.focus();
  else if(restore&&compact.matches)$("#catalog").focus();
}
$("#catalog").onclick=()=>drawer(true);
$("#done").onclick=()=>drawer(false);
compact.addEventListener("change",()=>drawer(false,false));
document.addEventListener("pointerdown",e=>{
  if($("aside").dataset.open==="true"&&!$("aside").contains(e.target))drawer(false);
});
function find(){
  const word=query.value.trim().toLocaleLowerCase();
  hits=list.filter(p=>(p.key+" "+p.title+" "+p.group).toLocaleLowerCase().includes(word));
  buttons.forEach((b,p)=>b.hidden=!hits.includes(p));
  tabs.forEach((pane,g)=>pane.hidden=!hits.some(p=>p.group===g));
  miss.hidden=hits.length>0;
}
query.oninput=find;
query.onkeydown=e=>{
  if(e.isComposing||e.keyCode===229)return;
  if(e.key==="Enter"&&hits.length){e.preventDefault();pick(hits[0]);return;}
  if(e.key==="ArrowDown"&&hits.length){e.preventDefault();buttons.get(hits[0]).focus();}
};
$("#nav").onkeydown=e=>{
  if(e.isComposing||e.keyCode===229||e.altKey||e.ctrlKey||e.metaKey)return;
  const i=hits.findIndex(x=>buttons.get(x)===e.target);
  if(i<0)return;
  const next={ArrowDown:i+1,ArrowUp:i-1,Home:0,End:hits.length-1}[e.key];
  if(next===undefined)return;
  e.preventDefault();buttons.get(hits[(next+hits.length)%hits.length]).focus();
};
function chooseSize(w){
  active=page.views.reduce((choice,v)=>Math.abs(v.width-w)<Math.abs(choice.width-w)?v:choice);
  width=active.width;
  for(const btn of $("#sizes").children)btn.setAttribute("aria-pressed",String(+btn.dataset.w===width));
  $("#measures").textContent=active.width+" × "+active.height+" px · "+version;
  board.style.setProperty("--natural",active.width+"px");
  [$("#old img"),$("#new img")].forEach((img,i)=>{
    const src=active.pair[i];
    img.width=active.width;img.height=active.height;
    img.alt=page.title+" "+labels[i]+"，"+width+" 像素";
    img.src=src.url;
  });
  $("#hashes").replaceChildren();
  const lines=[
    ["构建",proof.version+" · 普通包 · "+proof.build.files+" 个文件"],
    ...(proof.source?[["源码输入 SHA-256",proof.source]]:[]),
    ["入口 SHA-256",proof.build.index],["资源树 SHA-256",proof.build.treeSha256],
    ...active.pair.map((e,i)=>[labels[i]+" SHA-256",e.sha])
  ];
  for(const [key,value] of lines){make("dt",key,$("#hashes"));make("dd",value,$("#hashes"));}
}
function pick(entry){
  page=entry;
  drawer(false);
  const index=list.indexOf(entry);
  for(const [p,b] of buttons){
    if(page===p)b.setAttribute("aria-current","page");
    else b.removeAttribute("aria-current");
  }
  if(!hits.includes(page)){query.value="";find();}
  if(!compact.matches)buttons.get(page).scrollIntoView({block:"nearest"});
  $("#name").textContent=entry.title;
  document.title=entry.title+" · ChatCoder "+version;
  $("#group").textContent=entry.group;
  $("#note").textContent=entry.look;
  $("#limit").textContent=entry.limit;
  $("#boundary").textContent=proof.version==="141"&&["models","subagents","policy"].includes(entry.key)
    ?"本版待核：模型供应商切换动效未触发，关联三页减弱动效操作组未执行。"
    :proof.boundary||"仅供视觉对照 · 状态图不代替操作测试。";
  $("#page").textContent=nameOf(index+1)+" / "+list.length;
  $("#prev").disabled=index===0;
  $("#next").disabled=index===list.length-1;
  $("#sizes").replaceChildren();
  for(const v of entry.views){
    const btn=make("button",v.width+"",$(".sizes"));
    btn.setAttribute("aria-label",v.width+" 像素");
    btn.dataset.w=String(v.width);
    btn.onclick=()=>chooseSize(v.width);
  }
  chooseSize(width);
  sync();
  window.scrollTo(0,0);
}
function advance(step){
  const e=list[list.indexOf(page)+step];
  if(e)pick(e);
}
$("#prev").onclick=()=>advance(-1);
$("#next").onclick=()=>advance(1);
function sync(){
  board.dataset.overlay=String(merged);
  $("#overlay").setAttribute("aria-pressed",String(merged));
  $("#pair").setAttribute("aria-pressed",String(!merged));
  $("#layer").hidden=!merged;
  board.style.setProperty("--divider",$("#reveal").value+"%");
}
$("#pair").onclick=()=>{merged=false;sync();};
$("#overlay").onclick=()=>{merged=true;sync();};
$("#reveal").oninput=sync;
function zoom(i){
  which=i;
  const img=$("#full");
  img.alt=page.title+" · "+labels[i];
  img.src=active.pair[i].url;
  img.width=active.width;img.height=active.height;
  $("#zoomtitle").textContent=img.alt+" · "+width+"px";
  $("#other").textContent="看"+labels[1-i];
  if(!modal.open)modal.showModal();
}
$("#old").onclick=()=>zoom(0);
$("#new").onclick=()=>zoom(1);
$("#other").onclick=()=>zoom(1-which);
$("#close").onclick=()=>modal.close();
document.addEventListener("keydown",e=>{
  if(e.isComposing||e.keyCode===229||e.ctrlKey||e.metaKey||e.altKey||e.defaultPrevented||modal.open)return;
  if(e.key==="Escape"){
    e.preventDefault();
    if(query.value){query.value="";find();query.focus();}
    else if(compact.matches)drawer(false);
    else buttons.get(page).focus();
    return;
  }
  if(e.target instanceof HTMLInputElement)return;
  if(e.key==="/"){
    e.preventDefault();if(compact.matches)drawer(true);query.focus();query.select();
  }else if(e.key==="ArrowLeft"||e.key==="ArrowRight"){
    e.preventDefault();advance(e.key==="ArrowRight"?1:-1);
  }
});
find();
pick(page);
