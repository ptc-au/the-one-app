defmodule OneCore.Container.Podman do
  @moduledoc """
  Runs apps' containers on this machine with Podman, as the user this server runs as (rootless), on demand: started
  on the first call that needs one, stopped once nobody has started it for `@idle` (`OneCore.Container.Rules`). Each
  publishes its port on this machine's loopback only, and is named and labelled for the server that runs it
  (`one.server`), as the Containers app's are, since another network's server on the same machine shares its Podman.

  Its image is loaded from the bucket (`containers/<id>.tar`, which the app's deploy built,
  `OneCore.Container.Image`) the first time it's needed here.
  """
  use GenServer
  require Logger
  alias OneCore.Container.Rules

  @idle :timer.minutes(5)
  @look :timer.minutes(1)

  def start_link(_), do: GenServer.start_link(__MODULE__, nil, name: __MODULE__)

  @doc """
  The container `name` up, from the image `id`, which listens on `port`: its address, `http://127.0.0.1:<port>`, or
  raises why it isn't.
  """
  def start(name, id, port) do
    if !System.find_executable("podman"),
      do: raise("This server can't run the app's container: Podman isn't installed, which is all a server needs for one")

    case GenServer.call(__MODULE__, {:start, name, id, port}, :timer.minutes(16)) do
      {:ok, url} -> url
      {:error, why} -> raise why
    end
  end

  @impl true
  def init(_) do
    send(self(), :adopt)
    {:ok, %{containers: %{}, specs: %{}}}
  end

  @impl true
  def handle_call({:start, name, id, port}, from, state) do
    act(%{state | specs: Map.put(state.specs, name, {id, port})}, &Rules.start(&1, name, from, now()))
  end

  @impl true
  def handle_info(:adopt, state) do
    Process.send_after(self(), :look, @look)
    state = Enum.reduce(running(), state, fn {name, url}, state -> elem(act(state, &Rules.adopt(&1, name, url, now())), 1) end)
    {:noreply, state}
  end

  def handle_info(:look, state) do
    Process.send_after(self(), :look, @look)
    {:noreply, state} = if state.containers == %{}, do: {:noreply, state}, else: act(state, &Rules.gone(&1, Map.keys(running())))
    act(state, &Rules.idle(&1, now(), @idle))
  end

  def handle_info({:ran, name, result}, state), do: act(state, &Rules.ran(&1, name, result, now()))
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
    {id, port} = state.specs[name]

    Task.start(fn ->
      result =
        try do
          {:ok, up(name, id, port)}
        rescue
          e -> {:error, Exception.message(e)}
        end

      send(keeper, {:ran, name, result})
    end)
  end

  defp run({:stop, name}, _state) do
    keeper = self()

    Task.start(fn ->
      with %{exit: code, stderr: why} when code != 0 <- OneCore.Command.run(["podman", "stop", "--time", "10", name], 60),
           do: Logger.warning("The container #{name} didn't stop: #{String.trim(why)}")

      send(keeper, {:stopped, name})
    end)
  end

  # Loads its image if it isn't here, runs it, and gives its address once it answers.
  defp up(name, id, port) do
    if podman(["image", "exists", id], 10).exit != 0, do: load(id)

    # Started in a systemd scope of its own where this server is a systemd service, so it outlives the server, as the
    # Containers app's do (`Containers.Podman.start/2`): conmon would otherwise be in the service's cgroup, which
    # systemd kills whole as the server stops for an update.
    scope = if System.get_env("INVOCATION_ID"), do: ~w(systemd-run --user --scope --collect --quiet), else: []

    args =
      ~w(run --detach --rm --replace --init --name) ++
        [name, "--label", "one.server=#{OneCore.Server.key()}", "--label", "one.container=#{name}"] ++
        ["--memory", "1g", "--pids-limit", "1024", "--publish", "127.0.0.1::#{port}", "--env", "PORT=#{port}", id]

    case OneCore.Command.run(scope ++ ["podman" | args], 120) do
      %{exit: 0} -> :ok
      %{stderr: why} -> raise "The app's container didn't start: #{String.trim(why)}"
    end

    url = address(name, port) || raise "The app's container started without its port #{port}"
    answers!(url)
    url
  end

  defp load(id) do
    file = Path.join(System.tmp_dir!(), "one-image-#{id}.tar")

    try do
      if OneCore.Bucket.download_file("containers/#{id}.tar", file) == :absent,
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
    Req.get!(url, retry: fn _request, response_or_error -> !is_struct(response_or_error, Req.Response) end, retry_delay: 200, max_retries: 300, retry_log_level: false, receive_timeout: 5_000)
  rescue
    e -> raise "The app's container never answered on its port: #{Exception.message(e)}"
  end

  # The containers this server runs here, by name, with their addresses.
  defp running do
    case podman(["ps", "--filter", "label=one.server=#{OneCore.Server.key()}", "--filter", "label=one.container", "--format", "json"], 30) do
      %{exit: 0, stdout: json} ->
        for c <- JSON.decode!(json), [name | _] = c["Names"], port = List.first(c["Ports"] || []), into: %{},
            do: {name, "http://127.0.0.1:#{port["host_port"]}"}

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
    if System.find_executable("podman"), do: OneCore.Command.run(["podman" | args], timeout), else: %{exit: 127, stdout: "[]", stderr: "Podman isn't installed"}
  end

  defp now, do: System.system_time(:millisecond)
end
