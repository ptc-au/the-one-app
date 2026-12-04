# Who runs GreptimeDB, in every interleaving: `elixir apps/greptimedb/server/checks/hold.exs`.
#
# Server a runs GreptimeDB, holding `hold.json` in GreptimeDB's bucket (`GreptimeDB.Hold`), as the edge named it the
# network's active server in epoch 1. The edge then names b in epoch 2. Each minute, as `GreptimeDB.Server` does: a
# server the edge names takes or renews the hold, and starts its container or keeps it up, renewing again where it just
# started it; one that can't reach the hold runs on while it lasts, and stops it after; one the edge doesn't name, or
# that didn't get the hold, stops its container where it runs one, and then lets the hold go. Each change is a
# conditional write (`conditional-writes`, `core/server/checks/assumptions.exs`). Either server may stop at any step,
# and a request to the bucket may be lost. b's clock runs 20 s ahead of a's.
#
# A container starts GreptimeDB only where the hold is its server's and hasn't run out, and stops it within 30 s of the
# hold no longer being so (`image/entrypoint.sh`: it looks every 20 s, and kills it 10 s after it asked it to stop), so
# it may run until 30 s past the last `until` its server wrote. The invariant: no GreptimeDB starts while another may
# still run, as GreptimeDB has no fencing of what it writes to its bucket. `MUTANT=skew` takes a hold as soon as its
# `until` passes, and `MUTANT=unfenced` has a container start whatever the hold says: each must fail.
root = Path.expand("../../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}])
Code.require_file("apps/greptimedb/server/greptimedb/hold.ex", root)
alias GreptimeDB.Hold

take =
  if System.get_env("MUTANT") == "skew",
    do: fn was, me, epoch, now -> Hold.take(was && Map.update!(was, "until", &(&1 - 60_000)), me, epoch, now) end,
    else: &Hold.take/4

defmodule World do
  # The blob and its tag, and each server's container: when it was last started, or `:stopped`.
  def start(blob) do
    if :ets.whereis(:world) != :undefined, do: :ets.delete(:world)
    :ets.new(:world, [:named_table, :public])
    :ets.insert(:world, [{:blob, blob, 0}, {:containers, %{}}, {:overlap, nil}])
  end

  def now, do: Explore.time(:monotonic, :millisecond)

  # `OneCore.Artifact.get_and_update/3`: read, change, and write only over what was read, or read again. `:timeout`
  # where the bucket's answer was lost, as the code hears it raise.
  def get_and_update(change) do
    # Each ask labelled apart, so a replay takes the same one.
    n = Process.put(:asks, (Process.get(:asks) || 0) + 1) || 0

    with {:ok, {was, tag}} <-
           Explore.ask("read #{n}", {:read, :hold}, fn ->
             List.to_tuple(tl(:ets.lookup(:world, :blob) |> hd() |> Tuple.to_list()))
           end) do
      case change.(was) do
        {get, ^was} ->
          get

        {get, now} ->
          case Explore.ask("write #{n}", {:write, :hold}, fn ->
                 case :ets.lookup(:world, :blob) do
                   [{:blob, _, ^tag}] -> :ets.insert(:world, {:blob, now, tag + 1}) && renewed(now)
                   _ -> false
                 end
               end) do
            {:ok, true} -> get
            {:ok, false} -> get_and_update(change)
            :timeout -> :timeout
          end
      end
    end
  end

  # A hold written: where its server's container runs, it runs on till 30 s past its new `until`, as it looks again.
  defp renewed(%{"by" => by, "until" => until}) do
    containers = :ets.lookup_element(:world, :containers, 2)

    if is_integer(containers[by]),
      do: :ets.insert(:world, {:containers, Map.put(containers, by, max(containers[by], mono(until)))})

    true
  end

  defp renewed(_hold), do: true

  # `me`'s container started, or kept up, where the hold is `me`'s and hasn't run out, as its entrypoint looks: none
  # other may still run then. Each `until` `me` wrote is kept, as its container runs till 30 s past the last.
  def started(me) do
    Explore.step("start #{me}", {:read, :hold})
    [{:blob, hold, _tag}] = :ets.lookup(:world, :blob)
    fenced = System.get_env("MUTANT") != "unfenced"

    if not fenced or (match?(%{"by" => ^me}, hold) and Explore.time(:system, :millisecond) < hold["until"]) do
      containers = :ets.lookup_element(:world, :containers, 2)

      for {other, until} <- containers,
          other != me,
          until != :stopped,
          now() < until + 30_000,
          do:
            :ets.insert(
              :world,
              {:overlap,
               "#{me}'s GreptimeDB started while #{other}'s may run, till #{until + 30_000 - now()} ms from now"}
            )

      :ets.insert(:world, {:containers, Map.put(containers, me, mono(hold["until"]))})
    end
  end

  # A time of the system clock of the request that asks as the model checker's monotonic one.
  defp mono(system), do: system - (Explore.time(:system, :millisecond) - now())

  def stopped(me) do
    Explore.step("stop #{me}", {:write, :containers})
    :ets.insert(:world, {:containers, Map.put(:ets.lookup_element(:world, :containers, 2), me, :stopped)})
  end

  def overlap, do: :ets.lookup_element(:world, :overlap, 2)

  # `me`'s container stopped, where it runs, and then the hold let go.
  def stop(me, %{up: up} = state) do
    if up do
      stopped(me)
      get_and_update(&{nil, GreptimeDB.Hold.released(&1, me)})
    end

    %{state | up: false, until: 0}
  end
end

minute = fn ->
  Explore.step("a minute passes", {:write, :clock})
  Explore.jump(60_000)
end

clock = fn -> Explore.time(:system, :millisecond) end

# A take as `GreptimeDB.take/2` gives it: the hold where it was taken, else `false`.
taken = fn
  {true, now} -> {now, now}
  {false, was} -> {false, was}
end

# One server's minutes, as `GreptimeDB.Server` makes them: `named` says whether the edge names it, minute by minute.
# `up` is whether its GreptimeDB runs as it starts, its hold renewed just then.
server = fn me, epoch, named, skew, up ->
  fn _world ->
    Explore.skew(skew)

    Enum.reduce(named, %{up: up, until: if(up, do: clock.() + Hold.lease(), else: 0)}, fn named?, state ->
      state =
        if named? do
          case World.get_and_update(&taken.(take.(&1, me, epoch, clock.()))) do
            %{"by" => ^me, "until" => until} ->
              was_up = state.up
              World.started(me)

              until =
                if was_up,
                  do: until,
                  else:
                    with(
                      %{"until" => again} <- World.get_and_update(&taken.(take.(&1, me, epoch, clock.()))),
                      do: again,
                      else: (_ -> until)
                    )

              %{up: true, until: until}

            :timeout ->
              if Hold.holds?(%{"by" => me, "until" => state.until}, me, clock.()),
                do: state,
                else: World.stop(me, state)

            _another ->
              World.stop(me, state)
          end
        else
          World.stop(me, state)
        end

      minute.()
      state
    end)
  end
end

# a runs GreptimeDB, its hold renewed just now.
held = fn ->
  World.start(%{"by" => "a", "epoch" => 1, "until" => clock.() + Hold.lease()})
  :ets.insert(:world, {:containers, %{"a" => World.now() + Hold.lease()}})
end

b = server.("b", 2, [true, true, true, true, true], 20_000, false)

Explore.main([
  %{
    name: "the edge names b; a hears it at once",
    world: held,
    requests: %{a: server.("a", 1, [false], 0, true), b: b},
    crashes: 1,
    loses: 1,
    always: fn _run -> World.overlap() end
  },
  %{
    name: "the edge names b; a hears it only after its next minute, and keeps it up then",
    world: held,
    requests: %{a: server.("a", 1, [true, false], 0, true), b: b},
    crashes: 1,
    loses: 1,
    always: fn _run -> World.overlap() end
  },
  %{
    name: "the edge names b; a never hears it, as one cut off from the edge, and loses the bucket's answer",
    world: held,
    requests: %{a: server.("a", 1, [true, true, true], 0, true), b: b},
    loses: 1,
    always: fn _run -> World.overlap() end
  }
])
