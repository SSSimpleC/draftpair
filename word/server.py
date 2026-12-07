"""只监听本机的Word 工作台。"""
from __future__ import annotations

import errno
import secrets
import threading
from file_lock import file_lock
from contextlib import ExitStack
import sys
import json
import mimetypes
import os
import subprocess
import time
import traceback
import uuid
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, urlsplit
from urllib.request import ProxyHandler, build_opener
from zipfile import BadZipFile

from . import workspace as w
from .word_engine import read_image


WWW = Path(__file__).resolve().parent / "web"

DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
MAX_WORD = 128 * 1024 * 1024


class Handler(BaseHTTPRequestHandler):
    server_version = "DraftPairWord/1"

    def log_message(self, fmt, *args):
        if len(args) >= 2 and str(args[1]).startswith("5"):
            super().log_message(fmt, *args)

    def send(self, data, content_type, status=200, filename=None, etag=None):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "private, no-cache" if etag else "no-store")
        if etag:
            self.send_header("ETag", etag)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
        if filename:
            self.send_header("Content-Disposition", "attachment; filename*=UTF-8''" + quote(filename))
        self.end_headers()
        self.wfile.write(data)

    def reply(self, obj, status=200):
        self.send(w.json_bytes(obj), "application/json; charset=utf-8", status)

    def run_request(self, post):
        try:
            address = f"127.0.0.1:{self.server.server_port}"
            if self.headers.get("Host") != address:
                return self.reply({"error": "请从启动器给出的本机地址访问。"}, 403)
            origin = self.headers.get("Origin")
            if post and (origin not in (None, "http://" + address) or self.headers.get("Sec-Fetch-Site") == "cross-site"):
                return self.reply({"error": "请在本机 Word 网页中操作。"}, 403)
            url = urlsplit(self.path)
            q = {k: v[-1] for k, v in parse_qs(url.query, keep_blank_values=True).items()}
            if post:
                return self.write_route(url.path, q)
            return self.read_route(url.path, q)
        except (BrokenPipeError, ConnectionResetError):
            return
        except w.Conflict as exc:
            self.reply({"error": str(exc)}, 409)
        except (KeyError, ValueError, BadZipFile, TypeError) as exc:
            self.reply({"error": str(exc) or "文件或请求格式无效。"}, 400)
        except OSError as exc:
            self.reply({"error": "无法读写本机文件。请检查文件权限、可用空间和文件位置。" + str(exc)}, 500)
        except Exception:
            traceback.print_exc()
            self.reply({"error": "操作未完成，请查看启动终端中的错误信息。"}, 500)

    def do_GET(self):
        self.run_request(False)

    def do_POST(self):
        self.run_request(True)

    def read_route(self, route, q):
        if route == "/api/health":
            return self.reply(self.server.health)
        if route == "/api/instance":
            return self.reply({"instance": self.server.instance})
        if route.startswith("/api/"):
            with w.locked() as s:
                if route == "/api/state":
                    return self.reply(s)
                v = w.get_version(s, q.get("id", s["active"]))
            if route == "/api/document":
                return self.reply(w.document(v))
            if route == "/api/download":
                return self.send(w.archive_bytes(v), DOCX, filename=v["filename"])
            if route == "/api/media":
                part = q.get("part")
                picture = next((im for b in w.document(v)["blocks"] for im in b.get("images", [])
                                if im["part"] == part), None)
                if picture is None:
                    raise ValueError("找不到此稿件中的插图。")
                etag = '"' + picture["sha256"] + '"'
                if self.headers.get("If-None-Match") == etag:
                    self.send_response(304)
                    self.send_header("Cache-Control", "private, no-cache")
                    self.send_header("ETag", etag)
                    self.end_headers()
                    return
                # The model has verified the archive. Read just this member when
                # scrolling brings a lazy image into view; verify its own hash.
                mime, data = read_image(w.archive_path(v), part)
                if w.digest(data) != picture["sha256"]:
                    raise w.Conflict("插图与登记时不同，请检查该版本的 Word。")
                return self.send(data, mime, etag=etag)
        else:
            name = "index.html" if route == "/" else route.lstrip("/")
            if name == "review-base.css":
                return self.send((WWW.parents[1] / "style.css").read_bytes(), "text/css")
            if Path(name).name == name and not name.startswith(".") and (WWW / name).is_file():
                mime = mimetypes.guess_type(name)[0] or "application/octet-stream"
                data = (WWW / name).read_bytes()
                if name == "index.html":
                    data = data.replace(b"__WORKSPACE_ID__", self.server.workspace_id.encode("ascii"))
                return self.send(data, mime)
        return self.reply({"error": "找不到这个页面。"}, 404)

    def write_route(self, route, q):
        if route == "/api/stop":
            if not secrets.compare_digest(self.headers.get("X-DraftPair-Control", ""), self.server.token):
                return self.reply({"error": "需要本机启动器确认。"}, 403)
            self.reply({"stopping": True})
            threading.Thread(target=self.server.shutdown, daemon=True).start()
            return
        size = int(self.headers.get("Content-Length", "-1"))
        limit = MAX_WORD if route == "/api/import" else 8 * 1024 * 1024
        if not 0 <= size <= limit:
            return self.reply({"error": f"请将本次文件或请求控制在 {limit//1024//1024} MB 以内。"}, 413)
        if route != "/api/import" and self.headers.get_content_type() != "application/json":
            return self.reply({"error": "请求格式无效。"}, 415)
        data = self.rfile.read(size)
        with w.locked() as s:
            extra = {}
            if route == "/api/import":
                w.expect(s, int(q.get("revision", -1)))
                if q.get("mode", "base") not in ("base", "working", "import"):
                    raise ValueError("未知的导入方式。")
                w.import_word(s, data, q.get("name"), q.get("mode") == "working", q.get("parent"), sent_version=q.get("sent"))
            else:
                p = json.loads(data)
                if not isinstance(p, dict):
                    raise ValueError("请求格式无效。")
                if route == "/api/reveal":
                    v = w.get_version(s, p.get("version", s["active"]))
                    target = w.archive_path(v)
                    if v["id"] == s["active"]:
                        if not w.CURRENT.exists():
                            w.atomic(w.CURRENT, w.archive_bytes(v))
                        target = w.CURRENT
                    if sys.platform == "darwin":
                        subprocess.run(["open", "-R", str(target)], check=True)
                    elif os.name == "nt":
                        subprocess.Popen(["explorer.exe", "/select,", str(target)])
                    else:
                        subprocess.Popen(["xdg-open", str(target.parent)])
                    return self.reply({"state": s})
                w.expect(s, p.get("revision"))
                if route == "/api/note":
                    extra["id"] = w.note(s, p)
                elif route == "/api/delete-note":
                    w.delete_note(s, p.get("id"))
                elif route == "/api/submit":
                    extra["handoff"] = w.submit(s, p.get("version"), p.get("ids"))
                elif route == "/api/edit":
                    w.edit(s, p)
                elif route == "/api/stage":
                    w.stage(s, p.get("version"), p.get("edits"))
                elif route == "/api/adopt":
                    w.adopt(s, p.get("version"))
                else:
                    return self.reply({"error": "找不到这项操作。"}, 404)
        self.reply({"state": s, **extra})


def serve(open_browser=True):
    with w.locked() as s:
        if not w.CURRENT.exists():
            w.atomic(w.CURRENT, w.archive_bytes(w.get_version(s, s["active"])))
    run_file = w.RECORDS / "server.json"
    with ExitStack() as locks:
        try:
            locks.enter_context(file_lock(w.RECORDS / "server.lock", timeout=0))
        except BlockingIOError:
            opener = build_opener(ProxyHandler({}))
            for _ in range(12):
                try:
                    info = w.read_json(run_file)
                    with opener.open(info["url"] + "api/instance", timeout=1) as response:
                        reply = json.load(response)
                    if info["instance"] == reply.get("instance"):
                        with opener.open(info["url"] + "api/state", timeout=3) as response:
                            if json.load(response).get("active"):
                                break
                except (OSError, ValueError, KeyError):
                    pass
                time.sleep(0.2)
            else:
                raise w.Conflict("本目录还有一个启动窗口，但未能读取 Word 记录。请在原启动窗口按 Control+C，再双击打开。")
            print("Word 工作台已打开。", info["url"], flush=True)
            if open_browser:
                webbrowser.open(info["url"])
            return
        port = 0
        if run_file.exists():
            try:
                saved = urlsplit(w.read_json(run_file)["url"]).port
                port = saved if saved and saved >= 1024 else 0
            except (ValueError, KeyError, OSError):
                pass
        try:
            http = ThreadingHTTPServer(("127.0.0.1", port), Handler)
        except OSError as exc:
            if exc.errno != errno.EADDRINUSE:
                raise
            http = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        with http:
            http.daemon_threads = False
            from review import PROTOCOL
            http.health = dict(root=str(w.ROOT), data=str(w.RECORDS), pid=os.getpid(), protocol=PROTOCOL)
            http.token = secrets.token_hex(32)
            http.workspace_id = s["workspaceId"]
            http.instance = uuid.uuid4().hex
            url = f"http://127.0.0.1:{http.server_port}/"
            w.atomic(run_file, w.json_bytes(dict(url=url, instance=http.instance, pid=os.getpid(), control_token=http.token)))
            print("对稿 · DraftPair Word", url, "\n使用期间保留本窗口。按 Control+C 结束。", flush=True)
            if open_browser:
                webbrowser.open(url)
            try:
                http.serve_forever()
            except KeyboardInterrupt:
                pass
            finally:
                w.atomic(run_file, w.json_bytes(dict(url=url, instance=http.instance, pid=None)))
