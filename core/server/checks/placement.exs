# Where calls run and who holds a database's lease, in every order: `elixir core/server/checks/placement.exs`.
#
# Three servers may run a person's app and hold its database's lease: their own, their laptop and the network's. The
# world makes any of them not ready (offline, overloaded as the relay judges it, draining) or ready again, and each
# server learns of it only when it's told (`notifications/one/seen`), so what one knows may be stale and two may
# disagree. A call lands on a ready server, as the edge picks one, which runs it where the real
# `OneCore.Placement.place/3` says (`OneCore.Apps.takers/3`), passing it on otherwise; where it runs, its database's
# lease is the holder's, which runs it while it answers, and is taken from it at once where the runner knows it isn't
# ready, or once it misses the call's deadline (`Database.Lease`). Taking the lease writes the log's next entry, only
# where nobody did (`Database.Log`): the entry's number is the fencing token, and a holder that lost it without knowing
# writes late. Of every run of up to 6 steps:
# - a call runs on a ready server, if one is and every server knows who is (`reaches`);
# - the lease moves off a holder that isn't ready, at the next call, where another is and every server knows (`moves`);
# - nothing changing, a call doesn't move the lease (`stays`);
# - each log entry is written by one server (`fenced`);
# - a lease is placed only on a server that holds the database's keys, as only the network's lacks them here (`opens`).
# The code before (servers ranked, each by what it said of its own machine's load, which the others no longer heard,
# as on PTC's busy host on 1 Dec), a log that doesn't refuse a second write, and a lease placed on any server that acts
# for them (a ready one without the keys took it, failed to open it and handed it on, with errors on the way) each
# break one.
root = Path.expand("../../..", __DIR__)
Code.compiler_options(ignore_module_conflict: true)
Code.require_file("core/server/lib/one_core/placement.ex", root)

servers = [:own, :laptop, :net]
# The person's database is encrypted, and only their own server and their laptop hold its keys, not the network's
# (`Database.Lease`'s `placed`).
keys = MapSet.new([:own, :laptop])
holding = Enum.filter(servers, &(&1 in keys))
# The own server and the network's share one busy machine, which says it's overloaded by its load.
busy = MapSet.new([:own, :net])

real = %{
  place: &OneCore.Placement.place/3,
  # Whether the holder keeps the lease: placed where it is.
  keeps?: fn place, ready, holder -> holder in place.(holding, ready, holder) end,
  candidates: holding,
  conditional: true
}

# Before: each ranked servers by whether it said its own machine was busy (the others' it no longer heard), then the
# person's own before the network's; the lease went to the first by rank that's ready, as did a call.
rank = fn viewer -> fn s -> {if(s == viewer, do: s in busy, else: false), if(s == :net, do: 1, else: 0)} end end

before = %{
  place: fn candidates, ready, at ->
    ready = Enum.filter(candidates, &(&1 in ready))
    viewer = at || hd(candidates)
    first = ready |> Enum.map(rank.(viewer)) |> Enum.min(fn -> nil end)
    takers = Enum.filter(ready, &(rank.(viewer).(&1) == first))
    if at in takers, do: [at], else: takers
  end,
  keeps?: fn place, ready, holder -> holder in place.(holding, ready, holder) end,
  candidates: holding,
  conditional: true
}

rules = [
  {"as now", real, false},
  {"before: servers ranked, each by its own load", before, true},
  {"mutant: the log takes a second write of an entry", %{real | conditional: false}, true},
  {"before: any server that acts for them may hold the lease", %{real | candidates: servers, keeps?: fn place, ready, holder -> holder in place.(servers, ready, holder) end}, true}
]

# A world: who's ready, what each server knows of that, the log (entry number => writer), and what each server
# believes it holds (the entry it wrote last, if it hasn't read past it).
init = %{
  truth: MapSet.new(servers),
  known: Map.new(servers, &{&1, MapSet.new(servers)}),
  log: %{1 => :own},
  believes: %{own: 1},
  events: []
}

holder = fn world -> world.log[Enum.max(Map.keys(world.log))] end
epoch = fn world -> Enum.max(Map.keys(world.log)) end
# What server `s` knows of who's ready: itself as it is, the others as it was told.
known = fn world, s -> if s in world.truth, do: MapSet.put(world.known[s], s), else: MapSet.delete(world.known[s], s) end

# Writes the log's next entry as `s`, as only one write of each is taken; with the log not conditional, a second
# write of an entry is taken too, and both writers believe they hold it.
write = fn world, s, at, rules ->
  cond do
    not Map.has_key?(world.log, at) ->
      %{world | log: Map.put(world.log, at, s), believes: Map.put(world.believes, s, at)} |> Map.update!(:events, &[{:wrote, at, s} | &1])

    rules.conditional ->
      world

    true ->
      %{world | log: Map.put(world.log, at, s), believes: Map.put(world.believes, s, at)} |> Map.update!(:events, &[{:wrote, at, s} | &1])
  end
end

# One call landing on `l`: where it runs, and the world after it.
call = fn world, l, rules ->
  view = known.(world, l)
  takers = rules.place.(rules.candidates, view, l)
  # Passed on to the first taker that answers (a ready one), or run where it landed where none does.
  runner = if l in takers, do: l, else: Enum.find(takers, l, &(&1 in world.truth))
  view = known.(world, runner)
  h = holder.(world)

  cond do
    h == runner ->
      {runner, world}

    # Without the keys it can't open the database: the call is refused and the lease stays.
    runner not in keys ->
      {:refused, world}

    # It knows the holder isn't to keep it, or the holder didn't answer by the deadline: it takes the lease.
    not rules.keeps?.(rules.place, view, h) or h not in world.truth ->
      world = write.(world, runner, epoch.(world) + 1, rules)
      {if(holder.(world) == runner, do: runner, else: holder.(world)), world}

    true ->
      {h, world}
  end
end

moves = fn world, rules ->
  flips = for s <- servers, do: {"#{s} #{if s in world.truth, do: "not ready", else: "ready"}", %{world | truth: if(s in world.truth, do: MapSet.delete(world.truth, s), else: MapSet.put(world.truth, s))}}
  told = for s <- servers, world.known[s] != world.truth, do: {"#{s} is told who's ready", %{world | known: Map.put(world.known, s, world.truth)}}
  calls = for l <- servers, l in world.truth, do: {"a call lands on #{l}", {:call, l}}
  # A server that believes it holds the lease writes its next entry late, as one that lost it without knowing does.
  late = for {s, at} <- world.believes, at == epoch.(world) or not rules.conditional, s != holder.(world), do: {"#{s} writes late", {:late, s, at}}
  flips ++ told ++ calls ++ late
end

accurate = fn world -> Enum.all?(servers, &(known.(world, &1) == world.truth)) end

step = fn world, {label, move}, rules ->
  case move do
    {:call, l} ->
      before_holder = holder.(world)
      {ran, after_} = call.(world, l, rules)
      {label, after_, %{ran: ran, placed: rules.place.(rules.candidates, known.(world, l), l), before_holder: before_holder, accurate: accurate.(world), quiet: match?([{_, :call} | _], tl(world.events)) or tl(world.events) == []}}

    {:late, s, at} ->
      {label, write.(world, s, at + 1, rules), nil}

    world_after ->
      {label, %{world_after | events: [{label, :world} | world_after.events]}, nil}
  end
end

broken = fn before, label, after_, seen ->
  writers = after_.events |> Enum.filter(&match?({:wrote, _, _}, &1)) |> Enum.group_by(fn {:wrote, at, _} -> at end)
  twice = Enum.find(writers, fn {_at, ws} -> length(ws) > 1 end)

  cond do
    twice -> "fenced: log entry #{elem(twice, 0)} was written by #{inspect(Enum.map(elem(twice, 1), &elem(&1, 2)))}"
    seen == nil -> nil
    (off = Enum.find(seen.placed, &(&1 not in keys))) != nil -> "opens: #{label} placed the lease on #{off}, which doesn't hold the keys"
    seen.accurate and MapSet.size(before.truth) > 0 and seen.ran != :refused and seen.ran not in before.truth -> "reaches: #{label} ran on #{seen.ran}, which isn't ready"
    seen.accurate and seen.ran != :refused and seen.before_holder not in before.truth and MapSet.size(before.truth) > 0 and holder.(after_) not in before.truth -> "moves: #{label} left the lease on #{holder.(after_)}, which isn't ready"
    seen.accurate and seen.quiet and holder.(after_) != seen.before_holder -> "stays: #{label} moved the lease from #{seen.before_holder} to #{holder.(after_)}, where nothing changed"
    true -> nil
  end
end

explore = fn rules ->
  walk = fn walk, world, depth, trace ->
    if depth == 0 do
      {1, nil}
    else
      Enum.reduce_while(moves.(world, rules), {0, nil}, fn {label, move}, {count, _} ->
        world = if match?({:call, _}, move), do: %{world | events: [{label, :call} | world.events]}, else: world
        {label, after_, seen} = step.(world, {label, move}, rules)
        trace = trace ++ [label]

        case broken.(world, label, after_, seen) do
          nil ->
            {more, found} = walk.(walk, after_, depth - 1, trace)
            if found, do: {:halt, {count + more, found}}, else: {:cont, {count + more, nil}}

          why ->
            {:halt, {count, {why, trace}}}
        end
      end)
    end
  end

  walk.(walk, init, 6, [])
end

failed =
  for {name, rules, must_break} <- rules do
    {count, found} = explore.(rules)

    case {found, must_break} do
      {nil, false} -> IO.puts("ok     #{name}: #{count} runs") && false
      {{why, trace}, true} -> IO.puts("ok     #{name}: broke as it must: #{why}\n  steps: #{Enum.join(trace, ", ")}") && false
      {nil, true} -> IO.puts("BROKEN #{name}: it must break, and didn't in #{count} runs") || true
      {{why, trace}, false} -> IO.puts("BROKEN #{name}: #{why}\n  steps: #{Enum.join(trace, ", ")}") || true
    end
  end

System.halt(if Enum.any?(failed), do: 1, else: 0)
