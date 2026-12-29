"""固定一次性仓库的智能 HTTP 只读替身。只接收 Git 读协议，不接受远端写入。"""
from http.server import BaseHTTPRequestHandler


class Registry(BaseHTTPRequestHandler):
    def log_message(self,*args):
        pass

    def serve(self):
        server=self.server
        assert server.server_address[0]=="127.0.0.1"
        repo=server.repo
        assert repo.resolve()==repo and repo.is_dir()
        assert any(p.name.startswith("chatcoder-synthetic-") for p in repo.parents)
        routes={("GET","/catalog.git/info/refs?service=git-upload-pack"),
                ("POST","/catalog.git/git-upload-pack")}
        if (self.command,self.path) not in routes:
            self.send_error(404)
            return
        gate=getattr(server,"delay",None)
        if gate is not None and self.command=="GET":
            ready,proceed=gate
            ready.set()
            if not proceed.wait(12):
                self.send_error(503)
                return
        size=int(self.headers.get("Content-Length","0"))
        if not 0<=size<=1024*1024:
            self.send_error(413)
            return
        path,_,query=self.path.partition("?")
        extra={"GIT_PROJECT_ROOT":str(repo), "GIT_HTTP_EXPORT_ALL":"1",
               "REQUEST_METHOD":self.command,"REMOTE_ADDR":"127.0.0.1","QUERY_STRING":query,
               "PATH_INFO":"/.git/"+path.removeprefix("/catalog.git/"),
               "CONTENT_TYPE":self.headers.get("Content-Type",""),"CONTENT_LENGTH":str(size)}
        if self.headers.get("Git-Protocol") == "version=2":
            extra["HTTP_GIT_PROTOCOL"]="version=2"
        raw=server.git("http-backend",data=self.rfile.read(size),extra=extra)
        headers,sep,body=raw.partition(b"\r\n\r\n")
        assert sep
        entries=dict(row.split(": ",1) for row in headers.decode("ascii").splitlines() if ": " in row)
        status=int(entries.get("Status","200 OK").split(" ")[0])
        server.requests.append((self.command,status))
        self.send_response(status)
        self.send_header("Content-Type", entries.get("Content-Type","application/octet-stream"))
        self.send_header("Content-Length",str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError,ConnectionResetError,ConnectionAbortedError):
            pass
    do_GET=serve
    do_POST=serve
