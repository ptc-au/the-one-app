defmodule GitHubSync do
  @moduledoc """
  GitHub Sync: every repo its GitHub App's installation reaches, kept in the network's Git Repos and in step with
  GitHub, which stays the one source of truth. It reaches GitHub as a GitHub App, made with GitHub's manifest flow
  (`connect`), whose private key the network's Vault keeps, and installed on an organisation for the repos chosen
  there. A repo made with `create` is made on GitHub by the app, so its installation reaches it at once.

  - GitHub to the network: as GitHub says a repo was pushed to, at the app's webhook (`webhook/2`), and each hour
    (`sync`), as GitHub doesn't send a delivery that failed again (`checks/assumptions.exs`), each repo whose refs moved
    on GitHub since it last synced (a conditional request, `GitHub.moved/4`), and each one that hasn't synced for an
    hour, is fetched and its branches and tags pushed into the network's repo of the same name, made the first time,
    through Git Repos' own `git` tool, as any push is. A repo the installation no longer reaches stops syncing, and its
    repo in the network stays as it was. Nothing asks GitHub each minute, which kept the network's server awake every
    minute of the night for nothing (4 Dec).
  - The network to GitHub: Git Repos asks this app before it keeps any change to a synced repo's refs
    (`git-repos.push`), which goes to GitHub first and is kept only if GitHub took it, so its branch rules hold and
    what it refuses is refused in its words. A pull request (`refs/pull/<name>`) is the branch `pull/<name>` on GitHub
    with a pull request from it, and is merged there.

  Who pushes is Git Repos' sharing, and this adds nothing to it.
  """
  @behaviour OneCore.App
  require Logger
  alias OneCore.{Artifact, Cache, Call}
  alias GitHubSync.GitHub

  # The Vault item that keeps the GitHub App's private key.
  @item "GitHub Sync"
  @zero GitHub.zero()
  # How long an installation's token is kept (GitHub's are good for an hour), and how long a repo that's moved on GitHub
  # no more goes before it's synced again anyway, in milliseconds.
  @token_kept :timer.minutes(45)
  @resync :timer.hours(1)

  @impl true
  def icon, do: "client/icon.svg"

  # What it keeps is the network's, one for everyone: which app it is, and when each repo last synced.
  @impl true
  def own, do: :network

  @impl true
  def requires do
    %{
      "core" => ">= 0.37.184",
      "database" => "to keep when it last synced",
      "git-repos" => "to keep each GitHub repo in your network",
      "vault" => "to keep its GitHub App's key"
    }
  end

  @impl true
  def settings, do: [%{in: "app", component: "repos"}]

  @impl true
  def hooks, do: ["git-repos.push"]

  @impl true
  def jobs, do: [%{tool: "sync", every: 3600}]

  @impl true
  def tools do
    synced = %{
      type: "object",
      properties: %{
        github: %{type: "string", description: "The repo on GitHub: owner/name"},
        repo: %{type: "string", description: "The repo in the network, as Git Repos names it"},
        synced: %{type: ["integer", "null"], description: "When it last synced, in milliseconds since 1970"},
        error: %{type: ["string", "null"], description: "Why its last sync failed, if it did"}
      },
      required: ["github", "repo", "synced", "error"]
    }

    [
      %{
        name: "connect",
        description:
          "Makes this network's GitHub App from the code GitHub's manifest flow sends back and keeps its key in the network's Vault. Every repo it's installed on then syncs. Only the network's owners connect it",
        inputs: %{
          type: "object",
          properties: %{code: %{type: "string", description: "The code GitHub sent back once the app was made"}},
          required: ["code"]
        },
        outputs: %{
          type: "object",
          properties: %{
            app: %{type: "string", description: "The GitHub App's slug"},
            install: %{type: "string", description: "Where it's installed on its organisation, choosing the repos that sync"}
          },
          required: ["app", "install"]
        }
      },
      %{
        name: "repos",
        read_only: true,
        description: "Which GitHub repos sync with the network, and when each last synced",
        inputs: %{type: "object", properties: %{}},
        outputs: %{
          type: "object",
          properties: %{
            app: %{type: ["string", "null"], description: "The GitHub App's slug, or null before it's connected"},
            org: %{type: ["string", "null"], description: "The GitHub organisation it's installed on"},
            repos: %{type: "array", items: synced}
          },
          required: ["app", "org", "repos"]
        }
      },
      %{
        name: "create",
        description:
          "Makes a repo on GitHub, in the organisation the app is installed on, and syncs it: it's in the network's Git Repos at once, to push to. Only the network's owners make one",
        inputs: %{
          type: "object",
          properties: %{
            name: %{type: "string", description: "Lowercase letters, digits, - and _, like notes"},
            private: %{type: "boolean", description: "Whether only those it's shared with on GitHub see it. True unless said"}
          },
          required: ["name"]
        },
        outputs: synced
      },
      %{
        name: "sync",
        task_support: :optional,
        description: "Brings every synced repo up to date with GitHub now, as GitHub's webhook and an hourly sync do",
        inputs: %{type: "object", properties: %{}},
        outputs: %{type: "object", properties: %{repos: %{type: "array", items: synced}}, required: ["repos"]}
      }
    ]
  end

  @impl true
  def hook("git-repos.push", %{"repo" => repo} = about, call) do
    case {connected(call), record(call, repo)} do
      {app, %{"github" => full}} when app != nil -> push_through(call, app, full, about)
      _ -> :ok
    end
  end

  @impl true
  def call("connect", %{"code" => code}, call) do
    if not Call.owns?(%{call | subject: "network"}),
      do: raise(OneCore.Call.Refused, "Only the network's owners connect it to GitHub.")

    made = GitHub.convert(call, code)
    vault = Call.app(call, "vault")
    vault.keep(call, @item, %{"private_key" => made["pem"]}, ["api.github.com"])

    app = %{"id" => made["id"], "slug" => made["slug"], "org" => made["owner"]["login"]}
    Artifact.update(call.own, "app.json", fn _ -> JSON.encode!(app) end)
    hooked(call, app)
    %{app: app["slug"], install: "https://github.com/apps/#{app["slug"]}/installations/new"}
  end

  def call("repos", _inputs, call) do
    app = connected(call)
    %{app: app && app["slug"], org: app && app["org"], repos: records(call)}
  end

  def call("create", %{"name" => name} = inputs, call) do
    if not Call.owns?(%{call | subject: "network"}),
      do: raise(OneCore.Call.Refused, "Only the network's owners make a repo on GitHub.")

    if not (name =~ ~r/^[a-z0-9][a-z0-9_-]{0,63}$/),
      do: raise(OneCore.Call.Refused, "A repo's name is lowercase letters, digits, - and _, starting with a letter or digit.")

    app = connected(call) || raise(OneCore.Call.Refused, "GitHub Sync isn't connected to GitHub yet.")
    token = token(call, app)
    full = GitHub.create(call, token, app["org"], name, Map.get(inputs, "private", true))
    synced(call, token, full, nil, moved(call, token, full, nil))
  end

  def call("sync", _inputs, call) do
    case connected(call) do
      nil ->
        %{repos: []}

      app ->
        hooked(call, app)
        token = token(call, app)
        fulls = GitHub.repos(call, token)
        repos = MapSet.new(fulls, &repo/1)
        before = records(call)

        # A repo the installation no longer reaches stops syncing.
        gone = for %{"repo" => repo} <- before, repo not in repos, do: Artifact.remove(call.own, "repos/" <> repo)

        # A sync in which nothing moved on GitHub asks it only whether anything did, of every repo at once.
        known = Map.new(before, &{&1["repo"], &1})
        moves = fulls |> Task.async_stream(&moved(call, token, &1, known[repo(&1)]), timeout: :infinity) |> Enum.map(fn {:ok, moved} -> moved end)
        synced = for {full, moved} <- Enum.zip(fulls, moves), do: synced(call, token, full, known[repo(full)], moved)
        kept = if gone == [] and Enum.all?(synced, &(&1 == :unchanged)), do: before, else: records(call)
        # Only a sync that changed what a screen shows says so: one every minute that changed only when each repo
        # last synced told every client every minute (3 Dec: 8,000 a week on the owner's Mac).
        if unsynced(before) != unsynced(kept), do: Call.changed(call)
        %{repos: kept}
    end
  end

  defp unsynced(records), do: Enum.map(records, &Map.delete(&1, "synced"))

  # What GitHub sends the app's webhook (`hooked/2`): a push, as to a branch or a tag made or deleted, has it sync then.
  # Whoever has the address could send it, and all it does is sync, which reads only what GitHub says.
  @impl true
  def webhook(call, %{method: "POST", name: "github", headers: headers}) do
    event = Enum.find_value(headers, fn {name, value} -> String.downcase(name) == "x-github-event" && value end)
    if event in ["push", "create", "delete", "installation_repositories"], do: Task.start(fn -> call("sync", %{}, call) end)
    {:ok, %{status: 202, headers: [], body: ""}}
  end

  def webhook(_call, _request), do: {:ok, %{status: 405, headers: [], body: ""}}

  # The GitHub App's webhook, pointed at this app's, once: its address is kept with the app (`app.json`), where a new one
  # is made only for an app that has none yet. GitHub sends it only the events the app subscribes to, which are chosen in
  # the app's settings on GitHub: `push`. A push may wait for the next hourly sync while the server sleeps, so its address
  # says `?background` (the edge's `mcp.ts`): it doesn't wake one. An app hooked before that is pointed at a new address.
  defp hooked(_call, %{"hook" => "background"}), do: :ok

  defp hooked(call, app) do
    url = Application.fetch_env!(:one_core, :address) <> Call.webhook(call, "github") <> "?background"
    GitHub.hook(call, app["id"], signer(%{call | actor: nil, subject: call.for}), url)
    Artifact.update(call.own, "app.json", fn _ -> JSON.encode!(Map.put(app, "hook", "background")) end)
  end

  # Whether GitHub's refs of `full` moved since it last synced, `was` being its record (`GitHub.moved/4`): `:unchanged`,
  # `{:moved, etag}`, or `{:error, why}`. A repo that isn't kept, or whose last sync failed, has moved whatever GitHub says.
  defp moved(call, token, full, was) do
    GitHub.moved(call, token, full, if(was && was["error"] == nil, do: Cache.get(__MODULE__, {:refs, full})))
  rescue
    error -> {:error, error}
  end

  # Syncs one repo, making it in the network the first time, if its refs moved on GitHub (`moved/3`), and keeps how that
  # went. Gives its record, or `:unchanged`.
  defp synced(call, token, full, was, moved) do
    repo = repo(full)

    try do
      case moved do
        {:error, error} ->
          raise error

        :unchanged ->
          :unchanged

        {:moved, etag} ->
          if was == nil and not Enum.any?(Call.tool(call, "git-repos", "list", %{})["repos"], &(&1["repo"] == repo)),
            do: Call.tool(call, "git-repos", "create", %{"name" => name(full)})

          pull(call, token, full, repo)
          Cache.put(__MODULE__, {:refs, full}, etag, @resync)
          kept(call, repo, %{"github" => full, "repo" => repo, "synced" => now(), "error" => nil})
      end
    rescue
      error ->
        Logger.warning("github-sync: #{full} didn't sync: #{Exception.message(error)}")
        kept(call, repo, %{"github" => full, "repo" => repo, "synced" => was && was["synced"], "error" => Exception.message(error)})
    end
  end

  defp kept(call, repo, record) do
    Artifact.update(call.own, "repos/" <> repo, fn _ -> JSON.encode!(record) end)
    record
  end

  # GitHub's branches and tags, pushed into the network's repo where they differ, through Git Repos' `git` tool as
  # git itself would push them: each from where the network has it.
  defp pull(call, token, full, repo) do
    network = advertised(call, repo)

    {commands, pack} =
      GitHub.mirrored(call, full, token, fn folder ->
        github = GitHub.refs(folder)
        theirs = Map.filter(network, fn {ref, _} -> String.starts_with?(ref, ["refs/heads/", "refs/tags/"]) end)

        commands =
          for ref <- Enum.uniq(Map.keys(github) ++ Map.keys(theirs)), github[ref] != theirs[ref],
              do: {theirs[ref] || @zero, github[ref] || @zero, ref}

        wants = for {_old, new, _ref} <- commands, new != @zero, uniq: true, do: new
        {commands, if(wants == [], do: "", else: GitHub.pack(folder, wants, Enum.uniq(Map.values(network))))}
      end)

    if commands != [] do
      [first | rest] = for {old, new, ref} <- commands, do: "#{old} #{new} #{ref}"
      body = IO.iodata_to_binary([GitHub.pkt(first <> "\0report-status\n"), Enum.map(rest, &GitHub.pkt(&1 <> "\n")), "0000", pack])
      {:blob, _type, report} = Call.tool(call, "git-repos", "git", %{"repo" => repo, "path" => "git-receive-pack", "body" => Base.encode64(body)})
      refused = for "ng " <> refused <- GitHub.pkt_lines(report), do: refused
      if refused != [], do: raise("the network refused #{Enum.join(refused, "; ")}")
    end
  end

  # The refs of the network's repo, as a push is told them first.
  defp advertised(call, repo) do
    {:blob, _type, advertised} = Call.tool(call, "git-repos", "git", %{"repo" => repo, "path" => "info/refs?service=git-receive-pack"})
    GitHub.advertisement(advertised)
  end

  # A change to a synced repo goes to GitHub first: each ref only from where GitHub has it, which is where the network
  # has it, all or none. One GitHub has already, as what `sync` brings, has nothing to send.
  defp push_through(_call, _app, full, %{"merge" => pull_request}) when is_binary(pull_request),
    do: {:refuse, "#{pull_request} is merged on GitHub, where it's the pull request from pull/#{pull_request}: https://github.com/#{full}/pulls"}

  defp push_through(call, app, full, %{"updates" => updates} = about) do
    token = token(call, app)
    github = GitHub.advertised(call, token, full)

    moved =
      for %{"ref" => ref, "old" => old, "new" => new} <- updates,
          to = github_ref(ref),
          at = github[to] || @zero,
          at != new,
          do: {at, old, new, to}

    cond do
      moved == [] ->
        :ok

      Enum.any?(moved, fn {at, old, _new, _to} -> at != old end) ->
        {:refuse, "fetch first: it moved on GitHub since you fetched"}

      true ->
        pack = about["pack"] && Base.decode64!(about["pack"])

        case GitHub.receive_pack(call, token, full, for({at, _old, new, to} <- moved, do: {at, new, to}), pack) do
          :ok ->
            for {_at, _old, new, "refs/heads/pull/" <> name} <- moved, new != @zero,
                do: pull_request(call, token, full, about, name, new)

            :ok

          {:no, why} ->
            {:refuse, "GitHub refused it: #{why}"}
        end
    end
  end

  # A pull request in Git Repos is one on GitHub from its branch, which says who opened it and where.
  defp pull_request(call, token, full, %{"repo" => repo, "by" => by}, name, tip) do
    %{"people" => [person]} = Call.tool(call, "sign-in", "people", %{"users" => [by]})
    body = "Opened by #{person["called"] || by} as `#{name}` in Git Repos (`#{repo}`)."
    GitHub.pull_request(call, token, full, "pull/" <> name, GitHub.subject(call, token, full, tip), body)
  end

  # Where a ref of Git Repos' is on GitHub: a pull request's is its branch.
  defp github_ref("refs/pull/" <> name), do: "refs/heads/pull/" <> name
  defp github_ref(ref), do: ref

  # The app's key is the network's, in its Vault, and the app uses it as the network, as its jobs run, whoever's push
  # it's passing on: who may push is Git Repos' to say, before it asks.
  defp token(call, app) do
    network = %{call | actor: nil, subject: call.for}

    Cache.fetch(__MODULE__, {:token, app["id"]}, fn ->
      token = GitHub.token(call, app["id"], app["org"], signer(network))
      {:commit, token, expire: @token_kept}
    end)
  end

  # What signs the app's JSON Web Tokens: its key, in the network's Vault, which the network's edge signs with, so no
  # server holds it (`Vault.jwt/4`).
  defp signer(network), do: &Call.app(network, "vault").jwt(network, @item, "private_key", &1)

  # The GitHub App this network made, once it's connected.
  defp connected(call) do
    case Artifact.read(call.own, "app.json") do
      {:ok, data, _tag} -> JSON.decode!(data)
      :absent -> nil
    end
  end

  defp record(call, repo) do
    case Artifact.read(call.own, "repos/" <> repo) do
      {:ok, data, _tag} -> JSON.decode!(data)
      :absent -> nil
    end
  end

  defp records(call) do
    keys = Artifact.list(call.own, "repos/")
    for {:ok, data, _tag} <- Artifact.read_all(call.own, keys), do: JSON.decode!(data)
  end

  defp repo(full), do: "network/made/git-repos/" <> name(full)

  # A GitHub repo's name in the network: as Git Repos names repos, lowercase letters, digits, - and _.
  defp name(full),
    do: full |> String.split("/") |> List.last() |> String.downcase() |> String.replace(~r/[^a-z0-9_-]+/, "-") |> String.trim("-")

  defp now, do: System.system_time(:millisecond)
end
