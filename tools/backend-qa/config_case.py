"""工作区和工程规则面板：两个独立配置，不读系统用户目录。"""
from urllib.parse import quote
import json

async def verify(req,root):
    folder=root/"workspace"
    key=str(folder.resolve())
    path=quote(key,safe="")
    global_path="settings/global"
    defaults=await req("GET",global_path)
    assert len(defaults)==83 and "other" not in defaults
    await req("PUT",global_path,{"language":"en","terminal_shell":"PWSH","show_todos":False,
        "auto_compact_threshold_ratio":0.846,"agent_tool_temperature":3.2,"agent_max_output_tokens":130000,
        "task_notify_mode":"OFF","queue_message_mode":"bad","max_concurrent_subagents":42,
        "context_sanitize_keywords":["  alpha   beta ","ALPHA BETA","文档","  "],
        "tool_card_default_form":"expanded","tool_card_section_defaults":{"process":True,"unknown":False,"git":False,"bgtask":True},
        "workflow_conflict_policy":"ask","workflow_max_parallel_nodes_per_flow":9,
        "workflow_max_concurrent_global":9,"workflow_token_budget_per_run":1456,
        "collab_handoff_rounds":40,"collab_member_timeout_sec":-8,"agent_retry_intervals":"0，2、0.2 4;9999;xx",
        "approval_explain_model_id":9,"approval_explain_reasoning_effort":"high","unknown_field":"not-saved"})
    options=await req("GET",global_path)
    assert options["agent_tool_temperature"]==2.0 and options["agent_max_output_tokens"]==128000
    assert options["context_sanitize_keywords"]==["alpha beta","文档"]
    assert options["agent_retry_intervals"]=="0,2,0.2,4"
    assert options["auto_compact_threshold_ratio"]==0.85 and options["task_notify_mode"]=="off"
    assert (await req("GET","workflows/limits"))["global"]==9
    assert (await req("GET","runtime/limits"))["max_concurrent_subagents"]==30
    cleared=await req("PUT",global_path,{"auto_compact_threshold_ratio":0.2,
        "approval_explain_model_id":None,"approval_explain_reasoning_effort":None,
        "context_sanitize_keywords":None,"tool_card_default_form":"bad","workflow_conflict_policy":"bad"})
    assert cleared["context_sanitize_keywords"]==defaults["default_context_sanitize_keywords"]
    assert cleared["auto_compact_threshold_ratio"]==0.85
    await req("GET",global_path)
    await req("GET","settings/terminal/options")
    base="settings/workspace"
    got=await req("GET",base)
    assert got["exists"] and got["workspace_root"]==key,got
    await req("PUT",base,{})
    await req("PUT",base,{"workspace_root":str(folder/"w0")})
    assert (await req("GET",base))["workspace_root"]==str(folder/"w0")
    work="settings/rules/workdir"
    ai="settings/ai-rules"
    await req("GET",ai)
    await req("PUT",ai,{"global_rules":"TEST GLOBAL","workdir_rules":"TEST W0","enabled_sources":[]})
    after=await req("GET",ai)
    assert all(not s["enabled"] for s in after["sources"])
    assert after["workdir_rules"]=="TEST W0" and after["global_rules"]=="TEST GLOBAL"
    assert (await req("GET",ai+"?project_path="+path))["workdir_rules"]==""
    await req("PUT",work+"?project_path="+path,{"rules":"TEST BASE"})
    assert (await req("GET",work))["rules"]=="TEST W0"
    assert (await req("GET",work+"?project_path="+path))["rules"]=="TEST BASE"
    await req("PUT",base,{"workspace_root":key})
    assert (await req("GET",work))["rules"]=="TEST BASE"
    rule=await req("PUT",ai,{"enabled_sources":["cursor","codex","cursor"],"project_path":key})
    assert [r["source"] for r in rule["sources"] if r["enabled"]]==["codex","cursor"]
    for suffix in ["group/95","group/label%2Fchild"]:
        url="settings/rules/"+suffix
        await req("GET",url)
        body={"rules":"合成\n"+suffix}
        await req("PUT",url,body)
        assert (await req("GET",url))["rules"]==body["rules"]
        await req("PUT",url,{})
        assert (await req("GET",url))["rules"]==""
    out=await req("GET",ai+"/scan?path="+path)
    assert len(out)>=5 and {row["source"] for row in out} >= {"codex","claude","cursor","gemini"},out
    await req("GET",ai+"/scan?path="+path+"%2Fmissing-folder")
    await req("GET","utils/scan-rules-docs")
    await req("GET","utils/scan-rules-docs?path="+path)
    await req("GET","utils/scan-rules-docs?path="+path+"%2Fmissing-folder")


def verify_files(root):
    def data(name):
        return json.loads((root/(name+".config.json")).read_text(encoding="utf-8-sig"))
    left,right=data("python"),data("candidate")
    assert left==right,(set(left)-set(right),set(right)-set(left),[k for k in left if left[k]!=right.get(k)])
    assert "unknown_field" not in right and "context_sanitize_keywords" not in right
    assert left["ai_rules_enabled"]==["cursor","codex"]
    assert left["other"]=={"kind":"do-not-change"}
