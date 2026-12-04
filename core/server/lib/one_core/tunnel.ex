defmodule OneCore.Tunnel do
  @moduledoc """
  A network server's connectors to its network's two Cloudflare Tunnels, each a `cloudflared` it runs.

  The network's tunnel passes what the network's edge sends its servers to this one's origin (`origin.rs` in
  `nif/one_core_iroh`). Every network server runs a connector of it, a replica of the same tunnel, and Cloudflare
  sends each request to the closest that's connected, and to another at once where that one goes (Cloudflare's
  "Deploy replicas").

  The relay's tunnel passes the network's relay (`relay.rs` in `core/client`), which the edge passes `/relay` of the
  address on to. Where the program keeping this server running runs it (`Release.relays?/0`), as `one serve run` does
  on Linux, it's told to (`Release.relay/1`), and runs the relay and its connector itself, so they go on as the next
  build takes over from this one: every device stays connected through the start. This server says nothing of it as it
  stops, only when the edge names another server to run it. Otherwise it runs both here, and they stop with it.
  Two endpoints meet on the same relay, and Cloudflare can't be told which replica a request goes to, so only one
  server runs the relay and its connector at a time: the one the edge names as it answers what each server says it is
  (`OneCore.Servers.say/0`), the one that ran it while it's here, and another of the network's servers once it's gone.

  A server is a replica of the network's tunnel only while it takes calls: once it's up, its apps started, and while
  it isn't aside (`OneCore.Servers.Aside`) or stopping. A replica is sent calls whatever it does with them, and
  Cloudflare can't be told to try another, so one that held or refused them would stall every call it's the closest
  replica for (as a rolling update would, server by server).

  A network server has both tunnels' tokens in its environment, as its machine's env file holds them. A server that isn't one of the network's own runs neither:
  its person's computer takes no calls. One added to the network's list joins as it hears so, once it runs the network's
  apps, and one taken off leaves (PTC, 2 Dec: one added stayed out, and one taken off would have been sent calls, until
  each started again).
  """
  use GenServer
  require Logger
  require OpenTelemetry.Tracer, as: Tracer
  alias OneCore.{Release, Server, Servers}

  # The cloudflared it runs, for each kind of machine a network server is, with its SHA-256, from Cloudflare's
  # releases (https://github.com/cloudflare/cloudflared/releases): `priv/cloudflared.json`, which the fallback server's
  # image is given it from too (`core/edge/deploy.js`).
  @pin Path.expand("../../priv/cloudflared.json", __DIR__)
  @external_resource @pin
  @cloudflared JSON.decode!(File.read!(@pin))
  @version @cloudflared["version"]
  @builds @cloudflared["builds"]

  # How long it waits before starting one that ended again, in milliseconds.
  @again 5_000

  def start_link(_), do: GenServer.start_link(__MODULE__, nil, name: __MODULE__)

  @doc "Runs the network's relay here, with `true`, or stops it, as the edge names the server that runs it."
  def relay(here), do: GenServer.cast(__MODULE__, {:relay, here})

  @doc "Joins the network's tunnel if this server is on the network's list, once it runs the network's apps."
  def synced, do: GenServer.cast(__MODULE__, :synced)

  @doc """
  Leaves the network's tunnel as this server stops, before it takes nothing new: Cloudflare sends the next request to
  another replica, and cloudflared finishes the ones it passed on.
  """
  def leave do
    GenServer.call(__MODULE__, :leave, :timer.seconds(10))
  catch
    :exit, _ -> :ok
  end

  # Its state is the tunnels' tokens, once the edge gave them, the connectors it runs, by tunnel, whether it's one of
  # the network's own (`listed`), whether it's to run the relay, and the timer of its next try (`again/1`).
  @impl true
  def init(nil) do
    if Application.get_env(:one_core, :address) && Server.origin() > 0 do
      Registry.register(OneCore.Waiting, :listed, nil)

      state = %{
        tokens: nil,
        listed: false,
        network: nil,
        relay: nil,
        relays: false,
        up: false,
        aside: Server.aside?(),
        again: nil,
        connecting: %{}
      }

      {:ok, state, {:continue, :up}}
    else
      :ignore
    end
  end

  # It joins once the server is up, which it waits for apart, as that's after this has started; and whether it's one
  # of the network's own is read here, not as it starts, which the server's start waited for.
  @impl true
  def handle_continue(:up, state) do
    tunnel = self()
    Task.start(fn -> Server.await_up() && send(tunnel, :up) end)
    {:noreply, %{state | listed: Servers.network?(Server.key())}}
  end

  @impl true
  def handle_cast(:synced, state), do: {:noreply, run(%{state | listed: Servers.network?(Server.key())})}
  def handle_cast({:relay, relays}, state), do: {:noreply, run(%{state | relays: relays})}
  def handle_cast({:aside, aside}, state), do: {:noreply, run(%{state | aside: aside})}

  @impl true
  def handle_call(:leave, _from, state), do: {:reply, :ok, run(%{state | up: false})}

  @impl true
  def handle_info({port, {:data, {_, line}}}, state) when is_port(port) do
    Logger.debug("cloudflared: #{line}")
    {:noreply, connected(state, port, line)}
  end

  def handle_info({port, {:exit_status, status}}, state) do
    tunnel = Enum.find([:network, :relay], &(state[&1] == port))

    Logger.warning(
      "cloudflared for the #{tunnel} tunnel ended (#{status}), so it's started again in #{div(@again, 1000)} s"
    )

    {:noreply, again(if(tunnel, do: %{state | tunnel => nil}, else: state))}
  end

  def handle_info(:run, state), do: {:noreply, run(%{state | again: nil})}
  def handle_info(:up, state), do: {:noreply, run(%{state | up: true})}
  # One added to the network's list joins once it runs the network's apps, which `OneCore.Apps` tells it as it has
  # started them (`synced/0`). One taken off leaves at once.
  def handle_info(:listed, %{listed: false} = state), do: {:noreply, state}
  def handle_info(:listed, state), do: {:noreply, run(%{state | listed: Servers.network?(Server.key())})}

  # Brings what runs to what it's to: the network's connector while it takes calls, and the relay with its connector
  # while it's this server's. Where something fails it's tried again in `@again`.
  defp run(%{listed: false, network: nil, relay: nil} = state), do: state

  defp run(state) do
    state = %{state | tokens: state.tokens || (state.listed && tokens())}
    takes = state.up and not state.aside and state.listed

    state =
      cond do
        takes and state.network == nil ->
          connecting(%{state | network: connect(state.tokens["token"], Server.origin())}, :network)

        not takes and state.network != nil ->
          %{state | network: disconnect(state.network)}

        true ->
          state
      end

    cond do
      state.relays and state.listed and state.relay == nil and Release.relays?() and not local?() ->
        Release.relay(%{"token" => OneCore.Edge.token(), "cloudflared" => program()})
        Logger.info("This server's program runs the network's relay")
        %{state | relay: :program}

      not (state.relays and state.listed) and state.relay == :program ->
        Release.relay(nil)
        Logger.info("This server's program no longer runs the network's relay")
        %{state | relay: nil}

      state.relays and state.listed and state.relay == nil ->
        {:ok, port} = Server.relay_start(String.to_integer(System.get_env("ONE_RELAY_PORT", "0")))
        Logger.info("This server runs the network's relay, on port #{port}")
        connecting(%{state | relay: connect(state.tokens["relay"], port)}, :relay)

      not (state.relays and state.listed) and state.relay != nil ->
        disconnect(state.relay)
        Server.relay_stop()
        Logger.info("This server no longer runs the network's relay")
        %{state | relay: nil}

      true ->
        state
    end
  rescue
    error ->
      Logger.warning(
        "Couldn't run the network's tunnels, so they're tried again in #{div(@again, 1000)} s: #{Exception.message(error)}"
      )

      again(state)
  end

  # How long a connector took to connect, as the span `tunnel connect`: from when it's started until cloudflared says
  # it registered its first connection to Cloudflare.
  defp connecting(state, tunnel) do
    case Map.fetch!(state, tunnel) do
      port when is_port(port) ->
        span = Tracer.start_span(:otel_ctx.new(), "tunnel connect", %{attributes: %{"one.tunnel" => tunnel}})
        put_in(state.connecting[port], span)

      _local ->
        state
    end
  end

  # The relay's tunnel registered: this server's endpoint, which tried the relay before it was reached and waits to try
  # again, connects to it now, not once it tries again (PTC, 4 Dec: a device waited 3 s a request for ~20 s after a
  # start). Where the relay is run by the program keeping this server running, that says so (`OneCore.Release`).
  defp connected(state, port, line) do
    with %{^port => span} <- state.connecting, true <- String.contains?(line, "Registered tunnel connection") do
      OpenTelemetry.Span.end_span(span)
      if port == state.relay, do: Server.network_changed()
      %{state | connecting: Map.delete(state.connecting, port)}
    else
      _ -> state
    end
  end

  # Tries again in `@again`, once: each report that moves it runs it too, and a timer for each that failed added up to
  # a try every second (PTC, 2 Dec, under an edge with no tunnels).
  defp again(%{again: nil} = state), do: %{state | again: Process.send_after(self(), :run, @again)}
  defp again(state), do: state

  # The tunnels' tokens, from the server's environment (`TUNNEL_TOKEN`, `RELAY_TOKEN`, which its machine's env file
  # holds), and the origin secret the edge's requests carry, which is the edge's own from the same token (`secret` in
  # `core/edge/origin.ts`): the origin is given it as they're read.
  defp tokens do
    token = System.fetch_env!("TUNNEL_TOKEN")
    Server.admit(Base.encode16(:crypto.hash(:sha256, "one-origin\n" <> token), case: :lower))
    %{"token" => token, "relay" => System.fetch_env!("RELAY_TOKEN")}
  end

  # A network on this machine has no tunnel: its edge reaches the server's origin and relay itself, at the ports it
  # gave them (`tooling/network`).
  defp connect(token, port), do: if(local?(), do: :local, else: open(token, port))

  defp local?, do: URI.parse(Application.fetch_env!(:one_core, :address)).host in ["localhost", "127.0.0.1"]

  # A port's program isn't stopped as the server is, only its input closed, which cloudflared doesn't read: so `sh`
  # runs it and stops it as its input closes, or ends as it does. A replica left running after its server stopped
  # would still be sent requests, and answer each that nothing's there.
  @runs ~S(exec 3<&0; "$0" "$@" </dev/null & child=$!; { read _ <&3; kill $child; } & wait $child)

  # Its input closed, `sh` stops cloudflared (`@runs`), which takes itself off the tunnel at once, so Cloudflare sends
  # the next request to another replica, and finishes what it passed on within its grace period.
  defp disconnect(:local), do: nil

  defp disconnect(port) do
    Port.close(port)
    nil
  end

  defp open(token, port) do
    Port.open({:spawn_executable, System.find_executable("sh")}, [
      :binary,
      :exit_status,
      :stderr_to_stdout,
      line: 4096,
      args: [
        "-c",
        @runs,
        program(),
        "tunnel",
        "--no-autoupdate",
        "--loglevel",
        "info",
        "--grace-period",
        "5s",
        "run",
        "--url",
        "http://127.0.0.1:#{port}"
      ],
      env: [{~c"TUNNEL_TOKEN", String.to_charlist(token)}]
    ])
  end

  # cloudflared, kept in the server's home by its version, fetched once.
  defp program do
    arch = :erlang.system_info(:system_architecture) |> to_string() |> String.split("-") |> hd()
    %{"file" => name, "sha256" => sha256} = Map.fetch!(@builds, arch)
    path = Path.join([Path.dirname(Server.key_file()), "cloudflared", @version])

    unless File.exists?(path) do
      url = "https://github.com/cloudflare/cloudflared/releases/download/#{@version}/#{name}"
      body = Req.get!(url, retry: :transient).body

      if Base.encode16(:crypto.hash(:sha256, body), case: :lower) != sha256,
        do: raise("#{url} isn't the cloudflared it should be")

      File.mkdir_p!(Path.dirname(path))
      File.write!(path <> ".part", body)
      File.chmod!(path <> ".part", 0o755)
      File.rename!(path <> ".part", path)
    end

    path
  end
end
