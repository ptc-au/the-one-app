# Who runs GreptimeDB, in every interleaving: `elixir apps/greptimedb/server/checks/leader.exs`.
#
# Server a is the leader, and saves GreptimeDB's metadata twice, as it does each minute (`GreptimeDB.Server`): it looks
# whether it's still the leader, flushes, and saves (`GreptimeDB.Leader.resume/2`, `save/3`). Meanwhile server b is
# elected (`elect/3`), as the server holding the database lease is, and starts from the snapshot it read, where it's
# still the leader then. Each change is a conditional write of the one blob, as `OneCore.Artifact.get_and_update/3`
# makes it (`conditional-writes`, `core/server/checks/assumptions.exs`), and either server may stop at any step. After
# each interleaving, the invariants: once b's election landed, nothing a wrote did, so a deposed leader never overwrites
# the metadata; and b started from the snapshot a last saved before it.
#
# And b, elected in a's place and started again within its wait, still waits it out: it doesn't start GreptimeDB within a
# minute of its election, how often a looks whether it's still the leader (`GreptimeDB.Leader.waits/3`).
#
# And a leader that saved within its lease (`@lease`, three minutes) isn't replaced by an election: the one holding the
# database lease, which moves at each release, is elected each minute, and took GreptimeDB over each time (dig F, 2-3
# Dec); while one that hasn't saved for longer is, so a leader that's gone is replaced. `MUTANT=before` runs the
# election before the lease, which must fail.
#
# Not checked, because no model can: that a stops GreptimeDB before b starts its own. GreptimeDB has no fencing of its
# writes to the bucket, so that rests on time, the wait against how often a leader looks (`GreptimeDB.Server`), which
# no doc bounds (`monotonic-clock`, `apps/database/server/checks/assumptions.exs`); and the wait's end is b's wall clock,
# read again as it starts again, which NTP may step. Where a's runtime ends, GreptimeDB stops itself, in time as
# `heartbeat.exs` checks, by that same reliance on time.
root = Path.expand("../../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}, {:exqlite, "~> 0.43"}])
Code.require_file("apps/greptimedb/server/greptimedb/leader.ex", root)
alias GreptimeDB.Leader

# The election, as now or, with `MUTANT=before`, before a leader had a lease: over any leader with a snapshot.
elect =
  if System.get_env("MUTANT") == "before",
    do: fn was, me, now -> Leader.elect(Map.delete(was || %{}, "saved") |> then(&if(&1 == %{}, do: nil, else: &1)), me, now) end,
    else: &Leader.elect/3

defmodule Blob do
  # The blob, and every write that landed, in order, in a table each run makes afresh.
  def start(blob) do
    if :ets.whereis(:blob) != :undefined, do: :ets.delete(:blob)
    :ets.new(:blob, [:named_table, :public])
    :ets.insert(:blob, [{:blob, blob, 0}, {:first, blob}])
    :ets.insert(:blob, {:writes, []})
  end

  # `OneCore.Artifact.get_and_update/3`: read, change, and write only over what was read, or read again.
  def get_and_update(change) do
    {:ok, {was, tag}} =
      Explore.ask("read", {:read, "metadata"}, fn ->
        [{:blob, was, tag}] = :ets.lookup(:blob, :blob)
        {was, tag}
      end)

    case change.(was) do
      {get, ^was} ->
        get

      {get, now} ->
        {:ok, landed} =
          Explore.ask("write", {:write, "metadata"}, fn ->
            case :ets.lookup(:blob, :blob) do
              [{:blob, _, ^tag}] ->
                [{:writes, writes}] = :ets.lookup(:blob, :writes)
                :ets.insert(:blob, [{:blob, now, tag + 1}, {:writes, writes ++ [now]}])
                true

              _ ->
                false
            end
          end)

        if landed, do: get, else: get_and_update(change)
    end
  end

  def writes, do: :ets.lookup_element(:blob, :writes, 2)
  def first, do: :ets.lookup_element(:blob, :first, 2)
end

# a's minute, twice: still the leader? Then a flush, and its snapshot saved.
leader = fn _world ->
  for snapshot <- ["s1", "s2"] do
    if Blob.get_and_update(&Leader.resume(&1, "a")) do
      Explore.step("flush")
      Blob.get_and_update(&Leader.save(&1, "a", snapshot, Explore.time(:system, :millisecond)))
    end
  end
end

# The model checker's time, in ms since the epoch (`Explore.time/2`).
now = fn -> Explore.time(:system, :millisecond) end

# b elected, then started from the snapshot it named, where it's still the leader.
elected = fn _world ->
  blob = Blob.get_and_update(&elect.(&1, "b", now.()))
  snapshot = if Leader.restore?(blob), do: blob["snapshot"]
  if blob["leader"] == "b" and Blob.get_and_update(&Leader.resume(&1, "b")), do: {:started, snapshot}
end

# b elected in a's place, and started again 10 s later, within its wait (`GreptimeDB.Server`): it starts GreptimeDB
# once the wait the blob says is over, as it would have had it not started again. Its result is when it starts, and when
# it was elected.
elected_restarted = fn _world ->
  elected_at = now.()
  blob = Blob.get_and_update(&elect.(&1, "b", elected_at))

  if blob["leader"] == "b" do
    Explore.jump(10_000)

    case Blob.get_and_update(&Leader.resumed(&1, "b")) do
      false -> nil
      blob -> {:starts_at, now.() + Leader.waits(blob, "b", now.()), elected_at}
    end
  end
end

# b, elected, started again before it took GreptimeDB up: it starts from the snapshot, not from its own disk.
restarted = fn _world ->
  case Blob.get_and_update(&Leader.resumed(&1, "b")) do
    false -> nil
    was -> {:started, if(Leader.restore?(was), do: was["snapshot"])}
  end
end

# a, the one server that ran GreptimeDB before there was a blob, takes it up from its disk, and saves as it's ready.
resumed = fn _world ->
  if Blob.get_and_update(&Leader.resume(&1, "a")) do
    Explore.step("flush")
    Blob.get_and_update(&Leader.save(&1, "a", "s1", Explore.time(:system, :millisecond)))
  end
end

# b never starts with no snapshot once a took GreptimeDB up from its disk, which has the only metadata there is.
from_nothing = fn run ->
  resumed = Enum.any?(Blob.writes(), &(&1["leader"] == "a"))
  started_first = match?([%{"leader" => "b"} | _], Blob.writes())

  if resumed and not started_first and run.results[:b] == {:ok, {:started, nil}},
    do: "b started with no snapshot after a took it up from its disk: #{inspect(Blob.writes())}"
end

always = fn run ->
  writes = Blob.writes()
  {before, after_elected} = Enum.split_while(writes, &(&1["leader"] != "b"))

  cond do
    raised = Enum.find(Map.values(run.results), &match?({:raised, _}, &1)) ->
      "a request raised: #{inspect(raised)}"

    Enum.any?(after_elected, &(&1["leader"] == "a")) ->
      "a's write landed after b was elected: #{inspect(writes)}"

    match?({:ok, {:started, _}}, run.results[:b]) and
        elem(run.results[:b], 1) != {:started, (List.last([Blob.first() | before]) || %{})["snapshot"]} ->
      "b started from #{inspect(elem(run.results[:b], 1))}, not what a last saved: #{inspect(writes)}"

    true ->
      nil
  end
end

# A server elected in a's place doesn't start GreptimeDB within a minute of its election, how often a looks whether it's
# still the leader, however it starts again meanwhile, so a has stopped its own first.
waits_out = fn run ->
  case run.results[:b] do
    {:ok, {:starts_at, at, elected_at}} when at - elected_at < 60_000 ->
      "b starts GreptimeDB #{at - elected_at} ms after its election, while a may still run it: #{inspect(Blob.writes())}"

    _ ->
      nil
  end
end

# a, the leader, saved `ago` ms before b is elected: within its lease it stays the leader, and past it b takes over.
leased = fn ago ->
  fn run ->
    led_by = :ets.lookup_element(:blob, :blob, 2)["leader"]

    cond do
      ago < 180_000 and (led_by != "a" or match?({:ok, {:started, _}}, run.results[:b])) ->
        "a saved #{ago} ms ago, within its lease, and b was elected: #{inspect(Blob.writes())}"

      ago >= 180_000 and led_by != "b" ->
        "a last saved #{ago} ms ago, past its lease, and b wasn't elected: #{inspect(Blob.writes())}"

      true ->
        nil
    end
  end
end

Explore.main([
  %{
    name: "a leader that saved within its lease, as one whose server restarts has, stays it",
    world: fn -> Blob.start(%{"leader" => "a", "snapshot" => "s0", "saved" => now.() - 30_000}) end,
    requests: %{b: elected},
    crashes: 1,
    always: fn run -> always.(run) || leased.(30_000).(run) end
  },
  %{
    name: "a leader that hasn't saved for longer than its lease is replaced",
    world: fn -> Blob.start(%{"leader" => "a", "snapshot" => "s0", "saved" => now.() - 200_000}) end,
    requests: %{b: elected},
    always: fn run -> always.(run) || leased.(200_000).(run) end
  },
  %{
    name: "a leader saving each minute as another is elected",
    world: fn -> Blob.start(%{"leader" => "a", "snapshot" => "s0"}) end,
    requests: %{a: leader, b: elected},
    crashes: 1,
    always: always
  },
  %{
    name: "the server that ran it before leaders were elected takes it up as another is elected",
    world: fn -> Blob.start(nil) end,
    requests: %{a: resumed, b: elected},
    crashes: 1,
    always: fn run -> always.(run) || from_nothing.(run) end
  },
  %{
    name: "a server elected starts again before it took GreptimeDB up, as the one before still saves",
    world: fn -> Blob.start(%{"leader" => "b", "snapshot" => "s1"}) end,
    requests: %{a: leader, b: restarted},
    crashes: 1,
    always: always
  },
  %{
    name: "a server elected in another's place starts again within its wait",
    world: fn -> Blob.start(%{"leader" => "a", "snapshot" => "s0"}) end,
    requests: %{a: leader, b: elected_restarted},
    always: fn run -> always.(run) || waits_out.(run) end
  }
])
