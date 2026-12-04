defmodule AppStore do
  @moduledoc """
  App Store: the app a person finds apps with and adds to a Home Screen, in the category `app-store`, which a client opens
  itself where there's no launcher yet. Its Marketplace is `marketplace`; deploying, updating and restoring
  are One Core's own tools, which its app calls as they are.
  """
  @behaviour OneCore.App

  alias OneCore.Apps.{Deploy, Icons, Store}
  alias OneCore.Call

  @impl true
  def icon, do: "client/icon.svg"

  @impl true
  def requires, do: %{"core" => ">= 0.34.604"}

  @impl true
  def entrypoints, do: [%{page: "client/index.html", category: "app-store", subject: "user", runtime_version: 4}]

  @impl true
  def tools do
    requirement = %{
      type: "object",
      properties: %{
        name: %{type: "string", description: "The app it requires, by name"},
        title: %{type: "string", description: "Its name, as a person reads it"},
        why: %{type: ["string", "null"], description: "Why it's required: to reach your mail"}
      },
      required: ["name", "title", "why"]
    }

    only_app = %{
      type: "object",
      properties: %{app: %{type: "string", description: "Its artifact, as `marketplace` lists it: network/apps/notes"}},
      required: ["app"]
    }

    listed = %{
      type: "object",
      properties: %{
        name: %{type: "string", description: "Its own name"},
        app: %{type: "string", description: "Its artifact: network/apps/notes, which tells apart two apps with a name"},
        added: %{
          type: "boolean",
          description: "Whether an owner added it from a git URL outside the network, rather than it being an app of a repo here"
        },
        fork_of: %{type: ["string", "null"], description: "The artifact of the app its repo was forked from, which lists it in `forks`"},
        title: %{type: "string", description: "Its name, with whose it is where another app listed has the same: ClickUp (James)"},
        forks: %{
          type: "array",
          items: %{
            type: "object",
            properties: %{
              app: %{type: "string", description: "The fork's artifact"},
              name: %{type: "string", description: "Whose it is and its name, as GitHub names a fork: james/clickup"}
            },
            required: ["app", "name"]
          },
          description: "The apps of repos forked from its repo, each with a page of its own, `fork_of` this one"
        },
        icon: %{type: ["string", "null"], description: "Where a client reads it, named for what's in it: ui://icons/<sha256>/icon.svg"},
        subtitle: %{type: ["string", "null"]},
        about: %{type: ["string", "null"]},
        category: %{type: ["string", "null"]},
        entrypoints: %{type: "array", description: "Each one's name, icon and App Library category"},
        widgets: %{type: "array", description: "Each one's name and sizes"},
        tools: %{type: "array", items: %{type: "string"}, description: "Its tools' names"},
        trusted: %{type: "boolean", description: "Whether it's trusted, or runs in a sandbox"},
        runs_for: %{
          type: "array",
          items: %{type: "string"},
          description: "Who it runs for on this server: users, groups and the network"
        },
        requires: %{type: "array", items: requirement, description: "The apps it requires, each with why"}
      },
      required:
        ~w(name app added fork_of title forks icon subtitle about category entrypoints widgets tools trusted runs_for requires)
    }

    [
      %{
        name: "marketplace",
        read_only: true,
        ui: "client/index.html",
        runtime_version: 4,
        description: """
        Lists every app the person sees, as its Marketplace shows them in two sections: the apps of repos in the
        network that they may see, and those an owner added from a git URL outside it (`added`). Each is by its
        artifact (`app`) once, as its broadest copy, the one that runs for the most, with who it runs for (`runs_for`).
        A fork of an app (`fork_of`) has a page of its own and is on its original's, not on a shelf. Each with what
        a person reads of it, its `category`, one of `categories`, and what it `requires`, each with why.
        """,
        inputs: %{type: "object", properties: %{}},
        outputs: %{
          type: "object",
          properties: %{
            categories: %{type: "array", items: %{type: "string"}, description: "What an app may be for, in order"},
            apps: %{
              type: "array",
              items: listed
            }
          },
          required: ["categories", "apps"]
        }
      },
      %{
        name: "app",
        read_only: true,
        ui: "client/index.html",
        path: "{app}",
        runtime_version: 4,
        description:
          "An app's page in the Marketplace, by its artifact, as `marketplace` lists it: what it is, who it runs for and what it requires. It's the App Store's screen of it, at /app-store/network%2Fapps%2Fnotes.",
        inputs: only_app,
        outputs: %{type: "object", properties: %{app: listed}, required: ["app"]}
      },
      %{
        name: "details",
        read_only: true,
        ui: "client/index.html",
        path: "{app}/details",
        runtime_version: 4,
        description:
          "Everything else an app is made of, as `app` gives it, which its tools and whether it's trusted say: the App Store's See All, at /app-store/network%2Fapps%2Fnotes/details.",
        inputs: only_app,
        outputs: %{type: "object", properties: %{app: listed}, required: ["app"]}
      }
    ]
  end

  @impl true
  def call("marketplace", _inputs, call), do: marketplace(call)

  def call(name, %{"app" => app}, call) when name in ["app", "details"] do
    case Enum.find(marketplace(call).apps, &(&1.app == app)) do
      nil -> raise "#{app} isn't in the Marketplace. `marketplace` lists what is."
      listed -> %{app: listed}
    end
  end

  defp marketplace(call) do
    # Who each runs for here.
    deployed =
      Call.deployed(call)
      |> Enum.filter(& &1.icon)
      |> Task.async_stream(&Map.put(&1, :runs_for, OneCore.Apps.running_for(&1.app)), max_concurrency: 16)
      |> Enum.map(fn {:ok, app} -> app end)
      # Each app once: copies of the same one (`OneCore.Apps.Store.same?/2`) show as the broadest.
      |> Enum.group_by(&{Path.basename(&1.app), &1[:repo] || &1.app})
      |> Enum.map(fn {_app, copies} -> Enum.max_by(copies, &breadth/1) end)

    artifacts = MapSet.new(deployed, & &1.app)

    # A fork is on the page of the app it's a fork of, where that's listed, and has a page of its own.
    forks =
      deployed
      |> Enum.filter(&(&1[:from]["fork"] in artifacts))
      |> Enum.group_by(& &1[:from]["fork"], &%{app: &1.app, name: "#{Path.basename(Store.whose(&1.app))}/#{Path.basename(&1.app)}"})

    # A name is shown alone, unless another's app listed has it too: then with whose each is.
    shared =
      for {title, owners} <- Enum.group_by(deployed, & &1.title, &Store.whose(&1.app)),
          owners = Enum.uniq(owners),
          length(owners) > 1,
          into: %{},
          do: {title, owners}

    titles = Map.new(deployed, &{Path.basename(&1.app), &1.title})
    title = &(titles[&1] || &1)

    apps =
      for app <- deployed do
        app
        |> Map.take([:app, :subtitle, :about, :category, :widgets, :tools, :trusted, :runs_for])
        |> Map.merge(%{
          title: if(owners = shared[app.title], do: "#{app.title} (#{whose(Store.whose(app.app), owners)})", else: app.title),
          added: Deploy.repo(app[:from]) == nil,
          fork_of: if(app[:from]["fork"] in artifacts, do: app[:from]["fork"]),
          forks: Map.get(forks, app.app, []),
          icon: Icons.address(app.icon),
          entrypoints: for(entrypoint <- app.entrypoints, do: %{entrypoint | icon: Icons.address(entrypoint.icon)}),
          name: Path.basename(app.app),
          requires:
            for(
              {name, why} <- Enum.sort(app.requires),
              name != "core",
              do: %{name: name, title: title.(name), why: why}
            )
        })
      end

    %{
      categories: OneCore.Apps.Deploy.categories(),
      apps: Enum.sort_by(apps, &String.downcase(&1.title))
    }
  end

  # How far a copy of an app reaches: the broadest who it runs for, then whose it is, the network before a group
  # and a group before a user.
  defp breadth(app) do
    whose = Store.whose(app.app)
    {Enum.max(Enum.map([whose | app.runs_for], &reach/1)), reach(whose)}
  end

  # Whose an app is, as a person reads it beside its name among the `owners` of apps named the same: a user by their
  # first name, or their whole one where another of them has that first name too (two Jameses, as the UI library's
  # `firstNames` tells them apart), a group by its own.
  defp whose("network", _owners), do: "Everyone"
  defp whose("groups/" <> group, _owners), do: group

  defp whose("users/" <> user, owners) do
    [first | _] = names = String.split(user, ".")
    others = for "users/" <> other <- owners, other != user, do: other |> String.split(".") |> hd()
    if first in others, do: Enum.map_join(names, " ", &String.capitalize/1), else: String.capitalize(first)
  end

  defp reach("network"), do: 2
  defp reach("groups/" <> _), do: 1
  defp reach(_user), do: 0
end
