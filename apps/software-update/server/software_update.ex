defmodule SoftwareUpdate do
  @moduledoc """
  Software Update: deploys the network's edge once its servers are on a newer build (One Core's hook `edge`), as
  one server is told to by the network's update (`core/edge/updater/updater.ts`). It deploys that server's build of
  the edge (`OneCore.Release.edge/0`) with `deploy.js` beside it, which checks Cloudflare says the edge is live as that build and
  rolls it back if not, and says how it went (`OneCore.Release.edge_deployed/2`).

  It deploys with the network's Cloudflare API token, `CLOUDFLARE_API_TOKEN` in the server's environment, as wrangler
  reads it, which the server's secrets manager gives it (`core/edge/README.md`). A server without it says so, and the
  update has the next one deploy it.

  It also keeps which of the network's devices get dev builds (`dev_builds`), as the network's one setting: every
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
  require Logger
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

  @impl true
  def environment, do: %{"CLOUDFLARE_API_TOKEN" => "to deploy the network's edge"}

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
    if device not in Enum.map(devices(call), & &1["id"]), do: raise("There's no device with the id #{device}: `dev_builds` lists them.")

    Artifact.update(call.own, "dev_builds", fn was ->
      off = if was, do: JSON.decode!(was)["off"], else: []
      JSON.encode!(%{off: Enum.sort(if on, do: List.delete(off, device), else: Enum.uniq([device | off]))})
    end)

    listed(call)
  end

  def call("installers", _inputs, call), do: %{installers: installers(call), testflight: testflight(call)}

  def call("set_testflight_link", %{"link" => link}, call) do
    if link != nil and not String.starts_with?(link, "https://testflight.apple.com/join/"),
      do: raise("A public TestFlight link is https://testflight.apple.com/join/<code>, as App Store Connect gives it.")

    if link, do: Artifact.update(call.own, "testflight", fn _was -> link end), else: Artifact.remove(call.own, "testflight")
    %{testflight: link}
  end

  def call("installer", %{"name" => name}, call) do
    case Enum.find(kept(call), fn {_platform, installer} -> installer["name"] == name end) do
      {platform, installer} -> Map.merge(shown(platform, installer), %{link: Artifact.link(call.own, installer["file"], :read, name).url})
      nil -> raise "The network has no installer named #{name}: `installers` lists them."
    end
  end

  def call("publish_installer", %{"platform" => platform, "name" => name, "build" => build, "file" => file} = inputs, call) do
    if String.contains?(name, ["/", "\\"]) or String.trim(name) != name or name == "", do: raise("An installer's name is a file's name, with no folder: the PTC App.dmg")

    size =
      case Artifact.size(call.own, file) do
        {:ok, size} -> size
        _absent -> raise "#{file} didn't arrive: send the installer to its upload's link first."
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

  @impl true
  def hooks, do: ["edge", "started"]

  @impl true
  def hook("edge", %{"build" => build} = about, call) do
    # A deploy takes minutes, and a hook ten seconds at most.
    Task.start(fn ->
      # The edge asks again while a deploy runs (PTC, 2 Dec: 13 s after the first, for each of 41 builds), and a second
      # deploy of the build empties the folder the first runs in, so both failed, though the edge reached the build.
      # One runs at a time for a build, the name it's held under going when it ends, however it does; it says how it went.
      # Nor while one this server started may still run, as one a restart left does, which says how it went itself
      # (`started`), and which the network's update waits for (`core/edge/checks/edge-deploys.ts`).
      if :global.register_name({__MODULE__, :edge, build}, self()) == :yes and deploying() == nil do
        # A deploy that raises or exits says why it failed, as one that went back does: left unsaid, the update waits out its ten minutes.
        result =
          try do
            with {:ok, token} <- token(call), do: deploy(build, about["until"], token)
          rescue
            error -> {:error, Exception.message(error)}
          catch
            :exit, reason -> {:error, Exception.format_exit(reason)}
          end

        OneCore.Release.edge_deployed(build, result)
      end
    end)

    :ok
  end

  # A deploy a restart of this server left running says how it went once it ends, as it would have had the server not
  # restarted: in a burst of releases each one restarts the server that's deploying, and the next build's deploy waited
  # for the unheard one's end of time (personal network, 4 Dec: up to 10 min a build).
  # Only one this server's run before started: one it started since is its own to say (PTC, 4 Dec: `started` came a
  # second after the next deploy began, and said that one stopped saying nothing once its own end had been read). Once,
  # as `started` may be said more than once.
  def hook("started", _about, _call) do
    beam = System.pid()

    with %{"build" => build, "until" => until, "pid" => pid, "beam" => started} when started != beam <- deploying() do
      Task.start(fn ->
        if :global.register_name({__MODULE__, :ended, build}, self()) == :yes do
          gone(pid, until)
          OneCore.Release.edge_deployed(build, ended(build))
        end
      end)
    end

    nil
  end

  # Where a deploy this server started keeps what it is, `{"build", "until", "beam"}` (`until` its end of time, ms since
  # 1970, by which `deploy.js` has stopped itself, and `beam` the OS process of the server's run that started it), and
  # beside it what its wrapper writes: its process (`.pid`), what it said (`.said`) and, once it ended, its exit status
  # (`.ended`). The folder outlives a restart, which leaves a deploy running, whose parent then is gone.
  defp marker, do: Path.join([OneCore.Server.home(), "edge", "deploying"])

  # The deploy this server started that may still run, or that ended unheard: `%{"build", "until", "beam", "pid"}`, or nil.
  defp deploying do
    with {:ok, text} <- File.read(marker()),
         {:ok, %{"build" => _, "until" => until, "beam" => _} = deploy} <- JSON.decode(text),
         true <- until > System.os_time(:millisecond) or File.exists?(marker() <> ".ended"),
         {:ok, pid} <- File.read(marker() <> ".pid") do
      Map.put(deploy, "pid", String.trim(pid))
    else
      _ -> nil
    end
  end

  # Waits for the deploy's wrapper `pid` to end, or for its end of time `until`. A process that isn't this one's child
  # can only be looked at, not waited for (POSIX's `waitpid` is its parent's, which was this server before it restarted).
  defp gone(pid, until) do
    unless System.os_time(:millisecond) > until or elem(System.cmd("kill", ["-0", pid], stderr_to_stdout: true), 1) != 0 do
      Process.sleep(1_000)
      gone(pid, until)
    end
  end

  defp token(call) do
    case System.get_env("CLOUDFLARE_API_TOKEN") do
      nil -> {:setup, "#{OneCore.Servers.name(call.server) || "This server"} has no CLOUDFLARE_API_TOKEN in its environment"}
      token -> {:ok, token}
    end
  end

  # Why a deploy failed, from what it said: the error Bun says it threw, as its last line is only Bun's version (PTC, 2
  # Dec: "Bun v1.4.4 (Linux x64)" where its token couldn't make a tunnel), or else its last line.
  defp why(said) do
    lines = said |> String.trim() |> String.split("\n")
    Enum.find_value(Enum.reverse(lines), List.last(lines), &with("error: " <> why <- String.trim_leading(&1), do: why, else: (_ -> nil)))
  end

  # Deploys this server's build of the edge from a copy of its own, where Bun installs Wrangler, to the network's
  # address, stopping before `until`, when the network's update may start another (ms since 1970), as `deploy.js` is
  # told: `:ok`, or `{:error, why}`, the error it said (`ended/1`).
  defp deploy(build, until, token) do
    with ^build <- OneCore.Builds.build(),
         from when is_binary(from) <- OneCore.Release.edge(),
         address when is_binary(address) <- Application.get_env(:one_core, :address),
         {:ok, bun} <- OneCore.Programs.path(:bun) do
      folder = Path.join([OneCore.Server.home(), "edge", build])
      File.rm_rf!(folder)
      File.mkdir_p!(Path.dirname(folder))
      File.cp_r!(from, folder)

      case OneCore.Command.run([bun, "install", "--frozen-lockfile"], 300, cd: folder) do
        %{exit: 0} ->
          for file <- [".pid", ".said", ".ended"], do: File.rm(marker() <> file)
          File.write!(marker(), JSON.encode!(%{"build" => build, "until" => until || System.os_time(:millisecond) + 600_000, "beam" => System.pid()}))
          # Its wrapper writes what it says and how it ended beside the marker, where a restart of this server, which
          # leaves it running unheard, finds them (`started`).
          wrapper = ~s(echo $$ > "$0.pid"; "$@" > "$0.said" 2>&1; echo $? > "$0.part"; mv "$0.part" "$0.ended")
          deploy = [bun, "deploy.js", address | if(until, do: ["--until", "#{until}"], else: [])]
          # The fallback server is given what the network's apps read of this server's environment (`environment/0`).
          environment = for {_, %{environment: names}} <- OneCore.Apps.versions(["network"]), name <- Map.keys(names), uniq: true, do: name
          env = [{"CLOUDFLARE_API_TOKEN", token}, {"FALLBACK_ENVIRONMENT", Enum.join(environment, " ")}]
          OneCore.Command.run(["sh", "-c", wrapper, marker() | deploy], 600, cd: folder, env: env)
          ended(build)

        %{stdout: said, stderr: errors} ->
          {:error, why(said <> errors)}
      end
    else
      {:error, why} -> {:error, why}
      nil -> {:error, "This server has no edge to deploy, or no address to deploy it to"}
      other -> {:error, "This server is on #{other}, not #{build}"}
    end
  end

  # How the deploy of `build` went, from what its wrapper left beside the marker, which goes: `:ok` where it exited 0,
  # or `{:error, why}`, the error it said (`why/1`), as where it was stopped and left no exit status (`deploy.js` stops
  # its whole process group at its end of time).
  defp ended(build) do
    said = with {:ok, text} <- File.read(marker() <> ".said"), do: text, else: (_ -> "")

    result =
      case File.read(marker() <> ".ended") do
        {:ok, "0\n"} ->
          Logger.info(String.trim(said))
          File.rm_rf(Path.join([OneCore.Server.home(), "edge", build]))
          :ok

        _ ->
          why = if String.trim(said) == "", do: "The deploy stopped, saying nothing", else: why(said)
          # Its cause first, as a log keeps only the start of what it's given (1,020 characters).
          Logger.error("The edge wasn't deployed: #{why}\n#{said}")
          {:error, why}
      end

    for file <- ["", ".pid", ".said", ".ended"], do: File.rm(marker() <> file)
    result
  end

  defp testflight(call) do
    with {:ok, link, _tag} <- Artifact.read(call.own, "testflight"), do: link, else: (:absent -> nil)
  end
end
