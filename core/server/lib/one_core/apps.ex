defmodule OneCore.Apps do
  @moduledoc """
  Runs a network's apps on this server, while it keeps running: which versions run, and for whom. Deploying one
  is `OneCore.Apps.Deploy`, what runs for whom `OneCore.Apps.Visible`, calling one
  `OneCore.Apps.Calls`, and what the bucket keeps of one `OneCore.Apps.Store`.

  A call runs on the version that was latest when it began. That version stays loaded until its last call ends,
  however many versions follow it. An app's processes hold a version the same way, and move to the latest
  (`OneCore.Apps.Process`). What's loaded, and who uses it, is `OneCore.Apps.LoadedVersion`'s, which outlives
  this: restarted, this adopts what's loaded rather than loading it again.

  A server looks in the bucket at what's deployed for the network and for whoever it acts for when it starts, and at
  what's deployed for anyone else when it's first asked for them. Only one of the network's own servers runs an
  app's calls (`runs?/1`); a person's computer loads the code of the apps whose services it runs (`loads?/1`), and
  knows any other only by what it says of itself (`OneCore.Apps.Version.Description`), which lists it, and passes
  every call to it on to a network server. It looks
  again when it's told to, when it's asked for an app it doesn't run, when it comes back (`reconnected/0`), and
  behind a request for someone it last looked at more than five minutes ago: the request runs on what the server has,
  and the look is for what it wasn't told. So nothing is read for someone nobody uses.
  """
  use GenServer
  require Logger
  require OpenTelemetry.Tracer, as: Tracer
  alias OneCore.{Bucket, Call, Hooks, Iroh, Jobs, Server, Servers, Services, Skills, User}
  alias OneCore.Apps.{Listings, LoadedVersion, Store, Version, View, Visible}

  @network "network"
  # The app whose services say which servers can run untrusted apps (`walled?/1`): the network's, which One Core asks
  # for the wall (`OneCore.Sandbox`).
  @sandbox "#{@network}/apps/sandbox"

  # How long after looking at someone a request for them has this server look again, behind it, in milliseconds.
  @looks_after :timer.minutes(5)

  # What's loaded, then this, and after it what runs apps' processes, what tells the apps that observe a hook,
  # and the sandboxes untrusted apps run in, which hold versions here.
  def child_spec(_) do
    children = [
      LoadedVersion,
      %{id: __MODULE__, start: {GenServer, :start_link, [__MODULE__, nil, [name: __MODULE__]]}}
    ]

    children = children ++ __MODULE__.Process.children() ++ Hooks.Observer.children() ++ OneCore.Sandbox.children()
    start = {Supervisor, :start_link, [children, [strategy: :rest_for_one]]}
    %{id: __MODULE__, type: :supervisor, start: start}
  end

  @doc "Whose apps something that runs for `who` finds, in order: their own, then the network's."
  def chain(who), do: Enum.uniq(List.wrap(User.owner(who)) ++ [@network])

  @doc """
  Runs `fun` with who an app was deployed for and the latest version of it and of each app it requires whose code
  runs inside it (`required/2`) for them, by their names. The app is the first that `name` is for one of `owners`.
  Those versions stay loaded until `fun` returns. Gives what `fun` does, or `{:error, why}` with what it raised, as its
  caller is told it.
  """
  def run(owners, name, fun) do
    with {:ok, at, versions} <- begin(owners, name), do: released(Map.values(versions), fn -> fun.(at, versions) end)
  end

  @doc "Runs `fun` with the latest version of the app `artifact`, as `run/3` does. `:absent` if it isn't running here."
  def run(artifact, fun) do
    with {:ok, version} <- hold(artifact), do: released([version], fn -> fun.(version) end)
  end

  defp released(versions, fun) do
    held(versions, fun)
  after
    LoadedVersion.release(versions)
  end

  @doc """
  Runs `fun`, and gives what it does, or `{:error, why}` with what it raised, as its caller is told it, in the
  names `versions` wrote. What it raised is logged here, once: unless it only passes on what another call answered
  (`OneCore.Status.passed/1`), which was logged where it failed. A call it had another server run ends there with that server's answer.
  """
  def held(versions, fun) do
    fun.()
  catch
    :throw, {Call, outcome} ->
      outcome

    kind, reason ->
      said = why(kind, reason, __STACKTRACE__)
      # A state what it was asked of isn't in (`OneCore.Call.Refused`) is no error of the app, as a tool's refusal isn't.
      unless match?({:error, %{__struct__: Call.Refused, code: :failed_precondition}}, {kind, reason}),
        do: OneCore.Status.logged(kind, reason, __STACKTRACE__, said)

      why = Enum.reduce(versions, said, &Version.own_names(&2, &1))
      why = if said?(kind, reason), do: why, else: fault(why)
      # What kind of error it is, where what was raised says, goes with it to the answer (`OneCore.Status`).
      OneCore.Status.put(why, OneCore.Status.of(kind, reason, why))
      {:error, why}
  end

  @doc """
  What whoever called is told of a fault, in an app's code or One Core's, that says `why` only to an agent: a tool
  error's first paragraph is what a person's screen shows of it (`ui`'s `call`), so theirs is only that something went
  wrong.
  """
  def fault(why), do: "Something went wrong.\n\n" <> why

  # Whether what was raised is the app saying why, `raise "..."`, also in a process the call waited on. Anything
  # else is a fault, in its code or in what it waited on: a tool error's first paragraph is what a person's screen
  # shows of it (`ui`'s `call`), so theirs is only that something went wrong, and the rest is for an agent.
  defp said?(:error, %RuntimeError{}), do: true
  defp said?(:error, %OneCore.Status.Error{}), do: true
  defp said?(:exit, {%OneCore.Status.Error{}, raised}) when is_list(raised), do: true
  defp said?(:error, %Call.State.Cancelled{}), do: true
  defp said?(:exit, {%RuntimeError{}, raised}) when is_list(raised), do: true

  defp said?(:exit, {reason, {module, function, arguments}})
       when is_atom(module) and is_atom(function) and is_list(arguments), do: said?(:exit, reason)

  defp said?(_kind, _reason), do: false

  # What whoever called is told went wrong: what was raised, also where a process the call waited on raised it, and
  # otherwise what Elixir says of it. It's redacted (`OneCore.Redact`), since it's passed on, to agents and to
  # Telemetry, and what an error holds may be a person's tokens.
  defp why(:exit, {reason, {module, function, arguments}}, stacktrace)
       when is_atom(module) and is_atom(function) and is_list(arguments),
       do: why(:exit, reason, stacktrace)

  defp why(:exit, {%{__exception__: true} = error, raised}, _stacktrace) when is_list(raised),
    do: why(:error, error, raised)

  defp why(:error, error, stacktrace) do
    {blamed, _} = Exception.blame(:error, error, stacktrace)
    Exception.message(OneCore.Redact.redact(blamed))
  end

  defp why(kind, reason, _stacktrace), do: Exception.format_banner(kind, OneCore.Redact.redact(reason))

  @doc """
  Holds the latest version of the app `artifact` loaded: `{:ok, version}`, or `:absent` if it isn't running here.
  It stays loaded until the process that asked lets go of it (`OneCore.Apps.LoadedVersion.release/1`) or ends.
  """
  def hold(artifact) do
    pick = fn view ->
      case view.running[artifact] do
        %Version{} = version -> {:ok, [version], version}
        nil -> :absent
      end
    end

    with {:ok, version} <- View.held(&view/0, pick, &LoadedVersion.hold(&1, self())) do
      owner = Enum.find(running_for(artifact), &loads?/1)

      cond do
        owner && unloaded(owner, [version]) != [] ->
          LoadedVersion.release([version])
          load(owner, [version])
          hold(artifact)

        loaded(version) ->
          {:ok, version}

        true ->
          LoadedVersion.release([version])
          :absent
      end
    end
  end

  @doc "The apps something that runs for `who` finds, by name: each one's `Version`, which holds its tools, its skill and its apps."
  def running(who), do: versions(chain(who))

  @doc """
  The copies of the apps `who` reaches, by each app's name, each `{whom it runs for, version}`, narrowest first. A
  user (not a sharing link's holder) reaches what runs for them, their own or else the network's, as `running/1`
  finds it, then that of each group they're in, as the apps that collect `groups` say (`OneCore.Hooks.groups/1`),
  which runs for the group. Anyone else reaches what `running/1` gives.
  """
  def copies("users/" <> _ = who) do
    if User.link?(who) do
      Map.new(running(who), fn {name, version} -> {name, [{who, version}]} end)
    else
      mine = for {name, version} <- running(who), do: {name, {who, version}}
      grouped = for group <- Hooks.groups(who), {name, version} <- versions([group]), do: {name, {group, version}}
      Enum.group_by(mine ++ grouped, &elem(&1, 0), &elem(&1, 1))
    end
  end

  def copies(who), do: Map.new(running(who), fn {name, version} -> {name, [{who, version}]} end)

  @doc "The narrowest copy of each app `who` reaches (`copies/1`), by its name."
  def reached(who), do: Map.new(copies(who), fn {name, [{_owner, version} | _]} -> {name, version} end)

  @doc "The apps that run for `owners`, by name, the first's found first. One this server hasn't looked at is first."
  def versions(owners) do
    with :unknown <- running(view(), owners) do
      synced(owners)
      running(view(), owners)
    end
  end

  @doc """
What the network's apps running here read of this server's environment (`environment/0`, `OneCore.App`) and it hasn't,
by app: each name with what it's for. Where the server's env file lacks one, the app fails at the first call that needs it.
"""
  def missing_environment do
    for {name, %Version{environment: environment}} <- versions(["network"]),
        missing = Enum.sort(for({variable, why} <- environment, System.get_env(variable) == nil, do: {variable, why})),
        missing != [],
        do: {name, missing}
  end

  @doc """
  What the network's apps running here read of this server's environment (`environment/0`, `OneCore.App`) and it has:
  each name with its value, which the network's fallback server is given (`OneCore.Servers.environment/1`).
  """
  def environment do
    for {_name, %Version{environment: environment}} <- versions(["network"]),
        variable <- Map.keys(environment),
        value = System.get_env(variable),
        into: %{},
        do: {variable, value}
  end

  @doc "The app that `name` is for `owner`, as its artifact's name, or `nil` if none runs for them by that name."
  def app(owner, name) do
    case versions([owner]) do
      %{^name => version} -> version.artifact
      _ -> nil
    end
  end

  @doc "Who an app was deployed for and its name there, as something that runs for `who` finds the app `artifact`, or `nil`."
  def found(who, artifact) do
    Enum.find_value(chain(who), fn at ->
      Enum.find_value(versions([at]), fn {name, version} -> if version.artifact == artifact, do: {at, name} end)
    end)
  end

  @doc """
  Has this server run the apps `versions` names on those versions or newer, each by its generation
  (`OneCore.Apps.Listings`), as a call another
  server passed on says it began on them (`OneCore.Call`): each app it has an older version of is synced first, for
  everyone this server has looked at that it runs for, as a deploy's `reload` would have it a moment later.
  A version that couldn't be loaded leaves the one here, as any sync does.
  """
  def caught_up(versions) do
    behind = for {artifact, generation} <- versions, generation > (generation(artifact) || 0), do: artifact
    only = Map.new(behind, &{&1, nil})
    for owner <- Enum.uniq(Enum.flat_map(behind, &running_for/1)), do: sync(owner, [], only)
    :ok
  end

  @doc "Everyone this server has looked at that the app `artifact` runs for."
  def running_for(artifact),
    do: for({owner, visible} <- view().visible, artifact in Map.values(visible), do: owner)

  @doc "The version running here of the app `artifact`, or `nil`: also where it's only described here."
  def version(artifact), do: loaded(view().running[artifact])

  @doc """
  The generation of the app `artifact`'s listing (`OneCore.Apps.Listings`) whose build this server has, running or only
  described here, or `nil`.
  """
  def generation(artifact) do
    view = view()
    view.latest[artifact] || view.described[artifact]
  end

  @doc "What `generation/1` gives, by the name Server Debug calls it, until it calls it that."
  def number(artifact), do: generation(artifact)

  @doc """
  Every app running here that has scheduled jobs, for whoever keeps something with it: who it runs for, its name
  there, the jobs, whether it's trusted, and whose its own artifact is (`OneCore.Apps.Calls.whose/3`). One only
  described here has its jobs made where it's loaded. A person who keeps something with an app the network's running
  for them is called by their own alarms (`OneCore.Jobs`).
  """
  def scheduled do
    view = view()

    for {owner, visible} <- view.visible,
        {name, artifact} <- visible,
        %Version{jobs: [_ | _] = jobs, trusted: trusted, own: own} <- [loaded(view.running[artifact])],
        app = {owner, name, jobs, trusted, own},
        whose = if(own == :network, do: @network, else: owner),
        "#{whose}/own/#{name}/" in keeping(whose),
        do: app
  end

  # The apps `whose` keeps something with, each as its own folder, `network/own/<app>/`: read again five minutes after.
  # Where the bucket doesn't answer, none, as no job could run then anyway.
  defp keeping(whose) do
    OneCore.Cache.fetch(__MODULE__, {:keeping, whose}, fn ->
      {:commit, MapSet.new(Bucket.folders(whose <> "/own/")), expire: @looks_after}
    end)
  rescue
    unreachable in [OneCore.Edge.Unreachable, Bucket.Refused] ->
      Logger.info("No scheduled job is asked for #{whose} until the bucket answers: #{Exception.message(unreachable)}")
      MapSet.new()
  end

  @doc "What runs for everyone this server has looked at, by who: each app's name there, with the app."
  def visible, do: view().visible

  @doc """
  The versions running here of the apps `version` requires whose code runs inside it, by their names, as `owner`
  finds them: each whose module provides functions (its `exports`, `OneCore.App`), and those such a one requires in
  turn. A requirement that isn't running here runs inside nothing, and an untrusted one runs inside only an untrusted
  app, in its sandbox: its code never loads in this server's VM.
  """
  def required(owner, %Version{} = version),
    do: inside(view(), [owner, @network], version.trusted, Map.keys(version.requires), %{})

  @doc """
  Has everyone this server has looked at looked at again behind the next request for them, and gives who to look
  at now: the network, whoever this server acts for, and whoever's apps have services installed here.
  """
  def refresh do
    ask(:refresh)
    here(Server.key())
  end

  @doc """
  Tells every client watching this server that something changed, so that it asks again (`OneCore.Server.tell/2`).
  It says the UI library's build (`library`), and for each of `owners` whose apps moved, the version each of theirs
  runs at (`apps`): an app's screen loaded against another of either is stale, and its client loads it again. With
  no server started, nobody is told. The versions are looked up apart from whoever says it, which may be what keeps
  them. Where it's an app's call that changed something, it says that app (`app`), so a client asks only what's that
  app's again, or only those of its tools it names (`tools`); left out, it may be anything. Where a deploy moved
  them, it says when each app's deploy began (`deployed`, by the app's name, in milliseconds since the Unix epoch),
  from which a client measures how long its window took to show it. Where it's only one user's data that changed
  (`whose`), only their clients are told.
  """
  def changed(owners \\ [], app \\ nil, deployed \\ nil, tools \\ nil, whose \\ nil) do
    telling(fn ->
      apps =
        Map.new(owners, fn owner ->
          {owner, for({name, version} <- versions([owner]), into: %{}, do: {name, version.code})}
        end)

      params = %{library: OneCore.Entrypoint.library().code, apps: apps}
      params = if app, do: Map.put(params, :app, app), else: params
      params = if deployed, do: Map.put(params, :deployed, deployed), else: params
      params = if tools, do: Map.put(params, :tools, tools), else: params
      Server.tell("changed", params, whose)
      if @network in owners, do: Servers.environment(environment())
    end)
  end

  @doc """
  Tells every client watching this server that its build or status changed, as it starts, as the program keeping it
  running says something new of it (`OneCore.Release.told/1`), and as the network's update moves: what only One Core's
  `builds` answers (`tools`), so a client asks only that again, and the UI library's build (`library`), against which
  it finds its stale pages.
  """
  def built do
    telling(fn ->
      Server.tell("changed", %{library: OneCore.Entrypoint.library().code, apps: %{}, tools: ["builds"]})
    end)
  end

  defp telling(tell) do
    Task.Supervisor.start_child(OneCore.Asks, tell)
    :ok
  end

  @doc """
  Looks in the bucket at what other servers put there for `owner`: the servers on their list, what each acts for
  and the services it runs, and what runs for them, running the latest version of each app, or with `only`,
  of those apps. Its clients are told if an app changed, with when a deploy that moved it began (`deployed`).

  A server looks at someone when it's told to, when it's asked for them and last looked more than five minutes
  ago, and when it comes back (`reconnected/0`). Nothing else has it look, so someone nobody uses costs nothing.
  """
  def reload(owner, only \\ :all, deployed \\ nil) do
    # Told only which apps changed, it's their versions that are new, not the servers. Told nothing of apps, as a
    # server that started or a deploy says, what everyone deployed is as it was: each server read it all again for
    # each of those (25 Nov: a third of a release's reads, 7.7k of 23k on one.thevantonders.com).
    if only == :all do
      if owner == @network, do: Servers.reload()
    else
      Store.forget(Map.keys(only))
      OneCore.Apps.Deploy.forget(Map.keys(only))
    end

    if sync(owner, [], only), do: changed([owner], nil, deployed)
    :ok
  end

  @doc """
  This server can reach the others again, its network's address or its bucket, after it couldn't, so it may have
  missed being told something, and the edge what it is: it says its status again (`OneCore.Servers.report/0`),
  invalidates what it cached of servers, hooks and what everyone deployed, looks at once at who it acts for, and at everyone else it has
  looked at behind the next request for them (`refresh/0`). Saying its status is how the network's update hears
  it's back, and catches it up if it missed a release. The clients watching it are told the network's update again,
  as an app asks this server for its latest build each time it hears it: one that asked while this server couldn't
  answer asks again, where it waited for a release or a restart.
  """
  def reconnected do
    OneCore.Apps.Deploy.forget(:all)
    Store.forget(:all)
    Servers.report()
    Hooks.invalidate()
    Servers.invalidate()
    Enum.each(refresh(), &reload/1)
    if update = OneCore.Release.network(), do: Server.tell("update", update)
  end

  @doc """
  Whether this server runs the calls and jobs of an app that's `trusted` or not: it's one of the network's
  own servers (`OneCore.Servers.network?/1`), which alone hold data and run apps, and an untrusted one runs only behind
  the wall (`walled?/1`). A person's computer runs only the services installed on it (`OneCore.Service`), and passes
  everything else on to a network server, as a server for a person or a group ran their apps before, and calls hopped
  between them (PTC, 2 Dec).
  """
  def runs?(trusted), do: Servers.network?(Server.key()) and (trusted or walled?(Server.key()))

  @doc """
  Whether the machine of the server whose key is `key` has the wall an untrusted app runs behind (`OneCore.Sandbox`):
  the network's app `sandbox` has a service there, which runs by itself on each server whose machine lacks nothing it
  needs, and says what it lacks on each other (`OneCore.Servers.lacking/1`).
  """
  def walled?(key), do: Enum.any?(Servers.installed(key), &match?({@sandbox, _service}, &1))

  @doc """
  Why the untrusted app `name` runs on none of the network's servers: none has the wall (`walled?/1`), and each says
  what its machine lacks.
  """
  def unwalled(name) do
    lacks =
      for key <- Servers.own(),
          {@sandbox, _service, why} <- Servers.lacking(key),
          do: "#{Servers.name(key) || key}: #{why}"

    "#{name} is untrusted, and none of the network's servers has the sandbox it runs behind" <>
      if(lacks == [], do: ".", else: ": " <> Enum.join(lacks, "; ") <> ".")
  end

  @doc "Whether this server loads the code of the apps that run for `owner`: the network's, and those of whoever it acts for."
  def loads?(owner), do: owner == @network or Servers.here?(owner)

  @doc "The keys of the network's servers that run an app that's `trusted` or not (`runs?/1`)."
  def servers(trusted \\ true), do: Enum.filter(Servers.own(), &(trusted or walled?(&1)))

  @doc """
  Who an app deployed for `at`, which keeps each person's data apart (`own` is `:subject`) or not, runs for here, as
  its services do: whoever it was deployed for, and where it keeps each person's apart, whoever this server is for,
  its machine's people.
  """
  def runs_for(at, own), do: [at | if(own == :subject, do: Servers.here(), else: [])]

  @doc """
  The servers that take such a call (`servers/1`): the network's active server where it's ready, and otherwise this
  one, where it's one of them and ready, or else each of them that's ready (`OneCore.Placement`). One that's offline, overloaded, draining or starting takes nothing
  new. What a server knows of who's ready may be stale, and two servers may disagree, but a call passed on runs where
  it lands (`OneCore.Apps.Calls`), so it runs once.
  """
  def takers(trusted) do
    servers = servers(trusted)

    OneCore.Placement.place(servers, standing(servers, Server.key()), Server.key())
  end

  @doc """
  Of `servers`, those placed among where what's placed is at `at` (`OneCore.Placement`): the ready ones, and `at`
  where it's coming back (`kept/3`), of which only the network's active server where it's one of them (`active/2`).
  """
  def standing(servers, at) do
    ready = OneCore.Placement.kept(ready(servers), returning(servers), at)
    OneCore.Placement.active(ready, get_in(Servers.active() || %{}, ["key"]))
  end

  @doc """
  Which of the servers whose keys are `keys` are ready, as the relay says (`OneCore.Servers.ready?/1`): this one while
  it's up (`OneCore.Server.up?/0`) and the relay doesn't say it isn't, which a network with no relay doesn't.
  """
  def ready(keys) do
    me = Server.key()
    Enum.filter(keys, &if(&1 == me, do: Server.up?() and Servers.ready?(me) != false, else: Servers.ready?(&1) == true))
  end

  @doc """
  Which of the servers whose keys are `keys` are away but coming back (`OneCore.Placement.returning?/1`): the relay
  says only that they're stopped, as it says of one whose connection to it dropped, or they're being taken over by
  their next build, which answers by the same key. This one while it's up, as it knows it's running, or while its own
  next build takes over from it.
  """
  def returning(keys) do
    me = Server.key()

    Enum.filter(keys, fn
      ^me -> OneCore.Placement.returning?(OneCore.Release.status()) or (Servers.presence(me)["server_ready_reason"] == "stopped" and Server.up?())
      key -> OneCore.Placement.returning?(Servers.presence(key) || %{})
    end)
  end

  @doc "Whether this server takes such a call (`takers/1`)."
  def first?(trusted), do: Server.key() in takers(trusted)

  # Whose apps a server runs whether or not it's asked for them: the network's, those of whoever it acts for, and
  # the apps whose services it runs, which are deployed for whoever's they are. Its owner installed those on its
  # machine, so they're loaded as it starts, before anything could say whose apps it runs.
  # Each list it reads is read at once, each a trip to the bucket.
  defp here(key) do
    services = Task.async(fn -> for {app, _service} <- Servers.installed(key), do: Store.whose(app) end)
    Enum.uniq([@network | Servers.acts_for(key)] ++ Task.await(services, :infinity))
  end

  @doc """
  What `fetch` gives for `key`, kept until the apps running here change, as what's worked out from them is, such as
  `OneCore.Search`'s index of their tools.
  """
  def cached(key, fetch), do: OneCore.Cache.fetch(__MODULE__, key, fn -> {:commit, fetch.()} end)

  @doc """
  Says what's deployed for `owner` changed, and returns once a sync that read it after that has finished: whether
  anything that runs here changed. A sync reads what runs for them (`OneCore.Apps.Visible.running/2`), and runs
  each app's latest version, or with `only`, only those apps', each by its artifact with its latest version where
  whoever said so knew it (its `generation`, `code` and whether it's `trusted`), as a deploy does, or `nil`. `loaded` are
  versions already loaded here, each as `OneCore.Apps.Store.newer/3` gives one, held by the caller. An app whose latest version took over has its processes follow it, and its services installed here
  that weren't running start.

  Each owner's apps are in one state, `app_sync`, with one sync in flight, as a Kubernetes controller's work
  queue has one per key: compiling takes seconds, and a sync that read what was deployed before another's would
  otherwise land after it, and run what was deployed before.

      synced ─deploys changed─► syncing ─done─► synced
      syncing ─deploys changed─► out_of_sync ─done─► syncing   (reads what's deployed again)
  """
  def sync(owner, loaded \\ [], only \\ :all) do
    case ask({:sync, owner, loaded, only}) do
      {:crashed, why} -> exit(why)
      any -> any
    end
  end

  @doc "Whether this server's apps are `synced`, or `syncing` for anyone, as `sync/2` says."
  def synced, do: if(ask(:syncing) == [], do: "synced", else: "syncing")

  # One sync: what runs for `owner` is read, the versions newer than what's here are loaded, and they take over.
  defp sync_once(owner, loaded, only) do
    visible = Visible.running(owner)
    known = for {artifact, _generation, _loaded} <- loaded, do: artifact
    runs = loads?(owner)
    {latest, here} = ask({:latest, runs})
    looked = Enum.uniq(Map.values(visible)) -- (known ++ here)

    {looked, told} =
      if only == :all,
        do: {looked, %{}},
        else: {Enum.filter(looked, &is_map_key(only, &1)), Map.reject(only, &is_nil(elem(&1, 1)))}

    newer = Store.newer(looked, latest, runs, told)
    held = for {_artifact, _generation, {:ok, version}} <- newer, do: version
    {changed, waiting, any} = took(owner, runs, visible, loaded ++ newer, Map.keys(latest) ++ here, held)

    # An app whose latest version took over has its processes follow it, and its services installed here start.
    for artifact <- changed do
      for process <- __MODULE__.Process.all(artifact), process not in waiting, do: __MODULE__.Process.follow(process)
      Services.start(artifact)
    end

    any
  end

  # What a look at `owner` loaded, `loaded`, takes over for them, as `visible` says, and `held`, what the caller held of
  # it, is let go of. Gives the apps that changed, the processes waiting for a sync, and whether anything that runs here
  # changed.
  defp took(owner, runs, visible, loaded, here, held) do
    {changed, any} = ask({:looked, owner, runs, visible, loaded, here})
    # A process waiting for a sync, as one whose own code brought the newer version in does, can't follow until it ends.
    waiting = ask(:waiting)
    LoadedVersion.release(held)

    for {artifact, _generation, {:ok, version}} <- loaded, artifact in changed do
      # Each says an app's version that runs here: a record, so when and where an app started is kept (`OneCore.Otlp`).
      {runs, text} =
        case Version.runs(version) do
          :here -> {"here", "runs here"}
          :sandbox -> {"sandbox", "runs here, in a sandbox"}
          :elsewhere -> {"elsewhere", "is listed here, and runs on the network's servers"}
        end

      Logger.info("#{artifact}: build #{version.code} #{text}",
        record?: true,
        attributes: %{
          "event.name" => "one.app.started",
          "one.app" => Path.basename(artifact),
          "one.build" => version.code,
          "one.runs" => runs
        }
      )
    end

    if any do
      # What the apps answer may have changed with them. Whose a device is is the edge's (`Hooks.whose/1`), which no
      # app changes: asked again after every deploy, it held each client's next requests 320-490 ms (4 Dec).
      Hooks.invalidate(Hooks.cached() -- ["device"])
      OneCore.Cache.invalidate(__MODULE__)
      Skills.invalidate()
      Jobs.reload()
    end

    {changed, waiting, any}
  end

  # A call holds the latest version of its app and of each app whose code runs inside it, however far that goes. A
  # app this server doesn't run is looked for first.
  defp begin(owners, name) do
    with {:absent, _missing} <- hold(owners, name),
         _ = synced(Enum.uniq(owners ++ [@network])),
         {:absent, _missing} <- hold(owners, name),
         do: {:error, "There's no app named #{name}"}
  end

  # The caller holds them until it lets go of them or ends.
  defp hold(owners, name) do
    pick = fn view ->
      looked(view, owners)

      with {at, artifact} <- found(view, owners, name),
           %Version{} = version <- view.running[artifact] || {:absent, name} do
        versions = inside(view, [at, @network], version.trusted, Map.keys(version.requires), %{name => version})
        {:ok, Map.values(versions), {at, versions}}
      end
    end

    with {:ok, {at, versions}} <- View.held(&view/0, pick, &LoadedVersion.hold(&1, self())) do
      case unloaded(at, Map.values(versions)) do
        [] ->
          {:ok, at, versions}

        unloaded ->
          LoadedVersion.release(Map.values(versions))
          load(at, unloaded)
          hold(owners, name)
      end
    end
  end

  # The versions of `versions`, apps deployed for `owner`, that run here but are only described yet: a server starts
  # with each of its apps described, and answers once it is, rather than once each is loaded (the Cloudflare fallback,
  # 3 Dec: 4.5 to 6 s). The first call that needs one loads it (`load/2`), and the rest load behind the start, all at
  # once, as a sync loads what's newer than what's here (`handle_continue/2`).
  defp unloaded(owner, versions) do
    view = view()
    for %Version{} = version <- versions, runs(version) == :elsewhere, not is_map_key(view.latest, version.artifact), loads?(owner), do: version
  end

  # Loads `versions`, `at_once` at a time, each at the caller's priority, and has them take over for `owner` at once, as
  # a sync does.
  defp load(owner, versions, at_once \\ :infinity) do
    view = view()
    caller = self()
    {:priority, priority} = Process.info(caller, :priority)

    loaded =
      versions
      |> Task.async_stream(
        fn %Version{artifact: artifact, code: code} ->
          Process.flag(:priority, priority)
          loaded = Store.loaded(artifact, code)
          with {:ok, held} <- loaded, do: :ok = LoadedVersion.hold([held], caller)
          {artifact, view.described[artifact] || 0, loaded}
        end,
        max_concurrency: if(at_once == :infinity, do: max(length(versions), 1), else: at_once),
        timeout: :infinity
      )
      |> Enum.map(fn {:ok, loaded} -> loaded end)

    held = for {_artifact, _generation, {:ok, version}} <- loaded, do: version
    {changed, _waiting, _any} = took(owner, true, view.visible[owner] || %{}, loaded, [], held)
    # Its services installed here start behind the call: what loads it may be one of them starting, or Services itself.
    # Nothing of an app runs on its description, so no process of it has a version to follow from.
    for artifact <- changed, do: Task.start(fn -> Services.start(artifact) end)
    :ok
  end

  # What a call hasn't loaded of what the server started with only described, for each of `owners`, loads behind them,
  # at low priority, as many at a time as there are schedulers: all at once, each would be loading as the first call
  # came, which then waited for every one of them (4.6 s on 1 CPU, where it took 0.2 s alone, 4 Dec).
  defp load_rest(owners) do
    Process.flag(:priority, :low)

    for owner <- owners, visible = view().visible[owner] do
      versions = for {_name, artifact} <- visible, version = view().running[artifact], do: version
      with [_ | _] = unloaded <- unloaded(owner, versions), do: load(owner, unloaded, System.schedulers_online())
    end
  end

  # A call that waits for this server to look at whose apps it runs does under a span of its own, as the look reads the
  # bucket in another process: a server that rarely sees someone (the Cloudflare fallback, 3 Dec), or one that just
  # started, spent 1.4 to 2 s of a call here with nothing to say so.
  defp synced(owners) do
    Tracer.with_span "apps sync", %{attributes: %{"one.for" => Enum.join(owners, " ")}} do
      Enum.each(owners, &sync/1)
    end
  end

  @doc "Returns once this server has started the apps it runs whether or not it's asked for them."
  def started, do: ask(:started)

  # Everything asked of this waits while it starts the apps, so the server can be reached meanwhile: what's asked
  # of it is answered once they're there.
  defp ask(message), do: GenServer.call(__MODULE__, message, :infinity)

  # What's read of this without asking it (`OneCore.Apps.View`): there once this has started the apps, and what's read
  # before then waits for it. When this last looked at each owner is in its table, which a request reads to have it
  # look again (`behind/2`).
  defp view do
    with nil <- View.get() do
      started()
      View.get()
    end
  end

  # The view is put where it's read, and then what this no longer runs is let go of, and what it `held` (`View.put/2`).
  # The state keeps the view as it's put, so the next is compared with it without copying. Each owner's versions are
  # deployed for them (`OneCore.Apps.LoadedVersion.visible/1`), which lets go of what they no longer run.
  defp published(state, held) do
    view =
      View.put(Map.take(state, [:visible, :running, :latest, :described]), fn ->
        LoadedVersion.visible(
          for {at, visible} <- state.visible,
              into: %{},
              do: {at, for({_name, artifact} <- visible, %Version{} = version <- [state.running[artifact]], do: version)}
        )

        LoadedVersion.release(held)
      end)

    Map.merge(state, view)
  end

  # A server starts with the latest version of every app it runs whether or not it's asked for them. `visible` is
  # what's deployed for each owner it has looked at, and `looked` when it last did; `running` and `latest` are by
  # app. `syncs` is each owner whose apps aren't synced (`sync/2`): the sync in flight, by its task's reference,
  # who waits for it and what they loaded, and with `next` who waits for the one after and what they loaded, while
  # it's out of sync. What they loaded is held by this until the sync that takes it has, however they end meanwhile.
  @impl true
  def init(nil) do
    Hooks.keep()
    # What this server is changing, and the network's update, are told to the clients watching (`built/0`).
    Registry.register(OneCore.Waiting, :status, nil)
    Registry.register(OneCore.Waiting, :network, nil)
    Registry.register(OneCore.Waiting, :listed, nil)

    # Restarted, what's read waits for the apps to start again (`view/0`).
    View.forget()
    :ets.new(__MODULE__, [:named_table, read_concurrency: true])

    {:ok, %{visible: %{}, running: %{}, latest: %{}, described: %{}, syncs: %{}, listed: false}, {:continue, :start}}
  end

  @impl true
  def handle_continue(:start, state) do
    {:ok, key} = Iroh.key(Server.key_file())

    # What couldn't be read or started is left out and said in the log, as when the bucket didn't give or refused it:
    # someone's apps, or everyone's, if it couldn't say whose apps run here. A bucket that didn't answer has
    # this server look again once it does (`OneCore.Bucket`). What's loaded already is adopted, not loaded again.
    {here, state, held} =
      OneCore.Start.step("start apps", fn -> started(key, state) end)

    state = published(state, held)

    # Whoever else something loaded here is deployed for, this looked at before it restarted: they're looked at
    # again beside this, as reading what's deployed for them may call an app, and what's theirs is adopted.
    # Whoever it runs apps for is looked at again too, for what's shared with them, which the apps that say who may see
    # what, starting here, couldn't say (`Visible.running/2`).
    Task.start(fn ->
      load_rest(here)
      for owner <- Enum.uniq(LoadedVersion.owners() ++ here), do: sync(owner)
    end)
    # The tunnel looks again at whether it's on the network's list, which may have changed as the apps started.
    OneCore.Tunnel.synced()
    {:noreply, %{state | listed: OneCore.Start.step("start apps listed", fn -> Servers.network?(key) end)}}
  end

  defp started(key, state) do
    try do
      # Every app's latest version is read from one list (`OneCore.Apps.Listings`), beside whose apps run here.
      listed =
        Task.async(fn ->
          try do
            {:ok, OneCore.Start.step("start apps latest", &Listings.latest/0)}
          rescue
            unanswered -> {:error, unanswered}
          end
        end)

      here = OneCore.Start.step("start apps here", fn -> here(key) end)
      listed = with {:error, unanswered} <- Task.await(listed, :infinity), do: raise(unanswered), else: ({:ok, listed} -> listed)

      # What's deployed for each is worked out from the same list (`OneCore.Apps.Deploy.apps/0`), where reading
      # everyone's apps again held the personal network's fallback 2.7 s (3 Dec).
      deployed = for {artifact, about} <- listed, do: %{app: artifact, from: about["from"]}

      reads =
        OneCore.Start.step("start apps deployed", fn ->
          for owner <- here do
            try do
              {owner, {:ok, :timer.tc(fn -> Visible.running(owner, false, deployed) end, :millisecond)}}
            rescue
              unanswered -> {owner, {:error, unanswered}}
            end
          end
        end)

      looking =
        Enum.uniq(for {_owner, {:ok, {_ms, visible}}} <- reads, artifact <- Map.values(visible), do: artifact)

      # Each is described, which is a read of what it says of itself, and loaded once a call needs it or behind this.
      {loading, newer} =
        :timer.tc(fn -> OneCore.Start.step("start apps described", fn -> Store.newer(looking, %{}, false, listed) end) end, :millisecond)

      {state, waiting} =
        for {owner, read} <- reads, reduce: {state, []} do
          {state, waiting} ->
            with {:ok, {read, visible}} <- read do
              try do
                mine =
                  for {artifact, _generation, _loaded} = version <- newer, artifact in Map.values(visible), do: version

                {state, _changed, _any, more} = took_over(state, owner, false, visible, mine)

                Logger.info(
                  "#{owner}'s #{map_size(visible)} apps started here: what's deployed read in #{read} ms, the apps described in #{loading} ms"
                )

                {state, waiting ++ more}
              rescue
                unanswered -> {unstarted(state, owner, unanswered), waiting}
              end
            else
              {:error, unanswered} -> {unstarted(state, owner, unanswered), waiting}
            end
        end

      {here, state, waiting ++ for({_artifact, _generation, {:ok, version}} <- newer, do: version)}
    rescue
      unanswered -> {[], unstarted(state, "everyone", unanswered), []}
    end
  end

  defp unstarted(state, whose, unanswered) do
    Logger.error("#{whose}'s apps aren't started here: #{Exception.message(unanswered)}")
    state
  end

  @impl true
  def handle_call(:started, _from, state), do: {:reply, :ok, state}

  def handle_call({:sync, owner, loaded, only}, from, state) do
    LoadedVersion.hold(handed(loaded), self())

    case state.syncs do
      %{^owner => %{next: {waiting, more, was}} = sync} ->
        {:noreply, put_in(state.syncs[owner], %{sync | next: {[from | waiting], more ++ loaded, wider(was, only)}})}

      %{^owner => sync} ->
        {:noreply, put_in(state.syncs[owner], %{sync | next: {[from], loaded, only}})}

      _ ->
        {:noreply, syncing(state, owner, [from], loaded, only)}
    end
  end

  def handle_call(:refresh, _from, state), do: {:reply, :ets.delete_all_objects(__MODULE__), state}
  def handle_call(:syncing, _from, state), do: {:reply, Map.keys(state.syncs), state}

  def handle_call(:waiting, _from, state) do
    waiting =
      for {_owner, sync} <- state.syncs, {pid, _tag} <- sync.waiting ++ elem(sync.next || {[], [], []}, 0), do: pid

    {:reply, waiting, state}
  end

  # An app the sync took to be here already, `here`, that another owner's sync dropped meanwhile, isn't running:
  # the owner is out of sync, and the next sync reads it.
  def handle_call({:looked, owner, loads, visible, loaded, here}, _from, state) do
    {state, changed, any, waiting} = took_over(state, owner, loads, visible, loaded)

    gone =
      for artifact <- Map.values(visible), artifact in here, not is_map_key(state.running, artifact), do: artifact

    state =
      if gone != [] and state.syncs[owner].next == nil, do: put_in(state.syncs[owner].next, {[], [], :all}), else: state

    {:reply, {changed, any}, published(state, waiting)}
  end

  # What a look at someone compares the bucket with: for someone whose apps run here, the versions loaded, and those
  # described as the server started, which load behind it (`load_rest/1`) or as a call needs them, so a look at them
  # meanwhile doesn't load them all at once ahead of that call; and otherwise the ones described, leaving out the apps
  # loaded here for someone else, which serve them too.
  def handle_call({:latest, true}, _from, state), do: {:reply, {Map.merge(state.described, state.latest), []}, state}
  # An untrusted app runs here for anyone, so it's compared as one described is.
  def handle_call({:latest, false}, _from, state) do
    {untrusted, loaded} =
      Map.split_with(state.latest, fn {artifact, _} -> runs(state.running[artifact]) == :sandbox end)

    {:reply, {Map.merge(state.described, untrusted), Map.keys(loaded)}, state}
  end

  @impl true
  def handle_cast({:behind, owners}, state) do
    behind(state.visible, owners)
    {:noreply, state}
  end

  @impl true
  def handle_info(changed, state) when changed in [:status, :network] do
    built()
    {:noreply, state}
  end

  # A server added to the network's list starts the network's apps as it hears so, and then tells the network's tunnel
  # it takes calls (`OneCore.Tunnel.synced/0`), as a call sent to it meanwhile waited for them (PTC, 2 Dec: 10.7 s,
  # and a hook timed out).
  def handle_info(:listed, state) do
    listed = Servers.network?(Server.key())

    if listed and not state.listed do
      Task.start(fn ->
        try do
          sync(@network)
        after
          OneCore.Tunnel.synced()
        end
      end)
    end

    {:noreply, %{state | listed: listed}}
  end

  def handle_info({ref, any}, state) when is_reference(ref) do
    Process.demonitor(ref, [:flush])
    if sync?(state, ref), do: {:noreply, done(state, ref, any)}, else: {:noreply, state}
  end

  def handle_info({:DOWN, ref, :process, _, why}, state) do
    if sync?(state, ref), do: {:noreply, done(state, ref, {:crashed, why})}, else: {:noreply, state}
  end

  defp handed(loaded), do: for({_artifact, _generation, {:ok, version}} <- loaded, do: version)

  defp sync?(state, ref), do: Enum.any?(state.syncs, fn {_owner, sync} -> sync.ref == ref end)

  # A sync runs beside this, which it asks what it needs, so whatever's asked meanwhile is answered.
  defp syncing(state, owner, waiting, loaded, only) do
    task = Task.Supervisor.async_nolink(OneCore.Asks, fn -> sync_once(owner, loaded, only) end)
    put_in(state.syncs[owner], %{ref: task.ref, waiting: waiting, loaded: loaded, next: nil})
  end

  # A sync ended: whoever waited for it is told what it gave, and an owner out of sync syncs again.
  defp done(state, ref, outcome) do
    {owner, sync} = Enum.find(state.syncs, fn {_owner, sync} -> sync.ref == ref end)
    for from <- sync.waiting, do: GenServer.reply(from, outcome)
    LoadedVersion.release(handed(sync.loaded))

    case sync.next do
      nil -> %{state | syncs: Map.delete(state.syncs, owner)}
      {waiting, loaded, only} -> syncing(state, owner, waiting, loaded, only)
    end
  end

  # What two syncs waiting as one look at: every app, if either does.
  defp wider(:all, _only), do: :all
  defp wider(_only, :all), do: :all
  defp wider(was, only), do: Map.merge(was, only, fn _artifact, was, told -> told || was end)

  # Whoever a request is for, and the network, whose apps it may run, are looked at behind it if this server last
  # looked at them more than five minutes ago, once however many requests come meanwhile. One it has never looked at
  # is looked at before the request instead.
  # A request asks this only where one is stale (`running/2`), and this, which alone writes when it looked, looks again.
  defp behind(visible, owners) do
    now = System.monotonic_time(:millisecond)

    for owner <- stale(visible, owners, now) do
      :ets.insert(__MODULE__, {owner, now})
      Task.start(fn -> reload(owner) end)
    end
  end

  # Has this look again at whoever of `owners` it looked at long enough ago (`behind/2`), without waiting for it.
  defp looked(view, owners) do
    if stale(view.visible, owners, System.monotonic_time(:millisecond)) != [],
      do: GenServer.cast(__MODULE__, {:behind, owners})
  end

  defp stale(visible, owners, now) do
    for owner <- Enum.uniq(owners ++ [@network]),
        is_map_key(visible, owner),
        (case :ets.lookup(__MODULE__, owner) do
           [{_owner, looked}] -> looked <= now - @looks_after
           [] -> true
         end),
        do: owner
  end

  # What's deployed for `owner` is `visible` now, and each version in `loaded` takes over from its app's if it's
  # newer: deploys that finish out of order still leave the one of the latest generation, as the bucket has it. Where
  # this server `loads` the owner's apps, a version described takes over too: it's one that waits here for this
  # server's update (`OneCore.Apps.Store.loaded/2`), and one that loads nowhere leaves none, as a stale copy never runs
  # in place of the latest. An app that's deployed for nobody this server has looked at no longer runs here, once
  # what's read is published (`published/2`). Gives the apps whose version changed, whether anything did, and the
  # versions described that began to wait, held by this.
  defp took_over(state, owner, loads, visible, loaded) do
    {state, changed} =
      Enum.reduce(loaded, {state, []}, fn {artifact, generation, loaded}, {state, changed} ->
        version = with {:ok, version} <- loaded, do: version
        # A version described for an owner whose apps run elsewhere is kept apart from the ones loaded, which it never
        # takes over from. An untrusted one runs here as one loaded does.
        generations =
          if runs(version) == :elsewhere and not loads, do: :described, else: :latest

        cond do
          generations == :described and is_map_key(state.latest, artifact) ->
            {state, changed}

          generation <= Map.get(Map.fetch!(state, generations), artifact, 0) ->
            {state, changed}

          # A listing written again for the same build, as a prune does, changes nothing that runs.
          match?(%Version{under: under} when under == version.under, state.running[artifact]) ->
            {Map.update!(state, generations, &Map.put(&1, artifact, generation)), changed}

          version == :error ->
            {%{state | latest: Map.put(state.latest, artifact, generation), running: Map.delete(state.running, artifact)},
             [artifact | changed]}

          true ->
            state = Map.update!(state, generations, &Map.put(&1, artifact, generation))
            state = if generations == :latest, do: %{state | described: Map.delete(state.described, artifact)}, else: state
            {put_in(state.running[artifact], version), [artifact | changed]}
        end
      end)

    any = changed != [] or state.visible[owner] != visible
    state = %{state | visible: Map.put(state.visible, owner, visible)}
    {state, waiting} = waiting(state, [])
    changed = Enum.uniq(changed ++ Enum.map(waiting, & &1.artifact))
    any = any or waiting != []
    :ets.insert(__MODULE__, {owner, System.monotonic_time(:millisecond)})

    artifacts =
      for {_owner, visible} <- state.visible, {_name, artifact} <- visible, into: MapSet.new(), do: artifact

    {running, dropped} = Map.split_with(state.running, fn {artifact, _version} -> artifact in artifacts end)

    state = %{
      state
      | running: running,
        latest: Map.filter(state.latest, fn {artifact, _generation} -> artifact in artifacts end),
        described: Map.filter(state.described, fn {artifact, _generation} -> artifact in artifacts end)
    }

    changed = Enum.uniq(changed ++ Map.keys(dropped))

    # Which of each owner's apps hooks into what, and the hooks they offer, are kept for every call to find
    # without asking.
    for {at, visible} <- state.visible,
        at == owner or Enum.any?(visible, fn {_name, artifact} -> artifact in changed end) do
      hooking =
        for {name, artifact} <- Enum.sort(visible),
            %Version{hooks: hooks} <- [running[artifact]],
            hook <- hooks,
            reduce: %{} do
          hooking -> Map.update(hooking, hook, [name], &(&1 ++ [name]))
        end

      offered =
        for {name, artifact} <- visible,
            %Version{offers: offers} <- [running[artifact]],
            %{name: hook, kind: kind} = offer <- offers,
            into: %{},
            do: {"#{name}.#{hook}", {kind, Map.get(offer, :untrusted, false)}}

      :ets.insert(Hooks, {at, hooking, offered})
    end

    # What's deployed for them holds what began to wait now, once it's published (`published/2`).
    {state, changed, any, waiting}
  end

  # Each app whose code runs here and runs the code of an app that waits here (`waits?/3`) waits too, as it's
  # described: it would run without it. Gives the state, and the versions described that began to wait, held by this.
  # One waits until its app's next version, or this server's next start, which an update is.
  defp waiting(state, waited) do
    waits =
      for {at, visible} <- state.visible,
          {_name, artifact} <- visible,
          %Version{} = version <- [state.running[artifact]],
          runs(version) == :here,
          Enum.any?(Map.keys(version.requires), &waits?(state, at, &1)),
          uniq: true,
          do: version

    case waits do
      [] ->
        {state, waited}

      waits ->
        described = for version <- waits, do: described(version)
        state = Enum.reduce(described, state, &put_in(&2.running[&1.artifact], &1))
        waiting(state, waited ++ described)
    end
  end

  # Whether the app `name`, as whoever it's deployed for, `at`, finds it, waits here: its code runs inside the apps
  # that require it, and it's only described, as one whose version this server loads but can't run.
  defp waits?(state, at, name) do
    with {_at, artifact} <- found(state, [at, @network], name),
         %Version{exports: [_ | _]} = version <- state.running[artifact] do
      runs(version) == :elsewhere and is_map_key(state.latest, artifact)
    else
      _ -> false
    end
  end

  # A version loaded here as it describes itself, held by this: it runs where it's loaded.
  defp described(%Version{under: under, artifact: artifact, code: code} = version) do
    Logger.info("#{artifact} waits here for this server's update, as an app whose code runs inside it does")
    described = %{version | under: {:described, artifact, code}, app: nil}
    :ok = LoadedVersion.described(described, LoadedVersion.kept(under))
    described
  end

  # A version that runs here, or `nil` for one only described.
  defp loaded(version), do: if(runs(version) == :elsewhere, do: nil, else: version)

  # Where a version runs (`OneCore.Apps.Version.runs/1`), or `nil` for none.
  defp runs(%Version{} = version), do: Version.runs(version)
  defp runs(_none), do: nil

  # The apps that run for `owners`, by name, their own found before the network's, or `:unknown` where this hasn't
  # looked at one of them. One looked at long enough ago is looked at again behind it.
  defp running(view, owners) do
    looked(view, owners)

    if Enum.all?(owners, &is_map_key(view.visible, &1)) do
      visible = Enum.reduce(Enum.reverse(owners), %{}, &Map.merge(&2, view.visible[&1]))
      for {name, artifact} <- visible, version = view.running[artifact], into: %{}, do: {name, version}
    else
      :unknown
    end
  end

  # Who the app `name` was deployed for and the app, as the first of `owners` that has one by that name finds
  # it. One of them this server hasn't looked at yet is looked at first.
  defp found(_state, [], name), do: {:absent, name}

  defp found(state, [owner | owners], name) do
    case state.visible do
      %{^owner => %{^name => artifact}} -> {owner, artifact}
      %{^owner => _added} -> found(state, owners, name)
      _ -> {:absent, name}
    end
  end

  # `found` with the versions of the apps `names` whose code runs inside whatever requires them, by their names as
  # `owners` find them, and of those they require in turn: the ones running here whose modules provide functions, and
  # only trusted ones inside a `trusted` app, whose call runs in this server's VM.
  defp inside(_state, _owners, _trusted, [], found), do: found

  defp inside(state, owners, trusted, [name | names], found) when is_map_key(found, name),
    do: inside(state, owners, trusted, names, found)

  defp inside(state, owners, trusted, [name | names], found) do
    with {_at, artifact} <- found(state, owners, name),
         %{^artifact => %Version{exports: [_ | _]} = version} when version.trusted or not trusted <- state.running do
      inside(state, owners, trusted, Map.keys(version.requires) ++ names, Map.put(found, name, version))
    else
      _ -> inside(state, owners, trusted, names, found)
    end
  end
end
