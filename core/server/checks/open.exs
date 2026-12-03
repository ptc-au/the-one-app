# What opening an app asks and makes, in every interleaving: `elixir core/server/checks/open.exs`.
#
# `OneCore.Apps.Open.decide/1` and `deny/1` are run, unchanged, as `OneCore.Apps.Open.open/5` runs them, for one
# person and one app, by two devices that each open the app twice, while:
# - the server is starting, so the app's version isn't described yet and what it requires isn't known (no
#   permission is found), until it has started;
# - a deploy changes what the app requires: none, one permission (Google) or two (Google and another);
# - the person, asked, says Continue and signs in (granted), says Continue and leaves the sign-in (still to be asked),
#   or says Don't Allow (denied).
# An open reads the bucket (whether its data is made, the denials) and what's granted in one step, and writes what
# `decide/1` and `deny/1` give in later steps, so the other device's steps come between, as two servers' do.
# Of every run:
# - asked once: an open never asks for a permission that was granted or denied before it read;
# - asked at all: an open that read a known version asks for each permission it requires that's neither;
# - its data is made: once an open's writes are done, `opened` is in the bucket, so its scheduled jobs run;
# - nothing denied is lost: a Don't Allow written stays written, whatever the other device writes.
# Each mutant must be killed: asking only on the open that made the data (a first open while the server started, or
# before a deploy added a requirement, is never asked), every permission's denial kept in one blob that each device
# reads and writes again (two devices' denials at once lose one), and asking whatever was granted.
root = Path.expand("../../..", __DIR__)
Code.compiler_options(ignore_module_conflict: true)
Code.require_file("core/server/lib/one_core/apps/open.ex", root)

alias OneCore.Apps.Open

real = %{decide: &Open.decide/1, deny: &Open.deny/1, one_blob: false}

mutants = %{
  "asked only as its data is made" => %{
    decide: fn read -> %{Open.decide(read) | asks: if(read.opened, do: [], else: Open.decide(read).asks)} end,
    deny: &Open.deny/1,
    one_blob: false
  },
  "denials in one blob, read then written" => %{decide: &Open.decide/1, deny: &Open.deny/1, one_blob: true},
  "granted asked again" => %{
    decide: fn read -> Open.decide(%{read | permissions: Enum.map(read.all, &%{name: &1})}) end,
    deny: &Open.deny/1,
    one_blob: false
  }
}

# The world: the bucket's blobs, what's granted, what the app requires (`nil` while the server starts) and each
# device's step.
start = fn requires ->
  %{bucket: MapSet.new(), granted: MapSet.new(), requires: nil, deployed: requires, devices: %{a: {:idle, 2}, b: {:idle, 2}}, failed: nil}
end

# What an open reads: `permissions` as the permission hook answers, those required that aren't granted, and `all`,
# every one required, for the mutant that asks whatever was granted.
read = fn world ->
  required = world.requires || []
  denied = for "denied/" <> name <- world.bucket, do: name
  denied = if MapSet.member?(world.bucket, "denied"), do: denied ++ world.one_blob_denied, else: denied

  %{
    opened: MapSet.member?(world.bucket, "opened"),
    denied: denied,
    permissions: for(name <- required, not MapSet.member?(world.granted, name), do: %{name: name}),
    all: required
  }
end

fail = fn world, why -> if world.failed, do: world, else: %{world | failed: why} end

# Each move one device or the world can make now, as `{label, next world}`.
moves = fn world, rules ->
  world_moves =
    [
      if(world.requires == nil, do: {:started, %{world | requires: world.deployed}}),
      if(world.requires != nil and world.deploys > 0,
        do: {:deploy, %{world | requires: Enum.take(["google", "other"], rem(length(world.requires) + 1, 3)), deploys: world.deploys - 1}}
      )
    ]
    |> Enum.reject(&is_nil/1)

  device_moves =
    for {device, step} <- world.devices, reduce: [] do
      moves ->
        case step do
          {:idle, 0} ->
            moves

          {:idle, left} ->
            seen = read.(world)
            decided = rules.decide.(seen)
            known = world.requires != nil
            asked = Enum.map(decided.asks, & &1.name)

            world =
              cond do
                Enum.any?(asked, &(MapSet.member?(world.granted, &1) or &1 in seen.denied)) ->
                  fail.(world, "asked once: #{device} was asked for #{inspect(asked)}, granted #{inspect(MapSet.to_list(world.granted))}, denied #{inspect(seen.denied)}")

                known and Enum.any?(seen.permissions, &(&1.name not in seen.denied and &1.name not in asked)) ->
                  fail.(world, "asked at all: #{device} wasn't asked for #{inspect(seen.permissions)} with #{inspect(seen.denied)} denied")

                true ->
                  world
              end

            # The one-blob mutant writes back what it read, with its own denials added.
            [{device, put_in(world.devices[device], {:writing, left, decided.writes, asked, seen.denied})} | moves]

          {:writing, left, [blob | rest], asked, read_denied} ->
            [{device, %{world | bucket: MapSet.put(world.bucket, blob)} |> put_in([:devices, device], {:writing, left, rest, asked, read_denied})} | moves]

          {:writing, left, [], asked, read_denied} ->
            world = if MapSet.member?(world.bucket, "opened"), do: world, else: fail.(world, "its data is made: #{device}'s open wrote no opened")
            [{device, put_in(world.devices[device], {:answering, left, asked, read_denied})} | moves]

          {:answering, left, [], _read_denied} ->
            [{device, put_in(world.devices[device], {:idle, left - 1})} | moves]

          {:answering, left, [name | rest], read_denied} ->
            next = put_in(world.devices[device], {:answering, left, rest, read_denied})
            # Continue and signed in; Continue and left Google's page; Don't Allow.
            granted = %{next | granted: MapSet.put(world.granted, name)}

            denied =
              if rules.one_blob do
                # Read before it asked, written now: whatever the other device denied since is lost.
                %{next | bucket: MapSet.put(MapSet.reject(world.bucket, &String.starts_with?(&1, "denied/")), "denied"), one_blob_denied: Enum.uniq(read_denied ++ [name])}
              else
                %{next | bucket: Enum.into(rules.deny.([name]), world.bucket)}
              end

            [{{device, :granted}, granted}, {{device, :left}, next}, {{device, :denied}, denied} | moves]
        end
    end

  world_moves ++ device_moves
end

# Every denial written once stays: one device's denial isn't lost to the other's.
kept = fn before, after_ ->
  denials = fn world -> if world.one_blob_denied != [] and MapSet.member?(world.bucket, "denied"), do: MapSet.new(world.one_blob_denied), else: MapSet.new(for "denied/" <> name <- world.bucket, do: name) end
  MapSet.subset?(denials.(before), denials.(after_))
end

# Every world reachable from the start, each once, depth first: `{states, nil}`, or the first invariant broken, with
# the moves that broke it. A move that loses a denial is one too.
explore = fn rules, requires ->
  initial = Map.merge(start.(requires), %{deploys: 1, one_blob_denied: []})

  step = fn step, [{world, trace} | rest], seen ->
    {found, next} =
      Enum.reduce_while(moves.(world, rules), {nil, rest}, fn {label, after_}, {nil, stack} ->
        cond do
          after_.failed -> {:halt, {{after_.failed, Enum.reverse([label | trace])}, stack}}
          not kept.(world, after_) -> {:halt, {{"nothing denied is lost", Enum.reverse([label | trace])}, stack}}
          MapSet.member?(seen, after_) -> {:cont, {nil, stack}}
          true -> {:cont, {nil, [{after_, [label | trace]} | stack]}}
        end
      end)

    seen = Enum.reduce(next, seen, fn {world, _}, seen -> MapSet.put(seen, world) end)

    cond do
      found -> {MapSet.size(seen), found}
      next == [] -> {MapSet.size(seen), nil}
      true -> step.(step, next, seen)
    end
  end

  step.(step, [{initial, []}], MapSet.new([initial]))
end

run = fn rules ->
  Enum.find_value([[], ["google"], ["google", "other"]], fn requires ->
    elem(explore.(rules, requires), 1)
  end)
end

{counted, nil} = explore.(real, ["google", "other"])

case run.(real) do
  nil -> IO.puts("open: every interleaving holds (#{counted} states with two permissions)")
  {why, trace} -> raise "open: #{why}\n  #{inspect(trace)}"
end

for {name, mutant} <- mutants do
  case run.(mutant) do
    nil -> raise "open: the mutant \"#{name}\" survived"
    {why, trace} -> IO.puts("killed \"#{name}\": #{String.split(why, ":") |> hd()} (#{length(trace)} moves)")
  end
end
