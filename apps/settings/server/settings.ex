defmodule Settings do
  @moduledoc """
  Settings: one app where every app brings its settings, as macOS's System Settings has its panes and Raycast's
  Settings its extensions. Its own are Updates and an app's page; the rest are other apps' components, which they
  declare in their manifest (`settings/0`, SKILL.md): a section in its sidebar, or a group in a page another section
  offers (a device's), each drawn by the app that brings it.
  """
  @behaviour OneCore.App

  alias OneCore.{Apps, Call}

  @impl true
  def icon, do: "client/icon.svg"

  # It's about whoever opens it, wherever it's installed, as Vault and Devices are.
  @impl true
  def entrypoints, do: [%{page: "client/index.html", category: "settings", badge: "badge", runtime_version: 4}]

  @impl true
  def requires, do: %{"core" => ">= 0.37.341"}

  # A device's wake-ups, as it says them (`client::events::Device`).
  @wake_ups %{
      type: "object",
      properties: %{
        off: %{type: "boolean", description: "Whether they're all switched off"},
        subscriptions: %{
          type: "array",
          items: %{
            type: "object",
            properties: %{
              name: %{type: "string", description: "The event, <app>.<event>"},
              arguments: %{type: "object", description: "What it's filtered by"},
              for: %{type: ["string", "null"], description: "The group or the network it's followed for, or its person"},
              to: %{type: "string", description: "What's woken, without its address: a command's program or a URL's host"}
            },
            required: ["name", "to"]
          }
        }
      },
      required: ["off", "subscriptions"]
    }

  @impl true
  def tools do
    count = %{type: "object", properties: %{count: %{type: "integer"}}, required: ["count"]}

    [
      %{
        name: "sections",
        read_only: true,
        ui: "client/index.html",
        runtime_version: 4,
        description:
          "What the apps you have add to Settings (`settings/0`): each with the app that adds it and its " <>
            "title, icon and whether it's trusted, which decides where its component is drawn, and a section's " <>
            "red count where it says one. It's Settings' first screen, its sidebar.",
        inputs: %{type: "object", properties: %{}},
        outputs: %{
          type: "object",
          properties: %{
            sections: %{
              type: "array",
              items: %{
                type: "object",
                properties: %{
                  id: %{type: "string", description: "<app>/<component>"},
                  app: %{type: "string", description: "The name the app's installed by"},
                  title: %{type: "string", description: "What a person calls the app"},
                  icon: %{type: ["string", "null"], description: "Where a client reads it: ui://<app>/<code>/<path>"},
                  app_icon: %{type: ["string", "null"], description: "The app's own icon, as Home Screen gives it"},
                  trusted: %{type: "boolean"},
                  component: %{type: "string"},
                  in: %{type: "string"},
                  name: %{type: ["string", "null"]},
                  group: %{type: ["string", "null"]},
                  order: %{type: "integer"},
                  kinds: %{type: ["array", "null"], items: %{type: "string"}, description: "The kinds of device a device's group is for"},
                  service: %{type: "boolean", description: "Whether a device's group is only where the app's service runs"},
                  needs: %{type: ["string", "null"], description: "What a client must say of itself (a `one/client` field that isn't null) for a section to be listed there"},
                  count: %{type: ["integer", "null"], description: "Its red count, where it has a badge"}
                },
                required: ["id", "app", "title", "trusted", "component", "in", "order"]
              }
            }
          },
          required: ["sections"]
        }
      },
      %{
        name: "section",
        read_only: true,
        ui: "client/index.html",
        path: "{app}/{section}",
        runtime_version: 4,
        description:
          "One section of Settings' sidebar, as `sections` lists it, by the app that adds it and its component: " <>
            "Settings' screen of it, /settings/vault/accounts. Without `section`, the app's first. Its other inputs are the section's own, " <>
            "which its component reads for its screens: a device or a group open in it, a form (`/settings/sign-in/devices?device=mac`).",
        inputs: %{
          type: "object",
          properties: %{
            app: %{type: "string", description: "The app that adds it, like vault"},
            section: %{type: "string", description: "Its component, like accounts"}
          },
          required: ["app"]
        },
        outputs: %{type: "object", properties: %{section: %{type: "object"}}, required: ["section"]}
      },
      %{
        name: "updates",
        read_only: true,
        ui: "client/index.html",
        path: "updates",
        runtime_version: 4,
        description: "Settings' Updates: this device's update. An app's is its page's Update (`apps_update`).",
        inputs: %{type: "object", properties: %{}},
        outputs: %{type: "object", properties: %{}}
      },
      %{
        name: "app",
        read_only: true,
        ui: "client/index.html",
        path: "apps/{name}",
        runtime_version: 4,
        description:
          "One app you have, as `apps` lists it: Settings' page of it, whose it is and Update, at /settings/apps/notes.",
        inputs: %{
          type: "object",
          properties: %{
            name: %{type: "string", description: "The name it's installed by"},
            for: %{type: "string", description: "Who it's installed for, where more than one has it: users/sam, groups/family or network"}
          },
          required: ["name"]
        },
        outputs: %{type: "object", properties: %{app: %{type: "object"}}, required: ["app"]}
      },
      %{
        name: "badge",
        read_only: true,
        description: "The red count on Settings' icon: what waits in its sections, together",
        inputs: %{type: "object", properties: %{}},
        outputs: count
      },
      %{
        name: "apps",
        read_only: true,
        description:
          "The apps you have, as Settings lists them: each one's name, who it's installed for, its title and icon, " <>
            "and whether you may remove it. `apps` says the rest: its state, whether it's trusted, where it's from.",
        inputs: %{type: "object", properties: %{}},
        outputs: %{
          type: "object",
          properties: %{
            apps: %{
              type: "array",
              items: %{
                type: "object",
                properties: %{
                  name: %{type: "string", description: "The name it's installed by"},
                  app: %{type: "string", description: "Its artifact"},
                  for: %{type: "string", description: "Who it's installed for"},
                  title: %{type: "string"},
                  icon: %{type: ["string", "null"], description: "ui://icons/<sha256>/icon.<ext>"},
                  category: %{type: ["string", "null"]}
                },
                required: ["name", "app", "for", "title"]
              }
            }
          },
          required: ["apps"]
        }
      },
      %{
        name: "wake_ups",
        read_only: true,
        description:
          "The events a device of yours wakes an agent on it about (`one events subscribe --device` there), each with " <>
            "what's woken but not its address, and whether they're switched off. Only the device's person adds or " <>
            "changes one, on the device itself.",
        inputs: %{type: "object", properties: %{device: %{type: "string", description: "The device's key"}}, required: ["device"]},
        outputs: @wake_ups
      },
      %{
        name: "switch_wake_ups",
        description: "Switches all of a device's wake-ups off, or on again.",
        inputs: %{
          type: "object",
          properties: %{device: %{type: "string", description: "The device's key"}, off: %{type: "boolean"}},
          required: ["device", "off"]
        },
        outputs: @wake_ups
      }
    ]
  end

  # Wake-ups are a computer's or a server's, as `one events subscribe --device` keeps them there, so a group on its page.
  @impl true
  def settings, do: [%{in: "device", component: "wake-ups", kinds: ["app", "server"]}]

  @impl true
  def call("sections", _inputs, call) do
    sections = declared(call)

    # Each section's red count, as its app's badge tool says it, all at once: one after another, a slow badge held up
    # every section's.
    {counts, _failed_badges} =
      sections
      |> Enum.flat_map(&if(&1.badge, do: [{&1.app, &1.badge}], else: []))
      |> Enum.uniq()
      |> OneCore.Asks.each(fn {app, badge} -> Call.tool(call, app, badge, %{})["count"] end)

    counts = Map.new(counts)
    items = for section <- sections, do: section |> Map.put(:count, counts[{section.app, section.badge}]) |> Map.delete(:badge)
    %{sections: items}
  end

  def call("section", %{"app" => app} = inputs, call) do
    theirs =
      call
      |> declared()
      |> Enum.filter(&(&1.in == "settings" and &1.app == app))
      |> Enum.map(&(&1 |> Map.put(:count, nil) |> Map.delete(:badge)))

    one = if inputs["section"], do: Enum.find(theirs, &(&1.component == inputs["section"])), else: List.first(theirs)
    if one, do: %{section: one}, else: raise(Call.Refused, "#{app} adds no section #{inputs["section"]} to Settings.")
  end

  def call("updates", _inputs, _call), do: %{}

  def call("wake_ups", %{"device" => device}, call), do: device(call, device, "subscriptions", %{})

  def call("switch_wake_ups", %{"device" => device, "off" => off}, call), do: device(call, device, "switch", %{off: off})

  def call("app", %{"name" => name} = inputs, call) do
    %{apps: apps} = call("apps", %{}, call)

    case Enum.find(apps, &(&1.name == name and inputs["for"] in [nil, &1.for])) do
      nil -> raise Call.Refused, "You have no app #{name}."
      app -> %{app: app}
    end
  end

  def call("badge", _inputs, call) do
    badges =
      call
      |> declared()
      |> Enum.flat_map(&if(&1.badge, do: [{&1.app, &1.badge}], else: []))
      |> Enum.uniq()

    # A section whose badge failed counts nothing, as its own call says in the network's telemetry: the others still show, where one
    # section's failing hid them all (Vault's for people with no key, 69 times in the PTC demo on 2 Dec).
    {counts, _failed} = OneCore.Asks.each(badges, fn {app, badge} -> Call.tool(call, app, badge, %{})["count"] end)

    %{count: counts |> Enum.map(&elem(&1, 1)) |> Enum.filter(&is_integer/1) |> Enum.sum()}
  end

  def call("apps", _inputs, call) do
    listed = Call.apps(call)
    apps =
      for app <- listed do
        %{
          name: app.name,
          app: app.app,
          for: app.for,
          title: app.title || app.name,
          icon: Apps.Icons.address(app.icon),
          category: app.category
        }
      end

    %{apps: Enum.sort_by(apps, &String.downcase(&1.title))}
  end

  # Sections declared in each running app's manifest (`settings/0`), read in memory with no hook fan-out.
  defp declared(call) do
    running = Apps.running(call.subject)
    needs_owner = Enum.any?(running, fn {_app, v} -> Enum.any?(Map.get(v, :settings, []), &(&1[:owner] == true)) end)
    owns_network = needs_owner and Call.owns?(%{call | subject: "network"})

    for {app, version} <- Enum.sort(running),
        trusted <- [Map.get(version, :trusted, true)],
        section <- Map.get(version, :settings, []),
        section[:owner] != true or owns_network,
        section = Map.new(section, fn {k, v} -> {to_string(k), v} end),
        section?(section, trusted) do
      entry(app, version, trusted, section)
    end
    |> Enum.sort_by(&{&1.app, &1.order, &1.component})
  end

  defp entry(app, version, trusted, section) do
    %{
      id: "#{app}/#{section["component"]}",
      app: app,
      title: version.title || app,
      icon: if(section["icon"], do: "ui://#{app}/#{version.code}/#{section["icon"]}"),
      app_icon: Apps.Icons.address(version.icon),
      trusted: trusted,
      component: section["component"],
      in: section["in"],
      name: section["name"],
      group: section["group"],
      order: section["order"] || 0,
      kinds: section["kinds"],
      service: section["service"] == true,
      needs: section["needs"],
      badge: section["badge"]
    }
  end

  # A section of the sidebar is the network's own apps', which are trusted; any app adds a group to a page, an untrusted
  # one's drawn by its page in a frame.
  defp section?(%{"component" => component, "in" => "settings", "name" => name, "group" => group}, true)
       when is_binary(component) and is_binary(name) and group in ~w(you network general system),
       do: true

  defp section?(%{"component" => component, "in" => place}, _trusted) when is_binary(component) and place in ~w(device app),
    do: true

  defp section?(_section, _trusted), do: false

  # Asks a device of whoever's calling its tool of wake-ups (`events_<tool>`): another's isn't theirs to see or switch.
  defp device(call, device, tool, arguments) do
    if OneCore.Hooks.whose(device) != call.subject, do: raise(Call.Refused, "That device isn't yours.")

    case OneCore.Devices.ask(device, "events", tool, arguments) do
      {:ok, %{"error" => why}} -> raise Call.Refused, why
      {:ok, answer} -> answer
      {:error, why} -> raise Call.Refused, why
    end
  end
end
