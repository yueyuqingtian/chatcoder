"""MCP 目录握手夹具：仅支持 initialize 与分页 tools/list，不接收工具执行。"""
import json
import sys
import time


def request(name):
    row = json.loads(sys.stdin.readline())
    assert row["jsonrpc"] == "2.0" and row["method"] == name
    return row


def reply(req, result):
    print(json.dumps({"jsonrpc":"2.0", "id":req["id"], "result":result}), flush=True)


hello = request("initialize")
reply(hello, {"protocolVersion":hello["params"]["protocolVersion"],
              "serverInfo":{"name":"offline", "version":"1"}, "capabilities":{"tools":{}}})
request("notifications/initialized")
for part in range(2):
    listing = request("tools/list")
    assert (listing.get("params") or {}).get("cursor") == (None if part == 0 else "B")
    time.sleep(0.14)
    tool = {"name":"sample_" + str(part), "inputSchema":{"type":"object"}}
    result = {"tools":[tool]}
    if not part:
        result["nextCursor"]="B"
    reply(listing,result)
