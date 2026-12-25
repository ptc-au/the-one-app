#!/usr/bin/env python3
"""Drives the built Shell in a real window against a stand-in Core, with a real mouse and keyboard.

usage: live.py SHELL_BINARY SIDECAR_BINARY [FOLDER_FOR_PICTURES]
Without PART in the environment, all the parts run at once.
needs: Xvfb, xdotool, openbox, wmctrl, ImageMagick, Google Chrome, and Mesa's software Vulkan driver (lvp)
"""
import hashlib, http.server, json, os, pathlib, signal, subprocess, sys, tempfile, threading, time

SHELL, SIDECAR = (os.path.abspath(p) for p in sys.argv[1:3])
REPO = pathlib.Path(__file__).resolve().parents[2]
PART = os.environ.get("PART")
if not PART:
    parts = [subprocess.Popen([sys.executable, *sys.argv], env={**os.environ, "PART": p}) for p in ("panes", "work", "tabs", "chat", "long", "manage")]
    sys.exit(max([p.wait() for p in parts]))
SHOTS = sys.argv[3] if len(sys.argv) > 3 else None
TMP = tempfile.mkdtemp(prefix="one-shell-live-")
LVP = "/usr/share/vulkan/icd.d/lvp_icd.json"

demo = (REPO / "shell/src/demo.blood").read_text()
world = json.JSONDecoder().raw_decode(demo[demo.index("{"):])[0]
actions, hits, deny = [], [], threading.Event()
snapshots = []  # when each was asked for, and whether 304 was enough
SLOW_NEW = threading.Event()  # makes session.new take a second
now_ms = lambda: int(time.time() * 1000)
for s in world["sessions"]:  # the demo's times say how long ago
    s["updated_at"] = now_ms() - s["updated_at"]
    if s.get("turn_started_at"): s["turn_started_at"] = now_ms() - s["turn_started_at"]
    for m in s["messages"]:
        m["at"] = now_ms() - m["at"]
        if m.get("tool", {}).get("ended_at"): m["tool"]["ended_at"] = now_ms() - m["tool"]["ended_at"]

whole = {}  # messages in full, by session and message
PAGE = """<title>%s</title><body style="margin:0">
<button style="position:absolute;left:100px;top:100px;width:200px;height:60px" onclick="fetch('/hit?click')">Run</button>
<input style="position:absolute;left:100px;top:200px;width:300px;height:40px" oninput="fetch('/hit?'+encodeURIComponent(this.value))">"""


class Core(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_): pass

    def reply(self, status, body, kind="application/json", etag=None):
        self.send_response(status)
        if etag: self.send_header("ETag", etag)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/api/shell/snapshot":
            body = json.dumps(world).encode()
            etag = '"%s"' % hashlib.sha1(body).hexdigest()
            same = self.headers.get("If-None-Match") == etag
            snapshots.append((time.time(), same))
            return self.reply(304, b"", etag=etag) if same else self.reply(200, body, etag=etag)
        if self.path.startswith("/api/shell/session/"):
            _, _, _, _, sid, _, mid = self.path.split("/")
            return self.reply(200, json.dumps({"ok": True, "message": whole[(sid, mid)]}).encode())
        if self.path.startswith("/hit?"):
            hits.append(self.path[5:])
            return self.reply(200, b"{}")
        name = self.path.strip("/").split("/")[-1].replace("-", " ").capitalize()
        self.reply(200, (PAGE % name).encode(), "text/html")

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        actions.append(body)
        if deny.is_set(): return self.reply(403, json.dumps({"ok": False, "error": "Viewers can't do that here."}).encode())
        what, session = body["action"], next((s for s in world["sessions"] if s["id"] == body["id"]), None)
        if what == "session.new":
            if SLOW_NEW.is_set(): time.sleep(1)
            made = f"new{len(sent('session.new'))}"
            world["sessions"].append({"id": made, "workspace": body["id"], "title": body["title"], "private": False, "driver": body["driver"], "device": "linux-box", "model": "", "effort": "",
                                      "mode": body.get("mode", "full-access"), "status": "idle", "updated_at": now_ms(), "messages": [], "approvals": [], "subagents": [], "secret": None})
            return self.reply(200, json.dumps({"ok": True, "id": made}).encode())
        if what == "share.add": world["members"].append({"workspace": body["id"], "name": body["name"], "kind": "user", "role": body["role"], "inherited": False})
        if what == "share.remove": world["members"][:] = [m for m in world["members"] if (m["workspace"], m["name"]) != (body["id"], body["name"])]
        if session:
            if what.startswith("secret."): session["secret"] = None
            if what == "share.private": session["private"] = body["private"]
            if what == "session.stop": session["status"] = "idle"
            if what == "session.rename": session["title"] = body["title"]
            if what == "session.archive": world["sessions"].remove(session)
            if what == "session.config": session.update({k: v for k, v in body.items() if k not in ("action", "id")})
            if what == "session.approve": session.update(approvals=[a for a in session["approvals"] if a["id"] != body["request"]], status="idle")
            if what == "session.send": session["messages"].append({"id": f"u{now_ms()}", "role": "user", "kind": "text", "text": body["text"], "at": now_ms()})
        self.reply(200, b'{"ok":true}')


failures = 0


def check(name, good, detail=""):
    global failures
    failures += not good
    print("ok  " if good else "FAIL", f"{PART}: {name}", "" if good else detail)


core = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Core)
threading.Thread(target=core.serve_forever, daemon=True).start()
for _ in range(5):  # two that start at once can pick the same number, and then one of them ends
    x11 = subprocess.Popen(["Xvfb", "-displayfd", "1", "-screen", "0", "1440x900x24"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    display = ":" + x11.stdout.readline().strip()
    if display != ":": break
    x11.wait()
    time.sleep(1)
env = {**os.environ, "DISPLAY": display, "VK_ICD_FILENAMES": LVP, "VK_DRIVER_FILES": LVP, "ONE_DATA_DIR": TMP,
       "ONE_BROWSER_SIDECAR": SIDECAR, "ONE_SERVER_URL": f"http://127.0.0.1:{core.server_port}", "SHELL": "/bin/bash"}
env.pop("WAYLAND_DISPLAY", None)
env["ONE_SERVER_TOKEN"] = env["ONE_TOKEN"] = "for-core-only"
quiet = {"env": env, "stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL}
shell = subprocess.Popen([SHELL, "--repo", str(REPO), "--size", "1440x900"], env=env)


def x(*args): return subprocess.run(["xdotool", *map(str, args)], env=env, capture_output=True, text=True).stdout.strip()


def click(a, b):
    x("mousemove", a, b)
    time.sleep(.1)
    x("click", 1)
    time.sleep(.4)


def type_text(text, enter=False):
    x("type", "--delay", 25, text)
    if enter: x("key", "Return")
    time.sleep(.8)


def shot(name):
    if SHOTS: subprocess.run(["import", "-window", "root", os.path.join(SHOTS, name + ".png")], **quiet)


def pixel(a, b):
    out = subprocess.run(["import", "-window", "root", "-crop", f"1x1+{a}+{b}", "-depth", "8", "rgb:-"], env=env, capture_output=True).stdout
    return tuple(out[:3])


def near(a, b): return len(a) == 3 and all(abs(p - q) <= 6 for p, q in zip(a, b))


def find(rgb, left, top, w, h, slack=6):
    """The first place in a part of the window with this colour, from the bottom up. None when it isn't there."""
    out = subprocess.run(["import", "-window", "root", "-crop", f"{w}x{h}+{left}+{top}", "-depth", "8", "rgb:-"], env=env, capture_output=True).stdout
    for y in range(h - 1, -1, -1):
        for x_ in range(w):
            at = (y * w + x_) * 3
            if all(abs(out[at + n] - rgb[n]) <= slack for n in range(3)): return left + x_, top + y


def drag(start, end):
    x("mousemove", *start, "mousedown", 1)
    for n in range(1, 6):
        x("mousemove", *(int(a + (b - a) * n / 5) for a, b in zip(start, end)))
        time.sleep(.1)
    x("mouseup", 1)
    time.sleep(1)


def chrome(headed):
    """Browsers on this test's profiles: the hidden one has a debugging pipe, the sign-in window doesn't."""
    out = subprocess.run(["pgrep", "-af", TMP], capture_output=True, text=True).stdout
    rows = [r for r in out.splitlines() if "--user-data-dir" in r and "--type=" not in r and "crashpad" not in r]
    return [r for r in rows if ("--remote-debugging" not in r) == headed]


def until(ask, seconds=15):
    for _ in range(int(seconds * 5)):
        if ask(): return True
        time.sleep(.2)
    return False


def sent(action): return [a for a in actions if a["action"] == action]


wm = None
try:
    window = ""
    for _ in range(50):
        window = window or x("search", "--name", "the One App")
        if window: break
        time.sleep(.2)
    check("the window opens", bool(window))
    x("windowmove", window, 0, 0)
    x("windowfocus", window)
    time.sleep(3)

    # Where things are at 1440 by 900. The Shell starts with Andre's Things in the left pane and s1 in the right one.
    RAIL, BAR = 239, 40
    LEFT = 781  # how wide the left pane is: 0.65 of what the two share

    def tab(n, start=RAIL): return start + 170 * n + 60  # a tab wide enough for its name is 170
    def buttons(right): return {"menu": right - 18, "split": right - 46, "share": right - 74}
    def is_gold(at): return near(pixel(at, 0), (220, 179, 92))
    def is_dim(at): return near(pixel(at, 0), (118, 118, 118))
    HALF = RAIL + 600 + 1  # where the right pane starts when two panes share the 1200 evenly
    # The rail: a band, Search and New session, then the tree with rows 29 high.
    SEARCH, NEW, TREE, ROW = 57, 89, 112, 29
    GOLD, GOOD, BAD, BLUE = (220, 179, 92), (134, 199, 157), (242, 139, 128), (141, 191, 224)
    BLANK, CLAUDE = (23, 23, 23), (224, 138, 104)
    PRIYA_MEMBER, PRIVATE, ADD, SAM = (800, 480), 560, 554, 527
    COMPACT, REVOKE, YES = (1376, 257), (1233, 263), (875, 487)
    BOX, TOOLS = 829, 868  # the message box and the row under it, in a pane as high as the window

    def rail(show="content"):
        """The ids of the rail's rows from top to bottom."""
        out = []
        def listed(t):
            page = t["url"] and t["type"] not in ("server-encrypted", "e2e-encrypted", "mcp-server", "repo", "terminal")
            return show == "all" or (show == "content" and bool(page or t["type"] in ("repo", "agents-md")))
        def walk(w):
            out.append(w["id"])
            out.extend(t["id"] for t in world["things"] if t["workspace"] == w["id"] and listed(t))
            out.extend(s["id"] for s in world["sessions"] if s["workspace"] == w["id"])
            for c in world["workspaces"]:
                if c["parent"] == w["id"]: walk(c)
            if w["id"] == "andre": out.append("devices")
        for w in world["workspaces"]:
            if not w["parent"]: walk(w)
        return out

    def row(id, show="content"): return TREE + ROW * rail(show).index(id) + ROW // 2
    def go(id, show="content"): click(95, row(id, show))
    def lit(id, show="content"): return pixel(12, row(id, show)) not in (BLANK, ())

    def open_session():
        """s1 with Build Status, a page Core serves, beside its chat."""
        go("s1")
        time.sleep(.3)
        shot("session")
        check("a session has a pane of its own", is_gold(RAIL + 20) and not is_dim(RAIL + LEFT + 21))
        go("builds")
        time.sleep(3)
        shot("session-and-page")
        check("a page opens beside the chat", is_dim(RAIL + 20) and is_gold(HALF + 20))

    def menu_row(right, n, top=0):
        """Row `n` of the pane menu at the right end of a tab bar."""
        click(buttons(right)["menu"], top + 20)
        shot(f"menu-{right}-{top}-{n}")
        click(right - 100, top + BAR + 2 + 5 + 30 * n + 15)

    if PART == "panes":
        check("it starts with two panes, the left one focused", is_gold(RAIL + 20) and is_dim(RAIL + LEFT + 21), (pixel(RAIL + 20, 0), pixel(RAIL + LEFT + 21, 0)))
        click(1268, 733)
        check("a press in a pane focuses it", is_dim(RAIL + 20) and is_gold(RAIL + LEFT + 21))
        type_text("s3 cret!", enter=True)
        got = sent("secret.submit")
        check("a secret reaches Core once", [a["value"] for a in got] == ["s3 cret!"], got)

        click(1220, BOX)
        type_text("hello there", enter=True)
        got = sent("session.send")
        check("a message reaches Core", [(a["id"], a["text"]) for a in got] == [("s1", "hello there")], got)

        # The session's own panes: a page goes beside the chat.
        open_session()
        click(HALF + 200, 210)
        click(HALF + 200, 300)
        type_text("a b")
        x("key", "BackSpace")
        time.sleep(.8)
        check("clicks and keys reach the page", hits == ["click", "a", "a%20", "a%20b", "a%20"], hits)

        # Sharing the session, from its own tab bar.
        click(buttons(HALF - 1)["share"], 20)
        time.sleep(.3)
        shot("share-session")
        # The sheet is 560 wide in the middle, and Priya is the third of its rows.
        click(*PRIYA_MEMBER)
        got = sent("share.set")
        check("Share in a chat is for that session", len(got) == 1 and got[0]["id"] == "s1", got)
        click(700, PRIVATE)
        got = sent("share.private")
        check("a session can be made private", [(a["id"], a["private"]) for a in got] == [("s1", True)], got)
        x("key", "Escape")
        time.sleep(.4)

        # A second page in a pane of its own, both live.
        before = len(hits)
        click(buttons(1440)["split"], 20)
        time.sleep(3)
        shot("two-pages")
        third = 1140 + 1
        check("one press splits a page off", is_dim(HALF + 20) and is_gold(third + 20), (pixel(HALF + 20, 0), pixel(third + 20, 0)))
        check("both pages are drawn", near(pixel(HALF + 20, 600), (255, 255, 255)) and near(pixel(third + 20, 600), (255, 255, 255)))
        click(HALF + 150, 210)
        click(third + 150, 210)
        check("and both can be pressed", until(lambda: hits[before:] == ["click", "click"], 5), hits[before:])

        # The line between the panes.
        drag((HALF - 1, 500), (HALF - 121, 500))
        shot("resized")
        check("dragging the line resizes the panes", near(pixel(HALF - 60, 600), (255, 255, 255)) and is_dim(HALF - 100))
        drag((HALF - 121, 500), (HALF - 1, 500))

        # Back in Andre, everything is as it was.
        go("andre")
        time.sleep(.4)
        shot("andre")
        check("a workspace keeps its own panes", is_dim(RAIL + 20) and is_gold(RAIL + LEFT + 21))
        go("s1")
        time.sleep(2)
        check("and so does the session", is_dim(HALF + 20) and is_gold(third + 20) and near(pixel(third + 20, 600), (255, 255, 255)))
        menu_row(1440, 4)  # Close All Tabs
        time.sleep(.5)
        check("closing a pane's tabs closes the pane", is_gold(HALF + 20) and not is_gold(third + 20) and not is_dim(third + 20))

        # Chrome crashes: the page says so, and Reload opens it again.
        for row in chrome(False): os.kill(int(row.split()[0]), signal.SIGKILL)
        time.sleep(2)
        shot("crashed")
        check("a crashed page is gone", not near(pixel(HALF + 20, 600), (255, 255, 255)))
        click(HALF + 86, 60)
        check("and Reload brings it back", until(lambda: near(pixel(HALF + 20, 600), (255, 255, 255))), pixel(HALF + 20, 600))
        before = len(hits)
        click(HALF + 200, 210)
        check("and it can be pressed", until(lambda: hits[before:] == ["click"], 5), hits[before:])

    if PART == "work":
        open_session()
        # The rail's Things button: content, all, none, and content again.
        click(180, 880)
        go("skill", "all")  # it has no page, so its text opens
        click(HALF + 200, 300)
        x("key", "ctrl+End")
        type_text("From the rail.")
        x("key", "ctrl+s")
        time.sleep(.6)
        shot("all-things")
        got = sent("thing.save")
        check("a skill in the rail opens its text", [a["id"] for a in got] == ["skill"] and "From the rail." in got[0]["toml"] and "[unit]" in got[0]["toml"], got)
        click(180, 880)
        time.sleep(.3)
        kept = [pixel(60, row(s, "none")) for s in ("s1", "s2", "s3")]
        click(180, 880)
        check("Hide things leaves the sessions", all(p != BLANK for p in kept) or bool(find(CLAUDE, 40, row("s1") - 10, 30, 20)), kept)

        # Sign in, in a Chrome window of its own.
        click(tab(0, HALF), 20)
        time.sleep(1)
        before = len(hits)
        click(1350, 60)
        check("Sign in opens a plain Chrome", until(lambda: chrome(True)), chrome(False))
        check("and closes the hidden one", until(lambda: not chrome(False)))
        time.sleep(2)
        x("windowraise", window)
        x("windowfocus", window)
        time.sleep(.5)
        shot("signing-in")
        click(1350, 60)
        check("Done closes it", until(lambda: not chrome(True)))
        check("and the page comes back", until(lambda: chrome(False)))
        time.sleep(2)
        shot("signed-in")
        click(HALF + 200, 210)
        check("and works", until(lambda: len(hits) > before, 5), hits)

        # A terminal goes below the chat.
        click(tab(0) + 170 - 60 + 20, 20)  # +
        shot("new-menu")
        click(RAIL + 170 + 60, BAR + 2 + 5 + 30 * 2 + 15)
        time.sleep(1.5)
        shot("terminal")
        check("a terminal opens below the chat", near(pixel(RAIL + 20, 450), (220, 179, 92)) or near(pixel(RAIL + 20, 451), (220, 179, 92)), (pixel(RAIL + 20, 450), pixel(RAIL + 20, 451)))
        # No click first: a terminal that opens has the keyboard.
        out = pathlib.Path(TMP, "typed.txt")
        type_text(f"echo Aa_{{1..2}} > {out}", enter=True)
        check("typing goes to the new terminal at once", out.exists() and out.read_text() == "Aa_1 Aa_2\n")
        out = pathlib.Path(TMP, "tokens.txt")
        type_text(f"echo ${{ONE_TOKEN-none}} ${{ONE_SERVER_TOKEN-none}} > {out}", enter=True)
        check("its shell doesn't have the Shell's tokens", out.exists() and out.read_text() == "none none\n", out.exists() and out.read_text())
        out = pathlib.Path(TMP, "after.txt")
        type_text("sleep 60", enter=True)
        x("key", "ctrl+c")
        time.sleep(.5)
        type_text(f"echo stopped > {out}", enter=True)
        check("Ctrl+C stops a program", until(out.exists, 3))
        x("key", "ctrl+d")
        check("a shell that ends takes its pane with it", until(lambda: not near(pixel(RAIL + 20, 450), (220, 179, 92)) and is_gold(RAIL + 20), 5))

        # Core decides about sharing.
        deny.set()
        click(buttons(HALF - 1)["share"], 20)
        time.sleep(.3)
        click(700, PRIVATE)
        time.sleep(.6)
        shot("denied")
        got = sent("share.private")
        check("a refused change to sharing is undone, with the reason", len(got) == 1 and bool(find(BAD, 460, 300, 520, 330)), got)
        deny.clear()
        x("key", "Escape")
        time.sleep(.4)

        # Another driver, from the arrow beside New Session. The Things are 860 wide in the middle of the 1200.
        go("one")
        click(1181, 73)
        shot("driver-menu")
        click(1181, 92 + 5 + 30 + 15)
        time.sleep(1.5)
        got = sent("session.new")
        check("a driver can be picked", [(a["driver"], a["title"]) for a in got] == [("codex", "New session")], got)
        world["sessions"][-1].update(status="running", turn_started_at=now_ms(), messages=[{"id": "1", "role": "user", "text": "Get it under 100."}, {"id": "2", "role": "thinking", "text": "Most of it is heap that Windows never gets back. " * 9}, {"id": "3", "role": "tool", "text": "Edited build.rs"}, {"id": "4", "role": "assistant", "text": "It settles at 97 MB."}])
        time.sleep(3)
        shot("running")
        click(1165, TOOLS)
        got = sent("session.stop")
        check("Stop reaches Core", [a["id"] for a in got] == ["new1"], got)
        time.sleep(2)
        shot("stopped")

    if PART == "tabs":
        go("one")
        time.sleep(.4)
        click(buttons(1440)["share"], 20)
        time.sleep(.4)
        dim = pixel(1300, 20)
        shot("share-workspace")
        x("key", "Escape")
        time.sleep(.5)
        check("Escape closes Share", dim != (29, 29, 29) and pixel(1300, 20) == (29, 29, 29), (dim, pixel(1300, 20)))
        x("windowsize", window, 820, 900)
        time.sleep(1)

        def new_tab(n, name):
            """Through the + menu of a pane that holds the Things and `n` pages."""
            click(plus(n), 20)
            click(plus(n) + 60, BAR + 2 + 5 + 15)
            time.sleep(.3)
            click(420, 60)
            type_text(f"/t/{name}", enter=True)

        def width(n):
            """How wide a tab is, as `strip` in stage.blood has it, with `n` pages and the Things."""
            left = 581 - 32 - 34 - 28
            each = left / (n + 1)
            return int(min(each if each >= 64 else (left - 30) / ((left - 30) // 64), 170))

        def plus(n): return RAIL + (n + 1) * width(n) + 6 + 14

        for n, name in enumerate(["builds", "quarterly-report", "agent-board", "google-calendar", "google-drive"]): new_tab(n, name)
        time.sleep(2)
        shot("narrow-tabs")
        for w in (1440, 720, 820):
            x("windowsize", window, w, 900)
            time.sleep(1)
            if w != 820: shot(f"tabs-{w}")
        menu_row(820, 3)  # Close Other Tabs
        time.sleep(1)
        shot("one-tab")
        check("one tab is left", bool(chrome(False)) and is_gold(RAIL + 20) and near(pixel(RAIL + 200, 0), (29, 29, 29)))
        click(RAIL + 170 - 14, 20)  # its cross
        check("a cross closes its tab the first time", until(lambda: not chrome(False)))
        shot("empty")
        go("one")  # brings the Things back
        time.sleep(.4)
        new_tab(0, "gmail")
        new_tab(1, "drive")
        check("tabs open again", until(lambda: chrome(False)))

        # Split down, move over, and drag back.
        x("windowsize", window, 1440, 900)
        time.sleep(1)
        menu_row(1440, 1)  # Split Down
        time.sleep(2)
        shot("split-down")
        low = 450  # the lower pane's top: half of the 899 the two share, and the line
        check("Split Down puts a page below", is_dim(RAIL + 170 + 20) and near(pixel(RAIL + 20, low), (220, 179, 92)), (pixel(RAIL + 190, 0), pixel(RAIL + 20, low)))
        menu_row(1440, 2, low)  # Move to Other Pane
        time.sleep(1)
        check("Move to Other Pane closes the empty one", is_gold(RAIL + 2 * 170 + 20) and not near(pixel(RAIL + 20, low), (220, 179, 92)))
        x("mousemove", tab(2), 20, "mousedown", 1)
        for at in ((700, 60), (1420, 450)):
            x("mousemove", *at)
            time.sleep(.2)
        x("key", "Escape")
        time.sleep(.3)
        shot("drag-given-up")
        x("mouseup", 1)
        time.sleep(.5)
        check("Escape gives up a drag", is_gold(RAIL + 2 * 170 + 20) and not is_gold(RAIL + 600 + 1 + 20))
        x("mousemove", tab(2), 20, "mousedown", 1)
        for at in ((700, 60), (1000, 300), (1420, 450)):
            x("mousemove", *at)
            time.sleep(.2)
        shot("dragging")
        x("mouseup", 1)
        time.sleep(1.5)
        shot("dropped")
        mid = RAIL + 600 + 1
        check("a tab dragged to an edge splits the pane", is_gold(mid + 20) and is_dim(RAIL + 170 + 20))
        drag((tab(0, mid), 20), (500, 20))
        time.sleep(.5)
        check("a tab dragged onto other tabs joins them", is_gold(RAIL + 2 * 170 + 20) and not is_gold(mid + 20))
        menu_row(1440, 4)  # Close All Tabs
        check("Close All closes them all", until(lambda: not chrome(False)))

        # A Thing opens from anywhere in its row.
        go("one")
        x("windowsize", window, 820, 900)
        time.sleep(1)
        x("mousemove", 560, 780)
        time.sleep(.4)
        shot("thing-hover")
        click(560, 780)  # ship-a-release, between its name and its kind
        time.sleep(.5)
        shot("skill")
        click(500, 300)
        x("key", "ctrl+End")
        type_text("One more line.")
        x("key", "ctrl+s")
        time.sleep(.6)
        got = sent("thing.save")
        check("a skill's row opens its unit", [a["id"] for a in got] == ["skill"], got)

    if PART == "chat":
        PY = "def grow(xs):\n    out = []\n    for x in xs:\n        if x > 1:\n            out.append(x * 2)\n    return out"
        CARD = 772  # the buttons of the approval card, when nothing is between it and the message box

        # An approval.
        check("a session that needs an answer has a gold dot", bool(find(GOLD, 180, row("s2") - 8, 50, 16)))
        go("s2")
        time.sleep(.8)
        shot("approval")
        click(505, CARD)
        got = sent("session.approve")
        check("one click answers an approval", [(a["id"], a["request"], a["allow"], a["always"]) for a in got] == [("s2", "a1", True, False)], got)
        time.sleep(1)
        check("and its dot goes", not find(GOLD, 180, row("s2") - 8, 50, 16))
        check("a failed step shows in red", bool(find(BAD, RAIL, 41, 1200, 700)))
        shot("approved")

        # A refused message.
        deny.set()
        type_text("keep this text", enter=True)
        shot("refused")
        check("a refused message says so above the box", bool(find(BAD, 470, 740, 740, 62)))
        deny.clear()
        x("key", "Return")
        time.sleep(1)
        got = sent("session.send")
        check("and is still there to send again", [a["text"] for a in got] == ["keep this text"] * 2, got)

        # Code, copied from a reply and pasted in the box.
        session = world["sessions"][1]
        session["messages"].append({"id": "py", "role": "assistant", "kind": "text", "at": now_ms(), "text": f"Run this:\n\n```python\n{PY}\n```"})
        time.sleep(3)
        shot("code")
        click(1166, 606)  # Copy, in the top right corner of the code
        shot("copied")
        x("mousemove", 838, BOX, "click", 1)
        x("key", "ctrl+v")
        time.sleep(.8)
        shot("pasted")
        type_text("", enter=True)
        got = sent("session.send")
        check("copied code keeps every space, and a paste its lines", got[-1]["text"] == PY, got[-1])
        type_text("one")
        x("key", "shift+Return")
        type_text("two", enter=True)
        check("Shift+Enter starts a new line", sent("session.send")[-1]["text"] == "one\ntwo", sent("session.send")[-1])

        # The pickers under the box.
        click(590, TOOLS)
        shot("mode-picker")
        click(700, 823)
        got = sent("session.config")
        check("a mode can be picked", [(a["id"], a.get("mode")) for a in got] == [("s2", "plan")], got)
        before = len(got)
        click(520, TOOLS)
        shot("model-picker")
        x("key", "Escape")
        time.sleep(.3)
        shot("picker-closed")
        check("Escape closes a picker", len(sent("session.config")) == before and near(pixel(600, 700), pixel(600, 640)))

        # A new session, typed into at once while Core is slow.
        SLOW_NEW.set()
        x("mousemove", 95, NEW, "click", 1)
        type_text("fix the build now", enter=True)
        check("typing works before Core has the session", bool(until(lambda: len(sent("session.send")) == 5, 6)), sent("session.send"))
        got = sent("session.new")
        last = sent("session.send")[-1]
        check("New session makes one session and keeps every letter", len(got) == 1 and (last["id"], last["text"]) == ("new1", "fix the build now"), (got, last))
        time.sleep(1)
        shot("new-session")
        check("and it is named after its first message", [a["title"] for a in sent("session.rename")] == ["fix the build now"], sent("session.rename"))

        # While an agent works, the window asks twice a second. An idle one is asked for less, and mostly gets a 304.
        time.sleep(1)
        snapshots.clear()
        time.sleep(6)
        check("an idle chat is asked about now and then, for free", 1 <= len(snapshots) <= 4 and all(same for _, same in snapshots), snapshots)
        world["sessions"][-1].update(status="running", turn_started_at=now_ms(), live={"text": "Looking at the build", "thinking": ""})
        time.sleep(3)
        snapshots.clear()
        time.sleep(4)
        shot("streaming")
        check("a running one twice a second", 6 <= len(snapshots) <= 10, len(snapshots))
        world["sessions"][-1].update(status="failed", live=None, error="The build machine is offline.")
        time.sleep(2)
        shot("failed")
        check("a failed session has a red dot and says why", bool(find(BAD, 180, row("new1") - 8, 50, 16)) and bool(find(BAD, 470, 100, 740, 660)))

    if PART == "long":
        def link(n): return f"[line {n}](http://127.0.0.1:{core.server_port}/hit?line{n})"
        text = "\n".join(f"This is line {n} of a long reply." for n in range(1, 500)) + "\n" + link(500)
        world["sessions"][3]["messages"] = [{"id": "1", "role": "user", "kind": "text", "text": "Count to 500.", "at": now_ms()}, {"id": "2", "role": "assistant", "kind": "text", "text": text, "at": now_ms()}]
        time.sleep(3)
        go("s3")
        time.sleep(1)
        for w in (1440, 960):
            x("windowsize", window, w, 900)
            time.sleep(1.5)
            shot(f"long-{w}")
            at = find(BLUE, RAIL, 500, w - RAIL, 300, 24)
            hits.clear()
            if at: click(at[0] + 2, at[1])
            check(f"line 500 shows and can be pressed at {w}", bool(at) and until(lambda: "line500" in hits, 8), (at, hits))
            menu_row(w, 4 if w == 1440 else 4)  # Close All Tabs, which is the page the link opened
            time.sleep(1)
        # A narrow split.
        click(buttons(960)["split"], 20)
        time.sleep(1.5)
        shot("long-split")
        at = find(BLUE, RAIL, 500, 340, 300, 24), find(BLUE, RAIL + 370, 500, 340, 300, 24)
        check("line 500 shows in both halves of a narrow split", all(at), at)
        menu_row(960, 4)
        x("windowsize", window, 1440, 900)
        time.sleep(1)

        # Scrolled up, it offers a way back and stays where it is.
        x("mousemove", 840, 400, "click", "--repeat", 20, 4)
        time.sleep(1)
        shot("scrolled-up")
        check("scrolled up, the end is out of sight", not find(BLUE, RAIL, 500, 1200, 300, 24))
        world["sessions"][3]["messages"].append({"id": "3", "role": "assistant", "kind": "text", "text": "One more " + link(501), "at": now_ms()})
        time.sleep(3)
        check("and new text doesn't move it", not find(BLUE, RAIL, 41, 1200, 750, 24))
        click(840, 798 - 10 - 15 + 8 + 4)
        time.sleep(.8)
        shot("jumped")
        check("Jump to latest goes to the end", bool(find(BLUE, RAIL, 500, 1200, 300, 24)))
        x("key", "Prior")
        time.sleep(.5)
        check("Page Up scrolls the chat", not find(BLUE, RAIL, 640, 1200, 150, 24))
        x("key", "ctrl+End")
        time.sleep(.5)
        check("and End goes back", bool(find(BLUE, RAIL, 500, 1200, 300, 24)))

        # Steps: a row for the group, then one step, then the rest of its output.
        long_out = "\n".join(f"row {n}" for n in range(1, 101))
        tool = {"call_id": "c", "name": "Bash", "kind": "command", "title": "make all", "status": "failed", "ended_at": now_ms(), "exit_code": 2, "input": "make all", "output": "row 1\n(cut)", "omitted": True, "files": []}
        whole[("s3", "t1")] = {"id": "t1", "role": "tool", "kind": "tool", "text": "make all", "tool": {**tool, "output": long_out + "\n", "omitted": False}}
        world["sessions"][3]["messages"] = [{"id": "t1", "role": "tool", "kind": "tool", "text": "make all", "at": now_ms() - 4000, "tool": tool}]
        time.sleep(3)
        shot("step-closed")
        check("a failed step has a red cross", bool(find(BAD, 1100, 50, 110, 60)))
        click(700, 73)
        time.sleep(.5)
        shot("step-open")
        high = find((41, 41, 41), 500, 100, 200, 260)  # its Show full output button
        if high: click(high[0], high[1] - 10)
        time.sleep(1.5)
        shot("step-full")
        check("the rest of the output can be shown", bool(high) and near(pixel(840, 700), (17, 17, 17)), (high, pixel(840, 700)))

    if PART == "manage":
        # Rename and archive, from a session's own menu.
        def session_menu(id, n):
            x("mousemove", 95, row(id))
            time.sleep(.3)
            click(215, row(id))
            shot(f"session-menu-{n}")
            click(240, row(id) + 11 + 4 + 5 + 30 * n + 15)
        session_menu("s3", 0)
        x("key", "ctrl+a")
        type_text("Receipts", enter=True)
        got = sent("session.rename")
        check("a session can be renamed in the rail", [(a["id"], a["title"]) for a in got] == [("s3", "Receipts")], got)
        session_menu("s4", 2)
        got = sent("session.archive")
        time.sleep(1)
        check("and archived", [a["id"] for a in got] == ["s4"], got)
        shot("archived")

        # Search.
        x("key", "ctrl+k")
        time.sleep(.4)
        type_text("receipts")
        shot("search")
        x("key", "Return")
        time.sleep(.8)
        check("Ctrl+K finds a session and Enter opens it", lit("s3"), pixel(12, row("s3")))
        check("and only its row is lit", [r for r in rail() if lit(r)] == ["s3"], [r for r in rail() if lit(r)])
        click(95, SEARCH)
        time.sleep(.4)
        shot("search-empty")
        x("key", "Escape")
        time.sleep(.4)

        # The sidebar and Settings, by key.
        x("key", "ctrl+b")
        time.sleep(.5)
        shot("no-rail")
        check("Ctrl+B hides the sidebar", is_gold(52 + 1 + 20))
        x("key", "ctrl+b")
        x("key", "ctrl+comma")
        time.sleep(.6)
        shot("settings")
        check("Ctrl+, opens Settings", is_gold(RAIL + 170 + 20) or is_gold(HALF + 20))
        at = COMPACT
        click(*at)
        time.sleep(.6)
        shot("compact")
        kept = pathlib.Path(TMP, "shell.json")
        check("a preference is kept on this computer", kept.exists() and json.loads(kept.read_text())["compact"] is True, kept.exists() and kept.read_text())
        ROW = 25
        go("one")

        # Sharing: add someone, then take them out again.
        click(buttons(1440)["share"], 20)
        time.sleep(.4)
        click(600, ADD)
        type_text("Sam")
        click(955, ADD)
        time.sleep(.6)
        shot("share-added")
        got = sent("share.add")
        check("a person can be added", [(a["id"], a["name"], a["role"]) for a in got] == [("one", "Sam", "member")], got)
        time.sleep(1)
        click(965, SAM)
        got = sent("share.remove")
        check("and removed", [(a["id"], a["name"]) for a in got] == [("one", "Sam")], got)
        x("key", "Escape")
        time.sleep(.3)

        # A revoke asks first.
        go("devices")
        time.sleep(.5)
        shot("devices")
        click(*REVOKE)
        time.sleep(.4)
        shot("revoke")
        check("Revoke asks first", not sent("grant.revoke"))
        click(*YES)
        got = sent("grant.revoke")
        check("and then does it", len(got) == 1, got)

        # The terminal.
        go("s1")
        x("key", "ctrl+j")
        time.sleep(2)
        out = pathlib.Path(TMP, "typed.txt")
        type_text(f"echo hi > {out}", enter=True)
        shot("ctrl-j")
        check("Ctrl+J opens a terminal with the keyboard", until(out.exists, 4))

    core.shutdown()
    core.server_close()
    time.sleep(4)
    check("it keeps running without Core", shell.poll() is None)

    wm = subprocess.Popen(["openbox"], **quiet)
    time.sleep(1)
    subprocess.run(["wmctrl", "-c", "the One App"], **quiet)
    try: check("it closes cleanly", shell.wait(10) == 0, shell.returncode)
    except subprocess.TimeoutExpired: check("it closes cleanly", False, "still open")
    time.sleep(.5)
    left = subprocess.run(["pgrep", "-f", TMP], capture_output=True, text=True).stdout.split()
    check("no browser is left behind", not left, left)
finally:
    for p in (shell, wm, x11):
        if p and p.poll() is None: p.terminate()
sys.exit(1 if failures else 0)
