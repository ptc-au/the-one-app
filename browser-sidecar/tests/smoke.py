#!/usr/bin/env python3
"""Drives the built sidecar against a real Chromium and a page served from this file.

usage: smoke.py SIDECAR_BINARY [PNG_OUT]
"""
import base64, http.server, json, os, struct, subprocess, sys, tempfile, threading

PAGE = b"""<!doctype html><title>Claims</title><style>body{font:16px sans-serif;height:3000px}</style>
<h1>New claim</h1><label>Amount <input id=a></label>
<label>PIN <input type=password value=hunter2></label>
<select aria-label=Team><option value=s>Systems<option value=f>Finance</select>
<button onclick="document.title='Saved '+a.value+' '+document.querySelector('select').value;console.log('saved',a.value)">Save</button>
<a href=/two>Next page</a><a href=/two target=_blank>New tab</a>
<script>onscroll=()=>console.log('scrolled');fetch('/data')</script>"""


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = {"/": PAGE, "/two": b"<title>Two</title><h1>Second</h1>"}.get(self.path)
        self.send_response(200 if body else 404)
        self.send_header("content-type", "text/html")
        self.send_header("set-cookie", "seen=yes; Max-Age=3600")
        self.end_headers()
        self.wfile.write(body or b"nothing")

    def log_message(self, *_):
        pass


class Sidecar:
    def __init__(self, binary, data):
        env = {**os.environ, "ONE_DATA_DIR": data}
        self.p = subprocess.Popen([binary], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env)
        self.n = 0

    def raw(self, method, **params):
        self.n += 1
        self.p.stdin.write(json.dumps({"jsonrpc": "2.0", "id": self.n, "method": method, "params": params}).encode() + b"\n")
        self.p.stdin.flush()
        reply = json.loads(self.p.stdout.readline())
        assert reply["id"] == self.n, reply
        return reply

    def __call__(self, method, **params):
        reply = self.raw(method, **params)
        assert "result" in reply, (method, reply)
        return reply["result"]

    def refused(self, method, **params):
        reply = self.raw(method, **params)
        assert "error" in reply, (method, reply)
        return reply["error"]


def children(pid):
    out = subprocess.run(["pgrep", "-P", str(pid)], capture_output=True, text=True).stdout.split()
    return [int(x) for x in out]


def main():
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    site = f"http://127.0.0.1:{server.server_port}/"
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as data:
        call = Sidecar(sys.argv[1], data)
        assert call.refused("Runtime.evaluate", expression="1")["code"] == -32601
        assert call.refused("tabs.open", profile="andre", url=site)["message"].startswith("No browser profile")
        call.refused("profile.create", profile="../up")
        call("profile.create", profile="andre")
        call("profile.create", profile="ptc")
        assert not children(call.p.pid), "no browser may run before the first tab"
        for bad in ("file:///etc/passwd", "javascript:alert(1)", "chrome://settings"):
            call.refused("tabs.open", profile="andre", url=bad)

        tab = call("tabs.open", profile="andre", url=site, width=900, height=600)
        assert tab["title"] == "Claims" and not tab["loading"], tab
        t = tab["tab"]
        browser = children(call.p.pid)
        assert len(browser) == 1
        args = open(f"/proc/{browser[0]}/cmdline").read() if sys.platform == "linux" else "remote-debugging-pipe"
        assert "remote-debugging-pipe" in args and "remote-debugging-port" not in args

        def ref(role, name):
            return next(n["ref"] for n in call("snapshot", tab=t)["nodes"] if n["role"] == role and n["name"] == name)

        shot = call("snapshot", tab=t)
        assert any(n["role"] == "heading" and n["name"] == "New claim" for n in shot["nodes"]), shot
        assert "hunter2" not in json.dumps(shot), "a password leaked into the snapshot"
        call("fill", tab=t, ref=ref("textbox", "Amount"), text="41")
        call("press", tab=t, key="Control+a")
        call("fill", tab=t, text="56")
        call("press", tab=t, key="3")
        call("fill", tab=t, ref=ref("combobox", "Team"), text="Finance")
        assert call("click", tab=t, ref=ref("button", "Save"))["title"] == "Saved 563 f"
        call("scroll", tab=t, dy=400)

        first = call("screenshot", tab=t)
        png = base64.b64decode(first["data"])
        assert png[:8] == b"\x89PNG\r\n\x1a\n" and struct.unpack(">II", png[16:24]) == (900, 600)
        assert call("screenshot", tab=t, since=call("screenshot", tab=t)["frame"])["unchanged"]
        assert any("saved 563" in row["text"] for row in call("console", tab=t))
        net = call("network", tab=t)
        assert any(r["url"].endswith("/data") and r["status"] == 404 for r in net), net

        assert call("click", tab=t, ref=ref("link", "Next page"))["title"] == "Two"
        assert call("back", tab=t)["url"] == site
        assert call("forward", tab=t)["url"].endswith("/two")
        assert call("navigate", tab=t, url=site)["title"] == "Claims"
        assert call("reload", tab=t)["title"] == "Claims"
        call("click", tab=t, ref=ref("link", "New tab"))
        assert len(call("tabs.list")) == 2, "a popup should become a tab"

        cookies = call("profile.export_cookies_for_seal", profile="andre")["cookies"]
        assert [c["value"] for c in cookies if c["name"] == "seen"] == ["yes"]
        assert call("profile.export_cookies_for_seal", profile="ptc")["cookies"] == [], "profiles must not share cookies"
        assert call("profile.import_sealed_cookies", profile="ptc", cookies=cookies)["imported"] == len(cookies)
        assert len(call("profile.export_cookies_for_seal", profile="ptc")["cookies"]) == len(cookies)
        assert [p["running"] for p in call("profile.list")] == [True, False]

        web = call("tabs.open", profile="andre", url="https://example.com/", width=1000, height=640)
        assert web["title"] == "Example Domain", web
        if len(sys.argv) > 2:
            open(sys.argv[2], "wb").write(base64.b64decode(call("screenshot", tab=web["tab"])["data"]))
        for row in call("tabs.list"):
            call("tabs.close", tab=row["tab"])
        assert not children(call.p.pid), "the browser must stop with its last tab"

        call("tabs.open", profile="andre", url=site)
        left = children(call.p.pid)
        call.p.stdin.close()
        assert call.p.wait(10) == 0
        assert not [p for p in left if os.path.exists(f"/proc/{p}")], "the browser outlived the sidecar"
    print("ok: browser-sidecar smoke")


main()
