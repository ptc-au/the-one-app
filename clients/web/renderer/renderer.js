// An app's page drawn by the renderer (clients/app/renderer), as a computer's and a phone's windows draw it, in this
// frame of the web client's: the renderer is WebAssembly (JavaScript made of it where a frame refuses WebAssembly) on the
// browser's WebGPU, or its WebGL2 where it has none (`renderer::platform::web`), and the page's JS is this frame's own, which draws through it as a native host's
// sandbox does (`globalThis.mutations`, the UI library's native build). Its client names the page and the runtime
// version it needs, and passes what the page and it say to each other (`client`). A classic script, so the import map it
// writes comes before any module loads; and what it loads is named by its full address, beside this script's, so it
// draws in any page that loads it, an assistant's chat's too (clients/web/router.js).
/// The UI library's files a page loads by their fixed names (`/ui/client/solid.js`), each by its copy named by what's in it,
/// which a browser keeps for good (clients/web/_headers), as `build.js` writes them beside the library and names them here.
/// A frame built with no library beside it (the renderer's tests') loads them by their fixed names.
/** @type {Record<string, string>} */
const UI_LIBRARY = {}
const libraryFile = (/** @type {string} */ path) => UI_LIBRARY[path] ?? path
/// The id of the frame's ask for the renderer's WebAssembly (`wasm` in `framedBy`), which the page's own asks never use.
const WASM = "wasm"
;(async () => {
  const started = performance.now()
  // A page shown in a browser's tab by itself, as the sign-in and Vault pages are, names itself (`<meta name="page">`),
  // its own address being the page's; any other is named by its client.
  const named = document.querySelector('meta[name="page"]')?.getAttribute("content")
  const client = /** @type {{ client?: Client }} */ (globalThis).client ?? framedBy(parent)
  const page = new URL(named ?? client.page, location.href)
  // A frame's page (the UI library's `Frame`), another app's in one of the page's, which the frame's page draws, as a
  // native host's frame is drawn in its page's window: this is only its JS, as a native host's runs on a thread of its
  // own. Its client knows it by its number (`frame`), as its own app's.
  const framed = new URLSearchParams(location.search).get("frame")
  const pageHtml = got(page).then((response) => response.text())
  if (framed) return frame(page, pageHtml, framed)
  // What takes longest starts at once, each beside the others: the renderer, downloaded and compiled as it comes, the
  // page's own HTML, and the UI library's tables, which are at the network's root. The renderer is WebAssembly, or
  // JavaScript made of the same where a frame refuses WebAssembly (an assistant's chat whose Content Security Policy
  // has no `'wasm-unsafe-eval'`, as T3's and VS Code's): which is found by compiling a module of a few bytes (the
  // smallest there is), before either is fetched, so the one that isn't used is never downloaded.
  const here = /** @type {HTMLScriptElement} */ (document.currentScript).src
  const javascript = await (async () => WebAssembly.compile(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])))().then(() => false, () => true)
  const wasm = new URL("web_renderer_bg.wasm", here)
  const compiled = javascript ? undefined : (client.wasm?.(wasm.href) ?? Promise.reject()).then((bytes) => WebAssembly.compile(bytes), () => WebAssembly.compileStreaming(fetch(wasm)))
  const libraryTables = Promise.all(["/ui/client/tokens.json", "/ui/client/styles.json"].map(async (table) => (await got(new URL(libraryFile(table), page))).text()))
  /// Each step as it's done, by this frame's clock (milliseconds since the epoch), which its client says a page that
  /// doesn't draw waits on (`waitedOn` in clients/web/page/page-machine.js). The window may be too busy to hear a step
  /// when it happens, so the time is sent along.
  const step = (/** @type {string} */ name, at = performance.now()) => seen(name, Math.round(performance.timeOrigin + at))
  /// What happened, said once of each kind to the frame's client.
  /** @type {Set<string>} */
  const said = new Set()
  const seen = (/** @type {string} */ kind, /** @type {unknown} */ value = true) => {
    if (said.has(kind)) return
    said.add(kind)
    if (!named) client.post({ jsonrpc: "2.0", method: "notifications/one/seen", params: { [kind]: value } })
  }
  /** Where the renderer can't open the page: its client shows that it didn't open, and why. */
  const unopened = (/** @type {unknown} */ why) => {
    console.warn("the renderer didn't open this page:", why)
    seen("unopened", why instanceof Error ? why.message : String(why))
  }
  // When this frame started loading and when its HTML arrived, so a slow open says whether the time went before or
  // after the browser had the frame's document.
  step("started", 0)
  const navigation = /** @type {PerformanceNavigationTiming | undefined} */ (performance.getEntriesByType("navigation")[0])
  if (navigation) step("html", navigation.responseEnd)
  step("script")
  try {
    if (!navigator.gpu && !document.createElement("canvas").getContext("webgl2")) throw new Error("this browser has neither WebGPU nor WebGL2")
    const { base, script } = mapped(page, await pageHtml)
    step("page")
    // Its tables: the UI library's tokens and styles, and its app's styles, which its build writes beside every page.
    const [tables, [renderer, { textInput }, { semantics }, { voices }, { videos }]] = await Promise.all([
      Promise.all([libraryTables, got(new URL("styles.json", base)).then((response) => response.text())]).then(([library, own]) => (step("tables"), [...library, own])),
      Promise.all([import(javascript ? "./web_renderer_js.js" : "./web_renderer.js"), import("./text-input.js"), import("./semantics.js"), import("./voice.js"), import("./video.js")]),
    ])
    // The JavaScript's `default` has nothing to load: it's compiled as it's imported.
    await renderer.default({ module_or_path: await Promise.resolve(compiled).then((module) => (step("compiled"), module)) })
    step("renderer")
    seen("build", javascript ? "javascript" : "wasm")
    const needs = client.runtime ?? 0
    if (!(needs <= renderer.runtime_version())) throw new Error(`it needs runtime version ${needs}`)
    // What the page's JS draws through, and asks its client through, as a native host's sandbox has them; its videos
    // are the browser's to connect and play too (video.js), and its voices (voice.js).
    const streams = videos(renderer)
    const calls = voices(client.post)
    // Each node's parent, as a voice is in the page by being under its root (0), and is ended once it's out of it.
    /** @type {Map<number, number>} */
    const parents = new Map()
    const attached = (/** @type {number} */ id) => {
      for (let at = /** @type {number | undefined} */ (id); at !== undefined; at = parents.get(at)) if (at === 0) return true
      return false
    }
    let settling = false
    const settle = () => settling || ((settling = true), queueMicrotask(() => ((settling = false), calls.sync(attached))))
    Object.assign(globalThis, {
      mutations: {
        create: (/** @type {number} */ id, /** @type {string} */ type, /** @type {string} */ value) => (type === "video" && streams.created(id), type === "voice" && calls.created(id), renderer.create(id, type, value)),
        set: (/** @type {number} */ id, /** @type {string} */ name, /** @type {unknown} */ value) => (streams.set(id, name, value), calls.set(id, name, value), renderer.set(id, name, value)),
        insert: (/** @type {number} */ parent, /** @type {number} */ id, /** @type {number | undefined} */ before) => (parents.set(id, parent), settle(), renderer.insert(parent, id, before)),
        remove: (/** @type {number} */ parent, /** @type {number} */ id) => (parents.delete(id), settle(), renderer.remove(parent, id)),
        drop: (/** @type {number} */ id) => (parents.delete(id), streams.dropped(id), calls.dropped(id), renderer.drop(id)),
        frame: true,
        list: 2,
        video: true,
        voice: true,
      },
      host: { post: (/** @type {object} */ message) => renderer.post(JSON.stringify(message)), component: styled(page, renderer.component) },
    })
    // Its timers, as a native host's JS thread keeps them, and the frames it asks the browser for, as a frame's page asks
    // its screen (`framing`), which a test's `settle` waits for as it does natively: on a fast GPU a picture was taken
    // before a row added had opened up, two frames on. The renderer's own timer and frames are the browser's.
    // A test opens the frame paused (`paused`), and then the page's timers are on the renderer's clock too: they run as
    // the headless renderer steps it (`inspector.clock`), where the browser's ran on real time, which a loaded machine moved
    // seconds of a page's states (a live screen out of reach, or still loading) either side of a picture.
    const stepped = new URLSearchParams(location.search).has("paused")
    const browser = timed((timers) => renderer.timers(undefined, timers), stepped, (asking) => renderer.framing(asking))
    /** @type {Set<number>} */
    const asked = new Set()
    if (!stepped) Object.assign(globalThis, {
      requestAnimationFrame: (/** @type {FrameRequestCallback} */ callback) => {
        const id = browser.requestAnimationFrame((time) => {
          asked.delete(id)
          try {
            callback(time)
          } finally {
            renderer.framing(asked.size > 0)
          }
        })
        asked.add(id)
        renderer.framing(true)
        return id
      },
      cancelAnimationFrame: (/** @type {number} */ id) => (asked.delete(id), browser.cancelAnimationFrame(id), renderer.framing(asked.size > 0)),
    })
    const { canvas, selection, reading } = await made()
    // Typing, through a real field (text-input.js), and what a screen reader reads (semantics.js).
    // What the pointer does on the field typed in is the canvas's, as it would be with no field over it.
    const pointed = (/** @type {PointerEvent | WheelEvent} */ event) => canvas.dispatchEvent(event instanceof WheelEvent ? new WheelEvent(event.type, event) : new PointerEvent(event.type, event))
    const typing = textInput((method, args) => renderer.text_input_client(method, args), pointed)
    // What's selected of a text that isn't a field, as the page's own selection, so the browser's Copy (its key, and its
    // menu where the mirror is under a right click) copies it, as a web page's text is copied.
    const mirror = (/** @type {string | null} */ text) => {
      selection.textContent = text ?? ""
      if (text && document.activeElement !== typing.field) getSelection()?.selectAllChildren(selection)
      else if (getSelection()?.anchorNode && selection.contains(getSelection()?.anchorNode ?? null)) getSelection()?.removeAllRanges()
    }
    const spoken = semantics(reading, (id, action) => renderer.act(id, action))
    const sized = (/** @type {number} */ width, /** @type {number} */ height) => [Math.max(1, Math.round(width)), Math.max(1, Math.round(height))]
    ;[canvas.width, canvas.height] = sized(innerWidth * devicePixelRatio, innerHeight * devicePixelRatio)
    // A finger points at it on a phone or a tablet, whose own app draws at the text size its person chose: Safari says
    // it as the body's (`-apple-system-body`, Dynamic Type's), and any other browser by its text size, as 17 to its 16.
    const finger = matchMedia("(pointer: coarse)").matches
    const textSize = () => {
      const body = document.createElement("span")
      body.style.font = "-apple-system-body"
      if (!body.style.font) return (17 * parseFloat(getComputedStyle(document.documentElement).fontSize)) / 16
      document.body.append(body)
      const size = parseFloat(getComputedStyle(body).fontSize)
      body.remove()
      return size
    }
    await renderer.open(canvas, devicePixelRatio, base.href, page.hash.slice(1), tables, page.searchParams.get("theme"), finger, finger ? textSize() : undefined, "client" in globalThis, new URLSearchParams(location.search).has("paused"), {
      post: playing(renderer, base, named ? alone(renderer) : client.post),
      timer: (/** @type {[() => void, number]} */ [fired, delay]) => browser.setTimeout(fired, delay),
      untimer: (/** @type {number} */ handle) => browser.clearTimeout(handle),
      // A large file its client keeps, which a native host's page asks for by its address (`/.file/`): this frame has an origin
      // of its own, which no service worker answers for, so its client gives it: its kind and the file in base64, or none.
      file: (/** @type {[string, (found: unknown) => void]} */ [address, done]) => {
        const id = `file:${crypto.randomUUID()}`
        asking.set(id, done)
        client.post({ jsonrpc: "2.0", id, method: "one/file", params: { address } })
      },
      animationFrame: (/** @type {FrameRequestCallback} */ framed) => browser.requestAnimationFrame(framed),
      cursor: (/** @type {string} */ cursor) => void (canvas.style.cursor = cursor),
      textInput: (/** @type {[string, unknown][]} */ calls) => calls.forEach(([method, args]) => typing.call(method, args)),
      semantics: spoken,
      // How tall its content is where it's shown inline, in an assistant's chat, which sizes its frame to it, as an MCP App's
      // document does (`ui/notifications/size-changed`).
      contentHeight: (/** @type {number} */ height) => client.post({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height } }),
      selected: (/** @type {string | null} */ text) => mirror(text),
      ...frames(renderer, client.post),
      // Its first frame, marked on the frame's own element for whoever measures it.
      drawn: () => {
        document.documentElement.dataset.drawn = String(Math.round(performance.now()))
        step("drawn")
        console.info(`first frame ${Math.round(performance.now() - started)} ms after the frame's script, ${Math.round(performance.now())} ms after it was opened`)
      },
      unopened,
      // Its GPU's device was lost and made again, and the renderer panicked: its client tells Telemetry (bridge.js).
      lost: (/** @type {string} */ why) => seen("lost", why),
      panicked: (/** @type {string} */ why) => seen("panicked", why),
    })
    step("opened")
    // What a test asks, as a native window's inspector answers: `settle` before it takes a picture, `query` of what's
    // drawn, `clock` to pause its page's clock (and with it what moves by itself and a caret's blink) or resume it, and
    // `whole` to have its frame drawn again whole, beside the one drawn on what it kept, and `moved` to have it drawn whole
    // moved by whole device pixels, saying where it draws glass.
    const inspect = (/** @type {object} */ request) => renderer.inspect(JSON.stringify({ v: 1, id: 0, ...request }))
    Object.assign(globalThis, { inspector: { unanswered: false, settle: (/** @type {number} */ deadline) => inspect({ op: "settle", deadline, unanswered: /** @type {any} */ (globalThis).inspector.unanswered }), query: (/** @type {object} */ selector) => inspect({ op: "query", ...selector }), clock: stepped ? stepping(inspect, browser) : (/** @type {object} */ request) => inspect({ op: "clock", ...request }), whole: () => renderer.whole(), frame: (/** @type {FrameRequestCallback} */ callback) => browser.requestAnimationFrame(callback), moved: (/** @type {number} */ dx, /** @type {number} */ dy) => [...renderer.moved(dx, dy)] } })
    if (!named) client.heard((data) => {
      if (answered(data)) return
      // Its client's answer that a voice was made, and nothing to draw.
      if (typeof data?.id === "string" && data.id.startsWith("voice:")) return
      if (data?.method === "notifications/one/voice") return calls.heard(data.params)
      renderer.message(data)
    })
    // Its page is gone, and its microphone with it.
    addEventListener("pagehide", () => calls.ended())
    // The browser freezes and resumes its page as it tells its document, which the page hears on its global, as a
    // native host's page does (`renderer::lifecycle`).
    for (const name of ["freeze", "resume"]) document.addEventListener(name, () => dispatchEvent(new Event(name)))
    // The canvas as the DOM says it is: its CSS size, and how many device pixels go to a CSS pixel (the display's and
    // the zoom), which is what it's drawn at, and what happens on it. A canvas is as many device pixels as that, not as
    // `devicePixelContentBoxSize` says: Chromium's DevTools device mode sets a ratio and leaves that box in CSS pixels, so
    // a phone emulated at 3 would be drawn at 1 and stretched. A ratio changes with no change in the canvas's CSS size
    // (the window moved to another display), which only its media query says.
    let box = [0, 0]
    const resize = () => box[0] && renderer.resized(...sized(box[0] * devicePixelRatio, box[1] * devicePixelRatio), devicePixelRatio)
    new ResizeObserver(([entry]) => {
      box = [entry.contentRect.width, entry.contentRect.height]
      resize()
    }).observe(canvas)
    const ratio = () => matchMedia(`(resolution: ${devicePixelRatio}dppx)`).addEventListener("change", () => (resize(), ratio()), { once: true })
    ratio()
    // A finger is the renderer's to pan with, as a phone's app has it (`touch`: past the slop it scrolls what's under it,
    // and flings as it's let go); a mouse and a pen point and press.
    const pointer = (/** @type {string} */ kind) => (/** @type {PointerEvent} */ event) =>
      event.pointerType === "touch" ? kind !== "leave" && renderer.touch(kind, event.offsetX, event.offsetY, event.pointerId) : (streams.pointer(kind, event), renderer.pointer(kind, event.offsetX, event.offsetY, event.button, event.shiftKey))
    canvas.addEventListener("pointermove", (event) => {
      pointer("move")(event)
      // What's dragged is drawn where the browser predicts the pointer is going, so it keeps up with a finger.
      const ahead = event.buttons ? event.getPredictedEvents?.().at(-1) : undefined
      if (ahead) renderer.predicted(ahead.offsetX, ahead.offsetY)
    })
    // A press takes the keyboard for the frame itself, not by the browser's default after it, which would take it
    // back from a field the press gave it to (the screen gives a field the keyboard as it's pressed).
    canvas.addEventListener("pointerdown", (event) => {
      event.preventDefault()
      // A right click over what's selected is the mirror's, so the browser's menu has Copy; any other press puts it away.
      const right = event.button === 2 && !!selection.textContent
      Object.assign(selection.style, right ? { left: `${event.clientX - 4}px`, top: `${event.clientY - 8}px`, pointerEvents: "auto" } : { left: "-9999px", pointerEvents: "none" })
      if (right) getSelection()?.selectAllChildren(selection)
      if (document.activeElement !== typing.field) canvas.focus({ preventScroll: true })
      if (event.isTrusted) canvas.setPointerCapture(event.pointerId)
      pointer("down")(event)
    })
    // A right click on what the page opens its own menu for is the page's alone, not shown over by the browser's.
    canvas.addEventListener("contextmenu", (event) => renderer.handles_context_menu(event.offsetX, event.offsetY) && event.preventDefault())
    // What a press gives the keyboard is focused in the press itself, which is when a phone brings up its keyboard.
    canvas.addEventListener("pointerup", (event) => (pointer("up")(event), renderer.flush()))
    canvas.addEventListener("pointerleave", pointer("leave"))
    canvas.addEventListener("pointercancel", pointer("cancel"))
    // Files dragged from the device over the canvas are the page's, as a native window's are (`dragged`): what's under
    // them that takes a drop shows it, and takes them dropped, which the browser would otherwise open in the page's place.
    const files = (/** @type {DragEvent} */ event) => !!event.dataTransfer?.types.includes("Files")
    canvas.addEventListener("dragover", (event) => {
      if (!files(event)) return
      event.preventDefault()
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy"
      renderer.dragged(event.offsetX, event.offsetY, true)
    })
    canvas.addEventListener("dragleave", (event) => files(event) && renderer.dragged(0, 0, false))
    canvas.addEventListener("drop", async (event) => {
      if (!files(event)) return
      event.preventDefault()
      const [x, y] = [event.offsetX, event.offsetY]
      const read = async (/** @type {File} */ file) => {
        const bytes = new Uint8Array(await file.arrayBuffer())
        let binary = ""
        for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000))
        return { name: file.name, body: btoa(binary) }
      }
      renderer.dropped(x, y, await Promise.all([...(event.dataTransfer?.files ?? [])].map(read)))
    })
    // A wheel's lines and pages, in CSS pixels, as a browser scrolls them. A mouse wheel's notch is told as one, an event
    // each, which eases what it scrolls (`Screen::wheel`): one in lines (Firefox's), or in pixels where the browser
    // gives a notch's legacy 120 (`wheelDelta`, as Chrome and Safari do, marking no notch otherwise), or where it gives
    // none, where this event and the one before moved by whole pixels, as smooth-scroll libraries tell a wheel from a
    // trackpad, whose deltas have fractions.
    const unit = [1, 16, innerHeight]
    let whole = false
    const notch = (/** @type {WheelEvent} */ event, /** @type {number} */ by, /** @type {number | undefined} */ legacy) =>
      by && (event.deltaMode === WheelEvent.DOM_DELTA_LINE || (event.deltaMode === WheelEvent.DOM_DELTA_PIXEL && (legacy ? legacy % 120 === 0 : whole && Number.isInteger(by)))) ? Math.sign(by) : 0
    // A wheel over a video turns the screen's, not the page.
    canvas.addEventListener(
      "wheel",
      (event) => {
        event.preventDefault()
        const legacy = /** @type {any} */ (event)
        // Shift turns a wheel's vertical scroll to along, as a browser does with the scroll it's told not to make (a Mac's
        // own system does it before the browser hears, so it's already along there).
        const along = event.shiftKey && !event.deltaX
        const [dx, dy] = along ? [event.deltaY, 0] : [event.deltaX, event.deltaY]
        const [x, y] = [notch(event, dx, along ? legacy.wheelDeltaY : legacy.wheelDeltaX), notch(event, dy, along ? undefined : legacy.wheelDeltaY)]
        whole = Number.isInteger(dx) && Number.isInteger(dy)
        streams.wheel(event, unit[event.deltaMode]) || renderer.wheel(event.offsetX, event.offsetY, dx * unit[event.deltaMode], dy * unit[event.deltaMode], x, y)
      },
      { passive: false },
    )
    // A key is the page's first, as a Mac's are (`platform::mac`): one that types nothing, or with ⌘ or Ctrl held.
    // What types something goes to the field being typed in, and every key while its input method composes, and so do
    // copy, cut and paste, so they're the browser's own clipboard's.
    addEventListener("keydown", (event) => {
      if (event.defaultPrevented) return
      const field = typing.field && document.activeElement === typing.field
      if (field && (typing.composing || event.isComposing || event.keyCode === 229)) return
      const chord = event.metaKey || event.ctrlKey
      if (field && !chord && [...event.key].length === 1) return
      if (field && chord && ["c", "x", "v"].includes(event.key.toLowerCase())) return
      // A key while a video was last pressed is its screen's.
      if (!field && streams.key(event)) return event.preventDefault()
      if (field || event.key === "Tab" || event.key === " " || event.key.startsWith("Arrow") || (chord && event.key.length === 1)) event.preventDefault()
      renderer.key(event.key, event.shiftKey, event.altKey, event.ctrlKey, event.metaKey, event.code)
    })
    addEventListener("focus", () => renderer.focused(true))
    addEventListener("blur", () => renderer.focused(false))
    matchMedia("(prefers-color-scheme: dark)").addEventListener("change", ({ matches }) => renderer.appearance_changed(matches))
    canvas.focus()
    try {
      await import(new URL(script, base).href)
      step("module")
      renderer.started()
    } catch (error) {
      renderer.started(String(/** @type {Error} */ (error)?.stack ?? error))
    }
  } catch (error) {
    unopened(error)
  }
})()

/**
 * Who a page is drawn for, as the renderer is told it: the page's address and the runtime version it needs, how it says
 * something to its client (`post`), and how it hears what its client says (`heard`). A client that can fetch from the
 * browser's cache where this frame can't hands over the renderer's WebAssembly (`wasm`).
 * @typedef {{ page: string, runtime?: number, post: (message: object) => void, heard: (take: (data: any) => void) => void, wasm?: (url: string) => Promise<ArrayBuffer> }} Client
 */

/**
 * The client of the web client's frame (`address` in clients/web/host.js): the window around it, by messages, which
 * names the page by the frame's address (`#<its address>`, then `?runtime=`). The page's place in itself, a link's
 * fragment, the window names after its address (client.js's `load`), and a native host tells a page as its host
 * context's `link`: as it opens, and as its client takes it somewhere else in it.
 * @param {Window} around @returns {Client}
 */
function framedBy(around) {
  /** @type {(data: any) => void} */
  let gotWasm = () => {}
  addEventListener("message", ({ source, data }) => source === around && data?.id === WASM && gotWasm(data))
  return {
    page: location.hash.slice(1),
    runtime: Number(new URLSearchParams(location.search).get("runtime")),
    post: (message) => around.postMessage(message, "*"),
    // This frame's origin is opaque (it's sandboxed), and Chrome keeps nothing an opaque origin fetches, so it would
    // download the renderer's 2 MB of WebAssembly every time an app opens. The window fetches it from its own cache.
    wasm: (url) =>
      new Promise((resolve, reject) => {
        gotWasm = ({ result, error }) => (result?.wasm instanceof ArrayBuffer ? resolve(result.wasm) : reject(new Error(error?.message)))
        around.postMessage({ jsonrpc: "2.0", id: WASM, method: "one/wasm", params: { url } }, "*")
      }),
    heard: (take) => {
      addEventListener("message", ({ source, data }) => source === around && data?.id !== WASM && take(data))
      addEventListener("hashchange", () => take({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { link: new URL(location.hash.slice(1), location.href).hash.slice(1) } }))
    },
  }
}

/** `url`'s answer, or what it answered instead, as a page loaded from a server that couldn't give it (a 404's "There's
 * nothing at", or no server answering) is that, and not a page. @param {URL} url */
async function got(url) {
  const response = await fetch(url)
  if (response.ok) return response
  throw new Error(`${url.pathname.split("/").slice(-3).join("/").replace(/@[^/]+/, "")} answered ${response.status}: ${(await response.text()).slice(0, 300)}`)
}

/**
 * The page's own HTML, `html`, at `page`: the import map a server serves it with written here, before any module
 * loads, and its module and the UI library it imports fetched now, beside the renderer, rather than each as the one
 * before it has loaded and named it. → where what it names is from, and the module it loads.
 * @param {URL} page @param {string} html
 */
function mapped(page, html) {
  const parsed = new DOMParser().parseFromString(html, "text/html")
  const base = new URL(parsed.querySelector("base")?.getAttribute("href") ?? page.href, page)
  const script = parsed.querySelector('script[type="module"][src]')?.getAttribute("src")
  if (!script) throw new Error("its page loads no module")
  /** @type {Record<string, string>} */
  const imports = JSON.parse(parsed.querySelector('script[type="importmap"]')?.textContent || "{}").imports ?? {}
  // The UI library's renderer and components are those built for a native host, as a native host's loader has them,
  // whether a module names them by where they're served or by name.
  const native = Object.fromEntries(["web.js", "ui.js"].map((file) => [new URL(`/ui/client/${file}`, base).href, new URL(libraryFile(`/ui/client/native/${file}`), base).href]))
  for (const [name, to] of Object.entries(imports)) imports[name] = native[new URL(to, base).href] ?? new URL(to, base).href
  // Solid and its internals, which the UI library's modules import by their fixed names.
  const library = Object.fromEntries(["solid.js", "internal.js"].map((file) => [new URL(`/ui/client/${file}`, base).href, new URL(libraryFile(`/ui/client/${file}`), base).href]))
  Object.assign(imports, native, library)
  document.head.append(Object.assign(document.createElement("script"), { type: "importmap", textContent: JSON.stringify({ imports }) }))
  // What its build says it loads (Vite's `modulepreload` links), and what the UI library's modules import by name, each
  // fetched now beside the page's module, not once the module that imports it has loaded.
  const preloaded = [...parsed.querySelectorAll('link[rel="modulepreload"][href]')].map((link) => new URL(/** @type {string} */ (link.getAttribute("href")), base).href)
  for (const module of new Set([new URL(script, base).href, ...preloaded, ...Object.values(imports).filter((to) => to.endsWith(".js"))])) document.head.append(Object.assign(document.createElement("link"), { rel: "modulepreload", href: module, crossOrigin: "anonymous" }))
  return { base, script }
}

/**
 * What a page's `component` has its host do before it imports another app's module (`host.component`, which the
 * browser's own loader can't): that app's styles, `styles.json` beside the module, fetched once for each app and
 * handed to `take`, as a native host's loader loads them as it loads the module. → where the module is: `url` names it
 * among the apps' clients (`/<app>/client/<name>.js`), as a native host serves them at its root, and a browser's are
 * where the page's own app is, `<apps>/<host>/`, two folders up from its `client/` (`address` in `host.js`). From the
 * address's root, the frame, whose origin is its own, was refused: Sign In & Security didn't show (22 Nov).
 * @param {URL} page @param {(styles: string) => void} take
 */
function styled(page, take) {
  const apps = new URL("../../", page)
  /** @type {Map<string, Promise<void>>} */
  const loaded = new Map()
  return async (/** @type {string} */ url) => {
    const module = new URL(url.replace(/^\//, ""), apps)
    const table = new URL("styles.json", module).href
    // An app with no styles has none there; a server that went away says so, and nothing is drawn unstyled.
    const styles = async (/** @type {Response} */ response) => {
      if (response.ok) take(await response.text())
      // The edge says why as RFC 9457 Problem Details (`core/edge/status.ts`).
      else if (response.status >= 500) throw unavailable((await response.json().catch(() => ({}))).detail ?? "Can't reach your network")
    }
    if (!loaded.has(table)) loaded.set(table, fetch(table).then(styles, (error) => Promise.reject(unavailable("Can't reach your network", error))))
    try {
      await loaded.get(table)
    } catch (error) {
      // Not kept, so asking again (the page's request machine, or Try Again) fetches it again.
      loaded.delete(table)
      throw error
    }
    return module.href
  }
}

/**
 * What a fetch that wasn't answered throws, saying `message`, in place of the browser's bare "Failed to fetch" or an
 * unstyled screen: UNAVAILABLE, as `google.rpc.Status` has it (`core/ui/src/request.ts`), which the page's request
 * machine asks again.
 * @param {string} message @param {unknown} [cause]
 */
function unavailable(message, cause) {
  return Object.assign(new Error(message, { cause }), { status: { code: 14, message } })
}

/// What the frame's page asked its client itself (a frame's place), by its id, each answered here, not by the page.
/** @type {Map<string, (result: any) => void>} */
const asking = new Map()
/** @param {any} data → whether it answered what this asked. */
const answered = (data) => {
  const done = typeof data?.id === "string" && data.method === undefined && asking.get(data.id)
  if (done) (asking.delete(data.id), done(data.result))
  return Boolean(done)
}

/**
 * The frames of the page drawn here (`Frame`), each another app's page whose JS runs in a frame of its own of this
 * one's, unseen: where its client says it is (`one/frame`), as a native host starts a frame's page in a sandbox of its
 * own (`clients/app/src/native`). What it gives and hears passes between it and its screen, by its frame's node.
 * @param {any} renderer @param {(message: object) => void} post its client's
 */
function frames(renderer, post) {
  /** @type {Map<number, { iframe: HTMLIFrameElement, frame?: string, src: string }>} */
  const shown = new Map()
  const ask = (/** @type {string} */ method, /** @type {object} */ params) =>
    new Promise((resolve) => {
      const id = `frame:${crypto.randomUUID()}`
      asking.set(id, resolve)
      post({ jsonrpc: "2.0", id, method, params })
    })
  const to = (/** @type {number} */ node, /** @type {object} */ message) => shown.get(node)?.iframe.contentWindow?.postMessage(message, "*")
  addEventListener("message", ({ source, data }) => {
    const [node, one] = [...shown].find(([, one]) => source && one.iframe.contentWindow === source) ?? []
    if (node === undefined || !one) return
    if (data?.one === "page") renderer.framed(node, one.src, data.base, data.styles)
    else if (data?.one === "posted") renderer.frame_posted(node, data.calls, data.ran, data.framing)
    else if (data?.one === "started") renderer.frame_started(node, data.error)
    else if (data?.one === "heard") renderer.frame_message(node, data.message)
    else if (data?.one === "styles") renderer.component(data.styles)
    else if (data?.one === "timers") renderer.timers(node, data.timers)
  })
  return {
    frame: async (/** @type {[number, string, string | null]} */ [node, src, subject]) => {
      const iframe = document.createElement("iframe")
      shown.set(node, { iframe, src })
      const { url, sandbox, frame } = await ask("one/frame", { src, ...(subject && { subject }) })
      if (shown.get(node)?.iframe !== iframe) return void ask("one/frame", { forget: frame })
      Object.assign(shown.get(node) ?? {}, { frame })
      iframe.setAttribute("sandbox", sandbox)
      iframe.setAttribute("aria-hidden", "true")
      Object.assign(iframe.style, { position: "fixed", width: "0", height: "0", border: "0", opacity: "0", pointerEvents: "none" })
      iframe.src = url
      document.body.append(iframe)
    },
    unframe: (/** @type {number} */ node) => {
      const one = shown.get(node)
      shown.delete(node)
      one?.iframe.remove()
      if (one?.frame) void ask("one/frame", { forget: one.frame })
    },
    frameCall: (/** @type {[number, string, unknown]} */ [node, to_, message]) => to(node, { one: "call", to: to_, message }),
    frameAsk: (/** @type {[number, unknown]} */ [node, message]) => to(node, { one: "ask", message }),
    frameFrame: (/** @type {[number, number]} */ [node, time]) => to(node, { one: "frame", time }),
  }
}

/**
 * A frame's page, `page`, run here for the frame's page that draws it (`frames`): its JS gives its host what it would
 * give a native host's (`globalThis.mutations`, `host.post`), which is passed to that page, a turn's at once, with how
 * many of the calls it was sent it's run, as the frame that draws it calls it (`ui.event`, `ui.message`) with what
 * its screen says. What it asks its client goes to its client as this frame's, by its number, and what its client
 * says comes back through its screen. Its `requestAnimationFrame` is its screen's, as a native host's page's is.
 * @param {URL} page @param {Promise<string>} pageHtml @param {string} framed its number
 */
async function frame(page, pageHtml, framed) {
  const drawing = parent
  /** @type {unknown[][]} */
  let calls = []
  let [ran, due] = [0, false]
  /** @type {Map<number, FrameRequestCallback>} */
  const asked = new Map()
  let next = 1
  const give = () => {
    due = false
    drawing.postMessage({ one: "posted", calls: calls.splice(0), ran, framing: asked.size > 0 }, "*")
  }
  const soon = () => void (due || ((due = true), queueMicrotask(give)))
  const push = (/** @type {unknown[]} */ call) => (calls.push(call), soon())
  // A value as JSON's data model, as a native host's sandbox reads one: what holds itself is the page's error.
  const plain = (/** @type {unknown} */ value) => {
    const json = JSON.stringify(value)
    return json === undefined ? null : JSON.parse(json)
  }
  Object.assign(globalThis, {
    mutations: {
      create: (/** @type {number} */ id, /** @type {string} */ type, /** @type {string} */ value) => push(["create", id, type, value ?? null]),
      set: (/** @type {number} */ id, /** @type {string} */ name, /** @type {unknown} */ value) => push(["set", id, name, plain(value)]),
      insert: (/** @type {number} */ parent, /** @type {number} */ id, /** @type {number | undefined} */ before) => push(["insert", parent, id, before ?? null]),
      remove: (/** @type {number} */ parent, /** @type {number} */ id) => push(["remove", parent, id]),
      drop: (/** @type {number} */ id) => push(["drop", id]),
      frame: false,
      list: 2,
      video: false,
    },
    host: { post: (/** @type {object} */ message) => push(["post", JSON.stringify(message)]), component: styled(page, (styles) => drawing.postMessage({ one: "styles", styles }, "*")) },
    requestAnimationFrame: (/** @type {FrameRequestCallback} */ callback) => (asked.set(next, callback), soon(), next++),
    cancelAnimationFrame: (/** @type {number} */ number) => void asked.delete(number),
  })
  timed((timers) => drawing.postMessage({ one: "timers", timers }, "*"))
  addEventListener("message", ({ source, data }) => {
    if (source === drawing && data?.one === "call") {
      try {
        /** @type {any} */ (globalThis).ui?.[data.to]?.(data.message)
      } catch (error) {
        push(["threw", String(/** @type {Error} */ (error)?.stack ?? error)])
      }
      ran++
      soon()
    } else if (source === drawing && data?.one === "ask") top?.postMessage({ ...data.message, frame: framed }, "*")
    else if (source === drawing && data?.one === "frame") {
      const due = [...asked.values()]
      asked.clear()
      for (const callback of due) callback(data.time)
      soon()
    } else if (source === top) drawing.postMessage({ one: "heard", message: data }, "*")
  })
  try {
    const { base, script } = mapped(page, await pageHtml)
    const styles = await (await fetch(new URL("styles.json", base))).text()
    drawing.postMessage({ one: "page", base: base.href, styles }, "*")
    await import(new URL(script, base).href)
    give()
    drawing.postMessage({ one: "started" }, "*")
  } catch (error) {
    drawing.postMessage({ one: "started", error: String(/** @type {Error} */ (error)?.stack ?? error) }, "*")
  }
}

/**
 * The page's timers that a picture waits for, as a native host's JS thread keeps them (`setTimeout`, and its clear):
 * each when it's due (`Date.now()`'s, the same in every frame), told to `told` as they change and once each has run,
 * which a test's `settle` waits for (`Thread::timers`): on a fast GPU a picture was taken before a skeleton showed,
 * a blink after it was made. Only those of a second or less, by which a page reveals or settles what it shows: a later
 * one is a state that comes in seconds (a toast going, a retry), which a scene waits for itself (`wait`), as the
 * browser's clock, unlike a headless renderer's, can't be stepped. → the browser's own timers and frames.
 * @param {(timers: number[]) => void} told
 * @param {boolean} stepped the page's timers and frames are on the renderer's clock, which a test steps (`stepping`),
 * told to none of the timers
 * @param {(asking: boolean) => void} framing whether the page has asked for a frame that hasn't come, where it's stepped
 */
function timed(told, stepped = false, framing = (/** @type {boolean} */ _asking) => {}) {
  const browser = {
    setTimeout: setTimeout.bind(globalThis),
    clearTimeout: clearTimeout.bind(globalThis),
    requestAnimationFrame: requestAnimationFrame.bind(globalThis),
    cancelAnimationFrame: cancelAnimationFrame.bind(globalThis),
  }
  /** @type {Map<number, number>} */
  const timers = new Map()
  const tell = () => told([...timers.values()])
  if (stepped) {
    /** @type {Map<number, { at: number, callback: unknown, args: unknown[], every?: number }>} */
    const waiting = new Map()
    /** The page's frames it's asked for, which come at each refresh of a 60 Hz display, on the clock, as the headless renderer's. */
    /** @type {Map<number, FrameRequestCallback>} */
    const frames = new Map()
    const refresh = 1000 / 60
    let [now, handles, framed] = [0, 0, -1]
    // Its time is on the clock too, as a native host's is: the instant it opened at (a test fixes it) and the clock's time since, so a countdown or
    // "1 minute ago" reads the same a step on as it does there.
    const opened = Date.now()
    const Stepped = class extends Date {
      constructor(/** @type {any[]} */ ...args) {
        // @ts-ignore a Date given nothing is now, and given anything is that
        args.length ? super(...args) : super(opened + now)
      }
      static now() {
        return opened + now
      }
    }
    Object.assign(globalThis, {
      Date: Stepped,
      requestAnimationFrame: (/** @type {FrameRequestCallback} */ callback) => (frames.set(++handles, callback), framing(true), handles),
      cancelAnimationFrame: (/** @type {number} */ handle) => (frames.delete(handle), framing(frames.size > 0)),
      setTimeout: (/** @type {unknown} */ callback, /** @type {unknown} */ delay, /** @type {unknown[]} */ ...args) => (waiting.set(++handles, { at: now + Math.max(0, Number(delay) || 0), callback, args }), handles),
      clearTimeout: (/** @type {number} */ handle) => void waiting.delete(handle),
      setInterval: (/** @type {unknown} */ callback, /** @type {unknown} */ delay, /** @type {unknown[]} */ ...args) => {
        const every = Math.max(1, Number(delay) || 0)
        return waiting.set(++handles, { at: now + every, callback, args, every }), handles
      },
      clearInterval: (/** @type {number} */ handle) => void waiting.delete(handle),
    })
    return {
      ...browser,
      /** In how many ms the next timer or frame is due. */
      next: () => {
        const frame = frames.size ? refresh - (now % refresh) : Infinity
        return Math.min(frame < 0.001 ? frame + refresh : frame, ...[...waiting.values()].map((timer) => timer.at - now))
      },
      /** The page's clock moves on `ms`, each timer due running at its own time, and `settled` before the next, so what it
       * asked of its client is answered, as it is natively, where the client's answer came by a real round trip. */
      move: async (/** @type {number} */ ms, /** @type {() => Promise<unknown>} */ settled) => {
        now += ms
        for (;;) {
          const due = [...waiting].filter(([, timer]) => timer.at <= now).sort((a, b) => a[1].at - b[1].at)[0]
          if (!due) {
            // At a refresh, the frames the page asked for run, each given the time, and what they ask is the next's.
            const refreshed = Math.round(now / refresh)
            if (!frames.size || Math.abs(now - refreshed * refresh) > 0.001 || refreshed === framed) return
            framed = refreshed
            const asked = [...frames]
            frames.clear()
            for (const [, callback] of asked) {
              try {
                callback(now)
              } catch (error) {
                reportError(error)
              }
            }
            framing(frames.size > 0)
            await new Promise((done) => browser.setTimeout(done, 0))
            await settled()
            continue
          }
          if (due[1].every) due[1].at += due[1].every
          else waiting.delete(due[0])
          try {
            if (typeof due[1].callback === "function") due[1].callback(...due[1].args)
          } catch (error) {
            reportError(error)
          }
          await new Promise((done) => browser.setTimeout(done, 0))
          await settled()
        }
      },
    }
  }
  Object.assign(globalThis, {
    setTimeout: (/** @type {unknown} */ callback, /** @type {unknown} */ delay, /** @type {unknown[]} */ ...args) => {
      const ms = Math.max(0, Number(delay) || 0)
      const handle = browser.setTimeout(() => {
        timers.delete(handle)
        try {
          if (typeof callback === "function") callback(...args)
        } finally {
          tell()
        }
      }, ms)
      if (ms <= 1000) {
        timers.set(handle, Date.now() + ms)
        tell()
      }
      return handle
    },
    clearTimeout: (/** @type {number} */ handle) => (timers.delete(handle) && tell(), browser.clearTimeout(handle)),
  })
  return browser
}

/**
 * The inspector's `clock` for a page whose timers are on the renderer's clock (`timed`): a step moves the renderer's
 * clock and the page's timers together, in pieces ending at each timer's time, so a timer runs with the renderer's frames
 * where it was due.
 * @param {(request: object) => Promise<any>} inspect
 * @param {{ next?: () => number, move?: (ms: number, settled: () => Promise<unknown>) => Promise<void> }} page
 */
function stepping(inspect, page) {
  return async (/** @type {{ step?: number }} */ request) => {
    if (request.step === undefined || !page.next || !page.move) return inspect({ op: "clock", ...request })
    let [left, answer, moving] = [Math.max(0, request.step), undefined, true]
    // The page's JS answers what the renderer tells it in the frame that tells it (a `transitionend` that sets its names
    // fading in), as a native host's display ticks its windows: a frame at each refresh while anything moves, where a
    // step in one piece drew one frame at its end, and what began there had no time left to run.
    const settled = async () => {
      const { pending } = await inspect({ op: "settle", deadline: 120000, unanswered: /** @type {any} */ (globalThis).inspector.unanswered })
      moving = pending.some((/** @type {{ kind: string }} */ one) => one.kind === "transition" || one.kind === "animation")
    }
    do {
      const piece = Math.min(page.next(), left, moving ? 1000 / 60 : Infinity)
      answer = await inspect({ op: "clock", ...request, step: piece })
      await page.move(piece, settled)
      await settled()
      left -= piece
    } while (left > 0)
    return answer
  }
}

/**
 * What the page asks its client, but its sounds (`play`), which this frame plays itself (sound.js), as a native host's
 * client plays them: the file named from the page's, answered once it's playing.
 * @param {any} renderer @param {URL} base the page's @param {(message: any) => void} post its client's
 */
function playing(renderer, base, post) {
  return (/** @type {{ id?: unknown, method?: string, params?: any }} */ message) => {
    if (message.method !== "one/play") return post(message)
    const answer = (/** @type {object} */ body) => renderer.message({ jsonrpc: "2.0", id: message.id, ...body })
    import("./sound.js")
      .then(({ play }) => play(new URL(message.params.src, base)))
      .then(() => answer({ result: {} }), (error) => answer({ error: { code: -32000, message: String(error?.message ?? error) } }))
  }
}

/**
 * What a page shown in a browser's tab by itself asks, with no client around it: it's answered here, as a browser
 * answers a web page, with nothing but what the page is (`ui/initialize`), and a web address it opens, in a tab of its
 * own. It reaches anything else itself, as a web page does (`fetch`, `navigator.credentials`).
 * @param {any} renderer
 */
function alone(renderer) {
  return (/** @type {{ id?: unknown, method?: string, params?: any }} */ message) => {
    if (message.id === undefined) return
    const answer = (/** @type {object} */ body) => queueMicrotask(() => renderer.message({ jsonrpc: "2.0", id: message.id, ...body }))
    // The camera is this page's own to ask for, as it's by itself (scan-code.js), where an app's frame in the web client
    // asks the client's (`bridge.js`).
    if (message.method === "ui/initialize") {
      return void import("./scan-code.js").then(({ hasCamera }) => hasCamera()).then((code) => answer({ result: { protocolVersion: "2026-01-26", hostInfo: { name: location.host, version: "1" }, hostCapabilities: {}, hostContext: { platform: "web", deviceCapabilities: { code } } } }))
    }
    if (message.method === "one/scan-code") {
      return void import("./scan-code.js").then(({ scanCode }) => scanCode()).then(
        (text) => answer({ result: text ? { text } : {} }),
        (error) => answer({ error: { code: error.code ?? -32000, message: String(error?.message ?? error) } }),
      )
    }
    if (message.method === "ping") return answer({ result: {} })
    if (message.method === "ui/open-link" && /^https?:/.test(message.params?.url ?? "")) return (open(message.params.url, "_blank", "noopener"), answer({ result: {} }))
    answer({ error: { code: -32601, message: `This page has no client to ask ${message.method}` } })
  }
}

/**
 * What the page is drawn on, made in the document once it's there: the canvas, what a screen reader reads where each
 * part is drawn (semantics.js), and what's selected of a text that isn't a field, mirrored for the browser's own Copy.
 */
async function made() {
  if (document.readyState === "loading") await new Promise((loaded) => addEventListener("DOMContentLoaded", loaded, { once: true }))
  document.head.append(
    Object.assign(document.createElement("style"), {
      textContent: `
        html, body { margin: 0; height: 100%; overflow: hidden; color-scheme: light dark; }
        canvas { display: block; width: 100%; height: 100%; touch-action: none; outline: none; }
        /* See-through to the pointer. */
        #semantics { position: absolute; inset: 0; overflow: hidden; pointer-events: none; color: transparent; }
        #semantics * { pointer-events: none; }
        /* The real field typed through (text-input.js) shows nothing of its own, its selection neither, as Flutter web's. */
        .field::selection { background: transparent; color: transparent; }
        /* Unseen: off the page, or under the pointer for its menu. */
        #selection { position: fixed; left: -9999px; top: 0; margin: 0; font-size: 16px; white-space: pre; color: transparent; pointer-events: none; user-select: text; }
        #selection::selection { background: transparent; color: transparent; }`,
    }),
  )
  const canvas = Object.assign(document.createElement("canvas"), { tabIndex: 0 })
  const reading = Object.assign(document.createElement("div"), { id: "semantics" })
  const selection = Object.assign(document.createElement("div"), { id: "selection" })
  for (const hidden of [canvas, selection]) hidden.setAttribute("aria-hidden", "true")
  document.body.append(canvas, reading, selection)
  return { canvas, selection, reading }
}
