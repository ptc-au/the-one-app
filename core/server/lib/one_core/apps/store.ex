defmodule OneCore.Apps.Store do
  @moduledoc """
  An app as the bucket keeps it. An app is an artifact whose blobs are code, and it's whoever's deployed it:
  `<theirs>/apps/<name>`. Each set of files deployed is kept at `code/<its hash>/`, and where the server built
  some of them (an app), the files as they were deployed are kept at `source/<the same hash>/`. Its latest version,
  which set it runs now with that version's number, is its listing among every app deployed (`listing/1`), and a copy
  of it is kept beside its files as `latest` (`record/1`). A deploy replaces the listing only if it's unchanged, so two
  deploys at once can't both be the app's next version, and first writes the version it replaces to
  `versions/<number>`, with when; only the live version and the one before keep their files
  (`prune/1`). Each deploy's set is its own
  (`deployment/2`), so one that goes back to an earlier version's files writes them again. `latest` names the files it was deployed from too, by their
  hash, its `source`, and the git repo it was deployed from, if it was, its `from`: as a lock file has it, where
  it was fetched from, the ref asked for, the commit and the hash of the files as deployed (`one deploy`). Each
  version after keeps its `from`, so one whose `source` isn't that hash was changed since. `trusted` says whether it's
  trusted: an untrusted app runs in a sandbox (`OneCore.Sandbox`). `ui` is the code of the UI library its client
  is built right for: the one it was built against, or a newer one that builds the same from its source
  (`built/1`). What a set of files says of itself once loaded is
  kept at `described/<its hash>`, for the servers that don't load it (`described/2`). A deploy writes a set, and
  what it describes, before it swaps the listing, which is what commits it (`keep/8`): one that stops before leaves a set
  no version names, which `prune/1` sweeps.
  """
  require Logger
  alias OneCore.{Bucket, BuildCache, Cache, Entrypoint}
  alias OneCore.Apps.{Listings, LoadedVersion, Version}
  alias OneCore.Apps.Version.{Compile, Description}

  @doc "Whose the app `artifact` is: a user, a group or the network."
  def whose(artifact), do: String.replace_suffix(artifact, "/apps/" <> Path.basename(artifact), "")

  # Each deploy's set of files is its own, by an id named for the `latest` it read before it wrote anything, kept among
  # them as One Core's own file `deployment`, as `client/ui` is (`OneCore.Entrypoint`). `latest` never says the same
  # twice (its number and its prunes are counted), so no deploy writes files an earlier one that read another wrote,
  # which a prune may have chosen to remove (`prune/1`); and an app's first deploy, which read none, is the same set
  # for the same files on every network, so a server of another network on the machine loads what it was compiled to
  # (`OneCore.Apps.Version.Compile`).
  @deployment "deployment"

  @doc """
  Where the build of the app `artifact` named `code` keeps its files, ending in `/`: a build is named
  `<commit>.<generation>`, the commit it was built from and the listing's generation it was built at
  (`OneCore.Apps.Listings`), and kept at `commits/<commit>/<generation>/build/`. One built before builds were named so is
  named by its files' hash, and kept at `code/<hash>/`, until every app's moved.
  """
  def build(artifact, code) do
    case commit(code) do
      nil -> "#{artifact}/code/#{code}/"
      commit -> "#{artifact}/commits/#{commit}/#{generation(code)}/build/"
    end
  end

  @doc "What the build named `code` said of itself where it was loaded (`describe/1`)."
  def description_key(artifact, code) do
    case commit(code) do
      nil -> "#{artifact}/described/#{code}"
      commit -> "#{artifact}/commits/#{commit}/#{generation(code)}/description"
    end
  end

  @doc "The archive of the files the commit `commit` of the app `artifact` was deployed from, kept while it's live."
  def source_key(artifact, commit), do: "#{artifact}/commits/#{commit}/source.zip"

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
         {:ok, zip, _tag} <- Bucket.read(source_key(artifact, commit)) do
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
  An app's latest version as the bucket has it, its number and the set of files it runs, and the blob's tag.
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
  What the app `artifact`'s latest version says of itself: its `number`, `code`, `source` and, where the files came
  from a git repo, `from`. Empty if there's no such app.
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
  The app's own record of its latest version, `latest` among its files, written after its listing changes
  (`recorded/2`): it goes where its files go, aside with them when the app is deleted and back when it's restored
  (`copy/1`), and the servers of builds before 0.42.37 read it.
  """
  def record(artifact), do: "#{artifact}/latest"

  defp recorded(artifact, listed), do: Bucket.update(record(artifact), fn _was -> listed end)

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

  @doc "A deploy's `files`, with the id that makes its set of files its own (`keep/8`), from `was`, the app's `latest/1` it read."
  def deployment(files, was), do: Map.put(files, @deployment, Version.code(was))

  @doc """
  Commits a deploy: writes its set of files, as `deployment/2` made them, and what its `version` says of itself
  (`describe/1`), and makes it the app's next version, then prunes the app (`prune/1`). `files` are as the server
  keeps them, and `deployed` as they were deployed. `was` is the app's `latest` as the deploy read it before it wrote
  anything (`latest/1`): `latest` is replaced only if it's still that, so two deploys at once can't both be the app's
  next version, and one that a prune began after can't name what the prune removes. The version being replaced goes
  to the app's history first, so every version but the latest is there, and `from`, the git repo its files came
  from, is kept with it (`:stored` keeps what the version before said, and `nil` says they came from none), and
  whether it's `trusted`. Gives the version's number.
  """
  def keep(artifact, name, version, files, deployed, from, trusted, was) do
    code = Version.code(files)
    sources = if deployed != Map.delete(files, @deployment), do: deployed, else: %{}

    # The version being replaced goes to the history.
    history =
      with {before, code, _tag} <- was do
        replaced = JSON.encode!(%{code: code, replaced: System.os_time(:second)})
        [fn -> Bucket.write("#{artifact}/versions/" <> String.pad_leading("#{before}", 8, "0"), replaced) end]
      else
        nil -> []
      end

    # Each blob is written at once beside the others, as a bucket at an address takes a round trip for each.
    writes =
      [fn -> :ok = describe(version) end | history] ++
        for({path, text} <- files, do: fn -> Bucket.write("#{artifact}/code/#{code}/#{path}", text) end) ++
        for({path, text} <- sources, do: fn -> Bucket.write("#{artifact}/source/#{code}/#{path}", text) end)

    Stream.run(Task.async_stream(writes, & &1.(), max_concurrency: 16, timeout: :infinity))
    number = if was, do: elem(was, 0) + 1, else: 1
    source = Version.code(deployed)

    from =
      case from do
        :stored -> about(artifact)["from"]
        nil -> nil
        from -> Map.put(from, "hash", source)
      end

    next =
      %{number: number, code: code, source: source, from: from, trusted: trusted, ui: Entrypoint.library().code}
      |> Map.reject(&is_nil(elem(&1, 1)))
      |> JSON.encode!()

    wrote =
      with {_before, _code, tag} <- was do
        Bucket.replace(listing(artifact), next, tag)
      else
        nil -> Bucket.update(listing(artifact), &if(&1 && Listings.decoded(&1), do: {:error, :deployed}, else: next))
      end

    # Another deploy of this app got there first, or a prune began since this one read `latest`, and whoever asked
    # for this one hasn't seen it. What's pruned is nobody's to wait for.
    if wrote == :ok do
      forget([artifact])
      Task.Supervisor.start_child(OneCore.Asks, fn -> recorded(artifact, next) end)
      {:ok, number}
    else
      {:error, "#{name} was deployed by someone else just now. Look at it, and do this again."}
    end
  end

  @doc """
  Says that the client of the app `artifact`'s latest version is what this server's UI library builds from its source
  too, as its `latest` says by the code of the library (`ui`): replaced only if it's unchanged, so a deploy after
  it was read isn't undone. No version is made, so no server loads or reads anything. `:ok`, or not where it changed.
  """
  def built(artifact) do
    with {:ok, listed, tag} <- Bucket.read(listing(artifact)), %{} = version <- Listings.decoded(listed) do
      built = JSON.encode!(Map.put(version, "ui", Entrypoint.library().code))
      with :ok <- Bucket.replace(listing(artifact), built, tag), do: recorded(artifact, built)
    else
      _ -> :absent
    end
  end

  # Which of an app's versions keep their files: the live one, which every server runs, and the one before it, which
  # a server still moving to it may run, and a device open on it may still read. An app goes back further by being
  # deployed again from an earlier commit.
  @versions_kept 2

  @doc """
  Removes the files of the app `artifact`'s versions but the live one and the one before (`@versions_kept`), as the
  servers do once a day (`OneCore.Apps.Lifecycle`): the set each ran, the files it was deployed from and what it said of itself, and its entry in
  `versions/`. Nothing runs them, and nothing
  goes back to one: an app goes back by being deployed again. A set a kept version runs too stays. So do the sets no
  version names, as `git gc` removes what no ref reaches: what a deploy that failed, stopped or is still under way
  wrote. Gives how many blobs went.

  What it removes is chosen from one `latest`, which it replaces with itself, counted, before it removes anything:
  a deploy under way read `latest` before it wrote its set (`keep/8`), so its swap is refused and it names
  nothing removed, and every deploy after writes a set of its own that wasn't there to be chosen. One that finds
  `latest` changed meanwhile removes nothing: the deploy that changed it prunes after.
  """
  def prune(artifact) do
    with {:ok, json, tag} <- Bucket.read(listing(artifact)), %{"number" => _} = latest <- Listings.decoded(json) do
      history = Bucket.list("#{artifact}/versions/")
      replaced = Enum.zip_with(history, Bucket.read_all(history), fn blob, {:ok, text, _tag} -> {blob, replaced(text)} end)
      {old, retained} =
        Enum.split_with(replaced, fn {blob, _replaced} -> String.to_integer(Path.basename(blob)) <= latest["number"] - @versions_kept end)

      retained = MapSet.new([latest["code"] | Enum.map(retained, &elem(&1, 1)["code"])])

      gone =
        for(
          prefix <- ~w(code source described),
          blob <- Bucket.list("#{artifact}/#{prefix}/"),
          set(artifact, prefix, blob) not in retained,
          do: blob
        ) ++ Enum.map(old, &elem(&1, 0))

      counted = JSON.encode!(Map.update(latest, "pruned", 1, &(&1 + 1)))

      if gone != [] and Bucket.replace(listing(artifact), counted, tag) == :ok do
        recorded(artifact, counted)
        Stream.run(Task.async_stream(gone, &Bucket.remove/1, max_concurrency: 16, timeout: :infinity))
        length(gone)
      else
        0
      end
    else
      _ -> 0
    end
  end

  # An entry of `versions/`: the code of the version it replaced, and when. One written before they said when holds the
  # code alone, and was replaced longer ago than any kept.
  defp replaced(text) do
    case JSON.decode(text) do
      {:ok, %{"code" => _, "replaced" => _} = replaced} -> replaced
      _ -> %{"code" => text, "replaced" => 0}
    end
  end

  # The hash of the set a blob of `prefix` is in: `code/<hash>/<path>`, `source/<hash>/<path>`, `described/<hash>`.
  defp set(artifact, prefix, blob), do: blob |> String.replace_prefix("#{artifact}/#{prefix}/", "") |> String.split("/") |> hd()

  @doc """
  The versions in the bucket of the apps `artifacts` that are newer than the ones in `latest`: each one's
  app, its number, and the version loaded (`loaded/2`), which is the version described for one that waits here and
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
