defmodule OneCore.Server do
  @moduledoc """
  A server on its machine: it holds its key, in the folder that is its `:home` setting, answers what clients and
  other servers ask, each message apart from the others, and asks other servers. It tells the clients connected to
  it when something changed, and the other servers when there's something to look for in the bucket. Its network's
  address, if the network has one, is its `:address` setting.

  Everything a server keeps on its machine is in its home, where the clients watching it are among them, so one that
  starts again tells them too.
  """
  use GenServer
  require Logger
  alias OneCore.{Builds, Edge, Iroh, Protocol, Servers, Writes}
  alias OneCore.Call.Deadline
  alias OneCore.Server.Runs
  alias OpenTelemetryAPIExperimental.Histogram
  require Histogram
  alias OneCore.Call.State

  @doc """
  Whether this server is the network's Cloudflare fallback (`core/edge/fallback`): one that runs only while every
  other server is off, and steps aside as one is back, on a disk that's new each time it starts.
  """
  def fallback?, do: Application.get_env(:one_core, :fallback, false)

  @doc """
  Starts this server's endpoint. What it can't do itself is handed it, as a web server is handed what answers its
  requests: `handle`, which answers a message (`OneCore.Mcp.handle/3`); `wake`, which has the apps that can wake a
  device wake it, and says whether one did (`OneCore.Hooks.wake/1`); and `started`, which tells the clients watching it
  that it started (`OneCore.Apps.built/0`).
  """
  def start_link(options), do: GenServer.start_link(__MODULE__, Map.new(options), name: __MODULE__)

  @doc """
  Tells every client watching this server that it concerns `notifications/one/<what>`, with `params`: a change to
  `whose` data, a user's, or with `nil`, everyone's, to the app or only the tools `params` names, or with neither,
  anything. A client that said which tools its views read is told only of those (`client::watched`).
  """
  def tell(what, params, whose \\ nil) do
    notification = JSON.encode!(%{jsonrpc: "2.0", method: "notifications/one/" <> what, params: params})
    GenServer.cast(__MODULE__, {:notify, notification, whose, params[:app], params[:tools]})
  end

  @doc """
  Keeps that the client whose key is `client`, a run of `device`, `user`'s, wants to hear what changes, of the tools
  `reads` if it says, and is reached at `address` to be told it. With no address, it no longer does. A client that
  can't be reached there is forgotten.
  """
  def watch(client, address, device, user, reads) do
    with {nif, endpoint} <- endpoint(), do: nif.watch(endpoint, client, address && JSON.encode!(address), device, user, reads)

    if address && device,
      do: Registry.dispatch(OneCore.Waiting, {:watching, device}, &for({process, _} <- &1, do: send(process, {:watching, device})))
  end

  @doc """
  The devices whose app is watching this server or is connected to the network's relay, by their keys: each is reached
  by `ask_device/3` while it runs, from any of the network's servers. None with no server started.
  """
  def devices do
    case endpoint() do
      {nif, endpoint} -> Enum.uniq(nif.devices(endpoint) ++ Map.keys(Servers.runs()))
      nil -> []
    end
  end

  # How long an endpoint closed as the server stops answers what it took already (`terminate/2`).
  @drains 5_000

  # How long a device that was woken has to watch again: a push reaches a phone in a second or two, and its app
  # starts and connects in a few more.
  @wakes 20_000

  @doc """
  Asks the device whose key is `device` one JSON-RPC request, `message`, as its app runs: a device's app answers a
  call of a tool that acts on the device itself (`client::DeviceTools`), as MCP's `tools/call`. Gives `{:ok, answer}`,
  `:unreachable` where its app isn't watching this server or didn't answer, so it was asked nothing, or `:stopped`
  where it stopped answering after it was asked, so it may have done it. It's asked with the call its person's device
  signed that the call asking it is for, where it says none of its own, and the device does only what one of its
  person's devices asked for, or they granted (`client::signed`).

  A device whose app isn't running is woken first: the apps that run for the network that can wake one (the hook
  `wake`, as Notifications does by a push) are asked to, and it's asked once its app watches again, within
  #{div(@wakes, 1000)} seconds. One that no app woke, or that didn't watch in time, is `:unreachable`. With
  `wake: false` it isn't, as for what's only asked of devices that are awake.
  """
  def ask_device(device, message, options \\ []) do
    message = signed(message)

    # The run watching this server, then each of the device's runs connected to the network's relay, as the edge
    # says (`OneCore.Servers.runs/1`), whichever server the call landed on, one at a time until one does it
    # (`OneCore.Server.Runs`).
    ask = fn ->
      case endpoint() do
        {nif, endpoint} ->
          runs = Enum.map(Servers.runs(device), fn run -> &nif.ask_run(endpoint, run, message, self(), &1) end)
          asks = [&nif.ask_client(endpoint, device, message, self(), &1) | runs]
          Enum.reduce_while(asks, :unreachable, &Runs.asked(await(&1), &2))

        nil ->
          :unreachable
      end
    end

    with :unreachable <- ask.(),
         true <- Keyword.get(options, :wake, true),
         :watching <- wake(device) do
      ask.()
    else
      false -> :unreachable
      outcome -> outcome
    end
  end

  # `message` with the call its device signed that the call asking it is for (`OneCore.Call.client/1`), which the device
  # checks it against (`client::signed`), where it says none of its own.
  defp signed(message) do
    with %{"signed" => %{} = signed} <- OneCore.Call.State.client(),
         {:ok, %{"method" => "tools/call", "params" => %{} = params} = request} <- JSON.decode(message),
         meta = params["_meta"] || %{},
         false <- Map.has_key?(meta, "one/signed") do
      JSON.encode!(%{request | "params" => Map.put(params, "_meta", Map.put(meta, "one/signed", signed))})
    else
      _ -> message
    end
  end

  # Has the apps that can wake a device wake it, and waits for it to watch this server again: `:watching`, or
  # `:unreachable` where none woke it or it didn't watch in time.
  defp wake(device) do
    Registry.register(OneCore.Waiting, {:watching, device}, nil)

    try do
      if :persistent_term.get({__MODULE__, :wake}).(device) do
        receive do
          {:watching, ^device} -> :watching
        after
          @wakes -> :unreachable
        end
      else
        :unreachable
      end
    after
      Registry.unregister(OneCore.Waiting, {:watching, device})
    end
  end

  @doc "The folder this server keeps what's its own on this machine in."
  def home, do: Application.fetch_env!(:one_core, :home)

  @doc "The file this server's key is kept in."
  def key_file, do: Path.join(home(), "key")

  @doc """
  The port of this server's origin on the loopback, where its network's edge passes it what outsiders ask, through
  the network's tunnel (`OneCore.Tunnel`): `0` for a server on no network, or none running.
  """
  def origin, do: :persistent_term.get({__MODULE__, :origin}, 0)

  @doc "Starts the network's relay here, on `port` of the loopback, or any that's free with `0` (`OneCore.Tunnel`)."
  def relay_start(port) do
    case endpoint() do
      {nif, endpoint} -> nif.relay_start(endpoint, port)
      nil -> {:error, "This server isn't running"}
    end
  end

  @doc """
  Has this server's endpoint connect to its network's relay now, as it's said to once the relay's tunnel has registered
  (`OneCore.Tunnel`, `OneCore.Release`): it tried the relay before it was there and waits to try again.
  """
  def network_changed do
    with {nif, endpoint} <- endpoint(), do: nif.network_change(endpoint)
  end

  @doc "Stops the network's relay where it runs here."
  def relay_stop do
    with {nif, endpoint} <- endpoint(), do: nif.relay_stop(endpoint)
  end

  @doc """
  The devices connected to the network's relay where it runs here, each with the runs of its client a server asks
  (`OneCore.Server.Runs.listed/1`), as `%{device => [run]}`: none where it doesn't.
  """
  def relay_devices do
    # Where it runs: in this runtime, or by the program keeping it running, which tells it them (`OneCore.Release`).
    case endpoint() do
      {nif, endpoint} -> Runs.listed(nif.relay_devices(endpoint) ++ OneCore.Release.relay_devices())
      nil -> %{}
    end
  end

  @doc "Returns once this server is reached through its network's relay, or after `within` milliseconds: whether it is."
  def online(within) do
    case endpoint() do
      {nif, endpoint} -> nif.online(endpoint, within)
      nil -> false
    end
  end

  @doc "Gives this server's origin the network's origin secret, which it answers only requests that show (`OneCore.Tunnel`)."
  def admit(secret) do
    with {nif, endpoint} <- endpoint(), do: nif.admit(endpoint, secret)
  end

  @doc "This server's key, or `nil` where no server is running."
  def key, do: elem(:persistent_term.get(__MODULE__, {nil, nil}), 0)

  # This server's endpoint, as `{nif, endpoint}`: the build of its NIF that opened it (`OneCore.Nif`), which is the one
  # it's used with. `nil` while none is open.
  defp endpoint, do: elem(:persistent_term.get(__MODULE__, {nil, nil}), 1)

  @doc """
  Whether this server is ready: it's active, one of its network's servers, and running, which a build starting is
  once it has answered by its key, as the program keeping it running says (`OneCore.Release`). One that's joining,
  leaving or stopping isn't. One that isn't ready takes on nothing that others then go to it for, such as a
  database's lease or building every app for them (`OneCore.Apps.Deploy.rebuild/0`): it still runs what it's
  asked, and asks for the rest.
  """
  def up?, do: ready?(OneCore.Release.status())

  defp ready?(status),
    do: status["server_membership"] == "active" and status["server_daemon_status"] == "running"

  @doc "Returns once this server is ready (`up?/0`)."
  def await_up, do: OneCore.Release.await(&ready?/1)

  @doc "The error a server answers where it would pass `what` it was asked on in turn, or a call that was passed on to it that it would pass on again."
  def forwarding_loop(what), do: {:error, :forwarding_loop, "This server would pass #{what} on in turn"}

  @doc """
  Asks the server whose key is `server` for `method`. Gives `{:ok, result}`, or `{:error, code, why}` if it refused;
  `:unreachable` if it couldn't be reached, isn't ready, or speaks only a protocol older than this server's, so they
  don't talk (`OneCore.Protocol`); or `:stopped` if it stopped answering after it was asked, so it may have done what
  was asked. One that speaks only a newer one refuses, saying this one is behind.

  Every request says the protocol this server speaks, as `_meta.protocol`, and its build, as `_meta.version`, and one
  of a protocol the server asked doesn't speak is refused before anything of it is read (`OneCore.Mcp`). One behind
  is skipped, as if it were off, and one ahead refuses what this one asks.

  Only a server that's ready (`OneCore.Servers.presence/1`), or isn't known not to be, is asked. With `ready: :any`
  one that isn't is asked too, unless it's stopped, for what only it can answer: a server that's starting answers
  once its apps have, and is ready only once it has answered by its key.
  """
  def request(server, method, params, opts \\ []) do
    # A call that's passed on is one trace on both servers. It asks for MCP's progress notifications, which are how
    # this one knows the other is still running it, however long it takes (`client::Reached::ask`).
    # Its id is its own, so cancelling the call it's for tells that server which of its calls to cancel.
    id = System.unique_integer([:positive])
    meta = %{progressToken: id, protocol: Protocol.range(), version: Builds.build()}
    meta = Map.merge(meta, Map.new(:otel_propagator_text_map.inject([])))
    params = Map.update(params, :_meta, meta, &Map.merge(&1, meta))
    # What's asked on behalf of a call says how long that call's caller has left to wait, as gRPC propagates a
    # deadline (`OneCore.Call.Deadline`), so the server asked stops waiting for it then (`_meta.timeout`). What a call
    # passes on says its own already (`OneCore.Call`), and what nobody waits for, as a scheduled job's, says none.
    params =
      with until when is_integer(until) <- State.until(),
           now = System.monotonic_time(:millisecond),
           do: put_in(params, [:_meta, :timeout], Map.get(params[:_meta], :timeout, Deadline.left(until, now, Writes.awaited()))),
           else: (_ -> params)

    message = JSON.encode!(%{jsonrpc: "2.0", id: id, method: method, params: params})

    asked? = fn presence ->
      presence["server_ready"] != false or (opts[:ready] == :any and presence["server_daemon_status"] != "stopped")
    end

    with true <- asked?.(Servers.presence(server)) or asked?.(Servers.presence_again(server)) or :unreachable,
         {:ok, response} <- passed(method, server, id, fn -> ask(server, message, State.answering()) end) do
      case JSON.decode(response) do
        {:ok, %{"result" => result}} -> {:ok, result}
        {:ok, %{"error" => %{"code" => -32022, "data" => %{} = data}}} -> refused(server, data)
        {:ok, %{"error" => %{"message" => why} = error}} -> {:error, OneCore.Status.named(error), why}
        # An answer cut short, or none, is from a server that went away after it was asked.
        _ -> :stopped
      end
    end
  end

  # A call passed on is routed there while it runs, so cancelling it tells that server: anything else asked, such
  # as a hook while it's checked, is part of what it's doing here.
  defp passed("tools/call", server, id, ask), do: State.forwarding(server, id, ask)
  defp passed(_method, _server, _id, ask), do: ask.()

  # A server that doesn't speak this one's protocol refused it (`OneCore.Mcp`), saying the range it speaks. One that's behind is updated in its turn: it's as if it were off, so whoever
  # asked asks another. One that's ahead was updated first, and this one is the one behind.
  defp refused(server, %{} = data) do
    Servers.protocol_again(server)
    theirs = Protocol.of(data["supported"])

    why =
      "#{named(server)} speaks protocol #{Protocol.name(theirs)} and #{named(key())} #{Protocol.name(Protocol.range())}, so they don't talk until one is updated"

    Logger.warning(why)

    if Protocol.behind?(theirs),
      do: :unreachable,
      else: {:error, -32022, "#{why}: #{named(key())} is the one behind, and is asked nothing until it's updated"}
  end

  @doc """
  Stops taking what's asked, as a server does while it stops: whoever asks it or connects to it is refused, so they
  ask another, and what it took already is answered, for up to `within` milliseconds. Then its endpoint closes. Gives
  how long each took, in milliseconds, and what it hadn't answered then, each as its method and tool and how long it
  had run, in milliseconds.
  """
  def close(within) do
    case endpoint() do
      {nif, endpoint} -> nif.close(endpoint, within)
      nil -> {0, 0, []}
    end
  end

  @doc """
  Steps aside, with `true`, as a server behind its network does (`OneCore.Servers.Aside`), or back: while aside, it's
  as if it were off, so whoever asks it asks another.
  """
  def aside(on) do
    was = aside?()
    :persistent_term.put({__MODULE__, :aside}, on)

    # The edge says it isn't ready while it's aside (`core/edge/relay/presence.ts`), told as it changes, and then
    # what waits on who's ready here looks again: the leases it holds are handed on (`Database.Lease`).
    if on != was do
      Servers.say()
      Servers.presence_again(:all, false)
    end
    # Aside, it's no replica of the network's tunnel, so the edge's calls reach another server (`OneCore.Tunnel`).
    GenServer.cast(OneCore.Tunnel, {:aside, on})

    case endpoint() do
      {nif, endpoint} -> nif.aside(endpoint, on)
      nil -> :ok
    end
  end

  @doc "Whether this server has stepped aside (`aside/1`)."
  def aside?, do: :persistent_term.get({__MODULE__, :aside}, false)

  @doc "What whoever asked is told of the server `server` that didn't answer `request/3`, by its machine's name."
  def error_message(:unreachable, server) do
    presence = Servers.presence(server) || %{}

    cond do
      not Protocol.speaks?(Servers.protocol(server)) ->
        "#{named(server)} speaks protocol #{Protocol.name(Servers.protocol(server))} and #{named(key())} #{Protocol.name(Protocol.range())}, so it's asked nothing until it's updated"

      presence["last_seen"] ->
        "#{named(server)} was last seen #{Servers.ago(presence["last_seen"])}"

      # One aside, or ready, on an older build than this one is updating, or is restarting on the newer
      # (`OneCore.Servers.Aside`).
      (presence["server_ready"] || presence["server_ready_reason"] == "aside") && Builds.count(Servers.build(server)) < Builds.count(Builds.build()) ->
        error_message(:updating, server)

      why = presence["server_ready_reason"] ->
        "#{named(server)} isn't ready: it's #{why}"

      true ->
        "#{named(server)} isn't answering"
    end
  end

  def error_message(:updating, server), do: "#{named(server)} is updating to the network's build"

  def error_message(:stopped, server),
    do: "#{named(server)} went away before it answered, as a server does while it restarts, so this may or may not have been done. Look before trying again"

  def error_message(:late, server),
    do: "#{named(server)} didn't answer in time, as a server that's too busy or stuck doesn't, so this may or may not have been done. Look before trying again"

  defp named(server), do: Servers.name(server) || "That server"

  @doc """
  Tells the other servers running what's `owners'` that there's something new of theirs in the bucket to `look` for: a
  app's version, a server, a service installed, with `params` saying more: `apps`, which changed, or for `invalidate`,
  the `hooks` whose results were decided from what has since changed. It's said, and this returns, at once: servers
  go off and stall all the time, and each catches up by itself (`told/2`), so nobody waits for every one to answer.
  """
  def notify_servers(owners, what \\ "reload", params \\ %{}), do: announce(&Servers.all/0, owners, what, params)

  @doc """
  Answers `message` as one the network's edge sent through its tunnel, whose answer nobody waits for: a notification
  the edge said another way (`OneCore.Servers.say/0`).
  """
  def handle(message), do: GenServer.cast(__MODULE__, {:handle, message})

  @doc "Whether `server` answers MCP's ping over this server's connection to it within `within` milliseconds."
  def ping(server, within), do: pinged(server, within) == :answers

  # `:answers`, `:silent` where nothing answered within `within`, as a machine that stalls keeps its connection to the
  # relay for a while saying nothing, or `:refused` where it couldn't be reached at once, as a server whose build
  # can't talk with this one refuses a new connection.
  defp pinged(server, within) do
    ping = JSON.encode!(%{jsonrpc: "2.0", id: 0, method: "ping"})
    asking = Task.Supervisor.async_nolink(OneCore.Asks, fn -> ask(server, ping) end)

    case Task.yield(asking, within) || Task.shutdown(asking, :brutal_kill) do
      {:ok, {:ok, _}} -> :answers
      nil -> :silent
      _ -> :refused
    end
  end

  @doc "Tells `server` to cancel the call it's running for what this server asked it as `request` (`request/3`)."
  def cancel(server, request) do
    notification = %{jsonrpc: "2.0", method: "notifications/cancelled", params: %{requestId: request}}
    Task.Supervisor.start_child(OneCore.Asks, fn -> ask(server, JSON.encode!(notification)) end)
    :ok
  end

  @doc "Tells `servers`, by their keys, what `notify_servers/3` tells the servers acting for `owners`."
  def notify(servers, owners, what \\ "reload", params \\ %{}), do: announce(fn -> servers end, owners, what, params)

  # Tells the `servers` it works out that are ready (`OneCore.Servers.ready?/1`), in a process of its own, in this
  # call's trace. One that isn't, as a fallback stopped until it's needed, or a laptop off, looks at everything as it
  # comes (`OneCore.Apps.reconnected/0`), and was waited a second for each time.
  defp announce(servers, owners, what, params) do
    params = Map.put(params, :owners, owners)
    notification = JSON.encode!(%{jsonrpc: "2.0", method: "notifications/one/" <> what, params: params})
    trace = OpenTelemetry.Ctx.get_current()

    Task.Supervisor.start_child(OneCore.Asks, fn ->
      OpenTelemetry.Ctx.attach(trace)
      told(Enum.filter(servers.() -- [key()], &(Servers.ready?(&1) == true)), notification)
    end)

    :ok
  end

  # Tells each of `servers`, and tells again, beside this, each that didn't take it within a second while the relay
  # still says it's ready: a machine that stalls, frozen or too busy to answer, keeps its relay connection for a while
  # of saying nothing, and what it was sent meanwhile comes only once
  # QUIC sends it again, seconds after it's back. It's told again as soon as it answers the relay's ping, with the
  # usual deadline, so one that's only slow, as an overloaded laptop, isn't told over and over. Looking twice is
  # harmless. One that isn't ready hears nothing from here: one that connects again looks at everything then
  # (`OneCore.Apps.reconnected/0`), and one that starts loads the latest. Nor does one that refuses at once: it isn't
  # stalled, and asking it again only asked again many times a second (PTC, 2 Dec: James-X16's old Windows server).
  # Not answering the first time isn't a failure to warn of, or to hold the server's other asks off for
  # (`OneCore.Asks`): it answered the second on all but 5 of 162 (PTC, 3 Dec). Only the second is asked that way.
  defp told(servers, notification) do
    trace = OpenTelemetry.Ctx.get_current()

    asked =
      Map.new(servers, fn server ->
        {Task.Supervisor.async_nolink(OneCore.Asks, fn ->
           OpenTelemetry.Ctx.attach(trace)
           ask(server, notification)
         end), server}
      end)

    for {task, answer} <- Task.yield_many(Map.keys(asked), 1_000) do
      case answer do
        {:ok, {:ok, _}} ->
          OneCore.Asks.noted(asked[task], :answered, System.monotonic_time(:millisecond))

        _ ->
          Task.shutdown(task, :brutal_kill)
          Task.Supervisor.start_child(OneCore.Asks, fn -> told_again(asked[task], notification) end)
      end
    end
  end

  defp told_again(server, notification) do
    if Servers.presence_again(server)["server_ready"] == true do
      case pinged(server, 5_000) do
        :answers -> OneCore.Asks.each([server], &ask(&1, notification), 8_000)
        :silent -> told_again(server, notification)
        :refused -> :ok
      end
    end
  end

  # A connection is opened when there's none, to where the server says it is now. One whose connection no longer
  # answered may only have lost what it was sent, as a network now and then does, so it's connected to again, which
  # one that's there answers at once (`Iroh.connect/4`), one that started again too. What the server asked says it's
  # doing is said of `relay`, the message this one is answering by asking it, if that came over this endpoint: one
  # that came over another, closed since, has nobody to say it to.
  defp ask(server, message, relay \\ nil) do
    case endpoint() do
      {nif, endpoint} ->
        relay = with {^nif, ask} <- relay, do: ask, else: (_ -> nil)
        request = fn -> await(&nif.ask_server(endpoint, server, message, self(), &1, relay)) end

        case request.() do
          :closed -> connect(nif, endpoint, server, request)
          {:gone, _address} -> connect(nif, endpoint, server, request)
          response -> response
        end

      nil ->
        :unreachable
    end
  end

  defp connect(nif, endpoint, server, request) do
    with {:ok, address} <- Servers.address(server),
         :connected <- connected(server, fn -> await(&nif.connect(endpoint, address, self(), &1)) end) do
      case request.() do
        :closed -> :unreachable
        {:gone, _address} -> :unreachable
        response -> response
      end
    else
      _ -> :unreachable
    end
  end

  # Connects, and says how: how long it took and the path it's on (Telemetry's `one.server.connect.duration`), and
  # where it didn't, why and how this server reached its network's relay then, which is the way a server that can't
  # be reached directly is reached.
  defp connected(server, connect) do
    began = System.monotonic_time(:millisecond)
    connected = connect.()
    took = System.monotonic_time(:millisecond) - began
    to = Servers.name(server) || String.slice(server, 0, 8)

    case connected do
      {:connected, path} ->
        Histogram.record(:"one.server.connect.duration", took, %{"one.server" => to, "one.path" => to_string(path)})
        :connected

      {:unreachable, why, relay} ->
        Histogram.record(:"one.server.connect.duration", took, %{"one.server" => to, "one.path" => "unreachable"})
        Logger.warning("Couldn't reach #{to} in #{took} ms: #{why}. This server's relay: #{relay}")
        :unreachable
    end
  end

  defp await(ask) do
    reference = make_ref()
    ask.(reference)

    receive do
      {^reference, outcome} -> outcome
    end
  end

  @impl true
  def init(options) do
    # What it opened closes as it stops (`terminate/2`).
    Process.flag(:trap_exit, true)
    network = if at = Application.get_env(:one_core, :address), do: {at, Edge.token()}
    nif = OneCore.Nif.build(Iroh)
    # A network on this machine has no tunnel: its edge reaches the server at the port it's told (`tooling/network`).
    origin = String.to_integer(System.get_env("ONE_ORIGIN_PORT", "0"))
    {:ok, {endpoint, address, origin}} = OneCore.Start.step("start endpoint", fn -> nif.start(key_file(), network, origin, self()) end)
    key = JSON.decode!(address)["id"]
    :persistent_term.put(__MODULE__, {key, {nif, endpoint}})
    :persistent_term.put({__MODULE__, :origin}, origin)
    :persistent_term.put({__MODULE__, :wake}, options.wake)
    {:ok, machine} = :inet.gethostname()
    name = Application.get_env(:one_core, :name) || to_string(machine)
    owner = Application.get_env(:one_core, :owner, "network")
    # What it is is said beside the rest of its start, which waited for the bucket's writes (2 Dec: 0.4 to 0.75 s):
    # whoever reaches it by an address it said before still does, through the network's relay. Then the servers that
    # answer for whom it's for (the network's too) look again at who acts for them: one that cached them before this
    # one said it's theirs, as a group's server's first start, otherwise took it for nobody's.
    Task.start(fn ->
      Servers.started(key, address, name, owner)
      notify_servers([owner])
    end)
    # The clients that were watching before it stopped may have missed something meanwhile, a new build of its
    # apps among them, so they're told to ask again.
    options.started.()
    {:ok, %{nif: nif, endpoint: endpoint, handle: options.handle}}
  end

  # It closes its endpoint as it stops: it takes nothing new from now on, and what it took already is answered over it
  # for up to `@drains`.
  @impl true
  def terminate(_why, server) do
    :persistent_term.put(__MODULE__, {key(), nil})
    Task.start(fn -> server.nif.close(server.endpoint, @drains) end)
  end

  @impl true
  def handle_cast({:handle, message}, server) do
    received = :opentelemetry.timestamp()
    Task.Supervisor.start_child(OneCore.Asks, fn -> server.handle.(message, nil, nil, received) end)
    {:noreply, server}
  end

  def handle_cast({:notify, notification, whose, app, tools}, server) do
    server.nif.notify(server.endpoint, notification, whose, app, tools)
    {:noreply, server}
  end

  @impl true
  def handle_info({:ask, ask, from, message}, server) do
    received = :opentelemetry.timestamp()

    # With no answer, whoever asked is told it stopped as this ends.
    reply = fn ->
      with answer when is_binary(answer) <- server.handle.(message, from, {server.nif, ask}, received),
           do: server.nif.reply(ask, answer)
    end

    Task.Supervisor.start_child(OneCore.Asks, reply)
    {:noreply, server}
  end
end
