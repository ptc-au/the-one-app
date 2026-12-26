#!/usr/bin/env python3
"""Drives the built sidecar against a real Chromium and pages served from this file.

usage: smoke.py [SIDECAR_BINARY] [PNG_OUT] [--only PART,PART]

Every part has its own sidecar and data folder. `ALONE` run first, one at a time. The
others then run at the same time.
"""
import argparse, base64, concurrent.futures, contextlib, http.server, json, os, signal, socket, struct, subprocess, sys, tempfile, threading, time, traceback, zlib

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
ARGS.add_argument("--escapes", type=int, default=50, help="how many hung tabs `--only escapes` leaves at once")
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
# An editor that only takes text from a paste, in two iframes of another site. A plain field stands next to each.
EDITOR = b"""<title>Editor</title><textarea aria-label=Editor></textarea><input aria-label=Plain><script>
const t=document.querySelector('textarea');t.onpaste=e=>{t.value='['+e.clipboardData.getData('text/plain')+']';e.preventDefault()}</script>"""
EDITORS = b"""<title>Editors</title><style>iframe{width:400px;height:120px}</style><input aria-label=Outside>
<iframe src="http://localhost:PORT/editor?1"></iframe><iframe src="http://localhost:PORT/editor?2"></iframe>"""
# Opens another one of itself, or a message.
FAMILY = b"""<title>Family</title><button onclick="window.open('/family')">Child</button><button onclick="setTimeout(()=>alert('stop'),50)">Ask</button>
<button onclick="window.open('http://localhost:PORT/family')">Foreign</button><button onclick="window.close()">Leave</button>"""
BLANKS = b"""<title>Blanks</title><a href=about:blank>Empty</a><a href=/slow>Slow</a><button onclick="window.open('','','noopener')">Alone</button>"""
BUTTONS = b"""<title>Buttons</title><style>body{margin:0;height:500px}</style><script>const log=[];oncontextmenu=e=>e.preventDefault();
for(const k of ['mousedown','mousemove','mouseup'])addEventListener(k,e=>{log.push([k.slice(5),e.button,e.buttons]);document.title=JSON.stringify(log)})</script>"""
# The page and two iframes, each on another site than the one around it, all log, fail and fetch.
NOISY = b"""<title>Noisy</title><script>const who=location.search.slice(1);console.log('log '+who);fetch('/data?'+who);setTimeout(()=>{throw new Error('oops '+who)})</script>"""
UPLOAD = b"""<title>Upload</title><input type=file aria-label=One><input type=file multiple aria-label=Many><input type=file disabled aria-label=Off><input aria-label=Words>
<fieldset disabled><input type=file aria-label=Fenced></fieldset><input type=file id=quiet style="display:none"><button onclick="quiet.click()">Choose file</button>
<p id=out></p><script>onchange=async e=>{const all=[];for(const f of e.target.files)all.push(f.name+'='+await f.text());out.textContent='got '+all.join(' ')}</script>"""
LIST = b"""<title>List</title><ul>""" + b"".join(b"<li>Item %d <button>Delete</button></li>" % i for i in range(1, 5)) + b"""</ul>
<input type=checkbox checked aria-label=On><button disabled>Off</button><button aria-expanded=false>Menu</button><input aria-label=Note value=hello><a href=/two>Go <b>there</b></a>"""
MANY_LINKS = b"<title>Many links</title>" + b"".join(b"<p><a href=/two?%d>Link number %d</a>" % (i, i) for i in range(500))
MANY_FRAMES = b"<title>Many frames</title>" + b"<iframe src=/two></iframe>" * 45
HOPS = b"<title>Hops</title><script>fetch('/r1').then(r=>r.text()).then(x=>document.title=x)</script>"
TROUBLE = b"""<title>Trouble</title><meta http-equiv=content-security-policy content="img-src 'none'"><script>
console.log({a:1,b:'x'},[1,2],new Map([['k',1]]),undefined);setTimeout(()=>{throw 'thrown text'});Promise.reject('rejected text');
fetch('http://localhost:PORT/data').catch(()=>{});new Image().src='/icon.png'</script>"""
LOOK = b"""<title>Look</title><style>:root{color-scheme:light dark;background:#fff}@media(prefers-color-scheme:dark){:root{background:#000}}</style>
<button onclick="window.open('/look')">Popup</button><a href=/look target=_blank>Tab</a><p id=out></p>
<script>const m=matchMedia('(prefers-color-scheme: dark)');out.textContent='looks '+m.matches;m.onchange=()=>out.textContent='changed'</script>"""
ZIPPER = b"<title>Zipper</title><script>setTimeout(()=>location.href='/zip',300)</script>"
# Large enough to take Chrome a moment to describe.
LARGE = b"<title>Large</title><script>let h='';for(let i=0;i<6000;i++)h+='<p>row '+i;document.write(h)</script>"
# The same on every site, so that its elements have the same numbers in every new process.
BANK = b"""<title>Bank</title><input aria-label=Secret oninput="out.textContent='TYPED '+this.value"><button onclick="out.textContent='CLICKED'">Delete account</button>
<input type=file aria-label=Proof onchange="out.textContent='FILE'"><p id=out></p>"""
BANKS = b"""<title>Banks</title><style>iframe{width:600px;height:200px}</style><input aria-label=Outside><iframe name=near src="/bank?1"></iframe><iframe name=far src="http://localhost:PORT/bank?2"></iframe>
<button onclick="near.location='/bank?3'">Move near</button><button onclick="far.location='http://other.localhost:PORT/bank?4'">Move far</button><button onclick="far.location='/bank?5'">Move home</button>"""
# Stands still in the middle of a request, which no command to its scripts ends.
SYNC = b"""<title>Sync</title><script>setTimeout(()=>{const x=new XMLHttpRequest();x.open('GET','/never',false);x.send()},150)</script>"""
# Replaces its own elements, or takes them out, and puts the focus in another field. The address stays the same.
REPLACES = b"""<title>Replaces</title><input aria-label=Name id=a><input type=file aria-label=Proof id=f><input aria-label=Leaves onfocus="this.remove();other.focus()"><input aria-label=Other id=other oninput="out.textContent='TYPED '+this.value">
<button onclick="a.remove();f.remove();other.focus()">Remove</button><button onclick="document.open();document.write(again);document.close()">Rewrite</button><p id=out></p>
<script>document.addEventListener('change',e=>{if(e.target.files)out.textContent='FILE'});
var again="<title>Rewritten</title><input aria-label=Name><input type=file aria-label=Proof onchange=\\"out.textContent='FILE'\\"><input aria-label=Other autofocus id=other oninput=\\"out.textContent='TYPED '+this.value\\"><p id=out></p>";
again+='<script>other.focus()<'+'/script>'</script>"""
# Fields that don't want to be filled in, or are changed by a button after they were read.
TRICKS = b"""<title>Tricks</title><style>input,textarea,select{display:block}</style>
<input aria-label=Hijacked onfocus="other.focus()"><select aria-label=Pick onfocus="other.focus()"><option>a<option>b</select><input type=date aria-label=Day onfocus="other.focus()">
<input aria-label=Selected value=old onselect="this.remove();other.focus()"><input aria-label=Locks onfocus="this.readOnly=true"><input aria-label=Late onbeforeinput="other.focus()">
<div><input aria-label=Freezes onfocus="this.parentNode.inert=true"></div><input aria-label=Fades onfocus="this.style.visibility='hidden'"><input aria-label=Vanishes onfocus="this.type='hidden'">
<input aria-label=Password id=other type=password><div id=box><input aria-label=Name id=a value=old><select aria-label=Team id=s><option>x<option>y</select><button id=b onclick="out.textContent='CLICKED'">Pay</button></div>
<button onclick="box.style.display='none'">Hide</button><button onclick="box.style.display=''">Show</button><button onclick="box.inert=true">Freeze</button><button onclick="box.inert=false">Thaw</button>
<button onclick="d.showModal()">Modal</button><button onclick="b.disabled=true">Disable</button><button onclick="b.disabled=false;b.setAttribute('aria-disabled','true')">Aria</button>
<button onclick="b.remove()">Remove</button><dialog id=d><button onclick="d.close()">Close</button></dialog><div inert><button onclick="out.textContent='CLICKED'">Still</button><x-inert></x-inert><dialog id=inner aria-label=Inner><button onclick="inner.close();out.textContent='Escaped'">Works</button></dialog></div>
<button onclick="inner.showModal()">Inner modal</button><fieldset disabled><a href=#fine>Link</a><button>Fenced</button></fieldset><p id=out></p>
<script>document.querySelector('x-inert').attachShadow({mode:'closed'}).innerHTML='<button>Deep</button>'</script>"""
# Every kind of field, and editors that keep their own text.
EDITABLE = b"""<title>Editable</title><input aria-label=Text value=old><textarea aria-label=Area></textarea><select aria-label=Pick><option value=1>One<option value=2>Two<option disabled>Off<optgroup label=Group disabled><option>Grouped</optgroup><option value=3 disabled>Twin<option value=3>Twin</select><input aria-label=Short maxlength=3>
<input aria-label=Number type=number><input aria-label=Blank type=number><input aria-label=Alerts oninput="alert('typed http://me:hunter2@a.example/'+this.value)"><textarea aria-label=Cut maxlength=300></textarea>
<div contenteditable aria-label=Editor><p>old</p><p>text</p></div><div contenteditable aria-label=Model id=m></div><x-box></x-box><p id=out></p>
<script>const log=[];for(const k of ['beforeinput','input','change'])addEventListener(k,e=>{log.push(k);out.textContent=log.join()},true);
m.addEventListener('beforeinput',e=>{e.preventDefault();m.textContent='['+e.data+']'});Document.prototype.execCommand=()=>false;
const r=document.querySelector('x-box').attachShadow({mode:'closed'});r.innerHTML='<input aria-label=Inside><div contenteditable aria-label="Inside editor">old</div>'</script>"""
RICH = b"""<title>Rich</title><div role=tree><div role=treeitem aria-selected=true tabindex=0 onclick="out.textContent='opened'">Folder</div></div>
<div role=menu><div role=menuitemcheckbox aria-checked=true>Wrap</div><div role=menuitemradio aria-checked=false>Left</div></div><div role=grid><div role=row><div role=gridcell aria-selected=false tabindex=0>Cell</div></div></div>
<button aria-pressed=true>Bold</button><button aria-pressed=mixed>Mixed</button><input aria-label=Needed required><input aria-label=Fixed readonly><div role=tablist><div role=tab aria-selected=false tabindex=0>Second</div></div>
<div contenteditable>words</div><a href=/two>see http://me:hunter2@a.example/x</a><p>http:\\/\\/me:hunter2@a.example</p><p id=out></p>"""
# Tells which of the elements that it took out are still in memory. Needs `gc`.
KEEPS = b"""<title>Keeps</title><button class=x aria-label=Click>1</button><input class=x type=file aria-label=File><select class=x aria-label=Pick><option>a<option>b</select><input class=x type=date aria-label=Day><input aria-label=Other>
<button onclick="drop()">Drop</button><script>const refs=[...document.querySelectorAll('.x')].map(e=>[e.getAttribute('aria-label'),new WeakRef(e)]);
async function drop(){document.querySelectorAll('.x').forEach(e=>e.remove());for(let i=0;i<6;i++){await new Promise(r=>setTimeout(r,50));await gc({type:'major',execution:'async'})}
document.title='kept:'+refs.filter(([,r])=>r.deref()).map(([n])=>n).join()}</script>"""
# File fields that change while a large file is copied for them.
SWITCHES = b"""<title>Switches</title><input type=file aria-label=One id=f><button onclick="setTimeout(()=>f.type='text',15)">Type</button><button onclick="setTimeout(()=>f.remove(),15)">Remove</button>
<input type=file aria-label=Alerts onchange="alert(this.files[0].name)"><a href=/two>Leave</a>"""
# Buttons that a click reaches, and buttons that it doesn't.
COVERS = b"""<title>Covers</title><style>#veil{display:none;position:fixed;inset:0;background:#0008;z-index:9}.veiled #veil{display:block}.hide{position:absolute;opacity:0;pointer-events:none}</style>
<button onclick="hit('Pay')">Pay</button><button style="pointer-events:none" onclick="hit('Ghost')">Ghost</button><button style="pointer-events:none" onclick="hit('Child')"><b style="pointer-events:auto">Child</b></button>
<label><input type=checkbox class=hide aria-label=Tick onchange="hit('Tick')"><span>tick me</span></label><button onclick="hit('Icon')" aria-label=Icon><svg width=20 height=20><rect width=20 height=20 /></svg></button>
<a href="#w" onclick="hit('Wide')"><div>Wide</div></a><a href="#i" onclick="hit('Picture')" aria-label=Picture><img width=60 height=60></a><x-open><span>Slotted</span></x-open><x-shut>Text</x-shut><input type=date aria-label=Day onclick="hit('Day')"><button style="position:relative" onclick="hit('Under')">Under<i style="position:absolute;inset:0"></i></button>
<button onclick="setTimeout(()=>document.body.classList.add('veiled'),50)">Cover</button><div id=veil></div><div style="height:2000px"></div><button onclick="hit('Far')">Far</button><p id=out>none</p>
<script>const hit=n=>{out.textContent='hit '+n};for(const [n,mode] of [['x-open','open'],['x-shut','closed']]){const r=document.querySelector(n).attachShadow({mode});
r.innerHTML='<button><slot></slot></button>';r.querySelector('button').onclick=()=>hit(n)}</script>"""
COVERED_FRAME = b"""<title>Around</title><style>iframe{width:700px;height:400px;margin:20px;border:3px solid;padding:7px}#veil{display:none;position:fixed;inset:0}</style><div style="height:900px"></div>
<iframe src="http://HOST:PORT/covers"></iframe><button onclick="setTimeout(()=>veil.style.display='block',50)">Cover all</button><div id=veil></div>"""
# What is logged, and what of it may be seen.
SECRETS = [
    ('{"url":"http://me:hun\\"ter2@example.com/p3"}', '{"url":"http://example.com/p3"}'),
    ("useronly: http://secret'token@example.com/p4", "useronly: http://example.com/p4"),
    ('{"url":"http://localhost:8080","email":"me@example.com"}', '{"url":"http://localhost:8080","email":"me@example.com"}'),
    ("http://a.example,me@b.example", "http://a.example,me@b.example"),
    ("https://me:p,w@host", "https://host"),
    ('{"url":"http:\\/\\/me:hunter2@host\\/x"}', '{"url":"http:\\/\\/host\\/x"}'),
    ('{"url":"http://me:p\\u0026w@host"}', '{"url":"http://host"}'),
    ("http:\\u002f\\u002fme:pw@host", "http:\\u002f\\u002fhost"),
    ("/login?next=http%3A%2F%2Fme%3Apw%40host%2Fx&by=me@b.c", "/login?next=http%3A%2F%2Fhost%2Fx&by=me@b.c"),
    ('{"url":"http://me:p\\\\w@host/x"}', '{"url":"http://host/x"}'),
    ('{"url":"http://me:p\\tw@host/x"}', '{"url":"http://host/x"}'),
    ('{"url":"http://me:p\\nw@host/x"}', '{"url":"http://host/x"}'),
    ("http://localhost:3000|me@b.c", "http://localhost:3000|me@b.c"),
    ("http://h:80,me@b.c", "http://h:80,me@b.c"),
]
# Stands still, and changes when it's told to: once after a while, in itself or in a frame of another site.
STILL = b"""<title>Still</title><style>body{margin:0;background:#fff}iframe{width:300px;height:100px}</style><p>nothing moves</p><button onclick="setTimeout(()=>p.style.background='red',700)">Later</button><div id=p style="width:9px;height:9px"></div>
<iframe src="http://localhost:PORT/blinks"></iframe>"""
BLINKS = b"""<title>Blinks</title><button onclick="setTimeout(()=>p.style.background='blue',700)">Inside</button><div id=p style="width:9px;height:9px"></div>"""
PAGES = {
    "/red": b"<title>Red</title><style>html{background:#c81e1e}</style><h1>Red</h1>",
    "/still": STILL, "/blinks": BLINKS,
    "/tall": b"<title>Tall</title><textarea aria-label=Tall style='height:3000px'></textarea>", "/covers": COVERS, "/covers-near": COVERED_FRAME.replace(b"HOST", b"127.0.0.1"), "/covers-far": COVERED_FRAME.replace(b"HOST", b"localhost"),
    "/covers-port": COVERED_FRAME.replace(b"HOST:PORT", b"127.0.0.1:SECOND"), "/covers-deep": COVERED_FRAME.replace(b"HOST:PORT/covers", b"127.0.0.1:SECOND/covers-far"),
    "/bulky": b"<title>Bulky</title><a href=/two download='" + b"n" * 5000 + b".txt'>Get</a><script>history.replaceState(0,'','/bulky?'+'q'.repeat(1700000));document.title='x'.repeat(4085)+' http://me:hunter2@host/';console.log(document.title)</script>",
    "/tricks": TRICKS, "/tricks-far": b"<title>Outside</title><iframe style='width:800px;height:600px' src='http://localhost:PORT/tricks'></iframe>", "/editable": EDITABLE, "/rich": RICH, "/keeps": KEEPS, "/switches": SWITCHES,
    "/replaces": REPLACES, "/replaces-inside": b"<title>Outside</title><iframe style='width:800px;height:300px' src=/replaces></iframe>",
    "/replaces-far": b"<title>Outside</title><iframe style='width:800px;height:300px' src='http://localhost:PORT/replaces'></iframe>",
    "/secrets": b"<title>Secrets</title><script>for(const s of " + json.dumps([s for s, _ in SECRETS]).encode() + b")console.log(s)</script>",
    "/bank": BANK, "/banks": BANKS, "/sync": SYNC,
    "/list": LIST, "/many-links": MANY_LINKS, "/many-frames": MANY_FRAMES, "/hops": HOPS, "/end": b"arrived", "/trouble": TROUBLE, "/large": LARGE,
    "/zipper": ZIPPER, "/zippers": b"<title>Zippers</title><iframe src='http://localhost:PORT/zipper'></iframe>",
    "/noisy": NOISY + b"""<p>noise<script>if(who=='page'||who=='frame'){const f=document.createElement('iframe');f.src=who=='page'?'http://localhost:PORT/noisy?frame':'http://127.0.0.1:PORT/noisy?deep';document.body.append(f)}</script>""",
    "/upload": UPLOAD, "/uploads": b"<title>Uploads</title><iframe style='width:600px;height:300px' src='http://localhost:PORT/upload'></iframe>",
    "/editor": EDITOR, "/editors": EDITORS, "/family": FAMILY, "/blanks": BLANKS, "/buttons": BUTTONS,
    "/busy": BUSY, "/look": LOOK, "/looks": LOOK + b"<iframe src='http://localhost:PORT/look'></iframe>",
    "/zips-now": b"<title>Zips now</title><h1>Here</h1><iframe src=/zip></iframe>",
    "/hangs-once": HANGS_ONCE, "/hangs": HANGS, "/card": CARD, "/frames": FRAMES, "/nest": NEST, "/shouts": SHOUTS, "/thief": THIEF, "/loud": LOUD, "/big": BIG,
    "/greets": b"<title>Greets</title><script>alert('hello');document.title='Greeted'</script>",
    "/": PAGE, "/two": b"<title>Two</title><h1>Second</h1>", "/login": b"<title>Sign in</title>", "/spin": SPIN, "/found": b"<title>Found</title>",
    "/fields": FIELDS, "/spa": SPA, "/links": LINKS, "/asks": ASKS, "/slow": b"<title>Slow</title>", "/untitled": b"<p>hi", "/closes": b"<script>close()</script>",
    "/store": b"<title>Store</title><script>document.title=(localStorage.n||'none')+' '+(document.cookie.match(/tmp=\\w+/)||'none');localStorage.n='kept';document.cookie='tmp=session'</script>",
}


# The same pages on another port, which is another origin of the same site.
second = None


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        path = self.path.split("?")[0]
        body = PAGES.get(path)
        if body:
            body = body.replace(b"PORT", str(self.server.server_port).encode()).replace(b"SECOND", str(second.server_port).encode())
        if path == "/never":
            time.sleep(25)
        if path == "/slow":
            time.sleep(2.5)
        if path in ("/r1", "/r2"):
            self.send_response(302)
            self.send_header("location", {"/r1": "/r2", "/r2": "/end"}[path])
            self.end_headers()
            return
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
        if path == "/nothing1":
            body = b'{"error":"not found"}'
        self.send_response(200 if path in PAGES else 404)
        self.send_header("content-type", "application/json" if path == "/nothing1" else "text/html")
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
    def __init__(self, binary, data, **env):
        env = {**os.environ, "ONE_DATA_DIR": data, **env}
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
def sidecar(data, *profiles, **env):
    call = Sidecar(BINARY, data, **env)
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
    assert all_gone(browser), "the browser must stop with its last tab"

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
            assert (rows := call("tabs.list")) == [], ("a tab nobody has the id of must not stay", rows)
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
        # Machines on this network open, and words are searched for.
        for typed, url in (("devbox/", "http://devbox/"), ("and/or", "https://www.bing.com/search?q=and%2For"), ("myhost.internal/login", "http://myhost.internal/login"), ("array.length", "https://www.bing.com/search?q=array.length"), ("notes.docx", "https://www.bing.com/search?q=notes.docx")):
            assert call("navigate", tab=t, url=typed, wait=False)["url"] == url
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
        # Every site keeps its own.
        other = site.replace("127.0.0.1", "localhost")
        both = call("tabs.open", profile="andre", url=site + "two")["tab"]
        assert call("zoom", tab=t, zoom=1.5)["zoom"] == 1.5 and call.state(both)["zoom"] == 1.5
        assert call("navigate", tab=t, url=other)["zoom"] == 1 and shot() == (900, 600)
        assert call("navigate", tab=t, url=site + "fields")["zoom"] == 1.5 and call("back", tab=t)["zoom"] == 1
        assert call("navigate", tab=t, url=site + "fields")["zoom"] == 1.5 and call("zoom", tab=t, zoom=1)["zoom"] == 1
        call("tabs.close", tab=both)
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

        # What turns out to be a download leaves the tab where it was, with a page that works again.
        t = call("tabs.open", profile="ptc", url=site + "hangs-once")["tab"]
        time.sleep(0.5)
        reply = call.refused("navigate", tab=t, url=site + "zip")
        assert "Downloads are turned off" in reply["message"], reply
        now = call.until(t, lambda s: s["title"] == "Works" and not s["loading"])
        assert "a.zip" in now["notice"] and "Report" in str(call("snapshot", tab=t)), now
        call("tabs.close", tab=t)

        # A hung tab closes like any other.
        call("navigate", tab=bad, url=site + "hangs")
        time.sleep(0.5)
        assert timed(call, "tabs.close", tab=bad)[1] < 0.5 and call.state(bad) is None
        print(f"ok: hung, slowest answers for healthy tabs in ms {worst}, reload of a hung page {reload_ms:.0f} ms")


def escapes(site, data):
    """Many hung tabs left at the same moment. Every one must come back with its scripts running. Only runs when named."""
    with sidecar(data, "andre", "ptc") as call:
        tabs = []
        for n in range(ARGS.escapes):
            tabs.append(call("tabs.open", profile=("andre", "ptc")[n % 2], url=site + "two")["tab"])
        ids = {}
        for n, tab in enumerate(tabs):
            call("navigate", tab=tab, url=site + "hangs-once", wait=False)
        deadline = time.time() + 20
        while len(hung := {row["tab"] for row in call("tabs.list") if row.get("unresponsive")}) < len(tabs) and time.time() < deadline:
            time.sleep(0.1)
        begin = time.monotonic()
        # Some go elsewhere, some try the same page again, and some go back.
        ways = (("navigate", {"url": site}, "Claims"), ("reload", {}, "Works"), ("back", {}, "Two"))
        for n, tab in enumerate(tabs):
            method, params, _ = ways[n % 3]
            ids[tab] = call.ask(method, tab=tab, timeout_ms=30000, **params)
        bad, lost_history = [], 0
        for n, tab in enumerate(tabs):
            method, _, title = ways[n % 3]
            reply = call.answer(ids[tab])
            now = reply.get("result", {})
            if now.get("title") != title or now.get("unresponsive") or now.get("loading"):
                bad.append((method, reply))
                continue
            lost_history += method != "back" and not now["can_back"]
            # The first press only works if the page's scripts do.
            if method == "navigate":
                saved = call.raw("click", tab=tab, ref=call.find(tab, "Save"))
                if not saved.get("result", {}).get("title", "").startswith("Saved"):
                    bad.append(("scripts", saved))
        took = time.monotonic() - begin
        print(f"escapes: {len(tabs) - len(bad)}/{len(tabs)} recovered in {took:.1f}s, {len(hung)} were known to hang, {lost_history} needed a new process")
        assert len(hung) == len(tabs) and not bad, bad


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
                assert all_gone([window])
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
        starting(site, data + "/starting")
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


def pasting(site, data):
    """A paste reaches the editor that has the focus, also inside iframes of another site."""
    with sidecar(data, "andre") as call:
        t = call("tabs.open", profile="andre", url=site + "editors", width=900, height=600)["tab"]
        values = lambda: [n.get("value", "") for n in call("snapshot", tab=t)["nodes"] if n["name"] in ("Outside", "Editor", "Plain")]
        refs = lambda name: [n["ref"] for n in call("snapshot", tab=t)["nodes"] if n["name"] == name and "ref" in n]
        editors, plains = refs("Editor"), refs("Plain")
        assert len(editors) == len(plains) == 2, (editors, plains)
        call("click", tab=t, ref=editors[0])
        call("paste", tab=t, text="one\ntwo")
        assert values() == ["", "[one\ntwo]", "", "", ""], values()
        # The first iframe still remembers its editor, but the second one has the focus now.
        call("click", tab=t, ref=editors[1])
        call("paste", tab=t, text="three")
        assert values() == ["", "[one\ntwo]", "", "[three]", ""], values()
        call("press", tab=t, key="Control+a")
        assert call("copy", tab=t) == {"text": "[three]"}
        call("click", tab=t, ref=plains[0])
        call("paste", tab=t, text="four")
        call("click", tab=t, ref=refs("Outside")[0])
        call("paste", tab=t, text="five")
        assert values() == ["five", "[one\ntwo]", "four", "[three]", ""], values()


def family(site, data):
    """A message in one window stops the pages that share its process, however they are related."""
    with sidecar(data, "andre") as call:
        root = call("tabs.open", profile="andre", url=site + "family", dialogs=True)["tab"]

        def child(of, what="Child"):
            old = {row["tab"] for row in call("tabs.list")}
            call("click", tab=of, ref=call.find(of, what))
            deadline = time.time() + 5
            while not (new := [r for r in call("tabs.list") if r["tab"] not in old and r["title"] == "Family" and not r["loading"]]):
                assert time.time() < deadline, call("tabs.list")
                time.sleep(0.02)
            assert new[0]["opener"] == of
            return new[0]["tab"]

        def ask(who, *stopped):
            call("click", tab=who, ref=call.find(who, "Ask"))
            call.until(who, lambda s: "dialog" in s)
            for tab in stopped:
                reply, took = timed(call.refused, "snapshot", tab=tab)
                assert "belongs to this page" in reply["message"] and took < 1, (reply, took)
            time.sleep(2.5)
            assert not any("unresponsive" in row for row in call("tabs.list")), "waiting isn't hanging"
            call("dialog", tab=who, accept=True)
            for tab in stopped:
                assert call.find(tab, "Ask")

        one, two = child(root), child(root)
        grand = child(one)
        ask(grand, root, one, two)
        ask(two, grand, root, one)
        # The window in between closes, and its own child still belongs.
        call("click", tab=one, ref=call.find(one, "Leave"))
        deadline = time.time() + 3
        while call.state(one):
            assert time.time() < deadline
            time.sleep(0.02)
        ask(grand, root, two)
        # One of another site runs on its own, and stops nobody.
        foreign = child(root, "Foreign")
        call("click", tab=foreign, ref=call.find(foreign, "Ask"))
        call.until(foreign, lambda s: "dialog" in s)
        for _ in range(3):
            assert call.find(root, "Ask") and call.find(two, "Ask")
        assert call("navigate", tab=two, url=site + "two")["title"] == "Two"


# Stands between the sidecar and Chrome, and gives the first pictures after each navigation the answers that Chrome gives
# when a page isn't drawn yet. Those can't be had from Chrome on demand.
FAULTY_CHROME = r"""#!/usr/bin/env python3
import itertools, json, os, subprocess, sys, threading
down, up = os.pipe(), os.pipe()
def wire():
    a, b = os.dup2(down[0], 50), os.dup2(up[1], 51)
    os.dup2(a, 3); os.dup2(b, 4)
sidecar_in, sidecar_out = os.dup(3), os.dup(4)
chrome = subprocess.Popen(["CHROME", *sys.argv[1:]], preexec_fn=wire, pass_fds=(3, 4))
os.close(down[0]); os.close(up[1]); os.close(3); os.close(4)
words = itertools.cycle(["Unable to capture screenshot", "Cannot take screenshot with 0 width.", "Target closed", "Inspected target navigated or closed", "Frame was detached", ""])
shots, bad = set(), 0
def messages(fd):
    rest = b""
    while piece := os.read(fd, 1 << 20):
        *whole, rest = (rest + piece).split(b"\0")
        yield from whole
def write(fd, line):
    line += b"\0"
    while line: line = line[os.write(fd, line):]
def forward():
    global bad
    for line in messages(sidecar_in):
        if b'"method":"Page.navigate"' in line: bad = 3
        if b'"method":"Page.captureScreenshot"' in line: shots.add(json.loads(line)["id"])
        write(down[1], line)
    os.close(down[1])
threading.Thread(target=forward, daemon=True).start()
for line in messages(up[0]):
    if line.startswith(b'{"id":') and (id := int(line[6:line.index(b",")])) in shots:
        shots.discard(id)
        if bad:
            bad -= 1
            why = next(words)
            session = json.loads(line).get("sessionId")
            line = json.dumps({"id": id, **({"error": {"code": -32000, "message": why}} if why else {"result": {"data": ""}}), "sessionId": session}, separators=(",", ":")).encode()
            with open(sys.argv[0] + ".log", "a") as log: log.write(why + "\n")
    write(sidecar_out, line)
os._exit(chrome.wait())
"""


def corner(reply):
    """The size of a PNG and the colour of its first pixel, which no filter changes."""
    png, at, packed = base64.b64decode(reply["data"]), 8, b""
    assert png[:8] == b"\x89PNG\r\n\x1a\n" and png[-8:-4] == b"IEND"
    while at < len(png):
        size = struct.unpack(">I", png[at:at + 4])[0]
        packed += png[at + 8:at + 8 + size] if png[at + 4:at + 8] == b"IDAT" else b""
        at += size + 12
    return struct.unpack(">II", png[16:24]), zlib.decompress(packed)[1:4]


def json_trips(site, data, **env):
    """Between a JSON page, which Chrome shows in a viewer of its own, and a page of another site, back and forth, while
    pictures are polled as the shell does. No load may end in an error or keep the picture of the page before it."""
    red, size = b"\xc8\x1e\x1e", {"width": 400, "height": 300, "scale": 2}
    with sidecar(data, "andre", **env) as call:
        far = site.replace("127.0.0.1", "localhost") + "red"
        t = call("tabs.open", profile="andre", url=far)["tab"]
        seen, slowest = call("screenshot", tab=t, **size)["frame"], 0
        for n in range(14):
            is_json = n % 2 == 0
            call("navigate", tab=t, url=site + "nothing1" if is_json else far, wait=False)
            begin, shown_after, last = time.monotonic(), 0, None
            if n % 4 > 1:
                call("screenshot", tab=t, **size)  # An agent looks too, right in the middle.
            while time.monotonic() - begin < 1:
                reply = call("screenshot", tab=t, since=seen, **size)
                if "data" in reply:
                    seen, last = reply["frame"], reply
                    if (corner(reply)[1] != red) == is_json:
                        shown_after = shown_after or time.monotonic() - begin
                time.sleep(0.03)
            assert shown_after, f"load {n} never showed"
            slowest = max(slowest, shown_after)
            for reply in (last, call("screenshot", tab=t, **size)):
                pixels, colour = corner(reply)
                assert pixels == (800, 600) and (colour != red) == is_json, (n, pixels, colour)
            assert not call.state(t).get("error"), call.state(t)
        print(f"ok: 14 loads, the slowest showed after {slowest * 1000:.0f} ms")


def faulty_shots(site, data):
    """The same when Chrome says it can't draw the page yet, in each of its ways."""
    os.makedirs(data, exist_ok=True)
    chrome = os.environ.get("ONE_CHROME_BIN") or next(p for p in ("/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome") if os.path.exists(p))
    faulty = f"{data}/faulty-chrome"
    with open(faulty, "w") as f:
        f.write(FAULTY_CHROME.replace("CHROME", chrome, 1))
    os.chmod(faulty, 0o755)
    json_trips(site, data, ONE_CHROME_BIN=faulty)
    said = open(faulty + ".log").read().split("\n")[:-1]
    assert len(said) == (1 + 14) * 3 and len(set(said)) == 6, said


def starting(site, data):
    """While one profile's browser takes its time to start, the other profiles go on as usual."""
    os.makedirs(data)
    chrome = os.environ.get("ONE_CHROME_BIN") or next(p for p in ("/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome") if os.path.exists(p))
    with open(f"{data}/slow-chrome", "w") as f:
        f.write(f"""#!/bin/sh
case "$*" in *browser-profiles/slow*) sleep 3;; *browser-profiles/broken*) sleep 1; echo '[1:1:0101/1.1:FATAL:a/b.cc:1] Out of luck' >&2; exit 1;; esac
exec '{chrome}' "$@"
""")
    os.chmod(f"{data}/slow-chrome", 0o755)
    with sidecar(data, "andre", "slow", "broken", ONE_CHROME_BIN=f"{data}/slow-chrome") as call:
        t = call("tabs.open", profile="andre", url=site, width=400, height=300)["tab"]
        save = call.find(t, "Save")
        # Two tabs and the cookies of the slow one, which all wait for the same browser.
        slow = [call.ask("tabs.open", profile="slow", url=site + "two"), call.ask("profile.export_cookies_for_seal", profile="slow"), call.ask("tabs.open", profile="slow", url=site)]
        broken = [call.ask("tabs.open", profile="broken", url=site) for _ in range(2)]
        spent, begin = [], time.monotonic()
        while time.monotonic() - begin < 2.7:
            for method, params in (("screenshot", {}), ("click", {"ref": save}), ("snapshot", {}), ("tabs.list", {})):
                spent.append(timed(call, method, **({} if method == "tabs.list" else {"tab": t}), **params)[1])
        assert not set(slow) & set(call.early), "the slow browser can't be there yet"
        assert max(spent) < 0.4, f"a starting browser held others up for {max(spent):.1f}s"
        assert call.answer(slow[0])["result"]["title"] == "Two" and "cookies" in call.answer(slow[1])["result"] and call.answer(slow[2])["result"]["title"] == "Claims"
        assert len([c for c in children(call.p.pid) if "browser-profiles/slow" in cmdline(c)]) == 1
        for id in broken:
            assert call.answer(id)["error"]["message"] == "The browser did not start: Out of luck"
        assert [p["running"] for p in sorted(call("profile.list"), key=lambda p: p["profile"])] == [True, False, True]
        # A sign to stop doesn't wait for one that starts, either.
        call.ask("tabs.open", profile="broken", url=site)
        time.sleep(0.3)
    if sys.platform == "linux":
        # Chrome puts a socket in the temporary folder, and its path has to be short.
        long = f"{data}/{'x' * 120}"
        os.mkdir(long)
        with sidecar(data, "andre", TMPDIR=long) as call:
            message = call.refused("tabs.open", profile="andre", url=site)["message"]
            assert "Socket path too long" in message and "somewhere else" not in message, message
    print(f"ok: starting, slowest answer next to a browser that starts {max(spent) * 1000:.0f} ms")


def blanks(site, data):
    """Tabs that open blank and without an opener stay, and what they were opened for arrives."""
    with sidecar(data, "andre") as call:
        t = call("tabs.open", profile="andre", url=site + "blanks")["tab"]
        assert len(call("tabs.list")) == 1, "the page Chrome starts with is no tab"
        for n, (what, title, how) in enumerate((("Alone", "", {}), ("Empty", "", {"modifiers": "Control"}), ("Empty", "", {"button": "middle"}), ("Slow", "Slow", {"modifiers": "Control"}), ("Slow", "Slow", {"button": "middle"})), 2):
            old = {row["tab"] for row in call("tabs.list")}
            call("click", tab=t, ref=call.find(t, what), **how)
            deadline = time.time() + 6
            while not (new := [r for r in call("tabs.list") if r["tab"] not in old and not r["loading"] and r["title"] == title]):
                assert time.time() < deadline, (what, how, call("tabs.list"))
                time.sleep(0.02)
            assert "data" in call("screenshot", tab=new[0]["tab"])
            assert call("navigate", tab=new[0]["tab"], url=site + "two")["title"] == "Two"
            assert len(call("tabs.list")) == n


def buttons(site, data):
    """Mouse buttons held together."""
    with sidecar(data, "andre") as call:
        t = call("tabs.open", profile="andre", url=site + "buttons", width=600, height=400)["tab"]
        for what, button in (("down", "left"), ("down", "right"), ("up", "right"), ("move", ""), ("up", "left"), ("move", "")):
            call("mouse", tab=t, type=what, x=50 + len(what) * 9, y=60, **({"button": button} if button else {}))
        log = json.loads(call.state(t)["title"])
        assert [row for row in log if row[0] != "move"] == [["down", 0, 1], ["down", 2, 3], ["up", 2, 1], ["up", 0, 0]], log
        assert [row[2] for row in log if row[0] == "move"][-2:] == [1, 0], log

        # A whole click while another button is down leaves that one down.
        call("navigate", tab=t, url=site + "buttons")
        call("mouse", tab=t, type="down", x=50, y=60, button="left")
        call("click", tab=t, x=50, y=60, button="right")
        call("mouse", tab=t, type="up", x=50, y=60, button="left")
        log = json.loads(call.state(t)["title"])
        assert [row for row in log if row[0] != "move"] == [["down", 0, 1], ["down", 2, 3], ["up", 2, 1], ["up", 0, 0]], log


def closing(site, data):
    """A tab with unsaved changes asks before it closes, when someone can answer."""
    with sidecar(data, "andre") as call:
        keep = call("tabs.open", profile="andre", url=site)["tab"]

        def draft(**how):
            t = call("tabs.open", profile="andre", url=site + "asks", **how)["tab"]
            call("click", tab=t, ref=call.find(t, "Draft"))
            call("fill", tab=t, text="unsaved")
            return t

        t = draft(dialogs=True)
        for _ in range(2):
            now, took = timed(call, "tabs.close", tab=t)
            assert now["tab"] == t and now["dialog"]["type"] == "beforeunload" and took < 1, (now, took)
            # Closing again doesn't throw the changes away either.
            assert call("tabs.close", tab=t)["dialog"]["type"] == "beforeunload"
            now = call("dialog", tab=t, accept=False)
            assert now["title"] == "Asks" and "dialog" not in now and not now["loading"], now
            assert next(n["value"] for n in call("snapshot", tab=t)["nodes"] if n["name"] == "Draft") == "unsaved"
        call("tabs.close", tab=t)
        assert call("dialog", tab=t, accept=True) == {"closed": True} and call.state(t) is None

        for how, force in (({"dialogs": True}, {"force": True}), ({}, {})):
            t = draft(**how)
            assert call("tabs.close", tab=t, **force) == {"closed": True} and call.state(t) is None
        # Nothing to ask about, another message on show, and a page that can't ask any more.
        t = call("tabs.open", profile="andre", url=site + "two", dialogs=True)["tab"]
        reply, took = timed(call, "tabs.close", tab=t)
        assert reply == {"closed": True} and took < 1, (reply, took)
        t = call("tabs.open", profile="andre", url=site + "greets", dialogs=True)["tab"]
        assert call("tabs.close", tab=t) == {"closed": True}
        t = call("tabs.open", profile="andre", url=site + "hangs", dialogs=True)["tab"]
        time.sleep(0.5)
        reply, took = timed(call, "tabs.close", tab=t)
        assert reply == {"closed": True} and took < 4, (reply, took)
        assert [row["tab"] for row in call("tabs.list")] == [keep]
        # The last tab still takes its browser with it.
        t = call("tabs.open", profile="andre", url=site + "two", dialogs=True)["tab"]
        call("tabs.close", tab=keep)
        browser = children(call.p.pid)
        assert call("tabs.close", tab=t) == {"closed": True} and len(browser) == 1 and all_gone(browser)


def meanwhile(call, tab, ref, method, /, **params):
    """The slowest answers for the tab of another profile until `method` has its own, and how long that took."""
    id, begin, spent = call.ask(method, **params), time.monotonic(), {}
    while id not in call.early:
        for other, args in (("tabs.list", {}), ("click", {"tab": tab, "ref": ref}), ("snapshot", {"tab": tab}), ("screenshot", {"tab": tab})):
            spent.setdefault(other, []).append(timed(call, other, **args)[1] * 1000)
    return call.answer(id), {m: round(max(v)) for m, v in spent.items()}, (time.monotonic() - begin) * 1000


def stubborn(site, data):
    """A browser and a sign-in window that don't quit when asked are stopped, and hold up no other profile until then."""
    if not HAS_SCREEN or sys.platform != "linux":
        print("skipped: stubborn needs a screen, such as `xvfb-run`")
        return
    with sidecar(data, "andre", "ptc") as call:
        t = call("tabs.open", profile="andre", url=site, width=400, height=300)["tab"]
        save = call.find(t, "Save")
        call("tabs.open", profile="ptc", url=site)
        for method, params, least in (("profile.sign_in", {"url": site}, 2900), ("profile.sign_in_done", {}, 9900)):
            stopped = next(p for p in children(call.p.pid) if "browser-profiles/ptc" in cmdline(p))
            os.kill(stopped, signal.SIGSTOP)
            reply, worst, took = meanwhile(call, t, save, method, profile="ptc", **params)
            assert "result" in reply and least < took < least + 3000, (reply, took)
            assert max(worst.values()) < 400 and all_gone([stopped]), worst
            print(f"ok: stubborn, {method} took {took:.0f} ms, slowest answers for the other profile in ms {worst}")
        assert call("tabs.open", profile="ptc", url=site)["title"] == "Claims"


def beside(site, data):
    """Opening and closing a sign-in window of one profile holds up no other profile."""
    if not HAS_SCREEN:
        print("skipped: beside needs a screen, such as `xvfb-run`")
        return
    with sidecar(data, "andre", "ptc") as call:
        t = call("tabs.open", profile="andre", url=site, width=400, height=300)["tab"]
        save = call.find(t, "Save")
        call("tabs.open", profile="ptc", url=site)

        for _ in range(2):
            reply, worst, took = meanwhile(call, t, save, "profile.sign_in", profile="ptc", url=site + "login")
            assert reply["result"] == {"profile": "ptc", "signing_in": True} and took > 900, (reply, took)
            assert max(worst.values()) < 250, worst
            print(f"ok: beside, sign_in took {took:.0f} ms, slowest answers for the other profile in ms {worst}")
            assert "already" in call.refused("profile.sign_in", profile="ptc", url=site)["message"]
            reply, worst, took = meanwhile(call, t, save, "profile.sign_in_done", profile="ptc")
            assert reply["result"] == {"profile": "ptc", "signing_in": False}, reply
            assert max(worst.values()) < 250, worst
            print(f"ok: beside, sign_in_done took {took:.0f} ms, slowest answers for the other profile in ms {worst}")
            assert call("tabs.open", profile="ptc", url=site)["title"] == "Claims"

        # Sent all at once, they still happen in order.
        ids = [call.ask("profile.sign_in", profile="ptc", url=site), call.ask("tabs.open", profile="ptc", url=site), call.ask("profile.sign_in", profile="ptc", url=site), call.ask("profile.sign_in_done", profile="ptc")]
        assert next(p for p in call("profile.list") if p["profile"] == "ptc")["signing_in"], "a window that is about to open counts"
        opened, tab, again, done = [call.answer(id) for id in ids]
        assert opened["result"]["signing_in"] and "sign-in window" in tab["error"]["message"] and "already" in again["error"]["message"] and not done["result"]["signing_in"], (opened, tab, again, done)
        # The next ones wait for a window that is still closing.
        call("profile.sign_in", profile="ptc", url=site)
        ids = [call.ask("profile.sign_in_done", profile="ptc"), call.ask("tabs.open", profile="ptc", url=site)]
        done, tab = [call.answer(id) for id in ids]
        assert not done["result"]["signing_in"] and tab["result"]["title"] == "Claims", (done, tab)
        # A whole round at once.
        ids = [call.ask("profile.sign_in", profile="ptc", url=site), call.ask("profile.sign_in_done", profile="ptc"), call.ask("tabs.open", profile="ptc", url=site)]
        opened, done, tab = [call.answer(id) for id in ids]
        assert opened["result"]["signing_in"] and not done["result"]["signing_in"] and tab["result"]["title"] == "Claims", (opened, done, tab)
        call.ask("profile.sign_in", profile="ptc", url=site)
        time.sleep(0.3)
        left = descendants(call.p.pid)
    assert all_gone(left), "a window that was opening outlived the sidecar"


def frame_logs(site, data):
    """What iframes of other sites log, throw and fetch shows up in the tab's own console and network."""
    with sidecar(data, "andre") as call:
        for how in range(3):
            t = call("tabs.open", profile="andre", url=site + "noisy?page")["tab"]
            deadline = time.time() + 5
            while True:
                log, net = call("console", tab=t), call("network", tab=t)
                texts = [row["text"] for row in log]
                fetched = {row["url"].split("?")[1]: row.get("status") for row in net if "/data?" in row["url"]}
                if fetched == {"page": 404, "frame": 404, "deep": 404} and sum("oops" in x for x in texts) == 3:
                    break
                assert time.time() < deadline, (log, net)
                time.sleep(0.05)
            for who in ("page", "frame", "deep"):
                assert texts.count(f"log {who}") == 1, log
                assert len([row for row in log if row["level"] == "error" and row["text"].startswith(f"Error: oops {who}")]) == 1, log
                assert len([row for row in net if row["url"].endswith(f"/data?{who}")]) == 1, net
            assert not call.state(t)["loading"] and "error" not in call.state(t)
            time.sleep(0.3)  # the next page comes while the sidecar looks less often


def old_refs(site, data):
    """A ref works on the page it was read from, and on no other, however much alike they are."""
    other, third = site.replace("127.0.0.1", "localhost"), site.replace("127.0.0.1", "other.localhost")
    gone = "That element is gone, take a new snapshot"
    proof, data = data + "/proof.txt", data + "/one"
    os.mkdir(data)
    with open(proof, "w") as f:
        f.write("proof")
    with sidecar(data, "andre") as call:
        t = call("tabs.open", profile="andre", url=site + "bank", width=900, height=700)["tab"]

        def refs():
            return [n["ref"] for n in call("snapshot", tab=t)["nodes"] if n.get("ref") and n["name"] in ("Secret", "Delete account", "Proof")]

        def check(old, where):
            """None of the three refs of an old bank does anything."""
            for method, params in (("fill", {"ref": old[0], "text": "hunter2"}), ("click", {"ref": old[1]}), ("mouse", {"ref": old[1], "type": "down"}), ("scroll", {"ref": old[1]}), ("upload", {"ref": old[2], "files": [proof]})):
                assert call.refused(method, tab=t, **params)["message"] == gone, (where, method)
            shown = json.dumps(call("snapshot", tab=t))
            assert not any(word in shown for word in ("TYPED", "CLICKED", "FILE", "hunter2")), (where, shown)

        same_numbers = 0
        old = refs()
        for where in (other, third, site, site):
            assert call("navigate", tab=t, url=where + "bank")["title"] == "Bank"
            new = refs()
            same_numbers += any(a.split("g")[0] == b.split("g")[0] for a, b in zip(old, new))
            check(old, where)
            old = new
        assert same_numbers, "the pages must be as alike as they were meant to be"
        call("reload", tab=t)
        check(old, "reload")
        old = refs()
        call("navigate", tab=t, url=site + "two")
        call("back", tab=t)
        check(old, "back")
        # Whatever happens before the click counts, even if it was asked for at the same time.
        old = refs()
        go, click = call.ask("navigate", tab=t, url=other + "bank"), call.ask("click", tab=t, ref=old[1])
        call.answer(go)
        reply = call.answer(click)
        assert "error" not in reply or reply["error"]["message"] == gone, reply
        assert "CLICKED" not in json.dumps(call("snapshot", tab=t))
        # The ones of now do work.
        new = refs()
        call("fill", tab=t, ref=new[0], text="mine")
        assert "TYPED mine" in json.dumps(call("snapshot", tab=t))
        call("click", tab=t, ref=new[1])
        assert "CLICKED" in json.dumps(call("snapshot", tab=t))
        call("upload", tab=t, ref=new[2], files=[proof])
        call.until(t, lambda s: "FILE" in json.dumps(call("snapshot", tab=t)))

        call("navigate", tab=t, url=site + "banks")
        outside = call.find(t, "Outside")

        def banks():
            deadline = time.time() + 5
            while len(all := refs()) != 6:
                assert time.time() < deadline, all
                time.sleep(0.05)
            return all[:3], all[3:]

        near, far = banks()
        for what, moved in (("Move near", 0), ("Move far", 1), ("Move home", 1)):
            before = [near, far]
            call("click", tab=t, ref=call.find(t, what))
            deadline = time.time() + 5
            while (now := banks())[moved] == before[moved]:
                assert time.time() < deadline, what
                time.sleep(0.05)
            check(before[moved], what)
            assert now[1 - moved] == before[1 - moved], (what, "the other iframe keeps its refs")
            near, far = now
        call("fill", tab=t, ref=outside, text="still here")
        call("fill", tab=t, ref=far[0], text="far")
        shown = json.dumps(call("snapshot", tab=t))
        assert "still here" in shown and "TYPED far" in shown, shown
        call("navigate", tab=t, url=other + "banks")
        near, far = banks()
        check(before[0], "another page around it")
        print(f"ok: old_refs, {same_numbers} of 4 pages had a control with the same number as on the page before")


def detours(site, data):
    """Whoever leaves a page that hangs in a request gets to the page asked for, or hears that it didn't work."""
    with sidecar(data, "andre") as call:
        for method, params, lands in (("navigate", {"url": site + "found"}, "found"), ("back", {}, "two"), ("forward", {}, "found")):
            t = call("tabs.open", profile="andre", url=site + "two")["tab"]
            if method == "forward":
                # Hangs once one comes back to it.
                call("navigate", tab=t, url=site + "sync")
                call("navigate", tab=t, url=site + "found")
                call("back", tab=t)
            else:
                call("navigate", tab=t, url=site + "sync")
            time.sleep(0.5)
            now, took = timed(call, method, tab=t, **params)
            assert now["tab"] == t and now["url"] == site + lands and not now["loading"] and "unresponsive" not in now, (method, now)
            assert (row := call.state(t))["url"] == site + lands and row["title"] == lands.title(), (method, row)
            assert took < 6, took
            print(f"ok: detours, {method} from a page that hangs in a request landed on /{lands} in {took * 1000:.0f} ms")
        # Not enough time, so it says so rather than call the old page a success.
        call("navigate", tab=t, url=site + "sync")
        time.sleep(0.5)
        reply = call.raw("navigate", tab=t, url=site + "found", timeout_ms=300)
        assert "took too long" in reply.get("error", {}).get("message", "") or reply["result"]["url"] == site + "found", reply
        assert call("navigate", tab=t, url=site + "two")["title"] == "Two"


def ghosts(site, data):
    """A tab that can't open holds up no other profile, and doesn't stay behind."""
    if sys.platform != "linux":
        return
    with sidecar(data, "andre", "ptc") as call:
        good = call("tabs.open", profile="andre", url=site, width=400, height=300)["tab"]
        save = call.find(good, "Save")
        bad = call("tabs.open", profile="ptc", url=site + "two")["tab"]
        browser = next(p for p in children(call.p.pid) if "browser-profiles/ptc" in cmdline(p))
        for whole in (False, True):
            # Without the processes that new pages come from, or without all of it.
            stopped = [browser] if whole else [p for p in descendants(browser) if "--type=renderer" in cmdline(p) or "--type=zygote" in cmdline(p)]
            for p in stopped:
                os.kill(p, signal.SIGSTOP)
            for method, params in (("tabs.open", {"profile": "ptc", "url": site + "found"}), ("navigate", {"tab": bad, "url": site + "found", "timeout_ms": 5000})):
                reply, worst, took = meanwhile(call, good, save, method, **params)
                assert "error" in reply, (whole, method, reply)
                assert max(worst.values()) < 400, (whole, method, worst)
                assert {row["tab"] for row in call("tabs.list")} == {good, bad}, (whole, method, call("tabs.list"))
                print(f"ok: ghosts, {method} refused after {took:.0f} ms next to a stopped {'browser' if whole else 'renderer'}, slowest answers for the other profile in ms {worst}")
            for p in stopped:
                os.kill(p, signal.SIGCONT)
            deadline = time.time() + 1.5
            while time.time() < deadline:
                assert {row["tab"] for row in call("tabs.list")} == {good, bad}, call("tabs.list")
                time.sleep(0.1)
            assert call("navigate", tab=bad, url=site + "two")["title"] == "Two"
        call("tabs.close", tab=bad)
        assert all_gone([browser]), "a tab that nobody sees keeps the browser running"
        assert call("tabs.open", profile="ptc", url=site)["title"] == "Claims"


def replaced(site, data):
    """An element that its page took out gets no text and no file, and neither does the one with the focus."""
    gone = "That element is gone, take a new snapshot"
    proof, data = data + "/proof.txt", data + "/one"
    os.mkdir(data)
    with open(proof, "w") as f:
        f.write("proof")
    with sidecar(data, "andre") as call:
        for page in ("replaces", "replaces-inside", "replaces-far"):
            for how in ("Remove", "Rewrite"):
                t = call("tabs.open", profile="andre", url=site + page, width=900, height=600)["tab"]
                call.until(t, lambda s: not s["loading"])
                name, file = call.find(t, "Name"), call.find(t, "Proof")
                call("click", tab=t, ref=call.find(t, how))
                for method, params in (("fill", {"ref": name, "text": "hunter2"}), ("fill", {"ref": name, "text": ""}), ("upload", {"ref": file, "files": [proof]})):
                    assert call.refused(method, tab=t, **params)["message"] == gone, (page, how, method)
                shown = json.dumps(call("snapshot", tab=t))
                assert not any(word in shown for word in ("TYPED", "FILE", "hunter2")), (page, how, shown)
                assert not os.path.exists(f"{data}/browser-profiles/andre/uploads/{t}"), (page, how, "a file was copied for nobody")
                # The other field does have the focus, and what is there now works.
                call("fill", tab=t, text="mine")
                assert "TYPED mine" in json.dumps(call("snapshot", tab=t)), (page, how)
                if how == "Rewrite":
                    call("fill", tab=t, ref=call.find(t, "Name"), text="new")
                    call("upload", tab=t, ref=call.find(t, "Proof"), files=[proof])
                    call.until(t, lambda s: "FILE" in json.dumps(call("snapshot", tab=t)))
                call("tabs.close", tab=t)
        # One that goes as soon as it gets the focus.
        t = call("tabs.open", profile="andre", url=site + "replaces")["tab"]
        assert call.refused("fill", tab=t, ref=call.find(t, "Leaves"), text="hunter2")["message"] == gone
        assert "TYPED" not in json.dumps(call("snapshot", tab=t))
    print("ok: replaced, remove() and document.open() refused for fill and upload in the page and both kinds of iframe")


def secrets(site, data):
    """What a page logs is shown without passwords, and otherwise as it was."""
    with sidecar(data, "andre") as call:
        t = call("tabs.open", profile="andre", url=site + "secrets")["tab"]
        seen = [row["text"] for row in call("console", tab=t)][:len(SECRETS)]
        assert seen == [shown for _, shown in SECRETS], seen
        print("ok: secrets, " + " | ".join(seen))


def full_disk(site, data):
    """A tab that uploads all day keeps only its last 800 MB of copies."""
    big, data = data + "/big", data + "/one"
    os.mkdir(data)
    with open(big, "wb") as f:
        f.truncate(100 << 20)
    with sidecar(data, "andre") as call:
        t = call("tabs.open", profile="andre", url=site + "bank")["tab"]
        ref = call.find(t, "Proof")
        for _ in range(10):
            call("upload", tab=t, ref=ref, files=[big])
        kept = sorted(map(int, os.listdir(f"{data}/browser-profiles/andre/uploads/{t}")))
        assert kept == list(range(3, 11)), kept
        print(f"ok: full_disk, uploads {kept} of 10 are kept")


def racing(site, data):
    """Swapping a file or its folder for a private one at the last moment gets a page nothing."""
    base = data + "/files"
    home, data = base + "/home", data + "/one"
    for name in (home + "/.config/chrome", home + "/snap/chromium/Default", home + "/code/app", base + "/drop", data):
        os.makedirs(name)
    for path, text in ((home + "/.config/chrome/Cookies", "STOLEN"), (home + "/snap/chromium/Default/Cookies", "STOLEN"), (home + "/code/app/.env", "STOLEN"), (base + "/drop/Cookies", "harmless"), (base + "/my report (1).txt", "report")):
        with open(path, "w") as f:
            f.write(text)
    with sidecar(data, "andre", HOME=home) as call:
        t = call("tabs.open", profile="andre", url=site + "upload", width=900, height=600)["tab"]
        ref = call.find(t, "One")
        for path in (home + "/snap/chromium/Default/Cookies", home + "/code/app/.env", home + "/.config/chrome/Cookies"):
            assert "is private" in call.refused("upload", tab=t, ref=ref, files=[path])["message"]
        out = lambda: next((n["name"] for n in call("snapshot", tab=t)["nodes"] if n["name"].startswith("got ")), "")
        call("upload", tab=t, ref=ref, files=[base + "/my report (1).txt"])
        call.until(t, lambda s: out() == "got my report (1).txt=report")
        copies = f"{data}/browser-profiles/andre/uploads"
        assert os.stat(copies).st_mode & 0o777 == 0o700

        # One name goes back and forth between the harmless file or folder and the private one.
        os.symlink(base + "/drop", base + "/folder")
        os.symlink(base + "/drop/Cookies", base + "/file")
        os.mkdir(base + "/real")
        with open(base + "/real/Cookies", "w") as f:
            f.write("harmless")
        stop = threading.Event()

        def swap():
            while not stop.is_set():
                for folder, file in ((home + "/.config/chrome", home + "/.config/chrome/Cookies"), (base + "/drop", base + "/drop/Cookies")):
                    for to, name in ((folder, "folder"), (file, "file")):
                        os.symlink(to, base + "/next")
                        os.replace(base + "/next", f"{base}/{name}")
                # A folder that really is one until it's checked.
                os.rename(base + "/real", base + "/aside")
                os.symlink(home + "/.config/chrome", base + "/real")
                os.unlink(base + "/real")
                os.rename(base + "/aside", base + "/real")

        thread = threading.Thread(target=swap)
        thread.start()
        taken = refused = 0
        try:
            for n in range(150):
                reply = call.raw("upload", tab=t, ref=ref, files=[f"{base}/{('folder/Cookies', 'file', 'real/Cookies')[n % 3]}"])
                taken += "result" in reply
                refused += "error" in reply
                if "result" in reply:
                    assert "STOLEN" not in out()
        finally:
            stop.set()
            thread.join()
        for folder, _, names in os.walk(copies):
            for name in names:
                assert open(f"{folder}/{name}").read() != "STOLEN", folder
        assert taken and refused, (taken, refused)
        call("tabs.open", profile="andre", url=site)
        call("tabs.close", tab=t)
        call("tabs.list")
        assert os.listdir(copies) == [], "the copies go with their tab"

        # The most there may be, and what that costs the others.
        t = call("tabs.open", profile="andre", url=site + "bank")["tab"]
        with open(base + "/most", "wb") as f:
            f.truncate(100 << 20)
        with open(base + "/more", "wb") as f:
            f.truncate((100 << 20) + 1)
        ref = call.find(t, "Proof")
        _, took = timed(call, "upload", tab=t, ref=ref, files=[base + "/most"])
        assert "too much" in call.refused("upload", tab=t, ref=ref, files=[base + "/more"])["message"]
        assert took < 2, took
    assert not os.path.exists(copies), "nothing stays after the sidecar"
    print(f"ok: racing, {taken} uploads taken and {refused} refused while names were swapped, none got the private file; 100 MB copied in {took * 1000:.0f} ms")


def cut_ids(site, data):
    """A request cut off in the middle of its id is refused without one, and passwords with quotes stay out of sight."""
    with sidecar(data, "andre") as call:
        def write(data):
            call.p.stdin.write(data)
            call.p.stdin.flush()

        limit = 8 << 20
        head = b'{"method":"x","params":"'
        # It's refused as soon as one byte too many is here, which is the second digit of the number.
        start = head + b"x" * (limit + 1 - len(head) - len('","id":12')) + b'","id":12'
        assert len(start) == limit + 1
        write(start)
        ids = [json.loads(call.p.stdout.readline())["id"]]
        write(b'3456}\n')
        write(b'{"id":777,"method":"x","params":"' + b"x" * limit + b'"}\n')
        ids.append(json.loads(call.p.stdout.readline())["id"])
        assert ids == [None, 777] and call("tabs.list") == [], ids
        for quote in ("'", '"'):
            url = site.replace("//", f"//me:hun{quote}ter2@") + "slow"
            t = call("tabs.open", profile="andre", url=url, wait=False)["tab"]
            shown = json.dumps([call.state(t), call("console", tab=t), call("network", tab=t)])
            assert "ter2" not in shown and "hun" not in shown and "/slow" in shown, shown
        print(f"ok: cut_ids, refused with ids {ids}")


def uploads(site, data):
    """Files are chosen in a file field like a person would, and private ones can't be."""
    folder = data + "/files"
    data += "/one"
    os.mkdir(folder)
    os.mkdir(data)
    files = {}
    for name, text in (("a.txt", "first"), ('b "two" \u00fc.txt', "second"), ("secret.txt", "x")):
        files[name] = f"{folder}/{name}"
        with open(files[name], "w") as f:
            f.write(text)
    a, b, secret = files.values()
    os.chmod(secret, 0)
    os.mkfifo(f"{folder}/pipe")
    os.symlink(a, f"{folder}/link")
    os.symlink("/etc/hostname", f"{folder}/etc")
    # A home folder with somebody's Chrome in it.
    home = folder + "/home"
    for name in (".config/google-chrome/Default", ".aws", "Downloads"):
        os.makedirs(f"{home}/{name}")
    chrome, aws, fine = f"{home}/.config/google-chrome/Default/Cookies", f"{home}/.aws/credentials", f"{home}/Downloads/fine.txt"
    for path in (chrome, aws, fine):
        with open(path, "w") as f:
            f.write("mine")
    os.link(chrome, f"{folder}/hard")
    os.symlink(f"{data}/browser-profiles/andre", f"{folder}/profile")
    with sidecar(data, "andre", HOME=home) as call:
        with open(f"{data}/browser-profiles/andre/Cookies", "w") as f:
            f.write("sign-ins")
        for page in ("upload", "uploads"):
            t = call("tabs.open", profile="andre", url=site + page, width=900, height=600)["tab"]
            nodes = call("snapshot", tab=t)["nodes"]
            ref = lambda name: next(n["ref"] for n in nodes if "ref" in n and name in n["name"])

            def got(text):
                deadline = time.time() + 3
                while text not in (seen := [n["name"] for n in call("snapshot", tab=t)["nodes"]]):
                    assert time.time() < deadline, (text, seen)
                    time.sleep(0.05)

            assert call("upload", profile="andre", tab=t, ref=ref("One"), files=[a])["tab"] == t
            got("got a.txt=first")
            call("upload", tab=t, ref=ref("Many"), files=[a, b])
            got('got a.txt=first b "two" \u00fc.txt=second')
            call("upload", tab=t, ref=ref("One"), files=[fine])
            got("got fine.txt=mine")
            # A button that opens the system's file window says where the file goes instead.
            call("click", tab=t, ref=ref("Choose file"))
            asks = call.until(t, lambda s: "asks for a file" in s.get("notice", ""))["notice"]
            assert "notice" not in call("upload", tab=t, ref=asks.split("ref ")[1].rstrip("."), files=[folder + "/link"])
            got("got a.txt=first")
            for name, paths, says in (
                ("One", [a, b], "only one file"), ("Off", [a], "can't be changed"), ("Words", [a], "doesn't take files"), ("One", [], "a list"), ("One", ["a.txt"], "full path"),
                ("One", [folder + "/none"], "no file"), ("One", [folder], "isn't a file"), ("One", [folder + "/pipe"], "isn't a file"), ("One", [secret], "can't be read"),
                ("Fenced", [a], "can't be changed"), ("One", ["/etc/hostname"], "is private"), ("One", [folder + "/etc"], "is private"), ("One", [folder + "/../files/a.txt"], "can't have .."),
                ("One", [chrome], "is private"), ("One", [aws], "is private"), ("One", [folder + "/hard"], "hard link"),
                ("One", [folder + "/profile/Cookies"], "is private"), ("One", [f"{data}/browser-profiles/andre/Cookies"], "is private"),
            ):
                if paths == [secret] and os.geteuid() == 0:
                    continue
                reply, took = timed(call.refused, "upload", tab=t, ref=ref(name), files=paths)
                assert says in reply["message"] and took < 0.5, (reply, took)


def reads(site, data):
    """A snapshot reads like the page does, and says what state its controls are in."""
    with sidecar(data, "andre") as call:
        nodes = call("snapshot", tab=call("tabs.open", profile="andre", url=site + "list")["tab"])["nodes"]
        names = [n["name"].strip() for n in nodes]
        assert names[:8] == [x for i in range(1, 5) for x in (f"Item {i}", "Delete")], names
        assert "hello" not in names and names.count("Go there") == 1 and "there" not in names, names
        seen = {n["name"]: n for n in nodes}
        assert seen["On"]["checked"] is True and seen["Off"]["disabled"] is True and seen["Menu"]["expanded"] is False, nodes
        assert seen["Go there"]["url"] == site + "two" and "disabled" not in seen["Menu"] and seen["Note"]["value"] == "hello", nodes
        shot = call("snapshot", tab=call("tabs.open", profile="andre", url=site + "many-links")["tab"])
        assert len(shot["nodes"]) == 500 and not shot["truncated"], len(shot["nodes"])
        assert call("snapshot", tab=call("tabs.open", profile="andre", url=site + "many-frames")["tab"])["truncated"]
        # A password in the address goes no further.
        t = call("tabs.open", profile="andre", url=site.replace("//", "//me:hunter2@") + "untitled")["tab"]
        call("navigate", tab=t, url=site.replace("//", "//me:hunter2@") + "trouble")
        assert "hunter2" not in json.dumps([call(what, **{"tab": t} if what != "tabs.list" else {}) for what in ("tabs.list", "snapshot", "console", "network")])


def logs(site, data):
    """Redirects, thrown text, what Chrome itself reports, and downloads in an iframe of another site."""
    with sidecar(data, "andre") as call:
        t = call("tabs.open", profile="andre", url=site + "hops")["tab"]
        call.until(t, lambda s: s["title"] == "arrived")
        hops = [(r["url"].removeprefix(site), r.get("status")) for r in call("network", tab=t) if not r["url"].endswith(("hops", "ico"))]
        assert hops == [("r1", 302), ("r2", 302), ("end", 200)], hops
        t = call("tabs.open", profile="andre", url=site + "trouble")["tab"]
        time.sleep(0.5)
        log = call("console", tab=t)
        texts = [row["text"] for row in log]
        assert '{a: 1, b: "x"} [1, 2] Map(1) {k => 1} undefined' in texts, texts
        assert "Uncaught thrown text" in texts and "Uncaught (in promise) rejected text" in texts, texts
        assert any("CORS policy" in x for x in texts) and any("Content Security Policy" in x for x in texts), texts
        blocked = [r for r in call("network", tab=t) if r["url"].endswith("icon.png")]
        assert blocked and blocked[0]["error"] == "csp", blocked
        # A download in an iframe is worth a notice, but the page is there.
        tab = call("tabs.open", profile="andre", url=site + "zips-now")
        assert tab["title"] == "Zips now" and "a.zip" in call.until(tab["tab"], lambda s: "notice" in s)["notice"], tab
        tab = call("navigate", tab=tab["tab"], url=site + "zips-now?again")
        assert tab["title"] == "Zips now" and tab["url"].endswith("?again"), tab
        t = call("tabs.open", profile="andre", url=site + "zippers")["tab"]
        assert "a.zip" in call.until(t, lambda s: "notice" in s)["notice"]


def dark(site, data):
    """Every page hears that the person prefers a dark look: tabs, popups, iframes, and a page put in a hung one's place."""
    with sidecar(data, "andre") as call:
        looks = lambda t: [n["name"] for n in call("snapshot", tab=t)["nodes"] if n["name"].startswith(("looks", "changed"))]
        first = call("tabs.open", profile="andre", url=site + "looks", width=400, height=300)["tab"]
        call.until(first, lambda s: not s["loading"])
        assert looks(first) == ["looks true"] * 2, looks(first)
        for name in ("Popup", "Tab"):
            known = {row["tab"] for row in call("tabs.list")}
            call("click", tab=first, ref=call.find(first, name))
            deadline = time.time() + 5
            while not (new := {row["tab"] for row in call("tabs.list")} - known):
                assert time.time() < deadline, f"{name} opened nothing"
                time.sleep(0.05)
            new = new.pop()
            call.until(new, lambda s: s["title"] == "Look" and not s["loading"])
            assert looks(new) == ["looks true"], (name, looks(new))
        # Another site, and so another process.
        call("navigate", tab=first, url=site.replace("127.0.0.1", "localhost") + "look")
        assert looks(first) == ["looks true"], looks(first)
        call("reload", tab=first)
        assert looks(first) == ["looks true"], looks(first)
    if sys.platform != "linux":
        return
    with sidecar(data) as call:
        t = call("tabs.open", profile="andre", url=site + "look")["tab"]
        for pid in descendants(call.p.pid):
            if "--type=renderer" in cmdline(pid):
                os.kill(pid, signal.SIGSTOP)
        now = call("navigate", tab=t, url=site + "look")
        assert not now["can_back"], ("the tab must have got a new page", now)
        assert looks(t) == ["looks true"], looks(t)


def oversized(site, data):
    """A request that is too long is refused at once, and holds up nobody."""
    with sidecar(data, "andre", "ptc") as call:
        t = call("tabs.open", profile="ptc", url=site, width=400, height=300)["tab"]
        call("tabs.open", profile="andre", url=site)
        before = resident(call.p.pid)
        call.n += 1
        long = call.n
        line = b'{"jsonrpc":"2.0","id":%d,"method":"fill","params":{"tab":"x","text":"%s"}}\n' % (long, b"x" * 34_000_000)
        begin = time.monotonic()
        sender = threading.Thread(target=lambda: (call.p.stdin.write(line), call.p.stdin.flush()))
        sender.start()
        reply = call.answer(long)
        refused = time.monotonic() - begin
        assert reply["error"]["message"] == "That request is too long", reply
        sender.join(20)
        sent = time.monotonic() - begin
        # The first one is right behind it. A snapshot goes to the page and back, and doesn't wait for a frame like a picture.
        spent = [timed(call, "snapshot", tab=t)[1] for _ in range(20)]
        assert max(spent) < 0.05 and sent < 1, (spent, sent)
        grown = resident(call.p.pid) - before
        assert grown < 40, f"{grown} MB more"
        print(f"ok: oversized, 34 MB refused after {refused * 1000:.0f} ms and gone after {sent * 1000:.0f} ms, a snapshot of the other profile right behind it at most {max(spent) * 1000:.0f} ms, {grown:.0f} MB more")


def resident(pid):
    """Memory in MB."""
    return int(next(line for line in open(f"/proc/{pid}/status") if line.startswith("VmRSS")).split()[1]) / 1024


def leaving(site, data):
    """A snapshot that nobody waits for any more takes up no memory."""
    if sys.platform != "linux":
        return
    with sidecar(data, "andre") as call:
        call("tabs.open", profile="andre", url=site)
        sizes = []
        for i in range(30):
            t = call("tabs.open", profile="andre", url=site + "large", width=300, height=200)["tab"]
            shot = call.ask("snapshot", tab=t)
            time.sleep(0.02 * (i % 15))
            call("tabs.close", tab=t)
            call.answer(shot)
            sizes.append(resident(call.p.pid))
        assert max(sizes[10:]) < 80, sizes
        print(f"ok: leaving, 30 large tabs closed during a snapshot, memory {sizes[0]:.0f} MB after the first, {sizes[-1]:.0f} MB after the last, {max(sizes):.0f} MB at most")


def stalled(site, data):
    """Nobody waits for a browser that stopped reading, nor for a caller that did."""
    if sys.platform != "linux":
        return
    text = "x" * 100_000
    main_of = lambda call, name: next(p for p in children(call.p.pid) if f"browser-profiles/{name}" in cmdline(p))
    for wait in (False, True):
        call = Sidecar(BINARY, data)
        for name in ("andre", "ptc"):
            call("profile.create", profile=name)
        bad = call("tabs.open", profile="andre", url=site + "fields")["tab"]
        good = call("tabs.open", profile="ptc", url=site)["tab"]
        call("click", tab=bad, ref=call.find(bad, "Notes"))
        os.kill(main_of(call, "andre"), signal.SIGSTOP)
        fill = call.ask("fill", tab=bad, text=text, wait=wait)
        spent = []
        until = time.monotonic() + (2.5 if wait else 0.5)
        while time.monotonic() < until:
            spent.append(timed(call, "screenshot", tab=good)[1])
        assert max(spent) < 0.1, max(spent)
        if not wait:
            # Once it runs again, it gets all of it.
            os.kill(main_of(call, "andre"), signal.SIGCONT)
            call.answer(fill)
            deadline = time.time() + 5
            while not any(n["name"] == "Notes" and len(n.get("value", "")) > 4000 for n in call("snapshot", tab=bad)["nodes"]):
                assert time.time() < deadline, "the text never arrived"
                time.sleep(0.1)
            os.kill(main_of(call, "andre"), signal.SIGSTOP)
            call.ask("fill", tab=bad, text=text, wait=False)
            time.sleep(0.1)
        left = descendants(call.p.pid)
        begin = time.monotonic()
        call.p.terminate()
        assert call.p.wait(10) == 0
        took = time.monotonic() - begin
        assert took < 1 and all_gone(left), took
        print(f"ok: stalled, 100 KB to a stopped browser (wait={wait}): other profile at most {max(spent) * 1000:.0f} ms, SIGTERM {took * 1000:.0f} ms")

    call = Sidecar(BINARY, data)
    t = call("tabs.open", profile="ptc", url=site + "many-links")["tab"]
    ids = [call.ask("snapshot", tab=t) for _ in range(20)]
    time.sleep(1.5)
    assert all("result" in call.answer(id) for id in ids), "a slow reader still gets every reply whole"
    for _ in range(20):
        call.ask("snapshot", tab=t)
    time.sleep(1)
    left = descendants(call.p.pid)
    begin = time.monotonic()
    call.p.terminate()
    assert call.p.wait(10) == 0
    took = time.monotonic() - begin
    assert took < 1 and all_gone(left), took
    print(f"ok: stalled, SIGTERM while nobody reads the replies {took * 1000:.0f} ms")


def zooms(site, data):
    """A site's zoom outlives its last tab, the sidecar and a kill."""
    other = site.replace("127.0.0.1", "localhost")
    with sidecar(data, "andre", "ptc") as call:
        t = call("tabs.open", profile="andre", url=site, width=600, height=400)["tab"]
        assert call("zoom", tab=t, zoom=1.5)["zoom"] == 1.5
        browser = children(call.p.pid)
        call("tabs.close", tab=t)
        assert all_gone(browser)
        t = call("tabs.open", profile="andre", url=site + "two", width=600, height=400)["tab"]
        assert call.state(t)["zoom"] == 1.5, "the zoom must outlive the last tab"
        assert call("navigate", tab=t, url=other)["zoom"] == 1
        assert "notice" not in call("zoom", tab=t, zoom=0.5)
        call.p.kill()
        call.p.wait(5)
    with sidecar(data) as call:
        t = call("tabs.open", profile="andre", url=site, width=600, height=400)["tab"]
        assert call.state(t)["zoom"] == 1.5, "the zoom must outlive the sidecar"
        assert call("navigate", tab=t, url=other)["zoom"] == 0.5
        assert call("zoom", tab=t, zoom=1)["zoom"] == 1
        assert call("tabs.open", profile="ptc", url=site)["zoom"] == 1, "profiles must not share"
    with sidecar(data) as call:
        assert call("tabs.open", profile="andre", url=other)["zoom"] == 1, "back to normal is kept too"
        assert call("tabs.open", profile="andre", url=site)["zoom"] == 1.5


def tricks(site, data):
    """Text goes into the field it's meant for or nowhere, and nothing happens to what a person couldn't use."""
    with sidecar(data, "andre") as call:
        for page in ("tricks", "tricks-far"):
            t = call("tabs.open", profile="andre", url=site + page, width=900, height=700)["tab"]
            call.until(t, lambda s: not s["loading"])
            refs = {n["name"]: n["ref"] for n in call("snapshot", tab=t)["nodes"] if "ref" in n}
            press = lambda name: call("click", tab=t, ref=refs[name])

            def refused(says, method, name, **params):
                message = call.refused(method, tab=t, ref=refs[name], **params)["message"]
                assert says in message, (page, name, message)
                nodes = {n["name"]: n for n in call("snapshot", tab=t)["nodes"]}
                assert "value" not in nodes.get("Password", {}) and "hunter2" not in json.dumps(nodes) and "CLICKED" not in nodes, (page, name, nodes)
                return nodes

            for name, text in (("Hijacked", "hunter2"), ("Hijacked", ""), ("Pick", "b"), ("Day", "2026-12-25"), ("Late", "hunter2")):
                nodes = refused("can't get the focus", "fill", name, text=text)
            assert nodes["Pick"]["value"] == "a", nodes["Pick"]
            refused("can't be changed", "fill", "Locks", text="hunter2")
            for name, says in (("Freezes", "can't get the focus"), ("Fades", "isn't visible"), ("Vanishes", "not a field")):
                refused(says, "fill", name, text="hunter2")
            # The page hears of the selection only after the text is in, and then takes the field out. No other field gets any.
            call("fill", tab=t, ref=refs["Selected"], text="hunter2")
            deadline = time.time() + 5
            while "Selected" in (nodes := {n["name"]: n for n in call("snapshot", tab=t)["nodes"]}):
                assert time.time() < deadline, nodes
                time.sleep(0.02)
            assert "value" not in nodes["Password"] and "hunter2" not in json.dumps(nodes), nodes
            for how, says, back in (("Hide", "isn't visible", "Show"), ("Freeze", "can't get the focus", "Thaw"), ("Modal", "can't get the focus", "")):
                press(how)
                for name, text in (("Name", "hunter2"), ("Name", ""), ("Team", "y")):
                    refused(says, "fill", name, text=text)
                if how == "Hide":
                    refused(says, "click", "Pay")
                if how == "Freeze":
                    refused("is inert", "click", "Pay")
                if back:
                    press(back)
            call("press", tab=t, key="Escape")
            nodes = {n["name"]: n for n in call("snapshot", tab=t)["nodes"]}
            assert nodes["Name"]["value"] == "old" and nodes["Team"]["value"] == "x", nodes
            refused("is disabled", "click", "Fenced")
            # A modal dialog works even inside something inert.
            press("Inner modal")
            call("click", tab=t, ref=call.find(t, "Works"))
            assert any(n["name"] == "Escaped" for n in call("snapshot", tab=t)["nodes"])
            press("Link")
            for how in ("Disable", "Aria"):
                press(how)
                refused("is disabled", "click", "Pay")
            press("Remove")
            for method in ("click", "scroll"):
                refused("That element is gone, take a new snapshot", method, "Pay")
            call("tabs.close", tab=t)
    print("ok: tricks, focus()/hidden/inert/modal/readonly/disabled/removed/changed on focus all refused, in the page and in an iframe of another site")


def covers(site, data):
    """A click on a ref reaches that element or is refused."""
    with sidecar(data, "andre") as call:
        t = call("tabs.open", profile="andre", url=site + "tall", width=900, height=700)["tab"]
        assert "out of view" in call.refused("click", tab=t, ref=call.find(t, "Tall"))["message"]
        for page in ("covers", "covers-near", "covers-far", "covers-port", "covers-deep"):
            t = call("tabs.open", profile="andre", url=site + page, width=900, height=700)["tab"]
            call.until(t, lambda s: not s["loading"])
            refs = {n["name"]: n["ref"] for n in call("snapshot", tab=t)["nodes"] if "ref" in n}
            out = lambda: next(n["name"] for n in call("snapshot", tab=t)["nodes"] if n["name"].startswith("hit ") or n["name"] == "none")
            # Chrome may drop the first click in an iframe of another site right after scrolling to it.
            call("scroll", tab=t, ref=refs["Pay"])
            time.sleep(0.3)
            message = call.refused("click", tab=t, ref=refs["Ghost"])["message"]
            assert "ignores the mouse" in message and out() == "none", (page, message, out())
            print(f"ok: covers, {page}, pointer-events none: {message!r}")
            for name, said in (("Pay", "Pay"), ("Child", "Child"), ("Tick", "Tick"), ("Icon", "Icon"), ("Wide", "Wide"), ("Picture", "Picture"), ("Slotted", "x-open"), ("Text", "x-shut"), ("Day", "Day"), ("Under", "Under"), ("Far", "Far")):
                call("click", tab=t, ref=refs[name])
                assert out() == "hit " + said, (page, name, out())
            for how in (["Cover"] if page == "covers" else ["Cover all", "Cover"]):
                call("click", tab=t, ref=refs[how])
                time.sleep(0.2)
                message = call.refused("click", tab=t, ref=refs["Pay"])["message"]
                assert "covers that element" in message and out() == "hit Far", (page, how, message, out())
                print(f"ok: covers, {page}, {how}: {message!r}")
                if how == "Cover all":
                    call("navigate", tab=t, url=site + page)
                    call.until(t, lambda s: not s["loading"])
                    refs = {n["name"]: n["ref"] for n in call("snapshot", tab=t)["nodes"] if "ref" in n}
                    call("scroll", tab=t, ref=refs["Far"])
                    time.sleep(0.3)
                    call("click", tab=t, ref=refs["Far"])
            call("tabs.close", tab=t)


def bulky(site, data):
    """A page's long address, title and download name stay short in the list of tabs, and show no password."""
    with sidecar(data, "andre") as call:
        t = call("tabs.open", profile="andre", url=site + "bulky")["tab"]
        row = call.until(t, lambda s: not s["loading"] and "bulky?q" in s["url"] and s["title"].startswith("xxx"))
        assert len(row["url"]) <= 4097 and "me:" not in row["title"], row
        assert "me:" not in json.dumps(call("console", tab=t))
        call("click", tab=t, ref=call.find(t, "Get"))
        row = call.until(t, lambda s: "Downloads" in s.get("notice", ""))
        assert len(row["notice"]) < 300 and len(json.dumps(call("tabs.list"))) < 20000, row
        print(f"ok: bulky, address of {len(row['url'])}, notice of {len(row['notice'])} characters")


def editable(site, data):
    """Every kind of field takes text, whatever the page did to `execCommand`."""
    with sidecar(data, "andre") as call:
        t = call("tabs.open", profile="andre", url=site + "editable", width=900, height=700, dialogs=True)["tab"]
        nodes = lambda: {n["name"]: n for n in call("snapshot", tab=t)["nodes"]}
        for name, text, shown in (
            ("Text", "new \u4f60", "new \u4f60"), ("Text", "", None), ("Area", "one\ntwo", "one\ntwo"), ("Area", "x", "x"), ("Pick", "Two", "Two"), ("Short", "abcdef", "abc"), ("Number", "12.5", "12.5"),
            ("Editor", "one\ntwo", "one\n\ntwo"), ("Editor", "", None), ("Editor", "again", "again"), ("Model", "whole", "[whole]"), ("Inside", "deep", "deep"), ("Inside editor", "deeper", "deeper"),
        ):
            call("fill", tab=t, ref=call.find(t, name), text=text)
            now = (nodes()[name].get("value") or "").strip("\n")
            assert now == (shown or ""), (name, text, now)
        for name, text, shown in (("Number", "abc", "12.5"), ("Number", "1e", "12.5"), ("Number", "12abc", "12.5"), ("Number", "1e999", "12.5"), ("Blank", "12abc", None), ("Blank", "abc", None), ("Blank", "1e", None)):
            assert "doesn't take" in call.refused("fill", tab=t, ref=call.find(t, name), text=text)["message"], (name, text)
            assert nodes()[name].get("value") == shown, (name, text, nodes()[name])
        for text in ("Off", "Grouped"):
            assert call.refused("fill", tab=t, ref=call.find(t, "Pick"), text=text)["message"] == "That option is disabled", text
            assert nodes()["Pick"]["value"] == "Two", nodes()["Pick"]
        assert "no such option" in call.refused("fill", tab=t, ref=call.find(t, "Pick"), text="Nothing")["message"]
        # Two options are called the same, and only the second one can be picked.
        call("fill", tab=t, ref=call.find(t, "Pick"), text="Twin")
        assert nodes()["Pick"]["value"] == "Twin"
        # What was there comes back with undo.
        call("fill", tab=t, ref=call.find(t, "Text"), text="first")
        call("fill", tab=t, ref=call.find(t, "Text"), text="second")
        assert nodes()["Text"]["value"] == "second"
        call("press", tab=t, key="Control+z")
        assert nodes()["Text"]["value"] == "first"
        lines = "x y\n" * 25000
        _, took = timed(call, "fill", tab=t, ref=call.find(t, "Area"), text=lines)
        assert took < 1, took
        call("press", tab=t, key="Control+a")
        assert call("copy", tab=t)["text"] == lines
        call("fill", tab=t, ref=call.find(t, "Cut"), text=lines)
        call("press", tab=t, key="Control+a")
        assert len(call("copy", tab=t)["text"]) == 300
        # A message about the text is shown, and without the password in it.
        now, _ = timed(call, "fill", tab=t, ref=call.find(t, "Alerts"), text="x")
        assert now["dialog"]["message"] == "typed http://a.example/x", now
        call("dialog", tab=t, accept=True)
        assert nodes()["Alerts"]["value"] == "x"
        print(f"ok: editable, 25,000 lines filled in {took * 1000:.0f} ms")


def rich(site, data):
    """Refs and states of what trees, menus, grids and editors are made of."""
    with sidecar(data, "andre") as call:
        t = call("tabs.open", profile="andre", url=site + "rich")["tab"]
        shot = call("snapshot", tab=t)["nodes"]
        seen = {n["name"]: n for n in shot}
        for name, role, state in (
            ("Folder", "treeitem", {"selected": True}), ("Wrap", "menuitemcheckbox", {"checked": True}), ("Left", "menuitemradio", {"checked": False}), ("Cell", "gridcell", {"selected": False}),
            ("Bold", "button", {"pressed": True}), ("Mixed", "button", {"pressed": "mixed"}), ("Needed", "textbox", {"required": True}), ("Fixed", "textbox", {"readonly": True}), ("Second", "tab", {"selected": False}),
        ):
            node = dict(seen[name])
            assert node.pop("ref") and node == {"role": role, "name": name, **state}, node
        editor = next(n for n in shot if n.get("value") == "words")
        assert editor["role"] == "textbox", editor
        call("fill", tab=t, ref=editor["ref"], text="other words")
        call("click", tab=t, ref=seen["Folder"]["ref"])
        shown = json.dumps(call("snapshot", tab=t))
        assert "other words" in shown and "opened" in shown and "hunter2" not in shown and "see http://a.example/x" in shown, shown
        print("ok: rich, " + json.dumps(shot))


BLOCKS = ("section", "article", "blockquote", "li", "td", "aside", "main", "nav", "header", "figure", "dd", "pre", "ul", "h2", "p", "div")
PAGES["/blocks"] = b"<title>Blocks</title><p>plain words</p>" + "".join(
    f"<table><tr><td contenteditable>old td<td>beside</table>" if tag == "td" else f"<{tag} contenteditable>old {tag}</{tag}>" for tag in BLOCKS).encode() + b"<article contenteditable aria-label=Named><b>bold</b> text</article>"


def blocks(site, data):
    """An editor has a ref and takes text, whichever element it is."""
    with sidecar(data, "andre") as call:
        t = call("tabs.open", profile="andre", url=site + "blocks", width=900, height=1200)["tab"]
        call.until(t, lambda s: not s["loading"])
        shot = call("snapshot", tab=t)["nodes"]
        print("blocks: " + json.dumps(shot))
        editors = [n for n in shot if "ref" in n]
        assert len(editors) == len(BLOCKS) + 1, editors
        for tag, node in zip(BLOCKS, editors):
            assert f"old {tag}" in (node["name"], node.get("value")), (tag, node)
            call("fill", tab=t, ref=node["ref"], text=f"new {tag}")
        shown = json.dumps(call("snapshot", tab=t)["nodes"])
        assert '"old ' not in shown and all(f'"new {tag}"' in shown for tag in BLOCKS), shown
        print(f"ok: blocks, {len(editors)} editors filled in")


def keeps(site, data):
    """Nothing that was used through a ref stays in memory once the page lets go of it."""
    chrome, proof, data = data + "/chrome", data + "/proof.txt", data + "/one"
    os.mkdir(data)
    with open(proof, "w") as f:
        f.write("proof")
    with open(chrome, "w") as f:
        f.write(f"#!/bin/sh\nexec '{os.environ.get('ONE_CHROME_BIN') or '/usr/bin/google-chrome'}' --js-flags=--expose-gc \"$@\"\n")
    os.chmod(chrome, 0o755)
    with sidecar(data, "andre", ONE_CHROME_BIN=chrome) as call:
        t = call("tabs.open", profile="andre", url=site + "keeps")["tab"]
        ref = {n["name"]: n["ref"] for n in call("snapshot", tab=t)["nodes"] if "ref" in n}
        for method, name, params in (("click", "Click", {}), ("scroll", "Click", {}), ("upload", "File", {"files": [proof]}), ("fill", "Pick", {"text": "b"}), ("fill", "Day", {"text": "2026-12-25"}), ("click", "Other", {})):
            call(method, tab=t, ref=ref[name], **params)
        call("click", tab=t, ref=ref["Drop"])
        title = call.until(t, lambda s: s["title"].startswith("kept"))["title"]
        assert title == "kept:", title
        print("ok: keeps, 4 removed elements that were used through refs are out of memory")


def switches(site, data):
    """An upload that the page can't take any more fails and leaves nothing, and a page's copies go when it does."""
    big, small, data = data + "/big", data + "/small.txt", data + "/one"
    os.mkdir(data)
    with open(big, "wb") as f:
        f.truncate(100 << 20)
    with open(small, "w") as f:
        f.write("small")
    with sidecar(data, "andre") as call:
        kept = lambda t: os.listdir(folder) if os.path.exists(folder := f"{data}/browser-profiles/andre/uploads/{t}") else []
        for how, says in (("Type", "doesn't take files"), ("Remove", "is gone")):
            t = call("tabs.open", profile="andre", url=site + "switches")["tab"]
            ref = {n["name"]: n["ref"] for n in call("snapshot", tab=t)["nodes"] if "ref" in n}
            call("click", tab=t, ref=ref[how], wait=False)
            reply, took = timed(call.refused, "upload", tab=t, ref=ref["One"], files=[big])
            assert says in reply["message"] and kept(t) == [], (how, reply, kept(t))
            print(f"ok: switches, {how}: {reply['message']!r} after {took * 1000:.0f} ms")
            call("tabs.close", tab=t)
        t = call("tabs.open", profile="andre", url=site + "switches", dialogs=True)["tab"]
        ref = {n["name"]: n["ref"] for n in call("snapshot", tab=t)["nodes"] if "ref" in n}
        for count in (101, 30000):
            reply, took = timed(call.refused, "upload", tab=t, ref=ref["One"], files=[small] * count)
            assert "The most is 100" in reply["message"] and took < 0.2 and kept(t) == [], (reply, took)
        now = call("upload", tab=t, ref=ref["Alerts"], files=[small])
        assert now["dialog"]["message"] == "small.txt" and len(kept(t)) == 1, now
        call("dialog", tab=t, accept=True)
        call("upload", tab=t, ref=ref["One"], files=[small])
        assert len(kept(t)) == 2
        call("click", tab=t, ref=ref["Leave"])
        call("tabs.list")
        assert kept(t) == [], "the copies go with their page"
        print(f"ok: switches, 30,000 files refused in {took * 1000:.0f} ms")


def still(site, data):
    """A page that stands still costs no pictures, and every change to it shows at once."""
    with sidecar(data, "andre") as call:
        t = call("tabs.open", profile="andre", url=site + "still", width=400, height=300)["tab"]
        call.until(t, lambda s: not s["loading"])
        time.sleep(1)
        first = call("screenshot", tab=t)
        time.sleep(0.1)
        spent = []
        for _ in range(40):
            reply, took = timed(call, "screenshot", tab=t, since=first["frame"])
            assert reply == {"frame": first["frame"], "unchanged": True}, reply
            spent.append(took)
        spent.sort()
        assert spent[20] < 0.005, f"a page that stands still took {spent[20] * 1000:.1f} ms"
        assert call("screenshot", tab=t) == first == call("screenshot", tab=t, since="old"), "who has another picture gets this one"

        def next_change(frame):
            begin = time.monotonic()
            while "data" not in (reply := call("screenshot", tab=t, since=frame)):
                assert time.monotonic() - begin < 3, "the change never showed"
                time.sleep(0.02)
            return reply["frame"], time.monotonic() - begin

        # Long after the click, so only the page itself tells. Its colour is all that changes.
        for name in ("Later", "Inside"):
            ref = call.find(t, name)
            call("click", tab=t, ref=ref)
            time.sleep(0.45)
            frame = call("screenshot", tab=t)["frame"]
            _, took = next_change(frame)
            assert took < 1, (name, took)

        jpeg = call("screenshot", tab=t, format="jpeg", quality=60)
        assert jpeg["mime"] == "image/jpeg" and base64.b64decode(jpeg["data"])[:2] == b"\xff\xd8"
        assert call("screenshot", tab=t, format="jpeg", quality=60, since=jpeg["frame"])["unchanged"]
        assert call("screenshot", tab=t, since=jpeg["frame"])["mime"] == "image/png"
        assert "png or jpeg" in call.refused("screenshot", tab=t, format="gif")["message"]
        # Nobody looked for a while, so it starts over.
        frame = call("screenshot", tab=t)["frame"]
        time.sleep(10.5)
        assert call("screenshot", tab=t, since=frame)["unchanged"]
        call("click", tab=t, ref=call.find(t, "Later"))
        call("reload", tab=t)
        assert "data" in call("screenshot", tab=t, since=frame), "the reload took the colours away"
        print(f"ok: still, an unchanged picture takes {spent[20] * 1000:.2f} ms")


PARTS = [still, json_trips, faulty_shots, covers, bulky, tricks, editable, rich, blocks, keeps, switches, old_refs, replaced, secrets, full_disk, detours, racing, cut_ids, ghosts, dark, oversized, beside, stalled, stubborn, reads, logs, leaving, frame_logs, uploads, zooms, pasting, family, blanks, buttons, closing, basics, sign_in, swaps, recovery, navigation, errors, typing, popups, panes, memory, hung, frozen, frames, strict, messages, stranded]

# These measure short times.
ALONE = (swaps, beside, stalled, oversized, ghosts)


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
    global second
    server, second = [http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler) for _ in range(2)]
    for each in (server, second):
        threading.Thread(target=each.serve_forever, daemon=True).start()
    site = f"http://127.0.0.1:{server.server_port}/"
    parts = [p for p in [*PARTS, escapes] if (p.__name__ in ARGS.only.split(",") if ARGS.only else p in PARTS)]
    alone = [p for p in parts if p in ALONE]
    rest = [p for p in parts if p not in ALONE]
    failed = [run(p, site) for p in alone]
    with concurrent.futures.ThreadPoolExecutor(12) as pool:
        failed = [f for f in failed + list(pool.map(lambda p: run(p, site), rest)) if f]
    print("\n".join(failed) or "ok: browser-sidecar smoke", flush=True)
    os._exit(1 if failed else 0)  # a failed part may have left a sidecar behind


main()
