defmodule OneCore.Servers do
  @moduledoc """
  Which servers there are. One Core keeps the network's list of them, the blob `network/servers`, of the servers'
  keys. An owner puts a server on it, which only the network's edge does, for what their device signed (`add_server`):
  a server alone only takes one off, so a hacked one can't put one of its own there and be handed people's keys. A
  network being built, whose servers hold the bucket's keys themselves, has each join by itself as it first starts
  (`joined?/2`). An owner takes one off (`remove_server`). Being on it is being a server: every one runs the network's apps and holds
  its data.

  A server's own blobs sit under `servers/<its key>/`, and only it writes them. Its `address` is how to reach it,
  its `name` what its machine is called, which it writes each time it starts, since it may start somewhere else. Its
  `members` are who its machine's services run for: its owner first, whom it was started for, and the network.

  What's read of this is cached (`OneCore.Cache`), so a call asks the bucket nothing, and read again once this server
  looks at someone (`reload/1`) or invalidates it all (`invalidate/0`).
  """
  require Logger
  alias OneCore.{Bucket, Builds, Cache, Edge, Protocol, Server}

  @network "network"

  @doc "The keys of the servers on the network's list, the first first."
  def listed, do: cached(:listed, fn -> read("#{@network}/servers", []) end)

  @doc """
  The keys of every server there ever was, by its own blobs, which stay once it's gone: to count only those that
  are here, use `listed/1` or `ready?/1`.
  """
  def all,
    do: cached(:all, fn -> for blob <- Bucket.list("servers/"), [key, "members"] <- [Path.split(Path.relative_to(blob, "servers"))], do: key end)

  @doc "The keys of the network's servers: on its list, and chosen to act for it."
  def own, do: Enum.filter(listed(), &network?/1)

  @doc """
  Whether the server whose key is `key` is one of the network's own: on the network's list, and chosen to act for it,
  as the network's keys in its environment have it join. Only those hold data and run apps' calls (`OneCore.Apps.runs?/1`).
  """
  def network?(key), do: key in listed() and @network in members(key)

  @doc """
  Whether the server whose key is `key` acts for `who`, a user, a group or the network: for them, or for the network,
  which holds everyone (`acts_for/1`).
  """
  def acts_for?(key, who), do: Enum.any?(acts_for(key), &(&1 in [who, @network]))

  @doc """
  Who a request that a server passed on runs by and for, as `OneCore.Mcp.Principal.asking/4` takes it: `said`,
  `{actor, subject}`, as the server said them, where it acts for whoever asked's owner, as a person's computer does for
  them, or for the network, as the network's servers do for everyone (`acts_for`, who it acts for). `{:ok, {actor,
  subject}}`, or `{:error, why}`.
  """
  def believed(_acts_for, {_actor, subject}) when not is_binary(subject), do: {:error, "A server says who it asks for too"}

  def believed(acts_for, {actor, subject} = said) do
    whose = OneCore.User.owner(actor || subject) || "network"
    if Enum.any?(acts_for, &(&1 in [whose, "network"])), do: {:ok, said}, else: {:error, "Only a server acting for #{whose} says it asks for them"}
  end

  @doc """
  Who the server whose key is `key` chose to act for: its owner first. One that hasn't said yet,
  as one joining hasn't before it first starts, is read again when next asked: kept, it would be nobody's server here
  once it had started, and what it says as it starts, that it's theirs (`OneCore.Server`), ignored as a stranger's.
  """
  def members(key) do
    Cache.fetch(__MODULE__, {:members, key}, fn ->
      case read("servers/#{key}/members", nil) do
        nil -> {:ignore, []}
        members -> {:commit, members}
      end
    end)
  end

  @doc """
  Who the server whose key is `key` acts for: its members, once it's on the network's list, and nobody before. One
  that says whom it's for and isn't on the list as it was read has it read again: it may have just put itself on it,
  as a server given the network's keys does as it first starts (`joined?/2`), before anyone told this one.
  """
  def acts_for(key) do
    if key in listed() do
      members(key)
    else
      Cache.invalidate(__MODULE__, :listed)
      if key in listed(), do: members(key), else: []
    end
  end

  @doc """
  Who this server is for: its owner, as it acts for them, or the network for one of the network's. What happens on it
  is about them, so it tells their apps, and the network's, as nobody (`OneCore.Mcp.Principal.asking/3`).
  """
  def owner, do: List.first(here()) || @network

  @doc """
  Who this server acts for (`acts_for/1`). It's asked while the server starts its apps too, before it's reached,
  whose key is then only in its file.
  """
  def here, do: acts_for(key())

  @doc "Whether this server acts for `who` (`acts_for?/2`)."
  def here?(who), do: acts_for?(key(), who)

  # This server's key, which while it starts is only in its file.
  defp key, do: Server.key() || elem(OneCore.Iroh.key(Server.key_file()), 1)

  @doc """
  What whoever asked for `what`, an app, is told when none of `servers`, the ones that run it, answered.
  """
  def off(what, []), do: "#{what} runs on the network's servers, and there are none. Ask whoever runs the network."

  def off(what, servers),
    do:
      unanswered() <>
        "\n\n#{what} runs on the network's servers, and none is on: " <>
        Enum.map_join(servers, "; ", &Server.error_message(:unreachable, &1)) <> "."

  @doc """
  What a person reads of a call no server that runs it answered: the first paragraph of its error, which one about
  the servers themselves follows for an agent.
  """
  def unanswered, do: "The server that runs this isn't answering right now."

  @doc "The services the server whose key is `key` has installed: each one's app and its name."
  def installed(key) do
    cached({:installed, key}, fn -> pairs(read("servers/#{key}/services", [])) end)
  end

  @doc """
  Why the server whose key is `key` doesn't run the services that run by themselves where a machine can
  (`OneCore.Service.lacks/0`): each one's app and name, with what its machine lacks, in words its owner reads.
  """
  def lacking(key) do
    cached({:lacking, key}, fn -> triples(read("servers/#{key}/lacking", [])) end)
  end

  @doc "Says what this server's machine lacks to run the service `{app, name}`, or with `nil` that it lacks nothing."
  def lack({app, name}, why) do
    with :ok <-
           Bucket.update("servers/#{Server.key()}/lacking", fn was ->
             others = for [a, n, _] = entry <- if(was, do: JSON.decode!(was), else: []), {a, n} != {app, name}, do: entry
             JSON.encode!(Enum.sort(if(why, do: [[app, name, why] | others], else: others)))
           end),
         do: invalidate()
  end

  @doc "This server's services installed are `services` from now on."
  def install(services) do
    say("servers/#{Server.key()}/services", JSON.encode!(for {app, name} <- services, do: [app, name]))
    invalidate()
  end

  @doc "What the machine the server whose key is `key` runs on is called, as it said when it last started."
  def name(key), do: cached({:name, key}, fn -> read("servers/#{key}/name", nil) end)

  @doc """
  Whether the server whose key is `key` is ready, as the relay at the network's address says of every server and
  device: a map of whether it's `connected` there now, and if not when it was `last_seen`, in milliseconds since
  1970, and of a server its `server_membership` and `server_daemon_status`, as it says them (`report/0`), and from
  those `server_ready` and, where it isn't, `server_ready_reason`: `joining`, `starting`, `draining` or `stopped`.
  A server is here while it says what it is (`Report`). `nil` where that isn't known: a network with no address, a relay that says none, or a key never seen. The relay
  tells servers when one comes or goes (`presence_again/2`), so one that isn't ready is asked nothing, and one that's
  starting or stopping is waited for only where it's the one to ask (`back/1`).
  """
  def presence(key) do
    if at = Application.get_env(:one_core, :address) do
      cached({:presence, key}, fn ->
        path = "/presence"
        response = Edge.send!(method: :get, url: at <> path, params: [keys: key], headers: Edge.signed(path, ""))
        if response.status == 200, do: get_in(response.body, ["presence", key])
      end)
    end
  end

  @doc """
  Whether the server whose key is `key` answers a ping within `within` milliseconds now, asked over this server's
  connection to it: one that has just gone to sleep is still here at the edge for a while (`presence/1`), and this
  doesn't wait for that.
  """
  def answers?(key, within), do: Server.ping(key, within)

  @doc "Whether the server whose key is `key` is ready (`presence/1`): `nil` where that isn't known."
  def ready?(key), do: presence(key)["server_ready"]

  @doc """
  Whether this server is behind: another of the network's servers that's ready runs a newer build, as each says
  (`OneCore.Builds.say/1`). One back after days away is, until it's updated, and so is one that hasn't yet taken the
  build a release is taking the network to. What it would build or deploy, another builds against the newer. Each
  server's build is read again as servers come and go (`presence_again/2`), as one says its build as it starts.
  """
  def behind? do
    mine = Builds.count(Builds.build())
    others = listed() -- [Server.key()]
    # Each server's build is a read of the bucket, all asked at once, beside who's ready, which the edge says of them
    # all in one request: a request each waited its turn at the edge, behind this server's own report as it starts, and
    # the builds read after them, so they held up a start's first look (`OneCore.Servers.Aside`) by 0.4 to 2 s (2 Dec).
    asking = Task.async(fn -> ready(others) end)
    reading = for key <- others, do: Task.async(fn -> {key, build(key)} end)
    [ready | builds] = Task.await_many([asking | reading], :infinity)
    Enum.any?(builds, fn {key, build} -> ready[key] == true and Builds.count(build) > mine end)
  end

  # Whether each of `keys` is ready, as `ready?/1` says, asked of the edge in one request, as it is now.
  defp ready([]), do: %{}

  defp ready(keys) do
    if at = Application.get_env(:one_core, :address) do
      path = "/presence"
      response = Edge.send!(method: :get, url: at <> path, params: [keys: Enum.join(keys, ",")], headers: Edge.signed(path, ""))
      if response.status == 200, do: told_active(response.body["active"])
      presence = if response.status == 200, do: response.body["presence"] || %{}, else: %{}
      Map.new(keys, &{&1, presence[&1]["server_ready"]})
    else
      %{}
    end
  end

  # How long the edge's word that this server is the active one holds: as long as the edge waits to take a server
  # that says nothing for gone (`SILENT` in `core/edge/relay/presence.ts`).
  @silent 45_000

  @doc """
  The network's active server and its epoch, as the edge last said (`core/edge/relay/holder.ts`), `%{"key" => key,
  "epoch" => epoch}`, the key `nil` for none; `nil` where the edge hasn't said, as one from before it did.
  """
  def active, do: :persistent_term.get({__MODULE__, :active}, nil)

  @doc """
  Whether this server is the network's active one: the one that runs the network's work and holds what that holds.
  The edge says so each time this server says what it is, every 15 s (`say/0`), and as it moves; one that hasn't heard
  it for `@silent` isn't, as the edge has taken it for gone by then and may have named another. `nil` where the edge
  hasn't said (`active/0`).
  """
  def active? do
    case active() do
      nil -> nil
      %{"key" => key} -> key == Server.key() and System.os_time(:millisecond) - :atomics.get(:persistent_term.get({__MODULE__, :activity}), 3) < @silent
    end
  end

  # The edge said who the network's active server is, `said`, now. Whoever waits on it moving is told
  # (`OneCore.Waiting`'s `:active`), with the epoch.
  defp told_active(%{"key" => key, "epoch" => epoch}) when (is_binary(key) or is_nil(key)) and is_integer(epoch) do
    if key == Server.key(), do: :atomics.put(:persistent_term.get({__MODULE__, :activity}), 3, System.os_time(:millisecond))
    said = %{"key" => key, "epoch" => epoch}

    case active() do
      %{"epoch" => was} when was >= epoch ->
        :ok

      _older ->
        :persistent_term.put({__MODULE__, :active}, said)
        OneCore.Release.active(key == Server.key())
        Registry.dispatch(OneCore.Waiting, :active, fn waiting -> for {process, _} <- waiting, do: send(process, {:active, said}) end)
    end
  end

  defp told_active(_none), do: :ok

  @doc """
  Whether this server is the one of `keys` to do what one of them is enough for: the network's active server
  (`active?/0`), or, where the edge hasn't said which that is, the first by its key of those ready and on a build as
  new as its own. A server that's stepped aside is behind (`behind?/0`), so the next does it in its place.
  """
  def first?(keys) do
    case active?() do
      nil -> first_ready?(keys)
      active -> active
    end
  end

  defp first_ready?(keys) do
    {me, mine} = {Server.key(), Builds.count(Builds.build())}
    not Enum.any?(keys, &(&1 < me and ready?(&1) == true and Builds.count(build(&1)) >= mine))
  end

  @doc "The build the server whose key is `key` says it runs (`OneCore.Builds.say/1`), `nil` where it says none."
  def build(key), do: said(key)["build"]

  # What the server whose key is `key` says of itself (`OneCore.Builds.say/1`).
  defp said(key), do: cached({:build, key}, fn -> read("servers/#{key}/build", %{}) end)

  @doc """
  Whether this server is the one to do `what` (a JSON value, such as the build or the commit it's for), of all the
  servers that would, as the blob `blob` says: the first to ask writes that it does, and the others leave it to that
  one while it's ready. One that isn't any more left it unfinished, and the next to ask takes it on, as it does
  whatever was claimed there for something else.
  """
  def claims?(blob, what) do
    me = Server.key()
    claim = JSON.encode!(%{what: what, server: me})

    case Bucket.read(blob) do
      :absent ->
        Bucket.write(blob, claim) == :ok or claims?(blob, what)

      {:ok, was, tag} ->
        case JSON.decode!(was) do
          %{"what" => ^what, "server" => ^me} -> true
          %{"what" => ^what, "server" => server} -> ready?(server) == false and (Bucket.replace(blob, claim, tag) == :ok or claims?(blob, what))
          _another -> Bucket.replace(blob, claim, tag) == :ok or claims?(blob, what)
        end
    end
  end

  @doc """
  What was kept of which servers there are, who's ready, and the build each runs, is read again, once one of the
  network's servers came or went (`moved`) or said what it is, and whoever waits for one to be back (`back/1`) looks
  again. Only where one `moved` are those that settle what a server may have lost told (`:moved`, as
  `OneCore.Apps.Lifecycle` is), where a server saying the same of its update every 2 s had each read every app's
  update again (25 Nov). A server that's new
  came: kept, `all/0` would leave it out, and the network's apps deployed after it came would never reach it.
  """
  def presence_again(:all, moved) do
    Cache.invalidate(__MODULE__, :all)

    for {kept, _key} = what <- Cache.keys(__MODULE__), kept in [:presence, :build],
        do: Cache.invalidate(__MODULE__, what)

    Registry.dispatch(OneCore.Waiting, :seen, fn waiting -> for {process, _} <- waiting, do: send(process, :seen) end)
    if moved, do: Registry.dispatch(OneCore.Waiting, :moved, fn waiting -> for {process, _} <- waiting, do: send(process, :moved) end)
    :ok
  end

  @doc """
  Whether the server whose key is `key` is ready, as `presence/1` says, read again now. What was kept may be from
  before it came back: what the relay told this server of it while this one wasn't listening, or what it read of it
  while being told, is missed.
  """
  def presence_again(key) do
    Cache.invalidate(__MODULE__, {:presence, key})
    presence(key)
  end

  @doc """
  The network's edge, as its relay says, `%{"build" => <its build>, "protocol" => <the protocol it speaks>}`, and
  whether each of `keys`, devices' or servers', is here, as `presence/1` says, in `"presence"`; or `nil` where it can't
  be reached. A call from outside goes only to servers that speak a protocol it does (`OneCore.Protocol`).
  """
  def edge(keys \\ []) do
    if at = Application.get_env(:one_core, :address) do
      path = "/presence"
      params = [keys: Enum.join(keys, ",")]
      response = Edge.send!(method: :get, url: at <> path, params: params, headers: Edge.signed(path, ""))
      build = List.first(Req.Response.get_header(response, "one-version"))
      body = if is_map(response.body), do: response.body, else: %{}
      told_active(body["active"])
      %{"build" => build, "protocol" => Protocol.of(body["protocol"]), "presence" => body["presence"] || %{}}
    end
  rescue
    Edge.Unreachable -> nil
  end

  @doc """
  Tells the network's updater `said`, through its relay, `%{now: true}`, or with
  none asks it, and gives what it says of the network's update (`OneCore.Release.network/0`): `{:ok, update}`, or
  `{:ok, nil}` from a server with no edge address, or `{:error, why}`.
  """
  def network(said \\ nil) do
    if at = Application.get_env(:one_core, :address) do
      path = "/relay/update"
      body = if said, do: JSON.encode!(said), else: ""
      method = if said, do: :post, else: :get
      response = Edge.send!(method: method, url: at <> path, body: body, headers: Edge.signed(path, body))

      case response.status do
        200 -> {:ok, response.body}
        status -> {:error, "the edge said #{status}: #{inspect(response.body)}"}
      end
    else
      {:ok, nil}
    end
  rescue
    error in Edge.Unreachable -> {:error, Exception.message(error)}
  end

  @doc """
  Says at the network's edge what this server is (`OneCore.Release.status/0`): its `server_membership` and
  `server_daemon_status`, by which it's ready once it's active and running, where its update is, which the relay
  tells the network's updater, what its machine is called, and its build, by which the relay knows whether it talks
  with the edge. Where the edge can't be reached or doesn't take it, it's said again until it does (`Report`), as it is
  then, so that's no reason not to go on. Once it's taken, the program keeping this server running is told
  (`OneCore.Release.reported/1`). It's said each time this server passes its liveness check too, every 15 s
  (`OneCore.Liveness`), which is how the edge knows it's here
  (`core/edge/relay/worker.ts`), and the edge answers where the network's update is and how many times a server has
  come or gone (`heard/1`).
  """
  def report do
    case Process.whereis(__MODULE__.Report) do
      nil -> say()
      reporting -> send(reporting, :say)
    end

    :ok
  end

  @doc """
  Has this server tell the edge `environment`, the values of its environment that the network's apps read
  (`OneCore.Apps.environment/0`), as it has started and as the network's apps change: the network's fallback server is
  given them as its own when it starts (`core/edge/fallback/worker.ts`), so a key changed in the servers' environment
  reaches it as they restart onto it, and nobody sets it there. It's said with its status (`say/0`), until the edge
  takes it, which a release's edge doesn't until it has deployed, and again only once it differs. The fallback server
  itself, whose environment is given it that way, says nothing.
  """
  def environment(environment), do: :persistent_term.put({__MODULE__, :environment}, environment)

  defp say_environment(at) do
    environment = :persistent_term.get({__MODULE__, :environment}, nil)
    body = JSON.encode!(%{environment: environment})

    if environment && !Server.fallback?() && :persistent_term.get({__MODULE__, :said_environment}, nil) != body do
      path = "/relay/environment"
      response = Edge.ask!([method: :post, url: at <> path, body: body, headers: [{"content-type", "application/json"}]], path)

      cond do
        response.status == 204 ->
          :persistent_term.put({__MODULE__, :said_environment}, body)

        # Said once for each, as it's asked again with each status of this server's.
        :persistent_term.get({__MODULE__, :warned_environment}, nil) != {body, response.status} ->
          :persistent_term.put({__MODULE__, :warned_environment}, {body, response.status})
          Logger.warning("The edge didn't take this server's environment yet: it answered #{response.status}")

        true ->
          :ok
      end
    end
  end

  @doc false
  # When it last took a call (`called/0`) and when the next alarm it saw is due (`alarm/1`), in milliseconds since
  # 1970, kept where a call notes it without copying anything (`:atomics`), which this process, the application's,
  # makes as it starts.
  def activity, do: :persistent_term.put({__MODULE__, :activity}, :atomics.new(3, signed: false))

  @doc """
  Notes that this server took a call now, which it says at the edge (`say/0`): the network's fallback server sleeps
  once it has taken none for a while (`core/edge/fallback/decide.ts`).
  """
  def called, do: :atomics.put(:persistent_term.get({__MODULE__, :activity}), 1, System.os_time(:millisecond))

  @doc """
  Notes when the next alarm of whoever's alarms it looks at is due, in seconds since 1970, or 0 for none
  (`OneCore.Jobs`), which it says at the edge (`say/0`): the network's fallback server is woken for it as it sleeps.
  """
  def alarm(due), do: :atomics.put(:persistent_term.get({__MODULE__, :activity}), 2, due * 1000)

  defp activity(at) do
    case :atomics.get(:persistent_term.get({__MODULE__, :activity}), at) do
      0 -> nil
      ms -> ms
    end
  end

  @doc false
  def say do
    if at = Application.get_env(:one_core, :address) do
      path = "/presence"
      build = Builds.build()

      body =
        JSON.encode!(
          Map.merge(OneCore.Release.status(), %{
            "version" => build,
            "protocol" => Protocol.range(),
            "name" => Application.get_env(:one_core, :name),
            "installed" => Application.get_env(:one_core, :installed, false),
            # The runs of clients connected to the network's relay, where it runs here, which is how each device is here.
            "devices" => Server.relay_devices(),
            "last_call" => activity(1),
            "alarm" => activity(2),
            # Aside, it's not ready, so others place nothing on it (`OneCore.Servers.Aside`).
            "aside" => Server.aside?()
          })
        )

      response = Edge.send!(method: :post, url: at <> path, body: body, headers: Edge.signed(path, body))

      if response.status == 200 do
        heard(response.body)
        say_environment(at)
        OneCore.Release.reported(build)
      else
        {:error, "the edge didn't take #{body}: #{inspect(response.body)}"}
      end
    else
      :ok
    end
  rescue
    error in Edge.Unreachable -> {:error, Exception.message(error)}
  end

  # What the edge answered as this server said what it is: where the network's update is, which it does as the
  # network's updater says (`notifications/one/update`) once it's new, and how many times a server has come or gone,
  # which has it look at who's here again where that's changed. The edge tells the network's servers both through its
  # tunnel as they happen (`core/edge/origin.ts`), which reaches only one of them: the rest hear it here. And which
  # server runs the network's relay (`OneCore.Tunnel`).
  defp heard(%{"update" => update, "moved" => moved} = said) do
    GenServer.cast(OneCore.Tunnel, {:relay, said["relay"] == Server.key()})
    told_active(said["active"])
    if is_map(said["devices"]), do: :persistent_term.put({__MODULE__, :runs}, said["devices"])

    if is_binary(update) and update != :persistent_term.get({__MODULE__, :update}, nil) do
      :persistent_term.put({__MODULE__, :update}, update)
      Server.handle(update)
    end

    was = :persistent_term.get({__MODULE__, :moved}, nil)

    if moved != was do
      :persistent_term.put({__MODULE__, :moved}, moved)
      if was != nil, do: presence_again(:all, true)
    end
  end

  defp heard(_), do: :ok

  @doc """
  The runs of clients connected to the network's relay, by the device each is for, as the edge last said
  (`%{device => [run]}`): how a device's app is reached from whichever of the network's servers a call landed on.
  """
  def runs, do: :persistent_term.get({__MODULE__, :runs}, %{})

  @doc "The runs of `device`'s client connected to the network's relay, by their keys (`runs/0`)."
  def runs(device), do: Map.get(runs(), device, [])

  defmodule Report do
    @moduledoc """
    Says this server's status at the edge (`OneCore.Servers.report/0`), one at a time and never holding up what
    changed it: what asks while it's saying one is said once that's done, as the status is then, so the edge is told
    the latest, in order, never one that's gone. Where the edge doesn't take it, as one that's briefly unreachable or
    being deployed, it's said again until it does: after a second, then twice as long each time, up to a minute. And
    it's said each time this server passes its liveness check (`OneCore.Liveness`), which is how the edge knows it's
    here: one that's stuck says nothing, and is gone there within 45 s (`SILENT` in `core/edge/relay/worker.ts`).
    """
    use GenServer
    require Logger

    @first 1_000
    @most 60_000

    def start_link(_), do: GenServer.start_link(__MODULE__, nil, name: __MODULE__)

    # Its state is how long it waits before it tries again, or `nil` while there's nothing to say again. It says the
    # status first as it starts.
    @impl true
    def init(nil) do
      send(self(), :say)
      {:ok, nil}
    end

    @impl true
    def handle_info(:say, wait) do
      said()
      say(wait, wait == nil)
    end

    # Said already since.
    def handle_info(:again, nil), do: {:noreply, nil}
    def handle_info(:again, wait), do: say(min(wait * 2, @most), true)

    # Says it, and where the edge doesn't take it, tries again after `wait`, unless a try is waiting already.
    defp say(wait, again) do
      case OneCore.Servers.say() do
        :ok ->
          {:noreply, nil}

        {:error, why} ->
          # The edge not taking it once is the internet's, and the next try is what does something about it: it's a
          # warning once it has gone on for minutes, waiting the longest between tries.
          Logger.log(
            if(wait == @most, do: :warning, else: :info),
            "Couldn't say this server's status at the edge, so it's said again until the edge takes it: #{why}"
          )

          if again, do: Process.send_after(self(), :again, wait || @first)
          {:noreply, wait || @first}
      end
    end

    # What asked meanwhile is said by this one, as the status is now.
    defp said do
      receive do
        :say -> said()
      after
        0 -> :ok
      end
    end
  end

  # How long a server that's stopping to start again, to update, takes to be back, in milliseconds: it finishes what
  # it took, then starts again, and connects to the edge as it does: 7 to 24 s for PTC's network server on 23 Nov,
  # where 20 s left a call that waited for it failing a second before it was back. What an MCP client waits for an
  # answer, 30 seconds. One that isn't back by then may be verifying a build that doesn't start, which takes minutes.
  @back 30_000

  # How recently a server that isn't connected left for it to be coming back, in milliseconds: one whose connection
  # dropped, or that restarted without saying it was stopping, connects again within seconds, as the relay's own
  # `STARTING` and `STOPPING` have it (`core/edge/relay/worker.ts`).
  @left 60_000

  @doc """
  Waits for one of the servers whose keys are `keys` that's coming back to be ready, for up to `@back`: one starting
  or stopping, or one that left within `@left`, where none of the others answered, and what was asked is that one's to
  answer, as a service only it runs. A network with one server answers through its blip rather than saying none is on.
  Gives its key, or `nil` if none is ready by then, or none of them was coming back.
  """
  def back(keys) do
    coming = Enum.filter(keys, &coming?(presence(&1)))

    if coming != [] do
      Registry.register(OneCore.Waiting, :seen, nil)
      names = Enum.map_join(coming, " or ", &(name(&1) || "a server"))
      OneCore.Call.State.working(OneCore.Call.State.id(), :waiting, "Waiting for #{names} to be back")

      try do
        await(coming, System.monotonic_time(:millisecond) + @back)
      after
        Registry.unregister(OneCore.Waiting, :seen)
        seen()
      end
    end
  end

  # Takes the `:seen` said while it waited that it didn't read, so none is left for the process it waited in: a
  # GenServer that takes no `:seen` stops on it, as a hook's observer did in every update (24 Nov).
  defp seen do
    receive do
      :seen -> seen()
    after
      0 -> :ok
    end
  end

  defp coming?(%{"server_daemon_status" => status}) when status in ["starting", "stopping"], do: true
  defp coming?(%{"connected" => false, "last_seen" => at}), do: System.system_time(:millisecond) - at < @left
  defp coming?(_presence), do: false

  # Looks after each time a server came or went, until one of `keys` is ready, or `until`, and then once more at the
  # edge: one that said it may take less than it did is back without having come or gone.
  defp await(keys, until) do
    case Enum.find(keys, &ready?/1) do
      nil ->
        receive do
          :seen -> await(keys, until)
        after
          max(until - System.monotonic_time(:millisecond), 0) -> Enum.find(keys, &presence_again(&1)["server_ready"])
        end

      key ->
        key
    end
  end

  @doc """
  The protocol the server whose key is `key` speaks (`OneCore.Protocol.of/1`), as it said when it last started or
  updated (`OneCore.Builds.say/1`), or `nil` where it never said.
  """
  def protocol(key) do
    cached({:protocol, key}, fn ->
      said = read("servers/#{key}/build", %{})
      Protocol.of(said["protocol"])
    end)
  end

  @doc "Which protocol the server whose key is `key` speaks is read again: it refused what it was asked for speaking another."
  def protocol_again(key), do: Cache.invalidate(__MODULE__, {:protocol, key})

  @doc "How long ago `at`, in milliseconds since 1970, was, as a person would say it short: `2 min ago`."
  def ago(at) do
    case div(System.system_time(:millisecond) - at, 60_000) do
      minutes when minutes < 1 -> "less than a minute ago"
      minutes when minutes < 120 -> "#{minutes} min ago"
      minutes when minutes < 48 * 60 -> "#{div(minutes, 60)} h ago"
      minutes -> "#{div(minutes, 24 * 60)} days ago"
    end
  end

  @doc "How to reach a server, as the JSON a client is told it in."
  def address(key) do
    with {:ok, address, _tag} <- Bucket.read("servers/#{key}/address"), do: {:ok, address}
  end

  @doc """
  Whether the server whose key is `key`, started for `owner`, is one of the network's: it's on its list, which a server
  given the network's keys, as its machine's env file gives them, puts itself on as it first starts. The network's
  owners are told (`joined`, which Sign-In hooks). One that started before and was taken off since stays off.
  """
  def joined?(key, owner) do
    # One that chose them before and is on the list already, as one that starts again is, finds that out in one trip,
    # where writing what's there already, which the bucket refuses, takes another each.
    with :unknown <- chose_and_listed?(key) do
      case Bucket.write("servers/#{key}/members", JSON.encode!(Enum.uniq([owner, @network]))) do
        :ok ->
          :ok = Bucket.update("#{@network}/servers", &OneCore.Servers.List.add(&1, key))
          Application.put_env(:one_core, :joined, true)
          true

        :exists ->
          key in read("#{@network}/servers", [])
      end
    end
  end

  @doc """
  Whether the server `key` is on the network's list, where it chose someone before and the list is there; `:unknown`
  where it hasn't, or either couldn't be read. It only reads, so it's asked beside what says who its owner is now, as
  a server starts. Not through the cache (`members/1`, `listed/0`), which starts with the server's processes, after
  this.
  """
  def chose_and_listed?(key) do
    read = fn blob -> try(do: Bucket.read(blob), rescue: (_ -> :unknown)) end

    with [{:ok, _chose, _}, {:ok, keys, _}] <-
           ["servers/#{key}/members", "#{@network}/servers"]
           |> Task.async_stream(read, timeout: :infinity)
           |> Enum.map(fn {:ok, read} -> read end),
         do: key in JSON.decode!(keys),
         else: (_ -> :unknown)
  end

  @doc """
  A server that started says how to reach it now, what its machine is called and which build it is, and who it's for
  if it has never said. Each is its own blob, so they're written at once: each is a round trip to the bucket, which a
  server's start waits for.
  """
  def started(key, address, name, owner) do
    [
      fn -> say("servers/#{key}/address", address) end,
      fn -> say("servers/#{key}/name", JSON.encode!(name)) end,
      fn -> Builds.say(key) end,
      fn -> Bucket.write("servers/#{key}/members", JSON.encode!([owner])) end
    ]
    |> Task.async_stream(& &1.(), timeout: :infinity)
    |> Stream.run()

    # Only what it wrote is read again: what else it read of the network, as one on standby did while it loaded its
    # apps, is as it was, and reading it all again held each step of its start after this (2 Dec: 1.2 s).
    for what <- [:all, {:members, key}, {:name, key}, {:build, key}], do: Cache.invalidate(__MODULE__, what)
    listed_again()
  end

  @doc """
  Takes a server off the network's list: it holds nothing of the network's any more, and the bucket's keys it was
  given are the admin's to revoke. One that isn't on it is off it already, as a server leaving that stopped part-way
  asks again. The network keeps a server, since its list is only ever begun once.
  """
  def remove(key) do
    removed = Bucket.update("#{@network}/servers", &OneCore.Servers.List.remove(&1, key))
    invalidate()
    removed
  end

  @doc """
  Writes one of a server's own blobs. Only that server writes it, so what's there is its own from before, though
  two of its own changes at once may each find the other's there: the later is written over it.
  """
  def say(blob, data), do: Bucket.update(blob, fn _was -> data end)

  @doc """
  Invalidates what's cached of the network's servers: their list, and what each server on it acts for, has installed
  and is called. The network's first owner, and who was renamed, are the network's too, and whoever waits on the list
  (`:listed`, as `OneCore.Tunnel` does) is told it may have changed, as `invalidate/0` tells them.
  """
  def reload do
    Cache.invalidate(__MODULE__, :listed)
    keys = listed()
    servers = for key <- keys, what <- [{:members, key}, {:installed, key}, {:lacking, key}, {:name, key}], do: what
    Enum.each([:first_owner | servers], &Cache.invalidate(__MODULE__, &1))
    reread(keys)
    listed_again()
    :ok
  end

  # What's cached of each server in `keys` is read again at once where the bucket is far away and kept, as `members`,
  # `installed`, `lacking` and `name` would read it one after another: about 2 s for `services` with 7 servers. One
  # that isn't there is kept as what each of those takes its absence for, or it was read again, one after another
  # (`services` on 4 Dec, 0.5 s: the Cloudflare fallback has none of them); a server with no members isn't one yet.
  defp reread(keys) do
    blobs = for key <- keys, blob <- ~w(members services lacking name), do: {key, blob}

    for {{key, blob}, read} <- Enum.zip(blobs, Bucket.read_all(for {key, blob} <- blobs, do: "servers/#{key}/#{blob}")) do
      value = with {:ok, json, _tag} <- read, do: JSON.decode!(json), else: (:absent -> nil)

      case blob do
        "members" -> if value, do: Cache.fetch(__MODULE__, {:members, key}, fn -> {:commit, value} end)
        "services" -> cached({:installed, key}, fn -> pairs(value || []) end)
        "lacking" -> cached({:lacking, key}, fn -> triples(value || []) end)
        "name" -> cached({:name, key}, fn -> value end)
      end
    end

    :ok
  end

  defp pairs(services), do: for([app, name] <- services, do: {app, name})
  defp triples(lacking), do: for([app, name, why] <- lacking, do: {app, name, why})

  @doc """
  Invalidates everything cached here, so that it's read again when next asked for, and tells whoever waits on the
  network's list that it may have changed: this server adds and takes off servers itself, and isn't told it.
  """
  def invalidate do
    Cache.invalidate(__MODULE__)
    listed_again()
  end

  defp listed_again, do: Registry.dispatch(OneCore.Waiting, :listed, fn waiting -> for {process, _} <- waiting, do: send(process, :listed) end)

  @doc "What `read` gives for `what`, cached until it's invalidated."
  def cached(what, read), do: Cache.fetch(__MODULE__, what, fn -> {:commit, read.()} end)

  defp read(blob, absent) do
    case Bucket.read(blob) do
      {:ok, keys, _tag} -> JSON.decode!(keys)
      :absent -> absent
    end
  end
end
