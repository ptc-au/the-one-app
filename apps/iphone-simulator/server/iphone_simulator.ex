defmodule IphoneSimulator do
  @moduledoc """
  iPhone Simulator: iOS Simulators, Xcode's, on its people's Macs with the One App open, each step asked of the Mac
  through it (`IphoneSimulator.Mac`), and where each is in its life kept by its service on a network server
  (`IphoneSimulator.Simulator`).

  A simulator is an artifact made for whoever created it (`OneCore.Call.make/2`), so who sees and uses one is what
  `reach` says: its creator, whoever they share it with, and the network's owner. A job stops any left running and
  unused for longer than two hours, whoever's they are: what it saves is the machine's.
  """
  @behaviour OneCore.App
  alias IphoneSimulator.{Mac, Simulator}
  alias OneCore.{Artifact, Asks, Call, Service}

  @idle_hours 2
  @simulator %{type: "string", description: "the simulator, by its name"}

  @failed %{
    type: "object",
    additionalProperties: %{type: "string"},
    description: "Why each machine that didn't answer couldn't, by its name: what it has is left out"
  }

  # One, as `list` answers each.
  @listed %{
    type: "object",
    properties: %{
      name: %{type: "string"},
      description: %{type: ["string", "null"], description: "What it's for"},
      state: %{type: "string", enum: ~w(stopped starting running stopping removing gone)},
      step: %{type: ["string", "null"], enum: ["booting", "connecting", nil], description: "While it's starting: booting iOS, or connecting to its screen"},
      why: %{type: ["string", "null"], description: "Why it couldn't start, when it's stopped for that"},
      machine: %{type: ["string", "null"]},
      by: %{type: ["string", "null"], description: "Who created it"},
      created: %{type: "integer", description: "In milliseconds since 1970"},
      last_used: %{type: "integer", description: "In milliseconds since 1970"}
    },
    required: ["name", "description", "state", "step", "why", "machine", "by", "created", "last_used"]
  }

  @impl true
  def icon, do: "client/icon.svg"

  @impl true
  def requires do
    %{
      "core" => ">= 0.34.133",
      "database" => "to keep your simulators",
      "webrtc" => "to show a simulator's screen live"
    }
  end

  @impl true
  def hooks, do: ["computer-use.screens"]

  @impl true
  def entrypoints,
    do: [
      %{
        page: "client/index.html",
        subject: "user",
        runtime_version: 4
      }
    ]

  @impl true
  def tools do
    [
      %{
        name: "list",
        read_only: true,
        ui: "client/index.html",
        runtime_version: 4,
        description:
          "The simulators you can use, on every Mac: each one's name, model, iOS version, state (stopped, starting, running, stopping, removing, gone), machine, what it's for, who created it, and when it was created and last used (ms since 1970). A Mac that didn't answer is in `failed`, with why.",
        inputs: %{type: "object", properties: %{}},
        outputs: %{type: "object", properties: %{simulators: %{type: "array", items: @listed}, failed: @failed}, required: ["simulators", "failed"]}
      },
      %{
        name: "simulator",
        read_only: true,
        ui: "client/index.html",
        path: "{simulator}",
        runtime_version: 4,
        description: "One simulator, as `list` gives it: its state, what it's doing and why it didn't start. It is the screen of it beside the list, live where it runs: /iphone-simulator/iphone-1.",
        inputs: one(),
        outputs: @listed
      },
      %{
        name: "machines",
        read_only: true,
        description: "Your Macs with the One App open, which run simulators, each by the name `create` takes.",
        inputs: %{type: "object", properties: %{}},
        outputs: %{
          type: "object",
          properties: %{
            machines: %{
              type: "array",
              items: %{
                type: "object",
                properties: %{
                  machine: %{type: "string", description: "What create's machine takes"}
                },
                required: ["machine"]
              }
            }
          },
          required: ["machines"]
        }
      },
      %{
        name: "create",
        description:
          "Create an iOS Simulator, the newest iPhone Pro on the newest iOS the Mac's Xcode has, and boot it, which takes a minute or so; the first on a Mac installs idb first. Gives it as `list` does.",
        inputs: %{
          type: "object",
          required: ["name", "description"],
          properties: %{
            name: %{type: "string", pattern: "^[a-z0-9][a-z0-9_.-]*$", description: "its name, unique among yours"},
            description: %{type: "string", description: "what it's for, in a few words, for whoever sees it later"},
            machine: %{type: "string", description: "the Mac to run it on, as `machines` names it; default the first"}
          }
        },
        outputs: @listed
      },
      %{name: "start", description: "Boot a stopped simulator. Its apps and files are as they were; what was open isn't.", inputs: one(),
      outputs: %{type: "object", properties: %{simulator: %{type: "string"}}, required: ["simulator"]}},
      %{name: "stop", description: "Shut a simulator down. Its apps and files stay, and `start` boots it again.", inputs: one(),
      outputs: %{type: "object", properties: %{simulator: %{type: "string"}}, required: ["simulator"]}},
      %{name: "remove", description: "Remove a simulator and everything on it, for good.", inputs: one(),
      outputs: %{type: "object", properties: %{simulator: %{type: "string"}}, required: ["simulator"]}},
      %{
        name: "install",
        description: "Install an app built for the simulator on a running one: its .app, zipped (`ditto -c -k --keepParent My.app My.zip`), uploaded or by its url.",
        inputs:
          one(%{
            app: %{type: "string", format: "upload", description: "the zipped .app, uploaded"},
            url: %{type: "string", description: "or a URL to download the zipped .app from"}
          }),
        outputs: %{type: "object", properties: %{simulator: %{type: "string"}, said: %{type: "string", description: "What installing it said"}}, required: ["simulator", "said"]}
      },
      %{
        name: "open_url",
        description: "Open a URL on a running simulator, in the app for it or Safari.",
        inputs: one(%{url: %{type: "string", description: "the URL, like https://example.com or myapp://home"}}, ["url"]),
        outputs: %{type: "object", properties: %{simulator: %{type: "string"}, url: %{type: "string"}}, required: ["simulator", "url"]}
      },
      %{
        name: "screenshot",
        read_only: true,
        description: "A picture of a running simulator's screen, as a PNG, in its own pixels.",
        inputs: one(),
        outputs: %{
          type: "object",
          description: "The screen, a PNG: an agent sees it",
          properties: %{mimeType: %{type: "string"}, size: %{type: "integer"}},
          required: ["mimeType"]
        }
      },
      %{
        name: "screen",
        description:
          "Look at or act on a simulator's screen, for Computer Use, whose tools are how agents use a screen: they say what each action takes. A click is a tap, a right click a long press, a middle click the Home button, a drag a swipe, and keys are as xdotool names them (super is ⌘). `stream` is for a person's app to show it as live video over WebRTC: with no `offer`, the ICE servers to connect with; with the app's whole SDP `offer`, {answer}, the screen's.",
        inputs:
          one(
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
              keys: %{type: "string"},
              width: %{type: "integer"},
              height: %{type: "integer"}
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
      },
      %{
        name: "stop_idle",
        description:
          "Shut down each of your running simulators that has gone unused for #{@idle_hours} hours, on each of your Macs. Your timer calls it as your first running one would have gone unused that long, and it gives the ones it shut down.",
        inputs: %{type: "object", properties: %{}},
        outputs: %{
          type: "object",
          properties: %{
            stopped: %{
              type: "array",
              items: %{
                type: "object",
                properties: %{machine: %{type: ["string", "null"]}, name: %{type: "string"}},
                required: ["machine", "name"]
              }
            },
            failed: @failed
          },
          required: ["stopped", "failed"]
        }
      }
    ]
  end

  defp one(properties \\ %{}, required \\ []) do
    %{type: "object", required: ["simulator" | required], properties: Map.put(properties, :simulator, @simulator)}
  end

  @impl true
  def call("list", _inputs, call) do
    {simulators, failed} = listed(call)
    %{simulators: simulators, failed: failed}
  end

  def call("simulator", %{"simulator" => name}, call) do
    {simulators, _failed} = listed(call)
    Enum.find(simulators, &(&1["name"] == name)) || raise "No simulator is called #{name}"
  end

  def call("machines", _inputs, call), do: %{machines: for(mac <- Mac.macs(call), do: %{machine: mac.name})}

  def call("create", %{"name" => name} = inputs, call) do
    {simulators, _failed} = simulators(call)
    if Enum.any?(simulators, &(&1["name"] == name)), do: raise("You have a simulator called #{name} already")
    mac = mac!(call, inputs["machine"])

    spec = %{
      "name" => name,
      "description" => inputs["description"],
      "artifact" => Artifact.name(Call.make(call, Base.encode16(:crypto.strong_rand_bytes(4), case: :lower))),
      "by" => call.actor || call.subject
    }

    made = Mac.run!(call, mac, "create", %{spec: spec})
    start(call, %{"mac" => mac, "udid" => made["udid"], "simctl" => "Shutdown"})
    timed(call)
    Enum.find(elem(listed(call), 0), &(&1["name"] == name))
  end

  def call("start", inputs, call) do
    start(call, simulator!(call, inputs))
    timed(call)
    %{simulator: inputs["simulator"]}
  end

  def call("stop", inputs, call) do
    stop(call, simulator!(call, inputs))
    %{simulator: inputs["simulator"]}
  end

  def call("remove", inputs, call) do
    s = simulator!(call, inputs)
    step(call, s, "remove")

    try do
      Mac.run!(call, s["mac"], "delete", %{udid: s["udid"]}, 180)
    rescue
      e ->
        step(call, s, "fail")
        reraise e, __STACKTRACE__
    end

    step(call, s, "removed")
    %{simulator: inputs["simulator"]}
  end

  def call("open_url", %{"url" => url} = inputs, call) do
    on(call, inputs, "open_url", %{url: url})
    %{simulator: inputs["simulator"], url: url}
  end

  # An upload is sent to its Mac by Remote Shell, as a file the Mac downloads (`receive_file`); a URL the Mac downloads
  # itself.
  def call("install", inputs, call) do
    s = simulator!(call, inputs)

    said =
      case inputs do
        %{"app" => upload} ->
          zip = "Library/Caches/app.theone.iphone-simulator/#{System.unique_integer([:positive])}.zip"

          try do
            link = call.own |> Artifact.link(upload, :read) |> JSON.encode!() |> JSON.decode!()
            meta = %{"kind" => "file", "name" => Path.basename(zip)}
            received = OneCore.Devices.ask!(call, s["mac"], "remote-shell", "receive_file", %{path: "~/" <> zip, link: link, meta: meta})
            Mac.run!(call, s["mac"], "install", %{udid: s["udid"], zip: received["path"]}, 420)
          after
            Artifact.remove(call.own, upload)
          end

        %{"url" => url} ->
          Mac.run!(call, s["mac"], "install", %{udid: s["udid"], url: url}, 420)

        _ ->
          raise "Give the zipped .app, uploaded, or its url"
      end

    %{simulator: inputs["simulator"], said: said}
  end

  # Its screen is a file on its Mac, too big for what a command prints: Remote Shell sends it here (`send_file`).
  def call("screenshot", inputs, call) do
    s = simulator!(call, inputs)
    file = Mac.run!(call, s["mac"], "screenshot", %{udid: s["udid"]})
    blob = "shots/" <> Base.encode16(:crypto.strong_rand_bytes(8), case: :lower)

    try do
      link = call.own |> Artifact.link(blob, :write) |> JSON.encode!() |> JSON.decode!()
      OneCore.Devices.ask!(call, s["mac"], "remote-shell", "send_file", %{path: file, link: link})
      {:ok, png, _tag} = Artifact.read(call.own, blob)
      {:blob, "image/png", png}
    after
      Artifact.remove(call.own, blob)
    end
  end

  def call("screen", %{"action" => "screenshot"} = inputs, call), do: call("screenshot", inputs, call)
  def call("screen", %{"action" => "resize"}, _call), do: raise("An iPhone's screen keeps its size")

  # A stream's ICE servers, for the app, then, with its offer, the sender on the simulator's Mac started with its own,
  # and its answer. Both are given only to whoever reaches the simulator, as everything here is.
  def call("screen", %{"action" => "stream"} = inputs, call) do
    s = simulator!(call, inputs)
    ice_servers = Call.tool(call, "webrtc", "ice_servers", %{})

    case inputs["offer"] do
      nil ->
        ice_servers

      offer ->
        sender = Call.tool(call, "webrtc", "sender", %{})
        request = Map.merge(ice_servers, %{"offer" => offer, "sender" => sender})
        %{"answer" => Mac.run!(call, s["mac"], "stream", %{udid: s["udid"], request: request})}
    end
  end

  def call("screen", %{"action" => "move"}, _call), do: %{done: "An iPhone has no pointer to move: nothing to do"}

  def call("screen", %{"action" => action} = inputs, call) do
    on(call, inputs, "act", %{plays: plays(action, inputs)})
    %{done: did(action, inputs)}
  end

  # Shuts down each of the caller's simulators that's running and has gone unused for @idle_hours, on each of their
  # Macs.
  def call("stop_idle", _inputs, call) do
    {simulators, failed} = simulators(call)
    now = System.system_time(:millisecond)

    stopped =
      for s <- simulators, s["state"] == "running", now - s["last_used"] > @idle_hours * 3_600_000 do
        stop(call, s)
        %{machine: s["machine"], name: s["name"]}
      end

    timed(call)
    %{stopped: stopped, failed: failed}
  end

  # Boots it and waits until it has, and until idb's companion for it has started, which takes seconds the first
  # time: Computer Use's list of screens, which asks idb for each, gives an app no longer than that.
  defp start(call, s) do
    step(call, s, "start", %{"step" => "booting"})

    try do
      Mac.run!(call, s["mac"], "boot", %{udid: s["udid"]}, 600)
      step(call, s, nil, %{"step" => "connecting"})
      Mac.run!(call, s["mac"], "connect", %{udid: s["udid"]}, 120)
      step(call, s, "started")
    rescue
      e ->
        step(call, s, "fail", %{"why" => Exception.message(e)})
        reraise e, __STACKTRACE__
    end
  end

  # Shuts it down, and it's `stopping` until it has.
  defp stop(call, s) do
    if step(call, s, "stop") == "stopping" do
      try do
        Mac.run!(call, s["mac"], "shutdown", %{udid: s["udid"]}, 180)
      after
        step(call, s, "stopped")
      end
    end
  end

  # Takes `s` a step in its service, the one network server that keeps where each simulator is: the first of those
  # running it that's up, so every call keeps it in the same place.
  defp step(call, s, event, changes \\ %{}) do
    Service.call(call, Simulator, :step, [id(s), state(s["simctl"]), event, changes], keeper(call))
  end

  defp kept(call), do: Service.call(call, Simulator, :kept, [], keeper(call))

  defp keeper(call) do
    case Enum.sort(Service.servers(call, Simulator)) |> Enum.reject(&is_integer(Service.seen(&1))) do
      [server | _] -> server
      [] -> raise "No server of your network keeps your simulators. Ask your network's admin to set one up.\n\n`install_service` runs IphoneSimulator.Simulator on one."
    end
  end

  defp id(s), do: "#{s["mac"].key}/#{s["udid"]}"

  # Has its person's timer call `stop_idle` when the first of their running simulators would have gone unused for
  # @idle_hours, set as one is created or started and again each time it's called (`Database.timer/5`).
  defp timed(call) do
    {all, _failed} = listed(call)
    used = for %{"state" => "running", "last_used" => at} <- all, do: at
    next = if used != [], do: div(Enum.min(used), 1000) + @idle_hours * 3600 + 1
    Call.app(call, "database").timer(call, "stop_idle", %{}, next)
  end

  @doc false
  # A simulator's state changed: every app watching is told. For `IphoneSimulator.Simulator`.
  def changed(call), do: Call.changed(call)

  # Computer Use asks for the caller's screens: each running simulator of theirs is one, called what it is, and acted
  # on with `screen`.
  @impl true
  def hook("computer-use.screens", _about, call) do
    {answers, failed} = Asks.each(Mac.macs(call), &Mac.run!(call, &1, "screens"))

    screens =
      for {mac, listed} <- answers, s <- listed, Call.reaches?(call, s["artifact"]) do
        %{
          "name" => s["name"],
          "description" => "#{s["description"]}, an #{s["model"]} simulator on #{mac.name}",
          "width" => s["width"],
          "height" => s["height"],
          "tool" => "screen",
          "inputs" => %{"simulator" => s["name"]}
        }
      end

    %{"screens" => screens, "failed" => named(failed)}
  end

  # Computer Use's `action` as idb's `ui` plays, each a list of its arguments, a coordinate in the screenshot's pixels
  # as {"px": n}, which the Mac turns into the whole points idb takes: a click is a tap, a right click a long press, a
  # drag a swipe, a scroll a swipe the other way.
  defp plays(action, inputs) do
    at = fn x, y -> [%{px: x}, %{px: y}] end

    case {action, inputs} do
      {"click", %{"button" => "middle"}} -> [~w(button HOME)]
      {"click", %{"x" => x, "y" => y, "button" => "right"}} -> [["tap" | at.(x, y)] ++ ~w(--duration 1)]
      {"click", %{"x" => x, "y" => y}} -> [["tap" | at.(x, y)]]
      {"double_click", %{"x" => x, "y" => y}} -> [["tap" | at.(x, y)], ["tap" | at.(x, y)]]
      {"drag", %{"path" => [first | rest]}} -> [["swipe" | at.(first["x"], first["y"])] ++ at.(List.last(rest)["x"], List.last(rest)["y"]) ++ ~w(--duration 0.5)]
      {"scroll", %{"x" => x, "y" => y, "direction" => direction} = inputs} -> [scroll(x, y, direction, inputs["amount"] || 5)]
      {"type", %{"text" => text}} -> [["text", text]]
      {"key", %{"keys" => keys}} -> Enum.map(String.split(keys), &key/1)
      _ -> raise "#{action} needs more: Computer Use's tools say what each action takes"
    end
  end

  # A scroll is a swipe the other way, as a finger scrolls: 80 pixels for each step, at most 600.
  defp scroll(x, y, direction, amount) do
    far = min(80 * amount, 600)
    {dx, dy} = %{"up" => {0, far}, "down" => {0, -far}, "left" => {far, 0}, "right" => {-far, 0}}[direction]
    ["swipe", %{px: x}, %{px: y}, %{px: max(x + dx, 0)}, %{px: max(y + dy, 0)}] ++ ~w(--duration 0.3)
  end

  # A key or a combination, as xdotool names them (ctrl+a, Return), as idb presses it: the key's USB HID usage,
  # with its modifiers. A Mac's ⌘ is idb's --command.
  @usages %{
    "return" => 40, "enter" => 40, "escape" => 41, "backspace" => 42, "tab" => 43, "space" => 44, "delete" => 76,
    "right" => 79, "left" => 80, "down" => 81, "up" => 82, "home" => 74, "end" => 77, "prior" => 75, "next" => 78,
    "page_up" => 75, "page_down" => 78
  }
  @modifiers %{"ctrl" => "--control", "control" => "--control", "shift" => "--shift", "alt" => "--option", "super" => "--command", "cmd" => "--command"}

  defp key(combination) do
    {mods, [name]} = Enum.split(String.split(String.downcase(combination), "+"), -1)

    usage =
      cond do
        @usages[name] -> @usages[name]
        name =~ ~r/^[a-z]$/ -> 4 + :binary.first(name) - ?a
        name =~ ~r/^[1-9]$/ -> 30 + :binary.first(name) - ?1
        name == "0" -> 39
        true -> raise "idb has no key #{name}"
      end

    ["key" | Enum.map(mods, &(@modifiers[&1] || raise("idb has no modifier #{&1}")))] ++ ["#{usage}"]
  end

  defp did("click", %{"x" => x, "y" => y, "button" => "right"}), do: "Long-pressed at #{x}, #{y}"
  defp did("click", %{"button" => "middle"}), do: "Pressed Home"
  defp did("click", %{"x" => x, "y" => y}), do: "Tapped at #{x}, #{y}"
  defp did("double_click", %{"x" => x, "y" => y}), do: "Tapped twice at #{x}, #{y}"
  defp did("drag", %{"path" => path}), do: "Swiped through #{length(path)} points"
  defp did("scroll", %{"direction" => direction} = inputs), do: "Scrolled #{direction} #{inputs["amount"] || 5}"
  defp did("type", %{"text" => text}), do: "Typed #{String.length(text)} characters"
  defp did("key", %{"keys" => keys}), do: "Pressed #{keys}"

  # Runs `command` on the Mac of the simulator called `inputs["simulator"]`.
  defp on(call, inputs, command, arguments) do
    s = simulator!(call, inputs)
    Mac.run!(call, s["mac"], command, Map.put(arguments, :udid, s["udid"]))
  end

  defp simulator!(call, %{"simulator" => name}) do
    {simulators, failed} = simulators(call)
    Enum.find(simulators, &(&1["name"] == name)) || raise("You have no simulator called #{name}#{Service.unanswered(failed)}")
  end

  defp mac!(call, name) do
    case {Mac.macs(call), name} do
      {[], _} -> raise Call.Refused, "None of your Macs has the One App open."
      {[mac | _], nil} -> mac
      {macs, name} ->
        Enum.find(macs, &(String.downcase(&1.name) == String.downcase(name))) ||
          raise Call.Refused, "None of your Macs with the One App open is called #{name}: they're #{Enum.map_join(macs, ", ", & &1.name)}."
    end
  end

  # The simulators this call may use, as `list` gives them.
  defp listed(call) do
    {simulators, failed} = simulators(call)
    {Enum.map(simulators, &Map.drop(&1, ["mac", "artifact", "udid", "simctl"])), failed}
  end

  # The simulators this call may use, on each of its Macs with the One App open, each in the state kept for it, or else
  # the one its Mac says, with its Mac (`mac`) and its name (`machine`).
  defp simulators(call) do
    {answers, failed} = Asks.each(Mac.macs(call), &Mac.run!(call, &1, "list"))
    kept = if answers == [], do: %{}, else: kept(call)

    simulators =
      for {mac, listed} <- answers, s <- listed, Call.reaches?(call, s["artifact"]) do
        s = Map.merge(s, %{"mac" => mac, "machine" => mac.name})
        Map.merge(s, kept[id(s)] || %{"state" => state(s["simctl"]), "step" => nil, "why" => nil})
      end

    {simulators, named(failed)}
  end

  defp named(failed), do: Map.new(failed, fn {mac, why} -> {mac.name, why} end)

  # A simulator's state, as its Mac's simctl says it.
  defp state("Booted"), do: "running"
  defp state("Booting"), do: "starting"
  defp state("Shutting Down"), do: "stopping"
  defp state(nil), do: "gone"
  defp state(_), do: "stopped"
end
