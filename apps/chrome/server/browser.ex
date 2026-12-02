defmodule Chrome.Browser do
  @moduledoc """
  Runs browsers on its machine, each Google Chrome behind the wall (`Sandbox`) with Microsoft's Playwright MCP server
  beside it, outside, driving it over its DevTools Protocol. Its machine is a Linux one or a Mac.

  A browser is a Chrome the machine already has (Google's package on Linux, at `/opt/google/chrome`; `/Applications` on
  a Mac), read-only, or else Google's own, which it downloads into its folder (`dpkg -x` of Google's .deb, or a Mac's
  .pkg expanded, so a person's browser is the one they'd install) and looks at again each day for a newer one. It's
  started `--headless=new`, so nothing is drawn on anyone's screen and nothing takes focus, with the normal user agent of
  its version and none of what Playwright's launch adds (`--enable-automation`), so sites see a person's Chrome, with the
  GPU where the machine has one, and Chrome's own sandbox on where it nests in the wall's (Linux; on a Mac the wall is the
  only sandbox, as Seatbelt can't be applied inside Seatbelt). It has no network, not even this machine's own: its web is
  a proxy (`Chrome.Gate`) it reaches by a unix socket, and its DevTools port reaches this service by another, which the
  wall's relay (`Sandbox.relay/0`) joins to the ports Chrome speaks (ports of the browser's own, picked as it starts: a
  Mac has one loopback for everything on it). It may read its own
  program, the machine's fonts (and Noto's, which it downloads for what the machine has none of) and the machine's Chrome
  policies, and write only its own folder, `browsers/<session>`, whose
  `profile` is its user data dir.

  A browser a person uses themselves (`headed`) draws Chrome's own window, its toolbar, tabs and extensions, on a screen
  of its own: on Linux, an X server (the machine's Xvfb) started inside the same wall, before Chrome, whose display the
  wall's relay joins to a unix socket, and that to a port of this machine's loopback, which WebRTC's sender shows live
  and plays the person's input on. A Mac or
  Windows PC has no screen but its person's, where a window would appear, so only a Linux machine with Xvfb runs one.

  Playwright's MCP server is Node's: Node itself is downloaded from nodejs.org into this service's folder, checked by its
  published SHA-256, and the MCP server installed beside it with npm, once.
  """
  use GenServer
  @behaviour OneCore.Service
  require Logger
  alias OneCore.Command

  # What a browser may hold in memory, as a medium container's was.
  @memory 4 * 1024 * 1024 * 1024
  @mcp "@playwright/mcp@0.0.85"
  # How long a request to a browser's MCP server may take. Playwright's own wait to connect to Chrome is as long
  # (`--cdp-timeout`, 30 s unless it's said), so it never gives up on a Chrome that's slow to start before the call does.
  @request 120_000
  # How long a browser may go unused before it's stopped: its folder, so its profile, stays.
  @idle :timer.hours(2)
  # Chrome's profile is `Local State` and `Default`, without its caches, and its cookies as DevTools gives them
  # (`@cookies`). A Service Worker's ScriptCache stays: it's the only copy of an extension's background script. Chrome's
  # own Cookies file stays behind: it's encrypted with a key of the OS it was written on (Linux's, a Mac's keychain,
  # Windows' DPAPI), which no other machine can read.
  @pack [
    "--exclude=./Default/Cookies",
    "--exclude=./Default/Cookies-journal",
    "--exclude=./Default/Cache",
    "--exclude=./Default/Code Cache",
    "--exclude=./Default/GPUCache",
    "--exclude=./Default/DawnGraphiteCache",
    "--exclude=./Default/DawnWebGPUCache",
    "--exclude=./Default/Service Worker/CacheStorage"
  ]

  # What a machine's fonts must draw: each need is met by any font that fontconfig says covers it, else by Noto's, pinned
  # by its commit and checked by its SHA-256. Chinese, Japanese and Korean are one file, Noto Sans CJK's.
  @noto [
    %{
      covers: ["lang=zh", "lang=ja", "lang=ko"],
      file: "NotoSansCJK-Regular.ttc",
      url: "https://github.com/notofonts/noto-cjk/raw/f8d157532fbfaeda587e826d4cd5b21a49186f7c/Sans/OTC/NotoSansCJK-Regular.ttc",
      sha256: "b76b0433203017ca80401b2ee0dd69350349871c4b19d504c34dbdd80541690a"
    },
    %{
      covers: ["lang=ar"],
      file: "NotoSansArabic-Regular.ttf",
      url: "https://github.com/notofonts/notofonts.github.io/raw/d14cc173a70dc57962ed2d4ad278fc9df83bf9f3/fonts/NotoSansArabic/hinted/ttf/NotoSansArabic-Regular.ttf",
      sha256: "bdff3e5659d67e67def05b33f749683b9376ae819d65d3dd62ac4640b3aaef48"
    },
    %{
      covers: ["color=true"],
      file: "NotoColorEmoji.ttf",
      url: "https://github.com/googlefonts/noto-emoji/raw/99701e07d3d1fe1bdbcdb14964547f0fd592966f/2D/fonts/NotoColorEmoji.ttf",
      sha256: "15671215ab769fdc7162a045d56fd7d7e477c51b04e6b3c761d914d8fdd6cc44"
    }
  ]

  # What keeps Chrome from work nobody asked it for: its own networking, updating, syncing and the suggestions it makes,
  # and a limit to the processes it makes for pages (its site isolation and GPU stay). Never Playwright's launch defaults,
  # which turn off Chrome's throttling of pages nobody's looking at.
  @quiet_flags ~w(--disable-background-networking --disable-component-update --disable-sync --disable-default-apps --disable-breakpad --disable-features=Translate,OptimizationHints,MediaRouter --renderer-process-limit=4)

  # How long a browser may go with no call and nobody watching it live before it's frozen (`freeze/1`): its Chrome keeps
  # its pages and its memory and uses no CPU, and the next call thaws it. Windows trims a suspended process's memory (the
  # Surface's Chrome went from 1.1 GB to 0.5 GB), which its next call pages back in, and measured 2 to 3 s against 1 s
  # unfrozen at best and 17 to 29 s on a busy machine, so there it's frozen only after a longer quiet spell.
  @quiet :timer.seconds(90)
  @quiet_windows :timer.minutes(10)

  @close ~S"""
  (async () => {
    const info = await (await fetch(process.argv[1] + "/json/version")).json()
    const ws = new WebSocket(info.webSocketDebuggerUrl.replace(/^ws:\/\/[^/]+/, process.argv[1].replace(/^http/, "ws")))
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Browser.close" }))
    ws.onclose = () => process.exit(0)
    setTimeout(() => process.exit(0), 5000)
  })().catch(() => process.exit(1))
  """

  # A browser's cookies, every one, session cookies too, in the file its profile keeps them in between runs, as
  # DevTools' `Storage.getCookies` gives them, so they open on any OS (`@pack`) and a sign-in that's only a session
  # cookie (Okta's, NetSuite's) stays signed in.
  @cookies "cookies.json"
  @cookies_out ~S"""
  (async () => {
    const info = await (await fetch(process.argv[1] + "/json/version")).json()
    const ws = new WebSocket(info.webSocketDebuggerUrl.replace(/^ws:\/\/[^/]+/, process.argv[1].replace(/^http/, "ws")))
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Storage.getCookies" }))
    ws.onmessage = ({ data }) => {
      const said = JSON.parse(data)
      if (said.id !== 1) return
      if (said.error) (console.error(said.error.message), process.exit(1))
      require("fs").writeFileSync(process.argv[2], JSON.stringify(said.result.cookies))
      process.exit(0)
    }
  })().catch((e) => (console.error(String(e)), process.exit(1)))
  """

  # Puts them back with `Storage.setCookies`. A cookie of one host alone is set by its URL, which keeps it that host's
  # (a `__Host-` cookie can't have a domain at all), and one of a domain by its domain.
  @cookies_in ~S"""
  (async () => {
    const cookies = JSON.parse(require("fs").readFileSync(process.argv[2], "utf8")).map((c) => ({
      name: c.name, value: c.value, path: c.path, secure: c.secure, httpOnly: c.httpOnly, priority: c.priority,
      ...(c.domain.startsWith(".") ? { domain: c.domain } : { url: `${c.secure || c.sourceScheme === "Secure" ? "https" : "http"}://${c.domain}${c.path}` }),
      ...(c.sameSite && { sameSite: c.sameSite }),
      ...(!c.session && { expires: c.expires }),
      ...(c.sourceScheme && { sourceScheme: c.sourceScheme }),
      ...(c.sourcePort !== undefined && { sourcePort: c.sourcePort }),
      ...(c.partitionKey && { partitionKey: c.partitionKey }),
    }))
    const info = await (await fetch(process.argv[1] + "/json/version")).json()
    const ws = new WebSocket(info.webSocketDebuggerUrl.replace(/^ws:\/\/[^/]+/, process.argv[1].replace(/^http/, "ws")))
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Storage.setCookies", params: { cookies } }))
    ws.onmessage = ({ data }) => {
      const said = JSON.parse(data)
      if (said.id !== 1) return
      if (said.error) (console.error(said.error.message), process.exit(1))
      process.exit(0)
    }
  })().catch((e) => (console.error(String(e)), process.exit(1)))
  """

  @impl OneCore.Service
  def called, do: "Chrome's browsers"

  @impl OneCore.Service
  def os, do: ["linux", "darwin", "win32"]

  @impl OneCore.Service
  def needs do
    "A Linux machine with the wall (bubblewrap and systemd, as Sandbox's service says), and either Google Chrome " <>
      "installed from Google's package or dpkg, to unpack the one this downloads from Google, and the libraries Chrome " <>
      "needs; or a Mac, with Google Chrome in Applications or pkgutil, to expand the one this downloads from Google. " <>
      "Node and Playwright's MCP server are downloaded here the first time, which takes the network. A browser a " <>
      "person uses themselves, Chrome's own window on a screen of its own, needs a Linux machine with Xvfb (the " <>
      "package xvfb)."
  end

  # A machine runs browsers where it has the wall and a Chrome it can run: Google's package, or the tool to unpack the one
  # it downloads. What a Chrome that's here lacks of a Linux machine's libraries is said by `ldd`.
  @impl OneCore.Service
  def lacks do
    case platform() do
      :linux ->
        cond do
          System.find_executable("bwrap") == nil -> "bubblewrap isn't installed, which is the wall a browser runs behind"
          System.find_executable("systemd-run") == nil -> "systemd-run isn't installed, which limits a browser's memory"
          not File.exists?(installed()) and System.find_executable("dpkg") == nil -> "Google Chrome isn't installed, and dpkg isn't either, to unpack the one this would download"
          not File.exists?(installed()) -> nil
          true -> missing(installed())
        end

      :mac ->
        cond do
          not File.exists?("/usr/bin/sandbox-exec") -> "sandbox-exec isn't on this Mac, which is the wall a browser runs behind"
          not File.exists?(installed()) and System.find_executable("pkgutil") == nil -> "Google Chrome isn't in Applications, and pkgutil isn't here either, to expand the one this would download"
          true -> nil
        end

      :windows ->
        # The wall's own check, which says what an AppContainer here lacks, is Sandbox's (`Sandbox.Wall`), and Google's own
        # Chrome is fetched when none is installed: nothing else is needed.
        nil
    end
  end

  defp platform do
    case :os.type() do
      {:unix, :linux} -> :linux
      {:unix, :darwin} -> :mac
      {:win32, _} -> :windows
    end
  end

  # Where Google's package puts Chrome's program on this machine.
  defp installed do
    case platform() do
      :linux -> "/opt/google/chrome/chrome"
      :mac -> "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
      # Where Google's installer puts it for everyone, or for the person alone.
      :windows -> Enum.find(windows_installs(), &File.exists?/1) || hd(windows_installs())
    end
  end

  defp windows_installs do
    for root <- [System.get_env("ProgramFiles") || "C:/Program Files", System.get_env("ProgramFiles(x86)") || "C:/Program Files (x86)", System.get_env("LOCALAPPDATA")], root != nil, do: Path.join(root, "Google/Chrome/Application/chrome.exe")
  end

  defp missing(chrome) do
    case Command.run(["ldd", chrome], 30) do
      %{exit: 0, stdout: out} ->
        case for(line <- String.split(out, "\n"), line =~ "not found", do: line |> String.split(" ") |> Enum.at(0, "") |> String.trim()) do
          [] -> nil
          libs -> "Chrome needs libraries this machine lacks: #{Enum.join(libs, ", ")}"
        end

      _ ->
        nil
    end
  end

  # --- what the machine does for the app

  # The screen a headed browser's Chrome draws on, and its X server's display inside the wall: its TCP port is 6000 more.
  @screen_size {1280, 800}
  @display 0

  # Starts the X server inside the wall, then the program it's given, on its display. Xvfb says its display once it's
  # ready (`-displayfd`), down a pipe that ends with it, so Chrome never starts before it, nor waits for one that failed.
  # It listens on the wall's own loopback too, for the relay. Its access control is off: nothing reaches that loopback
  # but the relay's socket, which only this machine's user can.
  @x11 ~S"""
  { "$0" :__DISPLAY__ -screen 0 __SIZE__x24 -listen tcp -ac -displayfd 3 3>&1 >&2 & } | read -r _
  export DISPLAY=:__DISPLAY__
  exec "$@"
  """

  @doc "Whether this machine can run a headed browser: Linux, with Xvfb."
  def headed?(_service), do: platform() == :linux and System.find_executable("Xvfb") != nil

  @doc """
  Starts the browser `session` (or gives the one running), at `url` if it's given, with `user_data` if it's given:
  the link and key a profile's blob is fetched with, unpacked into its user data dir, and `headed`, Chrome's own window
  on a screen of its own, for a person to use. Gives where it listens.
  """
  def open(service, session, url, user_data, headed \\ false) do
    case GenServer.call(service, {:open, session, url, user_data, headed}, :infinity) do
      {:ok, running} -> running
      {:error, why} -> raise why
    end
  end

  @doc "Whether the browser is running here, its Chrome and the MCP server."
  def alive?(service, session), do: GenServer.call(service, {:alive, session})

  @doc "Makes an HTTP request to the browser's MCP server, and gives the response: `status`, `headers` and `body`."
  def request(service, session, headers, body) do
    %{mcp_port: port} = GenServer.call(service, {:use, session}) || raise "#{session} isn't running"

    response =
      Req.post!("http://127.0.0.1:#{port}/mcp", headers: headers, body: body, retry: false, decode_body: false, receive_timeout: @request)

    %{
      "status" => response.status,
      "headers" => Map.new(response.headers, fn {name, values} -> {name, Enum.join(List.wrap(values), ", ")} end),
      "body" => response.body
    }
  end

  @doc """
  Quits the browser's Chrome as a person would, over its DevTools Protocol, so it writes everything down, and packs what
  of its user data dir travels into a gzipped tarball beside it. Gives its path and size.
  """
  def quit(service, session) do
    %{cdp: cdp, node: node, folder: folder} = GenServer.call(service, {:use, session}) || raise "#{session} isn't running"
    profile = Path.join(folder, "profile")
    cookies_out!(service, node, cdp, profile)
    ended = run_node(service, node, @close, ["http://127.0.0.1:#{cdp}"], 30)
    GenServer.call(service, {:stopped?, session, 10_000}, 15_000)
    preferences = Path.join(profile, "Default/Preferences")
    if File.exists?(preferences), do: File.write!(preferences, String.replace(File.read!(preferences), ~s("exit_type":"Crashed"), ~s("exit_type":"Normal")))
    tarball = Path.join(folder, "user-data.tar.gz")

    # GNU tar is told to keep patterns whole and not to mind a file Chrome writes as it's read; a Mac's tar knows neither.
    gnu = if platform() == :linux, do: ["--anchored", "--warning=no-file-changed"], else: []

    case Command.run(["tar", "-czf", tarball, "-C", profile] ++ gnu ++ @pack ++ ["./Local State", "./Default", "./" <> @cookies], 120) do
      %{exit: code} when code in [0, 1] -> %{"user_data" => tarball, "size" => File.stat!(tarball).size, "closed" => ended.exit == 0}
      %{stderr: why} -> raise "Couldn't pack #{session}'s user data dir: #{String.trim(why)}"
    end
  end


  @doc """
  Streams the browser's screen as WebRTC video, to the app whose SDP offer `request` has, as JSON, with the ICE servers
  to use and WebRTC's sender for each kind of machine (`webrtc`'s `sender`): this machine's, run here beside the
  service, answers it and carries on by itself until the app goes or the browser stops. A headed browser's is its whole
  screen, Chrome's window and all, by its display; any other's is its page, reached by its DevTools address as
  Playwright's MCP server does. Gives the SDP answer.
  """
  def stream(service, session, request) do
    %{cdp: cdp, folder: folder} = b = GenServer.call(service, {:use, session}) || raise "#{session} isn't running"
    request = JSON.decode!(request)
    sender = sender(service, request["sender"])
    # The X11 source reaches the display DISPLAY names.
    {source, env} =
      case b[:display] do
        nil -> {%{"kind" => "cdp", "port" => cdp}, []}
        display -> {%{"kind" => "x11"}, [{"DISPLAY", display}]}
      end

    config = Map.merge(Map.take(request, ["offer", "iceServers"]), %{"log" => Path.join(folder, "stream.log"), "watching" => Path.join(folder, "watching"), "source" => source})
    file = Path.join(folder, "stream-#{System.unique_integer([:positive])}.json")
    File.write!(file, JSON.encode!(config))

    case Command.run([sender, file], 30, env: env) do
      %{exit: 0, stdout: answer} -> answer
      %{stderr: why} -> raise "Couldn't stream the browser's screen: #{String.trim(why)}"
    end
  end

  # WebRTC's sender for this kind of machine, downloaded the first time, and checked.
  defp sender(service, senders) do
    kind = OneCore.Builds.target()
    %{"url" => url, "sha256" => sha256} = senders[kind] || raise "WebRTC has no sender for #{kind}"
    file = Path.join(OneCore.Service.folder(service), "stream-#{sha256}" <> if(match?({:win32, _}, :os.type()), do: ".exe", else: ""))

    if not File.exists?(file) do
      %{status: 200, body: body} = Req.get!(url, decode_body: false, retry: false, receive_timeout: 300_000)
      if Base.encode16(:crypto.hash(:sha256, body), case: :lower) != sha256, do: raise("#{url} isn't the file expected")
      File.write!(file <> ".part", body)
      File.chmod!(file <> ".part", 0o755)
      File.rename!(file <> ".part", file)
    end

    file
  end

  @doc "Sends the tarball `quit/2` packed by `link`, sealed with `key`: its size."
  def send_profile(service, session, link, key) do
    %{folder: folder} = GenServer.call(service, {:use, session}) || %{folder: folder(service, session)}
    Chrome.Sealed.put(Path.join(folder, "user-data.tar.gz"), Base.decode64!(key), link)
  end

  @doc "Runs the script `upload` gathers with, in the browser's folder, as Node does."
  def gather(service, session, script, arguments) do
    %{node: node, folder: folder} = GenServer.call(service, {:use, session}) || raise "#{session} isn't running"
    out = Path.join(folder, "output")
    File.mkdir_p!(out)

    run_node(service, node, script, arguments, 60, env: [{"SAVING", out}, {"DOWNLOADS", Path.join(folder, "home/Downloads")}])
  end

  @doc "Sends the file `name` of the browser's output, which `gather/4` made, by `link`, sealed with `key`: its size."
  def send_file(service, session, name, link, key) do
    %{folder: folder} = GenServer.call(service, {:use, session}) || raise "#{session} isn't running"
    Chrome.Sealed.put(Path.join([folder, "output", name]), Base.decode64!(key), link)
  end

  @doc "Removes the file `name` of the browser's output."
  def remove_file(service, session, name) do
    %{folder: folder} = GenServer.call(service, {:use, session}) || raise "#{session} isn't running"
    File.rm(Path.join([folder, "output", name]))
    :ok
  end

  @doc "Removes the file `name` Chrome downloaded."
  def remove_download(service, session, name) do
    %{folder: folder} = GenServer.call(service, {:use, session}) || raise "#{session} isn't running"
    File.rm(Path.join([folder, "home/Downloads", name]))
    :ok
  end

  @doc "Stops the browser and removes everything of it, its profile too."
  def close(service, session) do
    with {:error, why} <- GenServer.call(service, {:close, session}, 30_000), do: raise(why)
  end

  @doc "The browsers on this machine: each session, and whether it's running now. Those stopped are only their folders."
  def list(service), do: GenServer.call(service, :list)

  @doc "Stops the browsers unused for `idle` milliseconds, keeping their folders, and gives their sessions."
  def stop_idle(service, idle), do: GenServer.call(service, {:stop_idle, idle}, 30_000)

  @doc "Runs `script` in Node against the browser's DevTools address, as the machine's `screen` does, and gives what it printed."
  def cdp(service, session, script, arguments) do
    %{node: node, cdp: cdp} = GenServer.call(service, {:use, session}) || raise "#{session} isn't running"
    run_node(service, node, script, ["http://127.0.0.1:#{cdp}" | arguments], 60)
  end

  # Runs a script in Node from a file of the service's, named for it, as a command line can't hold one on every kind of
  # machine. Its arguments are `process.argv.slice(1)`, as `node -e` has them, so the file's own name is taken out first.
  defp run_node(service, node, script, arguments, timeout, options \\ []) do
    source = "process.argv.splice(1, 1);\n" <> script
    file = Path.join(OneCore.Service.folder(service), "script-" <> Base.encode16(:crypto.hash(:sha256, source), case: :lower) <> ".js")
    if not File.exists?(file), do: File.write!(file, source)
    Command.run([node, file | arguments], timeout, options)
  end

  # Writes the browser's cookies into its profile (`@cookies`), for whatever starts from it next.
  defp cookies_out!(service, node, cdp, profile) do
    case run_node(service, node, @cookies_out, ["http://127.0.0.1:#{cdp}", Path.join(profile, @cookies)], 30) do
      %{exit: 0} -> :ok
      %{stderr: why} -> raise "Couldn't read the browser's cookies: #{String.trim(why)}"
    end
  end

  # Puts back the cookies its profile came with, before any page loads, and lets go of the file: Chrome keeps them
  # from here, in its own.
  defp cookies_in!(service, node, cdp, profile) do
    file = Path.join(profile, @cookies)

    if File.exists?(file) do
      case run_node(service, node, @cookies_in, ["http://127.0.0.1:#{cdp}", file], 30) do
        %{exit: 0} -> File.rm!(file)
        %{stderr: why} -> raise "Couldn't put back the profile's cookies: #{String.trim(why)}"
      end
    end
  end

  defp folder(service, session), do: Path.join([OneCore.Service.folder(service), "browsers", session])

  # --- the service

  @impl GenServer
  def init(_) do
    Process.flag(:trap_exit, true)
    Process.send_after(self(), :idle, :timer.minutes(10))
    Process.send_after(self(), :quiet, div(@quiet, 4))
    # Chrome and Node are fetched in the background: a browser asked for while they're coming waits for them.
    Process.send_after(self(), :updated, :timer.hours(24))
    {:ok, %{ready: nil, waiting: [], browsers: %{}}, {:continue, :prepare}}
  end

  @impl GenServer
  def handle_continue(:prepare, state), do: {:noreply, prepare(state)}

  # In a process of its own, so a browser asked for meanwhile starts at once and not after the test's ten seconds.
  def handle_continue(:self_test, %{ready: %{chrome: _} = ready} = state) do
    service = self()
    Task.start_link(fn -> self_tested(service, ready) end)
    {:noreply, state}
  end

  def handle_continue(:self_test, state), do: {:noreply, state}

  # Chrome starts behind Windows' wall only because the relay loads a library into it first (`--preload`, which stops its
  # crash handler failing there), and a new version of Chrome may stop that working. So the first time a version is here
  # one is started and stopped, and where it can't start, the machine says so (`OneCore.Service.lack/2`), where a person
  # reads what a server lacks, and not only in the next `open` that fails. A version is tested once: what it did is kept.
  defp self_tested(service, %{version: version} = ready) do
    if platform() == :windows do
      file = Path.join(OneCore.Service.folder(service), "self-test")

      why =
        case File.read(file) do
          {:ok, saved} -> with [^version, why] <- String.split(saved, "\n", parts: 2), do: why, else: (_ -> started_once(service, ready, version, file))
          {:error, _} -> started_once(service, ready, version, file)
        end

      OneCore.Service.lack(service, if(why == "", do: nil, else: "#{version} doesn't start behind the wall here: #{why}"))
    end
  end

  # What an earlier test left (the server stopped partway through it) is removed first.
  defp started_once(service, ready, version, file) do
    File.rm_rf(folder(service, "self-test"))

    why =
      try do
        stop(start(service, "self-test", nil, nil, ready, nil, false), nil)
        ""
      rescue
        e -> e |> Exception.message() |> String.trim() |> String.slice(0, 400)
      end

    File.rm_rf(folder(service, "self-test"))
    File.rm(Path.join([OneCore.Service.folder(service), "used", "self-test"]))
    File.write!(file, version <> "\n" <> why)
    why
  end

  defp prepare(state) do
    service = self()

    task =
      Task.async(fn ->
        with chrome when is_binary(chrome) <- timed("ensure chrome", fn -> ensure_chrome(service) end),
             %{} = node <- timed("ensure node", fn -> ensure_node(service) end),
             :ok <- timed("ensure fonts", fn -> ensure_fonts(service) end),
             {:ok, version} <- version(chrome),
             do: Map.merge(node, %{chrome: chrome, version: version})
      end)

    %{state | ready: task}
  end

  @impl GenServer
  def handle_info(:updated, state) do
    Process.send_after(self(), :updated, :timer.hours(24))
    {:noreply, if(state.ready, do: state, else: prepare(state))}
  end

  def handle_info({ref, result}, %{ready: %Task{ref: ref}} = state) do
    Process.demonitor(ref, [:flush])
    # Those waiting for a setup that failed are told why; the next open to come tries it again.
    for {from, _ask} = waiting <- state.waiting do
      case result do
        {:error, why} -> GenServer.reply(from, {:error, why})
        _ -> send(self(), {:again, waiting})
      end
    end

    {:noreply, %{state | ready: result, waiting: []}, {:continue, :self_test}}
  end

  def handle_info({:again, {from, ask}}, state) do
    case handle_call(ask, from, state) do
      {:reply, reply, state} ->
        GenServer.reply(from, reply)
        {:noreply, state}

      other ->
        other
    end
  end

  # A browser nobody has called or watched for a while is frozen, so it costs nothing while it waits.
  def handle_info(:quiet, state) do
    Process.send_after(self(), :quiet, div(@quiet, 4))
    used = OneCore.Service.used(self())
    now = System.system_time(:millisecond)

    browsers =
      Map.new(state.browsers, fn {session, b} ->
        quiet? = now - Map.get(used, session, now) > quiet() and not watched?(b)
        {session, if(alive(b) and not b.frozen and quiet?, do: frozen(b, session), else: b)}
      end)

    {:noreply, %{state | browsers: browsers}}
  end

  def handle_info(:idle, state) do
    Process.send_after(self(), :idle, :timer.minutes(10))
    {:noreply, elem(stopped_idle(state, @idle), 1)}
  end

  # A browser's Chrome ending ends the browser; what it said last is kept for the call that finds it gone.
  def handle_info({port, {:exit_status, status}}, state) do
    case Enum.find(state.browsers, fn {_, b} -> port in [b.wall, b.mcp] end) do
      {session, b} ->
        Logger.warning("#{if port == b.wall, do: "Chrome", else: "The MCP server"} of #{session} ended with status #{status}#{if b.frozen, do: " while frozen"}")
        for from <- b.waiters, do: GenServer.reply(from, :ok)
        {:noreply, %{state | browsers: Map.put(state.browsers, session, %{stop(b, status) | waiters: []})}}

      nil ->
        {:noreply, state}
    end
  end

  def handle_info({port, {:data, data}}, state) do
    case Enum.find(state.browsers, fn {_, b} -> b.wall == port end) do
      {session, b} -> {:noreply, %{state | browsers: Map.put(state.browsers, session, %{b | said: String.slice(b.said <> data, -2000, 2000)})}}
      nil -> {:noreply, state}
    end
  end

  # What it holds open ending (its gate or its DevTools address) ends the browser: it couldn't load a page.
  def handle_info({:EXIT, pid, reason}, state) do
    case Enum.find(state.browsers, fn {_, b} -> pid in [b.gate, b.bridge, b.screen] end) do
      {session, b} ->
        Logger.warning("The #{%{b.gate => "gate", b.bridge => "DevTools address", b.screen => "screen's address"}[pid]} of #{session} ended (#{inspect(reason)})#{if b.frozen, do: " while frozen"}")
        {:noreply, %{state | browsers: Map.put(state.browsers, session, stop(b, :gate))}}

      nil -> {:noreply, state}
    end
  end

  def handle_info({:give_up, session, from}, state) do
    case state.browsers[session] do
      %{waiters: waiters} = b ->
        if from in waiters do
          GenServer.reply(from, :ok)
          {:noreply, %{state | browsers: Map.put(state.browsers, session, %{stop(b, nil) | waiters: waiters -- [from]})}}
        else
          {:noreply, state}
        end

      nil ->
        {:noreply, state}
    end
  end

  def handle_info(_other, state), do: {:noreply, state}

  @impl GenServer
  def handle_call({:open, session, url, user_data, headed} = ask, from, state) do
    case state.ready do
      %Task{} ->
        {:noreply, %{state | waiting: [{from, ask} | state.waiting]}}

      # A setup that failed (nodejs.org not reached) is tried again by the next open, which waits for it.
      {:error, _} ->
        {:noreply, %{prepare(state) | waiting: [{from, ask}]}}

      ready ->
        case state.browsers[session] do
          %{wall: port} = b when is_port(port) ->
            used(session)
            {:reply, {:ok, running(b)}, %{state | browsers: Map.put(state.browsers, session, thawed(b))}}

          old ->
            try do
              b = timed("start", fn -> start(self(), session, url, user_data, ready, old, headed) end)
              {:reply, {:ok, running(b)}, %{state | browsers: Map.put(state.browsers, session, b)}}
            rescue
              e -> {:reply, {:error, Exception.message(e)}, state}
            end
        end
    end
  end

  def handle_call({:alive, session}, _from, state), do: {:reply, alive(state.browsers[session]), state}

  def handle_call({:use, session}, _from, state) do
    case state.browsers[session] do
      %{} = b ->
        if alive(b), do: used(session)
        b = if alive(b), do: thawed(b), else: b
        {:reply, if(alive(b), do: Map.put(b, :node, state.ready.node)), %{state | browsers: Map.put(state.browsers, session, b)}}

      nil ->
        {:reply, nil, state}
    end
  end

  # Waits for Chrome to end of its own accord, which it does once it's quit, then stops what's left.
  def handle_call({:stopped?, session, within}, from, state) do
    case state.browsers[session] do
      %{wall: port} = b when is_port(port) ->
        Process.send_after(self(), {:give_up, session, from}, within)
        {:noreply, %{state | browsers: Map.put(state.browsers, session, %{b | waiters: [from | b.waiters]})}}

      _ ->
        {:reply, :ok, state}
    end
  end

  def handle_call({:close, session}, _from, state) do
    with %{} = b <- state.browsers[session], do: stop(b, nil)

    # Another program can hold a file of it (an antivirus scanning it, an indexer): the browser is stopped, and closing it
    # says what is left, so it stays listed to be closed again.
    removed =
      case File.rm_rf(folder(self(), session)) do
        {:ok, _} -> :ok
        {:error, reason, file} -> {:error, "Closing #{session} left #{file}: #{:file.format_error(reason)}"}
      end

    {:reply, removed, %{state | browsers: Map.delete(state.browsers, session)}}
  end

  def handle_call(:list, _from, state) do
    folders = Path.join(OneCore.Service.folder(self()), "browsers")
    sessions = if File.dir?(folders), do: File.ls!(folders), else: []
    used = OneCore.Service.used(self())

    browsers =
      for s <- sessions do
        created = File.stat!(Path.join(folders, s), time: :posix).ctime * 1000
        %{"session" => s, "running" => alive(state.browsers[s]), "created" => created, "last_used" => Map.get(used, s, created)}
      end

    {:reply, browsers, state}
  end

  def handle_call({:stop_idle, idle}, _from, state) do
    {stopped, state} = stopped_idle(state, idle)
    {:reply, stopped, state}
  end

  defp stopped_idle(state, idle) do
    used = OneCore.Service.used(self())
    now = System.system_time(:millisecond)

    stopped = for {session, %{wall: port}} <- state.browsers, is_port(port), now - Map.get(used, session, now) > idle, do: session
    browsers = Enum.reduce(stopped, state.browsers, fn session, all -> Map.update!(all, session, &stop_saving_cookies(&1, state.ready)) end)
    {stopped, %{state | browsers: browsers}}
  end

  # Stops a browser that starts again from its folder (`open` once it's unused, or the server is back): its cookies are
  # written down first, as `quit` does, else a sign-in that's only a session cookie is gone when it starts again. One
  # whose Chrome can't answer is stopped all the same, its cookies as they were last written down.
  defp stop_saving_cookies(b, ready) do
    b = thawed(b)

    try do
      if alive(b), do: cookies_out!(self(), ready.node, b.cdp, Path.join(b.folder, "profile"))
    rescue
      e -> Logger.warning("#{Exception.message(e)}, so it starts again without the cookies it has now")
    end

    stop(b, nil)
  end

  # Whether someone is watching the browser live: its stream's sender touches a file while it runs.
  defp watched?(b) do
    case File.stat(Path.join(b.folder, "watching"), time: :posix) do
      {:ok, %{mtime: touched}} -> System.os_time(:second) - touched < 15
      {:error, _} -> false
    end
  end

  defp quiet, do: if(platform() == :windows, do: @quiet_windows, else: @quiet)

  defp frozen(b, session) do
    sandbox(& &1.freeze(b.wall))
    Logger.debug("Chrome #{session} frozen")
    %{b | frozen: true}
  rescue
    e ->
      Logger.error("Chrome #{session} couldn't be frozen: #{Exception.message(e)}")
      b
  end

  # A frozen browser answers nothing, so whatever calls it thaws it first; one that can't be thawed is stopped, which is
  # what a call to it finds, and `open` starts it again from its folder.
  defp thawed(%{frozen: true} = b) do
    sandbox(& &1.thaw(b.wall))
    %{b | frozen: false}
  rescue
    e ->
      Logger.error("Chrome couldn't be thawed, so it's stopped: #{Exception.message(e)}")
      stop(b, :thaw)
  end

  defp thawed(b), do: b

  defp alive(%{wall: wall, mcp: mcp}), do: is_port(wall) and is_port(mcp) and Port.info(wall) != nil and Port.info(mcp) != nil
  defp alive(nil), do: false

  defp running(b), do: %{"cdp" => b.cdp, "mcp" => b.mcp_port}
  defp used(session), do: OneCore.Service.touch(self(), session)

  # --- a browser

  # Starts Chrome behind the wall, its gate and its DevTools address, then the MCP server beside it: the browser's
  # whole state.
  defp start(service, session, url, user_data, %{version: version, node: node, mcp: cli, chrome: chrome}, old, headed) do
    if headed and not headed?(service), do: raise("This machine can't show Chrome's own window: only a Linux machine with Xvfb can")
    folder = folder(service, session)
    fonts = Path.join(OneCore.Service.folder(service), "fonts")
    profile = Path.join(folder, "profile")
    home = Path.join(folder, "home")
    File.mkdir_p!(profile)
    File.mkdir_p!(home)
    if old, do: stop(old, nil)

    if user_data do
      tarball = Path.join(folder, "user-data.tar.gz")
      Chrome.Sealed.get(user_data["link"], Base.decode64!(user_data["key"]), tarball)

      case Command.run(["tar", "-xzf", tarball, "-C", profile], 120) do
        %{exit: 0} -> File.rm(tarball)
        %{stderr: why} -> raise "Couldn't open the profile #{session} was handed: #{String.trim(why)}"
      end
    end

    run = Path.join(System.tmp_dir!(), "one-chrome-" <> Base.encode16(:crypto.strong_rand_bytes(4), case: :lower))
    File.mkdir_p!(run)
    {:ok, gate} = Chrome.Gate.start_link(Path.join(run, "proxy.sock"), session)
    {major, agent} = agent(version)
    # Xvfb has no GPU to give a headed Chrome, which draws its window by itself.
    gpu? = platform() == :linux and File.dir?("/dev/dri") and not headed
    {width, height} = @screen_size
    # Ports of the browser's own: the wall's loopback is its own on Linux, but a Mac has one for all that runs on it.
    {cdp_port, proxy_port} = {free_port(), free_port()}

    flags =
      # A headed Chrome's own bar warning of the flags the wall needs (`--no-sandbox` where its sandbox can't nest) is
      # one its person can't act on: `--test-type` is the switch Chrome's bad-flags prompt skips it for.
      if(headed, do: ["--window-position=0,0", "--test-type"], else: ["--headless=new"]) ++
        ["--user-data-dir=#{profile}", "--remote-debugging-port=#{cdp_port}", "--proxy-server=http://127.0.0.1:#{proxy_port}"] ++
        ["--proxy-bypass-list=<-loopback>", "--no-first-run", "--no-default-browser-check", "--window-size=#{width},#{height}"] ++
        # What a headless Chrome says of itself that a person's doesn't; a headed one says what a person's does already.
        if(headed, do: [], else: ["--user-agent=#{agent}", "--disable-blink-features=AutomationControlled"]) ++
        @quiet_flags ++
        if(gpu?, do: ~w(--use-angle=vulkan --enable-features=Vulkan --ignore-gpu-blocklist), else: []) ++
        platform_flags(platform()) ++
        [url || "about:blank"]

    wall =
      OneCore.Apps.run(["network"], "sandbox", fn _at, versions ->
        sandbox = versions["sandbox"].app
        serve = ["--serve", "#{run}/cdp.sock=#{cdp_port}"] ++ if(headed, do: ["--serve", "#{run}/x11.sock=#{6000 + @display}"], else: [])
        arguments = serve ++ ["--forward", "#{proxy_port}=#{run}/proxy.sock"] ++ preload(platform(), sandbox) ++ ["--" | x11(headed, chrome)] ++ flags

        sandbox.start(sandbox.relay(), arguments, %{
          read: Enum.filter([program(chrome), sandbox.relay(), "/etc/opt/chrome/policies", fonts] ++ preloaded(platform(), sandbox) ++ font_reads(platform()) ++ gpu_reads(gpu?) ++ x11_reads(headed), &(&1 && File.exists?(&1))),
          write: [run, profile, home],
          ports: [cdp_port, proxy_port],
          devices: if(gpu?, do: Enum.filter(["/dev/dri", "/dev/nvidia0", "/dev/nvidiactl", "/dev/nvidia-uvm"], &File.exists?/1), else: []),
          seatbelt: seatbelt(platform()),
          env: environment(platform(), home, fonts),
          memory: @memory
        })
      end)

    wall =
      case wall do
        {:ok, wall} -> wall
        {:error, why} -> raise "The wall didn't start Chrome: #{why}"
      end

    said = listening(wall)
    {cdp, bridge} = Chrome.Pump.listen(Path.join(run, "cdp.sock"))
    devtools!(cdp, wall)
    cookies_in!(service, node, cdp, profile)
    output = Path.join(folder, "output")
    File.mkdir_p!(output)
    {mcp_port, mcp} = mcp(node, cli, cdp, output, home)
    OneCore.Service.touch(service, session)
    # The display by its TCP port, which is its number and 6000: x11rb 0.14, the sender's, reads a socket's path in DISPLAY
    # and then connects to /tmp/.X11-unix/X0 all the same.
    {display, screen} =
      if headed do
        {port, screen} = Chrome.Pump.listen(Path.join(run, "x11.sock"))
        {"127.0.0.1:#{port - 6000}", screen}
      else
        {nil, nil}
      end

    %{wall: wall, run: run, gate: gate, bridge: bridge, cdp: cdp, mcp: mcp, mcp_port: mcp_port, folder: folder, said: said, version: major, waiters: [], frozen: false, display: display, screen: screen}
  end

  # What the wall runs: Chrome, or for a headed browser the X server first and Chrome on its display (`@x11`).
  defp x11(false, chrome), do: [chrome]

  defp x11(true, chrome) do
    {width, height} = @screen_size
    script = @x11 |> String.replace("__DISPLAY__", to_string(@display)) |> String.replace("__SIZE__", "#{width}x#{height}")
    ["/bin/sh", "-c", script, System.find_executable("Xvfb"), chrome]
  end

  # What the X server reads: itself, the shell it runs the keymap compiler with, that compiler and its keymaps.
  defp x11_reads(true), do: ["/bin/sh", System.find_executable("Xvfb"), System.find_executable("xkbcomp"), "/usr/share/X11/xkb"]
  defp x11_reads(false), do: []

  # Windows' preload for Chrome's crash handler (`Sandbox.hook/0`): the relay loads it into Chrome before it runs.
  defp preload(:windows, sandbox), do: ["--preload", sandbox.hook()]
  defp preload(_platform, _sandbox), do: []
  defp preloaded(:windows, sandbox), do: [sandbox.hook()]
  defp preloaded(_platform, _sandbox), do: []

  # Calls the Sandbox app's module, which is one version a time, as each of this service's calls on it is.
  defp sandbox(function), do: OneCore.Apps.run(["network"], "sandbox", fn _at, versions -> function.(versions["sandbox"].app) end)

  # A free port of this machine's loopback.
  defp free_port do
    {:ok, probe} = :gen_tcp.listen(0, ip: {127, 0, 0, 1})
    {:ok, port} = :inet.port(probe)
    :gen_tcp.close(probe)
    port
  end

  # What's read of Chrome's own files: its folder on Linux and Windows, a Mac's whole application.
  defp program(chrome) do
    case platform() do
      :linux -> Path.dirname(chrome)
      # Windows lets every app read Program Files, and a Chrome fetched here is made so when it's unpacked (`unpacked!/3`),
      # so the wall isn't asked to grant it, which takes seconds for Chrome's half a gigabyte.
      :windows -> nil
      :mac ->
        parts = Path.split(chrome)
        parts |> Enum.take(Enum.find_index(parts, &String.ends_with?(&1, ".app")) + 1) |> Path.join()
    end
  end

  # Chrome's own sandbox nests in the wall's on Linux where namespaces can be made; on a Mac it can't be applied inside
  # Seatbelt at all, and its keychain must never prompt on a person's screen.
  defp platform_flags(:linux), do: if(nested?(), do: [], else: ["--no-sandbox"])
  defp platform_flags(:mac), do: ~w(--no-sandbox --use-mock-keychain --disable-crash-reporter)

  # Chrome's own sandbox doesn't nest in an AppContainer either: its browser process exits before it logs a line.
  defp platform_flags(:windows), do: ["--no-sandbox"]

  defp environment(:linux, home, fonts), do: %{"HOME" => home, "LANG" => "C.UTF-8", "FONTCONFIG_FILE" => fontconfig(home, fonts)}
  defp environment(:mac, home, _fonts), do: %{"HOME" => home, "LANG" => "en_US.UTF-8"}
  defp environment(:windows, home, _fonts), do: %{"HOME" => home}

  # What a Mac's wall lets Chrome do beyond its own (`Sandbox.start/3`'s `seatbelt`), found by running it under
  # `deny default` and reading what Seatbelt refused: Chrome's own names in the per-user folders it finds by `confstr`
  # (not `TMPDIR`), the system services it asks for, the GPU's Metal, a few files it reads. Never a person's own Chrome.
  defp seatbelt(platform) when platform in [:linux, :windows], do: ""

  defp seatbelt(:mac) do
    ~s"""
    (deny mach-lookup (with no-log) (global-name "com.apple.diagnosticd"))
    (allow file-read* file-write* network-bind network-outbound (regex #"^/private/var/folders/[^/]+/[^/]+/(T/\.?com\.google\.Chrome\.|T/scoped_dir|C/com\.google\.Chrome\.helper/|X/com\.google\.Chrome\.code_sign_clone)"))
    (allow file-read* (literal "/private/etc/passwd") (subpath "/usr/share/icu") (literal "/Library/Preferences/.GlobalPreferences.plist") (subpath "/Library/Fonts") (literal "#{Path.join(System.user_home!(), ".CFUserTextEncoding")}"))
    (allow file-read-data file-write-data (literal "/dev/autofs_nowait") (literal "/dev/dtracehelper"))
    (allow file-ioctl (literal "/dev/dtracehelper"))
    (allow system-info)
    (allow process-info* (target self))
    (allow process-info-pidinfo process-info-setcontrol process-info-dirtycontrol)
    (allow ipc-posix-shm*)
    (allow signal (target children))
    (allow file-issue-extension)
    (allow iokit-get-properties)
    (allow network-outbound (literal "/private/var/run/syslog"))
    (allow mach-register (global-name-regex #"^com\.google\.Chrome\.MachPortRendezvousServer\."))
    (allow mach-lookup (global-name-regex #"^com\.google\.Chrome\.MachPortRendezvousServer\."))
    (allow mach-lookup (global-name "com.apple.system.notification_center" "com.apple.system.opendirectoryd.libinfo" "com.apple.coreservices.launchservicesd" "com.apple.distributed_notifications@Uv3" "com.apple.logd" "com.apple.tccd.system" "com.apple.windowserver.active" "com.apple.CARenderServer" "com.apple.CoreServices.coreservicesd" "com.apple.DiskArbitration.diskarbitrationd" "com.apple.analyticsd" "com.apple.bsd.dirhelper" "com.apple.coreservices.quarantine-resolver" "com.apple.dock.server" "com.apple.lsd.mapdb" "com.apple.lsd.modifydb" "com.apple.pasteboard.1" "com.apple.system.opendirectoryd.membership" "com.apple.tccd" "com.apple.MTLCompilerService"))
    (allow iokit-open-user-client (iokit-user-client-class "AGXDeviceUserClient" "IOSurfaceRootUserClient"))
    (allow iokit-open (iokit-registry-entry-class "AGXAccelerator" "IOSurfaceRoot"))
    (deny file-read* file-write* (subpath "#{Path.join(System.user_home!(), "Library/Application Support/Google")}"))
    """
  end

  # What Chrome's the GPU wants: its drivers' files, which the wall otherwise has none of.
  defp gpu_reads(true), do: ["/sys", "/usr/share/glvnd", "/usr/share/vulkan"]
  defp gpu_reads(false), do: []

  # The machine's fonts, which fontconfig reads, and its cache of them.
  defp font_reads(:linux), do: ["/etc/fonts", "/usr/share/fonts", "/usr/local/share/fonts", "/var/cache/fontconfig"]
  defp font_reads(platform) when platform in [:mac, :windows], do: []

  # Fontconfig's configuration for a browser: the machine's, and the folder of Noto's fonts too.
  defp fontconfig(home, fonts) do
    file = Path.join(home, "fonts.conf")

    File.write!(file, """
    <?xml version="1.0"?>
    <!DOCTYPE fontconfig SYSTEM "fonts.dtd">
    <fontconfig>
      <include ignore_missing="yes">/etc/fonts/fonts.conf</include>
      <dir>#{fonts}</dir>
      <cachedir>#{home}/.cache/fontconfig</cachedir>
    </fontconfig>
    """)

    file
  end

  # What Chrome says its version is, once for each time it's fetched. Windows' Chrome prints its crash handler's complaint (with
  # the time) beside it.
  # Chrome that can't run here says why as it's asked its version: a Linux machine missing the libraries it loads
  # (libnss3 and the rest Google's .deb depends on) says which.
  defp version(chrome) do
    said = Command.run([chrome, "--version"], 30)

    case Regex.run(~r/Google Chrome [\d.]+/, said.stdout <> said.stderr) do
      [version] -> {:ok, version}
      nil -> {:error, "Chrome doesn't run on this machine: #{String.trim(said.stdout <> said.stderr)}"}
    end
  end

  # The normal user agent of Chrome's version on this kind of machine (Chrome reduces it to the major version, and a Mac's
  # says Intel and 10_15_7 whatever it is).
  defp agent(version) do
    [major] = Regex.run(~r/(\d+)\.\d+\.\d+\.\d+/, version, capture: :all_but_first)
    system = %{linux: "X11; Linux x86_64", mac: "Macintosh; Intel Mac OS X 10_15_7", windows: "Windows NT 10.0; Win64; x64"}[platform()]
    {major, "Mozilla/5.0 (#{system}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/#{major}.0.0.0 Safari/537.36"}
  end

  # What Chrome says as it starts, up to its saying that DevTools listens: asked before that, its address only fails, and each
  # attempt is a connection the relay refuses, which Windows' sockets don't close quietly. Chrome ending, or saying nothing
  # of the kind in 30 seconds, is left to `devtools!/3`.
  defp listening(wall, said \\ "") do
    receive do
      {^wall, {:data, data}} ->
        said = said <> data
        if said =~ "DevTools listening on", do: String.slice(said, -2000, 2000), else: listening(wall, said)

      {^wall, {:exit_status, status}} ->
        raise "Chrome ended at once, with status #{status}: #{said}"
    after
      30_000 -> String.slice(said, -2000, 2000)
    end
  end

  defp flush(wall) do
    receive do
      {^wall, {:data, data}} -> data <> flush(wall)
    after
      0 -> ""
    end
  end

  # Waits for Chrome's DevTools to answer on its address here.
  defp devtools!(port, wall, tries \\ 200) do
    case Req.get("http://127.0.0.1:#{port}/json/version", retry: false, receive_timeout: 2000) do
      {:ok, %{status: 200}} ->
        :ok

      _ when tries == 0 ->
        raise "Chrome's DevTools didn't answer: #{flush(wall)}"

      _ ->
        receive do
          {^wall, {:exit_status, status}} -> raise "Chrome ended at once, with status #{status}: #{flush(wall)}"
        after
          100 -> devtools!(port, wall, tries - 1)
        end
    end
  end

  # Playwright's MCP server, on a port of its own, on Chrome's DevTools address, with one browser context that every MCP
  # session shares, so a session started again finds the same pages.
  defp mcp(node, cli, cdp, output, home) do
    {:ok, probe} = :gen_tcp.listen(0, ip: {127, 0, 0, 1})
    {:ok, port} = :inet.port(probe)
    :gen_tcp.close(probe)

    process =
      Port.open({:spawn_executable, node}, [
        :binary, :exit_status, :stderr_to_stdout,
        args: [cli, "--port", "#{port}", "--host", "127.0.0.1", "--cdp-endpoint", "http://127.0.0.1:#{cdp}", "--cdp-timeout", "#{@request}", "--shared-browser-context", "--output-dir", output],
        env: [{~c"HOME", String.to_charlist(home)}]
      ])

    waited!(port, process)
    {port, process}
  end

  defp waited!(port, process, tries \\ 80) do
    case :gen_tcp.connect({127, 0, 0, 1}, port, [], 500) do
      {:ok, socket} ->
        :gen_tcp.close(socket)

      {:error, _} when tries == 0 ->
        raise "Playwright's MCP server didn't listen on port #{port}"

      {:error, _} ->
        receive do
          {^process, {:exit_status, status}} -> raise "Playwright's MCP server ended at once, with status #{status}"
        after
          250 -> waited!(port, process, tries - 1)
        end
    end
  end

  # Stops a browser: Chrome and its wall, the MCP server, the gate and the DevTools address, and the sockets folder.
  defp stop(b, status) do
    # The MCP server isn't walled, so it's ended here; Chrome's wall ends it and everything it started.
    stopped =
      for port <- [b.wall, b.mcp], is_port(port), Port.info(port) != nil do
        if port == b.wall, do: sandbox(& &1.stop(port)), else: kill(port)
        port
      end

    # Each ends once everything it started has, and so has let go of its files.
    for port <- stopped do
      receive do
        {^port, {:exit_status, _}} -> :ok
      after
        5_000 -> :ok
      end
    end

    for pid <- [b.gate, b.bridge, b.screen], pid, do: Process.exit(pid, :kill)
    File.rm_rf(b.run)
    %{b | wall: status, mcp: nil}
  end

  # Ends a program this process started, as a port, with everything it started.
  defp kill(port) do
    with {:os_pid, pid} <- Port.info(port, :os_pid) do
      case platform() do
        :windows -> Command.run(["taskkill", "/T", "/F", "/PID", to_string(pid)], 10)
        _ -> Command.run(["kill", "-KILL", to_string(pid)], 10)
      end
    end
  end

  # Whether a program in the wall can make namespaces of its own, as Chrome's sandbox does to wall in its renderers.
  # Most can; Ubuntu's AppArmor (`kernel.apparmor_restrict_unprivileged_userns`) lets bubblewrap make its own and no
  # child of it, so there Chrome is told it has no sandbox of its own (`--no-sandbox`) and the wall is the only one. The
  # machine says which by trying it, each time a browser starts (a tenth of a second).
  defp nested? do
    walled =
      OneCore.Apps.run(["network"], "sandbox", fn _at, versions ->
        versions["sandbox"].app.start("/usr/bin/unshare", ["--user", "--pid", "--net", "--fork", "--", "/usr/bin/true"], %{read: ["/usr/bin/unshare", "/usr/bin/true"], env: %{}, memory: 256 * 1024 * 1024})
      end)

    with {:ok, port} <- walled do
      receive do
        {^port, {:exit_status, status}} -> status == 0
      after
        15_000 -> false
      end
    else
      _ -> false
    end
  end

  # --- Chrome and Node, fetched

  # Google's Chrome as the machine has it, else Google's own, in this service's folder, by its ETag so that a newer one
  # is fetched beside it and the one before goes once it's in.
  defp ensure_chrome(service) do
    if File.exists?(installed()) do
      installed()
    else
      folder = Path.join(OneCore.Service.folder(service), "chrome")
      File.mkdir_p!(folder)
      {url, relative} = download(platform())
      etag = Req.head!(url, retry: false, redirect: true).headers["etag"] |> List.wrap() |> Enum.join() |> String.replace(~r/[^A-Za-z0-9]/, "")
      target = Path.join(folder, etag)
      chrome = Path.join(target, relative)

      if not File.exists?(chrome) do
        package = Path.join(folder, "chrome-package")
        Req.get!(url, into: File.stream!(package), retry: false, receive_timeout: 600_000)
        File.rm_rf!(target <> ".part")
        File.mkdir_p!(target <> ".part")
        unpacked!(platform(), package, target <> ".part")
        File.rename!(target <> ".part", target)
        File.rm(package)
        for old <- File.ls!(folder), old != etag, do: File.rm_rf(Path.join(folder, old))
      end

      chrome
    end
  rescue
    e -> {:error, "Couldn't get Google's Chrome: #{Exception.message(e)}"}
  end

  # Google's own Chrome for this machine: where it comes from, and where its program is once unpacked.
  defp download(:linux) do
    arch = if String.starts_with?(to_string(:erlang.system_info(:system_architecture)), "aarch64"), do: "arm64", else: "amd64"
    {"https://dl.google.com/linux/direct/google-chrome-stable_current_#{arch}.deb", "opt/google/chrome/chrome"}
  end

  # Google's enterprise installer, a .msi, which is unpacked and never run.
  defp download(:windows), do: {"https://dl.google.com/dl/chrome/install/googlechromestandaloneenterprise64.msi", "Chrome-bin/chrome.exe"}

  defp download(:mac), do: {"https://dl.google.com/chrome/mac/universal/stable/gcem/GoogleChrome.pkg", "Google Chrome.app/Contents/MacOS/Google Chrome"}

  defp unpacked!(:linux, package, into) do
    case Command.run(["dpkg", "-x", package, into], 300) do
      %{exit: 0} -> :ok
      %{stderr: why} -> raise "Couldn't unpack Google's Chrome: #{String.trim(why)}"
    end
  end

  # Chrome in the .msi is five archives deep (the .msi holds an installer, which holds `updater.7z`, which holds
  # Chrome's own installer, which holds `chrome.7z`), each opened by 7-Zip, which is fetched first. The folder is made
  # readable by every app before anything goes in it, so what's unpacked there is too, and the wall doesn't grant it each
  # time a browser starts.
  defp unpacked!(:windows, package, into) do
    sevenzip = ensure_7zip(Path.join(Path.dirname(Path.dirname(into)), "7-zip"))
    grant_all_apps!(into)
    work = into <> "-work"
    File.rm_rf!(work)
    File.mkdir_p!(work)

    archive =
      Enum.reduce(["Binary.GoogleChromeInstaller", "updater.7z", "**/*_chrome_installer.exe", "chrome.7z"], package, fn wanted, from ->
        next = extracted!(sevenzip, from, work, wanted)
        if from != package, do: File.rm!(from)
        next
      end)

    unseven!(sevenzip, archive, into)
    File.rm_rf!(work)
  end

  # The one file `wanted` names in what 7-Zip makes of `archive`, which it's moved out to `work`.
  defp extracted!(sevenzip, archive, work, wanted) do
    out = Path.join(work, "out-#{System.unique_integer([:positive])}")
    unseven!(sevenzip, archive, out)
    [found | _] = glob(Path.join(out, wanted))
    kept = Path.join(work, Path.basename(found))
    File.rename!(found, kept)
    File.rm_rf!(out)
    kept
  end

  # 7-Zip's exit status 1 is a warning (the .msi's installer has a stub in front of its archive).
  defp unseven!(sevenzip, archive, out) do
    case Command.run([sevenzip, "x", "-y", "-o" <> out, archive], 900) do
      %{exit: code} when code in [0, 1] -> :ok
      %{stderr: why, stdout: said} -> raise "Couldn't unpack Google's Chrome: #{String.trim(why <> said)}"
    end
  end

  # A glob, whose backslash is an escape, so a path as Windows writes it is given with its forward slashes.
  defp glob(pattern), do: pattern |> String.replace("\\", "/") |> Path.wildcard()

  # What Windows grants Program Files: every app, here the folder and what's made in it, to read and run.
  defp grant_all_apps!(folder) do
    case Command.run(["icacls", String.replace(folder, "/", "\\"), "/grant", "*S-1-15-2-1:(OI)(CI)RX", "/Q"], 60) do
      %{exit: 0} -> :ok
      %{stderr: why, stdout: said} -> raise "Couldn't let apps read #{folder}: #{String.trim(why <> said)}"
    end
  end

  # 7-Zip's own .msi, taken apart as an administrative install does (no install), by its SHA-256.
  @sevenzip "https://www.7-zip.org/a/7z2606-x64.msi"
  @sevenzip_sha256 "6dc822569e777d9a3ecd5ffcbc22b55600af87e6c5d9810a64e8566cf5a4af9f"
  defp ensure_7zip(folder) do
    exe = Enum.find(glob(Path.join(folder, "**/7z.exe")), &File.exists?/1)

    if exe do
      exe
    else
      File.mkdir_p!(folder)
      msi = Path.join(folder, "7z.msi")
      %{status: 200, body: body} = Req.get!(@sevenzip, decode_body: false, retry: false, receive_timeout: 120_000)
      if Base.encode16(:crypto.hash(:sha256, body), case: :lower) != @sevenzip_sha256, do: raise("#{@sevenzip} isn't the file expected")
      File.write!(msi, body)

      case Command.run(["msiexec", "/a", String.replace(msi, "/", "\\"), "/qn", "TARGETDIR=" <> String.replace(Path.join(folder, "unpacked"), "/", "\\")], 120) do
        %{exit: 0} -> File.rm(msi)
        %{stderr: why, stdout: said} -> raise "Couldn't unpack 7-Zip: #{String.trim(why <> said)}"
      end

      [exe | _] = glob(Path.join(folder, "**/7z.exe"))
      exe
    end
  end

  # A Mac's .pkg expands with `pkgutil`, its application among what's inside.
  defp unpacked!(:mac, package, into) do
    expanded = into <> "-expanded"
    File.rm_rf!(expanded)

    case Command.run(["pkgutil", "--expand-full", package, expanded], 600) do
      %{exit: 0} ->
        [app | _] = glob(Path.join(expanded, "**/Google Chrome.app"))
        File.rename!(app, Path.join(into, "Google Chrome.app"))
        File.rm_rf!(expanded)

      %{stderr: why} ->
        raise "Couldn't expand Google's Chrome: #{String.trim(why)}"
    end
  end

  # The service's folder `fonts` of Noto's fonts for what the machine's own don't draw (as a browser behind the wall sees
  # them: only the folders it may read), each downloaded once and checked. It's empty where the machine has them all.
  defp ensure_fonts(service) do
    # A Mac's own fonts are read through the wall's profile, and Noto's are for fontconfig, which Chrome uses on Linux.
    if platform() == :linux, do: noto(service), else: :ok
  end

  defp noto(service) do
    folder = Path.join(OneCore.Service.folder(service), "fonts")
    File.mkdir_p!(folder)

    for font <- @noto, missing?(folder, font.covers) do
      file = Path.join(folder, font.file)

      if not File.exists?(file) do
        %{status: 200, body: body} = Req.get!(font.url, decode_body: false, retry: false, receive_timeout: 600_000)
        if Base.encode16(:crypto.hash(:sha256, body), case: :lower) != font.sha256, do: raise("#{font.url} isn't the file expected")
        File.write!(file <> ".part", body)
        File.rename!(file <> ".part", file)
      end

      font.file
    end
    |> then(fn wanted -> for old <- File.ls!(folder), old not in wanted, do: File.rm(Path.join(folder, old)) end)

    :ok
  rescue
    e -> {:error, "Couldn't get Noto's fonts: #{Exception.message(e)}"}
  end

  # Whether no font the wall can read covers each of `covers` (fontconfig patterns). Its own fonts are left out, and a
  # person's own, which the wall can't read, by pointing fontconfig's home somewhere empty.
  defp missing?(folder, covers) do
    env = [{"HOME", folder}, {"XDG_DATA_HOME", folder}, {"XDG_CONFIG_HOME", folder}, {"XDG_CACHE_HOME", folder}]

    Enum.any?(covers, fn pattern ->
      case Command.run(["fc-list", ":" <> pattern, "family"], 30, env: env) do
        %{exit: 0, stdout: out} -> String.trim(out) == ""
        _ -> true
      end
    end)
  end

  # Node, the latest 22 that nodejs.org publishes, checked by its SHA-256, with Playwright's MCP server installed beside it.
  defp ensure_node(service) do
    folder = Path.join(OneCore.Service.folder(service), "node")
    File.mkdir_p!(folder)
    arch = if String.starts_with?(to_string(:erlang.system_info(:system_architecture)), "aarch64"), do: "arm64", else: "x64"
    os = %{linux: "linux", mac: "darwin", windows: "win"}[platform()]
    base = "https://nodejs.org/dist/latest-v22.x/"
    sums = Req.get!(base <> "SHASUMS256.txt", retry: false).body
    # Windows' Node is a .zip with its program at the top, which a Windows tar (bsdtar) opens as the others' .tar.gz.
    {extension, program, npm} =
      if platform() == :windows,
        do: {".zip", "node.exe", "node_modules/npm/bin/npm-cli.js"},
        else: {".tar.gz", "bin/node", "lib/node_modules/npm/bin/npm-cli.js"}

    [sha, file] = Regex.run(~r/^(\w+)\s+(node-v[\d.]+-#{os}-#{arch}#{Regex.escape(extension)})$/m, sums, capture: :all_but_first)
    unpacked = Path.join(folder, String.replace_suffix(file, extension, ""))
    node = Path.join(unpacked, program)

    if not File.exists?(node) do
      %{status: 200, body: body} = Req.get!(base <> file, decode_body: false, retry: false, receive_timeout: 600_000)
      if Base.encode16(:crypto.hash(:sha256, body), case: :lower) != sha, do: raise("#{file} isn't the file nodejs.org published")
      tarball = Path.join(folder, file)
      File.write!(tarball, body)
      %{exit: 0} = Command.run(["tar", "-xf", tarball, "-C", folder], 300)
      File.rm(tarball)
      for old <- File.ls!(folder), old != Path.basename(unpacked), do: File.rm_rf(Path.join(folder, old))
    end

    cli = Path.join(unpacked, "mcp/node_modules/@playwright/mcp/cli.js")

    if not File.exists?(cli) do
      File.mkdir_p!(Path.join(unpacked, "mcp"))
      path = if platform() == :windows, do: unpacked <> ";" <> System.get_env("SystemRoot", "C:\\Windows") <> "\\System32", else: Path.join(unpacked, "bin") <> ":/usr/bin:/bin"

      case Command.run([node, Path.join(unpacked, npm), "install", "--prefix", Path.join(unpacked, "mcp"), "--ignore-scripts", "--no-audit", "--no-fund", @mcp], 600, env: [{"PATH", path}, {"HOME", folder}]) do
        %{exit: 0} -> :ok
        %{stderr: why} -> raise "Couldn't install Playwright's MCP server: #{String.trim(why)}"
      end
    end

    %{node: node, mcp: cli}
  rescue
    e -> {:error, "Couldn't get Node and Playwright's MCP server: #{Exception.message(e)}"}
  end

  # An app's update changes what a machine must have fetched (Chrome, Node, fonts), which is looked at again; the browsers
  # that are running carry on.
  @impl GenServer
  def code_change(_old, state, _extra) do
    state = %{state | browsers: Map.new(state.browsers, fn {session, b} -> {session, b |> Map.put_new(:frozen, false) |> Map.put_new(:display, nil) |> Map.put_new(:screen, nil)} end)}
    {:ok, if(match?(%Task{}, state.ready), do: state, else: prepare(state))}
  end

  @impl GenServer
  def terminate(_reason, state), do: for({_, %{wall: port} = b} <- state.browsers, is_port(port), do: stop_saving_cookies(b, state.ready))

  # One of its steps as a span, `chrome <step>`, since what it downloads and starts here is none of a call's own.
  defp timed(step, fun), do: :otel_tracer.with_span(:opentelemetry.get_application_tracer(__MODULE__), "chrome " <> step, %{}, fn _span -> fun.() end)
end
