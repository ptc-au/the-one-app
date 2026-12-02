# Which of a device's runs a server asks, in every order they can come in: `elixir core/server/checks/runs.exs`.
#
# `OneCore.Server.Runs.asked/2` is run, unchanged, as `OneCore.Server.ask_device/3` runs it, over every list of up to
# 6 runs a server can ask: the run watching it, then the device's runs the edge says are connected to the relay. Each
# run, as it's asked, is any of:
# - `:app`, the device's app, which does it and answers;
# - `:command`, a `one` command, which offers none of the device's tools and answers so (-32601);
# - `:gone`, not reached: the device asleep, its app reconnecting or started again under a new run, the relay's
#   holder restarting so the edge's list is stale, or a run that watched this server and went;
# - `:stops`, the app, which took it and went before it answered, so it may have done it;
# - `:refuses`, a run that answered with anything else: the tool's own error, or a device that moved to another
#   network, which refuses servers that aren't its own (`NOT_A_SERVER_OF_THIS_DEVICE`).
# The same run may be asked twice (it watches this server and is connected to the relay), and two servers asking at
# once each run this on what they're given, so it's checked per call. Of every call:
# - it's done at most once: no run is asked after one that did it or may have;
# - it's done where any run that's asked could: the outcome is the first run that answered other than -32601, or
#   stopped, never a `one` command's answer while the app was there to ask;
# - with no such run, it's a command's -32601 where one answered, else `:unreachable` (which has the device woken).
# Each mutant must be killed: the code before this (2 Dec: the first answer, often a `one` command's, was the
# outcome, so no server reached the Mac's app), and asking on after a run stopped.
root = Path.expand("../../..", __DIR__)
Code.require_file("core/server/lib/one_core/server/runs.ex", root)

missing =
  JSON.encode!(%{jsonrpc: "2.0", id: 1, error: %{code: -32601, message: "This device has no tools/call mcp_about"}})

done = JSON.encode!(%{jsonrpc: "2.0", id: 1, result: %{structuredContent: %{}}})

refused =
  JSON.encode!(%{
    jsonrpc: "2.0",
    id: 1,
    error: %{code: -32000, message: "Only a server acting for this device's person asks it"}
  })

outcome = fn
  :app -> {:ok, done}
  :command -> {:ok, missing}
  :gone -> :unreachable
  :stops -> :stopped
  :refuses -> {:ok, refused}
end

rules = %{
  now: &OneCore.Server.Runs.asked/2,
  before: fn
    :unreachable, so_far -> {:cont, so_far}
    outcome, _ -> {:halt, outcome}
  end,
  on_after_stopped: fn
    :stopped, so_far -> {:cont, so_far}
    outcome, so_far -> OneCore.Server.Runs.asked(outcome, so_far)
  end
}

kinds = [:app, :command, :gone, :stops, :refuses]

lists =
  Enum.flat_map(1..6, fn n ->
    Enum.reduce(1..n, [[]], fn _, lists -> for list <- lists, kind <- kinds, do: [kind | list] end)
  end)

# A call over `runs`: which were asked, in order, and what it came to, as `ask_device/3`'s `reduce_while` has it.
call = fn asked, runs ->
  Enum.reduce_while(runs, {[], :unreachable}, fn kind, {seen, so_far} ->
    case asked.(outcome.(kind), so_far) do
      {:cont, so_far} -> {:cont, {[kind | seen], so_far}}
      {:halt, outcome} -> {:halt, {[kind | seen], outcome}}
    end
  end)
  |> then(fn {seen, outcome} -> {Enum.reverse(seen), outcome} end)
end

broken = fn runs, {seen, got} ->
  did = Enum.count(seen, &(&1 in [:app, :stops]))
  first = Enum.find(runs, &(&1 in [:app, :stops, :refuses]))

  want =
    cond do
      first -> outcome.(first)
      :command in runs -> {:ok, missing}
      true -> :unreachable
    end

  cond do
    did > 1 -> "done #{did} times"
    got != want -> "came to #{inspect(got)}, not #{inspect(want)}"
    true -> nil
  end
end

check = fn asked ->
  Enum.find_value(lists, fn runs -> if why = broken.(runs, call.(asked, runs)), do: {runs, why} end)
end

IO.puts("#{length(lists)} lists of runs")

case check.(rules.now) do
  nil -> IO.puts("ok: every call is done at most once, by the first run that can")
  {runs, why} -> raise "#{inspect(runs)}: #{why}"
end

for {name, mutant} <- Map.delete(rules, :now) do
  case check.(mutant) do
    nil -> raise "mutant #{name} survived"
    {runs, why} -> IO.puts("mutant #{name} killed: #{inspect(runs)} #{why}")
  end
end

# The listing (`OneCore.Server.Runs.listed/1`) and the asking together, over every device of up to 5 runs connected to
# the relay, each the app or a `one` command, from a build that says whether it answers the device's tools or from
# before, which doesn't, and each still there or gone since the edge last said (a command that ended, an app that
# restarted under a new run). Of each:
# - the device is listed while any run of it is;
# - a command that says so is never asked, so one that's gone costs no wait (2 Dec: workspace's agents' commands made
#   every Apple app's call wait 5 s);
# - a call reaches an app that's there, whatever the builds.
# The mutant, listing every run, must be killed.
runs_of = [
  {:app, true, :here},
  {:app, nil, :here},
  {:app, true, :gone},
  {:command, false, :here},
  {:command, false, :gone},
  {:command, nil, :here},
  {:command, nil, :gone}
]

listings = %{now: &OneCore.Server.Runs.listed/1, every: fn runs -> Enum.group_by(runs, &elem(&1, 0), &elem(&1, 1)) end}

devices =
  Enum.flat_map(1..5, fn n ->
    Enum.reduce(1..n, [[]], fn _, lists -> for list <- lists, run <- runs_of, do: [run | list] end)
  end)

wrong = fn listed, device ->
  connected = Enum.with_index(device, fn {kind, tools, there}, i -> {"device", "#{i}", tools, kind, there} end)
  by = Map.new(connected, fn {_, run, _, kind, there} -> {run, {kind, there}} end)
  lists = listed.(Enum.map(connected, fn {device, run, tools, _, _} -> {device, run, tools} end))
  asked = Map.get(lists, "device")

  kind_of = fn run ->
    case by[run] do
      {_, :gone} -> :gone
      {:app, :here} -> :app
      {:command, :here} -> :command
    end
  end

  {_seen, got} = call.(&OneCore.Server.Runs.asked/2, Enum.map(asked || [], kind_of))
  app = Enum.any?(device, &match?({:app, _, :here}, &1))

  cond do
    asked == nil -> "isn't listed"
    Enum.any?(asked, &match?({:command, false, _}, Enum.at(device, String.to_integer(&1)))) -> "a command that says so is asked"
    app and got != {:ok, done} -> "the app is there and the call came to #{inspect(got)}"
    true -> nil
  end
end

checked = fn listed -> Enum.find_value(devices, fn device -> if why = wrong.(listed, device), do: {device, why} end) end
IO.puts("#{length(devices)} devices")

case checked.(listings.now) do
  nil -> IO.puts("ok: every device is listed with the runs that answer its tools, and its app is reached")
  {device, why} -> raise "#{inspect(device)}: #{why}"
end

case checked.(listings.every) do
  nil -> raise "mutant every survived"
  {device, why} -> IO.puts("mutant every killed: #{inspect(device)} #{why}")
end
