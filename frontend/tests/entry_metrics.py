"""真实 index.html 的输入与帧探针。只观察合成对话，不向产品包注入测试入口。"""
BEGIN = """async () => {
  const flow=document.querySelector('.chat-panel .message-flow');
  const field=document.querySelector('.chat-panel textarea.composer-input');
  await document.fonts.ready;
  const frames=[], response=[], tasks=[];
  const observer=new PerformanceObserver(list=>tasks.push(...list.getEntries().map(e=>e.duration)));
  observer.observe({entryTypes:["longtask"]});
  let last=0, mounted=0, frame, min=null;
  function record(now){
    if(last)frames.push(now-last);
    last=now;
    const rows=flow.querySelectorAll(".message-flow-virtual-item").length;
    mounted=Math.max(mounted,rows);
    min=Math.min(min??rows,rows);
    frame=requestAnimationFrame(record);
  }
  function input(){
    const now=performance.now();
    requestAnimationFrame(()=>response.push(performance.now()-now));
  }
  field.addEventListener("input",input,{capture:true});
  frame=requestAnimationFrame(record);
  function percentile(values,q){
    const sorted=values.slice().sort((a,b)=>a-b);
    return Math.round(100*sorted[Math.max(0,Math.ceil(q*sorted.length)-1)])/100;
  }
  window.finishEntryProbe=()=>{
    cancelAnimationFrame(frame);
    field.removeEventListener("input",input,{capture:true});
    tasks.push(...observer.takeRecords().map(e=>e.duration));
    observer.disconnect();
    return {frames:frames.length,p95:percentile(frames,.95),p99:percentile(frames,.99),
      maxFrame:percentile(frames,1),longFrames:frames.filter(x=>x>50).length,longTasks:tasks.length,
      minRows:min,maxRows:mounted,liveElements:flow.querySelectorAll("*").length,
      inputs:response.length,firstFrameP50:percentile(response,.5),firstFrameMax:percentile(response,1),
      draftLength:field.value.length,focus:document.activeElement===field};
  };
}"""


class EntryProbe:
    def __init__(self, page):
        self.page = page
        page.locator(".chat-panel textarea.composer-input").first.focus()
        self.client = page.context.new_cdp_session(page)
        self.client.send("Performance.enable")
        page.evaluate(BEGIN)
        self.start = self.metrics()

    def metrics(self):
        return {m["name"]:m["value"] for m in self.client.send("Performance.getMetrics")["metrics"]}

    def step(self, event_index):
        # 八次实际键盘输入，间隔约 0.45 秒，只改本地草稿，不按发送。
        if event_index % 80 == 0 and event_index <= 640:
            self.page.keyboard.insert_text("草")

    def finish(self):
        report = self.page.evaluate("window.finishEntryProbe()")
        end = self.metrics()
        self.client.detach()
        for key in ("ScriptDuration", "TaskDuration", "LayoutDuration", "RecalcStyleDuration"):
            report[key] = round((end[key]-self.start[key])*1000, 3)
        assert report["focus"] and report["inputs"] == report["draftLength"] == 8, report
        assert report["frames"] and 0 < report["minRows"] <= report["maxRows"] <= 40, report
        return report
