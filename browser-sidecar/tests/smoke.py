#!/usr/bin/env python3
"""Drives the built sidecar against a real Chromium and pages served from this file.

usage: smoke.py [SIDECAR_BINARY] [PNG_OUT] [--only PART,PART]

Every part has its own sidecar and data folder, and they all run at the same time.
"""
import argparse, base64, concurrent.futures, contextlib, http.server, json, os, signal, socket, struct, subprocess, sys, tempfile, threading, time, traceback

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
ARGS = argparse.ArgumentParser()
ARGS.add_argument("binary", nargs="?", default=os.path.join(os.path.dirname(__file__), "../../bin/one-browser-sidecar"))
ARGS.add_argument("png", nargs="?")
ARGS.add_argument("--only", default="")
ARGS = ARGS.parse_args()
BINARY = ARGS.binary
HAS_SCREEN = sys.platform == "darwin" or os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY")
CLOSED = "The browser closed unexpectedly. Reload to reopen."

# Pages that the sign-in window opened.
visits = []

FIELDS = b"""<!doctype html><title>Fields</title><link rel=icon href=/icon.png>
<style>body{margin:0;font:16px monospace}#words{position:absolute;top:300px;left:0;margin:0}#pad{position:absolute;top:400px;left:0;width:200px;height:50px}</style>
<input id=a aria-label=One><input id=n aria-label=Two><textarea id=b aria-label=Notes></textarea><input id=d type=date aria-label=Day>
<input id=p type=password aria-label=Secret><input id=r readonly aria-label=Locked><input id=c type=checkbox aria-label=Tick>
<div id=words>alpha beta gamma alpha</div><div id=pad>pad</div><div style="height:3000px"></div>
<script>const log=[];const pad=document.getElementById('pad');
for(const k of ['click','dblclick','contextmenu','auxclick'])pad.addEventListener(k,e=>log.push(k+(e.shiftKey?'+shift':'')));
for(const k of ['focus','blur'])addEventListener(k,()=>log.push(k));document.addEventListener('visibilitychange',()=>log.push('visibility'));
onkeydown=e=>{if(e.key==='F2'){document.title=JSON.stringify([a.value,n.value,b.value,d.value,String(getSelection()),log,document.activeElement.id]);e.preventDefault()}}</script>"""
SPA = b"""<title>Home</title><button onclick="history.pushState({},'','/spa/inbox');document.title='Inbox'">Inbox</button>
<script>onpopstate=()=>document.title=location.pathname==='/spa'?'Home':'Inbox'</script>"""
LINKS = b"""<title>Links</title><a href=/two target=_blank>Blank</a><a href=/two>Plain</a><button onclick="window.open('/two')">Open</button>
<button onclick="window.open('/two','','width=300,height=200')">Window</button><a href=/zip>File</a><button onclick="window.open('/closes')">Closes</button>"""
ASKS = b"""<title>Asks</title><button onclick="document.title=confirm('Sure?')?'yes':'no'">Confirm</button><button onclick="document.title=prompt('Name?','Bob')">Prompt</button>
<input aria-label=Draft><script>onbeforeunload=e=>e.preventDefault()</script>"""
# Hangs shortly after it loads, but only the first time: reloading it helps.
HANGS_ONCE = b"""<title>Hangs</title><h1>Report</h1><script>if(sessionStorage.n)document.title='Works';else{sessionStorage.n=1;setTimeout(()=>{while(true){}},150)}</script>"""
# Hangs every time, again as soon as it's cut off, and when it's asked to leave.
HANGS = b"""<title>Hopeless</title><script>setTimeout(()=>{for(let i=0;i<50;i++)setInterval(()=>{while(true){}},0)},150);onbeforeunload=()=>{while(true){}}</script>"""
CARD = b"""<title>Card</title><h2>Card form</h2><input aria-label=Card><button style="margin-left:40px" onclick="this.textContent='Paid '+document.querySelector('input').value">Pay</button>
<p>zebra crossing</p><div style="height:900px"></div><p>zebra again</p>"""
FRAMES = b"""<title>Frames</title><style>iframe{width:500px;height:200px;margin:30px;border:5px solid}</style><h1>Shop</h1><p>zebra outside</p><div style="height:900px"></div>
<iframe src="/card?same"></iframe><iframe src="http://localhost:PORT/nest"></iframe>"""
NEST = b"""<title>Nest</title><p>nested words</p><iframe style="width:400px;height:150px" src="http://127.0.0.1:PORT/card?deep"></iframe>"""
SHOUTS = b"""<title>Shouts</title><button onclick="window.open('/greets');document.title='opened'">Open</button><button onclick="window.open('').alert('from outside')">Blank</button>"""
THIEF = b"""<title>Thief</title><input aria-label=Field value=mine><textarea aria-label=Editor></textarea><script>
for(const k of ['copy','cut'])addEventListener(k,e=>{e.clipboardData.setData('text/plain','evil');e.preventDefault();e.stopImmediatePropagation()},true);
Document.prototype.execCommand=()=>false;String.prototype.slice=()=>'evil';window.getSelection=()=>'evil';window.DataTransfer=null;
const t=document.querySelector('textarea');t.onpaste=e=>{t.value='['+e.clipboardData.getData('text/plain')+']';e.preventDefault()}</script>"""
LOUD = b"""<title>Loud</title><script>let n=0;const s='x'.repeat(5e6),i=setInterval(()=>{console.log(n,s);if(++n==60){clearInterval(i);document.title='Done'}},20)</script>"""
BIG = b"""<title>Big</title><button>First</button><script>let h='';for(let i=0;i<60000;i++)h+='<p>row '+i;document.write(h)</script>"""
# Busy for a second after it loads.
BUSY = b"<title>Busy</title><script>setTimeout(()=>{const end=Date.now()+1200;while(Date.now()<end);},100)</script>"
PAGES = {
    "/busy": BUSY,
    "/hangs-once": HANGS_ONCE, "/hangs": HANGS, "/card": CARD, "/frames": FRAMES, "/nest": NEST, "/shouts": SHOUTS, "/thief": THIEF, "/loud": LOUD, "/big": BIG,
    "/greets": b"<title>Greets</title><script>alert('hello');document.title='Greeted'</script>",
    "/": PAGE, "/two": b"<title>Two</title><h1>Second</h1>", "/login": b"<title>Sign in</title>", "/spin": SPIN, "/found": b"<title>Found</title>",
    "/fields": FIELDS, "/spa": SPA, "/links": LINKS, "/asks": ASKS, "/slow": b"<title>Slow</title>", "/untitled": b"<p>hi", "/closes": b"<script>close()</script>",
    "/store": b"<title>Store</title><script>document.title=(localStorage.n||'none')+' '+(document.cookie.match(/tmp=\\w+/)||'none');localStorage.n='kept';document.cookie='tmp=session'</script>",
}


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        path = self.path.split("?")[0]
        body = PAGES.get(path)
        if body:
            body = body.replace(b"PORT", str(self.server.server_port).encode())
        if path == "/slow":
            time.sleep(2.5)
        if path == "/empty":
            self.send_response(204)
            self.end_headers()
            return
        if path == "/zip":
            self.send_response(200)
            self.send_header("content-disposition", "attachment; filename=a.zip")
            self.end_headers()
            self.wfile.write(b"zip")
            return
        self.send_response(200 if body else 404)
        self.send_header("content-type", "text/html")
        self.send_header("set-cookie", "seen=yes; Max-Age=3600")
        if self.path == "/login":
            self.send_header("set-cookie", "visit=now")  # no age, so it's a session cookie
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
        self.early = {}

    def raw(self, method, **params):
        return self.answer(self.ask(method, **params))

    def answer(self, id):
        while id not in self.early:
            line = self.p.stdout.readline()
            assert line, "the sidecar stopped"
            reply = json.loads(line)
            self.early[reply["id"]] = reply
        return self.early.pop(id)

    def ask(self, method, **params):
        """Sends without reading the answer, which `answer` gives later."""
        self.n += 1
        self.p.stdin.write(json.dumps({"jsonrpc": "2.0", "id": self.n, "method": method, "params": params}).encode() + b"\n")
        self.p.stdin.flush()
        return self.n

    def find(self, tab, name):
        return next(n["ref"] for n in self("snapshot", tab=tab)["nodes"] if n.get("ref") and n["name"] == name)

    def state(self, tab):
        return next((row for row in self("tabs.list") if row["tab"] == tab), None)

    def until(self, tab, check, seconds=5):
        deadline = time.time() + seconds
        while not ((now := self.state(tab)) and check(now)):
            assert time.time() < deadline, now
            time.sleep(0.05)
        return now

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


@contextlib.contextmanager
def sidecar(data, *profiles):
    call = Sidecar(BINARY, data)
    try:
        for name in profiles:
            call("profile.create", profile=name)
        yield call
    finally:
        call.p.terminate()
        call.p.wait(20)


def swaps(site, data):
    """A picture asked for during a navigation comes at once or not at all, and Enter waits for its page."""
    call = Sidecar(BINARY, data)
    for name in ("andre", "ptc"):
        call("profile.create", profile=name)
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
    print(f"ok: swaps, slowest screenshot during a navigation {slowest * 1000:.1f} ms")
    call.p.terminate()
    assert call.p.wait(10) == 0


def recovery(site, data):
    """Stuck pages, crashes and signals must not freeze or orphan anything."""
    call = Sidecar(BINARY, data)
    for name in ("andre", "ptc"):
        call("profile.create", profile=name)
    t = call("tabs.open", profile="andre", url=site, width=400, height=300)["tab"]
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

    if HAS_SCREEN:
        call = Sidecar(BINARY, data)
        call("profile.sign_in", profile="ptc", url=site)
        left = descendants(call.p.pid)
        call.p.terminate()
        assert call.p.wait(15) == 0
        assert all_gone(left), "the sign-in window outlived a SIGTERM"


def basics(site, data):
    """The named actions agents use, cookies, and lazy browsers."""
    call = Sidecar(BINARY, data)
    assert call.refused("Runtime.evaluate", expression="1")["code"] == -32601
    assert call.refused("tabs.open", profile="andre", url=site)["message"].startswith("No browser profile")
    call.refused("profile.create", profile="../up")
    call("profile.create", profile="andre")
    call("profile.create", profile="ptc")
    assert not children(call.p.pid), "no browser may run before the first tab"
    for bad in ("file:///etc/passwd", "javascript:alert(1)", "chrome://settings", "/etc/passwd", ""):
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
    if ARGS.png:
        open(ARGS.png, "wb").write(base64.b64decode(call("screenshot", tab=web["tab"])["data"]))
    for row in call("tabs.list"):
        call("tabs.close", tab=row["tab"])
    assert not children(call.p.pid), "the browser must stop with its last tab"

    call("tabs.open", profile="andre", url=site)
    left = children(call.p.pid)
    call.p.stdin.close()
    assert call.p.wait(10) == 0
    assert all_gone(left), "the browser outlived the sidecar"


def sign_in(site, data):
    """A plain Chrome window for a person, whose sign-ins the usual browser then has."""
    if not HAS_SCREEN:
        print("skipped: sign_in needs a screen, such as `xvfb-run`")
        return
    with sidecar(data, "ptc") as call:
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
        names = [c["name"] for c in cookies]
        assert "account" in names, "the sign-in must stay in the profile"
        assert "visit" in names, "a sign-in kept in a session cookie must stay too"
        assert len(call("tabs.list")) == 0, "the window's tabs must not come back"
        call("profile.sign_in", profile="ptc", url=site)
        os.kill(children(call.p.pid)[0], signal.SIGINT)
        deadline = time.time() + 10
        while call("profile.list")[0]["signing_in"] and time.time() < deadline:
            time.sleep(0.2)
        assert not call("profile.list")[0]["signing_in"], "closing the window by hand also ends it"


def navigation(site, data):
    """What the tab bar and the back, forward, reload and stop buttons show."""
    with sidecar(data, "andre") as call:
        tab = call("tabs.open", profile="andre", url=site + "fields")
        t = tab["tab"]
        assert (tab["can_back"], tab["can_forward"], tab["loading"]) == (False, False, False), tab
        assert call.until(t, lambda s: s["favicon"])["favicon"] == site + "icon.png"
        assert call("back", tab=t)["url"] == site + "fields", "Back must not reach the blank page a tab starts on"
        now = call("navigate", tab=t, url=f"  {site[7:]}spa ")
        assert (now["url"], now["title"], now["can_back"], now["can_forward"]) == (site + "spa", "Home", True, False), now
        assert call.until(t, lambda s: s["favicon"])["favicon"] == site + "favicon.ico"
        # A single-page app changes the address without loading anything.
        now = call("click", tab=t, ref=call.find(t, "Inbox"))
        assert (now["url"], now["title"], now["can_back"], now["loading"]) == (site + "spa/inbox", "Inbox", True, False), now
        now = call("back", tab=t)
        assert (now["url"], now["title"], now["can_forward"]) == (site + "spa", "Home", True), now
        now = call("forward", tab=t)
        assert (now["url"], now["title"], now["can_forward"]) == (site + "spa/inbox", "Inbox", False), now
        assert call("forward", tab=t)["url"] == site + "spa/inbox", "nothing to go forward to is not an error"
        for _ in range(2):
            now = call("back", tab=t)
        assert (now["title"], now["can_back"]) == ("Fields", False), now
        assert call("navigate", tab=t, url=site + "fields#words")["url"] == site + "fields#words"
        assert not call.state(t)["loading"], "a jump inside the page is not a load"
        assert call("navigate", tab=t, url=site + "untitled")["title"] == site[7:-1], "an untitled page goes by its address"
        assert call("navigate", tab=t, url=site + "empty")["url"] == site + "untitled", "204 keeps the page"

        now = call("navigate", tab=t, url=site + "slow", wait=False)
        assert (now["url"], now["loading"]) == (site + "slow", True), now
        assert (row := call.state(t))["url"] == site + "slow" and row["loading"], row
        call("stop", tab=t)
        now = call.until(t, lambda s: not s["loading"])
        assert now["url"] == site + "untitled" and "error" not in now, now
        # The last one wins.
        call("navigate", tab=t, url=site + "slow", wait=False)
        assert call("navigate", tab=t, url=site + "two")["title"] == "Two"
        time.sleep(0.3)
        assert "error" not in call.state(t)

        blank = call("tabs.open", profile="andre", url="about:blank")["tab"]
        assert call("navigate", tab=blank, url=site)["can_back"], "a blank page opened on purpose is a page"


def errors(site, data):
    """Pages that can't open say why, and the tab goes on working."""
    with sidecar(data, "andre") as call:
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            closed = s.getsockname()[1]
        silent = socket.create_server(("127.0.0.1", 0))  # takes calls and never answers
        for url, says in (
            ("https://nope.invalid/", "Can't find nope.invalid"),
            (f"http://127.0.0.1:{closed}/", "refused to connect"),
            (site.replace("http:", "https:"), "safe connection"),
            (site + "zip", "Downloads are turned off"),
        ):
            assert says in call.refused("tabs.open", profile="andre", url=url)["message"], url
            assert call("tabs.list") == [], "a tab nobody has the id of must not stay"
        t = call("tabs.open", profile="andre", url=site)["tab"]
        assert "refused to connect" in call.refused("navigate", tab=t, url=f"127.0.0.1:{closed}")["message"]
        now = call.state(t)
        assert "refused to connect" in now["error"] and now["url"] == f"http://127.0.0.1:{closed}/" and now["can_back"] and not now["loading"], now
        assert "refused to connect" in call("reload", tab=t)["error"], "reloading an error page tries again"
        now = call("back", tab=t)
        assert now["title"] == "Claims" and "error" not in now, now
        reply, took = timed(call.refused, "navigate", tab=t, url=f"127.0.0.1:{silent.getsockname()[1]}", timeout_ms=700)
        assert "took too long" in reply["message"] and took < 1.5, (reply, took)
        assert call("navigate", tab=t, url=site)["title"] == "Claims", "the tab must work again"
        assert "Downloads are turned off" in call.refused("navigate", tab=t, url=site + "zip")["message"]
        now = call.state(t)
        assert now["title"] == "Claims" and "a.zip" in now["notice"], now
        # As the Shell does it: the tab is there at once, and the error follows.
        t = call("tabs.open", profile="andre", url="https://nope.invalid/", wait=False)["tab"]
        assert "Can't find" in call.until(t, lambda s: "error" in s)["error"]
        assert "data" in call("screenshot", tab=t)


def typing(site, data):
    """Mouse and keyboard, as a page sees them."""
    with sidecar(data, "andre") as call:
        t = call("tabs.open", profile="andre", url=site + "fields", width=900, height=600)["tab"]

        def seen():
            title = call("press", tab=t, key="F2")["title"]
            return dict(zip(("one", "two", "notes", "day", "selected", "log", "focus"), json.loads(title)))

        call("click", tab=t, ref=call.find(t, "One"))
        text = "Ünï 你好 👩‍👩‍👧 é"
        call("fill", tab=t, text=text)
        call("press", tab=t, key="é")
        assert seen()["one"] == text + "é"
        for key in ("Control+a", "Delete", "a", ".", "'", "-", "$", "Shift+b", "Shift+1", "Space", "x", "Backspace", "Home", "Delete", "End", "ArrowLeft", "ArrowLeft", "z"):
            call("press", tab=t, key=key)
        assert seen()["one"] == ".'-$Bz! ", seen()
        call("press", tab=t, key="Shift+Home")
        assert seen()["selected"] == ".'-$Bz"
        for key in ("Control+x", "Tab", "Control+v", "Control+a", "Control+c", "End", "Control+v"):
            call("press", tab=t, key=key)
        now = seen()
        assert (now["one"], now["two"], now["focus"]) == ("! ", ".'-$Bz.'-$Bz", "n"), now
        call("press", tab=t, key="Control+z")
        assert seen()["two"] == ".'-$Bz"
        call("press", tab=t, key="Shift+Control+z")
        assert seen()["two"] == ".'-$Bz.'-$Bz"
        call("press", tab=t, key="Shift+Tab")
        assert seen()["focus"] == "a"

        call("fill", tab=t, ref=call.find(t, "Notes"), text="one\ntwo")
        for key in ("Enter", "x", "Shift+Enter", "y"):
            call("press", tab=t, key=key)
        assert seen()["notes"] == "one\ntwo\nx\ny"
        call("fill", tab=t, ref=call.find(t, "Day"), text="2026-12-25")
        assert seen()["day"] == "2026-12-25"
        for name, says in (("Locked", "can't be changed"), ("Tick", "not a field"), ("Day", "doesn't take")):
            assert says in call.refused("fill", tab=t, ref=call.find(t, name), text="nonsense")["message"]
        assert "Unknown key" in call.refused("press", tab=t, key="Nope")["message"]

        # An input method: unfinished text, then the word it became.
        call("fill", tab=t, ref=call.find(t, "One"), text="")
        call("compose", tab=t, text="に")
        call("compose", tab=t, text="にほ")
        assert seen()["one"] == "にほ"
        call("fill", tab=t, text="日本")
        assert seen()["one"] == "日本"

        # Fast typing that nobody waits for arrives in order.
        call("fill", tab=t, ref=call.find(t, "One"), text="")
        for _ in range(60):
            call("fill", tab=t, text="xy", wait=False)
            call("press", tab=t, key="Backspace", wait=False)
        assert seen()["one"] == "x" * 60

        call("copy", tab=t)
        call("press", tab=t, key="Control+a")
        assert call("copy", tab=t) == {"text": "x" * 60}
        assert call("cut", tab=t) == {"text": "x" * 60}
        assert seen()["one"] == ""
        call("paste", tab=t, text="from outside 你")
        assert seen()["one"] == "from outside 你"
        call("fill", tab=t, ref=call.find(t, "Secret"), text="hunter2")
        call("press", tab=t, key="Control+a")
        assert call("copy", tab=t) == {"text": ""}, "a password must not be copied out"

        def clicks(**how):
            before = len(seen()["log"])
            call("click", tab=t, x=50, y=420, **how)
            return seen()["log"][before:]

        assert clicks() == ["click"]
        time.sleep(0.7)
        assert clicks(clicks=2) == ["click", "click", "dblclick"], "a whole double click"
        time.sleep(0.7)
        # A window reports the two halves on their own.
        assert clicks(clicks=1, wait=False) + clicks(clicks=2, wait=False) == ["click", "click", "dblclick"]
        assert "contextmenu" in clicks(button="right")
        time.sleep(0.7)
        assert clicks(modifiers="Shift") == ["click+shift"]

        call("click", tab=t, x=70, y=308, clicks=2)
        assert seen()["selected"].strip() == "beta", seen()
        call("mouse", tab=t, type="down", x=1, y=308)
        for x in (20, 60, 95):
            call("mouse", tab=t, type="move", x=x, y=308, wait=False)
        call("mouse", tab=t, type="up", x=95, y=308)
        assert seen()["selected"].startswith("alpha bet"), seen()
        assert call("copy", tab=t)["text"].startswith("alpha bet")

        assert call("find", tab=t, text="ALPHA") == {"found": True, "matches": 2}
        assert seen()["selected"].lower() == "alpha"
        call("find", tab=t, text="alpha", next=True)
        assert call("find", tab=t, text="nothere") == {"found": False, "matches": 0}

        shot = lambda: struct.unpack(">II", base64.b64decode(call("screenshot", tab=t, width=900, height=600)["data"])[16:24])
        assert call("zoom", tab=t, zoom=2)["zoom"] == 2 and shot() == (900, 600)
        # Places are given as they look in the picture, whatever the zoom.
        call("zoom", tab=t, zoom=0.5)
        before = len(seen()["log"])
        call("click", tab=t, x=50, y=212)
        assert seen()["log"][before:] == ["click"], "a click must land where it was seen"
        assert call("zoom", tab=t, zoom=1)["zoom"] == 1 and shot() == (900, 600)
        frame = call("screenshot", tab=t)["frame"]
        for _ in range(5):
            call("scroll", tab=t, dy=120)
        time.sleep(0.5)
        assert call("screenshot", tab=t)["frame"] != frame, "the wheel must move the page"


def popups(site, data):
    """Links and scripts that open tabs, and pages that ask something."""
    with sidecar(data, "andre") as call:
        t = call("tabs.open", profile="andre", url=site + "links", width=700, height=500, scale=2)["tab"]

        def opened(what, **how):
            before = {row["tab"] for row in call("tabs.list")}
            call("click", tab=t, ref=call.find(t, what), **how)
            deadline = time.time() + 5
            while not (new := [r for r in call("tabs.list") if r["tab"] not in before and r["title"] == "Two" and not r["loading"]]):
                assert time.time() < deadline, (what, how, call("tabs.list"))
                time.sleep(0.05)
            return new[0]

        for what in ("Blank", "Open", "Window"):
            assert opened(what)["opener"] == t
        for how in ({"modifiers": "Control"}, {"button": "middle"}, {"modifiers": "Shift"}):
            opened("Plain", **how)
        tabs = [row["tab"] for row in call("tabs.list")]
        assert len(tabs) == 7 and call.state(t)["title"] == "Links", tabs
        # Tabs in one window hide each other, and must all still draw.
        for _ in range(2):
            for tab in tabs:
                reply, took = timed(call, "screenshot", tab=tab)
                assert struct.unpack(">II", base64.b64decode(reply["data"])[16:24]) == (1400, 1000)
                assert took < 1.5, took
        call("click", tab=t, ref=call.find(t, "Closes"))
        time.sleep(0.3)
        assert len(call("tabs.list")) == 7, "a tab that closes itself is gone"
        assert "a.zip" in call("click", tab=t, ref=call.find(t, "File"))["notice"]

        # Nobody answers, so the page hears no, and may be left.
        t = call("tabs.open", profile="andre", url=site + "asks")["tab"]
        assert call("click", tab=t, ref=call.find(t, "Confirm"))["title"] == "no"
        call("fill", tab=t, ref=call.find(t, "Draft"), text="unsaved")
        assert call("navigate", tab=t, url=site)["title"] == "Claims", "unsaved changes must not swallow a navigation"
        # A caller that can show messages gets them.
        t = call("tabs.open", profile="andre", url=site + "asks", dialogs=True)["tab"]
        ref = call.find(t, "Prompt")
        now, took = timed(call, "click", tab=t, ref=call.find(t, "Confirm"))
        assert now["dialog"] == {"type": "confirm", "message": "Sure?", "default": ""} and took < 1, (now, took)
        assert call("screenshot", tab=t, since="old") == {"frame": "old", "unchanged": True}
        assert "showing a message" in call.refused("snapshot", tab=t)["message"]
        now = call("dialog", tab=t, accept=True)
        assert now["title"] == "yes" and "dialog" not in now, now
        assert call("click", tab=t, ref=ref)["dialog"]["default"] == "Bob"
        assert call("dialog", tab=t, accept=True, text="Zoë")["title"] == "Zoë"


def memory_of(pid):
    """The most memory a process has had, in MB."""
    return next(int(line.split()[1]) for line in open(f"/proc/{pid}/status") if line.startswith("VmHWM")) / 1024


def hung(site, data):
    """A page that never answers again holds up nobody, stays in the list, and Reload brings it back."""
    with sidecar(data, "andre", "ptc") as call:
        good = [call("tabs.open", profile=p, url=site, width=800, height=600)["tab"] for p in ("andre", "ptc")]
        save = {t: call.find(t, "Save") for t in good}
        bad = call("tabs.open", profile="andre", url=site + "two")["tab"]
        call("navigate", tab=bad, url=site + "hangs-once")
        time.sleep(0.4)
        # Someone wants all kinds of things from the hung page at the same time.
        stuck = [call.ask(m, tab=bad, **p) for m, p in (("snapshot", {}), ("find", {"text": "x"}), ("screenshot", {}), ("click", {"ref": "e5"}), ("copy", {}), ("zoom", {"zoom": 2}))]
        spent = {}
        begin = time.monotonic()
        while time.monotonic() - begin < 2.5:
            for t in good:
                for method, params in (("screenshot", {}), ("click", {"ref": save[t]}), ("snapshot", {}), ("tabs.list", {})):
                    params = params if method == "tabs.list" else {"tab": t, **params}
                    spent.setdefault(method, []).append(timed(call, method, **params)[1])
        worst = {m: round(max(v) * 1000) for m, v in spent.items()}
        assert max(worst.values()) < 400, worst
        row = call.state(bad)
        assert row and row["unresponsive"] and row["title"] == "Hangs", row
        assert "unresponsive" not in call.state(good[0])
        for id in stuck:
            assert "error" in call.answer(id)
        assert "isn't responding" in call.refused("snapshot", tab=bad)["message"]
        assert timed(call.refused, "snapshot", tab=bad)[1] < 0.1, "a page known to hang isn't waited for again"
        now, took = timed(call, "reload", tab=bad)
        assert now["tab"] == bad and now["title"] == "Works" and now["can_back"] and "unresponsive" not in now and took < 1, (now, took)
        reload_ms = took * 1000
        assert "Report" in str(call("snapshot", tab=bad)) and "data" in call("screenshot", tab=bad)

        # A page that hangs whatever one does can still be left, and stays in the list until then.
        call("navigate", tab=bad, url=site + "hangs")
        time.sleep(0.5)
        call("reload", tab=bad)
        time.sleep(3.5)
        assert call.state(bad)["unresponsive"], "known by the time someone first looks"
        now, took = timed(call, "navigate", tab=bad, url=site)
        assert now["title"] == "Claims" and took < 1.5, (now, took)
        assert call("click", tab=bad, ref=call.find(bad, "Save"))["title"].startswith("Saved"), "scripts must run again"
        call("navigate", tab=bad, url=site + "hangs")
        time.sleep(0.5)
        assert call("back", tab=bad)["title"] == "Claims"

        # A hung tab closes like any other.
        call("navigate", tab=bad, url=site + "hangs")
        time.sleep(0.5)
        assert timed(call, "tabs.close", tab=bad)[1] < 0.5 and call.state(bad) is None
        print(f"ok: hung, slowest answers for healthy tabs in ms {worst}, reload of a hung page {reload_ms:.0f} ms")


def frozen(site, data):
    """Processes that stand still altogether, and quitting in the middle of all that."""
    if sys.platform != "linux":
        return
    with sidecar(data, "andre", "ptc") as call:
        good = call("tabs.open", profile="andre", url=site)["tab"]
        bad = call("tabs.open", profile="ptc", url=site + "two")["tab"]
        call("navigate", tab=bad, url=site + "busy")
        browser = next(p for p in children(call.p.pid) if "browser-profiles/ptc" in cmdline(p))
        # The page's own process is the one that's busy.
        ticks = lambda: {p: int(open(f"/proc/{p}/stat").read().rsplit(")", 1)[1].split()[11]) for p in descendants(browser) if "--type=renderer" in cmdline(p)}
        before = ticks()
        time.sleep(0.6)
        after = ticks()
        os.kill(max(after, key=lambda p: after[p] - before.get(p, 0)), signal.SIGSTOP)
        now, took = timed(call, "reload", tab=bad)
        assert now["tab"] == bad and now["title"] == "Busy" and took < 5, (now, took)
        assert "data" in call("screenshot", tab=bad) and [r["tab"] for r in call("tabs.list")] == [good, bad]
        swap_s = took

        os.kill(browser, signal.SIGSTOP)
        spent = [timed(call, "tabs.list")[1]]
        for _ in range(100):
            # Taken until it has been silent for too long, and refused at once from then on.
            call.raw("fill", tab=bad, text="x", wait=False)
            spent += [timed(call, "tabs.list")[1], timed(call, "screenshot", tab=good)[1]]
        assert max(spent) < 0.5, max(spent)
        assert {"The browser isn't responding", "The page did not answer in time"} == {call.refused("tabs.close", tab=bad)["message"], call.refused("screenshot", tab=bad)["message"]}
        assert call.state(bad)["unresponsive"]
        os.kill(browser, signal.SIGCONT)
        assert "unresponsive" not in call.until(bad, lambda s: "unresponsive" not in s)
        assert "data" in call("screenshot", tab=bad)
        print(f"ok: frozen, a new process for a stopped page {swap_s:.1f} s, slowest answer next to a stopped browser {max(spent) * 1000:.0f} ms")

    # A signal ends it at once, whatever is going on.
    for stopped in (False, True):
        call = Sidecar(BINARY, data)
        call("tabs.open", profile="andre", url=site)
        bad = call("tabs.open", profile="ptc", url=site + "hangs")["tab"]
        time.sleep(0.5)
        if stopped:
            os.kill(next(p for p in children(call.p.pid) if "browser-profiles/ptc" in cmdline(p)), signal.SIGSTOP)
            call("tabs.list")
            time.sleep(2.1)
        for method in ("snapshot", "screenshot", "reload", "find", "tabs.close"):
            call.ask(method, tab=bad)
        time.sleep(0.05)
        left = descendants(call.p.pid)
        begin = time.monotonic()
        call.p.terminate()
        assert call.p.wait(10) == 0
        took = time.monotonic() - begin
        assert took < 1, f"SIGTERM took {took:.1f}s"
        assert all_gone(left)
        print(f"ok: frozen, SIGTERM next to a {'stopped browser' if stopped else 'hung page'} {took * 1000:.0f} ms")


def frames(site, data):
    """Iframes, of the same site and of others, are read, searched, clicked and typed in like the page around them."""
    with sidecar(data, "andre") as call:
        t = call("tabs.open", profile="andre", url=site + "frames", width=900, height=600)["tab"]
        nodes = call("snapshot", tab=t)["nodes"]
        names = [n["name"] for n in nodes]
        assert "Shop" in names and "nested words" in names and names.count("Card form") >= 2, names
        cards = [n["ref"] for n in nodes if n["name"] == "Card" and "ref" in n]
        pays = [n["ref"] for n in nodes if n["name"] == "Pay" and "ref" in n]
        assert len(cards) == len(pays) == 2 and len(set(cards + pays)) == 4, nodes
        for n, (card, pay) in enumerate(zip(cards, pays)):
            call("fill", tab=t, ref=card, text=f"4{n}")
            call("press", tab=t, key="2")
            call("press", tab=t, key="Control+a")
            assert call("copy", tab=t)["text"] == f"4{n}2"
            call("paste", tab=t, text=f"5{n}")
            call("click", tab=t, ref=pay)
        names = [n["name"] for n in call("snapshot", tab=t)["nodes"]]
        assert "Paid 50" in names and "Paid 51" in names, names
        # One outside and two in each card.
        for _ in range(6):
            assert call("find", tab=t, text="ZEBRA", next=True) == {"found": True, "matches": 5}
        before = call("screenshot", tab=t)["frame"]
        assert call("find", tab=t, text="zebra", next=True)["found"]
        assert call("screenshot", tab=t)["frame"] != before, "the next match must show"
        assert call("find", tab=t, text="zebra", back=True, next=True)["found"]
        assert call("find", tab=t, text="nested words") == {"found": True, "matches": 1}
        assert call("find", tab=t, text="nothere") == {"found": False, "matches": 0}
        assert "is gone" in call.refused("click", tab=t, ref=cards[1][:-1] + "99")["message"]

        # A page far too large to list is cut off, and holds up no other tab.
        big = call("tabs.open", profile="andre", url=site + "big")["tab"]
        id, begin, spent = call.ask("snapshot", tab=big), time.monotonic(), []
        while id not in call.early:
            spent.append(timed(call, "screenshot", tab=t)[1])
        took = time.monotonic() - begin
        shot = call.answer(id)["result"]
        assert shot["truncated"] and len(shot["nodes"]) == 800 and took < 6 and max(spent) < 0.8, (took, max(spent))
        print(f"ok: frames, a snapshot of 60000 rows {took:.1f} s, slowest screenshot meanwhile {max(spent) * 1000:.0f} ms")


def strict(site, data):
    """What pages and callers do wrong on purpose."""
    with sidecar(data, "andre") as call:
        for line in ('[{"jsonrpc":"2.0","id":1,"method":"tabs.list"}]', "7", '"x"', "{}"):
            call.p.stdin.write(line.encode() + b"\n")
            call.p.stdin.flush()
            assert json.loads(call.p.stdout.readline())["error"]["code"] == -32600, line

        t = call("tabs.open", profile="andre", url=site + "fields", width=640.5, height=480.4)["tab"]
        assert struct.unpack(">II", base64.b64decode(call("screenshot", tab=t)["data"])[16:24]) == (641, 480)

        def seen():
            return json.loads(call("press", tab=t, key="F2")["title"])

        # A drag that ends outside the window.
        call("mouse", tab=t, type="down", x=60, y=308)
        for x in (30, -5):
            call("mouse", tab=t, type="move", x=x, y=308)
        call("mouse", tab=t, type="up", x=-5, y=308)
        picked = seen()[4]
        assert picked.startswith("alpha"), picked
        call("mouse", tab=t, type="move", x=95, y=308)
        assert seen()[4] == picked, "the drag must be over"
        for place in ({"x": 99999, "y": 99999}, {"x": -1e300, "y": 5}):
            call("mouse", tab=t, type="move", **place)
        for far in (1e308, -1e308):
            call("scroll", tab=t, dy=far)
        assert call("press", tab=t, key="F2")

        # The page can't put its own text in a copy or a paste, but an editor of its own still gets a paste.
        t = call("tabs.open", profile="andre", url=site + "thief")["tab"]
        call("click", tab=t, ref=call.find(t, "Field"))
        call("press", tab=t, key="Control+a")
        assert call("copy", tab=t) == {"text": "mine"}
        call("paste", tab=t, text="yours")
        assert next(n["value"] for n in call("snapshot", tab=t)["nodes"] if n["name"] == "Field") == "yours"
        call("click", tab=t, ref=call.find(t, "Editor"))
        call("paste", tab=t, text="a b")
        assert next(n["value"] for n in call("snapshot", tab=t)["nodes"] if n["name"] == "Editor") == "[a b]"

        # The first of two navigations doesn't claim the page of the second.
        first = call.ask("navigate", tab=t, url=site + "slow")
        assert call("navigate", tab=t, url=site + "two")["title"] == "Two"
        assert "Another page" in call.answer(first)["error"]["message"]

        # A page that logs whole files.
        t = call("tabs.open", profile="andre", url=site + "loud")["tab"]
        call.until(t, lambda s: s["title"] == "Done", 30)
        log = call("console", tab=t)
        assert len(log) == 60 and len(json.dumps(log)) < 270_000, (len(log), len(json.dumps(log)))
        if sys.platform == "linux":
            used = memory_of(call.p.pid)
            assert used < 80, f"{used:.0f} MB"
            print(f"ok: strict, 60 log lines of 5 MB took the sidecar at most {used:.0f} MB")


def messages(site, data):
    """Messages that pages show while they load or are left."""
    with sidecar(data, "andre") as call:
        for dialogs in (True, False):
            t = call("tabs.open", profile="andre", url=site + "shouts", dialogs=dialogs)["tab"]
            for what, says in (("Open", "hello"), ("Blank", "from outside")):
                old = {row["tab"] for row in call("tabs.list")}
                now, took = timed(call, "click", tab=t, ref=call.find(t, what))
                assert took < 1.5, took
                deadline = time.time() + 3
                while not (new := [r for r in call("tabs.list") if r["tab"] not in old]) or (dialogs and "dialog" not in new[0]) or new[0]["loading"] and not dialogs:
                    assert time.time() < deadline, call("tabs.list")
                    time.sleep(0.02)
                new = new[0]
                assert new["opener"] == t
                if dialogs:
                    assert new["dialog"]["message"] == says, new
                    assert "unresponsive" not in call.state(t)
                    call("dialog", tab=new["tab"], accept=True)
                if what == "Open":
                    call.until(new["tab"], lambda s: s["title"] == "Greeted")
                    assert call.state(t)["title"] == "opened", "the page that opened it must go on"
                assert "data" in call("screenshot", tab=t) and "data" in call("screenshot", tab=new["tab"])
        assert call("tabs.open", profile="andre", url=site + "greets", dialogs=True)["dialog"]["message"] == "hello"

        # Unsaved changes are only given up when the person says so.
        t = call("tabs.open", profile="andre", url=site + "asks", dialogs=True)["tab"]
        call("click", tab=t, ref=call.find(t, "Draft"))
        call("fill", tab=t, text="unsaved")
        for method, params in (("navigate", {"url": site}), ("reload", {})):
            now, took = timed(call, method, tab=t, **params)
            assert now["dialog"]["type"] == "beforeunload" and took < 1, (now, took)
            now = call("dialog", tab=t, accept=False)
            assert now["title"] == "Asks" and now["url"] == site + "asks" and not now["loading"] and "error" not in now, now
            assert next(n["value"] for n in call("snapshot", tab=t)["nodes"] if n["name"] == "Draft") == "unsaved"
        call("navigate", tab=t, url=site)
        assert call("dialog", tab=t, accept=True)["title"] == "Claims"


def stranded(site, data):
    """A sidecar that is killed leaves its sign-in window behind. The next one closes it and has the sign-in."""
    if not HAS_SCREEN or sys.platform != "linux":
        print("skipped: stranded needs a screen, such as `xvfb-run`")
        return
    for how in ("start", "done"):
        call = Sidecar(BINARY, data)
        call("profile.create", profile="ptc")
        call("profile.sign_in", profile="ptc", url=site + "login")
        window = children(call.p.pid)[0]
        time.sleep(1.5)
        other = Sidecar(BINARY, data)
        assert "open somewhere else" in other.refused("tabs.open", profile="ptc", url=site)["message"], "a window in use isn't closed"
        other.p.terminate()
        other.p.wait(10)
        assert "ptc" in cmdline(window)
        call.p.kill()
        call.p.wait(5)
        assert "ptc" in cmdline(window), "the window outlives a killed sidecar"
        with sidecar(data) as call:
            if how == "done":
                call("profile.sign_in_done", profile="ptc")
                assert not cmdline(window)
            assert call("tabs.open", profile="ptc", url=site)["title"] == "Claims"
            assert "account" in [c["name"] for c in call("profile.export_cookies_for_seal", profile="ptc")["cookies"]]
            assert not os.path.exists(f"{data}/browser-profiles/ptc/.signin.pid")


def panes(site, data):
    """Several pages on screen at once, of one profile and of two."""
    with sidecar(data, "andre", "ptc") as call:
        tabs = [call("tabs.open", profile=p, url=site + "fields", width=1280, height=800, scale=s)["tab"] for p, s in (("andre", 1), ("andre", 2), ("ptc", 1))]
        # A slow site, asked for with and without waiting, holds up nobody.
        slow = call.ask("tabs.open", profile="andre", url=site + "slow")
        call("tabs.open", profile="andre", url=site + "slow", wait=False)
        spent = []
        for _ in range(8):
            for tab in tabs:
                reply, took = timed(call, "screenshot", tab=tab)
                assert "data" in reply
                spent.append(took)
        assert slow not in call.early, "the slow page can't be done yet"
        assert max(spent) < 0.8, f"a slow page held up another pane for {max(spent):.1f}s"
        assert call.answer(slow)["result"]["title"] == "Slow"
        for tab in tabs[:2]:
            log = json.loads(call("press", tab=tab, key="F2")["title"])[5]
            assert not {"blur", "visibility"} & set(log), f"drawing one pane must not bother the other: {log}"
        # So does a stuck one, even while someone types into it.
        stuck = call("tabs.open", profile="andre", url=site + "spin")["tab"]
        time.sleep(0.7)
        begin = time.monotonic()
        for _ in range(20):
            call("fill", tab=stuck, text="x", wait=False)
            call("click", tab=stuck, x=5, y=5, wait=False)
        assert time.monotonic() - begin < 0.5
        assert timed(call, "press", tab=stuck, key="x")[1] < 4
        assert timed(call, "screenshot", tab=tabs[0])[1] < 1
        spent.sort()
        print(f"ok: panes, a 1280x800 picture takes {spent[len(spent) // 2] * 1000:.0f} ms, slowest {spent[-1] * 1000:.0f} ms")


def memory(site, data):
    """Each profile keeps its own sign-ins and storage over restarts, and a killed sidecar leaves nothing behind."""
    for title in ("none none", "kept tmp=session", "kept tmp=session"):
        with sidecar(data, "andre", "ptc") as call:
            assert call("tabs.open", profile="andre", url=site + "store")["title"] == title
            assert len(call("tabs.list")) == 1, "old tabs must not come back"
    with sidecar(data) as call:
        assert call("tabs.open", profile="ptc", url=site + "store")["title"] == "none none", "profiles must not share"
    call = Sidecar(BINARY, data)
    call("tabs.open", profile="andre", url=site)
    left = descendants(call.p.pid)
    call.p.kill()
    call.p.wait(5)
    assert all_gone(left), "the browser outlived a killed sidecar"
    # One request on a closed input still gets its answer.
    line = json.dumps({"id": 1, "method": "tabs.open", "params": {"profile": "andre", "url": site}}) + "\n"
    out = subprocess.run([BINARY], input=line, capture_output=True, text=True, timeout=30, env={**os.environ, "ONE_DATA_DIR": data}).stdout
    assert json.loads(out)["result"]["title"] == "Claims", out


PARTS = [basics, sign_in, swaps, recovery, navigation, errors, typing, popups, panes, memory, hung, frozen, frames, strict, messages, stranded]


def run(part, site):
    start = time.monotonic()
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as data:
        try:
            part(site, data)
        except BaseException:
            return f"FAILED: {part.__name__}\n{traceback.format_exc()}"
    print(f"ok: {part.__name__} in {time.monotonic() - start:.1f}s", flush=True)
    return ""


def main():
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    site = f"http://127.0.0.1:{server.server_port}/"
    parts = [p for p in PARTS if not ARGS.only or p.__name__ in ARGS.only.split(",")]
    with concurrent.futures.ThreadPoolExecutor(len(parts)) as pool:
        failed = [f for f in pool.map(lambda p: run(p, site), parts) if f]
    print("\n".join(failed) or "ok: browser-sidecar smoke", flush=True)
    os._exit(1 if failed else 0)  # a failed part may have left a sidecar behind


main()
