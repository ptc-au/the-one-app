defmodule Sandbox do
  @moduledoc """
  The wall an untrusted app runs behind: this machine's own process sandbox, around a program One Core
  starts (`OneCore.Sandbox`): bubblewrap, the distro's own `bwrap` (Ubuntu's AppArmor lets that one make the
  namespaces it needs), in new namespaces with no network, under a cgroup's memory limit (`systemd-run --scope`, which
  Chrome needs: it reserves far more address space than it uses, which `prlimit --as` counts). A network's servers run
  on Linux.

  Microsoft's MXC was tried first and works, but a server would have to ship its executor as Microsoft's prebuilt
  binaries or build it for every kind of machine, and its Linux baseline gives the program a shell, `/usr` and
  `/etc`. This wall gives it only what's asked for.
  """
  @behaviour OneCore.App

  # Without it no untrusted app runs, and a network's members with no server of their own can run only untrusted
  # apps.
  @impl true
  def icon, do: "icon.svg"

  @impl true
  def requires, do: %{"core" => ">= 0.22.18"}

  @doc """
  Starts `program` with `arguments` behind this machine's sandbox, and gives its standard input and output as a port
  the calling process owns, in stream mode: `{:ok, port}`, or `{:error, why}`. `policy` says what it has:

  - `read`: paths it may read, each where it is on this machine. It can read nothing else of the machine's files
    but its system libraries, and write only a folder of its own, which `TMPDIR` names and which goes when it stops.
  - `write`, if it's given: paths it may also write, each where it is on this machine. A unix socket in one (or in
    its own folder) is how it talks to this server: the wall gives it no network, and the sockets of these folders
    are what it reaches (the relay, `relay/0`, joins them to the ports a program speaks).
  - `devices`, if it's given: device files it may use, as a browser does a GPU (`/dev/dri`).
  - `env`: its environment, by name. Nothing else of this server's is passed on.
  - `memory`: the most memory it may have, in bytes, or `nil` for no limit but the machine's.

  It has a loopback of its own, whose ports nothing outside reaches.

  Its standard error comes with its output. It has no network, can start no program outside `read`, and stops when
  the calling process does.
  """
  def start(program, arguments, %{read: read, env: env, memory: memory} = policy) do
    write = Map.get(policy, :write, [])
    devices = Map.get(policy, :devices, [])

    with {:ok, bwrap} <- found("bwrap", "bubblewrap"),
         {:ok, systemd_run} <- found("systemd-run", "systemd") do
      devices = Enum.flat_map(devices, &["--dev-bind", &1, &1])
      binds = Enum.flat_map(read, &["--ro-bind", &1, &1]) ++ Enum.flat_map(write, &["--bind", &1, &1])
      # The system's own libraries, which the program links against, wherever this distro keeps them.
      system = Enum.flat_map(~w(/usr/lib /usr/lib64 /lib /lib64), &["--ro-bind-try", &1, &1])
      vars = Enum.flat_map(Map.put(env, "TMPDIR", "/tmp"), fn {name, value} -> ["--setenv", name, value] end)

      # Mounts are made in order, so its own /tmp comes first, beneath anything bound inside it.
      walled =
        ["--unshare-all", "--die-with-parent", "--new-session", "--clearenv"] ++
          ["--tmpfs", "/tmp", "--proc", "/proc", "--dev", "/dev"] ++
          devices ++ binds ++ system ++ ["--chdir", "/tmp", "--cap-drop", "ALL"] ++ vars ++ ["--", program | arguments]

      # Nothing of this server's environment is passed on, to bubblewrap either: its process is the sandbox's first,
      # whose environment the program could read. Only `systemd-run` is told where to find the user's systemd.
      runtime = Map.put(unset(), "XDG_RUNTIME_DIR", System.get_env("XDG_RUNTIME_DIR") || false)

      if memory,
        do: opened(systemd_run, scope(memory) ++ [bwrap | walled], runtime),
        else: opened(bwrap, walled, unset())
    end
  end

  @doc """
  What goes before a program for the user's systemd to start it in a cgroup (a scope, so that it's still this
  process's child) that holds `memory` bytes, with no swap: where it goes beyond, the kernel kills it.
  """
  def scope(memory), do: ["--user", "--scope", "--quiet", "-p", "MemoryMax=#{memory}", "-p", "MemorySwapMax=0", "--"]

  @doc """
  This app's relay for this kind of machine, written out where the server keeps its own files the first time, by its
  SHA-256: its path, to be read by the program behind the
  wall and run as `relay [--serve <socket>=<port>]... [--forward <port>=<socket>]... -- <program> [<argument>]...`
  (`server/bin/relay/src/main.rs` says what each does). It's how a program that talks over a port, as Chrome does,
  reaches this server with no network.
  """
  def relay, do: written("relay", OneCore.Builds.target())

  @doc """
  Stops a program `start/3` gave as a port, and everything it started, at once: what's under it is found first (a
  process whose parent is gone is no longer under it) and each is stopped.
  """
  def stop(port) do
    with {:os_pid, pid} <- Port.info(port, :os_pid), do: signal(pid, "KILL")

    :ok
  end

  @doc """
  Freezes a program `start/3` gave as a port and everything it started, so it holds its memory and uses no CPU, until
  `thaw/1`: its scope is frozen by its cgroup. A program left with no memory limit has no scope to freeze.
  """
  def freeze(port), do: paused(port, true)

  @doc "Lets a program `freeze/1` froze run again."
  def thaw(port), do: paused(port, false)

  defp paused(port, frozen?) do
    {:os_pid, pid} = Port.info(port, :os_pid) || raise "The program has ended"

    scope = pid |> then(&File.read!("/proc/#{&1}/cgroup")) |> String.trim() |> String.split("::") |> List.last()
    if scope in ["/", ""], do: raise("The program isn't in a scope of its own, which is what's frozen")
    File.write!("/sys/fs/cgroup#{scope}/cgroup.freeze", if(frozen?, do: "1", else: "0"))

    :ok
  end

  # A signal to a process and all under it.
  defp signal(pid, name) do
    tree =
      case OneCore.Command.run(["ps", "-ax", "-o", "pid=,ppid="], 10) do
        %{exit: 0, stdout: out} ->
          children =
            for line <- String.split(out, "\n"), [child, parent] <- [String.split(line)], reduce: %{} do
              all -> Map.update(all, parent, [child], &[child | &1])
            end

          descendants(children, to_string(pid))

        _ ->
          [to_string(pid)]
      end

    OneCore.Command.run(["kill", "-" <> name | tree], 10)
  end

  defp descendants(children, pid), do: [pid | Enum.flat_map(Map.get(children, pid, []), &descendants(children, &1))]

  defp written(program, kind) do
    built = OneCore.App.file(__MODULE__, "server/bin/#{program}/#{kind}")
    path = Path.join([OneCore.Server.home(), "sandbox", "#{program}-#{Base.encode16(:crypto.hash(:sha256, built), case: :lower)}"])

    if not File.exists?(path) do
      File.mkdir_p!(Path.dirname(path))
      File.write!(path <> ".part", built)
      File.chmod!(path <> ".part", 0o755)
      File.rename!(path <> ".part", path)
    end

    # An older build's goes.
    for old <- Path.wildcard(Path.join(Path.dirname(path), "#{program}-*")), old != path, do: File.rm(old)

    path
  end

  # Each of this server's environment variables, unset.
  defp unset, do: Map.new(System.get_env(), fn {name, _} -> {name, false} end)

  defp found(name, package) do
    case System.find_executable(name) do
      nil -> {:error, "An untrusted app's sandbox needs #{name} on this server, from the package #{package}"}
      path -> {:ok, path}
    end
  end

  defp opened(executable, arguments, env) do
    env = for {name, value} <- env, do: {String.to_charlist(name), value && String.to_charlist(value)}
    {:ok, Port.open({:spawn_executable, executable}, [:binary, :stream, :exit_status, :use_stdio, :stderr_to_stdout, args: arguments, env: env])}
  rescue
    error -> {:error, "The sandbox didn't start: #{Exception.message(error)}"}
  end
end
