#!/usr/bin/env python3
"""Drives the built Shell in a real window against a stand-in Core, with a real mouse and keyboard.

usage: live.py SHELL_BINARY SIDECAR_BINARY
needs: Xvfb, xdotool, openbox, wmctrl, and Mesa's software Vulkan driver (lvp)
"""
import http.server, json, os, pathlib, subprocess, sys, tempfile, threading, time

SHELL, SIDECAR = (os.path.abspath(p) for p in sys.argv[1:3])
REPO = pathlib.Path(__file__).resolve().parents[2]
TMP = tempfile.mkdtemp(prefix="one-shell-live-")
LVP = "/usr/share/vulkan/icd.d/lvp_icd.json"

demo = (REPO / "shell/src/demo.blood").read_text()
world = json.JSONDecoder().raw_decode(demo[demo.index("{"):])[0]
actions, hits, deny = [], [], threading.Event()

PAGE = b"""<title>Builds</title><body style="margin:0">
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
        self.reply(200, PAGE, "text/html")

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
    print("ok  " if good else "FAIL", name, "" if good else detail)


core = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Core)
threading.Thread(target=core.serve_forever, daemon=True).start()
display = next(f":{n}" for n in range(90, 120) if not os.path.exists(f"/tmp/.X11-unix/X{n}"))
env = {**os.environ, "DISPLAY": display, "VK_ICD_FILENAMES": LVP, "VK_DRIVER_FILES": LVP, "ONE_DATA_DIR": TMP,
       "ONE_BROWSER_SIDECAR": SIDECAR, "ONE_SERVER_URL": f"http://127.0.0.1:{core.server_port}", "SHELL": "/bin/bash"}
env.pop("WAYLAND_DISPLAY", None)
env.pop("ONE_SERVER_TOKEN", None)
quiet = {"env": env, "stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL}
x11 = subprocess.Popen(["Xvfb", display, "-screen", "0", "1440x900x24"], **quiet)
time.sleep(1)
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

    click(1268, 741)
    type_text("s3 cret!", enter=True)
    got = sent("secret.submit")
    check("a secret reaches Core once", [a["value"] for a in got] == ["s3 cret!"], got)

    click(1220, 828)
    type_text("hello there", enter=True)
    got = sent("session.send")
    check("a message reaches Core", [a["text"] for a in got] == ["hello there"], got)

    click(110, 257)  # Build Status, a page Core serves
    time.sleep(3)
    click(439, 210)
    click(439, 300)
    type_text("a b")
    x("key", "BackSpace")
    time.sleep(.8)
    check("clicks and keys reach the page", hits == ["click", "a", "a%20", "a%20b", "a%20"], hits)

    click(395, 20)  # Code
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
