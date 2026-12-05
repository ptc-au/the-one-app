defmodule SoftwareUpdate do
  @moduledoc """
  Software Update: Settings' Updates, the network's dev builds and its installers. The network's edge updates itself,
  from a deployer of its own (`core/edge/deployer/`), not from here: no server holds a token that can change it.

  It keeps which of the network's devices get dev builds (`dev_builds`), as the network's one setting: every
  device is on until it's switched off, so a new one starts on. `tooling/release client` builds only for the devices
  that are, and the Home Screen widget switches them. A device that's one of the network's servers isn't one of them:
  a server runs `one` too and gets every release, so it's nobody's to switch off, and it's no row.

  And it keeps the network's own installers, one for each kind of computer and phone (`@platforms`), the network's app
  as a person installs it the first time, which `tooling/release client` publishes (`publish_installer`) and its
  download page, <address>/download, offers (`edge/`), with an iPhone's TestFlight: the network's public TestFlight
  link where it has one (`set_testflight_link`), or else TestFlight itself, where its app is listed for whoever the
  network has invited. Each installer is the upload it was sent as, never copied, and the one it replaces is removed.
  Beside them it keeps what a Windows app takes as it updates, the network's own program (`windows-program`), named,
  iconed and signed as its installer's is, which the page doesn't offer: Windows' installer closes the app and its
  server, the updater among them, so it can't be the update, as a Mac's disk image is.
  """
  @behaviour OneCore.App
  alias OneCore.{Artifact, Bucket, Call, Servers}

  # The kinds of computer and phone an installer is for: a Mac with Apple silicon or Intel, Windows, Linux on x86-64,
  # and Android; and Windows' program, which its app updates to.
  @platforms ~w(mac mac-intel windows windows-program linux android)

  @impl true
  def icon, do: "icon.svg"

  @impl true
  def requires do
    %{
      "core" => ">= 0.48.58",
      "sign-in" => "to list your devices"
    }
  end

  # Its data is the network's: one setting, kept for every device of everyone's.
  @impl true
  def own, do: :network

  @impl true
  def widgets, do: [%{name: "Dev Builds", tool: "widget", sizes: ["4x4"]}]

  # Updates is a section of Settings: whether this device's app has a newer build ready.
  @impl true
  def settings, do: [%{in: "settings", name: "Updates", component: "updates", icon: "client/updates.svg", group: "system", order: 3}]

  @impl true
  def tools do
    devices = %{
      type: "object",
      properties: %{
        devices: %{
          type: "array",
          items: %{
            type: "object",
            properties: %{
              id: %{type: "string", description: "What set_dev_build takes, as Sign-In's `devices` lists it"},
              name: %{type: "string"},
              on: %{type: "boolean", description: "Whether it gets dev builds"},
              connected: %{type: "boolean"},
              last_seen: %{type: "integer", description: "When it was last connected, in milliseconds since 1970"}
            },
            required: ["id", "name", "on", "connected"]
          }
        }
      },
      required: ["devices"]
    }

    installer = %{
      type: "object",
      properties: %{
        platform: %{type: "string", enum: @platforms},
        name: %{type: "string", description: "Its file's name, as it's downloaded"},
        build: %{type: "string", description: "The build of the network's app it installs"},
        size: %{type: "integer", description: "In bytes"},
        sha256: %{type: "string", description: "Its SHA-256, in hex, where its publisher said it"}
      },
      required: ["platform", "name", "build", "size"]
    }

    testflight = %{type: ["string", "null"], description: "The network's public TestFlight link, or null where its app is for its internal testers only"}

    [
      %{
        name: "dev_builds",
        read_only: true,
        description:
          "Lists your devices (Sign-In's), each with whether it gets dev builds. `tooling/release client` builds for those that do. A server's own device isn't among them: it gets every release, and isn't yours to switch off",
        inputs: %{type: "object", properties: %{}},
        outputs: devices
      },
      %{
        name: "set_dev_build",
        description: "Switches whether a device gets dev builds. A device that's off keeps its build, and gets the next release once it's on",
        inputs: %{
          type: "object",
          properties: %{
            device: %{type: "string", description: "The device's id, as `dev_builds` lists it"},
            on: %{type: "boolean", description: "Whether it gets dev builds"}
          },
          required: ["device", "on"]
        },
        outputs: devices
      },
      %{
        name: "installers",
        read_only: true,
        background: true,
        description:
          "Lists the network's own installers, each the network's app for a kind of computer or phone as a person installs it the first time, and its public TestFlight link, an iPhone's: what its download page, <address>/download, offers, each installer at <address>/download/<its name>",
        inputs: %{type: "object", properties: %{}},
        outputs: %{type: "object", properties: %{installers: %{type: "array", items: installer}, testflight: testflight}, required: ["installers", "testflight"]}
      },
      %{
        name: "set_testflight_link",
        description:
          "Sets the network's public TestFlight link (https://testflight.apple.com/join/...), which its download page offers an iPhone, or null for none: then it opens TestFlight, where the app is listed for its internal testers",
        inputs: %{type: "object", properties: %{link: testflight}, required: ["link"]},
        outputs: %{type: "object", properties: %{testflight: testflight}, required: ["testflight"]}
      },
      %{
        name: "set_oldest_build",
        description:
          "Sets the oldest build of a client the network serves, as `one builds` names a build (0.52.86+7447.c5340ea3af3b), or null for any: an older one is refused, at the edge where its call would wake a sleeping server and by a server otherwise, and is told it's too old to update itself and to download the app again from <address>/download. Pick one below every device in use (`one builds` lists each device's)",
        inputs: %{type: "object", properties: %{build: %{type: ["string", "null"]}}, required: ["build"]},
        outputs: %{type: "object", properties: %{oldest_build: %{type: ["string", "null"]}}, required: ["oldest_build"]}
      },
      %{
        name: "installer",
        read_only: true,
        background: true,
        description: "Gives one of the network's installers, by its file's name, with a link that downloads it within a minute",
        inputs: %{type: "object", properties: %{name: %{type: "string", description: "Its file's name, as `installers` lists it"}}, required: ["name"]},
        outputs: put_in(installer, [:properties, :link], %{type: "string", description: "Downloads it, within a minute"})
      },
      %{
        name: "publish_installer",
        description:
          "Publishes the network's installer for a kind of computer or phone, in place of the one before: the network's app as a person installs it the first time, which its download page offers",
        inputs: %{
          type: "object",
          properties: %{
            platform: %{type: "string", enum: @platforms},
            name: %{type: "string", description: "Its file's name, as it's downloaded: the PTC App.dmg"},
            build: %{type: "string", description: "The build of the network's app it installs, as `one builds` names it"},
            file: %{type: "string", format: "upload", description: "The installer"},
            sha256: %{type: "string", description: "Its SHA-256, in hex, which whatever downloads it checks"}
          },
          required: ["platform", "name", "build", "file"]
        },
        outputs: %{type: "object", properties: %{installers: %{type: "array", items: installer}}, required: ["installers"]}
      },
      %{
        name: "widget",
        read_only: true,
        description: "The Home Screen widget Dev Builds: a row for each device, pressed to switch it",
        inputs: %{type: "object", properties: %{size: %{type: "string"}}},
        outputs: %{type: "object", properties: %{part: %{type: "string"}}, required: ["part"]}
      }
    ]
  end

  @impl true
  def call("dev_builds", _inputs, call), do: listed(call)

  def call("set_dev_build", %{"device" => device, "on" => on}, call) do
    if device not in Enum.map(devices(call), & &1["id"]), do: raise(Call.Refused, "There's no device with the id #{device}: `dev_builds` lists them.")

    Artifact.update(call.own, "dev_builds", fn was ->
      off = if was, do: JSON.decode!(was)["off"], else: []
      JSON.encode!(%{off: Enum.sort(if on, do: List.delete(off, device), else: Enum.uniq([device | off]))})
    end)

    listed(call)
  end

  def call("installers", _inputs, call), do: %{installers: installers(call), testflight: testflight(call)}

  def call("set_oldest_build", %{"build" => build}, call) do
    if build != nil and not Regex.match?(~r/^\d+\.\d+\.\d+\+\d+/, build),
      do: raise(Call.Refused, "A build is named as `one builds` names it: 0.52.86+7447.c5340ea3af3b.")

    if build, do: Artifact.update(call.own, "oldest-build", fn _was -> build end), else: Artifact.remove(call.own, "oldest-build")
    %{oldest_build: build}
  end

  def call("set_testflight_link", %{"link" => link}, call) do
    if link != nil and not String.starts_with?(link, "https://testflight.apple.com/join/"),
      do: raise(Call.Refused, "A public TestFlight link is https://testflight.apple.com/join/<code>, as App Store Connect gives it.")

    if link, do: Artifact.update(call.own, "testflight", fn _was -> link end), else: Artifact.remove(call.own, "testflight")
    %{testflight: link}
  end

  def call("installer", %{"name" => name}, call) do
    case Enum.find(kept(call), fn {_platform, installer} -> installer["name"] == name end) do
      {platform, installer} -> Map.merge(shown(platform, installer), %{link: Artifact.link(call.own, installer["file"], :read, name).url})
      nil -> raise Call.Refused, "The network has no installer named #{name}: `installers` lists them."
    end
  end

  def call("publish_installer", %{"platform" => platform, "name" => name, "build" => build, "file" => file} = inputs, call) do
    if String.contains?(name, ["/", "\\"]) or String.trim(name) != name or name == "", do: raise(Call.Refused, "An installer's name is a file's name, with no folder: the PTC App.dmg")

    size =
      case Artifact.size(call.own, file) do
        {:ok, size} -> size
        _absent -> raise Call.Refused, "#{file} didn't arrive: send the installer to its upload's link first."
      end

    before = kept(call)[platform]

    Artifact.update(call.own, "installers", fn was ->
      published = %{name: name, build: build, file: file, size: size, sha256: inputs["sha256"]}
      JSON.encode!(Map.put(if(was, do: JSON.decode!(was), else: %{}), platform, published))
    end)

    if before && before["file"] != file, do: Artifact.remove(call.own, before["file"])
    %{installers: installers(call)}
  end

  def call("widget", _inputs, call) do
    %{devices: devices} = listed(call)
    on = Enum.count(devices, & &1.on)

    %{
      part: "column",
      title: false,
      gap: 4,
      parts: [
        %{part: "row", parts: [%{part: "text", text: "Dev Builds", weight: "bold", grow: true}, %{part: "text", text: "#{on} of #{length(devices)}", size: "sm", tone: "muted"}]}
        | for device <- devices do
            %{part: "item", title: device.name, subtitle: seen(device), on: device.on, tool: "set_dev_build", inputs: %{device: device.id}}
          end
      ]
    }
  end

  # The network's installers, by kind of computer or phone, each with the upload it is (`file`).
  defp kept(call) do
    with {:ok, was, _tag} <- Artifact.read(call.own, "installers"), do: JSON.decode!(was), else: (:absent -> %{})
  end

  defp installers(call), do: for({platform, installer} <- Enum.sort(kept(call)), do: shown(platform, installer))

  defp shown(platform, installer) do
    shown = %{platform: platform, name: installer["name"], build: installer["build"], size: installer["size"]}
    if installer["sha256"], do: Map.put(shown, :sha256, installer["sha256"]), else: shown
  end

  # The devices, each on unless it was switched off.
  defp listed(call) do
    off = with {:ok, was, _tag} <- Artifact.read(call.own, "dev_builds"), do: JSON.decode!(was)["off"], else: (:absent -> [])

    %{
      devices:
        for device <- devices(call) do
          %{id: device["id"], name: device["name"], on: device["id"] not in off, connected: device["connected"] == true}
          |> Map.merge(with %{"last_seen" => at} <- device, {:ok, time, _} <- DateTime.from_iso8601(at), do: %{last_seen: DateTime.to_unix(time, :millisecond)}, else: (_ -> %{}))
        end
    }
  end

  defp seen(%{connected: true}), do: "Online"
  defp seen(%{last_seen: at}), do: "Seen " <> Servers.ago(at)
  defp seen(_device), do: "Offline"

  # Your devices that run the One App, by name: apps, not the assistants and browsers signed in beside them, and not
  # a server's own, which `tooling/release` builds for whatever this says (`OneCore.Builds.say/1`).
  defp devices(call) do
    servers = server_devices(call)

    for(%{"kind" => "app"} = device <- Call.tool(call, "sign-in", "devices", %{})["devices"],
        device["id"] not in servers,
        do: device)
    |> Enum.sort_by(&String.downcase(&1["name"]))
  end

  # The devices the servers acting for the caller and the network are on, each one's own `one`
  # (`OneCore.Builds.say/1`), read as `one builds` reads them. A machine that was a server once, as every Mac and PC
  # was before 2 Dec, is a device like any other once it's off every list.
  defp server_devices(call) do
    for {:ok, said, _tag} <- Bucket.read_all(for key <- OneCore.Apps.servers(), do: "servers/#{key}/build"),
        device = JSON.decode!(said)["device"],
        is_binary(device),
        do: device
  end

  defp testflight(call) do
    with {:ok, link, _tag} <- Artifact.read(call.own, "testflight"), do: link, else: (:absent -> nil)
  end
end
