defmodule Chrome.Browser do
  @moduledoc """
  Runs browsers, each Google Chrome in a container of its own, with Microsoft's Playwright MCP server beside it driving
  it over its DevTools Protocol (`OneCore.Container`, from `browser/`): with Podman on a network server, or as a
  Cloudflare Container where the network's fallback server stands in. The container is the browser's wall, and
  `browser/control.js` says what's in it and what it answers: Chrome runs in a network of its own with nothing but its
  loopback, and the web it reaches is a gate's that lets it reach the public internet and nothing else, not the
  machine it's on, the networks that machine is on, or this network's own address. Chrome is the one Google's package
  installs, as a person's would be, as of when the app's image was last built.

  A browser is headless, or headed (`open`'s `headed`), Chrome's own window on a screen of its own (Xvfb's, in its
  container), which WebRTC's sender shows live and plays its person's input on. Nobody using it for a while freezes it
  in its container, which the next call thaws.

  Its profile is its container's while it runs. It stops once it's gone unused for `@idle`, its profile packed as
  `quit` packs it and kept in the bucket, and starts again from that, on whichever server next opens it. What's kept is
  sealed (`OneCore.Sealed`), so whoever holds the bucket can't read its person's sign-ins: each copy is
  `chrome/browsers/<session>/<copy>`, under a key made from the browser's own key and the copy's name, which the app
  keeps encrypted for its person and hands `open/6`. The service keeps that key on its own disk while the browser may
  run, to seal what it keeps as it stops it.
  """
  use GenServer
  @behaviour OneCore.Service
  require Logger
  alias OneCore.{Bucket, Container, Sealed}

  @image "server/browser"
  # What a browser may hold in memory, as a medium container's was.
  @memory 4 * 1024 * 1024 * 1024
  # How long a browser may go unused before it's stopped, its profile kept.
  @idle :timer.hours(2)
  # How long its container runs on with nothing asked of it, past which it's stopped even if nothing kept its profile,
  # as where this service was meanwhile gone (a server that restarted, the fallback moved): its last kept profile stays.
  @container_idle @idle + :timer.minutes(30)
  # How long a request to a browser's MCP server may take: Playwright's own wait for Chrome is as long.
  @request 120_000
  # Chrome's DevTools address in its container, where the scripts this service runs there reach it.
  @cdp "http://127.0.0.1:9222"

  # Gets WebRTC's sender for the container's kind of machine (checked by its SHA-256, once), and runs it with the
  # config it's given: a headed browser's whole screen by its display, any other's page by its DevTools address. The
  # sender answers the offer, says so, and carries on by itself until the app goes or the browser stops.
  @stream ~S"""
  const fs = require("fs")
  const crypto = require("crypto")
  const { execFileSync } = require("child_process")
  const [url, sha256, config] = process.argv.slice(1)
  ;(async () => {
    const sender = `/tmp/sender-${sha256}`
    if (!fs.existsSync(sender)) {
      const body = Buffer.from(await (await fetch(url)).arrayBuffer())
      if (crypto.createHash("sha256").update(body).digest("hex") !== sha256) throw new Error(`${url} isn't the file expected`)
      fs.writeFileSync(sender + ".part", body, { mode: 0o755 })
      fs.renameSync(sender + ".part", sender)
    }
    const headed = fs.existsSync("/tmp/.X11-unix/X0")
    const file = `/data/stream-${Date.now()}.json`
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(config), source: headed ? { kind: "x11" } : { kind: "cdp", port: 9222 } }))
    process.stdout.write(execFileSync(sender, [file], { env: { ...process.env, ...(headed && { DISPLAY: ":0" }) } }))
  })().catch((e) => (console.error(e.message), process.exit(1)))
  """

  @impl OneCore.Service
  def called, do: "Chrome's browsers"

  @impl OneCore.Service
  def os, do: ["linux"]

  @impl OneCore.Service
  def needs do
    "Podman, to run each browser in a container of its own, about 4 GB of memory each while it runs, or else the " <>
      "network's Cloudflare fallback, which runs each as a Cloudflare Container. The first browser on a server loads " <>
      "Chrome's image (about 1.2 GB) from the network's bucket."
  end

  @impl OneCore.Service
  def lacks, do: Container.lacks()

  @doc """
  Starts the browser `session` (or gives the one running), with `user_data` if it's given: the link and key a
  profile's blob is fetched with, as a tarball of its user data dir. A browser stopped as unused starts from its kept
  profile instead. A `headed` one is Chrome's own window on a screen of its own, for a person to use. `key` is the
  browser's own (base64), which its kept profile is sealed under. Gives where it listens.
  """
  def open(service, session, _url, user_data, headed, key) do
    key = Base.decode64!(key)
    file = key_file(service, session)
    File.mkdir_p!(Path.dirname(file))
    File.write!(file, key)
    File.chmod!(file, 0o600)
    at = Container.start(service, @image, instance: session, memory: @memory, idle: @container_idle, env: %{"REFUSE" => own_host()})
    OneCore.Service.touch(service, session)
    %{"running" => running, "profile" => profile} = Req.get!(at <> "/", retry: false).body

    if not running do
      # A container that's just started has no profile: it's the one handed, else the one kept as it stopped.
      if not profile, do: with_file(fn file -> if profile!(session, user_data, key, file), do: put!(at, "user-data.tar.gz", file) end)
      Req.post!(at <> "/start", json: %{headed: headed}, retry: false, receive_timeout: @request)
    end

    %{"session" => session}
  end

  # The profile the browser starts from, in `file`: `user_data`'s, else the one kept as it last stopped; false if neither.
  # One kept before kept profiles were sealed is sealed as it's read, and its plain copy goes.
  defp profile!(_session, %{"link" => link, "key" => sealing}, _key, file), do: Sealed.get(link, Base.decode64!(sealing), file) && true

  defp profile!(session, nil, key, file) do
    case List.last(Bucket.list(copies(session))) do
      nil ->
        plain = Bucket.download_file(plain(session), file) != :absent
        if plain, do: seal!(session, key, file)
        plain

      copy ->
        Sealed.get(link(copy, :read), copy_key(key, copy), file) && true
    end
  end

  @doc "Whether the browser is running, its Chrome and the MCP server."
  def alive?(service, session) do
    case Container.address(service, @image, instance: session) do
      nil -> false
      at -> Req.get!(at <> "/", retry: false).body["running"] == true
    end
  end

  @doc "Makes an HTTP request to the browser's MCP server, and gives the response: `status`, `headers` and `body`."
  def request(service, session, headers, body) do
    response = Req.post!(at!(service, session) <> "/mcp", headers: headers, body: body, retry: false, decode_body: false, receive_timeout: @request)

    if response.status == 503,
      do: raise("#{session} isn't running"),
      else: %{
        "status" => response.status,
        "headers" => Map.new(response.headers, fn {name, values} -> {name, Enum.join(List.wrap(values), ", ")} end),
        "body" => response.body
      }
  end

  @doc """
  Quits the browser's Chrome as a person would, over its DevTools Protocol, so it writes everything down, and packs what
  of its user data dir travels into a gzipped tarball beside it. Gives its size.
  """
  def quit(service, session) do
    %{"size" => size, "closed" => closed} = call!(service, session, "/quit", %{})
    %{"user_data" => "user-data.tar.gz", "size" => size, "closed" => closed}
  end

  @doc "Sends the tarball `quit/2` packed by `link`, sealed with `key`: its size."
  def send_profile(service, session, link, key), do: sealed!(service, session, "user-data.tar.gz", link, key)

  @doc """
  Streams the browser's screen as WebRTC video, to the app whose SDP offer `request` has, as JSON, with the ICE servers
  to use and WebRTC's sender for each kind of machine (`webrtc`'s `sender`), run in its container: a headed browser's
  is its whole screen, Chrome's window and all; any other's is its page. Gives the SDP answer.
  """
  def stream(service, session, request) do
    request = JSON.decode!(request)
    # The container's kind of machine, which its image is built for.
    %{"url" => url, "sha256" => sha256} = request["sender"]["linux-x86_64"] || raise "WebRTC has no sender for linux-x86_64"
    config = Map.merge(Map.take(request, ["offer", "iceServers"]), %{"log" => "/data/stream.log", "watching" => "/data/watching"})

    case run!(service, session, @stream, [url, sha256, JSON.encode!(config)], %{}, 60) do
      %{"exit" => 0, "stdout" => answer} -> answer
      %{"stderr" => why} -> raise "Couldn't stream the browser's screen: #{String.trim(why)}"
    end
  end

  @doc "Runs the script `upload` gathers with, in the browser's container, as Node does."
  def gather(service, session, script, arguments) do
    run!(service, session, script, arguments, %{"SAVING" => "/data/output", "DOWNLOADS" => "/data/home/Downloads"}, 60)
  end

  @doc "Sends the file `name` of the browser's output, which `gather/4` made, by `link`, sealed with `key`: its size."
  def send_file(service, session, name, link, key), do: sealed!(service, session, "output/" <> name!(name), link, key)

  @doc "Removes the file `name` of the browser's output."
  def remove_file(service, session, name), do: remove!(service, session, "output/" <> name!(name))

  @doc "Removes the file `name` Chrome downloaded."
  def remove_download(service, session, name), do: remove!(service, session, "home/Downloads/" <> name!(name))

  @doc "Runs `script` in Node against the browser's DevTools address, as the machine's `screen` does, and gives what it printed."
  def cdp(service, session, script, arguments) do
    run!(service, session, script, [@cdp | arguments], %{}, 60)
  end

  @doc "Stops the browser and removes everything of it, its kept profile too."
  def close(service, session) do
    Container.stop(service, @image, instance: session)
    for copy <- [plain(session) | Bucket.list(copies(session))], do: Bucket.remove(copy)
    File.rm(Path.join([OneCore.Service.folder(service), "used", session]))
    File.rm(key_file(service, session))
    :ok
  end

  @doc "The browsers: each one kept or running here, whether it's running now, and when it was last used."
  def list(service) do
    used = OneCore.Service.used(service)
    kept = for key <- Bucket.list("chrome/browsers/"), do: key |> String.split("/") |> Enum.at(2) |> String.replace_suffix(".tar.gz", "")

    for session <- Enum.uniq(kept ++ Map.keys(used)) do
      %{"session" => session, "running" => alive?(service, session), "last_used" => used[session]}
    end
  end

  @doc "Stops the browsers unused for `idle` milliseconds, keeping their profiles, and gives their sessions."
  def stop_idle(service, idle) do
    now = System.system_time(:millisecond)

    for {session, used} <- OneCore.Service.used(service), now - used > idle, at = Container.address(service, @image, instance: session) do
      keep(service, session, at)
      session
    end
  end

  # Keeps a browser's profile as it stops, packed as `quit` packs it, sealed in the bucket, then stops its container. One
  # whose profile couldn't be packed, or that was opened by a build that handed no key, is stopped all the same, its
  # kept profile as it last was.
  defp keep(service, session, at) do
    key = File.read!(key_file(service, session))

    with_file(fn file ->
      Req.post!(at <> "/quit", json: %{}, retry: false, receive_timeout: @request)
      Req.get!(at <> "/files/user-data.tar.gz", into: File.stream!(file), retry: false, receive_timeout: @request)
      seal!(session, key, file)
    end)
  rescue
    e -> Logger.warning("#{session}'s profile wasn't kept as it stopped: #{Exception.message(e)}")
  after
    Container.stop(service, @image, instance: session)
  end

  # Keeps the profile in `file` as the browser's newest sealed copy, then removes the copies before it. A copy is named
  # by when it was kept, so the newest is last, and something random, so no two are one name, which with the browser's
  # key makes the copy's own key: no key seals two copies.
  defp seal!(session, key, file) do
    copy = copies(session) <> "#{System.system_time(:millisecond)}-#{Base.encode16(:crypto.strong_rand_bytes(8), case: :lower)}"
    Sealed.put(file, copy_key(key, copy), link(copy, :write))
    for older <- [plain(session) | Bucket.list(copies(session))], older != copy, do: Bucket.remove(older)
  end

  defp copies(session), do: "chrome/browsers/#{session}/"
  defp plain(session), do: "chrome/browsers/#{session}.tar.gz"
  defp copy_key(key, copy), do: :crypto.mac(:hmac, :sha256, key, copy)
  defp link(blob, mode), do: blob |> Bucket.link(mode) |> Map.new(fn {name, value} -> {to_string(name), value} end)
  defp key_file(service, session), do: Path.join([OneCore.Service.folder(service), "keys", session])

  # The address of the browser's container, which must be running.
  defp at!(service, session) do
    OneCore.Service.touch(service, session)
    Container.address(service, @image, instance: session) || raise "#{session} isn't running"
  end

  defp call!(service, session, path, body) do
    case Req.post!(at!(service, session) <> path, json: body, retry: false, receive_timeout: @request) do
      %{status: 200, body: answer} -> answer
      %{body: %{"error" => why}} -> raise why
    end
  end

  defp run!(service, session, script, arguments, env, timeout),
    do: call!(service, session, "/run", %{script: script, arguments: arguments, env: env, timeout: timeout})

  defp sealed!(service, session, path, link, key) do
    at = at!(service, session)

    with_file(fn file ->
      %{status: 200} = Req.get!(at <> "/files/" <> path, into: File.stream!(file), retry: false, receive_timeout: @request)
      Sealed.put(file, Base.decode64!(key), link)
    end)
  end

  defp remove!(service, session, path) do
    Req.delete!(at!(service, session) <> "/files/" <> path, retry: false)
    :ok
  end

  defp put!(at, path, file) do
    %{status: 200} = Req.put!(at <> "/files/" <> path, body: File.stream!(file, 1024 * 1024), retry: false, receive_timeout: @request)
  end

  defp name!(name) do
    if name == Path.basename(name) and name not in [".", ".."], do: name, else: raise("#{name} isn't a file's name")
  end

  # A file of this server's for the moment `fun` takes, gone after.
  defp with_file(fun) do
    file = Path.join(System.tmp_dir!(), "one-chrome-" <> Base.encode16(:crypto.strong_rand_bytes(6), case: :lower))

    try do
      fun.(file)
    after
      File.rm(file)
    end
  end

  defp own_host, do: with(at when is_binary(at) <- Application.get_env(:one_core, :address), do: URI.parse(at).host, else: (_ -> ""))

  # --- the service

  def start_link(_), do: GenServer.start_link(__MODULE__, nil)

  @impl GenServer
  def init(_) do
    Process.send_after(self(), :idle, :timer.minutes(10))
    send(self(), :moved)
    {:ok, nil}
  end

  # A service of the version before, whose browsers ran on its machine's disk, carries on as this one.
  @impl GenServer
  def code_change(_old, _state, _extra) do
    send(self(), :moved)
    {:ok, nil}
  end

  @impl GenServer
  def handle_info(:idle, state) do
    Process.send_after(self(), :idle, :timer.minutes(10))
    stop_idle(self(), @idle)
    {:noreply, state}
  end

  # Browsers this service ran on its machine's disk, before each was a container, are kept in the bucket as stopped
  # ones are, so each starts again from where it was; then what it downloaded for them goes. One that couldn't be kept
  # stays on the disk, and is tried again as the service next starts.
  def handle_info(:moved, state) do
    folder = OneCore.Service.folder(self())
    browsers = Path.join(folder, "browsers")
    sessions = if File.dir?(browsers), do: File.ls!(browsers), else: []
    kept = Enum.filter(sessions, &moved?(Path.join(browsers, &1), &1))
    for session <- kept, do: File.rm_rf(Path.join(browsers, session))
    if kept == sessions, do: for(old <- ~w(browsers chrome node fonts), do: File.rm_rf(Path.join(folder, old)))
    {:noreply, state}
  end

  def handle_info(_other, state), do: {:noreply, state}

  defp moved?(browser, session) do
    profile = Path.join(browser, "profile")
    files = Enum.filter(["./Local State", "./Default", "./cookies.json"], &File.exists?(Path.join(profile, &1)))

    files == [] or
      with_file(fn file ->
        case OneCore.Command.run(["tar", "-czf", file, "-C", profile, "--anchored", "--warning=no-file-changed", "--exclude=./Default/Cookies", "--exclude=./Default/Cache", "--exclude=./Default/Code Cache"] ++ files, 300) do
          %{exit: code} when code in [0, 1] ->
            Bucket.upload_file(plain(session), file)
            Logger.info("#{session}, a browser of this machine's disk, is kept in the bucket")
            true

          %{stderr: why} ->
            Logger.error("#{session}, a browser of this machine's disk, couldn't be kept: #{why}")
            false
        end
      end)
  end
end
