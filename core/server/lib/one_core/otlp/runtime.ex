defmodule OneCore.Otlp.Runtime do
  @moduledoc """
  What this server measures of itself each time its SDK exports metrics: the VM it runs in, and the machine it's on.
  They're OpenTelemetry's observable instruments, read as the SDK exports (`config/runtime.exs`), so an idle server
  still says how it is.

  The VM's are named for the runtime they're of (`process.runtime.beam.*`): memory by kind, processes, the run queues'
  length and how busy the schedulers were since the last export. The machine's are OpenTelemetry's `system.*`: load
  average, memory, the data folder's disk and bytes on the network. The machine's are read from Linux's `/proc` and
  `df`, which is where a server runs unattended; a computer with a desktop app reports its own, which the app does
  (`system.cpu.load_average.1m`), and no server there says more than the VM's.
  """
  alias OpenTelemetryAPIExperimental.{ObservableCounter, ObservableGauge}
  require ObservableCounter
  require ObservableGauge

  @doc "Makes the instruments."
  def start do
    :erlang.system_flag(:scheduler_wall_time, true)
    :persistent_term.put(__MODULE__, :erlang.statistics(:scheduler_wall_time))

    gauge(:"process.runtime.beam.memory.usage", "By", "The VM's memory, by what holds it", &memory/1)
    gauge(:"process.runtime.beam.process.count", "{process}", "How many processes the VM runs", &processes/1)
    gauge(:"process.runtime.beam.run_queue.length", "{process}", "How many processes wait for a scheduler", &run_queue/1)
    gauge(:"process.runtime.beam.scheduler.utilization", "1", "How much of the time since the last export the schedulers ran", &schedulers/1)

    if File.exists?("/proc/loadavg") do
      for {name, index} <- [{:"system.cpu.load_average.1m", 0}, {:"system.cpu.load_average.5m", 1}, {:"system.cpu.load_average.15m", 2}] do
        gauge(name, "{run_queue_item}", "The machine's load average", fn _ -> load(index) end)
      end

      gauge(:"system.memory.usage", "By", "The machine's memory, by state", &system_memory/1)
      gauge(:"system.filesystem.usage", "By", "The disk the server's data is on, by state", &disk/1)

      ObservableCounter.create(:"system.network.io", fn _ -> network() end, nil, %{
        unit: "By",
        description: "Bytes the machine's network interfaces moved, by direction"
      })
    end

    :ok
  end

  defp gauge(name, unit, description, callback),
    do: ObservableGauge.create(name, callback, nil, %{unit: unit, description: description})

  defp memory(_) do
    for {type, bytes} <- :erlang.memory(), type in [:total, :processes, :system, :atom, :binary, :code, :ets],
        do: {bytes, %{"process.runtime.beam.memory.type" => to_string(type)}}
  end

  defp processes(_), do: [{:erlang.system_info(:process_count), %{}}]

  defp run_queue(_), do: [{:erlang.statistics(:total_run_queue_lengths), %{}}]

  # The schedulers' active time over their total, between this reading and the last.
  defp schedulers(_) do
    before = :persistent_term.get(__MODULE__)
    now = :erlang.statistics(:scheduler_wall_time)
    :persistent_term.put(__MODULE__, now)

    {active, total} =
      Enum.zip_reduce(Enum.sort(before), Enum.sort(now), {0, 0}, fn {_, active_before, total_before}, {_, active, total}, {sum_active, sum_total} ->
        {sum_active + active - active_before, sum_total + total - total_before}
      end)

    if total > 0, do: [{active / total, %{}}], else: []
  end

  defp load(index) do
    {value, _} = "/proc/loadavg" |> File.read!() |> String.split() |> Enum.at(index) |> Float.parse()
    [{value, %{}}]
  end

  defp system_memory(_) do
    meminfo = for [key, kib] <- Regex.scan(~r/^(\w+):\s+(\d+) kB/m, File.read!("/proc/meminfo"), capture: :all_but_first), into: %{}, do: {key, String.to_integer(kib) * 1024}
    [total, free, cached, buffers, reclaimable] = Enum.map(~w(MemTotal MemFree Cached Buffers SReclaimable), &Map.fetch!(meminfo, &1))
    cached = cached + reclaimable

    for {state, bytes} <- [used: total - free - cached - buffers, free: free, cached: cached, buffers: buffers],
        do: {bytes, %{"system.memory.state" => to_string(state)}}
  end

  # The disk the server's data folder is on, as `df` says it, in kibibytes.
  defp disk(_) do
    {out, 0} = System.cmd("df", ["-Pk", OneCore.Server.home()])
    [_, used, free | _] = out |> String.split("\n", trim: true) |> List.last() |> String.split() |> tl()
    for {state, kib} <- [used: used, free: free], do: {String.to_integer(kib) * 1024, %{"system.filesystem.state" => to_string(state)}}
  end

  # What every interface but the loopback moved, as the kernel counts it since it started: each line of `/proc/net/dev`
  # is a name and its counters, bytes received first and bytes sent ninth.
  defp network do
    counters =
      for line <- "/proc/net/dev" |> File.read!() |> String.split("\n") |> Enum.drop(2),
          [name, numbers] <- [String.split(line, ":", parts: 2)],
          String.trim(name) != "lo",
          do: numbers |> String.split() |> Enum.map(&String.to_integer/1)

    for {direction, index} <- [{"receive", 0}, {"transmit", 8}],
        do: {Enum.sum_by(counters, &Enum.at(&1, index)), %{"network.io.direction" => direction}}
  end
end
