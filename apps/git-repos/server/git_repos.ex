defmodule GitRepos do
  @moduledoc """
  Git Repos: git hosting for people and their agents. A repo is an artifact, a person's, a group's or the network's,
  shared as anything is with relation tuples: a `viewer` clones and fetches it and opens pull requests, and an
  `editor` pushes to it and merges or closes pull requests. What it is in the bucket is `GitRepos.Mirror`'s.

  Git reaches a repo from a person's devices through `one`, which is git's remote helper for `one::` addresses
  (`git clone one::users/alice/made/git-repos/notes`): it runs git's own HTTP transport, and carries each of its
  requests to a server as a call of the tool `git`, signed as every call of the device is. So git needs no
  password, and works wherever the device reaches a server.

  A pull request is a push to `refs/pull/<name>` by anyone who may read the repo. The repo's editors
  merge it into the branch it's for, or close it.
  """
  @behaviour OneCore.App
  require Logger
  alias OneCore.{Artifact, Call}
  alias GitRepos.{Mirror, Wire}

  @zero Mirror.zero()
  @repo ~r{^(users/[^/]+|groups/[^/]+|network)/made/git-repos/[a-z0-9][a-z0-9_-]*$}
  # Larger than this, what git sends or is answered goes through the bucket instead of in the call.
  @inline 4_194_304
  # How long an answer kept in the bucket for git to fetch is kept.
  @responses_ttl :timer.minutes(10)
  # The most of a file that's shown, and of a commit's changes.
  @shown 1_048_576
  @page 25
  # A repo that's removed goes to Recently Deleted, which keeps it for 30 days (`SoftDelete`), and tells this app what became
  # of it, so `list` leaves out what's in Recently Deleted.
  @impl true
  def icon, do: "client/icon.svg"

  @impl true
  def requires,
    do: %{"core" => ">= 0.35.34", "software-update" => "to know what the network's own program is called, which owns its repos"}

  # Every repo is listed in one index, the network's, which a call reads and writes whoever it's for, so what it
  # keeps is whoever Git Repos is deployed for's, and it runs on their servers.
  @impl true
  def own, do: :network

  @impl true
  def hooks, do: ["soft-delete.moved", "permissions.transferred", "source", "renamed"]

  # A repo kept in step with another host, as GitHub Sync keeps one with GitHub, has its say on each change before
  # it's kept, as a git server's pre-receive hook has: there, the change goes to the host first.
  @impl true
  def offers,
    do: [
      %{
        name: "push",
        kind: :validate,
        description:
          "A repo's refs are about to change, by a push, a merge or a pull request closed: `repo`, `by` whom, " <>
            "`updates` (each `ref`, `old` and `new` sha, `new` all zeros where the ref goes), the push's `pack` " <>
            "as base64 (thin, against what the repo has; `nil` where nothing was sent), and `merge`, the pull " <>
            "request a merge takes. Refusing refuses every one of them, and git is told why"
      }
    ]

  @impl true
  def entrypoints, do: [%{page: "client/index.html", runtime_version: 9}]

  @impl true
  def tools do
    repo = %{
      type: "string",
      description: "The repo, as `list` names it: users/alice/made/git-repos/notes, or as it's shown, alice/notes"
    }

    owner = %{
      type: "string",
      description:
        "Its owner as it's shown: a person's user name, a group's, or the network's command, as GitHub shows an organisation's"
    }
    ref = %{type: "string", description: "A branch, a tag or a commit. Left out, the repo's default branch"}
    path = %{type: "string", description: "A path in the repo, like src/app.js. Left out, the top"}
    pull_request = %{type: "string", description: "The pull_request's name, as `pull_requests` lists them"}
    clone = %{type: "string", description: "Its address, to clone it by"}
    ms = &%{type: "integer", description: "#{&1}, in milliseconds since 1970"}

    commit = %{
      type: "object",
      properties: %{
        sha: %{type: "string"},
        subject: %{type: "string"},
        author: %{type: "string"},
        at: %{type: "integer", description: "When, in milliseconds since 1970"}
      },
      required: ["sha", "subject", "author", "at"]
    }

    only = fn properties, required -> %{type: "object", properties: properties, required: required} end

    [
      %{
        name: "create",
        description:
          "Creates an empty repo, yours, or a group's or the network's when asked for them, and answers how to clone it",
        inputs:
          only.(%{name: %{type: "string", description: "Lowercase letters, digits, - and _, like notes"}}, ["name"]),
        outputs: only.(%{repo: repo, clone: clone}, ["repo", "clone"])
      },
      %{
        name: "list",
        read_only: true,
        ui: "client/index.html",
        runtime_version: 9,
        description:
          "Every repo you may read, the latest pushed first: its name, whose it is, who can see it, its description, when it was last pushed, and whether you push to it",
        inputs: only.(%{}, []),
        outputs: only.(
          %{
            repos: %{
              type: "array",
              description: "The latest pushed first",
              items:
                only.(
                  %{
                    repo: repo,
                    whose: %{type: "string", description: "users/<name>, groups/<name> or network"},
                    owner: owner,
                    name: %{type: "string", description: "Its name without its owner: notes"},
                    visibility: %{
                      type: "string",
                      enum: ~w(private everyone group),
                      description:
                        "Who can see it: `private` where only its owner and the people it's shared with by name do, `everyone` where the whole network can read it, `group` where a group does and not everyone"
                    },
                    group: %{type: ["string", "null"], description: "What the group or groups it's visible to are called, for `group`"},
                    description: %{type: ["string", "null"], description: "Its README's first line of words, if it has a README"},
                    pushed: ms.("When it was last pushed"),
                    pushes: %{type: "boolean", description: "Whether you push to it"},
                    clone: clone
                  },
                  ["repo", "whose", "owner", "name", "visibility", "pushed", "pushes", "clone"]
                )
            }
          },
          ["repos"]
        )
      },
      %{
        name: "branches",
        read_only: true,
        description:
          "A repo's branches, each with its newest commit, the default first, and its address to clone it by",
        inputs: only.(%{repo: repo}, ["repo"]),
        outputs: only.(
          %{
            repo: repo,
            head: %{type: "string", description: "The default branch"},
            whose: %{type: "string"},
            owner: owner,
            clone: clone,
            pushes: %{type: "boolean", description: "Whether you push to it"},
            owns: %{type: "boolean", description: "Whether you own it"},
            branches: %{
              type: "array",
              description: "The default first",
              items: Map.update!(commit, :properties, &Map.put(&1, :branch, %{type: "string"}))
            }
          },
          ["repo", "head", "whose", "owner", "clone", "pushes", "owns", "branches"]
        )
      },
      %{
        name: "repo",
        read_only: true,
        ui: "client/index.html",
        path: "{owner}/{name}",
        runtime_version: 9,
        description:
          "A repo's page, by its owner as it's shown and its name, as GitHub's are: its top folder at its default branch, as `tree` gives it, with its README. It's Git Repos' screen of it, at /git-repos/alice/notes.",
        inputs: only.(%{owner: owner, name: %{type: "string", description: "Its name without its owner: notes"}}, ["owner", "name"]),
        outputs: %{type: "object", properties: %{repo: repo}, required: ["repo"], description: "As `tree` answers its top folder"}
      },
      %{
        name: "tree",
        read_only: true,
        description:
          "A folder of a repo at a ref: its files and folders, folders first, the newest commit that touched it, and its README's text",
        inputs: only.(%{repo: repo, ref: ref, path: path}, ["repo"]),
        outputs: only.(
          %{
            repo: repo,
            empty: %{type: "boolean", description: "Only there, and true, for a repo nothing was pushed to"},
            ref: %{type: "string"},
            path: %{type: "string"},
            clone: clone,
            entries: %{
              type: "array",
              description: "Folders first",
              items:
                only.(
                  %{
                    name: %{type: "string"},
                    type: %{type: "string", description: "tree for a folder, blob for a file, commit for a submodule"},
                    mode: %{type: "string"},
                    sha: %{type: "string"},
                    size: %{type: ["integer", "null"], description: "A file's, in bytes"}
                  },
                  ["name", "type", "mode", "sha", "size"]
                )
            },
            readme: %{
              type: ["object", "null"],
              properties: %{name: %{type: "string"}, text: %{type: "string"}},
              description: "Its README, if it has one"
            },
            commit: %{anyOf: [commit, %{type: "null"}], description: "The newest commit that touched it"},
            commits: %{type: "integer", description: "How many commits the ref has"}
          },
          ["repo", "clone", "entries"]
        )
      },
      %{
        name: "file",
        read_only: true,
        description:
          "A file of a repo at a ref: its text, or that it's binary or too large to show (then clone it), and its size",
        inputs:
          only.(%{repo: repo, ref: ref, path: %{path | description: "The file's path, like src/app.js"}}, [
            "repo",
            "path"
          ]),
        outputs: only.(
          %{
            path: %{type: "string"},
            size: %{type: "integer", description: "In bytes"},
            text: %{type: "string", description: "Its text, where it's text and not too large"},
            binary: %{type: "boolean", description: "True where it isn't text"},
            too_large: %{type: "boolean", description: "True where it's too large to show: clone the repo"}
          },
          ["path", "size"]
        )
      },
      %{
        name: "log",
        read_only: true,
        description:
          "A repo's history at a ref, newest first, #{@page} commits a page, of the whole repo or one path: each commit's sha, subject, author and time, and whether there's more",
        inputs:
          only.(
            %{
              repo: repo,
              ref: ref,
              path: path,
              page: %{type: "integer", description: "0, the default, for the newest, then 1, 2 and on"}
            },
            ["repo"]
          ),
        outputs: only.(
          %{
            commits: %{type: "array", items: commit, description: "Newest first"},
            more: %{type: "boolean", description: "Whether there's another page"}
          },
          ["commits", "more"]
        )
      },
      %{
        name: "commit",
        read_only: true,
        description: "One commit: its message, author, time, parents, and what it changed, as a diff",
        inputs:
          only.(%{repo: repo, sha: %{type: "string", description: "The commit's sha, or its start"}}, [
            "repo",
            "sha"
          ]),
        outputs: only.(
          %{
            sha: %{type: "string"},
            parents: %{type: "array", items: %{type: "string"}},
            author: %{type: "string"},
            email: %{type: "string"},
            at: ms.("When"),
            message: %{type: "string"},
            diff: %{type: "string", description: "What it changed, cut short where it's long"}
          },
          ["sha", "parents", "author", "email", "at", "message", "diff"]
        )
      },
      %{
        name: "pull_requests",
        read_only: true,
        description:
          "A repo's pull requests, open ones first: each one's name, who opened it, the branch it's for, its title, its commits, and whether it was merged or closed",
        inputs: only.(%{repo: repo}, ["repo"]),
        outputs: only.(
          %{
            pull_requests: %{
              type: "array",
              description: "Open ones first",
              items:
                only.(
                  %{
                    name: pull_request,
                    by: %{type: "string", description: "Who opened it"},
                    into: %{type: "string", description: "The branch it's for"},
                    title: %{type: "string"},
                    at: ms.("When it was opened"),
                    state: %{type: "string", enum: ~w(open merged closed)},
                    by_then: %{type: "string", description: "Who merged or closed it"},
                    then: ms.("When it was merged or closed"),
                    commits: %{type: "array", items: commit}
                  },
                  ["name", "by", "into", "title", "at", "state", "commits"]
                )
            }
          },
          ["pull_requests"]
        )
      },
      %{
        name: "merge",
        description:
          "Merges a pull request into the branch it's for: a fast-forward where it can be, or else a merge. Only someone who pushes to the repo merges one",
        inputs: only.(%{repo: repo, pull_request: pull_request}, ["repo", "pull_request"]),
        outputs: only.(
          %{
            pull_request: pull_request,
            into: %{type: "string", description: "The branch it was merged into"},
            sha: %{type: "string", description: "The commit that branch is at now"}
          },
          ["pull_request", "into", "sha"]
        )
      },
      %{
        name: "close",
        description:
          "Closes a pull request: it's no longer open, and nothing of it reaches a branch. Whoever pushes to the repo closes one, and so does whoever opened it",
        inputs: only.(%{repo: repo, pull_request: pull_request}, ["repo", "pull_request"]),
        outputs: only.(%{pull_request: pull_request}, ["pull_request"])
      },
      %{
        name: "remove",
        description:
          "Removes a repo you own: nobody reads, clones or pushes to it, until `soft-delete_restore` brings it back as it was",
        inputs: only.(%{repo: repo}, ["repo"]),
        outputs: only.(%{repo: repo}, ["repo"])
      },
      # A push asked again finds each ref where it moved it, which it answers `ok` (`push/5`), and a fetch only reads.
      %{
        name: "git",
        idempotent: true,
        description:
          "Carries one request of git's smart HTTP protocol to a repo. It's for `git-remote-one`, which git runs for `one::` addresses, not for calling by hand: clone, fetch and push with git",
        inputs:
          only.(
            %{
              repo: repo,
              path: %{
                type: "string",
                description: "What follows the repo's address: info/refs?service=..., or the service"
              },
              body: %{type: "string", contentEncoding: "base64", description: "What git sent, if it's small"},
              upload: %{type: "string", format: "upload", description: "What git sent, if it's large"},
              protocol: %{type: "string", description: "Git's Git-Protocol header"},
              encoding: %{type: "string", description: "Git's Content-Encoding header"}
            },
            ["repo", "path"]
          ),
        outputs: only.(
          %{mimeType: %{type: "string", description: "Git's Content-Type"}, size: %{type: "integer"}},
          ["mimeType"]
        )
      }
    ]
  end

  @impl true
  def hook("soft-delete.moved", %{"artifact" => name, "to" => to} = about, _call) do
    if name =~ @repo, do: indexed(name, to, about["as"] || name)
    nil
  end

  # A repo an app was deployed from, as git clones it (`one::users/alice/made/git-repos/notes`, by whichever
  # program's name), for a server looking for the app's update: all of it as a bundle, where whoever the app is may
  # read it. A repo this network hasn't, as one in another network (`ptc::` deployed to `one::`) or one removed, is
  # nothing this app gives.
  def hook("source", %{"source" => source}, call) do
    with [_, name] <- Regex.run(~r/^[a-z][a-z0-9+.-]*::(.+)$/, source),
         true <- name =~ @repo,
         repo = reach!(call, name),
         {folder, _state} <- Mirror.found(Mirror.of(call, repo), repo) do
      %{"bundle" => Base.encode64(Mirror.git!(folder, ["bundle", "create", "--quiet", "-", "--all"]))}
    else
      _ -> nil
    end
  end

  # Someone renamed: their repos are listed by their new names.
  def hook("renamed", %{"who" => old, "to" => new}, _call) do
    for "index/" <> name <- Artifact.list(index(), "index/#{old}/"), {:ok, data, _tag} <- [Artifact.read(index(), "index/" <> name)] do
      Artifact.update(index(), "index/" <> new <> String.replace_prefix(name, old, ""), fn _ -> data end)
      Artifact.remove(index(), "index/" <> name)
    end

    nil
  end

  # A repo moved to another owner is listed at its new name, with what was kept of it.
  def hook("permissions.transferred", %{"artifact" => name, "to" => to}, _call) do
    with true <- name =~ @repo, {:ok, data, _tag} <- Artifact.read(index(), "index/" <> name) do
      Artifact.update(index(), "index/" <> to, fn _ -> data end)
      Artifact.remove(index(), "index/" <> name)
    end

    nil
  end

  # A repo is named in a tool's inputs as the tools name it, or as it's shown, `owner/name` (`andre/notes`).
  @impl true
  def call(tool, inputs, call), do: run(tool, named(call, inputs), call)

  defp run("create", %{"name" => name}, call) do
    if not (name =~ ~r/^[a-z0-9][a-z0-9_-]{0,63}$/),
      do: raise(Call.Refused, "A repo's name is lowercase letters, digits, - and _, starting with a letter or digit")

    repo = Call.make(call, name)
    now = System.system_time(:millisecond)

    state = %{
      "head" => "main",
      "refs" => %{},
      "packs" => [],
      "retired" => [],
      "pull_requests" => %{},
      "made" => now,
      "by" => call.actor || call.subject
    }

    if Artifact.write(repo, "repo.json", JSON.encode!(state)) == :exists,
      do: raise(Call.Refused, "#{Artifact.name(repo)} is a repo already. Pick another name.")

    # One deleted at this name is listed as this one now, and one restored goes beside it.
    Artifact.update(index(), "index/" <> Artifact.name(repo), fn _ -> JSON.encode!(%{"pushed" => now}) end)

    %{repo: Artifact.name(repo), clone: address(repo)}
  end

  defp run("list", _inputs, call) do
    command = command(call)
    called = for %{"group" => group, "called" => called} <- Call.tool(call, "permissions", "groups", %{})["groups"], into: %{}, do: {group, called}
    # An entry is read once, as it is while its tag is: the list says each one's tag (`OneCore.Bucket.list_tagged/1`), so
    # a call reads only the entries that changed, where it read every repo's (21 on PTC) on each call.
    prefix = index().prefix <> "index/"
    tagged = for {key, tag} <- OneCore.Bucket.list_tagged(prefix), name = String.replace_prefix(key, prefix, ""), Call.reaches?(call, name), do: {name, tag}
    entries = Task.async_stream(tagged, fn {name, tag} -> {name, entry(name, tag)} end, max_concurrency: 16, timeout: :infinity)

    repos =
      entries
      |> Enum.flat_map(fn {:ok, {name, stored}} ->
        # A repo restored while Git Repos wasn't deployed for the network wasn't heard of, so one marked removed is
        # looked for.
        cond do
          stored == nil -> []
          (stored["removed"] && OneCore.Bucket.size(name <> "/repo.json") == :absent) -> []
          true -> [listed(call, name, stored, command, called)]
        end
      end)
      |> Enum.sort_by(& &1.pushed, :desc)

    %{repos: repos}
  end

  # What the index says of a repo, as its blob of that `tag` has it, or `nil` where it went since the list.
  defp entry(name, tag) do
    OneCore.Cache.fetch(__MODULE__, {name, tag}, fn ->
      case Artifact.read(index(), "index/" <> name) do
        {:ok, data, ^tag} -> {:commit, JSON.decode!(data), expire: :timer.hours(1)}
        {:ok, data, _changed} -> {:ignore, JSON.decode!(data)}
        :absent -> {:ignore, nil}
      end
    end)
  end

  defp run("branches", %{"repo" => name}, call) do
    {folder, state} = read(call, name)

    branches =
      for line <-
            lines(
              Mirror.git!(folder, [
                "for-each-ref",
                "--sort=-committerdate",
                "--format=%(refname:lstrip=2)%1f%(objectname)%1f%(subject)%1f%(authorname)%1f%(committerdate:unix)",
                "refs/heads"
              ])
            ) do
        [branch, sha, subject, author, at] = String.split(line, "\x1f")
        %{branch: branch, sha: sha, subject: subject, author: author, at: String.to_integer(at) * 1000}
      end

    %{
      repo: name,
      head: state["head"],
      whose: whose(name),
      owner: owner(whose(name), command(call)),
      clone: address(name),
      pushes: Call.reaches?(call, name, "editor"),
      owns: Call.reaches?(call, name, "owner"),
      branches: Enum.sort_by(branches, &(&1.branch != state["head"]))
    }
  end

  defp run("repo", %{"owner" => owner, "name" => name}, call), do: run("tree", named(call, %{"repo" => "#{owner}/#{name}"}), call)

  defp run("tree", %{"repo" => name} = inputs, call) do
    {folder, state} = read(call, name)
    at = rev(state, inputs)
    path = String.trim(inputs["path"] || "", "/")

    if state["refs"] == %{} do
      %{repo: name, empty: true, clone: address(name), entries: []}
    else
      entries =
        for entry <- String.split(Mirror.git!(folder, ["ls-tree", "-z", "-l", "#{at}:#{path}"]), "\0", trim: true) do
          [about, file] = String.split(entry, "\t", parts: 2)
          [mode, type, sha, size] = String.split(about, ~r/ +/)
          %{name: file, type: type, mode: mode, sha: sha, size: if(size == "-", do: nil, else: String.to_integer(size))}
        end
        |> Enum.sort_by(&{&1.type != "tree", String.downcase(&1.name)})

      readme =
        Enum.find_value(entries, fn entry ->
          if entry.type == "blob" and entry.name =~ ~r/^readme(\.(md|markdown|txt))?$/i and entry.size < @shown do
            %{name: entry.name, text: Mirror.git!(folder, ["cat-file", "blob", entry.sha])}
          end
        end)

      %{
        repo: name,
        ref: at,
        path: path,
        clone: address(name),
        entries: entries,
        readme: readme,
        commit: List.first(commits(folder, at, path, 0, 1)),
        commits: String.to_integer(String.trim(Mirror.git!(folder, ["rev-list", "--count", at])))
      }
    end
  end

  defp run("file", %{"repo" => name, "path" => path} = inputs, call) do
    {folder, state} = read(call, name)
    at = "#{rev(state, inputs)}:#{String.trim(path, "/")}"
    size = String.to_integer(String.trim(Mirror.git!(folder, ["cat-file", "-s", at])))

    cond do
      size > @shown ->
        %{path: path, size: size, too_large: true}

      true ->
        data = Mirror.git!(folder, ["cat-file", "blob", at])

        if String.valid?(data) and not String.contains?(data, "\0"),
          do: %{path: path, size: size, text: data},
          else: %{path: path, size: size, binary: true}
    end
  end

  defp run("log", %{"repo" => name} = inputs, call) do
    {folder, state} = read(call, name)
    page = inputs["page"] || 0

    if state["refs"] == %{} do
      %{commits: [], more: false}
    else
      found = commits(folder, rev(state, inputs), inputs["path"] || "", page * @page, @page + 1)
      %{commits: Enum.take(found, @page), more: length(found) > @page}
    end
  end

  defp run("commit", %{"repo" => name, "sha" => sha}, call) do
    {folder, _state} = read(call, name)
    format = "--format=%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%B%x1e"

    [about, diff] =
      String.split(Mirror.git!(folder, ["show", "--no-color", "--patch", "--stat", format, sha]), "\x1e", parts: 2)

    [sha, parents, author, email, at, message] = String.split(about, "\x1f")

    %{
      sha: sha,
      parents: String.split(parents),
      author: author,
      email: email,
      at: String.to_integer(at) * 1000,
      message: String.trim(message),
      diff: if(byte_size(diff) > @shown, do: binary_part(diff, 0, @shown) <> "\n…", else: String.trim(diff))
    }
  end

  defp run("pull_requests", %{"repo" => name}, call) do
    {folder, state} = read(call, name)

    pull_requests =
      for {pull_request, about} <- state["pull_requests"] do
        tip = about["commit"] || state["refs"]["refs/pull/#{pull_request}"]
        # Its commits are those the branch it's for didn't have, then or now.
        into = if about["state"] == "open", do: state["refs"]["refs/heads/#{about["into"]}"], else: about["from"]
        range = if into, do: ["#{into}..#{tip}"], else: [tip]

        Map.merge(about, %{
          "name" => pull_request,
          "commits" =>
            for line <- lines(Mirror.git!(folder, ["log", "--format=%H%x1f%s%x1f%an%x1f%at" | range])) do
              [sha, subject, author, at] = String.split(line, "\x1f")
              %{sha: sha, subject: subject, author: author, at: String.to_integer(at) * 1000}
            end
        })
      end
      |> Enum.sort_by(&{&1["state"] != "open", -&1["at"]})

    %{pull_requests: pull_requests}
  end

  defp run("merge", %{"repo" => name, "pull_request" => pull_request}, call) do
    repo = Call.reach(call, name, "editor")
    by = call.actor || call.subject
    %{"people" => [person]} = Call.tool(call, "sign-in", "people", %{"users" => [by]})

    {result, _state} =
      Mirror.change(Mirror.of(call, repo), repo, nil, fn state, folder ->
        about = open!(state, pull_request)
        tip = state["refs"]["refs/pull/#{pull_request}"]
        into = "refs/heads/" <> about["into"]
        base = state["refs"][into]

        {merged, merged_packs} =
          if base == nil or ancestor?(folder, base, tip),
            do: {tip, []},
            else: merge(folder, base, tip, "Take #{pull_request}: #{about["title"]}", person, by)

        refs = state["refs"] |> Map.put(into, merged) |> Map.delete("refs/pull/#{pull_request}")
        updates = [update(state, into, merged), update(state, "refs/pull/#{pull_request}", @zero)]
        validated!(call, name, by, updates, %{"merge" => pull_request})

        merged =
          Map.merge(about, %{"state" => "merged", "commit" => tip, "from" => base, "by_then" => by, "then" => now()})

        {%{state | "refs" => refs, "pull_requests" => Map.put(state["pull_requests"], pull_request, merged)}, merged_packs,
         %{pull_request: pull_request, into: about["into"], sha: refs[into]}}
      end)

    pushed(name)
    result
  end

  defp run("close", %{"repo" => name, "pull_request" => pull_request}, call) do
    repo = writable(call, reach!(call, name))
    by = call.actor || call.subject
    editor = Call.reaches?(call, name, "editor")

    {result, _state} =
      Mirror.change(Mirror.of(call, repo), repo, nil, fn state, _folder ->
        about = open!(state, pull_request)

        if not editor and about["by"] != by,
          do: raise(Call.Refused, "Only whoever pushes to #{name}, or opened #{pull_request}, closes it.")

        tip = state["refs"]["refs/pull/#{pull_request}"]
        from = state["refs"]["refs/heads/#{about["into"]}"]

        closed =
          Map.merge(about, %{"state" => "closed", "commit" => tip, "from" => from, "by_then" => by, "then" => now()})

        refs = Map.delete(state["refs"], "refs/pull/#{pull_request}")
        validated!(call, name, by, [update(state, "refs/pull/#{pull_request}", @zero)], %{})

        {%{state | "refs" => refs, "pull_requests" => Map.put(state["pull_requests"], pull_request, closed)}, [],
         %{pull_request: pull_request}}
      end)

    result
  end

  defp run("remove", %{"repo" => name}, call) do
    repo!(name)
    Call.tool(call, "soft-delete", "delete", %{"artifact" => name})
    %{repo: name}
  end

  defp run("git", %{"repo" => name, "path" => path} = inputs, call) do
    repo = reach!(call, name)
    process = Mirror.of(call, repo)
    body = body(call, inputs)

    {type, result} =
      case String.split(path, "?", parts: 2) do
        ["info/refs", "service=git-receive-pack"] ->
          {_folder, state} = Mirror.sync(process, repo)
          Wire.advertise(state)

        ["git-receive-pack"] ->
          receive_pack(call, writable(call, repo), process, body)

        [service | _] when service in ["info/refs", "git-upload-pack"] ->
          {folder, _state} = Mirror.sync(process, repo)
          Wire.upload_pack(folder, path, body, inputs["protocol"], inputs["encoding"])

        _ ->
          raise Call.Refused, "#{path} isn't a request of git's smart HTTP protocol"
      end

    response_for(call, type, result)
  end

  # A push: each ref moves only from where its pusher saw it. Whoever only reads the repo pushes pull_requests.
  defp receive_pack(call, repo, process, body) do
    name = Artifact.name(repo)
    editor = Call.reaches?(call, name, "editor")
    by = call.actor || call.subject
    {commands, caps, pack} = Wire.commands(body || "")
    Logger.info("git-repos: taking a push of #{byte_size(pack)} bytes to #{name}")
    file = if pack != "", do: Path.join(System.tmp_dir!(), "git-repos-push-" <> random())
    if file, do: File.write!(file, pack)

    try do
      {{results, folder}, state} =
        Mirror.change(process, repo, file, fn state, folder ->

          {changed, results} =
            Enum.reduce(commands, {state, []}, fn {old, new, ref}, {state, results} ->
              case push(state, folder, {old, new, ref}, editor, by) do
                {:ok, state} -> {state, [{ref, :ok} | results]}
                no -> {state, [{ref, no} | results]}
              end
            end)

          results = Enum.reverse(results)
          updates = for {_old, new, ref} <- commands, state["refs"][ref] != changed["refs"][ref], do: update(state, ref, new)

          case validated(call, name, by, updates, %{"pack" => file && Base.encode64(File.read!(file))}) do
            :ok -> {if(changed != state, do: changed), [], {results, folder}}
            # What git is told is a line of text for each ref, which a NUL would end.
            {:refuse, why} ->
              why = String.replace(why, ~r/\s*[[:cntrl:]]+\s*/, " ")
              {nil, [], {for({ref, result} <- results, do: {ref, if(result == :ok, do: {:no, why}, else: result)}), folder}}
          end
        end)

      # When it was pushed is for `list`, not what git is answered, which waited 245 ms for it (4 Dec).
      if Enum.any?(results, &(elem(&1, 1) == :ok)), do: Task.start(fn -> pushed(name) end)
      moved = for {_old, new, "refs/heads/" <> branch = ref} <- commands, new != @zero, {ref, :ok} in results, do: {branch, new}
      Wire.report(results, caps, deploy(call, name, state["head"], folder, moved))
    after
      if file, do: File.rm(file)
    end
  end

  # A push to the branch an app was deployed from deploys it at the commit pushed, as `one deploy` would, for whoever
  # pushed, who may, as they change the repo: each app of the repo whose branch it is (its `ref`, or the repo's
  # default branch where it names none, as `one deploy --files-from` deploys one) and whose folder changed, once
  # wherever it's deployed. Git is answered after, so what each deploy says, or why it failed, reaches whoever pushed
  # as git's `remote:` lines; one that fails leaves the version running as it is.
  defp deploy(_call, _name, _head, _folder, []), do: []

  defp deploy(call, name, head, folder, moved) do
    for %{app: app, from: %{"source" => source} = from} <- OneCore.Apps.Deploy.apps(),
        String.ends_with?(source, "::" <> name),
        {branch, commit} <- moved,
        (from["ref"] || head) in [branch, "refs/heads/" <> branch],
        tree(folder, from["commit"], from["path"]) != tree(folder, commit, from["path"]) do
      {Path.basename(app), commit, Map.take(from, ["source", "path", "ref"])}
    end
    |> Enum.uniq_by(fn {app, _commit, from} -> {app, from["path"]} end)
    |> Enum.map(fn {app, commit, from} -> deployed(call, app, commit, from) end)
  end

  defp deployed(call, app, commit, from) do
    began = System.monotonic_time(:millisecond)
    inputs = %{"name" => app, "from" => Map.put(from, "commit", commit)}

    result =
      try do
        OneCore.Tools.call("deploy", inputs, {call.actor, call.subject}, false, %{})
      rescue
        error -> {:error, Exception.message(error)}
      catch
        :throw, {OneCore.Call, {:refused, why, _details}} -> {:error, why}
      end

    case result do
      {:forwarded, %{"isError" => true, "content" => [%{"text" => why} | _]}} -> "#{app} wasn't deployed: #{why}"
      {done, _deployed} when done in [:ok, :forwarded] -> "Deployed #{app} at #{String.slice(commit, 0, 12)} in #{System.monotonic_time(:millisecond) - began} ms"
      {_refused, why} -> "#{app} wasn't deployed: #{why}"
      {:refused, why, _details} -> "#{app} wasn't deployed: #{why}"
    end
  end

  # A folder's tree at a commit, which is the same for two commits only where its files are; `nil` for a commit the
  # repo hasn't.
  defp tree(_folder, nil, _path), do: nil

  defp tree(folder, commit, path) do
    case Mirror.git(folder, ["rev-parse", "--verify", "--quiet", "--end-of-options", "#{commit}:#{path}"]) do
      %{exit: 0, stdout: tree} -> tree
      _ -> nil
    end
  end

  defp push(state, folder, {old, new, ref}, editor, by) do
    now = state["refs"][ref] || @zero

    cond do
      not ref?(folder, ref) ->
        {:no, "a repo keeps branches, tags and pull_requests (refs/pull/<name>)"}

      now == new ->
        {:ok, state}

      String.starts_with?(ref, "refs/pull/") ->
        pull_request(state, folder, {old, new, ref}, editor, by)

      not editor ->
        {:no,
         "you may read this repo but not push to it: open a pull request with git push origin HEAD:refs/pull/<name>"}

      now != old ->
        {:no, "fetch first: it moved since you fetched"}

      new == @zero ->
        {:ok, %{state | "refs" => Map.delete(state["refs"], ref)}}

      not connected?(folder, new) ->
        {:no, "objects are missing from the push"}

      true ->
        {:ok, %{state | "refs" => Map.put(state["refs"], ref, new)}}
    end
  end

  defp pull_request(state, folder, {old, new, "refs/pull/" <> name = ref}, editor, by) do
    was = state["pull_requests"][name]
    now = state["refs"][ref] || @zero

    cond do
      new == @zero ->
        {:no, "a pull request is closed with `repos close`, not deleted"}

      was && was["state"] == "open" && was["by"] != by && not editor ->
        {:no, "#{name} is someone else's pull_request: pick another name"}

      now != old ->
        {:no, "fetch first: it moved since you fetched"}

      not connected?(folder, new) ->
        {:no, "objects are missing from the push"}

      true ->
        title = String.trim(Mirror.git!(folder, ["log", "-1", "--format=%s", new]))
        into = if was && was["state"] == "open", do: was["into"], else: state["head"]
        about = %{"by" => by, "into" => into, "title" => title, "at" => now(), "state" => "open"}

        {:ok,
         %{
           state
           | "refs" => Map.put(state["refs"], ref, new),
             "pull_requests" => Map.put(state["pull_requests"], name, about)
         }}
    end
  end

  defp update(state, ref, new), do: %{"ref" => ref, "old" => state["refs"][ref] || @zero, "new" => new}

  # What the apps that validate `git-repos.push` say of a change to the repo `name`'s refs, before it's kept.
  defp validated(_call, _name, _by, [], _more), do: :ok

  defp validated(call, name, by, updates, more),
    do: Call.run_hook(call, "push", Map.merge(%{"repo" => name, "by" => by, "updates" => updates, "pack" => nil}, more))

  defp validated!(call, name, by, updates, more) do
    with {:refuse, why} <- validated(call, name, by, updates, more), do: raise(OneCore.Call.Refused, why)
  end

  defp ref?(_folder, "refs/pull/" <> name), do: name =~ ~r/^[a-z0-9][a-z0-9_-]*$/

  defp ref?(folder, ref),
    do: ref =~ ~r{^refs/(heads|tags)/} and match?(%{exit: 0}, Mirror.git(folder, ["check-ref-format", ref]))

  defp connected?(folder, sha),
    do: match?(%{exit: 0}, Mirror.git(folder, ["rev-list", "--objects", "--quiet", sha, "--not", "--all"]))

  defp ancestor?(folder, base, tip), do: match?(%{exit: 0}, Mirror.git(folder, ["merge-base", "--is-ancestor", base, tip]))

  # A merge of `tip` into `base` that git makes without a working tree, as its own pack. Gives the merge and the
  # pack, or raises with the files that conflict.
  defp merge(folder, base, tip, message, person, by) do
    tree =
      case Mirror.git(folder, ["merge-tree", "--write-tree", "--name-only", "--no-messages", base, tip]) do
        %{exit: 0, stdout: out} ->
          String.trim(out)

        %{exit: 1, stdout: out} ->
          [_tree | files] = lines(out)

          raise Call.Refused, "It doesn't merge cleanly: #{Enum.join(files, ", ")} changed on both sides. Its author fetches, " <>
                  "merges the branch it's for and pushes the pull_request again."
      end

    # Git wants an email, and where signing in has none, whoever took it is said as relation tuples say them.
    {name, email} = {person["called"] || by, person["email"] || by}

    ident = [
      {"GIT_AUTHOR_NAME", name},
      {"GIT_AUTHOR_EMAIL", email},
      {"GIT_COMMITTER_NAME", name},
      {"GIT_COMMITTER_EMAIL", email}
    ]

    merged = String.trim(Mirror.git!(folder, ["commit-tree", tree, "-p", base, "-p", tip, "-m", message], env: ident))

    out =
      Mirror.git!(folder, ["pack-objects", "--revs", "-q", "objects/pack/pack"],
        input: "#{merged}\n^#{base}\n^#{tip}\n"
      )

    {merged, [String.trim(out)]}
  end

  defp open!(state, pull_request) do
    case state["pull_requests"][pull_request] do
      %{"state" => "open"} = about -> about
      %{"state" => was} -> raise Call.Refused, "#{pull_request} was #{was} already."
      nil -> raise Call.Refused, "There's no pull request #{pull_request}.\n\n`repos pull_requests` lists them."
    end
  end

  defp commits(folder, at, path, skip, count) do
    args = ["log", "--format=%H%x1f%s%x1f%an%x1f%at", "--skip=#{skip}", "-n", "#{count}", at, "--"]

    for line <- lines(Mirror.git!(folder, args ++ if(path == "", do: [], else: [path]))) do
      [sha, subject, author, at] = String.split(line, "\x1f")
      %{sha: sha, subject: subject, author: author, at: String.to_integer(at) * 1000}
    end
  end

  # The repo as a viewer, its mirror brought up to date: its folder and `repo.json`.
  defp read(call, name) do
    repo = reach!(call, name)
    Mirror.sync(Mirror.of(call, repo), repo)
  end

  # Whoever only reads a repo still opens pull requests on it and closes their own, which this app keeps in the
  # repo: so it writes there as an editor, once it has decided what they may do.
  defp writable(call, %Artifact{reached: {app, principal, "viewer"}} = repo) do
    if Call.reaches?(call, Artifact.name(repo), "editor"),
      do: Call.reach(call, Artifact.name(repo), "editor"),
      else: %{repo | reached: {app, principal, "editor"}}
  end

  defp writable(_call, repo), do: repo

  defp reach!(call, name) do
    repo!(name)
    Call.reach(call, name)
  end

  defp repo!(name) do
    if not (name =~ @repo),
      do: raise(Call.Refused, "#{name} isn't a repo's name.\n\nA repo's name is as `repos list` gives them: users/alice/made/git-repos/notes, or alice/notes")
  end

  # A ref asked for, which git checks; the default branch if none was.
  defp rev(state, inputs) do
    at = inputs["ref"] || state["head"]
    if at =~ ~r/^[A-Za-z0-9._\/-]+$/ and not String.starts_with?(at, "-"), do: at, else: raise(Call.Refused, "#{at} isn't a ref")
  end

  defp body(call, %{"upload" => upload}) do
    {:ok, data, _tag} = Artifact.read(call.own, upload)
    Artifact.remove(call.own, upload)
    data
  end

  defp body(_call, %{"body" => body}), do: Base.decode64!(body)
  defp body(_call, _inputs), do: nil

  # What git is answered: in the call, or if it's large, kept in the bucket a few minutes for it to fetch, which
  # removes what was kept for answers before.
  defp response_for(_call, type, result) when byte_size(result) <= @inline, do: {:blob, type, result}

  defp response_for(call, type, result) do
    now = now()

    for "answers/" <> name = blob <- Artifact.list(call.own, "answers/"),
        [at | _] = String.split(name, "-"),
        now - String.to_integer(at) > @responses_ttl,
        do: Artifact.remove(call.own, blob)

    blob = "answers/#{now}-#{random()}"
    :ok = Artifact.write(call.own, blob, result)
    {:file, type, call.own, blob}
  end

  # When a repo was last pushed, for `list`. Two pushes at once each say about the same time, so one that finds
  # the other got there first leaves it.
  defp pushed(name) do
    key = "index/" <> name

    case Artifact.read(index(), key) do
      {:ok, data, tag} ->
        Artifact.replace(index(), key, JSON.encode!(Map.put(JSON.decode!(data), "pushed", now())), tag)

      :absent ->
        Artifact.write(index(), key, JSON.encode!(%{"pushed" => now()}))
    end
  end

  # A repo in Recently Deleted stays in the index, saying when it was removed, until it's purged or a repo is made at
  # its name. One restored beside a repo made at its name since is indexed at the name it's at now, `as`.
  defp indexed(name, "active", as) when as != name,
    do: Artifact.update(index(), "index/" <> as, &(&1 || JSON.encode!(%{"pushed" => now()})))

  defp indexed(name, to, _as) do
    key = "index/" <> name

    with {:ok, data, tag} <- Artifact.read(index(), key) do
      stored = JSON.decode!(data)

      case to do
        "deleted" ->
          Artifact.replace(index(), key, JSON.encode!(stored |> Map.put_new("removed", now())), tag)

        "active" ->
          Artifact.replace(index(), key, JSON.encode!(Map.delete(stored, "removed")), tag)

        "purged" when is_map_key(stored, "removed") ->
          Artifact.remove(index(), key)

        "purged" ->
          :ok
      end
    end
  end

  # Every repo, by its name, with when it was last pushed: in this app's own artifact for the network, wherever
  # it's added, so there's one list of them for `list` to keep to what each person may read.
  defp index, do: %Artifact{prefix: "network/own/repos/"}

  @doc "The address git clones a repo by, on any device of the network: `one::<repo>`."
  def address(%Artifact{} = repo), do: address(Artifact.name(repo))
  def address(name), do: "one::" <> name

  # A repo in the list: whose it is, who can see it, and its description.
  defp listed(call, name, stored, command, called) do
    whose = whose(name)
    {visibility, group} = visibility(call, name, whose, called)

    %{
      repo: name,
      whose: whose,
      owner: owner(whose, command),
      name: name |> String.split("/") |> List.last(),
      visibility: visibility,
      group: group,
      description: described(call, name, stored),
      pushed: stored["pushed"],
      pushes: Call.reaches?(call, name, "editor"),
      clone: address(name)
    }
  end

  defp whose(name), do: name |> String.split("/made/") |> hd()

  # A person is their user name, a group its name, and the network what its own program is run as (`command`), as GitHub
  # shows an organisation by its name.
  defp owner("network", command), do: command
  defp owner("users/" <> name, _command), do: name
  defp owner("groups/" <> name, _command), do: name

  # What the network's own program is run as, which its installers are named for (`<command>.exe`, `<command>-linux.run`):
  # `one` where it has none of its own.
  defp command(call) do
    installers = Call.tool(call, "software-update", "installers", %{})["installers"]

    Enum.find_value(installers, "one", fn
      %{"platform" => "windows-program", "name" => name} -> Path.rootname(name)
      %{"platform" => "linux", "name" => name} -> String.replace_suffix(name, "-linux.run", "")
      _ -> nil
    end)
  end

  # `owner/name` as the full name of a repo you may read, which `owner` is a user, a group or, as its program is called,
  # the network's. Anything else is as it was.
  defp named(call, %{"repo" => repo} = inputs) when is_binary(repo) do
    case String.split(repo, "/") do
      [owner, name] ->
        found =
          Enum.find_value(
            (if owner == command(call), do: ["network"], else: []) ++ ["users/" <> owner, "groups/" <> owner],
            fn whose ->
              full = "#{whose}/made/git-repos/#{name}"
              if match?({:ok, _, _}, Artifact.read(index(), "index/" <> full)) and Call.reaches?(call, full), do: full
            end
          )

        if found, do: %{inputs | "repo" => found}, else: inputs

      _ ->
        inputs
    end
  end

  defp named(_call, inputs), do: inputs

  # Who can see a repo, from what Permissions says: what the network's owns, everyone in it does, and what a group's
  # owns, its members do; one of a person's only they do, unless it's shared with everyone or with a group.
  defp visibility(_call, _name, "network", _called), do: {"everyone", nil}

  defp visibility(call, name, whose, called) do
    who = for %{"who" => who} <- Call.tool(call, "permissions", "shared", %{"artifact" => name})["tuples"], do: who

    groups =
      for group <- Enum.uniq((if String.starts_with?(whose, "groups/"), do: [whose], else: []) ++ for("groups/" <> _ = group <- who, do: group)),
          do: called[group] || String.replace_prefix(group, "groups/", "")

    cond do
      "everyone" in who -> {"everyone", nil}
      groups != [] -> {"group", Enum.join(groups, ", ")}
      true -> {"private", nil}
    end
  end

  # A repo's description for the list: its README's first line of words, read once for each push and kept in the repo's entry in
  # the index.
  defp described(_call, _name, %{"described" => %{"at" => at, "text" => text}, "pushed" => at}), do: text

  defp described(call, name, stored) do
    {folder, state} = read(call, name)
    head = "refs/heads/" <> state["head"]
    text = if Map.has_key?(state["refs"], head), do: description(folder, head)

    Artifact.update(index(), "index/" <> name, fn data ->
      data && JSON.encode!(data |> JSON.decode!() |> Map.delete("about") |> Map.put("described", %{"at" => stored["pushed"], "text" => text}))
    end)

    text
  end

  # The first line of words of the repo's README: not its title if there's a line of words after it, nor a badge, a
  # picture, a rule or a table.
  defp description(folder, head) do
    readme =
      for entry <- String.split(Mirror.git!(folder, ["ls-tree", "-z", "-l", head]), "\0", trim: true),
          [about, file] <- [String.split(entry, "\t", parts: 2)],
          [_mode, "blob", sha, size] <- [String.split(about, ~r/ +/)],
          file =~ ~r/^readme(\.(md|markdown|txt))?$/i and String.to_integer(size) < @shown,
          do: sha

    with [sha | _] <- readme do
      lines = for line <- lines(Mirror.git!(folder, ["cat-file", "blob", sha])), line = String.trim(line), line != "", do: line
      prose = Enum.find(lines, &(not String.starts_with?(&1, ~w(# ![ [! < ``` --- | ===))))
      line = prose || List.first(lines)
      line && line |> String.replace(~r/<[^>]*>/, "") |> String.trim_leading("#") |> String.trim() |> String.slice(0, 160)
    else
      _ -> nil
    end
  end

  defp lines(text), do: String.split(text, "\n", trim: true)
  defp now, do: System.system_time(:millisecond)
  defp random, do: Base.encode16(:crypto.strong_rand_bytes(12), case: :lower)
end
