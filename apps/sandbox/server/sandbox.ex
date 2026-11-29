defmodule Sandbox do
  @moduledoc """
  The wall an untrusted app runs behind: this machine's own process sandbox, around a program One Core
  starts (`OneCore.Sandbox`). On Linux it's bubblewrap, the distro's own `bwrap` (Ubuntu's AppArmor lets that one
  make the namespaces it needs), in new namespaces with no network, under a cgroup's memory limit (`systemd-run --scope`, which Chrome needs: it
  reserves far more address space than it uses, which `prlimit --as` counts). On a
  Mac it's a Seatbelt profile (`sandbox-exec`). On Windows it's an AppContainer, Windows' own sandbox for apps, under
  a job object's memory limit, which this app's own program starts the program in (`server/bin/wall/`), as
  Windows has no program of its own for that.

  Microsoft's MXC was tried first and works, but a server would have to ship its executor as Microsoft's prebuilt
  binaries or build it for every kind of machine, and its Linux baseline gives the program a shell, `/usr` and
  `/etc`. On Windows its executor passes a program's standard input and output through, but it has no memory limit,
  needs Windows 11 as updated from August 2026, comes only in a 534 MB release or a 118 MB package, and sends Microsoft
  four required telemetry events with no way to turn them off. These walls give it only what's asked for.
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
  - `devices`, if it's given, on Linux: device files it may use, as a browser does a GPU (`/dev/dri`).
  - `ports`, if it's given: ports of its own loopback it may listen on and connect to, as a program joined to those
    sockets does. Linux and Windows give it a loopback of its own already; a Mac has only this machine's, so the
    profile names these.
  - `seatbelt`, if it's given, on a Mac: more rules for its profile, in Seatbelt's own language, for what a program
    needs of the system that the rest doesn't say (a browser's mach services and GPU). They follow the rules above, so
    a `deny` among them holds.
  - `env`: its environment, by name. Nothing else of this server's is passed on.
  - `memory`: the most memory it may have, in bytes, where the machine can say so (Linux and Windows), or `nil` for
    no limit but the machine's.

  Its standard error comes with its output. It has no network, can start no program outside `read`, and stops when
  the calling process does.
  """
  def start(program, arguments, %{read: read, env: env, memory: memory} = policy) do
    write = Map.get(policy, :write, [])
    ports = Map.get(policy, :ports, [])
    devices = Map.get(policy, :devices, [])
    seatbelt = Map.get(policy, :seatbelt, "")

    case :os.type() do
      {:unix, :linux} -> linux(program, arguments, read, write, devices, env, memory)
      {:unix, :darwin} -> mac(program, arguments, read, write, ports, seatbelt, env)
      {:win32, _} -> windows(program, arguments, read, write, env, memory)
      other -> {:error, "This server's machine (#{inspect(other)}) has no sandbox for apps yet"}
    end
  end

  defp linux(program, arguments, read, write, devices, env, memory) do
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
        do: opened(systemd_run, scope(memory) ++ [bwrap | walled], runtime, nil),
        else: opened(bwrap, walled, unset(), nil)
    end
  end

  @doc """
  What goes before a program for the user's systemd to start it in a cgroup (a scope, so that it's still this
  process's child) that holds `memory` bytes, with no swap: where it goes beyond, the kernel kills it.
  """
  def scope(memory), do: ["--user", "--scope", "--quiet", "-p", "MemoryMax=#{memory}", "-p", "MemorySwapMax=0", "--"]

  # Seatbelt reads its profile from the command line. Paths go into it as string literals, which a path can't break
  # out of: they're quoted, and a quote or backslash in one is refused.
  defp mac(program, arguments, read, write, ports, seatbelt, env) do
    folder = Path.join(System.tmp_dir!(), "one-sandbox-" <> Base.encode16(:crypto.strong_rand_bytes(8), case: :lower))

    if Enum.any?([folder | read ++ write], &String.contains?(&1, ["\"", "\\"])) do
      {:error, "A path the sandbox is given has a quote or a backslash in it"}
    else
      File.mkdir_p!(folder)
      folder = real(folder)
      paths = &Enum.map_join(&1, " ", fn path -> ~s|(subpath "#{real(path)}")| end)
      # Seatbelt honours only the first path of a unix socket filter, so each folder has rules of its own.
      sockets =
        Enum.map_join([folder | write], "\n      ", fn path ->
          ~s|(allow network-bind network-inbound (local unix-socket (subpath "#{real(path)}")))\n      (allow network-outbound (remote unix-socket (subpath "#{real(path)}")))|
        end)

      loopback = fn filter -> Enum.map_join(ports, " ", &~s|(#{filter} ip "localhost:#{&1}")|) end

      profile = """
      (version 1)
      (deny default)
      (allow process-fork)
      (allow process-exec #{paths.(read)})
      (allow file-read* #{paths.(read ++ ["/usr/lib", "/System", "/private/var/db/timezone"])})
      (allow file-read* (literal "/") (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random"))
      (allow file-read-metadata)
      (allow file-read* file-write* (subpath "#{folder}") #{paths.(write)})
      (allow file-write-data (literal "/dev/null"))
      #{sockets}
      #{if ports != [], do: "(allow network-bind network-inbound #{loopback.("local")})\n      (allow network-outbound #{loopback.("remote")})"}
      (allow sysctl-read)
      (allow signal (target self))
      #{seatbelt}
      """

      # Nothing of this server's environment is passed on.
      env = Map.merge(unset(), Map.put(env, "TMPDIR", folder))
      opened("/usr/bin/sandbox-exec", ["-p", profile, program | arguments], env, folder)
    end
  end

  defp windows(program, arguments, read, write, env, memory) do
    wall = wall()

    walled =
      Enum.flat_map(read, &["--read", &1]) ++
        Enum.flat_map(write, &["--write", &1]) ++
        Enum.flat_map(env, fn {name, value} -> ["--env", "#{name}=#{value}"] end) ++
        if(memory, do: ["--memory", to_string(memory)], else: []) ++ ["--", program | arguments]

    # The wall's own environment is this server's with each variable unset but `SystemRoot`: Windows refuses to start a
    # program with none (`eacces`). The wall gives its program an environment of its own.
    opened(wall, walled, Map.reject(unset(), fn {name, _} -> String.upcase(name) == "SYSTEMROOT" end), nil)
  end

  @doc """
  This app's program on Windows, the wall, written out where the server keeps its own files the first time, by its
  SHA-256: its path.
  """
  def wall, do: written("wall", "windows-x86_64", ".exe")

  @doc """
  This app's relay for this kind of machine, written out the same way: its path, to be read by the program behind the
  wall and run as `relay [--serve <socket>=<port>]... [--forward <port>=<socket>]... -- <program> [<argument>]...`
  (`server/bin/relay/src/main.rs` says what each does). It's how a program that talks over a port, as Chrome does,
  reaches this server with no network.
  """
  def relay, do: written("relay", OneCore.Builds.target(), if(match?({:win32, _}, :os.type()), do: ".exe", else: ""))

  @doc """
  This app's preload for Windows, a library the relay loads into a program before it runs (`relay --preload <it>`,
  `server/bin/hook/src/lib.rs` says what it does), written out the same way: its path.
  """
  def hook, do: written("hook", "windows-x86_64", ".dll")

  @doc """
  Stops a program `start/3` gave as a port, and everything it started, at once. Linux's wall ends with its program, and
  Windows' with its job, so there it's the program; a Mac's has no such thing, so what's under it is found first (a
  process whose parent is gone is no longer under it) and each is stopped.
  """
  def stop(port) do
    with {:os_pid, pid} <- Port.info(port, :os_pid), do: signal(pid, "KILL")
    :ok
  end

  @doc """
  Freezes a program `start/3` gave as a port and everything it started, so it holds its memory and uses no CPU, until
  `thaw/1`: Linux's scope is frozen by its cgroup, a Mac's processes are stopped (SIGSTOP), and Windows' are
  suspended. A program left with no memory limit on Linux has no scope to freeze.
  """
  def freeze(port), do: paused(port, true)

  @doc "Lets a program `freeze/1` froze run again."
  def thaw(port), do: paused(port, false)

  defp paused(port, frozen?) do
    {:os_pid, pid} = Port.info(port, :os_pid) || raise "The program has ended"

    case :os.type() do
      {:unix, :linux} ->
        scope = pid |> then(&File.read!("/proc/#{&1}/cgroup")) |> String.trim() |> String.split("::") |> List.last()
        if scope in ["/", ""], do: raise("The program isn't in a scope of its own, which is what's frozen")
        File.write!("/sys/fs/cgroup#{scope}/cgroup.freeze", if(frozen?, do: "1", else: "0"))

      {:unix, :darwin} ->
        signal(pid, if(frozen?, do: "STOP", else: "CONT"))

      {:win32, _} ->
        case OneCore.Command.run([wall(), if(frozen?, do: "--suspend", else: "--resume"), to_string(pid)], 30) do
          %{exit: 0} -> :ok
          %{stderr: why, stdout: said} -> raise "The wall couldn't #{if frozen?, do: "suspend", else: "resume"} the program: #{String.trim(why <> said)}"
        end
    end

    :ok
  end

  # A signal to a process and all under it; on Windows, it's ended, `/T` with the tree.
  defp signal(pid, name) do
    case :os.type() do
      {:win32, _} ->
        OneCore.Command.run(["taskkill", "/PID", to_string(pid), "/T", "/F"], 10)

      _ ->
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
  end

  defp descendants(children, pid), do: [pid | Enum.flat_map(Map.get(children, pid, []), &descendants(children, &1))]

  defp written(program, kind, extension) do
    built = OneCore.App.file(__MODULE__, "server/bin/#{program}/#{kind}")
    path = Path.join([OneCore.Server.home(), "sandbox", "#{program}-#{Base.encode16(:crypto.hash(:sha256, built), case: :lower)}#{extension}"])

    if not File.exists?(path) do
      File.mkdir_p!(Path.dirname(path))
      File.write!(path <> ".part", built)
      File.chmod!(path <> ".part", 0o755)
      File.rename!(path <> ".part", path)
    end

    # An older build's goes. Windows doesn't remove one a running child still has: it goes with the next.
    for old <- Path.dirname(path) |> Path.join("#{program}-*#{extension}") |> String.replace("\\", "/") |> Path.wildcard(), Path.expand(old) != Path.expand(path), do: File.rm(old)

    path
  end

  # Each of this server's environment variables, unset.
  defp unset, do: Map.new(System.get_env(), fn {name, _} -> {name, false} end)

  # A path as Seatbelt matches it: with every symlink in it followed (a Mac's /var is /private/var).
  defp real(path) do
    path
    |> Path.expand()
    |> Path.split()
    |> Enum.reduce(fn part, at ->
      next = Path.join(at, part)

      case :file.read_link_all(next) do
        {:ok, target} -> real(Path.expand(to_string(target), at))
        _ -> next
      end
    end)
  end

  defp found(name, package) do
    case System.find_executable(name) do
      nil -> {:error, "An untrusted app's sandbox needs #{name} on this server, from the package #{package}"}
      path -> {:ok, path}
    end
  end

  # The folder a Mac's sandbox writes to goes once the program stops.
  # A Mac's program starts in its own folder, which is the one folder it may read and write.
  defp opened(executable, arguments, env, folder) do
    env = for {name, value} <- env, do: {String.to_charlist(name), value && String.to_charlist(value)}
    options = [:binary, :stream, :exit_status, :use_stdio, :stderr_to_stdout, args: arguments, env: env]
    options = if folder, do: [{:cd, folder} | options], else: options
    port = Port.open({:spawn_executable, executable}, options)

    if folder do
      spawn(fn ->
        watched = Port.monitor(port)
        receive do: ({:DOWN, ^watched, :port, _, _} -> File.rm_rf(folder))
      end)
    end

    {:ok, port}
  rescue
    error -> {:error, "The sandbox didn't start: #{Exception.message(error)}"}
  end
end
