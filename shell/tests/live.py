#!/usr/bin/env python3
"""Drives the built Shell in a real window against a stand-in Core, with a real mouse and keyboard.

usage: live.py SHELL_BINARY SIDECAR_BINARY [FOLDER_FOR_PICTURES]
Without PART in the environment, both parts run at once.
needs: Xvfb, xdotool, openbox, wmctrl, ImageMagick, Google Chrome, and Mesa's software Vulkan driver (lvp)
"""
import http.server, json, os, pathlib, subprocess, sys, tempfile, threading, time

SHELL, SIDECAR = (os.path.abspath(p) for p in sys.argv[1:3])
REPO = pathlib.Path(__file__).resolve().parents[2]
PART = os.environ.get("PART")
if not PART:
    both = [subprocess.Popen([sys.executable, *sys.argv], env={**os.environ, "PART": p}) for p in ("work", "tabs")]
    sys.exit(max([p.wait() for p in both]))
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
env.pop("ONE_SERVER_TOKEN", None)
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

    if PART == "work":
        click(1268, 741)
        type_text("s3 cret!", enter=True)
        got = sent("secret.submit")
        check("a secret reaches Core once", [a["value"] for a in got] == ["s3 cret!"], got)

        click(1220, 828)
        type_text("hello there", enter=True)
        got = sent("session.send")
        check("a message reaches Core", [a["text"] for a in got] == ["hello there"], got)

        click(110, 283)  # Build Status, a page Core serves
        time.sleep(3)
        click(439, 210)
        click(439, 300)
        type_text("a b")
        x("key", "BackSpace")
        time.sleep(.8)
        check("clicks and keys reach the page", hits == ["click", "a", "a%20", "a%20b", "a%20"], hits)

        # Clicks on words, far from the last thing in their row.
        lit = pixel(60, 305)  # the open session's row
        click(95, 109)  # Andre, by its name
        shot("andre")
        check("a workspace's name opens it", lit != (23, 23, 23) and pixel(60, 305) == (23, 23, 23), lit)
        click(95, 109)
        time.sleep(.3)
        click(95, 109)
        click(95, 196)  # "the One App", which is in the same place
        time.sleep(.5)
        shot("back")

        # Sign in, in a Chrome window of its own.
        click(110, 283)
        time.sleep(1)
        before = len(hits)
        click(970, 60)
        check("Sign in opens a plain Chrome", until(lambda: chrome(True)), chrome(False))
        check("and closes the hidden one", until(lambda: not chrome(False)))
        time.sleep(2)
        x("windowraise", window)
        x("windowfocus", window)
        time.sleep(.5)
        shot("signing-in")
        click(970, 60)
        check("Done closes it", until(lambda: not chrome(True)))
        check("and the page comes back", until(lambda: chrome(False)))
        time.sleep(2)
        shot("signed-in")
        click(439, 210)
        check("and works", until(lambda: len(hits) > before, 5), hits)

        click(445, 20)  # Code
        time.sleep(1)
        click(600, 780)
        out = pathlib.Path(TMP, "typed.txt")
        type_text(f"echo Aa_{{1..2}} > {out}", enter=True)
        check("the terminal runs a command", out.exists() and out.read_text() == "Aa_1 Aa_2\n")

        deny.set()
        click(1073, 20)
        click(760, 375)
        got = sent("share.set")
        check("Core decides a role change", len(got) == 1 and world["members"][0]["role"] != got[0]["role"], got)

    if PART == "tabs":
        # Half a screen: the session takes the wide rail's place until the rail is opened again.
        click(445 - 170, 20)  # Code
        time.sleep(1)
        click(600, 780)
        click(1073, 20)
        dim = pixel(1430, 20)
        x("key", "Escape")  # the terminal had the keyboard
        time.sleep(.5)
        check("Escape closes Share", dim != (29, 29, 29) and pixel(1430, 20) == (29, 29, 29), (dim, pixel(1430, 20)))
        x("windowsize", window, 820, 900)
        time.sleep(1)
        shot("narrow-session")
        click(26, 54)
        time.sleep(.5)

        def after(n):
            """Where the tabs end, as `strip` in stage.blood lays them out, and how wide one is."""
            left = 820 - 239 - 28 - 98
            icons = (left - 164) // max(n, 1) >= 100
            wide = min((left - 164) // max(n, 1) if icons else (left - 118) // n, 170)
            return 239 + n * wide + (164 if icons else 118), wide

        def new_tab(n, name):
            click(after(n)[0] + 20, 20)
            click(420, 60)
            type_text(f"/t/{name}", enter=True)

        for n, name in enumerate(["builds", "quarterly-report", "agent-board", "google-calendar", "google-drive"]): new_tab(n, name)
        time.sleep(2)
        shot("narrow-tabs")
        for w in (1440, 720, 820):
            x("windowsize", window, w, 900)
            time.sleep(1)
            if w != 820: shot(f"tabs-{w}")
        end, wide = after(5)
        click(end + 46, 20)
        shot("tab-menu")
        click(end + 90, 88)  # Close other tabs
        time.sleep(1)
        shot("one-tab")
        check("one tab is left", bool(chrome(False)))
        click(239 + after(1)[1] - 14, 20)  # its cross
        check("a cross closes its tab the first time", until(lambda: not chrome(False)))
        new_tab(0, "gmail")
        new_tab(1, "drive")
        check("tabs open again", until(lambda: chrome(False)))
        end = after(2)[0]
        click(end + 46, 20)
        click(end + 90, 118)  # Close all tabs
        check("Close all closes them all", until(lambda: not chrome(False)))

        # A Thing opens from anywhere in its row.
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
