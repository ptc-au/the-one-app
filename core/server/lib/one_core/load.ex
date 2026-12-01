defmodule OneCore.Load do
  @moduledoc """
  Whether this server's machine is overloaded, which it says with what it is (`server_overloaded`,
  `OneCore.Release.status/0`), at the network's edge and to the other servers: a machine that's overloaded is given no
  new work while another that may run it isn't (`OneCore.Apps.takers/3`, the edge's `relay/route.ts`), and hands its
  databases' leases to one (`Database.Lease`). PTC's `workspace`, a shared machine whose agents' builds kept it at a
  load of 16 to 20 on 16 cores, answered a ping in 0.4 to 1 s, and every call of its person's apps waited on it
  (30 Nov).

  Overloaded is a load average over the last minute of at least one process for each of its processors: every
  processor is busy, and new work waits its turn. Linux counts a process running or waiting to run, or waiting for its
  disk, a Mac one running or waiting to run (`checks/assumptions.exs`). It's overloaded until the load falls under
  `@under` for each, so a machine near the line doesn't go back and forth, and with it where calls go.

  Windows has no load average, so a server there never says it's overloaded. What a server says is a hint, which may
  be stale or wrong by the time anyone reads it: whatever it says, a call runs once, on a server that may run it.
  """
  use GenServer
  require Logger

  # How often the load is read, in milliseconds: the average is of the last minute, and Linux works it out every 5 s.
  @every 15_000

  # Overloaded from a load of one process for each processor, until it's under this.
  @over 1.0
  @under 0.75

  def start_link(_), do: GenServer.start_link(__MODULE__, nil, name: __MODULE__)

  @doc "Whether this server says it's overloaded, as `overloaded/2` last found."
  def overloaded?, do: OneCore.Release.status()["server_overloaded"] == true

  @doc """
  Whether a machine whose load is `per_core` processes for each of its processors is overloaded, where it `was` or
  wasn't: from `@over`, until it's under `@under`. A load that can't be read leaves it as it was.
  """
  def overloaded(was, nil), do: was
  def overloaded(true, per_core), do: per_core >= @under
  def overloaded(false, per_core), do: per_core >= @over

  @impl true
  def init(nil), do: {:ok, nil, {:continue, :read}}

  @impl true
  def handle_continue(:read, state), do: {:noreply, read(state)}

  @impl true
  def handle_info(:read, state), do: {:noreply, read(state)}

  defp read(_state) do
    Process.send_after(self(), :read, @every)
    was = overloaded?()
    per_core = per_core()
    now = overloaded(was, per_core)

    if now != was do
      Logger.info("This server is #{if now, do: "overloaded", else: "no longer overloaded"}: a load of #{Float.round(per_core, 2)} for each processor")
      OneCore.Release.told(%{"server_overloaded" => now})
    end
  end

  # The load average over the last minute for each processor, or `nil` where the system has none (Windows) or it
  # can't be read.
  defp per_core do
    with load when is_float(load) <- minute(),
         processors when is_integer(processors) <- :erlang.system_info(:logical_processors_available) |> known() do
      load / processors
    else
      _ -> nil
    end
  end

  defp known(:unknown), do: :erlang.system_info(:logical_processors)
  defp known(processors), do: processors

  defp minute do
    case :os.type() do
      {:unix, :linux} -> File.read!("/proc/loadavg") |> String.split() |> hd() |> String.to_float()
      {:unix, :darwin} -> elem(System.cmd("sysctl", ["-n", "vm.loadavg"]), 0) |> String.split() |> Enum.at(1) |> String.to_float()
      _ -> nil
    end
  rescue
    _ -> nil
  end
end
