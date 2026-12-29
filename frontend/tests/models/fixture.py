"""独立内存模型目录。禁止真实后端、登录、代理、凭据写入与非页面资源请求。"""
from pathlib import Path
from urllib.parse import unquote, urlsplit
import re
import runpy

api = runpy.run_path(str(Path(__file__).parents[1] / "workbench.browser.py"))["api"]


def provider(key, name, active=True):
    return dict(id=key, name=name, api_format="openai", base_url="https://sample.invalid/v1",
                is_active=active, has_api_key=False, model_count=0, proxy_mode="inherit",
                credential_count=0, active_credential_count=0)


def model(key, pid, name):
    return dict(id=key, name=name, provider_id=pid, provider="openai", api_format="openai",
                is_active=key % 2 == 1, is_multimodal=key % 3 != 0, context_window=128000,
                reasoning_efforts=["low", "medium", "high"] if key % 2 else [],
                source_type="manual", has_api_key=False)


class Catalog:
    def __init__(self, dist: Path):
        self.dist = dist.resolve()
        self.providers = [provider(1,"青屿工作区"), provider(2,"远岚 · 测试环境",False),
                          provider(3,"国际化与无空格超长名称工作区/"+"catalog-"*7)]
        self.providers[1].update(credential_count=3,active_credential_count=1)
        self.rows = {1:[model(i,1,"文稿助手-"+str(i).zfill(4)) for i in range(1,1201)],
                     2:[model(2101,2,"山岚对话")],3:[]}
        self.rows[1][1]["name"] = "实验室/"+("ModelNameWithoutBreak-"*5)+"02"
        self.writes, self.blocked, self.errors, self.reads = [], [], [], []
        self.fail, self.hold = None, None
        self.pending = None

    def install(self, page):
        page.route(re.compile(r"^https?://"), self.route)
        page.route_web_socket(re.compile(r"^wss?://"), lambda ws: None)
        page.on("pageerror", lambda e:self.errors.append(str(e)[:180]))
        page.set_default_timeout(8000)

    def block(self, route):
        self.blocked.append((route.request.method, urlsplit(route.request.url).path))
        return route.abort()

    def route(self, route):
        request = route.request
        url = urlsplit(request.url)
        path, verb = url.path, request.method
        if url.hostname != "local.ui":
            return self.block(route)
        if not path.startswith("/api/"):
            file = (self.dist / unquote(path.lstrip("/"))).resolve()
            if verb=="GET" and file.is_file() and file.is_relative_to(self.dist):
                return route.fulfill(path=file)
            return route.abort()
        if self.hold == (verb,path):
            self.hold = None
            self.pending = route
            return
        if self.fail == (verb,path):
            self.fail = None
            return route.fulfill(status=409,json={"detail":"合成失败"})
        if verb=="GET":
            self.reads.append(path)
            if path=="/api/providers":
                return route.fulfill(json=self.providers)
            if path=="/api/models":
                return route.fulfill(json=[])
            m = re.fullmatch(r"/api/providers/(\d+)/(credentials|models)",path)
            if m:
                data = self.rows[int(m[1])] if m[2]=="models" else []
                return route.fulfill(json=data)
            if path.startswith(("/api/providers/","/api/credentials","/api/models/")):
                return self.block(route)
            return route.fulfill(json=api(path, False))
        body = request.post_data_json if request.post_data else {}
        if set(body) & {"api_key","token","token_ref","password"}:
            return self.block(route)
        self.writes.append((verb,path,body))
        if path=="/api/providers/reorder" and verb=="POST":
            table={p["id"]:p for p in self.providers}
            assert set(body["ids"])==set(table)
            self.providers=[table[i] for i in body["ids"]]
            return route.fulfill(json={"ok":True,"updated":len(table)})
        if path=="/api/providers" and verb=="POST":
            p=provider(10,body["name"])
            p.update(body)
            self.rows[10]=[]
            self.providers.append(p)
            return route.fulfill(json=p)
        m=re.fullmatch(r"/api/providers/(\d+)(.*)",path)
        if m:
            pid, tail=int(m[1]),m[2]
            rows=self.rows[pid]
            p=next(p for p in self.providers if p["id"]==pid)
            if not tail and verb=="PATCH":
                p.update(body)
                return route.fulfill(json=p)
            if not tail and verb=="DELETE":
                self.providers.remove(p)
                return route.fulfill(json={"ok":True})
            if tail=="/models/batch" and verb=="PATCH":
                for item in rows:
                    if item["id"] in body["model_ids"]:
                        item.update({k:v for k,v in body.items() if k!="model_ids"})
                return route.fulfill(json=rows)
            if tail=="/models/batch-delete" and verb=="POST":
                rows[:]=[row for row in rows if row["id"] not in body["model_ids"]]
                return route.fulfill(json={"ok":True,"deleted":len(body["model_ids"])})
            if tail=="/scan" and verb=="POST":
                return route.fulfill(json={"models":[{"id":rows[0]["name"]},
                    {"id":"星屿新模型","context_window":256000},{"id":"不导入"}]})
            if tail=="/models" and verb=="POST":
                for value in body["models"]:
                    item=next((row for row in rows if row["name"]==value["name"]),None)
                    if item is None:
                        item=model(7000+len(rows),pid,value["name"])
                        rows.append(item)
                    item.update(value)
                return route.fulfill(json=rows)
        if path=="/api/models" and verb=="POST":
            pid=body["provider_id"]
            item=model(9001,pid,body["name"])
            item.update(body)
            self.rows[pid].append(item)
            return route.fulfill(json=item)
        m=re.fullmatch(r"/api/models/(\d+)",path)
        if m:
            key=int(m[1])
            for rows in self.rows.values():
                item=next((row for row in rows if row["id"]==key),None)
                if not item:
                    continue
                if verb=="PATCH":
                    item.update(body)
                    return route.fulfill(json=item)
                if verb=="DELETE":
                    rows.remove(item)
                    return route.fulfill(json={"ok":True})
        return self.block(route)
