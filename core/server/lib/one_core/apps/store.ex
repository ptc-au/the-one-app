defmodule OneCore.Apps.Store do
  @moduledoc """
  An app as the bucket keeps it. An app is an artifact whose blobs are code, and it's whoever's deployed it:
  `<theirs>/apps/<name>`. Its version is a git commit: a deploy fetches it, builds it once and makes it live, and going
  back is deploying an earlier commit. Each build is kept at `commits/<commit>/<generation>/` (`build/2`): its files as
  the server keeps them, `build/`, what it said of itself, `description` (`describe/1`), and while it's live, the files
  it was deployed from, `source.zip` (`source/2`), so it's built again on a newer UI library, Elixir or OTP without the
  git host. Which build is live is its listing among every app deployed (`listing/1`), with the build before, where it
  came from (`from`: the repo, the ref asked for, the commit, the app's folder) and whether it's `trusted`: an
  untrusted app runs in a sandbox (`OneCore.Sandbox`). `ui` is the code of the UI library its client is built right
  for (`built/1`).

  A deploy writes its build before it writes the listing, which is what commits it, only over the listing it read
  (`keep/8`): one that stops before leaves a build no listing names, which `prune/1` sweeps, keeping the live build and
  the one before.

  Apps deployed before builds were named by their commit are kept at `code/<hash>/`, `source/<hash>/` and
  `described/<hash>`, read as they are until each is moved (`move/1`).
  """
  require Logger
  alias OneCore.{Bucket, BuildCache, Cache, Entrypoint}
  alias OneCore.Apps.{Listings, LoadedVersion, Version}
  alias OneCore.Apps.Version.{Compile, Description}

  @doc "Whose the app `artifact` is: a user, a group or the network."
  def whose(artifact), do: String.replace_suffix(artifact, "/apps/" <> Path.basename(artifact), "")

  # What a build kept by its files' hash had among them to make its set its own: One Core's, not the app's.
  @deployment "deployment"

  @doc """
  Where the build of the app `artifact` named `code` keeps its files, ending in `/`: a build is named
  `<commit>.<generation>`, the commit it was built from and the listing's generation it was built at
  (`OneCore.Apps.Listings`), and kept at `commits/<commit>/<generation>/build/`. One built before builds were named so is
  named by its files' hash, and kept at `code/<hash>/`, until every app's moved.
  """
  def build(artifact, code) do
    if commit(code), do: folder(artifact, code) <> "build/", else: "#{artifact}/code/#{code}/"
  end

  # Everything of the build named `code`: its files, what it said of itself, and the zip of its source.
  defp folder(artifact, code), do: "#{artifact}/commits/#{commit(code)}/#{generation(code)}/"

  @doc "What the build named `code` said of itself where it was loaded (`describe/1`)."
  def description_key(artifact, code) do
    if commit(code), do: folder(artifact, code) <> "description", else: "#{artifact}/described/#{code}"
  end

  @doc "The zip of the files the build named `code` was deployed from, kept while it's live (`prune/1`)."
  def source_key(artifact, code), do: folder(artifact, code) <> "source.zip"

  @doc """
  The commit a build named `code` was built from (`build/2`): its git commit, or for files not committed, as only a
  network being built takes, `<commit>.dirty.<hash>`, as a server build's name has it (`tooling/version`). `nil` for one
  named by its files' hash.
  """
  def commit(code) do
    case String.split(code, ".") do
      [_hash] -> nil
      parts -> Enum.join(Enum.drop(parts, -1), ".")
    end
  end

  @doc "The listing's generation the build named `code` was built at (`build/2`)."
  def generation(code), do: String.to_integer(List.last(String.split(code, ".")))

  @doc "One file of the build of the app `artifact` named `code`, which needn't be the build running now."
  def file(artifact, code, path) do
    with {:ok, text, _tag} <- Bucket.read(build(artifact, code) <> path), do: {:ok, text}
  end

  @doc "Each of several files, `{artifact, code, path}` as `file/3` takes them, read at once: `{:ok, text}` or `:absent`."
  def read_all(files) do
    for read <- Bucket.read_all(for {artifact, code, path} <- files, do: build(artifact, code) <> path),
        do: with({:ok, text, _tag} <- read, do: {:ok, text})
  end

  @doc "The paths of the set of the app `artifact`'s files named `code`, without reading them."
  def paths(artifact, code) do
    prefix = build(artifact, code)
    for blob <- Bucket.list(prefix), do: String.replace_prefix(blob, prefix, "")
  end

  @doc """
  An app's files as JSON holds them, as `deploy` takes them and `code` gives them: each one's text, or
  `%{"base64" => ...}` for one that isn't text.
  """
  def sent(files) do
    Map.new(files, fn {path, data} ->
      {path, if(String.valid?(data), do: data, else: %{"base64" => Base.encode64(data)})}
    end)
  end

  @doc "An app's files from what `sent/1` gives."
  def received(files) do
    Map.new(files, fn
      {path, %{"base64" => data}} -> {path, Base.decode64!(data)}
      {path, text} -> {path, text}
    end)
  end

  @doc """
  The files the app `artifact`'s build named `code` was deployed from: its source, kept as an archive while its commit
  is live (`source_archive/2`). One whose source isn't kept gives its build's files.
  """
  def source(artifact, code) do
    with commit when commit != nil <- commit(code),
         {:ok, zip, _tag} <- Bucket.read(source_key(artifact, code)) do
      unzip(zip)
    else
      nil ->
        case files(artifact, code, "source") do
          deployed when deployed == %{} -> Map.delete(files(artifact, code), @deployment)
          deployed -> deployed
        end

      :absent ->
        files(artifact, code)
    end
  end

  @doc "Files by their paths as one archive, a zip, as `git archive --format=zip` gives a commit's: one blob, read in one request."
  def zip(files) do
    {:ok, {_name, zip}} = :zip.create(~c"source.zip", Enum.sort(for {path, data} <- files, do: {String.to_charlist(path), data}), [:memory])
    zip
  end

  @doc "The files of an archive `zip/1` made, by their paths."
  def unzip(zip) do
    {:ok, files} = :zip.extract(zip, [:memory])
    Map.new(files, fn {path, data} -> {List.to_string(path), data} end)
  end

  @doc """
  An app's live build as its listing says it, the listing's generation and the build's name, and the blob's tag.
  `nil` if there's no such app.
  """
  def latest(artifact) do
    with {:ok, listed, tag} <- Bucket.read(listing(artifact)),
         %{"generation" => generation, "code" => code} <- Listings.decoded(listed) do
      {generation, code, tag}
    else
      _ -> nil
    end
  end

  @doc """
  What the app `artifact`'s listing says of its live build: its `generation`, `code`, `before`, `from`, `trusted` and
  `ui`. Empty if there's no such app.
  """
  def about(artifact) do
    with {:ok, listed, _tag} <- Bucket.read(listing(artifact)), %{} = version <- Listings.decoded(listed), do: version, else: (_ -> %{})
  end

  @doc """
  The blob that lists the app `artifact` among every app deployed, `network/deployed/<whose>/<name>`, which says its
  latest version (`latest/1`): one prefix for every app's, which a server lists at once, with each blob's tag, rather
  than reading a blob for each app (`OneCore.Apps.Listings`). It's what a deploy commits.
  """
  def listing(artifact), do: "network/deployed/#{whose(artifact)}/#{Path.basename(artifact)}"

  @doc """
  The copy of its listing an app deployed before listings said a generation kept among its files, `latest`: it went
  aside with them when the app was deleted and comes back when it's restored (`copy/1`).
  """
  def record(artifact), do: "#{artifact}/latest"

  @doc """
  Has the app `artifact`'s listing (`listing/1`) say what its own record says (`record/1`), as an app restored is
  listed again. A listing only moves forward, to a later number, or for the same version to what the record says of
  it now, so a record that's behind, as an older server's, never takes one back.
  """
  def copy(artifact) do
    Bucket.update(listing(artifact), fn listed ->
      with {:ok, latest, _tag} <- Bucket.read(record(artifact)),
           true <- after?(JSON.decode!(latest), listed && Listings.decoded(listed)) do
        latest
      else
        _ -> listed
      end
    end)
  end

  @doc """
  Lists the app `artifact` again with `listed`, the listing it had (`listing/1`), as an app restored is, where it isn't
  listed: whoever took it away, as the app that keeps what's deleted does, keeps what its listing said.
  """
  def relist(artifact, listed) do
    Bucket.update(listing(artifact), fn was -> if was && Listings.decoded(was), do: was, else: listed end)
  end

  defp after?(_latest, nil), do: true
  defp after?(latest, listed) do
    %{"generation" => generation, "code" => code} = Listings.version(latest)
    match?(%{"generation" => ^generation, "code" => ^code}, listed) or generation > listed["generation"]
  end

  # How long `looked/1` keeps what it read: the five-minute look at what's installed (`OneCore.Apps`) reads anew.
  @looked :timer.minutes(1)

  @doc """
  What `about/1` gives, for looking at what's new in apps, as a sync does for each owner and the Apps tool for each
  install: kept for a minute, until a deploy here or a server saying it deployed it (`OneCore.Apps.reload/3`) makes
  it `forget/1`, and read once however many ask at once (`OneCore.Cache`). Each of an app's owners looked at it, and
  at a server's start every owner does, where the same blob was read for each (25 Nov: 49 times in the minute a server
  restarted).
  """
  def looked(artifact) do
    Cache.fetch({__MODULE__, :looked}, artifact, fn -> {:commit, about(artifact), expire: @looked} end)
  end

  @doc "Has `looked/1` read `artifacts` again, or with `:all` everything."
  def forget(:all), do: Cache.invalidate({__MODULE__, :looked})
  def forget(artifacts), do: Enum.each(artifacts, &Cache.invalidate({__MODULE__, :looked}, &1))

  @doc """
  Whether the app `artifact` is trusted, as its latest version says (`about/1`): an untrusted one runs in a sandbox
  (`OneCore.Sandbox`), and one not deployed yet is trusted until it says otherwise.
  """
  def trusted?(artifact) when is_binary(artifact), do: trusted?(about(artifact))

  def trusted?(%{} = about), do: about["trusted"] != false

  @doc """
  Whether two apps are copies of the same app: the same artifact, or the same name deployed from the same git repo,
  whose folder `apps/<name>` both are. An app that says no
  repo is the same only as itself, so a different app that happens to share a name never is.
  """
  def same?(artifact, artifact), do: true

  def same?(one, other),
    do: Path.basename(one) == Path.basename(other) and repo(one) != nil and repo(one) == repo(other)

  @doc """
  The git repo an app was deployed from, as its latest version says (`about/1`), or as a deploy's `from` says,
  written one way however it was given: `owner/repo` for GitHub's, as `one deploy` takes it. `nil` for none.
  """
  def repo(artifact) when is_binary(artifact), do: repo(about(artifact)["from"])

  def repo(%{"source" => source}) when is_binary(source),
    do:
      source
      |> String.downcase()
      |> String.trim_trailing("/")
      |> String.replace_suffix(".git", "")
      |> String.replace(~r{^(https?://|ssh://git@|git@)github\.com[/:]}, "")

  def repo(_from), do: nil

  @doc """
  What an app is, wherever it's deployed: its git repo (`repo/1`) and its folder there, as a Go module's path names
  a folder of a repo, `ptc-au/the-one-app/apps/gmail`, or the repo alone where the app is the repo. One deployed
  before deploys said the folder was `apps/<name>`, as every monorepo of apps has it. `nil` for one from no repo.
  """
  def identity(from, name) do
    case repo(from) do
      nil -> nil
      repo -> Enum.join(Enum.reject([repo, Map.get(from, "path", "apps/#{name}")], &(&1 == "")), "/")
    end
  end

  @doc """
  The name of the build a deploy makes (`build/2`): the commit its files are, from `from`, as the deploy resolved it,
  and the generation its listing moves to, one after `was`'s (`latest/1`). Files not committed, as only a network being
  built takes, are `<commit>.dirty.<hash>` or, from no commit, `dirty.<hash>`, as a server build's name has it
  (`tooling/version`).
  """
  def code(from, deployed, was) do
    commit =
      case from do
        %{"commit" => commit, "dirty" => true} -> "#{commit}.dirty.#{short(deployed)}"
        %{"commit" => commit} when is_binary(commit) -> commit
        _ -> "dirty.#{short(deployed)}"
      end

    "#{commit}.#{if(was, do: elem(was, 0), else: 0) + 1}"
  end

  defp short(files), do: binary_part(Version.code(files), 0, 12)

  @doc """
  Commits a deploy: writes its build (`build/2`), what its `version` says of itself (`describe/1`) and the files it was
  deployed from as one zip (`source_key/2`), then makes it the app's live build, in its listing. `files` are as the
  server keeps them, and `deployed` as they were deployed. `was` is the app's listing as the deploy read it before it
  wrote anything (`latest/1`): it's replaced only if it's still that, a write conditional on its ETag, so of two
  deploys at once one is live and the other is told so. Its build is named by the generation that write moves the
  listing to (`code/3`), which no write before it reached, so a deploy never writes a blob a prune chose to remove
  (`prune/1`). Two deploys at once from the same listing write the same build of the same commit, the same bytes,
  since only a server on the network's latest build deploys (`OneCore.Servers.behind?/0`). `from` is the git repo its
  files came from and `trusted` whether it's trusted. Gives the build's commit.
  """
  def keep(artifact, name, version, files, deployed, from, trusted, was) do
    code = version.code

    next =
      %{
        generation: generation(code),
        code: code,
        before: with({_generation, before, _tag} <- was, do: before),
        from: from,
        trusted: trusted,
        ui: Entrypoint.library().code
      }
      |> Map.reject(&is_nil(elem(&1, 1)))
      |> JSON.encode!()

    # Another deploy of this app got there first, or a prune began since this one read the listing, and whoever asked
    # for this one hasn't seen it. What's pruned is nobody's to wait for.
    case listed(artifact, code, files, deployed, next, was, [fn -> :ok = describe(version) end]) do
      :ok ->
        forget([artifact])
        {:ok, from && from["commit"]}

      _refused ->
        {:error, "#{name} was deployed by someone else just now. Look at it, and do this again."}
    end
  end

  @doc """
  What `keep/8` writes, in its order, for the model checker to run as it is (`core/server/checks/deploys.exs`): the build
  named `code`, its `files`, the zip of `deployed` and each of `also`, all at once, then `listing`, only over `was`
  (`latest/1`). `:ok`, or not where the listing was changed since.
  """
  def listed(artifact, code, files, deployed, listing, was, also \\ []) do
    prefix = build(artifact, code)
    zip = zip(deployed)

    # Each blob is written at once beside the others, as a bucket at an address takes a round trip for each.
    writes =
      [fn -> Bucket.write(source_key(artifact, code), zip) end | also] ++
        for({path, text} <- files, do: fn -> Bucket.write(prefix <> path, text) end)

    Stream.run(Task.async_stream(writes, & &1.(), max_concurrency: 16, timeout: :infinity))

    with {_generation, _code, tag} <- was do
      Bucket.replace(listing(artifact), listing, tag)
    else
      nil -> Bucket.update(listing(artifact), &if(&1 && Listings.decoded(&1), do: {:error, :deployed}, else: listing))
    end
  end

  @doc """
  Says that the client of the app `artifact`'s live build is what this server's UI library builds from its source too,
  as its listing says by the code of the library (`ui`): replaced only if it's unchanged, so a deploy after it was read
  isn't undone. No build is made, so no server loads or reads anything. `:ok`, or not where it changed.
  """
  def built(artifact) do
    with {:ok, listed, tag} <- Bucket.read(listing(artifact)), %{} = version <- Listings.decoded(listed) do
      Bucket.replace(listing(artifact), JSON.encode!(written(version, %{"ui" => Entrypoint.library().code})), tag)
    else
      _ -> :absent
    end
  end

  # A listing written again, with `changes`: its generation counts each write (`OneCore.Apps.Listings`). One written
  # before listings said a generation says its number, which counted the same.
  defp written(version, changes), do: version |> Map.delete("number") |> Map.merge(changes) |> Map.update!("generation", &(&1 + 1))

  @doc """
  Moves the app `artifact`, kept as builds were before they were named by their commit, by its files' hash
  (`code/<hash>/`), to a build named by its commit (`build/2`) at its listing's next generation: its files, what it
  said of itself and the files it was deployed from, which then its listing names, written only if it's unchanged.
  One whose files were changed since the commit it says, or that came from none, is `dirty` (`code/3`). A server does
  it for each app it builds again (`OneCore.Apps.Deploy.rebuild/0`), until every network's apps are moved. Gives
  `:ok`, or `:absent` for one moved already or not deployed, or `{:error, why}` where its listing changed meanwhile.
  """
  def move(artifact) do
    with {:ok, json, tag} <- Bucket.read(listing(artifact)),
         %{"code" => hash, "generation" => generation} = latest <- Listings.decoded(json),
         nil <- commit(hash) do
      deployed = source(artifact, hash)
      from = latest["from"] && Map.delete(latest["from"], "hash")
      named = if latest["from"] && latest["from"]["hash"] not in [nil, latest["source"]], do: Map.put(from, "dirty", true), else: from
      code = code(named, deployed, {generation, hash, tag})
      prefix = build(artifact, code)

      described =
        with {:ok, description, _tag} <- Bucket.read(description_key(artifact, hash)),
             do: [fn -> Bucket.write(description_key(artifact, code), JSON.encode!(Map.put(JSON.decode!(description), "code", code))) end],
             else: (_ -> [])

      writes =
        [fn -> Bucket.write(source_key(artifact, code), zip(deployed)) end | described] ++
          for({path, text} <- files(artifact, hash), path != @deployment, do: fn -> Bucket.write(prefix <> path, text) end)

      Stream.run(Task.async_stream(writes, & &1.(), max_concurrency: 16, timeout: :infinity))
      moved = latest |> Map.drop(["number", "source"]) |> Map.merge(%{"generation" => generation(code), "code" => code, "from" => from})

      with :ok <- Bucket.replace(listing(artifact), JSON.encode!(Map.reject(moved, &is_nil(elem(&1, 1)))), tag) do
        forget([artifact])
        :ok
      end
    else
      _ -> :absent
    end
  end

  @doc """
  Removes every build of the app `artifact` but the live one and the one before, which a server still moving to the
  live one may run and a device open on it may still read, and every zip of its source but the live build's, as the
  servers do once a day (`OneCore.Apps.Lifecycle`). An app goes back further by being deployed again from an earlier
  commit, which builds it again. So go the builds no listing names, as `git gc` removes what no ref reaches: what a
  deploy that failed, stopped or is still under way wrote. Gives how many blobs went.

  What it removes is chosen from one listing, which it writes again, a generation on, before it removes anything: a
  deploy under way read the listing before, so its write is refused and it names nothing removed, and every deploy
  after names its build by a generation no build had (`keep/8`). One that finds the listing changed meanwhile removes
  nothing: the deploy that changed it is pruned the next day.
  """
  def prune(artifact) do
    with {:ok, json, tag} <- Bucket.read(listing(artifact)),
         %{"code" => code} = latest <- Listings.decoded(json),
         true <- commit(code) != nil do
      kept = for build <- [code, latest["before"]], build != nil and commit(build) != nil, do: folder(artifact, build)
      before = if latest["before"] && commit(latest["before"]), do: source_key(artifact, latest["before"])

      gone =
        for prefix <- ~w(commits/ code/ source/ described/ versions/),
            blob <- Bucket.list("#{artifact}/#{prefix}"),
            blob == before or not Enum.any?(kept, &String.starts_with?(blob, &1)),
            do: blob

      # What builds before builds were named by commit kept beside them goes once the app's build is.
      gone = gone ++ for(blob <- [record(artifact)], Bucket.size(blob) != :absent, do: blob)

      if gone != [] and Bucket.replace(listing(artifact), JSON.encode!(written(latest, %{})), tag) == :ok do
        Stream.run(Task.async_stream(gone, &Bucket.remove/1, max_concurrency: 16, timeout: :infinity))
        length(gone)
      else
        0
      end
    else
      _ -> 0
    end
  end

  @doc """
  The versions in the bucket of the apps `artifacts` that are newer than the ones in `latest`: each one's
  app, its generation, and the version loaded (`loaded/2`), which is the version described for one that waits here and
  `:error` for one that loads nowhere, or with `load` false the version described (`described/2`), leaving out one
  not described yet. An untrusted one is never loaded here, only described. Read and loaded at once: a bucket at an address is asked for each over the
  internet, and a version loaded may be compiled.

  One that couldn't be read or loaded, as when the bucket didn't give its blobs or refused them, is left out, as one
  that isn't newer is, and said in the log: one app never stops the others. The first answer a bucket that didn't
  answer gives after has this server look again (`OneCore.Bucket`), which finds it newer then.
  """
  def newer(artifacts, latest, load \\ true, told \\ %{}) do
    caller = self()

    # All at once: what asks the bucket waits its turn in the pool (`OneCore.Bucket.S3`), and each app that has been read
    # is loaded meanwhile, instead of every app in a wave of sixteen waiting for the slowest in it.
    artifacts
    |> Task.async_stream(&newer(&1, latest, load, caller, told[&1]), max_concurrency: max(length(artifacts), 1), timeout: :infinity)
    |> Enum.flat_map(fn {:ok, newer} -> newer end)
  end

  # Each is loaded beside the others, and held for the caller before the process that loaded it ends.
  defp newer(artifact, latest, load, caller, told) do
    with %{"generation" => generation, "code" => code} = in_bucket <-
           Listings.version(told || unanswered(artifact, fn -> looked(artifact) end)),
         true <- generation > Map.get(latest, artifact, 0),
         version when version != nil <-
           unanswered(artifact, fn -> version(artifact, code, load, trusted?(in_bucket)) end),
         true <- load or version != :error do
      with {:ok, held} <- version, do: :ok = LoadedVersion.hold([held], caller)
      [{artifact, generation, version}]
    else
      _ -> []
    end
  end

  defp unanswered(artifact, read) do
    read.()
  rescue
    unanswered ->
      Logger.error("#{artifact} isn't updated here: #{Exception.message(unanswered)}")
      nil
  end

  @doc """
  The set of the app `artifact`'s files named `code`, as this server would run it, held by the caller
  (`OneCore.Apps.LoadedVersion`): loaded, or described where `load` is false, and an untrusted one always
  described, as the server that deployed it described it in its sandbox. `{:ok, version}`, or `:error`.
  """
  def version(artifact, code, _load, false) do
    with {:ok, version} <- held(artifact, code), :ok <- runs(version), do: {:ok, %{version | trusted: false}}
  end

  def version(artifact, code, true, true), do: loaded(artifact, code)
  def version(artifact, code, false, true), do: held(artifact, code)

  # An untrusted version runs here, in its sandbox, only on a build it runs on: one that waits is let go of.
  defp runs(version) do
    if why = Version.waiting(Path.basename(version.artifact), version) do
      Logger.info(why)
      LoadedVersion.release([version])
      :error
    else
      :ok
    end
  end

  @doc """
  The set of the app `artifact`'s files named `code` as it described itself where it was loaded, without its
  code, to read what it says: `{:ok, version}`, or `:error` while no server that loads it has said. It isn't held,
  so nothing it keeps (`OneCore.Apps.Version.files/1`) is there to read.
  """
  def described(artifact, code) do
    with {:ok, version, _kept} <- description(artifact, code), do: {:ok, version}
  end

  defp held(artifact, code) do
    with {:ok, version, kept} <- description(artifact, code) do
      LoadedVersion.described(version, kept)
      {:ok, version}
    end
  end

  defp description(artifact, code) do
    with {:ok, description, _tag} <- Bucket.read(description_key(artifact, code)),
         do: Description.described(artifact, description),
         else: (:absent -> :error)
  end

  @doc """
  Keeps what a loaded version says of itself, for the servers that don't load it, as this server says it. Only a server
  acting for whoever the app is says it, since only those may write the app's blobs: a user's own server loads the
  network's apps whose code runs inside its apps too, and the network's servers say what those are.
  """
  def describe(%Version{artifact: artifact, code: code} = version) do
    if OneCore.Servers.here?(OneCore.User.owner(artifact)) do
      blob = description_key(artifact, code)
      description = Description.description(version)

      # One said otherwise is said again by a build at least as new as the one that said it, as a newer build says
      # more of a version; one older, as a server back after days away has, never takes its place. It's read first, since
      # nearly always it's there already, said by a server of the same build, and a refused write is a request too, the
      # kind the bucket charges most for.
      case Bucket.read(blob) do
        :absent -> Bucket.write(blob, description)
        {:ok, was, tag} when was != description -> if Description.newer?(description, was), do: Bucket.replace(blob, description, tag)
        {:ok, _same, _tag} -> :ok
      end
    end

    :ok
  end

  @doc """
  Whether the app `artifact`'s latest version, which `about` says (`about/1`), runs on this server's platform, as
  `name` (`OneCore.Apps.Version.platform/1`): `%{state: :runs | :waiting_for_server, why: ...}`, from what it said of
  itself, or `nil` where no server has described it. What a version said never changes, nor does this server's
  platform while it runs, so it's read once.
  """
  def platform(name, artifact, %{"code" => code}) do
    Cache.fetch(__MODULE__, {:platform, name, artifact, code}, fn ->
      case described(artifact, code) do
        {:ok, version} -> {:commit, %{state: Version.platform(version), why: Version.waiting(name, version)}}
        _ -> {:ignore, nil}
      end
    end)
  end

  def platform(_name, _artifact, _about), do: nil

  @doc """
  A set of files of an app, by their paths: the files the server keeps, or with `"source"` the ones they were
  built from. Read at once: a bucket at an address is asked for each over the internet.

  The files a server keeps are named by their hash, so they never change: once read, they're kept on this machine
  beside what they're compiled to (`OneCore.Apps.Version.Compile`), which goes as that does, and read from there for
  as long as they still hash to their name. So a server that restarts asks the bucket for no app's files it had, nor
  does a server of another network on the machine that has the same.
  """
  def files(artifact, code, prefix \\ "code")

  def files(artifact, code, "code") do
    kept = BuildCache.path(["compiled", Version.code({artifact, code})])

    with %{} = files <- kept(kept), true <- whole?(code, files) do
      File.touch(kept)
      files
    else
      _ -> tap(read(build(artifact, code)), &if(whole?(code, &1), do: BuildCache.write(kept, :erlang.term_to_binary(&1))))
    end
  end

  def files(artifact, code, "source"), do: read("#{artifact}/source/#{code}/")

  defp kept(file) do
    :erlang.binary_to_term(File.read!(file))
  rescue
    _ -> nil
  end

  # Only a set that's all there is kept: one named by its hash is that hash, and a build named by its commit is never
  # written again once a listing names it (`build/2`).
  defp whole?(code, files), do: commit(code) != nil or Version.code(files) == code

  defp read(prefix) do
    paths = Bucket.list(prefix)

    paths
    |> Task.async_stream(&Bucket.read/1, max_concurrency: 16, timeout: :infinity)
    |> Enum.zip_with(paths, fn {:ok, {:ok, text, _tag}}, path -> {String.replace_prefix(path, prefix, ""), text} end)
    |> Map.new()
  end

  @doc """
  Loads the set of the app `artifact`'s files named `code`, held by the caller: `{:ok, version}`, or `:error` if it
  loads nowhere. One that doesn't run on this server's build (`OneCore.Apps.Version.platform/1`), or doesn't load
  here where a server that runs it described it, as a server days behind finds, waits here: it's the version as that
  server described it, which runs where it's loaded (`OneCore.Apps.Version.runs/1`), and never the version before it.
  """
  def loaded(artifact, code) do
    case LoadedVersion.load(artifact, code, &Compile.compile(artifact, code, fn -> files(artifact, code) end, &1)) do
      {:ok, version, _warnings} ->
        if why = Version.waiting(Path.basename(artifact), version) do
          LoadedVersion.release([version])
          waits(artifact, code, why)
        else
          # Said once it's loaded, not before: it's for the servers that don't load it, and takes the bucket a round trip or
          # two for each app, which a server that's starting would wait for before it answered.
          Task.Supervisor.start_child(OneCore.Asks, fn -> describe(version) end)
          {:ok, version}
        end

      {:error, why} ->
        waits(artifact, code, "its latest version doesn't load here:\n#{why}")
    end
  end

  # Being behind is how a server is until it's updated, so it's no error: it's said in the log, and its calls go
  # where the app runs. One no server has described loads nowhere, which is.
  defp waits(artifact, code, why) do
    case held(artifact, code) do
      {:ok, version} ->
        Logger.info("#{artifact} waits here for this server's update, and runs where it's loaded: #{why}")
        {:ok, version}

      :error ->
        Logger.error("#{artifact} isn't updated here, because its latest version doesn't load:\n#{why}")
        :error
    end
  end
end
