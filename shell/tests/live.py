#!/usr/bin/env python3
"""Drives the built Shell in a real window against a stand-in Core, with a real mouse and keyboard.

usage: live.py SHELL_BINARY SIDECAR_BINARY [FOLDER_FOR_PICTURES]
Without PART in the environment, all the parts run at once.
needs: Xvfb, xdotool, openbox, wmctrl, ImageMagick, Google Chrome, and Mesa's software Vulkan driver (lvp)
"""
import base64, fcntl, hashlib, http.server, json, os, pathlib, pty, re, signal, struct, subprocess, sys, tempfile, termios, threading, time, tomllib, urllib.parse, zlib

SHELL, SIDECAR = (os.path.abspath(p) for p in sys.argv[1:3])
REPO = pathlib.Path(__file__).resolve().parents[2]
PART = os.environ.get("PART")
if not PART:
    parts = [subprocess.Popen([sys.executable, *sys.argv], env={**os.environ, "PART": p}) for p in ("panes", "work", "tabs", "chat", "long", "manage", "care", "back", "home", "fit", "ask", "habits", "finding", "desk", "finish", "signin", "bench", "rescue", "daily", "blood", "spaces", "folders", "review", "setup")]
    sys.exit(max([p.wait() for p in parts]))
SHOTS = sys.argv[3] if len(sys.argv) > 3 else None
TMP = tempfile.mkdtemp(prefix="one-shell-live-")
LVP = "/usr/share/vulkan/icd.d/lvp_icd.json"

demo = (REPO / "shell/src/demo.blood").read_text()
world = json.JSONDecoder().raw_decode(demo[demo.index("{"):])[0]
if PART != "folders":  # here "the One App" is a Space of its own, and no computer waits
    next(w for w in world["workspaces"] if w["id"] == "one")["parent"] = ""
    world["things"] = [t for t in world["things"] if t["id"] != "mac-studio"]
    world["devices"] = [d for d in world["devices"] if d["id"] != "mac-studio"]
actions, hits, deny = [], [], threading.Event()
missing = []  # what was asked of a thread that is gone
searches = []  # what was looked for inside messages and documents
pages = []  # the pages that were asked for
icons = []  # the Things whose icon was asked for
PINK = (255, 0, 200)
def _part(name, data): return struct.pack(">I", len(data)) + name + data + struct.pack(">I", zlib.crc32(name + data))
# The icon of a website: 32 by 32 of one colour that nothing else has.
ICON = b"\x89PNG\r\n\x1a\n" + _part(b"IHDR", struct.pack(">IIBBBBB", 32, 32, 8, 2, 0, 0, 0)) + _part(b"IDAT", zlib.compress((b"\0" + bytes(PINK) * 32) * 32)) + _part(b"IEND", b"")
if PART == "review":  # two folders, one in the other, with the thread that needs an answer in the inner one
    world["workspaces"] += [{"id": "clients", "name": "Clients", "parent": "one", "private": False}, {"id": "acme", "name": "Acme", "parent": "clients", "private": False}]
    next(s for s in world["threads"] if s["id"] == "s2")["workspace"] = "acme"
    next(s for s in world["threads"] if s["id"] == "s1")["secret"] = None
    next(s for s in world["threads"] if s["id"] == "s1")["status"] = "idle"
snapshots = []  # when each was asked for, the mark it had, the thread it was for, the time zone, and how long Core could wait
GOOD = "tok-good-1234"  # the token that Core takes in the part about signing in
REVOKED = set()  # tokens that Core took once and doesn't any more
OTHER = "tok-other-1234"  # and the one of someone else
files = {"notes": "# Leave ideas\n\n- Two weeks in Tasmania", "grant-ts": "// Checks a grant.\nexport const check = (g: Grant) => g.owner !== \"\" && g.n >= 1;\n"}  # the text of files, by Thing
SLOW_NEW = threading.Event()  # makes thread.new take a second
now_ms = lambda: int(time.time() * 1000)
for t in world["things"]: t["revision"] = 1
world["archived_threads"] = []
world["archived_things"] = []
for s in world["threads"]:  # the demo's times say how long ago
    s["updated_at"] = now_ms() - s["updated_at"]
    if s.get("turn_started_at"): s["turn_started_at"] = now_ms() - s["turn_started_at"]
    for m in s["messages"]:
        m["at"] = now_ms() - m["at"]
        if m.get("tool", {}).get("ended_at"): m["tool"]["ended_at"] = now_ms() - m["tool"]["ended_at"]

# What the part "daily" adds to a page: a field for a file, a download, and a link to another page.
DAILY = """<input type=file style="position:absolute;left:100px;top:540px;width:300px;height:40px" onchange="hit('file-'+this.files[0].name)">
<a href="/plan.zip" style="position:absolute;left:100px;top:600px;width:200px;height:40px;background:#ddd">Get it</a>
<a href="/t/other" style="position:absolute;left:400px;top:600px;width:200px;height:40px;background:#ddd">Go on</a>
<script>onpageshow=()=>hit('shown')</script>"""
revisions = []  # what Core kept of a file, the newest one first
calls = []  # what a Blood screen asked its Thing
def screen(green):
    """A Blood screen: a button that counts, and a box that tells its Thing what is in it. Its background is this green."""
    return """
pub enum Msg { Add, Type { text: str }, Got { json: str } }
pub struct App { count: str = "0", text: str = "", calls: Vec<Call> = [] }
pub fn open() -> App { App {} }
pub fn App.take_call(mut a: App) -> Option<Call> { .Some(a.calls.remove(0) ?? return .None) }
pub fn answered(a: Answer) -> Msg { .Got { json: a.json.clone() } }
impl ui.App<Msg> for App {
    fn draw(s: App, mut v: ui.View<Msg>) {
        let page = v.style(ui.Style { bg: .Some(ui.Color.srgb(0, GREEN, 0, 1.0)), color: .Some(ui.Color.srgb(255, 255, 255, 1.0)) })
        let on = v.style(ui.Style { bg: .Some(ui.Color.srgb(0, 0, 255, 1.0)) })
        v.col("page", ui.Box { w: .Fill, h: .Fill, gap: 20.0, style: page, pad: ui.Insets.all(100.0) }) { mut v =>
            v.button_styled("add", "Add one", on, .Add)
            v.text("n", s.count, ui.StyleId.none())
            v.field("box", "Box", s.text, ui.FieldSpec { h: .Fixed { pt: 40.0 } }) { move text => Msg.Type { text } }
        }
    }
    fn on(mut s: App, msg: Msg, mut _cmds: ui.Cmds<Msg>) {
        match msg {
            .Add => s.calls.push(Call { method: "add", input: "[1, 2]" })
            .Type { text } => { s.text = text.clone(); s.calls.push(Call { method: "type", input: std.json.encode<str>(text) }) }
            .Got { json } => if json.starts_with("7") { s.count = json.clone() }
        }
    }
}
""".replace("GREEN", str(green))
screens = {"builds": screen(90), "claims-app": screen(120), "gh": "this is not Blood"}  # the code of each Thing's screen
if PART == "blood":
    for t in world["things"]:
        if t["id"] in screens: t.update(runtime="blood", has_blood_ui=True, blood_ui_url=f"/things/{t['id']}/blood-ui/~ticket/", url=f"/things/{t['id']}/blood-ui/~ticket/")

archived = {}
whole = {}  # messages in full, by thread and message
PAGE = """<title>%s</title><body style="margin:0">
<button style="position:absolute;left:100px;top:100px;width:200px;height:60px" onclick="hit('click')">Run</button>
<input style="position:absolute;left:100px;top:200px;width:300px;height:40px" oninput="hit(encodeURIComponent(this.value))">
<div id="d" style="position:absolute;left:100px;top:300px;width:200px;height:60px;background:#ddd">Drag</div>
<button style="position:absolute;left:100px;top:400px;width:200px;height:60px" onclick="hit('name-'+prompt('Your name?','Sam'))">Ask</button>
<p style="position:absolute;left:100px;top:480px">A cat, another cat and a dog.</p>
<script>let sent=Promise.resolve();function hit(what){sent=sent.then(()=>fetch('/hit?'+what)).catch(()=>{})}  // one after the other, so they arrive in order
let from=null,moves=0;d.onmousedown=e=>{from=e.clientX;moves=0};onmousemove=()=>{moves++};onmouseup=e=>{if(from!==null)hit(moves>1&&Math.abs(e.clientX-from)>40?'dragged':'not-dragged');from=null};
d.onmouseenter=()=>{d.style.background='rgb(0,120,255)'}</script>"""


class Shell:
    """A shell on another computer, as Core has it: what it wrote, in numbered chunks."""
    def __init__(self, cols, rows):
        self.chunks, self.code = [], None
        self.fd, far = pty.openpty()
        self.size(cols, rows)
        self.of = subprocess.Popen(["/bin/sh"], stdin=far, stdout=far, stderr=far, start_new_session=True, cwd=TMP, env={"PATH": os.environ["PATH"], "PS1": "far$ ", "TERM": "xterm-256color"},
                                   preexec_fn=lambda: fcntl.ioctl(0, termios.TIOCSCTTY, 0))
        os.close(far)
        threading.Thread(target=self.listen, daemon=True).start()

    def size(self, cols, rows): fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

    def listen(self):
        while True:
            try: got = os.read(self.fd, 65536)
            except OSError: got = b""  # its last program ended
            if not got: break
            self.chunks.append(base64.b64encode(got).decode())
        self.code = self.of.wait()

ptys, pty_asks = {}, []  # the shells by id, and everything that was asked of them
pty_problem = []  # why the next one can't start


class Core(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_): pass

    def reply(self, status, body, kind="application/json", etag=None):
        self.send_response(status)
        if etag: self.send_header("ETag", etag)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        try:
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError): self.close_connection = True  # the window hung up, as it does with a question that is out of date

    def locked(self):
        """Core doesn't know who asks."""
        if self.path.split("?")[0] in ("/api/auth/invite", "/api/auth/exchange-code"): return False
        if PART != "signin" or not self.path.startswith("/api/") or self.headers.get("Authorization") in [f"Bearer {t}" for t in (GOOD, OTHER) if t not in REVOKED]: return False
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        self.reply(401, json.dumps({"ok": False, "error": "sign in first"}).encode())
        return True

    def do_GET(self):
        if self.locked(): return
        if self.path == "/api/auth/invite?code=in-42": return self.reply(200, b'{"workspace":"Family","role":"member"}')
        if self.path == "/api/auth/me": return self.reply(200, b'{"id":"u2","name":"Sam"}' if self.headers.get("Authorization") == f"Bearer {OTHER}" else b'{"id":"u1","name":"Andre"}')
        if self.path.split("?")[0] == "/api/shell/snapshot":
            asked = urllib.parse.parse_qs(self.path.partition("?")[2], keep_blank_values=True)
            since, wait = asked.get("since", [""])[0], int(asked.get("wait", ["0"])[0]) / 1000
            snapshots.append((time.time(), since, asked.get("active", [""])[0], self.headers.get("X-UTC-Offset-Minutes"), wait))
            end = time.time() + wait
            while True:  # as Core does: the answer comes once something is new, or when the time is up
                body = json.dumps(world).encode()
                mark = str(int(hashlib.sha1(body).hexdigest()[:12], 16))
                if mark != since: return self.reply(200, b'{"rev":%s,' % mark.encode() + body[1:], etag=f'"{mark}"')
                if time.time() >= end: return self.reply(304, b"", etag=f'"{mark}"')
                time.sleep(.02)
        if self.path.startswith("/api/shell/thread/"):
            _, _, _, _, sid, _, mid = self.path.split("/")
            return self.reply(200, json.dumps({"ok": True, "message": whole[(sid, mid)]}).encode())
        if self.path.startswith("/api/shell/search?"):
            asked = urllib.parse.parse_qs(self.path.partition("?")[2])
            searches.append(asked["q"][0])
            found = [{"kind": "message", "id": s["id"], "workspace": s["workspace"], "title": s["title"], "snippet": m["text"], "message_id": m["id"]} for s in world["threads"] for m in s["messages"] if asked["q"][0].lower() in m.get("text", "").lower()]
            return self.reply(200, json.dumps({"results": found}).encode())
        if self.path.startswith("/api/shell/favicon?"):
            icons.append(self.path.partition("thing=")[2])
            return self.reply(200, ICON, "image/png") if icons[-1] == "gh" else self.reply(404, b"{}")
        if self.path.startswith("/api/shell/blood-ui?"):
            thing = self.path.partition("thing=")[2]
            code = screens[thing]
            return self.reply(200, json.dumps({"ok": True, "thing_id": thing, "hash": hashlib.sha256(code.encode()).hexdigest(), "ui_code": code, "wasm_url": f"/things/{thing}/blood-ui/", "owner_trusted": thing != "claims-app"}).encode())
        if self.path.startswith("/api/shell/thing/") and self.path.endswith("/history"):
            return self.reply(200, json.dumps({"ok": True, "revisions": revisions}).encode())
        if self.path.startswith("/api/shell/pty/read?"):
            asked = urllib.parse.parse_qs(self.path.partition("?")[2])
            one, after, end = ptys.get(asked["id"][0]), int(asked["after"][0]), time.time() + int(asked["wait"][0]) / 1000
            if not one: return self.reply(404, b'{"ok":false,"error":"there is no terminal"}')
            while len(one.chunks) <= after and one.code is None and time.time() < end: time.sleep(.01)
            seq = len(one.chunks)
            return self.reply(200, json.dumps({"ok": True, "seq": seq, "chunks": one.chunks[after:seq], "closed": one.code is not None, "exit_code": one.code}).encode())
        if self.path == "/api/oauth/google/start?thing_id=google":
            actions.append({"action": "START"})
            return self.reply(200, b'{"ok":true,"url":"https://accounts.example.com/signin"}')
        if self.path == "/plan.zip":
            self.send_response(200)
            for k, v in (("Content-Type", "application/zip"), ("Content-Disposition", "attachment; filename=plan.zip"), ("Content-Length", "2")): self.send_header(k, v)
            self.end_headers()
            return self.wfile.write(b"PK")
        if self.path.startswith("/hit?"):
            hits.append(self.path[5:])
            return self.reply(200, b"{}")
        pages.append(self.path.split("?")[0])
        name = self.path.strip("/").split("/")[-1].replace("-", " ").capitalize()
        asks = "<script>onbeforeunload=e=>e.preventDefault()</script>" if name == "Unsaved" else ""
        self.reply(200, (PAGE % name + asks + (DAILY if name == "Daily" else "")).encode(), "text/html")

    def rpc(self, body):
        """What plugins/file does, with the version of a file as its blob."""
        thing, given = next(t for t in world["things"] if t["id"] == body["thing_id"]), body["input"]
        actions.append({"action": body["tool"], "id": thing["id"], **given})
        config = tomllib.loads(thing["toml"])
        no = lambda why: self.reply(502, json.dumps({"ok": False, "error": why}).encode())
        # A file that was only just made is empty text.
        new = "blob" not in config
        if not new and not config.get("mime", "").startswith("text/"): return no(f"{thing['name']} isn't text. Use file_download.")
        if body["tool"] == "file_read": return self.reply(200, json.dumps({"ok": True, "result": {"text": files.get(thing["id"], ""), "version": config.get("blob", ""), "revision": 0 if new else thing["revision"]}}).encode())
        if given["version"] != config.get("blob", ""): return no("This file changed since you read it. Read it again first.")
        put(thing, given["text"])
        self.reply(200, json.dumps({"ok": True, "result": {"version": tomllib.loads(thing["toml"])["blob"], "size": len(given["text"]), "revision": thing["revision"]}}).encode())

    def do_POST(self):
        if self.locked(): return
        if self.path == "/api/rpc": return self.rpc(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
        if self.path.endswith("/blood-ui/call"):
            asked = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            calls.append((self.path.split("/")[2], self.headers.get("Authorization"), asked["method"], asked["input"]))
            return self.reply(200, json.dumps({"result": 7 if asked["method"] == "add" else None}, indent=2).encode())
        if self.path == "/api/auth/logout": self.rfile.read(int(self.headers["Content-Length"])); return self.reply(200, b'{"ok":true}')
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path == "/api/auth/invites":
            actions.append({**body, "action": "INVITE"})
            return self.reply(200, json.dumps({"code": "c0de" * 8, "expires_at": now_ms() + 7 * 86400000}).encode())
        if self.path == "/api/auth/invite":
            actions.append({**body, "action": "JOIN"})
            return self.reply(200, json.dumps({"token": GOOD, "user": "u2"}).encode())
        if self.path == "/api/oauth/google/client":
            actions.append({**body, "action": "CLIENT"})
            next(t for t in world["things"] if t["id"] == "google")["oauth"]["configured"] = True
            return self.reply(200, b'{"ok":true}')
        if self.path == "/api/auth/connect-code":
            actions.append({"action": "CODE"})
            at = f"http://127.0.0.1:{core.server_port}"
            return self.reply(200, json.dumps({"ok": True, "code": "c0de42", "expires_in": 600, "device_command": f"one device --server {at} --code c0de42 --allow-shell-prompts", "signin_link": f"{at}/signin?code=c0de42"}).encode())
        if self.path == "/api/auth/exchange-code":
            actions.append({**body, "action": "EXCHANGE"})
            return self.reply(200, json.dumps({"ok": True, "token": GOOD, "user": {"id": "u1", "name": "Andre"}}).encode())
        if self.path.startswith("/api/shell/pty/"):
            what = self.path.rsplit("/", 1)[1]
            pty_asks.append((what, body))
            if what == "open":
                if pty_problem: return self.reply(502, json.dumps({"ok": False, "error": pty_problem.pop()}).encode())
                made = f"pty{len(ptys)}"
                ptys[made] = Shell(body["cols"], body["rows"])
                return self.reply(200, json.dumps({"ok": True, "id": made, "cwd": body["cwd"]}).encode())
            one = ptys[body["id"]]
            if what == "input": os.write(one.fd, base64.b64decode(body["data"]))
            if what == "resize": one.size(body["cols"], body["rows"])
            if what == "close" and one.code is None: os.killpg(one.of.pid, signal.SIGHUP)
            return self.reply(200, b'{"ok":true}')
        if self.path != "/api/shell/action": return self.reply(404, b"{}")  # not the Shell: a port gets used again
        actions.append(body)
        if deny.is_set(): return self.reply(403, json.dumps({"ok": False, "error": "Viewers can't do that here."}).encode())
        what, thread = body["action"], next((s for s in world["threads"] if s["id"] == body["id"]), None)
        if what == "thread.new":
            if SLOW_NEW.is_set(): time.sleep(1)
            made = f"new{len(sent('thread.new'))}"
            world["threads"].append({"id": made, "workspace": body["id"], "title": body["title"], "private": False, "driver": body["driver"], "device": "linux-box", "model": "", "effort": "",
                                      "mode": body.get("mode", "full-access"), "cwd": body.get("cwd", ""), "status": "idle", "updated_at": now_ms(), "messages": [], "approvals": [], "subagents": [], "secret": None})
            return self.reply(200, json.dumps({"ok": True, "id": made}).encode())
        if what == "workspace.new":
            world["workspaces"].append({"id": "made", "name": body["name"], "icon": body.get("icon", ""), "parent": body["id"], "private": False})
            return self.reply(200, b'{"ok":true,"id":"made"}')
        if what == "thing.new" and body["type"] == "link":
            made, url = f"link-{len(sent('thing.new'))}", body["config"]["url"]
            world["things"].append({"id": made, "workspace": body["id"], "type": "link", "name": body["name"], "url": url, "toml": f'url = "{url}"\n', "revision": 1, "device": "", "private": False, "favorite": body.get("favorite", False)})
            return self.reply(200, json.dumps({"ok": True, "id": made}).encode())
        if what in ("thread.unarchive", "thing.restore"):
            of, back = archived[body["id"]]
            world[of].append(back)
            for key_ in ("archived_threads", "archived_things"): world[key_] = [s for s in world[key_] if s["id"] != body["id"]]
            return self.reply(200, b'{"ok":true}')
        if what in ("thread.favorite", "thing.favorite"): next(t for t in world[what.split(".")[0] + "s"] if t["id"] == body["id"])["favorite"] = body["favorite"]
        if what == "thing.move": next(o for o in world["things"] + world["threads"] if o["id"] == body["id"])["workspace"] = body["workspace"]
        if what == "grant.approve": next(t for t in world["things"] if t["id"] == body["id"]).update(status="active", online=True)
        if what == "grant.revoke":
            for of in ("things", "devices"): world[of][:] = [d for d in world[of] if d["id"] != body["id"]]
        if what == "device.allow_folder": next(t for t in world["things"] if t["id"] == body["id"])["folders"].append(body["path"])
        if what == "workspace.rename": next(w for w in world["workspaces"] if w["id"] == body["id"])["name"] = body["name"]
        if what == "workspace.icon": next(w for w in world["workspaces"] if w["id"] == body["id"])["icon"] = body["icon"]
        if what == "workspace.home": next(w for w in world["workspaces"] if w["id"] == body["id"])["home"] = body["pages"]
        if what in ("thing.delete", "workspace.delete"):
            of = what.split(".")[0] + "s"
            put_by(of, next(t for t in world[of] if t["id"] == body["id"]))
        if what == "thing.save":
            thing = next(t for t in world["things"] if t["id"] == body["id"])
            if thing["type"] in ("agents-md", "agent-skill") and list(tomllib.loads(body["toml"])) != ["signed"]: return self.reply(400, json.dumps({"ok": False, "error": "a device of the owner has to sign this"}).encode())
            if body.get("revision", thing.get("revision")) != thing.get("revision"): return self.reply(409, json.dumps({"ok": False, "error": "Someone else changed this."}).encode())
            thing.update(toml=body["toml"], revision=thing.get("revision", 1) + 1)
            if thing["type"] == "device-service": thing["device"] = tomllib.loads(body["toml"]).get("device", "")
            if thing["type"] == "link": thing["url"] = tomllib.loads(body["toml"])["url"]
        if what == "widget.action" and PART == "setup": return self.reply(200, json.dumps({"ok": True, "open": None, "open_thing": {"choose_mac": "reminders", "connect": "google"}[body["tap"]]}).encode())
        if what == "thing.revert": put(next(t for t in world["things"] if t["id"] == body["id"]), next(r for r in revisions if r["revision"] == body["revision"])["text"])
        if what == "share.set": next(m for m in world["members"] if (m["workspace"], m["name"]) == (body["id"], body["name"]))["role"] = body["role"]
        if what == "share.add": world["members"].append({"workspace": body["id"], "name": body["name"], "kind": "user", "role": body["role"], "inherited": False})
        if what == "share.remove": world["members"][:] = [m for m in world["members"] if (m["workspace"], m["name"]) != (body["id"], body["name"])]
        if not thread and what.startswith("thread."):
            missing.append(body)
            return self.reply(404, json.dumps({"ok": False, "error": f"there is no Thing '{body['id']}'"}).encode())
        if thread:
            if what.startswith("secret."): thread["secret"] = None
            if what == "share.private": thread["private"] = body["private"]
            if what == "thread.stop":
                dropped = [q["text"] for q in thread.get("queued", [])]
                thread.update(status="idle", queued=[])
                clear = lambda: thread.update(approvals=[], questions=[])
                if PART == "ask": threading.Timer(3, clear).start()  # a Core that still sends what it asked, for a moment
                else: clear()
                return self.reply(200, json.dumps({"ok": True, "returned_queue": dropped}).encode())
            if what == "thread.rename": thread["title"] = body["title"]
            if what == "thread.archive": put_by("threads", thread)
            if what == "thread.answer": thread.update(questions=[], status="idle")
            if what == "thread.unqueue": thread["queued"] = [q for q in thread["queued"] if q["id"] != body["message_id"]]
            if what == "thread.set": thread.update({k: v for k, v in body.items() if k not in ("action", "id")})
            if what == "thread.approve": thread.update(approvals=[a for a in thread["approvals"] if a["id"] != body["request"]], status="idle")
            if what == "thread.send": thread["messages"].append({"id": f"u{now_ms()}", "role": "user", "kind": "text", "text": body["text"], "at": now_ms()})
        self.reply(200, b'{"ok":true}')

    def do_PATCH(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        thing = next(t for t in world["things"] if t["id"] == self.path.rsplit("/", 1)[1])
        actions.append({"action": "PATCH", "id": thing["id"], **body})
        thing["name"] = body["name"]
        self.reply(200, b'{"ok":true}')


def put_by(of, gone):
    """Archives a thread, a Thing or a workspace."""
    world[of].remove(gone)
    archived[gone["id"]] = (of, gone)
    if of == "threads": world["archived_threads"].append(gone)
    if of == "things": world["archived_things"].insert(0, {"id": gone["id"], "title": gone["name"], "type_id": gone["type"], "workspace_id": gone["workspace"], "archived_at": now_ms()})


def put(thing, text):
    """Gives a file this text."""
    files[thing["id"]] = text
    thing.update(toml=f'blob = "{hashlib.sha1(text.encode()).hexdigest()}"\nsize = {len(text)}\nmime = "text/markdown"\n', revision=thing["revision"] + 1)


failures = 0


def check(name, good, detail=""):
    global failures
    failures += not good
    if not good: shot(f"FAILED-{PART}-{failures}")
    print("ok  " if good else "FAIL", f"{PART}: {name}", "" if good else detail)


core = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Core)
threading.Thread(target=core.serve_forever, daemon=True).start()
for _ in range(5):  # two that start at once can pick the same number, and then one of them ends
    x11 = subprocess.Popen(["Xvfb", "-noreset", "-displayfd", "1", "-screen", "0", "1440x900x24"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    display = ":" + x11.stdout.readline().strip()
    time.sleep(1)
    if display != ":" and x11.poll() is None: break
    x11.kill()
    x11.wait()
    time.sleep(1)
# Opening the Code tab fetches, and that must never reach the real remote of the repo these tests are in.
env = {**os.environ, "GIT_ALLOW_PROTOCOL": "file", "DISPLAY": display, "VK_ICD_FILENAMES": LVP, "VK_DRIVER_FILES": LVP, "ONE_DATA_DIR": TMP,
       "ONE_BROWSER_SIDECAR": SIDECAR, "ONE_SERVER_URL": f"http://127.0.0.1:{core.server_port}", "SHELL": "/bin/bash", "ONE_SOURCE_DIR": str(REPO)}
env.pop("WAYLAND_DISPLAY", None)
env["ONE_SERVER_TOKEN"] = env["ONE_TOKEN"] = "for-core-only"
if PART == "signin": del env["ONE_SERVER_TOKEN"]
quiet = {"env": env, "stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL}
FOLDER = REPO
WIDE = "if(a==12&&b==\"cd\"||" * 5 + "f(1)==\"end\"){go(34)}"  # 119 letters, of eight kinds and without a space
if PART == "fit":  # one change with one very long line
    FOLDER = pathlib.Path(TMP, "code")
    FOLDER.mkdir()
    git = lambda *a: subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@localhost", *a], cwd=FOLDER, check=True, capture_output=True)
    (FOLDER / "wide.js").write_text("one()\n")
    git("init", "-q"); git("add", "."); git("commit", "-qm", "one")
    (FOLDER / "wide.js").write_text("one()\n" + WIDE + "\n")
if PART in ("finding", "desk"):  # two changed files, one of them long
    FOLDER = pathlib.Path(TMP, "code")
    (FOLDER / "src/deep/down/in/the/tree").mkdir(parents=True)
    git = lambda *a: subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@localhost", *a], cwd=FOLDER, check=True, capture_output=True)
    git("init", "-q"); git("commit", "-qm", "one", "--allow-empty")
    (FOLDER / "a.js").write_text("".join(f"line({n}){' // a needle' if n == 200 else ''}\n" for n in range(400)))
    (FOLDER / "src/deep/down/in/the/tree/a_file_with_a_long_name.js").write_text("one()\ntwo() // needle\n")
    git("add", ".")
if PART == "bench":  # a checkout with something to commit and somewhere to push it
    FOLDER = pathlib.Path(TMP, "code")
    (FOLDER / "src").mkdir(parents=True)
    git = lambda *a: subprocess.run(["git", *a], cwd=FOLDER, check=True, capture_output=True, text=True).stdout.strip()
    git("init", "-qb", "polish"); git("config", "user.name", "t"); git("config", "user.email", "t@localhost")
    git("init", "-q", "--bare", str(pathlib.Path(TMP, "far.git"))); git("remote", "add", "origin", str(pathlib.Path(TMP, "far.git")))
    (FOLDER / "README.md").write_text("# Demo\n"); (FOLDER / "src/main.ts").write_text("one()\n"); (FOLDER / "src/other.ts").write_text("two()\n")
    git("add", "."); git("commit", "-qm", "one")
    (FOLDER / "src/main.ts").write_text("one()\nmore()\n")
if PART == "daily":  # one commit here and another one on the remote
    FOLDER = pathlib.Path(TMP, "code")
    (FOLDER / "src").mkdir(parents=True)
    git = lambda *a: subprocess.run(["git", *a], cwd=FOLDER, check=True, capture_output=True, text=True).stdout.strip()
    git("init", "-qb", "main"); git("config", "user.name", "t"); git("config", "user.email", "t@localhost")
    git("init", "-q", "--bare", str(pathlib.Path(TMP, "far.git"))); git("remote", "add", "origin", str(pathlib.Path(TMP, "far.git")))
    (FOLDER / "src/main.ts").write_text("".join(f"line({n})\n" for n in range(1, 301)))
    git("add", "."); git("commit", "-qm", "one"); git("push", "-qu", "origin", "main")
    (FOLDER / "theirs.txt").write_text("theirs\n"); git("add", "."); git("commit", "-qm", "theirs"); git("push", "-q")
    git("reset", "-q", "--hard", "HEAD~1"); git("update-ref", "refs/remotes/origin/main", "HEAD")
    (FOLDER / "mine.txt").write_text("mine\n"); git("add", "."); git("commit", "-qm", "mine")
if PART == "review":  # two commits, the newer one not pushed, and a system that writes down what it is told
    FOLDER = pathlib.Path(TMP, "code")
    FOLDER.mkdir()
    git = lambda *a: subprocess.run(["git", *a], cwd=FOLDER, check=True, capture_output=True, text=True).stdout.strip()
    git("init", "-qb", "main"); git("config", "user.name", "Sam"); git("config", "user.email", "t@localhost")
    git("init", "-q", "--bare", str(pathlib.Path(TMP, "far.git"))); git("remote", "add", "origin", str(pathlib.Path(TMP, "far.git")))
    (FOLDER / "plan.ts").write_text("one()\ntwo()\n"); git("add", "."); git("commit", "-qm", "Start the plan"); git("push", "-qu", "origin", "main")
    (FOLDER / "plan.ts").write_text("one()\nthree()\nfour()\n"); git("commit", "-qam", "Plan two more steps")
    for th in world["threads"]: th["cwd"] = str(FOLDER)
    TOLD = pathlib.Path(TMP, "told")
    (pathlib.Path(TMP) / "path").mkdir()
    teller = pathlib.Path(TMP, "path/notify-send")
    teller.write_text(f'#!/bin/sh\nfor a in "$@"; do printf "%s|" "$a"; done >> {TOLD}\necho >> {TOLD}\n'); teller.chmod(0o755)
    env["PATH"] = f"{teller.parent}:{env['PATH']}"
if PART == "setup":  # a browser that writes down which page it is asked to open
    WEB = pathlib.Path(TMP, "web")
    (pathlib.Path(TMP) / "path").mkdir()
    opener = pathlib.Path(TMP, "path/xdg-open")
    opener.write_text(f'#!/bin/sh\necho "$1" >> {WEB}\n'); opener.chmod(0o755)
    env["PATH"] = f"{opener.parent}:{env['PATH']}"
    world["devices"].append({"id": "mac-mini", "name": "Mac mini", "os": "macos", "online": False})
    world["things"].append({"id": "google", "workspace": "andre", "type": "server-service", "name": "Google account", "device": "", "url": "", "private": False, "toml": '[unit]\ntype = "server-service"\nname = "Google account"\n',
                            "oauth": {"subtype": "google", "configured": False, "connected": False, "email": "", "redirect_uri": "https://one.example.com/api/oauth/google/callback"}})
    for id, name, text, label, tap in (("remw", "Reminders widget", "Choose the Mac your reminders are on.", "Choose Mac", "choose_mac"), ("mailw", "Mail widget", "Connect Google to see your mail.", "Connect Google", "connect")):
        world["things"].append({"id": id, "workspace": "andre", "type": "widget", "name": name, "device": "", "url": "", "private": False, "toml": f'[unit]\ntype = "widget"\nname = "{name}"\n'})
        world["widgets"].append({"id": id, "workspace": "andre", "title": name, "layout": {"type": "column", "children": [{"type": "text", "text": text}, {"type": "button", "label": label, "action": tap}]}})
if PART == "rescue":  # three changed files, one of them new
    FOLDER = pathlib.Path(TMP, "code")
    FOLDER.mkdir()
    assert FOLDER.resolve() != REPO.resolve(), "refusing to mutate real repo"
    for th in world.get("threads", []):
        if th.get("cwd") == str(REPO): th["cwd"] = str(FOLDER)
    git = lambda *a: subprocess.run(["git", *a], cwd=FOLDER, check=True, capture_output=True, text=True).stdout.strip()
    git("init", "-qb", "main"); git("config", "user.name", "t"); git("config", "user.email", "t@localhost")
    for name in ("a.ts", "b.ts"): (FOLDER / name).write_text("one()\n")
    git("add", "."); git("commit", "-qm", "one")
    for name in ("a.ts", "b.ts", "new.ts"): (FOLDER / name).write_text("one()\nmore()\n")
def start(): return subprocess.Popen([SHELL, *([] if PART == "ask" else ["--repo", str(FOLDER)]), "--size", "1440x900"], env=env)
# What `one device` keeps for the computer it runs on.
pathlib.Path(TMP, "device.json").write_text(json.dumps({"server": env["ONE_SERVER_URL"], "device_id": "linux-box"}))
# The first test key of RFC 8032.
ED25519_PUBLIC = "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a"
# The ML-DSA-65 half is all zeros, both its public key and its seed: signing takes any seed, and nothing here verifies.
PUBLIC = ED25519_PUBLIC + "00" * 1952
pathlib.Path(TMP, "keys.json").write_text(json.dumps({"sign_public": PUBLIC, "sign_secret": "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60" + ED25519_PUBLIC + "00" * 32, "box_public": "", "box_secret": ""}))
shell = start()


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


def find_window():
    until(lambda: x("search", "--name", "the One App"), 10)
    found = x("search", "--name", "the One App")
    x("windowmove", found, 0, 0)
    x("windowfocus", found)
    time.sleep(3)
    return found


def close():
    """Closes the window as a person does, which needs a window manager for a moment."""
    global wm
    wm = subprocess.Popen(["openbox"], **quiet)
    until(lambda: "the One App" in subprocess.run(["wmctrl", "-l"], env=env, capture_output=True, text=True).stdout, 10)
    subprocess.run(["wmctrl", "-c", "the One App"], **quiet)
    try: return shell.wait(10) == 0
    except subprocess.TimeoutExpired: return False


def bands(at, top, bottom):
    """How many cards a line straight down the window crosses."""
    out = subprocess.run(["import", "-window", "root", "-crop", f"1x{bottom - top}+{at}+{top}", "-depth", "8", "rgb:-"], env=env, capture_output=True).stdout
    on = [all(abs(out[n * 3 + c] - 17) <= 1 for c in range(3)) for n in range(bottom - top)]
    return sum(b and not a for a, b in zip([False] + on, on))


wm = None
try:
    window = find_window()
    check("the window opens", bool(window))

    # Where things are at 1440 by 900. The Shell starts with one pane, on the thread that needs an answer.
    START, HEAD, STRIP = 265, 40, 32  # where the panes start, and how high the header of a single pane is and the ones in a split
    HALF = 853  # where the right pane starts when two share the room evenly
    SEL, LINE = (31, 31, 31), (28, 28, 28)
    BAD, BLUE, WHITE = (242, 133, 123), (130, 180, 230), (255, 255, 255)
    BOX, TOOLS, CARD = 826, 866, 763  # the message box, the row under it, and the buttons of a card above it
    ROW, TILE = 30, 52
    PAGE_Y, SITE_Y = STRIP, HEAD + 40  # where the page of a Thing starts in a split, and any other page by itself, under its address bar

    STOP = 1156  # always left of Send
    COPY, UNQUEUE, MORE = (1191, 600), (1189, 757), (565, 191)  # in a chat, once it is scrolled to its end
    THING_AT = (411, 320)  # ship-a-release on Home, on its icon
    UNDO, AGENT, REVOKE = (1393, 868), (1255, 106), (1248, 188)

    def like(a, b): return len(a) == 3 and all(abs(p - q) <= 3 for p, q in zip(a, b))
    def is_split(start, top=0): return like(pixel(start + 100, top + STRIP - 1), LINE)
    def is_focused(start, top=0):
        """In a split, the pane that is used has a blue line along its top."""
        return is_split(start, top) and like(pixel(start + 12, top), BLUE)
    def is_dim(start, top=0): return is_split(start, top) and not is_focused(start, top)
    def alone(): return not is_split(START) and not line_at(HALF - 1)
    def line_at(a, b=22): return like(pixel(a, b), LINE)
    def key(*names):
        x("key", *names)
        time.sleep(.4)
    def away(): x("mousemove", 270, 898); time.sleep(.2)
    def dimmed(start): return 100 < pixel(start + 20, 700)[0] < 200  # a white page behind a question
    def white(start): return near(pixel(start + 20, 700), WHITE)

    def remembered():
        """What the Shell remembers, which it writes down right after each press."""
        time.sleep(.5)
        all = sorted(pathlib.Path(TMP).glob("open-*.json"), key=lambda f: f.stat().st_mtime)
        try: return json.loads(all[-1].read_text())
        except (IndexError, ValueError): return {}
    def thread_of(id): return next(s for s in world["threads"] if s["id"] == id)
    def spaces(): return [w["id"] for w in world["workspaces"] if not w["parent"]]
    def space_of(id):
        while (up := next((w["parent"] for w in world["workspaces"] if w["id"] == id), "")): id = up
        return id
    def inside(id, space):
        while id and id != space: id = next((w["parent"] for w in world["workspaces"] if w["id"] == id), "")
        return id == space
    def home_of(id): return next((x["workspace"] for x in world["threads"] + world["things"] if x["id"] == id), id)
    def waits(s): return bool(s.get("ask") or s.get("secret") or s["approvals"] or s.get("questions") or s["status"] in ("waiting", "needs-approval", "needs-input"))
    def is_shut(id, now):
        """Folders are closed, but for the ones someone opened and the way to what is on screen."""
        return id not in now.get("unfolded", []) and (id == now.get("open") or not inside(now.get("workspace") or home_of(now.get("open", "s1")), id))
    def spots():
        """Where each thing in the sidebar is."""
        now = remembered()
        space = now.get("space") or ("ptc" if PART == "folders" else "one")
        out, at = {}, HEAD
        def add(id, x_=95):
            nonlocal at
            out[id] = (x_, at + ROW // 2)
            at += ROW
        threads = lambda w: sorted((s for s in world["threads"] if s["workspace"] == w), key=lambda s: -s["updated_at"])
        things = lambda w: [t for t in world["things"] if t["workspace"] == w]
        here = threads(space) + things(space)
        add(space)  # its Home
        add("new")
        add("search")
        at += 8
        stars = [x_ for x_ in here if x_.get("favorite")]
        if stars:
            across = min(max(len(stars), 2), 4)
            wide = (248 - 6 * (across - 1)) // across
            for n, s in enumerate(stars): out[s["id"]] = (8 + n % across * (wide + 6) + wide // 2, at + n // across * (TILE + 6) + TILE // 2)
            at += ((len(stars) - 1) // across + 1) * (TILE + 6) - 6 + 8
        top = at
        for x_ in here:
            if not x_.get("favorite"): add(x_["id"])
        below = [w for w in world["workspaces"] if w["parent"] == space]
        def folder(w):
            add(w["id"])
            if is_shut(w["id"], now): return
            for x_ in threads(w["id"]) + things(w["id"]): add(x_["id"])
            for c in world["workspaces"]:
                if c["parent"] == w["id"]: folder(c)
        for w in below: folder(w)
        loose = [a["owner"] for a in now.get("areas", []) if a["owner"].startswith(("web-", "term-", "code:")) and inside(a["workspace"], space)]
        if loose and (stars or at > top):
            out["line"] = (130, at + 7)
            at += 15
        for id in loose: add(id)
        old = sorted([(s["updated_at"], s["id"]) for s in world["archived_threads"] if inside(s["workspace"], space) and s["title"] != "New thread"] + [(t["archived_at"], t["id"]) for t in world["archived_things"] if inside(t["workspace_id"], space)], reverse=True)
        if old:
            at += 8
            add("archived")
            if space in now.get("archived", []):
                for _, id in old: add(id)
        return out

    def row(id): return spots()[id][1]
    def place(id):
        """Where the row of something is, after going to the Space it is in."""
        if id not in spots():
            for _ in range(2):  # as it was left, and then all of it
                key(f"ctrl+{spaces().index(space_of(home_of(id))) + 1}")
                if id in spots(): break
        way, up = [], home_of(id)
        while up and up not in spaces(): way, up = [up] + way, next((w["parent"] for w in world["workspaces"] if w["id"] == up), "")
        for folder in way:  # the arrow at the end of a closed one opens it
            if id != folder and is_shut(folder, remembered()): click(241, spots()[folder][1])
        return spots()[id]
    def go(id): click(*place(id))
    def is_lit(id):
        at = spots().get(id)
        return bool(at) and like(pixel(at[0] - 22 if at[0] != 95 and at[1] > HEAD else 12, at[1]), SEL)
    def row_menu(id, n):
        """Row `n` of the menu of something in the sidebar."""
        x("mousemove", *place(id))
        time.sleep(.3)
        x("click", 3)
        time.sleep(.5)
        shot(f"row-menu-{id}-{n}")
        key(*["Down"] * (n + 1), "Return")
    def beside(id): row_menu(id, 2 if any(s["id"] == id for s in world["threads"]) else 3)
    def switcher(n, networks=0):
        """Row `n` of the switcher at the top left: the Spaces, New Space, Space settings, App settings and Add server. The networks are above those."""
        click(60, HEAD // 2)
        time.sleep(.4)
        shot(f"switcher-{n}")
        click(110, HEAD + 17 + 30 * n + (9 if n > len(spaces()) else 0) + (48 + 30 * networks if networks else 0))
        time.sleep(.4)
    def title():
        """What the header says is on screen."""
        away()
        return subprocess.run(["import", "-window", "root", "-crop", f"200x26+{START + 6}+7", "-depth", "8", "rgb:-"], env=env, capture_output=True).stdout
    def drop(start, end):
        """Drags, and stays over the place for a moment before letting go."""
        x("mousemove", *start, "mousedown", 1)
        for n in range(1, 6):
            x("mousemove", *(int(a + (b - a) * n / 5) for a, b in zip(start, end)))
            time.sleep(.1)
        time.sleep(.3)
        shot("dropping")
        x("mouseup", 1)
        time.sleep(1)

    def pane_menu(right, n, top=0, split=True):
        """Row `n` of the menu of a pane that ends at `right`."""
        click(*((right - 42, top + STRIP // 2) if split else (right - 20, HEAD // 2)))
        shot(f"menu-{right}-{top}-{n}")
        key(*["Down"] * (n + 1), "Return")
    def new_pane(n, right=1440):
        """Row `n` of the menu of Split, in the header of a single pane: Code, Terminal, Browser, Same again."""
        click(right - 58, HEAD // 2)
        shot(f"split-menu-{n}")
        key(*["Down"] * (n + 1), "Return")

    def open_page():
        """s1 with Build Status, a page Core serves, beside its chat."""
        go("s1")
        beside("builds")
        time.sleep(3)
        away()
        shot("thread-and-page")
        check("a page opens beside the chat", line_at(HALF - 1) and is_dim(START) and is_focused(HALF))
        check("and is drawn", until(lambda: white(HALF)))

    def dark(a, b): return max(pixel(a, b)) < 12  # behind a dialog
    def no_computers():
        world["devices"].clear()
        world["things"][:] = [t for t in world["things"] if t["type"] != "device"]
    def member(n, of, workspace=False):
        """How far down the Share sheet of `of` people the one in place `n` is. A workspace also has a row for invites."""
        return 429 + 42 * n - 21 * (of - 3) - 22 * workspace

    if PART == "panes":
        shot("start")
        check("it starts with one full pane, on the thread that needs an answer", alone() and is_lit("s1"))
        # No click first: the field has the keyboard.
        shot("secret")
        type_text("s3 cret!", enter=True)
        got = sent("secret.submit")
        check("a secret typed at once reaches Core once, and never the agent", [a["value"] for a in got] == ["s3 cret!"] and not sent("thread.send"), got)
        time.sleep(1)
        click(700, BOX)
        type_text("hello there", enter=True)
        got = sent("thread.send")
        check("a message reaches Core", [(a["id"], a["text"]) for a in got] == [("s1", "hello there")], got)

        # The thread's own panes: a page goes beside the chat, and gets the mouse as it is.
        open_page()
        click(HALF + 200, PAGE_Y + 130)
        click(HALF + 200, PAGE_Y + 220)
        type_text("a b")
        x("key", "BackSpace")
        time.sleep(.8)
        check("clicks and keys reach the page", hits == ["click", "a", "a%20", "a%20b", "a%20"], hits)
        x("key", "ctrl+a", "ctrl+c", "End", "ctrl+v")
        check("copy and paste work in it", until(lambda: hits[-1] == "a%20a%20", 4), hits)
        x("mousemove", HALF + 200, PAGE_Y + 335)
        check("so does hovering", until(lambda: near(pixel(HALF + 290, PAGE_Y + 350), (0, 120, 255)), 4), pixel(HALF + 290, PAGE_Y + 350))
        drag((HALF + 150, PAGE_Y + 330), (HALF + 280, PAGE_Y + 335))
        check("and dragging", until(lambda: hits[-1] == "dragged", 4), hits)
        click(HALF + 200, PAGE_Y + 430)
        time.sleep(1)
        shot("page-asks")
        x("key", "ctrl+a")
        type_text("Kim", enter=True)
        check("a page's question is answered in the Shell", until(lambda: hits[-1] == "name-Kim", 6), hits)
        click(HALF + 400, PAGE_Y + 200)
        key("ctrl+f")
        type_text("cat")
        time.sleep(1)
        shot("find")
        key("Escape")

        # Sharing the thread, from its own menu.
        pane_menu(HALF - 1, 1)
        shot("share-thread")
        click(940, member(2, 3))
        shot("share-role")
        key("Down", "Return")  # past Viewer, which it already is
        got = sent("share.set")
        check("Share in a chat is for that thread, with one menu a person", [(a["id"], a["name"], a["role"]) for a in got] == [("s1", "Priya", "member")], got)
        click(957, 380)
        got = sent("share.private")
        check("a thread can be made private", [(a["id"], a["private"]) for a in got] == [("s1", True)], got)
        time.sleep(1)
        click(957, 380)
        shot("share-asks")
        check("and letting people in again asks first", len(sent("share.private")) == 1)
        key("Return")
        check("Enter says yes", [a["private"] for a in sent("share.private")] == [True, False], sent("share.private"))
        key("Escape")

        # A second page in a pane of its own, both live.
        pane_menu(1440, 0)
        time.sleep(3)
        away()
        shot("two-pages")
        third = HALF + 293 + 1
        check("Split right puts a page beside it", is_dim(HALF) and is_focused(third))
        check("both pages are drawn", until(lambda: white(HALF) and white(third)))
        before = len(hits)
        click(HALF + 150, PAGE_Y + 130)
        click(third + 150, PAGE_Y + 130)
        check("and both can be pressed", until(lambda: hits[before:] == ["click", "click"], 5), hits[before:])

        # The line between the panes.
        drag((HALF - 1, 500), (HALF - 121, 500))
        away()
        shot("resized")
        check("dragging the line resizes the panes", until(lambda: white(HALF - 80), 4) and not line_at(HALF - 1))
        drag((HALF - 121, 500), (HALF - 1, 500))

        # Back in a workspace, everything is as it was.
        go("andre")
        away()
        shot("andre")
        check("a workspace has its own panes", alone())
        go("s1")
        time.sleep(2)
        away()
        shot("split-again")
        check("and the thread has its split again", is_focused(START) and is_dim(HALF) and is_dim(third) and until(lambda: white(third)))
        pane_menu(1440, 5)  # Close pane, after both splits, Reload, Copy link and Open in external browser
        time.sleep(.5)
        away()
        check("a pane can be closed from its menu", is_split(HALF) and not line_at(third - 1))

        # Chrome crashes: the page says so, and Reload opens it again.
        for at in chrome(False): os.kill(int(at.split()[0]), signal.SIGKILL)
        time.sleep(2)
        shot("crashed")
        check("a crashed page is gone", not white(HALF))
        click(HALF + 86, STRIP + 20)
        check("and Reload brings it back", until(lambda: white(HALF)), pixel(HALF + 20, 700))
        before = len(hits)
        time.sleep(1)
        click(HALF + 200, PAGE_Y + 130)
        check("and it can be pressed", until(lambda: hits[before:] == ["click"], 5), hits[before:])

    if PART == "work":
        # A skill, found by its name. It has the keyboard as soon as it opens.
        key("ctrl+k")
        type_text("ship-a-release", enter=True)
        key("ctrl+End")
        type_text("From the search.")
        key("ctrl+s")
        until(lambda: sent("thing.save"), 6)
        got = sent("thing.save")
        shot("skill")
        check("a skill opens as text, ready to type in", [a["id"] for a in got] == ["skill"] and "From the search." in got[0]["toml"], got)
        signed = tomllib.loads(got[0]["toml"]).get("signed", {}) if got else {}
        check("and saves signed by this computer", signed.get("payload", {}).get("thing_id") == "skill" and signed["payload"]["name"] == "ship-a-release" and signed["signature"]["author_pub_key"] == PUBLIC, got)
        time.sleep(2)
        type_text("Not saved.")
        away()
        shot("unsaved")
        key("ctrl+w")
        shot("discard")
        key("Escape")
        away()
        check("closing it unsaved asks first", is_lit("skill"))
        key("ctrl+w")
        click(811, 480)
        away()
        check("and Discard goes back to the thread", is_lit("s1") and len(sent("thing.save")) == 1)

        # A page with unsaved changes asks before it closes, where it is.
        key("ctrl+t")
        type_text("/t/unsaved", enter=True)
        check("a page opens to type in", until(lambda: white(START)))
        click(START + 200, SITE_Y + 220)
        type_text("draft")
        check("and takes what is typed", until(lambda: hits[-1:] == ["draft"], 5), hits)
        key("ctrl+w")
        time.sleep(1)
        shot("page-unsaved")
        check("closing it asks first, with the page still there", dimmed(START) and bool(find((237, 237, 237), 520, 350, 400, 250, 2)))
        key("Escape")
        time.sleep(1)
        shot("page-stays")
        check("Stay keeps it", until(lambda: white(START), 5) and bool(chrome(False)))
        type_text("s")
        check("with what was typed", until(lambda: hits[-1:] == ["drafts"], 5), hits)
        # Going somewhere else from it asks as well.
        key("ctrl+l")
        type_text("/t/elsewhere", enter=True)
        time.sleep(1.5)
        shot("page-leaving")
        check("so does going to another page", dimmed(START))
        key("Escape")
        check("and Escape stays there too", until(lambda: white(START), 5))
        click(START + 250, SITE_Y + 220)
        type_text("t")
        check("on the same page", until(lambda: hits[-1:] == ["draftst"], 5), hits)
        key("ctrl+w")
        time.sleep(1)
        key("Return")
        check("Enter stays, as the main button does", until(lambda: white(START), 5) and bool(chrome(False)))
        key("ctrl+w")
        time.sleep(1)
        click(818, 480)
        check("and Leave closes it", until(lambda: not white(START) and not chrome(False), 8))

        # Sign in, in a Chrome window of its own. The page isn't one of the One App's.
        key("ctrl+t")
        type_text(f"http://localhost:{core.server_port}/t/site", enter=True)
        check("Ctrl+T opens a page to type an address in", until(lambda: white(START)))
        time.sleep(1)
        shot("site")
        before = len(hits)
        click(1395, HEAD + 20)
        check("Sign in opens a plain Chrome", until(lambda: chrome(True)), chrome(False))
        check("and closes the hidden one", until(lambda: not chrome(False)))
        time.sleep(2)
        x("windowraise", window)
        x("windowfocus", window)
        time.sleep(.5)
        shot("signing-in")
        click(1402, HEAD + 62)
        check("Done closes it", until(lambda: not chrome(True)))
        check("and the page comes back", until(lambda: white(START)))
        time.sleep(1)
        click(START + 200, SITE_Y + 130)
        check("and works", until(lambda: len(hits) > before, 5), hits)

        # What is typed takes the place of the address, after a press on it and after Ctrl+L, also when it has the keyboard already.
        address = lambda: click(START + 300, HEAD + 20)
        for n, (name, how) in enumerate((("a press on the address", address), ("Ctrl+L", lambda: key("ctrl+l")), ("Ctrl+L in the address", lambda: (address(), key("End"), key("ctrl+l"))))):
            how()
            time.sleep(.3)
            shot(f"address-{n}")
            type_text(f"http://localhost:{core.server_port}/t/over-{n}", enter=True)
            check(f"{name} marks all of it, so typing replaces it", until(lambda: f"/t/over-{n}" in pages, 8), pages[-2:])
            until(lambda: white(START))
            time.sleep(.5)

        # A terminal goes beside the chat.
        key("ctrl+w")
        go("s1")
        new_pane(1)
        time.sleep(1.5)
        away()
        shot("terminal")
        check("a terminal opens beside the chat", is_focused(HALF) and is_dim(START))
        # No click first: a terminal that opens has the keyboard.
        out = pathlib.Path(TMP, "typed.txt")
        type_text(f"echo Aa_{{1..2}} > {out}", enter=True)
        check("typing goes to the new terminal at once", out.exists() and out.read_text() == "Aa_1 Aa_2\n")
        out = pathlib.Path(TMP, "where.txt")
        type_text(f"pwd > {out}", enter=True)
        check("it is in the thread's own folder", out.exists() and out.read_text().strip() == os.path.expanduser("~/the-one-app-v2"), out.exists() and out.read_text())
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
        check("a shell that ends takes its pane with it", until(alone, 5))

        # Core decides about sharing.
        deny.set()
        pane_menu(1440, 1, split=False)
        click(957, 380)
        time.sleep(.6)
        shot("denied")
        got = sent("share.private")
        check("a refused change to sharing says why", len(got) == 1 and bool(find(BAD, 440, 280, 560, 340)), got)
        deny.clear()
        key("Escape")

        # A new thread from the menu of the Space, then another driver for it.
        key("ctrl+4")
        place("one")
        x("mousemove", 60, HEAD // 2)
        time.sleep(.3)
        shot("workspace-hover")
        x("click", 3)
        time.sleep(.4)
        shot("new-thread-menu")
        key("Down", "Return")
        time.sleep(1.5)
        got = sent("thread.new")
        check("the menu of a Space starts a thread there", [(a["id"], a["driver"], a["title"]) for a in got] == [("one", "claude-code", "New thread")], got)
        click(600, TOOLS)
        shot("driver-menu")
        type_text("gpt")  # the search goes over the models of every agent
        shot("model-search")
        key("Return")
        got = sent("thread.set")
        check("a driver can be picked with the keys", [(a["id"], a.get("driver")) for a in got] == [("new1", "codex")], got)
        world["threads"][-1].update(status="running", turn_started_at=now_ms(), messages=[{"id": "1", "role": "user", "text": "Get it under 100."}, {"id": "2", "role": "thinking", "text": "Most of it is heap that Windows never gets back. " * 9}, {"id": "3", "role": "tool", "text": "Edited build.rs"}, {"id": "4", "role": "assistant", "text": "It settles at 97 MB."}])
        time.sleep(3)
        shot("running")
        click(STOP, TOOLS)
        got = sent("thread.stop")
        check("Stop reaches Core", [a["id"] for a in got] == ["new1"], got)
        world["threads"][-1].update(status="running", live={"text": "The heap is the big one, and I have", "thinking": ""})
        time.sleep(3)
        click(838, BOX)
        key("Escape")
        shot("escape-once")
        check("one Escape stops nothing", len(sent("thread.stop")) == 1, sent("thread.stop"))
        time.sleep(1.6)
        key("Escape")
        check("nor does another one much later", len(sent("thread.stop")) == 1, sent("thread.stop"))
        key("Escape")
        world["threads"][-1].update(live=None)
        time.sleep(2)
        away()
        shot("escape-twice")
        check("two in a row do, and what was written stays", bool(find((237, 237, 237), 480, 215, 260, 40, 20)))
        world["threads"][-1].update(status="needs-input")
        time.sleep(3)
        key("ctrl+period")
        check("and so does Ctrl+. right away, also while it waits for an answer", [a["id"] for a in sent("thread.stop")] == ["new1"] * 3, sent("thread.stop"))
        time.sleep(1)
        shot("stopped")

    if PART == "tabs":
        go("one")
        away()
        shot("workspace")
        check("the name of the Space opens its page", is_lit("one"))
        click(193, HEAD // 2)  # Share
        shot("share-workspace")
        check("a sheet darkens all the rest", like(pixel(1430, 700), (0, 0, 0)) and near(pixel(12, row("one")), (8, 8, 8)))
        key("Escape")
        away()
        check("Escape closes Share", is_lit("one"))

        def new_tab(name):
            key("ctrl+t")
            type_text(f"/t/{name}", enter=True)
        def tabs(): return [a["owner"] for a in remembered().get("areas", []) if a["owner"].startswith(("web-", "link-"))]

        for n, name in enumerate(["builds", "quarterly-report", "agent-board", "google-calendar", "google-drive"]): new_tab(name)
        time.sleep(2)
        for w in (1440, 720, 820):
            x("windowsize", window, w, 900)
            time.sleep(1)
            shot(f"tabs-{w}")
        x("windowsize", window, 1440, 900)
        time.sleep(1)
        links = [f"link-{n + 1}" for n in range(5)]
        check("each page is saved as a link, once", tabs() == links and is_lit(links[-1]) and "line" not in spots() and [a["config"]["url"].rsplit("/", 1)[1] for a in sent("thing.new")] == ["builds", "quarterly-report", "agent-board", "google-calendar", "google-drive"], (tabs(), sent("thing.new")))
        while tabs():
            was = len(tabs())
            key("ctrl+w")
            if not until(lambda: len(tabs()) < was, 6): break
        away()
        shot("last-closed")
        check("Ctrl+W closes them, and then the browser", until(lambda: not chrome(False)) and is_lit("one"), tabs())
        check("and the links stay", all(id in spots() for id in links) and not sent("thing.delete"), spots())

        # Split down, and drag panes around.
        new_tab("drive")
        check("pages open again", until(lambda: white(START)))
        pane_menu(1440, 1, split=False)  # Split down
        time.sleep(2)
        away()
        shot("split-down")
        low = 450
        check("Split down puts a page below", is_focused(START, low) and line_at(1300, low - 1), pixel(1300, low - 1))
        x("mousemove", START + 60, low + STRIP // 2, "mousedown", 1)
        for at in ((900, 460), (1000, 300), (1420, 200)):
            x("mousemove", *at)
            time.sleep(.2)
        shot("dragging")
        x("key", "Escape")
        time.sleep(.3)
        shot("drag-given-up")
        x("mouseup", 1)
        time.sleep(.5)
        away()
        check("Escape gives up a drag", is_focused(START, low) and not line_at(HALF - 1))
        drop((START + 60, low + STRIP // 2), (1420, 200))
        away()
        shot("dropped")
        check("a pane dropped at a side goes there", line_at(HALF - 1) and is_focused(HALF) and not line_at(600, low - 1))
        key("ctrl+w")
        away()
        check("Ctrl+W closes it", until(alone, 6))

        # A row of the sidebar, dropped at the side of a pane. It keeps its place in the list.
        go("s1")
        drop(place("s6"), (1400, 500))
        away()
        shot("row-dropped")
        check("a thread dropped at a side is split", line_at(HALF - 1) and is_focused(HALF) and is_dim(START) and is_lit("s6"))
        key("ctrl+Tab")
        away()
        check("Ctrl+Tab goes to the other pane", is_focused(START) and is_dim(HALF) and is_lit("s1"))
        go("s7")
        away()
        check("another thread is by itself", alone() and is_lit("s7"))
        go("s1")
        away()
        check("and going back brings the split", line_at(HALF - 1) and is_focused(START))
        key("ctrl+w", "ctrl+Tab")
        away()
        go("s2")
        drop(place("s7"), (850, 480))
        away()
        shot("row-dropped-middle")
        check("in the middle of a pane, a row just opens", alone() and is_lit("s7"))

        # A Thing opens from anywhere in its row.
        x("windowsize", window, 820, 900)
        time.sleep(1)
        world["things"][:] = [t for t in world["things"] if t["id"] in ("gh", "skill")]
        for t in world["things"]: t["workspace"] = "one"  # out of their folders, on the page of the Space
        world["workspaces"][:] = [w for w in world["workspaces"] if w["parent"] != "one"]
        world["widgets"].clear()
        time.sleep(4)
        go("one")
        time.sleep(.5)
        away()
        shot("things")
        x("mousemove", *THING_AT)
        time.sleep(.4)
        shot("thing-hover")
        click(*THING_AT)
        key("ctrl+End")
        type_text("One more line.")
        key("ctrl+s")
        got = sent("thing.save")
        check("a skill's row opens it", [a["id"] for a in got] == ["skill"], got)

        # A new Space, from the search.
        key("ctrl+k")
        type_text("new space", enter=True)
        type_text("Trips")
        shot("new-space")
        key("Return")
        time.sleep(3)
        got = sent("workspace.new")
        away()
        shot("made")
        check("a new Space opens once it is there", [(a["id"], a["name"]) for a in got] == [("", "Trips")] and is_lit("made"), got)

    if PART == "chat":
        PY = "def grow(xs):\n    out = []\n    for x in xs:\n        if x > 1:\n            out.append(x * 2)\n    return out"
        DENY, ALWAYS, ALLOW = 903, 1025, 1174

        # An approval.
        def says(id, rgb): return bool(find(rgb, 180, row(id) - 8, 70, 16, 30))
        check("a thread that needs an answer says so in blue", says("s2", BLUE))
        thread_of("s2")["approvals"].append({"id": "a2", "tool": "shell", "kind": "command", "title": "Restart it", "command": "\n".join(f"echo step {n}" for n in range(40)), "detail": "", "at": now_ms()})
        time.sleep(3)
        go("s2")
        time.sleep(1.2)
        shot("approval")
        x("mousemove", ALLOW, CARD, "click", "--repeat", 2, "--delay", 60, 1)
        time.sleep(.8)
        got = sent("thread.approve")
        check("a double click answers one approval, not two", [(a["id"], a["request"], a["allow"]) for a in got] == [("s2", "a1", True)], got)
        time.sleep(1)
        shot("approval-long")
        click(DENY, CARD)
        got = sent("thread.approve")
        check("and the next one takes a press of its own", [(a["request"], a["allow"]) for a in got][1:] == [("a2", False)], got)
        time.sleep(1.5)
        check("a press on Allow or Deny is for that one time", not any(a.get("always") for a in got), got)
        check("then nothing is asked of you", not says("s2", BLUE))
        check("a failed step shows in red", bool(find(BAD, START, 45, 1170, 700)))
        shot("approved")
        thread_of("s2").update(status="needs-input", approvals=[{"id": "a3", "tool": "shell", "kind": "command", "title": "Run the tests", "command": "make test", "detail": "", "at": now_ms()}])
        time.sleep(3)
        click(ALWAYS, CARD)
        got = sent("thread.approve")[-1]
        check("Always allow says so to Core", (got["request"], got["allow"], got.get("always")) == ("a3", True, True), got)
        time.sleep(1)

        # Questions, by key and by hand.
        thread_of("s2").update(status="needs-input", questions=[{"id": "q1", "questions": [
            {"question": "Which test PC should get it first?", "header": "PC", "options": [{"label": "Office", "description": "Used every day"}, {"label": "Spare", "description": "Nobody will notice"}]},
            {"question": "What else should I check?", "header": "Checks", "multiSelect": True, "options": [{"label": "Start time"}, {"label": "Memory after an hour"}, {"label": "Battery"}]}]}])
        time.sleep(3.5)
        shot("question")
        key("alt+2")
        time.sleep(1)
        key("alt+1", "alt+2")
        shot("question-many")
        click(ALLOW - 5, CARD)
        got = sent("thread.answer")
        check("questions are answered in one go", [(a["request"], a["answers"]) for a in got] == [("q1", {"Which test PC should get it first?": "Spare", "What else should I check?": ["Start time", "Memory after an hour"]})], got)
        time.sleep(1)

        # An answer in your own words, typed at once, with a way back.
        thread_of("s2").update(status="needs-input", questions=[{"id": "q2", "questions": [{"question": "Which one?", "options": [{"label": "A"}, {"label": "B"}]}, {"question": "And when?", "options": [{"label": "Now"}]}]}])
        time.sleep(3.5)
        type_text("Neither", enter=True)
        shot("question-back")
        type_text("Tomorrow", enter=True)
        got = sent("thread.answer")
        check("an answer is typed in the message box, and never goes as a message", got[-1]["answers"] == {"Which one?": "Neither", "And when?": "Tomorrow"} and not sent("thread.send"), got[-1:])
        time.sleep(1)

        # A refused message.
        deny.set()
        type_text("keep this text", enter=True)
        shot("refused")
        check("a refused message says so above the box", bool(find(BAD, 480, 750, 60, 50, 40)))
        deny.clear()
        key("Return")
        time.sleep(1)
        got = sent("thread.send")
        check("and is still there to send again", [a["text"] for a in got] == ["keep this text"] * 2, got)

        # Code, copied from a reply and pasted in the box.
        thread = thread_of("s2")
        thread["messages"].append({"id": "py", "role": "assistant", "kind": "text", "at": now_ms(), "text": f"Run this:\n\n```python\n{PY}\n```"})
        time.sleep(3)
        shot("code")
        x("mousemove", 850, 690)
        time.sleep(.4)
        shot("code-hover")
        click(*COPY)
        shot("copied")
        x("mousemove", 838, BOX, "click", 1)
        key("ctrl+v")
        shot("pasted")
        type_text("", enter=True)
        got = sent("thread.send")
        check("copied code keeps every space, and a paste its lines", got[-1]["text"] == PY, got[-1])
        time.sleep(.6)
        type_text("one")
        x("key", "shift+Return")
        type_text("two", enter=True)
        check("Shift+Enter starts a new line", sent("thread.send")[-1]["text"] == "one\ntwo", sent("thread.send")[-1])

        # A message that waits can be taken back.
        thread.update(status="running", turn_started_at=now_ms(), queued=[{"id": "m9", "text": "Then clean up"}, {"id": "m10", "text": "And tell Priya"}])
        time.sleep(3)
        shot("queued")
        CHIP = (17, 17, 17)
        working = find((160, 160, 160), 508, 560, 80, 230, 30)
        check("what waits is below what the agent is doing", bool(working) and bool(find(CHIP, 1020, working[1] + 12, 120, 780 - working[1], 1)) and not find(CHIP, 1020, 560, 120, working[1] - 570, 1), working)
        click(*UNQUEUE)
        got = sent("thread.unqueue")
        check("a queued message can be taken back", [(a["id"], a["message_id"]) for a in got] == [("s2", "m10")], got)
        x("mousemove", 838, BOX, "click", 1)
        type_text("One more thing")
        shot("stop-and-send")
        click(STOP, TOOLS)
        check("Stop stays next to Send while something is written", [a["id"] for a in sent("thread.stop")] == ["s2"], sent("thread.stop"))
        key("ctrl+a", "BackSpace")
        # Its pencil takes one back into the box, to go again changed.
        thread.update(status="running", turn_started_at=now_ms(), queued=[{"id": "m11", "text": "Tell Sam"}])
        time.sleep(3)
        click(UNQUEUE[0] - 24, UNQUEUE[1])
        time.sleep(1)
        shot("queued-edit")
        x("key", "End")
        type_text(" too", enter=True)
        check("a queued message can be changed", sent("thread.unqueue")[-1]["message_id"] == "m11" and sent("thread.send")[-1]["text"] == "Tell Sam too", sent("thread.send")[-1])
        thread.update(status="idle", queued=[])
        time.sleep(3)

        # The pickers under the box.
        click(709, TOOLS)
        shot("mode-picker")
        key("Up", "Return")
        got = sent("thread.set")
        check("a mode can be picked with the keys", [(a["id"], a.get("mode")) for a in got] == [("s2", "approval-required")], got)
        click(560, TOOLS)
        shot("model-picker")
        key("Escape")
        shot("picker-closed")
        check("Escape closes a picker", len(sent("thread.set")) == 1 and len(sent("thread.stop")) == 1)
        click(690, TOOLS)
        shot("folder-picker")
        key("Escape")

        # A new thread, typed into at once while Core is slow.
        SLOW_NEW.set()
        before = len(sent("thread.send"))
        x("mousemove", *place("new"), "click", 1)
        type_text("fix the build now", enter=True)
        check("typing works before Core has the thread", bool(until(lambda: len(sent("thread.send")) == before + 1, 6)), sent("thread.send"))
        got = sent("thread.new")
        last = sent("thread.send")[-1]
        check("New thread makes one thread and keeps every letter", len(got) == 1 and (last["id"], last["text"]) == ("new1", "fix the build now"), (got, last))
        time.sleep(1)
        shot("new-thread")
        check("and it is named after its first message", [a["title"] for a in sent("thread.rename")] == ["fix the build now"], sent("thread.rename"))

        # One question waits at Core until something is new, so an idle window asks nothing else.
        for s in world["threads"]: s["status"] = "idle"
        time.sleep(2)
        time.sleep(1)
        check("the question that waits is about the open thread, with the last mark and the time zone", snapshots[-1][1] != "" and snapshots[-1][2] == "new1" and snapshots[-1][3] is not None and snapshots[-1][4] >= 10, snapshots[-1])
        snapshots.clear()
        time.sleep(6)
        check("an idle chat is left alone", len(snapshots) <= 1, snapshots)
        world["threads"][-1].update(status="running", turn_started_at=now_ms(), live={"text": "Looking at the build", "thinking": ""})
        time.sleep(3)
        snapshots.clear()
        end, n = time.time() + 4, 0
        while time.time() < end:
            n += 1
            world["threads"][-1]["live"] = {"text": "Looking at the build " + "and on " * n, "thinking": ""}
            time.sleep(.05)
        shot("streaming")
        check("a running one is followed several times a second, and never more often than it shows", 12 <= len(snapshots) <= 36, len(snapshots))
        world["threads"][-1].update(status="failed", live=None, error="The build machine is offline.")
        time.sleep(2)
        shot("failed")
        check("a failed thread says so in red, and why", says("new1", BAD) and bool(find(BAD, 480, 60, 740, 740, 40)))

    if PART == "long":
        def link(n): return f"[line {n}](http://127.0.0.1:{core.server_port}/hit?line{n})"
        text = "\n".join(f"This is line {n} of a long reply." for n in range(1, 500)) + "\n" + link(500)
        thread_of("s3")["messages"] = [{"id": "1", "role": "user", "kind": "text", "text": "Count to 500.", "at": now_ms()}, {"id": "2", "role": "assistant", "kind": "text", "text": text, "at": now_ms()}]
        time.sleep(3)
        go("s3")
        time.sleep(1)
        def last(left=START, w=1170, top=500, h=270): return find(BLUE, left, top, w, h, 24)
        for w in (1440, 960):
            x("windowsize", window, w, 900)
            time.sleep(1.5)
            shot(f"long-{w}")
            at = last(w=w - START - 5)
            hits.clear()
            if at: click(at[0] + 2, at[1])
            check(f"line 500 shows and can be pressed at {w}", bool(at) and until(lambda: "line500" in hits, 8), (at, hits))
            key("ctrl+w")
            until(lambda: not chrome(False), 10)  # a page closes when Chrome says so
            time.sleep(1)
        # A narrow split.
        key("ctrl+backslash")
        time.sleep(1.5)
        shot("long-split")
        at = last(w=340), last(START + 348, 340)
        check("line 500 shows in both halves of a narrow split", all(at), at)
        key("ctrl+w")
        x("windowsize", window, 1440, 900)
        time.sleep(1)

        # Scrolled up, it offers a way back and stays where it is.
        x("mousemove", 840, 400, "click", "--repeat", 20, 4)
        time.sleep(1)
        shot("scrolled-up")
        check("scrolled up, the end is out of sight", not last())
        thread_of("s3")["messages"].append({"id": "3", "role": "assistant", "kind": "text", "text": "One more " + link(501), "at": now_ms()})
        time.sleep(3)
        check("and new text doesn't move it", not last(top=50, h=720))
        click(852, 772)  # in the middle, above the message box
        time.sleep(.8)
        shot("jumped")
        check("Jump to latest goes to the end", bool(last()))
        key("Prior")
        check("Page Up scrolls the chat", not last(top=640, h=130))
        key("ctrl+End")
        check("and End goes back", bool(last()))

        # Steps: opening one leaves what was read where it was. Then the rest of its output.
        long_out = "\n".join(f"row {n}" for n in range(1, 101))
        tool = {"call_id": "c", "name": "Bash", "kind": "command", "title": "make all", "status": "failed", "ended_at": now_ms(), "exit_code": 2, "input": "make all", "output": "row 1\n(cut)", "omitted": True, "files": []}
        whole[("s3", "t1")] = {"id": "t1", "role": "tool", "kind": "tool", "text": "make all", "tool": {**tool, "output": long_out + "\n", "omitted": False}}
        thread_of("s3")["messages"] = [{"id": "t1", "role": "tool", "kind": "tool", "text": "make all", "at": now_ms() - 4000, "tool": tool}]
        time.sleep(3)
        shot("step-closed")
        red = find(BAD, 480, 50, 740, 60, 30)
        check("a failed step says so in red", bool(red))
        click(520, 75)
        shot("step-open")
        check("an open step stays where it was", bool(find(BAD, 480, 50, 740, 60, 30)))
        click(*MORE)
        time.sleep(1.5)
        shot("step-full")
        check("the rest of the output can be shown, and the step still stays", near(pixel(840, 700), (17, 17, 17)) and bool(find(BAD, 480, 50, 740, 60, 30)), pixel(840, 700))

    if PART == "manage":
        # Rename and archive, from a thread's own menu.
        RENAME, ARCHIVE = 3, 7  # after Favorites, Home and Open in split; then Share and Move
        row_menu("s3", RENAME)
        type_text("Receipts", enter=True)
        got = sent("thread.rename")
        check("a thread can be renamed in the rail, its old name picked", [(a["id"], a["title"]) for a in got] == [("s3", "Receipts")], got)
        # A click anywhere else keeps the new name, as Enter does.
        row_menu("s3", RENAME)
        type_text("All receipts")
        shot("renaming")
        click(95, row("search") + 22)
        time.sleep(1)
        got = sent("thread.rename")
        check("a click elsewhere keeps the new name", [a["title"] for a in got] == ["Receipts", "All receipts"], got)
        row_menu("s4", ARCHIVE)
        time.sleep(1.5)
        shot("archived")
        got = sent("thread.archive")
        check("and archived", [a["id"] for a in got] == ["s4"], got)
        click(*UNDO)
        time.sleep(2)
        got = sent("thread.unarchive")
        shot("undone")
        check("and Undo brings it back", [a["id"] for a in got] == ["s4"] and any(s["id"] == "s4" for s in world["threads"]), got)

        # A website's own icon, in front of its Thing. One that has none isn't asked for again.
        at = place("gh")
        check("a link has the icon of its website", until(lambda: like(pixel(38, at[1]) if at[0] == 95 else pixel(at[0], at[1] - 9), PINK), 6), (at, icons))
        check("and each site is asked for once", sorted(icons) == sorted(set(icons)) and {"gh", "claims-app"} <= set(icons), icons)

        # Archived, at the end of a workspace in the sidebar.
        row_menu("s2", ARCHIVE - 1)  # one that is busy can't move, so the keys go past that row
        time.sleep(1.5)
        check("Archived is closed until it is pressed", "s2" not in spots() and "archived" in spots())
        go("archived")
        x("mousemove", 95, row("s2"))
        time.sleep(.4)
        shot("rail-archived")
        click(225, row("s2"))
        time.sleep(2)
        got = sent("thread.unarchive")
        check("and its Restore button brings a thread back", [a["id"] for a in got] == ["s4", "s2"] and not is_lit("s2"), got)
        gone = next(t for t in world["things"] if t["id"] == "repo")
        world["things"].remove(gone)
        archived["repo"] = ("things", gone)
        world["archived_things"].append({"id": "repo", "title": gone["name"], "type_id": "repo", "workspace_id": "one", "archived_at": now_ms()})
        time.sleep(4)
        # A click only shows it. Restoring takes the button or the menu.
        go("repo")
        time.sleep(1)
        away()
        shot("archived-thing")
        check("a click on something archived doesn't restore it", not sent("thing.restore") and is_lit("repo"), sent("thing.restore"))
        x("mousemove", *place("repo"), "click", 3)
        time.sleep(.6)
        shot("archived-menu")
        key("Down", "Down", "Return")  # Open is above Restore
        time.sleep(2)
        got = sent("thing.restore")
        check("a right click restores a Thing", [a["id"] for a in got] == ["repo"], got)

        # A code file opens as code: its words have colours.
        go("grant-ts")
        time.sleep(1.5)
        away()
        shot("code-file")
        check("a code file has colours", bool(find((159, 178, 232), START, HEAD, 600, 200, 60)))
        key("ctrl+w")

        # Search.
        key("ctrl+k")
        type_text("receipts")
        shot("search")
        key("Return")
        time.sleep(.8)
        away()
        check("Ctrl+K finds a thread and Enter opens it", is_lit("s3"))
        check("and only its row is lit", [r for r in spots() if is_lit(r)] == ["s3"])
        go("search")
        shot("search-empty")
        key("Escape")

        # The sidebar and Settings, by key.
        key("ctrl+b")
        away()
        shot("no-rail")
        check("Ctrl+B hides the sidebar", pixel(12, 700) == (0, 0, 0))
        key("ctrl+b")
        before = title()
        key("ctrl+comma")
        time.sleep(.4)
        away()
        shot("settings")
        check("Ctrl+, opens Settings", alone() and title() != before)
        click(*AGENT)
        shot("usual-agent")
        key("Down", "Down", "Return")
        time.sleep(.6)
        kept = pathlib.Path(TMP, "shell.json")
        check("a preference is kept on this computer", kept.exists() and json.loads(kept.read_text())["driver"] == "antigravity", kept.exists() and kept.read_text())
        go("one")

        # Sharing: add someone, then take them out again. Everyone, or an admin, asks first.
        click(193, HEAD // 2)
        click(600, 540 + 21)
        type_text("Sam")
        click(957, 540 + 21)
        time.sleep(1.5)
        shot("share-added")
        got = sent("share.add")
        check("a person can be added", [(a["id"], a["name"], a["role"]) for a in got] == [("one", "Sam", "editor")], got)
        click(940, member(4, 5, True))
        shot("share-remove")
        key("Up", "Return")
        time.sleep(1.5)
        got = sent("share.remove")
        check("and removed", [(a["id"], a["name"]) for a in got] == [("one", "Sam")], got)
        click(600, 540 + 21)
        type_text("Everyone here", enter=True)
        shot("share-everyone")
        check("sharing with everyone asks first", len(sent("share.add")) == 1)
        key("Escape")
        key("Escape")

        # A revoke asks first.
        go("linux-box")
        away()
        shot("device")
        button = find((242, 133, 123), START, 200, 1170, 600, 20)
        click(button[0] + 4, button[1] - 4)
        shot("revoke")
        check("Revoke asks first", not sent("grant.revoke"))
        key("Return")
        got = sent("grant.revoke")
        check("and then does it", len(got) == 1, got)

        # The terminal.
        go("s1")
        key("ctrl+j")
        time.sleep(2)
        out = pathlib.Path(TMP, "typed.txt")
        type_text(f"echo hi > {out}", enter=True)
        shot("ctrl-j")
        check("Ctrl+J opens a terminal with the keyboard", until(out.exists, 4))

        # The search still opens from inside it.
        key("ctrl+k")
        type_text("receipts", enter=True)
        away()
        check("Ctrl+K works in a terminal", is_lit("s3") and alone())

    if PART == "care":
        # What an approval would run can't hide a thing, and breaks between words.
        thread_of("s2")["approvals"] = [{"id": "z", "tool": "shell", "kind": "command", "title": "Clean up", "command": "rm -rf ./build\u200b/../\u202eexe.txt && kubectl rollout restart deployment/payments-service --namespace production --context staging-cluster && echo finished\n" * 9, "detail": "", "at": now_ms()}]
        time.sleep(3)
        go("s2")
        time.sleep(1)
        shot("approval-hidden")

        # Deleting asks first, and Undo brings it back.
        key("ctrl+k")
        type_text("ship-a-release", enter=True)
        key("ctrl+k")
        type_text("delete ship-a-release")
        shot("search-delete")
        key("Return")
        shot("delete-asks")
        check("deleting a Thing asks first", not sent("thing.delete"))
        key("Return")
        time.sleep(1)
        shot("deleted")
        check("and then does it", [a["id"] for a in sent("thing.delete")] == ["skill"], sent("thing.delete"))
        click(*UNDO)
        time.sleep(1)
        go("one")
        check("and Undo brings it back", any(t["id"] == "skill" for t in world["things"]), actions)
        key("ctrl+k")
        type_text("rename space", enter=True)
        shot("rename-workspace")
        type_text("One", enter=True)
        check("a Space can be renamed", [(a["id"], a["name"]) for a in sent("workspace.rename")] == [("one", "One")], sent("workspace.rename"))

        # A change with long lines.
        go(next(t["id"] for t in world["things"] if t["type"] == "repo"))
        time.sleep(3)
        shot("diff")
        key(*["Right"] * 6)
        shot("diff-aside")
        x("windowsize", window, 960, 640)
        time.sleep(1)
        shot("diff-960x640")
        x("windowsize", window, 1440, 900)
        time.sleep(.5)
        key("ctrl+backslash")
        time.sleep(1)
        shot("diff-half")
        key("ctrl+backslash")
        time.sleep(1)
        shot("diff-narrow")
        key("ctrl+w")
        key("ctrl+w")

        # A computer in a small window, and before there are any.
        x("windowsize", window, 960, 640)
        time.sleep(1)
        go("linux-box")
        time.sleep(1)
        shot("device-small")
        world["devices"].clear()
        for of in ("threads", "things", "widgets"): world[of].clear()
        time.sleep(4)
        shot("nothing-left")
        go("one")
        shot("fresh")
        x("windowsize", window, 1440, 900)
        time.sleep(1)

    if PART == "back":
        # What is open and half written is there after a restart.
        thread_of("s1")["secret"] = None
        time.sleep(3)
        go("s1")
        type_text("half a message")
        go("s2")
        type_text("another one")
        beside("skill")
        key("ctrl+End")
        type_text("Not saved yet.")
        away()
        shot("before-restart")
        check("a skill is open beside the chat", line_at(HALF - 1) and is_lit("skill"))
        check("it closes with work that isn't saved", close(), shell.returncode)
        wm.terminate()
        kept = list(pathlib.Path(TMP).glob("open-*.json"))
        check("what was open is in one file only this person can read", len(kept) == 1 and kept[0].stat().st_mode & 0o777 == 0o600, kept)
        shell = start()
        window = find_window()
        away()
        shot("after-restart")
        check("the same panes and tab are open again", line_at(HALF - 1) and is_focused(HALF) and is_lit("skill"))
        click(1100, 400)
        key("ctrl+s")
        got = sent("thing.save")
        check("the edit is still there, and saves over the text it was made on", len(got) == 1 and "Not saved yet." in got[0]["toml"] and got[0]["revision"] == 1, got)
        key("ctrl+w")
        go("s1")
        type_text("!", enter=True)
        go("s2")
        type_text("!", enter=True)
        got = [(a["id"], a["text"]) for a in sent("thread.send")]
        check("and so is each draft, in its own thread", got == [("s1", "half a message!"), ("s2", "another one!")], got)

        # Someone else saves the same text first.
        time.sleep(1)
        key("ctrl+k")
        type_text("ship-a-release", enter=True)
        time.sleep(2)
        key("ctrl+End")
        type_text("Mine.")
        skill = next(t for t in world["things"] if t["id"] == "skill")
        skill.update(toml='name = "ship-a-release"\ntext = """\nTheirs.\n"""\n', revision=9)
        time.sleep(4)
        key("ctrl+s")
        shot("save-conflict")
        check("saving never covers what someone else wrote", "Theirs." in skill["toml"], sent("thing.save")[1:])

        # Find in a chat, and going from thread to thread by key.
        go("s2")
        key("ctrl+f")
        type_text("segment heap")
        shot("find-in-chat")
        key("Escape")
        key("alt+Down")
        away()
        check("Alt and Down goes to the next thread", is_lit("s6"))
        key("alt+Up", "alt+Up")
        away()
        shot("previous-thread")
        check("and Alt and Up goes back", is_lit("s1"))

    if PART == "home":
        # Five widgets on one page, which Core also sends as copies in the top workspace.
        layout = {"type": "row", "children": [{"type": "text", "text": "All good", "style": "title"}]}
        five = [{"id": f"w{n}", "workspace": "andre", "title": f"Widget {n}", "layout": layout} for n in range(1, 6)]
        world["widgets"][:] = [{**w, "id": "home:" + w["id"], "workspace": "one"} for w in five] + five
        time.sleep(3)
        go("andre")
        away()
        shot("home-1440x900")
        def cards(left, step): return [bands(left + 6 + step * n, HEAD, 640) for n in range(2)]  # just inside the edge, clear of the words
        got = cards(START + (1175 - 720) // 2, 364)
        check("all five widgets show at 1440 by 900", got == [3, 3], got)
        x("windowsize", window, 960, 640)
        time.sleep(1.5)
        shot("home-960x640")
        got = cards(START + 20, 332)
        check("and at 960 by 640", got == [3, 3], got)
        x("windowsize", window, 1440, 900)
        time.sleep(1)

        # The small window for the menu bar has each of them once.
        x("windowunmap", window)
        small = subprocess.Popen([SHELL, "--widgets"], **quiet)
        time.sleep(4)
        shot("widgets")
        places = [int(line.split("=")[1]) for line in x("getwindowgeometry", "--shell", x("search", "--pid", small.pid).split("\n")[-1]).splitlines() if line[:2] in ("X=", "Y=")]
        def count(): return bands(places[0] + 18, places[1], 900) if len(places) == 2 else 0
        check("the menu bar window shows every widget once", until(lambda: count() == 5, 8), (places, count()))
        small.terminate()
        small.wait(10)

        # What still has to be set up is one row there, not a card each.
        nag = lambda text: {"type": "column", "children": [{"type": "text", "text": text}, {"type": "button", "label": "Check again", "action": "retry"}]}
        world["widgets"] += [{"id": f"n{n}", "workspace": "andre", "title": title, "layout": nag(text)} for n, (title, text) in enumerate((
            ("Calendar", "Choose your Mac first: one tools set apple-calendar --device YOUR-MAC"), ("Reminders", "Choose your Mac first: one tools set apple-reminders --device YOUR-MAC"),
            ("Gmail", "Connect Google first: one connect google"), ("Google Calendar", "Connect Google first: one connect google")))]
        small = subprocess.Popen([SHELL, "--widgets"], **quiet)
        time.sleep(4)
        shot("widgets-setup")
        places = [int(line.split("=")[1]) for line in x("getwindowgeometry", "--shell", x("search", "--pid", small.pid).split("\n")[-1]).splitlines() if line[:2] in ("X=", "Y=")]
        count = bands(places[0] + 18, places[1], 900) if len(places) == 2 else 0
        check("widgets to set up add no cards to it", count == 5, (places, count))
        small.terminate()
        small.wait(10)
        x("windowmap", window)
        x("windowfocus", window)
        time.sleep(1)

        # What was archived can be found long after, at the end of the sidebar.
        world["widgets"].clear()
        world["things"][:] = [t for t in world["things"] if t["workspace"] != "andre"]
        gone = next(s for s in world["threads"] if s["id"] == "s4")
        world["threads"].remove(gone)
        gone["workspace"] = "andre"
        archived["s4"] = ("threads", gone)
        world["archived_threads"].append(gone)
        time.sleep(4)
        # Only the archive is left in it, and that keeps its row in the sidebar.
        go("andre")
        away()
        check("a workspace with only an archive has a row for it", bool(find((133, 133, 133), 12, row("archived") - 8, 200, 16, 20)), spots())
        go("archived")
        time.sleep(.5)
        x("mousemove", *spots()["s4"])
        time.sleep(.4)
        shot("archived-open")
        click(224, row("s4"))
        time.sleep(2)
        away()
        shot("archived-restored")
        got = sent("thread.unarchive")
        check("and Restore brings it back", [a["id"] for a in got] == ["s4"] and any(s["id"] == "s4" for s in world["threads"]), got)

        # Two pages side by side, and a tile that opens what it stands for.
        tile = lambda id, kind="thing": {"id": id, "kind": kind, "size": "tile"}
        one = next(w for w in world["workspaces"] if w["id"] == "one")
        one["home"] = [{"title": "Now", "items": [tile("repo"), tile("term")]}, {"title": "Later", "items": [tile("s6", "thread"), tile("gh")]}]
        time.sleep(3)
        go("one")
        time.sleep(.5)
        away()
        shot("home-pages")
        FIRST, SECOND, TOP = START + 20, START + 20 + 575, HEAD + 114  # where each page starts, and the first row on them
        T1 = (237, 237, 237)
        check("two pages stand side by side", bool(find(T1, FIRST + 14, TOP - 34, 60, 26, 30)) and bool(find(T1, SECOND + 14, TOP - 34, 60, 26, 30)) and like(pixel(FIRST + 300, TOP + 30), (9, 9, 9)) and like(pixel(FIRST + 567, TOP + 30), (0, 0, 0)))
        click(SECOND + 55, TOP + 40)
        check("a press on a tile opens it", until(lambda: is_lit("s6"), 5), remembered().get("open"))

        # Edited in place: something goes off it, and something else comes on. Core has each at once.
        go("one")
        time.sleep(.5)
        click(1375, HEAD + 33)  # Edit Home
        away()
        shot("home-edit")
        click(FIRST + 14 + 82 - 14, TOP + 14)  # the cross of the first tile
        time.sleep(1)
        ids = lambda: [[i["id"] for i in p["items"]] for p in one["home"]]
        check("the cross takes it off the page", ids() == [["term"], ["s6", "gh"]] and sent("workspace.home")[-1]["id"] == "one", one["home"])
        click(FIRST + 14 + 90 + 40, TOP + 40)  # Add
        time.sleep(.5)
        type_text("release notes")
        shot("home-add")
        key("Escape")
        click(FIRST + 14 + 90 + 40, TOP + 40)
        time.sleep(.5)
        type_text("the-one-app-v2", enter=True)
        time.sleep(1)
        check("Add puts something of the Space on it", ids() == [["term", "repo"], ["s6", "gh"]], one["home"])
        click(1390, HEAD + 33)  # Done
        time.sleep(3)
        click(SECOND + 55, TOP + 40)
        check("and after Done a press opens things again", until(lambda: is_lit("s6"), 5), remembered().get("open"))
        go("one")
        x("windowsize", window, 860, 900)
        time.sleep(1)
        away()
        shot("home-narrow")
        check("in a narrow window the pages are under each other", like(pixel(START + 540, TOP + 30), (9, 9, 9)) and bool(find(T1, FIRST + 14, TOP + 84 + 14 + 16, 80, 40, 30)))
        x("windowsize", window, 1440, 900)

    if PART == "fit":
        # A terminal has the rows and columns of its pane: at once, and after each change.
        def size(name):
            out = pathlib.Path(TMP, name)
            type_text(f"clear; echo $(tput lines) $(tput cols) > {out}", enter=True)
            until(out.exists, 4)
            return tuple(map(int, out.read_text().split())) if out.exists() else (0, 0)
        def fits(got, w, h, band=STRIP): return abs(got[0] - (h - band - 20) / 18) <= 1.5 and abs(got[1] - (w - 28) / 6.9) <= 2.5
        go("s1")
        key("ctrl+j")
        time.sleep(1.5)
        got = size("size-1")
        shot("terminal-size")
        check("a terminal is as big as its pane from the start", fits(got, 1440 - HALF, 900), got)
        x("windowsize", window, 1100, 640)
        time.sleep(1)
        got = size("size-2")
        shot("terminal-small")
        check("and after the window changes", fits(got, (1100 - START) // 2, 640), got)
        x("windowsize", window, 1440, 900)
        time.sleep(1)
        click(219, HEAD // 2)  # New Thing
        key("Down", "Down", "Return")  # a terminal, below a browser tab
        time.sleep(1.5)
        shot("terminal-alone")
        out = pathlib.Path(TMP, "vim")
        type_text(f"vim -u NONE -c 'call writefile([&lines, &columns], \"{out}\")'", enter=True)
        until(out.exists, 4)
        time.sleep(.5)
        shot("terminal-vim")
        got = tuple(map(int, out.read_text().split())) if out.exists() else (0, 0)
        check("vim fills a pane as high as the window", got[0] > 30 and fits(got, 1440 - START, 900, HEAD) and bool(find((90, 90, 90), START + 10, 780, 60, 90, 170)), got)
        type_text(":q!", enter=True)
        pane_menu(1440, 0, split=False)  # Split right: Ctrl+\\ goes to the program in the terminal
        time.sleep(1.5)
        got = size("size-3")
        shot("terminal-split")
        check("and a split gives it half", fits(got, 1440 - HALF, 900), got)
        key("ctrl+d")
        time.sleep(1)

        # Every letter of a long line of a change is there, up to the edge of the pane.
        def gap(w):
            """The widest empty place in the long line, between its first letter and the edge."""
            top = next((y for y in range(HEAD, 400) if (p := pixel(w - 14, y))[1] > p[0] + 8 and p[1] > p[2] + 4), 0)
            left = next(n for n in range(START, w) if (p := pixel(n, top + 1))[1] > p[0] + 8) + 56  # past its number and the +
            wide = w - 12 - left  # the 12 at the end stay empty, for the thumb
            out = subprocess.run(["import", "-window", "root", "-crop", f"{wide}x10+{left}+{top + 4}", "-depth", "8", "rgb:-"], env=env, capture_output=True).stdout
            ink = [n for n in range(wide) if any(max(out[(y * wide + n) * 3:(y * wide + n) * 3 + 3]) > 55 for y in range(7))]
            end = min(wide, (ink[0] if ink else 0) + int(len(WIDE) * 7.2))
            return max([b - a for a, b in zip(ink, ink[1:] + [end])] or [w]), top
        go("repo")
        time.sleep(3)
        for w, h in ((1440, 900), (960, 640)):
            x("windowsize", window, w, h)
            time.sleep(1.5)
            shot(f"diff-long-{w}x{h}")
            got = gap(w)
            check(f"a line of 119 letters loses none at {w} by {h}", got[1] and got[0] <= 7, got)
        x("windowsize", window, 1440, 900)
        time.sleep(1)

    if PART == "habits":
        # The list of the search turns with the wheel, and the arrow keys go on from there.
        key("ctrl+k")
        shot("palette-top")
        def look(): return subprocess.run(["import", "-window", "root", "-crop", "560x340+420+190", "-depth", "8", "rgb:-"], env=env, capture_output=True).stdout
        before = look()
        x("mousemove", 720, 350, "click", "--repeat", 8, 5)
        time.sleep(.6)
        shot("palette-wheel")
        check("the wheel moves the list of the search", look() != before)
        key("Down", "Down")
        shot("palette-wheel-keys")
        key("Escape")

        # Escape in a message box with nothing to stop keeps the keyboard there. Then undo by the word, and redo.
        go("s3")
        x("mousemove", 838, BOX, "click", 1)
        key("Escape")
        type_text("one two three")
        key("ctrl+z")
        shot("undo")
        key("ctrl+shift+z")
        key("ctrl+z", "ctrl+z")
        key("ctrl+y")
        type_text("four", enter=True)
        got = sent("thread.send")
        check("typing goes on after Escape, with undo by the word and redo", [a["text"] for a in got] == ["one two four"], got)
        # Core only says where it will run. Stop stays.
        s3 = next(s for s in world["threads"] if s["id"] == "s3")
        s3["messages"].append({"id": "where", "role": "system", "kind": "notice", "text": "Running on MacBook Air\u2026", "at": now_ms()})
        time.sleep(1.2)
        shot("stop-with-notice")
        click(STOP, TOOLS)
        check("Stop stays while only a notice has come", [a["id"] for a in sent("thread.stop")] == ["s3"], actions)

        # Inline code near the end of a line.
        s3["messages"].append({"id": "code", "role": "assistant", "kind": "text", "at": now_ms(), "text": "\n\n".join("I ran it " * n + "to create `r5_b.txt` and `src/other_file.txt` next to it." for n in range(1, 12))})
        time.sleep(3)
        shot("inline-code")

        # Alt and a number with the keyboard outside the message box: 1 is the button on the left, 3 the one on the right.
        go("s2")
        time.sleep(1.2)
        click(840, 420)
        key("alt+3")
        got = sent("thread.approve")
        check("Alt+3 allows with the keyboard anywhere", [(a["id"], a["request"], a["allow"]) for a in got] == [("s2", "a1", True)], got)

        # An invite, from Share.
        go("one")
        click(193, HEAD // 2)
        shot("share-invite")
        click(940, 605)
        time.sleep(1.2)
        away()
        shot("share-invited")
        got = sent("INVITE")
        check("Share makes an invite", [(a["workspace"], a["role"], a["days"]) for a in got] == [("one", "editor", 7)], got)
        key("Escape")

        # A page follows its link.
        go("builds")
        check("a page opens", until(lambda: white(START), 8))
        next(t for t in world["things"] if t["id"] == "builds")["url"] = "/t/moved"
        check("and goes to the new address of its Thing", until(lambda: "/t/moved" in pages, 8), pages)
        shot("link-moved")

    if PART == "finding":
        def thumb_at(right, top, h): return find((42, 42, 42), right - 7, top, 4, h, 4)
        def blue(left, top, w, h): return find((52, 72, 92), left, top, w, h, 14) or find((78, 108, 138), left, top, w, h, 14) or find((98, 137, 176), left, top, w, h, 14)

        # In a text: nothing of the search is typed in it.
        skill = next(t for t in world["things"] if t["id"] == "skill")
        skill["toml"] = 'name = "ship-a-release"\ntext = """\n' + "".join(f"Line {n} of the skill{' has a needle' if n in (20, 90) else ''}\n" for n in range(1, 121)) + '"""\n'
        skill["revision"] += 1
        time.sleep(3)
        go("skill")
        away()
        shot("editor-thumb")
        check("a long text has a thumb", bool(thumb_at(1440, HEAD, 850)))
        key("ctrl+f")
        type_text("needle")
        shot("editor-find")
        first = blue(START, 130, 1170, 768)
        check("Ctrl+F finds in a text", bool(first), first)
        key("Return")
        shot("editor-find-next")
        check("Enter goes to the next one", bool(blue(START, 130, 1170, 768)) and blue(START, 130, 1170, 768) != first)
        key("Escape")
        key("ctrl+s")
        check("and nothing was typed in the text", not sent("thing.save"), sent("thing.save"))

        x("windowsize", window, 960, 400)
        time.sleep(1.5)
        away()
        shot("rail-thumb")
        check("a sidebar that is cut off has a thumb", bool(thumb_at(264, 108, 246)))
        x("windowsize", window, 1440, 900)
        time.sleep(1)

        # In the changes of all files.
        go("repo")
        time.sleep(3)
        away()
        shot("changes")
        check("a long change has a thumb", bool(thumb_at(1440, 90, 760)))
        key("ctrl+f")
        # So fast that several letters come in one frame, and still it stops at the word.
        x("type", "--delay", 0, "needle")
        time.sleep(.8)
        shot("changes-find")
        first = blue(712, 90, 60, 808)
        check("Ctrl+F finds in changes", bool(first), first)
        key("Return")
        time.sleep(.6)
        shot("changes-find-next")
        check("and goes on to the next file", bool(blue(712, 90, 60, 808)) and blue(712, 90, 60, 808) != first)

    if PART == "ask":
        # Stop is there from the moment a message goes, while Core still says the thread is idle.
        go("s3")
        type_text("Look again", enter=True)
        time.sleep(1.6)
        shot("stop-early")
        click(STOP, TOOLS)
        check("Stop works before Core says that the turn runs", [a["id"] for a in sent("thread.stop")] == ["s3"], actions)
        time.sleep(.5)
        shot("stop-early-done")
        type_text("And again", enter=True)
        time.sleep(4.5)
        click(STOP, TOOLS)
        check("and goes away when no turn comes", len(sent("thread.stop")) == 1 and len(sent("thread.send")) == 2, actions)

        # A search in a chat finds what was done, and what is asked.
        go("s2")
        key("ctrl+f")
        type_text("ran 2 commands")
        shot("find-step")
        check("find sees the steps", (p := pixel(1100, 172))[2] > p[0] + 15, pixel(1100, 172))
        key("ctrl+a")
        type_text("schtasks")
        shot("find-card")
        check("and marks the word itself in the card that asks something", bool(find((98, 137, 176), 500, 670, 300, 60, 12)) and not find(BLUE, 480, 560, 30, 230, 12))
        key("Escape")

        # Whoever may only look sees that at once, in place of the message box.
        said = next(s for s in world["threads"] if s["id"] == "s3")
        said["can_send"] = False
        time.sleep(3)
        go("s3")
        away()
        shot("read-only")
        before = len(sent("thread.send"))
        type_text("Hello", enter=True)
        check("nothing can be sent to a thread that is read only", len(sent("thread.send")) == before and not find((237, 237, 237), 1170, TOOLS - 16, 40, 32, 20))
        del said["can_send"]
        time.sleep(3)
        go("s2")

        # Another computer with the same system is still another computer.
        world["devices"].append({**next(d for d in world["devices"] if d["id"] == "linux-box"), "id": "other-box", "name": "Other Box"})
        next(s for s in world["threads"] if s["id"] == "s3")["device"] = "other-box"
        time.sleep(4)
        go("s3")
        # Its terminal runs there. The first time that computer can't be reached.
        pty_problem.append("'Other Box' is offline")
        key("ctrl+j")
        until(lambda: pty_asks, 4)
        time.sleep(.8)
        away()
        shot("far-terminal-problem")
        where = next(s for s in world["threads"] if s["id"] == "s3").get("cwd", "")
        opens = lambda: [b for w, b in pty_asks if w == "open"]
        check("a terminal for a thread on another computer is asked of that one", [(b["device"], b["cwd"]) for b in opens()] == [("other-box", where)] and not ptys, pty_asks)
        retry = find((35, 35, 35), HALF + 40, 300, 1440 - HALF - 80, 400)
        check("a terminal that can't start offers to try again", bool(retry), retry)
        if retry: click(retry[0] + 20, retry[1] - 14)
        check("and then it starts", until(lambda: "pty0" in ptys, 4), pty_asks)
        wrote = pathlib.Path(TMP, "far")
        time.sleep(1)
        type_text("stty size > far", enter=True)
        until(lambda: wrote.exists() and wrote.read_text(), 4)
        shot("far-terminal")
        size = opens()[-1] if opens() else {}
        check("what is typed goes to the shell there, which has the size of the pane", wrote.exists() and wrote.read_text().split() == [str(size.get("rows")), str(size.get("cols"))] and size["rows"] > 30, (wrote.exists() and wrote.read_text(), size))
        check("and what it writes shows", bool(find((241, 241, 240), HALF + 4, 50, 300, 60, 40)))
        x("windowsize", window, 1200, 700)
        check("another size of the window goes there too", until(lambda: any(w == "resize" for w, _ in pty_asks), 5), pty_asks[-3:])
        x("windowsize", window, 1440, 900)
        time.sleep(1.5)
        type_text("exit", enter=True)
        check("a shell there that ends closes its pane", until(lambda: ptys["pty0"].code is not None, 4) and until(alone, 4))
        key("ctrl+j")
        check("the next one is new", until(lambda: "pty1" in ptys, 4), pty_asks[-2:])
        time.sleep(1)
        # Ctrl+W is for the shell in it.
        click(1424, 16)
        check("closing its pane ends the shell there", until(lambda: ("close", {"id": "pty1"}) in pty_asks and ptys["pty1"].code is not None, 4), pty_asks[-2:])
        key("ctrl+j")
        until(lambda: "pty2" in ptys, 4)
        time.sleep(1)
        check("and so does closing the window", close() and until(lambda: ptys["pty2"].code is not None, 4), pty_asks[-2:])
        wm.terminate(); wm.wait()
        shell = start()
        window = find_window()
        check("the terminal comes back on that computer", until(lambda: "pty3" in ptys, 6) and opens()[-1]["device"] == "other-box", pty_asks[-2:])
        away()
        shot("far-terminal-back")
        click(1424, 16)
        time.sleep(.5)

        # A Thing gets another name.
        key("ctrl+k")
        type_text("ship-a-release", enter=True)
        key("ctrl+k")
        type_text("rename ship-a-release", enter=True)
        shot("rename-thing")
        type_text("Ship it", enter=True)
        until(lambda: sent("PATCH"), 4)
        got = sent("PATCH")
        check("a Thing can be renamed", [(a["id"], a["name"]) for a in got] == [("skill", "Ship it")], got)
        time.sleep(1.5)
        away()
        shot("renamed-thing")

        # Their text next to yours, before you choose.
        skill = next(t for t in world["things"] if t["id"] == "skill")
        key("ctrl+End")
        type_text(" Mine.")
        skill.update(toml='name = "ship-a-release"\ntext = """\nTheirs.\n"""\n', revision=9)
        time.sleep(4)
        key("ctrl+s")
        time.sleep(1)
        click(1186, 69)
        away()
        shot("view-theirs")
        check("what someone else wrote can be seen first", bool(find((143, 209, 158), START, 80, 1170, 300, 40)) and "Theirs." in skill["toml"])
        key("ctrl+z")

        # Stop takes back what the agent asked, at once.
        asks = lambda: bool(find(BLUE, 180, row("s2") - 8, 70, 16, 30))
        allow = lambda: near(pixel(1190, CARD - 10), (237, 237, 237))
        s2 = next(s for s in world["threads"] if s["id"] == "s2")
        go("s2")
        time.sleep(1.2)
        away()
        check("a thread that waits for a yes has its card and says so", asks() and allow(), pixel(1190, CARD - 10))
        click(838, BOX)
        key("Escape", "Escape")
        check("Stop reaches Core", until(lambda: sent("thread.stop")[-1]["id"] == "s2", 1), sent("thread.stop"))
        shot("stop-asked")
        gone = until(lambda: not asks() and not allow(), 1)
        check("the card and Needs you go at once, while Core still sends them", gone and bool(s2["approvals"]), (asks(), allow(), s2["approvals"]))
        check("they stay away while Core catches up, and after", not until(lambda: asks() or allow(), 6) and not s2["approvals"], (asks(), allow(), s2["approvals"]))
        shot("stop-asked-done")
        before = len(sent("thread.send"))
        type_text("Go on", enter=True)
        check("and the message box is ready for the next message", until(lambda: [a["id"] for a in sent("thread.send")[before:]] == ["s2"], 3), sent("thread.send")[before:])

        # No computer at all.
        no_computers()
        next(s for s in world["threads"] if s["id"] == "s5").update(status="queued", queued=[{"id": "q", "text": "Then the relay"}])
        time.sleep(4)
        go("s5")
        away()
        shot("no-computer")
        check("and has nothing to stop", not near(pixel(1160 - 12, TOOLS), WHITE) and not find((237, 237, 237), 1140, TOOLS - 16, 40, 32, 20))
        key("ctrl+f")
        type_text("the relay")
        away()
        shot("queued-found")
        chip = (40, 50, 60)  # blue over the chip's own grey
        at = find(chip, 480, 60, 720, 700, 3)
        check("a search marks the chip of a message that waits", bool(at))
        check("and not the empty space beside it", at and not find(chip, 480, at[1] - 20, 450, 24, 3), at)
        key("Escape")
        at = find(BLUE, 480, 45, 700, 700, 20)
        check("a thread that waits for a computer says how to connect one", bool(at))
        if at: click(at[0] + 3, at[1] - 3)
        time.sleep(.8)
        away()
        shot("no-computer-connect")
        key("Escape")
        go("andre")
        time.sleep(.5)
        away()
        shot("no-computer-home")
        go("ptc")
        away()
        shot("no-computer-workspace")
        key("ctrl+n")
        time.sleep(1)
        away()
        shot("no-computer-chat")
        key("ctrl+backslash")
        key("ctrl+backslash")
        time.sleep(1)
        shot("chat-narrow")

    if PART == "desk":
        # A press on code takes the keyboard from the terminal next to it, for the search and what is typed there.
        go("s1")
        beside("repo")
        time.sleep(3)
        key("ctrl+j")
        time.sleep(1.5)
        away()
        shot("code-and-terminal")
        typed = pathlib.Path(TMP, "typed.txt")
        LOW = 450
        check("the terminal opens below the code", is_focused(HALF, LOW) and is_dim(HALF) and is_dim(START))
        side = HALF
        type_text(f"cat > {typed}", enter=True)
        type_text("before", enter=True)
        check("the terminal has the keyboard", until(lambda: typed.exists() and typed.read_text() == "before\n", 4))
        for name, at in (("the changes", (1330, 300)), ("the header of the code", (HALF + 60, STRIP // 2))):
            click(side + 200, LOW + 200)
            click(*at)
            key("ctrl+f")
            type_text("needle", enter=True)
            x("mousemove", side + 200, LOW + 220)  # the pointer over the terminal changes nothing
            time.sleep(.5)
            type_text("s")
            shot("find-beside-terminal-" + name.split()[-1])
            check(f"after a press on {name} the search gets what is typed", bool(find((237, 237, 237), 1094, 130, 200, 28, 60)))
            key("Escape")
            check("and the terminal gets nothing", typed.read_text() == "before\n", typed.read_text())
        click(side + 200, LOW + 200)
        type_text("after", enter=True)
        check("a press on the terminal gives it back", until(lambda: typed.read_text() == "before\nafter\n", 4), typed.read_text())
        key("ctrl+c")
        type_text("exit", enter=True)
        time.sleep(1)

        # Ctrl+Tab goes to the other pane from inside an editor, and Ctrl and a number to a Space.
        go("s5")
        beside("skill")
        time.sleep(1)
        check("the editor has the keyboard", is_dim(START) and is_focused(HALF))
        key("ctrl+Tab")
        away()
        shot("editor-ctrl-tab")
        check("Ctrl+Tab goes from an editor to the chat", is_focused(START) and is_dim(HALF))
        key("ctrl+Tab")
        away()
        check("and back", is_dim(START) and is_focused(HALF))
        key("ctrl+3")
        away()
        check("Ctrl+3 goes to the third Space", remembered().get("space") == "family" and alone())
        key("ctrl+5")
        away()
        check("and Ctrl+5 back to the split", is_split(START) and is_split(HALF) and remembered().get("space") == "one")

        # One chat in two panes: only the one you are in has the search.
        go("s2")
        pane_menu(1440, 2, split=False)  # Split right
        time.sleep(1)
        key("ctrl+f")
        type_text("memory")
        away()
        shot("find-in-one-pane")
        field = [bool(find((25, 25, 25), at, 42, 200, 28, 1)) for at in (506, 1094)]
        check("the search shows in one of two panes on the same chat", line_at(HALF - 1) and field == [False, True], field)
        key("Escape")

        # A new thread is the first of its workspace, there and in the sidebar.
        go("one")
        key("ctrl+n")
        until(lambda: sent("thread.new"), 4)
        time.sleep(3)
        away()
        shot("new-on-top")
        first = [id for id in spots() if id in {s["id"] for s in world["threads"] if s["workspace"] == "one"}][0]
        check("a new thread is the first of its workspace", first == "new1" and is_lit("new1"), first)

    if PART == "finish":
        thing = lambda id, kind, name, **more: {"id": id, "workspace": "one", "type": kind, "name": name, "url": "", "toml": "", "revision": 1, **more}
        note, new, photo = thing("note", "file", "Notes.md"), thing("new-file", "file", "Fresh.md"), thing("photo", "file", "Photo.png", toml='blob = "p"\nsize = 2345678\nmime = "image/png"\n')
        put(note, "# Notes\n\nOne = [\n")
        world["things"] += [note, new, photo]
        world["workspaces"].append({"id": "ab", "name": "Agent Board", "parent": "ptc", "private": False})
        world["things"] += [thing("ab-widget", "widget", "Agent Board", workspace="ab"), thing("ab-data", "database", "Agent Board data", workspace="ab"), thing("ab-app", "server-service", "Agent Board", workspace="ab", url="/s/agent-board/")]
        time.sleep(3)

        # The board, and not the workspace around it.
        go("one")
        key("ctrl+k")
        type_text("Agent Board")
        shot("search-agent-board")
        key("Return")
        check("Ctrl+K, Agent Board and Enter open the board", until(lambda: "/s/agent-board/" in pages, 8), pages)
        check("and it has all the room under the tabs", until(lambda: near(pixel(START + 20, HEAD + 4), WHITE), 8), pixel(START + 20, HEAD + 4))
        away()
        shot("agent-board-no-address")
        key("ctrl+l")
        time.sleep(.6)
        check("Ctrl+L still asks for an address", not near(pixel(START + 20, HEAD + 20), WHITE))
        shot("agent-board-ctrl-l")
        type_text(f"http://localhost:{core.server_port}/t/site", enter=True)
        time.sleep(3)
        away()
        shot("other-site-address")
        check("a page of someone else has its address", not near(pixel(START + 20, HEAD + 20), WHITE) and until(lambda: near(pixel(START + 20, SITE_Y + 4), WHITE), 5))

        # Files.
        def open_named(name):
            key("ctrl+k")
            type_text(name, enter=True)
            time.sleep(1.2)
        open_named("Notes.md")
        key("ctrl+End")
        type_text("two = maybe")
        key("ctrl+s")
        time.sleep(1)
        shot("file-saved")
        got = sent("file_write")
        check("a text file is edited and saved as it is", [(a["id"], a["text"]) for a in got] == [("note", "# Notes\n\nOne = [\ntwo = maybe")] and not sent("thing.save"), got)
        time.sleep(3)
        type_text("!")
        key("ctrl+s")
        check("and again", until(lambda: files["note"].endswith("maybe!"), 4), files["note"])
        open_named("Fresh.md")
        type_text("First words")
        key("ctrl+s")
        check("a new file takes text too", until(lambda: files.get("new-file") == "First words", 4), actions[-3:])
        time.sleep(1)
        shot("file-new")
        open_named("Photo.png")
        away()
        shot("file-binary")

        # Two commands at once: the row names the one that the card asks for.
        run = lambda n: {"id": f"t{n}", "role": "tool", "kind": "tool", "text": f"make {n}", "at": now_ms(), "tool": {"call_id": f"toolu_{n}", "name": "Bash", "kind": "command", "title": f"make {n}", "status": "running", "input": {"command": f"make {n}"}}}
        ask = lambda n: {"id": f"7:r{n}", "tool": "Bash", "tool_id": f"toolu_{n}", "kind": "command", "title": "Run a command", "command": f"make {n}", "detail": {"command": f"make {n}"}, "at": now_ms()}
        s2 = next(s for s in world["threads"] if s["id"] == "s2")
        s2.update(status="needs-approval", messages=[{"id": "u", "role": "user", "kind": "text", "text": "Build all three.", "at": now_ms()}, run("one"), run("two"), run("three")], approvals=[ask("one"), ask("two")])
        time.sleep(3)
        x("mousemove", *place("s2"), "click", 1)
        until(lambda: near(pixel(1190, CARD - 10), (237, 237, 237)) or like(pixel(1190, CARD), (0, 0, 0)), .4)
        shot("approval-arming")
        time.sleep(1.2)
        away()
        shot("approval-ready")
        click(1174, CARD)
        check("Allow answers the first", [a["request"] for a in sent("thread.approve")] == ["7:rone"], sent("thread.approve"))
        time.sleep(1.2)
        away()
        shot("approval-second")
        s2.update(status="idle", approvals=[], messages=s2["messages"][:1])

        # The same new thread, however often it is asked for.
        go("one")
        for _ in range(2):
            key("ctrl+n")
            time.sleep(3)
        away()
        shot("new-once")
        check("Ctrl+N goes back to the unused thread", len(sent("thread.new")) == 1 and is_lit("new1"), sent("thread.new"))
        go("s1")
        time.sleep(3)
        shot("new-gone")
        check("leaving it untouched takes it away", [a["id"] for a in sent("thread.archive")] == ["new1"] and "new1" not in spots(), sent("thread.archive"))
        go("one")
        key("ctrl+n")
        until(lambda: "new2" in spots(), 5)
        time.sleep(2)

        # A thread whose folder is gone, and its row while its code or terminal is in front.
        next(s for s in world["threads"] if s["id"] == "new2")["cwd"] = "/no/such/folder"
        time.sleep(3)
        new_pane(0)
        time.sleep(3)
        away()
        shot("folder-not-found")
        check("the thread stays lit with its code in front", is_lit("new2"))

        # Instructions, on a computer that isn't connected.
        pathlib.Path(TMP, "keys.json").unlink()
        pathlib.Path(TMP, "device.json").unlink()
        go("one")
        go("agents")
        time.sleep(1)
        key("ctrl+End")
        go("agents")
        type_text("More.")
        key("ctrl+s")
        time.sleep(.6)
        shot("instructions-not-connected")
        check("nothing unsigned is sent", not any(a["id"] == "agents" for a in sent("thing.save")), sent("thing.save"))
        check("a press on the open row keeps the keyboard in the editor", bool(find((242, 133, 123), START, HEAD, 60, 40, 30)))
        click(1360, HEAD + 24)
        time.sleep(.6)
        away()
        shot("connect-a-computer")
        check("a command with a code in it is asked for once", len(sent("CODE")) == 1, sent("CODE"))
        check("and it shows over the page", dark(300, 700))
        key("Escape")

    if PART == "signin":
        token = lambda: list(pathlib.Path(TMP).glob("token-*"))
        shot("sign-in")
        check("without a token there is nothing on the disk", not token())
        type_text("wrong-token", enter=True)
        time.sleep(1)
        shot("sign-in-wrong")
        check("a wrong one says so", bool(find(BAD, 500, 350, 440, 250, 30)) and not token())
        x("key", "ctrl+a")
        type_text(GOOD, enter=True)
        check("a good one connects at once", until(lambda: is_lit("s1"), 6))
        shot("signed-in")
        check("and is kept for this person only", [(f.read_text(), f.stat().st_mode & 0o777) for f in token()] == [(GOOD, 0o600)], token())
        click(700, BOX)
        check("it closes", close())
        wm.terminate(); wm.wait()
        shell = start()
        window = find_window()
        check("the next start needs no token", until(lambda: is_lit("s1"), 6))
        beside("builds")
        key("ctrl+comma")
        time.sleep(1)
        settings = title()
        shot("sign-out")
        click(1247, 264)  # Sign out
        key("Return")
        check("signing out asks for a token again, and forgets the old one", until(lambda: not token() and not is_lit("s1"), 6), token())
        time.sleep(.6)
        shot("signed-out")
        type_text(GOOD, enter=True)
        in_settings = lambda: near(pixel(12, 700), (9, 9, 9)) and title() == settings
        check("a token signs in again, right where it was", until(in_settings, 6) and bool(token()))
        key("ctrl+Tab")
        away()
        check("and what was open is still there", until(lambda: is_dim(START) and is_focused(HALF), 6))
        time.sleep(1)
        shot("signed-in-again")

        # Someone else signs in on the same server, and gets nothing of what the first one wrote.
        world["threads"][0]["secret"] = None
        time.sleep(3)
        go("s1")
        click(700 - 210, BOX)
        type_text("only for Andre")
        away()
        shot("draft-andre")
        key("ctrl+comma")
        time.sleep(1)
        click(1247, 264)  # Sign out
        key("Return")
        until(lambda: not token(), 6)
        time.sleep(.6)
        shot("signed-out-andre")
        type_text(OTHER, enter=True)
        check("someone else can sign in", until(lambda: bool(token()), 6))
        time.sleep(2)
        kept = {f.name.rsplit("-", 1)[1]: f.read_text() for f in pathlib.Path(TMP).glob("open-*.json")}
        check("the draft is only in the file of who wrote it", "only for Andre" in kept.get("u1.json", "") and not any("only for Andre" in v for k, v in kept.items() if k != "u1.json"), list(kept))
        go("s1")
        time.sleep(1)
        away()
        shot("sam")
        check("they start without the tabs and drafts of the first one", alone() and is_lit("s1"))
        kept = {f.name.rsplit("-", 1)[1]: f.read_text() for f in pathlib.Path(TMP).glob("open-*.json")}
        check("and nothing of it is written down for them", "u2.json" in kept and "only for Andre" not in kept["u2.json"], list(kept))
        key("ctrl+comma")
        time.sleep(1)
        click(1247, 264)  # Sign out
        key("Return")
        until(lambda: not token(), 6)
        time.sleep(.6)
        type_text(GOOD, enter=True)
        until(lambda: bool(token()), 6)
        time.sleep(2)
        kept = json.loads(next(pathlib.Path(TMP).glob("open-*u1.json")).read_text())
        check("the first one gets it all back", any(c["text"] == "only for Andre" for c in kept["chats"]) and remembered().get("areas"), kept.get("chats"))

        # Another server, typed by hand.
        key("ctrl+comma")
        time.sleep(1)
        click(1247, 264)  # Sign out
        key("Return")
        check("signing out works again", until(lambda: not token(), 6))
        time.sleep(.6)
        click(720, 473)
        key("ctrl+a")
        type_text(f"localhost:{core.server_port}")
        shot("sign-in-server")
        click(720, 400)
        type_text(GOOD, enter=True)
        saved = pathlib.Path(TMP, "server")
        check("the server can be typed, and is kept with its token", until(lambda: is_lit("s1") and saved.exists(), 6) and saved.read_text() == f"http://localhost:{core.server_port}" and "localhost" in token()[0].name, token())

        # Someone ends this session from elsewhere: nothing of the Space stays on screen.
        REVOKED.add(GOOD)
        world["workspaces"][0]["name"] += " 2"  # ends the question that is still waiting
        check("a session that was ended elsewhere goes back to signing in", until(lambda: near(pixel(12, 700), pixel(700, 700)) and not is_lit("s1"), 10))
        time.sleep(1)
        shot("signed-out-elsewhere")
        REVOKED.clear()
        type_text(GOOD, enter=True)
        check("and signing in again brings it back", until(lambda: is_lit("s1"), 8))

        # An invite instead of a token: the link is pasted, and a name and an email are all that is missing.
        key("ctrl+comma")
        time.sleep(1)
        click(1247, 264)  # Sign out
        key("Return")
        until(lambda: not token(), 6)
        time.sleep(.6)
        subprocess.run(["xclip", "-selection", "clipboard"], input=f"http://localhost:{core.server_port}/invite?code=in-42".encode(), **quiet)
        key("ctrl+v")
        time.sleep(1.5)
        shot("invite")
        type_text("Sam")
        key("Tab")
        type_text("sam@example.com")
        shot("invite-filled")
        key("Return")
        subprocess.run(["pkill", "-f", f"xclip .*{TMP}"])
        check("a pasted invite signs in with a name and an email", until(lambda: in_settings() and bool(token()), 6) and [(a["code"], a["name"], a["email"]) for a in sent("JOIN")] == [("in-42", "Sam", "sam@example.com")], sent("JOIN"))
        shot("invite-joined")

        # A link to sign in with needs nothing else.
        key("ctrl+comma")
        time.sleep(1)
        click(1247, 264)  # Sign out
        key("Return")
        until(lambda: not token(), 6)
        time.sleep(.6)
        subprocess.run(["xclip", "-selection", "clipboard"], input=f"http://localhost:{core.server_port}/signin?code=si-42".encode(), **quiet)
        key("ctrl+v")  # it signs in by itself
        subprocess.run(["pkill", "-f", f"xclip .*{TMP}"])
        check("a pasted sign-in link signs in", until(lambda: in_settings() and bool(token()), 6) and [a["code"] for a in sent("EXCHANGE")] == ["si-42"], sent("EXCHANGE"))

        # A second network, from the switcher. This computer remembers both, and goes from one to the other without a token.
        networks = lambda: [n["server"] for n in json.loads(pathlib.Path(TMP, "networks.json").read_text())]
        here, there = f"http://localhost:{core.server_port}", f"http://127.0.0.1:{core.server_port}"
        check("the server is remembered as a network", networks() == [here], networks())
        go("s1")
        switcher(len(spaces()) + 3)
        shot("add-server")
        click(720, 493)
        type_text(there)
        click(720, 408)
        type_text(GOOD, enter=True)
        check("Add server adds a second one", until(lambda: networks() == [here, there] and saved.read_text() == there and len(token()) == 2, 8), networks())
        time.sleep(2)
        shot("two-networks")
        click(60, HEAD // 2)
        time.sleep(.4)
        shot("switcher-networks")
        click(110, HEAD + 11 + 30)  # the first network
        check("a press on the other network goes there, without a token to type", until(lambda: saved.read_text() == here, 8), saved.read_text())
        time.sleep(1.5)
        away()
        shot("network-switched")
        check("and what was open on it is back", until(lambda: is_lit("s1"), 6), remembered().get("open"))
        check("the list of networks has no token in it", GOOD not in pathlib.Path(TMP, "networks.json").read_text() and [f.stat().st_mode & 0o777 for f in token()] == [0o600, 0o600])
        # One that ended its session asks for a token again, and the way back stays open.
        REVOKED.add(GOOD)
        click(60, HEAD // 2)
        time.sleep(.4)
        click(110, HEAD + 11 + 60)
        time.sleep(1.5)
        shot("network-asks")
        check("a network that wants a new token asks for it", near(pixel(12, 700), pixel(700, 700)) and saved.read_text() == here, saved.read_text())
        REVOKED.clear()
        click(791, 576)  # Cancel
        # Signing out of one network leaves the way to the other.
        key("ctrl+comma")
        time.sleep(1)
        click(1247, 264)  # Sign out
        key("Return")
        until(lambda: len(token()) == 1, 6)
        time.sleep(.6)
        shot("signed-out-of-one")
        click(580, 589)
        check("after signing out of one, the other is one press away", until(lambda: saved.read_text() == there, 8) and networks() == [there], networks())

    if PART == "rescue":
        said = {s["id"]: s for s in world["threads"]}
        for s in world["threads"]: s["secret"] = None
        # Ctrl+F in a preview types in the search bar, never in the document.
        key("ctrl+k")
        type_text("ship-a-release", enter=True)
        time.sleep(1)
        click(1351, HEAD + 20)
        away()
        shot("preview")
        key("ctrl+f")
        type_text("update")
        shot("preview-find")
        check("and marks the word in the preview, under the search bar", bool(until(lambda: find((98, 137, 176), START, 130, 790, 60, 12), 4)))
        key("ctrl+s")
        time.sleep(1)
        check("Ctrl+F in a preview types nothing in the document", not sent("thing.save"), sent("thing.save"))
        key("Escape")
        key("ctrl+w")
        away()
        check("so it closes without a question", not is_lit("skill") and alone())

        # A right click opens the menu of what is under the pointer.
        POP = (24, 24, 24)
        for what, at in (("thread", place("s3")), ("Thing", place("builds")), ("header", (START + 60, HEAD // 2))):
            before = subprocess.run(["import", "-window", "root", "-depth", "8", "rgb:-"], env=env, capture_output=True).stdout
            x("mousemove", *at)
            time.sleep(.3)
            x("click", 3)
            time.sleep(.6)
            shot(f"right-click-{what}")
            after = subprocess.run(["import", "-window", "root", "-depth", "8", "rgb:-"], env=env, capture_output=True).stdout
            changed = sum(before[n:n + 3] != after[n:n + 3] for n in range(0, len(before), 3))
            check(f"a right click on a {what} opens its menu", changed > 8000, changed)
            key("Escape")
        row_menu("s3", 3)  # Rename
        time.sleep(.5)
        shot("right-click-picked")
        key("Escape")

        # Ctrl+J opens the terminal, and puts it away.
        go("s5")
        time.sleep(1)
        there = lambda: line_at(HALF - 1)
        key("ctrl+j")
        check("Ctrl+J opens the terminal", until(there, 4))
        time.sleep(1)
        type_text("KEPT=yes", enter=True)
        shot("terminal-open")
        key("ctrl+j")
        check("and again puts it away", until(lambda: not there(), 4))
        shot("terminal-away")
        key("ctrl+j")
        time.sleep(1)
        out = pathlib.Path(TMP, "kept.txt")
        type_text(f"echo $KEPT > {out}", enter=True)
        check("and the same one comes back", there() and out.exists() and out.read_text() == "yes\n", out.exists() and out.read_text())
        key("ctrl+j")

        # Only the ticked files are committed, and one is put back once the person says yes.
        assert FOLDER.resolve() != REPO.resolve(), "refusing to commit against real repo"
        go("s3")
        said["s3"].update(cwd=str(FOLDER), device="linux-box")
        time.sleep(3)
        new_pane(0)
        time.sleep(2)
        click(HALF + 21, 93)
        away()
        shot("code-ticks")
        click(HALF + 120, 874)
        type_text("Only two", enter=True)
        check("a file that isn't ticked stays out of the commit", until(lambda: git("log", "-1", "--format=%s") == "Only two", 6) and git("status", "--porcelain").split() == ["M", "a.ts"], git("status", "--porcelain"))
        time.sleep(2)
        away()
        shot("code-one-left")
        at = 1344  # beside Edit
        click(at, 92)
        shot("discard-asks")
        check("Discard asks first", git("status", "--porcelain").split() == ["M", "a.ts"])
        key("Return")
        check("and then puts the file back", until(lambda: not git("status", "--porcelain"), 5) and (FOLDER / "a.ts").read_text() == "one()\n", git("status", "--porcelain"))
        shot("code-clean")
        key("ctrl+w")

        # What waits comes back on Stop, and Send now goes before it.
        picture = pathlib.Path(TMP, "Pasted1798236768709.png")
        subprocess.run(["convert", "-size", "400x300", "gradient:#3a7bd5-#00d2ff", str(picture)], **quiet)
        said["s3"].update(status="running", turn_started_at=now_ms(), approvals=[], queued=[{"id": "q1", "text": "Then book the hotel"}, {"id": "q2", "text": "And tell Priya"}])
        said["s3"]["messages"] += [{"id": "pic", "role": "user", "kind": "text", "at": now_ms(), "text": f"你好 🚀 Is this the right map? 日本語 ✅\n\nAttached: {picture}\nAttached: {TMP}/README.md"}, {"id": "ans", "role": "assistant", "kind": "text", "at": now_ms(), "text": "Yes. 这是正确的地图 🎉 한국어"}]
        go("s3")
        time.sleep(3)
        away()
        shot("attachments")
        click(1150 - 120, BOX)
        type_text("Look here first")
        shot("send-now")
        click(STOP, TOOLS)
        time.sleep(1)
        shot("stopped-queue")
        key("End")
        type_text("!", enter=True)
        got = [a["text"] for a in sent("thread.send")]
        check("Stop puts what waited back in the message box", got == ["Then book the hotel\nAnd tell Priya\nLook here first!"], got)

        # A message that the search found, right where it is.
        said["s3"].update(status="idle", messages=[{"id": f"n{n}", "role": "user" if n % 2 == 0 else "assistant", "kind": "text", "at": now_ms(), "text": f"Note {n}. " + ("The ferry leaves at nine, and the ferry back is at five." if n in (6, 30) else "Something else entirely. " * 8)} for n in range(40)])
        go("one")
        time.sleep(3)
        key("ctrl+k")
        type_text("ferry leaves")
        time.sleep(1)
        shot("search-message")
        key("Return")
        time.sleep(1.5)
        away()
        shot("search-jump")
        check("a message from the search is in view and marked", is_lit("s3") and bool(find((103, 143, 184), 290, 45, 1100, 740, 12)))
        key("ctrl+f")
        key("ctrl+a")
        type_text("ferry")
        away()
        shot("find-all")
        key("Escape")

        # A question to answer.
        said["s3"].update(approvals=[], questions=[{"id": "ask", "questions": [{"question": "Which disk?", "header": "", "multiSelect": False, "options": [{"label": "The new one", "description": "Two terabytes, empty"}, {"label": "The old one", "description": ""}]}]}])
        time.sleep(3)
        shot("question")
        said["s3"].update(questions=[], status="idle")

        # Something with unsaved text is deleted by someone else.
        key("ctrl+k")
        type_text("ship-a-release", enter=True)
        time.sleep(1)
        key("ctrl+End")
        type_text("Worth keeping.")
        gone = next(t for t in world["things"] if t["id"] == "skill")
        world["things"].remove(gone)
        time.sleep(4)
        away()
        shot("deleted")
        check("a deleted Thing with unsaved text stays open", bool(find(BAD, 280, 50, 30, 36, 20)))
        key("ctrl+w")
        shot("deleted-discard")
        click(876, 481)
        time.sleep(.5)
        check("a deleted Thing goes once its text is discarded", not find(BAD, 280, 50, 30, 36, 20))

        # The last workspace is gone.
        keep = {k: world[k] for k in ("workspaces", "things", "threads", "members")}
        world.update(workspaces=[], things=[], threads=[], members=[])
        time.sleep(4)
        away()
        shot("no-spaces")
        check("no Spaces left says so in the middle", bool(find((240, 240, 240), 650, 380, 380, 140, 20)))
        world.update(keep)
        time.sleep(3)

    if PART == "bench":
        # Words that are in no name are found in what was said.
        said = {s["id"]: s for s in world["threads"]}
        key("ctrl+k")
        type_text("taxi")
        check("the search looks inside messages, once the typing stops", until(lambda: searches[-1:] == ["taxi"], 4) and len(searches) <= 2, searches)
        time.sleep(.5)
        shot("search-inside")
        key("Return")
        away()
        check("and Enter goes to the thread that says it", until(lambda: is_lit("s3"), 3))

        # A message with a file, and the name of one that starts with an @.
        said["s3"].update(cwd=str(FOLDER), device="linux-box")
        time.sleep(3)
        (FOLDER.parent / "a plan.txt").write_text("plan")
        subprocess.run(["xclip", "-selection", "clipboard"], input=f"file://{TMP}/a%20plan.txt".encode(), **quiet)
        click(838, BOX)
        key("ctrl+v")
        type_text("Look at @mai")
        time.sleep(1)
        shot("attached-and-mention")
        key("Tab")
        shot("mentioned")
        type_text("now", enter=True)
        got = sent("thread.send")
        check("a pasted file and an @ file go with the message", [a["text"] for a in got] == [f"Look at @src/main.ts now\n\nAttached: {TMP}/a plan.txt"], got)
        time.sleep(1)
        shot("attached-sent")
        click(508, TOOLS)
        time.sleep(1.5)
        shot("attach")
        type_text(str(FOLDER / "README.md"), enter=True)
        time.sleep(.5)
        shot("attach-chip")
        type_text("", enter=True)
        got = sent("thread.send")[1:]
        check("a file goes without a word too", len(got) == 1 and got[0]["text"].endswith(f"Attached: {FOLDER}/README.md"), got)
        subprocess.run(["convert", "-size", "8x8", "xc:red", f"{TMP}/red.png"], **quiet)
        subprocess.run(["xclip", "-selection", "clipboard", "-target", "image/png", "-i", f"{TMP}/red.png"], **quiet)
        key("ctrl+v")
        time.sleep(1.5)
        shot("attach-picture")
        type_text("And this", enter=True)
        got = sent("thread.send")[-1]["text"]
        picture = pathlib.Path(got.partition("Attached: ")[2])
        check("a copied picture goes along as a file", "Attached:" in got and picture.is_file() and picture.read_bytes()[1:4] == b"PNG", got)

        subprocess.run(["pkill", "-f", f"xclip .*{TMP}"])  # it stays for as long as the picture is on the clipboard

        # The code: its files, one of them changed, and all of it committed and pushed.
        new_pane(0)
        time.sleep(2)
        away()
        shot("code-changes")
        click(HALF + 180, STRIP + 20)
        time.sleep(1)
        shot("code-tree")
        click(HALF + 50, 92 + 28)
        time.sleep(1)
        key("ctrl+End")
        type_text("Hello")
        shot("code-typed")
        switcher(len(spaces()) + 2)  # App settings
        time.sleep(.5)
        shot("code-unsaved")
        check("Settings asks before it hides a file that isn't saved", bool(find((237, 237, 237), 860, 468, 50, 24)) and (FOLDER / "README.md").read_text() == "# Demo\n", pixel(866, 480))
        key("Escape")
        key("ctrl+s")
        check("a file of the checkout is edited and saved", until(lambda: (FOLDER / "README.md").read_text() == "# Demo\nHello", 4), (FOLDER / "README.md").read_text())
        click(HALF + 45, STRIP + 20)
        time.sleep(1.5)
        # The keyboard was in the chat, and one click brings it to the message of the commit for good.
        click(700 - 210, BOX)
        click(HALF + 150, 874)
        type_text("Edit note")
        shot("code-message")
        click(1370, 874)
        check("the message of a commit keeps every letter after a click in the chat", until(lambda: git("log", "-1", "--format=%s") == "Edit note", 8) and not any("dit note" in json.dumps(c) for c in remembered().get("chats", [])), git("log", "-1", "--format=%s"))
        check("Commit & push does both", until(lambda: git("ls-remote", "origin", "polish").startswith(git("rev-parse", "HEAD")), 8), git("log", "--oneline"))
        check("with every change in it", not git("status", "--porcelain"), git("status", "--porcelain"))
        time.sleep(2)
        away()
        shot("code-committed")
        key("ctrl+w")

        # A new thread in a worktree of its own, asked for with its first message.
        go("one")
        key("ctrl+n")
        until(lambda: "new1" in spots(), 5)
        next(s for s in world["threads"] if s["id"] == "new1")["cwd"] = str(FOLDER)
        time.sleep(3)
        shot("worktree-before")
        at = find((160, 160, 160), 826, TOOLS - 8, 90, 16, 40)
        click(at[0] if at else 850, TOOLS)
        shot("worktree-menu")
        key("Up", "Return")
        time.sleep(1)
        away()
        shot("worktree-on")
        click(838, BOX)
        type_text("Try it", enter=True)
        check("a new worktree is asked for with the first message", until(lambda: [a.get("worktree") for a in sent("thread.new")] == [None, True] and sent("thread.new")[-1].get("prompt") == "Try it" and sent("thread.send")[-1]["text"] == "Try it", 6), sent("thread.new"))

        # Something renamed by someone else.
        go("builds")
        time.sleep(2)
        next(t for t in world["things"] if t["id"] == "builds")["name"] = "All Builds"
        time.sleep(4)
        away()
        shot("renamed-by-someone")

        # Two chats side by side, pressed again and again right after a start that followed a crash.
        for s in world["threads"]: s["secret"] = None
        time.sleep(3)
        go("s3")
        key("ctrl+backslash")
        time.sleep(2)
        back = []
        def written():
            """How many letters the kept draft has: what a killed window leaves on the screen can't be mistaken for it."""
            return max(map(len, re.findall("a+", "".join(f.read_text() for f in pathlib.Path(TMP).glob("open-*.json")).partition('"chats"')[2])), default=0)
        for n in range(3):
            shell.kill()
            shell.wait()
            shell = start()
            until(lambda: x("search", "--name", "the One App"), 10)
            window = x("search", "--name", "the One App")
            x("windowmove", window, 0, 0)
            x("windowfocus", window)
            # From before anything is drawn until well after both boxes take text.
            tries, want, end = 0, written() + 15, time.time() + 20
            while written() < want and time.time() < end and shell.poll() is None:
                x("mousemove", (1140, 560)[tries % 4 == 3], BOX, "click", 1, "key", "End", "type", "a")  # quick presses in one place select a word, and End lets go of it
                tries += 1
            back.append(written() >= want)
        away()
        shot("split-after-crash")
        check("pressing the message boxes of a split right after a start is safe", back == [True] * 3 and line_at(HALF - 1) and shell.poll() is None, (back, shell.returncode))

    if PART == "daily":
        said = {s["id"]: s for s in world["threads"]}
        said["s3"].update(cwd=str(FOLDER), device="linux-box", status="needs-approval", approvals=[{"id": "r1", "tool": "Bash", "input": {"command": "ls"}, "at": now_ms()}],
                          messages=[{"id": "d1", "role": "user", "kind": "text", "at": now_ms(), "text": "Where is it?", "author_name": "Priya"},
                                    {"id": "d2", "role": "assistant", "kind": "text", "at": now_ms(), "text": "[It starts here](src/main.ts:250), and nowhere else."},
                                    {"id": "d3", "role": "assistant", "kind": "tool", "at": now_ms(), "text": "", "tool": {"call_id": "c1", "name": "Bash", "kind": "command", "title": "ls", "status": "running", "ended_at": None, "exit_code": None, "approval": None, "input": {"command": "ls"}, "output": "", "files": []}}])
        go("s3")
        time.sleep(3)
        away()
        shot("author-and-link")

        # A link to a file opens the code at that line.
        at = find(BLUE, 300, 60, 1100, 600, 12)
        check("a link to a file is blue like others", bool(at))
        if at: click(at[0] + 4, at[1] - 3)
        time.sleep(2.5)
        away()
        shot("file-link")
        check("and opens the code beside the chat", line_at(HALF - 1) and is_focused(HALF))

        # A push that the remote refuses, a pull, and the push again.
        click(HALF + 45, STRIP + 20)
        time.sleep(1.5)
        away()
        PUSH = (1375, STRIP + 20)
        click(*PUSH)
        time.sleep(3)
        away()
        shot("push-refused")
        check("a push that comes too late is refused", git("ls-remote", "origin", "main").split()[0] != git("rev-parse", "HEAD"))
        check("and there is a button to pull", bool(find(BAD, HALF + 10, 78, 40, 40, 20)))
        click(1400, 97)
        check("which gets the other commits", until(lambda: (FOLDER / "theirs.txt").exists() and (FOLDER / "mine.txt").exists(), 8), git("log", "--oneline"))
        time.sleep(2)
        away()
        shot("pulled")
        click(*PUSH)
        check("and then the push goes through", until(lambda: git("ls-remote", "origin", "main").split()[0] == git("rev-parse", "HEAD"), 8), git("log", "--oneline"))
        key("ctrl+w")

        # What was decided stays in the chat.
        click(1154, 763)
        check("Allow answers the request", until(lambda: len(sent("thread.approve")) == 1, 4), sent("thread.approve"))
        said["s3"]["messages"][2]["tool"].update(status="ok", ended_at=now_ms(), exit_code=0, approval="allowed")  # as Core tells it
        time.sleep(3)
        away()
        shot("allowed")

        # A long list of models has a search.
        for agent in next(v for v in world.values() if isinstance(v, list) and v and "driver" in v[0] and "models" in v[0]):
            if agent["driver"] == "opencode": agent["models"] = [{"id": f"m{n}", "title": f"Model {n}", "efforts": []} for n in range(1, 15)]
        time.sleep(3)
        click(570, TOOLS)
        time.sleep(.5)
        shot("models")
        type_text("model 13")
        time.sleep(.3)
        shot("models-found")
        key("Return")
        check("the search in the models finds one", until(lambda: [a.get("model") for a in sent("thread.set")] == ["m13"], 4), sent("thread.set"))

        # A page asks for a file, offers a download, and goes back with a key.
        outside = tempfile.TemporaryDirectory(prefix="one-receipt-")  # the browser gives no page what is in the app's own folder
        pathlib.Path(outside.name, "receipt.txt").write_text("4.50")
        key("ctrl+t")
        type_text("/t/daily", enter=True)
        check("the page is there", until(lambda: "shown" in hits, 15), hits)
        time.sleep(1.5)
        click(START + 150, SITE_Y + 560)
        time.sleep(2.5)
        shot("page-asks-for-file")
        type_text(f"{outside.name}/receipt.txt", enter=True)
        time.sleep(.5)
        shot("page-file-typed")
        check("a page gets the file it asked for", until(lambda: "file-receipt.txt" in hits, 8), hits)
        click(START + 200, SITE_Y + 620)
        time.sleep(1.5)
        away()
        shot("download")
        click(START + 500, SITE_Y + 620)
        check("a link goes on", until(lambda: "/t/other" in pages, 6), pages)
        time.sleep(1.5)
        before = hits.count("shown")
        key("alt+Left")
        check("Alt+Left goes back", until(lambda: hits.count("shown") > before, 6), hits)
        time.sleep(1)

        # Away from its saved address, the tab of a link can go back or keep the new one.
        def stray():
            click(START + 500, SITE_Y + 620)
            time.sleep(1.5)
        stray()
        away()
        shot("link-strayed")
        before = hits.count("shown")
        click(1310, HEAD + 20)
        check("Reset goes back to the saved address", until(lambda: hits.count("shown") > before, 6) and not sent("thing.save"), (hits, sent("thing.save")))
        time.sleep(1.5)
        away()
        shot("link-reset")
        stray()
        click(1390, HEAD + 20)
        check("Update saves the new one", until(lambda: [tomllib.loads(a["toml"])["url"].rsplit("/", 1)[1] for a in sent("thing.save")] == ["other"], 5), sent("thing.save"))
        time.sleep(1.5)
        away()
        shot("link-updated")
        key("ctrl+l")
        type_text("/t/daily", enter=True)
        check("and so does an address typed in the bar", until(lambda: [tomllib.loads(a["toml"])["url"].rsplit("/", 1)[1] for a in sent("thing.save")] == ["other", "daily"], 5) and len(sent("thing.new")) == 1, (sent("thing.save"), sent("thing.new")))
        time.sleep(1.5)
        click(1420, HEAD // 2)
        time.sleep(.5)
        shot("page-menu")
        key("Escape")

        # An older revision of a file comes back.
        revisions[:] = [{"revision": 3, "updated_at": now_ms() - 60000, "actor": "Andre", "size": 39, "text": files["notes"]}, {"revision": 2, "updated_at": now_ms() - 7200000, "actor": "Claude", "size": 24, "text": "# Leave ideas\n\n- Byron Bay"}]
        put(next(t for t in world["things"] if t["id"] == "notes"), files["notes"])
        go("notes")
        time.sleep(3)
        away()
        click(1251, HEAD + 20)
        time.sleep(1.5)
        shot("history")
        click(362, 276)
        time.sleep(.5)
        shot("history-older")
        click(1085, 702)
        check("Restore asks Core for the older revision", until(lambda: [a["revision"] for a in sent("thing.revert")] == [2], 4), sent("thing.revert"))
        time.sleep(1.5)
        away()
        shot("restored")
        key("ctrl+End")
        type_text(" in May")
        key("ctrl+s")
        check("and the file has its text again", until(lambda: files["notes"] == "# Leave ideas\n\n- Byron Bay in May", 5), files["notes"])

    if PART == "blood":
        def programs(): return subprocess.run(["pgrep", "-f", f"^{TMP}/blood-ui-cache/.*/pane "], capture_output=True, text=True).stdout.split()
        def green(n): return near(pixel(START + 30, 700), (0, n, 0))
        def as_page(id): return f"/things/{id}/blood-ui/~ticket/" in pages
        go("builds")
        time.sleep(1.2)
        shot("blood-building")
        check("a Blood screen is built and drawn", until(lambda: green(90), 60), pixel(START + 30, 700))
        away()
        shot("blood-native")
        check("as a program of its own and not as a page", len(programs()) == 1 and not as_page("builds") and not chrome(False), (programs(), pages))
        blue = find((0, 0, 255), START, HEAD, 500, 400)
        blue and click(blue[0] + 10, blue[1] - 5)
        check("a press in it reaches the Thing, signed in", until(lambda: calls == [("builds", "Bearer for-core-only", "add", [1, 2])], 4), calls)
        away()
        shot("blood-pressed")
        blue and click(blue[0] + 100, blue[1] + 85)
        type_text("a b")
        x("key", "BackSpace")
        time.sleep(.5)
        x("key", "ctrl+a", "ctrl+c", "End", "ctrl+v")
        said = lambda: [c[3] for c in calls if c[2] == "type"]
        check("typing, copy and paste work in it", until(lambda: said()[-1:] == ["a a "], 4) and said()[:4] == ["a", "a ", "a b", "a "], said())
        shot("blood-typed")

        # Its program ends.
        for pid in programs(): os.kill(int(pid), signal.SIGKILL)
        check("a screen whose program ended says so", until(lambda: not green(90), 5) and not programs() and shell.poll() is None)
        time.sleep(.5)
        shot("blood-stopped")
        click((START + 1440) // 2, 500)
        begun = time.time()
        check("Reload brings it back without another build", until(lambda: green(90), 4) and len(programs()) == 1, time.time() - begun)

        # Someone saves another version of it.
        screens["builds"] = screen(150)
        next(t for t in world["things"] if t["id"] == "builds")["revision"] += 1
        check("a new version takes its place by itself", until(lambda: green(150), 40) and until(lambda: len(programs()) == 1, 3), pixel(START + 30, 700))
        x("key", "ctrl+w")
        check("closing the tab ends the program", until(lambda: not programs(), 5), programs())

        # What can't run here opens as a page.
        go("claims-app")
        check("a screen by someone else opens as a web page", until(lambda: as_page("claims-app"), 15) and until(lambda: white(START), 10) and not programs(), pages)
        shot("blood-page")
        x("key", "ctrl+w")
        time.sleep(1)
        go("gh")
        check("so does one that can't be built", until(lambda: as_page("gh"), 40) and not programs(), pages)
        time.sleep(2)
        away()
        shot("blood-broken")
        go("builds")
        check("and the first one still opens at once", until(lambda: green(150), 5))

    if PART == "spaces":
        # Everything saved in the Space is one list, with its folders below.
        now = spots()
        order = ["new", "search", "s5", "s1", "s2", "s6", "s7", "repo", "term", "links", "infra", "agent-docs"]
        check("threads and Things are one list, over the folders", [id for id in sorted(now, key=lambda id: now[id][1]) if id != "one"] == order and "line" not in now, now)
        check("Home is over all of it", now["one"][1] < now["new"][1], now)

        # A favorite is a tile until it isn't one any more.
        row_menu("s6", 0)
        row_menu("repo", 0)
        time.sleep(1)
        away()
        shot("favorites")
        got = [(a["action"], a["id"], a["favorite"]) for a in actions if a["action"].endswith(".favorite")]
        check("Add to Favorites tells Core of a thread and of a Thing", got == [("thread.favorite", "s6", True), ("thing.favorite", "repo", True)], got)
        check("and makes both a tile", all(spots()[id][1] < row("s5") and near(pixel(spots()[id][0] - 40, spots()[id][1]), (17, 17, 17)) for id in ("s6", "repo")), spots())
        go("s6")
        away()
        check("a tile opens what it stands for", is_lit("s6") and alone())
        row_menu("repo", 0)
        time.sleep(1)
        away()
        shot("favorite-removed")
        check("Remove from Favorites gives it its row back", sent("thing.favorite")[-1] == {"action": "thing.favorite", "id": "repo", "favorite": False} and row("repo") > row("s7"), spots())

        # The only button of a row is its menu.
        x("mousemove", *place("s7"))
        time.sleep(.4)
        shot("row-hover")
        check("a row has one button under the pointer", not find((163, 163, 163), 196, row("s7") - 8, 30, 16, 30) and bool(find((163, 163, 163), 230, row("s7") - 8, 22, 16, 40)))

        # A blank tab is under a line of its own, and goes with its cross.
        go("one")
        key("ctrl+t")
        time.sleep(1)
        away()
        shot("loose")
        page = next((id for id in spots() if id.startswith("web-")), "")
        check("a blank tab is below everything, under a line", bool(page) and row(page) > row("agent-docs") and like(pixel(*spots()["line"]), LINE) and is_lit(page), spots())
        x("mousemove", *place(page))
        time.sleep(.4)
        shot("loose-hover")
        line = spots()["line"]
        click(241, row(page))
        until(lambda: page not in spots(), 6)
        away()
        shot("loose-closed")
        check("its cross closes it, and the line goes too", page not in spots() and "line" not in spots() and not like(pixel(*line), LINE), spots())
        check("and leaves nothing behind", not sent("thing.new"), sent("thing.new"))

        # One that goes somewhere is a link from then on, in the same row as any other Thing.
        key("ctrl+t")
        type_text("/t/kept", enter=True)
        check("a new tab is saved as a link once it goes somewhere", until(lambda: "link-1" in spots() and is_lit("link-1"), 6) and "line" not in spots() and [(a["id"], a["type"]) for a in sent("thing.new")] == [("one", "link")], (spots(), sent("thing.new")))
        away()
        shot("kept")

        # Ctrl+W only puts a thread away.
        go("s7")
        key("ctrl+w")
        time.sleep(1)
        away()
        check("Ctrl+W leaves a thread where it is", not is_lit("s7") and "s7" in spots() and not sent("thread.archive"), spots())
        check("nothing asks Core to pin or clear", not [a for a in actions if "pin" in a["action"] or "clear" in a["action"]], actions)
        go("s6")
        away()

        # Another Space waits: the switcher has a dot, closed and open.
        check("the switcher has a dot while another Space waits", bool(find(BLUE, 60, 12, 100, 16, 20)))
        click(60, HEAD // 2)
        time.sleep(.4)
        shot("switcher")
        check("and in it the Space that waits has one", bool(find(BLUE, 170, HEAD + 17 + 60 - 8, 40, 16, 20)) and not find(BLUE, 170, HEAD + 17 + 30 - 8, 40, 16, 20))
        key("Escape")
        switcher(2)
        away()
        shot("needs-you")
        check("clicking the Space goes to it", remembered()["space"] == "family" and "s8" in spots())
        key("ctrl+5")
        away()
        check("and Ctrl+5 goes back to what was open", remembered()["space"] == "one" and is_lit("s6"))

        # What is typed while a secret is asked for could be the secret, so it isn't sent before the card is answered.
        go("s1")
        time.sleep(1)
        click(700, BOX)
        type_text("use staging", enter=True)
        shot("held-for-secret")
        check("Enter sends no message while a secret is asked for", not sent("thread.send") and not sent("secret.submit"), actions[-2:])
        thread_of("s1")["secret"] = None
        time.sleep(3)
        click(700, BOX)
        type_text("", enter=True)
        check("and the message is still there to send after that", until(lambda: [a["text"] for a in sent("thread.send")] == ["use staging"], 5), actions[-2:])

        # A right click on the name of the Space has its menu, and in there its icon.
        key("ctrl+3")
        time.sleep(.5)
        def pill(): away(); return subprocess.run(["import", "-window", "root", "-crop", "18x18+15+11", "-depth", "8", "rgb:-"], env=env, capture_output=True).stdout
        def icon_grid():
            x("mousemove", 60, HEAD // 2)
            time.sleep(.3)
            x("click", 3)
            time.sleep(.5)
            key(*["Down"] * 3, "Return")
        heart = pill()
        icon_grid()
        shot("icon-grid")
        click(207, 105)
        rocket = pill()
        shot("icon-changed")
        got = sent("workspace.icon")
        check("a press in the grid gives a Space its icon", [(a["id"], a["icon"]) for a in got] == [("family", "rocket")] and rocket != heart, got)
        time.sleep(3)
        check("and it stays once Core has it", pill() == rocket)
        icon_grid()
        key("Escape")
        check("Escape leaves the grid without a change", pill() == rocket and len(sent("workspace.icon")) == 1)

        # New Space in the switcher, with a name and maybe an icon. The name can still be typed after the icon was picked.
        switcher(len(spaces()))
        type_text("Supp")
        click(886, 443)
        type_text("liers")
        shot("new-space")
        key("Return")
        time.sleep(1.5)
        got = sent("workspace.new")
        check("New Space in the switcher makes one", [(a["name"], a["id"], a["icon"]) for a in got] == [("Suppliers", "", "rocket")], got)

    if PART == "folders":
        # PTC has two folders in it, and the computers are rows like all else.
        time.sleep(1)
        away()
        shot("folders")
        now = spots()
        check("a Space shows its folders, with only the one that is in use open", {"one", "claims", "linux-box", "mac-studio", "s1"} <= set(now) and "s3" not in now and remembered().get("space", "ptc") == "ptc", now)
        check("a computer that waits says so in blue", bool(find(BLUE, 160, row("mac-studio") - 8, 95, 16, 20)))
        check("one that is online has its own colour", bool(find((56, 189, 248), 10, row("linux-box") - 9, 24, 18, 25)))
        go("linux-box")
        away()
        shot("folder-closed")
        check("a folder that was in use stays open", "s1" in spots() and remembered()["unfolded"] == ["one"] and bool(find(BLUE, 160, row("s1") - 8, 95, 16, 20)))
        click(241, row("one"))
        away()
        check("its arrow closes it, and it says that something in it waits", "s1" not in spots() and "one" in spots() and bool(find(BLUE, 160, row("one") - 8, 80, 16, 20)))
        click(241, row("one"))
        away()
        shot("folder-open")
        check("and opens it again", "s1" in spots() and remembered()["unfolded"] == ["one"] and bool(find(BLUE, 160, row("s1") - 8, 95, 16, 20)))
        click(167, HEAD // 2)
        away()
        shot("folders-collapsed")
        check("Collapse all closes it again", remembered()["unfolded"] == [] and bool(find(BLUE, 160, row("one") - 8, 80, 16, 20)), remembered()["unfolded"])

        # Folders in folders, each with a line down from its mark to its last row.
        def guide(at, first, last):
            """Whether there is a line at `at` from the top of one row to the bottom of another, and none beside it."""
            top, tall = row(first) - ROW // 2, row(last) - row(first) + ROW
            out = subprocess.run(["import", "-window", "root", "-crop", f"3x{tall}+{at - 1}+{top}", "-depth", "8", "rgb:-"], env=env, capture_output=True).stdout
            return len(out) == tall * 9 and all(like(tuple(out[n * 9 + 3:n * 9 + 6]), LINE) and not like(tuple(out[n * 9:n * 9 + 3]), LINE) for n in range(tall))
        go("agents")
        go("linux-box")
        away()
        shot("folders-nested")
        now = spots()
        check("a folder in a folder opens on its own", {"agents", "seal-blood"} <= set(now) and not {"gh", "builds-db"} & set(now), now)
        check("an open folder has a line down to its last row", guide(24, "s5", "seal-blood") and guide(38, "agents", "seal-blood"))
        check("and none beside a closed one", not like(pixel(38, row("links") + 12), LINE) and not like(pixel(24, row("claims")), LINE))
        x("mousemove", 150, row("agents") - ROW // 2 + 1, "click", 1)  # the very top of its row
        time.sleep(1)
        away()
        check("the rows are where they are drawn", is_lit("agents"), remembered().get("open"))
        click(167, HEAD // 2)

        # Letting a computer in, and shutting it out.
        go("mac-studio")
        away()
        shot("device-pending")
        button = find((237, 237, 237), START + 500, 150, 600, 200, 4)
        check("its page has a way to approve it", bool(button))
        click(button[0] + 10, button[1] - 8)
        time.sleep(1.5)
        away()
        shot("device-approved")
        check("Approve tells Core", [a["id"] for a in sent("grant.approve")] == ["mac-studio"] and not find(BLUE, 160, row("mac-studio") - 8, 95, 16, 20), sent("grant.approve"))
        go("linux-box")
        time.sleep(.5)
        away()
        shot("device")

        # A row goes to another place from its menu.
        x("mousemove", *place("s7")); time.sleep(.3); x("click", 3); time.sleep(.5)
        shot("thread-menu")
        key("Escape")
        key("ctrl+k")
        type_text("new folder")
        shot("new-folder-search")
        key("Return")
        type_text("Later")
        shot("new-folder")
        key("Return")
        time.sleep(1.5)
        got = sent("workspace.new")
        check("a folder goes in the Space that is open", [(a["name"], a["id"]) for a in got] == [("Later", "ptc")], got)
        away()
        shot("folder-made")

        # A command to connect a computer. Its page opens by itself once it asks.
        key("ctrl+k")
        type_text("connect a computer", enter=True)
        time.sleep(1)
        away()
        shot("connect-a-computer")
        check("a code is asked for once", len(sent("CODE")) == 1 and dark(300, 700), sent("CODE"))
        new = {**next(t_ for t_ in world["things"] if t_["id"] == "mac-studio"), "id": "new-box", "device_id": "new-box", "name": "New Box", "status": "pending", "online": False}
        world["things"].append(new)
        check("the page of a new computer opens by itself", until(lambda: is_lit("new-box"), 6))
        away()
        shot("connected")

        # The menu of models, over a terminal under the chat.
        world["threads"][0]["secret"] = None
        time.sleep(3)
        go("s1")
        key("ctrl+shift+g")
        time.sleep(1.5)
        click(560, 300)
        key("ctrl+j")
        time.sleep(2)
        half = next((y for y in range(380, 600) if like(pixel(268, y), LINE) and like(pixel(830, y), LINE)), 0)
        check("beside other panes the terminal goes under the chat", bool(half), half)
        click(350, half - 34)
        time.sleep(.6)
        away()
        shot("split-model-picker")
        card = [y for y in range(0, 900, 2) if near(pixel(576, y), (24, 24, 24))]
        check("the menu of models is whole, inside the window", bool(card) and card[0] >= 8 and card[-1] <= 892 and card[-1] > half - 60, card[:1] + card[-1:])
        key("Right")  # the arrow goes on to the effort
        time.sleep(.5)
        shot("split-effort-picker")
        key("Up", "Return")  # the last row
        time.sleep(1)
        check("and its last row, the highest effort, can be picked", bool(sent("thread.set")) and sent("thread.set")[-1].get("effort") == "max", sent("thread.set")[-1:])
        key("ctrl+j")

        # An answer shows by itself. The pointer never moves, and the thread isn't even open.
        go("s7")
        away()
        time.sleep(1)
        busy = next(s for s in world["threads"] if s["id"] == "s5")
        spot = (222, row("s5"))
        def words(): return subprocess.run(["import", "-window", "root", "-crop", f"90x20+165+{spot[1] - 10}", "-depth", "8", "rgb:-"], env=env, capture_output=True).stdout
        before = words()
        busy.update(status="needs-approval", approvals=[{"id": "z", "title": "Run it", "detail": "ls", "kind": "command"}], updated_at=now_ms())
        began = time.time()
        check("what happens in a thread in the background shows within a moment", until(lambda: words() != before, 5) and time.time() - began < 1.6, round(time.time() - began, 2))
        go("s5")
        busy.update(status="running", approvals=[], partial="", live_text="")
        away()
        time.sleep(1.5)
        def chat(): return subprocess.run(["import", "-window", "root", "-crop", "760x700+470+50", "-depth", "8", "rgb:-"], env=env, capture_output=True).stdout
        busy["messages"].append({"id": "late", "role": "assistant", "kind": "text", "text": "It all **passes** now.", "at": now_ms()})
        busy.update(status="idle", updated_at=now_ms())
        began = time.time()
        check("an answer shows without the pointer moving", until(lambda: find((237, 237, 237), 470, 155, 200, 34, 12), 5) and time.time() - began < 1.6, round(time.time() - began, 2))
        time.sleep(1)
        still = chat()
        x("mousemove", 700, 300)
        away()
        time.sleep(.5)
        check("and nothing of it had to wait for the pointer", chat() == still)
        shot("answered")

        # A computer goes offline: the thread on it waits.
        world["devices"][0]["online"] = False
        next(t_ for t_ in world["things"] if t_["id"] == "linux-box")["online"] = False
        busy.update(status="running")
        time.sleep(3)
        away()
        shot("offline")

    if PART == "review":
        go("s1")
        away()
        shot("review-start")
        check("the folders of the thread that was open before stay open", "acme" in spots())
        click(241, row("clients"))  # its arrow
        away()
        check("a closed folder says that something in it waits", {"clients"} <= set(spots()) and "acme" not in spots() and bool(find(BLUE, 160, row("clients") - 8, 80, 16, 20)))
        # The menu of /, with the keys.
        click(700, BOX)
        type_text("/")
        shot("slash")
        type_text("mod", enter=True)
        shot("slash-model")
        check("/model opens the models, and leaves nothing in the box", bool(find((24, 24, 24), 480, 400, 60, 60, 2)) and not sent("thread.send"))
        key("Escape")
        # The commits, one of them opened, and a line of it copied by dragging.
        new_pane(0)
        time.sleep(2)
        click(HALF + 118, STRIP + 20)
        away()
        until(lambda: find(BLUE, HALF, 70, 500, 60, 20), 6)
        shot("commits")
        check("a commit that isn't pushed says so", bool(find(BLUE, HALF, 70, 500, 40, 20)))
        click(HALF + 60, 88)
        time.sleep(1.5)
        away()
        shot("commit-open")
        x("mousemove", HALF + 330, 219, "mousedown", 1); time.sleep(.2)
        x("mousemove", HALF + 330, 228); time.sleep(.2)
        x("mousemove", HALF + 330, 240); time.sleep(.2)
        x("mouseup", 1); time.sleep(.3)
        shot("lines-picked")
        key("ctrl+c")
        copied = subprocess.run(["xclip", "-selection", "clipboard", "-o"], env=env, capture_output=True, text=True, timeout=5).stdout
        check("lines of a commit are picked by dragging and copied as code", copied == "three()\nfour()", copied)
        # A file with text that isn't saved is kept.
        click(HALF + 180, STRIP + 20)
        time.sleep(1)
        shot("review-files")
        click(HALF + 50, 92)
        time.sleep(1)
        key("ctrl+End")
        type_text("not saved")
        shot("review-typed")
        check("text that isn't saved is kept for the next start", until(lambda: any("not saved" in c["text"] for c in remembered().get("codes", [])), 5), remembered().get("codes"))
        # The box gets the keyboard of a new thread, from the editor.
        key("ctrl+n")
        time.sleep(1)
        type_text("straight away")
        shot("new-thread-typed")
        check("Ctrl+N goes to the message box", (FOLDER / "plan.ts").read_text().startswith("one()") and any("straight away" in json.dumps(c) for c in [remembered()]) and not any("straight" in c["text"] for c in remembered().get("codes", [])))
        # A row is dropped on a folder.
        drop((95, row("s7")), (95, row("clients")))
        got = sent("thing.move")
        check("a row that is dropped on a folder goes in there", [(a["id"], a["workspace"]) for a in got] == [("s7", "clients")], got)
        # Someone looks at another window.
        x("windowfocus", 1)
        time.sleep(1)
        thread_of("s6").update(status="needs-approval", updated_at=now_ms(), approvals=[{"id": "z", "title": "Run it", "detail": "ls", "kind": "command"}])
        thread_of("s5").update(status="idle", updated_at=now_ms(), partial="", live_text="")
        check("the system says what happened while the window is in the background", until(lambda: TOLD.exists() and "Needs you" in TOLD.read_text() and "Finished" in TOLD.read_text(), 8), TOLD.exists() and TOLD.read_text())
        x("windowfocus", window)
        time.sleep(1)
        shot("review-end")

    if PART == "setup":
        google = next(t for t in world["things"] if t["id"] == "google")["oauth"]
        def press(): return find((35, 35, 35), 533, 130, 640, 120)  # the button of the widget on its page

        # The button of a widget that isn't set up opens what it needs.
        go("remw"); away(); shot("setup-widget")
        at = press()
        if at: click(at[0] + 20, at[1] - 12)
        check("the button of a widget opens the Thing it needs", until(lambda: is_lit("reminders"), 4), (at, sent("widget.action")))
        # The Mac that a device service runs on.
        away(); shot("setup-mac")
        click(1110, 153)
        shot("setup-mac-menu")
        key("Down", "Down", "Return")
        until(lambda: sent("thing.save"), 4)
        got = [tomllib.loads(a["toml"]) for a in sent("thing.save")]
        check("another Mac is saved, and the rest of the config stays", got == [{"device": "mac-mini", "lists": [], "unit": {"type": "device-service", "name": "Reminders"}, "helper": {"platform": "macos"}}], got)
        time.sleep(4)  # as Core has it now
        away(); shot("setup-mac-offline")
        check("and its page says that this one is offline", bool(find((133, 133, 133), 960, 146, 80, 14)) and not find((56, 189, 248), 960, 146, 80, 14))

        go("mailw"); away()
        at = press()
        if at: click(at[0] + 20, at[1] - 12)
        check("and so does the one for Google", until(lambda: is_lit("google"), 4), (at, sent("widget.action")))
        # The client of Google, and then the sign-in in a browser.
        away(); shot("setup-google")
        click(850, 271)
        type_text("client-1")
        click(850, 334)
        type_text("hush")
        away(); shot("setup-google-filled")
        click(640, 376)
        check("the client goes to Core", until(lambda: sent("CLIENT"), 4) and sent("CLIENT") == [{"action": "CLIENT", "client_id": "client-1", "client_secret": "hush"}], sent("CLIENT"))
        check("and the browser opens to sign in", until(lambda: WEB.exists(), 4) and WEB.read_text().split() == ["https://accounts.example.com/signin"], WEB.exists() and WEB.read_text())
        time.sleep(3)
        away(); shot("setup-google-signin")
        google.update(connected=True, email="sam@example.com")
        time.sleep(4)
        away(); shot("setup-google-connected")
        check("once they signed in it says so, with a green dot", bool(find((124, 197, 150), 540, 140, 20, 30)))

    core.shutdown()
    core.server_close()
    time.sleep(4)
    check("it keeps running without Core", shell.poll() is None)

    check("it closes cleanly", close(), shell.returncode)
    time.sleep(.5)
    left = subprocess.run(["pgrep", "-f", TMP], capture_output=True, text=True).stdout.split()
    check("no browser is left behind", not left, left)
finally:
    for p in (shell, wm, x11):
        if p and p.poll() is None: p.terminate()
sys.exit(1 if failures else 0)
