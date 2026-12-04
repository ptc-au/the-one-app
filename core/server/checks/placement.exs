# Where calls run and who holds a database's lease, in every interleaving: `elixir core/server/checks/placement.exs`.
#
# A network runs one server of its own, and its Cloudflare fallback, which is on the network's list too; a person's
# laptop is on their own list, and runs only the services installed on it. Only the network's servers run an app's
# calls and hold a database's lease (`OneCore.Apps.servers/1`, `OneCore.Apps.runs?/1`). The environment makes any
# server not ready (offline, overloaded as the relay judges it, draining) or ready again, has the relay lose a running
# network server's connection (it says it's stopped, as it says of one that's off, though the others reach it
# directly) or have it again, and stops one or starts it again; each server learns of it only when it's told
# (`notifications/one/seen`), so what one knows may be stale and two may disagree. A call lands on any server that
# answers: one the laptop doesn't run passes on to a network server that answers, or fails (`OneCore.Call.run_elsewhere/2`),
# and one a network server lands is run where the real `OneCore.Placement.place/3` says (`OneCore.Apps.takers/1`), passing
# it on otherwise; where it runs, its database's lease is the holder's, which runs it while it answers, and is taken from
# it at once where the runner knows it isn't to keep it, or once it misses the call's deadline (`Database.Lease`).
# Taking the lease writes the log's next entry, only where nobody did (`Database.Log`): the entry's number is the
# fencing token, and a stale owner writes late.
# Of every run of up to 6 steps:
# - a call runs on a ready network server, if one is and every server knows who is (`reaches`);
# - a call runs, and the lease is held, only on a network server (`network`);
# - the lease moves off a holder that isn't ready, at the next call, where another is and every server knows (`moves`);
# - nothing changing, a call doesn't move the lease (`stays`);
# - a call isn't placed on a server that's off, but where it landed, as all a server knows is that the relay says
#   it's stopped (`asks`);
# - the relay losing a holder that's running doesn't move its lease (`dropped`), as every lease moved off
#   ptc-network-server to a laptop when the relay Worker hit Cloudflare's CPU limit (PTC, 2 Dec);
# - each log entry is written by one server (`fenced`);
# - a call that lands on a network server runs on the network's active server, as the edge names it, while that's
#   ready and every server knows (`one`), so what runs and what's held is on one server.
# The code before (a person's own servers ran their apps and held their leases, so calls hopped from the Mac to the
# network's server and back, PTC, 2 Dec), servers ranked by what each said of its own machine's load, a log that
# doesn't refuse a second write, and a server the relay says is stopped taken as not ready each violate one.
root = Path.expand("../../..", __DIR__)
Code.compiler_options(ignore_module_conflict: true)
Code.require_file("core/server/lib/one_core/placement.ex", root)

servers = [:net, :fallback, :laptop]
# The network's server shares a busy machine, which says it's overloaded by its load.
busy = MapSet.new([:net])
person = "users/alice"
lists = %{person => [:laptop], "network" => [:net, :fallback]}
network = lists["network"]

# The servers that may run a call and hold the lease: the network's (`OneCore.Apps.servers/1`).
real = %{place: &OneCore.Placement.place/3, kept: &OneCore.Placement.kept/3, active: &OneCore.Placement.active/2, candidates: network, conditional: true}

# Before: each ranked servers by whether it said its own machine was busy (the others' it no longer heard), then the
# network's own before its fallback; the lease went to the first by rank that's ready, as did a call.
rank = fn viewer -> fn s -> {if(s == viewer, do: s in busy, else: false), if(s == :net, do: 1, else: 0)} end end

before = fn candidates, ready, at ->
  ready = Enum.filter(candidates, &(&1 in ready))
  viewer = at || hd(candidates)
  first = ready |> Enum.map(rank.(viewer)) |> Enum.min(fn -> nil end)
  takers = Enum.filter(ready, &(rank.(viewer).(&1) == first))
  if at in takers, do: [at], else: takers
end

rules = [
  {"as now", real, false},
  {"before: a person's own servers run their apps", %{real | candidates: lists[person] ++ network}, true},
  {"before: servers ranked, each by its own load", %{real | place: before, active: fn ready, _active -> ready end}, true},
  {"mutant: the log takes a second write of an entry", %{real | conditional: false}, true},
  {"before: any ready server takes, the edge's active one or not", %{real | active: fn ready, _active -> ready end}, true},
  {"before: a server the relay says is stopped isn't ready", %{real | kept: fn ready, _stopped, _at -> ready end}, true},
  {"mutant: every server the relay says is stopped is ready", %{real | kept: fn ready, stopped, _at -> Enum.uniq(ready ++ stopped) end}, true},
  {"mutant: a server the relay says is stopped is ready where it isn't at", %{real | kept: fn ready, stopped, at -> Enum.uniq(ready ++ (stopped -- [at])) end}, true}
]

# A world: who's ready, what each server knows of it, the log (entry number => writer), and what each
# server believes it holds (the entry it wrote last, if it hasn't read past it).
# `truth` is who's ready as each says (not draining, not overloaded), `lost` the running servers whose relay
# connection dropped, and `off` those stopped.
init = %{
  truth: MapSet.new(servers),
  lost: MapSet.new(),
  off: MapSet.new(),
  known: Map.new(servers, &{&1, %{ready: MapSet.new(servers), stopped: MapSet.new(), active: :net}}),
  log: %{1 => :net},
  active: :net,
  believes: %{net: 1},
  events: []
}

holder = fn world -> world.log[Enum.max(Map.keys(world.log))] end
# The network's active server, as the edge names it (`core/edge/relay/holder.ts`, checked in `core/edge/checks/active.ts`):
# it stays while it's ready and running, and is otherwise the first of the network's servers that is. A server says what
# it is to the edge over its own requests, not the relay's connection, so the relay losing one doesn't move it.
named = fn world ->
  up = &(&1 in world.truth and &1 not in world.off)
  if up.(world.active), do: world.active, else: Enum.find(network, up)
end
epoch = fn world -> Enum.max(Map.keys(world.log)) end
# What the relay says: who's ready (as each says, its connection there open), and who it says is stopped (its
# connection gone, off or not).
relay = fn world ->
  stopped = MapSet.union(world.lost, world.off)
  %{ready: MapSet.difference(world.truth, stopped), stopped: stopped, active: world.active}
end

# Whether `s` answers a server that asks it directly: it's running and ready as it says.
answers? = fn world, s -> s in world.truth and s not in world.off end

# What server `s` knows: itself as the relay says and whether it's ready as it knows, and the others as it was told.
known = fn world, s ->
  view = world.known[s]
  said = relay.(world)
  ready = if(s in said.ready, do: MapSet.put(view.ready, s), else: MapSet.delete(view.ready, s))
  # One that's off knows nothing; one that's running counts itself stopped as the relay says only while it's up.
  stopped = if(s in said.stopped and (s in world.truth or s in world.off), do: MapSet.put(view.stopped, s), else: MapSet.delete(view.stopped, s))
  %{view | ready: ready, stopped: stopped}
end

# The servers placed among where it's at `at`, as `s` knows them (`OneCore.Placement.kept/3`).
standing = fn rules, view, at -> rules.active.(rules.kept.(Enum.to_list(view.ready), Enum.to_list(view.stopped), at), view.active) end

keeps? = fn rules, view, h -> h in rules.place.(rules.candidates, standing.(rules, view, h), h) end

# Writes the log's next entry as `s`, as only one write of each is taken; with the log not conditional, a second write
# of an entry is taken too, and both writers believe they hold it.
write = fn world, s, at, rules ->
  cond do
    not Map.has_key?(world.log, at) or not rules.conditional ->
      %{world | log: Map.put(world.log, at, s), believes: Map.put(world.believes, s, at)} |> Map.update!(:events, &[{:wrote, at, s} | &1])

    true ->
      world
  end
end

# One call landing on `l`: where it runs, and the world after it.
call = fn world, l, rules ->
  view = known.(world, l)
  takers = rules.place.(rules.candidates, standing.(rules, view, l), l)

  # One that doesn't run the app passes it on to any of those that do that answers (`OneCore.Call.run_elsewhere/2`), or
  # it fails; one that does runs it where it landed if it's a taker, or passes it on to the first taker that answers.
  runner =
    cond do
      l not in rules.candidates -> Enum.find(rules.candidates, :refused, &answers?.(world, &1))
      l in takers -> l
      true -> Enum.find(takers, l, &answers?.(world, &1))
    end

  h = holder.(world)

  cond do
    runner == :refused or h == runner ->
      {runner, world}

    # It knows the holder isn't to keep it, or the holder didn't answer by the deadline: it takes the lease.
    not keeps?.(rules, known.(world, runner), h) or not answers?.(world, h) ->
      world = write.(world, runner, epoch.(world) + 1, rules)
      {if(holder.(world) == runner, do: runner, else: holder.(world)), world}

    true ->
      {h, world}
  end
end

moves = fn world, rules ->
  flips = for s <- servers, do: {"#{s} #{if s in world.truth, do: "not ready", else: "ready"}", %{world | truth: if(s in world.truth, do: MapSet.delete(world.truth, s), else: MapSet.put(world.truth, s))}}
  # Only the network's servers lose their relay connection or stop, which keeps the runs few enough.
  dropped = for s <- network, s not in world.off, do: {"the relay #{if s in world.lost, do: "has #{s} again", else: "loses #{s}"}", %{world | lost: if(s in world.lost, do: MapSet.delete(world.lost, s), else: MapSet.put(world.lost, s))}}
  off = for s <- network, do: {"#{s} #{if s in world.off, do: "starts again", else: "stops"}", %{world | off: if(s in world.off, do: MapSet.delete(world.off, s), else: MapSet.put(world.off, s)), lost: MapSet.delete(world.lost, s)}}
  said = relay.(world)
  truth = said
  told = for s <- servers, world.known[s] != truth, do: {"#{s} is told", %{world | known: Map.put(world.known, s, truth)}}
  calls = for l <- servers, answers?.(world, l), do: {"a call lands on #{l}", {:call, l}}
  # A stale owner writes its next entry late: one that lost the lease without knowing.
  late = for {s, at} <- world.believes, at == epoch.(world) or not rules.conditional, s != holder.(world), do: {"#{s} writes late", {:late, s, at}}
  flips ++ dropped ++ off ++ told ++ calls ++ late
end

# Every server knows who's ready, as they are.
accurate = fn world ->
  said = relay.(world)
  Enum.all?(servers, &(known.(world, &1) == said))
end

step = fn world, {label, move}, rules ->
  case move do
    {:call, l} ->
      before_holder = holder.(world)
      {ran, after_} = call.(world, l, rules)
      view = known.(world, l)
      placed = rules.place.(rules.candidates, standing.(rules, view, l), l)
      # Only the relay's losing connections changed since the lease was last placed, if anything did.
      relayed =
        Enum.all?(tl(world.events), fn
          {:wrote, _at, _s} -> true
          {label, kind} -> kind == :call or String.starts_with?(label, "the relay ") or String.ends_with?(label, " is told")
        end)
      {label, after_, %{landed: l, ran: ran, placed: placed, before_holder: before_holder, accurate: accurate.(world), relayed: relayed, quiet: match?([{_, :call} | _], tl(world.events)) or tl(world.events) == []}}

    {:late, s, at} ->
      {label, write.(world, s, at + 1, rules), nil}

    world_after ->
      world_after = %{world_after | active: named.(world_after)}
      {label, %{world_after | events: [{label, :world} | world_after.events]}, nil}
  end
end

broken = fn before, label, after_, seen ->
  writers = after_.events |> Enum.filter(&match?({:wrote, _, _}, &1)) |> Enum.group_by(fn {:wrote, at, _} -> at end)
  twice = Enum.find(writers, fn {_at, ws} -> length(ws) > 1 end)
  # Where it could go: a ready network server.
  ready = MapSet.difference(before.truth, before.off)
  somewhere = Enum.any?(ready, &(&1 in network))
  gone = seen && Enum.find(seen.placed, &(&1 != seen.landed and &1 in before.off))

  cond do
    twice -> "fenced: log entry #{elem(twice, 0)} was written by #{inspect(Enum.map(elem(twice, 1), &elem(&1, 2)))}"
    holder.(after_) not in network -> "network: #{label} left the lease on #{holder.(after_)}, which isn't one of the network's servers"
    seen == nil -> nil
    seen.ran not in [:refused | network] -> "network: #{label} ran on #{seen.ran}, which isn't one of the network's servers"
    seen.accurate and gone != nil -> "asks: #{label} was placed on #{gone}, which is off"
    seen.accurate and somewhere and seen.ran not in ready -> "reaches: #{label} ran on #{inspect(seen.ran)}, which isn't ready"
    seen.accurate and seen.ran != :refused and seen.before_holder not in ready and somewhere and holder.(after_) not in ready -> "moves: #{label} left the lease on #{holder.(after_)}, which isn't ready"
    seen.accurate and seen.relayed and seen.before_holder in ready and holder.(after_) != seen.before_holder -> "dropped: #{label} moved the lease from #{seen.before_holder}, which is running, to #{holder.(after_)}, as the relay lost #{inspect(MapSet.to_list(before.lost))}"
    seen.accurate and seen.landed in network and before.active in ready and seen.ran not in [:refused, before.active] -> "one: #{label} ran on #{seen.ran}, where #{before.active} is the network's active server and ready"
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
  for {name, rules, must_be_killed} <- rules do
    {count, found} = explore.(rules)

    case {found, must_be_killed} do
      {nil, false} -> IO.puts("ok     #{name}: #{count} runs") && false
      {{why, trace}, true} -> IO.puts("ok     #{name}: killed as it must: #{why}\n  steps: #{Enum.join(trace, ", ")}") && false
      {nil, true} -> IO.puts("BROKEN #{name}: it must be killed, and wasn't in #{count} runs") || true
      {{why, trace}, false} -> IO.puts("BROKEN #{name}: #{why}\n  steps: #{Enum.join(trace, ", ")}") || true
    end
  end

System.halt(if Enum.any?(failed), do: 1, else: 0)
