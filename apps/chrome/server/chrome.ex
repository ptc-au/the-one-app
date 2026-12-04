defmodule Chrome do
  @moduledoc """
  Chrome: Google Chrome driven by Microsoft's Playwright MCP server, which runs beside it and reaches it over its
  DevTools Protocol. A browser runs on its person's own computer where the One App is open there: the computer's
  Chrome, hidden, or for its person to set up or update a profile, a window of its own on their screen, asked of the
  desktop app as tools of the device's own (`chrome_client`, `OneCore.Devices`). Where none of their computers is on, it
  runs on a network server, in a container of its own that's its wall (`Chrome.Browser`), headless, or headed on a screen of
  its own for a person to use live. Its tools are Playwright's, named as it names them without
  `browser_`, and each takes the browser's `session`.

  A browser's record, in the app's own artifact `browsers/<whose>/<session>`, says which device (`device`, and its name,
  `machine`) or which server (`server`) it's on, and a server's MCP server's own session id. A browser is stopped with `close`, its profile with it, and left alone to stop by itself
  once it's gone unused, or frozen while nobody uses it.

  A browser's profile is its user data dir. As one is created it offers `chrome.starting`, for an app to hand it a user
  data dir to start from: a blob in the bucket, by a link and the key it's sealed with, which the service fetches
  (`OneCore.Sealed`). An app that keeps one takes it with `quit`, which leaves a gzipped tarball of it on the browser's
  machine for the app to send with `send`, and as a browser closes it offers `chrome.closing`, for that app to refuse
  while it hasn't. No hook moves a profile's bytes, which take longer than a hook has, and no tool's result carries them.

  A running browser is a screen in Computer Use, and `screen` acts on it, or shows it live, for an app that lets its person
  use the browser: to sign in, or to get an agent past a captcha.

  A secret on a page, or in a file the browser downloaded, goes to whoever keeps it by `upload`, as a profile does: what
  each element holds is written to a file on the browser's machine by Playwright's `browser_evaluate` (its `filename`),
  so it's never in the server's answer, gathered into one JSON file there, and sent sealed. The file goes once it's sent,
  and the download once it's taken from. `snapshot` blots out what password fields and the elements taken hold, so an
  agent doesn't read them back, and every tool that answers with the page's text what's shaped like a secret, by
  Gitleaks' rules (`Chrome.Secrets`).
  """
  @behaviour OneCore.App
  alias OneCore.{Artifact, Asks, Call, Devices, Service}

  # How long `seal` waits for each browser's (a profile is sent to the bucket) or person's, in milliseconds.
  @seal 300_000

  @session %{type: "string", pattern: "^[a-z0-9][a-z0-9_.-]*$", description: "the browser, by the name `open` gave it"}
  @target %{type: "string", description: "the element: its ref from the snapshot, like e12, or a unique selector"}
  @element %{type: "string", description: "the element in a few words, as a person would name it"}
  # What Playwright's MCP server answered, as its text.
  @said %{
    type: "object",
    properties: %{text: %{type: "string", description: "What Playwright said, the page's state and the result among it"}},
    required: ["text"]
  }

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
  const saving = process.env.SAVING
  const downloads = process.env.DOWNLOADS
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
  def own, do: :network

  @impl true
  def requires,
    do: %{"core" => ">= 0.48.73", "webrtc" => "to show a browser's screen live", "encryption" => "to keep what a browser's signed in to unreadable in the bucket", "database" => "to keep when `seal` last ran"}

  # Until no profile kept before they were sealed is left (`seal`).
  @impl true
  def jobs, do: [%{tool: "seal", every: 600}]

  @impl true
  def offers do
    [
      %{
        name: "starting",
        kind: :mutate,
        description:
          "A browser is about to start for the first time, for whoever the call is for: its `session`, `description`, " <>
            "the `url` it opens and `user_data`, nil. An app that has a user data dir for it answers " <>
            "%{\"user_data\" => %{\"link\" => link, \"key\" => key}}: a link that reads a blob of a gzipped tarball of " <>
            "the folder's contents, as `send` sent it, and its key. Chrome fetches it and the browser starts from it."
      },
      %{
        name: "closing",
        kind: :validate,
        description:
          "A browser is about to be closed with `close`, its folder removed with its user data dir: its " <>
            "`session` and `description`. An app that keeps the user data dir and hasn't yet (`quit`, then `send`) refuses, saying how it's kept: the browser then stays as it was, and `close` " <>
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
          "Open a browser: a Google Chrome of yours, signed in to nothing, hidden on your own computer where the One App " <>
            "is open there, else behind the wall on a network server. Opening one that's open already, or that was " <>
            "stopped after going unused, carries on with it. It takes a second or two, or about a minute the first time " <>
            "on a machine, which fetches what it needs then.",
        inputs:
          object(
            %{
              description: %{type: "string", description: "what it's for, in a few words"},
              url: %{type: "string", description: "the page to open"},
              machine: %{type: "string", description: "the computer or server to run it on, by its name; default the computer you're asking from, else the first of yours with the One App open, else a network server. A browser stays on the machine it was started on"},
              headed: %{type: "boolean", description: "Chrome's own window, with its toolbar, tabs and extensions, for an app whose person uses it live: a window on their own computer's screen, or on a server, a screen of its own (`screen`'s stream shows it). Default false: hidden, for agents"}
            },
            [
            "description"
          ]),
        outputs: %{
          type: "object",
          properties: %{
            session: @session,
            text: %{type: "string", description: "What navigating to url said, if it was given"},
            window: %{type: "string", description: "A headed browser on its person's own computer: the computer, by its name, where Chrome's window is"}
          },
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
            "down, and pack its user data dir without caches, its cookies as DevTools gives them (session cookies too), " <>
            "which open on any OS, into a gzipped tarball on its machine, for `send`. Its " <>
            "folder stays, with Chrome stopped, until `close`.",
        inputs: object(),
        outputs: %{
          type: "object",
          properties: %{
            session: @session,
            user_data: %{type: "string", description: "The tarball's path, on its machine"},
            size: %{type: "integer", description: "The tarball's size in bytes"}
          },
          required: ["session", "user_data", "size"]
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
          "For an app that keeps a browser's user data dir: send the tarball `quit` packed to the bucket by `link`, sealed with `key`.",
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
        name: "seal",
        description:
          "Seals the profiles that browsers on servers kept before kept profiles were sealed, each under a key of its own " <>
            "that's kept encrypted for its person, and gives each running then the key it seals its profile under as " <>
            "it stops. For whoever the call is for: for the network, for every person who has a browser on a server, " <>
            "which the clock does. Where no server holds a person's key, theirs wait for it.",
        inputs: %{type: "object", properties: %{}},
        outputs: %{
          type: "object",
          properties: %{
            failed: %{type: "object", description: "Why each one that couldn't be sealed couldn't, by its name"},
            plain: %{type: "array", items: %{type: "string"}, description: "For the network: the browsers still kept plain"},
            unowned: %{type: "array", items: %{type: "string"}, description: "For the network: the browsers kept plain that no record says whose they are"}
          },
          required: ["failed"]
        }
      },
      %{
        name: "close",
        description: "Close a browser and remove its folder and profile, for good. One that's gone already is closed.",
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
          "Look at or act on a browser's screen by its pixels, for an app that lets its person use it: a headed browser's whole screen, Chrome's own window with its toolbar and tabs, and any other's first page. Computer Use's tools say what each action takes. `resize` makes a headless browser's page width × height; a headed one's keeps its size. `stream` shows it as live video over WebRTC, the person's mouse and keys going back: with no `offer`, the ICE servers to connect with; with the app's whole SDP `offer`, {answer}.",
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
  # `chrome-<session>`, and acted on with `screen`.
  @impl true
  def hooks, do: ["computer-use.screens", "encryption.artifacts"]

  @impl true
  def hook("computer-use.screens", _about, call) do
    screens =
      for %{session: session, state: "running", description: description, machine: machine, last_used: used} <- walled(call) do
        record = record(call, session)
        done = on_machine(call, record, :cdp, [wall_key(call, session), @screen, ["size", "{}"]])
        size = if done["exit"] == 0, do: JSON.decode!(done["stdout"]), else: %{"width" => 1280, "height" => 800}

        %{
          "name" => "chrome-" <> session,
          "description" => "#{description}, a Chrome on #{machine}",
          "width" => size["width"],
          "height" => size["height"],
          "used" => %{"at" => used},
          "tool" => "screen",
          "inputs" => %{"session" => session}
        }
      end

    %{"screens" => screens, "failed" => %{}}
  end

  def hook("encryption.artifacts", _about, call), do: [Artifact.name(profile_keys(call))]

  defp object(properties \\ %{}, required \\ []),
    do: %{type: "object", required: ["session" | required], properties: Map.put(properties, :session, @session)}

  @impl true
  def call("list", _inputs, call), do: %{browsers: walled(call)}

  # A browser that's a window on its person's own computer says which, for an app to tell them where to look.
  def call("open", %{"session" => session} = inputs, call) do
    opened = behind_wall(call, inputs, record(call, session))

    case record(call, session) do
      %{"device" => device, "headed" => true, "machine" => machine} when is_binary(device) -> Map.put(opened, :window, machine)
      _ -> opened
    end
  end

  def call("close", %{"session" => session}, call) do
    record = record(call, session)

    if opened?(record) do
      run_hook(call, "closing", %{"session" => session, "description" => record["description"]})
      on_machine(call, record, :close, [wall_key(call, session)])
      if record["server"], do: Artifact.remove(profile_keys(call), session)
    end

    Artifact.remove(call.own, key(call, session))
    %{session: session}
  end

  # Chrome is quit as a person would, so it writes everything down, and what of its profile travels is packed.
  def call("quit", %{"session" => session}, call) do
    record = running!(call, session)
    packed = on_machine(call, record, :quit, [wall_key(call, session)])
    %{session: session, user_data: packed["user_data"], size: packed["size"]}
  end

  def call("send", %{"session" => session, "link" => link, "key" => key}, call) do
    record = running!(call, session)
    %{session: session, size: on_machine(call, record, :send_profile, [wall_key(call, session), link, key])}
  end

  # For the network, each person who has a browser is asked, as themselves.
  def call("seal", _inputs, %Call{subject: "network"} = call) do
    names = for "browsers/" <> name <- Artifact.list(call.own, "browsers/"), do: name
    people = names |> Enum.map(&(&1 |> String.split("/") |> Enum.drop(-1) |> Enum.join("/"))) |> Enum.uniq()
    {_answered, failed} = Asks.each(people, &Call.tool(%{call | subject: &1}, call.app, "seal", %{}), @seal)
    # What's still plain, and which of it no browser's record says whose it is, as nothing could seal that.
    plain = Chrome.Kept.plain()
    %{failed: failed, plain: plain, unowned: plain -- Enum.map(names, &String.replace(&1, "/", "_"))}
  end

  # A person's browsers on servers that have a plain kept profile, or are running (and may have started before the
  # service had their key), are sealed or handed their key. The key's artifact is opened here, in the call's own process,
  # which is where a call is passed on to a server that holds the person's key.
  def call("seal", _inputs, call) do
    plain = Chrome.Kept.plain()
    prefix = "browsers/#{call.subject}/"
    sessions = for name <- Artifact.list(call.own, prefix), session = String.replace_prefix(name, prefix, ""), record(call, session)["server"], do: session
    {asked, _failed} = Asks.each(sessions, &(wall_key(call, &1) in plain or on_machine(call, record(call, &1), :alive?, [wall_key(call, &1)])), @seal)

    case for({session, true} <- asked, do: session) do
      [] ->
        %{failed: %{}}

      work ->
        profiles = Call.app(call, "encryption").encrypted(call, profile_keys(call))

        {_done, failed} =
          Asks.each(work, fn session ->
            wall = wall_key(call, session)
            key = key_of(profiles, session)
            if wall in plain, do: Chrome.Kept.seal_plain(wall, Base.decode64!(key))
            on_machine(call, record(call, session), :remember, [wall, key])
          end, @seal)

        %{failed: failed}
    end
  end

  def call("screen", %{"session" => session} = inputs, call), do: walled_screen(call, running!(call, session), session, inputs)

  def call("upload", _inputs, %Call{caller: nil}),
    do: raise("chrome_upload is for an app's code, which says where what it takes goes and what it's sealed with.")

  # Each piece is written where the browser is, and only the gathered file leaves it, sealed (the moduledoc).
  def call("upload", %{"session" => session, "link" => link, "key" => sealing, "fields" => fields} = inputs, call) do
    record = running!(call, session)
    where = wall_key(call, session)
    download = inputs["download"]
    nonce = Base.encode16(:crypto.strong_rand_bytes(8), case: :lower)
    # Playwright writes a file by a name under its own folder: the one it keeps where the browser is.
    piece = &"one-save-#{nonce}-#{&1}"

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
    gathered = on_machine(call, record, :gather, [where, @gather, [nonce, spec]])
    if gathered["exit"] != 0, do: raise(String.trim(gathered["stderr"]))

    try do
      size = on_machine(call, record, :send_file, [where, "one-save-#{nonce}-all", link, sealing])
      if download, do: on_machine(call, record, :remove_download, [where, download])
      %{session: session, size: size}
    after
      on_machine(call, record, :remove_file, [where, "one-save-#{nonce}-all"])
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

  # A browser behind the wall: started on a machine that runs Chrome's service, from its profile folder if it has one (a
  # stopped one starts again from where it was), else from what an app hands it as it's made (`chrome.starting`).
  defp behind_wall(call, %{"session" => session} = inputs, record) do
    # A browser started again (one stopped as unused) is as it was started.
    headed = record["headed"] == true or inputs["headed"] == true
    placed = if opened?(record), do: record, else: place(call, inputs["machine"], headed)
    key = wall_key(call, session)
    machine = placed["machine"]
    # A server's browser keeps its profile in the bucket sealed under a key of its own, kept encrypted for its person.
    profile_key = if placed["server"], do: profile_key(call, session)

    if not opened?(record) do
      record(call, session, fn _ -> Map.merge(placed, %{"state" => "running", "description" => inputs["description"], "created" => System.system_time(:millisecond), "headed" => headed}) end)
    end

    try do
      if on_machine(call, placed, :alive?, [key]) do
        if inputs["url"], do: Map.put(mcp(call, session, "browser_navigate", %{"url" => inputs["url"]}), :session, session), else: %{session: session}
      else
        started = Enum.any?(on_machine(call, placed, :list, []), &(&1["session"] == key))

        user_data =
          if not started do
            about = %{"session" => session, "description" => inputs["description"], "url" => inputs["url"], "user_data" => nil}
            run_hook(call, "starting", about)["user_data"]
          end

        Call.stage(call, "Starting Chrome on #{machine}")
        on_machine(call, placed, :open, [key, nil, user_data, headed, profile_key])
        record(call, session, &Map.delete(&1, "mcp"))
        if inputs["url"], do: Map.put(mcp(call, session, "browser_navigate", %{"url" => inputs["url"]}), :session, session), else: %{session: session}
      end
    rescue
      e ->
        # A browser that couldn't start has nothing in it to carry on, so none is left, and `open` with the same session
        # starts again.
        if not opened?(record) do
          try do
            on_machine(call, placed, :close, [key])
          rescue
            _ -> :ok
          end

          Artifact.remove(call.own, key(call, session))
        end

        reraise e, __STACKTRACE__
    end
  end

  # Where a new browser starts, as its record says it (the moduledoc): the person's computer named, else a server named;
  # with none named, the computer they're asking from where it has Chrome, else (unless it's headed) the first of theirs
  # that does, else a network server (`server/3`).
  defp place(call, name, headed) do
    computers = Enum.filter(Devices.mine(call, "chrome"), & &1["chrome"])
    asking = (Call.client(call) || %{})["device"]

    # A window opens only on the screen its person is looking at: one asked for from a phone is a server's, shown live.
    named =
      cond do
        name -> Enum.find(computers, &(String.downcase(&1.name) == String.downcase(name)))
        headed -> Enum.find(computers, &(&1.key == asking))
        true -> Enum.find(computers, &(&1.key == asking)) || List.first(computers)
      end

    case named do
      %{key: key, name: machine} -> %{"device" => key, "machine" => machine}
      nil ->
        server = server(call, name)
        %{"server" => server, "machine" => Service.name(server)}
    end
  end

  # The network server a new browser starts on: this one where it runs Chrome's service, else the first of those that's
  # on.
  defp server(call, name) when is_binary(name), do: Service.machine!(call, Chrome.Browser, name)

  defp server(call, nil) do
    servers = Service.servers(call, Chrome.Browser)
    on = Enum.filter([call.server | servers -- [call.server]], &(&1 in servers and (&1 == call.server or not is_integer(Service.seen(&1)))))

    case on do
      [server | _] -> server
      [] -> raise(Call.Refused, "None of your computers with the One App open has Google Chrome, and no server that runs browsers is on")
    end
  end

  defp opened?(record), do: is_binary(record["server"]) or is_binary(record["device"])

  # The record of a browser that's been opened, else what it is to ask for one that hasn't.
  defp running!(call, session) do
    record = record(call, session)
    if opened?(record), do: record, else: raise("You have no browser called #{session}. `open` starts one.")
  end

  # What Chrome's service on a machine calls a browser: one name for whoever's it is and what they called it.
  defp wall_key(call, session), do: String.replace(call.subject, "/", "_") <> "_" <> session

  # Whoever this call is for's browsers behind the wall, as `list` gives them.
  defp walled(call) do
    prefix = "browsers/#{call.subject}/"
    names = Artifact.list(call.own, prefix)

    records =
      for {name, {:ok, data, _tag}} <- Enum.zip(names, Artifact.read_all(call.own, names)),
          record = JSON.decode!(data),
          opened?(record),
          do: {String.replace_prefix(name, prefix, ""), record["device"] || record["server"], record}

    # A computer that's off, as a server that is, lists none, and its browsers are exited.
    places = Enum.uniq_by(for({_, _, record} <- records, do: record), &(&1["device"] || &1["server"]))
    on = Enum.filter(places, &(is_binary(&1["device"]) or not is_integer(Service.seen(&1["server"]))))
    {answers, _failed} = OneCore.Asks.each(on, &{&1["device"] || &1["server"], on_machine(call, &1, :list, [])})
    answers = Map.new(for {_, {place, listed}} <- answers, do: {place, listed})

    for {session, place, record} <- records do
      state = Enum.find(answers[place] || [], &(&1["session"] == wall_key(call, session)))

      %{
        session: session,
        description: record["description"],
        state: if(state && state["running"], do: "running", else: "exited"),
        machine: record["machine"] || Service.name(record["server"]),
        created: (state && state["created"]) || record["created"] || 0,
        last_used: (state && state["last_used"]) || record["created"] || 0
      }
    end
  end

  # Calls Chrome on the machine a browser is on: the person's computer, by its tools of the device's own, each named and
  # given what Chrome's service takes, or a server's service.
  defp on_machine(call, %{"device" => key} = record, function, arguments) when is_binary(key) do
    {tool, given} = on_device(function, arguments)

    case function do
      # A computer that's off, or whose app is closed, has no browsers running, as a server that's off has none.
      read when read in [:alive?, :list] ->
        case Devices.ask(key, "chrome", tool, given) do
          {:ok, answer} -> answer
          {:error, _} -> if read == :list, do: [], else: false
        end

      _ ->
        Devices.ask!(call, %{key: key, name: record["machine"]}, "chrome", tool, given)
    end
  end

  defp on_machine(call, record, function, arguments), do: Service.call(call, Chrome.Browser, function, arguments, record["server"])

  defp on_device(:alive?, [session]), do: {"alive", %{session: session}}
  defp on_device(:list, []), do: {"list", %{}}
  defp on_device(:open, [session, url, user_data, headed, nil]), do: {"open", %{session: session, url: url, user_data: user_data, headed: headed}}
  defp on_device(:close, [session]), do: {"close", %{session: session}}
  defp on_device(:quit, [session]), do: {"quit", %{session: session}}
  defp on_device(:send_profile, [session, link, key]), do: {"send_profile", %{session: session, link: link, key: key}}
  defp on_device(:gather, [session, script, arguments]), do: {"gather", %{session: session, script: script, arguments: arguments}}
  defp on_device(:send_file, [session, name, link, key]), do: {"send_file", %{session: session, name: name, link: link, key: key}}
  defp on_device(:remove_file, [session, name]), do: {"remove_file", %{session: session, name: name}}
  defp on_device(:remove_download, [session, name]), do: {"remove_download", %{session: session, name: name}}
  defp on_device(:cdp, [session, script, arguments]), do: {"cdp", %{session: session, script: script, arguments: arguments}}
  defp on_device(:stream, _), do: raise(Call.Refused, "A browser on your own computer is a window there to use, not a stream: open it with `headed`")

  # A screen of a browser behind the wall: its page, by DevTools (`@screen`). Its live video is the page's screencast.
  defp walled_screen(call, record, session, %{"action" => action} = inputs) do
    where = wall_key(call, session)

    run = fn action, inputs ->
      done = on_machine(call, record, :cdp, [where, @screen, [action, JSON.encode!(inputs)]])
      if done["exit"] != 0, do: raise("The browser's screen couldn't #{action}: #{String.trim(done["stderr"])}")
      done["stdout"]
    end

    # Xvfb's screen keeps the size it started with, and a view takes its shape, as a phone's.
    if action == "resize" and record["headed"] == true, do: raise("A headed browser's screen keeps its size")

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

  # Runs one of the hooks Chrome offers, and gives what's changed.
  defp run_hook(call, hook, about) do
    case Call.run_hook(call, hook, about) do
      {:ok, changes, _by} -> changes
      {:refuse, why} -> raise why
      :ok -> %{}
    end
  end

  # Calls a tool of the MCP server of the session's browser, in the MCP session kept for it, and gives its answer:
  # its picture, or else its text, as `@said`.
  defp mcp(call, session, tool, arguments, again? \\ true) do
    case running!(call, session) do
      %{"device" => key} = record when is_binary(key) ->
        given = %{session: wall_key(call, session), tool: tool, arguments: arguments}
        result = Devices.ask!(call, %{key: key, name: record["machine"]}, "chrome", "call", given)
        tool_result(result["content"] || [], result["isError"])

      _ ->
        served_mcp(call, session, tool, arguments, again?)
    end
  end

  defp served_mcp(call, session, tool, arguments, again?) do
    id = session_id(call, session) || initialize(call, session)
    # Each request has an id of its own: the server answers two at once in one session by their ids.
    request = %{
      "jsonrpc" => "2.0",
      "id" => System.unique_integer([:positive]),
      "method" => "tools/call",
      "params" => %{"name" => tool, "arguments" => arguments}
    }

    case request(call, session, id, request) do
      # The MCP server forgets its sessions when its browser stops, so one kept from before is begun again.
      %{"status" => 404} when again? ->
        record(call, session, &Map.delete(&1, "mcp"))
        served_mcp(call, session, tool, arguments, false)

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

  # Begins an MCP session with the browser's MCP server, and keeps its id.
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
    record = running!(call, session)

    try do
      on_machine(call, record, :request, [wall_key(call, session), headers, JSON.encode!(body)])
    rescue
      e in RuntimeError ->
        if Exception.message(e) =~ "isn't running",
          do: raise("The browser isn't running.\n\n`open` starts #{session} again."),
          else: reraise(e, __STACKTRACE__)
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

  # The session's record (the moduledoc): which server it's on and its MCP session.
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

  # The keys whoever the call is for's browsers on servers seal their kept profiles under, one per browser, encrypted.
  defp profile_keys(call), do: Call.make(call, "profiles")

  defp profile_key(call, session), do: key_of(Call.app(call, "encryption").encrypted(call, profile_keys(call)), session)

  defp key_of(profiles, session), do: profiles |> Artifact.update(session, &(&1 || :crypto.strong_rand_bytes(32))) |> Base.encode64()
end
