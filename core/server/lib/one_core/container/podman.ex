defmodule OneCore.Container.Podman do
  @moduledoc """
  Runs apps' containers on this machine with Podman, as the user this server runs as (rootless), on demand: started
  on the first call that needs one, stopped once nobody has started it for its idle time, or its service says
  (`OneCore.Container.Rules`). Each
  publishes its port on this machine's loopback only, and is named and labelled for the server that runs it
  (`one.server`), as the Containers app's are, since another network's server on the same machine shares its Podman.

  Its image is loaded from the bucket (`containers/<id>.tar`, which the app's deploy built,
  `OneCore.Container.Image`) the first time it's needed here.
  """
  use GenServer
  require Logger
  alias OneCore.Container.Rules

  @look :timer.minutes(1)

  def start_link(_), do: GenServer.start_link(__MODULE__, nil, name: __MODULE__)

  @doc """
  The container `name` up, from the image `id`, which listens on `port`, with the `env`, `memory` and `idle` that
  `OneCore.Container.start/3` says: its address, `http://127.0.0.1:<port>`, or raises why it isn't.
  """
  def start(name, id, port, options) do
    if !System.find_executable("podman"),
      do:
        raise("This server can't run the app's container: Podman isn't installed, which is all a server needs for one")

    case GenServer.call(__MODULE__, {:start, name, {id, port, options}}, :timer.minutes(16)) do
      {:ok, url} -> url
      {:error, why} -> raise why
    end
  end

  @doc """
  Runs `[program | arguments]` in a container of the image `id` of its own, as `OneCore.Container.open/4` says, with
  `mounts`, `env` and `memory`: `{:ok, port}`, or `{:error, why}`. Its standard input and output are the port's own
  (Podman's `passthrough`), so nothing it says is kept in a log. It's labelled with this server's VM (`one.session`), so
  one a VM that ended left behind is stopped as the next starts (`swept/0`).
  """
  def open(id, [program | arguments], options) do
    with {:ok, podman} <- found(),
         :ok <- loaded(id) do
      name =
        "one-session-" <>
          Base.encode16(:crypto.strong_rand_bytes(6), case: :lower) <> "-" <> String.slice(OneCore.Server.key(), 0, 8)

      mounts =
        Enum.flat_map(options[:mounts], fn
          {path, :read} -> ["--volume", "#{path}:#{path}:ro"]
          {path, :write} -> ["--volume", "#{path}:#{path}"]
        end)

      memory = if m = options[:memory], do: ["--memory", to_string(m), "--memory-swap", to_string(m)], else: []
      # Each passed on from Podman's own environment (`--env NAME`), so no value is in a command line.
      env = Enum.flat_map(options[:env], fn {key, _value} -> ["--env", key] end)

      args =
        ~w(run --interactive --rm --init --log-driver passthrough --network none --cap-drop ALL --security-opt no-new-privileges) ++
          ~w(--read-only --tmpfs /tmp --workdir /tmp --pids-limit 4096 --name) ++
          [name, "--label", "one.server=#{OneCore.Server.key()}", "--label", "one.session=#{System.pid()}"] ++
          memory ++ mounts ++ env ++ [id, program | arguments]

      given = for {key, value} <- options[:env], do: {String.to_charlist(key), String.to_charlist(value)}

      {:ok,
       Port.open({:spawn_executable, podman}, [
         :binary,
         :stream,
         :exit_status,
         :use_stdio,
         :stderr_to_stdout,
         args: args,
         env: [{~c"NOTIFY_SOCKET", false} | given]
       ])}
    end
  rescue
    e -> {:error, "The program's container didn't start: #{Exception.message(e)}"}
  end

  @doc "Stops the container of a program `open/3` gave as a port, at once: its name is in the command that runs it."
  def close(port) do
    with {:os_pid, pid} <- Port.info(port, :os_pid),
         {:ok, command} <- File.read("/proc/#{pid}/cmdline"),
         [_, name | _] <- Enum.drop_while(String.split(command, <<0>>), &(&1 != "--name")),
         do: Enum.each(Rules.close(pid, name), &session/1)

    :ok
  end

  @doc """
  Stops the programs' containers (`open/3`) of this server that a VM of it before this one started: as it starts, and
  as the keeper looks, since a Podman client the VM before started may make one after.
  """
  def swept do
    case podman(
           [
             "ps",
             "--all",
             "--filter",
             "label=one.server=#{OneCore.Server.key()}",
             "--filter",
             "label=one.session",
             "--format",
             "json"
           ],
           30
         ) do
      %{exit: 0, stdout: json} ->
        found = for c <- JSON.decode!(json), do: {c["Id"], c["Labels"]["one.session"]}
        Enum.each(Rules.swept(found, System.pid()), &session/1)

      _ ->
        nil
    end

    :ok
  end

  defp session({:kill, pid}), do: OneCore.Command.run(["kill", "-KILL", to_string(pid)], 10)
  defp session({:remove, name}), do: podman(["rm", "--force", "--time", "0", name], 30)

  defp found do
    case System.find_executable("podman") do
      nil ->
        {:error,
         "This server can't run the program's container: Podman isn't installed, which is all a server needs for one"}

      podman ->
        {:ok, podman}
    end
  end

  defp loaded(id) do
    if podman(["image", "exists", id], 10).exit != 0, do: load(id)
    :ok
  end

  @doc "Stops the container `name` now, if it runs."
  def stop(name), do: GenServer.call(__MODULE__, {:stop, name})

  @doc "The address of the container `name` if it's up, which counts as its being used, else `nil`."
  def address(name), do: GenServer.call(__MODULE__, {:address, name})

  @impl true
  def init(_) do
    send(self(), :adopt)
    {:ok, %{containers: %{}, specs: %{}}}
  end

  @impl true
  def handle_call({:start, name, {id, _port, options} = spec}, from, state) do
    act(%{state | specs: Map.put(state.specs, name, spec)}, &Rules.start(&1, name, version(id, options), from, now(), options[:idle]))
  end

  def handle_call({:stop, name}, _from, state) do
    {:noreply, state} = act(state, &Rules.stop(&1, name))
    {:reply, :ok, state}
  end

  def handle_call({:address, name}, _from, state) do
    {:noreply, state} = act(state, &Rules.used(&1, name, now()))
    {:reply, with(%{state: :running, url: url} <- state.containers[name], do: url, else: (_ -> nil)), state}
  end

  @impl true
  def handle_info(:adopt, state) do
    Process.send_after(self(), :look, @look)
    swept()

    state =
      Enum.reduce(running(), state, fn {name, {version, url, idle}}, state ->
        elem(act(state, &Rules.adopt(&1, name, version, url, now(), idle)), 1)
      end)

    {:noreply, state}
  end

  def handle_info(:look, state) do
    Process.send_after(self(), :look, @look)
    swept()

    {:noreply, state} =
      if state.containers == %{},
        do: {:noreply, state},
        else: act(state, &Rules.gone(&1, Map.new(running(), fn {name, {version, _url, _idle}} -> {name, version} end)))

    act(state, &Rules.idle(&1, now()))
  end

  def handle_info({:ran, name, version, result}, state), do: act(state, &Rules.ran(&1, name, version, result, now()))
  def handle_info({:stopped, name}, state), do: act(state, &Rules.stopped(&1, name))
  def handle_info(_, state), do: {:noreply, state}

  defp act(state, step) do
    {containers, actions} = step.(state.containers)
    for action <- actions, do: run(action, state)
    {:noreply, %{state | containers: containers}}
  end

  defp run({:reply, from, answer}, _state), do: GenServer.reply(from, answer)

  defp run({:run, name}, state) do
    keeper = self()
    {id, port, options} = state.specs[name]
    version = version(id, options)

    Task.start(fn ->
      result =
        try do
          {:ok, up(name, id, port, options)}
        rescue
          e -> {:error, Exception.message(e)}
        end

      send(keeper, {:ran, name, version, result})
    end)
  end

  defp run({:stop, name}, _state) do
    keeper = self()

    Task.start(fn ->
      with %{exit: code, stderr: why} when code != 0 <-
             OneCore.Command.run(["podman", "stop", "--time", "60", name], 90),
           do: Logger.warning("The container #{name} didn't stop: #{String.trim(why)}")

      send(keeper, {:stopped, name})
    end)
  end

  # Loads its image if it isn't here, runs it, and gives its address once it answers.
  defp up(name, id, port, options) do
    loaded(id)

    # Started in a systemd scope of its own where this server is a systemd service, so it outlives the server, as the
    # Containers app's do (`Containers.Podman.start/2`): conmon would otherwise be in the service's cgroup, which
    # systemd kills whole as the server stops for an update.
    scope = if System.get_env("INVOCATION_ID"), do: ~w(systemd-run --user --scope --collect --quiet), else: []

    args =
      ~w(run --detach --rm --replace --init --name) ++
        [
          name,
          "--label",
          "one.server=#{OneCore.Server.key()}",
          "--label",
          "one.container=#{name}",
          "--label",
          "one.idle=#{options[:idle]}",
          "--label",
          "one.env=#{env_hash(options[:env])}"
        ] ++
        [
          "--memory",
          to_string(options[:memory]),
          "--pids-limit",
          "4096",
          "--publish",
          "127.0.0.1::#{port}",
          "--env",
          "PORT=#{port}"
        ] ++
        Enum.flat_map(options[:env], fn {key, _value} -> ["--env", key] end) ++ [id]

    # Podman passes a server's systemd socket (`NOTIFY_SOCKET`) on to its containers, through which their program
    # could tell systemd the server is ready or stopping. What the container is given is passed on from Podman's own
    # environment (`--env NAME`), so no value, as a bucket's key, is in a command line, which systemd-run logs.
    case OneCore.Command.run(scope ++ ["podman" | args], 120,
           env: [{"NOTIFY_SOCKET", false} | Enum.to_list(options[:env])]
         ) do
      %{exit: 0} -> :ok
      %{stderr: why} -> raise "The app's container didn't start: #{String.trim(why)}"
    end

    url = address(name, port) || raise "The app's container started without its port #{port}"
    answers!(url)
    url
  end

  defp load(id) do
    # Its own file, as two may load it at once.
    file = Path.join(System.tmp_dir!(), "one-image-#{id}-#{System.unique_integer([:positive])}.tar")

    try do
      if OneCore.Bucket.download_file(OneCore.Container.Image.archive(id), file) == :absent,
        do: raise("The app's image #{String.slice(id, 0, 12)} isn't in the bucket: deploying the app again builds it")

      with %{exit: code, stderr: why} when code != 0 <- podman(["load", "--quiet", "--input", file], 300),
           do: raise("The app's image didn't load: #{String.trim(why)}")
    after
      File.rm(file)
    end
  end

  # A program takes a moment to listen once its container has started, as a pod's does before its readiness probe
  # passes: it's asked until it answers anything, for up to a minute.
  defp answers!(url) do
    Req.get!(url,
      retry: fn _request, response_or_error -> !is_struct(response_or_error, Req.Response) end,
      retry_delay: 200,
      max_retries: 300,
      retry_log_level: false,
      receive_timeout: 5_000
    )
  rescue
    e -> raise "The app's container never answered on its port: #{Exception.message(e)}"
  end

  # What a container runs with: its image and what its environment is (`env_hash/1`). One that differs from what's asked
  # for is replaced (`OneCore.Container.Rules.start/6`), as a Deployment's pod is when its template changes.
  defp version(id, options), do: {id, env_hash(options[:env])}

  # The environment by hash, so a change to any value is seen with none in a label, which `podman ps` shows.
  defp env_hash(env) do
    env |> Enum.sort() |> :erlang.term_to_binary() |> then(&:crypto.hash(:sha256, &1)) |> Base.encode16(case: :lower)
  end

  # The containers this server runs here, by name, with their versions, addresses and idle times (five minutes for one
  # started before they were said).
  defp running do
    case podman(
           [
             "ps",
             "--filter",
             "label=one.server=#{OneCore.Server.key()}",
             "--filter",
             "label=one.container",
             "--format",
             "json"
           ],
           30
         ) do
      %{exit: 0, stdout: json} ->
        for c <- JSON.decode!(json),
            [name | _] = c["Names"],
            port = List.first(c["Ports"] || []),
            into: %{},
            do:
              {name,
               {{c["ImageID"], (c["Labels"] || %{})["one.env"]}, "http://127.0.0.1:#{port["host_port"]}",
                String.to_integer((c["Labels"] || %{})["one.idle"] || "300000")}}

      _ ->
        %{}
    end
  end

  defp address(name, port) do
    case podman(["port", name, "#{port}/tcp"], 10) do
      %{exit: 0, stdout: "127.0.0.1:" <> port} -> "http://127.0.0.1:#{String.trim(port)}"
      _ -> nil
    end
  end

  defp podman(args, timeout) do
    if System.find_executable("podman"),
      do: OneCore.Command.run(["podman" | args], timeout),
      else: %{exit: 127, stdout: "[]", stderr: "Podman isn't installed"}
  end

  defp now, do: System.system_time(:millisecond)

  # A keeper of a version before each container had its own idle time, memory and environment keeps the five minutes,
  # 1 GiB and nothing more that it gave them all.
  @impl true
  def code_change(_old, state, _extra) do
    old = [env: %{}, memory: 1024 * 1024 * 1024, idle: :timer.minutes(5)]
    containers = Map.new(state.containers, fn {name, c} -> {name, Map.merge(%{idle: old[:idle], stop: false}, c)} end)

    specs =
      Map.new(state.specs, fn
        {name, {id, port}} -> {name, {id, port, old}}
        other -> other
      end)

    {:ok, %{state | containers: containers, specs: specs}}
  end
end
