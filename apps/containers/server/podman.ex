defmodule Containers.Podman do
  @moduledoc """
  Runs containers on its machine with Podman, through its own CLI, as the user this server runs as: rootless where
  that's how Podman is set up. Each container the One App made carries labels saying whose it is (`one.artifact`),
  what it's called (`one.name`), what it's for (`one.description`), its size, its restart policy and who asked for it, and each image
  made with `commit` its own `one.artifact` and `one.name`. When a container was last used is a file's time in the
  service's folder, `used/<its name in Podman>`.

  Another network's server on the same machine shares its Podman, so each container and image carries the key of
  the server that made it too (`one.server`), as Compose labels a container with its project, and a server lists,
  stops and creates from only its own.
  """
  use GenServer

  # What its build is doing, each field at its default: a process an update carries on in new code has the fields its code
  # before lacked at these (`OneCore.Apps.Process.kept/2`).
  defstruct building: nil, waiting: [], progress: nil
  @behaviour OneCore.Service
  alias OneCore.Sealed

  # The most of each of what a command prints that's given back: the end of it, where errors usually are.
  @max_bytes 64 * 1024
  # The most of a file, a screenshot or a response's body that's given back.
  @largest 16 * 1024 * 1024
  @sizes %{"small" => {"1", "1g"}, "medium" => {"2", "4g"}, "large" => {"4", "8g"}}

  @impl OneCore.Service
  def called, do: "Containers' Podman"

  @impl OneCore.Service
  def os, do: ["linux"]

  @impl OneCore.Service
  def needs do
    "A Linux machine with Podman (rootless is best), which pulls images and runs containers as the user this " <>
      "server runs as, for everyone this server acts for. Containers get no host files, no host network and no " <>
      "privileges unless someone asks for a folder of this machine by name. A container that starts again after a " <>
      "reboot (restart: always) needs Podman's podman-restart user service enabled and the user lingering, which " <>
      "creating one enables: systemctl --user enable podman-restart.service and loginctl enable-linger."
  end

  # Containers runs on each server whose machine has Podman, and works: `podman info` starts Podman as a container
  # would, which is where one in a container that doesn't allow containers inside it, or with no user namespaces for
  # rootless Podman, stops.
  @impl OneCore.Service
  def lacks do
    if System.find_executable("podman") do
      case OneCore.Command.run(["podman", "info"], 30) do
        %{exit: 0} -> nil
        %{stderr: stderr} -> "Podman is installed, but it can't run containers on this machine: #{reason(stderr)}"
      end
    else
      "Podman isn't installed"
    end
  end

  @impl GenServer
  def init(_) do
    System.find_executable("podman") || raise "This machine has no podman to run containers with"
    send(self(), :build)
    {:ok, %__MODULE__{}}
  end

  # Builds this week's desktop image as the service starts, as its app is updated, and then each hour, unless it's
  # here, so it's ready before anyone asks for a desktop or a browser, and new each week for Chrome's security fixes
  # and once its files change. `create` uses the newest there is meanwhile.
  @impl GenServer
  def handle_info(:build, state) do
    Process.send_after(self(), :build, 3_600_000)
    {:noreply, building(state)}
  end

  def handle_info(:updated, state), do: {:noreply, building(state)}

  def handle_info({:progress, progress}, state) do
    if progress != state.progress, do: OneCore.Service.changed(self())
    {:noreply, %{state | progress: progress}}
  end

  def handle_info({ref, result}, %{building: %Task{ref: ref}} = state) do
    Process.demonitor(ref, [:flush])
    for from <- state.waiting, do: GenServer.reply(from, result)
    OneCore.Service.changed(self())
    {:noreply, %{state | building: nil, waiting: [], progress: nil}}
  end

  @impl GenServer
  def handle_call(:build, from, state), do: {:noreply, Map.update!(building(state), :waiting, &[from | &1])}
  def handle_call(:progress, _from, state), do: {:reply, state.progress, state}

  # A new version may build from new files, so it builds as the service does as it starts. The version before kept
  # no state.
  @impl GenServer
  def code_change(_old, state, _extra) do
    send(self(), :updated)
    {:ok, if(is_map(state), do: state, else: %__MODULE__{})}
  end

  # The build that's running, or one started.
  defp building(%{building: nil} = state) do
    service = self()
    %{state | building: Task.async(fn -> built(service) end)}
  end

  defp building(state), do: state

  defp built(service) do
    {:ok, build!(service)}
  rescue
    e -> {:error, Exception.message(e)}
  end

  @doc """
  Every container the One App made on this machine, with its labels, state, ports and when it was last used, and for
  one that exited, its exit code and when it did, as Podman says them.
  """
  def list(service) do
    used = OneCore.Service.used(service)

    for c <- podman_json!(service, ["ps", "--all", "--filter", "label=one.artifact", "--filter", "label=#{made_here()}", "--format", "json"]) do
      [podman_name | _] = c["Names"]
      labels = c["Labels"] || %{}

      %{
        id: podman_name,
        name: labels["one.name"],
        artifact: labels["one.artifact"],
        description: labels["one.description"],
        size: labels["one.size"],
        restart: labels["one.restart"] || "no",
        keep: labels["one.keep"] == "true" or (labels["one.restart"] || "no") == "always",
        by: labels["one.by"],
        image: c["Image"],
        state: c["State"],
        created: c["Created"] * 1000,
        last_used: Map.get(used, podman_name, c["Created"] * 1000),
        ports: for(p <- c["Ports"] || [], do: %{port: p["container_port"], host_port: p["host_port"]})
      }
      |> Map.merge(if c["State"] == "exited", do: %{exit_code: c["ExitCode"], finished: c["ExitedAt"] * 1000}, else: %{})
    end
  end

  @doc """
  The images on this machine: what `commit` made, with whose each is and whether this server made it (`ours`), and
  the rest as Podman names them.
  """
  def images(service) do
    for i <- podman_json!(service, ["images", "--format", "json"]) do
      labels = i["Labels"] || %{}

      %{
        id: i["Id"],
        name: labels["one.name"] || List.first(i["Names"] || []) || i["Id"],
        artifact: labels["one.artifact"],
        ours: labels["one.server"] == OneCore.Service.server(),
        tags: i["Names"] || [],
        size: i["Size"],
        created: i["Created"] * 1000
      }
    end
  end

  @doc """
  The image to create from, if it's on this machine: for `desktop`, the newest built here; or `image` as it's named.
  `nil` where there's none, for `build/1` or `pull/2` to bring.
  """
  def image(service, "desktop"), do: List.first(desktops(service))

  def image(service, image), do: if(run(service, ["image", "exists", image], 10).exit == 0, do: image)

  def pull(service, image), do: podman!(service, ["pull", "--quiet", image], 900) && image

  @doc """
  The desktop image, built for this week and the files it's built from, once the build that's running, or one started
  now, has ended. One is built at a time, so whoever asks while it runs waits for that one.
  """
  def build(service) do
    case GenServer.call(service, :build, :infinity) do
      {:ok, image} -> image
      {:error, why} -> raise why
    end
  end

  @doc """
  How far the desktop image's build is, as a person reads it ("Installing packages: 40%"), while there's none here to
  create from yet: `nil` once there is, as a week's new build runs behind it then, or where none is running.
  """
  def progress(service), do: if(!image(service, "desktop"), do: GenServer.call(service, :progress))

  # Builds the app's own image, the desktop, from its Containerfile, for the week and the files it's built from,
  # unless it's here, and gives its name. It's built again from scratch each week for Google Chrome's security fixes,
  # which it downloads as it's built. It removes the ones this server built before it, but those a container still
  # uses, which Podman refuses to remove: a later build does. It tells the service how far it is as it goes.
  defp build!(service) do
    folder = OneCore.Service.folder(service, "server/desktop")
    {year, week} = :calendar.iso_week_number()
    image = "localhost/containers-desktop:#{Path.basename(folder)}-#{year}-#{week}"

    if run(service, ["image", "exists", image], 10).exit != 0 do
      send(service, {:progress, "Starting"})
      args = ["build", "--pull=newer", "--no-cache", "--label", made_here(), "-t", image, folder]

      ran = run(service, args, 900, :text, {&progressed/2, %{service: service, phase: "Starting", of: 0, done: 0}})

      # Podman stopped from outside ends 0 too, having built nothing.
      if ran.exit != 0 or run(service, ["image", "exists", image], 10).exit != 0,
        do: raise("#{why_not_built(ran.stderr)}\n\nWhat its build said last:\n\n#{tail(ran.stdout <> ran.stderr, 60)}")

      for before <- desktops(service), before != image, do: run(service, ["rmi", before], 60)
    end

    image
  end

  # How far a build of the Containerfile is, from a line it printed: apt's packages, which it counts as it downloads,
  # unpacks and sets up each, then Chrome, which it downloads, saying how far, and installs, then Playwright's MCP server, then the
  # image saved. Tells the service as it changes.
  defp progressed(line, was) do
    at =
      cond do
        line =~ ~r/^\d+ upgraded, (\d+) newly installed/ ->
          [_, of] = Regex.run(~r/(\d+) newly installed/, line)
          %{was | phase: if(was.phase == "Starting", do: "Installing packages", else: "Installing Chrome"), of: String.to_integer(of) * 3, done: 0}

        was.phase in ["Installing packages", "Installing Chrome"] and line =~ ~r/^(Get:\d+ |Unpacking |Setting up )/ ->
          at = %{was | done: was.done + 1}

          cond do
            at.phase == "Installing Chrome" and String.starts_with?(line, "Setting up google-chrome-stable") -> %{at | phase: "Installing Playwright"}
            at.phase == "Installing packages" and at.done >= at.of -> %{at | phase: "Downloading Chrome", of: 0, done: 0}
            true -> at
          end

        was.phase == "Downloading Chrome" and line =~ ~r/^#+\s+\d+(\.\d+)?%/ ->
          [percent] = Regex.run(~r/\d+/, line)
          %{was | of: 100, done: String.to_integer(percent)}

        line =~ ~r/^(STEP \d+\/\d+: (COPY|CMD)|COMMIT)/ ->
          %{was | phase: "Saving the image"}

        true ->
          was
      end

    if said(at) != said(was), do: send(at.service, {:progress, said(at)})
    at
  end

  defp said(%{phase: phase, of: of, done: done}) when phase in ["Installing packages", "Downloading Chrome"] and of > 0,
    do: "#{phase}: #{min(div(done * 10, of) * 10, 90)}%"

  defp said(%{phase: phase}), do: phase

  # What went wrong, in a line: apt's, npm's or curl's first error, or Podman's own.
  defp why_not_built(stderr) do
    lines = String.split(stderr, "\n", trim: true)

    reason =
      case Enum.find_value(lines, &Regex.run(~r/^(?:E: |npm (?:ERR!|error) |curl: \(\d+\) )(.+)/, &1, capture: :all_but_first)) do
        [reason] -> reason
        nil -> String.replace_prefix(List.last(lines) || "its build stopped", "Error: ", "")
      end

    "The desktop image couldn't be built: #{String.trim_trailing(reason, ".")}."
  end

  defp tail(text, lines), do: text |> String.split("\n") |> Enum.take(-lines) |> Enum.join("\n") |> String.trim()

  @doc """
  Creates a container from an image on this machine and starts it. `spec` has its `id` and labels, the `image`,
  `size`, its `restart` policy, `ports` to publish on this machine's loopback, a `command`, `env` and `mounts`.

  Podman starts a container again by its policy as its command ends; after a reboot, only Podman's `podman-restart`
  user service starts one, those whose policy is `always`, so creating one enables that service first. Stopping one
  by hand keeps it stopped until the next reboot.

  Podman stops a container by sending its command SIGTERM and killing what's left once its stop timeout passes, which
  is long enough here for a desktop's Chrome to write its profile down and quit.
  """
  def create(service, spec) do
    {cpus, memory} = Map.fetch!(@sizes, spec["size"])
    if spec["restart"] == "always", do: start_after_reboot!()

    labels =
      for {key, value} <- spec["labels"], value != nil, do: ["--label", "one.#{key}=#{value}"]

    labels = [["--label", made_here()] | labels]

    # Each variable is passed on from Podman's own environment (`--env NAME`), so no value is in a command line, as
    # `systemd-run` and process lists show.
    env = spec["env"] || %{}

    # Desktop's Chrome needs time to flush its profile on SIGTERM; a shell image ignores SIGTERM so a short timeout stops it promptly.
    stop_timeout = if String.starts_with?(spec["image"], "localhost/containers-desktop:"), do: "30", else: "3"

    args =
      ["create", "--name", spec["id"], "--init", "--tty", "--interactive", "--cpus", cpus, "--memory", memory] ++
        ["--pids-limit", "4096", "--shm-size", "1g", "--stop-timeout", stop_timeout, "--restart", spec["restart"]] ++
        List.flatten(labels) ++
        Enum.flat_map(spec["ports"] || [], &["--publish", "127.0.0.1::#{&1}"]) ++
        Enum.flat_map(Map.keys(env), &["--env", &1]) ++
        Enum.flat_map(spec["mounts"] || [], &["--volume", mount(&1)]) ++
        [spec["image"] | spec["command"] || []]

    case OneCore.Command.run(["podman" | args], 60, env: Enum.to_list(env)) do
      %{exit: 0} -> :ok
      %{stderr: stderr} -> raise why(stderr)
    end

    # A container that couldn't start is left to nobody: it's removed, as `create` made none.
    try do
      start(service, spec["id"])
    rescue
      e ->
        remove(service, spec["id"])
        reraise e, __STACKTRACE__
    end
  end

  # Started in a systemd scope of its own where this server is a systemd service (it has systemd's INVOCATION_ID),
  # as `systemd-run --user --scope` makes one, so it outlives the server: Podman's conmon, which `start` leaves
  # running beside the container and holds its terminal, would be in the service's cgroup, which systemd kills whole
  # as the server stops for an update, and the container's init hangs up with it.
  def start(service, id) do
    scope = if System.get_env("INVOCATION_ID"), do: ~w(systemd-run --user --scope --collect --quiet), else: []

    # Podman starts only a container that's created or stopped (`exited`): a paused one is let carry on instead.
    case String.trim(podman!(service, ["inspect", "--format", "{{.State.Status}}", id])) do
      "paused" ->
        podman!(service, ["unpause", id])

      "running" ->
        :ok

      _ ->
        case OneCore.Command.run(scope ++ ["podman", "start", id], 60) do
          %{exit: 0} -> :ok
          %{stderr: stderr} -> raise why(stderr)
        end
    end

    OneCore.Service.touch(service, id)
    :ok
  end

  def stop(service, id), do: podman!(service, ["stop", id]) && :ok

  def remove(service, id) do
    podman!(service, ["rm", "--force", "--time", "2", id])
    File.rm(Path.join([OneCore.Service.folder(service), "used", id]))
    :ok
  end

  @doc """
  Stops running containers unused for `idle` ms, removes exited non-kept containers unused for `remove_after` ms,
  and prunes older desktop images and dangling images this server made.
  """
  def clean(service, idle, remove_after) do
    now = System.system_time(:millisecond)
    all = list(service)

    stopped =
      for c <- all, c.state == "running", now - c.last_used > idle do
        stop(service, c.id)
        c.name
      end

    removed =
      for c <- all,
          c.state == "exited",
          not c.keep,
          c.restart != "always",
          now - max(c.last_used, c.finished || c.created) > remove_after do
        remove(service, c.id)
        %{name: c.name, artifact: c.artifact, by: c.by}
      end

    old_desktops =
      case desktops(service) do
        [_newest | old] -> for img <- old, run(service, ["rmi", img], 60).exit == 0, do: img
        _ -> []
      end

    dangling =
      case run(service, ["image", "prune", "--force", "--filter", "label=#{made_here()}"], 60) do
        %{exit: 0, stdout: out} -> String.split(out, "\n", trim: true)
        _ -> []
      end

    %{stopped: stopped, removed: removed, pruned_images: Enum.uniq(old_desktops ++ dangling)}
  end

  def logs(service, id, tail), do: run(service, ["logs", "--tail", "#{tail}", id], 30)

  @doc """
  Runs `command` with `sh -c` in the container, in `dir`, for at most `timeout` seconds, with `secrets`, values by
  the variables they're given in: Podman passes each on from its own environment (`--env NAME`), so none is in a
  command line, and what it printed has `<concealed>` in place of them.
  """
  def exec(service, id, command, dir, timeout, secrets \\ %{}) do
    OneCore.Service.touch(service, id)
    names = Enum.flat_map(Map.keys(secrets), &["--env", &1])
    ran = OneCore.Command.run(["podman", "exec"] ++ names ++ if(dir, do: ["--workdir", dir], else: []) ++ [id, "sh", "-c", command], timeout, env: Enum.to_list(secrets))
    %{ran | stdout: clip(concealed(ran.stdout, secrets), @max_bytes), stderr: clip(concealed(ran.stderr, secrets), @max_bytes)}
  end

  @doc "A file of the container, as base64, by `podman cp`, which reads a stopped container's too."
  def read_file(service, id, path) do
    OneCore.Service.touch(service, id)

    within(service, fn folder ->
      case run(service, ["cp", "#{id}:#{path}", folder], 60) do
        %{exit: 0} ->
          file = Path.join(folder, Path.basename(path))

          cond do
            File.dir?(file) -> %{refused: "#{path} is a folder.\n\n`exec` with ls lists it."}
            File.stat!(file).size > @largest -> %{refused: "#{path} is larger than 16 MB.\n\n`exec` reads part of it."}
            true -> Base.encode64(File.read!(file))
          end

        %{stderr: stderr} ->
          msg = reason(stderr)

          if String.contains?(msg, "could not be found") or String.contains?(msg, "no such file or directory"),
            do: %{refused: msg},
            else: raise(why(stderr))
      end
    end)
  end

  @doc "Writes a file into the container, from base64, by `podman cp`. Its folder must be there."
  def write_file(service, id, path, data) do
    OneCore.Service.touch(service, id)

    within(service, fn folder ->
      file = Path.join(folder, "file")
      File.write!(file, Base.decode64!(data))
      podman!(service, ["cp", file, "#{id}:#{path}"])
      :ok
    end)
  end

  @doc """
  Sends a file of the container to the bucket, sealed with `key` (base64), by `link`, which writes one blob: copied out
  by `podman cp`, which reads a stopped container's too, and sent a chunk at a time (`OneCore.Sealed`), so a file
  of any size is sent and none is ever whole in memory. Gives its size in bytes.
  """
  def upload(service, id, path, link, key) do
    OneCore.Service.touch(service, id)

    within(service, fn folder ->
      podman!(service, ["cp", "#{id}:#{path}", folder], 600)
      file = Path.join(folder, Path.basename(path))
      if File.dir?(file), do: raise(OneCore.Call.Refused, "#{path} is a folder.\n\n`exec` with tar packs one into a file.")
      Sealed.put(file, Base.decode64!(key), link)
    end)
  end

  @doc """
  Writes a file into the container from a blob `upload/5` sent, by `link`, which reads it, opened with `key`
  (base64), a chunk at a time. Its folder must be there. Gives its size in bytes.
  """
  def download(service, id, path, link, key) do
    OneCore.Service.touch(service, id)

    within(service, fn folder ->
      file = Path.join(folder, "file")
      size = Sealed.get(link, Base.decode64!(key), file)
      podman!(service, ["cp", file, "#{id}:#{path}"], 600)
      size
    end)
  end

  @doc "Makes an image of the container as it is now, labelled whose it is and what it's called."
  def commit(service, id, image, labels) do
    changes = Enum.flat_map(labels, fn {key, value} -> ["--change", "LABEL one.#{key}=#{value}"] end)
    changes = ["--change", "LABEL #{made_here()}" | changes]
    podman!(service, ["commit", "--quiet"] ++ changes ++ [id, image])
    :ok
  end

  def remove_image(service, image), do: podman!(service, ["rmi", image]) && :ok

  @doc "A PNG of the X display the container's `DISPLAY` names, as base64, taken by ImageMagick's `import` in it."
  def screenshot(service, id) do
    OneCore.Service.touch(service, id)

    case run(service, ["exec", id, "import", "-window", "root", "png:-"], 30, :raw) do
      %{exit: 0, stdout: png} -> Base.encode64(png)
      %{stderr: why} -> raise "No screenshot: #{String.trim(why)}. It needs a display, as the image desktop has"
    end
  end

  @doc """
  The running containers the One App made here that have a screen: a `DISPLAY` in their environment, as the image
  desktop has. Each as `list/1` gives it, with its display's `width` and `height` as they are now.
  """
  def screens(service) do
    running = for c <- list(service), c.state == "running", do: c
    inspected = if running == [], do: [], else: podman_json!(service, ["container", "inspect" | Enum.map(running, & &1.id)])

    for {c, i} <- Enum.zip(running, inspected),
        Enum.any?(i["Config"]["Env"] || [], &String.starts_with?(&1, "DISPLAY=")),
        %{exit: 0, stdout: size} <- [run(service, ["exec", c.id, "xdotool", "getdisplaygeometry"], 10)],
        [width, height] = String.split(size),
        do: Map.merge(c, %{width: String.to_integer(width), height: String.to_integer(height)})
  end

  @doc """
  Makes the container's display `width` × `height`, as RandR does a monitor's mode: the image desktop's X server,
  Xvnc, takes any size, and its output is `VNC-0`. A mode already made is made again in vain, and that's let be.
  """
  def resize(service, id, width, height) do
    OneCore.Service.touch(service, id)
    mode = "#{width}x#{height}"

    script =
      "xrandr --newmode #{mode} 60 #{width} #{width} #{width} #{width} #{height} #{height} #{height} #{height} 2>/dev/null; " <>
        "xrandr --addmode VNC-0 #{mode} 2>/dev/null; xrandr --fb #{mode} --output VNC-0 --mode #{mode}"

    podman!(service, ["exec", id, "sh", "-c", script], 30)
    :ok
  end

  @doc """
  Streams the container's display as WebRTC video, to the app whose SDP offer `request` has, as JSON, with the ICE
  servers to use and WebRTC's sender for each kind of machine (`webrtc`'s `sender`): this machine's, put in the
  container, answers it with its display for its source, and carries on by itself until the app goes. Gives the SDP
  answer.
  """
  def stream(service, id, request) do
    OneCore.Service.touch(service, id)
    request = JSON.decode!(request)
    sender = sender(service, request["sender"])
    config = Map.merge(Map.take(request, ["offer", "iceServers"]), %{"log" => "/tmp/stream.log", "source" => %{"kind" => "x11"}})

    # Named for its build, so a stream already running from the one before isn't written over.
    program = "/tmp/" <> Path.basename(sender)
    file = "/tmp/stream-#{System.unique_integer([:positive])}.json"

    within(service, fn folder ->
      File.write!(Path.join(folder, "stream.json"), JSON.encode!(config))
      podman!(service, ["cp", sender, "#{id}:#{program}"])
      podman!(service, ["cp", Path.join(folder, "stream.json"), "#{id}:#{file}"])
    end)

    case run(service, ["exec", id, program, file], 30) do
      %{exit: 0, stdout: output} -> output
      %{stderr: why} -> raise "Couldn't stream its screen: #{String.trim(why)}"
    end
  end

  # WebRTC's sender for this kind of machine, which its containers are too, downloaded the first time, and checked.
  defp sender(service, senders) do
    [arch | _] = String.split(to_string(:erlang.system_info(:system_architecture)), "-")
    %{"url" => url, "sha256" => sha256} = senders["linux-" <> arch] || raise "WebRTC has no sender for linux-#{arch}"
    file = Path.join(OneCore.Service.folder(service), "stream-#{sha256}")

    if not File.exists?(file) do
      %{status: 200, body: body} = Req.get!(url, decode_body: false, retry: false, receive_timeout: 300_000)
      if Base.encode16(:crypto.hash(:sha256, body), case: :lower) != sha256, do: raise("#{url} isn't the file expected")
      File.write!(file <> ".part", body)
      File.chmod!(file <> ".part", 0o755)
      File.rename!(file <> ".part", file)
    end

    file
  end

  @doc "Runs xdotool in the container, on its display, with `args` as its words, and gives what it printed."
  def xdotool(service, id, args) do
    OneCore.Service.touch(service, id)
    podman!(service, ["exec", id, "xdotool" | args], 30)
  end

  @doc "Makes an HTTP request to a port the container published, from this machine, and gives the response."
  def request(service, id, port, method, path, headers, body) do
    OneCore.Service.touch(service, id)

    host_port =
      case run(service, ["port", id, "#{port}/tcp"], 10) do
        %{exit: 0, stdout: "127.0.0.1:" <> port} -> String.trim(port)
        _ -> raise OneCore.Call.Refused, "The container has no port #{port} published."
      end

    url = "http://127.0.0.1:#{host_port}" <> if(String.starts_with?(path, "/"), do: path, else: "/" <> path)

    case Req.request(
           method: method,
           url: url,
           headers: headers,
           body: body,
           retry: false,
           redirect: false,
           decode_body: false,
           receive_timeout: 60_000
         ) do
      {:ok, response} ->
        %{
          status: response.status,
          headers: Map.new(response.headers, fn {key, values} -> {key, Enum.join(values, ", ")} end),
          body: clip(response.body, @largest)
        }

      {:error, %Req.TransportError{reason: reason}} when reason in [:closed, :econnrefused, :econnreset] ->
        %{closed: true}

      {:error, error} ->
        raise Exception.message(error)
    end
  end

  # Enables Podman's `podman-restart` user service, which starts containers whose policy is `always` as the machine
  # starts, and lingering, so the user's services start with the machine rather than once they sign in.
  defp start_after_reboot! do
    with %{exit: 0} <- OneCore.Command.run(["systemctl", "--user", "enable", "podman-restart.service"], 60),
         %{exit: 0} <- OneCore.Command.run(["loginctl", "enable-linger"], 60) do
      :ok
    else
      %{stdout: said, stderr: errors} ->
        raise "This machine can't start a container again after a reboot: #{String.trim(said <> errors)}\n\n" <>
                "It needs Podman's podman-restart user service enabled (systemctl --user enable podman-restart.service) " <>
                "and the user lingering (loginctl enable-linger)."
    end
  end

  # The desktop images this server built, newest first.
  defp desktops(service) do
    filters = ["--filter", "reference=localhost/containers-desktop", "--filter", "label=#{made_here()}"]
    String.split(podman!(service, ["images", "--format", "{{.Repository}}:{{.Tag}}" | filters]), "\n", trim: true)
  end

  # The label of what this server made.
  defp made_here, do: "one.server=#{OneCore.Service.server()}"

  defp mount(%{"source" => source, "target" => target} = mount),
    do: "#{source}:#{target}" <> if(mount["read_only"], do: ":ro", else: "")

  # Runs `fun` with a folder of its own, which is gone after.
  defp within(service, fun) do
    folder = Path.join(OneCore.Service.folder(service), "cp-#{System.unique_integer([:positive])}")
    File.mkdir_p!(folder)

    try do
      fun.(folder)
    after
      File.rm_rf!(folder)
    end
  end

  defp podman_json!(service, args), do: JSON.decode!(podman!(service, args))

  defp podman!(service, args, timeout \\ 60) do
    case run(service, args, timeout) do
      %{exit: 0, stdout: stdout} -> stdout
      %{stderr: stderr} -> raise why(stderr)
    end
  end

  # What Podman said went wrong: its last `Error:` line, which is what a person reads, then all it said, where there's
  # more, as its warnings and retries before it.
  defp why(stderr) do
    lines = String.split(String.trim(stderr), "\n", trim: true)
    if length(lines) > 1, do: reason(stderr) <> "\n\n" <> String.trim(stderr), else: reason(stderr)
  end

  # Its last `Error:` line, without the word.
  defp reason(stderr) do
    lines = String.split(String.trim(stderr), "\n", trim: true)
    error = Enum.find(Enum.reverse(lines), List.last(lines) || "Podman failed", &String.starts_with?(&1, "Error: "))
    String.replace_prefix(error, "Error: ", "")
  end

  # Runs podman with `args` for at most `timeout` seconds (`OneCore.Command`). With `each`, a function and what it
  # starts from, it's given each line printed and what it gave for the one before.
  defp run(_service, args, timeout, output \\ :text, each \\ nil) do
    ran = OneCore.Command.run(["podman" | args], timeout, if(each, do: [each: each], else: []))
    if output == :raw, do: ran, else: %{ran | stdout: clip(ran.stdout, @max_bytes), stderr: clip(ran.stderr, @max_bytes)}
  end

  defp clip(text, max), do: OneCore.Command.clip(text, max)

  # What it printed with `<concealed>` in place of each secret it was given, as 1Password's `op run` conceals them.
  defp concealed(text, secrets) do
    case Enum.reject(Map.values(secrets), &(&1 == "")) do
      [] -> text
      values -> String.replace(text, values, "<concealed>")
    end
  end
end
