defmodule Chrome do
  @moduledoc """
  Chrome: Google Chrome in a container of the Containers app, of its image `desktop`, headed on that container's
  display, and driven by Microsoft's Playwright MCP server, which runs beside it and reaches it over its DevTools
  Protocol. Its tools are that server's, named as it names them without `browser_`, and each takes the browser's
  `session`.

  On a machine that has the wall (the Sandbox app's) and runs Chrome's service (`Chrome.Browser`), which is each Linux
  one and each Mac, a browser is not a container but Google Chrome behind that wall, with the same Playwright MCP server beside it,
  outside, driving it over its DevTools Protocol; its record says which server it's on (`server`). Everything below
  that says container is for a machine that has none of that. A browser that's behind the wall is stopped with
  `close`, its profile with it, and left alone to stop by itself once it's gone unused.

  A session is a container, `chrome-<session>` or `chrome.2-<session>`, created through Containers' tools for whoever
  opened it, so whose it is and who reaches it is what Containers says, and Containers stops it once it's gone unused
  for its `idle_hours`. Which of the two it is, and the MCP server's own session id, are a record in the app's own
  artifact, `browsers/<whose>/<session>`; with none it's the first.

  Opening a stopped one carries its user data dir on into a new container, under its other name, so on the image as
  it is now. That's steps, each saved in its record before it's taken, so a call that fails carries on from there the
  next time it's opened: `packing` (its Chrome started and quit, its user data dir packed in its container),
  `moving` (a new container made, and the user data dir copied into it), `starting` (Chrome started in the new one,
  and the old one removed), then `running`. The old container is removed only once the new one has the user data
  dir, so nothing that fails loses it. A container with no browser in it to carry on, one Podman left wedged or dead
  while it says `running`, or one made and never started, is removed and the browser starts again in a new one, as
  `open` does with none. A browser that couldn't start leaves no container or record, so `open` with its session starts
  again.

  A browser's profile is its user data dir, `/root/.chromium` in its container. As one is created it offers
  `chrome.starting`, for an app to hand it a user data dir to start from: a blob in the bucket, by a link and the key
  it's sealed with, which Chrome fetches into its container with Containers' `download`. An app that keeps one
  takes it with `quit`, which leaves a gzipped tarball of it in the container for the app to send with Containers'
  `upload`, and as a browser closes it offers `chrome.closing`, for that app to refuse while it hasn't. No hook moves
  a profile's bytes, which take longer than a hook has, and no tool's result carries them.

  A running browser is a screen in Computer Use, as every container with a display is, and `screen` acts on it for an
  app that lets its person use the browser: to sign in, or to get an agent past a captcha.

  A secret on a page, or in a file the browser downloaded, goes to whoever keeps it by `upload`, as a profile does:
  what each element holds is written to a file in the container by Playwright's `browser_evaluate` (its `filename`),
  so it's never in the server's answer, gathered into one JSON file there, and sent sealed by Containers' `upload`. The
  file goes once it's sent, and the download once it's taken from. `snapshot` blots out what password fields and the
  elements taken hold, so an agent doesn't read them back, and every tool that answers with the page's text what's
  shaped like a secret, by Gitleaks' rules (`Chrome.Secrets`).
  """
  @behaviour OneCore.App
  alias OneCore.{Artifact, Call, Service}

  @port 8931
  @user_data "/root/.chromium"
  # Where a user data dir is handed over, as a gzipped tarball, in the browser's container.
  @tarball "/tmp/user-data.tar.gz"
  # Starts Chrome (the image's `browser`), at the page given or a new tab, and the MCP server beside it: HTTP on the container's
  # interfaces, from whatever host `request` names it by, on Chrome's DevTools Protocol, with one browser context
  # that every MCP session shares, so a session started again finds the same pages. Neither is the container's own
  # command, so each is started in a session of its own, to keep running once this has. It waits, for up to 20
  # seconds, until the MCP server answers on its port, which takes a second or two after it starts, so a request
  # made once Chrome is open finds it listening.
  @launch ~s(setsid browser "$@" </dev/null >/dev/null 2>&1 & ) <>
            ~s(setsid playwright-mcp --port #{@port} --host 0.0.0.0 --allowed-hosts '*' ) <>
            ~s(--cdp-endpoint http://127.0.0.1:9222 --shared-browser-context </dev/null >/tmp/mcp.log 2>&1 & ) <>
            ~s[for i in $(seq 80); do curl -s -o /dev/null http://127.0.0.1:#{@port}/ && exit 0; sleep 0.25; done; ] <>
            ~s[echo "nothing listens on port #{@port} after 20 seconds" >&2; exit 1]
  # Quits Chrome as a person would, over its DevTools Protocol (Browser.close), so it writes everything down, which
  # a signal doesn't wait for. Once it has (or, after 10 seconds, it's killed, as are its helpers) packs what of its
  # user data dir travels: `Local State` and the profile, `Default`, without its caches. The rest is what Chrome
  # downloads by itself (its components, tens of MB). A Service Worker's ScriptCache stays: it's the only copy of an
  # extension's background script.
  @pack ~s"""
  main=$(pgrep -o -f -- '[-]-user-data-dir=#{@user_data}')
  node -e 'const ws = new WebSocket(process.argv[1]); ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Browser.close" }))' \\
    "$(curl -s 127.0.0.1:9222/json/version | sed -n 's/.*"webSocketDebuggerUrl": "\\(.*\\)".*/\\1/p')" &
  for i in $(seq 100); do kill -0 "$main" 2>/dev/null || break; sleep 0.1; done
  pkill -9 -f -- '[-]-user-data-dir=#{@user_data}'
  sed -i 's/"exit_type":"Crashed"/"exit_type":"Normal"/' #{@user_data}/Default/Preferences 2>/dev/null
  cd #{@user_data} && tar -czf #{@tarball} --anchored --warning=no-file-changed \\
    --exclude='./Default/Cache' --exclude='./Default/Code Cache' --exclude='./Default/GPUCache' \\
    --exclude='./Default/DawnGraphiteCache' --exclude='./Default/DawnWebGPUCache' \\
    --exclude='./Default/Service Worker/CacheStorage' './Local State' ./Default
  """
  @session %{type: "string", pattern: "^[a-z0-9][a-z0-9_.-]*$", description: "the browser, by the name `open` gave it"}
  @target %{type: "string", description: "the element: its ref from the snapshot, like e12, or a unique selector"}
  @element %{type: "string", description: "the element in a few words, as a person would name it"}
  # What Playwright's MCP server answered, as its text.
  @said %{
    type: "object",
    properties: %{text: %{type: "string", description: "What Playwright said, the page's state and the result among it"}},
    required: ["text"]
  }

  # Where `upload` gathers what it sends: Playwright's MCP server writes a file only under its own folder.
  @saving "/tmp/.playwright-mcp"
  # Where Chrome saves what it downloads.
  @downloads "/root/Downloads"
  # What an element holds, as `upload` takes it, marking it as taken so `snapshot` blots it out from then on.
  @take """
  (e) => {
    e.setAttribute("data-one-saved", "")
    return (e instanceof HTMLInputElement || e instanceof HTMLTextAreaElement || e instanceof HTMLSelectElement ? e.value : e.innerText).trim()
  }
  """
  # What `snapshot` blots out: what password fields and the elements taken hold, but what's too short to be a secret.
  @hidden """
  () => [...document.querySelectorAll("input[type=password], [data-one-saved]")]
    .map((e) => (e instanceof HTMLInputElement || e instanceof HTMLTextAreaElement ? e.value : e.innerText).trim())
    .filter((value) => value.length >= 4)
  """
  # Gathers what `upload` sends, given its nonce and what to take, into one JSON file, {site, values}: each field from
  # the file Playwright wrote for it, or from the download, the whole of it or a value in its JSON at a dotted path. It
  # says only what's wrong in its own words, never what it read, and leaves only the gathered file.
  @gather """
  const fs = require("fs")
  const [nonce, spec] = process.argv.slice(1)
  const { download, fields } = JSON.parse(spec)
  const saving = process.env.SAVING || "#{@saving}"
  const downloads = process.env.DOWNLOADS || "#{@downloads}"
  const piece = (name) => `${saving}/one-save-${nonce}-${name}`
  class Said extends Error {}
  try {
    const read = (name) => JSON.parse(fs.readFileSync(piece(name), "utf8"))
    const file = download && `${downloads}/${download}`
    if (file && !fs.existsSync(file)) {
      const there = fs.existsSync(downloads) ? fs.readdirSync(downloads) : []
      throw new Said(`There's no ${download} in the browser's downloads. ${there.length ? `There's ${there.join(", ")}.` : "It has none."}`)
    }
    const whole = file && fs.readFileSync(file, "utf8")
    const values = {}
    for (const [name, { json }] of Object.entries(fields)) {
      let value = file ? whole : read(`f-${name}`)
      if (file && json) {
        try { value = JSON.parse(whole) } catch { throw new Said(`${download} isn't JSON.`) }
        for (const key of json.split(".")) value = value?.[key]
        if (value === undefined || value === null) throw new Said(`${download} has no ${json}.`)
        if (typeof value !== "string") value = JSON.stringify(value)
      }
      if (typeof value !== "string" || value.trim() === "") throw new Said(`What's there for ${name} is empty.`)
      values[name] = value
    }
    const all = JSON.stringify({ site: read("site"), values })
    if (Buffer.byteLength(all) > 65536) throw new Said("That's more than 64 KB, more than a secret is.")
    fs.writeFileSync(piece("all"), all, { mode: 0o600 })
  } catch (e) {
    console.error(e instanceof Said ? e.message : `Couldn't gather it (${e.code ?? e.name}).`)
    process.exitCode = 1
  } finally {
    for (const name of fs.readdirSync(saving))
      if (name.startsWith(`one-save-${nonce}-`) && name !== `one-save-${nonce}-all`) fs.rmSync(`${saving}/${name}`, { force: true })
  }
  """

  # What `screen` does to a browser behind the wall: its page's DevTools Protocol, as Node speaks it (its own WebSocket and
  # fetch), the way Computer Use's actions would go to a display. Each run does one action to the browser's first page
  # and prints a JSON answer. A key is named as xdotool names it (ctrl+l, Return), as a screen's other kinds are.
  @screen """
  const [base, action, raw] = process.argv.slice(1)
  const inputs = JSON.parse(raw)
  const keys = { return: "Enter", enter: "Enter", escape: "Escape", tab: "Tab", backspace: "Backspace", delete: "Delete", up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight", home: "Home", end: "End", page_up: "PageUp", page_down: "PageDown", space: " " }
  const codes = { Enter: 13, Escape: 27, Tab: 9, Backspace: 8, Delete: 46, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, Home: 36, End: 35, PageUp: 33, PageDown: 34, " ": 32 }
  const buttons = { left: "left", middle: "middle", right: "right" }
  ;(async () => {
    const pages = (await (await fetch(base + "/json/list")).json()).filter((t) => t.type === "page")
    if (!pages.length) throw new Error("the browser has no page open")
    const ws = new WebSocket(pages[0].webSocketDebuggerUrl.replace(/^ws:\\/\\/[^/]+/, base.replace(/^http/, "ws")))
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error("couldn't reach the page")) })
    let id = 0
    const waiting = new Map()
    ws.onmessage = (m) => { const r = JSON.parse(m.data); const w = waiting.get(r.id); if (w) { waiting.delete(r.id); r.error ? w.reject(new Error(r.error.message)) : w.resolve(r.result) } }
    const send = (method, params = {}) => new Promise((resolve, reject) => { waiting.set(++id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })) })
    const mouse = (type, x, y, extra = {}) => send("Input.dispatchMouseEvent", { type, x, y, ...extra })
    const key = async (name) => {
      const parts = name.split("+")
      const last = parts.pop()
      const modifiers = parts.reduce((m, p) => m | ({ alt: 1, ctrl: 2, control: 2, meta: 4, super: 4, shift: 8 }[p.toLowerCase()] || 0), 0)
      const named = keys[last.toLowerCase()] || last
      const text = named.length === 1 && !(modifiers & 6) ? named : undefined
      const base = { key: named, code: named.length === 1 ? (/[a-z]/i.test(named) ? "Key" + named.toUpperCase() : named) : named, windowsVirtualKeyCode: codes[named] || named.toUpperCase().charCodeAt(0), modifiers }
      await send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", ...base, text })
      await send("Input.dispatchKeyEvent", { type: "keyUp", ...base })
    }
    let out = {}
    switch (action) {
      case "screenshot": out = { png: (await send("Page.captureScreenshot", { format: "png" })).data }; break
      case "size": out = await send("Runtime.evaluate", { expression: "({ width: innerWidth, height: innerHeight })", returnByValue: true }).then((r) => r.result.value); break
      case "move": await mouse("mouseMoved", inputs.x, inputs.y); break
      case "click": case "double_click": {
        const button = buttons[inputs.button || "left"]
        await mouse("mouseMoved", inputs.x, inputs.y)
        for (let n = 1; n <= (action === "click" ? 1 : 2); n++) {
          await mouse("mousePressed", inputs.x, inputs.y, { button, clickCount: n })
          await mouse("mouseReleased", inputs.x, inputs.y, { button, clickCount: n })
        }
        break
      }
      case "drag": {
        const [first, ...rest] = inputs.path
        await mouse("mouseMoved", first.x, first.y)
        await mouse("mousePressed", first.x, first.y, { button: "left", clickCount: 1 })
        for (const p of rest) await mouse("mouseMoved", p.x, p.y, { button: "left", buttons: 1 })
        const end = rest[rest.length - 1]
        await mouse("mouseReleased", end.x, end.y, { button: "left", clickCount: 1 })
        break
      }
      case "scroll": {
        const notch = 100 * (inputs.amount || 5)
        const delta = { up: [0, -notch], down: [0, notch], left: [-notch, 0], right: [notch, 0] }[inputs.direction]
        await mouse("mouseWheel", inputs.x, inputs.y, { deltaX: delta[0], deltaY: delta[1] })
        break
      }
      case "type": await send("Input.insertText", { text: inputs.text }); break
      case "key": for (const name of inputs.keys.split(/\\s+/).filter(Boolean)) await key(name); break
      case "resize": await send("Emulation.setDeviceMetricsOverride", { width: inputs.width, height: inputs.height, deviceScaleFactor: 1, mobile: false }); break
      default: throw new Error(action + " isn't an action of a browser's screen")
    }
    process.stdout.write(JSON.stringify(out), () => process.exit(0))
  })().catch((e) => { console.error(e.message); process.exit(1) })
  """

  @impl true
  def icon, do: "icon.png"

  # Its data is everyone's together, each person's browsers kept apart by who they're for (`browsers/<who>/`).
  @impl true
  def own, do: :installed

  @impl true
  def requires, do: %{"core" => ">= 0.22.18", "containers" => "to run each browser in a container", "sandbox" => "to run each browser behind the wall", "webrtc" => "to show a browser's screen live"}

  @impl true
  def offers do
    [
      %{
        name: "starting",
        kind: :mutate,
        description:
          "A browser is about to start for the first time, for whoever the call is for: its `session`, `description`, " <>
            "the `url` it opens, its `container`, as Containers' tools name it, and `user_data`, nil. An app that has " <>
            "a user data dir for it answers %{\"user_data\" => %{\"link\" => link, \"key\" => key}}: a link that reads a " <>
            "blob of a gzipped tarball of the folder's contents, as Containers' `upload` sent it, and its key. Chrome " <>
            "fetches it (Containers' `download`) and the browser starts from it."
      },
      %{
        name: "closing",
        kind: :validate,
        description:
          "A browser is about to be closed with `close`, its container removed with its user data dir: its " <>
            "`session`, `description` and `container`. An app that keeps the user data dir and hasn't yet (`quit`, " <>
            "then Containers' `upload`) refuses, saying how it's kept: the browser then stays as it was, and `close` " <>
            "says why."
      }
    ]
  end

  @impl true
  def tools do
    [
      %{
        name: "open",
        task_support: :optional,
        description:
          "Open a browser: a Google Chrome of yours, signed in to nothing, behind the wall on a Linux machine or a Mac, or in a " <>
            "container on any other. Opening one that's open already, or that was stopped after going unused, carries on " <>
            "with it. It takes a second or two, or about a minute in the minute after Chrome first starts on a machine, " <>
            "which fetches Chrome then (a container's image builds then).",
        inputs:
          object(
            %{
              description: %{type: "string", description: "what it's for, in a few words"},
              url: %{type: "string", description: "the page to open"},
              machine: %{type: "string", description: "the machine to run it on, by its name (`services` lists them); default this one, or the first that's on. A browser stays on the machine it was started on"}
            },
            [
            "description"
          ]),
        outputs: %{
          type: "object",
          properties: %{session: @session, text: %{type: "string", description: "What navigating to url said, if it was given"}},
          required: ["session"]
        }
      },
      %{
        name: "list",
        read_only: true,
        description: "Your browsers: each one's session, what it's for, its state (running or exited), its machine, and when it was created and last used (ms since 1970).",
        inputs: %{type: "object", properties: %{}},
        outputs: %{
          type: "object",
          properties: %{
            browsers: %{
              type: "array",
              items: %{
                type: "object",
                properties: %{
                  session: @session,
                  description: %{type: ["string", "null"], description: "What it's for"},
                  state: %{type: "string", description: "running or exited"},
                  machine: %{type: ["string", "null"]},
                  created: %{type: "integer", description: "In milliseconds since 1970"},
                  last_used: %{type: "integer", description: "In milliseconds since 1970"}
                },
                required: ["session", "description", "state", "machine", "created", "last_used"]
              }
            }
          },
          required: ["browsers"]
        }
      },
      %{
        name: "quit",
        description:
          "For an app that keeps a browser's user data dir: quit its Chrome as a person would, so it writes everything " <>
            "down, and pack its user data dir without caches into a gzipped tarball in its container, for Containers' " <>
            "`upload`. The container stays, with Chrome stopped, until `close`.",
        inputs: object(),
        outputs: %{
          type: "object",
          properties: %{
            session: @session,
            container: %{type: ["string", "null"], description: "Its container, as Containers' tools name it; null for a browser behind the wall, whose tarball `send` sends"},
            user_data: %{type: "string", description: "The tarball's path, in its container, or on its machine"},
            size: %{type: "integer", description: "The tarball's size in bytes"}
          },
          required: ["session", "container", "user_data", "size"]
        }
      },
      %{
        name: "upload",
        description:
          "For an app's code, which keeps secrets: send what elements on the page hold, or what's in a file the " <>
            "browser downloaded, to the bucket by `link`, which writes one blob, sealed with `key`, as one JSON " <>
            "object: {site, values}, `site` the page's host and `values` each field's, by its name. Never through a " <>
            "tool's result. The download is deleted from the browser once it's sent.",
        inputs:
          object(
            %{
              link: %{type: "object", description: "Where it goes: a link that writes one blob"},
              key: %{type: "string", contentEncoding: "base64", description: "The 32-byte key it's sealed with, made for this one blob"},
              download: %{type: "string", description: "A file the browser downloaded, by its name, to take the fields from"},
              fields: %{
                type: "object",
                description: "What to take, by the field's name: {\"client_secret\": {\"target\": \"e12\"}}, or with `download`, {\"client_secret\": {\"json\": \"web.client_secret\"}}",
                minProperties: 1,
                additionalProperties: %{
                  type: "object",
                  properties: %{
                    target: Map.put(@target, :description, "the element that holds it: its ref from the snapshot, like e12, or a unique selector"),
                    json: %{type: "string", description: "with `download`, where it is in the file's JSON, like web.client_secret; the whole file if left out"}
                  }
                }
              }
            },
            ["link", "key", "fields"]
          ),
        outputs: %{
          type: "object",
          properties: %{session: @session, size: %{type: "integer", description: "What was sent, in bytes"}},
          required: ["session", "size"]
        }
      },
      %{
        name: "send",
        description:
          "For an app that keeps a browser's user data dir, of one that's behind the wall (`quit` gave no container): send the tarball `quit` packed to the bucket by `link`, sealed with `key`, as Containers' `upload` does of a container's.",
        inputs:
          object(
            %{
              link: %{type: "object", description: "Where it goes: a link that writes one blob"},
              key: %{type: "string", contentEncoding: "base64", description: "The 32-byte key it's sealed with, made for this one blob"}
            },
            ["link", "key"]
          ),
        outputs: %{type: "object", properties: %{session: @session, size: %{type: "integer", description: "What was sent, in bytes"}}, required: ["session", "size"]}
      },
      %{
        name: "close",
        description: "Close a browser and remove its container, for good. One that's gone already is closed.",
        inputs: object(),
        outputs: %{type: "object", properties: %{session: @session}, required: ["session"]}
      },
      %{
        name: "navigate",
        description: "Navigate to a URL.",
        inputs: object(%{url: %{type: "string"}}, ["url"]),
        outputs: @said
      },
      %{
        name: "navigate_back",
        description: "Go back to the previous page in the history.",
        inputs: object(),
        outputs: @said
      },
      %{
        name: "snapshot",
        read_only: true,
        description:
          "The page as its accessibility tree, in YAML, each element with a ref (like e12) that the other tools take as its `target`. Far cheaper than a screenshot, and what to act from.",
        inputs:
          object(%{
            target: %{type: "string", description: "only this element's part of the page"},
            depth: %{type: "number", description: "how deep to go"},
            boxes: %{type: "boolean", description: "with each element's box as [box=x,y,width,height], in CSS pixels"}
          }),
        outputs: @said
      },
      %{
        name: "click",
        description: "Click an element.",
        inputs:
          object(
            %{
              target: @target,
              element: @element,
              doubleClick: %{type: "boolean"},
              button: %{type: "string", enum: ~w(left right middle)},
              modifiers: %{type: "array", items: %{type: "string", enum: ~w(Alt Control ControlOrMeta Meta Shift)}}
            },
            ["target"]
          ),
        outputs: @said
      },
      %{
        name: "hover",
        description: "Hover over an element.",
        inputs: object(%{target: @target, element: @element}, ["target"]),
        outputs: @said
      },
      %{
        name: "type",
        description: "Type text into an editable element, replacing what's there.",
        inputs:
          object(
            %{
              target: @target,
              element: @element,
              text: %{type: "string"},
              submit: %{type: "boolean", description: "press Enter after"},
              slowly: %{type: "boolean", description: "one character at a time, for pages that listen to keys"}
            },
            ["target", "text"]
          ),
        outputs: @said
      },
      %{
        name: "fill_form",
        description: "Fill several fields of a form at once.",
        inputs:
          object(
            %{
              fields: %{
                type: "array",
                items: %{
                  type: "object",
                  required: ["target", "name", "type", "value"],
                  properties: %{
                    target: @target,
                    name: %{type: "string", description: "the field's name, as a person reads it"},
                    type: %{type: "string", enum: ~w(textbox checkbox radio combobox slider)},
                    value: %{type: "string", description: "its value: true or false for a checkbox, the option's text for a combobox"}
                  }
                }
              }
            },
            ["fields"]
          ),
        outputs: @said
      },
      %{
        name: "select_option",
        description: "Select options in a dropdown.",
        inputs: object(%{target: @target, element: @element, values: %{type: "array", items: %{type: "string"}}}, ["target", "values"]),
        outputs: @said
      },
      %{
        name: "press_key",
        description: "Press a key, like ArrowLeft, Enter or a.",
        inputs: object(%{key: %{type: "string"}}, ["key"]),
        outputs: @said
      },
      %{
        name: "wait_for",
        description: "Wait for text to appear or to go, or for some seconds to pass (at most 30), whichever is given.",
        inputs: object(%{text: %{type: "string"}, textGone: %{type: "string"}, time: %{type: "number"}}),
        outputs: @said
      },
      %{
        name: "evaluate",
        description: "Run JavaScript in the page, and give what it returns.",
        inputs:
          object(
            %{
              function: %{type: "string", description: "() => { ... }, or (element) => { ... } with a target"},
              target: @target,
              element: @element
            },
            ["function"]
          ),
        outputs: @said
      },
      %{
        name: "take_screenshot",
        read_only: true,
        description: "A picture of the page, or of one element. Use snapshot to act from; this is for what only a picture shows.",
        inputs:
          object(%{
            type: %{type: "string", enum: ~w(png jpeg)},
            fullPage: %{type: "boolean", description: "the whole page, not only what's in view"},
            target: @target,
            element: @element
          }),
        outputs: %{
          type: "object",
          description: "The picture, which an agent sees",
          properties: %{mimeType: %{type: "string"}, size: %{type: "integer"}},
          required: ["mimeType"]
        }
      },
      %{
        name: "tabs",
        description: "List, open (new), close or select a tab. close and select take its index; new takes a url.",
        inputs:
          object(%{action: %{type: "string", enum: ~w(list new close select)}, index: %{type: "number"}, url: %{type: "string"}}, [
            "action"
          ]),
        outputs: @said
      },
      %{
        name: "handle_dialog",
        description: "Accept or dismiss the alert, confirm or prompt the page opened.",
        inputs: object(%{accept: %{type: "boolean"}, promptText: %{type: "string"}}, ["accept"]),
        outputs: @said
      },
      %{
        name: "screen",
        description:
          "Look at or act on a browser's screen by its pixels: the whole browser, its address bar and tabs too, for an app that lets its person use it. Computer Use's tools say what each action takes. `resize` makes the screen width × height, and the browser, maximised, follows it. `stream` shows it as live video over WebRTC: with no `offer`, the ICE servers to connect with; with the app's whole SDP `offer`, {answer}.",
        inputs:
          object(
            %{
              action: %{type: "string", enum: ~w(screenshot click double_click move drag scroll type key resize stream)},
              offer: %{type: "string", description: "for stream: the app's SDP offer, with its candidates"},
              x: %{type: "integer", minimum: 0},
              y: %{type: "integer", minimum: 0},
              button: %{type: "string", enum: ~w(left right middle)},
              path: %{type: "array", minItems: 2, items: %{type: "object", required: ["x", "y"], properties: %{x: %{type: "integer"}, y: %{type: "integer"}}}},
              direction: %{type: "string", enum: ~w(up down left right)},
              amount: %{type: "integer", minimum: 1, maximum: 50},
              text: %{type: "string"},
              keys: %{type: "string", description: "as xdotool names them: ctrl+l, Return; several, space between"},
              width: %{type: "integer", minimum: 320, maximum: 7680},
              height: %{type: "integer", minimum: 240, maximum: 4320}
            },
            ["action"]
          ),
        outputs: %{
          type: "object",
          description: "As Computer Use says: a screenshot, what it did, or for stream, the ICE servers or the screen's answer",
          properties: %{
            mimeType: %{type: "string"},
            size: %{type: "integer"},
            done: %{type: "string", description: "What it did, in a few words"},
            iceServers: %{type: "array", items: %{type: "object"}},
            answer: %{type: "string", description: "The screen's SDP answer"}
          }
        }
      }
    ]
  end

  # Computer Use asks for the caller's screens: each browser of theirs behind the wall that's running is one, called
  # `chrome-<session>` as a browser in a container is (Containers answers for those), and acted on with `screen`.
  @impl true
  def hooks, do: ["computer-use.screens"]

  @impl true
  def hook("computer-use.screens", _about, call) do
    screens =
      for %{session: session, state: "running", description: description, machine: machine} <- walled(call) do
        record = record(call, session)
        done = on_machine(call, record, :cdp, [wall_key(call, session), @screen, ["size", "{}"]])
        size = if done["exit"] == 0, do: JSON.decode!(done["stdout"]), else: %{"width" => 1280, "height" => 800}

        %{
          "name" => "chrome-" <> session,
          "description" => "#{description}, a Chrome on #{machine}",
          "width" => size["width"],
          "height" => size["height"],
          "tool" => "screen",
          "inputs" => %{"session" => session}
        }
      end

    %{"screens" => screens, "failed" => %{}}
  end

  defp object(properties \\ %{}, required \\ []),
    do: %{type: "object", required: ["session" | required], properties: Map.put(properties, :session, @session)}

  @impl true
  def call("list", _inputs, call) do
    # One being carried on into its other container is listed once, by the one that's running if one is.
    browsers =
      for c <- containers(call) |> Enum.sort_by(&(&1["state"] != "running")) |> Enum.uniq_by(&session(&1["name"])) do
        %{
          session: session(c["name"]),
          description: c["description"],
          state: c["state"],
          machine: c["machine"],
          created: c["created"],
          last_used: c["last_used"]
        }
      end

    %{browsers: browsers ++ walled(call)}
  end

  def call("open", %{"session" => session} = inputs, call) do
    record = record(call, session)
    name = container(record, session)
    existing = Enum.find(containers(call), &(&1["name"] == name))

    cond do
      # Behind the wall, on the machine it was started on; and a new one is, wherever one runs Chrome.
      wall?(record) or (record == %{} and existing == nil and Service.servers(call, Chrome.Browser) != []) ->
        behind_wall(call, inputs, record)

      true ->
        in_container(call, inputs, record, name, existing)
    end
  end

  def call("close", %{"session" => session}, call) do
    record = record(call, session)

    if wall?(record) do
      run_hook(call, "closing", %{"session" => session, "description" => record["description"], "container" => nil})
      on_machine(call, record, :close, [wall_key(call, session)])
    else
      close_container(call, session)
    end

    Artifact.remove(call.own, key(call, session))
    %{session: session}
  end

  # A stopped one is started for its Chrome to be quit as a person would, as a carry's is.
  def call("quit", %{"session" => session}, call) do
    record = record(call, session)

    if wall?(record) do
      packed = on_machine(call, record, :quit, [wall_key(call, session)])
      %{session: session, container: nil, user_data: packed["user_data"], size: packed["size"]}
    else
      c = browser(call, session) || raise("You have no browser called #{session}")
      if c["state"] != "running", do: on(call, "start", c["name"])
      packed = on(call, "exec", c["name"], %{"command" => @pack <> "test $? = 0 && stat -c %s #{@tarball}\n", "timeout" => 120})
      if packed["exit"] != 0, do: raise("Couldn't pack #{session}'s user data dir: #{String.trim(packed["stderr"])}")
      %{session: session, container: c["name"], user_data: @tarball, size: packed["stdout"] |> String.trim() |> String.to_integer()}
    end
  end

  def call("send", %{"session" => session, "link" => link, "key" => key}, call) do
    record = record(call, session)
    if not wall?(record), do: raise("#{session} is in a container: Containers' `upload` sends its user data dir.")
    %{session: session, size: on_machine(call, record, :send_profile, [wall_key(call, session), link, key])}
  end

  def call("screen", %{"session" => session} = inputs, call) do
    record = record(call, session)
    if wall?(record), do: walled_screen(call, record, session, inputs), else: containers(call, "screen", session, Map.delete(inputs, "session"))
  end

  def call("upload", _inputs, %Call{caller: nil}),
    do: raise("chrome_upload is for an app's code, which says where what it takes goes and what it's sealed with.")

  # Each piece is written where the browser is, and only the gathered file leaves it, sealed (the moduledoc).
  def call("upload", %{"session" => session, "link" => link, "key" => sealing, "fields" => fields} = inputs, call) do
    record = record(call, session)
    wall = wall?(record)
    where = wall_key(call, session)
    download = inputs["download"]
    nonce = Base.encode16(:crypto.strong_rand_bytes(8), case: :lower)
    # Playwright writes a file by a name under its own folder: the one it keeps where the browser is.
    piece = if wall, do: &"one-save-#{nonce}-#{&1}", else: &"#{@saving}/one-save-#{nonce}-#{&1}"

    for {name, _field} <- fields, not (name =~ ~r/^[A-Za-z0-9_]+$/), do: raise("A field's name is letters, digits and _.")

    if download && (download != Path.basename(download) or download in [".", ".."]),
      do: raise("Name the download as Chrome saved it, like client_secret_123.json.")

    mcp(call, session, "browser_evaluate", %{"function" => "() => location.host", "filename" => piece.("site")})

    if !download do
      for {name, field} <- fields do
        target = field["target"] || raise("Say which element holds #{name}, as its `target`, or take it from a `download`.")
        mcp(call, session, "browser_evaluate", %{"function" => @take, "target" => target, "filename" => piece.("f-" <> name)})
      end
    end

    spec = JSON.encode!(%{download: download, fields: Map.new(fields, fn {name, field} -> {name, %{json: field["json"]}} end)})

    gathered =
      if wall,
        do: on_machine(call, record, :gather, [where, @gather, [nonce, spec]]),
        else: containers(call, "exec", session, %{"command" => "node -e #{shell(@gather)} #{nonce} #{shell(spec)}"})

    if gathered["exit"] != 0, do: raise(String.trim(gathered["stderr"]))

    try do
      size =
        if wall do
          sent = on_machine(call, record, :send_file, [where, "one-save-#{nonce}-all", link, sealing])
          if download, do: on_machine(call, record, :remove_download, [where, download])
          sent
        else
          sent = containers(call, "upload", session, %{"path" => piece.("all"), "link" => link, "key" => sealing})
          if download, do: containers(call, "exec", session, %{"command" => "rm -f #{shell("#{@downloads}/#{download}")}"})
          sent["size"]
        end

      %{session: session, size: size}
    after
      if wall,
        do: on_machine(call, record, :remove_file, [where, "one-save-#{nonce}-all"]),
        else: containers(call, "exec", session, %{"command" => "rm -f #{shell(piece.("all"))}"})
    end
  end

  # The page as its accessibility tree, with what password fields and the elements taken hold blotted out, and what's
  # shaped like a secret (`Chrome.Secrets`).
  def call("snapshot", %{"session" => session} = inputs, call) do
    hidden = mcp(call, session, "browser_evaluate", %{"function" => @hidden})

    hidden =
      with [_, values] <- Regex.run(~r/\A### Result\n(.*?)\n###/s, hidden.text),
           {:ok, values} when is_list(values) <- JSON.decode(values) do
        values
      else
        _ -> raise "Couldn't find what the page's password fields hold, to hide it."
      end

    snapshot = mcp(call, session, "browser_snapshot", Map.delete(inputs, "session"))
    %{snapshot | text: Chrome.Secrets.mask(Enum.reduce(hidden, snapshot.text, &String.replace(&2, &1, "••••••")))}
  end

  # Every other tool's answer that's text, as the page's, has what's shaped like a secret hidden too.
  def call(tool, %{"session" => session} = inputs, call) do
    case mcp(call, session, "browser_" <> tool, Map.delete(inputs, "session")) do
      %{text: text} -> %{text: Chrome.Secrets.mask(text)}
      blob -> blob
    end
  end

  defp in_container(call, %{"session" => session} = inputs, record, name, existing) do
    case {record["state"], existing} do
      # A carry that didn't finish carries on from its step.
      {state, _} when state in ~w(packing moving starting) ->
        carry(call, inputs, record)

      {_, %{"state" => "running"}} ->
        if alive?(call, name),
          do: if(inputs["url"], do: Map.put(mcp(call, session, "browser_navigate", %{"url" => inputs["url"]}), :session, session), else: %{session: session}),
          else: replace(call, inputs, name)

      # A browser that was stopped carries on in a new container, so on the image as it is now: with the user data
      # dir it stopped with, and a new MCP server, which knows none of the sessions kept from before.
      {_, %{}} ->
        carry(call, inputs, %{"state" => "packing", "from" => name, "container" => other(name, session)})

      {_, nil} ->
        record(call, session, fn _ -> %{"container" => name, "state" => "running"} end)
        create(call, inputs)
    end
  end

  # A browser behind the wall: started on a machine that runs Chrome's service, from its profile folder if it has one (a
  # stopped one starts again from where it was), else from what an app hands it as it's made (`chrome.starting`).
  defp behind_wall(call, %{"session" => session} = inputs, record) do
    server = record["server"] || machine(call, inputs["machine"])
    key = wall_key(call, session)
    machine = Service.name(server)

    if not is_map_key(record, "server") do
      record(call, session, fn _ -> %{"server" => server, "state" => "running", "description" => inputs["description"], "created" => System.system_time(:millisecond)} end)
    end

    try do
      if Service.call(call, Chrome.Browser, :alive?, [key], server) do
        if inputs["url"], do: Map.put(mcp(call, session, "browser_navigate", %{"url" => inputs["url"]}), :session, session), else: %{session: session}
      else
        started = Enum.any?(Service.call(call, Chrome.Browser, :list, [], server), &(&1["session"] == key))

        user_data =
          if not started do
            about = %{"session" => session, "description" => inputs["description"], "url" => inputs["url"], "container" => nil, "user_data" => nil}
            run_hook(call, "starting", about)["user_data"]
          end

        Call.stage(call, "Starting Chrome on #{machine}")
        Service.call(call, Chrome.Browser, :open, [key, nil, user_data], server)
        record(call, session, &Map.delete(&1, "mcp"))
        if inputs["url"], do: Map.put(mcp(call, session, "browser_navigate", %{"url" => inputs["url"]}), :session, session), else: %{session: session}
      end
    rescue
      e ->
        # A browser that couldn't start has nothing in it to carry on, so none is left, and `open` with the same session
        # starts again.
        if not (is_map_key(record, "server")) do
          try do
            Service.call(call, Chrome.Browser, :close, [key], server)
          rescue
            _ -> :ok
          end

          Artifact.remove(call.own, key(call, session))
        end

        reraise e, __STACKTRACE__
    end
  end

  # The machine a new browser starts on: this server where it runs Chrome's service, else the first of those that's on.
  defp machine(call, name) when is_binary(name), do: Service.machine!(call, Chrome.Browser, name)

  defp machine(call, nil) do
    servers = Service.servers(call, Chrome.Browser)
    Enum.find(servers, &(&1 == call.server)) || Enum.find(servers, &(not is_integer(Service.seen(&1)))) || raise(Call.Refused, "No computer that runs browsers is on")
  end

  defp wall?(record), do: is_binary(record["server"])

  # What Chrome's service on a machine calls a browser: one name for whoever's it is and what they called it.
  defp wall_key(call, session), do: String.replace(call.subject, "/", "_") <> "_" <> session

  # Whoever this call is for's browsers behind the wall, as `list` gives them.
  defp walled(call) do
    prefix = "browsers/#{call.subject}/"
    names = Artifact.list(call.own, prefix)

    records =
      for {name, {:ok, data, _tag}} <- Enum.zip(names, Artifact.read_all(call.own, names)),
          %{"server" => server} = record <- [JSON.decode!(data)],
          do: {String.replace_prefix(name, prefix, ""), server, record}

    on = for server <- Enum.uniq(for {_, server, _} <- records, do: server), not is_integer(Service.seen(server)), do: server
    {answers, _failed} = OneCore.Asks.each(on, &Service.call(call, Chrome.Browser, :list, [], &1))
    answers = Map.new(answers)

    for {session, server, record} <- records do
      state = Enum.find(answers[server] || [], &(&1["session"] == wall_key(call, session)))

      %{
        session: session,
        description: record["description"],
        state: if(state && state["running"], do: "running", else: "exited"),
        machine: Service.name(server),
        created: (state && state["created"]) || record["created"] || 0,
        last_used: (state && state["last_used"]) || record["created"] || 0
      }
    end
  end

  defp close_container(call, session) do
    case browser(call, session) do
      # Containers lists only the machines that are on, so a browser it doesn't list is gone only if none is off.
      nil ->
        off = for %{"on" => false, "machine" => machine} <- Call.tool(call, "containers", "machines", %{})["machines"], do: machine
        if off != [], do: raise("#{session} isn't on a machine that's on: #{Enum.join(off, ", ")} is off. Close it once that's back")

      %{"name" => name} = c ->
        run_hook(call, "closing", %{"session" => session, "description" => c["description"], "container" => name})
        remove(call, session)
    end
  end

  # Calls Chrome's service on the machine a browser behind the wall is on.
  defp on_machine(call, record, function, arguments), do: Service.call(call, Chrome.Browser, function, arguments, record["server"])

  # A screen of a browser behind the wall: its page, by DevTools (`@screen`). Its live video is the page's screencast.
  defp walled_screen(call, record, session, %{"action" => action} = inputs) do
    where = wall_key(call, session)

    run = fn action, inputs ->
      done = on_machine(call, record, :cdp, [where, @screen, [action, JSON.encode!(inputs)]])
      if done["exit"] != 0, do: raise("The browser's screen couldn't #{action}: #{String.trim(done["stderr"])}")
      done["stdout"]
    end

    case action do
      "screenshot" -> {:blob, "image/png", run.("screenshot", %{}) |> JSON.decode!() |> Map.fetch!("png") |> Base.decode64!()}
      "resize" -> run.("resize", inputs) && %{done: "Resized to #{inputs["width"]}×#{inputs["height"]}"}
      "stream" -> streamed(call, record, where, inputs["offer"])
      _ -> run.(action, inputs) && %{done: did(action, inputs)}
    end
  end

  # A stream's ICE servers, for the app, then, with its offer, WebRTC's sender run beside the browser's machine's service
  # with its own, and its answer.
  defp streamed(call, record, where, offer) do
    ice_servers = Call.tool(call, "webrtc", "ice_servers", %{})

    case offer do
      nil ->
        ice_servers

      offer ->
        request = Map.merge(ice_servers, %{"offer" => offer, "sender" => Call.tool(call, "webrtc", "sender", %{})})
        %{"answer" => on_machine(call, record, :stream, [where, JSON.encode!(request)])}
    end
  end

  defp did("click", %{"x" => x, "y" => y} = inputs), do: "Clicked #{inputs["button"] || "left"} at #{x}, #{y}"
  defp did("double_click", %{"x" => x, "y" => y}), do: "Double-clicked at #{x}, #{y}"
  defp did("move", %{"x" => x, "y" => y}), do: "Moved to #{x}, #{y}"
  defp did("drag", %{"path" => path}), do: "Dragged through #{length(path)} points"
  defp did("scroll", %{"direction" => direction} = inputs), do: "Scrolled #{direction} #{inputs["amount"] || 5}"
  defp did("type", %{"text" => text}), do: "Typed #{String.length(text)} characters"
  defp did("key", %{"keys" => keys}), do: "Pressed #{keys}"
  defp did(action, _inputs), do: raise("#{action} needs more: Computer Use's tools say what each action takes")

  # Creates a new browser's container, with its display and no Chrome yet, puts in the user data dir an app hands
  # it, if one does, and starts Chrome on it.
  defp create(call, %{"session" => session} = inputs) do
    name = make(call, session, inputs)

    about = %{
      "session" => session,
      "description" => inputs["description"],
      "url" => inputs["url"],
      "container" => name,
      "user_data" => nil
    }

    with %{"link" => link, "key" => key} <- run_hook(call, "starting", about)["user_data"] do
      Call.stage(call, "Fetching its profile")
      containers(call, "download", session, %{"path" => @tarball, "link" => link, "key" => key})
      unpack!(call, session, @tarball)
    end

    launch(call, session, inputs["url"])
  rescue
    # A browser that couldn't start has nothing in it to carry on, so no container or record of it is left, and `open`
    # with the same session starts again.
    e ->
      remove(call, session)
      Artifact.remove(call.own, key(call, session))
      reraise e, __STACKTRACE__
  end

  # The container the record names, made: the image `desktop`, with its display and no Chrome yet.
  defp make(call, session, inputs) do
    name = container(record(call, session), session)
    Call.stage(call, "Creating its container")

    Call.tool(call, "containers", "create", %{
      "image" => "desktop",
      "name" => name,
      "description" => inputs["description"],
      "size" => "medium",
      "ports" => [@port],
      "command" => ["desktop", "--no-browser"]
    })

    name
  end

  # Carries a stopped browser on into its other container, a step at a time from the one `record` is at, each saved
  # before it's taken (the moduledoc).
  defp carry(call, %{"session" => session} = inputs, %{"state" => "packing", "from" => from} = record) do
    record(call, session, fn _ -> record end)
    Call.stage(call, "Packing what it kept")

    if usable?(call, from) do
      packed = on(call, "exec", from, %{"command" => @pack, "timeout" => 120})
      if packed["exit"] != 0, do: raise("Couldn't pack #{session}'s user data dir: #{why(call, from, packed)}")
      carry(call, inputs, %{record | "state" => "moving"})
    else
      replace(call, inputs, from)
    end
  end

  defp carry(call, %{"session" => session} = inputs, %{"state" => "moving", "from" => from, "container" => to} = record) do
    record(call, session, fn _ -> record end)
    Call.stage(call, "Moving what it kept to a new container")
    # One a try before this made holds nothing the old one doesn't.
    if Enum.any?(containers(call), &(&1["name"] == to)), do: on(call, "remove", to)
    make(call, session, inputs)
    # The user data dir goes by the bucket, sealed under a key made for it here that only this call holds, a chunk
    # at a time, so one of any size moves and none passes through a tool's result. The blob goes once it's in.
    blob = "moving/#{call.subject}/#{session}"
    key = Base.encode64(:crypto.strong_rand_bytes(32))
    link = &(call.own |> Artifact.link(blob, &1) |> JSON.encode!() |> JSON.decode!())
    Artifact.remove(call.own, blob)
    on(call, "upload", from, %{"path" => @tarball, "link" => link.(:write), "key" => key})
    on(call, "download", to, %{"path" => @tarball, "link" => link.(:read), "key" => key})
    Artifact.remove(call.own, blob)
    unpack!(call, session, @tarball)
    carry(call, inputs, %{record | "state" => "starting"})
  end

  defp carry(call, %{"session" => session} = inputs, %{"state" => "starting", "from" => from, "container" => to}) do
    record(call, session, fn _ -> %{"state" => "starting", "from" => from, "container" => to} end)
    launched = launch(call, session, inputs["url"])
    if Enum.any?(containers(call), &(&1["name"] == from)), do: on(call, "remove", from)
    record(call, session, fn _ -> %{"state" => "running", "container" => to} end)
    launched
  end

  # Whether a browser is in the container: a command runs in it, started first where it's stopped, and it has a user
  # data dir, which Chrome made as it started. Podman leaves one it can't start again (wedged `stopping`, which `start`
  # and `exec` refuse as "container state improper") or that's dead while it still says `running` (its conmon
  # killed), and neither is told from a good one but by running something in it; one made but never started has no
  # Chrome in it to carry on.
  defp usable?(call, name) do
    if not match?(%{"state" => "running"}, Enum.find(containers(call), &(&1["name"] == name))) do
      try do
        on(call, "start", name)
      rescue
        _ -> :wedged
      end
    end

    alive?(call, name)
  end

  defp alive?(call, name), do: match?(%{"exit" => 0}, on(call, "exec", name, %{"command" => "test -d #{@user_data}"}))

  # A browser whose container has none in it (`usable?`) has nothing left to carry on: the container is removed, and
  # the browser starts again in a new one, with what its app hands it as it starts, where a user data dir it kept is
  # lost with it.
  defp replace(call, %{"session" => session} = inputs, name) do
    Call.stage(call, "Its container can't run, so starting a new one")
    on(call, "remove", name)
    record(call, session, fn _ -> %{"container" => name, "state" => "running"} end)
    create(call, inputs)
  end

  # Opens the user data dir handed over as `tarball` in the session's container.
  defp unpack!(call, session, tarball) do
    unpack = "mkdir -p #{@user_data} && tar -xzf #{shell(tarball)} -C #{@user_data} && rm #{shell(tarball)}"
    unpacked = containers(call, "exec", session, %{"command" => unpack})

    if unpacked["exit"] != 0,
      do: raise("Couldn't open the profile #{session} was handed: #{String.trim(unpacked["stderr"])}")
  end

  defp launch(call, session, url) do
    Call.stage(call, "Starting Chrome")
    name = container(record(call, session), session)
    launched = on(call, "exec", name, %{"command" => "sh -c #{shell(@launch)} sh #{if url, do: shell(url)}"})
    if launched["exit"] != 0, do: raise("Couldn't start Chrome in #{session}: #{why(call, name, launched)}")
    %{session: session}
  end

  defp shell(word), do: "'" <> String.replace(word, "'", ~S('\'')) <> "'"

  # Runs one of the hooks Chrome offers, and gives what's changed.
  defp run_hook(call, hook, about) do
    case Call.run_hook(call, hook, about) do
      {:ok, changes, _by} -> changes
      {:refuse, why} -> raise why
      :ok -> %{}
    end
  end

  # Calls a tool of the MCP server in the session's container, in the MCP session kept for it, and gives its answer:
  # its picture, or else its text, as `@said`.
  defp mcp(call, session, tool, arguments, again? \\ true) do
    id = session_id(call, session) || initialize(call, session)
    # Each request has an id of its own: the server answers two at once in one session by their ids.
    request = %{
      "jsonrpc" => "2.0",
      "id" => System.unique_integer([:positive]),
      "method" => "tools/call",
      "params" => %{"name" => tool, "arguments" => arguments}
    }

    case request(call, session, id, request) do
      # The MCP server forgets its sessions when its container stops, so one kept from before is begun again.
      %{"status" => 404} when again? ->
        record(call, session, &Map.delete(&1, "mcp"))
        mcp(call, session, tool, arguments, false)

      %{"body" => body} ->
        case decode(body) do
          %{"result" => %{"content" => content} = result} -> tool_result(content, result["isError"])
          %{"error" => %{"message" => why}} -> raise why
        end
    end
  end

  defp tool_result(content, error?) do
    text = Enum.join(for(%{"type" => "text", "text" => t} <- content, do: t), "\n")

    case for(%{"type" => "image"} = image <- content, do: image) do
      _ when error? == true -> raise text
      [%{"data" => data, "mimeType" => type} | _] -> {:blob, type, Base.decode64!(data)}
      [] -> %{text: text}
    end
  end

  # Begins an MCP session with the server in the session's container, and keeps its id.
  defp initialize(call, session) do
    request = %{
      "jsonrpc" => "2.0",
      "id" => 0,
      "method" => "initialize",
      "params" => %{"protocolVersion" => "2025-06-18", "capabilities" => %{}, "clientInfo" => %{"name" => "chrome", "version" => "1"}}
    }

    %{"status" => 200, "headers" => %{"mcp-session-id" => id}} = request(call, session, nil, request)
    record(call, session, &Map.put(&1, "mcp", id))
    id
  end

  defp request(call, session, id, body) do
    headers = %{"content-type" => "application/json", "accept" => "application/json, text/event-stream"}
    headers = if id, do: Map.put(headers, "mcp-session-id", id), else: headers
    record = record(call, session)

    if wall?(record) do
      try do
        on_machine(call, record, :request, [wall_key(call, session), headers, JSON.encode!(body)])
      rescue
        e in RuntimeError ->
          if Exception.message(e) =~ "isn't running",
            do: raise("The browser isn't running.\n\n`open` starts #{session} again."),
            else: reraise(e, __STACKTRACE__)
      end
    else
      containers(call, "request", session, %{"port" => @port, "path" => "/mcp", "method" => "POST", "headers" => headers, "body" => JSON.encode!(body)})
    end
  end

  # A response is one JSON-RPC message, as JSON or as the data of one server-sent event.
  defp decode(text) do
    case Regex.run(~r/^data: (.*)$/m, text) do
      [_, data] -> JSON.decode!(data)
      nil -> JSON.decode!(text)
    end
  end

  defp session_id(call, session), do: record(call, session)["mcp"]

  # The session's record (the moduledoc): which container it is, its MCP session, and how far a carry got.
  defp record(call, session) do
    case Artifact.read(call.own, key(call, session)) do
      {:ok, data, _tag} -> JSON.decode!(data)
      :absent -> %{}
    end
  end

  # Changes the session's record in one step: `change` is given it as it is now.
  defp record(call, session, change) do
    Artifact.update(call.own, key(call, session), fn was -> JSON.encode!(change.(if(was, do: JSON.decode!(was), else: %{}))) end)
  end

  defp key(call, session), do: "browsers/#{call.subject}/#{session}"

  # A session's container, by its record, and the other name it's carried on into.
  defp container(record, session), do: record["container"] || "chrome-" <> session
  defp other("chrome-" <> session, _session), do: "chrome.2-" <> session
  defp other(_name, session), do: "chrome-" <> session

  # Removes every container of the session's.
  defp remove(call, session),
    do: for(%{"name" => name} <- containers(call), session(name) == session, do: on(call, "remove", name))

  defp on(call, tool, name, inputs \\ %{}), do: Call.tool(call, "containers", tool, Map.put(inputs, "container", name))

  # Calls a tool of Containers on the session's container. What went wrong is said of the browser where it's that
  # there's none, or that it was stopped.
  defp containers(call, tool, session, inputs) do
    on(call, tool, container(record(call, session), session), inputs)
  rescue
    e ->
      case browser(call, session) do
        nil -> raise "You have no browser called #{session}"
        %{"state" => "running"} -> reraise e, __STACKTRACE__
        %{"name" => name} -> raise "The browser isn't running: #{why(call, name, %{})}.\n\n`open` starts #{session} again."
      end
  end

  # Why a command in a container failed: where the container isn't running, what happened to it (Podman's state, its
  # exit code and what it last said), which is what's behind Podman's "container state improper"; else what the
  # command said.
  defp why(call, name, ran) do
    case Enum.find(containers(call), &(&1["name"] == name)) do
      %{"state" => state} = c when state != "running" ->
        logged = on(call, "logs", name, %{"tail" => 3})
        said = (logged["stdout"] <> logged["stderr"]) |> String.trim() |> String.replace("\n", " / ")
        "its container is #{state}#{if c["exit_code"], do: " (exit code #{c["exit_code"]})"}#{if said != "", do: ", saying: " <> said}"

      _ ->
        String.trim(ran["stderr"] || "")
    end
  end

  # The session's container, as Containers lists it: the one its record names, else any of its two.
  defp browser(call, session) do
    mine = for c <- containers(call), session(c["name"]) == session, do: c
    name = container(record(call, session), session)
    Enum.find(mine, &(&1["name"] == name)) || List.first(mine)
  end

  # The browsers whoever this call is for may use: their containers called chrome-<session> or chrome.2-<session>,
  # of the image desktop. A container on a machine that's off is listed by its name alone, with no image.
  defp containers(call),
    do:
      Enum.filter(
        Call.tool(call, "containers", "list", %{})["containers"],
        &(session(&1["name"]) && is_binary(&1["image"]) && &1["image"] =~ "containers-desktop")
      )

  defp session("chrome-" <> session), do: session
  defp session("chrome.2-" <> session), do: session
  defp session(_name), do: nil
end
