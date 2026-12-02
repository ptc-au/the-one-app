# A call passed along a chain of servers, client → s1 → s2 → …, the deepest of which is late or stuck, in every
# interleaving of how long each server takes before it passes it on and how long an answer takes to come back:
# `elixir core/server/checks/deadlines.exs`.
#
# Each server gives the next the deadline the real `OneCore.Call.Deadline` gives it (`left/3`, `deadline/3`), from
# what its caller said it waits (`_meta.timeout`; none from the client, so `awaited`). Each gives up on the next at
# its deadline and tells its caller the next didn't answer in time, as `OneCore.Call` does, which reaches it an answer's
# way back later. Of every run, with up to 4 servers, a call that's safe to ask again or not, each server taking 0, 0.4
# or 6 s before it passes it on, and answers coming back in 50 ms, 0.9 s or 3 s:
# - no server waits past its own caller's deadline (`within`);
# - where every answer comes back within a server's share, its caller hears the deepest server's caller say the
#   deepest server didn't answer (`deepest`), never one nearer it that answered in time (PTC, 2 Dec: "workspace didn't
#   answer in time" where ptc-network-server didn't). An answer slower than that may be beaten, which the network may
#   do: no doc says how long one takes.
# The code before (every hop has `awaited`) and each mutant must be killed, or this check can't tell.
root = Path.expand("../../..", __DIR__)
Code.compiler_options(ignore_module_conflict: true)
Code.require_file("core/server/lib/one_core/call/deadline.ex", root)
alias OneCore.Call.Deadline

awaited = 30_000
share = Deadline.share()

real = %{left: &Deadline.left/3}

rules = [
  {"as now", real, false},
  {"before: every hop has awaited", %{real | left: fn _until, _now, awaited -> awaited end}, true},
  {"mutant: no share kept", %{real | left: fn until, now, awaited -> if until, do: min(awaited, max(until - now, 0)), else: awaited end}, true},
  {"mutant: the client's call is given awaited past what's left",
   %{real | left: fn until, now, awaited -> if until, do: min(awaited, max(until - now - share, 0)) + share, else: awaited end}, true}
]

# One run: `delays` before each server passes it on, the deepest one never answering; `back` how long an answer takes
# to come back a hop. Gives each server's `{asked at, gave up at, its caller's deadline}` and who's blamed.
run = fn rules, kind, delays, back ->
  # s1 is asked at 0 by the client, which says no timeout: it waits as long as s1 has.
  {hops, _} =
    Enum.map_reduce(delays, {0, nil}, fn delay, {asked, timeout} ->
      until = asked + (timeout || awaited)
      passes = asked + delay
      left = rules.left.(until, passes, awaited)
      deadline = Deadline.deadline(kind, if(kind == :again, do: :infinity, else: nil), left)
      hop = %{asked: asked, until: until, passes: passes, deadline: deadline, gives_up: passes + deadline}
      # The next is asked as it's passed on, told what it's waited for.
      {hop, {passes, deadline}}
    end)

  # The deepest server waiting (the last hop) blames the one it asked. Its answer goes back a hop at a time, each
  # caller hearing it `back` later, if it's still waiting then; one that gave up first blames the one it asked.
  n = length(hops)

  {blamed, _} =
    hops
    |> Enum.with_index(1)
    |> Enum.reverse()
    |> Enum.reduce({nil, nil}, fn {hop, i}, {blamed, heard_at} ->
      cond do
        heard_at == nil -> {i + 1, hop.gives_up + back}
        heard_at <= hop.gives_up -> {blamed, heard_at + back}
        true -> {i + 1, hop.gives_up + back}
      end
    end)

  %{hops: hops, blamed: blamed, deepest: n + 1}
end

broken = fn %{hops: hops, blamed: blamed, deepest: deepest}, back ->
  cond do
    hop = Enum.find(hops, &(&1.gives_up > &1.until)) ->
      "within: a server asked at #{hop.asked} ms waited till #{hop.gives_up} ms, past its caller's #{hop.until} ms"

    back < share and blamed != deepest ->
      "deepest: s#{deepest} didn't answer, and the client heard s#{blamed} didn't"

    true ->
      nil
  end
end

runs =
  for kind <- [:again, :once],
      n <- 1..4,
      delays <- Enum.reduce(1..n, [[]], fn _, acc -> for a <- acc, d <- [0, 400, 6_000], do: [d | a] end),
      back <- [50, 900, 3_000],
      do: {kind, delays, back}

failed =
  for {name, rules, must_be_killed} <- rules do
    found = Enum.find_value(runs, fn {kind, delays, back} = r -> (why = broken.(run.(rules, kind, delays, back), back)) && {why, r} end)

    case {found, must_be_killed} do
      {nil, false} -> IO.puts("ok     #{name}: #{length(runs)} runs") && false
      {{why, _}, true} -> IO.puts("ok     #{name}: killed as it must: #{why}") && false
      {nil, true} -> IO.puts("BROKEN #{name}: it must be killed, and wasn't in #{length(runs)} runs") || true
      {{why, r}, false} -> IO.puts("BROKEN #{name}: #{why}\n  #{inspect(r)}") || true
    end
  end

System.halt(if Enum.any?(failed), do: 1, else: 0)
