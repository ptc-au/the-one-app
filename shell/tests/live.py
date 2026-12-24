#!/usr/bin/env python3
"""Drives the built Shell in a real window against a stand-in Core, with a real mouse and keyboard.

usage: live.py SHELL_BINARY SIDECAR_BINARY [FOLDER_FOR_PICTURES]
Without PART in the environment, all the parts run at once.
needs: Xvfb, xdotool, openbox, wmctrl, ImageMagick, Google Chrome, and Mesa's software Vulkan driver (lvp)
"""
import http.server, json, os, pathlib, signal, subprocess, sys, tempfile, threading, time

SHELL, SIDECAR = (os.path.abspath(p) for p in sys.argv[1:3])
REPO = pathlib.Path(__file__).resolve().parents[2]
PART = os.environ.get("PART")
if not PART:
    parts = [subprocess.Popen([sys.executable, *sys.argv], env={**os.environ, "PART": p}) for p in ("panes", "work", "tabs")]
    sys.exit(max([p.wait() for p in parts]))
SHOTS = sys.argv[3] if len(sys.argv) > 3 else None
TMP = tempfile.mkdtemp(prefix="one-shell-live-")
LVP = "/usr/share/vulkan/icd.d/lvp_icd.json"

demo = (REPO / "shell/src/demo.blood").read_text()
world = json.JSONDecoder().raw_decode(demo[demo.index("{"):])[0]
actions, hits, deny = [], [], threading.Event()

PAGE = """<title>%s</title><body style="margin:0">
<button style="position:absolute;left:100px;top:100px;width:200px;height:60px" onclick="fetch('/hit?click')">Run</button>
<input style="position:absolute;left:100px;top:200px;width:300px;height:40px" oninput="fetch('/hit?'+encodeURIComponent(this.value))">"""


class Core(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_): pass

    def reply(self, status, body, kind="application/json"):
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/api/shell/snapshot": return self.reply(200, json.dumps(world).encode())
        if self.path.startswith("/hit?"):
            hits.append(self.path[5:])
            return self.reply(200, b"{}")
        name = self.path.strip("/").split("/")[-1].replace("-", " ").capitalize()
        self.reply(200, (PAGE % name).encode(), "text/html")

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        actions.append(body)
        if deny.is_set(): return self.reply(403, b"{}")
        for s in world["sessions"]:
            if s["id"] == body["id"] and body["action"].startswith("secret."): s["secret"] = None
        if body["action"] == "share.private":
            for s in world["sessions"]:
                if s["id"] == body["id"]: s["private"] = body["private"]
        if body["action"] == "session.new":
            world["sessions"].append({**world["sessions"][1], "id": (made := f"new{len(sent('session.new'))}"), "workspace": body["id"], "title": body["title"], "driver": body["driver"], "private": False, "messages": []})
            return self.reply(200, json.dumps({"ok": True, "id": made}).encode())
        if body["action"] == "session.stop":
            for s in world["sessions"]:
                if s["id"] == body["id"]: s["status"] = "idle"
        self.reply(200, b"{}")


failures = 0


def check(name, good, detail=""):
    global failures
    failures += not good
    print("ok  " if good else "FAIL", f"{PART}: {name}", "" if good else detail)


core = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Core)
threading.Thread(target=core.serve_forever, daemon=True).start()
x11 = subprocess.Popen(["Xvfb", "-displayfd", "1", "-screen", "0", "1440x900x24"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
display = ":" + x11.stdout.readline().strip()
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
    # Rows of the rail. The One App's moves down when it is open, as Gmail then shows above it.
    ONE, ONE_OPEN, S1 = 225, 254, 428

    def open_session():
        """s1 with Build Status, a page Core serves, beside its chat."""
        click(95, ONE)
        time.sleep(.3)
        click(110, S1)
        time.sleep(.3)
        shot("session")
        check("a session has a pane of its own", is_gold(RAIL + 20) and not is_dim(RAIL + LEFT + 21))
        click(110, 370)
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
        click(1268, 741)
        check("a press in a pane focuses it", is_dim(RAIL + 20) and is_gold(RAIL + LEFT + 21))
        type_text("s3 cret!", enter=True)
        got = sent("secret.submit")
        check("a secret reaches Core once", [a["value"] for a in got] == ["s3 cret!"], got)

        click(1220, 828)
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
        click(825, 500)
        got = sent("share.set")
        check("Share in a chat is for that session", len(got) == 1 and got[0]["id"] == "s1", got)
        click(700, 554)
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
        click(95, 109)
        time.sleep(.4)
        shot("andre")
        check("a workspace keeps its own panes", is_dim(RAIL + 20) and is_gold(RAIL + LEFT + 21))
        click(95, ONE)
        time.sleep(.3)
        click(110, S1)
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
        click(110, 573)  # ship-a-release, which has no page
        click(HALF + 200, 300)
        x("key", "ctrl+End")
        type_text("# rail")
        x("key", "ctrl+s")
        time.sleep(.6)
        shot("all-things")
        got = sent("thing.save")
        check("a skill in the rail opens its unit", [a["id"] for a in got] == ["skill"], got)
        click(180, 880)
        lit = pixel(60, 254)  # the open session's row, right under its workspace
        click(180, 880)
        check("Hide things leaves the sessions", lit != (23, 23, 23) and pixel(60, 428) == lit, (lit, pixel(60, 428)))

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

        # A new session opens by itself.
        click(192, ONE_OPEN)
        check("New session reaches Core", [(a["id"], a["driver"], a["title"]) for a in sent("session.new")] == [("one", "claude-code", "Claude Code")], sent("session.new"))
        time.sleep(1.5)
        shot("new-session")
        check("and opens", is_gold(RAIL + 20) and not is_dim(HALF + 20) and not is_gold(HALF + 20) and pixel(60, 486) != (23, 23, 23), pixel(60, 486))

        deny.set()
        click(buttons(1440)["share"], 20)
        time.sleep(.3)
        shot("denied")
        before = len(sent("share.private"))
        click(700, 477)
        got = sent("share.private")
        check("Core decides about sharing", len(got) == before + 1 and got[-1]["id"] == "new1" and not world["sessions"][-1]["private"], got)
        deny.clear()
        x("key", "Escape")
        time.sleep(.4)

        # Another driver, from the arrow beside New Session. The Things are 860 wide in the middle of the 1200.
        click(95, ONE_OPEN)
        click(1181, 73)
        shot("driver-menu")
        click(1181, 92 + 5 + 30 + 15)
        got = sent("session.new")
        check("a driver can be picked", (got[-1]["driver"], got[-1]["title"]) == ("antigravity", "Antigravity"), got)
        time.sleep(1.5)
        world["sessions"][-1].update(status="running", messages=[{"role": "user", "text": "Get it under 100."}, {"role": "thinking", "text": "Most of it is heap that Windows never gets back. " * 9}, {"role": "tool", "text": "Edited build.rs"}, {"role": "assistant", "text": "It settles at 97 MB."}])
        time.sleep(4)
        shot("running")
        click(1165, 867)
        got = sent("session.stop")
        check("Stop reaches Core", [a["id"] for a in got] == ["new2"], got)
        time.sleep(2)
        shot("stopped")

    if PART == "tabs":
        click(95, ONE)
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
        click(95, ONE_OPEN)  # brings the Things back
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
        click(95, ONE_OPEN)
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
        type_text("# more")
        x("key", "ctrl+s")
        time.sleep(.6)
        got = sent("thing.save")
        check("a skill's row opens its unit", [a["id"] for a in got] == ["skill"], got)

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
