defmodule OneCore.Apps.Lifecycle do
  @moduledoc """
  What takes an app to a newer version, for everyone it runs for: the network's own apps to the core's build as each
  server starts on one (`update_core_apps/0`), an app deployed from a git repo to its branch's latest commit (`update/1`),
  and an app to trusted or untrusted (`trust/2`). Nothing is installed: an app runs for whoever can see it
  (`OneCore.Apps.Visible`).

  A newer version is a newer commit of the git repo an app was deployed from. Nothing watches a repo: it's taken when
  someone deploys it, or presses Update (`update/1`), which deploys the latest commit of its branch. A failed update
  leaves the version that ran running.

  It's a GenServer only for the clock: once a day it prunes the apps this server takes (`OneCore.Apps.Store.prune/1`), and
  the containers' images none of them names (`OneCore.Container.Image.prune/0`).
  """
  use GenServer
  require Logger
  require OpenTelemetry.Tracer, as: Tracer
  alias OneCore.{Bucket, Hooks, Server, Servers}
  alias OneCore.Call.State
  alias OneCore.Apps
  alias OneCore.Apps.{Deploy, Git, Store}

  @network "network"
  @day :timer.hours(24)

  def start_link(_), do: GenServer.start_link(__MODULE__, nil, name: __MODULE__)

  @impl true
  def init(nil) do
    Git.forget_kept()
    Process.send_after(self(), :daily, :timer.minutes(5))
    {:ok, nil}
  end

  @impl true
  def handle_info(:daily, state) do
    Process.send_after(self(), :daily, @day)

    # One of the servers that take each app removes what its versions before the last two kept.
    Task.start(fn ->
      for %{app: artifact, trusted: trusted} = app <- Deploy.deployed(), takes?(app), Servers.first?(Apps.servers(trusted)),
          do: Store.prune(artifact)

      # And the containers' images none of what's kept names, which one of them removes.
      if Servers.first?(Apps.servers(true)), do: OneCore.Container.Image.prune()
    end)

    {:noreply, state}
  end

  # Where the core is published, whose releases a new network's first server is installed from, with the apps at the
  # same commit.
  @core "https://github.com/ptc-au/the-one-app"

  @doc """
  Makes a new network of `who`, its first owner, on its first server, installed from the core's releases, as
  `one serve on` installs it (`clients/cli/src/serving.rs`): every app of the core at this server's commit is deployed
  for the network (`update_core_apps/0`), where it runs for everyone, and then `who` is its owner
  (`make_first_owner/1`). A network that has a first owner has nothing done: `:ok`, or `{:error, why}`.
  """
  def found(who) do
    if OneCore.User.first_owner() == nil and Servers.here?("network") do
      with :ok <- update_core_apps(), do: make_first_owner(who)
    else
      :ok
    end
  end

  @doc """
  Takes what the network runs to the build this server is on, once it's up, as it starts on one, and again as it takes
  each in place (`OneCore.Release.switch/2`), one after another: an installed server of a network takes its core apps
  to it (`update_core_apps/0`), before it builds again what was built against another UI library (`Deploy.rebuild/0`),
  which those then aren't: the two would otherwise deploy the same app at once, and one of them be refused. One that
  fails is logged, and the next build is taken all the same.
  """
  def take_builds do
    Registry.register(OneCore.Waiting, :switched, nil)
    Server.await_up()
    take_each()
  end

  defp take_each do
    Task.yield(Task.Supervisor.async_nolink(OneCore.Asks, &took_build/0), :infinity)
    receive do: (:switched -> take_each())
  end

  defp took_build do
    if Application.get_env(:one_core, :installed, false) and !Application.get_env(:one_core, :first_owner) do
      with {:error, why} <- update_core_apps(), do: Logger.error(why)
    end

    Deploy.rebuild()
  end

  @doc """
  Takes the network's core apps to this server's build, as each of its servers starts on one: every app of the core
  at the build's commit is deployed for the network from git, as their author publishes them, and taken by whatever
  has it, as an update is (`update/1`). So a release of the core is a release of its apps to every
  network, with nothing told which networks there are. Only a server on the network's latest build does it, and
  only for an app that isn't deployed yet, was deployed with no commit, or was deployed from a commit this one has
  whose folder changed since: one deployed from a newer commit is never taken back. `:ok`, or `{:error, why}`.
  """
  def update_core_apps do
    [_version, metadata] = String.split(OneCore.Builds.build(), "+", parts: 2)
    [_count, short | _] = String.split(metadata, ".")
    # By the count of commits, as the list read may be one from up to a minute before, which a server that took its
    # build in that minute found older than its own, and so took none of its apps (4 Dec, git-repos at 0.49.51+6981).
    latest = OneCore.Builds.latest()["server-code"]["build"]

    with true <- Servers.here?("network") and (latest == nil or OneCore.Builds.count(latest) <= OneCore.Builds.count(OneCore.Builds.build())),
         :ok <- Git.fetch(@core, true, &update_core_apps(&1, short)) do
      :ok
    else
      false -> :ok
      {:error, why} -> {:error, "The core's apps weren't taken to #{short}: #{why}"}
    end
  end

  defp update_core_apps(copy, short) do
    with {:ok, commit} <- Git.commit(copy, short),
         # One of the network's servers does it for each build, and the others leave it to that one: two deploying
         # the same app at once, one of them was refused. It's the claim the network's apps are built again under
         # (`Deploy.rebuild/0`), which the same server does next, so neither races the other.
         true <- Servers.claims?("network/rebuild", OneCore.Builds.build()),
         {:ok, files} <- Git.files(copy, commit, "apps") do
      from = %{"source" => @core, "ref" => nil, "commit" => commit}
      folders = Enum.group_by(files, &hd(Path.split(elem(&1, 0))), fn {path, data} -> {Path.relative_to(path, hd(Path.split(path))), data} end)

      Deploy.at_once(folders, fn {name, files} ->
        if behind?(copy, name, commit) do
          case Deploy.deploy("network", name, Map.new(files), from, true) do
            {:ok, _commit, _warnings} -> Logger.info("#{name} is deployed for the network at the core's #{short}")
            failed -> Logger.error("#{name} wasn't deployed for the network at the core's #{short}: #{inspect(failed)}")
          end
        end
      end)

      :ok
    else
      false -> :ok
      {:error, why} -> {:error, why}
    end
  end

  # Whether the network's core app `name` is behind the core at `commit`, as `update_core_apps/0` says.
  defp behind?(copy, name, commit) do
    case Store.about("network/apps/#{name}") do
      about when about == %{} -> true
      %{"from" => %{"commit" => was}} when is_binary(was) ->
        was != commit and not Git.ancestor?(copy, commit, was) and Git.tree(copy, was, "apps/#{name}") != Git.tree(copy, commit, "apps/#{name}")
      _deployed_with_no_commit -> true
    end
  end

  @doc """
  Makes the user `who` the network's first owner, which a network gets once: `:ok`, or `{:error, why}`. The network's
  apps run for it as they're deployed (`update_core_apps/0`), so the apps that validate `owner` are asked once it's
  written: the one that keeps who may do what writes it down, and the one that signs people in says where they join.
  Doing it again for the same user finishes what an earlier try left undone.
  """
  def make_first_owner(who) do
    with :ok <- OneCore.User.user(who) do
      wrote = Bucket.write("network/owner", who)
      Servers.invalidate()

      if wrote == :ok or OneCore.User.first_owner() == who do
        Server.notify_servers(["network"])

        case Hooks.validate("owner", %{"who" => who}, {nil, "network"}) do
          {:refuse, why} -> {:error, why}
          :ok -> :ok
        end
      else
        {:error, "The network's first owner is #{OneCore.User.first_owner()}"}
      end
    else
      {:error, why} -> {:error, "The network's first owner is a user. #{why}"}
    end
  end

  defp stage(text), do: State.stage(State.id(), text)

  # An app's name where a person reads it.
  defp title(artifact, name) do
    with {_generation, code, _tag} <- Store.latest(artifact),
         {:ok, version} <- Store.described(artifact, code),
         title when is_binary(title) <- version.title,
         do: title,
         else: (_ -> name)
  end

  @doc """
  The files of the app `name` at a git repo's commit, as a deploy takes them: `from` says the repo (`source`), the
  `commit`, or the `ref` whose commit it is (the repo's default branch where neither is given), and the app's folder
  in it (`path`): the repo itself where it has a `SKILL.md`, and `apps/<name>` otherwise, as a monorepo of apps has it.
  It's fetched as an app that's `trusted` or not would be (`OneCore.Apps.Git`), for `whose`, whose apps give a repo
  of the network's. `{:ok, files, from}`, with `from` naming the commit and the folder, or `{:error, why}`.
  """
  def fetch(name, %{"source" => source} = from, trusted, whose) do
    Tracer.with_span "deploy fetch" do
      Git.fetch(source, trusted, &bundle(&1, whose), &files(&1, name, from))
    end
  end

  defp files(copy, name, %{"source" => source} = from) do
    with {:ok, commit} <- Git.commit(copy, from["commit"] || from["ref"]),
         path = from["path"] || folder(copy, commit, name),
         {:ok, files} when files != %{} <- Git.files(copy, commit, path),
         {:ok, roots} <- Git.roots(copy, commit) do
      # A ref that's the commit itself, as a deploy that goes back to one names it, is no branch to update along.
      from = if from["ref"] == commit, do: Map.delete(from, "ref"), else: from
      from = Map.merge(from, %{"commit" => commit, "path" => path, "root" => hd(roots)})
      fork = fork(copy, roots, Store.repo(from), path)
      {:ok, files, if(fork, do: Map.put(from, "fork", fork), else: from)}
    else
      {:ok, %{}} -> {:error, "#{source} has no app at #{from["path"] || "apps/#{name}"} in #{from["commit"] || from["ref"] || "its default branch"}"}
      {:error, why} -> {:error, why}
    end
  end

  # An app's folder in a repo: the repo itself where it has a `SKILL.md`, and `apps/<name>` otherwise.
  defp folder(copy, commit, name), do: if(match?({:ok, _}, Git.tree(copy, commit, "SKILL.md")), do: "", else: "apps/#{name}")

  # The app a repo's app is a fork of, by its artifact, as GitHub has a fork: an app of another
  # repo, itself no fork, at the same folder of a repo whose history this one's shares, by their first commit, or for
  # one deployed before that was kept, by its commit being in this one's history, which git is asked of all at once.
  # `nil` for none.
  defp fork(copy, roots, repo, path) do
    apps =
      for %{repo: theirs, from: %{"commit" => _} = from} = app <- Deploy.deployed(),
          theirs not in [nil, repo] and from["fork"] == nil and from["path"] in [nil, path],
          do: app

    present = Git.present(copy, for(%{from: from} <- apps, from["root"] == nil, do: from["commit"]))

    Enum.find_value(apps, fn %{from: %{"commit" => commit} = from} = app ->
      shared = if from["root"], do: from["root"] in roots, else: commit in present
      if shared and (from["path"] || folder(copy, commit, Path.basename(app.app))) == path, do: app.app
    end)
  end

  # A git source that's a repo an app holds, as the network's Git Repos does, as the bundle it gives for `whose`, the
  # app deployed from it (the hook `source`).
  defp bundle(source, whose) do
    case Hooks.collect("source", %{"source" => source}, {nil, whose}) do
      {:ok, parts, failed} when map_size(parts) == 0 ->
        {:error, "Nothing here gives #{source}#{Enum.map_join(failed, fn {app, why} -> "; #{app}: #{why}" end)}"}

      {:ok, parts, _failed} ->
        {:ok, Base.decode64!(hd(Map.values(parts))["bundle"])}
    end
  end

  @doc """
  Updates the app `artifact` to the latest commit of its git repo's branch, or of the ref it was deployed from
  (Update), for everyone it runs for: it's deployed as `one deploy <git url>` would. Nothing watches a repo, so it's
  this or a deploy that brings a newer build. Gives its commit, or `{:error, why}`.
  """
  def update(artifact) do
    whose = Store.whose(artifact)
    name = Path.basename(artifact)
    about = Store.about(artifact)

    with %{"source" => _} = from <- about["from"] || {:error, "#{name} wasn't deployed from a git repo, so it has nothing to update from."},
         stage("Getting #{title(artifact, name)}'s code"),
         {:ok, files, latest} <- fetch(name, Map.delete(from, "commit"), Store.trusted?(about), whose),
         true <- latest["commit"] != from["commit"] || {:error, "#{name} is up to date: #{from["source"]} has nothing newer."},
         {:ok, commit, _warnings} <- Deploy.deploy(whose, name, files, latest, :stored) do
      {:ok, commit}
    else
      {:error, why, _details} -> {:error, why}
      {:error, why} -> {:error, why}
    end
  end

  @doc """
  Whether whoever asked may read an app's code: a `viewer` of it, or a member of the group or the network that it's
  whoever's, as the apps that validate `reach` say. That's VISION's "what's made is open to everyone inside once it's
  in use": what only its author has is theirs and whoever they share it with. Only its code is opened: what it keeps
  for anyone is never the app's artifact. Nothing is asked of what's their own. `:ok`, or `{:refuse, why}`.
  """
  def opens({actor, _subject} = principal, app) do
    reach = fn relation, artifact -> Hooks.validate("reach", %{"who" => actor, "relation" => relation, "artifact" => artifact}, principal) end

    with false <- artifact_of?(actor, app),
         {:refuse, why} <- reach.("viewer", app) do
      whose = OneCore.User.owner(app)
      shared = whose == @network or match?("groups/" <> _, whose)
      member = shared and Hooks.validate("reach", %{"who" => actor, "relation" => "member", "artifact" => whose}, {actor, whose}) == :ok
      if member, do: :ok, else: {:refuse, why}
    else
      true -> :ok
      :ok -> :ok
    end
  end

  defp artifact_of?(nil, _app), do: false
  defp artifact_of?(actor, app), do: app == actor or String.starts_with?(app, actor <> "/")

  @doc """
  Whether this server takes the app `artifact`'s updates: it acts for whoever it is, and runs their apps where
  it's trusted. An app as everyone's deployed apps list it (`OneCore.Apps.Deploy.deployed/0`) says whether it's
  trusted, which isn't read again.
  """
  def takes?(%{trusted: trusted}), do: Apps.runs?(trusted)
  def takes?(artifact), do: takes?(%{app: artifact, trusted: Store.trusted?(artifact)})
end
