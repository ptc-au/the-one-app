defmodule Sandbox do
  @moduledoc """
  The wall an untrusted app runs behind: a container of its own around a program One Core starts
  (`OneCore.Sandbox`), run from this app's image (`server/runtime/Dockerfile`, the system libraries the program links
  against) through the container contract, as a session over its standard input and output
  (`OneCore.Container.open/4`). So it runs on any network server with Podman, as one of the network's servers runs
  the rest of apps' containers.

  Bubblewrap behind `systemd-run --user` was the wall before, which only a Linux machine with both could make, and
  Microsoft's MXC before that, whose Linux baseline gives the program a shell, `/usr` and `/etc`. This wall gives it
  only what's asked for.
  """
  @behaviour OneCore.App

  # Without it no untrusted app runs, and a network's members with no server of their own can run only untrusted
  # apps.
  @impl true
  def icon, do: "icon.svg"

  @impl true
  def requires, do: %{"core" => ">= 0.51.13"}

  @doc """
  Starts `program` with `arguments` behind the wall, and gives its standard input and output as a port the calling
  process owns, in stream mode: `{:ok, port}`, or `{:error, why}`. `policy` says what it has:

  - `read`: paths it may read, each where it is on this machine. It can read nothing else of the machine's files,
    and write only a folder of its own, which `TMPDIR` names and which goes when it stops.
  - `write`, if it's given: paths it may also write, each where it is on this machine.
  - `env`: its environment, by name. Nothing else of this server's is passed on.
  - `memory`: the most memory it may have, in bytes, or `nil` for no limit but the machine's.

  It has a loopback of its own, whose ports nothing outside reaches, and no other network.

  Its standard error comes with its output. It can start no program outside `read` and its image's, and stops when
  its standard input closes, as the calling process ends, or when `stop/1` stops it.
  """
  def start(program, arguments, %{read: read, env: env, memory: memory} = policy) do
    mounts = Enum.map(read, &{&1, :read}) ++ Enum.map(Map.get(policy, :write, []), &{&1, :write})
    OneCore.Container.open(__MODULE__, "server/runtime", [program | arguments], mounts: mounts, env: Map.put(env, "TMPDIR", "/tmp"), memory: memory)
  end

  @doc "Stops a program `start/3` gave as a port, and everything it started, at once."
  def stop(port), do: OneCore.Container.close(port)
end
