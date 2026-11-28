defmodule OneCore.Builds do
  @moduledoc """
  Which build each machine runs, and the latest, which a machine takes when it's asked to update.

  A build is named by the version it is, its commit's (`build/0`), and is made for a kind of machine (`target/0`):
  `one/<target>`, the program `one`, and `one-cli/<target>`, `one` without its window, and an installed server, in two
  parts, which a machine puts together (`clients/cli/src/serving.rs`):
  `server-runtime/<target>`, the VM, Elixir, the deps, One Core's NIFs and its config, named by the build that last
  changed them and made only then, and `server-code`, One Core's own code and the UI library, the same for every kind
  of machine and made every time. `tooling/release` makes them and publishes them as the core's release, `builds` on
  GitHub, which every network takes them from: for each kind of machine, a list of the latest of each name, by its
  build, SHA-256, size and the platform's signature, with a link to download it by (`download/1`), which a client
  checks before it runs it (`clients/cli/src/serving.rs`).

  What each machine runs is under whoever's it is: a server's in its own blobs, `servers/<key>/build`, which it
  writes as it starts and as an update of it moves on (`say/1`), and a device's under its user's prefix,
  `devices/<key>`, which it says as it renews its pass (`seen/3`).
  """
  alias OneCore.{Bucket, Cache, Protocol, Servers}

  # The core's release, whose builds every network takes, and the kinds of machine it makes them for.
  @releases "https://github.com/ptc-au/the-one-app/releases/download/builds"
  @targets ~w(linux-x86_64 linux-aarch64 macos-aarch64 windows-x86_64)

  @doc "The build this server is, as `tooling/version` names its commit: `0.15.2+2974.febd37350abc`."
  def build, do: Application.fetch_env!(:one_core, :build)

  @doc """
  The version a build is, Semantic Versioning's, or `nil` for one that doesn't say it, as one from before builds had
  versions (`<count>-<commit>`).
  """
  def version(build) do
    case Version.parse(to_string(build)) do
      {:ok, version} -> version
      :error -> nil
    end
  end

  @doc "How many breaking releases apart the builds `a` and `b` are: 0.19 and 0.21 are 2, and 0.21 and 1.0 any number."
  def apart(a, b) do
    case {series(version(a)), series(version(b))} do
      {{0, a}, {0, b}} -> abs(a - b)
      {a, b} when is_integer(a) and is_integer(b) -> abs(a - b)
      _ -> :infinity
    end
  end

  defp series(%Version{major: 0, minor: minor}), do: {0, minor}
  defp series(%Version{major: major}), do: major
  defp series(nil), do: nil

  @doc "The kind of machine this is, as builds are named, the same as a client names it: `linux-x86_64`, `macos-aarch64`."
  def target do
    [arch | _] = String.split(to_string(:erlang.system_info(:system_architecture)), "-")

    case :os.type() do
      {:unix, :darwin} -> "macos-" <> arch
      {:unix, os} -> "#{os}-#{arch}"
      # Windows' VM says only `win32`, and Erlang/OTP's one Windows build is x64's, which an ARM PC runs emulated.
      {:win32, _} -> "windows-x86_64"
    end
  end

  @doc """
  What this server says of itself, as it starts and as what it is changes: its build, the runtime it runs on, its kind
  of machine, whether that sleeps (`sleeps?/0`), the device it's on, if any, whether it was installed with `one serve on`, which is what takes the latest builds when it's
  asked to update, and what the program keeping it running says of it (`OneCore.Release.status/0`).
  """
  def say(key) do
    info = %{
      build: build(),
      target: target(),
      sleeps: sleeps?(),
      device: Application.get_env(:one_core, :device),
      installed: Application.get_env(:one_core, :installed, false),
      runtime: runtime(),
      protocol: Protocol.range()
    }

    Servers.say("servers/#{key}/build", JSON.encode!(Map.merge(info, OneCore.Release.status())))
  end

  @doc """
  Whether this server's machine sleeps: it runs on a battery, as a laptop or a tablet does, which sleeps once its lid
  shuts or it's left a while, where a desktop or a server in a rack is always on. Looked at once.
  """
  def sleeps? do
    case :persistent_term.get({__MODULE__, :sleeps}, nil) do
      nil -> tap(battery?(), &:persistent_term.put({__MODULE__, :sleeps}, &1))
      sleeps -> sleeps
    end
  end

  # Whether the machine has a battery of its own, not a mouse's (Linux's `scope` of `Device`), as each system says.
  defp battery? do
    case :os.type() do
      {:unix, :darwin} ->
        elem(System.cmd("pmset", ["-g", "batt"]), 0) =~ "InternalBattery"

      {:unix, _} ->
        Enum.any?(Path.wildcard("/sys/class/power_supply/*"), fn supply ->
          File.read(Path.join(supply, "type")) == {:ok, "Battery\n"} and File.read(Path.join(supply, "scope")) != {:ok, "Device\n"}
        end)

      {:win32, _} ->
        String.trim(elem(System.cmd("powershell", ["-NoProfile", "-Command", "@(Get-CimInstance Win32_Battery).Count"]), 0)) not in ["", "0"]
    end
  rescue
    # A system without the command, as a container's may be, has no battery to say of.
    ErlangError -> false
  end

  @doc """
  The runtime this server runs on, `server-runtime/<target>`'s build, which its code was put together with, or `nil`
  where it was built whole, before there were runtimes.
  """
  def runtime do
    case File.read(Path.join(to_string(:code.root_dir()), "runtime")) do
      {:ok, runtime} -> String.trim(runtime)
      {:error, _} -> nil
    end
  end

  @doc """
  The latest build of each name, as the core's release lists them for every kind of machine (`download/1`):
  `%{name => %{\"build\", \"sha256\", \"size\", \"signature\"}}`, where a name is `server-code`, the same for every
  kind, or `<what>/<target>`. A kind whose list can't be read now is left out.
  """
  def latest do
    # Each kind's list is a request to GitHub of its own, so they're asked at once.
    lists = Task.async_stream(@targets, &listed/1, timeout: :infinity) |> Enum.map(fn {:ok, list} -> list end)

    for {target, {:ok, list}} <- Enum.zip(@targets, lists),
        {what, build} <- list,
        into: %{},
        do: {if(what == "server-code", do: what, else: "#{what}/#{target}"), Map.delete(build, "link")}
  end

  @doc """
  The latest builds for a kind of machine, each with a link to download it by, as the core's release lists them:
  `%{\"one\" => ..., \"server-runtime\" => ..., \"server-code\" => ...}`, with whichever there's one of. Every network
  takes the core's builds from there, as a new network's first server is installed from it
  (`clients/cli/src/serving.rs`), so a release reaches every network without naming any (`core/edge/updater/core.ts`).

  `:now` reads the list as it is now, where `:cached` may give one read up to a minute before: what a server takes as
  it updates, which its network's edge read after it was published (`OneCore.Release`), is read `:now`, as a server told
  to prepare in the minute after it last read the list was given the one before, found nothing newer, and was told
  again, two or three times a second until the minute was up (24 Nov, every server in every release).
  """
  def download(target, read \\ :cached)

  def download(target, :now) do
    Cache.invalidate(__MODULE__, target)
    download(target)
  end

  def download(target, :cached) do
    case listed(target) do
      {:ok, list} -> list
      {:error, why} -> raise "The core's builds for #{target} couldn't be read: #{why}"
    end
  end

  # The core's release's list for a kind of machine, read again a minute after it last was, and none for a kind it
  # makes no builds for.
  defp listed(target) do
    Cache.fetch(__MODULE__, target, fn ->
      # GitHub serves a list by its link as it was for minutes after a release replaces it (28 Nov: over 80 s, and
      # every server took that long to hear of a build), as it keeps what it served for each address, so each read
      # asks for one it hasn't served.
      case Req.get("#{@releases}/#{target}.json?#{System.os_time()}", decode_body: false, retry: :transient) do
        {:ok, %{status: 200, body: body}} -> {:commit, {:ok, Map.delete(JSON.decode!(body), "server")}, expire: 60_000}
        {:ok, %{status: 404}} -> {:commit, {:ok, %{}}, expire: 60_000}
        {:ok, %{status: status}} -> {:ignore, {:error, "the release answered #{status}"}}
        {:error, why} -> {:ignore, {:error, Exception.message(why)}}
      end
    end)
  end

  @doc """
  The count of commits in a build's metadata (`tooling/version`), which only grows on main: `0.22.4+3100.abcdef` is
  3100, and one that doesn't say its version 0.
  """
  def count(build) do
    with %Version{build: metadata} when is_binary(metadata) <- version(build),
         {count, _commit} <- Integer.parse(metadata),
         do: count,
         else: (_ -> 0)
  end

  @doc """
  Keeps which build the device whose key is `device`, `by`'s, says it is, the protocol it speaks, its name and the
  `command` that ran it if a terminal did, when that's changed.
  """
  def seen(by, device, %{} = info) do
    info = Map.take(info, ~w(build target name protocol command))
    blob = "#{by}/devices/#{device}"

    case Bucket.read(blob) do
      {:ok, was, tag} -> if JSON.decode!(was) != info, do: Bucket.replace(blob, JSON.encode!(info), tag)
      :absent -> Bucket.write(blob, JSON.encode!(info))
    end

    :ok
  end

  def seen(_by, _device, _said), do: :ok

  @doc """
  What each of `by`'s `devices` calls itself, the command that ran it and the kind of machine it runs on, as it said
  when it last connected (`seen/3`): `%{device => %{"name" => name, "command" => command, "target" => target}}`, with
  each only where the device said it. It's what its person has called it since, where the name it signed in under isn't,
  and a device let in before the network asked for a command says it here.
  """
  def said(by, devices) do
    reads = Bucket.read_all(Enum.map(devices, &"#{by}/devices/#{&1}"))

    for {device, {:ok, info, _tag}} <- Enum.zip(devices, reads), into: %{} do
      said = for {key, value} <- Map.take(JSON.decode!(info), ~w(name command target)), is_binary(value) and value != "", into: %{}, do: {key, value}
      {device, said}
    end
  end
end
