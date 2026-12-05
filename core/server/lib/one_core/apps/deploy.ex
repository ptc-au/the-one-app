defmodule OneCore.Apps.Deploy do
  @moduledoc """
  Deploying an app: a new one, or a new version of one. The builds of its NIFs and programs it lacks are downloaded
  (`OneCore.Apps.Precompiled`), its container images built (`OneCore.Container.Image`), its app, if it has one, is built (`OneCore.Entrypoint`),
  its Elixir is compiled and loaded (`OneCore.Apps.Version`), and it's kept in the bucket
  (`OneCore.Apps.Store`) and runs at once.
  """
  require Logger
  require OpenTelemetry.Tracer, as: Tracer
  alias OneCore.Call.State
  alias OneCore.{Entrypoint, Bucket, Builds, Sandbox, Server, Servers}
  alias OneCore.Apps
  alias OneCore.Apps.{Calls, LoadedVersion, Precompiled, Requires, Store, Version}
  alias OneCore.Apps.Version.Compile

  @network "network"
  @looks_after :timer.minutes(5)
  @outputs "Each tool gives its outputs beside its inputs: a JSON Schema of the object it answers, which the skill " <>
             "building-apps says how to write."
  # What an app is for, as its skill's `metadata` says (`OneCore.App`): one of these.
  @categories [
    "Connectors",
    "Privacy & Security",
    "Data",
    "AI",
    "Agent tools",
    "Devices",
    "Developer tools",
    "Utilities",
    "Admin"
  ]

  @doc "What an app may say it's for, its `category`, in the order a listing shows them."
  def categories, do: @categories

  @doc """
  Deploys an app for `owner` from its files by their paths: the app that `name` is for them is updated, for
  everyone it runs for, and if there's none it's a new app of theirs, which runs for whoever can see it
  (`OneCore.Apps.Visible`). Its app, if it has one, is
  built first (`OneCore.Entrypoint`). `from` is the git repo and commit its files came from, as
  `OneCore.Apps.Store.keep/8` takes it, and `trusted` whether it's trusted, where an untrusted app runs in a sandbox
  (`OneCore.Sandbox`), each as the build before had it if `:stored`. Gives its build's commit and the compiler's
  warnings.

  It's committed when its listing is written, as a git ref is: one that fails or stops before changes nothing anyone
  reads, and what it wrote is swept by `OneCore.Apps.Store.prune/1`. Everything after is derived from the listing by
  whoever looks (`OneCore.Apps.sync/2`, `deployed/0`), so one that stops after is deployed all the same.
  """
  def deploy(owner, name, files, from \\ :stored, trusted \\ :stored) do
    began = System.os_time(:millisecond)
    artifact = target(owner, name, from)
    trusted = if trusted == :stored, do: Store.trusted?(artifact), else: trusted != false
    from = if from == :stored, do: Store.about(artifact)["from"], else: from
    # What it commits against, read before it writes anything (`OneCore.Apps.Store.keep/8`), and so its build's name.
    was = Store.latest(artifact)
    code = Store.code(from, files, was)

    stage = &State.stage(State.id(), &1)

    with :ok <- check(name, files),
         # An untrusted app runs no NIF or program of its own, so nothing is downloaded for one.
         {:ok, files} <- step("precompiled", fn -> if(trusted, do: Precompiled.fill(files), else: {:ok, files}) end),
         # Its container images, as a NIF is, only for a trusted app.
         {:ok, files} <- step("images", fn -> if(trusted, do: OneCore.Container.Image.fill(files), else: {:ok, files}) end),
         _ = stage.("Building its app"),
         {:ok, built} <- step("build", fn -> built(name, files, trusted) end),
         _ = stage.(if(trusted, do: "Compiling its code", else: "Compiling its code in its sandbox")),
         {:ok, version, warnings} <- step("compile", fn -> loaded(artifact, code, built, trusted) end) do
      # The deploy holds the version it loaded until it ends, however it ends: whoever it runs for holds it after.
      try do
        with {:ok, styling} <- step("lint", fn -> Entrypoint.lint(files, version, trusted) end),
             :ok <- if(why = Version.waiting(name, version), do: {:error, why}, else: :ok),
             :ok <- described(name, version),
             :ok <- routed(name, version, files),
             :ok <- fits_deploy(owner, name, version),
             {:ok, warnings} <- if(trusted, do: {:ok, warnings}, else: Sandbox.check(owner, version, built)),
             _ = stage.("Keeping it in the bucket"),
             # Its build and what it describes are written first, and none is read until its listing names them.
             {:ok, commit} <- step("keep", fn -> Store.keep(artifact, name, version, built, files, from, trusted, was) end),
             listed = %{"generation" => Store.generation(code), "code" => code, "trusted" => trusted},
             :ok <- committed(owner, name, listed, version, began) do
          warnings = Enum.join(Enum.reject([warnings, styling | untasked(name, version, built)], &(&1 == "")), "\n")
          {:ok, commit, warnings}
        end
      after
        LoadedVersion.release([version])
      end
    end
  end

  @doc """
  Whose an app deployed from `repo` (`repo/1` of where it's from) is: the repo's owner, where it's one of this
  network's Git Repos, whoever deploys it; or `subject`, who it's deployed for, where it's `nil`, a repo elsewhere, as
  GitHub's, or another network's.
  """
  def owner(subject, nil), do: subject
  def owner(_subject, repo), do: OneCore.User.owner(repo)

  @doc """
  The artifact of the git repo `from` names, where it's one of this network's Git Repos
  (`one::users/alice/made/git-repos/notes`, by whichever program's name), as `users/alice/made/git-repos/notes`;
  `nil` for a repo elsewhere, as GitHub's, or another network's.
  """
  def repo(%{"source" => source}) when is_binary(source) do
    with [_, repo] <- Regex.run(~r{^[a-z][a-z0-9+.-]*::((?:users/[^/]+|groups/[^/]+|network)/made/git-repos/[^/]+)$}, source),
         {:ok, _, _} <- Bucket.read(repo <> "/repo.json") do
      repo
    else
      _ -> nil
    end
  end

  def repo(_from), do: nil

  @doc """
  Whether an app of `whose` (a user, a group or the network) deployed from `repo` (`repo/1` of the git repo it's from) runs trusted, on a server
  with its full access: trust is by source, as a person trusts what comes from their own network. An app of a repo of
  this network is trusted, and so is one an owner added from elsewhere (GitHub, another network) for the network or a
  group, which only an owner may do. Any other, someone's own from outside, runs walled (`OneCore.Sandbox`).
  """
  def trusted?(whose, repo), do: repo != nil or whose == "network" or String.starts_with?(whose, "groups/")


  # The app a deploy for `owner` makes a version of: the one `name` is for them, or a new one of theirs. An app is its
  # repo and its folder there (`Store.identity/2`), so a deploy of one that's another owner's app already, as broad
  # as this owner or broader, is that app's next version, not a second copy.
  def target(owner, name, from), do: same(owner, name, from) || Apps.app(owner, name) || "#{owner}/apps/#{name}"

  # The broadest app deployed from the same repo and folder, by the same name, that isn't narrower than `owner`.
  defp same(owner, name, %{} = from) do
    identity = Store.identity(from, name)

    deployed()
    |> Enum.filter(&(identity != nil and &1.identity == identity and Path.basename(&1.app) == name))
    |> Enum.reject(&broader?(owner, Store.whose(&1.app)))
    |> Enum.max_by(&breadth(Store.whose(&1.app)), fn -> nil end)
    |> then(&(&1 && &1.app))
  end

  defp same(_owner, _name, _from), do: nil

  # Whether `owner` is broader than `whose`: the network than a group or a user, and a group than a user.
  defp broader?(owner, whose), do: breadth(owner) > breadth(whose)
  defp breadth(@network), do: 2
  defp breadth("groups/" <> _), do: 1
  defp breadth(_user), do: 0

  # After its listing: the servers of whoever it runs for take it, this one at once, with the version the deploy loaded.
  # The deploy answers once this one runs it, as the others load it: one restarting onto a new build answers nothing
  # until it's up, and held every deploy that long (133 s while a network updated). What this server keeps of everyone's
  # deployed apps (`forget/1`, two reads of the bucket, 150 ms) is read again while it takes the version over, and
  # before its clients, who list apps from it, are told.
  defp committed(owner, name, %{"generation" => generation} = latest, %Version{artifact: artifact} = version, began) do
    trace = OpenTelemetry.Ctx.get_current()
    forgotten =
      Task.async(fn ->
        OpenTelemetry.Ctx.attach(trace)
        step("forget", fn -> forget([artifact]) end)
      end)
    whose = Store.whose(artifact)
    # The other servers load it while this one takes it over.
    owners = Enum.uniq([owner, whose | Apps.running_for(artifact)])
    Server.notify_servers(owners, "reload", %{apps: [artifact], versions: %{artifact => latest}, deployed: %{name => began}})
    step("sync", fn -> Apps.sync(whose, [{artifact, generation, {:ok, version}}], %{artifact => nil}) end)
    Task.await(forgotten, :infinity)
    # This server's clients are told it moved, and when its deploy began, as the others tell theirs.
    Apps.changed(owners, nil, %{name => began})
    :ok
  end

  # A step of a deploy, as a span of the call's trace, so its trace says where a deploy's time goes.
  defp step(name, run) do
    Tracer.with_span "deploy #{name}" do
      run.()
    end
  end

  # A tool that says what it's doing (`OneCore.Call.stage/2`) or asks a person (`OneCore.Call.ask/2`) is one that
  # should be an MCP task: one that isn't says neither to anyone, and can't ask. Each such tool is warned of, by
  # what its call/3 clause runs and the app's own functions that runs, which is what reading its code shows.
  defp untasked(name, version, files) do
    quoted =
      for {path, text} <- files,
          String.starts_with?(path, "server/") and Path.extname(path) == ".ex" and is_binary(text),
          {:ok, quoted} <- [Code.string_to_quoted(text)],
          do: quoted

    {functions, tools} = Enum.reduce(quoted, {%{}, %{}}, &defined/2)

    for tool <- version.tools,
        tool[:task_support] == nil,
        Enum.any?(Map.get(tools, tool.name, []), &tasky?(&1, functions, MapSet.new())) do
      "#{name}_#{tool.name} says what it's doing or asks a person (OneCore.Call.stage or OneCore.Call.ask), which " <>
        "only a task shows or asks: give it task_support: :optional beside its name in tools/0."
    end
  end

  # An app's screens are tools (`OneCore.App`): its page reads which it shows with `toolInput` and goes to another with
  # `navigate`, and each such tool says `ui`, so an assistant draws the screen under its call. A page that never calls
  # `toolInput`, or a screen whose tool says no `ui`, is refused, saying which.
  defp routed(name, version, files) do
    sources =
      for {path, text} <- files,
          String.starts_with?(path, "client/") and Path.extname(path) in ~w(.ts .tsx .js .jsx) and is_binary(text),
          not String.contains?(path, "/node_modules/"),
          do: text

    screens =
      for text <- sources,
          [_, screen] <- Regex.scan(~r/\b(?:toolInput|navigate)\(\s*["']#{name}_([^"']+)["']/, text),
          uniq: true,
          do: screen

    never =
      for %{page: page} <- version.entrypoints,
          sources != [] and not Enum.any?(sources, &String.contains?(&1, "toolInput(")),
          do: "#{name}'s page #{page} never calls toolInput, so its screens aren't tools: read which screen it shows with toolInput and go to another with navigate."

    unrouted =
      never ++
        for tool <- version.tools,
            tool.name in screens,
            tool[:ui] == nil,
            do: "#{name}_#{tool.name} is a screen (its page shows it with toolInput or navigate) and says no ui: give it ui: \"client/index.html\" beside its name in tools/0."

    if unrouted == [], do: :ok, else: {:error, Enum.join(unrouted, "\n")}
  end

  # Each function the code defines, by its name and arity, and each tool's call/3 clause, by the tool's name.
  defp defined(quoted, defined) do
    {_quoted, defined} =
      Macro.prewalk(quoted, defined, fn
        {kind, _, [head, [do: body]]} = node, {functions, tools} when kind in [:def, :defp] ->
          case head do
            {:when, _, [head | _]} -> {node, function(head, body, functions, tools)}
            head -> {node, function(head, body, functions, tools)}
          end

        node, defined ->
          {node, defined}
      end)

    defined
  end

  defp function({:call, _, [tool, _inputs, _call]}, body, functions, tools) when is_binary(tool),
    do: {functions, Map.update(tools, tool, [body], &[body | &1])}

  defp function({name, _, arguments}, body, functions, tools) when is_atom(name) and is_list(arguments),
    do: {Map.update(functions, {name, length(arguments)}, [body], &[body | &1]), tools}

  defp function(_head, _body, functions, tools), do: {functions, tools}

  # Whether `body` calls `OneCore.Call.stage` or `ask`, itself or through the code's own functions.
  defp tasky?(body, functions, seen) do
    {_body, found} =
      Macro.prewalk(body, {false, seen}, fn
        node, {true, seen} ->
          {node, {true, seen}}

        {{:., _, [{:__aliases__, _, module}, function]}, _, _} = node, {false, seen}
        when module in [[:Call], [:OneCore, :Call]] and function in [:stage, :ask] ->
          {node, {true, seen}}

        {name, _, arguments} = node, {false, seen} when is_atom(name) and is_list(arguments) ->
          called = {name, length(arguments)}

          if Map.has_key?(functions, called) and not MapSet.member?(seen, called) do
            seen = MapSet.put(seen, called)
            {node, {Enum.any?(functions[called], &tasky?(&1, functions, seen)), seen}}
          else
            {node, {false, seen}}
          end

        node, found ->
          {node, found}
      end)

    elem(found, 0)
  end

  # What every version deployed now says of itself, all that's missing at once, so one deploy puts it right.
  defp described(name, version) do
    refused =
      for {:error, why} <- [outputs(version), titled(version), categorized(version), icon(name, version)], do: why

    if refused == [], do: :ok, else: {:error, Enum.join(refused, "\n")}
  end

  # Every tool of a version deployed now says what it answers, which every answer is checked against: a version
  # deployed before tools said it keeps running, and the next one deployed says it.
  defp outputs(version) do
    case for(tool <- version.tools, tool[:outputs] == nil, do: tool.name) do
      [] ->
        :ok

      [one] ->
        {:error, "#{one} doesn't say what it answers. #{@outputs}"}

      missing ->
        {:error, "#{Enum.join(missing, ", ")} don't say what they answer. #{@outputs}"}
    end
  end

  # A person reads an app by its title, never by the name it's deployed as.
  defp titled(%{title: nil}),
    do:
      {:error,
       "SKILL.md's `metadata` has no `title`, its name wherever a person reads it: `title: Hello`, beside its " <>
         "subtitle and category (the skill building-apps)."}

  defp titled(_version), do: :ok

  defp categorized(version) do
    case Version.listing(version).category do
      category when category in @categories ->
        :ok

      nil ->
        {:error,
         "SKILL.md's `metadata` has no `category`, which is one of: " <>
           Enum.join(@categories, ", ") <> " (the skill building-apps)."}

      category ->
        {:error,
         "SKILL.md's `metadata.category` is #{inspect(category)}, which isn't one of: " <>
           Enum.join(@categories, ", ") <> " (the skill building-apps)."}
    end
  end

  # Every app has an icon of its own, shown wherever it is (the App Store, the Vault), as an Android package does.
  defp icon(name, %{icon: nil}),
    do:
      {:error,
       "#{name} has no icon. icon/0 names one of its files, its app's icon or one of its own, as the skill " <>
         "building-apps says."}

  # Every icon is a square opaque to its corners, which every client clips to the same squircle, as iOS does.
  defp icon(name, version) do
    icons = [{name, version.icon} | for(entrypoint <- version.entrypoints, entrypoint[:icon], do: {entrypoint[:name] || name, entrypoint.icon})]

    refused =
      for {named, "data:" <> address} <- Enum.uniq(icons),
          [kind, base64] = String.split(address, ";base64,", parts: 2),
          {:error, why} <- [shaped(OneCore.Icon.check(Base.decode64!(base64), kind))],
          do: "#{named}'s icon isn't a square that's opaque to its corners: #{why}. Every client clips an icon to its squircle, so draw it full-bleed to its edges with nothing important in the corners, and a company's logo on a square as its own iPhone app icon has it (the skill building-apps)."

    if refused == [], do: :ok, else: {:error, Enum.join(Enum.uniq(refused), "\n")}
  end

  defp shaped({:ok, _}), do: :ok
  defp shaped(refused), do: refused

  # A version's code, compiled and loaded here, or for an untrusted app only described, by its sandbox's VM.
  defp loaded(artifact, code, built, true),
    do: LoadedVersion.load(artifact, code, &Compile.compile(artifact, code, fn -> built end, &1))

  defp loaded(artifact, code, built, false) do
    with {:ok, version} <- Sandbox.describe(artifact, code, built), do: {:ok, version, ""}
  end

  @doc """
  Every app anyone has deployed, as its latest listing says it (`OneCore.Apps.Listings`): `[%{app: artifact, from:
  where it was deployed from}]`, all that says whom it runs for (`OneCore.Apps.Visible.running/3`). It's a list of the
  listings and a read of each that changed, where `deployed/0` reads every app's description too and works out its
  tools' schemas, which held a server's first call for a new user 2.5 s on 1 CPU (4 Dec).
  """
  def apps, do: for({artifact, about} <- OneCore.Apps.Listings.latest(), do: %{app: artifact, from: about["from"]})

  @doc """
  Every app anyone has deployed, as its latest version has it: `[%{app: artifact, description: its skill's,
  tools: [names], requires: %{name => why}, trusted: ..., repo: ..., title: ..., icon: ..., subtitle: ..., about: ...,
  category: ..., entrypoints: [...], widgets: [...]}]`, what a person reads of it as `Version.listing/1` gives it, its
  requirements as `requires/0` gives them, whether it's trusted, and the git repo it was deployed from
  (`Store.repo/1`), which tells copies of the same app (`Store.same?/2`). It's what lists every app there is, whether or
  not anyone has it now. One that was removed, by the app that keeps what's deleted, has no latest version, and
  isn't listed.

  Which apps are listed, and their latest versions, are the network's blobs `deployed/<whose>/<name>`
  (`OneCore.Apps.Listings`), and what each says is read as that version described itself (`OneCore.Apps.Store.described/2`): so it's never older than what
  runs. It's three trips to the bucket with a request for each app, and changes only when someone deploys, so
  it's kept: read again behind a request once it's five minutes old, as `OneCore.Apps` looks at what runs for someone,
  and for the apps this server deploys or is told have changed, read again alone (`forget/1`), and all of it as
  this server reconnects or renames someone.
  """
  def deployed do
    now = System.monotonic_time(:millisecond)

    case :ets.lookup(__MODULE__, :deployed) do
      [{:deployed, deployed, at}] ->
        if at <= now - @looks_after and :ets.insert_new(__MODULE__, {:reading}),
          do: Task.start(fn -> try do: read_deployed(), after: :ets.delete(__MODULE__, :reading) end)

        deployed

      [] ->
        read_deployed()
    end
  end

  @doc """
  Reads again what was kept of what everyone has deployed, for the apps in `artifacts` that changed, or with `:all`
  the next ask reads all of it again. A deploy changes one app, and a server told so reads what that one's listing
  says, where every app's was read again as each of them was deployed (a release deploys many).
  """
  def forget(:all), do: :ets.delete(__MODULE__, :deployed)

  def forget(artifacts) do
    exclusively(fn ->
      with [{:deployed, deployed, at}] <- :ets.lookup(__MODULE__, :deployed) do
        kept = Enum.reject(deployed, &(&1.app in artifacts))
        :ets.insert(__MODULE__, {:deployed, Enum.sort_by(kept ++ listings(artifacts), & &1.app), at})
      end
    end)

    :ok
  end

  defp read_deployed do
    exclusively(fn ->
      deployed = Enum.sort_by(described(Enum.to_list(OneCore.Apps.Listings.latest())), & &1.app)
      :ets.insert(__MODULE__, {:deployed, deployed, System.monotonic_time(:millisecond)})
      deployed
    end)
  end

  # What changes the table reads what it replaces inside, one at a time: deploys run a few at once (`at_once/2`), and
  # one that read the table before another put its app in would put it back without that app, which no server then
  # ran until its next sync (a local network, 3 Dec, started with a third of its apps not running).
  defp exclusively(fun), do: :global.trans({__MODULE__, self()}, fun, [node()])

  # What each of the apps `named` that has a latest version says of it (`deployed/0`).
  defp listings(named) do
    named
    |> Task.async_stream(&{&1, Store.looked(&1)}, max_concurrency: 16, timeout: :infinity)
    |> Enum.flat_map(fn {:ok, {artifact, about}} -> if about == %{}, do: [], else: [{artifact, about}] end)
    |> described()
  end

  defp described(abouts) do
    described = Bucket.read_all(for {artifact, about} <- abouts, do: Store.description_key(artifact, about["code"]))

    for {{artifact, about}, {:ok, description, _tag}} <- Enum.zip(abouts, described),
        {:ok, listing} <- [Version.listed(artifact, description)],
        do:
          Map.merge(listing, %{
            app: artifact,
            trusted: Store.trusted?(about),
            repo: Store.repo(about["from"]),
            identity: about["from"] && Store.identity(about["from"], Path.basename(artifact)),
            from: about["from"],
            ui: about["ui"],
            failed: about["failed"]
          })
  end

  @doc "Makes the table that keeps what everyone has deployed (`deployed/0`), which the process calling it holds."
  def table, do: :ets.new(__MODULE__, [:named_table, :public, read_concurrency: true])

  @doc """
  Whether an app fits whoever it runs for: the apps it requires are there for them, and one with scheduled
  jobs requires an app that keeps them. `:ok`, or `{:error, why}`.
  """
  def fits(owner, name, version) do
    with {:error, why, _details} <- fits_deploy(owner, name, version), do: {:error, why}
  end

  defp fits_deploy(owner, name, version) do
    with :ok <- launcher(owner, name, version),
         :ok <- required(owner, name, version.requires),
         do: scheduled(owner, name, version)
  end

  @doc """
  Whether a version has the launcher: the app in the category `launcher`, which every client opens first. A network
  has exactly one, the network's.
  """
  def launcher?(version), do: Enum.any?(version.entrypoints, &(&1.category == "launcher"))

  defp launcher(owner, name, version) do
    others = for {other, running} <- Apps.versions([@network]), other != name, launcher?(running), do: other

    cond do
      not launcher?(version) ->
        :ok

      owner != @network ->
        {:error, "#{name} is a launcher, which every client opens first, so it's only the network's."}

      others != [] ->
        [other | _] = others

        {:error,
         "#{other} is this network's launcher, and a network has one. To replace it, deploy #{name} as #{other}'s " <>
           "new version: ONE_SUBJECT=network one deploy --name #{other} --files-from <#{name}'s folder>"}

      true ->
        :ok
    end
  end

  # An app's scheduled jobs are kept by an app it requires.
  defp scheduled(_owner, _name, %Version{jobs: []}), do: :ok

  defp scheduled(owner, name, version) do
    case Calls.keepers(Apps.required(owner, version)) do
      [_ | _] -> :ok
      [] -> {:error, "#{name} has scheduled jobs, so it requires an app that keeps its schedule: one with schedule/3"}
    end
  end

  # An app's entrypoint is built against this server's UI library (`OneCore.Entrypoint`).
  defp built(name, files, trusted) do
    if Entrypoint.client?(files), do: Entrypoint.build(name, files, trusted), else: {:ok, files}
  end

  @doc """
  Has the UI library this server serves be the build in `folder`, and the apps built against another built again, by
  the server that builds them: as a local network's code reloader has it, as it changes.
  """
  def ui(folder) do
    Application.put_env(:one_core, :ui, folder)
    :persistent_term.erase({OneCore.Entrypoint, :library})
    {:ok, _pid} = Task.Supervisor.start_child(OneCore.Asks, &rebuild/0)
    :ok
  end

  @doc """
  Builds again, from its source, the app of each app anyone has deployed whose client isn't known to be built right for
  this server's UI library (`OneCore.Apps.Store`'s `ui`), deployed or not, as a server acting for whoever the app is,
  as they would deploy it again, and deploys it only if that gives another client. A client that comes out the same is
  made no new build: its listing says so, and no server reads or loads anything more of it. A server does it once
  it's up, on a build no published server build is newer than: so a server release builds every app once, and a server
  left on an older build never builds them back. For each whose apps they are, one server does it (`rebuilds?/2`), and
  the others run what it built as each version reaches them. One another server built meanwhile against the same UI
  library is done, not a failure. Once a newer server build is out, it stops: that build builds them all again, and
  this server is about to take it, which builds nothing well while it goes (each app left failed as it restarted, the
  YAML library it reads a skill with said "malformed yaml" on 20 Nov).
  """
  def rebuild do
    code = Entrypoint.library().code
    deployed = if newest?(), do: deployed(), else: []
    stale =
      for %{app: artifact, trusted: trusted, ui: ui} = app <- deployed,
          ui != code,
          app[:failed]["ui"] != code,
          whose = Store.whose(artifact),
          Apps.runs?(trusted),
          do: {whose, artifact}

    # One server builds each one's apps again: four building the same apps at once wrote the same blobs at once,
    # which R2 refuses ("Reduce your concurrent request rate for the same object"), and lost to each other.
    # Claimed for this build, as the network's core apps are taken to it under the same claim, just before.
    ours = for whose <- Enum.uniq(for {whose, _} <- stale, do: whose), Servers.claims?("#{whose}/rebuild", Builds.build()), do: whose

    at_once(Enum.filter(stale, fn {whose, _artifact} -> whose in ours end), fn {whose, artifact} ->
      name = Path.basename(artifact)

      with %{"code" => hash} = about <- Store.about(artifact),
           true <- about["ui"] != code and about["failed"]["ui"] != code and newest?() do
        files = Store.source(artifact, hash)

        if unchanged?(artifact, hash, name, files, Store.trusted?(about)) do
          Store.built(artifact)
        else

          # Said once, for this build of the library: the listing keeps it, so the next try is for the next build.
          with {:error, why} <- rebuilt(whose, name, files),
               true <- Store.about(artifact)["ui"] != code,
               :ok <- Store.failed(artifact, why) do
            forget([artifact])
            Logger.error("#{artifact}'s app wasn't built again against this server's UI library: #{why}")
          end
        end
      end
    end)
  end

  # Whether building an app's source against this server's UI library gives the client it has, as a build system that
  # finds what it built the same as it was makes nothing after it. Most changes of the library, a component or an
  # icon, change no app's build: it only reads the library's tokens and styles (`OneCore.Entrypoint`).
  defp unchanged?(artifact, hash, name, files, trusted) do
    with true <- Entrypoint.client?(files), {:ok, built} <- Entrypoint.build(name, files, trusted) do
      client(built) == client(Store.files(artifact, hash))
    else
      false -> true
      _failed -> false
    end
  end

  # An app's client as built.
  defp client(files), do: for({path, text} <- files, String.starts_with?(path, "client/"), into: %{}, do: {path, text})

  # How many apps are deployed at once when a server takes its apps to its build: each one's build and compile use a
  # core of this machine, and what it writes goes to the bucket, a round trip at a time. One after another, they were
  # two minutes of a restart on PTC's network server (23 Nov), with its 16 cores idle.
  @at_once 4

  @doc "Runs `fun` for each of `items`, a few at once (`@at_once`), and returns once all have."
  def at_once(items, fun), do: items |> Task.async_stream(fun, max_concurrency: @at_once, ordered: false, timeout: :infinity) |> Stream.run()

  # One app that couldn't be built again is said, and the rest are still built.
  defp rebuilt(whose, name, files) do
    with {:error, why, _details} <- deploy(whose, name, files, :stored, :stored), do: {:error, why}
  rescue
    error -> {:error, Exception.message(error)}
  end

  # Whether no server build the network has published is newer than this server's, by the count of commits in its
  # build metadata (`tooling/version`), which only grows on main. A network that has published none, as one being
  # built here, has none newer, and one from before builds had versions is older than any that has one.
  defp newest? do
    case Builds.latest()["server-code"] do
      %{"build" => build} -> Builds.count(build) <= Builds.count(Builds.build())
      nil -> true
    end
  end

  # The apps an app requires are there before it is: they run for `owner`, their own or the network's.
  defp required(owner, name, requires) do
    running = Apps.running(owner)

    case Enum.reject(Enum.sort(requires), fn {req, _why} -> is_map_key(running, req) end) do
      [] ->
        :ok

      missing ->
        why =
          case Enum.map(missing, &elem(&1, 0)) do
            [one] ->
              "#{name} requires #{one}, which doesn't run for #{owner}. Deploy it first, or share its repo with them."

            many ->
              "#{name} requires #{Enum.join(many, ", ")}, which don't run for #{owner}. Deploy them first, or share " <>
                "their repos with them."
          end

        details = for {req, reason} <- missing, do: Map.put(Requires.source(owner, req, owner), :why, reason)
        {:error, why, %{missing: details}}
    end
  end

  defp check(name, files) do
    cond do
      not (is_binary(name) and name =~ ~r/^[a-z][a-z0-9-]*\z/) ->
        {:error, "An app's name is lowercase letters, digits and hyphens, starting with a letter"}

      # A client finds the UI library where it finds an app's files, by this name (`OneCore.Mcp`), and apps' icons
      # by theirs (`OneCore.Apps.Icons`).
      name in ~w(ui icons) ->
        {:error, "#{name} is One Core's own, where clients find #{if name == "ui", do: "the UI library", else: "apps' icons"}: name the app something else"}

      not (is_map(files) and map_size(files) > 0 and Enum.all?(Map.values(files), &is_binary/1)) ->
        {:error, "An app's files are text by their paths"}

      true ->
        Enum.find_value(Map.keys(files), :ok, &with(:ok <- Bucket.check_key(&1), do: nil))
    end
  end
end
