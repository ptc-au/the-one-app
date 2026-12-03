defmodule OneCore.Tools.Apps do
  @moduledoc "One Core's own tools that deploy and update apps, and read and upload to them, as `OneCore.Tools` calls them, with their definitions in `OneCore.Tools.Definitions`."
  import OneCore.Tools.Helpers
  alias OneCore.{Artifact, Call, Hooks, Apps, User}
  alias OneCore.Apps.{Calls, Deploy, Lifecycle, Requires, Store, Version}

  # An app is its repo's owner's where that's a repo of the network's (`Deploy.owner/2`), and whoever's deployed it
  # otherwise. Deploying over one is changing it, and a new one runs for whoever can see it. Either way it's loaded where it will run.
  # An untrusted app runs on any server acting for whoever it's for whose machine has the sandbox's wall, the
  # network's among them (`OneCore.Apps.walled?/1`).
  @doc "Runs its tool `name` with `inputs`, as `OneCore.Tools.call/5` hands it on."
  # What's live is a commit: changes not committed are deployed only to a network being built (`:development`), as a
  # local network is, where they're tried before they're committed (19 Nov).
  def run("deploy", %{"name" => name} = inputs, {actor, subject}, forward, _request) do
    # An app from a repo of the network's is its repo's owner's, whoever deploys it.
    subject = Deploy.owner(subject, inputs["from"])
    principal = {actor, subject}

    if match?(%{"dirty" => true}, inputs["from"]) and not Application.get_env(:one_core, :development, false),
      do: raise("#{name} wasn't deployed: its files have changes not committed. Commit them, push, then deploy.")

    # The app it's a version of: the one `name` is for them, or another owner's deployed from the same repo and
    # folder, which it's the next version of (`Deploy.target/3`), where whoever asked may edit it.
    ours = "#{subject}/apps/#{name}"

    app =
      case Deploy.target(subject, name, inputs["from"]) do
        ^ours -> Apps.app(subject, name)
        same -> same
      end

    trusted = Map.get(inputs, "trusted", app == nil or Store.trusted?(app))
    runs(subject, trusted, forward)

    # Whoever may change its repo deploys it, as sharing the repo publishes it; an app from elsewhere (GitHub, another
    # network) is added by an owner of whoever it's for, and its next version deployed by an editor of it. Whether it
    # runs trusted, on its servers with their full access, is its owner's to switch, as `apps_trust` has it.
    repo = Deploy.repo(inputs["from"])

    cond do
      app != nil and trusted != Store.trusted?(app) -> reaches!(principal, app, "owner")
      repo != nil -> reaches!(principal, repo, "editor")
      app == nil -> reaches!(principal, subject, "owner")
      true -> reaches!(principal, app, "editor")
    end

    if app == nil and inputs["new"] != true, do: elsewhere!(principal, name)

    # Given its files, they're what's deployed; given only where they are, a commit of a git repo, the server fetches
    # that commit's.
    {files, from} =
      case inputs do
        %{"files" => files} -> {Store.received(files), Map.get(inputs, "from", :stored)}
        %{"from" => %{"source" => _} = from} -> fetched!(name, from, trusted, subject)
        _ -> raise "#{name} wasn't deployed: give its files, or the git repo and commit they're at (from)."
      end

    case Deploy.deploy(subject, name, files, from, trusted) do
      {:ok, number, warnings} ->
        %{
          name: name,
          version: number,
          trusted: trusted,
          requires: requires(Apps.running(subject)[name]),
          warnings: if(warnings == "", do: nil, else: warnings),
          listing: Version.listing(Apps.running(subject)[name])
        }

      {:error, why, details} ->
        throw({Call, {:refused, why, details}})

      {:error, why} ->
        raise why
    end
  end

  def run("code", %{"name" => name}, {_actor, subject} = principal, _pass, _request) do
    case Apps.running(subject) do
      %{^name => version} ->
        opens!(principal, version.artifact)
        %{files: Store.sent(Store.source(version.artifact, version.code))}

      _ ->
        raise "There's no app named #{name}"
    end
  end

  def run("apps", inputs, {_actor, subject}, _pass, _request) do
    owner = User.owner(subject)

    # A user's own, then those of the groups they're in, whose tools they call too (`OneCore.Apps.copies/1`), then
    # the network's.
    running =
      for at <- Enum.uniq(List.wrap(owner) ++ Hooks.groups(subject) ++ Apps.chain(subject)),
          {name, version} <- Enum.sort(Apps.versions([at])),
          inputs["name"] in [nil, name],
          do: {at, name, version.artifact}

    %{for: owner, apps: listed(running)}
  end

  def run("apps_update", %{"name" => name}, {_actor, subject} = principal, forward, _request) do
    app = updates!(principal, subject, name, forward)

    case Lifecycle.update(app) do
      {:ok, _number} -> about(subject, name, app)
      {:error, why} -> raise why
    end
  end

  # An app's trust is its owner's to switch, for everyone it runs for, where it's deployed again.
  def run("apps_trust", %{"name" => name, "trusted" => trusted}, {_actor, subject} = principal, forward, _request) do
    app = app!(subject, name)
    whose = Store.whose(app)
    runs(whose, trusted, forward)
    reaches!(principal, app, "owner")
    with {:error, why} <- Lifecycle.trust(app, trusted), do: raise(why)
    about(subject, name, app)
  end

  # A file sent this way lands in the app's own artifact, whoever's its calls for them reach (`Calls.whose/3`), under a
  # name nobody could guess.
  # A member uploads for a group or the network only as an editor of what the app made for them, as a tool that
  # changes something is called (`OneCore.Apps.Calls`).
  def run("upload", %{"app" => app}, {actor, subject} = principal, forward, _request) do
    with %{^app => version} <- Apps.running(subject),
         {installed, ^app} <- Apps.installed(subject, version.artifact) do
      if actor != nil and actor != subject, do: reaches!(principal, "#{subject}/made/#{app}", "editor")
      at(installed, forward)
      name = "uploads/" <> Base.encode16(:crypto.strong_rand_bytes(16), case: :lower)
      own = %Artifact{prefix: "#{Calls.whose(installed, version, subject)}/own/#{app}/"}
      Map.put(Artifact.link(own, name, :write), :upload, name)
    else
      _ -> raise "There's no app named #{app}"
    end
  end

  # Its data is made where its calls keep it, by a server acting for whoever it's installed for there, as `upload`'s is.
  def run("open", %{"name" => name} = inputs, {_actor, subject} = principal, forward, _request) do
    with %{^name => version} <- Apps.running(subject),
         {installed, ^name} <- Apps.installed(subject, version.artifact) do
      at(installed, forward)
      OneCore.Apps.Open.open(installed, name, version, principal, inputs["denied"] || [])
    else
      _ -> raise "There's no app named #{name}"
    end
  end

  defp requires(nil), do: %{}

  defp requires(version), do: version.requires

  # Has a server that runs an app of `owner`'s, `trusted` or not, run this call, if this one doesn't, since what it
  # deploys runs there (`OneCore.Apps.runs?/1`).
  defp runs(owner, trusted, forward) do
    cond do
      # A server behind the network builds nothing, as it would against what's older (`OneCore.Servers.behind?/0`).
      Apps.runs?(trusted) and OneCore.Servers.behind?() ->
        forward.({:running, owner, trusted})

      Apps.runs?(trusted) ->
        true

      true ->
        forward.({:running, owner, trusted})
    end
  end

  # Each app as `apps` lists it, with its version, trust and where it came from, read at once, and what runs for each
  # owner asked once for all of theirs, where it was asked three times for each (25 Nov: 1.2 s).
  defp listed(running) do
    latest = Enum.map(Task.async_stream(running, &Store.looked(elem(&1, 2)), max_concurrency: 16, timeout: :infinity), fn {:ok, about} -> about end)
    versions = Map.new(Enum.uniq(Enum.map(running, &elem(&1, 0))), &{&1, Apps.versions([&1])})

    for {{at, name, app}, about} <- Enum.zip(running, latest) do
      at
      |> about(name, app, about, versions[at])
      |> Map.merge(%{source: about["source"], from: about["from"], required_by: Requires.required_by(versions[at], name)})
    end
  end

  # The app `app`, by the name `name` it runs by for `owner`, with its version and trust, as a tool that changes it
  # answers.
  defp about(owner, name, app), do: about(owner, name, app, Store.about(app), Apps.versions([owner]))

  # `running` is what runs for `owner` (`OneCore.Apps.versions/1`).
  defp about(owner, name, app, about, running) do
    %{
      name: name,
      for: owner,
      app: app,
      version: about["number"],
      trusted: Store.trusted?(about),
      requires: requires(running[name]),
      platform: platform(running, name, app, about)
    }
  end

  # Whether an app's version runs on this server's platform: one running here does, and only one that doesn't is
  # read from what it said of itself.
  defp platform(running, name, app, about) do
    if is_map_key(running, name), do: %{state: :runs, why: nil}, else: Store.platform(name, app, about)
  end

  defp app!(owner, name), do: Apps.app(owner, name) || raise("There's no app named #{name} for #{owner}.")

  # The app `name` is for `owner`, whose update whoever asked may take: an owner of whoever the app is, or an editor
  # of it, since its update is for everyone it runs for. Its update is deployed where it is: on a server of whoever
  # the app is, which runs their apps where it's trusted.
  defp updates!(principal, owner, name, forward) do
    app = app!(owner, name)
    whose = Store.whose(app)
    runs(whose, Store.trusted?(app), forward)

    if reaches(principal, whose, "owner") != :ok,
      do: reaches!(principal, app, "editor")

    app
  end

  # Raises where an app named `name` runs for someone else whoever finds the new one is in, whose apps they find too: a new one would answer first for whoever it's deployed for, empty, as a second copy. That's the person
  # it's for, or for a group or the network, whoever asked.
  defp elsewhere!({actor, subject}, name) do
    finds = if match?("users/" <> _, subject), do: subject, else: actor
    member = &(Hooks.validate("reach", %{"who" => finds, "relation" => "member", "artifact" => &1}, {finds, &1}) == :ok)
    groups = for {"groups/" <> _ = group, %{^name => _}} <- Apps.installed(), member.(group), do: group
    others = for owner <- Enum.uniq([User.owner(finds), "network" | groups]), owner not in [nil, subject], do: owner

    case for(owner <- others, Apps.app(owner, name), do: owner) do
      [] ->
        :ok

      [owner | _] ->
        to = if owner == actor, do: "for yourself (no ONE_SUBJECT)", else: "for #{owner} (ONE_SUBJECT=#{owner})"

        raise "#{name} is #{owner}'s, so this would make a second, empty #{name} for #{subject} that answers " <>
                "first. To update the one there is, deploy it #{to}; to make a second one, say `new: true` (`--new`)."
    end
  end

  # Raises unless whoever asked may read an app's code: a `viewer` of it, or a member of the group or the network
  # that it's whoever's, as the apps that validate `reach` say. That's VISION's "what's
  # made is open to everyone inside once it's in use": what only its author has is theirs and whoever they share
  # it with, and taking it away from a group takes it away from them. Only its code is opened: what it keeps for
  # anyone is never the app's artifact, and is reached as ever.
  defp opens!(principal, app), do: with({:refuse, why} <- Lifecycle.opens(principal, app), do: raise(why))

  defp fetched!(name, from, trusted, subject) do
    case Lifecycle.fetch(name, from, trusted, Store.whose(Apps.app(subject, name) || "#{subject}/apps/#{name}")) do
      {:ok, files, from} -> {files, from}
      {:error, why} -> raise "#{name} wasn't deployed: #{why}"
    end
  end
end
