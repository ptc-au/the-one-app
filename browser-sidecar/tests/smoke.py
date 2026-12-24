#!/usr/bin/env python3
"""Drives the built sidecar against a real Chromium and a page served from this file.

usage: smoke.py [SIDECAR_BINARY] [PNG_OUT]
"""
import base64, http.server, json, os, signal, struct, subprocess, sys, tempfile, threading, time

PAGE = b"""<!doctype html><title>Claims</title><style>body{font:16px sans-serif;height:3000px}</style>
<h1>New claim</h1><label>Amount <input id=a></label>
<label>PIN <input type=password value=hunter2></label>
<select aria-label=Team><option value=s>Systems<option value=f>Finance</select>
<button onclick="document.title='Saved '+a.value+' '+document.querySelector('select').value;console.log('saved',a.value)">Save</button>
<a href=/two>Next page</a><a href=/two target=_blank>New tab</a>
<form action=/found><input name=q aria-label=Find></form>
<script>onscroll=()=>console.log('scrolled');fetch('/data')</script>"""


# Never answers a screenshot once it spins.
SPIN = b"<title>Spin</title><script>setTimeout(()=>{const end=Date.now()+6000;while(Date.now()<end);},500)</script>"
BINARY = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(__file__), "../../bin/one-browser-sidecar")
CLOSED = "The browser closed unexpectedly. Reload to reopen."

# Pages that the sign-in window opened.
visits = []


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = {"/": PAGE, "/two": b"<title>Two</title><h1>Second</h1>", "/login": b"<title>Sign in</title>", "/spin": SPIN, "/found": b"<title>Found</title>"}.get(self.path.split("?")[0])
        self.send_response(200 if body else 404)
        self.send_header("content-type", "text/html")
        self.send_header("set-cookie", "seen=yes; Max-Age=3600")
        if self.path == "/login":
            self.send_header("set-cookie", "account=me; Max-Age=3600")
            visits.append("signed-in")
        self.end_headers()
        try:
            self.wfile.write(body or b"nothing")
        except BrokenPipeError:
            pass  # the page went away first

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


def descendants(pid):
    return [p for child in children(pid) for p in [child, *descendants(child)]]


def cmdline(pid):
    try:
        return open(f"/proc/{pid}/cmdline").read()
    except OSError:
        return ""


def all_gone(pids):
    """Killed processes take a moment to leave the process table."""
    deadline = time.time() + 3
    while left := [p for p in pids if os.path.exists(f"/proc/{p}")]:
        if time.time() > deadline:
            print("still running:", [cmdline(p)[:200] for p in left])
            return False
        time.sleep(0.05)
    return True


def timed(call, method, **params):
    start = time.monotonic()
    return call(method, **params), time.monotonic() - start


def recovery(site, data):
    """Navigations, stuck pages, crashes and signals must not freeze or orphan anything."""
    call = Sidecar(BINARY, data)
    t = call("tabs.open", profile="andre", url=site, width=400, height=300)["tab"]

    def ref(name):
        return next(n["ref"] for n in call("snapshot", tab=t)["nodes"] if n.get("ref") and n["name"] == name)

    slowest = 0
    for i in range(20):
        call("navigate", tab=t, url=site)
        since = call("screenshot", tab=t)["frame"] if i % 4 < 2 else ""
        if i % 2:
            call("reload", tab=t, wait=False)
        else:
            call("click", tab=t, ref=ref("Next page"), wait=False)
        _, took = timed(call, "screenshot", tab=t, since=since)
        slowest = max(slowest, took)
        # Let that page arrive, or it would abort the next `navigate`.
        while "data" not in call("screenshot", tab=t, since="old"):
            time.sleep(0.02)
    assert slowest < 0.2, f"a screenshot during a navigation took {slowest:.1f}s"
    for _ in range(10):
        call("navigate", tab=t, url=site)
        call("fill", tab=t, ref=ref("Find"), text="x")
        assert "/found" in call("press", tab=t, key="Enter")["url"], "Enter must wait for the page it opens"
    for scale in (1, 2, 1):
        png = base64.b64decode(call("screenshot", tab=t, width=400, height=300, scale=scale)["data"])
        assert struct.unpack(">II", png[16:24]) == (400 * scale, 300 * scale)

    stuck = call("tabs.open", profile="ptc", url=site + "spin")["tab"]
    time.sleep(0.7)
    reply, took = timed(call, "screenshot", tab=stuck, since="old")
    assert reply == {"frame": "old", "unchanged": True} and took < 2.5, (reply, took)
    assert timed(call, "screenshot", tab=stuck, since="old")[1] < 0.2, "a stuck page must hold others up only once"
    assert "data" in call("screenshot", tab=t, since="old")
    deadline = time.time() + 10
    while "data" not in call("screenshot", tab=stuck, since="old"):
        assert time.time() < deadline, "the page must draw again once it stops spinning"
        time.sleep(0.1)

    if sys.platform == "linux":
        main_of = lambda name: next(p for p in children(call.p.pid) if f"browser-profiles/{name}" in cmdline(p))
        os.kill(main_of("andre"), signal.SIGKILL)
        time.sleep(0.5)
        assert call.refused("screenshot", tab=t)["message"] == CLOSED
        assert [row["tab"] for row in call("tabs.list")] == [stuck], "one crash must not take the others along"
        assert call("tabs.open", profile="andre", url=site)["title"] == "Claims"
        for pid in descendants(main_of("ptc")):
            if "--type=renderer" in cmdline(pid):
                os.kill(pid, signal.SIGKILL)
        time.sleep(0.5)
        assert call.refused("screenshot", tab=stuck)["message"] == CLOSED
        assert [p["running"] for p in call("profile.list")] == [True, False], "no browser may stay without a tab"
    left = descendants(call.p.pid)
    call.p.terminate()
    assert call.p.wait(10) == 0
    assert all_gone(left), "the browser outlived a SIGTERM"

    if sys.platform == "darwin" or os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY"):
        call = Sidecar(BINARY, data)
        call("profile.sign_in", profile="ptc", url=site)
        left = descendants(call.p.pid)
        call.p.terminate()
        assert call.p.wait(15) == 0
        assert all_gone(left), "the sign-in window outlived a SIGTERM"
    print(f"ok: recovery, slowest screenshot during a navigation {slowest * 1000:.1f} ms")


def main():
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    site = f"http://127.0.0.1:{server.server_port}/"
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as data:
        call = Sidecar(BINARY, data)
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

        # Needs a screen, such as `xvfb-run`.
        if sys.platform == "darwin" or os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY"):
            call.refused("profile.sign_in", profile="ptc", url="file:///etc/passwd")
            call("tabs.open", profile="ptc", url=site)
            assert call("profile.sign_in", profile="ptc", url=site + "login")["signing_in"]
            window = children(call.p.pid)
            assert len(window) == 1, "the profile's own browser must close first"
            if sys.platform == "linux":
                args = open(f"/proc/{window[0]}/cmdline").read()
                assert "browser-profiles/ptc" in args
                for flag in ("--remote-debugging", "--disable-extensions", "--headless"):
                    assert flag not in args, args
            assert "sign-in window" in call.refused("tabs.open", profile="ptc", url=site)["message"]
            deadline = time.time() + 15
            while "signed-in" not in visits and time.time() < deadline:
                time.sleep(0.2)
            assert "signed-in" in visits, "the window never opened the page"
            time.sleep(1)  # for the answer to arrive
            call("profile.sign_in_done", profile="ptc")
            assert not children(call.p.pid), "the window must close"
            cookies = call("profile.export_cookies_for_seal", profile="ptc")["cookies"]
            assert "account" in [c["name"] for c in cookies], "the sign-in must stay in the profile"
            call("profile.sign_in", profile="ptc", url=site)
            os.kill(children(call.p.pid)[0], signal.SIGINT)
            deadline = time.time() + 10
            while call("profile.list")[1]["signing_in"] and time.time() < deadline:
                time.sleep(0.2)
            assert not call("profile.list")[1]["signing_in"], "closing the window by hand also ends it"
            print("ok: sign-in window")

        call("tabs.open", profile="andre", url=site)
        left = children(call.p.pid)
        call.p.stdin.close()
        assert call.p.wait(10) == 0
        assert all_gone(left), "the browser outlived the sidecar"
        recovery(site, data)
    print("ok: browser-sidecar smoke")


main()
